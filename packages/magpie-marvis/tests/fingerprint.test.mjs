import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { platformPackageName, platformFallbackName, FALLBACK_PACKAGE } from "../src/marvis/fingerprint.mjs"

test("平台包解析：两个原生平台 + 其他平台走兜底包", () => {
  assert.equal(platformPackageName("win32", "x64"), "@zhuweiyou/magpie-marvis-win32-x64")
  assert.equal(platformPackageName("darwin", "arm64"), "@zhuweiyou/magpie-marvis-darwin-arm64")
  assert.equal(platformPackageName("linux", "x64"), null)
  assert.equal(platformFallbackName("linux", "x64"), FALLBACK_PACKAGE)
  assert.equal(platformFallbackName("darwin", "x64"), FALLBACK_PACKAGE)
  assert.equal(platformFallbackName("win32", "arm64"), FALLBACK_PACKAGE)
  assert.equal(platformFallbackName("win32", "x64"), null)
})

test("linux x64：无 native 时 getUskey 走纯 JS 兜底包", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-fallback-test-"))
  const cache = join(dir, "marvis-qimei-cache.json")
  const openid = "test-openid-fallback"
  const qimei = "a0958967138a7a6a2cc662d830001001ac12"
  writeFileSync(cache, JSON.stringify({ [openid]: { qimei36: qimei, at: new Date().toISOString() } }))

  const desc = Object.getOwnPropertyDescriptor(process, "platform")
  const old = { Q: process.env.MARVIS_QIMEI_CACHE, U: process.env.MARVIS_USKEY_URL, QM: process.env.MARVIS_QIMEI36 }
  try {
    Object.defineProperty(process, "platform", { ...desc, value: "linux" })
    process.env.MARVIS_QIMEI_CACHE = cache
    process.env.MARVIS_USKEY_URL = ""
    delete process.env.MARVIS_QIMEI36

    const mod = await import(new URL("../src/marvis/fingerprint.mjs", import.meta.url).href + "?linux-test=" + Date.now())
    const bus = "marvisAgentTag=main&marvisConversationID=conv_test&marvisResponseID=resp_test&marvisScene=chat&model=deepseek-v4.1-flash-external&nonce=11111111-1111-1111-1111-111111111111&originOpenID=" + openid
    const ticket = await mod.getUskey(bus, "1.60.3700.78", { login_openid: openid, guid: "test-guid" })
    assert.equal(ticket.length, 504)
    assert.equal(mod.qimei36Of(openid), qimei)
    assert.equal(mod.fingerprintStatus().backend, "fallback")
  } finally {
    Object.defineProperty(process, "platform", desc)
    if (old.Q === undefined) delete process.env.MARVIS_QIMEI_CACHE
    else process.env.MARVIS_QIMEI_CACHE = old.Q
    if (old.U === undefined) delete process.env.MARVIS_USKEY_URL
    else process.env.MARVIS_USKEY_URL = old.U
    if (old.QM === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = old.QM
    rmSync(dir, { recursive: true, force: true })
  }
})

test("纯算法版本：固定走纯 JS 算法，即使 native 可用也不走", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-priority-test-"))
  const cache = join(dir, "marvis-qimei-cache.json")
  const openid = "test-openid-priority"
  const qimei = "a0958967138a7a6a2cc662d830001001ac12"
  writeFileSync(cache, JSON.stringify({ [openid]: { qimei36: qimei, at: new Date().toISOString() } }))
  const old = process.env.MARVIS_QIMEI_CACHE
  try {
    process.env.MARVIS_QIMEI_CACHE = cache
    const mod = await import(new URL("../src/marvis/fingerprint.mjs", import.meta.url).href + "?priority-test=" + Date.now())
    const bus = "marvisAgentTag=main&marvisConversationID=conv_test&marvisResponseID=resp_test&marvisScene=chat&model=deepseek-v4.1-flash-external&nonce=11111111-1111-1111-1111-111111111111&originOpenID=" + openid
    const ticket = await mod.getUskey(bus, "1.60.3700.78", { login_openid: openid, guid: "test-guid" })
    assert.equal(ticket.length, 504)
    assert.equal(mod.qimei36Of(openid), qimei)
    assert.equal(mod.fingerprintStatus().backend, "fallback")
    assert.equal(mod.usingNativeFingerprint(), false)
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI_CACHE
    else process.env.MARVIS_QIMEI_CACHE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test("原生路径的 qimei36 不被 fallback 缓存顶掉", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-fallback-cache-"))
  const cache = join(dir, "marvis-qimei-cache.json")
  const openid = "test-openid-native"
  const fakeQimei = "a0958967138a7a6a2cc662d830001001ac12"
  writeFileSync(cache, JSON.stringify({ [openid]: { qimei36: fakeQimei, at: new Date().toISOString() } }))
  const old = process.env.MARVIS_QIMEI_CACHE
  try {
    process.env.MARVIS_QIMEI_CACHE = cache
    const mod = await import(new URL("../src/marvis/fingerprint.mjs", import.meta.url).href + "?native-test=" + Date.now())
    assert.notEqual(mod.qimei36Of(openid), fakeQimei)
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI_CACHE
    else process.env.MARVIS_QIMEI_CACHE = old
    rmSync(dir, { recursive: true, force: true })
  }
})
