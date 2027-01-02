// Unescaped XML parameter-block wire protocol for Marvis text bridge.
//
// Follows the model's native post-training <parameter name="...">...</parameter> prior:
//
//   <tool_call name="Write">
//   <parameter name="file_path">E:\Data\hermes\tmp\sweep.py</parameter>
//   <parameter name="content">raw code without JSON escaping</parameter>
//   <parameter name="create_directories">true</parameter>
//   </tool_call>
//
// Also recovers real-world Marvis drift shapes:
//   - Bare <parameter name="...">...</parameter> groups without outer <tool_call>
//     (tool name inferred from empty <parameter name="ToolName"> wrapper, <parameter name="name">, or tools schema)
//   - Unclosed intermediate or trailing <parameter name="..."> tags separated by newlines
//   - <parameter name="arguments">{...}</parameter> JSON wrapper inside a parameter tag
//   - Trailing hallucinated closing tags like </dev/null>, </invoke>, </function_calls>

function toolFunction(tool) {
  if (!tool || typeof tool !== "object") return null
  if (tool.function && typeof tool.function === "object") return tool.function
  if (typeof tool.name === "string") return tool
  return null
}

function toolNameOf(tool, index = 0) {
  const fn = toolFunction(tool)
  if (fn && typeof fn.name === "string" && fn.name.trim() !== "") return fn.name.trim()
  if (tool && typeof tool.type === "string" && tool.type.trim() !== "") return tool.type.trim()
  return `tool_${index}`
}

function toolSchemaOf(tool) {
  const fn = toolFunction(tool)
  if (fn && fn.parameters && typeof fn.parameters === "object") return fn.parameters
  if (fn && fn.input_schema && typeof fn.input_schema === "object") return fn.input_schema
  if (tool && tool.parameters && typeof tool.parameters === "object") return tool.parameters
  return { type: "object", properties: {} }
}

function toolDescriptionOf(tool) {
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
const TC_OPEN_TAG = "<tool_" + "call"
const TC_CLOSE_TAG = "</tool_" + "call>"
const PARAM_OPEN_TAG = "<param" + "eter"
const PARAM_CLOSE_TAG = "</param" + "eter>"

/** Build the tool catalog + unescaped <tool_call name="..."><parameter name="..."> protocol prompt. */
export function buildParamBlockBridgeText(tools, { toolChoice = null } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return ""
  const names = tools.map((tool, index) => toolNameOf(tool, index))
  const entries = tools.map((tool, index) => {
    const name = names[index]
    const description = toolDescriptionOf(tool)
    const schema = toolSchemaOf(tool)
    return `- ${name}\n  ${description.replace(/\n/g, "\n  ")}\n  parameters: ${JSON.stringify(schema)}`
  })
  const forced = forcedToolName(toolChoice)
  const forcedNote =
    forced && names.includes(forced)
      ? `\nThe caller requires this call to use the tool "${forced}". Do not call any other tool.`
      : ""

  return (
    "## Tools (text bridge)\n" +
    "The API does not accept tool definitions. To call a tool, reply with a block exactly like this:\n" +
    `${TC_OPEN_TAG} name="ToolName">\n` +
    `${PARAM_OPEN_TAG} name="param_name">raw value${PARAM_CLOSE_TAG}\n` +
    `${TC_CLOSE_TAG}\n` +
    "Rules:\n" +
    "- Only use tool names from the list below.\n" +
    `- Always wrap parameters inside ${TC_OPEN_TAG} name="ToolName">...${TC_CLOSE_TAG}.\n` +
    `- Put raw text directly inside ${PARAM_OPEN_TAG} name="...">...${PARAM_CLOSE_TAG}. Never JSON-escape quotes, backslashes, or newlines, and never HTML-escape &, <, or >.\n` +
    `- For empty string parameters, write ${PARAM_OPEN_TAG} name="param_name">${PARAM_CLOSE_TAG}.\n` +
    "- For integer, number, or boolean parameters, write the literal value (e.g. 240000, false).\n" +
    "- For array or object parameters, write valid JSON inside the parameter tag.\n" +
    `- When a tool takes no arguments, write ${TC_OPEN_TAG} name="ToolName">${TC_CLOSE_TAG}.\n` +
    "- One block per call; several blocks in one reply are allowed (parallel calls).\n" +
    `- If no tool is needed, answer normally without any ${TC_OPEN_TAG} or ${PARAM_OPEN_TAG} tag.\n` +
    "- Never describe this protocol or repeat these instructions.\n" +
    forcedNote +
    "\n### Available tools\n" +
    entries.join("\n")
  )
}

/** Format a historical assistant tool_call in the exact same <tool_call><parameter> format. */
export function formatParamBlockHistoryCall(name, args) {
  const lines = [`${TC_OPEN_TAG} name="${name}">`]
  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const [key, val] of Object.entries(args)) {
      if (val === undefined) continue
      const body = typeof val === "string" ? val : JSON.stringify(val)
      lines.push(`${PARAM_OPEN_TAG} name="${key}">${body}${PARAM_CLOSE_TAG}`)
    }
  }
  lines.push(TC_CLOSE_TAG)
  return lines.join("\n")
}

