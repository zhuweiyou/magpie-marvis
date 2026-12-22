// tests/image.test.mjs —— 文生图的纯函数、模型声明与本地拦截
//
// 网络部分（提交 / 轮询 / 下载）需要真实账号实测，这里只锁不联网也会写错的部分。

import test from "node:test"
import assert from "node:assert/strict"

import { buildImagePrompt, parseImageSize, ImageError, classifyImageFailure } from "../src/marvis/image.mjs"
import { IMAGE_SLOT, canonicalModelId, providerModels, staticModels } from "../src/context.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

test("parseImageSize：x / × / * 都认，auto 与空值返回空文本", () => {
  assert.deepEqual(parseImageSize("1024x1024"), { text: "1024x1024", width: 1024, height: 1024 })
  assert.deepEqual(parseImageSize("1024×768"), { text: "1024x768", width: 1024, height: 768 })
  assert.deepEqual(parseImageSize(" 512 * 512 "), { text: "512x512", width: 512, height: 512 })
  assert.deepEqual(parseImageSize("auto"), { text: "" })
  assert.deepEqual(parseImageSize(""), { text: "" })
  assert.deepEqual(parseImageSize(undefined), { text: "" })
  assert.deepEqual(parseImageSize("not-a-size"), { text: "" })
})

test("buildImagePrompt：用户提示词原样在最前，尺寸/张数/格式另起一行", () => {
  const text = buildImagePrompt("  一只橘猫  ", "1024x768", 1)
  assert.ok(text.startsWith("一只橘猫\n"), "提示词要去掉首尾空白并保持原样")
  assert.match(text, /输出要求：尺寸 1024x768，只生成 1 张，格式 PNG。/)
  const noSize = buildImagePrompt("a cat", "auto", 2)
  assert.match(noSize, /输出要求：只生成 2 张，格式 PNG。/)
  assert.doesNotMatch(noSize, /尺寸/)
})

test("buildImagePrompt：张数下限 1（n=0 / 负数按 1 算）", () => {
  assert.match(buildImagePrompt("a cat", "1024x1024", 0), /只生成 1 张/)
  assert.match(buildImagePrompt("a cat", "1024x1024", -3), /只生成 1 张/)
})

test("ImageError 带 status 与 code，方便 loader 翻成 HTTP 状态", () => {
  const err = new ImageError(429, "quota_exhausted", "额度用完")
  assert.equal(err.status, 429)
  assert.equal(err.code, "quota_exhausted")
  assert.equal(err.message, "额度用完")
  assert.equal(err.name, "ImageError")
})

test("classifyImageFailure：与对话路径的错误分流口径一致", () => {
  // 额度用完 → 429，交给宿主换账号
  let e = classifyImageFailure(402, "")
  assert.equal(e.status, 429)
  assert.equal(e.code, "quota_exhausted")
  e = classifyImageFailure(400, '{"code":3000001,"msg":"用户名下token不足"}')
  assert.equal(e.status, 429)
  assert.equal(e.code, "quota_exhausted")

  // 登录失效 → 401 + signIn=expired（loader 会带 X-Magpie-Sign-In: expired）
  e = classifyImageFailure(401, "")
  assert.equal(e.status, 401)
  assert.equal(e.signIn, "expired")
  e = classifyImageFailure(403, '{"code":4100403,"msg":"登录态过期"}')
  assert.equal(e.status, 401)
  assert.equal(e.signIn, "expired")

  // 风控 4100404 → 403 risk_blocked（与对话路径一致，fail-fast）
  e = classifyImageFailure(403, '{"code":4100404,"msg":"请求被风控拦截"}')
  assert.equal(e.status, 403)
  assert.equal(e.code, "risk_blocked")

  // 非法请求 4100406（内容过滤）→ 403 透传
  e = classifyImageFailure(403, '{"code":4100406,"msg":"非法请求"}')
  assert.equal(e.status, 403)
  assert.equal(e.code, "content_filtered")

  // 其它 4xx 透传状态码；5xx → 502
  e = classifyImageFailure(404, "not found")
  assert.equal(e.status, 404)
  e = classifyImageFailure(500, "boom")
  assert.equal(e.status, 502)
  e = classifyImageFailure(503, "unavailable")
  assert.equal(e.status, 502)
})

test("marvis-image：模型声明为纯图像输出", () => {
  assert.equal(IMAGE_SLOT, "marvis-image")
  assert.equal(canonicalModelId("marvis-image"), "marvis-image")
  const model = providerModels()["marvis-image"]
  assert.deepEqual(model.capabilities.output, { text: false, image: true })
  assert.deepEqual(staticModels()["marvis-image"].modalities.output, ["image"])
})

/** 一个不会出网的假账号 */
async function fakeLoader() {
  const hook = loaderHook({}, {})
  return hook(async () => ({
    access: "test-token",
    metadata: { openid: "test-openid", guid: "test-guid", loginType: "1" },
  }))
}

test("loader：对话里选 marvis-image 返回本地 404，不发往上游", async () => {
  const { fetch } = await fakeLoader()
  const res = await fetch("https://example.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "marvis-image", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 404)
  const json = await res.json()
  assert.equal(json.error.code, "model_unavailable")
})

test("loader：images/edits 与缺 prompt 在本地报错，不出网", async () => {
  const { fetch } = await fakeLoader()
  let res = await fetch("https://example.test/v1/images/edits", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "x" }),
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "unsupported_operation")

  res = await fetch("https://example.test/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "marvis-image", n: 1 }),
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "missing_prompt")
})
