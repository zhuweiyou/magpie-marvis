// 设备指纹 —— uskey 与 qimei36
//
// 2026-11-17 之后，/v1/chat/completions 会校验 MarvisExt.uskey 是否由官方
// Beacon SDK 按**本次请求的 busInfo** 现算；随机串必 4100404。
//
// 出票优先级：
//   1. 原生平台包（optionalDependencies，npm 按 os/cpu 自动选一个）：
//      - @zhuweiyou/magpie-marvis-win32-x64：4 个文件（beacon_napi.node 靠同目录兄弟 DLL 动态加载）
//      - @zhuweiyou/magpie-marvis-darwin-arm64：beacon_napi.node + 同目录 BeaconAPI_Base.framework
//        （其 LC_RPATH 含 @loader_path，framework 必须跟 .node 同目录）
//      init(appKey, appVersion) + getUskey("marvis", busInfo) —— 官方签名
//   2. MARVIS_USKEY_URL 外部出票服务
//   3. 纯 JS 兜底包 @zhuweiyou/magpie-marvis-fallback：其他平台（Linux 等）没有原生
//      平台包时走它 —— 纯 JS mintUskey + qimei36 申请，不依赖 native
//   4. MARVIS_ALLOW_RANDOM_USKEY=1 时的开发兜底（正式环境会 4100404，默认关闭）

import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const IS_MAC = process.platform === "darwin"

/** Windows 四件一起才有用（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
const REQUIRED_WIN = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]
/** macOS 只要 .node + 同目录的 framework（@rpath 走 @loader_path） */
const REQUIRED_MAC = ["beacon_napi.node", "BeaconAPI_Base.framework/Versions/A/BeaconAPI_Base"]
export const REQUIRED = IS_MAC ? REQUIRED_MAC : REQUIRED_WIN

/** native SDK 的业务 id（不是 /v3 的 marvis_client） */
export const USKEY_BUS_ID = process.env.MARVIS_USKEY_BUSID || "marvis"

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const WIN_QIMEI_APPKEY = "0WIN06Y06DKV1IUQ"
const MAC_QIMEI_APPKEY = "0MAC06Y3ZMNM1MH4"

/** 旧版随机兜底的字节长度；只在开发兜底时使用 */
export const USKEY_BYTES = 376

const APP_KEY = process.env.MARVIS_QIMEI_APPKEY || (IS_MAC ? MAC_QIMEI_APPKEY : WIN_QIMEI_APPKEY)

/** 平台包名（npm optionalDependencies 按 os/cpu 只装当前平台那个） */
export function platformPackageName(platform = process.platform, arch = process.arch) {
  if (platform === "win32" && arch === "x64") return "@zhuweiyou/magpie-marvis-win32-x64"
  if (platform === "darwin" && arch === "arm64") return "@zhuweiyou/magpie-marvis-darwin-arm64"
  return null
}

/** 纯 JS 兜底包：不是上面两个原生平台的，都走这个包 */
export const FALLBACK_PACKAGE = "@zhuweiyou/magpie-marvis-fallback"

/** 当前平台该走的兜底包名（两个原生平台返回 null） */
export function platformFallbackName(platform = process.platform, arch = process.arch) {
  return platformPackageName(platform, arch) ? null : FALLBACK_PACKAGE
}

/** 平台包目录：先按包名解析，再退回 repo 的 packages 布局（本地联调） */
function platformNativeDir(platform = process.platform, arch = process.arch) {
  const pkg = platformPackageName(platform, arch)
  if (pkg) {
    try {
      return dirname(require.resolve(`${pkg}/package.json`))
    } catch {
      /* 没装平台包：试 repo 布局 */
    }
  }
  return join(HERE, "..", "..", "..", `magpie-marvis-${platform}-${arch}`)
}

export const NATIVE_DIR = platformNativeDir()

