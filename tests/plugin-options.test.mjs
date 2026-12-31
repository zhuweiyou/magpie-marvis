import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"

test("插件有两个 system 处理选项：默认折 user，官方注入默认关", () => {
  assert.deepEqual(PLUGIN_OPTIONS.map((item) => item.key), ["official_system_always", "system_to_user_always"])
  assert.equal(PLUGIN_OPTIONS[0].default, false)
  assert.equal(PLUGIN_OPTIONS[1].default, true)
  assert.equal(PLUGIN_OPTIONS[0].labels.zh, "始终注入官方 system（不可用时尝试开启）")
  assert.equal(PLUGIN_OPTIONS[1].labels.zh, "始终把 system 折成 user（默认开启）")
})
