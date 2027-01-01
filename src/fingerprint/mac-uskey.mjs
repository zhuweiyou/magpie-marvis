// macOS 版 uskey（376 字符，WS ext_meta 用）纯 JS 现签。
//
// 与 local-uskey.mjs（Windows，504 字符 / 旧 /v1/chat/completions 路径）是两套东西：
//   · 载荷结构不同（macOS 是「2 字节总长 + u32 0x459 + TLV」，没有 weekJson）
//   · 头部多了 16 字节 field16 + 2 字节 crc16（替代 Windows 的 18 字节 dev18）
//   · 链路上没有「stream 首字节 flag」那一层，直接是「随机前缀 + 载荷 + 0 补齐到 8 字节」
//
// 算法均来自 2027-01-01 对 macOS libbeacon_wrapper.dylib（Beacon/startrail uskey 引擎）
// 的逆向 + frida hook 逐段回验，并用 4 条官方客户端 WS agent.run 实抓（uskey 376 字符）
// 全链路复算逐字节一致：
//
//   payload（TLV，2 字节大端总长在前）
//     → 0x2a290 包装：随机前缀（低 3 位 = pad）+ payload + 0 补到 8 字节
//     → TEA16 双反馈（s_i = p_i ^ c_{i−1}; c_i = TEA16(s_i) ^ s_{i−1}）
//     → XOR 16 字节循环密钥 k16 = TABLE2 ^ blob20[4:20]
//     → AES-128-CBC（key = IV = K_AES，PKCS7）
//     → 「0200 5704 0111」+ field16(16B) + crc16(2B) + 密文 → 自定义 base64 → 376 字符
//
// field16 只由 busInfo 决定（md5(busInfo) 参与），crc16 = crc32(field16) 的高 16 位（大端）。

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { teaDualfeedback, b64CustomEncode } from "./local-uskey.mjs";

const K_AES = Buffer.from("b3641ea93bf54cf4338bcd6c20121641", "hex");
const K_TEA = Buffer.from("b3641ea93bf54cf4338bcd6c20164178", "hex");
// uskey 版本表 idx 2（载荷里 u32 版本 = 2）对应的 16 字节常量
const TABLE2 = Buffer.from("236412a93bf222f43322cd6c22122642", "hex");
const CONST16 = Buffer.from("a1618789f2b7d597117b6c589c6ec33c", "hex");

// 设备/引擎常量（同一台机器 + 同一引擎版本内不变；来源未完全定位，先按常量）
const BLOB15 = Buffer.from("17987732812111a8ec7518ca82be10", "hex");
const BLOB16 = Buffer.from("dd83342cbde0848b485833f692af779c", "hex");

const APP_KEY = "0MAC06Y3ZMNM1MH4";
const APP_VER = "1.60.3218";
const OS_VERSION = "8.1.2.59";
const ENGINE_VERSION = "1.0.0+10241(1.0.0+10241)";
const BUNDLE = "com.tencent.mac.marvis";
const MODEL = "Mac16,10";
// WS agent.run 载荷里的 busiid（引擎配置 uskey_busi_id）；旧 beacon_get_uskey("marvis", ...) 路径是 "marvis"
const WS_BUS_ID = "7800255";
// 最终 280 字节的固定头：0200 5704 0111（前 2 字节是版本，后 4 字节固定）
const FINAL_HEAD = Buffer.from("020057040111", "hex");

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

function u64be(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function tlv(buf) {
  const out = Buffer.alloc(2 + buf.length);
  out.writeUInt16BE(buf.length, 0);
  buf.copy(out, 2);
  return out;
}

function tlvStr(s) {
  return tlv(Buffer.from(String(s), "utf8"));
}

function xorRepeat(data, key) {
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i % key.length];
  return out;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function rc4(key, n) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 0xff;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(n);
  let i = 0;
  j = 0;
  for (let k = 0; k < n; k++) {
    i = (i + 1) & 0xff;
    j = (j + S[i]) & 0xff;
    [S[i], S[j]] = [S[j], S[i]];
    out[k] = S[(S[i] + S[j]) & 0xff];
  }
  return out;
}

