/**
 * qwen4-toolcall-fix — 把模型误写进助手正文的工具调用改写为真实工具调用流块。
 *
 * 背景：部分模型/服务路由不返回结构化 tool_calls，而是把调用 XML 直接写进正文，
 * 外层包裹标签 11 字符（见 TAG_OPEN）、结束标签 12 字符（见 TAG_CLOSE），内层为
 * function=名称 + parameter=名 值 结构。正文随后出现调用残留、没有真实工具调用产生，
 * 任务停摆。本插件挂 llm/stream 瀑布流：流式扫描正文 text-delta，检出结构完整的调用块
 * （且工具名已注册）时，把该段改写为规范的 block-start / tool-call-delta / block-end
 * （tool-call 块），agent-loop 随即按正常工具管线执行（含 tools/pre-execute 审批）；
 * 其余正文照常输出。改写发生在会话日志提交之前，日志、投影与回放只含规范块。
 *
 * 不完整、非法、未知工具、超上限的块一律按原文输出，绝不吞字。
 *
 * v1.1 宽容解析：同形括号、结构垃圾、大小写、参数自动闭合、流式前缀判定。
 *
 * v1.2 两处根因修复（实测泄漏取证见 records/2026-12-07-12-04-00.md）：
 *  - 根因 A「穿插即泄漏」：qwen4-35b-a3b 是 thinking 模型，正文流里会穿插
 *    reasoning-delta。v1.1 在 reasoning-delta / usage 上无条件 flushBuf()，把缓冲区里
 *    「半截未闭合的调用块」当正文吐出去 → 必然泄漏。实测：任何分片尺寸都不漏，一穿插
 *    reasoning 就 0 转换 + 正文残留，与真实日志吻合（同一消息里第一块被 rescue 转了、
 *    第二块漏）。现在 reasoning-delta / usage 只做 drain（保留在途半截块、只吐标签前
 *    正文），流末 finish 仍整块吐出（无解，不吞字）。
 *  - 根因 B「定长标签假设」：外层标签由定长字面量比较改为模式扫描——开括号 + 垃圾* +
 *    [斜杠] + 垃圾* + tool + 垃圾* + [分隔 _ 或 -] + 垃圾* + call + 垃圾* + [复数 s] +
 *    垃圾* + 闭括号；大小写与同形括号容忍。流式前缀判定按同一模式归一化，不再依赖
 *    startTag 定长；invalid 分支逐字吐出，不按定长切片。
 *  - 附带：工具名 / 参数名允许 `.` 与 `-`（覆盖形如 tools.call 的调用）。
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

/** 内层标签词（按字符码构造，避免字面量改写）。 */
const FN_WORD = String.fromCharCode(102, 117, 110, 99, 116, 105, 111, 110)
const FN_EQ = FN_WORD + String.fromCharCode(61)
const FN_CLOSE = String.fromCharCode(47) + FN_WORD
const PA_WORD = String.fromCharCode(112, 97, 114, 97, 109, 101, 116, 101, 114)
const PA_EQ = PA_WORD + String.fromCharCode(61)
const PA_CLOSE = String.fromCharCode(47) + PA_WORD
const TOOL_WORD = String.fromCharCode(116, 111, 111, 108)
const CALL_WORD = String.fromCharCode(99, 97, 108, 108)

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

const TOOL_CODES = [116, 111, 111, 108]
const CALL_CODES = [99, 97, 108, 108]
const UNDER = 95
const DASH = 45
const SLASH = 47
const S_LOWER = 115

