import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"
import {
  HELLO_SYSTEM,
  prepareTextBridgeRequest,
  extractTextBridgeCalls,
  restoreTextBridgeCompletion,
  restoreTextBridgeResponse,
} from "../src/marvis/text-bridge.mjs"

const MODEL = "main-auto"
const TOOL_POWERSHELL = {
  type: "function",
  function: {
    name: "PowerShell",
    description: "执行 PowerShell 命令",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        description: { type: "string" },
        timeout: { type: "integer" },
      },
      required: ["command"],
    },
  },
}
const POWERSHELL_COMMAND = String.raw`$env:HTTPS_PROXY=""; $env:HTTP_PROXY=""; gcloud compute instances describe demo-instance --zone=us-central1-a --project=demo-project-id --format="yaml(metadata,status,networkInterfaces[0].accessConfigs[0].natIP,tags)" 2>&1 | Out-String; "=== PROJECT METADATA ==="; gcloud compute project-info describe --project=demo-project-id --format="yaml(commonInstanceMetadata)" 2>&1 | Out-String`
const POWERSHELL_SAMPLE = String.raw`<toolcall>{"name":"PowerShell","arguments":{"command":"${POWERSHELL_COMMAND}","description":"检查实例与项目元数据（OS Login / ssh keys）","timeout":120000}}</toolcall>`
const TOOL_READ = {
  type: "function",
  function: {
    name: "read",
    description: "读文件",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
}
const TOOL_BASH = {
  type: "function",
  function: {
    name: "Bash",
    description: "执行命令",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        description: { type: "string" },
        timeout: { type: "number" },
      },
      required: ["command"],
    },
  },
}
const TOOL_RUN_CODE = {
  type: "function",
  function: {
    name: "run_code",
    description: "跑代码",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string" },
        description: { type: "string" },
      },
      required: ["code", "description"],
    },
  },
}

// ---------------------------------------------------------------------------
// 请求侧：prepareTextBridgeRequest
// ---------------------------------------------------------------------------

test("prepareTextBridgeRequest：system 固定 Hello，原 system 折进前置 user", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
    ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.notEqual(out, json)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, HELLO_SYSTEM)
  assert.equal(out.messages[1].role, "user")
  assert.match(out.messages[1].content, /你是助手/)
  assert.equal(out.messages[2].content, "你好")
  assert.equal(out.tools, undefined)
})

test("prepareTextBridgeRequest：tools 折成协议文本进前置 user，tools / tool_choice 被删", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
    tool_choice: "auto",
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(out.messages[0].content, HELLO_SYSTEM)
  assert.equal(out.messages[1].role, "user")
  assert.match(out.messages[1].content, /## Tools \(text bridge\)/)
  assert.match(out.messages[1].content, /- read/)
  assert.match(out.messages[1].content, /escape every literal double quote/)
  assert.match(out.messages[1].content, /parameters: /)
  assert.equal(out.messages[2].content, "读文件")
  assert.equal(out.tools, undefined)
  assert.equal("tool_choice" in out, false)
})

test("prepareTextBridgeRequest：历史 tool_calls / tool 结果摊平成文本", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "user", content: "读文件" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"/tmp/a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "hello" },
      { role: "user", content: "继续" },
    ],
    tools: [TOOL_READ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(
    out.messages.map((m) => m.role),
    ["system", "user", "user", "assistant", "user", "user"],
  )
  const assistant = out.messages[3]
  assert.equal(assistant.tool_calls, undefined)
  assert.equal(assistant.content, '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>')
  const toolMsg = out.messages[4]
  assert.equal(toolMsg.content, '<tool_result name="read">hello</tool_result>')
  assert.equal(out.messages[5].content, "继续")
})

test("prepareTextBridgeRequest：parallel_tool_calls / functions / function_call / stream_options 一并删除", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    parallel_tool_calls: false,
    functions: [{}],
    function_call: "auto",
    stream_options: { include_usage: true },
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(out.parallel_tool_calls, undefined)
  assert.equal(out.functions, undefined)
  assert.equal(out.function_call, undefined)
  assert.equal(out.stream_options, undefined)
})

test("prepareTextBridgeRequest：tool_choice:none 不注入协议文本，仍删 tools", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    tool_choice: "none",
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user"])
  assert.equal(out.messages[0].content, HELLO_SYSTEM)
  assert.equal(out.messages[1].content, "hi")
  assert.equal(out.tools, undefined)
  assert.equal(out.tool_choice, undefined)
})

test("prepareTextBridgeRequest：Anthropic 形态 tool_choice:{type:none} 同样不注入协议", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    tool_choice: { type: "none" },
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user"])
  assert.equal(out.messages[1].content, "hi")
  assert.equal(out.tools, undefined)
})

test("prepareTextBridgeRequest：历史里 0.20.x 残留的旧协议文本被剥掉，正文保留", () => {
  const legacy =
    "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】\n" +
    "【工具调用协议】\n" +
    "旧版协议正文"
  const json = {
    model: MODEL,
    messages: [
      { role: "system", content: "persona" },
      { role: "user", content: "读文件\n\n" + legacy },
      { role: "assistant", content: [{ type: "text", text: "好的\n\n" + legacy }] },
      { role: "user", content: "继续" },
    ],
    tools: [TOOL_READ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(JSON.stringify(out.messages).includes("【工具调用协议】"), false)
  assert.match(out.messages[1].content, /persona/)
  const userMsg = out.messages.find((m) => m.content === "读文件")
  assert.ok(userMsg, "残留协议被剥掉后正文保留")
  const assistant = out.messages.find((m) => m.role === "assistant")
  assert.equal(assistant.content[0].text, "好的")
  assert.equal(JSON.stringify(out.messages).includes("旧版协议正文"), false)
})

test("prepareTextBridgeRequest：assistant 历史里的 function_call 键被清掉", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "user", content: "读文件" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"/tmp/a.txt"}' } }],
        function_call: { name: "read", arguments: "{}" },
      },
    ],
    tools: [TOOL_READ],
  }
  const out = prepareTextBridgeRequest(json)
  const assistant = out.messages.find((m) => m.role === "assistant")
  assert.equal(assistant.function_call, undefined)
  assert.equal(assistant.tool_calls, undefined)
})

test("prepareTextBridgeRequest：无 messages 原样返回同一对象", () => {
  const json = { model: MODEL }
  assert.equal(prepareTextBridgeRequest(json), json)
})

// ---------------------------------------------------------------------------
// 响应侧：纯函数
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：<tool_call> 块被抽出，正文剥净", () => {
  const { text, calls } = extractTextBridgeCalls(
    '先读一下。\n<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
  )
  assert.equal(text, "先读一下。")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：正文先出现 <tool_call> 字样（引用提交标题）时，后面的真块仍能还原", () => {
  const src =
    "找到了：提交标题是 `fix: 未闭合 <tool_call> 块也能还原成 tool_calls`。先看它改了什么：\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":"git show abc123 --stat","description":"查看改动"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "git show abc123 --stat", description: "查看改动" })
  assert.match(text, /未闭合 <tool_call> 块也能还原成 tool_calls/)
  assert.ok(!text.includes('"name":"Bash"'))
})

test("extractTextBridgeCalls：arguments 是 {name, arguments} 外壳时拆开（2027-01-02 实拍）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"gh pr view 44 --json body","description":"读取 PR 正文"},"name":"Bash"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "gh pr view 44 --json body", description: "读取 PR 正文" })
})

test("extractTextBridgeCalls：单键 arguments 套娃也拆开", () => {
  const src = '<tool_call>{"name":"read","arguments":{"arguments":{"path":"/tmp/a.txt"}}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：arguments 是字符串套娃（JSON 字符串里再包 arguments）也拆开", () => {
  const src = '<tool_call>{"name":"Bash","arguments":"{\\"arguments\\":{\\"command\\":\\"ls\\"}}"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
})

test("extractTextBridgeCalls：未闭合 <tool_call>（缺最外层 }，无闭合标签，2027-01-02 实拍）也能还原", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":"gh pr checks 44 --watch --interval 10","description":"等待 PR 44 的 CI 检查完成","timeout":600000}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, {
    command: "gh pr checks 44 --watch --interval 10",
    description: "等待 PR 44 的 CI 检查完成",
    timeout: 600000,
  })
})

test("extractTextBridgeCalls：JSON 完整但缺 </tool_call> 也能还原", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：未闭合块后面还有正文时正文保留", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}\n后面的话'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.equal(text, "后面的话")
})

test("extractTextBridgeCalls：不是 JSON 的 <tool_call> 文本原样保留", () => {
  const src = "<tool_call>这里不是 JSON，只是提到了标签"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：无 name 块按本轮 tools schema 唯一匹配推断工具名（2027-01-02 实拍）", () => {
  const src = '<tool_call>{"command":"gh issue view 41","description":"查看 issue 41 内容"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "gh issue view 41", description: "查看 issue 41 内容" })
})

test("extractTextBridgeCalls：无 name 块没有 tools 时不猜（原样保留）", () => {
  const src = '<tool_call>{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  // </tool_call> 残留会被 stripOrphanCloseTags 剥掉，块本身原样保留
  assert.equal(text, '<tool_call>{"command":"ls"}')
})

