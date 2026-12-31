import test from "node:test"
import assert from "node:assert/strict"
import { unpackToolCallStream, pickChars } from "../src/marvis/tool-unpack-stream.mjs"

const enc = new TextEncoder()
const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "m" }
const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const responseOf = (src) => new Response(new ReadableStream({
  start(c) { c.enqueue(enc.encode(src)); c.close() },
}), { headers: { "content-type": "text/event-stream" } })

async function readAll(src, options) {
  const out = await unpackToolCallStream(responseOf(src), options).text()
  const frames = []
  let done = false
  let blankLines = 0
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "")
    if (line === "") { blankLines += 1; continue }
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") { done = true; continue }
    frames.push(JSON.parse(data))
  }
  return { frames, done, blankLines, raw: out }
}

test("pickChars：积压越多每拍越多，并且有上限", () => {
  assert.ok(pickChars(0) === 0)
  const small = pickChars(20)
  const big = pickChars(5000)
  assert.ok(small >= 1 && small < big)
  assert.ok(big <= 240)
})

test("默认（未打包、未开平滑）不改动响应", async () => {
  const res = responseOf(ev({ ...base, choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }) + "data: [DONE]\n\n")
  const same = unpackToolCallStream(res, { packed: false, smooth: false })
  assert.equal(same, res)
})

test("开启平滑：文本被切片发出，拼回来与原文一致，且不额外空行", async () => {
  const pulse = "钟灵航空的鱼学会了记住事情，"
  const src = Array.from({ length: 40 }, () => ev({ ...base, choices: [{ index: 0, delta: { content: pulse }, finish_reason: null }] }))
    .join("") + "data: [DONE]\n\n"
  const { frames, done, raw } = await readAll(src, { packed: false, smooth: true })
  assert.equal(done, true)
  const text = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(text, pulse.repeat(40))
  assert.ok(frames.length > 40, `应该切成多片，实际 ${frames.length} 片`)
  assert.ok(!raw.includes("\n\n\n"), "不应该出现三连换行")
})

test("开启平滑时工具调用仍被正确还原", async () => {
  const args = '{"tool_name":"web_fetch","arguments":{"url":"https://example.com"}}'
  let src = ev({ ...base, choices: [{ index: 0, delta: { content: "好，去看一眼。" }, finish_reason: null }] })
  src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "invoke_mcp_tool", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 6) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 6) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { frames, done } = await readAll(src, { packed: true, smooth: true })
  assert.equal(done, true)
  let name = null
  let argumentsText = ""
  for (const f of frames) {
    for (const tc of f.choices?.[0]?.delta?.tool_calls ?? []) {
      if (tc.function?.name) name = tc.function.name
      if (tc.function?.arguments) argumentsText += tc.function.arguments
    }
  }
  assert.equal(name, "web_fetch")
  assert.deepEqual(JSON.parse(argumentsText), { url: "https://example.com" })
})

test("模型直接吐真实工具名：参数原样保留，不拆壳成 {}", async () => {
  const args = JSON.stringify({ file_path: "E:\\下载\\x.txt", content: "你好" })
  let src = ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "write", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 5) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 5) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { frames } = await readAll(src, { packed: true, smooth: false })
  let name = null
  let argumentsText = ""
  for (const f of frames) {
    for (const tc of f.choices?.[0]?.delta?.tool_calls ?? []) {
      if (tc.function?.name) name = tc.function.name
      if (tc.function?.arguments) argumentsText += tc.function.arguments
    }
  }
  assert.equal(name, "write")
  assert.deepEqual(JSON.parse(argumentsText), { file_path: "E:\\下载\\x.txt", content: "你好" })
})