/** 流式前缀判定的规范词（归一化后比对，最长 11 字符；不含开括号，开括号单独要求）。 */
const PREFIX_CANONS = [
  TOOL_WORD + String.fromCharCode(95) + CALL_WORD + String.fromCharCode(62),
  TOOL_WORD + CALL_WORD + String.fromCharCode(62),
  TOOL_WORD + String.fromCharCode(45) + CALL_WORD + String.fromCharCode(62),
  TOOL_WORD + String.fromCharCode(95) + CALL_WORD + String.fromCharCode(115) + String.fromCharCode(62),
  TOOL_WORD + CALL_WORD + String.fromCharCode(115) + String.fromCharCode(62),
  String.fromCharCode(47) + TOOL_WORD + String.fromCharCode(95) + CALL_WORD + String.fromCharCode(62),
  String.fromCharCode(47) + TOOL_WORD + CALL_WORD + String.fromCharCode(62),
  String.fromCharCode(47) + TOOL_WORD + String.fromCharCode(45) + CALL_WORD + String.fromCharCode(62),
  FN_WORD + String.fromCharCode(61),
  PA_WORD + String.fromCharCode(61),
  FN_CLOSE + String.fromCharCode(62),
  PA_CLOSE + String.fromCharCode(62),
]
const MAX_PREFIX = 40
/** 工具名 / 参数名允许字符（含 `.` 与 `-`，覆盖形如 tools.call）。 */
const NAME_RE = /^[A-Za-z0-9_.\-]+$/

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

function lower(c) {
  return c >= 65 && c <= 90 ? c + 32 : c
}

