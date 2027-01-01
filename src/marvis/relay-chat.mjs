// OpenAI 兼容层 —— 把 /chat/completions 请求走云端 WS relay（agent.run）。
//
// 现状：**无状态**。把 messages 摊平成**一条**文本 message 发给 agent.run（每次新建会话），
// 云端按文本里的对话记录理解上下文；带 tools 时沿用 HTTP 路径的文本桥接（buildBridgeBody）：
//   · 历史 assistant.tool_calls → <tool_call>…</tool_call> 文本、role:tool → 【工具结果 …】（flattenToolHistory）
//   · 工具定义 + 协议拼到最后一条 user 末尾（buildBridgeBody 里的 injectBridgePrompt）
//   · 云端回复的 <tool_call> 文本 → parseBridgedToolCalls → 标准 OpenAI tool_calls
// 这些在 WS 上实测过：模型会按协议输出 <tool_call>，下一轮把 【工具结果 …】 当 user 消息发回去能得到最终回答。
//
// ⚠ WS agent.run 没有 model / system / tools 字段：模型由服务端默认路由决定（请求里的 model 不生效），
//   系统提示也改不了（云端 agent 自带 system prompt）。
//
// 流式：云端 TEXT_MESSAGE_PROGRESS 只有 charCount 没有正文，全文在 TEXT_MESSAGE_END 才有
// → 响应头和 role 帧立刻发出（不等整轮结束），正文拿到全文后整段 spit（不是逐 token）；
//   loader 开了 stream_smooth 时会再走节拍层切成小片（假打字）。
//
// 开关：loader 里 MARVIS_WS_RELAY=1 时走本模块（见 src/hooks/loader.mjs）。

import { randomUUID } from "node:crypto"
import { runAgentTurn } from "./relay.mjs"
import { buildBridgeBody, flattenToolHistory, parseBridgedToolCalls, textOf } from "./tool-bridge.mjs"
import { normalizeTools } from "./tool-schema.mjs"
import { freshQimei36 } from "./fingerprint.mjs"

/** OpenAI messages → 一条 agent.run 的 message 文本（【用户】/【助手】分段） */
export function serializeRelayMessages(messages) {
  const parts = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue
    const text = textOf(m.content)
    if (!text) continue
    const label = m.role === "assistant" ? "【助手】" : "【用户】"
    parts.push(`${label}\n${text}`)
  }
  return parts.join("\n\n")
}

/**
 * 构造 agent.run 的 message：
 *   - 带 tools → buildBridgeBody（摊平历史 + 注入桥接协议），用它的 messages
 *   - 不带 tools → flattenToolHistory（清洗残留 tool 结构）
 *   - 序列化成一条文本
 */
export function buildRelayRequestMessage(json) {
  if (!json || typeof json !== "object") return ""
  // loader 的 relay 分支在 normalizeTools 之前，这里补一次（parameters 缺 type:"object" / 空 parameters）
  const input = Array.isArray(json.tools) ? { ...json, tools: normalizeTools(json.tools) } : json
  const bridged = buildBridgeBody(input)
  const messages = bridged ? bridged.messages : flattenToolHistory(input.messages ?? [], input.tools ?? [])
  return serializeRelayMessages(messages)
}

function mapUsage(usage) {
  if (!usage || typeof usage !== "object") return null
  const prompt = Number(usage.input_tokens ?? 0)
  const completion = Number(usage.output_tokens ?? 0)
  const total = Number(usage.total_tokens ?? prompt + completion)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
}

function splitBridged(text, tools) {
  if (Array.isArray(tools) && tools.length) {
    const parsed = parseBridgedToolCalls(text, tools)
    return { calls: parsed.calls ?? [], rest: parsed.rest ?? "" }
  }
  return { calls: [], rest: text }
}

function toolCallsOf(calls) {
  return calls.map((c, index) => ({
    index,
    id: `call_${String(index + 1).padStart(24, "0")}`,
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
  }))
}

/** 非流式：chat.completion JSON */
export function buildRelayChatCompletion({ id, created, model, text, tools, usage }) {
  const { calls, rest } = splitBridged(text, tools)
  const message = { role: "assistant", content: calls.length ? rest || null : text }
  if (calls.length) {
    message.tool_calls = toolCallsOf(calls).map(({ index, ...tc }) => tc)
  }
  const out = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : "stop" }],
  }
  const u = mapUsage(usage)
  if (u) out.usage = u
  return out
}

function sse(obj) {
  return `data: ${typeof obj === "string" ? obj : JSON.stringify(obj)}\n\n`
}

