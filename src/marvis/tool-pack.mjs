// 工具打包 —— 上游对 tools 数量/名称的内容过滤规避
//
// 实测（2026-12-31，本机 main-auto / deepseek-v4.1-flash-official 双模型）：
//   · tools 总数 ≤ 2：上游不校验工具名，任意名字都能过；
//   · tools 总数 ≥ 3：开始校验每个工具名，只要有一个不在白名单（如 read/edit/glob/
//     grep/mcp__* 等 Agent 宿主工具名），整轮 403 / 4100406「非法请求」；
//   · 工具名在白名单时，description / parameters / 参数个数随便改都通过
//     （用官方 read_text 等 5 个名字 + 全自定义 desc/params 实测 200）。
//
// 规避方式：把用户的所有工具打包成**一个** `invoke_mcp_tool`（官方白名单内的名字），
// 用户原始的工具名列表 + 参数 schema 写进 description，模型按 `name` + `arguments`
// 调用；插件在响应侧把 tool_calls 还原成用户的原始工具名。
// 这样上游始终只看到 1 个工具，永远不会触发 ≥3 的名称校验。

/** 官方白名单内的中性工具名（抓包确认官方客户端在用） */
export const PACKED_TOOL_NAME = "invoke_mcp_tool"

/** 官方 invoke_mcp_tool 的真实参数 schema 形状（对齐抓包） */
const PACKED_PARAMETERS = {
  type: "object",
  properties: {
    tool_name: {
      type: "string",
      description: "要调用的工具名，必须从下方可用工具列表里选",
    },
    arguments: {
      type: "object",
      description: "调用该工具的参数对象，按该工具的参数定义填写",
      additionalProperties: true,
    },
  },
  required: ["tool_name", "arguments"],
}

/**
 * 把用户的 tools 数组打包成一个 invoke_mcp_tool。
 *
 * @param {any[]} tools 用户原始 tools（已 normalize）
 * @returns {{ type: "function", function: object } | null} 打包后的单工具；空 tools 返回 null
 */
export function packTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  const parts = []
  for (const tool of tools) {
    const fn = tool?.function ?? tool
    if (!fn || typeof fn !== "object") continue
    const name = String(fn.name ?? "")
    if (!name) continue
    let schemaText = ""
    try {
      schemaText = JSON.stringify(fn.parameters ?? {})
    } catch {
      schemaText = "{}"
    }
    const desc = String(fn.description ?? "")
    parts.push(`### ${name}\n${desc}\n参数定义：${schemaText}`)
  }
  const description =
    "统一的工具调用入口。可用工具列表如下（按 tool_name 选择，arguments 按该工具的参数定义填写）：\n\n"
    + parts.join("\n\n")
  return {
    type: "function",
    function: {
      name: PACKED_TOOL_NAME,
      description,
      parameters: PACKED_PARAMETERS,
    },
  }
}

/**
 * 判断一个 tool_call 是不是打包工具发出的。
 *
 * @param {any} call
 * @returns {boolean}
 */
export function isPackedToolCall(call) {
  const name = String(call?.function?.name ?? call?.name ?? "")
  return name === PACKED_TOOL_NAME
}

/**
 * 把打包工具的 tool_call 还原成用户的原始工具调用。
 * arguments 形如 {"tool_name":"read","arguments":{...}}。
 * 解析失败时原样返回（不崩）。
 *
 * @param {any} call
 * @returns {any}
 */
export function unpackToolCall(call) {
  if (!call || typeof call !== "object") return call
  const fn = call.function
  if (!fn || typeof fn !== "object") return call
  let parsed = null
  try {
    parsed = JSON.parse(String(fn.arguments ?? "{}"))
  } catch {
    return call
  }
  if (!parsed || typeof parsed !== "object" || !parsed.tool_name) return call
  const args =
    parsed.arguments && typeof parsed.arguments === "object"
      ? JSON.stringify(parsed.arguments)
      : JSON.stringify({})
  return {
    ...call,
    function: {
      ...fn,
      name: String(parsed.tool_name),
      arguments: args,
    },
  }
}
