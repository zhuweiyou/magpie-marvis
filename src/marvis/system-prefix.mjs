// 403 内容过滤兜底：把官方 Marvis system prompt 放到请求 system 的最前面。
//
// 实测（2026-12-28）：部分微信账号对自定义 system 返回 4100406；官方模板放在最前面、
// 后面再接自定义 persona / 客户端 system，照样 200。这里只改 system 文本，不动其它字段。

import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "./official-system.mjs"

function prefixedText(text) {
  if (typeof text !== "string" || !text.trim()) return null
  if (text.trimStart().startsWith(OFFICIAL_SYSTEM_MARKER)) return null
  return `${OFFICIAL_SYSTEM_PREFIX}\n\n${text}`
}

function firstTextBlock(blocks) {
  if (!Array.isArray(blocks)) return -1
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]
    if (block && block.type === "text" && typeof block.text === "string") return i
  }
  return -1
}

/**
 * 判断请求形状。显式传入的 shape 优先；没传就按字段推断。
 *
 * ⚠ 只靠字段推断有歧义：`{messages:[{role:"user"}]}` 既可能是 OpenAI chat、
 * 也可能是 Anthropic（Anthropic 的 system 是**顶层字段**，不在 messages 里）。
 * loader 有 URL，能确定协议，所以一定要把 shape 传进来。
 */
function resolveShape(body, shape) {
  if (shape === "anthropic" || shape === "responses" || shape === "chat") return shape
  if (body && typeof body === "object") {
    if (body.instructions !== undefined || body.input !== undefined) return "responses"
    if (typeof body.system === "string" || Array.isArray(body.system)) return "anthropic"
  }
  return "chat"
}

/** Anthropic / Responses：顶层只有一个 system（或 instructions）字段 */
function prefixTopLevel(body, key) {
  const value = body[key]

  if (typeof value === "string") {
    const next = prefixedText(value)
    if (next === null) return body
    return { ...body, [key]: next }
  }

  if (Array.isArray(value)) {
    const blockIndex = firstTextBlock(value)
    if (blockIndex < 0) return body
    const next = prefixedText(value[blockIndex].text)
    if (next === null) return body
    const blocks = value.slice()
    blocks[blockIndex] = { ...blocks[blockIndex], text: next }
    return { ...body, [key]: blocks }
  }

  // 没有该字段：补官方模板（上游 2027-01-01 起无 system 也 403）
  return { ...body, [key]: OFFICIAL_SYSTEM_PREFIX }
}

/**
 * 给请求注入官方模板前缀。
 *
 * 2027-01-01 起官方模板是硬性要求：普通 system / 折成 user / 无 system 一律 403
 * （issue #22）。因此这里不再只是「前缀」，还负责**补缺失的 system**。
 *
 * 支持三种请求体：
 *   chat      ：messages[] 里的第一条 role: "system"；没有就在最前面插一条官方模板
 *   anthropic ：顶层 system 字符串或 [{type:"text", text}]；没有就补官方字符串
 *   responses ：顶层 instructions 字符串；没有就补官方字符串
 *
 * @param {any} body JSON.parse 后的请求体
 * @param {"chat"|"anthropic"|"responses"} [shape] 请求形状（按 URL 判定，不传则按字段推断）
 * @returns {any} 改过的**新对象**，或原对象（已是官方开头且无缺失）
 */
export function prependOfficialSystem(body, shape) {
  if (!body || typeof body !== "object") return body

  const resolved = resolveShape(body, shape)

  if (resolved === "anthropic") return prefixTopLevel(body, "system")
  if (resolved === "responses") return prefixTopLevel(body, "instructions")

  if (!Array.isArray(body.messages)) return body

  for (let i = 0; i < body.messages.length; i += 1) {
    const message = body.messages[i]
    if (!message || message.role !== "system") continue

    if (typeof message.content === "string") {
      const next = prefixedText(message.content)
      if (next === null) return body
      const messages = body.messages.slice()
      messages[i] = { ...message, content: next }
      return { ...body, messages }
    }

    if (Array.isArray(message.content)) {
      const blockIndex = firstTextBlock(message.content)
      if (blockIndex < 0) return body
      const next = prefixedText(message.content[blockIndex].text)
      if (next === null) return body
      const content = message.content.slice()
      content[blockIndex] = { ...content[blockIndex], text: next }
      const messages = body.messages.slice()
      messages[i] = { ...message, content }
      return { ...body, messages }
    }

    return body
  }

  // 没有 system：在最前面插入一条官方模板
  const messages = [{ role: "system", content: OFFICIAL_SYSTEM_PREFIX }, ...body.messages]
  return { ...body, messages }
}
