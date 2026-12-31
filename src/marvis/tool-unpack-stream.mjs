// 打包工具调用的流式还原（补上游 0.18.0-build 20261231 的洞）
//
// 上游把全部工具打包成一个 `invoke_mcp_tool` 发给网关（规避 ≥3 个工具名时的白名单校验），
// 响应侧想把 tool_calls 还原成用户原始工具名。但它的流式实现有两个致命细节：
//   ① 名字只在第一个分片出现（`name:"invoke_mcp_tool"`, `arguments:""`），真实 tool_name
//      要等后面的 arguments 增量才拼得出来 —— 那一刻已经错过了改名时机；
//   ② 就算改了名，arguments 仍然裹着 `{"tool_name":...,"arguments":{...}}` 外壳，
//      没拆开，宿主拿到的参数是错的。
// 结果就是 DSH 收到 `unknown tool "invoke_mcp_tool"`，看起来像“工具目录断了”。
//
// 这里改成：先把所有 tool_call 分片缓冲下来（其余帧原样透传，正文/思考照常流），
// 等 finish_reason 或 [DONE] 到齐，再一次性发出还原好的真实工具名 + 拆壳后的参数。

const PACKED_NAME = "invoke_mcp_tool"

// 正文/思考的「吐字节拍」：上游常把几十个 SSE 事件攒成一坨砸下来，界面就一段一段跳。
// 这里把文本 delta 切成小片按固定节拍发；首片立即发（不增加首字延迟）。
// 默认不做节拍（不改变现有时延体验）；设 MARVIS_STREAM_SMOOTH=1 开启，=0 或不设都关闭。
const SMOOTH_BY_DEFAULT = () => String(process.env.MARVIS_STREAM_SMOOTH ?? "").trim() === "1"
const PACE = {
  content: { chars: 2, intervalMs: 12 },
  reasoning: { chars: 8, intervalMs: 10 },
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
const TEXT_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "content"]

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
 * 把上游 SSE 包成「还原后的 SSE」。只处理打包工具；没打包时调用方不该走这里。
 *
 * @param {Response} res 上游响应
 * @param {{ packed?: boolean }} [options]
 * @returns {Response}
 */
