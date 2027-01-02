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

test("未开平滑：不改动响应", async () => {
  const res = responseOf(ev({ ...base, choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }) + "data: [DONE]\n\n")
  const same = unpackToolCallStream(res, { smooth: false })
  assert.equal(same, res)
})

test("开启平滑：文本被切片发出，拼回来与原文一致，且不额外空行", async () => {
  const pulse = "钟灵航空的鱼学会了记住事情，"
  const src = Array.from({ length: 40 }, () => ev({ ...base, choices: [{ index: 0, delta: { content: pulse }, finish_reason: null }] }))
    .join("") + "data: [DONE]\n\n"
  const { frames, done, raw } = await readAll(src, { smooth: true })
  assert.equal(done, true)
  const text = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(text, pulse.repeat(40))
  assert.ok(frames.length > 40, `应该切成多片，实际 ${frames.length} 片`)
  assert.ok(!raw.includes("\n\n\n"), "不应该出现三连换行")
})

test("上游断流：不同下游伪装成正常结束，而是把错误传出去", async () => {
  const boom = new Error("upstream boom")
  const res = new Response(new ReadableStream({
    async start(c) {
      // 先给一帧正文，再让上游读抛错（模拟连接被重置）
      c.enqueue(enc.encode(ev({ ...base, choices: [{ index: 0, delta: { content: "开头" }, finish_reason: null }] })))
      await new Promise((r) => setTimeout(r, 10))
      c.error(boom)
    },
  }), { headers: { "content-type": "text/event-stream" } })

  const reader = unpackToolCallStream(res, { smooth: true }).body.getReader()
  let received = ""
  await assert.rejects(async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      received += new TextDecoder().decode(value)
    }
  }, /upstream boom/)
  // 节拍会把「开头」切成两片，这里只要求断流前的内容确实已经露头
  assert.ok(received.includes('"content":"开"'), "断流前已收到的正文应该已经下发")
  assert.ok(!received.includes("[DONE]"), "不应该伪造 [DONE]")
})

test("开启平滑：tool_calls 帧原样透传（含与正文同帧、含与 finish 同帧）", async () => {
  const tc = [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }]
  const src =
    ev({ ...base, choices: [{ index: 0, delta: { content: "好" }, finish_reason: null }] }) +
    ev({ ...base, choices: [{ index: 0, delta: { content: "，执行。", tool_calls: tc }, finish_reason: null }] }) +
    ev({ ...base, choices: [{ index: 0, delta: { tool_calls: tc }, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n"
  const { frames, done } = await readAll(src, { smooth: true })
  assert.equal(done, true)
  const calls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 2, "两个含 tool_calls 的帧都应保留")
  assert.equal(calls[0].function.name, "Bash")
  assert.equal(calls[1].index, 0)
  const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason === "tool_calls")
  assert.ok(finishFrame?.choices?.[0]?.delta?.tool_calls?.length === 1, "finish 帧里的 tool_calls 不应被剥掉")
  // 正文照常切片发出
  const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(content, "好，执行。")
})

test("多 choice 不做节拍：原样透传，不重复下发其他 choice 的正文", async () => {
  const chunk = {
    ...base,
    choices: [
      { index: 0, delta: { content: "甲" }, finish_reason: null },
      { index: 1, delta: { content: "乙" }, finish_reason: null },
    ],
  }
  const src = ev(chunk) + "data: [DONE]\n\n"
  const { frames } = await readAll(src, { smooth: true })
  assert.equal(frames.length, 1, `多 choice 应该一帧原样透传，实际 ${frames.length} 帧`)
})
