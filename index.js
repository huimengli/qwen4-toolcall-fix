/**
 * qwen4-toolcall-fix — 把模型误写进助手正文的工具调用改写为真实工具调用流块。
 *
 * 背景：部分模型/服务路由不返回结构化 tool_calls，而是把调用 XML 直接写进正文，形如：
 *
 *    正文……<tool_call> <function=edit> <parameter=file_path> a.md </parameter> </function> </tool_call>
 *
 * 正文随后出现调用残留、没有真实工具调用产生，任务停摆。本插件挂 `llm/stream`
 * 瀑布流：流式扫描正文 text-delta，检出结构完整的调用块（且工具名已注册）时，
 * 把该段改写为规范的 block-start / tool-call-delta / block-end（tool-call 块），
 * agent-loop 随即按正常工具管线执行（含 tools/pre-execute 审批）；其余正文照常输出。
 *
 * 改写发生在会话日志提交之前，日志、投影与回放只含规范块；
 * 不完整、非法、未知工具、超上限的块一律按原文输出，绝不吞字。
 *
 * v1.1（候选 B 修复）：真实泄漏块的原始字节可能与 UI 渲染不一致（同形括号、
 * 分隔符垃圾、零宽字符、参数块未逐个闭合等）。v1.1 起解析器全面宽容：
 *  - 尖括号接受 < ＞ ⟨〉 〈〉 等同形变体（均单字符，不改变长度）；
 *  - 结构元素之间容忍空白/居中点/零宽/BOM 等垃圾字符；
 *  - 标签名大小写不敏感；
 *  - 参数值未遇 </parameter> 而先遇下一个 <parameter= / </function> / </tool_call> 时自动闭合；
 *  - 宽容匹配只作用于"确定是调用块"的区域；任何不确定的字节原样直通，绝不吞字。
 *
 * 注意：标签常量以字符码构造（本文件避免直接书写字面量标签，防止文本管道改写）。
 */
import { randomUUID } from 'node:crypto'

/** Plugin identity. */
export const name = 'qwen4-toolcall-fix'
/** 依赖工具注册表，用于检查「被调用的工具是否真实存在」。 */
export const inject = ['tools']

/** 外层包裹开始标签（ASCII 规范形，11 字符；ground truth 已按字符码核实）。 */
export const TAG_OPEN = String.fromCharCode(60, 116, 111, 111, 108, 95, 99, 97, 108, 108, 62)
/** 外层包裹结束标签（12 字符）。 */
export const TAG_CLOSE = String.fromCharCode(60, 47, 116, 111, 111, 108, 95, 99, 97, 108, 108, 62)

/** 尖括号同形变体（开/闭）：ASCII、全角、数学角括号、CJK 括号，均单字符。 */
const OPEN_CODES = [0x3c, 0xff1c, 0x27e8, 0x3008]
const CLOSE_CODES = [0x3e, 0xff1e, 0x27e9, 0x3009]
const OPEN_SET = new Set(OPEN_CODES)
const CLOSE_SET = new Set(CLOSE_CODES)

/** 结构垃圾：空白 + 不换行空格/全角空格/居中点/圆点/零宽/BOM/行分隔。 */
const JUNK_SET = new Set([
  0xa0, 0x3000, 0xb7, 0x2022, 0x30fb, 0x2027,
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff, 0x2028, 0x2029,
])

/** 开始标签的 ASCII 以外前缀变体（open 字符 + tool_call，共 10 字符，不含闭括号）。 */
const OPEN_PREFIXES = OPEN_CODES.map((c) => String.fromCharCode(c) + 'tool_call')
/** 结束标签前缀变体（open 字符 + /tool_call）。 */
const CLOSE_PREFIXES = OPEN_CODES.map((c) => String.fromCharCode(c) + '/tool_call')
/** function= 开标签前缀变体。 */
const FN_OPEN_PREFIXES = OPEN_CODES.map((c) => String.fromCharCode(c) + 'function=')
/** 循环顶部可能出现的开标签词（parameter= / /function / /tool_call），含同形变体。 */
const LOOP_TOKENS = OPEN_CODES.flatMap((c) => [
  String.fromCharCode(c) + 'parameter=',
  String.fromCharCode(c) + '/function',
  String.fromCharCode(c) + '/tool_call',
])

