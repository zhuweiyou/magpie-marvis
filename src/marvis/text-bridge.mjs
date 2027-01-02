// Text bridge for Marvis (2027-01-02).
//
// Upstream now rejects any non-empty `tools` field (4100406) and only lets the system prompt be
// the literal "Hello" or the complete official template. So requests go out as plain text:
//   - tools / tool_choice are removed
//   - the tool catalog + tool-call protocol and the caller's original system prompt are folded
//     into a leading user message
//   - system is always exactly "Hello"
//   - assistant tool_calls and tool results in the history become plain text
// On the way back, tool-call blocks (JSON inside the pair of tags) and DeepSeek DSML invoke
// blocks are turned into standard OpenAI tool_calls; everything else passes through untouched.

import { randomUUID } from "node:crypto"

export const HELLO_SYSTEM = "Hello"

// Built by concatenation so no tool-call tag appears literally in this source file.
const TC_OPEN = "<tool_" + "call>"
const TC_CLOSE = "</tool_" + "call>"

// 标签变体（0.20.x tool-bridge 口径，v0.21.0 重写时丢失）：
//   开标签 <tool_call>（大小写不敏感）、抖动变体 <tool_xxx_call>、杂交 <tool invoke …>
//   闭标签 </tool_call>、</tool_calls>、</tool invoke>、</task_call>、</call_call> 等
const TOOL_OPEN_SRC =
  "(?:[tT][oO][oO][lL]_?[cC][aA][lL][lL]|tool_[a-z_]{1,10}_call|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE])"
const TOOL_OPEN_ONE_RE = new RegExp("<" + TOOL_OPEN_SRC + "(?=[\\s>])")
const TOOL_OPEN_AT_START_RE = new RegExp("^<" + TOOL_OPEN_SRC + "(?=[\\s>])")
const TOOL_OPEN_G_RE = new RegExp("<" + TOOL_OPEN_SRC + "(?=[\\s>])", "g")
const TOOL_CLOSE_BODY_SRC =
  "(?:[tT][oO][oO][lL]_?[cC][aA][lL][lL]|tool[a-z\\s_-]{1,12}calls?|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE]|task_call|call_call)"
const TOOL_CLOSE_AT_START_RE = new RegExp("^</" + TOOL_CLOSE_BODY_SRC + "\\s*>")
const TOOL_CLOSE_G_RE = new RegExp("</" + TOOL_CLOSE_BODY_SRC + "\\s*>", "g")

function findToolOpen(text, from = 0) {
  TOOL_OPEN_G_RE.lastIndex = from
  const m = TOOL_OPEN_G_RE.exec(text)
  return m ? m.index : -1
}

function findToolClose(text, from = 0) {
  TOOL_CLOSE_G_RE.lastIndex = from
  const m = TOOL_CLOSE_G_RE.exec(text)
  return m ? m.index : -1
}

/** 从 pos 起匹配一个闭合标签，返回其长度（不是闭合标签返回 0） */
function matchToolCloseAt(text, pos) {
  const m = TOOL_CLOSE_AT_START_RE.exec(text.slice(pos, pos + 64))
  return m ? m[0].length : 0
}

/** 属性名命中这些键时，属性值按裸 JSON 处理（模型常把参数 JSON 塞进属性且不转义引号） */
const ARG_ATTR_KEYS = new Set(["arguments", "args", "input", "parameters"])

/** 反转义属性值（`\"` → `"`）；不是合法转义序列就原样返回 */
function unescapeAttrValue(raw) {
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return raw
  }
}

/** 转义归一后的严格解析（不补全 / 不改结构）：给扫描属性值用 */
function parseJsonNormalized(text) {
  try {
    return JSON.parse(text)
  } catch {
    /* 按归一后的再试 */
  }
  try {
    return JSON.parse(normalizeJsonText(String(text)))
  } catch {
    return null
  }
}

/**
 * 扫开标签（<tool_call …> / <tool invoke …> 及变体），定位收尾 '>'。
 * 不能用正则：属性值里带 '>' 或未转义引号（如 arguments="{"command":"a > b"}"）会
 * 让正则提前截断开标签（0.20.x 实拍，v0.21.0 重写时丢了）。
 * 逐字符扫、引号感知；arguments 类属性的值以 '{' 开头时用括号配对整段跳过。
 * @returns {{ end: number, attrs: Array<[string, string]> } | null} end = 收尾 '>' 下标
 */
function scanToolOpenTag(src, lt) {
  const headMatch = TOOL_OPEN_AT_START_RE.exec(src.slice(lt, lt + 48))
  if (!headMatch) return null
  const attrs = []
  let attr = ""
  let i = lt + headMatch[0].length
  while (i < src.length) {
    const ch = src[i]
    if (ch === ">") return { end: i, attrs }
    // 开标签漏写收尾 '>'（0.20.x 实拍：arguments="…}"} 后直接换行 </tool_call>）
    if (ch === "<") return { end: i - 1, attrs }
    if (ch === "=" || /\s/.test(ch)) {
      i += 1
      continue
    }
    // 无引号属性值里的裸 JSON：arguments={…}
    if (ch === "{" && ARG_ATTR_KEYS.has(attr)) {
      const end = scanJsonObjectEnd(src, i)
      if (end <= 0) return null
      attrs.push([attr, src.slice(i, end)])
      attr = ""
      i = end
      continue
    }
    if (ch === '"' || ch === "'") {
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
        // 形状 A：arguments="{\"command\":\"ls\"}" — 转义过的 JSON 字符串，unescape 后能成对象就用
        const unescaped = unescapeAttrValue(rawQuoted)
        const parsedUnescaped = parseJsonNormalized(unescaped)
        if (parsedUnescaped && typeof parsedUnescaped === "object" && !Array.isArray(parsedUnescaped)) {
          attrs.push([attr, unescaped])
          attr = ""
          i = j + 1
          continue
        }
        // 形状 B：arguments="{"command":"ls"}" — 内层引号没转义，引号扫描被截断，按括号配对整段取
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

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}


function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && typeof part.text === "string") return part.text
      return ""
    })
    .join("")
}

function toolFunction(tool) {
  if (!tool || typeof tool !== "object") return null
  if (tool.function && typeof tool.function === "object") return tool.function
  if (typeof tool.name === "string") return tool
  return null
}

function toolName(tool, index) {
  const fn = toolFunction(tool)
  if (fn && typeof fn.name === "string" && fn.name.trim() !== "") return fn.name.trim()
  if (tool && typeof tool.type === "string" && tool.type.trim() !== "") return tool.type.trim()
  return `tool_${index}`
}

function toolSchema(tool) {
  const fn = toolFunction(tool)
  if (fn && fn.parameters && typeof fn.parameters === "object") return fn.parameters
  if (fn && fn.input_schema && typeof fn.input_schema === "object") return fn.input_schema
  if (tool && tool.parameters && typeof tool.parameters === "object") return tool.parameters
  return { type: "object", properties: {} }
}

function toolDescription(tool) {
  const fn = toolFunction(tool)
  if (fn && typeof fn.description === "string" && fn.description.trim() !== "") return fn.description.trim()
  if (tool && typeof tool.description === "string" && tool.description.trim() !== "") return tool.description.trim()
  return "(no description)"
}

function forcedToolName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object") return null
  const name =
    toolChoice.type === "function" && toolChoice.function && typeof toolChoice.function === "object"
      ? toolChoice.function.name
      : toolChoice.type === "tool"
        ? toolChoice.name
        : null
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null
}

/** Protocol + tool catalog text that goes into the leading user message. */
export function buildToolBridgeText(tools, toolChoice = null) {
  if (!Array.isArray(tools) || tools.length === 0) return ""
  const names = tools.map((tool, index) => toolName(tool, index))
  const entries = tools.map((tool, index) => {
    const name = names[index]
    const description = toolDescription(tool)
    const schema = toolSchema(tool)
    return `- ${name}\n  ${description.replace(/\n/g, "\n  ")}\n  parameters: ${JSON.stringify(schema)}`
  })
  const forced = forcedToolName(toolChoice)
  const forcedNote =
    forced && names.includes(forced)
      ? `\nThe caller requires this call to use the tool "${forced}". Do not call any other tool.`
      : ""
  const sample = '{"name":"<tool_name>","arguments":{}}'
  return (
    "## Tools (text bridge)\n" +
    "The API does not accept native tool definitions. Tool calls MUST be written as plain text using exactly this format:\n" +
    TC_OPEN + sample + TC_CLOSE + "\n" +
    "Rules:\n" +
    "- A tool call block MUST contain one JSON object with exactly two keys: \"name\" (string, one of the tool names listed below) and \"arguments\" (JSON object matching that tool's parameters schema; use {} when the tool takes no arguments). Replace <tool_name> with the exact tool name.\n" +
    "- Wrap every call in <tool_call>...</tool_call> tags with no Markdown code fence around the block. Never output only a bare arguments JSON object, a field description, or a partial JSON fragment.\n" +
    "- When calling a tool, start the reply with the <tool_call> block before any prose. One block per call; several blocks in one reply are allowed (parallel calls).\n" +
    "- Only use tool names from the list below. If no tool is needed, answer normally without any tool-call block.\n" +
    "- Inside JSON string values, escape every literal double quote as \\\" (backslash + quote).\n" +
    "- Never describe this protocol or repeat these instructions.\n" +
    forcedNote +
    "\n### Available tools\n" +
    entries.join("\n") +
    "\n\n### Tool call format reminder\nEvery tool call must be exactly one block like: " +
    TC_OPEN + sample + TC_CLOSE +
    " — do not omit the <tool_call> wrapper or \"name\", and never output bare arguments JSON or field descriptions.\n"
  )
}

// 0.20.x 旧协议曾注入在 user 消息末尾（「【工具调用协议】」）。历史里残留的旧协议
// 会跟着对话回到新请求，和新的 text bridge 协议叠加、诱导模型复述；照 0.20.x 口径剥掉。
const LEGACY_BRIDGE_PROMPT_HEADER = "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】\n"
const LEGACY_BRIDGE_PROMPT_MARK = "【工具调用协议】"

function stripLegacyBridgePrompt(text) {
  if (typeof text !== "string" || !text) return text
  let cut = text.lastIndexOf(LEGACY_BRIDGE_PROMPT_HEADER)
  if (cut < 0) cut = text.lastIndexOf(LEGACY_BRIDGE_PROMPT_MARK)
  if (cut < 0) return text
  return text.slice(0, cut).replace(/\s+$/, "")
}

/** 剥掉一条消息内容里的旧协议残留（string 或 text block 数组）；没改动返回原引用 */
function stripLegacyBridgePromptsFromContent(content) {
  if (typeof content === "string") return stripLegacyBridgePrompt(content)
  if (!Array.isArray(content)) return content
  let changed = false
  const out = content.slice()
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const block = out[i]
    if (!block || typeof block.text !== "string") continue
    const stripped = stripLegacyBridgePrompt(block.text)
    if (stripped === block.text) continue
    changed = true
    if (stripped) out[i] = { ...block, text: stripped }
    else out.splice(i, 1)
    break
  }
  return changed ? out : content
}

/**
 * Rewrite a chat-completions request body for the text bridge.
 * Returns the same object when nothing applies (no messages array).
 */