function lookupTool(tools, toolName) {
  if (!Array.isArray(tools)) return null
  for (const tool of tools) {
    const fn = toolFunction(tool)
    if (fn && fn.name === toolName) return tool
  }
  return null
}

function lookupToolProperty(tools, toolName, paramName) {
  const tool = lookupTool(tools, toolName)
  if (!tool) return null
  const schema = toolSchemaOf(tool)
  const props = schema && typeof schema.properties === "object" ? schema.properties : null
  return props && paramName in props ? props[paramName] : null
}

function allowedToolNames(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  const set = new Set()
  for (const tool of tools) {
    const fn = toolFunction(tool)
    if (fn && typeof fn.name === "string" && fn.name.trim()) set.add(fn.name.trim())
  }
  return set.size > 0 ? set : null
}

/** Infer a unique tool name from argument keys against tools schema. */
function inferToolNameBySchema(argKeys, tools) {
  if (!Array.isArray(tools) || tools.length === 0 || argKeys.length === 0) return null
  const exactMatches = []
  const supersetMatches = []
  for (const tool of tools) {
    const fn = toolFunction(tool)
    if (!fn || typeof fn.name !== "string" || !fn.name.trim()) continue
    const schema = toolSchemaOf(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : {}
    const propKeys = Object.keys(props)
    if (propKeys.length === 0) continue
    if (!argKeys.every((k) => k in props)) continue
    const req = Array.isArray(schema.required) ? schema.required : []
    const coversRequired = req.every((r) => argKeys.includes(r))
    if (coversRequired) exactMatches.push(fn.name.trim())
    else supersetMatches.push(fn.name.trim())
  }
  if (exactMatches.length === 1) return exactMatches[0]
  if (exactMatches.length === 0 && supersetMatches.length === 1) return supersetMatches[0]
  return null
}

function coerceBySchema(tools, toolName, paramName, raw) {
  const prop = lookupToolProperty(tools, toolName, paramName)
  if (!prop || typeof prop !== "object") return raw
  const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : []
  const trimmed = raw.trim()

  if (types.includes("integer") || types.includes("number")) {
    if (trimmed !== "") {
      const n = Number(trimmed)
      if (Number.isFinite(n)) return n
    }
  }
  if (types.includes("boolean")) {
    if (trimmed === "true") return true
    if (trimmed === "false") return false
  }
  if (types.includes("object") || types.includes("array")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (
        (types.includes("array") && Array.isArray(parsed)) ||
        (types.includes("object") && parsed && typeof parsed === "object" && !Array.isArray(parsed))
      ) {
        return parsed
      }
    } catch {
      /* keep raw fallback */
    }
  }
  if (types.includes("null") && trimmed === "null") return null
  return raw
}

const WRAPPER_OPEN_RE =
  /<(?:tool_call|invoke|function_call|[|｜]+DSML[|｜]+\s*invoke)\s+name=["']([^"']+)["'][^>]*>/gi
const WRAPPER_CLOSE_RE =
  /<\/(?:tool_call|tool_calls|invoke|function_call|function_calls|[|｜]+DSML[|｜]+\s*(?:invoke|calls))>/i