const DEFAULTS = {
  enabled: true,
  startTag: TAG_OPEN,
  endTag: TAG_CLOSE,
  requireKnownTool: true,
  maxCallsPerStep: 16,
  maxBlockBytes: 65536,
  providers: [],
}

function isJunkCode(code) {
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b) return true
  return JUNK_SET.has(code)
}

function skipJunk(text, i, n) {
  while (i < n && isJunkCode(text.charCodeAt(i))) i += 1
  return i
}

function trimJunk(s) {
  let a = 0
  let b = s.length
  while (a < b && isJunkCode(s.charCodeAt(a))) a += 1
  while (b > a && isJunkCode(s.charCodeAt(b - 1))) b -= 1
  return s.slice(a, b)
}

/** 大小写不敏感匹配单词；word 以 = 或 / 结尾时不做右边界检查。 */
export function matchWordAt(text, i, word, n) {
  if (i + word.length > n) return false
  for (let k = 0; k < word.length; k += 1) {
    const a = text.charCodeAt(i + k)
    const b = word.charCodeAt(k)
    const la = a >= 65 && a <= 90 ? a + 32 : a
    if (la !== b) return false
  }
  const endsOpen = word.endsWith('=') || word.endsWith('/')
  if (endsOpen) return true
  const after = i + word.length
  if (after < n) {
    const c = text.charCodeAt(after)
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95) return false
  }
  return true
}

function matchOpenAt(text, i, n) {
  return i < n && OPEN_SET.has(text.charCodeAt(i))
}

function matchCloseAt(text, i, n) {
  return i < n && CLOSE_SET.has(text.charCodeAt(i))
}

/** 匹配 fuzzy 开始标签（open + tool_call + close）；返回结束下标或 -1。 */
export function matchStartTagAt(text, i, n) {
  if (!matchOpenAt(text, i, n)) return -1
  if (!matchWordAt(text, i + 1, 'tool_call', n)) return -1
  const c = i + 10
  if (!matchCloseAt(text, c, n)) return -1
  return c + 1
}

/** 匹配 open + '/' + name + close；返回结束下标或 -1。 */
export function matchCloseTagAt(text, i, n, name) {
  if (!matchOpenAt(text, i, n)) return -1
  if (!matchWordAt(text, i + 1, '/' + name, n)) return -1
  const c = i + 1 + name.length + 1
  if (!matchCloseAt(text, c, n)) return -1
  return c + 1
}

/** 匹配 open + 'parameter='；返回名字起始下标或 -1。 */
export function matchParamOpenAt(text, i, n) {
  if (!matchOpenAt(text, i, n)) return -1
  if (!matchWordAt(text, i + 1, 'parameter=', n)) return -1
  return i + 11
}

/** 剩余文本是否为开始/结束标签的真前缀（流式未到达）。 */
function prefixStartTag(text, i, n) {
  const rem = text.slice(i, n).toLowerCase()
  if (rem === '') return true
  for (const v of OPEN_PREFIXES.concat(CLOSE_PREFIXES)) {
    const vl = v.toLowerCase()
    if (rem.length < vl.length && vl.startsWith(rem)) return true
    if (rem.length === vl.length && vl === rem) return true
  }
  return false
}

/** 剩余文本是否为 <function= 开标签的真前缀。 */
function prefixFunctionOpen(text, i, n) {
  const rem = text.slice(i, n).toLowerCase()
  if (rem === '') return true
  for (const v of FN_OPEN_PREFIXES) {
    const vl = v.toLowerCase()
    if (rem.length < vl.length && vl.startsWith(rem)) return true
    if (rem.length === vl.length && vl === rem) return true
  }
  return false
}

