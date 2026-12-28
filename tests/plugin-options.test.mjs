import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"

test("官方 system 注入选项：默认仅 403 后注入", () => {
  const option = PLUGIN_OPTIONS.find((item) => item.key === "official_system_always")
  assert.ok(option)
  assert.equal(option.default, false)
})
