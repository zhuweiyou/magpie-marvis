// 文本桥接 —— 上游 2027-01-01 起拒绝任何带 tools 字段的请求（403 4100406）。
//
// 实测（issue #22 作者 + 本机复现）：
//   · 任何非空 tools（1 个官方名也行）→ 403；
//   · 无 tools 的请求 200，但 **官方 system 模板前缀是硬性要求**（普通/无 system 均 403）。
//
// 因此带 tools 的请求不再走原生 function calling，直接改造：
//   1. 删 tools / tool_choice / parallel_tool_calls 等字段；
//   2. 历史里的 assistant.tool_calls 摊平成 <tool_call> 文本、role:"tool" 变 user；
//   3. 工具定义 + 调用协议：chat 形态写进 system 固定前缀（不再放最后一条 user——
//      那条每轮都变，协议后面的前缀缓存全废，issue #31，命中 96% → 75%）；
//      anthropic / responses 形态维持原逻辑（追加到最后一条 user）；
//   4. 上游保持流式（协议说明要求模型把工具调用放在回复**开头**，
//      响应侧只对「疑似工具调用」的开头短暂缓冲，普通文本零缓冲直通——见 loader 的 unpack 层）；
//   5. 响应解析 <tool_call>{...}</tool_call> 还原成标准 OpenAI tool_calls。
//
// 非流式请求照常聚合后解析。

/** 开标签名匹配：标准 <tool_call>（大小写不敏感）或小写带下划线抖动变体（如 <tool_oll_call>），
 *  以及杂交变体 <tool invoke ...>（<tool_call> 与 DSML invoke 混写，issue #35）；
 *  不匹配 <ToolCall>（无下划线）、<tool_calls>（复数）或 <task_call> */
const TOOL_OPEN_HEAD_SRC = "<(?:[tT][oO][oO][lL]_[cC][aA][lL][lL]|tool_[a-z_]{1,10}_call|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE])(?=[\\s>])"
const TOOL_OPEN_ONE_RE = new RegExp(TOOL_OPEN_HEAD_SRC)
const TOOL_OPEN_AT_START_RE = new RegExp(`^${TOOL_OPEN_HEAD_SRC}`)
/** 开标签前缀（还没扫到收尾 '>'）：原 <tool_call> 抖动变体 + 杂交 <tool invoke 前缀 */
const TOOL_OPEN_PREFIX_RE = /^<(?:[tT](?:[oO](?:[oO](?:[lL](?:(?:_(?:[cC](?:[aA](?:[lL][lL]?)?)?)?|[a-z_]*)?|\s+(?:[iI](?:[nN](?:[vV](?:[oO](?:[kK](?:[eE])?)?)?)?)?)?)?)?)?)?)?$/

/** 块闭合标签（仅在已打开的工具块内识别）：标准 </tool_call>、小写协议闭合变体及 </tool invoke> */
const TOOL_BLOCK_CLOSE_BODY = "(?:[tT][oO][oO][lL]_[cC][aA][lL][lL]|tool[a-z\\s_-]{1,12}calls?|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE]|task_call|call_call)"
const TOOL_CLOSE_AT_START_RE = new RegExp(`^<\\/${TOOL_BLOCK_CLOSE_BODY}\\s*>`)
const TOOL_CLOSE_TRAILING_RE = new RegExp(`\\s*<\\/${TOOL_BLOCK_CLOSE_BODY}\\s*>\\s*$`)

/** 孤立闭合标签候选：标准 </tool_call> 及小写协议变体（不含裸 </call>/</calls>/</_call>，且配对出现时不剥） */
const ORPHAN_CLOSE_TAG_SRC = "<\\/([tT][oO][oO][lL]_[cC][aA][lL][lL]|tool[a-z\\s_-]{1,12}calls?|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE]|task_call|task_progress|call_call)\\s*>"
const ORPHAN_CLOSE_TAG_RE = new RegExp(`${ORPHAN_CLOSE_TAG_SRC}(\\s*)`, "g")
const ORPHAN_CLOSE_ONE_RE = new RegExp(ORPHAN_CLOSE_TAG_SRC)

/** 属性式开标签头（参数全写在开标签属性里）：标准 <tool_call …> 或杂交 <tool invoke …> */
const ATTR_TOOL_HEAD_RE = /^<(?:tool_call|tool\s+invoke)(?=[\s>])/i

/** 属性名命中这些键时，属性值按裸 JSON 处理（模型常把参数 JSON 塞进属性且不转义引号） */
const ARG_ATTR_KEYS = new Set(["arguments", "args", "input", "parameters"])

/** 反转义属性值（`\\"` → `"`）；不是合法转义序列就原样返回 */
function unescapeAttrValue(raw) {
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return raw
  }
}

/**
 * 扫 <tool_call …> 开标签，定位收尾 '>'。
 *
 * 不能用 /<tool_call(?:\s[^>]*)?>/（2027-01-01 实拍翻车）：模型写成
 *   <tool_call name="Bash" arguments="{"command":"a > b"}">
 * 属性值里既有 '>' 又有未转义的引号，正则在第一个 '>' 处截断，开标签错位、整块丢。
 *
 * 逐字符扫、引号感知；arguments 类属性的值以 '{' 开头时用括号配对整段跳过。
 *
 * @param {string} src 全文
 * @param {number} lt `<tool_call` 的 '<' 下标
 * @returns {{ end: number, attrs: Array<[string, string]> } | null} end = 收尾 '>' 下标
 */
function scanToolOpenTag(src, lt) {
  const headMatch = TOOL_OPEN_AT_START_RE.exec(src.slice(lt, lt + 28))
  if (!headMatch) return null
  const attrs = []
  let attr = ""
  let i = lt + headMatch[0].length
  while (i < src.length) {
    const ch = src[i]
    if (ch === ">") return { end: i, attrs }
    // 开标签漏写收尾 '>'（2027-01-01 实拍：arguments="…}"} 后直接换行 </tool_call>）
    // → 以 '<' 前一位为 end，bodyStart 落在 '<' 上，闭合标签照常找到
    if (ch === "<") return { end: i - 1, attrs }
    if (ch === "=" || /\s/.test(ch)) {
      i += 1
      continue
    }
    // 无引号属性值里的裸 JSON：arguments={…}
    if (ch === "{" && ARG_ATTR_KEYS.has(attr)) {
      const end = scanJsonObjectEnd(src, i)
      // 配不上：JSON 还没收完（流式分片）或写入残缺 —— 交给调用方继续等
      if (end <= 0) return null
      attrs.push([attr, src.slice(i, end)])
      attr = ""
      i = end
      continue
    }
    if (ch === '"' || ch === "'") {
      // 引号串（\" 转义感知）扫到闭合引号
      let j = i + 1
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2
          continue
        }
        if (src[j] === ch) break
        j += 1
      }
      if (j >= src.length) return null
      const rawQuoted = src.slice(i + 1, j)
      if (ARG_ATTR_KEYS.has(attr)) {
        // 形状 A：arguments="{\"command\":\"ls\"}" —— 值是转义过的 JSON 字符串
        // 先 unescape 再宽松解析；能成对象就用
        const unescaped = unescapeAttrValue(rawQuoted)
        const parsedUnescaped = parseJsonNormalized(unescaped)
        if (parsedUnescaped && typeof parsedUnescaped === "object" && !Array.isArray(parsedUnescaped)) {
          attrs.push([attr, unescaped])
          attr = ""
          i = j + 1
          continue
        }
        // 形状 B：arguments="{"command":"ls"}" —— 内层引号没转义，引号扫描被内层引号截断，
        // 改按括号配对整段取（配得上才用）
        if (src[i + 1] === "{") {
          const end = scanJsonObjectEnd(src, i + 1)
          if (end > 0) {
            attrs.push([attr, src.slice(i + 1, end)])
            attr = ""
            i = src[end] === ch ? end + 1 : end
            continue
          }
        }
      }
      attrs.push([attr, unescapeAttrValue(rawQuoted)])
      attr = ""
      i = j + 1
      continue
    }
    if (/[\w.-]/.test(ch)) {
      attr += ch
      i += 1
      continue
    }
    i += 1
  }
  return null
}

/**
 * 从 <tool_call …> 开标签提取调用：name 是工具名，其余属性是参数。
 * arguments / args / input / parameters 的值是 JSON 时展开成参数表。
 */
function parseAttributeToolCall(src, lt) {
  const tag = scanToolOpenTag(src, lt)
  if (!tag) return null
  let name = ""
  const args = {}
  for (const [key, raw] of tag.attrs) {
    if (!key) continue
    if (ARG_ATTR_KEYS.has(key)) {
      const parsed = parseJsonLoose(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        Object.assign(args, parsed)
        continue
      }
    }
    if (key === "name" && !name) name = raw
    else args[key] = raw
  }
  if (!name.trim()) return null
  return { name: name.trim(), arguments: args }
}

