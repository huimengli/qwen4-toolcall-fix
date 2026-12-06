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
 * 注意：标签常量以字符码构造（本文件避免直接书写字面量标签，防止文本管道改写）。
 */
import { randomUUID } from 'node:crypto'

/** Plugin identity. */
export const name = 'qwen4-toolcall-fix'
/** 依赖工具注册表，用于检查「被调用的工具是否真实存在」。 */
export const inject = ['tools']

/** 外层包裹开始标签（11 字符，ground truth 已按字符码核实）。 */
export const TAG_OPEN = String.fromCharCode(60, 116, 111, 111, 108, 95, 99, 97, 108, 108, 62)
/** 外层包裹结束标签（12 字符）。 */
export const TAG_CLOSE = String.fromCharCode(60, 47, 116, 111, 111, 108, 95, 99, 97, 108, 108, 62)

const DEFAULTS = {
  enabled: true,
  startTag: TAG_OPEN,
  endTag: TAG_CLOSE,
  requireKnownTool: true,
  maxCallsPerStep: 16,
  maxBlockBytes: 65536,
  providers: [],
}

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

function isPrefixOf(token, window) {
  return window.length < token.length && token.startsWith(window)
}

/**
 * 解析 text[pos] 处（pos 必须指向 startTag）的调用块。
 * @returns { kind: 'complete', name, params, end } | { kind: 'incomplete' } | { kind: 'invalid' }
 * 'incomplete' 表示块可能仍在到达，调用方应等待更多文本；'invalid' 表示确定不是调用块。
 */
export function parseToolCallBlock(text, pos, opts) {
  const n = text.length
  const ws = (k) => {
    while (k < n && isWs(text[k])) k += 1
    return k
  }
  let i = ws(pos + opts.startTag.length)
  if (i >= n) return { kind: 'incomplete' }
  if (text[i] !== '<') return { kind: 'invalid' }
  const openWindow = text.slice(i, i + 64)
  if (!openWindow.startsWith('<function=')) {
    return isPrefixOf('<function=', openWindow) ? { kind: 'incomplete' } : { kind: 'invalid' }
  }
  const gt = openWindow.indexOf('>')
  if (gt < 0) return { kind: 'incomplete' }
  const toolName = openWindow.slice('<function='.length, gt).trim()
  if (toolName === '' || /[<>\s]/.test(toolName)) return { kind: 'invalid' }
  i += gt + 1
  const params = {}
  for (;;) {
    i = ws(i)
    if (i >= n) return { kind: 'incomplete' }
    if (text.startsWith('</function>', i)) break
    if (text[i] !== '<') return { kind: 'invalid' }
    const paramWindow = text.slice(i, i + 64)
    if (!paramWindow.startsWith('<parameter=')) {
      if (isPrefixOf('</function>', paramWindow)) return { kind: 'incomplete' }
      return isPrefixOf('<parameter=', paramWindow) ? { kind: 'incomplete' } : { kind: 'invalid' }
    }
    const pgt = paramWindow.indexOf('>')
    if (pgt < 0) return { kind: 'incomplete' }
    const pname = paramWindow.slice('<parameter='.length, pgt).trim()
    if (pname === '' || /[<>\s]/.test(pname)) return { kind: 'invalid' }
    const valueStart = i + pgt + 1
    const valueEnd = text.indexOf('</parameter>', valueStart)
    if (valueEnd < 0) {
      if (n - valueStart > opts.maxBlockBytes) return { kind: 'invalid' }
      return { kind: 'incomplete' }
    }
    params[pname] = text.slice(valueStart, valueEnd).trim()
    i = valueEnd + '</parameter>'.length
  }
  i = ws(i + '</function>'.length)
  if (i >= n) return { kind: 'incomplete' }
  if (!text.startsWith(opts.endTag, i)) {
    const tail = text.slice(i, i + opts.endTag.length)
    if (isPrefixOf(opts.endTag, tail)) return { kind: 'incomplete' }
    return { kind: 'invalid' }
  }
  return { kind: 'complete', name: toolName, params, end: i + opts.endTag.length }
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

  const holdback = (s) => {
    const max = Math.min(opts.startTag.length - 1, s.length)
    for (let k = max; k >= 1; k -= 1) {
      if (s.endsWith(opts.startTag.slice(0, k))) return k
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
      const p = buf.indexOf(opts.startTag)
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
        const out = opts.startTag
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
