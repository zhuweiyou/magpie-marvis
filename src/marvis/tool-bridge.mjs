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
    "本次对话没有原生工具接口。需要调用工具时，请在回复的**最开头**输出 <tool_call> 块；系统会执行它，并把结果放到下一条用户消息里返回给你。",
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
    "调用格式（每个工具调用一个块，需要多个就连续输出多个）：",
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

/** 协议正文标记（不带 header 的旧版本也认这个） */
const PROMPT_BODY_MARK = "【工具调用协议】"

/**
 * 剥掉一段正文里残留的协议。
 *
 * ⚠ 必须剥，否则协议在历史里逐轮累积（2027-01-01 实测翻车）：每轮
 * injectBridgePrompt 都往最后一条 user 追加协议，而上一轮注入的那份已经跟着
 * 工具结果回到了历史 —— 第 N 轮请求里协议就有 N 份。几轮后模型读到大量重复的
 * 系统提示词，开始**复述协议本身**，正文里冒出整段工具定义。
 *
 * 协议总是整段贴在消息末尾，按最后一个标记切尾即可。
 */
export function stripBridgePrompt(text) {
  if (typeof text !== "string" || !text) return text
  let cut = text.lastIndexOf(BRIDGE_PROMPT_HEADER)
  if (cut < 0) cut = text.lastIndexOf(PROMPT_BODY_MARK)
  if (cut < 0) return text
  return text.slice(0, cut).replace(/\s+$/, "")
}

/** 就地剥掉 messages 里所有残留协议（string content 与 text block 两种形状） */
function stripBridgePrompts(messages) {
  for (const m of messages ?? []) {
    if (!m || typeof m !== "object") continue
    if (typeof m.content === "string") {
      m.content = stripBridgePrompt(m.content)
      continue
    }
    if (!Array.isArray(m.content)) continue
    // 协议作为最后一个 text block 追加过；从后往前找到它并剥
    for (let i = m.content.length - 1; i >= 0; i -= 1) {
      const block = m.content[i]
      if (!block || typeof block.text !== "string") continue
      const stripped = stripBridgePrompt(block.text)
      if (stripped === block.text) continue
      if (stripped) m.content[i] = { ...block, text: stripped }
      else m.content.splice(i, 1)
      break
    }
  }
  return messages
}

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
  // ⚠ 先剥掉历史里残留的协议再摊平：上一轮注入的那份会跟着工具结果回到历史，
  //   不剥就会逐轮累积（第 N 轮 N 份），几轮后模型开始复述协议本身。
  out.messages = flattenToolHistory(stripBridgePrompts(out.messages))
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

/** 流中途块嗅探的前缀长度：<tool_call> 共 11 字符；攒够才有可能判定 */
const OPEN_TAG = "<tool_call>"
const OPEN_TAG_RE = /<tool_call>/i
const CLOSE_TAG_RE = /<\/tool_call>/i

/**
 * 流中途 <tool_call> 块提取器（状态机，逐段喂数据）。
 *
 * 背景（2027-01-01 实测翻车）：协议要求模型把块放回复**最开头**，但模型偶尔
 * 先说一句话再调工具——开头判定（looksLikeToolCallStart）只看第一个字符，
 * 一旦判成普通文本就零缓冲直通，中途出现的块被当正文透给客户端，工具调用丢失。
 *
 * 用法：正文片段按顺序喂 push()，它返回本次应当**作为正文发出**的部分。
 * 块的内部内容被吞掉攒着；块完整后 take() 拿到解析结果；流尾 flush() 归还残料。
 *
 * 嗅探代价：普通正文里的 "<" 最多被扣留到下一字符到达（≤11 字符窗口），
 * HTML / 比较符几乎无感。
 *
 * @returns {{
 *   push(piece: string): string,   // 喂正文片段 → 返回可直接下发的正文（块内容不在其中）
 *   inBlock(): boolean,            // 是否正在收集块内部
 *   pending(): number,             // 嗅探窗口里扣留的字符数
 *   count(): number,               // 已完整解析、待 take 的块数
 *   hasResult(): boolean,          // 有待取的解析结果
 *   take(): { calls: Array, rest: string }, // 取走全部块（rest 恒空串，正文已随 push 下发）
 *   flush(): string,               // 流尾：把残料（半个块 / 窗口余料）当正文归还
 * }}
 */