test("extractTextBridgeCalls：无 name 块匹配多个工具时不猜", () => {
  const toolA = {
    type: "function",
    function: { name: "A", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  }
  const toolB = {
    type: "function",
    function: { name: "B", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  }
  const src = '<tool_call>{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [toolA, toolB])
  assert.equal(calls.length, 0)
  assert.equal(text, '<tool_call>{"command":"ls"}')
})

test("extractTextBridgeCalls：未闭合的无 name 块连发（2027-01-02 实拍）按 schema 推断还原", () => {
  const src =
    '<tool_call>{"command":"gh issue view 41 --repo zhuweiyou/magpie-marvis 2>&1 | head -60","description":"查看 issue 41 内容"}\n' +
    '<tool_call>{"command":"cd /demo/proj && grep -n \\"sawCall\\" src/marvis/text-bridge.mjs","description":"定位 sawCall 使用点"}'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[1].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签 <tool_call name=\"Bash\"> + JSON 参数（2027-01-02 实拍）", () => {
  const src =
    '<tool_call name="Bash">{"command":"git diff main...HEAD -- tests/text-bridge.test.mjs","description":"查看测试改动"}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, {
    command: "git diff main...HEAD -- tests/text-bridge.test.mjs",
    description: "查看测试改动",
  })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签带 </tool_call> 闭合也能还原", () => {
  const src = '<tool_call name="Bash">{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls" })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签单引号 name 也能还原", () => {
  const src = "<tool_call name='Bash'>{\"command\":\"ls\"}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls" })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签没有 name 时按本轮 tools schema 推断", () => {
  const src = '<tool_call foo="x">{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：引号里的属性式开标签字面量不当成调用", () => {
  const src = "const s = '<tool_call name=\"Bash\">{\"command\":\"ls\"}</tool_call>'"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：引号字符串里的 <tool_call> 字面量不当成调用（2027-01-02 实拍）", () => {
  const src =
    'test("x", () => {\n' +
    "  const src = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'\n" +
    "})"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：双引号 / 反引号里的 <tool_call> 字面量也不当成调用", () => {
  for (const q of ['"', "`"]) {
    const src = `const s = ${q}<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>${q}`
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 0, q)
    assert.equal(text, src, q)
  }
})

test("extractTextBridgeCalls：引号里未闭合的 <tool_call> 字面量也不当成调用", () => {
  const src = "const s = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}"
  const { calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
})

test("extractTextBridgeCalls：不在引号里的 <tool_call> 块仍正常还原（对照组）", () => {
  const src = '看这个：\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "看这个：")
})

test("extractTextBridgeCalls：正文里测试代码字符串含多个 <tool_call> 字面量时一个都不触发（2027-01-02 实拍）", () => {
  const src = [
    'test("a", () => {',
    "  const src = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'",
    "})",
    'test("b", () => {',
    "  const src = '<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/tmp/a.txt\"}}</tool_call>'",
    "})",
  ].join("\n")
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

// 2027-01-02 实拍：模型在 command 里写含 <tool_call>/</tool_call> 字面量的测试脚本，
// 闭合标签用 indexOf 找会被字符串里的字面量提前截断，整块解析失败。
const SCRIPT_WITH_TAGS =
  "cat > /tmp/check.mjs <<'EOF'\n" +
  "const cases = {\n" +
  '  \'A\': \'<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\',\n' +
  '  \'B\': \'<tool_call name="Bash">{"command":"ls"}</tool_call>\',\n' +
  "}\n" +
  "EOF\n" +
  "node /tmp/check.mjs"

test("extractTextBridgeCalls：JSON 字符串里含 </tool_call> 字面量的闭合块也能还原（2027-01-02 实拍）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    ',"description":"验证"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(calls[0].arguments.description, "验证")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：未闭合块里 JSON 字符串含 </tool_call> 字面量也能还原", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":' + JSON.stringify(SCRIPT_WITH_TAGS) + "}"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：无 name 块里 JSON 字符串含 </tool_call> 字面量按 schema 推断还原", () => {
  const src = '<tool_call>{"command":' + JSON.stringify(SCRIPT_WITH_TAGS) + "}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：含 </tool_call> 字面量的块后正文保留", () => {
  const src =
    "前文\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    "}}</tool_call>\n后文"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "前文\n\n后文")
})

test("extractTextBridgeCalls：引号里的 <tool_call> 字面量 + 后面含 </tool_call> 字面量的真块仍能还原", () => {
  const src =
    "const s = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    "}}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.match(text, /^const s = /)
})

test("extractTextBridgeCalls：JSON 后跟杂字再 </tool_call> 的块不解析（原样保留）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"x"}} extra</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, '<tool_call>{"name":"Bash","arguments":{"command":"x"}} extra')
})

test("extractTextBridgeCalls：合法块尾部重复的 </tool_call> 残留被剥掉（2027-01-02 循环反馈）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>' + "</tool_call>".repeat(5)
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：只有 </tool_call> 重复（没有块）→ text 空、calls 空", () => {
  const src = "</tool_call>".repeat(5)
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：正文里的 </tool_call> 残留剥掉，其余正文保留", () => {
  const src = "先这样。</tool_call>\n</tool_call>后面还有字"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, "先这样。\n后面还有字")
})

test("prepareTextBridgeRequest：历史 assistant content 里的 </tool_call> 残留被清洗，user 内容不动", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "好的。</tool_call></tool_call>" },
      { role: "user", content: "继续 </tool_call>" },
    ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(out.messages[1].content, "hi")
  assert.equal(out.messages[2].content, "好的。")
  assert.equal(out.messages[3].content, "继续 </tool_call>")
})

// ---------------------------------------------------------------------------
// 非法反斜杠转义（issue #50）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：JSON 字符串里的非法反斜杠转义被修复（issue #50 最小复现）", () => {
  const src = String.raw`<tool_call>{"name":"pwsh","arguments":{"command":"cd E:\docs"}}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "pwsh")
  assert.deepEqual(calls[0].arguments, { command: String.raw`cd E:\docs` })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：未闭合块里的正则 \\s 与路径非法转义被修复（issue #50 实拍 A）", () => {
  const src = String.raw`<tool_call>{
  "name": "pwsh",
  "arguments": {
    "command": "cd 'E:\docs\_tmp'\nnode -e \"if(/<tool_call\s+name=|tool_call name=\"/.test(b.text)){}\"",
    "description": "x"
  }
}`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "pwsh")
  const cmd = calls[0].arguments.command
  assert.ok(cmd.includes(String.raw`E:\docs\_tmp`))
  assert.ok(cmd.includes(String.raw`\s+name=`))
  assert.ok(cmd.includes('\nnode -e "'))
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式块里的非法转义也能还原", () => {
  const src = String.raw`<tool_call name="Bash">{"command":"grep -P \d+ x"}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: String.raw`grep -P \d+ x` })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：无 name 块含非法转义时按 schema 推断仍能还原", () => {
  const src = String.raw`<tool_call>{"command":"grep -P \s+ x","description":"y"}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: String.raw`grep -P \s+ x`, description: "y" })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：修非法转义时不破坏合法转义（\\uXXXX / \\n / \\\"）", () => {
  const src = String.raw`<tool_call>{"name":"Bash","arguments":{"command":"echo \u4e2d\n\"x\" \s"}}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, 'echo 中\n"x" \\s')
  assert.equal(text, "")
})

