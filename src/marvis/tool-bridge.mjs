// 文本桥接 —— 上游 2027-01-01 起拒绝任何带 tools 字段的请求（403 4100406）。
//
// 实测（issue #22 作者 + 本机复现）：
//   · 任何非空 tools（1 个官方名也行）→ 403；
//   · 无 tools 的请求 200，但 **官方 system 模板前缀是硬性要求**（普通/无 system 均 403）。
//
// 因此带 tools 的请求不再走原生 function calling，直接改造：
//   1. 删 tools / tool_choice / parallel_tool_calls 等字段；
//   2. 历史里的 assistant.tool_calls 摊平成 <tool_call> 文本、role:"tool" 变 user；
//   3. 工具定义 + 调用协议写进最后一条 user 消息（不动 system 前缀，保 cache）；
//   4. 上游保持流式（协议说明要求模型把工具调用放在回复**开头**，
//      响应侧只对「疑似工具调用」的开头短暂缓冲，普通文本零缓冲直通——见 loader 的 unpack 层）；
//   5. 响应解析 <tool_call>{...}</tool_call> 还原成标准 OpenAI tool_calls。
//
// 非流式请求照常聚合后解析。

/** 模型输出的工具调用标记 */
export const TOOL_CALL_BLOCK = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i

/** 统一取工具定义（兼容 { type, function } 与 Anthropic 扁平 { name, input_schema }） */
export function toolDef(tool) {
  if (!tool || typeof tool !== "object") return null
  const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
  if (typeof fn.name !== "string" || !fn.name.trim()) return null
  return {
    name: fn.name.trim(),
    description: typeof fn.description === "string" ? fn.description.trim() : "",
    parameters: fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} },
  }
}

/** content 可能是 string / [{type:"text",text}] —— 统一取成字符串 */
export function textOf(c) {
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    return c
      .map((b) => (b && typeof b.text === "string" ? b.text : typeof b === "string" ? b : ""))
      .filter(Boolean)
      .join("\n")
  }
  if (c && typeof c.text === "string") return c.text
  return ""
}

/** 工具定义 + 调用协议说明（追加到最后一条 user 消息） */
export function toolBridgePrompt(tools) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return ""
  const lines = [
    "【工具调用协议】",
    "本次对话没有原生工具接口。需要调用工具时，请在回复的**最开头**输出 <tool_call> 块（之后不要再输出其他工具调用块）；系统会执行它，并把结果放到下一条用户消息里返回给你。",
    "可用工具（名称 / 说明 / 参数 JSON Schema）：",
  ]
  for (const d of defs) {
    let schema = "{}"
    try {
      schema = JSON.stringify(d.parameters ?? {})
    } catch {
      schema = "{}"
    }
    lines.push(`### ${d.name}\n${d.description}\nparameters: ${schema}`)
  }
  lines.push(
    "调用格式（只输出一个块）：",
    '<tool_call>{"name": "工具名", "arguments": {参数对象}}</tool_call>',
    "要求：name 必须是上面列出的工具名；arguments 必须是符合对应 parameters 的 JSON 对象；arguments 字符串值里的换行 / 引号 / 反斜杠必须转义成 \\n / \\\" / \\\\（整个块必须是合法 JSON，一行输出）；不需要调用工具时直接正常回答，不要输出 <tool_call>；不要自己编造工具结果。",
  )
  return lines.join("\n")
}

/**
 * 历史里的工具结构摊平成纯文本（去 tools 后上游不接受这些结构）：
 *   assistant.tool_calls → 正文追加 <tool_call>{"name","arguments"}</tool_call>
 *   role:"tool"          → role:"user" + 【工具结果 工具名】正文
 */