/** 剥掉孤立闭合标签：标准 </tool_call> 无条件剥离，变体仅在前文无同名开标签时剥离（避免误伤配对 XML） */
function stripOrphanCloseTags(text) {
  return text.replace(ORPHAN_CLOSE_TAG_RE, (whole, tagName, _ws, offset) => {
    if (tagName.toLowerCase() === "tool_call") return ""
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`<${escaped}(?=[\\s>])`, "i").test(text.slice(0, offset))) return whole
    return ""
  })
}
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

/** 工具定义 + 调用协议说明（写进 system 固定前缀，见 injectBridgeSystemPrompt） */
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
export function flattenToolHistory(messages, tools) {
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
      const text = sanitizeLeakedHistoryText(textOf(m.content), tools)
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
    // assistant 正文里泄漏的 DSML 标记也一并清洗（只清 assistant，user/tool 内容不动）
    if (m.role === "assistant") {
      const content = sanitizeMessageContent(m.content, tools)
      if (content !== m.content) m.content = content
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
 * ⚠ 必须剥，否则协议在历史里逐轮累积（2027-01-01 实测翻车）：0.20.x 曾把协议
 * 追加到最后一条 user，而上一轮注入的那份会跟着工具结果回到历史 —— 第 N 轮请求
 * 里协议就有 N 份。几轮后模型读到大量重复的系统提示词，开始**复述协议本身**，
 * 正文里冒出整段工具定义。协议现已改放 system 固定前缀（不再进历史），这里保留
 * 以兼容 0.20.x 旧会话历史里的残留。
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

/** 把工具协议追加到最后一条 user 消息；没有 user 就补一条（anthropic / responses 形态维持原逻辑） */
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
 * 把工具协议写进 chat 形态的 system 固定前缀位置（messages[0]）。
 *
 * 以前是追加到最后一条 user（injectBridgePrompt）：那条消息每轮都在变，
 * 从它往后的 DeepSeek 前缀缓存全部失效。协议本体可达十几 k token（工具多时），
 * 命中率会从 96% 掉到 75%（issue #31）。写进 system 后位置固定在请求开头，
 * 连续轮次逐字节一致。
 *
 * 走 buildBridgeBody 时 flattenToolHistory 已把历史里的 system 折成 user，所以
 * 第一条通常不是 system —— 这里 unshift 一条纯协议 system，随后由
 * prependOfficialSystem 冠上官方模板（最终 = 官方模板 + 协议）。
 */
export function injectBridgeSystemPrompt(messages, prompt) {
  if (!prompt) return messages
  const block = BRIDGE_PROMPT_HEADER + prompt
  const first = messages[0]
  if (first && first.role === "system") {
    const text = typeof first.content === "string" ? first.content : textOf(first.content)
    messages[0] = { ...first, content: (text ? `${text}\n\n` : "") + block }
    return messages
  }
  messages.unshift({ role: "system", content: block })
  return messages
}

/**
 * 客户端本轮的工具选择约束归一。
 *
 * chat 形态："none" / "auto" / "required"，或 `{type:"function",function:{name:"X"}}`；
 * Anthropic 形态：`{type:"auto"|"any"|"tool"|"none"}`；Responses 形态：`"none"|"auto"|"required"`。
 * 返回 "none" / "required" / "auto" / null（未指定或不认识）。
 */
export function toolChoiceMode(body) {
  const tc = body?.tool_choice
  if (typeof tc === "string") {
    const s = tc.trim().toLowerCase()
    if (s === "none" || s === "auto" || s === "required") return s
    return null
  }
  if (tc && typeof tc === "object") {
    const type = typeof tc.type === "string" ? tc.type.trim().toLowerCase() : ""
    if (type === "none") return "none"
    if (type === "auto") return "auto"
    // Anthropic: any / tool；OpenAI: required / {type:"function"}
    if (type === "any" || type === "required" || type === "function" || type === "tool") return "required"
  }
  return null
}

/**
 * 构造桥接请求体：删 tools 等字段、摊平历史。
 * chat 形态把协议写进 system 固定前缀；anthropic / responses（顶层 system / instructions）
 * 维持原逻辑（协议追加到最后一条 user）。
 * 原样返回 null 表示无需桥接（没有工具或没有 messages）。
 *
 * opts.suppressToolCalls：客户端本轮禁止调工具（tool_choice:"none"）。
 * tools 字段仍要删（上游硬性拒绝任何非空 tools，issue #22），但**不注入调用协议**——
 * 否则等于把「别调工具」改写成「可以调」，响应侧还会把模型吐的 <tool_call> 还原成
 * 真调用交回去，客户端的约束被完全吃掉。历史摊平 / 协议残留剥离照常做。
 */
export function buildBridgeBody(json, opts = {}) {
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
  // ⚠ 先剥掉历史里残留的协议再摊平：0.20.x 时代注入在 user 里的那份会跟着工具结果
  //   回到历史，不剥就会逐轮累积（第 N 轮 N 份），几轮后模型开始复述协议本身。
  out.messages = flattenToolHistory(stripBridgePrompts(out.messages), json.tools)
  if (!opts.suppressToolCalls) {
    const bridgePrompt = toolBridgePrompt(json.tools)
    if (json.instructions !== undefined || typeof json.system === "string" || Array.isArray(json.system)) {
      injectBridgePrompt(out.messages, bridgePrompt)
    } else {
      injectBridgeSystemPrompt(out.messages, bridgePrompt)
    }
  }
  return out
}

/**
 * JSON.parse 的容错版：字符串字面量内部的**裸控制字符**（换行 / 回车 / 制表符）自动补转义，
 * 非法转义按语义保真处理（见下）。
 *
 * 实测（2027-01-01，本会话自己就撞上了）：模型输出多行命令（heredoc / 多行脚本）时，
 * arguments 字符串里的换行经常不转义——严格 JSON.parse 直接失败，整块 <tool_call>
 * 被当正文透出，工具调用丢失。逐字符扫描、只在字符串上下文里补转义，
 * 字符串外面的换行（格式化空白）不受影响。
 *
 * 非法转义同样是实拍（2027-01-01）：
 *   · `String.raw\`{...}\``（JS 模板串反引号被转义）→ `\`` 丢反斜杠得到原意
 *     `String.raw`{...}``；
 *   · Windows 路径 `E:\dev\miniconda3\python.exe`、jq 插值 `\(.event)` → 反斜杠本身
 *     有语义，必须保留（早先一律丢反斜杠，把路径吃成 `E:devminiconda3python.exe`）。
 */
/**
 * 去掉对象 / 数组闭合前的尾逗号（字符串内的逗号不动）。
 * 模型常见错误：`{"command":"echo hi",}`。
 */
function stripTrailingCommas(src) {
  let out = ""
  let inStr = false
  let esc = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < src.length && /\s/.test(src[j])) j += 1
      if (src[j] === "}" || src[j] === "]") continue
    }
    out += ch
  }
  return out
}

/**
 * 把字符串字面量里的裸引号转成 \"。
 * 看引号后面第一个非空白字符判断它是不是真的结束：`,"}]:` 或 EOF 才算结束，
 * 其余视为字符串内容（2027-01-01 实拍：`"command":"echo "hi" a"`）。
 */
function escapeStrayQuotes(src) {
  let out = ""
  let inStr = false
  let esc = false
  let strAfterColon = false
  let lastToken = ""
  const stack = []
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (!inStr) {
      if (ch === '"') {
        inStr = true
        strAfterColon = lastToken === ":"
      } else if (!/\s/.test(ch)) {
        lastToken = ch
        if (ch === "{" || ch === "[") stack.push(ch)
        else if (ch === "}" || ch === "]") stack.pop()
      }
      out += ch
      continue
    }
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
      let j = i + 1
      while (j < src.length && /\s/.test(src[j])) j += 1
      const next = src[j]
      const top = stack[stack.length - 1]
      let closes = false
      if (next === undefined) {
        closes = true
      } else if (next === "}") {
        // 数组内部的 `"}` 不可能闭合数组（如数组元素里的 awk '{print "hi"}'）
        closes = top !== "["
      } else if (next === "]") {
        // 对象值字符串内部的 `"]`（如 Python 代码 item["fontSize"]）不是字符串收尾
        closes = top === "["
      } else if (next === ":") {
        // 值字符串内部的 `":`（如 grep "foo": bar）不是键收尾
        closes = !strAfterColon
      } else if (next === ",") {
        // 对象内逗号后只能是下一个键 `"` 或闭合括号，数组内才允许数字/布尔/null/容器，
        // 避免命令里的 `echo "hi", 42` 或 `echo "hi", echo "bye"` 误闭合
        let k = j + 1
        while (k < src.length && /\s/.test(src[k])) k += 1
        const afterComma = src.slice(k, k + 8)
        closes = top === "["
          ? /^(?:["{\[\]-]|true\b|false\b|null\b|[0-9]|[}\]])/.test(afterComma)
          : /^(?:"|[}\]])/.test(afterComma)
      }
      if (closes) {
        inStr = false
        lastToken = '"'
        out += ch
      } else {
        out += '\\"'
      }
      continue
    }
    out += ch
  }
  return out
}

/** 逐字符归一 JSON 文本：裸控制字符补转义、非法转义保真；不判合法性，调用方自行 JSON.parse */
function normalizeJsonText(src) {
  let out = ""
  let inStr = false
  let esc = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      if (esc) {
        esc = false
        out += ch
        continue
      }
      if (ch === "\\") {
        const nx = src[i + 1]
        // 非法转义：反引号沿用旧口径丢反斜杠；其余（\d、\p、\( 等）反斜杠有语义 → 保留。
        // \u 后不是 4 位十六进制（如 Windows 路径 C:\users）也算非法转义。
        const isUnicode = nx === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))
        if (nx !== undefined && !'"\\/bfnrt'.includes(nx) && !isUnicode) {
          if (nx === "`") out += nx
          else out += "\\\\" + nx
          i += 1
          continue
        }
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
  return out
}