/** 大小写不敏感匹配单词；word 以 = 或 / 结尾时不做右边界检查。 */
export function matchWordAt(text, i, word, n) {
  if (i + word.length > n) return false
  for (let k = 0; k < word.length; k += 1) {
    if (lower(text.charCodeAt(i + k)) !== word.charCodeAt(k)) return false
  }
  const endsOpen = word.endsWith(String.fromCharCode(61)) || word.endsWith(String.fromCharCode(47))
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

/**
 * 外层标签模式扫描（v1.2 核心：不再假定定长字面量）。
 * 模式：开括号 + 垃圾* + [斜杠] + 垃圾* + tool + 垃圾* + [分隔 _ 或 -] + 垃圾*
 *       + call + 垃圾* + [复数 s] + 垃圾* + 闭括号
 * @returns -1 确定不是该标签；0 前缀未到达（流式应等待）；>0 标签结束下标
 */
export function scanOuterTag(text, i, n, closing) {
  if (i >= n) return 0
  if (!matchOpenAt(text, i, n)) return -1
  let j = skipJunk(text, i + 1, n)
  if (j >= n) return 0
  if (closing) {
    if (text.charCodeAt(j) !== SLASH) return -1
    j = skipJunk(text, j + 1, n)
    if (j >= n) return 0
  }
  for (let k = 0; k < 4; k += 1) {
    if (j >= n) return 0
    if (lower(text.charCodeAt(j)) !== TOOL_CODES[k]) return -1
    j += 1
  }
  j = skipJunk(text, j, n)
  if (j >= n) return 0
  const sep = text.charCodeAt(j)
  if (sep === UNDER || sep === DASH) {
    j = skipJunk(text, j + 1, n)
    if (j >= n) return 0
  }
  for (let k = 0; k < 4; k += 1) {
    if (j >= n) return 0
    if (lower(text.charCodeAt(j)) !== CALL_CODES[k]) return -1
    j += 1
  }
  j = skipJunk(text, j, n)
  if (j >= n) return 0
  if (lower(text.charCodeAt(j)) === S_LOWER) {
    j = skipJunk(text, j + 1, n)
    if (j >= n) return 0
  }
  if (!matchCloseAt(text, j, n)) return -1
  return j + 1
}

/** 匹配 fuzzy 开始标签；返回结束下标或 -1。 */
export function matchStartTagAt(text, i, n) {
  const r = scanOuterTag(text, i, n, false)
  return r > 0 ? r : -1
}

/** 具名闭合标签（function / parameter，不含斜杠）：-1 不是 / 0 前缀未到达 / >0 结束下标。 */
export function scanNamedCloseAt(text, i, n, word) {
  if (i >= n) return 0
  if (!matchOpenAt(text, i, n)) return -1
  let j = skipJunk(text, i + 1, n)
  if (j >= n) return 0
  if (text.charCodeAt(j) !== SLASH) return -1
  j = skipJunk(text, j + 1, n)
  if (j >= n) return 0
  if (!matchWordAt(text, j, word, n)) {
    const rem = text.slice(j, Math.min(n, j + word.length + 2)).toLowerCase()
    if (word.startsWith(rem)) return 0
    return -1
  }
  j += word.length
  j = skipJunk(text, j, n)
  if (j >= n) return 0
  if (!matchCloseAt(text, j, n)) return -1
  return j + 1
}

/** 具名开标签（function= / parameter=）：-1 不是 / 0 前缀未到达 / >0 名字起始下标。 */
export function scanNamedOpenAt(text, i, n, wordEq) {
  if (i >= n) return 0
  if (!matchOpenAt(text, i, n)) return -1
  let j = skipJunk(text, i + 1, n)
  if (j >= n) return 0
  if (!matchWordAt(text, j, wordEq, n)) {
    const rem = text.slice(j, Math.min(n, j + wordEq.length + 2)).toLowerCase()
    if (wordEq.startsWith(rem)) return 0
    return -1
  }
  return j + wordEq.length
}

/** 归一化 [i,n) 为规范前缀串（同形括号到 ASCII、剔除垃圾、小写、截断）。 */
function normRegion(text, i, n) {
  const end = Math.min(n, text.length)
  let norm = ''
  for (let k = Math.max(0, i); k < end && norm.length < 32; k += 1) {
    const c = text.codePointAt(k)
    if (isJunkCode(c)) continue
    if (OPEN_SET.has(c)) {
      norm += String.fromCharCode(60)
      continue
    }
    if (CLOSE_SET.has(c)) {
      norm += String.fromCharCode(62)
      continue
    }
    norm += text[k].toLowerCase()
  }
  return norm
}

/** 区域是否为某标签词的前缀（流式未到达）。开括号单独要求、不参与词比对。 */
export function isPrefixRegion(text, i, n) {
  const norm = normRegion(text, i, n)
  if (norm === '') return true
  const w = norm[0] === String.fromCharCode(60) ? norm.slice(1) : norm
  if (w === '') return true
  for (const c of PREFIX_CANONS) {
    if (c.startsWith(w)) return true
  }
  return false
}

/** 在 [i, n) 内找参数值终止位：精确闭合优先；否则下一个开标签自动闭合。 */
export function findValueEnd(text, i, n, opts) {
  let j = i
  while (j < n) {
    const pc = scanNamedCloseAt(text, j, n, PA_WORD)
    if (pc > 0) return { kind: 'end', vEnd: j, iEnd: pc }
    const po = scanNamedOpenAt(text, j, n, PA_EQ)
    if (po > 0) return { kind: 'end', vEnd: j, iEnd: j }
    const fc = scanNamedCloseAt(text, j, n, FN_WORD)
    if (fc > 0) return { kind: 'end', vEnd: j, iEnd: j }
    const tc = scanOuterTag(text, j, n, true)
    if (tc > 0) return { kind: 'end', vEnd: j, iEnd: j }
    j += 1
    if (j - i > opts.maxBlockBytes) return { kind: 'too_big' }
  }
  return { kind: 'incomplete' }
}

/**
 * 解析 text[pos] 处（pos 必须指向一个 fuzzy 开始标签的首字符）的调用块。
 * @returns { kind: 'complete', name, params, end } | { kind: 'incomplete' } | { kind: 'invalid' }
 */
export function parseToolCallBlock(text, pos, opts) {
  const n = text.length
  const st = scanOuterTag(text, pos, n, false)
  if (st === 0) return { kind: 'incomplete' }
  if (st < 0) return { kind: 'invalid' }
  let i = skipJunk(text, st, n)
  if (i >= n) return { kind: 'incomplete' }
  const fo = scanNamedOpenAt(text, i, n, FN_EQ)
  if (fo === 0) return { kind: 'incomplete' }
  if (fo < 0) return { kind: 'invalid' }
  // 读工具名：直到闭括号或垃圾字符。
  let j = fo
  const nameStart = j
  while (j < n && j - nameStart < 64 && !matchCloseAt(text, j, n) && !isJunkCode(text.charCodeAt(j))) j += 1
  if (j >= n) return { kind: 'incomplete' }
  const toolName = text.slice(nameStart, j)
  if (!NAME_RE.test(toolName)) return { kind: 'invalid' }
  i = skipJunk(text, j + 1, n)
  const params = {}
  for (;;) {
    i = skipJunk(text, i, n)
    if (i >= n) return { kind: 'incomplete' }
    const fc = scanNamedCloseAt(text, i, n, FN_WORD)
    if (fc === 0) return { kind: 'incomplete' }
    if (fc > 0) {
      i = fc
      break
    }
    const tc = scanOuterTag(text, i, n, true)
    if (tc === 0) return { kind: 'incomplete' }
    if (tc > 0) {
      i = tc
      break
    }
    const po = scanNamedOpenAt(text, i, n, PA_EQ)
    if (po === 0) return { kind: 'incomplete' }
    if (po < 0) return { kind: 'invalid' }
    let k = po
    const ns = po
    while (k < n && k - ns < 64 && !matchCloseAt(text, k, n) && !isJunkCode(text.charCodeAt(k))) k += 1
    if (k >= n) return { kind: 'incomplete' }
    const pname = text.slice(ns, k)
    if (!NAME_RE.test(pname)) return { kind: 'invalid' }
    i = skipJunk(text, k + 1, n)
    const ve = findValueEnd(text, i, n, opts)
    if (ve.kind === 'incomplete') return { kind: 'incomplete' }
    if (ve.kind === 'too_big') return { kind: 'invalid' }
    params[pname] = trimJunk(text.slice(i, ve.vEnd))
    i = ve.iEnd
  }
  i = skipJunk(text, i, n)
  if (i >= n) return { kind: 'incomplete' }
  const te = scanOuterTag(text, i, n, true)
  if (te === 0) return { kind: 'incomplete' }
  if (te < 0) return { kind: 'invalid' }
  return { kind: 'complete', name: toolName, params, end: te }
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

  /** 在 buf 中定位 fuzzy 开始标签（先 ASCII 快路径，再模式扫描）。 */
  const findStart = (s) => {
    const p = s.indexOf(opts.startTag)
    if (p >= 0) return p
    for (let i = 0; i < s.length; i += 1) {
      if (scanOuterTag(s, i, s.length, false) > 0) return i
    }
    return -1
  }

  /** 尾部「可能标签前缀」保留长度（模式归一化判定，不再定长）。 */
  const holdback = (s) => {
    const cap = Math.min(s.length, MAX_PREFIX)
    for (let k = cap; k >= 1; k -= 1) {
      if (isPrefixRegion(s, s.length - k, s.length)) return k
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

  /** 整块吐出缓冲（流末/正文块边界；半截块无法跨越块边界，按原文输出）。 */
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
          const out = buf.slice(0, Math.min(opts.startTag.length, buf.length))
          buf = buf.slice(out.length)
          yield* emitToRun(out)
          continue
        }
        return
      }
      if (r.kind === 'invalid') {
        // 逐字吐出，绝不吞字，也不按定长切片；继续向后扫描。
        const out = buf.slice(0, 1)
        buf = buf.slice(1)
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
      case 'reasoning-delta': {
        // 根因 A 修复：穿插的 reasoning 不冲掉在途半截调用块，只吐标签前的正文。
        yield* drain()
        yield* endOwnedRun()
        yield chunk
        break
      }
      case 'tool-call-delta': {
        yield* flushBuf()
        yield* endOwnedRun()
        yield chunk
        break
      }
      case 'usage': {
        // usage 不代表正文结束，保留在途块。
        yield* drain()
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
 * 挂载 llm/stream 瀑布流。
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
