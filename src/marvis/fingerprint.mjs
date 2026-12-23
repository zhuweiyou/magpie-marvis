// 设备指纹 —— uskey 与 qimei36
//
// 2026-11-17 之后，/v1/chat/completions 会校验 MarvisExt.uskey 是否由官方
// Beacon SDK 按**本次请求的 busInfo** 现算；随机串必 4100404。
//
// 本版固定走内置的纯 JS 算法（src/fingerprint/）：
//   · 纯 JS mintUskey + qimei36 申请，不依赖 native
//   · MARVIS_ALLOW_RANDOM_USKEY=1 时的开发兜底（正式环境会 4100404，默认关闭）

import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const FINGERPRINT_MODULE = new URL("../fingerprint/index.mjs", import.meta.url).href
const USKEY_BYTES = 376

let fingerprint = null
let fingerprintTried = false
let fingerprintError = ""
let lastQimei36 = ""
/** openid → qimei36（纯 JS 设备指纹按账号隔离） */
const qimeiByOpenid = new Map()
let qimeiCacheLoaded = false

function openidOfBusInfo(busInfo) {
  const m = /(?:^|&)originOpenID=([^&\s]+)/.exec(String(busInfo || ""))
  return m ? m[1] : ""
}

/**
 * uskey 里的 dev18：同一账号 + 同一 qimei36 固定派生，不每次随机。
 * 每次请求换 dev18 会被上游当成"另一个设备"，同一台设备连续请求很快吃 4100404。
 *
 * @param {string} openid
 * @param {string} qimei36
 * @returns {Buffer} 18 字节
 */
export function deriveDev18(openid, qimei36) {
  const qb = Buffer.from(String(qimei36), "hex")
  if (qb.length !== 18) throw new Error("qimei36 必须是 36 个 hex 字符")
  const key = String(openid ?? "").trim().toUpperCase()
  return createHash("sha256")
    .update(Buffer.concat([Buffer.from("marvis-dev18-v1\0"), Buffer.from(key), Buffer.from("\0"), qb]))
    .digest()
    .subarray(0, 18)
}

