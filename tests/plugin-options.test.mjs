import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"

test("插件只剩一个官方 system 注入选项，默认仅 403 后注入", () => {
  assert.deepEqual(PLUGIN_OPTIONS.map((item) => item.key), ["official_system_always"])
  const option = PLUGIN_OPTIONS[0]
  assert.equal(option.default, false)
  assert.equal(option.labels.zh, "总是注入官方 system（关闭：仅 403 后）")
})
