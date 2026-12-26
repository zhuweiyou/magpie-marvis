// 流式平滑层的行为约束
//
// 这里只钉「协议层面必须成立」的几件事，不断言具体节奏数值（节奏是旋钮，会调）：
//   1. 一个字都不能丢、顺序不变
//   2. `[DONE]` / `finish_reason` 一定在正文之后（否则宿主会截断后半段）
//   3. tool_calls / role / usage 原样透传，不和正文换位置
//   4. 非 SSE / 没有 body 的响应一个字节都不碰

import test from "node:test"
import assert from "node:assert/strict"
import { isEventStream, smoothSetting, smoothStream } from "../src/marvis/smooth-stream.mjs"

const encoder = new TextEncoder()

function sseResponse(pieces, { gapMs = 0, failWith = null } = {}) {
  const stream = new ReadableStream({
    async start(controller) {
      for (const piece of pieces) {
        if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
        controller.enqueue(encoder.encode(piece))
      }
      if (failWith) {
        // 先让正文到达，再让上游出错 —— 模拟连接中途断掉（而不是一开始就连不上）
        if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
        controller.error(failWith)
        return
      }
      controller.close()
    },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

function chunk(content, extra = {}) {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content, ...extra }, finish_reason: null }] })}\n\n`
}

function roleEvent() {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`
}

function finishEvent() {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
}

/** 正文和 finish_reason 挤在同一条事件里（上游偶尔就是这么 flush 的） */
function contentWithFinish(content) {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\n`
}

/** n>1：第 index 号候选的正文 */
function choiceChunk(content, index, finish = null) {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index, delta: { content }, finish_reason: finish }] })}\n\n`
}

function usageEvent() {
  return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`
}

const DONE = "data: [DONE]\n\n"

/** 把 SSE 文本拆成 [{kind, payload}] */
function events(text) {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data:"))
      if (!line) return { kind: "other", payload: block }
      const data = line.slice(5).trim()
      if (data === "[DONE]") return { kind: "done" }
      let json
      try {
        json = JSON.parse(data)
      } catch {
        return { kind: "other", payload: block }
      }
      const choice = json?.choices?.[0] ?? {}
      const delta = choice.delta ?? {}
      if (delta.content) return { kind: "content", text: delta.content, json }
      if (delta.tool_calls) return { kind: "tool", json }
      if (choice.finish_reason) return { kind: "finish", json }
      return { kind: "meta", json }
    })
}

const FAST = { frameMs: 4, budgetMs: 40, tailMs: 60 }

test("smoothStream: 正文一个字不丢、顺序不变", async () => {
  const parts = [roleEvent(), chunk("深夜的城市地铁，"), chunk("像一条被灯光轻轻撑开的河。"), finishEvent(), DONE]
  const text = await smoothStream(sseResponse(parts, { gapMs: 10 }), FAST).text()
  const list = events(text)
  const content = list.filter((e) => e.kind === "content").map((e) => e.text).join("")
  assert.equal(content, "深夜的城市地铁，像一条被灯光轻轻撑开的河。")
})

test("smoothStream: [DONE] 与 finish_reason 一定排在所有正文之后", async () => {
  const parts = [roleEvent(), chunk("一二三四五六七八九十"), finishEvent(), DONE]
  const list = events(await smoothStream(sseResponse(parts, { gapMs: 10 }), FAST).text())
  const lastContent = list.map((e) => e.kind).lastIndexOf("content")
  assert.ok(lastContent >= 0, "应该有正文事件")
  const finishIndex = list.findIndex((e) => e.kind === "finish")
  const doneIndex = list.findIndex((e) => e.kind === "done")
  assert.ok(finishIndex > lastContent, "finish 必须晚于最后一段正文")
  assert.ok(doneIndex > finishIndex, "[DONE] 必须在 finish 之后")
  assert.equal(list.at(-1).kind, "done")
})

test("smoothStream: 把整块摊成多帧（块数变多、字数不变）", async () => {
  const parts = [roleEvent(), chunk("甲".repeat(40)), finishEvent(), DONE]
  const rawText = await sseResponse(parts).text()
  const smoothed = await smoothStream(sseResponse(parts), FAST).text()
  const rawContentEvents = events(rawText).filter((e) => e.kind === "content")
  const smoothContentEvents = events(smoothed).filter((e) => e.kind === "content")
  assert.equal(rawContentEvents.length, 1)
  assert.ok(smoothContentEvents.length > 3, `应该被摊成多帧，实际 ${smoothContentEvents.length}`)
  assert.equal(smoothContentEvents.map((e) => e.text).join(""), "甲".repeat(40))
})

test("smoothStream: 每个 delta 都带 role 时也不能变成「直吐」（上游真实形状）", async () => {
  // 上游实测每个 event 都带 `role: "assistant"`，早期版本把它当成「顺序敏感字段」，
  // 结果每个 delta 都走「立即放行」分支 —— 平滑层等于没开。这条是那个 bug 的回归。
  const withRole = (content) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`
  const parts = [withRole("甲".repeat(30)), withRole("乙".repeat(30)), finishEvent(), DONE]
  const list = events(await smoothStream(sseResponse(parts, { gapMs: 6 }), FAST).text())
  const contentEvents = list.filter((e) => e.kind === "content")
  assert.ok(contentEvents.length > 3, `role 不该让每个 delta 都立即放行，实际 ${contentEvents.length} 段`)
  assert.equal(contentEvents.map((e) => e.text).join(""), "甲".repeat(30) + "乙".repeat(30))
})

