// Linux 浏览器探测回归 —— 离线，不依赖本机装了什么。
//
// 症状：Linux 桌面装了 Chromium（/usr/bin/chromium），登录却报
// 「没有找到可用的 Chromium 内核浏览器」—— 旧实现只查 ~/.config/<浏览器>/<浏览器>
// 这些 profile 目录（不是可执行文件），PATH 里的真浏览器一个都没查。

import test from "node:test"
import assert from "node:assert/strict"

import { browserCandidates, findBrowser, resetBrowserCache } from "../src/marvis/browser.mjs"

const LINUX_ENV = { HOME: "/home/nobody", PATH: "/usr/local/bin:/usr/bin:/bin" }
const noLookup = () => ""

test("Linux：PATH 里的 chromium 出现在候选里，显示名是 Chromium", async () => {
  const cands = await browserCandidates({ platform: "linux", env: LINUX_ENV, lookup: noLookup })
  assert.deepEqual(
    cands.find((b) => b.path === "/usr/bin/chromium"),
    { name: "Chromium", path: "/usr/bin/chromium" },
  )
})

test("Linux：findBrowser 能找到 PATH 里的 Chromium", async () => {
  resetBrowserCache()
  try {
    const browser = await findBrowser({
      platform: "linux",
      env: LINUX_ENV,
      exists: (p) => p === "/usr/bin/chromium",
      lookup: noLookup,
    })
    assert.deepEqual(browser, { name: "Chromium", path: "/usr/bin/chromium" })
  } finally {
    resetBrowserCache()
  }
})

test("Linux：google-chrome / brave / vivaldi / edge 的 PATH 可执行文件都能识别", async () => {
  const exes = [
    ["google-chrome", "Chrome"],
    ["google-chrome-stable", "Chrome"],
    ["chromium-browser", "Chromium"],
    ["brave-browser", "Brave"],
    ["vivaldi-stable", "Vivaldi"],
    ["microsoft-edge", "Edge"],
  ]
  const env = { HOME: "/home/nobody", PATH: "/opt/other/bin:/usr/bin" }
  const cands = await browserCandidates({ platform: "linux", env, lookup: noLookup })
  for (const [exe, name] of exes) {
    assert.deepEqual(
      cands.find((b) => b.path === `/usr/bin/${exe}`),
      { name, path: `/usr/bin/${exe}` },
      `${exe} 应映射为 ${name}`,
    )
  }
})

test("Linux：不在 PATH 里的常见安装位置（/opt、snap、flatpak）也能找到", async () => {
  const env = { HOME: "/home/nobody", PATH: "" }
  const cands = await browserCandidates({ platform: "linux", env, lookup: noLookup })
  const paths = cands.map((b) => b.path)
  for (const p of [
    "/opt/google/chrome/google-chrome",
    "/opt/brave.com/brave/brave-browser",
    "/opt/vivaldi/vivaldi",
    "/opt/microsoft/msedge/microsoft-edge",
    "/snap/bin/chromium",
    "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
    "/home/nobody/.local/share/flatpak/exports/bin/org.chromium.Chromium",
  ]) {
    assert.ok(paths.includes(p), `候选里应有 ${p}`)
  }
})

test("Linux：没有 PATH 时也不抛错，并保留兜底候选", async () => {
  const cands = await browserCandidates({ platform: "linux", env: { HOME: "/home/nobody" }, lookup: noLookup })
  assert.ok(cands.length > 0)
  assert.ok(cands.some((b) => b.path.startsWith("/opt/") || b.path.startsWith("/snap/")))
})

test("Linux：PATH 里重复目录不会产生重复候选", async () => {
  const env = { HOME: "/home/nobody", PATH: "/usr/bin:/usr/bin:/bin" }
  const cands = await browserCandidates({ platform: "linux", env, lookup: noLookup })
  const chromium = cands.filter((b) => b.path === "/usr/bin/chromium")
  assert.equal(chromium.length, 1)
})

test("Windows / macOS 候选不受影响", async () => {
  const win = await browserCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", PROGRAMFILES: "C:\\Program Files" },
    lookup: noLookup,
  })
  assert.ok(win.some((b) => b.name === "Chrome" && /chrome\.exe$/i.test(b.path)))
  const mac = await browserCandidates({ platform: "darwin", env: {}, lookup: noLookup })
  assert.deepEqual(mac[0], {
    name: "Chrome",
    path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  })
})