test("extractTextBridgeCalls：arguments 是字符串且含非法转义也能解析", () => {
  const src = String.raw`<tool_call>{"name":"Bash","arguments":"{\"command\":\"grep -P \s+ x\"}"}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { command: String.raw`grep -P \s+ x` })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：修不了的非 JSON 块仍原样保留", () => {
  const src = '<tool_call>{name: "Bash"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, '<tool_call>{name: "Bash"}')
})

// ---------------------------------------------------------------------------
// 对象键后漏冒号（issue #54）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：对象键后漏冒号 + 裸引号 + 未闭合块仍能还原（issue #54 实拍 1）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments"{"command":"cd F:/code/demo && for i in $(seq 1 150); do line="$(date +%H:%M:%S)"; j=$(grep -o \'"jobId":"[^"]*"\' "$D/active.json" | cut -d\'"\' -f4); echo "$line"; done; awk \'{$1=""; print}\' "$OUT"","description":"采样并记录每个槽的 jobId","timeout_ms":240000,"run_in_background":false}}'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(Object.keys(calls[0].arguments).sort(), ["command", "description", "run_in_background", "timeout_ms"])
  assert.equal(
    calls[0].arguments.command,
    'cd F:/code/demo && for i in $(seq 1 150); do line="$(date +%H:%M:%S)"; j=$(grep -o \'"jobId":"[^"]*"\' "$D/active.json" | cut -d\'"\' -f4); echo "$line"; done; awk \'{$1=""; print}\' "$OUT"',
  )
  assert.equal(calls[0].arguments.description, "采样并记录每个槽的 jobId")
  assert.equal(calls[0].arguments.timeout_ms, 240000)
  assert.equal(calls[0].arguments.run_in_background, false)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：键后漏冒号补在对象 / 数组值前，正常 JSON 不受影响", () => {
  const arr = '<tool_call>{"name":"Bash","arguments":{"command":"ls","rest"[1,2]}}</tool_call>'
  const r1 = extractTextBridgeCalls(arr)
  assert.equal(r1.calls.length, 1)
  assert.deepEqual(r1.calls[0].arguments, { command: "ls", rest: [1, 2] })
  assert.equal(r1.text, "")

  const spaced = '<tool_call>{"name":"Bash","arguments" : {"command":"echo \"x\" {y}","z":[1]}}</tool_call>'
  const r2 = extractTextBridgeCalls(spaced)
  assert.equal(r2.calls.length, 1)
  assert.deepEqual(r2.calls[0].arguments, { command: 'echo "x" {y}', z: [1] })
})

test("extractTextBridgeCalls：无外层壳的裸 <parameter> 块能还原（issue #54 实拍 2）", () => {
  const src =
    '远端分支已随合并自动删除，本地残留分支由看板 worktree 持有，不强行删除。现在更新记忆。 ' +
    String.raw`<parameter name="arguments">{"file_path":"C:\Users\demo\.config\app\MEMORY.md","limit":10,"offset":1}</parameter>` +
    ' ' +
    '<parameter name="name">read</parameter>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.equal(calls[0].arguments.file_path, String.raw`C:\Users\demo\.config\app\MEMORY.md`)
  assert.equal(calls[0].arguments.limit, 10)
  assert.equal(calls[0].arguments.offset, 1)
  assert.equal(text, "远端分支已随合并自动删除，本地残留分支由看板 worktree 持有，不强行删除。现在更新记忆。")
})

test("extractTextBridgeCalls：裸 <parameter> 块 name 在前 / 参数类型按 schema 还原", () => {
  const src =
    '<parameter name="name">Bash</parameter> ' +
    '<parameter name="command">ls</parameter> ' +
    '<parameter name="timeout">5000</parameter>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls", timeout: 5000 } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：裸 <parameter> 块要过工具名白名单，普通 XML 示例不误伤", () => {
  const unknown = '<parameter name="arguments">{"command":"ls"}</parameter> <parameter name="name">Evil</parameter>'
  const r1 = extractTextBridgeCalls(unknown, [TOOL_BASH, TOOL_READ])
  assert.equal(r1.calls.length, 0)
  assert.equal(r1.text, unknown)

  // 没有 tools 信息时，不含 arguments 之类参数键的示例不认
  const xml = '示例：<parameter name="foo">bar</parameter>'
  const r2 = extractTextBridgeCalls(xml)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, xml)
})

test("extractTextBridgeCalls：没有 tools 信息时，带 arguments 键的裸 <parameter> 组仍可还原", () => {
  const src = '<parameter name="arguments">{"command":"ls"}</parameter><parameter name="name">Bash</parameter>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("restoreTextBridgeCompletion：无外层壳的裸 <parameter> 块也能还原（issue #54 实拍 2）", () => {
  const json = {
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '现在更新记忆。 <parameter name="arguments">{"file_path":"C:\\Users\\demo\\MEMORY.md","limit":10}</parameter> ' +
            '<parameter name="name">read</parameter>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json, [TOOL_READ])
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  const msg = out.choices[0].message
  assert.equal(msg.content, "现在更新记忆。")
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "read")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
    file_path: "C:\\Users\\demo\\MEMORY.md",
    limit: 10,
  })
})

// ---------------------------------------------------------------------------
// 无 <tool_call> 外壳的裸参数 JSON（issue #56 实拍 1）
// ---------------------------------------------------------------------------

const BARE_JSON_SHOT =
  String.raw`{"code":"const r=await tools.pwsh({description:'List dsh-m lib files and sizes',command:\"Get-ChildItem -Recurse -Force '...' | Select-Object FullName,Length | Format-Table -AutoSize\"}); inspect(r.stdout.text);\nconst g=await tools.grep({...}); inspect(g.matches?.slice(0,60));","description":"Locate community catalog logic in dsh-m"}`

test("extractTextBridgeCalls：整条回复为裸参数 JSON 且键集/类型精确匹配时还原（issue #56 实拍 1）", () => {
  const { text, calls } = extractTextBridgeCalls(BARE_JSON_SHOT, [TOOL_BASH, TOOL_RUN_CODE])
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "run_code")
  assert.equal(calls[0].arguments.description, "Locate community catalog logic in dsh-m")
  assert.ok(calls[0].arguments.code.startsWith("const r=await tools.pwsh"))
  assert.ok(calls[0].arguments.code.includes("\nconst g=await tools.grep"))
})

test("extractTextBridgeCalls：裸参数 JSON 兜底严格限制，不误伤普通 JSON / 正文", () => {
  const cases = [
    ["夹在正文里", "先说明一下：\n" + BARE_JSON_SHOT],
    ["正文后面还有内容", BARE_JSON_SHOT + "\n以上"],
    ["键集多一个", '{"code":"x","description":"y","extra":1}'],
    ["缺必填项", '{"code":"x"}'],
    ["类型不符", '{"code":123,"description":"y"}'],
    ["非严格 JSON", "{code:'x',description:'y'}"],
  ]
  for (const [label, src] of cases) {
    const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_RUN_CODE])
    assert.equal(calls.length, 0, label)
    assert.equal(text, src, label)
  }

  // 两个工具 schema 完全相同 → 无法唯一确定，不还原
  const twin = { type: "function", function: { name: "run_code_2", parameters: TOOL_RUN_CODE.function.parameters } }
  const r = extractTextBridgeCalls(BARE_JSON_SHOT, [TOOL_RUN_CODE, twin])
  assert.equal(r.calls.length, 0)

  // 没传 tools 无法匹配 schema → 不还原
  assert.equal(extractTextBridgeCalls(BARE_JSON_SHOT).calls.length, 0)
})

test("restoreTextBridgeCompletion：整条裸参数 JSON 还原成 tool_calls（issue #56 实拍 1）", () => {
  const json = {
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: BARE_JSON_SHOT } }],
  }
  const out = restoreTextBridgeCompletion(json, [TOOL_BASH, TOOL_RUN_CODE])
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.choices[0].message.content, null)
  assert.equal(out.choices[0].message.tool_calls.length, 1)
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "run_code")
})

test("prepareTextBridgeRequest：协议文本明确要求标准 <tool_call> JSON 格式，禁止裸 JSON / 字段描述 / 残缺片段", () => {
  const out = prepareTextBridgeRequest({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_RUN_CODE],
  })
  const intro = out.messages[1].content
  assert.match(intro, /<tool_call>\{"name":"<tool_name>","arguments":\{\}\}<\/tool_call>/)
  assert.match(intro, /exactly two keys/)
  assert.match(intro, /no Markdown code fence/)
  assert.match(intro, /Tool call format reminder/)
  assert.match(intro, /bare arguments JSON object/)
  assert.match(intro, /partial JSON fragment/)
})

// ---------------------------------------------------------------------------
// 对齐 0.20.15：出口统一拆壳 / hybrid 优先 / 正文空白 / 工具结果名
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：属性式 / DSML / classic / hybrid 路径都做出口拆壳（issue #35）", () => {
  const D = "｜▁DSML▁｜"
  const classicOpen = "<\uff5ctool\u2581call\u2581begin\uff5c>"
  const classicEnd = "<\uff5ctool\u2581call\u2581end\uff5c>"
  const expectArgs = { command: "ls", description: "d" }
  const cases = [
    [
      "属性式 arguments 壳",
      '<tool_call name="Bash" arguments=\'{"arguments":{"command":"ls","description":"d"}}\'></tool_call>',
    ],
    [
      "DSML parameter arguments 对象壳",
      `<${D} invoke name="Bash"><${D} parameter name="arguments" string="false">{"command":"ls","description":"d"}</${D} parameter></${D} invoke>`,
    ],
    [
      "DSML parameter arguments 字符串壳",
      `<${D} invoke name="Bash"><${D} parameter name="arguments" string="true">{"command":"ls","description":"d"}</${D} parameter></${D} invoke>`,
    ],
    [
      "classic arguments 壳",
      classicOpen + 'function«Bash»arguments«{"arguments":{"command":"ls","description":"d"}}»' + classicEnd,
    ],
    [
      "hybrid arguments 壳",
      `<tool_call>{"name":"Bash"</${D} parameter><${D} parameter name="arguments" string="true">{"arguments":{"command":"ls","description":"d"}}</${D} parameter></${D} invoke>`,
    ],
  ]
  for (const [label, src] of cases) {
    const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH])
    assert.equal(calls.length, 1, label)
    assert.equal(calls[0].name, "Bash", label)
    assert.deepEqual(calls[0].arguments, expectArgs, label)
    assert.equal(text, "", label)
  }
})

test("extractTextBridgeCalls：整个调用对象被塞进 arguments 时属性式路径也能拆干净（Claude Bash 校验报错回归）", () => {
  const src =
    '<tool_call name="Bash" arguments=\'{"name":"Bash","arguments":{"command":"ls","description":"d"}}\'></tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls", description: "d" })
  assert.equal("name" in calls[0].arguments, false)
  assert.equal("arguments" in calls[0].arguments, false)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：没有工具块时正文原样返回（不 trim / 不压空行）", () => {
  const raw = "第一段\n\n\n第二段   "
  const { text, calls } = extractTextBridgeCalls(raw)
  assert.equal(calls.length, 0)
  assert.equal(text, raw)
})

// ---------------------------------------------------------------------------
// 0.20.x tool-bridge 就有的 JSON 容错（v0.21.0 重写 text-bridge 时丢了，issue #50 补回）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：对象 / 数组的尾逗号被去掉（issue #50 回归）", () => {
  const objCase = '<tool_call>{"name":"Bash","arguments":{"command":"ls",}}</tool_call>'
  const r1 = extractTextBridgeCalls(objCase)
  assert.equal(r1.calls.length, 1)
  assert.deepEqual(r1.calls[0].arguments, { command: "ls" })
  assert.equal(r1.text, "")

  const arrCase = '<tool_call>{"name":"Bash","arguments":{"command":"ls","rest":[1,2,]}}</tool_call>'
  const r2 = extractTextBridgeCalls(arrCase)
  assert.equal(r2.calls.length, 1)
  assert.deepEqual(r2.calls[0].arguments, { command: "ls", rest: [1, 2] })
  assert.equal(r2.text, "")
})

test("extractTextBridgeCalls：去尾逗号不误伤字符串里的 ,}，和非法转义同时出现也能修", () => {
  const src = String.raw`<tool_call>{"name":"Bash","arguments":{"command":"echo \s \",}\"",}}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, 'echo \\s ",}"')
  assert.equal(text, "")
})

test("extractTextBridgeCalls：字符串内裸引号被转义（旧容错）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"echo "hi" a"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, 'echo "hi" a')
  assert.equal(text, "")
})

test("extractTextBridgeCalls：未闭合块 + 裸引号也能还原（旧容错）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"echo "hi""}}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, 'echo "hi"')
  assert.equal(text, "")
})

