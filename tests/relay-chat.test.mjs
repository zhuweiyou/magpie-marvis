import test from "node:test"
import assert from "node:assert/strict"

import {
  buildRelayRequestMessage,
  buildRelayChatCompletion,
  buildRelaySse,
  relayChatResponse,
} from "../src/marvis/relay-chat.mjs"
import { _resetRelayCaches } from "../src/marvis/relay.mjs"

const ACCT = {
  openid: "00112233445566778899aabbccddeeff",
  accessToken: "mv_test_token",
  guid: "e100d52c1868239a1ed8c26a5548859a",
  loginType: "1",
}
const QIMEI = "00112233445566778899aabbccddeeff0011"
const TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "查天气",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  },
]

function b64(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64")
}

class FakeWebSocket {
  static instances = []
  constructor(url, opts) {
    this.url = url
    this.opts = opts
    this.sent = []
    FakeWebSocket.instances.push(this)
  }
  send(s) {
    this.sent.push(JSON.parse(s))
  }
  close() {}
  emit(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
}

function fakeFetch() {
  return async (url) => {
    if (String(url).endsWith("/v3/marvis_device_report")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 })
    }
    if (String(url).endsWith("/v3/marvis_create_longlink_session")) {
      return new Response(
        JSON.stringify({
          ret_code: 0,
          msg: "ok",
          session_id: "sid",
          session_token: "tok",
          ws_url: "wss://ws.example.invalid/ws",
          expire_ts: 1,
        }),
        { status: 200 },
      )
    }
    throw new Error(`unexpected fetch ${url}`)
  }
}

async function waitForSocket() {
  for (let i = 0; i < 100; i++) {
    if (FakeWebSocket.instances.length) return FakeWebSocket.instances.at(-1)
    await new Promise((r) => setTimeout(r, 0))
  }
  throw new Error("no FakeWebSocket")
}

function reply(ws, text) {
  ws.onopen?.()
  ws.emit({
    cmd: "ack",
    payload: { event: "agent.run", type: "ack", data: { ok: true, conversation_id: "conv_1", response_id: "resp_1" } },
  })
  ws.emit({
    cmd: "stream",
    chunks: [
      b64({ event: "subscription.ready", data: { recovery: false } }),
      b64({ event: "ag_ui_event", data: { type: "TEXT_MESSAGE_END", content: text } }),
      b64({ event: "subscription.end", data: { terminal: true } }),
    ],
  })
}

test("buildRelayRequestMessage：无 tools 单条 user → 【用户】文本", () => {
  const msg = buildRelayRequestMessage({ messages: [{ role: "user", content: "你好" }] })
  assert.equal(msg, "【用户】\n你好")
})

test("buildRelayRequestMessage：多轮 → 【用户】/【助手】分段", () => {
  const msg = buildRelayRequestMessage({
    messages: [
      { role: "user", content: "记住 42" },
      { role: "assistant", content: "好" },
      { role: "user", content: "多少？" },
    ],
  })
  assert.equal(msg, "【用户】\n记住 42\n\n【助手】\n好\n\n【用户】\n多少？")
})

test("buildRelayRequestMessage：带 tools 注入桥接协议", () => {
  const msg = buildRelayRequestMessage({
    tools: TOOLS,
    messages: [{ role: "user", content: "北京天气？" }],
  })
  assert.ok(msg.includes("【工具调用协议】"))
  assert.ok(msg.includes("### get_weather"))
  assert.ok(msg.includes("北京天气？"))
})