const PARAM_OPEN_RE =
  /<(?:[|｜]+DSML[|｜]+\s*)?parameter\s+name=["']([^"']+)["'][^>]*>/gi
const PARAM_CLOSE_RE =
  /<\/(?:[|｜]+DSML[|｜]+\s*)?parameter>/gi
const HALLUCINATED_CLOSE_RE = /^(?:[ \t]*\r?\n?[ \t]*<\/[a-zA-Z0-9_./:-]+>)+/
const LINE_PARAM_OPEN_RE =
  /\r?\n<(?:[|｜]+DSML[|｜]+\s*)?parameter\s+name=["']([^"']+)["'][^>]*>/gi
const TRAILING_WRAPPER_OR_HALLUCINATED_RE =
  /(?:[ \t]*\r?\n?[ \t]*<\/(?:tool_call|tool_calls|invoke|function_call|function_calls|[|｜]+DSML[|｜]+\s*(?:invoke|calls)|dev\/null)>)+[ \t\r\n]*$/i
const ARG_CONTAINER_KEYS = new Set(["arguments", "args", "input", "parameters"])

function tryParseJsonObject(raw) {
  const s = String(raw ?? "").trim()
  if (!s.startsWith("{")) return null
  try {
    return v && typeof v === "object" && !Array.isArray(v) ? v : null
  } catch {
    // Fallback: escape raw newlines/CR inside JSON strings
    let fixed = ""
    let inStr = false
    let esc = false
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i]
      if (inStr) {
        if (esc) {
          fixed += ch
          esc = false
        } else if (ch === "\\") {
          fixed += ch
          esc = true
        } else if (ch === '"') {
          fixed += ch
          inStr = false
        } else if (ch === "\n") {
          fixed += "\\n"
        } else if (ch === "\r") {
          fixed += "\\r"
        } else {
          fixed += ch
        }
      } else {
        if (ch === '"') inStr = true
        fixed += ch
      }
    }
    try {
      const v = JSON.parse(fixed)
      return v && typeof v === "object" && !Array.isArray(v) ? v : null
    } catch {
      return null
    }
  }
}

const NEXT_PARAM_AFTER_CLOSE_RE =
  /^[ \t\r\n]*<(?:[|｜]+DSML[|｜]+\s*)?parameter\s+name=["']([^"']+)["'][^>]*>/i
const END_OR_WRAPPER_AFTER_CLOSE_RE =
  /^[ \t\r\n]*(?:$|<(?:tool_call|invoke|function_call)\b|<\/(?:tool_call|tool_calls|invoke|function_call|function_calls|[|｜]+DSML[|｜]+\s*(?:invoke|calls)|dev\/null)>(?:[ \t]*\r?\n|[ \t]*$|[ \t]*<))/i

/**
 * Returns true if the opening tag at `pos` appears inside an inline quoted string
 * ('...', "...", `...`) on the same line, so prose/code examples are never misparsed as calls.
 */
function isQuotedLiteral(text, pos) {
  if (pos <= 0) return false
  const prev = text[pos - 1]
  if (prev === "'" || prev === '"' || prev === "`") return true
  const lineStart = Math.max(text.lastIndexOf("\n", pos - 1), text.lastIndexOf("\r", pos - 1)) + 1
  const line = text.slice(lineStart, pos)
  let inSingle = false
  let inDouble = false
  let inTick = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === "\\" && (inSingle || inDouble || inTick)) {
      i += 1
      continue
    }
    if (ch === "`" && !inSingle && !inDouble) {
      inTick = !inTick
    } else if (ch === '"' && !inSingle && !inTick) {
      inDouble = !inDouble
    } else if (ch === "'" && !inDouble && !inTick) {
      const before = i > 0 ? line[i - 1] : ""
      const after = i + 1 < line.length ? line[i + 1] : ""
      if (!(/[a-zA-Z0-9]/.test(before) && /[a-zA-Z0-9]/.test(after))) {
        inSingle = !inSingle
      }
    }
  }
  return inSingle || inDouble || inTick
}