export function flattenToolHistory(messages) {
  const callNames = new Map()
  const out = []
  for (const raw of messages ?? []) {
    if (!raw || typeof raw !== "object") continue
    const m = { ...raw }
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const blocks = []
      for (const tc of m.tool_calls) {
        const fn = tc?.function && typeof tc.function === "object" ? tc.function : tc
        const name = typeof fn?.name === "string" ? fn.name.trim() : ""
        if (!name) continue
        let args = fn.arguments
        if (typeof args === "string") {
          try {
            args = JSON.parse(args)
          } catch {
            args = {}
          }
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) args = {}
        if (tc?.id) callNames.set(tc.id, name)
        blocks.push(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`)
      }
      const text = textOf(m.content)
      m.content = [text, blocks.join("\n")].filter(Boolean).join("\n") || null
      delete m.tool_calls
      delete m.function_call
      out.push(m)
      continue
    }
    if (m.role === "tool" || m.role === "function") {
      const name = callNames.get(m.tool_call_id) || (typeof m.name === "string" ? m.name : "")
      const text = textOf(m.content)
      out.push({ role: "user", content: `【工具结果${name ? ` ${name}` : ""}】\n${text}` })
      continue
    }
    // system/developer 残留按 user 发（上游拒绝非空 system；正常已被官方前缀处理）
    if (m.role === "system" || m.role === "developer") {
      out.push({ role: "user", content: textOf(m.content) })
      continue
    }
    out.push(m)
  }
  // 连续 user 合并（去 tools 后部分后端对连续 user 更挑）
  const merged = []
  for (const m of out) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === "user" && m.role === "user" && typeof prev.content === "string" && typeof m.content === "string") {
      merged[merged.length - 1] = { ...prev, content: `${prev.content}\n\n${m.content}` }
    } else {
      merged.push(m)
    }
  }
  return merged
}

/** 协议与正文之间的分隔标题：不带的话模型会把协议误认为工具结果的一部分（2027-01-01 实测） */
export const BRIDGE_PROMPT_HEADER = "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】\n"

/** 把工具协议追加到最后一条 user 消息；没有 user 就补一条 */
export function injectBridgePrompt(messages, prompt) {
  if (!prompt) return messages
  const block = BRIDGE_PROMPT_HEADER + prompt
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== "user") continue
    if (Array.isArray(m.content)) {
      messages[i] = { ...m, content: [...m.content, { type: "text", text: `\n\n${block}` }] }
    } else {
      const text = typeof m.content === "string" ? m.content : textOf(m.content)
      messages[i] = { ...m, content: (text ? `${text}\n\n` : "") + block }
    }
    return messages
  }
  messages.push({ role: "user", content: block })
  return messages
}

/**
 * 构造桥接请求体：删 tools 等字段、摊平历史、协议写进 user。
 * 原样返回 null 表示无需桥接（没有工具或没有 messages）。
 */
export function buildBridgeBody(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null
  const defs = (Array.isArray(json.tools) ? json.tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return null
  if (!Array.isArray(json.messages) || json.messages.length === 0) return null
  let out
  try {
    out = JSON.parse(JSON.stringify(json))
  } catch {
    return null
  }
  delete out.tools
  delete out.tool_choice
  delete out.parallel_tool_calls
  delete out.functions
  delete out.function_call
  delete out.stream_options
  out.messages = flattenToolHistory(out.messages)
  injectBridgePrompt(out.messages, toolBridgePrompt(json.tools))
  return out
}

/**
 * JSON.parse 的容错版：字符串字面量内部的**裸控制字符**（换行 / 回车 / 制表符）自动补转义。
 *
 * 实测（2027-01-01，本会话自己就撞上了）：模型输出多行命令（heredoc / 多行脚本）时，
 * arguments 字符串里的换行经常不转义——严格 JSON.parse 直接失败，整块 <tool_call>
 * 被当正文透出，工具调用丢失。逐字符扫描、只在字符串上下文里补转义，
 * 字符串外面的换行（格式化空白）不受影响。
 */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    /* 往下修复 */
  }
  let out = ""
  let inStr = false
  let esc = false
  for (const ch of String(text)) {
    if (inStr) {
      if (esc) {
        esc = false
        out += ch
        continue
      }
      if (ch === "\\") {
        esc = true
        out += ch
        continue
      }
      if (ch === '"') {
        inStr = false
        out += ch
        continue
      }
      if (ch === "\n") {
        out += "\\n"
        continue
      }
      if (ch === "\r") {
        out += "\\r"
        continue
      }
      if (ch === "\t") {
        out += "\\t"
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') inStr = true
    out += ch
  }
  try {
    return JSON.parse(out)
  } catch {
    return null
  }
}

function parseCallPayload(inner) {
  let s = String(inner).trim()
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  const obj = parseJsonLoose(s)
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null
  const fn = obj.function && typeof obj.function === "object" ? obj.function : obj
  const name = fn.name ?? obj.tool_name ?? obj.tool
  if (typeof name !== "string" || !name.trim()) return null
  let args = fn.arguments ?? obj.arguments ?? {}
  if (typeof args === "string") {
    const parsed = parseJsonLoose(args)
    args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {}
  return { name: name.trim(), arguments: args }
}

/**
 * 从模型正文解析 <tool_call> 块。
 * 返回 { calls: [{name, arguments}], rest }——rest 是去掉块后的正文。
 */
export function parseBridgedToolCalls(text) {
  const src = typeof text === "string" ? text : ""
  if (!src || !TOOL_CALL_BLOCK.test(src)) return { calls: [], rest: src }
  TOOL_CALL_BLOCK.lastIndex = 0
  const calls = []
  const rest = src.replace(new RegExp(TOOL_CALL_BLOCK.source, "gi"), (whole, inner) => {
    const call = parseCallPayload(inner)
    if (!call) return whole
    calls.push(call)
    return ""
  })
  return { calls, rest: rest.replace(/\n{3,}/g, "\n\n").trim() }
}

/** 把非流式 chat.completion JSON 里的 <tool_call> 块还原成标准 tool_calls（就地改） */
export function applyBridgeCalls(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return 0
  let count = 0
  for (const choice of json.choices) {
    const msg = choice?.message
    if (!msg || typeof msg !== "object" || typeof msg.content !== "string") continue
    const { calls, rest } = parseBridgedToolCalls(msg.content)
    if (!calls.length) continue
    msg.tool_calls = calls.map((c, index) => ({
      id: `call_${String(index + 1).padStart(24, "0")}`,
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
    }))
    msg.content = rest || null
    choice.finish_reason = "tool_calls"
    count += calls.length
  }
  return count
}

/**
 * 疑似工具调用开头判定（供流式缓冲层用）：
 * 工具调用块只会出现在回复开头，正文开头是 { / < / ``` 的才值得缓冲。
 */
export function looksLikeToolCallStart(text) {
  const head = String(text ?? "").replace(/^\s+/, "")
  if (!head) return true // 还没收到内容：继续缓冲
  return head[0] === "{" || head[0] === "<" || head.startsWith("```")
}