/**
 * field16：16 字节，只由 busInfo 决定。
 *
 *   md5(busInfo) → 与 CONST16 拼成 32 字节 → 首尾交错重排 → md5 = p50
 *   rot2 = CONST16 循环右移 2 字节；p30 = rot2[:8] ^ RC4(rot2[:8], 8) 后补 8 个 0
 *   field16 = p50 ^ p30
 *
 * @param {string} busInfo
 * @returns {Buffer} 16 字节
 */
export function macField16(busInfo = "") {
  const md5b = createHash("md5").update(String(busInfo ?? ""), "utf8").digest();
  const s = Buffer.concat([md5b, CONST16]);
  const inter = Buffer.alloc(32);
  for (let i = 0; i < 16; i++) {
    inter[2 * i] = s[i];
    inter[2 * i + 1] = s[31 - i];
  }
  const p50 = createHash("md5").update(inter).digest();
  const rot2 = Buffer.concat([CONST16.subarray(14), CONST16.subarray(0, 14)]);
  const ks = rc4(rot2.subarray(0, 8), 8);
  const p30 = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) p30[i] = rot2[i] ^ ks[i];
  return xorRepeat(p50, p30);
}

/** crc16 = crc32(field16) 的高 16 位（2 字节大端） */
export function macCrc16(field16) {
  const out = Buffer.alloc(2);
  out.writeUInt16BE((crc32(field16) >>> 16) & 0xffff, 0);
  return out;
}

/**
 * WS agent.run 的 busInfo（也是 uskey 载荷里 md5 字段的原文）。
 *
 * 官方 macOS 引擎里有两种模板（字符串实拍）：
 *   v=3&action=agent.run&marvis_id=<openid>&nonce=<uskey_nonce>&input_sha256=<sha256(message) hex>   （新会话）
 *   v=2&action=agent.run&marvis_id=<openid>&conversation_id=<conv>&nonce=<uskey_nonce>&input_sha256=… （续聊）
 * ext_meta 里的 uskey_version 要与之一致（新会话 "3"，续聊 "2"）。
 */
export function macBusInfo({ openid, conversationId = "", nonce, message }) {
  if (!openid) throw new Error("macBusInfo 需要 openid");
  if (!nonce) throw new Error("macBusInfo 需要 nonce");
  if (message === undefined || message === null) throw new Error("macBusInfo 需要 message");
  const digest = createHash("sha256").update(String(message), "utf8").digest("hex");
  if (conversationId) {
    return `v=2&action=agent.run&marvis_id=${openid}&conversation_id=${conversationId}&nonce=${nonce}&input_sha256=${digest}`;
  }
  return `v=3&action=agent.run&marvis_id=${openid}&nonce=${nonce}&input_sha256=${digest}`;
}

/** 与 macBusInfo 配套的 ext_meta.uskey_version：续聊 "2"，新会话 "3" */
export function macUskeyVersion({ conversationId = "" } = {}) {
  return conversationId ? "2" : "3";
}

/**
 * 组 macOS uskey 载荷：2 字节大端总长 + 内容。
 *
 * 字段顺序（全部实测）：
 *   u32 0x459
 *   TLV appKey / appVer / busiid / qimei18
 *   TLV md5(busInfo)
 *   u32 2 · u64 nowMs
 *   TLV blob15(15B) · TLV rnd8(8B) · TLV osVersion · TLV engineVersion · TLV bundle
 *   TLV qimei18 · TLV "" · TLV model · u32 1 · TLV "" · TLV blob16(16B)
 *
 * busId="7800255"（WS agent.run）时总长 237；busId="marvis"（旧 beacon 路径）时 236。
 */