/**
 * 旧口径的容错解析：严格 JSON 不行就只做转义归一（不补括号 / 尾逗号 / 引号）。
 * 给「探测这是不是一个合法 JSON 对象」的调用方用——不能让 `{` 被补成 `{}` 蒙混过关。
 */
function parseJsonNormalized(text) {
  try {
    return JSON.parse(text)
  } catch {
    /* 往下修复 */
  }
  try {
    return JSON.parse(normalizeJsonText(String(text)))
  } catch {
    return null
  }
}

/**
 * 去掉对象 / 数组里多吐出来的闭合括号（字符串内部不动）。
 * 2027-01-01 实拍：`{"arguments":{...,"run_in_background":false}}]}],"name":"Bash"}`
 * 在 arguments 闭合与顶层下一个键之间多吐了 `}]}]`。
 *
 * 仅在以下两种情况跳过闭合符，避免误合并并排对象或破坏合法结构：
 * 2. 弹出当前 `}` 后栈变空（根对象闭合），但跳过空白与后续连续闭合符后紧跟顶层键 `,"key":`
 *    （注：`{"a":1},"b":2}` 这类本身非法的输入会据此合并为 `{"a":1,"b":2}`，属可接受取舍；
 *    `{...},{...}` 逗号后为 `{` 不会被合并）。
 * 2. 弹出当前 `}` 后栈变空（根对象闭合），但跳过空白与后续连续闭合符后紧跟顶层键 `,"key":`。
 */
function stripExtraClosers(src) {
  let out = ""
  let inStr = false
  let esc = false
  const stack = []
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch)
      out += ch
      continue
    }
    if (ch === "}" || ch === "]") {
      const top = stack[stack.length - 1]
      const matches = (top === "{" && ch === "}") || (top === "[" && ch === "]")
      if (!matches) continue
      if (stack.length === 1 && ch === "}") {
        let j = i + 1
        while (j < src.length && (/\s/.test(src[j]) || src[j] === "}" || src[j] === "]")) j += 1
        if (src[j] === ",") {
          let k = j + 1
          while (k < src.length && /\s/.test(src[k])) k += 1
          if (src[k] === '"') {
            let q = k + 1
            let qEsc = false
            while (q < src.length) {
              if (qEsc) qEsc = false
              else if (src[q] === "\\") qEsc = true
              else if (src[q] === '"') break
              q += 1
            }
            if (q < src.length) {
              let c = q + 1
              while (c < src.length && /\s/.test(src[c])) c += 1
              if (src[c] === ":") continue
            }
          }
        }
      }
      stack.pop()
      out += ch
      continue
    }
    out += ch
  }
  return out
}

function parseJsonLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    /* 往下修复 */
  }
  const out = normalizeJsonText(String(text))
  try {
    return JSON.parse(out)
  } catch {
    /* 再试修复组合 */
  }
  // 规范转义后仍不合法：按「先修结构、再补截断、最后清多余闭合」惰性尝试常见修复组合
  const raw = String(text)
  let escapedNorm
  const getEscapedNorm = () => (escapedNorm ??= normalizeJsonText(escapeStrayQuotes(raw)))
  const repairs = [
    () => stripTrailingCommas(out),
    () => completeTruncatedJsonObject(out),
    () => stripTrailingCommas(completeTruncatedJsonObject(out)),
    // 先修裸引号再 normalizeJsonText / stripTrailingCommas，避免裸引号错位导致内部的 \| / \n 被跳过
    () => stripTrailingCommas(getEscapedNorm()),
    () => stripTrailingCommas(completeTruncatedJsonObject(getEscapedNorm())),
    // 最后兜底：清理多余闭合括号（如 `...false}}]}],"name":"Bash"}`）
    () => stripTrailingCommas(stripExtraClosers(out)),
    () => stripTrailingCommas(stripExtraClosers(getEscapedNorm())),
  ]
  for (const repair of repairs) {
    try {
      return JSON.parse(repair())
    } catch {
      /* 试下一个修复组合 */
    }
  }
  return null
}

/** 拆壳深度上限：防病态嵌套（每层都是单键 arguments）拖死循环 */
const ARG_SHELL_MAX_DEPTH = 4

/**
 * 拆「参数对象被再包一层 {arguments: ...}」的壳（issue #35）。
 *
 * 模型多步工具调用时会额外套一层：`{"arguments":{"command":"ls"}}`（对象套娃）
 * 或 `{"arguments":"{\"command\":\"ls\"}"}`（字符串套娃）。下游客户端报
 * missing required property 后，模型以为漏参并反复重试（长会话滚成几十次 INVALID_ARGS）。
 *
 * 仅当键命中的是 ARG_ATTR_KEYS 里的壳键、且不是目标工具 schema 里真实声明的参数时才拆；
 * 内层能解析成对象才生效（字符串先按 parseJsonLoose 解）。拆出的内层参数优先，
 * 外层其余键补缺——与 parseCallPayload「外壳键补缺」同一口径。
 *
 * @param {object} args 原始参数对象
 * @param {((k: string) => boolean) | null} schemaHasParam 目标工具是否声明了同名参数；
 *   null = 无可信 schema（未传本轮 tools / 工具未声明任何 properties），此形态只按
 *   原口径拆「单键 arguments」，避免误拆 input / args / parameters 等真实参数
 * @returns {object} 拆壳后的参数对象（拆不动时原样返回）
 */
function unwrapArgumentsShell(args, schemaHasParam) {
  let cur = args
  for (let depth = 0; depth < ARG_SHELL_MAX_DEPTH; depth += 1) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) break
    const keys = Object.keys(cur)
    if (!keys.length) break
    let next = null
    for (const k of keys) {
      if (!ARG_ATTR_KEYS.has(k)) continue
      // 有 schema：拆 schema 没声明的 ARG_ATTR_KEYS 壳键（多键混合的半拆形态也能拆）；
      // 无 schema：只拆原口径的单键 arguments，避免误拆合法参数。
      const allowed = schemaHasParam ? !schemaHasParam(k) : keys.length === 1 && k === "arguments"
      if (!allowed) continue
      const raw = cur[k]
      const inner = typeof raw === "string" ? parseJsonLoose(raw) : raw
      if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue
      const merged = { ...inner }
      for (const [kk, vv] of Object.entries(cur)) {
        if (kk === k || kk in merged) continue
        merged[kk] = vv
      }
      next = merged
      break
    }
    if (!next) break
    cur = next
  }
  return cur
}

/** 外壳上不算参数的保留键（工具名 / 包装键） */
const SHELL_KEYS = new Set(["name", "tool_name", "tool", "function", "arguments", "args", "parameters", "input"])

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
  // 双层壳 arguments.arguments 不在这里拆：统一放到 parseBridgedToolCalls 出口，
  // 按 tools 的 schema 判断是不是真参数（覆盖 JSON / 属性式 / DSML / classic / hybrid 全部路径）。
  // 参数散落在外壳顶层（模型漏掉 arguments 包装、或一半在外一半在内）：
  // 2027-01-01 实拍：Write 报 file_path missing——file_path 与 name 平级写了，
  // 或 file_path 在外壳、其余在 arguments。arguments 内的优先，外壳键补缺。
  // 多出来的说明性外壳键会混进参数，但比「缺参整个调用失败」轻得多。
  for (const [k, v] of Object.entries(obj)) {
    if (SHELL_KEYS.has(k) || k in args) continue
    args[k] = v
  }
  return { name: name.trim(), arguments: args }
}

/** 泛 DSML 标记：'<' 与 '>' 之间夹全角竖线（U+FF5C）——DeepSeek 系模型的原生工具标记形状。
 *  正常正文（HTML / 比较式 / 含全角竖线的中文文本）不含「'<'…'｜'…'>'」结构，不会误伤。 */
export const DSML_MARK_RE = /<[^<>\n]*｜[^<>\n]*>/g
/** 单次版本（无 g，便于 search/test） */
const DSML_ONE_RE = /<[^<>\n]*｜[^<>\n]*>/

