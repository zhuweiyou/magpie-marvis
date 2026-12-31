// 打包工具调用的流式还原 + 可选「吐字节拍」
//
// 还原：上游把全部工具打包成一个 `invoke_mcp_tool` 发给网关（规避 ≥3 个工具名时的白名单
// 校验），真实工具名藏在后到的 `arguments` 增量里，参数还裹着
// `{"tool_name":...,"arguments":{...}}` 外壳。这里先把 tool_call 分片缓冲，等
// finish_reason / [DONE] 到齐再一次性发出还原后的真实工具名与拆壳参数。
//
// 节拍（默认关，需显式开启）：上游常把几十个 SSE 事件攒成一坨砸下来，界面一段一段跳。
// 开启后只切分 `delta.content` / `delta.reasoning*`，其余帧原样透传；节拍按「当前积压」
// 自适应（cps = backlog / CATCHUP），积压多就快、少就慢，滞后封顶 MAX_LAG_S。

const PACKED_NAME = "invoke_mcp_tool"
const TEXT_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "content"]

/** 每 TICK_MS 唤醒一次；目标把显示滞后压到 CATCHUP_S 秒内；积压超过 MAX_LAG_S 秒就全速清。 */
const TICK_MS = 20
const CATCHUP_S = 0.8
const MAX_LAG_S = 4
const MAX_CHARS_PER_TICK = 240

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/** 从（可能不完整的）arguments 文本里尽力取出 tool_name */
export function extractToolName(args) {
  const text = String(args ?? "")
  try {
    const parsed = JSON.parse(text)
    const name = parsed?.tool_name ?? parsed?.name
    if (typeof name === "string" && name !== "") return name
  } catch {
    /* 不完整，往下用正则 */
  }
  const match = /"(?:tool_name|name)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`)
    } catch {
      return null
    }
  }
  return null
}

/** 拆壳：{"tool_name":"read","arguments":{...}} → 参数 JSON 文本 */
export function unwrapArguments(args) {
  const text = String(args ?? "")
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const inner = parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.input
  if (inner === undefined || inner === null) return "{}"
  if (typeof inner === "string") {
    try {
      JSON.parse(inner)
      return inner
    } catch {
      return JSON.stringify(inner)
    }
  }
  return JSON.stringify(inner)
}

/**
 * 这一拍发多少字。按积压自适应：积压 N 字、希望 CATCHUP_S 秒内追平，
 * 则每拍发 N / (CATCHUP_S / TICK_MS)；积压折合滞后超过 MAX_LAG_S 就加速清空。
 */
export function pickChars(backlog) {
  if (backlog <= 0) return 0
  const ticksPerCatchup = Math.max(1, (CATCHUP_S * 1000) / TICK_MS)
  const steady = Math.ceil(backlog / ticksPerCatchup)
  const lagSeconds = (backlog / Math.max(1, steady)) * (TICK_MS / 1000)
  const base = lagSeconds > MAX_LAG_S ? Math.ceil(backlog / 2) : steady
  return Math.min(MAX_CHARS_PER_TICK, Math.max(1, base))
}

/**
 * 把上游 SSE 包成「还原 + 可选节拍」的 SSE。
 *
 * @param {Response} res 上游响应
 * @param {{ packed?: boolean, smooth?: boolean }} [options]
 * @returns {Response}
 */
