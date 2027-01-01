import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  mintMacUskey,
  buildMacPayload,
  buildMacStream,
  macBusInfo,
  macUskeyVersion,
  macField16,
  macCrc16,
  selftest,
} from "../src/fingerprint/mac-uskey.mjs"

const QIMEI = "00112233445566778899aabbccddeeff0011"

test("selftest：固定输入的 macOS uskey（376 字符）", () => {
  const uskey = selftest()
  assert.equal(uskey.length, 376)
  assert.equal(createHash("sha256").update(uskey).digest("hex"), "cd91cf293ee50604bf5c8fe68f0afbfab2d5b95daea6ac8476c72fcf8bdf103e")
})

test("macField16 / macCrc16：官方引擎实测点（空 busInfo / abc）", () => {
  assert.equal(macField16("").toString("hex"), "7cc21c012dbe2b420a4d5e804889276f")
  assert.equal(macField16("abc").toString("hex"), "31504db276b36e03dc0feb40c69d3ceb")
  assert.equal(macCrc16(macField16("")).toString("hex"), "619c")
})

test("macBusInfo：v3 新会话 / v2 续聊，uskey_version 配套", () => {
  const digest = createHash("sha256").update("你好", "utf8").digest("hex")
  assert.equal(
    macBusInfo({ openid: "o", nonce: "n", message: "你好" }),
    `v=3&action=agent.run&marvis_id=o&nonce=n&input_sha256=${digest}`
  )
  assert.equal(
    macBusInfo({ openid: "o", conversationId: "c", nonce: "n", message: "你好" }),
    `v=2&action=agent.run&marvis_id=o&conversation_id=c&nonce=n&input_sha256=${digest}`
  )
  assert.equal(macUskeyVersion({}), "3")
  assert.equal(macUskeyVersion({ conversationId: "c" }), "2")
})

test("buildMacPayload：237 字节 + 大端总长；busId=marvis 时 236 字节", () => {
  const p = buildMacPayload({ qimei36: QIMEI, busInfo: "x", nowMs: 1798774161000, rnd8: Buffer.alloc(8, 1) })
  assert.equal(p.length, 237)
  assert.equal(p.readUInt16BE(0), 235)
  const legacy = buildMacPayload({
    qimei36: QIMEI,
    busInfo: "x",
    busId: "marvis",
    nowMs: 1798774161000,
    rnd8: Buffer.alloc(8, 1),
  })
  assert.equal(legacy.length, 236)
  assert.equal(legacy.readUInt16BE(0), 234)
})

test("buildMacStream：8 字节对齐 + 首字节低 3 位 = pad", () => {
  const p = buildMacPayload({ qimei36: QIMEI, busInfo: "x", nowMs: 1798774161000, rnd8: Buffer.alloc(8, 1) })
  const s = buildMacStream(p, { prefix: Buffer.alloc(4, 0xaa) })
  assert.equal(s.length % 8, 0)
  assert.equal(s.length, 248)
  assert.equal(s[0] & 7, 1)
})

test("mintMacUskey：同 opts 确定，对 busInfo 敏感", () => {
  const opts = {
    qimei36: QIMEI,
    busInfo: "v=3&action=agent.run&marvis_id=o&nonce=n&input_sha256=0",
    nowMs: 1798774161000,
    rnd8: Buffer.alloc(8, 2),
    prefix: Buffer.from("a1b2c3d4", "hex"),
  }
  const a = mintMacUskey(opts)
  const b = mintMacUskey(opts)
  const c = mintMacUskey({ ...opts, busInfo: opts.busInfo + "x" })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(a.length, 376)
})
