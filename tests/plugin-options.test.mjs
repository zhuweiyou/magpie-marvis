import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"

test("插件选项：system 处理两项 + 可选平滑一项，平滑默认关", () => {
  assert.deepEqual(
    PLUGIN_OPTIONS.map((item) => item.key),
    ["official_system_always", "system_to_user_always", "stream_smooth"],
  )
  assert.equal(PLUGIN_OPTIONS[0].default, false)
  assert.equal(PLUGIN_OPTIONS[1].default, true)
  assert.equal(PLUGIN_OPTIONS[2].default, false)
  assert.equal(PLUGIN_OPTIONS[0].labels.zh, "始终注入官方 system（不可用时尝试开启）")
  assert.equal(PLUGIN_OPTIONS[1].labels.zh, "始终把 system 折成 user（默认开启）")
  assert.equal(PLUGIN_OPTIONS[2].labels.zh, "平滑流式输出（可选：正文按节拍吐出，减少一段一段跳）")
})

test("每个选项都带中英标签与二次确认文案", () => {
  for (const item of PLUGIN_OPTIONS) {
    assert.ok(item.label && item.labels?.zh, `${item.key} 缺 labels`)
    assert.ok(item.confirm && item.confirms?.zh, `${item.key} 缺 confirm 文案`)
    assert.equal(PLUGIN_OPTIONS.filter((x) => x.key === item.key).length, 1)
  }
})