/** 剩余文本是否为循环顶部某开标签词的真前缀。 */
function prefixLoopToken(text, i, n) {
  const rem = text.slice(i, n).toLowerCase()
  if (rem === '') return true
  for (const t of LOOP_TOKENS) {
    const tl = t.toLowerCase()
    if (rem.length < tl.length && tl.startsWith(rem)) return true
    if (rem.length === tl.length && tl === rem) return true
  }
  return false
}

/** 在 [i, n) 内找参数值终止位：精确 </parameter> 优先；否则下一个开标签自动闭合。 */
export function findValueEnd(text, i, n, opts) {
  let j = i
  while (j < n) {
    const pc = matchCloseTagAt(text, j, n, 'parameter')
    if (pc > 0) return { kind: 'end', vEnd: j, iEnd: pc }
    const po = matchParamOpenAt(text, j, n)
    if (po > 0) return { kind: 'end', vEnd: j, iEnd: j }
    const fc = matchCloseTagAt(text, j, n, 'function')
    if (fc > 0) return { kind: 'end', vEnd: j, iEnd: j }
    const tc = matchCloseTagAt(text, j, n, 'tool_call')
    if (tc > 0) return { kind: 'end', vEnd: j, iEnd: j }
    j += 1
    if (j - i > opts.maxBlockBytes) return { kind: 'too_big' }
  }
  return { kind: 'incomplete' }
}

/**
 * 解析 text[pos] 处（pos 必须指向一个 fuzzy 开始标签的首字符）的调用块。
 * @returns { kind: 'complete', name, params, end } | { kind: 'incomplete' } | { kind: 'invalid' }
 * 'incomplete' 表示块可能仍在到达，调用方应等待更多文本；'invalid' 表示确定不是调用块。
 */
export function parseToolCallBlock(text, pos, opts) {
  const n = text.length
  const afterStart = matchStartTagAt(text, pos, n)
  if (afterStart < 0) return { kind: 'invalid' }
  let i = skipJunk(text, afterStart, n)
  if (i >= n) return { kind: 'incomplete' }
  if (!matchOpenAt(text, i, n)) return { kind: 'invalid' }
  if (!matchWordAt(text, i + 1, 'function=', n)) return prefixFunctionOpen(text, i, n) ? { kind: 'incomplete' } : { kind: 'invalid' }
  // 读工具名：直到闭括号或垃圾字符（名仅允许 [A-Za-z0-9_]）。
  let j = i + 10
  const nameStart = j
  while (j < n && j - nameStart < 64 && !matchCloseAt(text, j, n) && !isJunkCode(text.charCodeAt(j))) j += 1
  if (j >= n) return { kind: 'incomplete' }
  const toolName = text.slice(nameStart, j)
  if (!/^[A-Za-z0-9_]+$/.test(toolName)) return { kind: 'invalid' }
  i = skipJunk(text, j + 1, n)
  const params = {}
  for (;;) {
    i = skipJunk(text, i, n)
    if (i >= n) return { kind: 'incomplete' }
    const fc = matchCloseTagAt(text, i, n, 'function')
    if (fc > 0) {
      i = fc
      break
    }
    const tc = matchCloseTagAt(text, i, n, 'tool_call')
    if (tc > 0) {
      i = tc
      break
    }
    const po = matchParamOpenAt(text, i, n)
    if (po < 0) return prefixLoopToken(text, i, n) ? { kind: 'incomplete' } : { kind: 'invalid' }
    let k = po
    const ns = po
    while (k < n && k - ns < 64 && !matchCloseAt(text, k, n) && !isJunkCode(text.charCodeAt(k))) k += 1
    if (k >= n) return { kind: 'incomplete' }
    const pname = text.slice(ns, k)
    if (!/^[A-Za-z0-9_]+$/.test(pname)) return { kind: 'invalid' }
    i = skipJunk(text, k + 1, n)
    const ve = findValueEnd(text, i, n, opts)
    if (ve.kind === 'incomplete') return { kind: 'incomplete' }
    if (ve.kind === 'too_big') return { kind: 'invalid' }
    params[pname] = trimJunk(text.slice(i, ve.vEnd))
    i = ve.iEnd
  }
  i = skipJunk(text, i, n)
  if (i >= n) return { kind: 'incomplete' }
  const te = matchCloseTagAt(text, i, n, 'tool_call')
  if (te < 0) return prefixStartTag(text, i, n) ? { kind: 'incomplete' } : { kind: 'invalid' }
  return { kind: 'complete', name: toolName, params, end: te }
}

