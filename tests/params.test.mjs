// 请求体参数形状归一（developer / max_completion_tokens / reasoningEffort / tools）

import test from "node:test"
import assert from "node:assert/strict"

import { normalizeParams } from "../src/marvis/params.mjs"
import { normalizeTools } from "../src/marvis/tool-schema.mjs"

test("normalizeParams：developer 角色降级为 system，其余不动", () => {
  const body = {
    model: "main-auto",
    messages: [
      { role: "developer", content: "a" },
      { role: "user", content: "b" },
      { role: "assistant", content: "c" },
    ],
  }
  const out = normalizeParams(body)
  assert.notEqual(out, body)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, "a")
  assert.equal(out.messages[1].role, "user")
  assert.equal(out.messages[2].role, "assistant")
  assert.equal(body.messages[0].role, "developer", "不改原对象")
})

test("normalizeParams：max_completion_tokens 只留 max_tokens", () => {
  const only = normalizeParams({ messages: [], max_completion_tokens: 1024 })
  assert.equal(only.max_tokens, 1024)
  assert.ok(!("max_completion_tokens" in only))

  const both = normalizeParams({ messages: [], max_tokens: 256, max_completion_tokens: 1024 })
  assert.equal(both.max_tokens, 256)
  assert.ok(!("max_completion_tokens" in both))
})

test("normalizeParams：驼峰 reasoningEffort 统一成 reasoning_effort", () => {
  const out = normalizeParams({ messages: [], reasoningEffort: "high" })
  assert.equal(out.reasoning_effort, "high")
  assert.ok(!("reasoningEffort" in out))

  const preferSnake = normalizeParams({ messages: [], reasoning_effort: "low", reasoningEffort: "high" })
  assert.equal(preferSnake.reasoning_effort, "low")
  assert.ok(!("reasoningEffort" in preferSnake))
})

test("normalizeParams：stream_options 去掉（上游收到它回 403 4100404）", () => {
  const out = normalizeParams({ messages: [], stream: true, stream_options: { include_usage: true } })
  assert.ok(!("stream_options" in out))
  assert.equal(out.stream, true)
})

test("normalizeParams：没有要改的返回原对象", () => {
  const body = { model: "main-auto", messages: [{ role: "user", content: "hi" }], max_tokens: 100 }
  assert.equal(normalizeParams(body), body)
})

test("normalizeTools：空 / 缺失 parameters 补成合法对象 schema", () => {
  const missing = normalizeTools([{ type: "function", function: { name: "f" } }])
  assert.deepEqual(missing[0].function.parameters, { type: "object", properties: {} })

  const empty = normalizeTools([{ type: "function", function: { name: "f", parameters: {} } }])
  assert.deepEqual(empty[0].function.parameters, { type: "object", properties: {} })

  const withProps = normalizeTools([{ type: "function", function: { name: "f", parameters: { properties: { a: { type: "string" } } } } }])
  assert.equal(withProps[0].function.parameters.type, "object")

  const noType = normalizeTools([{ type: "function", function: { name: "f", parameters: { required: [] } } }])
  assert.equal(noType[0].function.parameters.type, "object")
})

test("normalizeTools：description: null 去掉，未改动返回原数组", () => {
  const tools = [{ type: "function", function: { name: "f", description: null, parameters: { type: "object" } } }]
  const out = normalizeTools(tools)
  assert.ok(!("description" in out[0].function))

  const clean = [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }]
  assert.equal(normalizeTools(clean), clean)
})