test("extractTextBridgeCalls：字符串内裸换行 / 裸制表符补成转义（旧容错）", () => {
  const nl = '<tool_call>{"name":"Bash","arguments":{"command":"echo a\nb"}}</tool_call>'
  const r1 = extractTextBridgeCalls(nl)
  assert.equal(r1.calls.length, 1)
  assert.equal(r1.calls[0].arguments.command, "echo a\nb")
  assert.equal(r1.text, "")

  const tab = '<tool_call>{"name":"Bash","arguments":{"command":"echo a\tb"}}</tool_call>'
  const r2 = extractTextBridgeCalls(tab)
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.command, "echo a\tb")
  assert.equal(r2.text, "")
})

test("extractTextBridgeCalls：\\u 后不是 4 位 hex 的 Windows 路径按非法转义保真", () => {
  const src = String.raw`<tool_call>{"name":"Bash","arguments":{"command":"type C:\users\demo\a.txt"}}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, String.raw`type C:\users\demo\a.txt`)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：JSON 内多吐闭合括号（}}]}],\"name\"）仍能还原（PR #37 实拍）", () => {
  const realShot = `<tool_call>{"arguments":{"command":"cd C:/demo/worktrees && git checkout --theirs package.json 2>/dev/null; grep '"version"' package.json | head -1; grep -c '<<<<<<<' package.json","description":"取 main 版本解决冲突","run_in_background":false}}]}],"name":"Bash"}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(realShot)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "取 main 版本解决冲突")
  assert.equal(calls[0].arguments.run_in_background, false)
  assert.ok(calls[0].arguments.command.includes(`grep '"version"' package.json`))
  assert.equal(text, "")

  // 字符串内部的 {} / [] 不受影响，只剥外层多余闭合符
  const withBraces = `<tool_call>{"name":"Bash","arguments":{"command":"awk '{print $1}' | grep '[a-z]'"}}}]</tool_call>`
  const r2 = extractTextBridgeCalls(withBraces)
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.command, "awk '{print $1}' | grep '[a-z]'")
  assert.equal(r2.text, "")

  // 并排对象不得被误合并成一个调用
  const adjacent = '<tool_call>{"name":"A","arguments":{}},{"name":"B","arguments":{}}</tool_call>'
  const r3 = extractTextBridgeCalls(adjacent)
  assert.equal(r3.calls.length, 0)
  assert.ok(r3.text.includes('{"name":"A","arguments":{}},{"name":"B","arguments":{}}'))
})

// ---------------------------------------------------------------------------
// 标签变体（0.20.x tool-bridge 有，v0.21.0 重写 text-bridge 时丢失）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：大小写 / 抖动变体 / <tool invoke> 标签块也能还原", () => {
  const pairs = [
    ["<TOOL_CALL>", "</TOOL_CALL>"],
    ["<Tool_Call>", "</Tool_Call>"],
    ["<tool_plan_call>", "</tool_plan_call>"],
    ["<tool invoke>", "</tool invoke>"],
  ]
  for (const [o, c] of pairs) {
    const src = o + '{"name":"Bash","arguments":{"command":"ls"}}' + c
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 1, o)
    assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } }, o)
    assert.equal(text, "", o)
  }
})

test("extractTextBridgeCalls：变体开标签的未闭合块也能还原", () => {
  const src = '<TOOL_CALL>{"name":"Bash","arguments":{"command":"ls"}}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：正文孤立的变体闭合标签被剥掉，配对 / 引号里的保留", () => {
  for (const tag of ["</tool_calls>", "</tool invoke>", "</task_call>", "</task_progress>", "</call_call>"]) {
    const { text } = extractTextBridgeCalls(`前面 ${tag} 后面`)
    assert.equal(text, "前面  后面", tag)
  }
  // 前文有同名开标签的配对 XML 不剥
  assert.equal(extractTextBridgeCalls("<tool_calls>hi</tool_calls>").text, "<tool_calls>hi</tool_calls>")
  // 引号里的字面量不剥
  assert.equal(extractTextBridgeCalls("`</tool_calls>`").text, "`</tool_calls>`")
})

test("restoreTextBridgeCompletion：变体开标签的块也能还原成 tool_calls", () => {
  const json = {
    choices: [{ message: { content: '<TOOL_CALL>{"name":"Bash","arguments":{"command":"ls"}}</TOOL_CALL>' }, finish_reason: "stop" }],
  }
  const out = restoreTextBridgeCompletion(json)
  assert.equal(out.choices[0].message.tool_calls.length, 1)
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "Bash")
})

// ---------------------------------------------------------------------------
// 属性式开标签（0.20.x scanToolOpenTag / parseAttributeToolCall，v0.21.0 丢失）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：属性直接作参数 <tool_call name=\"Bash\" command=\"ls\">", () => {
  const { text, calls } = extractTextBridgeCalls('<tool_call name="Bash" command="ls">')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：arguments / parameters 属性展开成参数表（三种引号写法）", () => {
  const shapes = [
    String.raw`<tool_call name="Bash" arguments="{\"command\":\"ls\"}">`,
    '<tool_call name="Bash" arguments="{"command":"ls"}">',
    '<tool_call name="Bash" arguments={"command":"ls"}>',
    `<tool_call name="Bash" parameters='{"command":"ls"}'>`,
  ]
  for (const src of shapes) {
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 1, src)
    assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } }, src)
    assert.equal(text, "", src)
  }
})

test("extractTextBridgeCalls：属性值里带 > / < 不再被正则截断", () => {
  for (const cmd of ["echo a > b", "echo a < b"]) {
    const src = `<tool_call name="Bash" arguments="{"command":"${cmd}"}">`
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 1, src)
    assert.deepEqual(calls[0], { name: "Bash", arguments: { command: cmd } }, src)
    assert.equal(text, "", src)
  }
})

test("extractTextBridgeCalls：开标签漏写收尾 > 时仍能还原并吞掉闭合标签", () => {
  const src = '<tool_call name="Bash" arguments={"command":"ls"}\n</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：<tool invoke> 属性式路径也能还原", () => {
  const src = '<tool invoke name="Bash" command="ls"></tool invoke>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性 + JSON body 合并（body 优先）", () => {
  const src = '<tool_call name="Bash" description="d">{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { description: "d", command: "ls" } })
  assert.equal(text, "")
})

// ---------------------------------------------------------------------------
// JSON 载荷容错（0.20.x parseCallPayload 口径，v0.21.0 丢失）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：tool_name / tool 顶层键别名也能识别", () => {
  for (const key of ["tool_name", "tool"]) {
    const src = `<tool_call>{"${key}":"Bash","arguments":{"command":"ls"}}</tool_call>`
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 1, key)
    assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } }, key)
    assert.equal(text, "", key)
  }
})

test("extractTextBridgeCalls：参数散落外壳顶层时补进 arguments（arguments 内优先）", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "Write",
        parameters: {
          type: "object",
          properties: { file_path: { type: "string" }, content: { type: "string" } },
        },
      },
    },
  ]
  const v1 = '<tool_call>{"name":"Write","file_path":"/tmp/a.py","arguments":{"content":"print(1)"}}</tool_call>'
  const r1 = extractTextBridgeCalls(v1, tools)
  assert.deepEqual(r1.calls[0].arguments, { file_path: "/tmp/a.py", content: "print(1)" })
  const v2 = '<tool_call>{"name":"Write","file_path":"/tmp/a.py","content":"print(1)"}</tool_call>'
  const r2 = extractTextBridgeCalls(v2, tools)
  assert.deepEqual(r2.calls[0].arguments, { file_path: "/tmp/a.py", content: "print(1)" })
  const v3 = '<tool_call>{"name":"W","file_path":"/outer","arguments":{"file_path":"/inner"}}</tool_call>'
  assert.equal(extractTextBridgeCalls(v3).calls[0].arguments.file_path, "/inner")
})

test("extractTextBridgeCalls：多键 / args / input 壳按 schema 拆；schema 声明同名参数时不拆", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "Bash",
        parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } },
      },
    },
  ]
  const multi = '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"ls"},"description":"d"}}</tool_call>'
  const r1 = extractTextBridgeCalls(multi, tools)
  assert.deepEqual(r1.calls[0].arguments, { command: "ls", description: "d" })
  for (const key of ["args", "input", "parameters"]) {
    const src = `<tool_call>{"name":"Bash","arguments":{"${key}":{"command":"ls"}}}</tool_call>`
    const r = extractTextBridgeCalls(src, tools)
    assert.deepEqual(r.calls[0].arguments, { command: "ls" }, key)
  }
  // schema 里真声明了 arguments 参数 → 是参数，不是壳
  const echoTools = [
    { type: "function", function: { name: "Echo", parameters: { type: "object", properties: { arguments: { type: "object" } } } } },
  ]
  const declared = '<tool_call>{"name":"Echo","arguments":{"arguments":{"x":1}}}</tool_call>'
  assert.deepEqual(extractTextBridgeCalls(declared, echoTools).calls[0].arguments, { arguments: { x: 1 } })
})

