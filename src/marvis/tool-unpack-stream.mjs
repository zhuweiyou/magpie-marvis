// 可选「吐字节拍」（stream_smooth）
//
// 上游常把几十个 SSE 事件攒成一坨砸下来，界面一段一段跳。开启后只切分
// `delta.content` / `delta.reasoning*`，其余帧原样透传；节拍按「当前积压」
// 自适应（每拍发 backlog / CATCHUP 那么多字），积压多就快、少就慢。

const TEXT_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "content"]

/**
 * 每 TICK_MS 唤醒一次，目标是让显示滞后稳定在 CATCHUP_S 秒。
 * 单拍上限 MAX_CHARS_PER_TICK 是吞吐天花板：12,000 字/秒，
 * 也就是积压超过 CATCHUP_S * 12000 ≈ 9600 字时，滞后会开始超过 CATCHUP_S（10 万字实测约 8.3 秒）。
 */
const TICK_MS = 20
const CATCHUP_S = 0.8
const MAX_CHARS_PER_TICK = 240

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * 这一拍发多少字：积压 N 字、希望 CATCHUP_S 秒内追平，则每拍发 N / (CATCHUP_S / TICK_MS)。
 * 上限 MAX_CHARS_PER_TICK；积压再大也只是贴着上限跑，不会让单帧过大。
 */
export function pickChars(backlog) {
  if (backlog <= 0) return 0
  const ticksPerCatchup = Math.max(1, (CATCHUP_S * 1000) / TICK_MS)
  const steady = Math.ceil(backlog / ticksPerCatchup)
  return Math.min(MAX_CHARS_PER_TICK, Math.max(1, steady))
}

/**
 * 把上游 SSE 包上一层可选「吐字节拍」。
 *
 * @param {Response} res 上游响应
 * @param {{ smooth?: boolean }} [options]
 * @returns {Response}
 */
export function unpackToolCallStream(res, options = {}) {
  if (!res?.body) return res
  const smooth = options.smooth === true
  if (!smooth) return res

  const headers = new Headers(res.headers)
  headers.set("content-type", "text/event-stream; charset=utf-8")
  headers.delete("content-length")
  headers.delete("content-encoding")

  const reader = res.body.getReader()
  // 错误本身由 readLoop / drainLoop 处理并传播；这里只兜住 reader.closed 迟到的
  // rejection（客户端取消或断流后 read() 悬着再 reject），避免 unhandled rejection。
  reader.closed.catch(() => {})
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  /** queue 项：{kind:"text", field, chars[], payload, choice} / {kind:"raw", text, done?} */
  const queue = []
  let pendingChars = 0
  let closed = false
  let cancelled = false
  let readerDone = false
  /** 上游读失败时存这里：不能伪装成正常结束，要用 controller.error() 传给下游 */
  let streamError = null
  let controllerRef = null
  const waiters = []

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
      // 写不进去说明下游已经没了：顺手把上游读也停掉，别让它空转
      try { reader.cancel().catch(() => {}) } catch { /* 忽略 */ }
      return false
    }
  }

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
    const choice = choices[0]
    const delta = choice?.delta ?? {}
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    const finish = choice?.finish_reason ?? null

    if (finish) {
      // 含 tool_calls 的 finish 帧原样透传（文本桥接解析出的 tool_calls 与 finish_reason
      // 往往在同一帧里，剥掉就吞了整个工具调用）
      queue.push({ kind: "raw", text: `data: ${payloadText}\n\n` })
      wake()
      return
    }

    // 多 choice 一律原样透传：切片只会替换首 choice 的 delta，其余 choice 的正文
    // 会跟着每个切片重复下发，所以这里不做节拍。
    if (smooth && toolCalls.length === 0 && choices.length === 1) {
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
    } catch (err) {
      // 上游断流：不伪装成正常结束。记下错误，交给 drainLoop 用 controller.error() 传下去
      // （手写 reader 后 pipeThrough 那种自动传播没有了，光设 cancelled 会让流停在半开状态）。
      // 注意不能设 cancelled：那个标志会挡住剩余正文的下发，也会让 drainLoop 提前收工；
      // 已经收到的正文应该先放完，再 error。
      streamError = err instanceof Error ? err : new Error(String(err))
      wake()
    }
  }

  const drainLoop = async () => {
    try {
      while (!closed) {
        if (queue.length === 0) {
          if (streamError) {
            closed = true
            try { controllerRef.error(streamError) } catch { /* 已关 */ }
            return
          }
          if (cancelled) {
            closed = true
            try { controllerRef.close() } catch { /* 下游已取消 */ }
            return
          }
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
        // 节拍：队列里还有东西就等一拍，避免同一毫秒里连发两片（成对抖动）
        if (smooth && (pendingChars > 0 || queue.length > 0)) await sleep(TICK_MS)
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