/** 流式：SSE 文本（拿到全文后一次性吐出角色帧 + 正文/工具调用帧 + finish + [DONE]） */
export function buildRelaySse({ id, created, model, text, tools, usage, includeUsage, withRole = true }) {
  const base = { id, object: "chat.completion.chunk", created, model }
  const out = []
  if (withRole) {
    out.push(sse({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }))
  }
  const { calls, rest } = splitBridged(text, tools)
  if (calls.length) {
    out.push(
      sse({
        ...base,
        choices: [{ index: 0, delta: { tool_calls: toolCallsOf(calls) }, finish_reason: "tool_calls" }],
      }),
    )
    if (rest) out.push(sse({ ...base, choices: [{ index: 0, delta: { content: rest }, finish_reason: null }] }))
  } else {
    out.push(sse({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }))
    out.push(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }))
  }
  if (includeUsage) {
    const u = mapUsage(usage)
    if (u) out.push(sse({ ...base, choices: [], usage: u }))
  }
  out.push("data: [DONE]\n\n")
  return out.join("")
}

function errorResponse(status, code, message) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/**
 * 处理一次 /chat/completions 的 WS relay 请求。
 *
 * @param {{openid:string,accessToken:string,guid:string,loginType?:string}} creds
 * @param {object} json 请求体（已 parse）
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.qimei36] 测试用：直接给 qimei；不给则现申请（freshQimei36）
 * @returns {Promise<Response>}
 */
export async function relayChatResponse(creds, json, opts = {}) {
  let message
  try {
    message = buildRelayRequestMessage(json)
  } catch (err) {
    return errorResponse(400, "invalid_request", `消息构造失败：${err?.message ?? err}`)
  }
  if (!String(message ?? "").trim()) {
    return errorResponse(400, "invalid_request", "请求里没有可发送的 messages 内容")
  }

  let qimei36 = opts.qimei36
  const ensureQimei = async () => {
    if (!qimei36) qimei36 = await (opts.qimeiProvider ?? freshQimei36)()
    return qimei36
  }

  const model = String(json?.model ?? opts.model ?? "marvis")
  const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`
  const created = Math.floor(Date.now() / 1000)
  const tools = Array.isArray(json?.tools) ? json.tools : undefined
  const includeUsage = Boolean(json?.stream_options?.include_usage)

  if (json?.stream) {
    // 流式：先立刻把响应头和 role 帧发出去（agent 轮次可能几十秒，别让客户端干等首字节），
    // 正文等云端 END 整段到达后再发（协议 end-content-v1：PROGRESS 只有 charCount）。
    let q
    try {
      q = await ensureQimei()
    } catch (err) {
      if (opts.signal?.aborted || err?.name === "AbortError") throw err
      return errorResponse(502, "relay_failed", `WS relay 失败：${err?.message ?? err}`)
    }
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        const push = (s) => {
          try {
            controller.enqueue(encoder.encode(s))
          } catch {
            /* 流已关 */
          }
        }
        const close = () => {
          try {
            controller.close()
          } catch {
            /* 已关 */
          }
        }
        push(
          sse({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          }),
        )
        runAgentTurn(creds, {
          qimei36: q,
          message,
          signal: opts.signal,
          fetchImpl: opts.fetchImpl,
          WebSocketImpl: opts.WebSocketImpl,
          timeoutMs: opts.timeoutMs,
        })
          .then((result) => {
            push(
              buildRelaySse({
                id,
                created,
                model,
                text: String(result.text ?? ""),
                tools,
                usage: result.usage,
                includeUsage,
                withRole: false,
              }),
            )
            close()
          })
          .catch((err) => {
            if (opts.signal?.aborted || err?.name === "AbortError") {
              close()
              return
            }
            push(
              sse({
                error: { type: "upstream_error", code: "relay_failed", message: `WS relay 失败：${err?.message ?? err}` },
              }),
            )
            push("data: [DONE]\n\n")
            close()
          })
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    })
  }

  let result
  try {
    const q = await ensureQimei()
    result = await runAgentTurn(creds, {
      qimei36: q,
      message,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      WebSocketImpl: opts.WebSocketImpl,
      timeoutMs: opts.timeoutMs,
    })
  } catch (err) {
    if (opts.signal?.aborted || err?.name === "AbortError") throw err
    return errorResponse(502, "relay_failed", `WS relay 失败：${err?.message ?? err}`)
  }

  const completion = buildRelayChatCompletion({
    id,
    created,
    model,
    text: String(result.text ?? ""),
    tools,
    usage: result.usage,
  })
  return new Response(JSON.stringify(completion), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

export { errorResponse as relayErrorResponse }