function hasAll(dir) {
  return REQUIRED.every((name) => existsSync(join(dir, name)))
}
/** 只认插件内文件，不再解析别的目录（保留导出给调用方/诊断用） */
export function resolveNativeDir() {
  return NATIVE_DIR
}

let beacon = null
let beaconTried = false
let beaconError = ""
let beaconVersion = ""
let qimeiCache = ""
let externalQimei = ""

/** 纯 JS 兜底包（@zhuweiyou/magpie-marvis-fallback）是普通 dependency，动态加载 */
let fallback = null
let fallbackTried = false
let fallbackError = ""
let fallbackActive = false
let lastFallbackQimei36 = ""
let lastUskeySource = ""
/** openid → qimei36（纯 JS 兜底设备指纹按账号隔离） */
const fallbackQimei = new Map()
let fallbackQimeiLoaded = false

function openidOfBusInfo(busInfo) {
  const m = /(?:^|&)originOpenID=([^&\s]+)/.exec(String(busInfo || ""))
  return m ? m[1] : ""
}

async function loadFallback() {
  if (fallbackTried) return fallback
  fallbackTried = true
  try {
    fallback = await import(FALLBACK_PACKAGE)
    return fallback
  } catch (err) {
    fallbackError = `兜底包加载失败：${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/** 纯 JS 兜底包的 qimei36 缓存文件：跟着 magpie 配置目录走 */
function fallbackQimeiCacheFile() {
  if (process.env.MARVIS_QIMEI_CACHE) return String(process.env.MARVIS_QIMEI_CACHE)
  const base =
    String(process.env.MAGPIE_CONFIG || "").trim() ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "") ||
    join(homedir(), ".config", "magpie")
  return join(base, "marvis-qimei-cache.json")
}

function loadFallbackQimeiCache() {
  if (fallbackQimeiLoaded) return
  fallbackQimeiLoaded = true
  try {
    const data = JSON.parse(readFileSync(fallbackQimeiCacheFile(), "utf8"))
    for (const [openid, rec] of Object.entries(data || {})) {
      const q = rec && typeof rec === "object" ? rec.qimei36 : rec
      if (typeof q === "string" && /^[0-9a-f]{36}$/i.test(q)) fallbackQimei.set(openid, q.toLowerCase())
    }
  } catch {
    /* 没有缓存文件是正常情况 */
  }
}

function saveFallbackQimeiCache() {
  try {
    const data = {}
    for (const [openid, q] of fallbackQimei) data[openid] = { qimei36: q, at: new Date().toISOString() }
    const file = fallbackQimeiCacheFile()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    /* 写不进去就算了 */
  }
}

/**
 * 纯 JS 兜底出票：openid 派生固定 MAC → 申请 qimei36（按 openid 缓存）→ mintUskey。
 * 第一次 600ms 左右，之后 1ms；qimei36 落盘，重启不重申请。
 *
 * @param {string} busInfo
 * @param {{ login_openid?: string }} account
 * @returns {Promise<string>} 失败返回空串；具体错误在 fallbackError 里
 */
async function fallbackUskey(busInfo, account = {}) {
  const mod = await loadFallback()
  if (!mod) return ""
  const openid = String(account.login_openid ?? "").trim() || openidOfBusInfo(busInfo)
  if (!openid) {
    fallbackError = "纯 JS 兜底出票失败：没有 originOpenID"
    return ""
  }

  loadFallbackQimeiCache()
  let qimei36 = fallbackQimei.get(openid) || ""
  if (!qimei36) {
    const config = typeof mod.qimeiConfig === "function" ? mod.qimeiConfig() : null
    if (!config) throw new Error("qimei-default.json 读取失败")
    const generated = await mod.generateQimei(mod.macForOpenid(openid), config)
    qimei36 = String(generated?.qimei36 ?? "").trim().toLowerCase()
    if (!/^[0-9a-f]{36}$/.test(qimei36)) throw new Error(`qimei36 不合法：${qimei36}`)
    fallbackQimei.set(openid, qimei36)
    saveFallbackQimeiCache()
  }

  const ticket = String(mod.mintUskey(qimei36, busInfo) ?? "").trim()
  if (!ticket) throw new Error("mintUskey 返回空")
  lastFallbackQimei36 = qimei36
  fallbackActive = true
  fallbackError = ""
  lastUskeySource = "fallback"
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
 * 加载官方 Beacon SDK。
 *
 * ⚠ 真实签名是 `init(appKey, appVersion)`，不是 `init({ appKey, appVersion })`；
 *   `getUskey` 的第二参是 **busInfo 字符串**，不是 `{ reqScene, taskType }`。
 *   旧实现两处都传错，所以即使放了平台文件也拿不到与请求上下文绑定的票。
 *
 * @param {string} appVersion
 * @returns {object | null}
 */
function loadBeacon(appVersion) {
  const dir = NATIVE_DIR
  if (beaconTried && beacon && hasAll(dir)) return beacon
  if (beaconTried) return beacon
  beaconTried = true
  beaconVersion = String(appVersion || clientVersion())
  try {
    const missing = REQUIRED.filter((n) => !existsSync(join(dir, n)))
    if (missing.length) {
      beaconError = `缺 ${missing.join(" / ")}（目录 ${dir}）。请确认已安装平台包 ${platformPackageName() ?? "(当前平台无匹配包)"}。`
      return null
    }
    const mod = require(join(dir, "beacon_napi.node"))
    try {
      mod.init(APP_KEY, beaconVersion)
    } catch (err) {
      beaconError = `Beacon init 失败：${err?.message ?? err}`
    }
    beacon = mod
    return mod
  } catch (err) {
    beaconError = `Beacon 加载失败：${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/** 外部出票服务地址：环境变量优先，其次平台包目录 uskey-url.txt */
function uskeyUrl() {
  const env = String(process.env.MARVIS_USKEY_URL || "").trim()
  if (env) return env
  for (const name of ["uskey-url.txt", "uskey_url.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (v) return v
    } catch {
      /* 文件不存在就继续 */
    }
  }
  return ""
}

/**
 * 从外部出票服务取一张 uskey。
 * 请求：POST `MARVIS_USKEY_URL` body `{busid, businfo, common}`；响应 `{uskey}` 或纯文本。
 */
async function externalUskey(common, busInfo) {
  const url = uskeyUrl()
  if (!url) return ""
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busid: USKEY_BUS_ID, businfo: busInfo, common }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const text = await res.text()
    try {
      const json = JSON.parse(text)
      const q = String(json?.qimei36 || json?.data?.qimei36 || "").trim()
      if (q) externalQimei = q
      return String(json?.uskey || json?.data?.uskey || "").trim()
    } catch {
      return text.trim()
    }
  } catch {
    return ""
  }
}

/**
 * 按请求上下文出票（single 的主路径）。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @returns {Promise<string>}
 */
export async function getUskey(busInfo, appVersion, account = {}) {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")
  lastUskeySource = ""

  const common = {
    guid: String(account.guid ?? ""),
    login_openid: String(account.login_openid ?? ""),
    login_type: String(account.login_type ?? "6"),
  }
  const mod = loadBeacon(appVersion)
  if (mod && typeof mod.getUskey === "function") {
    try {
      const ticket = String(mod.getUskey(USKEY_BUS_ID, busInfo) ?? "").trim()
      if (ticket && ticket !== "null") {
        lastUskeySource = "native"
        return ticket
      }
      beaconError = beaconError || "getUskey 返回空"
    } catch (err) {
      beaconError = `getUskey 失败：${err?.message ?? err}`
    }
  }

  const external = await externalUskey(common, busInfo)
  if (external) {
    lastUskeySource = "external"
    return external
  }

  try {
    const ticket = await fallbackUskey(busInfo, account)
    if (ticket) return ticket
  } catch (err) {
    fallbackError = `纯 JS 兜底出票失败：${err?.message ?? err}`
    warn(fallbackError)
  }

  if (process.env.MARVIS_ALLOW_RANDOM_USKEY === "1") {
    warn(`没有可用的 Beacon 出票（${beaconError || "native 不可用"}），使用随机 uskey；上游会 4100404。`)
    return localUskey()
  }

  throw new Error(
    `Marvis 设备指纹出票失败：${beaconError || "Beacon 不可用"}。` +
      `请确认已安装对应的平台包（@zhuweiyou/magpie-marvis-win32-x64 / @zhuweiyou/magpie-marvis-darwin-arm64），` +
      `其他平台请确认已安装纯 JS 兜底包（${FALLBACK_PACKAGE}）${fallbackError ? `：${fallbackError}` : ""}。` +
      `Docker 场景可设置 MARVIS_USKEY_URL。`,
  )
}

/** 设备 qimei36：MARVIS_QIMEI36 → 平台包目录 qimei36.txt → Beacon.getQimei() → 兜底包缓存 */
export function qimei36Of(openid = "") {
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (/^[0-9a-f]{36,40}$/i.test(env)) return env.toLowerCase()
  if (qimeiCache) return qimeiCache
  if (externalQimei) return externalQimei
  if (lastUskeySource === "fallback" && openid) {
    loadFallbackQimeiCache()
    const cached = fallbackQimei.get(String(openid))
    if (cached) return cached
  }
  if (lastUskeySource === "fallback" && lastFallbackQimei36) return lastFallbackQimei36

  for (const name of ["qimei36.txt", "qimei.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (/^[0-9a-f]{36,40}$/i.test(v)) {
        qimeiCache = v.toLowerCase()
        return qimeiCache
      }
    } catch {
      /* 文件不存在就继续 */
    }
  }

  const mod = loadBeacon(clientVersion())
  if (mod && typeof mod.getQimei === "function") {
    try {
      const v = String(mod.getQimei() ?? "").trim()
      if (v) {
        qimeiCache = v
        return v
      }
    } catch {
      /* ignore */
    }
  }
  return ""
}

