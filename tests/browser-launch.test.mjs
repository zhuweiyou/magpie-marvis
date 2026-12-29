// 隔离登录浏览器的启动加固回归 —— 离线，不依赖本机装了浏览器。
//
// 修的三件事：
//  · Linux 以 root 运行（Docker / NAS）时 Chrome 拒绝启动 —— 自动加 --no-sandbox；
//  · 容器 / 小内存 VM 的 /dev/shm 只有 64MB，Chrome 启动即崩 —— 加 --disable-dev-shm-usage；
//  · 浏览器路径不可执行时 spawn 的 'error' 事件没人接（未捕获异常会带走整个进程），
//    或浏览器启动后立即退出时一直等到 5 分钟超时才报错 —— 现在都立刻给出可读原因。

import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"

import { isolatedLoginArgs, linuxRunFlags, openIsolatedLogin } from "../src/marvis/browser.mjs"

// Linux 在 /bin/false，macOS 在 /usr/bin/false，Windows 用 hostname.exe
// （收到浏览器参数会立刻报错退出）—— 找一个必然存在、启动即退出的可执行文件。
const FALSE_BIN = (
  process.platform === "win32"
    ? [`${process.env.SystemRoot || "C:\\Windows"}\\System32\\hostname.exe`]
    : ["/bin/false", "/usr/bin/false"]
).find((p) => existsSync(p))

test("linuxRunFlags：Linux 非 root 只加 --disable-dev-shm-usage", () => {
  assert.deepEqual(linuxRunFlags({ platform: "linux", uid: 1000 }), ["--disable-dev-shm-usage"])
})

test("linuxRunFlags：Linux root 两个都加（没有 --no-sandbox 会拒绝启动）", () => {
  assert.deepEqual(linuxRunFlags({ platform: "linux", uid: 0 }), ["--disable-dev-shm-usage", "--no-sandbox"])
})

test("linuxRunFlags：macOS / Windows 不加 Linux 专用参数", () => {
  assert.deepEqual(linuxRunFlags({ platform: "darwin", uid: 0 }), [])
  assert.deepEqual(linuxRunFlags({ platform: "win32", uid: 0 }), [])
})

test("isolatedLoginArgs：基础参数不变，Linux root 带上加固参数", () => {
  const args = isolatedLoginArgs({ port: 9222, profile: "/tmp/p", platform: "linux", uid: 0 })
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.includes("--user-data-dir=/tmp/p"))
  assert.ok(args.includes("about:blank"))
  assert.ok(args.includes("--no-sandbox"))
  assert.ok(args.includes("--disable-dev-shm-usage"))
})

test("isolatedLoginArgs：macOS 不带 Linux 专用参数", () => {
  const args = isolatedLoginArgs({ port: 9222, profile: "/tmp/p", platform: "darwin", uid: 0 })
  assert.ok(!args.includes("--no-sandbox"))
  assert.ok(!args.includes("--disable-dev-shm-usage"))
})

test("openIsolatedLogin：浏览器路径不可执行时立刻报可读错误（不崩进程、不等满超时）", async () => {
  const started = Date.now()
  await assert.rejects(
    openIsolatedLogin({
      browser: { name: "Broken", path: "/definitely/not/a/browser" },
      url: "about:blank",
      timeoutMs: 5000,
    }),
    /无法启动浏览器/,
  )
  assert.ok(Date.now() - started < 4000, "应在 5 秒超时之前失败")
})

test("openIsolatedLogin：浏览器启动后立即退出时立刻报错", { skip: !FALSE_BIN }, async () => {
  const started = Date.now()
  await assert.rejects(
    openIsolatedLogin({
      browser: { name: "False", path: FALSE_BIN },
      url: "about:blank",
      timeoutMs: 5000,
    }),
    /浏览器启动后立即退出/,
  )
  assert.ok(Date.now() - started < 4000, "应在 5 秒超时之前失败")
})