test("extractTextBridgeCalls：```json 围栏包着的块也能还原（闭合 / 未闭合）", () => {
  const closed = '<tool_call>\n```json\n{"name":"Bash","arguments":{"command":"ls"}}\n```\n</tool_call>'
  const r1 = extractTextBridgeCalls(closed)
  assert.equal(r1.calls.length, 1)
  assert.deepEqual(r1.calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(r1.text, "")

  const unclosed = '<tool_call>\n```json\n{"name":"Bash","arguments":{"command":"ls"}}\n```'
  const r2 = extractTextBridgeCalls(unclosed)
  assert.equal(r2.calls.length, 1)
  assert.deepEqual(r2.calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(r2.text, "")
})

test("extractTextBridgeCalls：奇数裸引号失步兜底（cd \\\"C:/demo/proj\" && git status）", () => {
  const src = String.raw`<tool_call>{"name":"Bash","arguments":{"command":"cd \"C:/demo/proj" && git status","description":"inspect"}}</tool_call>`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, 'cd "C:/demo/proj" && git status')
  assert.equal(calls[0].arguments.description, "inspect")
  assert.equal(text, "")
})

// ---------------------------------------------------------------------------
// 工具名白名单（0.20.x filterKnownToolNames，v0.21.0 丢失）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：不在本轮 tools 里的工具名调用被过滤（块也剥掉）", () => {
  const src = '<tool_call>{"name":"NotExist","arguments":{"command":"ls"}}</tool_call>'
  const r = extractTextBridgeCalls(src, [TOOL_BASH])
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, "")
  // 不传 tools 不过滤
  assert.equal(extractTextBridgeCalls(src).calls.length, 1)
  // 在白名单里的正常保留
  const ok = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
  assert.equal(extractTextBridgeCalls(ok, [TOOL_BASH]).calls.length, 1)
})

test("restoreTextBridgeCompletion：未知工具名被过滤后不生成 tool_calls，块从正文剥掉", () => {
  const json = {
    choices: [
      { message: { content: '前面 <tool_call>{"name":"NotExist","arguments":{}}</tool_call> 后面' }, finish_reason: "stop" },
    ],
  }
  const out = restoreTextBridgeCompletion(json, [TOOL_BASH])
  assert.equal(out.choices[0].message.tool_calls, undefined)
  assert.equal(out.choices[0].message.content, "前面  后面")
  assert.equal(out.choices[0].finish_reason, "stop")
})

// ---------------------------------------------------------------------------
// 历史 DSML 泄漏清洗（0.20.x sanitizeLeakedHistory，v0.21.0 丢失）
// ---------------------------------------------------------------------------

test("prepareTextBridgeRequest：assistant 历史里的 DSML 泄漏标记被清洗（字符串 / content 数组）", () => {
  const leaked =
    '历史泄漏：<|DSML| invoke name="Bash"><|DSML| parameter name="command" string="true">ls</|DSML| parameter></|DSML| invoke> 结束'
  const out = prepareTextBridgeRequest({ messages: [{ role: "assistant", content: leaked }] })
  assert.equal(out.messages[1].content, "历史泄漏： 结束")

  const arr = prepareTextBridgeRequest({
    messages: [{ role: "assistant", content: [{ type: "text", text: leaked }] }],
  })
  assert.equal(arr.messages[1].content[0].text, "历史泄漏： 结束")

  // 不含 DSML 的正文原样（讨论 <tool_call> 协议不误伤）
  const normal = prepareTextBridgeRequest({
    messages: [{ role: "assistant", content: "我们在讨论 <tool_call> 协议的写法" }],
  })
  assert.equal(normal.messages[1].content, "我们在讨论 <tool_call> 协议的写法")
})

// ---------------------------------------------------------------------------
// DSML 经典格式 / 放宽 invoke / 参数类型还原 / 孤儿 parameter 合并
// （0.20.x parseDsmlInvokes 口径，v0.21.0 丢失）
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：DSML 经典原生格式（interleaved + «…» 载荷）还原", () => {
  const OPEN = "<｜tool▁call▁begin｜>"
  const END = "<｜tool▁call▁end｜>"
  const src = `前 ${OPEN}function«Bash»arguments«{"command":"ls"}»${END} 后`
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "前  后")
})

test("extractTextBridgeCalls：全角竖线 DSML invoke（不写字面 DSML）也能还原", () => {
  const src =
    '<｜tool▁invoke name="Bash"><｜tool▁parameter name="command" string="true">ls</｜tool▁parameter></｜tool▁invoke>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：DSML 参数按 schema 类型还原（number / boolean / string）", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "Bash",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeout: { type: "number" },
            verbose: { type: "boolean" },
          },
        },
      },
    },
  ]
  const src =
    '<|DSML| invoke name="Bash"><|DSML| parameter name="command" string="true">123</|DSML| parameter>' +
    '<|DSML| parameter name="timeout">600000</|DSML| parameter>' +
    '<|DSML| parameter name="verbose">true</|DSML| parameter></|DSML| invoke>'
  const { calls } = extractTextBridgeCalls(src, tools)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { command: "123", timeout: 600000, verbose: true })
})

test("extractTextBridgeCalls：孤立 DSML parameter 块并进唯一调用", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "Bash",
        parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } },
      },
    },
  ]
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call> <｜tool▁parameter name="timeout">5000</｜tool▁parameter>'
  const { text, calls } = extractTextBridgeCalls(src, tools)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { command: "ls", timeout: 5000 })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：<tool_call> JSON 中途切 DSML parameter 混合形态还原（旧实拍）", () => {
  const src = "<tool_call>{\"name\":\"Bash</\uff5c \uff5cDSML\uff5c \uff5cparameter> <\uff5c \uff5cDSML\uff5c \uff5cparameter name=\"arguments\" string=\"true\">{\"command\":\"cd /demo/proj && grep -n \"_RETAIN_SECONDS\\\\|retain\\\\|Path(\" server_py/media.py | head -20; echo '=== \u4fdd\u5b58\u8def\u5f84 ==='; grep -n \"def .*save\\\\|mkdir\" server_py/media.py | head -12\",\"description\":\"\u627e\u914d\u56fe\u843d\u76d8\u8def\u5f84\"}</\uff5c \uff5cDSML\uff5c \uff5cparameter> </\uff5c \uff5cDSML\uff5c \uff5cinvoke> </\uff5c \uff5cDSML\uff5c \uff5ccalls>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "找配图落盘路径")
  assert.ok(calls[0].arguments.command.includes("_RETAIN_SECONDS"))
  assert.equal(text, "")
})

test("extractTextBridgeCalls：闭合块尾的幻觉闭合标签被吞掉（issue #41）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：无 name 块（按 schema 推断）+ 块尾幻觉闭合标签也能吞掉", () => {
  const src = '<tool_call>{"command":"ls","description":"列目录"}</tool_call>\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：多个工具块连续、每块尾都带幻觉闭合标签时都吞掉", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n</result_removed>\n' +
    '<tool_call>{"name":"Bash","arguments":{"command":"pwd"}}</tool_call>\n</other_gone>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 2)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：未闭合块尾的幻觉闭合标签同样被吞掉", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式块尾的幻觉闭合标签也被吞掉（issue #41）", () => {
  const src = '<tool_call name="Bash">{"command":"ls"}</tool_call>\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式块（缺 </tool_call>）尾的幻觉标签也吞掉", () => {
  const src = '<tool_call name="Bash">{"command":"ls"}\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：块尾连续两个幻觉闭合标签都吞掉", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n</result_removed>\n</other_x>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式块尾标签在正文里有配对开标签时不吞", () => {
  const src = '<config>\n<tool_call name="Bash">{"command":"ls"}</tool_call>\n</config>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.match(text, /<config>/)
  assert.match(text, /<\/config>/)
})

test("extractTextBridgeCalls：DSML invoke 块尾的幻觉闭合标签同样被吞掉", () => {
  const src =
    '<|DSML| invoke name="read">\n<|DSML| parameter name="path" string="true">/tmp/a.txt</|DSML| parameter>\n</|DSML| invoke>\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：块尾标签在正文里有配对开标签时不吞（不误伤正常 XML）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n<config>\n</config>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.match(text, /<config>/)
  assert.match(text, /<\/config>/)
})

test("extractTextBridgeCalls：没有工具块时，正文里的孤立闭合标签保持不动", () => {
  const src = "只是引用了一个标签：</result_removed>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：块尾幻觉标签离得太远（隔正文段落）时不吞", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n\n再补充一句结论。\n\n</result_removed>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.match(text, /再补充一句结论。\n\n<\/result_removed>/)
})

test("restoreTextBridgeCompletion：块尾幻觉标签被吞掉，content 里不残留", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '记下了。\n\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n\n</result_removed>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json)
  const msg = out.choices[0].message
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.content, "记下了。")
})

test("restoreTextBridgeResponse：流式 SSE 里块尾幻觉标签不进正文帧（issue #41）", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full =
    '查清楚了。\n\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n\n</result_removed>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) src += `data: ${chunk({ content: full.slice(i, i + 6) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let content = ""
  const callsFound = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(callsFound.length, 1)
  assert.equal(content, "查清楚了。")
  assert.ok(!content.includes("result_removed"))
})

test("restoreTextBridgeResponse：流式 SSE 里未闭合 <tool_call> 块也能还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full =
    '<tool_call>{"name":"Bash","arguments":{"command":"gh pr checks 44 --watch --interval 10","description":"等待 PR 44 的 CI 检查完成","timeout":600000}'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), {
    command: "gh pr checks 44 --watch --interval 10",
    description: "等待 PR 44 的 CI 检查完成",
    timeout: 600000,
  })
  assert.equal(content, "")
})

