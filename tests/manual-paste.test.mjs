// 手动粘贴登录：浏览器直接打开回调地址时显示 -109 JSON，不能把 JSON 正文当成 code。

import test from "node:test"
import assert from "node:assert/strict"

import { methods } from "../src/hooks/methods.mjs"
import { extractCode } from "../src/marvis/login.mjs"

test("-109 JSON 不会被 extractCode 当成 code", () => {
  assert.equal(extractCode('{"code":-109,"msg":"RC_PARAMS_INVALID"}'), null)
})

test("粘贴 -109 JSON 正文时提示复制地址栏 URL，且不消耗这次登录", async () => {
  const paste = methods().find((m) => m.label.includes("QQ 登录（粘贴"))
  assert.ok(paste)
  const auth = await paste.authorize()
  assert.match(auth.instructions, /-109/)
  await assert.rejects(
    () => auth.callback('{"code":-109,"msg":"RC_PARAMS_INVALID"}'),
    /JSON 正文/,
  )
})
