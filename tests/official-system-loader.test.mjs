import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"

const MODEL = "deepseek-v4.1-flash-official"
const AUTH = {
  access: "test-access-token",
  metadata: { openid: "test-openid", guid: "0123456789abcdef0123456789abcdef", loginType: "1" },
}

function makeInput(always) {
  return {
    magpie: {
      option: (provider, key) => {
        if (provider === "marvis" && key === "official_system_always") return always
        return undefined
      },
    },
  }
}

function body(extra = {}) {
  return {
    model: MODEL,
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "hi" },
    ],
    ...extra,
  }
}

async function withHarness(always, reply, run, makeBody = body) {
  const dir = mkdtempSync(join(tmpdir(), "marvis-loader-test-"))
  const oldFetch = globalThis.fetch
  const oldConfig = process.env.MAGPIE_CONFIG
  const oldQimei = process.env.MARVIS_QIMEI36
  const calls = []
  process.env.MAGPIE_CONFIG = dir
  process.env.MARVIS_QIMEI36 = "a".repeat(36)
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: String(init?.body ?? "") })
    return reply(calls.length)
  }

  try {
    const factory = loaderHook(makeInput(always), {})
    const hooks = await factory(async () => AUTH)
    const response = await hooks.fetch("https://example.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeBody()),
    })
    await run({ response, calls })
  } finally {
    globalThis.fetch = oldFetch
    if (oldConfig === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldConfig
    if (oldQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = oldQimei
    rmSync(dir, { recursive: true, force: true })
  }
}

function sentSystem(call) {
  return JSON.parse(call.body).messages[0].content
}

test("默认关闭：200 不注入官方前缀", async () => {
  await withHarness(false, () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(sentSystem(calls[0]), "自定义 persona")
  })
})

test("开启：第一个请求就带官方前缀", async () => {
  await withHarness(true, () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const system = sentSystem(calls[0])
    assert.ok(system.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.ok(system.endsWith("自定义 persona"))
  })
})

test("默认关闭：403 后自动用官方前缀重试", async () => {
  await withHarness(
    false,
    (n) => n === 1
      ? new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      assert.equal(calls.length, 2)
      assert.equal(sentSystem(calls[0]), "自定义 persona")
      const retriedSystem = sentSystem(calls[1])
      assert.ok(retriedSystem.startsWith(OFFICIAL_SYSTEM_MARKER))
      assert.ok(retriedSystem.endsWith("自定义 persona"))
    },
  )
})

test("开启但没有 system：保持原样，不凭空加 system", async () => {
  const noSystem = () => ({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
  await withHarness(true, () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.messages.length, 1)
    assert.equal(parsed.messages[0].role, "user")
  }, noSystem)
})
