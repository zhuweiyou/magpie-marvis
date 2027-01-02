import test from "node:test"
import assert from "node:assert/strict"
import {
  buildToolBridgeText,
  extractTextBridgeCalls,
  prepareTextBridgeRequest,
  restoreTextBridgeCompletion,
  restoreTextBridgeSseStream,
} from "../src/marvis/text-bridge.mjs"
import {
  createParamBlockStreamExtractor,
  extractParamBlockCalls,
} from "../src/marvis/param-block-bridge.mjs"

const TOOLS = [
  {
    type: "function",
    function: {
      name: "Write",
      description: "Write a file.",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          content: { type: "string" },
          create_directories: { type: "boolean" },
        },
        required: ["file_path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Edit",
      description: "Replace exact text in a file.",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Bash",
      description: "Execute a shell command.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          description: { type: "string" },
          timeout_ms: { type: "integer" },
          run_in_background: { type: "boolean" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Read",
      description: "Read lines from a file.",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
        required: ["file_path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "UpdateConfig",
      description: "Update structured configuration.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          options: { type: "object" },
        },
        required: ["name", "tags", "options"],
      },
    },
  },
]

function makeSseStream(chunks) {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const piece of chunks) {
        const payload =
          typeof piece === "string"
            ? { id: "chatcmpl-1", choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] }
            : piece
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
}

async function collectSse(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let raw = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    raw += decoder.decode(value, { stream: true })
  }
  const frames = []
  for (const part of raw.split(/\r?\n\r?\n/)) {
    const line = part.trim()
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") continue
    frames.push(JSON.parse(data))
  }
  return frames
}

test("param-block：prepareTextBridgeRequest 注入 <tool_call><parameter> 协议并摊平历史 tool_calls", () => {
  const req = prepareTextBridgeRequest(
    {
      model: "deepseek-v4",
      tools: TOOLS,
      messages: [
        { role: "system", content: "You are a coder." },
        { role: "user", content: "Fix config" },
        {
          role: "assistant",
          content: "Let me check.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "Read", arguments: JSON.stringify({ file_path: "C:\\a\\b.js", limit: 10 }) },
            },
          ],
        },
        { role: "tool", content: "export const port = 3000;" },
      ],
    },
    { protocol: "param-block" },
  )

  assert.equal(req.tools, undefined)
  assert.equal(req.messages[0].content, "Hello")
  assert.match(req.messages[1].content, /<tool_call name="ToolName">/)
  assert.match(req.messages[1].content, /<parameter name="param_name">/)

  const histAssistant = req.messages.find((m) => m.role === "assistant")
  assert.match(histAssistant.content, /<tool_call name="Read">/)
  assert.match(histAssistant.content, /<parameter name="file_path">C:\\a\\b\.js<\/parameter>/)
})

test("param-block：Windows 路径 + 引号 + 尖括号 <d> 原样无损还原", () => {
  const reply = [
    '<tool_call name="Edit">',
    '<parameter name="file_path">C:\\Users\\Windows11\\AppData\\Roaming\\alma\\dialogue-qa.test.mjs</parameter>',
    '<parameter name="old_string">const x = item["fontSize"];</parameter>',
    '<parameter name="new_string">const x = "<d>[English] Save 5 > 3</d>";</parameter>',
    "</tool_call>",
  ].join("\n")

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    name: "Edit",
    arguments: {
      file_path: "C:\\Users\\Windows11\\AppData\\Roaming\\alma\\dialogue-qa.test.mjs",
      old_string: 'const x = item["fontSize"];',
      new_string: 'const x = "<d>[English] Save 5 > 3</d>";',
    },
  })
})

