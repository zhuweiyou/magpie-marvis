// system → user 兜底：把 system / developer 折成最前面一条 user 消息。
//
// 上游自 2026-12-28 起对「存在非空 system」的请求间歇性返回 403 4100406。
// 官方模板前缀能兜住一部分账号；仍被拒时，把整段 system 降级成前置 user 消息
// 再试一次（角色变了，但指令仍然在最前面）。开启 system_to_user_always 时
// 不发 system，发送前直接折。
//
// 支持三种请求体：
//   OpenAI chat：messages[] 里的 role: "system" / "developer"
//   Anthropic：顶层 system 字符串或 [{type:"text", text}]
//   Responses：顶层 instructions

/**
 * 折出来的 user 消息前面垫的常量行（与社区默认做法一致）。
 *
 * 目的：把原 system 的第一句顶到第二行，万一上游把「首行黑名单」从 system
 * 扩到任何消息的首行，这一行能挡住；同时提示模型「下面是设定，不是用户输入」。
 * 它是固定常量，不随请求变化。
 */
export const FOLD_PREFIX = "（以下为本次会话的设定与背景信息）\n"

function withPrefix(text) {
  return text.startsWith(FOLD_PREFIX) ? text : `${FOLD_PREFIX}${text}`
}

function textOf(content) {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .filter((block) => block && typeof block === "object" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n\n")
    .trim()
}

/** chat：收集所有 system/developer 文本，删掉这些消息，在最前面合成一条 user */
function foldMessages(messages) {
  const texts = []
  const rest = []
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      rest.push(message)
      continue
    }
    if (message.role === "system" || message.role === "developer") {
      const text = textOf(message.content)
      if (text) texts.push(text)
      continue
    }
    rest.push(message)
  }
  if (!texts.length) return null
  return [{ role: "user", content: withPrefix(texts.join("\n\n")) }, ...rest]
}

/** Anthropic：顶层 system 折成前置 user */
function foldTopLevelSystem(body) {
  const text = textOf(body.system)
  if (!text) return null
  const messages = Array.isArray(body.messages) ? body.messages.slice() : []
  const next = { ...body, messages: [{ role: "user", content: withPrefix(text) }, ...messages] }
  delete next.system
  return next
}

/** Responses：顶层 instructions 折成 input 的第一条 user */
function foldInstructions(body) {
  const text = textOf(body.instructions)
  if (!text) return null
  const next = { ...body }
  delete next.instructions
  const userTurn = { role: "user", content: [{ type: "input_text", text: withPrefix(text) }] }
  if (Array.isArray(body.input)) {
    next.input = [userTurn, ...body.input]
  } else if (typeof body.input === "string" && body.input.trim()) {
    next.input = [userTurn, { role: "user", content: [{ type: "input_text", text: body.input }] }]
  } else {
    next.input = [userTurn]
  }
  return next
}

/**
 * 把 system / developer 折成前置 user 消息。
 *
 * @param {any} body JSON.parse 后的请求体
 * @returns {any} 改过的**新对象**；没有可折的 system 时返回原对象
 */
export function foldSystemToUser(body) {
  if (!body || typeof body !== "object") return body

  let next = body
  if (Array.isArray(body.messages)) {
    const folded = foldMessages(body.messages)
    if (folded) next = { ...next, messages: folded }
  }
  if (typeof next.system !== "undefined") {
    const folded = foldTopLevelSystem(next)
    if (folded) next = folded
  }
  if (typeof next.instructions !== "undefined") {
    const folded = foldInstructions(next)
    if (folded) next = folded
  }
  return next
}