test("extractTextBridgeCalls：<toolcall> 变体与 PowerShell 裸双引号脱敏样本可还原", () => {
  const incomplete = '<toolcall>{"command":"echo demo"'
  const inferred = extractTextBridgeCalls(incomplete, [TOOL_POWERSHELL, TOOL_READ])
  assert.deepEqual(inferred.calls, [{ name: "PowerShell", arguments: { command: "echo demo" } }])
  const fenced = "```xml\n" + POWERSHELL_SAMPLE + "\n```"
  assert.deepEqual(extractTextBridgeCalls(fenced, [TOOL_POWERSHELL]), { text: fenced, calls: [] })
  const chinese = "“" + POWERSHELL_SAMPLE + "”"
  assert.deepEqual(extractTextBridgeCalls(chinese, [TOOL_POWERSHELL]), { text: chinese, calls: [] })
  const quoted = "'" + POWERSHELL_SAMPLE + "'"
  assert.deepEqual(extractTextBridgeCalls(quoted, [TOOL_POWERSHELL]), { text: quoted, calls: [] })
  const { text, calls } = extractTextBridgeCalls(POWERSHELL_SAMPLE, [TOOL_POWERSHELL])
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "PowerShell")
  assert.deepEqual(calls[0].arguments, {
    command: POWERSHELL_COMMAND,
    description: "检查实例与项目元数据（OS Login / ssh keys）",
    timeout: 120000,
  })

  const completion = restoreTextBridgeCompletion({
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: POWERSHELL_SAMPLE },
    }],
  }, [TOOL_POWERSHELL])
  assert.equal(completion.choices[0].finish_reason, "tool_calls")
  assert.equal(completion.choices[0].message.content, null)
  const toolCall = completion.choices[0].message.tool_calls[0]
  assert.equal(toolCall.function.name, "PowerShell")
  assert.deepEqual(JSON.parse(toolCall.function.arguments).command, POWERSHELL_COMMAND)
})

test("extractTextBridgeCalls：schema 外键、重复键与伪装键一律拒绝猜测", () => {
  const cases = [
    '<toolcall>{"name":"PowerShell","arguments":{"description":"echo "a""}}</toolcall>',
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a", "description": "y" end"}}</toolcall>',
    String.raw`<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a"","extr\u0061":"two"}}</toolcall>`,
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a"","timeout":true}}</toolcall>',
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a" b","path":"p"}}</toolcall>',
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a" b","extra":"q","description":"d"}}</toolcall>',
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "a"","description":"d","extra":"q"}}</toolcall>',
    '<toolcall>{"name":"PowerShell","arguments":{"command":"echo "x", "description": "y" end","description":"d"}}</toolcall>',
    String.raw`<toolcall>{"name":"PowerShell","arguments":{"command":"curl -d '{"a":"b"}' https://example.test","description":"d"}}</toolcall>`,
  ]
  for (const raw of cases) {
    const result = extractTextBridgeCalls(raw, [TOOL_POWERSHELL, TOOL_READ])
    assert.equal(result.calls.length, 0)
    assert.equal(result.text, raw)
  }
})

test("extractTextBridgeCalls：值内 PowerShell 括号与数组索引不截断", () => {
  const cases = [
    'if ($x) { Write-Output "done" }',
    '$a["k"] = 1; $h["key"].Value',
    String.raw`$h = @{Name="x"; Value=1}`,
  ]
  for (const command of cases) {
    const raw = `<toolcall>{"name":"PowerShell","arguments":{"command":"${command}","description":"d"}}</toolcall>`
    const { text, calls } = extractTextBridgeCalls(raw, [TOOL_POWERSHELL])
    assert.deepEqual(extractTextBridgeCalls(raw.replaceAll("toolcall", "tool_call"), [TOOL_POWERSHELL]), { text, calls })
    assert.equal(text, "")
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].arguments, { command, description: "d" })
  }
})

test("extractTextBridgeCalls：已有转义与裸双引号混合时只修裸引号", () => {
  const trailing = '<tool_call>{"name":"PowerShell","arguments":{"command":"echo "a" b",}}</tool_call>'
  assert.equal(extractTextBridgeCalls(trailing, [TOOL_POWERSHELL]).calls[0].arguments.command, 'echo "a" b')
  const raw = String.raw`<toolcall>{"name":"PowerShell","arguments":{"command":"Write-Output "bare"; $x=\"escaped\"","description":"d"}}</toolcall>`
  const { text, calls } = extractTextBridgeCalls(raw, [TOOL_POWERSHELL])
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, {
    command: 'Write-Output "bare"; $x="escaped"',
    description: "d",
  })
})

test("extractTextBridgeCalls：无 schema 时容错不启用，原样保留", () => {
  for (const tools of [null, [], [{ type: "function", function: { name: "fetch" } }]]) {
    const result = extractTextBridgeCalls(POWERSHELL_SAMPLE, tools)
    assert.equal(result.calls.length, 0)
    assert.equal(result.text, POWERSHELL_SAMPLE)
  }
})

test("restoreTextBridgeResponse：脱敏样本跨 chunk 切开标签与参数仍还原", async () => {
  const stream = async (input) => {
    let src = ""
    for (let i = 0; i < input.length; i += 5) {
      src += "data: " + sseChunk({ content: input.slice(i, i + 5) }) + "\n\n"
    }
    src += "data: " + sseChunk({}, "stop") + "\n\ndata: [DONE]\n\n"
    return collectSseFrames(src, { tools: [TOOL_POWERSHELL] })
  }
  const quoted = "示例：'" + POWERSHELL_SAMPLE + "'"
  const fenced = "示例：\n```xml\n" + POWERSHELL_SAMPLE + "\n```"
  const literal = await stream(fenced)
  assert.equal(literal.map((frame) => frame.delta?.content).join(""), fenced)
  assert.ok(!literal.some((frame) => frame.delta?.tool_calls))
  const example = await stream(quoted)
  assert.equal(example.map((frame) => frame.delta?.content).join(""), quoted)
  assert.ok(!example.some((frame) => frame.delta?.tool_calls))
  const frames = await stream("检查一下。\n" + POWERSHELL_SAMPLE)
  const callsFound = frames.flatMap((frame) => frame.delta?.tool_calls ?? [])
  const content = frames.map((frame) => frame.delta?.content).join("")
  assert.equal(frames.at(-1).finish_reason, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "PowerShell")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), {
    command: POWERSHELL_COMMAND,
    description: "检查实例与项目元数据（OS Login / ssh keys）",
    timeout: 120000,
  })
  assert.ok(!content.includes("<tool"))
})

test("extractTextBridgeCalls：DSML invoke 块还原成 calls", () => {
  const src =
    '<|DSML| invoke name="read">\n<|DSML| parameter name="path" string="true">/tmp/a.txt</|DSML| parameter>\n</|DSML| invoke>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
})

test("restoreTextBridgeCompletion：<tool_call> 文本还原成标准 tool_calls，正文清空", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json)
  assert.notEqual(out, json)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  const msg = out.choices[0].message
  assert.equal(msg.content, null)
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "read")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: "/tmp/a.txt" })
})

test("restoreTextBridgeCompletion：arguments 是 {name, arguments} 外壳时还原成正确参数（2027-01-02 实拍）", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"gh pr view 44 --json body","description":"读取 PR 正文"},"name":"Bash"}}</tool_call>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  const msg = out.choices[0].message
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
    command: "gh pr view 44 --json body",
    description: "读取 PR 正文",
  })
})

test("restoreTextBridgeCompletion：普通文本不改写（返回同一对象）", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "你好" } }],
  }
  assert.equal(restoreTextBridgeCompletion(json), json)
})

test("restoreTextBridgeCompletion：dropCalls 只剥工具块、不生成 tool_calls，finish_reason 不变", () => {
  const json = {
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '好的\n<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json, [TOOL_READ], { dropCalls: true })
  assert.notEqual(out, json)
  const choice = out.choices[0]
  assert.equal(choice.finish_reason, "stop")
  assert.equal(choice.message.tool_calls, undefined)
  assert.equal(choice.message.content, "好的")
})

test("restoreTextBridgeResponse：流式 SSE 把 <tool_call> 正文还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "read")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { path: "/tmp/a.txt" })
  assert.ok(!content.includes("<tool_call>"))
})

test("restoreTextBridgeResponse：流式 SSE 无 name 块按 tools 推断还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full = '<tool_call>{"command":"ls","description":"列目录"}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true, tools: [TOOL_BASH, TOOL_READ] })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { command: "ls", description: "列目录" })
  assert.equal(content, "")
})

test("restoreTextBridgeResponse：流式 SSE 里正文含 <tool_call> 字样 + 真块时仍能还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full =
    "找到了：提交标题 `fix: 未闭合 <tool_call> 块也能还原成 tool_calls`。\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":"git show abc123 --stat","description":"查看改动"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), {
    command: "git show abc123 --stat",
    description: "查看改动",
  })
  assert.ok(content.includes("<tool_call> 块也能还原成 tool_calls"))
  assert.ok(!content.includes('"name":"Bash"'))
})

// ---------------------------------------------------------------------------
// 流式增量提取（0.20.x createMidTextExtractor 行为，v0.21.0 重写时丢失）
// ---------------------------------------------------------------------------

const sseChunk = (delta, finish = null) =>
  JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })

const collectSseFrames = async (src, options = {}) => {
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true, ...options })
  const text = await out.text()
  const frames = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    frames.push(JSON.parse(p).choices?.[0])
  }
  return frames
}

const xmlTool = {
  name: "PowerShell",
  input_schema: {
    properties: {
      command: { type: "string" }, timeout: { type: "integer" },
      ratio: { type: "number" }, quiet: { type: "boolean" },
    },
    required: ["command"],
  },
}
const xmlParams = '<parameter name="command">echo "demo" < a > b</parameter>\n' +
  '<parameter name="timeout">42</parameter><parameter name="ratio">0.25</parameter>' +
  '<parameter name="quiet">false</parameter>'
const xmlCall = { name: "PowerShell", arguments: { command: 'echo "demo" < a > b', timeout: 42, ratio: 0.25, quiet: false } }
const invoke = (body) => '<invoke name="PowerShell">' + body + "</invoke>"

async function assertBridgePaths(input, tools, calls) {
  assert.deepEqual(extractTextBridgeCalls(input, tools), { text: "", calls })
  for (const prefix of ["", "正文"]) {
    const src = [...(prefix + input)].map((content) => "data: " + sseChunk({ content }) + "\n\n").join("")
    const frames = await collectSseFrames(src + "data: " + sseChunk({}, "stop") + "\n\ndata: [DONE]\n\n", { tools })
    const streamed = frames.flatMap((frame) => frame.delta?.tool_calls ?? [])
    assert.deepEqual(streamed.map((call) => ({
      name: call.function.name,
      arguments: JSON.parse(call.function.arguments),
    })), calls)
    assert.equal(frames.map((frame) => frame.delta?.content).join(""), prefix)
  }
}