/** 竖线段：全角 ｜（U+FF5C，主流实拍）或半角 |（yy158358 0.4.9 报告的变体，<|DSML| invoke>） */
const BAR = "[|｜]+"
/** DeepSeek 原生 invoke 块：<…｜… invoke name="X"> …参数… </…｜… invoke>
 *  半角竖线只认带字面 DSML 的标记（<|DSML| invoke …>），防止正文 <a|b> 被误伤；
 *  竖线与关键字之间允许无空格（如 <｜ ｜DSML｜ ｜invoke …>） */
const DSML_INVOKE_RE = new RegExp(
  `<[^<>\\n]*(?:｜|\\|?DSML\\|?)[^<>\\n]*\\s*\\binvoke name="([^"]+)">([\\s\\S]*?)<\\/[^<>\\n]*(?:｜|\\|?DSML\\|?)[^<>\\n]*\\s*\\binvoke\\s*>`,
  "g",
)
/** parameter 块：group2 = 属性串（string="true" 标记值类型为字符串），group3 = 参数值 */
const DSML_PARAM_RE = new RegExp(
  `<[^<>\\n]*(?:｜|\\|?DSML\\|?)[^<>\\n]*\\s*\\bparameter name="([^"]+)"([^>]*)>([\\s\\S]*?)<\\/[^<>\\n]*(?:｜|\\|?DSML\\|?)[^<>\\n]*\\s*\\bparameter\\s*>`,
  "g",
)

/** 工具参数声明的类型表：工具名 → Map(参数名 → JSON Schema type) */
function schemaTypeMap(tools) {
  const map = new Map()
  for (const d of (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)) {
    const props = d.parameters && typeof d.parameters === "object" ? d.parameters.properties : null
    const types = new Map()
    if (props && typeof props === "object") {
      for (const [k, v] of Object.entries(props)) {
        if (v && typeof v.type === "string") types.set(k, v.type)
      }
    }
    map.set(d.name, types)
  }
  return map
}

/** 工具声明的参数名集合：工具名 → Set(参数名)。拆 arguments 壳前用来判断同名键是不是真参数 */
function schemaParamNames(tools) {
  const map = new Map()
  for (const d of (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)) {
    const props = d.parameters && typeof d.parameters === "object" ? d.parameters.properties : null
    map.set(d.name, new Set(props && typeof props === "object" ? Object.keys(props) : []))
  }
  return map
}

/** DSML 参数值类型归一：string="true" 或 schema 声明 string → 保持字符串；否则按 schema / JSON 字面量还原 */
function coerceDsmlValue(raw, attrs, schemaType) {
  const s = String(raw).trim()
  if (/string\s*=\s*"true"/.test(attrs) || schemaType === "string") return s
  // string="false"：模型显式声明值不是字符串——强制按 JSON 还原（yy158358 口径）
  if (/string\s*=\s*"false"/.test(attrs)) {
    try {
      const v = JSON.parse(s)
      return v && typeof v === "object" ? v : v
    } catch {
      /* 解析不了就当字符串 */
    }
  }
  if (schemaType === "number" || schemaType === "integer") {
    const n = Number(s)
    return s !== "" && Number.isFinite(n) ? n : s
  }
  if (schemaType === "boolean") {
    if (s === "true") return true
    if (s === "false") return false
    return s
  }
  if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    try {
      return JSON.parse(s)
    } catch {
      return s
    }
  }
  return s
}

/** DeepSeek 经典原生格式：<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>name«json»<｜tool▁call▁end｜>…
 *  载荷不是 XML 而是 name 与 arguments 的 «…» 括段（'«' U+00AB / '»' U+00BB） */
const DSML_CLASSIC_RE = /<｜tool▁call▁begin｜>\s*([^«»\n]*)\s*«([\s\S]*?)»\s*«?([\s\S]*?)<｜tool▁call▁end｜>/g

/**
 * 解析经典原生格式块；能解析的还原成 calls，块区域从正文剥掉。
 * 训练格式（chat template 展开形状）：name 与 arguments 各占一个 «» 括段——
 *   <｜tool▁call▁begin｜>function«Bash»arguments«{"command":"ls"}»<｜tool▁call▁end｜>
 * 也兼容 name 直接写在开标记里 / 载荷只有一个 JSON 的简化形状。
 */
function parseDsmlClassic(text) {
  if (!text || !text.includes("tool▁call")) return { calls: [], rest: text }
  const calls = []
  const rest = text.replace(DSML_CLASSIC_RE, (whole, namePart, firstName, tail) => {
    let name = ""
    let jsonPart = ""
    // arguments«json» 是权威分界：从它切出 JSON；前面的 «» 段是工具名
    const argsSplit = tail.match(/^\s*arguments\s*«([\s\S]*?)»\s*$/) || (firstName ? null : tail.match(/«([\s\S]*?)»\s*$/))
    if (argsSplit) {
      name = (firstName && firstName.trim()) || namePart.trim() || ""
      jsonPart = argsSplit[1]
    } else {
      // 无 arguments 段：第一个 «» 段就是工具名，剩余（或第二个 «»）是 JSON
      name = (firstName && firstName.trim()) || namePart.trim() || ""
      jsonPart = tail.trim()
      if (!jsonPart && firstName) jsonPart = ""
    }
    if (!name) return whole
    jsonPart = jsonPart.replace(/^«/, "").replace(/»$/, "").trim()
    const args = parseJsonLoose(jsonPart)
    if (!args || typeof args !== "object" || Array.isArray(args)) return whole
    calls.push({ name, arguments: args })
    return ""
  })
  return { calls, rest }
}

/**
 * 解析模型吐出的 DeepSeek 原生（DSML）工具标记。
 *
 * 背景（2027-01-01 二次翻车）：协议要求模型输出 <tool_call>，但模型偶尔直接吐
 * 训练时的原生格式（'<' + 全角竖线包裹的 invoke / parameter / calls 标记）——
 * 多半是历史里混进了泄漏的标记文本，模型照着学。这些标记若不识别，会原样透给
 * 客户端。这里把能结构化提取的 invoke 块还原成 calls，其余 DSML 标记（开始 /
 * 结束 / 分隔）从正文里剥掉。
 */
export function parseDsmlInvokes(text, tools) {
  const src = typeof text === "string" ? text : ""
  if (!src || !(src.includes("｜") || src.includes("<|")) || !src.includes("<")) return { calls: [], rest: src, orphanParams: [] }
  const types = schemaTypeMap(tools)
  // 经典原生格式（tool▁call begin/end + «» 载荷）先解析
  const classic = parseDsmlClassic(src)
  const calls = classic.calls
  let base = classic.rest !== src ? classic.rest : src
  DSML_INVOKE_RE.lastIndex = 0
  let rest = base.replace(DSML_INVOKE_RE, (whole, name, body) => {
    const params = {}
    DSML_PARAM_RE.lastIndex = 0
    const toolName = name.trim()
    for (const p of body.matchAll(DSML_PARAM_RE)) {
      const paramName = p[1]
      const schemaType = types.get(toolName)?.get(paramName) || ""
      params[paramName] = coerceDsmlValue(p[3], p[2], schemaType)
    }
    if (!toolName && Object.keys(params).length === 0) return whole
    if (toolName) calls.push({ name: toolName, arguments: params })
    return ""
  })
  // 孤立的 parameter 块（<…｜… parameter name="X" …>值</…｜… parameter>）：
  // 开标签被 <tool_call>{JSON} / <tool invoke ...> 顶替时 invoke 块整体匹配不上，
  // 但 parameter 块仍携带同一调用的其余参数（2027-01-01 实拍：description 透成正文）。
  // 这里只收集并剥掉标记；归属合并放到 parseBridgedToolCalls 出口对全部 calls 统一做
  // （否则会漏掉属性式 / JSON 等其它路径已解析出的唯一调用，issue #35 审查发现）。
  // ⚠ 必须在 DSML_MARK_RE 之前：标记剥掉后值就成了普通正文，归属信息丢失。
  const orphanParams = []
  const orphanParam = new RegExp(DSML_PARAM_RE.source, "g")
  orphanParam.lastIndex = 0
  rest = rest.replace(orphanParam, (whole, paramName, attrs, value) => {
    orphanParams.push([paramName, attrs, value])
    return ""
  })
  // 残余的孤立标记（calls begin/end、parameter 闭合残片、sep 等）剥掉，正文保留
  rest = rest.replace(DSML_MARK_RE, "")
  return { calls, rest: rest.replace(/\n{3,}/g, "\n\n").trim(), orphanParams }
}