test("param-block：Bash heredoc + JS 对象 + grep 引号 + integer/boolean 转型", () => {
  const cmd = [
    "cat >> test.mjs <<'TESTEOF'",
    'const item = { product_id: "chair_01", product_name: "折叠椅" };',
    "TESTEOF",
    `grep -o '"jobId":"[^"]*"' active.json`,
  ].join("\n")

  const reply = [
    '<tool_call name="Bash">',
    `<parameter name="command">${cmd}</parameter>`,
    '<parameter name="description">append test</parameter>',
    '<parameter name="timeout_ms">240000</parameter>',
    '<parameter name="run_in_background">false</parameter>',
    "</tool_call>",
  ].join("\n")

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, cmd)
  assert.strictEqual(calls[0].arguments.timeout_ms, 240000)
  assert.strictEqual(calls[0].arguments.run_in_background, false)
})

test("param-block：代码内自带字面量 </tool_call> 与 </parameter> 不提前截断", () => {
  const reply = [
    '<tool_call name="Edit">',
    '<parameter name="file_path">src/marvis/text-bridge.mjs</parameter>',
    '<parameter name="old_string">const END = "</tool_call>";</parameter>',
    '<parameter name="new_string">const END = "</parameter></tool_call>";</parameter>',
    "</tool_call>",
  ].join("\n")

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.old_string, 'const END = "</tool_call>";')
  assert.equal(calls[0].arguments.new_string, 'const END = "</parameter></tool_call>";')
})

test("param-block：真机实拍 1 & 2——裸 <parameter> 写长 Python 文件 + 块尾 </dev/null> 幻觉标签", () => {
  const pyCode = [
    "#!/usr/bin/env python3",
    '"""Sweep every anonymous way into OpenCode\'s free tier."""',
    'CONTROL = r"C:\\Users\\Windows11\\.config\\magpie\\magpie-freellm-control.v1.json"',
    'if __name__ == "__main__": sys.exit(main())',
  ].join("\n")

  const reply =
    "参数写错了，补上内容重来。\n\n" +
    `<parameter name="file_path">E:\\Data\\hermes\\tmp\\sweep.py</parameter> ` +
    `<parameter name="content">${pyCode}</parameter> ` +
    '<parameter name="create_directories">true</parameter> </dev/null>'

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "参数写错了，补上内容重来。")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Write")
  assert.equal(calls[0].arguments.file_path, "E:\\Data\\hermes\\tmp\\sweep.py")
  assert.equal(calls[0].arguments.content, pyCode)
  assert.strictEqual(calls[0].arguments.create_directories, true)
})

test("param-block：真机实拍 3——裸 <parameter name=\"arguments\">{...}</parameter> </dev/null> 拆包并按 schema 推断 Bash", () => {
  const reply =
    '<parameter name="arguments">{"command": "cd E:/Data/hermes && python - <<\'PY\'\nprint(1)\nPY", "description": "Test every anonymous endpoint shape", "timeout_ms": 240000, "run_in_background": false}</parameter> </dev/null>'

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "Test every anonymous endpoint shape")
  assert.strictEqual(calls[0].arguments.timeout_ms, 240000)
  assert.strictEqual(calls[0].arguments.run_in_background, false)
})

test("param-block：array/object 嵌套参数与空字符串保真", () => {
  const reply = [
    '<tool_call name="UpdateConfig">',
    '<parameter name="name">prod</parameter>',
    '<parameter name="tags">["alpha","beta"]</parameter>',
    '<parameter name="options">{"retry":3,"nested":{"ok":true}}</parameter>',
    "</tool_call>",
    '<tool_call name="Edit">',
    '<parameter name="file_path">a.js</parameter>',
    '<parameter name="old_string">a & b < c</parameter>',
    '<parameter name="new_string"></parameter>',
    "</tool_call>",
  ].join("\n")

  const { calls } = extractParamBlockCalls(reply, TOOLS)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].arguments, { name: "prod", tags: ["alpha", "beta"], options: { retry: 3, nested: { ok: true } } })
  assert.equal(calls[1].arguments.old_string, "a & b < c")
  assert.strictEqual(calls[1].arguments.new_string, "")
})

