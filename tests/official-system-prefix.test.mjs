import test from "node:test"
import assert from "node:assert/strict"

import { prependOfficialSystem } from "../src/marvis/system-prefix.mjs"
import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"

const MARKER = OFFICIAL_SYSTEM_MARKER
const PREFIX = OFFICIAL_SYSTEM_PREFIX

test("OpenAI chat：第一条 system 前加官方模板，其余内容和字段不变", () => {
  const body = {
    model: "deepseek-v4.1-flash-official",
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "hi" },
    ],
    temperature: 1,
  }
  const out = prependOfficialSystem(body)
  assert.notEqual(out, body)
  assert.equal(out.model, body.model)
  assert.equal(out.temperature, 1)
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[0].content, `${PREFIX}\n\n自定义 persona`)
  assert.equal(out.messages[1], body.messages[1])
  // 不修改原对象
  assert.equal(body.messages[0].content, "自定义 persona")
})

test("OpenAI chat：system content 为 text block 数组时加到第一个文本块", () => {
  const body = {
    messages: [
      { role: "system", content: [{ type: "text", text: "自定义 persona" }, { type: "text", text: "第二段" }] },
      { role: "user", content: "hi" },
    ],
  }
  const out = prependOfficialSystem(body)
  assert.equal(out.messages[0].content[0].text, `${PREFIX}\n\n自定义 persona`)
  assert.equal(out.messages[0].content[1].text, "第二段")
})

test("Anthropic：顶层 system 字符串", () => {
  const body = { system: "自定义 persona", messages: [{ role: "user", content: "hi" }] }
  const out = prependOfficialSystem(body, "anthropic")
  assert.equal(out.system, `${PREFIX}\n\n自定义 persona`)
})

test("Anthropic：顶层 system text block 数组", () => {
  const body = {
    system: [{ type: "text", text: "自定义 persona" }, { type: "text", text: "第二段" }],
    messages: [],
  }
  const out = prependOfficialSystem(body, "anthropic")
  assert.equal(out.system[0].text, `${PREFIX}\n\n自定义 persona`)
  assert.equal(out.system[1].text, "第二段")
})

test("Anthropic：没有顶层 system 时补官方模板", () => {
  const body = { messages: [{ role: "user", content: "hi" }] }
  const out = prependOfficialSystem(body, "anthropic")
  assert.equal(out.system, PREFIX)
})

test("Responses：顶层 instructions", () => {
  const body = { instructions: "自定义 persona", input: "hi" }
  const out = prependOfficialSystem(body, "responses")
  assert.equal(out.instructions, `${PREFIX}\n\n自定义 persona`)
})

test("Responses：没有 instructions 时补官方模板", () => {
  const body = { input: "hi" }
  const out = prependOfficialSystem(body, "responses")
  assert.equal(out.instructions, PREFIX)
})

test("OpenAI chat：没有 system 时在 messages 最前面插入官方模板", () => {
  const body = { messages: [{ role: "user", content: "hi" }] }
  const out = prependOfficialSystem(body)
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, PREFIX)
  assert.equal(out.messages[1], body.messages[0])
})

test("官方前缀包含 Windows 环境身份补充段（2027-01-01 起上游要求，缺这段 403 4100406）", () => {
  assert.ok(PREFIX.includes("## Windows 环境身份补充"))
  assert.ok(PREFIX.length >= 3520)
})

test("已经是官方开头 / 空 system：原样返回", () => {
  const already = { messages: [{ role: "system", content: `${MARKER}\n内容` }, { role: "user", content: "hi" }] }
  assert.equal(prependOfficialSystem(already), already)

  const empty = { messages: [{ role: "system", content: "   " }, { role: "user", content: "hi" }] }
  assert.equal(prependOfficialSystem(empty), empty)
})