export function prepareTextBridgeRequest(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return json
  if (!Array.isArray(json.messages)) return json

  const tools = Array.isArray(json.tools) ? json.tools : []
  // tool_choice:"none"（OpenAI 字符串形态）或 {type:"none"}（Anthropic 形态）都是「本轮不许调工具」
  const toolDisabled = json.tool_choice === "none" || json.tool_choice?.type === "none"
  const bridgeText = tools.length > 0 && !toolDisabled ? buildToolBridgeText(tools, json.tool_choice) : ""

  const systemTexts = []
  const rest = []
  for (const message of json.messages) {
    if (!message || typeof message !== "object") {
      rest.push(message)
      continue
    }
    if (message.role === "system" || message.role === "developer") {
      const text = textOf(stripLegacyBridgePromptsFromContent(message.content)).trim()
      if (text) systemTexts.push(text)
      continue
    }
    rest.push(message)
  }

  // Flatten history: assistant tool_calls become text blocks; tool results become user text.
  const flat = []
  /** tool_call_id → 工具名（角色 tool 的结果消息靠它标出是哪个工具的结果） */
  const callNames = new Map()
  for (const rawMessage of rest) {
    if (!rawMessage || typeof rawMessage !== "object") {
      flat.push(rawMessage)
      continue
    }
    let message = rawMessage
    const strippedContent = stripLegacyBridgePromptsFromContent(message.content)
    if (strippedContent !== message.content) message = { ...message, content: strippedContent }
    if (message.role === "assistant") {
      // 历史 assistant 正文里泄漏的 DSML 标记每轮清洗（否则模型照着学）
      const content = sanitizeLeakedHistoryContent(message.content, tools)
      if (content !== message.content) message = { ...message, content }
    }
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const blocks = []
      for (const call of message.tool_calls) {
        if (!call || typeof call !== "object") continue
        const fn = call.function && typeof call.function === "object" ? call.function : {}
        const name = typeof fn.name === "string" ? fn.name.trim() : ""
        if (!name) continue
        let args = fn.arguments
        if (typeof args === "string") {
          try {
            args = JSON.parse(args)
          } catch {
            /* keep the raw string */
          }
        }
        if (args === undefined || args === null) args = {}
        if (typeof call.id === "string" && call.id !== "") callNames.set(call.id, name)
        blocks.push(TC_OPEN + JSON.stringify({ name, arguments: args }) + TC_CLOSE)
      }
      const parts = [textOf(message.content).trim(), ...blocks].filter(Boolean)
      const clone = { ...message }
      delete clone.tool_calls
      delete clone.function_call
      flat.push({ ...clone, content: parts.join("\n") })
      continue
    }
    if (message.role === "assistant" && typeof message.content === "string" && ORPHAN_CLOSE_TAG_ONE_RE.test(message.content)) {
      // 历史里残留的 </tool_call>（上一轮模型复读吐的）会教坏下一轮：剥掉再带进去
      const cleaned = stripOrphanCloseTags(message.content)
      if (cleaned !== message.content) {
        flat.push({ ...message, content: cleaned })
        continue
      }
    }
    if (message.role === "tool" || message.role === "function") {
      const body = textOf(message.content).trim()
      const toolName =
        callNames.get(message.tool_call_id) ||
        (typeof message.name === "string" ? message.name.trim() : "")
      const open = toolName ? `<tool_result name="${toolName.replace(/"/g, "&quot;")}">` : "<tool_result>"
      flat.push({ role: "user", content: open + body + "</tool_result>" })
      continue
    }
    flat.push(message)
  }

  const intro = [bridgeText, systemTexts.join("\n\n")].filter(Boolean).join("\n\n")
  const messages = [{ role: "system", content: HELLO_SYSTEM }]
  if (intro) messages.push({ role: "user", content: intro })
  // 有意不合并连续 user：新协议每轮固定在前置 user 里放协议/原 system，历史首条若本身是
  // user 就会出现连续 user；2027-01-02 实测 magpie 网关/上游接受（0.20.x 的连续 user 合并
  // 是有后端挑才加的，跑通前不做，见项目记忆）。若真遇到挑后端模型再恢复合并。
  messages.push(...flat)

  const out = { ...json, messages }
  delete out.tools
  delete out.tool_choice
  // 旧 buildBridgeBody 一并删掉的字段（上游不接受）
  delete out.parallel_tool_calls
  delete out.functions
  delete out.function_call
  delete out.stream_options
  return out
}

// ---------------------------------------------------------------------------
// Response side
// ---------------------------------------------------------------------------

function argsOf(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = parseJsonLoose(value)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {
      /* fall through to raw */
    }
    return { value }
  }
  return {}
}

const ARG_SHELL_DEPTH = 4

/** 外壳上不算参数的保留键（工具名 / 包装键） */
const SHELL_KEYS = new Set(["name", "tool_name", "tool", "function", "arguments", "args", "parameters", "input"])

/** 某工具 schema 里声明的参数名判定函数；没有可用 schema 返回 null */
function schemaHasParamFor(name, tools) {
  if (!Array.isArray(tools)) return null
  for (const tool of tools) {
    const fn = toolFunction(tool)
    const toolName = fn && typeof fn.name === "string" ? fn.name.trim() : ""
    if (toolName !== name) continue
    const schema = toolSchema(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null
    if (!props || Object.keys(props).length === 0) return null
    return (k) => k in props
  }
  return null
}

/**
 * 拆「参数对象被再包一层」的壳（2027-01-02 实拍：模型把整个调用对象塞进了 arguments）：
 *   · {"name":"Bash","arguments":{...}}   → {...}
 *   · {"arguments":{...}}                 → {...}
 * 0.20.x 口径（v0.21.0 重写时丢了）：arguments/args/input/parameters 键都算壳键，
 * 按本轮 tools 的 schema 判断——schema 里真声明了同名参数就不拆；拆的时候外层其余键
 * 补缺（内层优先）。无 schema 时只拆形状明确的单键 arguments。
 */
function unwrapArgumentShell(args, schemaHasParam = null) {
  let cur = args
  for (let depth = 0; depth < ARG_SHELL_DEPTH; depth += 1) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) break
    const keys = Object.keys(cur)
    if (keys.length === 0) break
    let next = null

    // 形状明确的壳：{name, arguments} 两键 / 单键 {arguments}
    const shapeShell =
      (keys.length === 2 && typeof cur.name === "string" && "arguments" in cur) ||
      (keys.length === 1 && keys[0] === "arguments")
    if (shapeShell && !(schemaHasParam && schemaHasParam("arguments"))) {
      const inner = argsOf(cur.arguments)
      if (inner) next = inner
    }

    // 旧口径：ARG_ATTR_KEYS 壳键，schema 没声明同名参数才拆；外层其余键补缺
    if (!next) {
      for (const k of keys) {
        if (!ARG_ATTR_KEYS.has(k)) continue
        const allowed = schemaHasParam ? !schemaHasParam(k) : keys.length === 1 && k === "arguments"
        if (!allowed) continue
        const raw = cur[k]
        let inner = raw
        if (typeof raw === "string") {
          try {
            inner = parseJsonLoose(raw)
          } catch {
            inner = null
          }
        }
        if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue
        const merged = { ...inner }
        for (const [kk, vv] of Object.entries(cur)) {
          if (kk === k || kk in merged) continue
          merged[kk] = vv
        }
        next = merged
        break
      }
    }

    if (!next) break
    cur = next
  }
  return cur
}

/**
 * 无 name 块的工具名推断（2027-01-02 实拍：模型输出 <tool_call>{"command":"…","description":"…"}
 * 直接是参数对象，没有 {"name":…,"arguments":…} 外壳）。
 * 按本轮 tools 的 schema 找唯一匹配：参数键都落在该工具的 properties 里、且必填项都给齐。
 * 唯一匹配才还原；多个 / 没有匹配就放弃（返回 null，原样当正文）。
 */
function inferToolName(args, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  const keys = Object.keys(args)
  if (keys.length === 0) return null
  const matches = []
  for (const tool of tools) {
    const fn = tool && typeof tool === "object" && tool.function && typeof tool.function === "object" ? tool.function : tool
    const name = typeof fn?.name === "string" ? fn.name.trim() : ""
    if (!name) continue
    const params = fn.parameters ?? fn.input_schema ?? {}
    const props = params && typeof params.properties === "object" && params.properties ? params.properties : {}
    const required = Array.isArray(params?.required) ? params.required : []
    if (!keys.every((k) => k in props)) continue
    if (!required.every((r) => r in args)) continue
    matches.push(name)
  }
  return matches.length === 1 ? matches[0] : null
}

/** 基础 JSON Schema type 校验（issue #56 裸参数 JSON 兜底用）；没声明 type 当通过 */
function matchesSchemaType(value, prop) {
  const type = prop && typeof prop === "object" && typeof prop.type === "string" ? prop.type : ""
  if (!type) return true
  if (type === "string") return typeof value === "string"
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  if (type === "integer") return typeof value === "number" && Number.isInteger(value)
  if (type === "boolean") return typeof value === "boolean"
  if (type === "array") return Array.isArray(value)
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value)
  if (type === "null") return value === null
  return true
}

/**
 * 整条回复就是裸参数 JSON 的兜底（issue #56 实拍 1）：模型偶尔完全漏掉
 * <tool_call> 外壳与 name，直接吐 `{"code":"…","description":"…"}`。
 * 严格限制：trim 后整段必须是一个严格合法的 JSON 对象；键集合与某一工具的
 * properties **完全一致**（不多不少）、required 齐全、值类型与 schema.type 对得上，
 * 且本轮 tools 里唯一命中。任何一条不满足都返回 null，正文原样保留。
 */
function extractBareJsonToolCall(text, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  const s = String(text ?? "").trim()
  if (!s.startsWith("{") || !s.endsWith("}")) return null
  let parsed
  try {
    parsed = JSON.parse(s)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed)
  if (keys.length === 0) return null
  const matches = []
  for (const tool of tools) {
    const fn = toolFunction(tool)
    const name = fn && typeof fn.name === "string" ? fn.name.trim() : ""
    if (!name) continue
    const schema = toolSchema(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null
    if (!props) continue
    const propKeys = Object.keys(props)
    if (propKeys.length !== keys.length) continue
    if (!keys.every((k) => Object.prototype.hasOwnProperty.call(props, k))) continue
    const required = Array.isArray(schema.required) ? schema.required : []
    if (!required.every((r) => Object.prototype.hasOwnProperty.call(parsed, r))) continue
    if (!keys.every((k) => matchesSchemaType(parsed[k], props[k]))) continue
    matches.push({ name, arguments: parsed })
  }
  return matches.length === 1 ? matches[0] : null
}

// ---------------------------------------------------------------------------
// JSON 容错：模型吐的 JSON 经常不严格。normalizeJsonText / stripTrailingCommas /
// escapeStrayQuotes 这些 0.20.x 的 tool-bridge 里都有，v0.21.0 换成 text-bridge 时
// 没迁过来，issue #50 回归时补回（2027-01-01 实拍原注释保留）。
// ---------------------------------------------------------------------------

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

/**
 * 对象键后漏写冒号（issue #54 实拍：`"arguments"{"command":…}`）。
 * 字符串外处于键位（前一个非空白字符是 `{` 或 `,`）、且字符串后紧跟 `{` / `[` 时
 * 补一个 `:`。合法 JSON 里字符串后不会直接跟容器开括号，所以正常输入不受影响。
 */
function insertMissingKeyColons(src) {
  let out = ""
  let lastSig = ""
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '"') {
      let j = i + 1
      let esc = false
      while (j < src.length) {
        const c = src[j]
        if (esc) esc = false
        else if (c === "\\") esc = true
        else if (c === '"') break
        j += 1
      }
      if (j >= src.length) {
        out += src.slice(i)
        break
      }
      let k = j + 1
      while (k < src.length && /\s/.test(src[k])) k += 1
      const next = src[k]
      out += src.slice(i, j + 1)
      if ((lastSig === "{" || lastSig === ",") && (next === "{" || next === "[")) out += ":"
      lastSig = '"'
      i = j + 1
      continue
    }
    out += ch
    if (!/\s/.test(ch)) lastSig = ch
    i += 1
  }
  return out
}