test("param-block：解析侧向下兼容旧 JSON <tool_call>{...} 兜底（非流式 + 流式 SSE）", async () => {
  const legacyJson = '先看一下文档。\n<tool_call>{"name":"Read","arguments":{"file_path":"README.md"}}</tool_call>'
  const extracted = extractTextBridgeCalls(legacyJson, TOOLS, { protocol: "param-block" })
  assert.equal(extracted.text, "先看一下文档。")
  assert.equal(extracted.calls.length, 1)
  assert.deepEqual(extracted.calls[0], { name: "Read", arguments: { file_path: "README.md" } })

  const pieces = []
  for (let i = 0; i < legacyJson.length; i += 2) pieces.push(legacyJson.slice(i, i + 2))
  pieces.push({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  const outStream = restoreTextBridgeSseStream(makeSseStream(pieces), TOOLS, { protocol: "param-block" })
  const frames = await collectSse(outStream)
  const contentText = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("").trim()
  const toolCalls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(contentText, "先看一下文档。")
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].function.name, "Read")
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { file_path: "README.md" })
})

test("param-block：流式 SSE 2-char 切分——正文直通，裸 <parameter> 与 </dev/null> 静默还原为 tool_calls", async () => {
  const full =
    "参数写错了，补上内容重来。\n" +
    '<parameter name="file_path">E:\\Data\\hermes\\tmp\\sweep.py</parameter> ' +
    '<parameter name="content">print("ok")</parameter> ' +
    '<parameter name="create_directories">true</parameter> </dev/null>'

  const pieces = []
  for (let i = 0; i < full.length; i += 2) pieces.push(full.slice(i, i + 2))
  pieces.push({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })

  const outStream = restoreTextBridgeSseStream(makeSseStream(pieces), TOOLS, { protocol: "param-block" })
  const frames = await collectSse(outStream)
  const contentText = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  const toolCalls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  const finishReasons = frames.map((f) => f.choices?.[0]?.finish_reason).filter(Boolean)

  assert.equal(contentText, "参数写错了，补上内容重来。")
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].function.name, "Write")
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), {
    file_path: "E:\\Data\\hermes\\tmp\\sweep.py",
    content: 'print("ok")',
    create_directories: true,
  })
  assert.equal(finishReasons.at(-1), "tool_calls")
})

test("param-block：普通文本含 < 不误吞不丢字", () => {
  const ex = createParamBlockStreamExtractor(TOOLS)
  const out = ex.push("if a < b and c > d") + ex.flush()
  assert.equal(out, "if a < b and c > d")
  assert.equal(ex.hasResult(), false)
})