export function unpackToolCallStream(res, options = {}) {
  if (!res?.body) return res
  // packed=false 时不做工具拆包，但正文/思考照样可以平滑
  const packed = options.packed !== false
  const headers = new Headers(res.headers)
  headers.set("content-type", "text/event-stream; charset=utf-8")
  headers.delete("content-length")
  headers.delete("content-encoding")

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buf = ""
  const smooth = options.smooth === undefined ? SMOOTH_BY_DEFAULT() : Boolean(options.smooth)
  let nextAt = 0
  /** @type {Map<number, {index:number,id:string,type:string,name:string,args:string}>} */
  const pending = new Map()
  let meta = null // 最近一个带 choices 的 payload，用来拼还原帧的公共字段

  const flush = (controller) => {
    if (pending.size === 0) return
    const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
    const calls = [...pending.values()].sort((a, b) => a.index - b.index)
    pending.clear()
    const toolCalls = calls.map((entry) => {
      // 只有打包名才拆壳。模型有时直接吐真实工具名（write/pwsh/...），
      // 那时参数就是该工具自己的 JSON，绝不能再去拆 {tool_name, arguments}，
      // 否则会把正常参数当「没有 arguments」丢成 {}（2026-12-31 20:25 那次事故）。
      const isPacked = entry.name === PACKED_NAME
      const realName = isPacked ? (extractToolName(entry.args) || entry.name) : entry.name
      const unwrapped = isPacked ? unwrapArguments(entry.args) : null
      const call = {
        index: entry.index,
        type: "function",
        function: { name: realName, arguments: unwrapped ?? entry.args },
      }
      if (entry.id) call.id = entry.id
      return call
    })
    const payload = {
      ...base,
      object: base.object || "chat.completion.chunk",
      choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }],
    }
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
  }

  const handleLine = async (line, controller) => {
    const trimmed = line.replace(/\r$/, "")
    if (!trimmed.startsWith("data:")) {
      // 注释 / event / 空行：原样透传（空行是 SSE 分隔符，不能丢）
      controller.enqueue(encoder.encode(`${trimmed}\n`))
      return
    }
    const payloadText = trimmed.slice(5).trim()
    if (payloadText === "[DONE]") {
      flush(controller)
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      return
    }
    let payload
    try {
      payload = JSON.parse(payloadText)
    } catch {
      controller.enqueue(encoder.encode(`${trimmed}\n`))
      return
    }
    const choices = payload?.choices
    if (!Array.isArray(choices)) {
      controller.enqueue(encoder.encode(`${trimmed}\n`))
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
        let entry = pending.get(index)
        if (!entry) {
          entry = { index, id: "", type: "function", name: "", args: "" }
          pending.set(index, entry)
        }
        if (typeof call?.id === "string" && call.id !== "") entry.id = call.id
        if (typeof call?.type === "string" && call.type !== "") entry.type = call.type
        if (typeof call?.function?.name === "string" && call.function.name !== "") {
          // 名字分片可能重复出现，取第一次的壳名即可（真实名在 arguments 里）
          if (entry.name === "") entry.name = call.function.name
        }
        if (typeof call?.function?.arguments === "string") entry.args += call.function.arguments
      }
      // 这一帧只带工具调用就把整帧吞掉；若同时带正文/思考，去掉 tool_calls 后照常发
      const restDelta = { ...delta }
      delete restDelta.tool_calls
      const hasRest = Object.keys(restDelta).some((key) => {
        const value = restDelta[key]
        return typeof value === "string" ? value !== "" : value !== null && value !== undefined
      })
      if (!hasRest && !finish) return
    }

    if (finish) {
      flush(controller)
      const restDelta = { ...delta }
      delete restDelta.tool_calls
      const nextChoices = choices.map((c, i) => (i === 0 ? { ...c, delta: restDelta } : c))
      const out = { ...payload, choices: nextChoices }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(out)}\n\n`))
      return
    }

    if (packed && toolCalls.length > 0) {
      const restDelta = { ...delta }
      delete restDelta.tool_calls
      const hasRest = Object.keys(restDelta).some((key) => {
        const value = restDelta[key]
        return typeof value === "string" ? value !== "" : value !== null && value !== undefined
      })
      if (hasRest) {
        const nextChoices = choices.map((c, i) => (i === 0 ? { ...c, delta: restDelta } : c))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...payload, choices: nextChoices })}\n\n`))
      }
      return
    }

    // 文本 delta：切成小片按节拍发（工具调用、role、usage 等帧不受影响）
    const textFields = toolCalls.length === 0
      ? TEXT_FIELDS.filter((field) => typeof delta[field] === "string" && delta[field] !== "")
      : []
    if (smooth && textFields.length > 0) {
      for (let fi = 0; fi < textFields.length; fi++) {
        const field = textFields[fi]
        const isLastField = fi === textFields.length - 1
        const kind = field === "content" ? "content" : "reasoning"
        const pace = PACE[kind]
        const chars = Array.from(delta[field])
        for (let i = 0; i < chars.length; i += pace.chars) {
          const piece = chars.slice(i, i + pace.chars).join("")
          const isLastPiece = i + pace.chars >= chars.length
          const pieceDelta = { ...delta }
          for (const other of textFields) if (other !== field) pieceDelta[other] = ""
          pieceDelta[field] = piece
          const now = Date.now()
          if (nextAt > now) await sleep(nextAt - now)
          const pieceChoices = choices.map((c, idx) => idx === 0
            ? { ...c, delta: pieceDelta, finish_reason: isLastField && isLastPiece ? finish : null }
            : c)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...payload, choices: pieceChoices })}\n\n`))
          nextAt = Math.max(now, nextAt) + pace.intervalMs
        }
      }
      return
    }

    controller.enqueue(encoder.encode(`${trimmed}\n`))
  }

  const stream = res.body.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      buf += decoder.decode(chunk, { stream: true })
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        await handleLine(line, controller)
      }
    },
    async flush(controller) {
      buf += decoder.decode()
      if (buf !== "") await handleLine(buf, controller)
      flush(controller)
    },
  }))

  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}
