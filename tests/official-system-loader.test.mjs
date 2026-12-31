import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"
import { FOLD_PREFIX } from "../src/marvis/system-to-user.mjs"

const MODEL = "deepseek-v4.1-flash-official"
const AUTH = {
  access: "test-access-token",
  metadata: { openid: "test-openid", guid: "0123456789abcdef0123456789abcdef", loginType: "1" },
}

function makeInput(options) {
  const opts = typeof options === "boolean" ? { official_system_always: options } : (options || {})
  return {
    magpie: {
      option: (provider, key) => {
        if (provider === "marvis") return opts[key]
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

test("默认（不传选项）：发送前把 system 折成 user", async () => {
  await withHarness({}, () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.deepEqual(parsed.messages, [
      { role: "user", content: `${FOLD_PREFIX}自定义 persona` },
      { role: "user", content: "hi" },
    ])
  })
})

test("开启官方 system 注入：官方前缀优先，即使折叠默认开着也不折 user", async () => {
  await withHarness(
    { official_system_always: true },
    () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      assert.equal(calls.length, 1)
      const parsed = JSON.parse(calls[0].body)
      assert.equal(parsed.messages[0].role, "system")
      const system = parsed.messages[0].content
      assert.ok(system.startsWith(OFFICIAL_SYSTEM_MARKER))
      assert.ok(system.endsWith("自定义 persona"))
    },
  )
})

test("默认折叠：403 后用官方前缀重试", async () => {
  await withHarness(
    {},
    (n) => n === 1
      ? new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      assert.equal(calls.length, 2)
      const first = JSON.parse(calls[0].body)
      assert.equal(first.messages[0].role, "user")
      assert.equal(first.messages[0].content, `${FOLD_PREFIX}自定义 persona`)
      const retried = JSON.parse(calls[1].body)
      assert.equal(retried.messages[0].role, "system")
      assert.ok(retried.messages[0].content.startsWith(OFFICIAL_SYSTEM_MARKER))
    },
  )
})

test("没有 system：保持原样，不凭空加 system", async () => {
  const noSystem = () => ({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
  await withHarness({}, () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.messages.length, 1)
    assert.equal(parsed.messages[0].role, "user")
  }, noSystem)
})

test("显式关闭折叠：403 后先官方前缀、再折 user", async () => {
  const blocked = new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await withHarness({ system_to_user_always: false }, (n) => (n <= 2 ? blocked.clone() : new Response("{}", { status: 200 })), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 3)
    assert.equal(sentSystem(calls[0]), "自定义 persona")
    assert.ok(sentSystem(calls[1]).startsWith(OFFICIAL_SYSTEM_MARKER))
    const folded = JSON.parse(calls[2].body)
    assert.equal(folded.messages[0].role, "user")
    assert.equal(folded.messages[0].content, `${FOLD_PREFIX}自定义 persona`)
  })
})

test("默认折叠且前缀也失败：不再重复折叠，直接返回内容过滤提示", async () => {
  const blocked = () => new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await withHarness({}, blocked, async ({ response, calls }) => {
    assert.equal(response.status, 403)
    assert.equal(calls.length, 2)
  })
})

test("没有 system 时 403 不重试，直接返回内容过滤提示", async () => {
  const noSystem = () => ({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
  const blocked = () => new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await withHarness({}, blocked, async ({ response, calls }) => {
    assert.equal(response.status, 403)
    assert.equal(calls.length, 1)
  }, noSystem)
})