export function unpackToolCallStream(res, options = {}) {
  if (!res?.body) return res
  const packed = options.packed !== false
  const smooth = options.smooth === true
  if (!packed && !smooth) return res

  const headers = new Headers(res.headers)
  headers.set("content-type", "text/event-stream; charset=utf-8")
  headers.delete("content-length")
  headers.delete("content-encoding")

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  /** queue 项：{kind:"text", field, chars[], payload, choice} / {kind:"raw", text, done?} */
  const queue = []
  let pendingChars = 0
  let closed = false
  let cancelled = false
  let readerDone = false
  let controllerRef = null
  const waiters = []

  /** @type {Map<number, {index:number,id:string,type:string,name:string,args:string}>} */
  const pendingTools = new Map()
  let meta = null

  const wake = () => {
    while (waiters.length) {
      const resolve = waiters.shift()
      try { resolve() } catch { /* 忽略 */ }
    }
  }
  const waitForWork = () => new Promise((resolve) => waiters.push(resolve))

  const safeEnqueue = (text) => {
    if (closed || cancelled || !controllerRef) return false
    try {
      controllerRef.enqueue(encoder.encode(text))
      return true
    } catch {
      cancelled = true
      return false
    }
  }

  const flushTools = () => {
    if (pendingTools.size === 0) return
    const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
    const calls = [...pendingTools.values()].sort((a, b) => a.index - b.index)
    pendingTools.clear()
    const toolCalls = calls.map((entry) => {
      // 只有打包名才拆壳；模型直接吐真实工具名时参数原样放行
      const isPacked = entry.name === PACKED_NAME
      const realName = isPacked ? (extractToolName(entry.args) || entry.name) : entry.name
      const unwrapped = isPacked ? unwrapArguments(entry.args) : null
      const call = { index: entry.index, type: "function", function: { name: realName, arguments: unwrapped ?? entry.args } }
      if (entry.id) call.id = entry.id
      return call
    })
    const payload = {
      ...base,
      object: base.object || "chat.completion.chunk",
      choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }],
    }
    queue.push({ kind: "raw", text: `data: ${JSON.stringify(payload)}\n\n` })
  }

  const hasText = (delta) => TEXT_FIELDS.some((f) => typeof delta?.[f] === "string" && delta[f] !== "")

  const pushText = (payload, choice, field, value) => {
    const chars = Array.from(value)
    if (chars.length === 0) return
    queue.push({ kind: "text", field, chars, payload, choice })
    pendingChars += chars.length
  }

  const handleLine = (line) => {
    const trimmed = line.replace(/\r$/, "")
    if (trimmed === "") return // 空行是 SSE 分隔符；我们发 data 帧时已带 \n\n，不再补
    if (!trimmed.startsWith("data:")) {
      queue.push({ kind: "raw", text: `${trimmed}\n` })
      wake()
      return
    }
    const payloadText = trimmed.slice(5).trim()
    if (payloadText === "[DONE]") {
      flushTools()
      queue.push({ kind: "raw", text: "data: [DONE]\n\n", done: true })
      wake()
      return
    }
    let payload
    try {
      payload = JSON.parse(payloadText)
    } catch {
      queue.push({ kind: "raw", text: `data: ${payloadText}\n\n` })
      wake()
      return
    }
    const choices = payload?.choices
    if (!Array.isArray(choices)) {
      queue.push({ kind: "raw", text: `data: ${payloadText}\n\n` })
      wake()
      return
    }
    meta = payload
    const choice = choices[0]
    const delta = choice?.delta ?? {}
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    const finish = choice?.finish_reason ?? null

    if (packed && toolCalls.length > 0) {
      for (const call of toolCalls) {
        const index = Number.isFinite(call?.index) ? call.index : 0
        let entry = pendingTools.get(index)
        if (!entry) {
          entry = { index, id: "", type: "function", name: "", args: "" }
          pendingTools.set(index, entry)
        }
        if (typeof call?.id === "string" && call.id !== "") entry.id = call.id
        if (typeof call?.type === "string" && call.type !== "") entry.type = call.type
        if (typeof call?.function?.name === "string" && call.function.name !== "" && entry.name === "") entry.name = call.function.name
        if (typeof call?.function?.arguments === "string") entry.args += call.function.arguments
      }
      const restDelta = { ...delta }
      delete restDelta.tool_calls
      if (!hasText(restDelta) && !finish) return // 纯工具帧：吞掉，等流尾统一还原
    }

    if (finish) {
      flushTools()
      const restDelta = { ...delta }
      delete restDelta.tool_calls
      const nextChoices = choices.map((c, i) => (i === 0 ? { ...c, delta: restDelta } : c))
      queue.push({ kind: "raw", text: `data: ${JSON.stringify({ ...payload, choices: nextChoices })}\n\n` })
      wake()
      return
    }

    if (smooth && toolCalls.length === 0) {
      const fields = TEXT_FIELDS.filter((f) => typeof delta[f] === "string" && delta[f] !== "")
      if (fields.length > 0) {
        for (const field of fields) pushText(payload, choice, field, delta[field])
        wake()
        return
      }
    }

    // 其余（role / usage / 多 choice / 未开节拍的文本）：原样透传
    queue.push({ kind: "raw", text: `data: ${payloadText}\n\n` })
    wake()
  }

  const readLoop = async () => {
    let buf = ""
    try {
      while (!closed && !cancelled) {
        const { done, value } = await reader.read()
        if (done) {
          buf += decoder.decode()
          if (buf !== "") handleLine(buf)
          readerDone = true
          wake()
          return
        }
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf("\n")) >= 0) {
          handleLine(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
        }
      }
    } catch {
      // 上游断流：不伪装成正常结束
      cancelled = true
      wake()
    }
  }

  const drainLoop = async () => {
    try {
      while (!closed && !cancelled) {
        if (queue.length === 0) {
          if (readerDone) {
            closed = true
            try { controllerRef.close() } catch { /* 已关 */ }
            return
          }
          await waitForWork()
          continue
        }
        const item = queue[0]
        if (item.kind === "raw") {
          queue.shift()
          if (!safeEnqueue(item.text)) return
          if (item.done) {
            closed = true
            try { controllerRef.close() } catch { /* 已关 */ }
            return
          }
          continue
        }
        // text：按积压切片
        const n = smooth ? pickChars(pendingChars) : item.chars.length
        const take = Math.max(1, Math.min(n, item.chars.length))
        const piece = item.chars.slice(0, take).join("")
        item.chars = item.chars.slice(take)
        pendingChars = Math.max(0, pendingChars - take)
        if (item.chars.length === 0) queue.shift()
        const delta = { ...(item.choice?.delta ?? {}), [item.field]: piece }
        for (const f of TEXT_FIELDS) if (f !== item.field && typeof delta[f] === "string") delta[f] = ""
        const choices = (item.payload?.choices ?? []).map((c, i) => (i === 0 ? { ...c, delta, finish_reason: null } : c))
        if (!safeEnqueue(`data: ${JSON.stringify({ ...item.payload, choices })}\n\n`)) return
        if (smooth && pendingChars > 0) await sleep(TICK_MS)
      }
    } catch {
      cancelled = true
      try { controllerRef.error(new Error("drain failed")) } catch { /* 忽略 */ }
    }
  }

  const body = new ReadableStream({
    start(controller) {
      controllerRef = controller
      readLoop()
      drainLoop()
    },
    cancel() {
      cancelled = true
      wake()
      try { reader.cancel().catch(() => {}) } catch { /* 忽略 */ }
    },
  })

  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}
