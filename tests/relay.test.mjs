import test from "node:test"
import assert from "node:assert/strict"

import {
  buildAgentRunFrame,
  decodeRelayChunks,
  runAgentTurn,
  _resetRelayCaches,
} from "../src/marvis/relay.mjs"
import { macBusInfo, mintMacUskey } from "../src/fingerprint/mac-uskey.mjs"

const ACCT = {
  openid: "00112233445566778899aabbccddeeff",
  accessToken: "mv_test_token",
  guid: "e100d52c1868239a1ed8c26a5548859a",
  loginType: "1",
}
const QIMEI = "00112233445566778899aabbccddeeff0011"

function b64(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64")
}

class FakeWebSocket {
  static instances = []
  constructor(url, opts) {
    this.url = url
    this.opts = opts
    this.sent = []
    this.closed = false
    FakeWebSocket.instances.push(this)
  }
  send(s) {
    this.sent.push(JSON.parse(s))
  }
  close() {
    this.closed = true
  }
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
          ret_msg: "ok",
          session_id: "sid-1",
          session_token: "tok-1",
          ws_url: "wss://ws.example.invalid/subscribe/ws",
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

test("buildAgentRunFrame：新会话（uskey_version=3, new_conversation）", () => {
  const { frame, uskeyNonce } = buildAgentRunFrame({
    acct: ACCT,
    qimei36: QIMEI,
    message: "你好",
    uskeyNonce: "nonce-1",
    uskey: "u".repeat(376),
    nowMs: 1798774161000,
    msgId: "m-1",
    requestId: "r-1",
    traceId: "mac-0000000000000000",
  })
  assert.equal(frame.cmd, "biz")
  assert.equal(uskeyNonce, "nonce-1")
  assert.equal(frame.ext_meta.uskey_version, "3")
  assert.equal(frame.ext_meta.uskey_nonce, "nonce-1")
  assert.equal(frame.ext_meta.uskey, "u".repeat(376))
  assert.equal(frame.ext_meta.qimei36, QIMEI)
  assert.equal(frame.ext_meta.originalLoginType, "QC")
  assert.equal(frame.ts, 1798774161)
  const inner = frame.payload.payload
  assert.equal(inner.new_conversation, true)
  assert.equal(inner.conversation_id, undefined)
  assert.equal(inner.client_request_id, undefined)
  assert.equal(inner.login.loginType, "6")
  assert.equal(inner.login.openid, ACCT.openid)
  assert.equal(inner.metadata.client_qimei36, QIMEI)
})

test("buildAgentRunFrame：续聊（uskey_version=2 + conversation_id + client_request_id）", () => {
  const { frame } = buildAgentRunFrame({
    acct: ACCT,
    qimei36: QIMEI,
    message: "继续",
    conversationId: "conv_x",
    uskeyNonce: "nonce-2",
    uskey: "v".repeat(376),
  })
  assert.equal(frame.ext_meta.uskey_version, "2")
  const inner = frame.payload.payload
  assert.equal(inner.conversation_id, "conv_x")
  assert.equal(typeof inner.client_request_id, "string")
  assert.equal(inner.new_conversation, undefined)
})

test("buildAgentRunFrame：不传 uskey 时现签，与 macBusInfo/mintMacUskey 一致", () => {
  const rnd8 = Buffer.from("0102030405060708", "hex")
  const prefix = Buffer.from("a1b2c3d4", "hex")
  const { frame } = buildAgentRunFrame({
    acct: ACCT,
    qimei36: QIMEI,
    message: "你好",
    uskeyNonce: "nonce-3",
    nowMs: 1798774161000,
    rnd8,
    prefix,
  })
  const expected = mintMacUskey({
    qimei36: QIMEI,
    busInfo: macBusInfo({ openid: ACCT.openid, nonce: "nonce-3", message: "你好" }),
    nowMs: 1798774161000,
    rnd8,
    prefix,
  })
  assert.equal(frame.ext_meta.uskey, expected)
  assert.equal(frame.ext_meta.uskey.length, 376)
})

test("decodeRelayChunks：base64 解码，坏块跳过", () => {
  const out = decodeRelayChunks([
    b64({ event: "subscription.ready", data: { recovery: false } }),
    "!!!not-base64!!!",
    b64({ event: "ag_ui_event", data: { type: "TEXT_MESSAGE_END", content: "收到" } }),
  ])
  assert.equal(out.length, 2)
  assert.equal(out[1].data.content, "收到")
})

test("runAgentTurn：ack → subscribe + responses.get → stream → 正文", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const p = runAgentTurn(ACCT, {
    qimei36: QIMEI,
    message: "你好",
    fetchImpl: fakeFetch(),
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 5000,
  })
  const ws = await waitForSocket()
  assert.match(ws.url, /v=3&action=agent\.run&marvis_id=00112233445566778899aabbccddeeff$/)
  assert.equal(ws.opts.headers["marvis-ll_session_id"], "sid-1")
  assert.equal(ws.opts.headers["marvis-ll_session_token"], "tok-1")

  ws.onopen?.()
  const run = ws.sent[0]
  assert.equal(run.payload.event, "agent.run")
  assert.equal(run.payload.payload.message, "你好")
  assert.equal(run.ext_meta.qimei36, QIMEI)

  ws.emit({
    cmd: "ack",
    payload: {
      event: "agent.run",
      type: "ack",
      data: { ok: true, conversation_id: "conv_1", response_id: "resp_1", status: "accepted" },
      requestId: run.payload.requestId,
    },
  })
  assert.equal(ws.sent[1].payload.event, "conversation.subscribe")
  assert.equal(ws.sent[1].payload.payload.conversation_id, "conv_1")
  assert.equal(ws.sent[2].payload.event, "agent.action")
  assert.equal(ws.sent[2].payload.payload.action, "responses.get")

  ws.emit({
    cmd: "stream",
    chunks: [
      b64({ event: "subscription.ready", data: { recovery: false }, conversation_id: "conv_1", response_id: "resp_1" }),
      b64({ event: "ag_ui_event", data: { type: "TEXT_MESSAGE_END", content: "收到" } }),
      b64({ event: "subscription.end", data: { terminal: true } }),
    ],
  })
  const res = await p
  assert.equal(res.conversationId, "conv_1")
  assert.equal(res.responseId, "resp_1")
  assert.equal(res.text, "收到")
})

test("runAgentTurn：subscription.error 直接 reject", async () => {
  FakeWebSocket.instances = []
  _resetRelayCaches()
  const p = runAgentTurn(ACCT, {
    qimei36: QIMEI,
    message: "你好",
    fetchImpl: fakeFetch(),
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 5000,
  })
  const ws = await waitForSocket()
  ws.onopen?.()
  ws.emit({
    cmd: "ack",
    payload: { event: "agent.run", type: "ack", data: { ok: true, conversation_id: "conv_2", response_id: "resp_2" } },
  })
  ws.emit({
    cmd: "stream",
    chunks: [
      b64({
        event: "subscription.error",
        data: { code: "RECOVERY_REQUIRED", reason: "OPERATION_REJECTED", retryable: true },
      }),
    ],
  })
  await assert.rejects(p, /RECOVERY_REQUIRED/)
})