export function buildMacPayload({
  qimei36,
  busInfo = "",
  busId = WS_BUS_ID,
  nowMs = Date.now(),
  rnd8 = randomBytes(8),
  blob15 = BLOB15,
  blob16 = BLOB16,
  model = MODEL,
  appKey = APP_KEY,
  appVer = APP_VER,
  osVersion = OS_VERSION,
  engineVersion = ENGINE_VERSION,
  bundle = BUNDLE,
  qimeiArg,
} = {}) {
  const qb = Buffer.from(String(qimei36 ?? ""), "hex");
  if (qb.length !== 18) throw new Error(`qimei36 必须是 36 个 hex 字符: ${qimei36}`);
  const arg = qimeiArg === undefined ? qb : Buffer.from(String(qimeiArg ?? ""), "hex");
  if (arg.length !== 0 && arg.length !== 18) throw new Error("qimeiArg 必须是 18 字节或空");

  const body = Buffer.concat([
    u32be(0x459),
    tlvStr(appKey),
    tlvStr(appVer),
    tlvStr(busId),
    tlv(arg),
    tlv(createHash("md5").update(String(busInfo ?? ""), "utf8").digest()),
    u32be(2),
    u64be(nowMs),
    tlv(blob15),
    tlv(rnd8),
    tlvStr(osVersion),
    tlvStr(engineVersion),
    tlvStr(bundle),
    tlv(qb),
    tlv(Buffer.alloc(0)),
    tlvStr(model),
    u32be(1),
    tlv(Buffer.alloc(0)),
    tlv(blob16),
  ]);
  const out = Buffer.alloc(2 + body.length);
  out.writeUInt16BE(body.length, 0);
  body.copy(out, 2);
  return out;
}

/**
 * 0x2a290 包装：pad = (8 − ((len+10) % 8)) % 8；前缀 = pad + 3 字节随机
 * （byte0 低 3 位 = pad），payload 后 0 补齐到 8 字节对齐。
 *
 * @param {Buffer} payload
 * @param {{ prefix?: Buffer }} [opts]  prefix 仅用于测试固定随机量
 */
export function buildMacStream(payload, { prefix } = {}) {
  const pad = (8 - ((payload.length + 10) % 8)) % 8;
  const prefixLen = pad + 3;
  const pre = prefix ? Buffer.from(prefix) : randomBytes(prefixLen);
  if (pre.length !== prefixLen) throw new Error(`前缀长度应为 ${prefixLen}，收到 ${pre.length}`);
  pre[0] = (pre[0] & 0xf8) | pad;
  const raw = Buffer.concat([pre, payload]);
  const tail = (8 - (raw.length % 8)) % 8;
  return tail ? Buffer.concat([raw, Buffer.alloc(tail)]) : raw;
}

/**
 * 现签一枚 macOS uskey（376 字符）。
 *
 * @param {object} opts 见 buildMacPayload；另可传 prefix（测试用固定随机前缀）
 * @returns {string}
 */
export function mintMacUskey(opts = {}) {
  const payload = buildMacPayload(opts);
  const stream = buildMacStream(payload, { prefix: opts.prefix });
  const tea = teaDualfeedback(stream, K_TEA);
  const field16 = macField16(opts.busInfo ?? "");
  const crc16 = macCrc16(field16);
  const head20 = Buffer.concat([FINAL_HEAD, field16, crc16]);
  // k16 = TABLE2 ^ blob20[4:20]，blob20 = 0111 + field16 + crc16（即最终 280B 的 [4:24]）
  // → 也就是 field16[2:16] + crc16（head20 的 [8:24]）
  const k16 = xorRepeat(TABLE2, head20.subarray(8, 24));
  const x = xorRepeat(tea, k16);
  const cipher = createCipheriv("aes-128-cbc", K_AES, K_AES);
  const enc = Buffer.concat([cipher.update(x), cipher.final()]);
  const out = b64CustomEncode(Buffer.concat([head20, enc]));
  if (out.length !== 376) throw new Error(`mac uskey 必须 376 字符，实际 ${out.length}`);
  return out;
}

export function selftest() {
  const busInfo = macBusInfo({
    openid: "00112233445566778899aabbccddeeff",
    conversationId: "conv_selftest",
    nonce: "11111111-2222-3333-4444-555555555555",
    message: "你好",
  });
  return mintMacUskey({
    qimei36: "00112233445566778899aabbccddeeff0011",
    busInfo,
    nowMs: 1798774161000,
    rnd8: Buffer.from("0102030405060708", "hex"),
    prefix: Buffer.from("a1b2c3d4", "hex"),
  });
}