export function createMidTextExtractor() {
  let window = "" // 嗅探窗口：攒着可能构成 <tool_call> 的字符
  let inside = false // 正在收集块内部（<tool_call> 已确认，还没见到 </tool_call>）
  let block = "" // 块内部攒的内容
  /** @type {Array<{name:string, arguments:object}>} 已完整闭合的块，按出现顺序累积 */
  const results = []

  /** 闭合标签命中后的公共收尾：解析、累积、复位 */
  const closeBlock = (before) => {
    const call = parseBridgedToolCalls(`<tool_call>${block}</tool_call>`)
    results.push(...call.calls)
    block = ""
    inside = false
    window = ""
    return before
  }

  const feed = (piece) => {
    // 块内部：全部吞掉，见到闭合标签就解析
    if (inside) {
      block += piece
      const close = block.search(CLOSE_TAG_RE)
      if (close >= 0) {
        const match = block.match(CLOSE_TAG_RE)[0]
        const after = block.slice(close + match.length)
        block = block.slice(0, close)
        closeBlock()
        // 闭合标签后面的余料继续走正常路径（可能是新的块开头）
        return feed(after)
      }
      return ""
    }

    window += piece
    // 窗口里出现完整开标签：进入块收集
    const open = window.search(OPEN_TAG_RE)
    if (open >= 0) {
      const head = window.slice(0, open) // 开标签前的正文（原样发）
      inside = true
      block = window.slice(open + OPEN_TAG.length)
      window = ""
      // 块可能在本片段内就闭合了
      const close = block.search(CLOSE_TAG_RE)
      if (close >= 0) {
        const match = block.match(CLOSE_TAG_RE)[0]
        const after = block.slice(close + match.length)
        block = block.slice(0, close)
        closeBlock()
        return head + feed(after)
      }
      return head
    }

    // 没出现开标签：窗口只保留「可能是开标签前缀」的尾巴，
    // 其余都是确认的正文。
    // ⚠ 从尾巴里**最后一个 '<'** 开始才可能构成开标签（前面的正文混在里面时
    //   整段 startsWith 必然失败——2027-01-01 修复：此前 '完：<to' 被整段放行，
    //   '<to' 丢了，块永远匹配不上，中途块全漏）。
    const lt = window.lastIndexOf("<")
    if (lt >= 0) {
      const tail = window.slice(lt)
      if (tail.length <= OPEN_TAG.length && OPEN_TAG.toLowerCase().startsWith(tail.toLowerCase())) {
        const head = window.slice(0, lt)
        window = tail
        return head
      }
      // '<' 之后不构成开标签前缀：连同之前的都放行
    }
    const all = window
    window = ""
    return all
  }

  return {
    push(piece) {
      if (!piece) return ""
      return feed(piece)
    },
    inBlock() {
      return inside
    },
    pending() {
      return window.length
    },
    /** 已完整闭合的块数 */
    count() {
      return results.length
    },
    /** 取走全部解析结果（并清空）；rest 恒空串——正文都已随 push 返回值下发 */
    take() {
      const calls = results.splice(0)
      return { calls, rest: "" }
    },
    hasResult() {
      return results.length > 0
    },
    flush() {
      // 流尾：块没收完（模型输出被截断）或窗口余料——都当正文归还
      const leftover = (inside ? `${OPEN_TAG}${block}` : "") + window
      inside = false
      block = ""
      window = ""
      // 残料里若还有完整块（理论上不会有——闭合即解析），一并尝试解析
      if (leftover && OPEN_TAG_RE.test(leftover) && CLOSE_TAG_RE.test(leftover)) {
        const parsed = parseBridgedToolCalls(leftover)
        results.push(...parsed.calls)
        return parsed.rest
      }
      return leftover
    },
  }
}