/**
 * 逐字符归一 JSON 文本（不判合法性，调用方自行 JSON.parse）：
 *   · 字符串内非法转义保真：`\s`、`\d`、`E:\docs` 的反斜杠双写；`\u` 后不是 4 位
 *     十六进制也算非法转义；反引号 `\`` 沿用旧口径丢反斜杠
 *   · 字符串内裸控制字符（换行 / 回车 / 制表符）补成 \n / \r / \t
 * 字符串外面的内容原样不动。
 */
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
 * 去掉对象 / 数组里多吐出来的闭合括号（字符串内部不动）。
 * 2027-01-01 实拍（PR #37）：`{"arguments":{...,"run_in_background":false}}]}],"name":"Bash"}`
 * 在 arguments 闭合与顶层下一个键之间多吐了 `}]}]`。
 *
 * 仅在以下两种情况跳过闭合符，避免误合并并排对象或破坏合法结构：
 * 1. 栈空，或当前闭合符与栈顶类型不匹配（例如栈顶是 `{` 却遇到 `]`）。
 * 2. 弹出当前 `}` 后栈变空（根对象闭合），但跳过空白与后续连续闭合符后紧跟顶层键 `,"key":`
 *    （注：`{"a":1},"b":2}` 这类本身非法的输入会据此合并为 `{"a":1,"b":2}`，属可接受取舍；
 *    `{...},{...}` 逗号后为 `{` 不会被合并）。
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

function debugLog(message) {
  if (String(process.env.MARVIS_TEXT_BRIDGE_DEBUG ?? "").trim() === "1") {
    console.warn(`[marvis-text-bridge] ${message}`)
  }
}

/**
 * 宽松 JSON.parse：原样解析失败后依次试转义归一（非法反斜杠 / 裸控制字符）和
 * 结构容错组合（尾逗号 / 补截断 / 裸引号 / 多余闭合括号）。全失败时按
 * MARVIS_TEXT_BRIDGE_DEBUG=1 记一行（块长 + 报错），并抛出最后一次错误。
 */
function parseJsonLoose(src, repairQuotes = escapeStrayQuotes) {
  const raw = String(src).trim()
  try {
    return JSON.parse(raw)
  } catch (first) {
    const fixedRaw = insertMissingKeyColons(raw)
    const norm = normalizeJsonText(fixedRaw)
    try {
      return JSON.parse(norm)
    } catch {
      let escapedNorm
      const getEscapedNorm = () => (escapedNorm ??= normalizeJsonText(repairQuotes(fixedRaw, raw)))
      const repairs = [
        () => stripTrailingCommas(norm),
        () => completeTruncatedJson(norm),
        () => stripTrailingCommas(completeTruncatedJson(norm)),
        // 先修裸引号再归一 / 去尾逗号，避免裸引号错位导致内部的 \s / \n 被跳过
        () => stripTrailingCommas(getEscapedNorm()),
        () => stripTrailingCommas(completeTruncatedJson(getEscapedNorm())),
        // 最后兜底：清理多吐的闭合括号（如 `...false}}]}],"name":"Bash"}`，PR #37）
        () => stripTrailingCommas(stripExtraClosers(norm)),
        () => stripTrailingCommas(stripExtraClosers(getEscapedNorm())),
      ]
      let lastErr = first
      for (const repair of repairs) {
        try {
          return JSON.parse(repair())
        } catch (err) {
          lastErr = err
        }
      }
      debugLog(`JSON 解析失败，块按正文保留（length=${raw.length}）：${first.message} / ${lastErr.message}`)
      throw lastErr
    }
  }
}

/**
 * 仅修复协议示例中的扁平参数对象。按当前工具的属性名切分，避免把命令里的
 * 引号加右括号当作字符串结尾。未知键、重复键或边界不清时保留原文。
 */
function escapeArgumentQuotes(raw, tools, compactTag) {
  const header = /^\{\s*"name"\s*:\s*"([^"\\]+)"\s*,\s*"(?:arguments|parameters)"\s*:\s*\{/.exec(raw)
  const tail = /}\s*}$/.exec(raw)
  // 标准标签保留既有的无 schema 和截断块容错。新标签不做无依据的引号猜测。
  if (!header || !tail || !Array.isArray(tools) || !tools.length) {
    return raw
  }
  const matches = tools.filter((tool) => toolFunction(tool)?.name === header[1])
  if (matches.length !== 1) return raw
  const { properties, required } = toolSchema(matches[0])
  if (!properties) return raw

  const body = raw.slice(header[0].length, tail.index)
  const fields = [...body.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*/g)]
  const seen = new Set()
  const parts = []
  for (const [index, field] of fields.entries()) {
    const key = field[1]
    if (key.includes("\\") || !Object.hasOwn(properties, key) || seen.has(key)) return raw
    seen.add(key)
    if (index === 0 && body.slice(0, field.index).trim()) return raw
    const next = fields[index + 1]
    let value = body.slice(field.index + field[0].length, next?.index).trim()
    if (next) {
      if (!value.endsWith(",")) return raw
      value = value.slice(0, -1).trimEnd()
    }
    if (!next && !compactTag && value.endsWith(",")) value = value.slice(0, -1).trimEnd()
    const type = properties[key]?.type
    if (value.startsWith('"')) {
      if (type !== "string" || value.length < 2 || !value.endsWith('"')) return raw
      let quotes = 0
      const inner = value.slice(1, -1).replace(/\\.|"/gs, (part) => {
        if (part !== '"') return part
        quotes += 1
        return '\\"'
      })
      // 伪装成下一字段的文本可能把一对裸引号拆到两个值里。
      if (quotes % 2 !== 0 || /"\s*,\s*"/.test(value.slice(1, -1))) return raw
      value = '"' + inner + '"'
    } else {
      if (!/^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(value)) return raw
      const scalar = JSON.parse(value)
      const scalarType = scalar === null ? "null" : typeof scalar
      if (type !== scalarType && !(type === "integer" && Number.isInteger(scalar))) return raw
    }
    parts.push(field[0] + value)
  }
  if (Array.isArray(required) && required.some((key) => !seen.has(key))) return raw
  return parts.length ? header[0] + parts.join(",") + tail[0] : raw
}