/** 兼容旧名字（测试 / 旧调用方） */
export const qimei36 = qimei36Of

/** 客户端版本（写进 MarvisExt 的 clientVersion / clientPlatformVersion） */
export function clientVersion() {
  const env = String(process.env.MARVIS_CLIENT_VERSION || "").trim()
  if (env) return env
  return IS_MAC ? "1.60.3111" : "1.60.3700.78"
}

/** 本地随机 uskey —— 只用于开发兜底（正式环境必 4100404） */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/** `localUskey()` 的别名，保留旧名字方便迁移 */
export function syntheticUskey() {
  return localUskey()
}

/** 当前是否在用官方 Beacon SDK 签指纹（诊断用） */
export function usingNativeFingerprint() {
  return loadBeacon(clientVersion()) !== null
}

export function usingFallbackFingerprint() {
  return fallbackActive
}

export function fingerprintStatus() {
  const native = usingNativeFingerprint()
  const qimei = qimei36Of()
  return {
    native,
    nativeDir: NATIVE_DIR,
    beaconVersion,
    beaconError,
    fallback: fallbackActive,
    fallbackError,
    qimei36: qimei ? `${qimei.slice(0, 6)}…` : "",
    qimei36Length: qimei.length,
    backend: lastUskeySource || (native ? "native" : uskeyUrl() ? "external" : "random"),
  }
}

/** 给用户看的说明 */
export function fingerprintHint() {
  if (usingNativeFingerprint()) return "使用插件内置的 Marvis Beacon SDK 现签设备指纹"
  if (fallbackActive) return "使用纯 JS 兜底包现签设备指纹"
  if (uskeyUrl()) return "使用外部出票服务（MARVIS_USKEY_URL / 平台包 uskey-url.txt）"
  return "未配置真实出票：随机 uskey 会被上游 4100404 拦截"
}