test("smoothStream: tool_calls 原样透传，且不与正文换位置", async () => {
  const toolChunk = `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: null }],
  })}\n\n`
  const parts = [roleEvent(), chunk("先说话"), toolChunk, finishEvent(), DONE]
  const list = events(await smoothStream(sseResponse(parts, { gapMs: 8 }), FAST).text())
  const kinds = list.map((e) => e.kind)
  const lastContent = kinds.lastIndexOf("content")
  const toolIndex = kinds.indexOf("tool")
  assert.ok(toolIndex > lastContent, "tool_calls 之前的正文必须先吐完")
  const tool = list[toolIndex].json.choices[0].delta.tool_calls[0]
  assert.equal(tool.id, "call_1")
  assert.equal(tool.function.name, "f")
  assert.equal(tool.function.arguments, "{}")
})

test("smoothStream: 空的 tool_calls: [] 不能让每个 delta 立即放行", async () => {
  // 上游 / 前置代理常把空数组 `tool_calls: []`、空对象 `function_call: {}` 序列化进每条 delta。
  // 之前按「非 undefined」判定顺序敏感字段，于是每个 delta 都 drainNow —— 平滑静默失效
  // （60 字只剩 2 个正文 chunk，且没有任何报错）。这条是那个洞的回归。
  const withEmptyCalls = (content) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content, tool_calls: [] }, finish_reason: null }] })}\n\n`
  const parts = [withEmptyCalls("甲".repeat(30)), withEmptyCalls("乙".repeat(30)), finishEvent(), DONE]
  const list = events(await smoothStream(sseResponse(parts, { gapMs: 6 }), FAST).text())
  const contentEvents = list.filter((e) => e.kind === "content")
  assert.ok(contentEvents.length > 5, `空 tool_calls 不该让 delta 立即放行，实际 ${contentEvents.length} 段`)
  assert.equal(contentEvents.map((e) => e.text).join(""), "甲".repeat(30) + "乙".repeat(30))
})

test("smoothStream: 非 SSE 响应原样返回（同一个对象）", () => {
  const response = new Response("{}", { headers: { "content-type": "application/json" } })
  assert.equal(isEventStream(response), false)
  assert.equal(smoothStream(response), response)
})

test("smoothStream: 没有 body 的响应原样返回", () => {
  const response = new Response(null, { status: 204, headers: { "content-type": "text/event-stream" } })
  assert.equal(isEventStream(response), false)
  assert.equal(smoothStream(response), response)
})

test("smoothStream: 正文和 finish_reason 在同一条事件里也要摊开", async () => {
  // 上游偶尔把「最后一块正文 + finish_reason」打包成一条事件。之前这里走 drainNow，
  // 整块一口气砸出去，等于最后一段没平滑 —— 这是那个洞的回归。
  const text = "丙".repeat(60)
  const list = events(await smoothStream(sseResponse([roleEvent(), contentWithFinish(text)], { gapMs: 6 }), FAST).text())
  const contentEvents = list.filter((e) => e.kind === "content")
  assert.ok(contentEvents.length > 3, `应该被摊成多帧，实际 ${contentEvents.length} 段`)
  assert.equal(contentEvents.map((e) => e.text).join(""), text)
  assert.ok(list.map((e) => e.kind).lastIndexOf("content") < list.findIndex((e) => e.kind === "finish"))
})

test("smoothStream: 收尾后的 usage 事件不会把缓冲一次性倒掉", async () => {
  const text = "丁".repeat(200)
  const list = events(
    await smoothStream(sseResponse([roleEvent(), chunk(text), finishEvent(), usageEvent(), DONE], { gapMs: 6 }), {
      frameMs: 4,
      budgetMs: 800,
      tailMs: 60,
    }).text(),
  )
  const contentEvents = list.filter((e) => e.kind === "content")
  assert.ok(contentEvents.length > 3, `usage 不该绕过节奏，实际 ${contentEvents.length} 段`)
  assert.equal(contentEvents.map((e) => e.text).join(""), text)
  const kinds = list.map((e) => e.kind)
  assert.ok(kinds.lastIndexOf("content") < kinds.indexOf("finish"), "finish 必须晚于最后一段正文")
  assert.ok(kinds.lastIndexOf("meta") > kinds.indexOf("finish"), "usage 要跟着 finish 一起排队")
})

test("smoothStream: 只有 [DONE]、没有 finish_reason 也受收尾硬上限约束", async () => {
  // 上游只发 [DONE]（或者代理把 finish_reason 吞了）时，之前没有收尾时钟，
  // 400 字要按指数尾巴滴两秒多。现在 [DONE] / 正常结束都会起时钟。
  const started = performance.now()
  const text = await smoothStream(sseResponse([roleEvent(), chunk("戊".repeat(400)), DONE]), {
    frameMs: 4,
    budgetMs: 800,
    tailMs: 120,
  }).text()
  const elapsed = performance.now() - started
  const list = events(text)
  assert.equal(list.at(-1).kind, "done")
  assert.equal(list.filter((e) => e.kind === "content").map((e) => e.text).join(""), "戊".repeat(400))
  assert.ok(elapsed < 900, `400 字收尾用了 ${Math.round(elapsed)}ms，硬上限没生效`)
})

test("smoothStream: 上游中途断流以 error 收尾，不伪装成正常结束", async () => {
  const boom = new Error("upstream boom")
  const started = performance.now()
  const response = smoothStream(
    sseResponse([roleEvent(), chunk("己".repeat(200))], { gapMs: 10, failWith: boom }),
    { frameMs: 4, budgetMs: 800, tailMs: 400 },
  )
  await assert.rejects(() => response.text(), /upstream boom/)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 900, `断流后拖了 ${Math.round(elapsed)}ms 才把错误交给宿主`)
})

test("smoothStream: 上游已 errored 后取消消费者不产生 unhandledRejection", async () => {
  // reader.cancel() 返回的 Promise 在上游已 errored 时会 reject —— 同步 try/catch 接不住，
  // 不接住就是进程级 unhandledRejection（Node 默认直接 throw，可能崩掉 magpie）。
  // 用大 frameMs 把「pump 已记下 fatal、tick 还没把 error 交给宿主」的窗口拉宽，
  // 在这个窗口里取消宿主流，命中 stop() 里的那一枪。
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on("unhandledRejection", onRejection)
  try {
    const response = sseResponse([chunk("庚".repeat(120))], { gapMs: 10, failWith: new Error("upstream boom") })
    const smoothed = smoothStream(response, { frameMs: 100, budgetMs: 800, tailMs: 400 })
    const host = smoothed.body.getReader()
    await new Promise((resolve) => setTimeout(resolve, 30)) // 上游 error 已到 pump，tick 还没跑
    await host.cancel("bye").catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.deepEqual(rejections, [], "取消已 errored 的上游不能留下 unhandledRejection")
  } finally {
    process.off("unhandledRejection", onRejection)
  }
})

test("smoothStream: n>1 时别的候选不会被并到 index 0", async () => {
  const parts = [
    choiceChunk("A1", 0),
    choiceChunk("B1", 1),
    choiceChunk("A2", 0, "stop"),
    choiceChunk("B2", 1, "stop"),
    DONE,
  ]
  const list = events(await smoothStream(sseResponse(parts, { gapMs: 6 }), FAST).text())
  const content = list.filter((e) => e.kind === "content")
  const byIndex = new Map()
  for (const event of content) {
    const index = event.json.choices[0].index
    byIndex.set(index, (byIndex.get(index) ?? "") + event.text)
  }
  assert.equal(byIndex.get(0), "A1A2")
  assert.equal(byIndex.get(1), "B1B2")
})

test("smoothStream: emoji / 代理对不会被切坏", async () => {
  const text = "👨‍👩‍👧‍👦🌏🎉".repeat(10)
  const list = events(await smoothStream(sseResponse([roleEvent(), chunk(text), finishEvent(), DONE], { gapMs: 4 }), FAST).text())
  const joined = list.filter((e) => e.kind === "content").map((e) => e.text).join("")
  assert.equal(joined, text)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(joined), "不能出现孤立代理对")
})

test("smoothSetting: env 优先，别名先于数字解析（MARVIS_SMOOTH=1 是默认预算）", () => {
  const withOption = (value) => ({ magpie: { option: (provider, key) => (provider === "marvis" && key === "smooth_stream" ? value : undefined) } })
  // 别名：1 / on / true 都是「开 + 默认预算」，不能被 Number() 吃成 1ms
  for (const env of ["1", "on", "true", "yes"]) {
    assert.deepEqual(smoothSetting({}, { env }), { enabled: true }, `${env} 应该是默认预算`)
  }
  for (const env of ["off", "0", "false", "no"]) {
    assert.deepEqual(smoothSetting(withOption(true), { env }), { enabled: false }, `${env} 应该压过开关`)
  }
  assert.deepEqual(smoothSetting({}, { env: "800" }), { enabled: true, budgetMs: 800 })
  // 没有 env 时看供应商卡片上的开关；没有 option() 就当默认关
  assert.deepEqual(smoothSetting(withOption(true), { env: "" }), { enabled: true })
  assert.deepEqual(smoothSetting(withOption(false), { env: "" }), { enabled: false })
  assert.deepEqual(smoothSetting({}, { env: "" }), { enabled: false })
  assert.deepEqual(smoothSetting({ magpie: { option: () => { throw new Error("old magpie") } } }, { env: "" }), { enabled: false })
})