const todoBlock = '<tool_call>{"name":"TodoWrite","arguments":{"todos":[{"content":"say "hi" now","status":"pending"}]}}</tool_call>'
const todoTool = {
  type: "function",
  function: { name: "TodoWrite", parameters: { type: "object", properties: { todos: { type: "array", items: { type: "object" } } } } },
}
const todoCall = { name: "TodoWrite", arguments: { todos: [{ content: 'say "hi" now', status: "pending" }] } }

test("标准标签保留嵌套参数和缺少 properties 时的裸引号容错", async () => {
  await assertBridgePaths(todoBlock, [todoTool], [todoCall])
  await assertBridgePaths(todoBlock, [{ name: "TodoWrite" }], [todoCall])
  const compact = todoBlock.replaceAll("tool_call", "toolcall")
  assert.deepEqual(extractTextBridgeCalls(compact, [todoTool]), { text: compact, calls: [] })
})

test("标准标签修复裸引号后过滤未知工具，不把原文回吐到正文", async () => {
  await assertBridgePaths(todoBlock.replace("TodoWrite", "Unknown"), [todoTool], [])
})

test("混合 XML 和 JSON 调用按出现顺序还原，重复调用不丢失", async () => {
  const xml = invoke(xmlParams)
  const json = '<tool_call>{"name":"TodoWrite","arguments":{"todos":[]}}</tool_call>'
  const empty = { name: "TodoWrite", arguments: { todos: [] } }
  const tools = [todoTool, xmlTool]
  await assertBridgePaths(xml + json, tools, [xmlCall, empty])
  await assertBridgePaths(json + xml + json + xml, tools, [empty, xmlCall, empty, xmlCall])
})

test("JSON 参数里的单引号 XML 示例不拆成调用，后续真实 XML 仍可还原", async () => {
  const command = "<invoke name='PowerShell'><parameter name='command'>demo</parameter></invoke>"
  const call = { name: "PowerShell", arguments: { command } }
  const json = "<tool_call>" + JSON.stringify(call) + "</tool_call>"
  await assertBridgePaths(json + invoke(xmlParams), [xmlTool], [call, xmlCall])
})

test("同一行内代码里的 XML 和 JSON 示例都不生成调用", async () => {
  for (const tag of ["tool_call", "toolcall"]) {
    const json = "<" + tag + ">" + JSON.stringify(xmlCall) + "</" + tag + ">"
    const input = "示例：`" + invoke(xmlParams) + json + "`"
    assert.deepEqual(extractTextBridgeCalls(input, [xmlTool]), { text: input, calls: [] })
    const src = [...input].map((content) => "data: " + sseChunk({ content }) + "\n\n").join("")
    const frames = await collectSseFrames(src + "data: [DONE]\n\n", { tools: [xmlTool] })
    assert.equal(frames.map((frame) => frame.delta?.content).join(""), input)
    assert.ok(!frames.some((frame) => frame.delta?.tool_calls))
  }
})

test("未闭合 invoke 后的独立标准调用仍可还原", () => {
  const prefix = '<invoke name="PowerShell">'
  const json = "<tool_call>" + JSON.stringify(xmlCall) + "</tool_call>"
  assert.deepEqual(extractTextBridgeCalls(prefix + json, [xmlTool]), { text: prefix, calls: [xmlCall] })
})

test("两种标签在行内代码、嵌套围栏和中文引用中均保留原文", async () => {
  for (const block of [invoke(xmlParams), POWERSHELL_SAMPLE]) {
    const tools = [block === POWERSHELL_SAMPLE ? TOOL_POWERSHELL : xmlTool]
    for (const input of ["`example: " + block + "`", "````md\n```xml\n" + block + "\n```\n````", "“  " + block + "”"]) {
      assert.deepEqual(extractTextBridgeCalls(input, tools), { text: input, calls: [] })
      const src = [...input].map((content) => "data: " + sseChunk({ content }) + "\n\n").join("")
      const frames = await collectSseFrames(src + "data: [DONE]\n\n", { tools })
      assert.equal(frames.map((frame) => frame.delta?.content).join(""), input)
      assert.ok(!frames.some((frame) => frame.delta?.tool_calls))
    }
  }
})

test("裸 invoke 支持 arguments 包装与直接参数，保留字符串并转换标量", () => {
  for (const body of [xmlParams, "<arguments>" + xmlParams + "</arguments>"]) {
    assert.deepEqual(extractTextBridgeCalls(invoke(body), [xmlTool]), { text: "", calls: [xmlCall] })
  }
})

test("裸 invoke 不执行引用、截断、未知工具、残缺参数和重复键", () => {
  assert.deepEqual(extractTextBridgeCalls(invoke(xmlParams)), { text: invoke(xmlParams), calls: [] })
  for (const text of [
    "'" + invoke(xmlParams) + "'", invoke(xmlParams).slice(0, -9), xmlParams + "</arguments></invoke>",
    "“" + invoke(xmlParams) + "”", "```xml\n" + invoke(xmlParams) + "\n```",
    invoke(xmlParams.replace("parameter name", "parameter data-name")),
    invoke(xmlParams.replace("parameter name", "parameter name='wrong' name")),
    invoke(xmlParams).replace('PowerShell"', "PowerShell'"),
    invoke(xmlParams).replace("PowerShell", "Other"), invoke(xmlParams + xmlParams),
    invoke(xmlParams.replace("42", "1.2")), invoke(xmlParams.replace("false", "no")),
    invoke(xmlParams.replace("timeout", "other")), invoke("<arguments>" + xmlParams),
    invoke('<parameter name="quiet">true</parameter>'),
  ]) {
    assert.deepEqual(extractTextBridgeCalls(text, [xmlTool]), { text, calls: [] })
  }
})

test("裸 invoke 的流式正文逐字符分片不漏标签，引用原样保留", async () => {
  for (const body of [xmlParams, "<arguments>" + xmlParams + "</arguments>"]) {
    for (const prefix of ["", "正文", "示例：'", "“", "```xml\n", "~~~xml\n"]) {
      const quoted = prefix !== "" && prefix !== "正文"
      const input = prefix + invoke(body) + (quoted ? "'" : "") + "结束"
      for (const step of [1, 3, 11, input.length]) {
        let src = ""
        for (let i = 0; i < input.length; i += step) {
          src += "data: " + sseChunk({ content: input.slice(i, i + step) }) + "\n\n"
        }
        src += "data: " + sseChunk({}, "stop") + "\n\ndata: [DONE]\n\n"
        const frames = await collectSseFrames(src, { tools: [xmlTool] })
        const calls = frames.flatMap((frame) => frame.delta?.tool_calls ?? [])
        assert.equal(frames.map((frame) => frame.delta?.content).join(""), quoted ? input : prefix + "结束")
        assert.equal(calls.length, quoted ? 0 : 1)
        if (!quoted) assert.deepEqual(JSON.parse(calls[0].function.arguments), xmlCall.arguments)
      }
    }
  }
})

test("restoreTextBridgeResponse：流式 SSE 普通文本边到边发，不再攒到 finish", async () => {
  let src = ""
  for (const piece of ["你好", "！今天", "天气不错。"]) src += `data: ${sseChunk({ content: piece })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src)
  const contentFrames = frames.filter((c) => typeof c?.delta?.content === "string" && c.delta.content !== "")
  assert.ok(contentFrames.length >= 2, `应增量下发，实际 content 帧数: ${contentFrames.length}`)
  const finishIdx = frames.findIndex((c) => c?.finish_reason)
  const lastContentIdx = frames.reduce((acc, c, i) => (c?.delta?.content ? i : acc), -1)
  assert.ok(lastContentIdx >= 0 && lastContentIdx < finishIdx)
  assert.equal(contentFrames.map((c) => c.delta.content).join(""), "你好！今天天气不错。")
  assert.equal(frames[finishIdx].finish_reason, "stop")
})

test("restoreTextBridgeResponse：流式正文 + 中途块——正文先发，块还原成 tool_calls 帧", async () => {
  const full = '我先查一下。\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 5) src += `data: ${sseChunk({ content: full.slice(i, i + 5) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src)
  const content = frames.map((c) => c?.delta?.content ?? "").join("")
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(content, "我先查一下。")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: "ls" })
  const finish = frames.find((c) => c?.finish_reason)
  assert.equal(finish.finish_reason, "tool_calls")
  // 正文帧在 tool_calls 帧之前（先到的正文不被块拖住）
  const firstContentIdx = frames.findIndex((c) => c?.delta?.content)
  const firstCallsIdx = frames.findIndex((c) => c?.delta?.tool_calls)
  assert.ok(firstContentIdx >= 0 && firstContentIdx < firstCallsIdx)
})