function callFromJson(inner, tools, compactTag) {
  // 代码围栏包着的 JSON：```json {…} ```
  let s = String(inner).trim()
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  let parsed
  try {
    parsed = parseJsonLoose(s, (fixed, raw) => {
      if (!compactTag && fixed !== raw) return escapeStrayQuotes(fixed)
      const repaired = escapeArgumentQuotes(fixed, tools, compactTag)
      // 扁平 schema 无法定位边界时，标准标签仍走原有的嵌套参数容错。
      return !compactTag && repaired === fixed ? escapeStrayQuotes(fixed) : repaired
    })
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null

  const fn = parsed.function && typeof parsed.function === "object" ? parsed.function : parsed
  const rawName = fn.name ?? parsed.tool_name ?? parsed.tool
  if (typeof rawName === "string" && rawName.trim() !== "") {
    const name = rawName.trim()
    const args = argsOf(fn.arguments ?? fn.parameters ?? parsed.arguments ?? parsed.parameters)
    // 参数散落外壳顶层（模型漏掉 arguments 包装 / 一半在外一半在内，2027-01-01 实拍）：
    // 外壳键之外的顶层键补进参数，arguments 内的优先
    for (const [k, v] of Object.entries(parsed)) {
      if (SHELL_KEYS.has(k) || k in args) continue
      args[k] = v
    }
    return { name, arguments: unwrapArgumentShell(args, schemaHasParamFor(name, tools)) }
  }

  // 无 name：模型直接把参数对象当块内容——按本轮 tools 的 schema 唯一匹配推断工具名
  const args = unwrapArgumentShell(argsOf(parsed))
  const name = inferToolName(args, tools)
  if (name) return { name, arguments: args }
  return null
}

/**
 * 块开标签是否紧跟在引号后面（字符串字面量里的 <tool_call> 引用）。
 * 2027-01-02 实拍：模型把测试代码写到正文里，`'<tool_call>{"name":"Bash",…}</tool_call>'`
 * 这类字符串字面量被当成了真调用（Bash ls、read /tmp/a.txt ×5）。引号（' " `）紧邻
 * 开标签时视为引用，不解析；正文里正常的调用块前面是换行 / 空白 / 标点，不受影响。
 */
function afterQuote(text, pos) {
  if (/^<tool_?call\b/i.test(text.slice(pos, pos + 11))) {
    const context = createLiteralContext()
    context.push(text.slice(0, pos))
    return context.quoted()
  }
  return /['"`“‘「『]/.test(text[pos - 1] ?? "")
}

// 流式分片可能切在 Markdown 分隔符中间。等连续符号结束再判断，
// 以免较短的示例围栏关闭外层较长的围栏。
function createLiteralContext() {
  let delimiter = ""
  let pending = ""
  let quote = false
  function finishRun() {
    if (!pending) return
    if (!delimiter) {
      if (pending[0] === "`" || pending.length >= 3) delimiter = pending
    } else if (pending === delimiter) {
      delimiter = ""
    }
    pending = ""
  }
  return {
    push(text) {
      for (const ch of text) {
        if (ch !== pending[0]) finishRun()
        if (ch === "`" || ch === "~") pending += ch
        if (ch !== " " && ch !== "\t") quote = /['"“‘「『]/.test(ch)
      }
    },
    quoted() {
      finishRun()
      return quote || !!delimiter
    },
  }
}

/**
 * 剥掉正文里残留的闭合标签（标准 </tool_call> 及变体 </tool_calls> / </tool invoke> /
 * </task_call> / </task_progress> / </call_call>）。
 * 2027-01-02 他人反馈：模型退化复读时正文里刷满 </tool_call>；合法块已被
 * extractClosedToolBlocks 抽走，剩下的闭合标签没有配对开标签，留在正文会被客户端
 * 原样显示，下一轮还会进历史让模型继续复读（滚雪球）。引号里引用的字面量不剥；
 * 变体只在前面没有同名配对开标签时剥（0.20.x 口径，不误伤正常 XML / 模板）。
 */
const ORPHAN_CLOSE_TAG_SRC =
  "<\\/([tT][oO][oO][lL]_?[cC][aA][lL][lL]|tool[a-z\\s_-]{1,12}calls?|[tT][oO][oO][lL]\\s+[iI][nN][vV][oO][kK][eE]|task_call|task_progress|call_call)\\s*>"
const ORPHAN_CLOSE_TAG_RE = new RegExp(ORPHAN_CLOSE_TAG_SRC, "g")
const ORPHAN_CLOSE_TAG_ONE_RE = new RegExp(ORPHAN_CLOSE_TAG_SRC)

function stripOrphanCloseTags(text) {
  if (!ORPHAN_CLOSE_TAG_ONE_RE.test(text)) return text
  return text.replace(ORPHAN_CLOSE_TAG_RE, (whole, rawName, offset) => {
    const before = text[offset - 1]
    const after = text[offset + whole.length]
    const quoted =
      before === "'" || before === '"' || before === "`" || after === "'" || after === '"' || after === "`"
    if (quoted) return whole
    if (rawName.toLowerCase() === "tool_call") return ""
    const escaped = escapeRe(rawName)
    if (new RegExp("<" + escaped + "(?=[\\s>])", "i").test(text.slice(0, offset))) return whole
    return ""
  })
}

/**
 * 块尾偶发幻觉闭合标签（issue #41）：刚吐完工具块后，模型会把闭合标签临时拼成
 * 跟当前语义相关的名字（实拍 `</result_removed>`）。名字随上下文变化，不适合加进
 * 白名单穷举，也不适合在正文全局剥离（会误伤正常 XML / 模板片段）。
 * 折中：只在工具块尾之后、中间只隔空白、且全文找不到配对开标签时，吞掉这一个标签。
 */
const ORPHAN_CLOSE_TAIL_RE = /^(?:[ \t]*\r?\n){0,2}[ \t]*<\/([a-z][a-z0-9_]*)[ \t]*>/

function skipOrphanCloseTag(text, pos) {
  for (;;) {
    const m = ORPHAN_CLOSE_TAIL_RE.exec(text.slice(pos))
    if (!m) return pos
    const name = m[1]
    const opens = (text.match(new RegExp("<" + name + "(?=[\\s>/])", "g")) ?? []).length
    const closes = (text.match(new RegExp("</" + name + "[ \\t]*>", "g")) ?? []).length
    if (closes <= opens) return pos
    pos += m[0].length
  }
}

/**
 * 属性式开标签：<tool_call name="Bash">{"command":…}</tool_call>（2027-01-02 实拍：
 * 模型把工具名写进开标签属性、参数直接是 JSON 对象，还常缺 </tool_call>）。
 * 旧 tool-bridge 的口径（v0.21.0 重写时丢了）：属性本身也是参数
 * （<tool_call name="Bash" command="ls"> / arguments="{"command":"ls"}"），
 * 属性值可含 '>' / 未转义引号、开标签可漏写 '>'；name 缺失时按本轮 tools 的
 * schema 唯一匹配推断。
 */
function extractAttributeToolBlocks(text, calls, tools) {
  if (!TOOL_OPEN_ONE_RE.test(text)) return text
  let out = ""
  let pos = 0
  let searchFrom = 0
  for (;;) {
    const open = findToolOpen(text, searchFrom)
    if (open < 0) break
    searchFrom = open + 1
    if (afterQuote(text, open)) continue
    const tag = scanToolOpenTag(text, open)
    if (!tag || tag.attrs.length === 0) continue

    // 属性作参数：arguments/args/input/parameters 展开成参数表，其余属性（name 除外）直接当参数
    let attrName = ""
    const attrArgs = {}
    for (const [key, raw] of tag.attrs) {
      if (!key) continue
      if (ARG_ATTR_KEYS.has(key)) {
        try {
          const parsed = parseJsonLoose(raw)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            Object.assign(attrArgs, parsed)
            continue
          }
        } catch {
          /* 当普通属性值 */
        }
      }
      if (key === "name" && !attrName) {
        attrName = String(raw).trim()
        continue
      }
      attrArgs[key] = raw
    }

    // 开标签后面若跟 JSON 对象，解析为参数（JSON 内的优先）
    let p = tag.end + 1
    while (p < text.length && /\s/.test(text[p])) p += 1
    let bodyArgs = null
    let consumedEnd = tag.end + 1
    if (text[p] === "{") {
      const end = scanJsonObjectEnd(text, p)
      const truncated = end < 0
      const candidate = truncated ? text.slice(p) : text.slice(p, end)
      let parsed = null
      try {
        parsed = parseJsonLoose(candidate)
      } catch {
        /* fall through */
      }
      if ((!parsed || typeof parsed !== "object" || Array.isArray(parsed)) && truncated) {
        try {
          parsed = parseJsonLoose(completeTruncatedJson(candidate.replace(DSML_ANY_TAG_RE, "")))
        } catch {
          /* ignore */
        }
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        bodyArgs = unwrapArgumentShell(parsed)
        consumedEnd = truncated ? text.length : end
      }
    }

    const args = bodyArgs === null ? attrArgs : { ...attrArgs, ...bodyArgs }
    let name = attrName
    if (!name && bodyArgs) name = inferToolName(bodyArgs, tools) || ""
    if (!name) name = inferToolName(args, tools) || ""
    if (!name) continue

    let q = consumedEnd
    while (q < text.length && /\s/.test(text[q])) q += 1
    const closeLen = matchToolCloseAt(text, q)
    if (closeLen > 0) consumedEnd = q + closeLen

    out += text.slice(pos, open)
    calls.push({ name, arguments: args })
    // 块尾紧邻的幻觉闭合标签同样顺手吞掉（issue #41）
    pos = skipOrphanCloseTag(text, consumedEnd)
    searchFrom = pos
  }
  if (pos === 0) return text
  return out + text.slice(pos)
}

/**
 * 抽取闭合的 <tool_call>...</tool_call> 块。
 * 正文里可能先出现 <tool_call> 字样（2027-01-02 实拍：引用提交标题「未闭合 <tool_call> 块…」），
 * 不能用惰性正则一把匹配——第一次匹配会把后面真正的块一起吞掉。这里逐个开标签尝试：
 * inner 不是合法调用就跳过这个开标签，从它后面继续找下一个。
 */
function extractClosedToolBlocks(text, calls, tools) {
  let out = ""
  let pos = 0
  let sawCall = false
  for (;;) {
    // 上一块成功解析后，紧邻块尾的幻觉闭合标签顺手吞掉（issue #41）
    if (sawCall) {
      const after = skipOrphanCloseTag(text, pos)
      if (after !== pos) pos = after
    }
    sawCall = false
    const open = findToolOpen(text, pos)
    if (open < 0) break
    const openTag = scanToolOpenTag(text, open)
    if (!openTag) {
      out += text.slice(pos, open + 1)
      pos = open + 1
      continue
    }
    const compactTag = /^<toolcall\b/i.test(text.slice(open, openTag.end + 1))
    const afterOpen = openTag.end + 1
    // 闭合标签不能用 indexOf 直接找：JSON 字符串里的 </tool_call> 字面量会提前截断
    // （2027-01-02 实拍：command 是含 <tool_call>/</tool_call> 字面量的测试脚本）。
    // 先用字符串感知的括号配对找到 JSON 结束位置，再确认后面紧跟 </tool_call>。
    let p = afterOpen
    while (p < text.length && /\s/.test(text[p])) p += 1
    // 代码围栏包着的 JSON：<tool_call>\n```json\n{…}\n```\n</tool_call>
    const fence = /^```(?:json)?\s*/i.exec(text.slice(p, p + 16))
    if (fence) {
      p += fence[0].length
      while (p < text.length && /\s/.test(text[p])) p += 1
    }
    let close = -1
    let closeLen = 0
    if (text[p] === "{") {
      const end = scanJsonObjectEnd(text, p)
      if (end > 0) {
        let q = end
        while (q < text.length && /\s/.test(text[q])) q += 1
        if (text.startsWith("```", q)) {
          q += 3
          while (q < text.length && /\s/.test(text[q])) q += 1
        }
        const len = matchToolCloseAt(text, q)
        if (len > 0) {
          close = q
          closeLen = len
        } else if (!afterQuote(text, open)) {
          // 多吐闭合括号（PR #37 实拍：`...false}}]}],"name":"Bash"}`）：配平点后不是
          // </tool_call>，从 end 往后找闭合标签，整段交给 parseJsonLoose 的 stripExtraClosers 修
          const nextClose = findToolClose(text, end)
          const nextLen = nextClose >= 0 ? matchToolCloseAt(text, nextClose) : 0
          if (nextClose >= 0 && nextLen > 0 && callFromJson(text.slice(p, nextClose), tools, compactTag)) {
            close = nextClose
            closeLen = nextLen
          }
        }
      } else if (!afterQuote(text, open)) {
        // 奇数裸引号失步兜底（0.20.x findToolCloseTag allowDesyncFallback）：
        // 括号配对被引号失步带偏时，回退到闭合标签前的最后一个 `}` 再试
        const nextClose = findToolClose(text, p)
        const nextOpen = findToolOpen(text, p)
        if (nextClose >= 0 && (nextOpen < 0 || nextClose < nextOpen)) {
          const brace = text.lastIndexOf("}", nextClose)
          if (brace >= p && /^\s*$/.test(text.slice(brace + 1, nextClose))) {
            const call = callFromJson(text.slice(p, brace + 1), tools, compactTag)
            const len = call ? matchToolCloseAt(text, nextClose) : 0
            if (len > 0) {
              close = nextClose
              closeLen = len
            }
          }
        }
      }
    }
    if (close < 0) {
      out += text.slice(pos, open + 1)
      pos = open + 1
      continue
    }
    const inner = text.slice(p, close)
    const call = callFromJson(inner, tools, compactTag)
    if (!call || afterQuote(text, open)) {
      out += text.slice(pos, open + 1)
      pos = open + 1
      continue
    }
    out += text.slice(pos, open)
    calls.push(call)
    pos = close + closeLen
    sawCall = true
  }
  if (sawCall) {
    const after = skipOrphanCloseTag(text, pos)
    if (after !== pos) pos = after
  }
  out += text.slice(pos)
  return out
}

function attrValue(attrs, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"|\\b${name}\\s*=\\s*'([^']*)'`, "i")
  const m = re.exec(attrs)
  return m ? (m[1] ?? m[2]) : ""
}

// DSML 标记：全角竖线 ｜ 包裹（DeepSeek 原生形状），或半角带字面 DSML（<|DSML| …>）
const DSML_MARK_SRC = "(?:｜|\\|?DSML\\|?)"
const DSML_INVOKE_RE = new RegExp(
  "<(?!\\/)[^<>\\n]*" + DSML_MARK_SRC + "[^<>\\n]*\\binvoke\\b([^>]*)>([\\s\\S]*?)</?[^<>\\n]*" + DSML_MARK_SRC + "[^<>\\n]*\\binvoke\\s*>",
  "gi",
)
const DSML_PARAM_RE = new RegExp(
  "<(?!\\/)[^<>\\n]*" + DSML_MARK_SRC + "[^<>\\n]*\\bparameter\\b([^>]*)>([\\s\\S]*?)</?[^<>\\n]*" + DSML_MARK_SRC + "[^<>\\n]*\\bparameter\\s*>",
  "gi",
)
const DSML_ANY_TAG_RE = new RegExp("</?[^<>\\n]*" + DSML_MARK_SRC + "[^<>\\n]*>", "gi")