/** 从 openBrace 处的 '{' 起做括号配对（跳过字符串字面量），返回对象结束后的下标；配不上返回 -1 */
function scanJsonObjectEnd(src, openBrace) {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      if (esc) {
        esc = false
        continue
      }
      if (ch === "\\") {
        esc = true
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * 找与开标签配对的闭合标签（`<\/tool_call\s*>`），字符串感知。
 *
 * 实拍（2027-01-01）：模型把协议样例当参数写进 arguments（写测试 / grep 命令），
 * JSON 字符串里含闭合标签字面量。普通 search 在字符串内提前截断：非流式整块
 * 解析失败透成正文，流式把半截 JSON 当正文吐出去。
 *
 * 跳过属性式开标签本身（引号 / 括号感知，与 scanToolOpenTag 同口径）；
 * body 扫描时跟踪双引号字符串（含反斜杠转义），字符串内的同名文本不算闭合。
 *
 * @param {string} src
 * @param {number} from 起点（通常是 bodyStart；流式 attrStyle 块传 0，块头是开标签）
 * @returns {{ index: number, length: number } | null}
 */
function findToolCloseTag(src, from, { allowDesyncFallback = true } = {}) {
  let p = from
  // 块里含属性式开标签本身（流式 attrStyle 块）：先跳过开标签
  if (src[p] === "<" && TOOL_OPEN_AT_START_RE.test(src.slice(p, p + 28))) {
    const open = scanToolOpenTag(src, p)
    if (!open) return null
    p = open.end + 1
  }
  let inStr = false
  let esc = false
  for (let i = p; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      if (esc) {
        esc = false
        continue
      }
      if (ch === "\\") {
        esc = true
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === "<") {
      const m = TOOL_CLOSE_AT_START_RE.exec(src.slice(i))
      if (m) return { index: i, length: m[0].length }
    }
  }
  // 兜底（仅非流式 / 流尾启用，避免流中途把字符串里的 `echo '}' && echo '</tool_call>'` 提前截断）：
  // 若奇数个未转义裸引号导致 inStr 失步，且最后一个 `}` 后紧跟空白 + 闭合标签，则回退命中它。
  if (allowDesyncFallback && inStr) {
    const tail = src.slice(p)
    const nextOpen = tail.search(TOOL_OPEN_ONE_RE)
    const scope = nextOpen >= 0 ? tail.slice(0, nextOpen) : tail
    const lastBrace = scope.lastIndexOf("}")
    if (lastBrace >= 0) {
      const afterBrace = scope.slice(lastBrace + 1)
      const ws = /^\s*/.exec(afterBrace)[0]
      const m = TOOL_CLOSE_AT_START_RE.exec(afterBrace.slice(ws.length))
      if (m) return { index: p + lastBrace + 1 + ws.length, length: m[0].length }
    }
  }
  return null
}

/**
 * 提取已闭合的 <tool_call …>…</tool_call> 块（开标签用 scanToolOpenTag 扫描，不用正则）。
 *
 * 为什么不用 /<tool_call(?:\s[^>]*)?>[\s\S]*?<\/tool_call>/：属性值里带 '>'（重定向、比较式）
 * 或带未转义引号（arguments="{"command":…}"）时，正则要么提前截断开标签，要么
 * 整个块匹配不上，调用直接丢失（2027-01-01 实拍）。
 *
 * @returns {string} 去掉所有已解析块后的正文
 */
function extractToolBlocks(src, calls, tools) {
  const openRe = new RegExp(TOOL_OPEN_HEAD_SRC, "g")
  let out = ""
  let last = 0
  for (;;) {
    const m = openRe.exec(src)
    if (!m) break
    const lt = m.index
    const open = scanToolOpenTag(src, lt)
    // 开标签扫不完（JSON 未闭合 / 流式残片）：留给 extractUnclosedToolCalls 兜底
    if (!open) continue
    const bodyStart = open.end + 1
    const close = findToolCloseTag(src, bodyStart)
    if (!close) continue
    const bodyEnd = close.index
    const after = close.index + close.length
    // 先按 JSON 载荷解析；解析不出且为标准 <tool_call …> / 杂交 <tool invoke …> 再看属性式（参数全在开标签属性里）
    let call = parseCallPayload(src.slice(bodyStart, bodyEnd))
    if (!call && open.attrs.length > 0 && ATTR_TOOL_HEAD_RE.test(src.slice(lt, lt + 16))) {
      call = parseAttributeToolCall(src, lt)
      // 属性式开标签 + body 里带 DSML parameter 块（杂交形态，issue #35 审查残余）：
      // 参数写在 body 的 parameter 块里而不是属性里，扫一遍并进 arguments，
      // 否则整个 body 被丢弃只剩 arguments: {}（<tool_call name="Bash">…</tool_call> 同理）
      if (call) {
        const body = src.slice(bodyStart, bodyEnd)
        if (body.includes("｜") || body.includes("<|")) {
          const types = schemaTypeMap(tools)
          const paramRe = new RegExp(DSML_PARAM_RE.source, "g")
          for (const p of body.matchAll(paramRe)) {
            const paramName = p[1]
            if (call.arguments[paramName] !== undefined) continue
            call.arguments[paramName] = coerceDsmlValue(p[3], p[2], types.get(call.name)?.get(paramName) || "")
          }
        }
      }
    }
    if (!call) {
      openRe.lastIndex = after
      continue
    }
    out += src.slice(last, lt)
    calls.push(call)
    last = after
    openRe.lastIndex = after
  }
  return last === 0 ? src : out + src.slice(last)
}

/**
 * 补全被截断的 JSON 对象（2027-01-01 实拍：<tool_call>{"name":"Bash","arguments":{…}
 * 写到 arguments 对象闭合就断了，最外层 `}` 缺失、字符串没收尾、也没有 </tool_call>）。
 *
 * 逐字符扫出未闭合的字符串与括号栈：字符串没收尾补 `"`，括号栈按逆序补 `}` / `]`。
 * 只在原文本尾部追加，不改动已有内容。
 */
function completeTruncatedJsonObject(src) {
  const stack = []
  let inStr = false
  let esc = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inStr) {
      if (esc) {
        esc = false
        continue
      }
      if (ch === "\\") {
        esc = true
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === "{" || ch === "[") stack.push(ch)
    else if (ch === "}" || ch === "]") stack.pop()
  }
  let out = src
  if (inStr) {
    // 结尾悬空的反斜杠：补成字面反斜杠，否则会把补的引号转义掉
    if (esc) out += "\\"
    out += '"'
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === "{" ? "}" : "]"
  return out
}

/**
 * 未闭合的 <tool_call> 块：模型按协议以 <tool_call>{"name":… 开头，却没用 </tool_call>
 * 收尾（2027-01-01 实拍：改用 DeepSeek 原生 DSML 标记收尾，没有任何闭合标签）。
 * 从开标签后做括号配对取出 JSON 对象，能解析成调用就还原；否则原样保留当正文。
 *
 * 2027-01-01 追加实拍：模型写到 arguments 对象闭合就断了（缺最外层 `}`、无闭合标签），
 * 括号配对失败 → 整块透成正文（tool_call 丢失）。这里对没闭合的 JSON 做尾部补全再试，
 * 能解析就还原到文本结尾。
 */
/**
 * 混合形态兜底：模型以 `<tool_call>{"name":"Bash` 开头，中途切换到 DSML parameter 块
 * （2027-01-01 实拍：`<tool_call>{"name":"Bash</｜ ｜DSML｜ ｜parameter> <｜ ｜DSML｜ ｜parameter name="arguments" string="true">{...}</｜ ｜DSML｜ ｜parameter> </｜ ｜DSML｜ ｜invoke> </｜ ｜DSML｜ ｜calls>`）。
 */
function extractHybridToolDsmlCall(src, p, tools) {
  const tail = src.slice(p)
  if (!(tail.includes("｜") || tail.includes("<|DSML|"))) return null
  const nextOpen = tail.search(TOOL_OPEN_ONE_RE)
  const scope = nextOpen >= 0 ? tail.slice(0, nextOpen) : tail
  const nameMatch = /^\{\s*"(?:name|tool_name|tool)"\s*:\s*"([^"<\n]+)"?\s*(?=<[^<>\n]*(?:｜|\|?DSML\|?))/.exec(scope)
  if (!nameMatch) return null
  const name = nameMatch[1].trim()
  if (!name) return null
  const types = schemaTypeMap(tools)
  const args = {}
  let lastEnd = nameMatch[0].length
  let matchedParam = false
  const paramRe = new RegExp(DSML_PARAM_RE.source, "g")
  paramRe.lastIndex = lastEnd
  let pm
  while ((pm = paramRe.exec(scope)) !== null) {
    matchedParam = true
    const [, paramName, attrs, value] = pm
    const parsed = ARG_ATTR_KEYS.has(paramName) ? parseJsonLoose(value) : null
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      Object.assign(args, parsed)
    } else {
      args[paramName] = coerceDsmlValue(value, attrs, types.get(name)?.get(paramName) || "")
    }
    lastEnd = pm.index + pm[0].length
  }
  if (!matchedParam) return null
  // 吃掉紧随其后的 DSML / 闭合标签尾巴
  let consumed = lastEnd
  for (;;) {
    const restScope = scope.slice(consumed)
    const token = /^\s+/.exec(restScope)
      || /^<\/[^<>\n]*(?:｜|\|?DSML\|?)[^<>\n]*>/.exec(restScope)
      || TOOL_CLOSE_AT_START_RE.exec(restScope)
    if (!token) break
    consumed += token[0].length
  }
  return { call: { name, arguments: args }, end: p + consumed }
}