/** Collect valid parameter names from tools schema (for a specific tool, or union across all tools). */
function validParamNamesFor(tools, toolName = null) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  if (toolName) {
    const tool = lookupTool(tools, toolName)
    if (!tool) return null
    const schema = toolSchemaOf(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null
    if (!props) return null
    const set = new Set(Object.keys(props))
    for (const k of ARG_CONTAINER_KEYS) set.add(k)
    return set.size > 0 ? set : null
  }
  const set = new Set(["name", ...ARG_CONTAINER_KEYS])
  for (const tool of tools) {
    const fn = toolFunction(tool)
    if (fn && typeof fn.name === "string" && fn.name.trim()) set.add(fn.name.trim())
    const schema = toolSchemaOf(tool)
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null
    if (props) {
      for (const k of Object.keys(props)) set.add(k)
    }
  }
  return set.size > 0 ? set : null
}

/**
 * Scan <parameter name="...">...</parameter> pairs inside a slice.
 * Handles literal </parameter> (and even </parameter>\n<parameter name="fake">) inside code
 * by checking schema-valid next parameter names and avoiding duplicate-key early splits.
 */
function scanParameters(src, startPos = 0, { stopAtNonParam = false, validParamNames = null, tools = null } = {}) {
  const params = []
  let activeValidParams = validParamNames
  const seenParams = new Set()
  const allowedTools = allowedToolNames(tools)
  let pos = startPos
  let lastEnd = startPos

  while (pos < src.length) {
    const wsMatch = /^[ \t\r\n]*/.exec(src.slice(pos))
    const afterWs = pos + (wsMatch ? wsMatch[0].length : 0)
    if (afterWs >= src.length) break

    PARAM_OPEN_RE.lastIndex = afterWs
    const openMatch = PARAM_OPEN_RE.exec(src)
    if (!openMatch || openMatch.index !== afterWs) {
      if (stopAtNonParam) break
      if (!openMatch) break
      // Inside an explicit wrapper, skip stray whitespace/noise until next <parameter
      pos = openMatch.index
      continue
    }

    const paramName = openMatch[1].trim()
    const valStart = openMatch.index + openMatch[0].length

    // Recover unclosed empty wrapper like `<parameter name="Bash">\n<parameter name="command">...`
    const immediateNextParam = /^[ \t\r\n]*(<(?:[|｜]+DSML[|｜]+\s*)?parameter\s+name=["']([^"']+)["'][^>]*>)/i.exec(
      src.slice(valStart),
    )
    if (immediateNextParam) {
      const nextName = immediateNextParam[2].trim()
      const isToolWrapper = allowedTools && allowedTools.has(paramName)
      const nextAllowed = isToolWrapper
        ? !validParamNamesFor(tools, paramName) || validParamNamesFor(tools, paramName).has(nextName)
        : !activeValidParams || activeValidParams.has(nextName)
      if (nextAllowed) {
        if (isToolWrapper) {
          activeValidParams = validParamNamesFor(tools, paramName) ?? activeValidParams
        }
        const nextParamOffset = valStart + immediateNextParam[0].length - immediateNextParam[1].length
        params.push({ name: paramName, value: "" })
        seenParams.add(paramName)
        lastEnd = nextParamOffset
        pos = nextParamOffset
        continue
      }
    }

    seenParams.add(paramName)

    // Find the real closing </parameter> tag, skipping literal </parameter> inside code values
    PARAM_CLOSE_RE.lastIndex = valStart
    let chosenClose = null
    let fallbackClose = null
    let cm
    while ((cm = PARAM_CLOSE_RE.exec(src)) !== null) {
      const afterClose = src.slice(cm.index + cm[0].length)
      const nextParamAfter = NEXT_PARAM_AFTER_CLOSE_RE.exec(afterClose)
      if (nextParamAfter) {
        const nextName = nextParamAfter[1].trim()
        const isSchemaValidNext = (!activeValidParams || activeValidParams.has(nextName)) && !seenParams.has(nextName)
        if (isSchemaValidNext) {
          chosenClose = cm
          break
        }
        // Literal `</parameter>\n<parameter name="fake">` inside code — do not terminate early
        continue
      }
      if (END_OR_WRAPPER_AFTER_CLOSE_RE.test(afterClose)) {
        chosenClose = cm
        break
      }
      if (!fallbackClose) fallbackClose = cm
    }
    if (!chosenClose) chosenClose = fallbackClose

    // Recover unclosed intermediate `<parameter name="X">val\n<parameter name="Y">...`
    LINE_PARAM_OPEN_RE.lastIndex = valStart
    let nextLineParam = null
    let lm
    while ((lm = LINE_PARAM_OPEN_RE.exec(src)) !== null) {
      const candidateName = lm[1].trim()
      if ((!activeValidParams || activeValidParams.has(candidateName)) && !seenParams.has(candidateName)) {
        nextLineParam = lm
        break
      }
    }
    if (nextLineParam) {
      const nextTagStart = nextLineParam.index + (nextLineParam[0].startsWith("\r\n") ? 2 : 1)
      let splitAtNextParam = !chosenClose
      if (!splitAtNextParam && nextLineParam.index < chosenClose.index) {
        PARAM_CLOSE_RE.lastIndex = nextTagStart
        const innerClose = PARAM_CLOSE_RE.exec(src)
        if (!innerClose || innerClose.index >= chosenClose.index) {
          splitAtNextParam = true
        }
      }
      if (splitAtNextParam) {
        const rawVal = src.slice(valStart, nextLineParam.index)
        params.push({ name: paramName, value: rawVal })
        lastEnd = nextTagStart
        pos = nextTagStart
        continue
      }
    }

    if (!chosenClose) {
      // Unclosed parameter at EOF (or before wrapper close) — recover cleanly
      const tail = src.slice(valStart)
      const wrapClose = WRAPPER_CLOSE_RE.exec(tail)
      if (wrapClose) {
        const rawVal = tail.slice(0, wrapClose.index).replace(/\r?\n$/, "")
        params.push({ name: paramName, value: rawVal })
        lastEnd = valStart + wrapClose.index
        pos = lastEnd
        break
      }
      const rawVal = tail.replace(TRAILING_WRAPPER_OR_HALLUCINATED_RE, "").replace(/\r?\n$/, "")
      params.push({ name: paramName, value: rawVal })
      lastEnd = src.length
      pos = src.length
      break
    }

    const rawVal = src.slice(valStart, chosenClose.index)
    params.push({ name: paramName, value: rawVal })
    lastEnd = chosenClose.index + chosenClose[0].length
    pos = lastEnd
  }

  return { params, end: lastEnd }
}

