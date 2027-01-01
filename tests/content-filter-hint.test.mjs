import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"

// 2027-01-01 10:29Z 起上游收紧 system 模板校验（要求前缀含「## Windows 环境身份补充」段）时，
// 旧前缀的插件收到的就是这个响应：任何请求（包括最小请求）都是 403 4100406。
// 旧文案一律说「系统提示词内容被拦下…请检查请求里的上下文」，把「模板过期」误报成「用户内容被拦」。
// 新文案要让用户能用一条最小请求自行区分两类成因。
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
      body: JSON.stringify({ model: "deepseek-v4.1-flash-official", messages: [{ role: "user", content: "你好" }] }),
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

test("403 4100406 的提示：给出最小请求区分法与「先升级插件」，不再一律归咎用户上下文", async () => {
  const response = await run403()
  assert.equal(response.status, 403)
  const json = await response.json()
  assert.equal(json.error.code, "content_filtered")
  const message = json.error.message
  // 上游原始业务码，便于搜索/对照 issue
  assert.match(message, /4100406/)
  // 两类成因都要说清：最小请求也失败 → 模板校验更新、先升级插件
  assert.match(message, /最小请求/)
  assert.match(message, /升级插件/)
  // 只有最小请求正常时，才让用户检查本次上下文
  assert.match(message, /只有本请求 403/)
  // 旧文案的绝对化归因已移除
  assert.doesNotMatch(message, /系统提示词内容被上游拦下/)
})