function extractUnclosedToolCalls(src, calls, tools) {
  if (!TOOL_OPEN_ONE_RE.test(src)) return src
  const openRe = new RegExp(TOOL_OPEN_HEAD_SRC, "g")
  let out = ""
  let last = 0
  let m
  while ((m = openRe.exec(src)) !== null) {
    const lt = m.index
    if (lt < last) continue
    const open = scanToolOpenTag(src, lt)
    if (!open) continue
    const after = open.end + 1
    const tail = src.slice(after)
    // 正常闭合块（后面先遇到闭合标签而不是下一个开标签）不归这里管
    const close = findToolCloseTag(src, after)
    const closeIdx = close ? close.index - after : -1
    const nextOpenIdx = tail.search(TOOL_OPEN_ONE_RE)
    if (closeIdx >= 0 && (nextOpenIdx < 0 || closeIdx < nextOpenIdx)) continue
    // 对象可以紧跟开标签，也可以隔空白 / ```json 围栏
    let p = after
    while (p < src.length && /\s/.test(src[p])) p += 1
    const fence = /^```(?:json)?\s*/i.exec(src.slice(p, p + 16))
    if (fence) {
      p += fence[0].length
      while (p < src.length && /\s/.test(src[p])) p += 1
    }
    if (src[p] !== "{") {
      // 属性式孤立开标签（issue #35 实拍：<tool invoke name="grep" arguments="{}"> 整行漏进正文）：
      // 参数全在开标签属性里，不需要 body / 闭合标签，开标签扫完即构成完整调用。
      const attrCall = open.attrs.length > 0 ? parseAttributeToolCall(src, lt) : null
      if (attrCall) {
        out += src.slice(last, lt)
        calls.push(attrCall)
        last = after
        openRe.lastIndex = last
      }
      continue
    }
    const end = scanJsonObjectEnd(src, p)
    const truncated = end < 0
    let candidateSlice = truncated ? src.slice(p) : src.slice(p, end)
    let consumedEnd = truncated ? src.length : end
    if (truncated) {
      // 剥掉截断片段末尾可能附带的闭合标签，避免粘进 JSON 导致补全失败
      const trailingClose = TOOL_CLOSE_TRAILING_RE.exec(candidateSlice)
      if (trailingClose) candidateSlice = candidateSlice.slice(0, trailingClose.index)
    }
    let call = parseCallPayload(truncated ? completeTruncatedJsonObject(candidateSlice) : candidateSlice)
    if (!call) {
      const hybrid = extractHybridToolDsmlCall(src, p, tools)
      if (hybrid) {
        call = hybrid.call
        consumedEnd = hybrid.end
      }
    }
    if (!call && open.attrs.length > 0) {
      const attrCall = parseAttributeToolCall(src, lt)
      if (attrCall) {
        call = attrCall
        consumedEnd = after
      }
    }
    if (!call) continue
    out += src.slice(last, lt)
    calls.push(call)
    last = consumedEnd
    openRe.lastIndex = last
  }
  if (last === 0) return src
  return out + src.slice(last)
}

/**
 * 工具名白名单：只保留本轮 tools 声明里存在的名字。
 *
 * 桥接层是唯一把「模型文本」变成「可执行调用」的地方，因此也是防幻觉的最后一道——
 * 模型可能输出客户端从没声明过的工具名（上下文里残留的旧工具、拼错、别人的工具、
 * 或历史泄漏文本被模仿）。这类调用交回客户端只会变成一个它无法执行的 tool_call，
 * 对 Agent 宿主是明确的错误状态；丢掉则退化为普通文本，宿主能自行决定重问。
 *
 * tools 未传 / 为空时不过滤（清洗历史等场景拿不到本轮工具表）。
 */
function filterKnownToolNames(calls, tools) {
  if (!calls.length) return calls
  if (!Array.isArray(tools) || tools.length === 0) return calls
  const names = new Set()
  for (const t of tools) {
    const d = toolDef(t)
    if (d) names.add(d.name)
  }
  if (names.size === 0) return calls
  return calls.filter((c) => names.has(c.name))
}

/**
 * 从模型正文解析 <tool_call> 块（兼容未闭合块 / DeepSeek 原生 DSML 标记）。
 * 返回 { calls: [{name, arguments}], rest }——rest 是去掉块后的正文。
 * tools 可选：既用于 DSML 参数值按 schema 做类型还原，也用于工具名白名单过滤、
 * 以及出口处拆 {arguments: ...} 壳时判断同名键是不是工具真实声明的参数。
 */
export function parseBridgedToolCalls(text, tools) {
  const src = typeof text === "string" ? text : ""
  if (!src) return { calls: [], rest: src }
  const calls = []
  const orphanParams = []
  let rest = extractToolBlocks(src, calls, tools)
  // 模型以 <tool_call>{...} 开头却没用 </tool_call> 收尾（实测是换成了 DSML 闭尾或混合 DSML parameter）
  rest = extractUnclosedToolCalls(rest, calls, tools)
  if ((rest.includes("｜") || rest.includes("<|")) && rest.includes("<")) {
    const dsml = parseDsmlInvokes(rest, tools)
    calls.push(...dsml.calls)
    orphanParams.push(...(dsml.orphanParams ?? []))
    rest = dsml.rest
  }
  // 孤立闭合标签（未配对的 </tool_call> 及小写变体）从正文剥掉
  rest = stripOrphanCloseTags(rest)
  // 孤立的 DSML parameter 块：归属合并放到这里统一做（issue #35 审查）。
  // 只在恰好一个可归属调用时合并，避免归错对象；此前只在 parseDsmlInvokes 内部对
  // 它自己解析出的 calls 合并，会漏掉属性式 / JSON 等其它路径已解析出的唯一调用
  // （实拍：<tool invoke name="Bash"> + DSML parameter 块 → 参数被剥掉却没并进 call）。
  let known = filterKnownToolNames(calls, tools)
  if (calls.length === 1 && known.length === 1 && orphanParams.length > 0) {
    const target = known[0]
    const types = schemaTypeMap(tools)
    let merged = null
    for (const [paramName, attrs, value] of orphanParams) {
      if ((merged ?? target.arguments)[paramName] !== undefined) continue
      if (!merged) merged = { ...target.arguments }
      merged[paramName] = coerceDsmlValue(value, attrs, types.get(target.name)?.get(paramName) || "")
    }
    if (merged) known = [{ ...target, arguments: merged }, ...known.slice(1)]
  }
  // 出口统一拆壳（issue #35）：JSON / 属性式 / DSML / classic / hybrid 全部路径都过这里。
  // 出口是唯一能同时看到 calls 与 tools schema 的位置：schema 里真实声明了同名参数
  // （如用户工具自己有名为 arguments 的参数）的不拆，其余壳键循环拆到真参数对象。
  const paramNames = schemaParamNames(tools)
  const outCalls = known.map((c) => {
    const params = paramNames.get(c.name)
    // properties 为空 / 缺失视同无 schema（保守：只按原口径拆单键 arguments）
    const schemaHasParam = params && params.size > 0 ? (k) => params.has(k) : null
    const args = unwrapArgumentsShell(c.arguments, schemaHasParam)
    return args === c.arguments ? c : { ...c, arguments: args }
  })
  // 没剥掉任何东西（rest === src）时原样返回正文：不做 trim / 空行压缩，
  // 否则 dropCalls 会把「没有工具块的普通文本」也改写一遍（无端 changed）。
  // ⚠ 确实剥掉了块时下面仍会 trim / 压空行：流式「中途块」路径的正文是分片直通的，
  //   无法事后归一，同一回答两种形态下块周围的空白可能略有差异（语义无影响，已知差异，不统一）。
  if (rest === src) return { calls: outCalls, rest: src }
  return { calls: outCalls, rest: rest.replace(/\n{3,}/g, "\n\n").trim() }
}

/**
 * 清洗 assistant 历史正文里泄漏的 DSML 标记（层 2：阻断模仿）。
 *
 * 历史里一旦出现模型吐出的 DSML 原文，下一轮它会照着学（2027-01-01 实拍：上一轮
 * 正文引用了泄漏标记，这一轮直接以 DSML 开头输出）。只处理含 DSML 标记的文本：
 * 解析出的调用直接丢弃（泄漏的调用没被执行过，留着只会诱导续写），其余标记剥掉；
 * 不含 DSML 的文本原样返回，避免误伤正常讨论 <tool_call> 协议的正文。
 */
export function sanitizeLeakedHistoryText(text, tools) {
  if (typeof text !== "string" || !text) return text
  if (!text.includes("｜")) return text
  if (!DSML_ONE_RE.test(text)) return text
  return parseBridgedToolCalls(text, tools).rest
}

/** 清洗一条消息的 content（string 或 text block 数组）；未改动则原样返回同一引用 */
function sanitizeMessageContent(content, tools) {
  if (typeof content === "string") return sanitizeLeakedHistoryText(content, tools)
  if (!Array.isArray(content)) return content
  let changed = false
  const out = content.map((b) => {
    if (!b || typeof b.text !== "string") return b
    const s = sanitizeLeakedHistoryText(b.text, tools)
    if (s === b.text) return b
    changed = true
    return { ...b, text: s }
  })
  return changed ? out : content
}

/** 就地清洗 messages 里 assistant 正文泄漏的 DSML 标记（无 tools 的请求也要清：泄漏文本不能留在历史里） */
export function sanitizeLeakedHistory(messages, tools) {
  let changed = 0
  for (const m of messages ?? []) {
    if (!m || typeof m !== "object" || m.role !== "assistant") continue
    const content = sanitizeMessageContent(m.content, tools)
    if (content !== m.content) {
      m.content = content
      changed += 1
    }
  }
  return changed
}

/**
 * 把非流式 chat.completion JSON 里的 <tool_call> 块还原成标准 tool_calls（就地改）。
 *
 * opts.dropCalls：客户端本轮禁止调工具（tool_choice:"none"）。此时仍要把块从正文里
 * **剥掉**（协议文本泄漏进历史会被模型模仿），但**不生成任何 tool_calls**、finish_reason
 * 保持原样——不能把客户端的「不许调」改写成「调了」。
 *
 * @returns {{ calls:number, changed:boolean }} calls = 还原出的调用数（dropCalls 时恒为 0）；
 *   changed = 这份 JSON 有没有被就地改动（调用被还原、或泄漏标记被剥掉）
 */
export function applyBridgeCalls(json, opts = {}) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return { calls: 0, changed: false }
  let count = 0
  let changed = false
  for (const choice of json.choices) {
    const msg = choice?.message
    if (!msg || typeof msg !== "object" || typeof msg.content !== "string") continue
    // 传 tools：误解析出的未知工具名要被白名单挡掉（见 filterKnownToolNames）
    const { calls, rest } = parseBridgedToolCalls(msg.content, opts.tools)
    if (!calls.length) {
      // 没有可还原的调用，但块 / 标记被剥掉了（白名单滤掉的未知工具名、dropCalls 场景）：
      // 协议原文不能透给客户端，也不能进历史被模仿。流式路径同样会吞掉块，这里保持一致。
      if (rest !== msg.content) {
        msg.content = rest || null
        changed = true
      }
      continue
    }
    if (opts.dropCalls) {
      msg.content = rest || null
      changed = true
      continue
    }
    msg.tool_calls = calls.map((c, index) => ({
      id: `call_${String(index + 1).padStart(24, "0")}`,
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
    }))
    msg.content = rest || null
    choice.finish_reason = "tool_calls"
    count += calls.length
    changed = true
  }
  return { calls: count, changed }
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
/** 开标签最长扣留长度：属性式开标签可能带整段 JSON 参数，超过就判定不是开标签 */
const TOOL_OPEN_TAG_MAX = 64 * 1024

/**
 * 在嗅探窗口里找第一个 <tool_call …>（含抖动变体）开标签（引号 / 括号感知，与 scanToolOpenTag 同口径）。
 * @returns {{ idx:number, end:number, openLen:number, attrStyle:boolean } | { pending:number } | null}
 */
function findToolCallOpen(window) {
  const re = new RegExp(TOOL_OPEN_HEAD_SRC, "g")
  let m
  while ((m = re.exec(window)) !== null) {
    const idx = m.index
    const tag = scanToolOpenTag(window, idx)
    if (tag) {
      const openLen = m[0].length + 1
      return { idx, end: tag.end, openLen, attrStyle: tag.end - idx + 1 > openLen }
    }
    // 还没扫到收尾 '>'：可能是跨片的开标签，扣留等下一片
    if (window.length - idx <= TOOL_OPEN_TAG_MAX) return { pending: idx }
  }
  return null
}
/** DSML 标记最长长度上限：超过就判定不是标记，避免正文里的 '<｜' 无限扣留 */
const DSML_MARK_MAX = 64
/** DSML invoke 开标签（<…｜… invoke name="X">） */
const DSML_INVOKE_OPEN_RE = /\binvoke\s+name\s*=/i
/** DSML 块闭合：</…｜… invoke> 或 </…｜… calls>（竖线与关键字间允许无空格） */
const DSML_BLOCK_CLOSE_RE = /<\/[^<>\n]*｜[^<>\n]*\s*(?:invoke|calls)\s*>/i
/**
 * 流中途 <tool_call> / DSML 块提取器（状态机，逐段喂数据）。
 *
 * 背景（2027-01-01 实测翻车）：协议要求模型把块放回复**最开头**，但模型偶尔
 * 先说一句话再调工具——开头判定（looksLikeToolCallStart）只看第一个字符，
 * 一旦判成普通文本就零缓冲直通，中途出现的块被当正文透给客户端，工具调用丢失。
 *
 * 2027-01-01 二次翻车：模型也会吐 DeepSeek 原生 DSML 标记（'<'…'｜'…'>' 形状的
 * invoke / parameter / calls 标记），同样要在这里吞掉还原；孤立的 DSML 标记直接剥掉。
 *
 * 用法：正文片段按顺序喂 push()，它返回本次应当**作为正文发出**的部分。
 * 块的内部内容被吞掉攒着；块完整后 take() 拿到解析结果；流尾 flush() 归还残料，
 * 并把未闭合块（如 <tool_call>{...} 缺闭合标签）里能解析的调用也还原出来。
 *
 * 嗅探代价：普通正文里的 "<" 最多被扣留到下一字符到达（≤11 字符窗口），
 * DSML 标记前缀最多扣留 DSML_MARK_MAX 字符，HTML / 比较符几乎无感。
 *
 * @returns {{
 *   push(piece: string): string,   // 喂正文片段 → 返回可直接下发的正文（块内容不在其中）
 *   inBlock(): boolean,            // 是否正在收集块内部
 *   pending(): number,             // 嗅探窗口里扣留的字符数
 *   count(): number,               // 已完整解析、待 take 的块数
 *   hasResult(): boolean,          // 有待取的解析结果
 *   take(): { calls: Array, rest: string }, // 取走全部块（rest 恒空串，正文已随 push 下发）
 *   flush(): string,               // 流尾：把残料（半个块 / 窗口余料）当正文归还，能解析的块还原成 calls
 * }}
 */
export function createMidTextExtractor(tools) {
  let window = "" // 嗅探窗口：攒着可能构成标记的字符
  let inside = false // 正在收集块内部（开标记已确认，还没见到闭合标记）
  let dsml = false // inside 时：当前块是 DSML invoke（整段交给 parseBridgedToolCalls）
  let classic = false // inside 时：经典原生格式（«» 载荷），闭标记是 <｜tool▁call▁end｜>
  let openTagRaw = OPEN_TAG // inside 时：实际匹配到的开标签原文（用于失败回吐保真）
  let openAttrStyle = false // inside 时：block 是否已包含属性式开标签本身
  let block = "" // 块内部攒的内容（DSML / 属性式块含开标记本身）
  /** 已出现在正文中的开标签名集合（小写），防止误剥配对的 XML 闭合标签 */
  const seenOpenTags = new Set()
  let openTagTail = ""
  /** @type {Array<{name:string, arguments:object}>} 已完整闭合的块，按出现顺序累积 */
  const results = []

  const recordSeenOpenTags = (text) => {
    if (!text) return
    const combined = openTagTail + text
    if (combined.includes("<")) {
      const re = /<([a-z][a-z0-9_-]*)(?=[\s>])/gi
      let m
      while ((m = re.exec(combined)) !== null) seenOpenTags.add(m[1].toLowerCase())
      const lt = combined.lastIndexOf("<")
      openTagTail = lt >= 0 && combined.indexOf(">", lt) < 0 && combined.length - lt <= 64
        ? combined.slice(lt)
        : ""
    } else {
      openTagTail = ""
    }
  }

  /** <tool_call> 闭合后的收尾：解析、累积、复位；解析不出时原样回吐不吞内容 */
  const closeToolBlock = (closeTagRaw) => {
    const raw = openAttrStyle ? `${block}${closeTagRaw}` : `${openTagRaw}${block}${closeTagRaw}`
    const parsed = parseBridgedToolCalls(raw, tools)
    block = ""
    inside = false
    dsml = false
    classic = false
    openTagRaw = OPEN_TAG
    openAttrStyle = false
    window = ""
    if (parsed.calls.length > 0) {
      results.push(...parsed.calls)
      return ""
    }
    recordSeenOpenTags(raw)
    return raw
  }

  /** DSML 块闭合后的收尾：解析、累积、复位；返回剥掉标记后的残余正文 */
  const closeDsmlBlock = () => {
    const parsed = parseBridgedToolCalls(block, tools)
    results.push(...parsed.calls)
    block = ""
    inside = false
    dsml = false
    classic = false
    openTagRaw = OPEN_TAG
    openAttrStyle = false
    window = ""
    return parsed.rest
  }

  const feed = (piece) => {
    // 块内部：全部吞掉，见到闭合标记就解析
    if (inside) {
      block += piece
      if (classic) {
        const close = block.search(/<｜tool▁call▁end｜>/)
        if (close >= 0) {
          const match = block.match(/<｜tool▁call▁end｜>/)[0]
          const after = block.slice(close + match.length)
          block = block.slice(0, close + match.length)
          return closeDsmlBlock() + feed(after)
        }
        return ""
      }
      if (dsml) {
        const close = block.search(DSML_BLOCK_CLOSE_RE)
        if (close >= 0) {
          const match = block.match(DSML_BLOCK_CLOSE_RE)[0]
          const after = block.slice(close + match.length)
          block = block.slice(0, close + match.length)
          return closeDsmlBlock() + feed(after)
        }
        return ""
      }
      const close = findToolCloseTag(block, 0, { allowDesyncFallback: false })
      if (close) {
        const closeTagRaw = block.slice(close.index, close.index + close.length)
        const after = block.slice(close.index + close.length)
        block = block.slice(0, close.index)
        // 闭合标签后面的余料继续走正常路径（可能是新的块开头）
        return closeToolBlock(closeTagRaw) + feed(after)
      }
      return ""
    }

    window += piece
    let out = ""
    for (;;) {
      const toolOpen = findToolCallOpen(window)
      const openTool = toolOpen ? (toolOpen.pending ?? toolOpen.idx) : -1
      const openDsml = window.search(DSML_ONE_RE)
      let kind = ""
      let idx = -1
      if (openTool >= 0 && (openDsml < 0 || openTool <= openDsml)) {
        kind = "tool"
        idx = openTool
      } else if (openDsml >= 0) {
        kind = "dsml"
        idx = openDsml
      }

      // 窗口里出现完整 <tool_call> 开标签：进入块收集
      if (kind === "tool") {
        if (toolOpen.pending !== undefined) {
          // 开标签跨片：扣留等下一片
          const prefix = window.slice(0, idx)
          recordSeenOpenTags(prefix)
          out += prefix
          window = window.slice(idx)
          return out
        }
        const prefix = window.slice(0, idx)
        recordSeenOpenTags(prefix)
        out += prefix
        inside = true
        dsml = false
        openAttrStyle = toolOpen.attrStyle
        openTagRaw = window.slice(idx, idx + toolOpen.openLen)
        // 属性式开标签（<tool_call name="X" …>）：整个开标签收进块，
        // closeToolBlock 原样交给 parseBridgedToolCalls 解析属性；标准式才跳过开标签
        block = openAttrStyle ? window.slice(idx) : window.slice(idx + toolOpen.openLen)
        window = ""
        // 块可能在本片段内就闭合了
        const close = findToolCloseTag(block, 0, { allowDesyncFallback: false })
        if (close) {
          const closeTagRaw = block.slice(close.index, close.index + close.length)
          const after = block.slice(close.index + close.length)
          block = block.slice(0, close.index)
          return out + closeToolBlock(closeTagRaw) + feed(after)
        }
        return out
      }

      // 经典原生格式的开 / 闭标记（<｜tool▁call▁begin｜> / <｜tool▁call▁end｜>）
      const openClassic = window.search(/<｜tool▁call▁begin｜>/)
      if (openClassic >= 0) {
        const prefix = window.slice(0, openClassic)
        recordSeenOpenTags(prefix)
        out += prefix
        inside = true
        dsml = false
        classic = true
        block = window.slice(openClassic)
        window = ""
        const close = block.search(/<｜tool▁call▁end｜>/)
        if (close >= 0) {
          const match = block.match(/<｜tool▁call▁end｜>/)[0]
          const after = block.slice(close + match.length)
          block = block.slice(0, close + match.length)
          return out + closeDsmlBlock() + feed(after)
        }
        return out
      }
      const closeClassic = window.search(/<｜tool▁calls▁end｜>/)
      if (closeClassic >= 0 && !inside) {
        // 孤立的 calls▁end / calls▁begin：吞掉
        const prefix = window.slice(0, closeClassic)
        recordSeenOpenTags(prefix)
        out += prefix
        window = window.slice(closeClassic + "<｜tool▁calls▁end｜>".length)
        continue
      }

      // 窗口里出现完整 DSML 标记
      if (kind === "dsml") {
        const mark = window.slice(idx).match(DSML_ONE_RE)[0]
        const prefix = window.slice(0, idx)
        recordSeenOpenTags(prefix)
        out += prefix
        const afterMark = window.slice(idx + mark.length)
        if (DSML_INVOKE_OPEN_RE.test(mark)) {
          // 进入块收集：同一片段里开标记之后的字符也必须并进 block。
          // 此前只把 mark 放进 block、余下留在 window 里；inside 期间 window 不再被消费，
          // closeDsmlBlock 又清空 window —— 分片边界落在开标签后时 parameter 整段丢失
          // （实测同一条 DSML 块约 3/4 的分片步长会得到 arguments: {}）。
          window = ""
          inside = true
          dsml = true
          block = mark + afterMark
          // 极少数情况：开、闭标记在同一片段内
          const close = block.search(DSML_BLOCK_CLOSE_RE)
          if (close >= 0) {
            const match = block.match(DSML_BLOCK_CLOSE_RE)[0]
            const after = block.slice(close + match.length)
            block = block.slice(0, close + match.length)
            return out + closeDsmlBlock() + feed(after)
          }
          return out
        }
        // 孤立 DSML 标记（calls begin/end、parameter 闭合残片、sep 等）：吞掉，继续找
        window = afterMark
        continue
      }

      // 孤立闭合标签（</tool_call> 及未配对的 </task_call> / </task_progress> / </call_call> 等）：
      // 若前文曾出现同名开标签（如 <task_progress>50%</task_progress>），视为配对 XML 原样保留
      const orphanMatch = ORPHAN_CLOSE_ONE_RE.exec(window)
      if (orphanMatch) {
        const prefix = window.slice(0, orphanMatch.index)
        recordSeenOpenTags(prefix)
        out += prefix
        const tagName = orphanMatch[1].toLowerCase()
        if (tagName !== "tool_call" && seenOpenTags.has(tagName)) {
          out += orphanMatch[0]
        }
        window = window.slice(orphanMatch.index + orphanMatch[0].length)
        continue
      }

      // 没出现完整开标记：窗口只保留「可能是标记前缀」的尾巴，其余都是确认的正文。
      // ⚠ 从尾巴里**最后一个 '<'** 开始才可能构成标记（2027-01-01 修复：此前
      //   '完：<to' 被整段放行，'<to' 丢了，块永远匹配不上，中途块全漏）。
      const lt = window.lastIndexOf("<")
      if (lt >= 0) {
        const tail = window.slice(lt)
        // '<tool_call' / '<tool_oll_call' 开头还没扫到收尾 '>'：
        // 可能是跨片开标签或属性式开标签，继续扣留；扫完整了上面 findToolCallOpen 已匹配
        const isToolPrefix =
          (tail.length <= 24 && TOOL_OPEN_PREFIX_RE.test(tail))
          || (TOOL_OPEN_AT_START_RE.test(tail) && tail.length <= TOOL_OPEN_TAG_MAX)
        // DSML 标记前缀与闭合标签前缀（含空格变体如 `</tool calls>` / `</ ｜｜DSML`）
        const isDsmlPrefix = tail.length <= DSML_MARK_MAX
          && (/^<\/?\s*(?:｜[^<>\n]*)?$/.test(tail) || /^<\/[A-Za-z_-]*(?:\s+[A-Za-z_-]*)?\s*$/.test(tail))
        if (isToolPrefix || isDsmlPrefix) {
          const prefix = window.slice(0, lt)
          recordSeenOpenTags(prefix)
          out += prefix
          window = tail
          return out
        }
        // '<' 之后不构成任何标记前缀：连同之前的都放行
      }
      recordSeenOpenTags(window)
      out += window
      window = ""
      return out
    }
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
      let leftover = ""
      if (inside && classic) {
        // 经典格式块没收完：能解析就还原，解析不了剥掉标记当正文
        const parsed = parseBridgedToolCalls(block, tools)
        results.push(...parsed.calls)
        leftover = parsed.rest
      } else if (inside && dsml) {
        // DSML 块没收完（没见到闭合标记）：整段尝试解析，解析不了就剥掉标记当正文
        const parsed = parseBridgedToolCalls(block, tools)
        results.push(...parsed.calls)
        leftover = parsed.rest
      } else if (inside) {
        // <tool_call> 块没收完：可能是孤儿块（<tool_call>{...} 缺闭合标签）——尝试解析
        // 保留实际开标签文本（openTagRaw），解析失败时原样回吐不篡改标签名
        const raw = openAttrStyle ? block : `${openTagRaw}${block}`
        const parsed = parseBridgedToolCalls(raw, tools)
        if (parsed.calls.length > 0) {
          results.push(...parsed.calls)
          leftover = parsed.rest
        } else {
          leftover = raw
        }
      }
      leftover += window
      inside = false
      dsml = false
      classic = false
      openTagRaw = OPEN_TAG
      openAttrStyle = false
      block = ""
      window = ""
      return leftover
    },
  }
}