test("restoreTextBridgeResponse：流式开头疑似块整段缓冲，finish 前不吐内容帧", async () => {
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) src += `data: ${sseChunk({ content: full.slice(i, i + 6) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src)
  const finish = frames.find((c) => c?.finish_reason)
  assert.equal(finish.finish_reason, "tool_calls")
  assert.equal(frames.filter((c) => c?.delta?.content).length, 0)
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "read")
})

test("restoreTextBridgeResponse：流式正文后接 DSML invoke / 经典格式也能中途还原", async () => {
  const dsml = '先说一句。\n<|DSML| invoke name="Bash"><|DSML| parameter name="command" string="true">ls</|DSML| parameter></|DSML| invoke>'
  let src = ""
  for (let i = 0; i < dsml.length; i += 5) src += `data: ${sseChunk({ content: dsml.slice(i, i + 5) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src)
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "Bash")
  assert.equal(frames.map((c) => c?.delta?.content ?? "").join(""), "先说一句。")
  assert.equal(frames.find((c) => c?.finish_reason).finish_reason, "tool_calls")

  const classic =
    "<｜tool▁call▁begin｜>function«Bash»arguments«{\"command\":\"ls\"}»<｜tool▁call▁end｜>"
  src = ""
  for (let i = 0; i < classic.length; i += 4) src += `data: ${sseChunk({ content: classic.slice(i, i + 4) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames2 = await collectSseFrames(src)
  const calls2 = frames2.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(calls2.length, 1)
  assert.equal(calls2[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(calls2[0].function.arguments), { command: "ls" })
})

test("restoreTextBridgeResponse：流式正文后接裸 <parameter> 块也能中途还原（issue #54 实拍 2）", async () => {
  const full =
    "现在更新记忆。 " +
    String.raw`<parameter name="arguments">{"file_path":"C:\\Users\\demo\\.config\\app\\MEMORY.md","limit":10,"offset":1}</parameter>` +
    " " +
    '<parameter name="name">read</parameter>'
  let src = ""
  for (let i = 0; i < full.length; i += 5) src += `data: ${sseChunk({ content: full.slice(i, i + 5) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src, { tools: [TOOL_BASH, TOOL_READ] })
  const content = frames.map((c) => c?.delta?.content ?? "").join("")
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(content, "现在更新记忆。")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "read")
  assert.equal(
    JSON.parse(calls[0].function.arguments).file_path,
    String.raw`C:\Users\demo\.config\app\MEMORY.md`,
  )
  assert.equal(frames.find((c) => c?.finish_reason).finish_reason, "tool_calls")
})

test("restoreTextBridgeResponse：流式正文里提到 <parameter 字样不丢字", async () => {
  const full = "普通说明：<parameter 是不完整标签，后面还有字。"
  let src = ""
  for (let i = 0; i < full.length; i += 4) src += `data: ${sseChunk({ content: full.slice(i, i + 4) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src, { tools: [TOOL_BASH, TOOL_READ] })
  assert.equal(frames.map((c) => c?.delta?.content ?? "").join(""), full)
  assert.equal(frames.flatMap((c) => c?.delta?.tool_calls ?? []).length, 0)
})

test("restoreTextBridgeResponse：流式属性式块 arguments 套整个调用对象也能拆壳（Claude Bash 报错回归）", async () => {
  const full =
    '<tool_call name="Bash" arguments=\'{"name":"Bash","arguments":{"command":"ls","description":"d"}}\'></tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) src += `data: ${sseChunk({ content: full.slice(i, i + 6) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src, { tools: [TOOL_BASH] })
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: "ls", description: "d" })
  assert.equal(frames.find((c) => c?.finish_reason).finish_reason, "tool_calls")
  assert.equal(frames.map((c) => c?.delta?.content ?? "").join(""), "")
})

test("restoreTextBridgeResponse：流式整条裸参数 JSON 还原成 tool_calls 帧（issue #56 实拍 1）", async () => {
  let src = ""
  for (let i = 0; i < BARE_JSON_SHOT.length; i += 7) src += `data: ${sseChunk({ content: BARE_JSON_SHOT.slice(i, i + 7) })}\n\n`
  src += `data: ${sseChunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const frames = await collectSseFrames(src, { tools: [TOOL_BASH, TOOL_RUN_CODE] })
  const calls = frames.flatMap((c) => c?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "run_code")
  assert.equal(frames.map((c) => c?.delta?.content ?? "").join(""), "")
  assert.equal(frames.find((c) => c?.finish_reason).finish_reason, "tool_calls")
})

// ---------------------------------------------------------------------------
// loader 集成
// ---------------------------------------------------------------------------

let guidSeq = 0
function nextGuid() {
  guidSeq += 1
  return guidSeq.toString(16).padStart(8, "0").repeat(4)
}

function makeInput() {
  return { magpie: { option: () => undefined } }
}

async function withHarness(reply, run, makeBody) {
  const dir = mkdtempSync(join(tmpdir(), "marvis-text-bridge-test-"))
  const oldFetch = globalThis.fetch
  const oldConfig = process.env.MAGPIE_CONFIG
  const oldQimei = process.env.MARVIS_QIMEI36
  const calls = []
  process.env.MAGPIE_CONFIG = dir
  process.env.MARVIS_QIMEI36 = "a".repeat(36)
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: String(init?.body ?? "") })
    return reply(calls.length)
  }
  const auth = {
    access: "test-access-token",
    metadata: { openid: "test-openid", guid: nextGuid(), loginType: "1" },
  }

  try {
    const factory = loaderHook(makeInput(), {})
    const hooks = await factory(async () => auth)
    const response = await hooks.fetch("https://example.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeBody()),
    })
    await run({ response, calls })
  } finally {
    globalThis.fetch = oldFetch
    if (oldConfig === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldConfig
    if (oldQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = oldQimei
    rmSync(dir, { recursive: true, force: true })
  }
}

test("loader：带 tools 的请求——上游收到 system=Hello、协议在 user、无 tools 字段", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "读文件" },
    ],
    tools: [TOOL_READ],
    tool_choice: "auto",
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "好的" } }],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      const sent = JSON.parse(calls[0].body)
      assert.equal(sent.messages[0].role, "system")
      assert.equal(sent.messages[0].content, HELLO_SYSTEM)
      assert.match(sent.messages[1].content, /## Tools \(text bridge\)/)
      assert.match(sent.messages[1].content, /自定义 persona/)
      assert.equal(sent.messages[2].content, "读文件")
      assert.equal(sent.tools, undefined)
      assert.equal("tool_choice" in sent, false)
    },
    toolsBody,
  )
})

test("loader：tool_choice:none 的带 tools 请求——上游收到无 tools 无协议，响应里的 <tool_call> 块被剥掉且不还原", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
    tool_choice: "none",
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      const sent = JSON.parse(calls[0].body)
      assert.equal(sent.tools, undefined)
      assert.equal("tool_choice" in sent, false)
      assert.equal(sent.messages[0].content, HELLO_SYSTEM)
      assert.ok(!sent.messages.some((m) => /## Tools \(text bridge\)/.test(String(m.content ?? ""))))
      // 本轮不许调工具：模型漏出的 <tool_call> 块从正文剥掉，但不还原成 tool_calls
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(msg.tool_calls, undefined)
      assert.equal(msg.content, null)
      assert.equal(parsed.choices[0].finish_reason, "stop")
    },
    toolsBody,
  )
})

test("loader：tool_choice:none 的流式响应——漏出的工具块被吞掉但不产出 tool_calls 帧", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    tool_choice: "none",
    stream: true,
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = '好的。<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      const sent = JSON.parse(calls[0].body)
      assert.equal(sent.tools, undefined)
      assert.ok(!sent.messages.some((m) => /## Tools \(text bridge\)/.test(String(m.content ?? ""))))
      const text = await response.text()
      const callsFound = []
      let finish = null
      let content = ""
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (typeof ch?.delta?.content === "string") content += ch.delta.content
        for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
      }
      assert.equal(callsFound.length, 0)
      assert.equal(finish, "stop")
      assert.equal(content, "好的。")
    },
    toolsBody,
  )
})

test("loader：非流式桥接响应——正文里的 <tool_call> 还原成标准 tool_calls", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name": "read", "arguments": {"path": "/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls[0].function.name, "read")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: "/tmp/a.txt" })
      assert.equal(msg.content, null)
    },
    toolsBody,
  )
})

test("loader：响应里的无 name 块按本轮 tools schema 推断还原（2027-01-02 实拍）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "看 issue 41" }],
    tools: [TOOL_BASH, TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"command":"ls","description":"列目录"}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls.length, 1)
      assert.equal(msg.tool_calls[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { command: "ls", description: "列目录" })
    },
    toolsBody,
  )
})

test("loader：响应里的属性式开标签块还原成 tool_calls（2027-01-02 实拍）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "看测试改动" }],
    tools: [TOOL_BASH, TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '<tool_call name="Bash">{"command":"git diff main...HEAD -- tests/text-bridge.test.mjs","description":"查看测试改动"}',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls.length, 1)
      assert.equal(msg.tool_calls[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
        command: "git diff main...HEAD -- tests/text-bridge.test.mjs",
        description: "查看测试改动",
      })
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——<tool_call> 分片在流尾还原成 tool_calls 帧", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      const callsFound = []
      let finish = null
      let content = ""
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (typeof ch?.delta?.content === "string") content += ch.delta.content
        for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
      }
      assert.equal(finish, "tool_calls")
      assert.equal(callsFound.length, 1)
      assert.equal(callsFound[0].function.name, "read")
      assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { path: "/tmp/a.txt" })
      assert.ok(!content.includes("<tool_call>"))
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——开头缓冲期间上游 finish 帧不透出（不能先漏空 stop 帧）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      const finishes = []
      const callsFound = []
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finishes.push(ch.finish_reason)
        for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
      }
      assert.equal(finishes.length, 1, `finish 帧只应出现一次，实际: ${JSON.stringify(finishes)}`)
      assert.equal(finishes[0], "tool_calls")
      assert.equal(callsFound.length, 1)
      assert.equal(callsFound[0].function.name, "read")
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——普通文本直通，不误伤正常回答", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "你好" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  let src = `data: ${JSON.stringify(chunk({ content: "你好" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({ content: "！今天天气不错。" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      let content = ""
      let finish = null
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (typeof ch?.delta?.content === "string") content += ch.delta.content
      }
      assert.equal(content, "你好！今天天气不错。")
      assert.equal(finish, "stop")
    },
    toolsBody,
  )
})
