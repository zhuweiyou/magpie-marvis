import test from "node:test"
import assert from "node:assert/strict"

import { packTools, unpackToolCall, isPackedToolCall, PACKED_TOOL_NAME } from "../src/marvis/tool-pack.mjs"

test("packTools：把多个工具打包成单个 invoke_mcp_tool", () => {
  const tools = [
    { type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } } } } },
    { type: "function", function: { name: "bash", description: "跑命令", parameters: { type: "object", properties: { cmd: { type: "string" } } } } },
    { type: "function", function: { name: "grep", description: "搜索", parameters: { type: "object", properties: { q: { type: "string" } } } } },
  ]
  const packed = packTools(tools)
  assert.ok(packed)
  assert.equal(packed.type, "function")
  assert.equal(packed.function.name, PACKED_TOOL_NAME)
  // description 里必须能找回每个原始工具名和参数定义
  assert.match(packed.function.description, /### read/)
  assert.match(packed.function.description, /### bash/)
  assert.match(packed.function.description, /### grep/)
  assert.match(packed.function.description, /"path"/)
  // parameters 是固定的 {tool_name, arguments}
  assert.deepEqual(Object.keys(packed.function.parameters.properties), ["tool_name", "arguments"])
})

test("packTools：空数组返回 null", () => {
  assert.equal(packTools([]), null)
  assert.equal(packTools(null), null)
  assert.equal(packTools(undefined), null)
})

test("unpackToolCall：还原 tool_name + arguments", () => {
  const call = {
    id: "call_1",
    type: "function",
    function: {
      name: PACKED_TOOL_NAME,
      arguments: JSON.stringify({ tool_name: "read", arguments: { path: "/tmp/a.txt" } }),
    },
  }
  assert.equal(isPackedToolCall(call), true)
  const out = unpackToolCall(call)
  assert.equal(out.function.name, "read")
  assert.deepEqual(JSON.parse(out.function.arguments), { path: "/tmp/a.txt" })
  // id / type 不变
  assert.equal(out.id, "call_1")
  assert.equal(out.type, "function")
})

test("unpackToolCall：不是打包工具时原样返回", () => {
  const call = { type: "function", function: { name: "read", arguments: '{"path":"x"}' } }
  assert.equal(isPackedToolCall(call), false)
  assert.equal(unpackToolCall(call), call)
})

test("unpackToolCall：arguments 不是 JSON / 缺 tool_name 时不崩、原样返回", () => {
  const bad1 = { type: "function", function: { name: PACKED_TOOL_NAME, arguments: "不是json" } }
  assert.equal(unpackToolCall(bad1), bad1)
  const bad2 = { type: "function", function: { name: PACKED_TOOL_NAME, arguments: '{"foo":1}' } }
  assert.equal(unpackToolCall(bad2), bad2)
})