test("param-block：buildToolBridgeText 协议开关默认保持旧 JSON 行为兼容", () => {
  const legacy = buildToolBridgeText(TOOLS)
  assert.match(legacy, /"name":\s*"<tool_name>"/)
  const next = buildToolBridgeText(TOOLS, null, { protocol: "param-block" })
  assert.match(next, /<tool_call name="ToolName">/)
  assert.match(next, /<parameter name="param_name">/)
})
test("param-block：真机日志回归——<parameter name=\"Bash\"> 充当外层 + 中间/末尾未闭合 <parameter>", async () => {
  const cmd =
    'cd ~/.config/magpie && BK="backups/freellm-070-to-060-$(date +%Y%m%dT%H%M%S)" && mkdir -p "$BK" && cp plugins/package.json "$BK/package.json.bak" && cp -r plugins/node_modules/magpie-freellm "$BK/magpie-freellm-0.7.0" 2>/dev/null; cp -r plugins/node_modules/@zhuweiyou/freellm-win32-x64 "$BK/freellm-win32-x64-0.7.0" 2>/dev/null; echo "备份到: $BK"; ls -la "$BK" | head -10; du -sh "$BK" 2>/dev/null'
  const reply = [
    "用户已明确授权这次回退。我先做备份，再动手。",
    "",
    '<parameter name="Bash">',
    `<parameter name="command">${cmd}</parameter>`,
    '<parameter name="description">Backup current freellm 0.7.0 install',
    '<parameter name="run_in_background">false',
  ].join("\n")

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "用户已明确授权这次回退。我先做备份，再动手。")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    name: "Bash",
    arguments: {
      command: cmd,
      description: "Backup current freellm 0.7.0 install",
      run_in_background: false,
    },
  })

  // 同步验证 2-char 流式 SSE 切分
  const pieces = []
  for (let i = 0; i < reply.length; i += 2) pieces.push(reply.slice(i, i + 2))
  pieces.push({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  const outStream = restoreTextBridgeSseStream(makeSseStream(pieces), TOOLS, { protocol: "param-block" })
  const frames = await collectSse(outStream)
  const contentText = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("").trim()
  const toolCalls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  const finishReasons = frames.map((f) => f.choices?.[0]?.finish_reason).filter(Boolean)

  assert.equal(contentText, "用户已明确授权这次回退。我先做备份，再动手。")
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), {
    command: cmd,
    description: "Backup current freellm 0.7.0 install",
    run_in_background: false,
  })
  assert.equal(finishReasons.at(-1), "tool_calls")
})
test("param-block：PR #63 评审回归——old_string 含 </parameter>\\n<parameter name=\"fake\"> 不提前截断且不多出参数", () => {
  const oldCode = 'const a = "</parameter>\n<parameter name="fake">boom</parameter>";'
  const newCode = 'const a = "clean";'
  const reply = [
    '<tool_call name="Edit">',
    '<parameter name="file_path">src/example.mjs</parameter>',
    `<parameter name="old_string">${oldCode}</parameter>`,
    `<parameter name="new_string">${newCode}</parameter>`,
    "</tool_call>",
  ].join("\n")

  const { text, calls } = extractTextBridgeCalls(reply, TOOLS, { protocol: "param-block" })
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    name: "Edit",
    arguments: {
      file_path: "src/example.mjs",
      old_string: oldCode,
      new_string: newCode,
    },
  })
})

test("param-block：PR #63 评审回归——正文引号/反引号里的示例不当成真实调用（非流式 + 2-char 流式）", async () => {
  const proseOnly = [
    '不要这样写："<parameter name="file_path">a.js</parameter>"',
    "测试代码里会出现 `'<tool_call name=\"Read\"><parameter name=\"file_path\">a.js</parameter></tool_call>'`。",
  ].join("\n")

  const nonStream = extractTextBridgeCalls(proseOnly, TOOLS, { protocol: "param-block" })
  assert.equal(nonStream.calls.length, 0)
  assert.equal(nonStream.text, proseOnly)

  // 2-char 流式同样不误触发
  const pieces = []
  for (let i = 0; i < proseOnly.length; i += 2) pieces.push(proseOnly.slice(i, i + 2))
  pieces.push({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  const outStream = restoreTextBridgeSseStream(makeSseStream(pieces), TOOLS, { protocol: "param-block" })
  const frames = await collectSse(outStream)
  const contentText = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  const toolCalls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(contentText, proseOnly)
  assert.equal(toolCalls.length, 0)

  // 引号示例后紧跟真实调用：示例保留在正文，真实调用正常还原
  const mixed =
    '示例是 `<parameter name="file_path">fake.js</parameter>`，下面执行真正的读取：\n' +
    '<tool_call name="Read">\n<parameter name="file_path">real.js</parameter>\n</tool_call>'
  const mixedOut = extractTextBridgeCalls(mixed, TOOLS, { protocol: "param-block" })
  assert.equal(mixedOut.text, '示例是 `<parameter name="file_path">fake.js</parameter>`，下面执行真正的读取：')
  assert.equal(mixedOut.calls.length, 1)
  assert.deepEqual(mixedOut.calls[0], { name: "Read", arguments: { file_path: "real.js" } })
})
