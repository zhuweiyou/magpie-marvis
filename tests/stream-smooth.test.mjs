import test from "node:test"
import assert from "node:assert/strict"
import { unpackToolCallStream } from "../src/marvis/tool-unpack-stream.mjs"

const enc = new TextEncoder()
const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "m" }
const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const responseOf = (src) => new Response(new ReadableStream({
  start(c) { c.enqueue(enc.encode(src)); c.close() },
}), { headers: { "content-type": "text/event-stream" } })

async function collect(src, options) {
  const startedAt = performance.now()
  const out = await unpackToolCallStream(responseOf(src), options).text()
  const elapsed = performance.now() - startedAt
  let content = ""
  let done = false
  for (const line of out.split("\n")) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") { done = true; continue }
    const p = JSON.parse(data)
    const d = p.choices?.[0]?.delta ?? {}
    if (typeof d.content === "string") content += d.content
  }
  return { content, done, elapsed }
}

test("默认不做节拍：一次到齐的文本流立即透传", async () => {
  const prev = process.env.MARVIS_STREAM_SMOOTH
  delete process.env.MARVIS_STREAM_SMOOTH
  const src = ev({ ...base, choices: [{ index: 0, delta: { content: "你好世界" }, finish_reason: null }] }) + "data: [DONE]\n\n"
  const { content, done, elapsed } = await collect(src, { packed: false })
  if (prev === undefined) delete process.env.MARVIS_STREAM_SMOOTH
  else process.env.MARVIS_STREAM_SMOOTH = prev
  assert.equal(content, "你好世界")
  assert.equal(done, true)
  // 逐行 TransformStream 本身有毫秒级开销；这里只要求"明显没有节拍"（节拍版至少 300ms）
  assert.ok(elapsed < 150, `default path should not pace, took ${elapsed}ms`)
})

test("explict smooth=true：文本按节拍展开，正文内容不变", async () => {
  const pulse = "钟灵航空的鱼学会了记住事情，"
  const src = Array.from({ length: 30 }, () => ev({ ...base, choices: [{ index: 0, delta: { content: pulse }, finish_reason: null }] }))
    .join("") + "data: [DONE]\n\n"
  const { content, done, elapsed } = await collect(src, { packed: false, smooth: true })
  assert.equal(done, true)
  assert.equal(content, pulse.repeat(30))
  assert.ok(elapsed > 40, `smooth path should pace, took ${elapsed}ms`)
})

test("smooth 开启时工具调用仍被正确还原（两条路径不打架）", async () => {
  const args = '{"tool_name":"web_fetch","arguments":{"url":"https://example.com"}}'
  let src = ev({ ...base, choices: [{ index: 0, delta: { content: "好，去看一眼。" }, finish_reason: null }] })
  src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "invoke_mcp_tool", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 6) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 6) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const out = await unpackToolCallStream(responseOf(src), { packed: true, smooth: true }).text()
  let name = null
  let argumentsText = ""
  for (const line of out.split("\n")) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") continue
    const p = JSON.parse(data)
    for (const tc of p.choices?.[0]?.delta?.tool_calls ?? []) {
      if (tc.function?.name) name = tc.function.name
      if (tc.function?.arguments) argumentsText += tc.function.arguments
    }
  }
  assert.equal(name, "web_fetch")
  assert.deepEqual(JSON.parse(argumentsText), { url: "https://example.com" })
})