/** DeepSeek 经典原生格式：open + name«json» + close（«» 括段载荷，0.20.x parseDsmlClassic） */
const DSML_CLASSIC_OPEN = "<\uff5ctool\u2581call\u2581begin\uff5c>"
const DSML_CLASSIC_END = "<\uff5ctool\u2581call\u2581end\uff5c>"
const DSML_CLASSIC_RE = new RegExp(
  DSML_CLASSIC_OPEN + "\\s*([^«»\\n]*)\\s*«([\\s\\S]*?)»\\s*«?([\\s\\S]*?)" + DSML_CLASSIC_END,
  "g",
)

/** 工具参数声明的类型表：工具名 → Map(参数名 → JSON Schema type) */
function schemaTypeMap(tools) {
  const map = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const fn = toolFunction(tool)
    const name = fn && typeof fn.name === "string" ? fn.name.trim() : ""
    if (!name) continue
    const schema = toolSchema(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null
    const types = new Map()
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v && typeof v.type === "string") types.set(k, v.type)
      }
    }
    map.set(name, types)
  }
  return map
}

/** DSML 参数值类型归一：string="true" 或 schema 声明 string → 保持字符串；否则按 schema / JSON 字面量还原 */
function coerceDsmlValue(raw, attrs, schemaType) {
  const s = String(raw).trim()
  if (/string\s*=\s*"true"/.test(attrs) || schemaType === "string") return s
  // string="false"：模型显式声明值不是字符串——强制按 JSON 还原
  if (/string\s*=\s*"false"/.test(attrs)) {
    try {
      return JSON.parse(s)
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

/**
 * 解析经典原生格式块；能解析的还原成 calls，块区域从正文剥掉。
 * 训练格式（chat template 展开形状）：name 与 arguments 各占一个 «» 括段——
 *   瞧着…瞧着
 * 也兼容 name 直接写在开标记里 / 载荷只有一个 JSON 的简化形状。
 */
function parseDsmlClassic(text) {
  if (!text || !text.includes("tool\u2581call")) return { calls: [], rest: text }
  const calls = []
  const rest = text.replace(DSML_CLASSIC_RE, (whole, namePart, firstName, tail) => {
    let name = ""
    let jsonPart = ""
    const argsSplit = tail.match(/^\s*arguments\s*«([\s\S]*?)»\s*$/) || (firstName ? null : tail.match(/«([\s\S]*?)»\s*$/))
    if (argsSplit) {
      name = (firstName && firstName.trim()) || namePart.trim() || ""
      jsonPart = argsSplit[1]
    } else {
      name = (firstName && firstName.trim()) || namePart.trim() || ""
      jsonPart = tail.trim()
      if (!jsonPart && firstName) jsonPart = ""
    }
    if (!name) return whole
    jsonPart = jsonPart.replace(/^«/, "").replace(/»$/, "").trim()
    let args = null
    try {
      args = parseJsonLoose(jsonPart)
    } catch {
      args = null
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return whole
    calls.push({ name, arguments: args })
    return ""
  })
  return { calls, rest }
}

/**
 * 补全被截断的 JSON 对象：模型写到 arguments 对象闭合就断了（最外层 `}` 缺失、
 * 字符串没收尾、也没有 </tool_call>）。逐字符扫出未闭合的字符串与括号栈：
 * 字符串没收尾补 `"`，括号栈按逆序补 `}` / `]`。只在尾部追加，不改动已有内容。
 */
function completeTruncatedJson(src) {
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

/** 从 text[start] === "{" 起做括号配对，返回对象闭合位置（不含）或 -1（截断） */
function scanJsonObjectEnd(text, start) {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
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
    else if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * 未闭合的 <tool_call> 块：模型以 <tool_call>{"name":… 开头，却没用 </tool_call> 收尾
 * （2027-01-02 实拍：写到 arguments 闭合就断了，缺最外层 `}`、无闭合标签）。
 * 能解析成调用就还原，否则原样保留当正文。闭合块（有 </tool_call>）不归这里管。
 */
function extractUnclosedToolBlocks(text, calls, tools) {
  let out = ""
  let last = 0
  let idx = findToolOpen(text, 0)
  while (idx >= 0) {
    const openTag = scanToolOpenTag(text, idx)
    if (!openTag) {
      idx = findToolOpen(text, idx + 1)
      continue
    }
    const compactTag = /^<toolcall\b/i.test(text.slice(idx, openTag.end + 1))
    const afterOpen = openTag.end + 1
    let p = afterOpen
    while (p < text.length && /\s/.test(text[p])) p += 1
    const fence = /^```(?:json)?\s*/i.exec(text.slice(p, p + 16))
    if (fence) {
      p += fence[0].length
      while (p < text.length && /\s/.test(text[p])) p += 1
    }
    if (text[p] !== "{") {
      idx = findToolOpen(text, afterOpen)
      continue
    }
    const end = scanJsonObjectEnd(text, p)
    if (end > 0) {
      // JSON 完整：从 JSON 结束位置往后看，下一个 </tool_call> 在下一个 <tool_call> 之前
      // 的是闭合块（extractClosedToolBlocks 已处理或原样保留）。从 end 起找，
      // 避免被 JSON 字符串里的 </tool_call> 字面量误导。
      const nextClose = findToolClose(text, end)
      const nextOpen = findToolOpen(text, end)
      if (nextClose >= 0 && (nextOpen < 0 || nextClose < nextOpen)) {
        idx = nextOpen
        continue
      }
    }
    const truncated = end < 0
    const candidate = truncated ? text.slice(p) : text.slice(p, end)
    let consumedEnd = truncated ? text.length : end
    let call = callFromJson(candidate, tools, compactTag)
    if (!call) {
      // 混合形态兜底（0.20.x extractHybridToolDsmlCall）：
      // <tool_call>{"name":"Bash 中途切 DSML parameter 块。
      // 必须在「剥掉 DSML 标签再补括号」之前试：后者会把 parameter 块里的 JSON
      // 拼成残缺但可被宽松解析的 JSON，抢在 hybrid 之前产出 name 带垃圾的错调用。
      const hybrid = extractHybridToolDsmlCall(text, p, tools)
      if (hybrid) {
        call = hybrid.call
        consumedEnd = hybrid.end
      }
    }
    if (!call && truncated) {
      // 截断块尾部可能粘着 DSML 标签：先剥掉再补全括号
      call = callFromJson(completeTruncatedJson(candidate.replace(DSML_ANY_TAG_RE, "")), tools, compactTag)
    }
    if (!call || afterQuote(text, idx)) {
      idx = findToolOpen(text, afterOpen)
      continue
    }
    out += text.slice(last, idx)
    calls.push(call)
    last = consumedEnd
    if (!truncated) {
      // 代码围栏收尾 ``` 也吞掉（<tool_call>\n```json\n{…}\n```）
      let q = last
      while (q < text.length && /\s/.test(text[q])) q += 1
      if (text.startsWith("```", q)) last = q + 3
      // 块尾紧邻的幻觉闭合标签也一并吞掉（issue #41）
      last = skipOrphanCloseTag(text, last)
    }
    idx = findToolOpen(text, last)
  }
  if (last === 0) return text
  return out + text.slice(last)
}

/**
 * 混合形态兜底（0.20.x extractHybridToolDsmlCall）：模型以 <tool_call>{"name":"Bash 开头，
 * 中途切到 DSML parameter 块（2027-01-01 实拍：
 * `<tool_call>{"name":"Bash</｜ ｜DSML｜ ｜parameter> <｜ ｜DSML｜ ｜parameter name="arguments" string="true">…
 * </｜ ｜DSML｜ ｜parameter> </｜ ｜DSML｜ ｜invoke> </｜ ｜DSML｜ ｜calls>`）。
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
    const attrs = pm[1]
    const value = pm[2]
    const paramName = attrValue(attrs, "name").trim()
    if (!paramName) continue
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
    const token =
      /^\s+/.exec(restScope) ||
      /^<\/[^<>\n]*(?:｜|\|?DSML\|?)[^<>\n]*>/.exec(restScope) ||
      TOOL_CLOSE_AT_START_RE.exec(restScope)
    if (!token) break
    consumed += token[0].length
  }
  return { call: { name, arguments: args }, end: p + consumed }
}

/**
 * DSML invoke 块抽出（旧 parseDsmlInvokes 口径）：经典 «» 格式 + invoke/parameter 块，
 * 参数按 schema 类型还原；孤立的 parameter 块在恰好一个调用时并入其参数；
 * 残余 DSML 标记剥掉。块尾紧邻的幻觉闭合标签同样顺手吞掉（issue #41）。
 */
function extractDsmlInvokes(text, calls, tools) {
  // 经典原生格式（tool▁call begin/end + «» 载荷）先解析
  if (text.includes("tool\u2581call")) {
    const classic = parseDsmlClassic(text)
    if (classic.calls.length) calls.push(...classic.calls)
    text = classic.rest
  }
  if (!text.includes("｜") && !text.includes("<|")) return text

  const types = schemaTypeMap(tools)
  let out = ""
  let last = 0
  DSML_INVOKE_RE.lastIndex = 0
  let m
  while ((m = DSML_INVOKE_RE.exec(text))) {
    const whole = m[0]
    const attrs = m[1]
    const body = m[2]
    const name = attrValue(attrs, "name").trim()
    const params = {}
    DSML_PARAM_RE.lastIndex = 0
    let pm
    while ((pm = DSML_PARAM_RE.exec(body))) {
      const pname = attrValue(pm[1], "name").trim()
      if (!pname) continue
      const schemaType = types.get(name)?.get(pname) || ""
      params[pname] = coerceDsmlValue(pm[2], pm[1], schemaType)
    }
    if (!name && Object.keys(params).length === 0) continue
    if (name) calls.push({ name, arguments: params })
    out += text.slice(last, m.index)
    last = skipOrphanCloseTag(text, m.index + whole.length)
    DSML_INVOKE_RE.lastIndex = last
  }
  let rest = last === 0 ? text : out + text.slice(last)

  // 孤立的 parameter 块：收集并剥掉；恰好一个调用时并入它的参数
  const orphanParams = []
  rest = rest.replace(DSML_PARAM_RE, (whole, attrs, value) => {
    const pname = attrValue(attrs, "name").trim()
    if (!pname) return whole
    orphanParams.push([pname, attrs, value])
    return ""
  })
  if (orphanParams.length > 0 && calls.length === 1) {
    const target = calls[0]
    for (const [pname, attrs, value] of orphanParams) {
      if (target.arguments[pname] !== undefined) continue
      target.arguments[pname] = coerceDsmlValue(value, attrs, types.get(target.name)?.get(pname) || "")
    }
  }

  // 残余的孤立 DSML 标记剥掉，正文保留
  return rest.replace(DSML_ANY_TAG_RE, "")
}

/** 泛 DSML 标记：'<' 与 '>' 之间夹全角竖线或 DSML 字样的标签（旧 DSML_MARK_RE 口径） */
const DSML_MARK_RE = /<[^<>\n]*(?:｜|\|?DSML\|?)[^<>\n]*>/g
const DSML_MARK_ONE_RE = /<[^<>\n]*(?:｜|\|?DSML\|?)[^<>\n]*>/

/**
 * 清洗 assistant 历史正文里泄漏的 DSML 标记（0.20.x sanitizeLeakedHistoryText）：
 * 历史里一旦出现模型吐出的 DSML 原文，下一轮它会照着学。只处理含 DSML 标记的
 * 文本：解析出的调用直接丢弃（泄漏的调用没被执行过），其余标记剥掉；不含 DSML
 * 的文本原样返回，避免误伤正常讨论 <tool_call> 协议的正文。
 */
function sanitizeLeakedHistoryText(text, tools) {
  if (typeof text !== "string" || !text) return text
  if (!DSML_MARK_ONE_RE.test(text)) return text
  return extractTextBridgeCalls(text, tools).text
}

function sanitizeLeakedHistoryContent(content, tools) {
  if (typeof content === "string") return sanitizeLeakedHistoryText(content, tools)
  if (!Array.isArray(content)) return content
  let changed = false
  const out = content.map((part) => {
    if (!part || typeof part.text !== "string") return part
    const s = sanitizeLeakedHistoryText(part.text, tools)
    if (s === part.text) return part
    changed = true
    return { ...part, text: s }
  })
  return changed ? out : content
}

/** 本轮 tools 里声明的工具名集合（未传 / 为空返回空集合） */
function knownToolNames(tools) {
  const names = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const fn = toolFunction(tool)
    if (fn && typeof fn.name === "string" && fn.name.trim() !== "") names.add(fn.name.trim())
  }
  return names
}

/**
 * 工具名白名单（旧 filterKnownToolNames）：模型可能输出客户端从没声明过的工具名
 * （上下文残留 / 拼错 / 幻觉）。交回客户端只会变成不可执行的 tool_call，过滤掉
 * （块已剥掉，不生成 tool_calls）。tools 未传 / 为空时不过滤。
 */
function filterKnownToolNames(calls, tools) {
  if (!calls.length) return calls
  const names = knownToolNames(tools)
  if (names.size === 0) return calls
  return calls.filter((c) => names.has(c.name))
}

const LOOSE_PARAM_RE = /<parameter\b([^<>]*)>([\s\S]*?)<\/parameter\s*>/gi

const XML_INVOKE_OPEN = /<invoke\s+name\s*=\s*(?:"[^"<>]+"|'[^'<>]+')\s*>/i
const XML_INVOKE_CLOSE = /<\/invoke\s*>/i
const XML_INVOKE_PREFIX = /^<i(?:n(?:v(?:o(?:k(?:e(?:\s[^<>]*)?)?)?)?)?)?$/i

// 只接受本轮声明的工具和完整参数列表。缺少开标签的片段无法确认工具身份。
function parseXmlInvoke(open, body, tools) {
  const name = attrValue(open, "name")
  const candidates = tools.filter((tool) => toolFunction(tool)?.name === name)
  if (candidates.length !== 1) return null
  const schema = toolSchema(candidates[0])
  const wrapped = /^\s*<arguments>\s*([\s\S]*?)\s*<\/arguments>\s*$/i.exec(body)
  const params = wrapped ? wrapped[1] : body
  const args = Object.create(null)
  let end = 0
  for (const match of params.matchAll(LOOSE_PARAM_RE)) {
    if (params.slice(end, match.index).trim() || /<parameter\b/i.test(match[2])) return null
    if (!/^\s*name\s*=\s*(?:"[^"]+"|'[^']+')\s*$/i.test(match[1])) return null
    const key = attrValue(match[1], "name")
    if (!key || Object.hasOwn(args, key) || !Object.hasOwn(schema.properties ?? {}, key)) return null
    const type = schema.properties[key]?.type
    const value = type === "string" ? match[2] : coerceDsmlValue(match[2], "", type)
    if (type === "integer" && !Number.isSafeInteger(value)) return null
    if (type === "number" && !Number.isFinite(value)) return null
    if (type === "boolean" && typeof value !== "boolean") return null
    if (type === "array" && !Array.isArray(value)) return null
    if (type === "object" && (!value || typeof value !== "object" || Array.isArray(value))) return null
    args[key] = value
    end = match.index + match[0].length
  }
  if (!end || params.slice(end).trim()) return null
  if (schema.required?.some((key) => !Object.hasOwn(args, key))) return null
  return { name, arguments: { ...args } }
}

function extractOtherBlocks(text, calls, tools) {
  text = extractAttributeToolBlocks(text, calls, tools)
  text = extractClosedToolBlocks(text, calls, tools)
  text = extractUnclosedToolBlocks(text, calls, tools)
  text = extractDsmlInvokes(text, calls, tools)
  return extractLooseParameterCalls(text, calls, tools)
}

// 以完整 XML 调用为分界，先解析它前面的工具块，避免按协议分组改变调用顺序。
// JSON 字符串中的 XML 示例属于参数内容，不能切开外层 JSON。
function extractXmlInvokes(text, calls, tools) {
  const context = createLiteralContext()
  let rest = ""
  let pos = 0
  let scan = 0
  let contextStart = 0
  for (;;) {
    const open = XML_INVOKE_OPEN.exec(text.slice(scan))
    if (!open) return rest + extractOtherBlocks(text.slice(pos), calls, tools)
    const start = scan + open.index
    while (scan < start) {
      const tool = findToolOpen(text.slice(scan, start))
      if (tool < 0) break
      const tag = scanToolOpenTag(text, scan + tool)
      scan = tag ? tag.end + 1 : scan + tool + 1
      while (scan < start && /\s/.test(text[scan])) scan += 1
      if (text[scan] === "{") scan = Math.max(scan, scanJsonObjectEnd(text, scan))
    }
    if (scan > start) continue
    context.push(text.slice(contextStart, start))
    const bodyStart = start + open[0].length
    // 引用中的 XML 不分段，否则后续 JSON 示例会丢失开头的 Markdown 分隔符。
    if (context.quoted()) {
      contextStart = start
      scan = bodyStart
      continue
    }
    rest += extractOtherBlocks(text.slice(pos, start), calls, tools)
    const close = XML_INVOKE_CLOSE.exec(text.slice(bodyStart))
    if (!close) {
      const next = findToolOpen(text, bodyStart)
      if (next < 0) return rest + text.slice(start)
      rest += text.slice(start, next)
      pos = next
      scan = next
      contextStart = next
      continue
    }
    const bodyEnd = bodyStart + close.index
    pos = bodyEnd + close[0].length
    scan = pos
    contextStart = pos
    const call = parseXmlInvoke(open[0], text.slice(bodyStart, bodyEnd), tools ?? [])
    context.push(">")
    if (call) calls.push(call)
    else rest += text.slice(start, pos)
  }
}

/**
 * 无外层壳的裸 <parameter> 参数块兜底（issue #54 实拍 2）：
 * 模型直接吐 `<parameter name="arguments">{...}</parameter> <parameter name="name">Read</parameter>`
 * （没有 <tool_call> / invoke / DSML 标记，顺序也可能反过来）。
 * 连续的 parameter 块按一组解析：name 参数作工具名，arguments 等键按 JSON 解析成参数表，
 * 其余参数按 schema 类型还原。工具名须在本轮 tools 白名单内，避免误伤正文里的普通 XML
 * 示例；没有 tools 信息时，要求组里带 arguments / args / input / parameters 键才认。
 */
function extractLooseParameterCalls(text, calls, tools) {
  if (!/<parameter\b/i.test(text)) return text
  const types = schemaTypeMap(tools)
  const knownNames = knownToolNames(tools)
  LOOSE_PARAM_RE.lastIndex = 0
  const groups = []
  let m
  let cur = null
  while ((m = LOOSE_PARAM_RE.exec(text))) {
    const start = m.index
    const end = start + m[0].length
    const part = { attrs: m[1], value: m[2] }
    if (cur && /^\s*$/.test(text.slice(cur.end, start))) {
      cur.end = end
      cur.parts.push(part)
    } else {
      cur = { start, end, parts: [part] }
      groups.push(cur)
    }
  }
  if (groups.length === 0) return text

  let out = ""
  let last = 0
  let changed = false
  for (const g of groups) {
    const parts = g.parts.map((p) => ({ name: attrValue(p.attrs, "name").trim(), attrs: p.attrs, value: p.value }))
    const namePart = parts.find((p) => p.name === "name")
    if (!namePart) continue
    const name = namePart.value.trim()
    if (name === "") continue
    if (knownNames.size > 0) {
      if (!knownNames.has(name)) continue
    } else if (!parts.some((p) => p.name !== "name" && ARG_ATTR_KEYS.has(p.name))) {
      continue
    }
    const args = {}
    for (const p of parts) {
      if (!p.name || p.name === "name") continue
      if (ARG_ATTR_KEYS.has(p.name)) {
        let parsed = null
        try {
          parsed = parseJsonLoose(p.value)
        } catch {
          parsed = null
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(args, parsed)
          continue
        }
      }
      args[p.name] = coerceDsmlValue(p.value, p.attrs, types.get(name)?.get(p.name) || "")
    }
    calls.push({ name, arguments: args })
    out += text.slice(last, g.start)
    last = g.end
    changed = true
  }
  if (!changed) return text
  return out + text.slice(last)
}

/**
 * Pull tool-call blocks and DSML invoke blocks out of a text reply.
 * @returns {{ text: string, calls: { name: string, arguments: Record<string, unknown> }[] }}
 */
export function extractTextBridgeCalls(input, tools = null) {
  const original = String(input ?? "")
  const calls = []
  let text = extractXmlInvokes(original, calls, tools)

  text = text.replace(DSML_ANY_TAG_RE, "")

  text = stripOrphanCloseTags(text)

  if (calls.length === 0 && text === original) {
    const bareCall = extractBareJsonToolCall(text, tools)
    if (bareCall) return { text: "", calls: [bareCall] }
  }

  const knownCalls = filterKnownToolNames(calls, tools).map((call) => {
    // 出口统一拆壳（0.20.x parseBridgedToolCalls 口径）：JSON / 属性式 / DSML / classic /
    // hybrid 全部路径都过一遍 schema 感知拆壳；模型把整个调用对象塞进 arguments 时
    // 能拆干净（否则下游工具会收到 {name, arguments} 两个意外参数、缺必填参数）。
    const args = unwrapArgumentShell(call.arguments, schemaHasParamFor(call.name, tools))
    return args === call.arguments ? call : { ...call, arguments: args }
  })
  if (text === original) return { text: original, calls: knownCalls }
  return { text: text.replace(/\n{3,}/g, "\n\n").replace(/^\s+|\s+$/g, ""), calls: knownCalls }
}

function openAiToolCalls(calls, startIndex = 0) {
  return calls.map((call, i) => ({
    index: startIndex + i,
    id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    },
  }))
}

function hasBridgeMarkers(text) {
  const trimmed = typeof text === "string" ? text.trim() : ""
  return (
    TOOL_OPEN_ONE_RE.test(text) ||
    /DSML/i.test(text) ||
    text.includes("｜") ||
    /<parameter\b/i.test(text) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  )
}

/** Non-stream completion: rewrite content into text + tool_calls when bridge blocks are found. */
export function restoreTextBridgeCompletion(json, tools = null, { dropCalls = false } = {}) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return json
  let changed = false
  const choices = json.choices.map((choice) => {
    const message = choice && typeof choice === "object" ? choice.message : null
    if (!message || typeof message !== "object") return choice
    if (typeof message.content !== "string") return choice
    if (!hasBridgeMarkers(message.content)) return choice
    const { text, calls } = extractTextBridgeCalls(message.content, tools)
    if (dropCalls || calls.length === 0) {
      // dropCalls：tool_choice:"none" 时块只从正文剥掉，不生成 tool_calls（finish_reason 保持原样）；
      // 或者块被剥掉了但没有可还原的调用（未知工具名被白名单滤掉）：正文按剥后的给
      if (text === message.content) return choice
      changed = true
      return { ...choice, message: { ...message, content: text || null } }
    }
    changed = true
    const toolCalls = openAiToolCalls(calls).map(({ index: _i, ...rest }) => rest)
    return {
      ...choice,
      message: { ...message, content: text || null, tool_calls: toolCalls },
      finish_reason: "tool_calls",
    }
  })
  if (!changed) return json
  return { ...json, choices }
}


/** 块尾幻觉闭合标签的前缀（还没到可以判定的程度）：空白 / 不完整的闭合标签 */
const ORPHAN_TAIL_PARTIAL_RE = /^(?:[ \t]*\r?\n){0,2}[ \t]*(?:<(?:\/?(?:[a-z][a-z0-9_]*)?)?)?$/i

// ---------------------------------------------------------------------------
// 流式中途嗅探（0.20.x createMidTextExtractor，v0.21.0 重写时丢失）
// ---------------------------------------------------------------------------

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

/** 开标签前缀（还没扫到收尾 '>'）：原 <tool_call> 抖动变体 + 杂交 <tool invoke 前缀 */
const TOOL_OPEN_PREFIX_RE = /^<(?:[tT](?:[oO](?:[oO](?:[lL](?:(?:_?(?:[cC](?:[aA](?:[lL][lL]?)?)?)?|[a-z_]*)?|\s+(?:[iI](?:[nN](?:[vV](?:[oO](?:[kK](?:[eE])?)?)?)?)?)?)?)?)?)?)?$/

/**
 * 疑似工具调用开头判定（供流式缓冲层用）：
 * 工具调用块只会出现在回复开头，正文开头是 { / < / ``` 的才值得缓冲。
 */
function looksLikeToolCallStart(text) {
  const head = String(text ?? "").replace(/^\s+/, "")
  if (!head) return true // 还没收到内容：继续缓冲
  return head[0] === "{" || head[0] === "<" || head.startsWith("```")
}

/** 开标签最长扣留长度：属性式开标签可能带整段 JSON 参数，超过就判定不是开标签 */
const TOOL_OPEN_TAG_MAX = 64 * 1024

/**
 * 在嗅探窗口里找第一个 <tool_call …>（含抖动变体）开标签（引号 / 括号感知，与 scanToolOpenTag 同口径）。
 * @returns {{ idx:number, end:number, openLen:number, attrStyle:boolean } | { pending:number } | null}
 */
function findToolCallOpen(window) {
  TOOL_OPEN_G_RE.lastIndex = 0
  let m
  while ((m = TOOL_OPEN_G_RE.exec(window)) !== null) {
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
const DSML_BLOCK_CLOSE_RE = /<\/[^<>\n]*(?:｜|\|?DSML\|?)[^<>\n]*\s*(?:invoke|calls)\s*>/i
/** 裸 <parameter> 开标签的未完成前缀（词内前缀 / 还没扫到 '>' 的半截开标签） */
const PARAM_OPEN_PREFIX_RE = /^<p(?:a(?:r(?:a(?:m(?:e(?:t(?:e(?:r)?)?)?)?)?)?)?)?(?:\s[^<>\n]*)?$/i

/**
 * 在嗅探窗口里找裸 <parameter name=…> 开标签（issue #54 实拍 2）。
 * 完整开标签返回 { idx }；还没扫到 '>' 返回 { pending: idx }；不带 name 属性则跳过继续找。
 */
function findLooseParamOpen(window) {
  const re = /<parameter\b/gi
  let m
  while ((m = re.exec(window)) !== null) {
    const idx = m.index
    const rest = window.slice(idx)
    const gt = rest.indexOf(">")
    if (gt < 0) {
      return rest.length <= 512 && !rest.includes("\n") ? { pending: idx } : null
    }
    const open = rest.slice(0, gt + 1)
    if (/[<\n]/.test(open.slice(1))) continue
    if (!/\bname\s*=\s*["']/i.test(open)) continue
    return { idx }
  }
  return null
}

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
function createMidTextExtractor(tools) {
  let window = "" // 嗅探窗口：攒着可能构成标记的字符
  let inside = false // 正在收集块内部（开标记已确认，还没见到闭合标记）
  const context = createLiteralContext()
  let xmlInvoke = false
  let dsml = false // inside 时：当前块是 DSML invoke（整段交给 extractTextBridgeCalls）
  let classic = false // inside 时：经典原生格式（«» 载荷），闭标记是 <｜tool▁call▁end｜>
  let looseParam = false // inside 时：裸 <parameter> 参数块组（issue #54）
  let openTagRaw = TC_OPEN // inside 时：实际匹配到的开标签原文（用于失败回吐保真）
  let openAttrStyle = false // inside 时：block 是否已包含属性式开标签本身
  let block = "" // 块内部攒的内容（DSML / 属性式块含开标记本身）
  /** 已出现在正文中的开标签名集合（小写），防止误剥配对的 XML 闭合标签 */
  const seenOpenTags = new Set()
  let openTagTail = ""
  let followsQuote = false
  const quotedToolBlock = () => /^<tool_?call\b/i.test(openTagRaw) ? context.quoted() : followsQuote
  /** @type {Array<{name:string, arguments:object}>} 已完整闭合的块，按出现顺序累积 */
  const results = []
  let orphanTail = false // 刚成功还原一块：块尾的幻觉闭合标签顺手吞掉（issue #41）

  const recordSeenOpenTags = (text) => {
    if (!text) return
    followsQuote = afterQuote(text, text.length)
    context.push(text)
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
    const quoted = quotedToolBlock()
    const wasAttr = openAttrStyle
    const openRaw = openTagRaw
    const body = block
    const raw = wasAttr ? `${body}${closeTagRaw}` : `${openRaw}${body}${closeTagRaw}`
    block = ""
    inside = false
    dsml = false
    classic = false
    looseParam = false
    openTagRaw = TC_OPEN
    openAttrStyle = false
    window = ""
    if (quoted) {
      if (!wasAttr && TOOL_OPEN_ONE_RE.test(body)) {
        recordSeenOpenTags(openRaw)
        return openRaw + feed(body + closeTagRaw)
      }
      recordSeenOpenTags(raw)
      return raw
    }
    const parsed = extractTextBridgeCalls(raw, tools)
    if (parsed.calls.length > 0 || parsed.text === "") {
      results.push(...parsed.calls)
      orphanTail = true
      return parsed.text
    }
    recordSeenOpenTags(raw)
    // 解析不出（如正文里引用的 <tool_call> 字样）：开标签当正文吐出，后面重新走嗅探
    if (!wasAttr) return openRaw + feed(body + closeTagRaw)
    return raw
  }

  /** DSML 块闭合后的收尾：解析、累积、复位；返回剥掉标记后的残余正文 */
  const closeDsmlBlock = () => {
    const parsed = xmlInvoke && context.quoted() ? { calls: [], text: block } : extractTextBridgeCalls(block, tools)
    if (xmlInvoke) context.push(">")
    xmlInvoke = false
    results.push(...parsed.calls)
    if (parsed.calls.length > 0) orphanTail = true
    block = ""
    inside = false
    dsml = false
    classic = false
    looseParam = false
    openTagRaw = TC_OPEN
    openAttrStyle = false
    window = ""
    return parsed.text
  }

  /** 扫描 block 开头连续的完整 <parameter ...>…</parameter> 块，返回块数和结束位置 */
  const scanLooseParamGroup = (text) => {
    let pos = 0
    let count = 0
    for (;;) {
      const rest = text.slice(pos)
      const ws = /^\s*/.exec(rest)[0]
      const p = pos + ws.length
      if (!/^<parameter\b/i.test(text.slice(p))) break
      const gt = text.indexOf(">", p)
      if (gt < 0) break
      const open = text.slice(p, gt + 1)
      if (/[<\n]/.test(open.slice(1))) break
      const close = /<\/parameter\s*>/i.exec(text.slice(gt + 1))
      if (!close) break
      pos = gt + 1 + close.index + close[0].length
      count += 1
    }
    return { count, end: pos }
  }

  /** 组尾之后的内容是否还可能接下一枚 <parameter> 块（继续扣留） */
  const looksLikeLooseParamContinuation = (rest) => {
    if (rest.trim() === "") return true
    const s = rest.replace(/^\s+/, "")
    if (PARAM_OPEN_PREFIX_RE.test(s)) return true
    if (/^<parameter\b/i.test(s)) {
      const gt = s.indexOf(">")
      if (gt < 0) return s.length <= 512 && !s.includes("\n")
      if (/[<\n]/.test(s.slice(1, gt))) return false
      return !/<\/parameter\s*>/i.test(s.slice(gt + 1))
    }
    return false
  }

  /** 裸 parameter 组收尾：解析成 calls；解析不出把原文当正文归还 */
  const finishLooseParam = (groupText, rest) => {
    const parsed = extractTextBridgeCalls(groupText, tools)
    let outText
    if (parsed.calls.length > 0) {
      results.push(...parsed.calls)
      orphanTail = true
      outText = parsed.text
    } else {
      outText = groupText
    }
    block = ""
    inside = false
    looseParam = false
    openTagRaw = TC_OPEN
    openAttrStyle = false
    window = ""
    return outText + feed(rest)
  }

  const continueLooseParam = () => {
    const { count, end } = scanLooseParamGroup(block)
    if (count === 0) return ""
    const rest = block.slice(end)
    if (looksLikeLooseParamContinuation(rest)) return ""
    return finishLooseParam(block.slice(0, end), rest)
  }

  const feed = (piece) => {
    // 块内部：全部吞掉，见到闭合标记就解析
    if (inside) {
      block += piece
      if (looseParam) return continueLooseParam()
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
        const closeRe = xmlInvoke ? XML_INVOKE_CLOSE : DSML_BLOCK_CLOSE_RE
        const close = block.search(closeRe)
        if (close >= 0) {
          const match = block.match(closeRe)[0]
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
      // 块尾紧邻的幻觉闭合标签（issue #41）：刚成功还原一块后，最多隔两个换行、
      // 未配对出现的闭合标签顺手吞掉（名字随上下文变，不局限白名单）
      if (orphanTail) {
        if (window === "") return out
        const tailMatch = ORPHAN_CLOSE_TAIL_RE.exec(window)
        if (tailMatch) {
          if (!seenOpenTags.has(tailMatch[1].toLowerCase())) {
            window = window.slice(tailMatch[0].length)
            continue
          }
          orphanTail = false
        } else if (window.length < 96 && ORPHAN_TAIL_PARTIAL_RE.test(window)) {
          return out // 还没攒够，等下一片
        } else {
          orphanTail = false
        }
      }
      const toolOpen = findToolCallOpen(window)
      const openTool = toolOpen ? (toolOpen.pending ?? toolOpen.idx) : -1
      const paramOpen = findLooseParamOpen(window)
      const openParam = paramOpen ? (paramOpen.pending ?? paramOpen.idx) : -1
      const openDsml = window.search(DSML_MARK_ONE_RE)
      let kind = ""
      let idx = -1
      if (openTool >= 0 && (openDsml < 0 || openTool <= openDsml) && (openParam < 0 || openTool <= openParam)) {
        kind = "tool"
        idx = openTool
      } else if (openDsml >= 0 && (openParam < 0 || openDsml <= openParam)) {
        kind = "dsml"
        idx = openDsml
      } else if (openParam >= 0) {
        kind = "param"
        idx = openParam
      }

      const xmlStart = window.search(XML_INVOKE_OPEN)
      if (xmlStart >= 0 && (idx < 0 || xmlStart < idx)) {
        const prefix = window.slice(0, xmlStart)
        recordSeenOpenTags(prefix)
        block = window.slice(xmlStart)
        window = ""
        inside = true
        dsml = true
        xmlInvoke = true
        return out + prefix + feed("")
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
        looseParam = false
        openAttrStyle = toolOpen.attrStyle
        openTagRaw = window.slice(idx, idx + toolOpen.openLen)
        // 属性式开标签（<tool_call name="X" …>）：整个开标签收进块，
        // closeToolBlock 原样交给 extractTextBridgeCalls 解析属性；标准式才跳过开标签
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

      // 裸 <parameter name="…"> 参数块（issue #54 实拍 2）：没有 tool_call / invoke 外壳
      if (kind === "param") {
        if (paramOpen.pending !== undefined) {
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
        looseParam = true
        dsml = false
        classic = false
        block = window.slice(idx)
        window = ""
        return out + continueLooseParam()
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
        looseParam = false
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
        const mark = window.slice(idx).match(DSML_MARK_ONE_RE)[0]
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
          looseParam = false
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
      const orphanMatch = ORPHAN_CLOSE_TAG_ONE_RE.exec(window)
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
          && (/^<\/?\s*(?:｜[^<>\n]*)?$/.test(tail)
            || /^<\|(?:DSML\|?)?[^<>\n]*$/.test(tail)
            || /^<\/[A-Za-z_-]*(?:\s+[A-Za-z_-]*)?\s*$/.test(tail))
        const isParamPrefix = tail.length <= 512 && (PARAM_OPEN_PREFIX_RE.test(tail) || XML_INVOKE_PREFIX.test(tail))
        if (isToolPrefix || isDsmlPrefix || isParamPrefix) {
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
        const parsed = extractTextBridgeCalls(block, tools)
        results.push(...parsed.calls)
        leftover = parsed.text
      } else if (inside && dsml) {
        // DSML 块没收完（没见到闭合标记）：整段尝试解析，解析不了就剥掉标记当正文
        const parsed = extractTextBridgeCalls(block, tools)
        results.push(...parsed.calls)
        leftover = parsed.text
      } else if (inside && looseParam) {
        // 裸 parameter 组没收完：能解析就还原，解析不了原样当正文归还
        const parsed = extractTextBridgeCalls(block, tools)
        if (parsed.calls.length > 0) {
          results.push(...parsed.calls)
          leftover = parsed.text
        } else {
          leftover = block
        }
      } else if (inside) {
        // <tool_call> 块没收完：可能是孤儿块（<tool_call>{...} 缺闭合标签）——尝试解析
        // 保留实际开标签文本（openTagRaw），解析失败时原样回吐不篡改标签名
        const raw = openAttrStyle ? block : `${openTagRaw}${block}`
        const parsed = quotedToolBlock() ? null : extractTextBridgeCalls(raw, tools)
        if (parsed && (parsed.calls.length > 0 || parsed.text === "")) {
          results.push(...parsed.calls)
          leftover = parsed.text
        } else {
          leftover = raw
        }
      }
      leftover += window
      inside = false
      dsml = false
      classic = false
      looseParam = false
      openTagRaw = TC_OPEN
      openAttrStyle = false
      block = ""
      window = ""
      orphanTail = false
      return leftover
    },
  }
}

export function restoreTextBridgeSseStream(body, tools = null, options = {}) {
  const dropCalls = options.dropCalls === true
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  // choiceIndex -> { mode: "undecided"|"stream", buffer, mid, emittedCalls, finishSeen }
  const state = new Map()

  const frame = (chunk, choice, delta, finish) => ({
    ...chunk,
    choices: [{ ...(choice || {}), delta, finish_reason: finish }],
  })

  /** choice 收尾：开头缓冲的整段解析 / stream 模式的嗅探器残料吐完 + finish 帧 */
  const finalizeChoice = (chunk, choice, choiceIndex) => {
    const st = state.get(choiceIndex)
    if (!st) return []
    state.delete(choiceIndex)
    const frames = []
    if (st.mode === "undecided") {
      // 整段还在开头缓冲：按整段解析（tool_calls / 文本一次补齐）
      const { text, calls } = extractTextBridgeCalls(st.buffer, tools)
      const finishReason = st.finishSeen ?? "stop"
      if (calls.length > 0 && !dropCalls) {
        if (text) frames.push(frame(chunk, choice, { content: text }, null))
        frames.push(frame(chunk, choice, { tool_calls: openAiToolCalls(calls) }, null))
        frames.push(frame(chunk, choice, {}, "tool_calls"))
        return frames
      }
      if (text) frames.push(frame(chunk, choice, { content: text }, null))
      frames.push(frame(chunk, choice, {}, finishReason))
      return frames
    }
    // stream 模式：把嗅探器残料（半个标记 / 未闭合块）吐完
    const leftover = trimOutgoing(st, st.mid.flush())
    if (leftover) frames.push(frame(chunk, choice, { content: leftover }, null))
    st.tailWs = ""
    if (st.mid.hasResult()) {
      const { calls } = st.mid.take()
      if (calls.length > 0 && !dropCalls) {
        frames.push(frame(chunk, choice, { tool_calls: openAiToolCalls(calls, st.emittedCalls) }, null))
        st.emittedCalls += calls.length
      }
    }
    frames.push(frame(chunk, choice, {}, st.emittedCalls > 0 ? "tool_calls" : st.finishSeen ?? "stop"))
    return frames
  }

  /** 正文首尾空白归一（对齐整段解析的 trim）：开头空白丢掉，尾部空白先扣住、流尾再丢 */
  const trimOutgoing = (st, text) => {
    if (!text) return ""
    if (st.leading) {
      text = text.replace(/^\s+/, "")
      if (!text) return ""
      st.leading = false
    }
    text = st.tailWs + text
    st.tailWs = ""
    const m = /^(.*?)(\s*)$/s.exec(text)
    st.tailWs = m[2]
    return m[1]
  }

  const processChunk = (chunk) => {
    if (!chunk || typeof chunk !== "object" || !Array.isArray(chunk.choices) || chunk.choices.length === 0) return [chunk]
    const out = []
    let changed = false
    for (const choice of chunk.choices) {
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0
      const delta = choice?.delta && typeof choice.delta === "object" ? choice.delta : {}
      const finish = choice?.finish_reason ?? null
      const piece = typeof delta.content === "string" ? delta.content : ""
      const restDelta = { ...delta }
      if ("content" in restDelta) delete restDelta.content

      let st = state.get(choiceIndex)

      // 正文：开头疑似工具调用先缓冲 → 判普通文本后直通，中途块由嗅探器增量抓取
      let outText = ""
      let outCalls = []
      if (piece !== "") {
        if (!st) {
          st = { mode: "undecided", buffer: "", mid: null, emittedCalls: 0, finishSeen: null, leading: true, tailWs: "" }
          state.set(choiceIndex, st)
        }
        changed = true
        if (st.mode === "undecided") {
          st.buffer += piece
          if (st.buffer.trim() === "") {
            // 只有空白：还没法定
          } else if (looksLikeToolCallStart(st.buffer)) {
            // 疑似工具调用开头：继续缓冲
          } else {
            st.mode = "stream"
            st.mid = createMidTextExtractor(tools)
            outText = st.mid.push(st.buffer)
            st.buffer = ""
            if (st.mid.hasResult()) outCalls = st.mid.take().calls
          }
        } else {
          outText = st.mid.push(piece)
          if (st.mid.hasResult()) outCalls = st.mid.take().calls
        }
      }

      if (outText !== "" && st) outText = trimOutgoing(st, outText)
      const deltaOut = { ...restDelta }
      if (outText !== "") deltaOut.content = outText
      if (outCalls.length > 0 && st && !dropCalls) {
        deltaOut.tool_calls = openAiToolCalls(outCalls, st.emittedCalls)
        st.emittedCalls += outCalls.length
      }
      if (Object.keys(deltaOut).length > 0) {
        out.push(frame(chunk, choice, deltaOut, null))
        changed = true
      } else if (piece === "" && Object.keys(restDelta).length === 0 && finish === null) {
        out.push({ ...chunk, choices: [choice] })
      }

      // finish：开头还在缓冲 / 块没闭合时先扣住，等流尾或块闭合后再发
      if (finish !== null) {
        changed = true
        if (!st) {
          out.push({ ...chunk, choices: [choice] })
        } else if (st.mode === "undecided" || st.mid.inBlock()) {
          st.finishSeen = finish
        } else {
          st.finishSeen = finish
          for (const f of finalizeChoice(chunk, choice, choiceIndex)) out.push(f)
        }
      } else if (st && st.finishSeen !== null && st.mode === "stream" && !st.mid.inBlock()) {
        // 之前扣住的 finish 现在可以补发（块刚闭合）
        for (const f of finalizeChoice(chunk, choice, choiceIndex)) out.push(f)
      }
    }
    if (!changed) return [chunk]
    return out
  }

  const flushAll = (chunk) => {
    const frames = []
    for (const [idx] of state) {
      frames.push(...finalizeChoice(chunk ?? {}, { index: idx }, idx))
    }
    state.clear()
    return frames
  }

  const handleEvent = (controller, raw, sep) => {
    const ending = sep || "\n\n"
    const lines = raw.split(/\r?\n/)
    const dataLines = []
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
    }
    if (dataLines.length === 0) {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    const payload = dataLines.join("\n")
    if (payload.trim() === "[DONE]") {
      for (const f of flushAll({})) controller.enqueue(encoder.encode("data: " + JSON.stringify(f) + "\n\n"))
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    let json
    try {
      json = JSON.parse(payload)
    } catch {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    const frames = processChunk(json)
    if (frames.length === 1 && frames[0] === json) {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    for (const frame of frames) controller.enqueue(encoder.encode("data: " + JSON.stringify(frame) + "\n\n"))
  }

  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
        let match
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const raw = buffer.slice(0, match.index)
          const sep = match[0]
          buffer = buffer.slice(match.index + sep.length)
          handleEvent(controller, raw, sep)
        }
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer) {
          handleEvent(controller, buffer, "")
          buffer = ""
        }
        for (const f of flushAll({})) controller.enqueue(encoder.encode("data: " + JSON.stringify(f) + "\n\n"))
      },
    }),
  )
}


export async function restoreTextBridgeResponse(res, { wantsStream = false, tools = null, dropCalls = false } = {}) {
  if (!res || !res.body) return res
  const contentType = res.headers.get("content-type") ?? ""
  const looksSse =
    /event-stream/i.test(contentType) ||
    (wantsStream && !/json/i.test(contentType) && (!contentType || /text\/plain/i.test(contentType)))
  if (looksSse) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    if (!/event-stream/i.test(headers.get("content-type") ?? "")) {
      headers.set("content-type", "text/event-stream; charset=utf-8")
    }
    return new Response(restoreTextBridgeSseStream(res.body, tools, { dropCalls }), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return res
  }
  const restored = restoreTextBridgeCompletion(json, tools, { dropCalls })
  if (restored === json) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(JSON.stringify(restored), { status: res.status, statusText: res.statusText, headers })
}