/** function= 之后窗口的未到达判定（宽松前缀）。 */
function prefixLoopTokenish(text, i, n) {
  return prefixLoopToken(text, i, n)
}

/**
 * 包装一条模型 chunk 流，把正文中结构完整的调用块改写为真实 tool-call 块。
 * @param inner - 原始 chunk 流（瀑布流的 next()）
 * @param opts - 已解析选项（startTag/endTag/maxBlockBytes/maxCallsPerStep/requireKnownTool）
 * @param toolExists - (name) => boolean，工具是否已注册
 */
export async function* rescueStream(inner, opts, toolExists) {
  const SYNTH_BASE = 1_000_000
  let buf = ''
  let runIdx = null
  let runOpen = false
  let runText = ''
  let runOwned = false
  let nextSynth = SYNTH_BASE
  let calls = 0

  /** 在 buf 中定位 fuzzy 开始标签（先 ASCII 快路径，再同形扫描）。 */
  const findStart = (s) => {
    const p = s.indexOf(opts.startTag)
    if (p >= 0) return p
    for (let i = 0; i < s.length; i += 1) {
      if (matchStartTagAt(s, i, s.length) >= 0) return i
    }
    return -1
  }

  const holdback = (s) => {
    const max = Math.min(opts.startTag.length - 1, s.length)
    for (let k = max; k >= 1; k -= 1) {
      const suf = s.slice(s.length - k).toLowerCase()
      for (const v of OPEN_PREFIXES) {
        const vl = v.toLowerCase()
        if (vl.startsWith(suf)) return k
      }
    }
    return 0
  }

  function* emitToRun(text) {
    if (text === '') return
    if (runIdx === null || !runOpen) {
      runIdx = nextSynth
      nextSynth += 1
      runOpen = true
      runOwned = false
      runText = ''
      yield { type: 'block-start', index: runIdx, blockType: 'text' }
    }
    runText += text
    yield { type: 'text-delta', index: runIdx, text }
  }

  /** 关闭当前正文块（无论归属），用于调用块转换前的提前收尾。 */
  function* closeRun() {
    if (runIdx !== null && runOpen) {
      yield { type: 'block-end', index: runIdx, block: { type: 'text', text: runText } }
    }
    runIdx = null
    runOpen = false
    runText = ''
    runOwned = false
  }

  /** 仅关闭本插件自开的正文块；适配器自开的块留给其 block-end。 */
  function* endOwnedRun() {
    if (runIdx !== null && runOpen && !runOwned) yield* closeRun()
  }

  function* flushBuf() {
    if (buf !== '') {
      const out = buf
      buf = ''
      yield* emitToRun(out)
    }
  }

  function* drain() {
    for (;;) {
      const p = findStart(buf)
      if (p < 0) {
        const hold = holdback(buf)
        if (buf.length > hold) {
          const out = buf.slice(0, buf.length - hold)
          buf = buf.slice(buf.length - hold)
          yield* emitToRun(out)
        }
        return
      }
      if (p > 0) {
        const out = buf.slice(0, p)
        buf = buf.slice(p)
        yield* emitToRun(out)
      }
      const r = parseToolCallBlock(buf, 0, opts)
      if (r.kind === 'incomplete') {
        if (buf.length > opts.maxBlockBytes) {
          const out = buf.slice(0, opts.startTag.length)
          buf = buf.slice(opts.startTag.length)
          yield* emitToRun(out)
          continue
        }
        return
      }
      if (r.kind === 'invalid') {
        // 原样输出该开始标签区域（11 字符，同形变体等长），继续向后扫描；绝不吞字。
        const out = buf.slice(0, opts.startTag.length)
        buf = buf.slice(opts.startTag.length)
        yield* emitToRun(out)
        continue
      }
      const raw = buf.slice(0, r.end)
      buf = buf.slice(r.end)
      if (calls >= opts.maxCallsPerStep || (opts.requireKnownTool && !toolExists(r.name))) {
        yield* emitToRun(raw)
        continue
      }
      calls += 1
      const argsJson = JSON.stringify(r.params)
      const id = `rescue-${randomUUID()}`
      yield* closeRun()
      const idx = nextSynth
      nextSynth += 1
      yield { type: 'block-start', index: idx, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: idx, id, name: r.name, argumentsDelta: argsJson }
      yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name: r.name, arguments: argsJson } }
      runIdx = null
      runOpen = false
      runText = ''
      runOwned = false
    }
  }

  for await (const chunk of inner) {
    switch (chunk.type) {
      case 'text-delta': {
        buf += chunk.text
        yield* drain()
        break
      }
      case 'block-start': {
        yield* flushBuf()
        if (chunk.blockType === 'text') {
          yield* endOwnedRun()
          runIdx = chunk.index
          runOpen = true
          runText = ''
          runOwned = true
        } else {
          yield* closeRun()
        }
        yield chunk
        break
      }
      case 'block-end': {
        yield* flushBuf()
        yield chunk
        if (chunk.block && chunk.block.type === 'text' && chunk.index === runIdx) {
          runIdx = null
          runOpen = false
          runText = ''
          runOwned = false
        }
        break
      }
      case 'reasoning-delta':
      case 'tool-call-delta': {
        yield* flushBuf()
        yield* endOwnedRun()
        yield chunk
        break
      }
      case 'usage': {
        yield* flushBuf()
        yield chunk
        break
      }
      case 'finish': {
        yield* flushBuf()
        yield* endOwnedRun()
        yield chunk
        buf = ''
        runIdx = null
        runOpen = false
        runText = ''
        runOwned = false
        break
      }
      default:
        yield chunk
    }
  }
  yield* flushBuf()
  yield* endOwnedRun()
}