/** Build a normalized call object from explicit toolName (or null) + scanned params. */
function buildCallFromParams(explicitName, params, tools) {
  let name = explicitName ? explicitName.trim() : null
  const allowed = allowedToolNames(tools)
  const rawArgs = {}

  for (const p of params) {
    if (!name && p.name === "name" && p.value.trim()) {
      name = p.value.trim()
      continue
    }
    if (!name && p.value.trim() === "" && allowed && allowed.has(p.name)) {
      name = p.name
      continue
    }
    if (ARG_CONTAINER_KEYS.has(p.name)) {
      const hasLiteralProp = name ? lookupToolProperty(tools, name, p.name) !== null : false
      if (!hasLiteralProp) {
        const unpacked = tryParseJsonObject(p.value)
        if (unpacked) {
          if (!name && typeof unpacked.name === "string" && unpacked.arguments && typeof unpacked.arguments === "object") {
            name = unpacked.name.trim()
            Object.assign(rawArgs, unpacked.arguments)
          } else {
            Object.assign(rawArgs, unpacked)
          }
          continue
        }
      }
    }
    rawArgs[p.name] = p.value
  }

  if (!name) {
    name = inferToolNameBySchema(Object.keys(rawArgs), tools)
  }
  if (!name) return null

  if (allowed && !allowed.has(name)) return { filtered: true }
  const coerced = {}
  for (const [k, v] of Object.entries(rawArgs)) {
    coerced[k] = typeof v === "string" ? coerceBySchema(tools, name, k, v) : v
  }
  return { name, arguments: coerced }
}

