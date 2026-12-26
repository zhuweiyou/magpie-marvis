// 请求头 / MarvisExt 对齐官方 agent_chat 抓包（2026-12-23）
// 全部离线：qimei36 走临时缓存，不走网络。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ACCEPT_ENCODING, llmHeaders } from "../src/marvis/protocol.mjs"

const OPENID = "OID"
const GUID = "GUID"
const QIMEI = "a0958967138a7a6a2cc662d830001001ac12"
const ACCT = Object.freeze({ openid: OPENID, accessToken: "TOK", guid: GUID, loginType: "1" })
const META = Object.freeze({
  scene: "agent_chat",
  agentTag: "main",
  model: "main-auto",
  conversationId: "conv_" + "a".repeat(32),
  responseId: "resp_" + "b".repeat(32),
})

const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-header-test-"))
const cache = join(dir, "marvis-qimei-cache.json")
writeFileSync(cache, JSON.stringify({ [OPENID]: { qimei36: QIMEI, at: new Date().toISOString() } }))
process.env.MARVIS_QIMEI_CACHE = cache
delete process.env.MARVIS_CLIENT_VERSION
delete process.env.MARVIS_SCENE
process.env.MARVIS_QIMEI36 = QIMEI
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
process.env.MAGPIE_https_proxy = "http://127.0.0.1:7890"

test.after(() => rmSync(dir, { recursive: true, force: true }))

test("agent_chat 头：login-type 恒为 6、有 Requestid、x-stainless 齐", async () => {
  const h = await llmHeaders(ACCT, META)
  assert.equal(h["Ual-Access-Login-Type"], "6", "聊天请求恒为 6（账号自己的 1/2 不带进聊天头）")
  assert.equal(h["Ual-Access-Requestid"], META.responseId, "Requestid 跟 responseId 同一个值")
  assert.equal(h["X-Stainless-Read-Timeout"], "600.0")
  assert.equal(h["X-Stainless-Retry-Count"], "0")
  assert.equal(h["X-Stainless-Raw-Response"], "true")
  assert.equal(h["User-Agent"], "AsyncOpenAI/Python 2.32.0")
  assert.equal(h["Marvis-Scene"], "agent_chat")
  assert.equal(h["Marvis-AgentTag"], "main")
  assert.equal(h["Authorization"], "Bearer placeholder")
  assert.equal(h.Accept, "application/json")
  assert.equal(h["Accept-Encoding"], ACCEPT_ENCODING, "Accept-Encoding 按运行时是否支持 zstd 发送")
  assert.ok(h["Accept-Encoding"].startsWith("gzip, deflate, br"), "至少对齐到 br")
})

test("agent_chat ext：reqScene 0、clientVersion 1.60.3800.870、带 clientPlatform/Version", async () => {
  const h = await llmHeaders(ACCT, META)
  const raw = h["Ual-Access-MarvisExt"]
  const ext = JSON.parse(raw)
  assert.equal(ext.uskey.length, 544, "默认 llmHeaders 的 uskey 是原生 544 字符")
  assert.equal(ext.reqScene, 0, "agent_chat 的 reqScene 是 0")
  assert.equal(ext.taskType, "user")
  assert.equal(ext.clientVersion, "1.60.3800.870")
  assert.equal(ext.clientPlatform, "Windows")
  assert.equal(ext.clientPlatformVersion, "1.60.3800.108")
  assert.equal(ext.osVersion, "Windows-10-10.0.20348")
  assert.equal(ext.isIoa, false)
  assert.equal(ext.originOpenID, undefined, "ext 里不能有 originOpenID（官方没有）")
  assert.equal(ext.guid, GUID)
  assert.equal(ext.qimei36, QIMEI)
  assert.deepEqual(
    Object.keys(ext),
    [
      "qimei36",
      "osVersion",
      "guid",
      "uskey",
      "nonce",
      "reqScene",
      "taskType",
      "clientVersion",
      "clientPlatform",
      "clientPlatformVersion",
      "isIoa",
    ],
    "键序即官方抓包顺序（服务端按原文字符串校验）",
  )
  assert.ok(!raw.includes(" "), "必须是紧凑 JSON")
})

test("非 agent_chat 场景 reqScene 仍是 1", async () => {
  const h = await llmHeaders(ACCT, { ...META, scene: "preload_summary" })
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.equal(ext.reqScene, 1)
  assert.equal(h["Marvis-Scene"], "preload_summary")
})

test("conv / resp 默认 id 是 conv_/resp_ + 32 hex", async () => {
  const h = await llmHeaders(ACCT, { scene: "agent_chat", model: "main-auto" })
  assert.match(h["Marvis-Conversation-ID"], /^conv_[0-9a-f]{32}$/)
  assert.match(h["Marvis-Response-ID"], /^resp_[0-9a-f]{32}$/)
  assert.equal(h["Ual-Access-Requestid"], h["Marvis-Response-ID"])
})