/**
 * 挂载 `llm/stream` 瀑布流。
 * @param ctx - 插件上下文（inject 保证 tools 服务可用）
 * @param config - cordis.patch.yml 行内配置（全部可选，见 DEFAULTS）
 */
export function apply(ctx, config) {
  const opts = { ...DEFAULTS }
  const given = config && typeof config === 'object' ? config : {}
  if (typeof given.enabled === 'boolean') opts.enabled = given.enabled
  if (typeof given.startTag === 'string' && given.startTag.length >= 2) opts.startTag = given.startTag
  if (typeof given.endTag === 'string' && given.endTag.length >= 2) opts.endTag = given.endTag
  if (typeof given.requireKnownTool === 'boolean') opts.requireKnownTool = given.requireKnownTool
  if (typeof given.maxCallsPerStep === 'number' && Number.isFinite(given.maxCallsPerStep)) {
    opts.maxCallsPerStep = Math.max(0, Math.floor(given.maxCallsPerStep))
  }
  if (typeof given.maxBlockBytes === 'number' && Number.isFinite(given.maxBlockBytes)) {
    opts.maxBlockBytes = Math.max(256, Math.floor(given.maxBlockBytes))
  }
  if (Array.isArray(given.providers)) opts.providers = given.providers.filter(p => typeof p === 'string')
  if (!opts.enabled) return

  const toolExists = (toolName) => {
    try {
      return ctx.tools.get(toolName) !== undefined
    } catch {
      return false
    }
  }

  ctx.on('llm/stream', (options, next) => {
    if (opts.providers.length > 0 && !opts.providers.includes(options.provider)) return next()
    return rescueStream(next(), opts, toolExists)
  })
}