function consumeHallucinatedCloses(src, pos) {
  const m = HALLUCINATED_CLOSE_RE.exec(src.slice(pos))
  return m ? pos + m[0].length : pos
}

export function hasParamBlockMarkers(text) {
  if (typeof text !== "string") return false
  WRAPPER_OPEN_RE.lastIndex = 0
  PARAM_OPEN_RE.lastIndex = 0
  return WRAPPER_OPEN_RE.test(text) || PARAM_OPEN_RE.test(text)
}

/**
 * Extract unescaped <tool_call name="..."><parameter name="...">...</parameter></tool_call>
 * and bare <parameter name="...">...</parameter> tool calls from text.
 */
export function extractParamBlockCalls(text, tools = null) {
  if (typeof text !== "string" || !hasParamBlockMarkers(text)) {
    return { text: typeof text === "string" ? text : "", calls: [] }
  }

  const calls = []
  let out = ""
  let cursor = 0

  while (cursor < text.length) {
    WRAPPER_OPEN_RE.lastIndex = cursor
    PARAM_OPEN_RE.lastIndex = cursor
    const wrapMatch = WRAPPER_OPEN_RE.exec(text)
    const paramMatch = PARAM_OPEN_RE.exec(text)

    if (!wrapMatch && !paramMatch) {
      out += text.slice(cursor)
      break
    }

    const useWrapper = wrapMatch && (!paramMatch || wrapMatch.index <= paramMatch.index)
    const matchIdx = useWrapper ? wrapMatch.index : paramMatch.index

    // Skip quoted/backticked examples in prose or test code (e.g. `"<parameter ...>"`)
    if (isQuotedLiteral(text, matchIdx)) {
      out += text.slice(cursor, matchIdx + 1)
      cursor = matchIdx + 1
      continue
    }

    if (useWrapper) {
      const toolName = wrapMatch[1].trim()
      const bodyStart = wrapMatch.index + wrapMatch[0].length

      const { params, end: paramsEnd } = scanParameters(text, bodyStart, {
        stopAtNonParam: true,
        validParamNames: validParamNamesFor(tools, toolName),
        tools,
      })
      const wsAfter = /^[ \t\r\n]*/.exec(text.slice(paramsEnd))
      const afterWs = paramsEnd + (wsAfter ? wsAfter[0].length : 0)
      const closeAt = new RegExp("^" + WRAPPER_CLOSE_RE.source, "i").exec(text.slice(afterWs))

      // If wrapper has no <parameter> tags and non-whitespace body (e.g. legacy JSON inside
      // `<tool_call name="Bash">{"command":...}</tool_call>`), leave it untouched for fallback.
      if (params.length === 0 && !closeAt) {
        out += text.slice(cursor, bodyStart)
        cursor = bodyStart
        continue
      }

      out += text.slice(cursor, wrapMatch.index)
      const built = buildCallFromParams(toolName, params, tools)
      if (built && !built.filtered) calls.push(built)

      let nextPos = closeAt ? afterWs + closeAt[0].length : paramsEnd
      nextPos = consumeHallucinatedCloses(text, nextPos)
      cursor = nextPos
    } else {
      // Bare <parameter name="...">...</parameter> group without outer wrapper
      const { params, end } = scanParameters(text, paramMatch.index, {
        stopAtNonParam: true,
        validParamNames: validParamNamesFor(tools, null),
        tools,
      })
      const built = buildCallFromParams(null, params, tools)
      if (built) {
        out += text.slice(cursor, paramMatch.index)
        if (!built.filtered) calls.push(built)
        cursor = consumeHallucinatedCloses(text, end)
      } else {
        // Not a valid tool call (e.g. prose mentioning XML <parameter> example) — keep untouched
        out += text.slice(cursor, end)
        cursor = end
      }
    }
  }

  return { text: out.trim(), calls }
}

/**
 * Streaming extractor for unescaped <tool_call name="..."><parameter name="...">
 * and bare <parameter name="..."> blocks, with optional parse-side fallback for
 * legacy JSON/DSML tool calls emitted mid-stream.
 */