async function loadFingerprint() {
  if (fingerprintTried) return fingerprint
  fingerprintTried = true
  try {
    fingerprint = await import(FINGERPRINT_MODULE)
    return fingerprint
  } catch (err) {
    fingerprintError = `设备指纹模块加载失败：${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/** magpie 配置目录（缓存 / 风控状态都写这里） */
function configDir() {
  return (
    String(process.env.MAGPIE_CONFIG || "").trim() ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "") ||
    join(homedir(), ".config", "magpie")
  )
}

/** qimei36 缓存文件：跟着 magpie 配置目录走 */
function qimeiCacheFile() {
  if (process.env.MARVIS_QIMEI_CACHE) return String(process.env.MARVIS_QIMEI_CACHE)
  return join(configDir(), "marvis-qimei-cache.json")
}

let qimeiCacheLoading = null

async function loadQimeiCache() {
  if (qimeiCacheLoaded) return
  if (!qimeiCacheLoading) {
    qimeiCacheLoading = (async () => {
      try {
        const data = JSON.parse(await readFile(qimeiCacheFile(), "utf8"))
        for (const [openid, rec] of Object.entries(data || {})) {
          const q = rec && typeof rec === "object" ? rec.qimei36 : rec
          if (typeof q === "string" && /^[0-9a-f]{36}$/i.test(q)) qimeiByOpenid.set(openid, q.toLowerCase())
        }
      } catch {
        /* 没有缓存文件是正常情况 */
      } finally {
        qimeiCacheLoaded = true
        qimeiCacheLoading = null
      }
    })()
  }
  await qimeiCacheLoading
}

/** 异步落盘：先写临时文件再 rename（不阻塞事件循环） */
async function writeJsonFile(file, data) {
  try {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    await rename(tmp, file)
  } catch {
    /* 写不进去就算了 */
  }
}

async function saveQimeiCache() {
  const data = {}
  for (const [openid, q] of qimeiByOpenid) data[openid] = { qimei36: q, at: new Date().toISOString() }
  await writeJsonFile(qimeiCacheFile(), data)
}

/**
 * 现申请一枚全新的 qimei36（随机 MAC → 上游申请）。
 * 上游对 qimei36 有"刚申请就要马上用"的时间窗：新申请的 qimei36 必须在极短时间内
 * 用在请求里，隔几秒再去用同一枚就会 4100404。
 */
export async function freshQimei36() {
  const mod = await loadFingerprint()
  if (!mod) throw new Error("设备指纹模块加载失败")
  const config = typeof mod.qimeiConfig === "function" ? await mod.qimeiConfig() : null
  if (!config) throw new Error("qimei-default.json 读取失败")
  const generated = await mod.generateQimei(randomMac(), config)
  const qimei = String(generated?.qimei36 ?? "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(qimei)) throw new Error(`qimei36 不合法：${qimei}`)
  return qimei
}

/**
 * 纯 JS 出票：openid 派生固定 MAC → 申请 qimei36（按 openid 缓存）→ mintUskey。
 * 第一次 600ms 左右，之后 1ms；qimei36 落盘，重启不重申请。
 *
 * @param {string} busInfo
 * @param {{ login_openid?: string, qimei36?: string }} account
 * @returns {Promise<string>} 失败返回空串；具体错误在 fingerprintError 里
 */
async function fingerprintUskey(busInfo, account = {}) {
  const mod = await loadFingerprint()
  if (!mod) return ""
  const openid = String(account.login_openid ?? "").trim() || openidOfBusInfo(busInfo)
  if (!openid) {
    fingerprintError = "纯 JS 出票失败：没有 originOpenID"
    return ""
  }

  let qimei36 = String(account.qimei36 ?? "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(qimei36)) qimei36 = ""
  if (!qimei36) {
    await loadQimeiCache()
    qimei36 = qimeiByOpenid.get(openid) || ""
  }
  if (!qimei36) {
    const config = typeof mod.qimeiConfig === "function" ? await mod.qimeiConfig() : null
    if (!config) throw new Error("qimei-default.json 读取失败")
    const generated = await mod.generateQimei(mod.macForOpenid(openid), config)
    qimei36 = String(generated?.qimei36 ?? "").trim().toLowerCase()
    if (!/^[0-9a-f]{36}$/.test(qimei36)) throw new Error(`qimei36 不合法：${qimei36}`)
    qimeiByOpenid.set(openid, qimei36)
    await saveQimeiCache()
  }

  const ticket = String(mod.mintUskey(qimei36, busInfo, { dev18: deriveDev18(openid, qimei36) }) ?? "").trim()
  if (!ticket) throw new Error("mintUskey 返回空")
  lastQimei36 = qimei36
  fingerprintError = ""
  return ticket
}

function warn(message) {
  try {
    console.warn(`[marvis-fingerprint] ${message}`)
  } catch {
    /* 日志失败不影响请求 */
  }
}

/**
 * 按请求上下文出票。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string, qimei36?: string }} [account]
 * @returns {Promise<string>}
 */
export async function getUskey(busInfo, appVersion, account = {}) {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")

  try {
    const ticket = await fingerprintUskey(busInfo, account)
    if (ticket) return ticket
  } catch (err) {
    fingerprintError = `纯 JS 算法出票失败：${err?.message ?? err}`
    warn(fingerprintError)
  }

  if (process.env.MARVIS_ALLOW_RANDOM_USKEY === "1") {
    warn(`纯 JS 算法出票失败，使用随机 uskey；上游会 4100404。`)
    return localUskey()
  }

  throw new Error(`Marvis 设备指纹出票失败（纯 JS 算法）：${fingerprintError || "未知原因"}。`)
}

/** 设备 qimei36：MARVIS_QIMEI36 → 纯 JS 缓存 */
export async function qimei36Of(openid = "") {
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (/^[0-9a-f]{36,40}$/i.test(env)) return env.toLowerCase()
  await loadQimeiCache()
  if (openid) {
    const cached = qimeiByOpenid.get(String(openid))
    if (cached) return cached
  }
  if (lastQimei36) return lastQimei36
  return ""
}

/** 客户端版本（写进 MarvisExt 的 clientVersion） */
export function clientVersion() {
  const env = String(process.env.MARVIS_CLIENT_VERSION || "").trim()
  if (env) return env
  return "1.60.3800.870"
}

/** 本地随机 uskey —— 只用于开发兜底（正式环境必 4100404） */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

// ——— 风控后自动换设备 ———
//
// 上游风控（4100404）按设备 qimei36 判。同一账号被风控持续一段时间
// 仍未解封 → 给它换一台算法生成的虚拟设备（新随机 MAC → 新 qimei36），写回 qimei 缓存，
// 下次请求生效。一次成功应答就清零计时。
//
// 可调：MARVIS_ROTATE_AFTER_MIN（多久算"持续被风控"，默认 120）
//       MARVIS_ROTATE_COOLDOWN_MIN（两次换设备至少间隔，默认 60）
//       MARVIS_ROTATE_MAX_DAY（每账号 24 小时内最多换几次，默认 4）

function minutesEnv(name, def) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v * 60_000 : def * 60_000
}

const ROTATE_STATE_FILE = "marvis-risk-rotate.json"
let _rotateState = null

let _rotateStateLoading = null

async function loadRotateState() {
  if (_rotateState) return _rotateState
  if (!_rotateStateLoading) {
    _rotateStateLoading = (async () => {
      let data = {}
      try {
        data = JSON.parse(await readFile(join(configDir(), ROTATE_STATE_FILE), "utf8"))
      } catch {
        /* 没有就是空 */
      }
      _rotateState = data && typeof data === "object" ? data : {}
    })()
  }
  await _rotateStateLoading
  return _rotateState
}

async function saveRotateState() {
  await writeJsonFile(join(configDir(), ROTATE_STATE_FILE), _rotateState ?? {})
}

/** 生成一个随机单播 MAC（hex，无分隔符）—— 轮换设备用 */
function randomMac() {
  const b = randomBytes(6)
  b[0] = 0x02 | (b[0] & 0xfc)
  if (!b.some((x) => x)) b[5] = 1
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
}

const DAY_MS = 24 * 3600 * 1000

/**
 * 该换设备了吗？（纯函数，供单测）
 *
 * @param {{firstBlockedAt?: number, rotations?: number[]}} rec
 * @param {number} now
 * @param {{afterMs?: number, coolMs?: number, maxDay?: number}} [opts]
 * @returns {boolean}
 */
export function rotationDue(rec, now, opts = {}) {
  if (!rec || !rec.firstBlockedAt) return false
  const afterMs = opts.afterMs ?? minutesEnv("MARVIS_ROTATE_AFTER_MIN", 120)
  const coolMs = opts.coolMs ?? minutesEnv("MARVIS_ROTATE_COOLDOWN_MIN", 60)
  const maxDay = opts.maxDay ?? (Number(process.env.MARVIS_ROTATE_MAX_DAY) || 4)
  if (now - rec.firstBlockedAt < afterMs) return false
  const recent = (rec.rotations || []).filter((t) => typeof t === "number" && now - t < DAY_MS)
  const last = recent.length ? recent[recent.length - 1] : 0
  if (last && now - last < coolMs) return false
  if (recent.length >= maxDay) return false
  return true
}

/**
 * 这个账号这次被风控了（上游 4100404）。
 * 首次记下时间；持续超过阈值就给它换一台虚拟设备。
 * 成功应答后由 clearRiskBlocked() 清零。
 *
 * @param {string} openid
 * @returns {Promise<{rotated: boolean}>}
 */
export async function noteRiskBlocked(openid) {
  if (!openid || process.env.NODE_TEST_CONTEXT) return { rotated: false }
  const now = Date.now()
  const st = await loadRotateState()
  const rec = st[openid] || (st[openid] = { firstBlockedAt: now, rotations: [] })
  if (!rec.firstBlockedAt) rec.firstBlockedAt = now
  rec.lastBlockedAt = now

  const recent = (Array.isArray(rec.rotations) ? rec.rotations : []).filter(
    (t) => typeof t === "number" && now - t < DAY_MS,
  )
  rec.rotations = recent
  if (!rotationDue(rec, now)) {
    await saveRotateState()
    return { rotated: false }
  }

  const mod = await loadFingerprint()
  const cfg = mod && typeof mod.qimeiConfig === "function" ? await mod.qimeiConfig() : null
  if (!cfg) return { rotated: false }

  try {
    const mac = randomMac()
    const { qimei36: q } = await mod.generateQimei(mac, cfg)
    if (typeof q !== "string" || !/^[0-9a-f]{36}$/i.test(q)) return { rotated: false }
    qimeiByOpenid.set(openid, q.toLowerCase())
    await saveQimeiCache()
    rec.rotations = [...recent, now]
    rec.firstBlockedAt = now
    rec.mac = mac
    await saveRotateState()
    try {
      console.warn(`[marvis] 风控持续 → 给账号 ${openid.slice(0, 8)} 换了一台虚拟设备（qimei ${q.slice(0, 12)}…）`)
    } catch {
      /* 没有 console 就算了 */
    }
    return { rotated: true }
  } catch {
    return { rotated: false }
  }
}

/** 这个账号成功应答了：清掉它的风控计时 */
export async function clearRiskBlocked(openid) {
  if (!openid || process.env.NODE_TEST_CONTEXT) return
  const st = await loadRotateState()
  if (st[openid]) {
    delete st[openid]
    await saveRotateState()
  }
}

// ——— 设备级本地冷却（4100404 之后本地挡一段时间，不再打上游）——————
//
// 第一次 4100404 冷却 10 分钟；上一轮冷却结束后再次 4100404 → 翻倍（20 / 40 / 80），
// 封顶 120 分钟；一轮冷却内重复不升级。一次成功应答（或换了新设备）就清零，回到 10 分钟。
//
// 可调：MARVIS_COOLDOWN_FIRST_MIN（默认 10）、MARVIS_COOLDOWN_MAX_MIN（默认 120）、
//       MARVIS_COOLDOWN_DISABLE=1 关掉本地冷却

const COOLDOWN_FILE = "marvis-risk-cooldown.json"
let _cooldownState = null

let _cooldownStateLoading = null

async function loadCooldownState() {
  if (_cooldownState) return _cooldownState
  if (!_cooldownStateLoading) {
    _cooldownStateLoading = (async () => {
      let data = {}
      try {
        data = JSON.parse(await readFile(join(configDir(), COOLDOWN_FILE), "utf8"))
      } catch {
        /* 没有就是空 */
      }
      _cooldownState = data && typeof data === "object" ? data : {}
    })()
  }
  await _cooldownStateLoading
  return _cooldownState
}

async function saveCooldownState() {
  await writeJsonFile(join(configDir(), COOLDOWN_FILE), _cooldownState ?? {})
}

/**
 * 冷却梯子：第 step 次（0 起）的毫秒数 —— 10 / 20 / 40 / 80 / 120（封顶）分钟。
 * 纯函数，供单测。
 */
export function cooldownMsForStep(step, opts = {}) {
  const firstMs = opts.firstMs ?? minutesEnv("MARVIS_COOLDOWN_FIRST_MIN", 10)
  const maxMs = opts.maxMs ?? minutesEnv("MARVIS_COOLDOWN_MAX_MIN", 120)
  const n = Math.max(0, Math.min(10, Number(step) || 0))
  return Math.min(firstMs * 2 ** n, maxMs)
}

function cooldownDisabled() {
  if (process.env.MARVIS_COOLDOWN_DISABLE === "1") return true
  if (process.env.NODE_TEST_CONTEXT && !process.env.MARVIS_COOLDOWN_TEST) return true
  return false
}

/** 这个账号现在还在冷却里吗？返回剩余毫秒（0 = 没在冷却） */
export async function riskCooldownLeft(openid, now = Date.now()) {
  if (!openid || cooldownDisabled()) return 0
  const st = await loadCooldownState()
  const rec = st[openid]
  if (!rec || typeof rec.until !== "number") return 0
  return Math.max(0, rec.until - now)
}

/**
 * 记一次 4100404：开始或升级冷却。返回 { ms, until, step }。
 * 还在本轮冷却里（now < until）→ 不升级，只返回剩余。
 */
export async function noteRiskCooldown(openid, now = Date.now()) {
  if (!openid || cooldownDisabled()) return { ms: 0, until: 0, step: 0 }
  const st = await loadCooldownState()
  const prev = st[openid]
  let step = 0
  if (prev && typeof prev.until === "number") {
    if (now < prev.until) {
      return { ms: prev.until - now, until: prev.until, step: Number(prev.step) || 0 }
    }
    step = (Number(prev.step) || 0) + 1
  }
  const ms = cooldownMsForStep(step)
  const until = now + ms
  st[openid] = { until, step, at: now }
  await saveCooldownState()
  return { ms, until, step }
}

/** 成功应答（或换了新设备）后清掉这个账号的冷却 */
export async function clearRiskCooldown(openid) {
  if (!openid || cooldownDisabled()) return
  const st = await loadCooldownState()
  if (!(openid in st)) return
  delete st[openid]
  await saveCooldownState()
}