test("buildRelayRequestMessage：工具 schema 缺 type 时补 type:object", () => {
  const msg = buildRelayRequestMessage({
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "查天气",
          parameters: { properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ],
    messages: [{ role: "user", content: "北京天气？" }],
  })
  assert.match(msg, /### get_weather[\s\S]*"type":"object"/)
})

test("buildRelayRequestMessage：历史 tool_calls / tool 结果摊平", () => {
  const msg = buildRelayRequestMessage({
    tools: TOOLS,
    messages: [
      { role: "user", content: "北京天气？" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "北京：晴，25℃" },
    ],
  })
  assert.ok(msg.includes('<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>'))
  assert.ok(msg.includes("【工具结果 get_weather】"))
  assert.ok(msg.includes("北京：晴，25℃"))
})

test("buildRelayChatCompletion：普通正文", () => {
  const c = buildRelayChatCompletion({
    id: "x",
    created: 1,
    model: "m",
    text: "收到",
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  })
  assert.equal(c.object, "chat.completion")
  assert.equal(c.choices[0].message.content, "收到")
  assert.equal(c.choices[0].finish_reason, "stop")
  assert.deepEqual(c.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
})

test("buildRelayChatCompletion：<tool_call> 文本 → 标准 tool_calls", () => {
  const c = buildRelayChatCompletion({
    id: "x",
    created: 1,
    model: "m",
    text: '<tool_call>{"name": "get_weather", "arguments": {"city": "北京"}}</tool_call>',
    tools: TOOLS,
  })
  const msg = c.choices[0].message
  assert.equal(c.choices[0].finish_reason, "tool_calls")
  assert.equal(msg.content, null)
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { city: "北京" })
})

test("buildRelaySse：role → content → finish → [DONE]", () => {
  const sse = buildRelaySse({ id: "x", created: 1, model: "m", text: "收到" })
  const lines = sse.split("\n\n").filter(Boolean)
  assert.equal(lines.length, 4)
  assert.match(lines[0], /"role":"assistant"/)
  assert.match(lines[1], /"content":"收到"/)
  assert.match(lines[2], /"finish_reason":"stop"/)
  assert.equal(lines[3], "data: [DONE]")
})

test("relayChatResponse：走通 WS relay 返回 chat.completion", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const p = relayChatResponse(
    ACCT,
    { model: "marvis/test", messages: [{ role: "user", content: "你好" }], stream: false },
    { qimei36: QIMEI, fetchImpl: fakeFetch(), WebSocketImpl: FakeWebSocket, timeoutMs: 5000 },
  )
  const ws = await waitForSocket()
  reply(ws, "你好呀")
  const res = await p
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "你好呀")
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.model, "marvis/test")
})

test("relayChatResponse：stream:true 返回 SSE", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const p = relayChatResponse(
    ACCT,
    { model: "marvis/test", messages: [{ role: "user", content: "你好" }], stream: true },
    { qimei36: QIMEI, fetchImpl: fakeFetch(), WebSocketImpl: FakeWebSocket, timeoutMs: 5000 },
  )
  const ws = await waitForSocket()
  reply(ws, "你好呀")
  const res = await p
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
  const body = await res.text()
  assert.ok(body.includes('"content":"你好呀"'))
  assert.ok(body.includes("data: [DONE]"))
})

test("relayChatResponse：stream:true 立即返回 role 帧，正文等 WS 完成后再到", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const res = await relayChatResponse(
    ACCT,
    { model: "marvis/test", messages: [{ role: "user", content: "你好" }], stream: true },
    { qimei36: QIMEI, fetchImpl: fakeFetch(), WebSocketImpl: FakeWebSocket, timeoutMs: 5000 },
  )
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const first = dec.decode((await reader.read()).value)
  assert.match(first, /"role":"assistant"/)
  assert.ok(!first.includes("你好呀"))

  const ws = await waitForSocket()
  reply(ws, "你好呀")
  let rest = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    rest += dec.decode(value, { stream: true })
  }
  assert.ok(rest.includes('"content":"你好呀"'))
  assert.ok(rest.includes("data: [DONE]"))
})

test("relayChatResponse：流已开始后 subscription.error → SSE error 帧 + [DONE]", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const res = await relayChatResponse(
    ACCT,
    { model: "marvis/test", messages: [{ role: "user", content: "你好" }], stream: true },
    { qimei36: QIMEI, fetchImpl: fakeFetch(), WebSocketImpl: FakeWebSocket, timeoutMs: 5000 },
  )
  const ws = await waitForSocket()
  ws.onopen?.()
  ws.emit({
    cmd: "ack",
    payload: { event: "agent.run", type: "ack", data: { ok: true, conversation_id: "conv_e", response_id: "resp_e" } },
  })
  ws.emit({
    cmd: "stream",
    chunks: [b64({ event: "subscription.error", data: { code: "RECOVERY_REQUIRED", reason: "OPERATION_REJECTED" } })],
  })
  const body = await res.text()
  assert.ok(body.includes('"code":"relay_failed"'))
  assert.ok(body.includes("data: [DONE]"))
})
