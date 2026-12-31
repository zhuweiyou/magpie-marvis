import test from "node:test"
import assert from "node:assert/strict"

import { FOLD_PREFIX, foldSystemToUser } from "../src/marvis/system-to-user.mjs"

test("没有 system 时原样返回", () => {
  const body = { model: "main-auto", messages: [{ role: "user", content: "hi" }] }
  assert.equal(foldSystemToUser(body), body)
})

test("chat：system 折成最前面一条 user，并删掉 system 消息", () => {
  const body = {
    model: "main-auto",
    messages: [
      { role: "user", content: "前言" },
      { role: "system", content: "你是助手" },
      { role: "user", content: "hi" },
    ],
  }
  const next = foldSystemToUser(body)
  assert.deepEqual(next.messages, [
    { role: "user", content: `${FOLD_PREFIX}你是助手` },
    { role: "user", content: "前言" },
    { role: "user", content: "hi" },
  ])
  assert.ok(!next.messages.some((m) => m.role === "system"))
  assert.equal(body.messages.length, 3, "不改原对象")
})

test("chat：多条 system / developer 合并成一条前置 user", () => {
  const body = {
    model: "main-auto",
    messages: [
      { role: "system", content: "第一段" },
      { role: "developer", content: "第二段" },
      { role: "user", content: "hi" },
    ],
  }
  const next = foldSystemToUser(body)
  assert.deepEqual(next.messages, [
    { role: "user", content: `${FOLD_PREFIX}第一段\n\n第二段` },
    { role: "user", content: "hi" },
  ])
})

test("chat：system 的 content 是数组时提取文本块", () => {
  const body = {
    model: "main-auto",
    messages: [
      { role: "system", content: [{ type: "text", text: "规则 A" }, { type: "text", text: "规则 B" }] },
      { role: "user", content: "hi" },
    ],
  }
  const next = foldSystemToUser(body)
  assert.deepEqual(next.messages[0], { role: "user", content: `${FOLD_PREFIX}规则 A\n\n规则 B` })
})

test("chat：空 system 不产生空 user 消息", () => {
  const body = {
    model: "main-auto",
    messages: [
      { role: "system", content: "   " },
      { role: "user", content: "hi" },
    ],
  }
  assert.equal(foldSystemToUser(body), body)
})

test("Anthropic：顶层 system 折成前置 user 消息", () => {
  const body = {
    model: "main-auto",
    system: "你是助手",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 16,
  }
  const next = foldSystemToUser(body)
  assert.equal(next.system, undefined)
  assert.deepEqual(next.messages, [
    { role: "user", content: `${FOLD_PREFIX}你是助手` },
    { role: "user", content: "hi" },
  ])
  assert.equal(next.max_tokens, 16)
})

test("Anthropic：system 数组只取文本块", () => {
  const body = {
    model: "main-auto",
    system: [{ type: "text", text: "规则" }],
    messages: [],
  }
  const next = foldSystemToUser(body)
  assert.equal(next.system, undefined)
  assert.deepEqual(next.messages, [{ role: "user", content: `${FOLD_PREFIX}规则` }])
})

test("Responses：instructions 折成 input 的第一条 user", () => {
  const body = {
    model: "main-auto",
    instructions: "你是助手",
    input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
  }
  const next = foldSystemToUser(body)
  assert.equal(next.instructions, undefined)
  assert.deepEqual(next.input, [
    { role: "user", content: [{ type: "input_text", text: `${FOLD_PREFIX}你是助手` }] },
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
  ])
})

test("Responses：input 是字符串时两边都变成消息", () => {
  const body = { model: "main-auto", instructions: "你是助手", input: "hi" }
  const next = foldSystemToUser(body)
  assert.deepEqual(next.input, [
    { role: "user", content: [{ type: "input_text", text: `${FOLD_PREFIX}你是助手` }] },
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
  ])
})