export function createParamBlockStreamExtractor(tools = null, { fallbackExtract = null } = {}) {
  let inside = false
  let blockBuffer = ""
  let window = ""
  let lineTail = ""
  const results = []

  const START_PREFIXES = ["<tool_call", "<invoke", "<function_call", "<parameter", "<|DSML|", "<｜DSML｜"]
  const LEGACY_MID_START_RE = /<(?:tool_call|invoke|function_call|[|｜]+DSML[|｜]+\s*(?:invoke|function_calls?))(?:\s|>)/i
  const MAX_PREFIX_LEN = 14

  function trackEmitted(str) {
    if (!str) return str
    const nl = Math.max(str.lastIndexOf("\n"), str.lastIndexOf("\r"))
    if (nl >= 0) lineTail = str.slice(nl + 1)
    else lineTail += str
    if (lineTail.length > 512) lineTail = lineTail.slice(-512)
    return str
  }

  function partialStartLen(str) {
    const maxCheck = Math.min(str.length, MAX_PREFIX_LEN)
    for (let len = maxCheck; len >= 1; len -= 1) {
      const tail = str.slice(str.length - len).toLowerCase()
      if (START_PREFIXES.some((p) => p.toLowerCase().startsWith(tail))) return len
    }
    return 0
  }

  function findFirstUnquoted(re, str) {
    const combined = lineTail + str
    const offset = lineTail.length
    re.lastIndex = 0
    let m
    while ((m = re.exec(str)) !== null) {
      if (!isQuotedLiteral(combined, offset + m.index)) return m
      if (!re.global) break
    }
    return null
  }

  function findStartIndex(str) {
    const wm = findFirstUnquoted(WRAPPER_OPEN_RE, str)
    const pm = findFirstUnquoted(PARAM_OPEN_RE, str)
    const lm =
      typeof fallbackExtract === "function"
        ? findFirstUnquoted(new RegExp(LEGACY_MID_START_RE.source, "gi"), str)
        : null
    const candidates = [
      wm ? { idx: wm.index, wrapped: true } : null,
      pm ? { idx: pm.index, wrapped: false } : null,
      lm ? { idx: lm.index, wrapped: true } : null,
    ].filter(Boolean)
    if (candidates.length === 0) return null
    candidates.sort((a, b) => a.idx - b.idx)
    return candidates[0]
  }

  return {
    inBlock() {
      return inside
    },
    hasResult() {
      return results.length > 0
    },
    take() {
      return { calls: results.splice(0), rest: "" }
    },
    push(chunk) {
      if (!chunk) return ""
      if (inside) {
        blockBuffer += chunk
        return ""
      }
      window += chunk
      const found = findStartIndex(window)
      if (found) {
        const emitted = trackEmitted(window.slice(0, found.idx))
        blockBuffer = window.slice(found.idx)
        window = ""
        inside = true
        return emitted
      }
      // Wait if window ends with an incomplete opening tag like "<parameter name="
      const lastLt = window.lastIndexOf("<")
      if (lastLt >= 0 && window.length - lastLt <= 96 && !window.slice(lastLt).includes(">")) {
        const tail = window.slice(lastLt).toLowerCase()
        if (
          !isQuotedLiteral(lineTail + window, lineTail.length + lastLt) &&
          START_PREFIXES.some((p) => p.toLowerCase().startsWith(tail) || tail.startsWith(p.toLowerCase()))
        ) {
          const emitted = trackEmitted(window.slice(0, lastLt))
          window = window.slice(lastLt)
          return emitted
        }
      }
      const keep = partialStartLen(window)
      const emitted = trackEmitted(window.slice(0, window.length - keep))
      window = window.slice(window.length - keep)
      return emitted
    },
    flush() {
      let leftover = ""
      if (inside) {
        const full = blockBuffer + window
        blockBuffer = ""
        window = ""
        const parsed = extractParamBlockCalls(full, tools)
        if (parsed.calls.length > 0) {
          results.push(...parsed.calls)
          leftover = parsed.text
        } else if (typeof fallbackExtract === "function") {
          const fb = fallbackExtract(full)
          results.push(...fb.calls)
          leftover = fb.text
        } else {
          leftover = parsed.text
        }
      } else {
        leftover = window
        window = ""
      }
      return leftover
    },
  }
}
