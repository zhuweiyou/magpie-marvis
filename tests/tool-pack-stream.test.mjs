import test from "node:test"
import assert from "node:assert/strict"
import { unpackToolCallStream } from "../src/marvis/tool-unpack-stream.mjs"

const enc = new TextEncoder()
const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "m" }
const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`
function responseOf(src) {
  return new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode(src)); c.close() },
  }), { headers: { "content-type": "text/event-stream" } })
}

async function collect(src, options) {
  const out = await unpackToolCallStream(responseOf(src), options).text()
  const calls = []
  let content = ""
  let done = false
  let finish = null
  for (const line of out.split("\n")) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") { done = true; continue }
    const p = JSON.parse(data)
    const ch = p.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    const d = ch?.delta ?? {}
    if (d.content) content += d.content
    for (const tc of d.tool_calls ?? []) calls.push(tc)
  }
  return { calls, content, done, finish }
}

test("packed invoke_mcp_tool：名字先到、参数后到，流尾还原真名并拆壳", async () => {
  const args = '{"tool_name":"session_search","arguments":{"query":"激活","limit":10}}'
  let src = ev({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })
  src += ev({ ...base, choices: [{ index: 0, delta: { content: "先查一下。" }, finish_reason: null }] })
  src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "invoke_mcp_tool", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 7) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 7) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { calls, content, done, finish } = await collect(src, { packed: true })
  assert.equal(content, "先查一下。")
  assert.equal(done, true)
  assert.equal(finish, "tool_calls")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "session_search")
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { query: "激活", limit: 10 })
})

test("模型直接吐真实工具名时：参数原样保留，不被拆壳丢成 {}", async () => {
  const args = JSON.stringify({ file_path: "E:\\下载\\x.txt", content: "你好世界" })
  let src = ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "write", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 5) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 5) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { calls } = await collect(src, { packed: true })
  assert.equal(calls[0].function.name, "write")
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { file_path: "E:\\下载\\x.txt", content: "你好世界" })
})

test("普通文本流原样透传（默认不做节拍）", async () => {
  const src = ev({ ...base, choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }) + "data: [DONE]\n\n"
  const { content, done } = await collect(src, { packed: false })
  assert.equal(content, "你好")
  assert.equal(done, true)
})
