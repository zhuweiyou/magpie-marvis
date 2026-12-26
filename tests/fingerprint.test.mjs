import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getUskey, qimei36Of, deriveDev18 } from "../src/marvis/fingerprint.mjs"

process.env.MAGPIE_https_proxy = "http://127.0.0.1:7890"

test("getUskey：走内置纯 JS 设备指纹（qimei 缓存命中）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-fingerprint-test-"))
  const cache = join(dir, "marvis-qimei-cache.json")
  const openid = "test-openid"
  const qimei = "a0958967138a7a6a2cc662d830001001ac12"
  writeFileSync(cache, JSON.stringify({ [openid]: { qimei36: qimei, at: new Date().toISOString() } }))
  const old = process.env.MARVIS_QIMEI_CACHE
  try {
    process.env.MARVIS_QIMEI_CACHE = cache
    const bus = "marvisAgentTag=main&marvisConversationID=conv_test&marvisResponseID=resp_test&marvisScene=chat&model=deepseek-v4.1-flash-external&nonce=11111111-1111-1111-1111-111111111111&originOpenID=" + openid
    const ticket = await getUskey(bus, "1.60.3700.78", { login_openid: openid, guid: "test-guid" })
    assert.equal(ticket.length, 544)
    assert.equal(await qimei36Of(openid), qimei)
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI_CACHE
    else process.env.MARVIS_QIMEI_CACHE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test("qimei36Of：MARVIS_QIMEI36 环境变量优先", async () => {
  const old = process.env.MARVIS_QIMEI36
  try {
    process.env.MARVIS_QIMEI36 = "ABCDEF0123456789ABCDEF0123456789ABCD"
    assert.equal(await qimei36Of("any-openid"), "abcdef0123456789abcdef0123456789abcd")
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = old
  }
})

test("deriveDev18：同账号 + 同 qimei36 恒定，换账号或换 qimei 就变", () => {
  const q1 = "a0958967138a7a6a2cc662d830001001ac12"
  const q2 = "a0958967138a7a6a2cc662d830001001ac13"
  const a = deriveDev18("openid-a", q1)
  assert.equal(a.length, 18)
  assert.deepEqual(a, deriveDev18("openid-a", q1), a)
  assert.notDeepEqual(deriveDev18("openid-b", q1), a)
  assert.notDeepEqual(deriveDev18("openid-a", q2), a)
})
