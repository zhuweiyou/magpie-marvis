import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"

// 上游收紧后，任何请求都可能是 403 4100406（非法请求）。
// 新文案要说清：不是密钥/登录问题，插件已按当前规则改写（system 固定官方 Observation 模板、工具折文本）。
const UPSTREAM_403 = () => new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
  status: 403,
  headers: { "content-type": "application/json" },
})

async function run403() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-403-hint-test-"))
  const oldFetch = globalThis.fetch
  const oldConfig = process.env.MAGPIE_CONFIG
  const oldQimei = process.env.MARVIS_QIMEI36
  process.env.MAGPIE_CONFIG = dir
  process.env.MARVIS_QIMEI36 = "a".repeat(36)
  globalThis.fetch = async () => UPSTREAM_403()
  try {
    const hooks = await loaderHook({ magpie: { option: () => undefined } }, {})(async () => ({
      access: "test-access-token",
      metadata: { openid: "test-openid", guid: "0123456789abcdef0123456789abcdef", loginType: "1" },
    }))
    return await hooks.fetch("https://example.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "你好" }] }),
    })
  } finally {
    globalThis.fetch = oldFetch
    if (oldConfig === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldConfig
    if (oldQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = oldQimei
    rmSync(dir, { recursive: true, force: true })
  }
}

test("403 4100406 的提示：说明不是密钥/登录问题，并提示插件已按 Observation 模板规则改写", async () => {
  const response = await run403()
  assert.equal(response.status, 403)
  const json = await response.json()
  assert.equal(json.error.code, "content_filtered")
  const message = json.error.message
  assert.match(message, /4100406/)
  assert.match(message, /不是密钥或登录问题/)
  assert.match(message, /Observation/)
})
