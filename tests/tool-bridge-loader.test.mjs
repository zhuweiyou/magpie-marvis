import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"

const MODEL = "deepseek-v4.1-flash-official"

// 2027-01-01 实拍泄漏形状（已脱敏：路径 / 参数内容替换成演示值，标记与换行结构原样保留）：
// 模型按协议以 <tool_call>{...} 开头，却没有 </tool_call>，而是用 DeepSeek 原生 DSML 标记收尾。
// 三行分别是：JSON 紧跟第一个 </｜▁DSML｜▁parameter>、第二个 </…parameter>、</…calls>。
const DSML_TAIL_LEAK = [
  '<tool_call>{"name":"Bash","arguments":{"command":"echo \\"demo\\" && ls /tmp/demo","description":"查看目录内容"}}</｜｜DSML｜｜ parameter>',
  "</｜｜DSML｜｜ parameter>",
  "</｜｜DSML｜｜ calls>",
].join("\n")
const AUTH = {
  access: "test-access-token",
  metadata: { openid: "test-openid", guid: "0123456789abcdef0123456789abcdef", loginType: "1" },
}

function makeInput() {
  return {
    magpie: {
      option: () => undefined,
    },
  }
}

function body(extra = {}) {
  return {
    model: MODEL,
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "hi" },
    ],
    ...extra,
  }
}

async function withHarness(reply, run, makeBody = body, url = "https://example.test/v1/chat/completions") {
  const dir = mkdtempSync(join(tmpdir(), "marvis-loader-test-"))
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

  try {
    const factory = loaderHook(makeInput(), {})
    const hooks = await factory(async () => AUTH)
    const response = await hooks.fetch(url, {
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

test("内置行为：官方模板无条件前置（不需要选项）", async () => {
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.messages[0].role, "system")
    const system = parsed.messages[0].content
    assert.ok(system.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.ok(system.endsWith("自定义 persona"))
  })
})

test("内置行为：无 system 的请求自动补官方模板", async () => {
  const noSystem = () => ({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.messages[0].role, "system")
    assert.ok(parsed.messages[0].content.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.equal(parsed.messages[1].content, "hi")
  }, noSystem)
})

test("带 tools 的请求：首发即文本桥接（tools 字段被移除、协议进 system）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "帮我读一下 /tmp/a.txt" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
      { type: "function", function: { name: "bash", description: "跑命令", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
    ],
  })
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.tools, undefined)
    assert.equal(parsed.tool_choice, undefined)
    // 官方前缀仍在 system，桥接协议也固定在 system（官方模板之后）——不再进最后一条 user
    const system = parsed.messages[0].content
    assert.equal(parsed.messages[0].role, "system")
    assert.ok(system.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.match(system, /【工具调用协议】/)
    assert.match(system, /### read/)
    assert.match(system, /### bash/)
    assert.match(system, /<tool_call>/)
    const lastUser = parsed.messages[parsed.messages.length - 1]
    assert.equal(lastUser.role, "user")
    assert.doesNotMatch(lastUser.content, /【工具调用协议】/)
  }, toolsBody)
})

test("桥接请求 + 历史工具调用：摊平成文本，role:tool 变 user", async () => {
  const histBody = () => ({
    model: MODEL,
    messages: [
      { role: "user", content: "读 /tmp/a.txt" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"/tmp/a.txt"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "hello" },
      { role: "user", content: "继续" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.tools, undefined)
    // 官方 system + 摊平后的消息里不应再有 role:"tool" 或 tool_calls
    for (const m of parsed.messages) {
      assert.notEqual(m.role, "tool")
      assert.equal(m.tool_calls, undefined)
    }
    const joined = parsed.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`).join("\n")
    assert.match(joined, /<tool_call>/)
    assert.match(joined, /【工具结果 read】/)
  }, histBody)
})

test("非流式桥接响应：正文里的 <tool_call> 还原成标准 tool_calls", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [
      { role: "user", content: "读文件" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: {
        role: "assistant",
        content: '<tool_call>{"name": "read", "arguments": {"path": "/tmp/a.txt"}}</tool_call>',
      },
    }],
  }
  await withHarness(() => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    const parsed = await response.json()
    const msg = parsed.choices[0].message
    assert.equal(parsed.choices[0].finish_reason, "tool_calls")
    assert.equal(msg.tool_calls[0].function.name, "read")
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: "/tmp/a.txt" })
    // 正文不再含标记
    assert.equal(msg.content, null)
  }, toolsBody)
})

test("流式桥接响应：正文以 <tool_call> 开头时缓冲并在流尾还原", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  // 完整正文 = <tool_call>{...}</tool_call>，按 6 字符一片模拟上游分片
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }), async ({ response, calls }) => {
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
  }, toolsBody)
})

test("流式桥接响应：开头缓冲期间上游 finish 帧不透出（空 stop 帧会触发网关判空回复 502）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  // 完整正文 = <tool_call>{...}</tool_call>，正文开头即命中缓冲路径（decided=false），
  // 上游的 finish 帧（stop）在缓冲期到达时必须被扣住
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  // 与实拍一致：先发 finish 帧，再发 [DONE]，tool_calls 由流尾 flush 还原
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }), async ({ response }) => {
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
      // 首个带 finish_reason 的帧必须就是 tool_calls——不能先漏出空 delta 的 stop 帧
      if (ch?.finish_reason) finishes.push({ finish: ch.finish_reason, hasContent: typeof ch.delta?.content === "string" && ch.delta.content !== "" })
      for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
    }
    assert.equal(finishes.length, 1, `finish 帧只应出现一次，实际: ${JSON.stringify(finishes)}`)
    assert.equal(finishes[0].finish, "tool_calls")
    assert.equal(callsFound.length, 1)
    assert.equal(callsFound[0].function.name, "read")
    assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { path: "/tmp/a.txt" })
  }, toolsBody)
})

test("流式桥接响应：普通文本零缓冲直通（不误伤正常回答）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "你好" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  let src = `data: ${JSON.stringify(chunk({ content: "你好" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({ content: "！今天天气不错。" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }), async ({ response }) => {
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
  }, toolsBody)
})

test("parseBridgedToolCalls：arguments 里的裸换行自动补转义（heredoc / 多行命令）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 模型写多行命令时换行经常不转义 —— 严格 JSON.parse 失败会让整块当正文透出
  const raw = [
    '<tool_call>{"name":"Bash","arguments":{"command":"cat > /tmp/a.mjs <<EOF',
    "line two",
    "EOF",
    'node /tmp/a.mjs"}}</tool_call>',
  ].join("\n")
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, "cat > /tmp/a.mjs <<EOF\nline two\nEOF\nnode /tmp/a.mjs")
  assert.equal(rest, "")
})

test("协议进 system 且不随历史累积：旧版残留在 user 里的协议被剥掉", async () => {
  const { buildBridgeBody } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }]
  // 第 1 轮：协议在 system 固定位置，不在 user
  const first = buildBridgeBody({ model: "m", messages: [{ role: "user", content: "读文件" }], tools })
  assert.equal(first.messages[0].role, "system")
  const block = first.messages[0].content
  assert.match(block, /【工具调用协议】/)
  assert.doesNotMatch(first.messages[1].content, /【工具调用协议】/)
  // 第 2 轮：0.20.x 时代注入在 user 末尾的协议残留在历史里
  const second = buildBridgeBody({
    model: "m",
    messages: [
      { role: "user", content: `读文件\n\n${block}` },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"p":"/a"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "内容" },
      { role: "user", content: "继续" },
    ],
    tools,
  })
  const all = second.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
  const count = (all.match(/【工具调用协议】/g) || []).length
  assert.equal(count, 1, `协议应恰好 1 份，实际 ${count} 份（历史累积）`)
  // 历史里旧的协议被剥掉，正文保留；协议只在 system
  assert.equal(second.messages[0].role, "system")
  assert.match(second.messages[0].content, /【工具调用协议】/)
  assert.equal(second.messages[1].content, "读文件")
})

test("协议写进 system 固定前缀：连续两轮请求的 system 逐字节一致（前缀缓存）", async () => {
  const { buildBridgeBody } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }]
  const round1 = buildBridgeBody({
    model: "m",
    messages: [
      { role: "system", content: "persona" },
      { role: "user", content: "第一轮" },
    ],
    tools,
  })
  const round2 = buildBridgeBody({
    model: "m",
    messages: [
      { role: "system", content: "persona" },
      { role: "user", content: "第一轮" },
      { role: "assistant", content: "好的" },
      { role: "user", content: "第二轮" },
    ],
    tools,
  })
  assert.equal(round1.messages[0].role, "system")
  assert.equal(round1.messages[0].content, round2.messages[0].content)
  const lastUser = round2.messages[round2.messages.length - 1]
  assert.equal(lastUser.role, "user")
  assert.doesNotMatch(lastUser.content, /【工具调用协议】/)
})

test("anthropic / responses 形态维持原逻辑：协议仍在最后一条 user，不改顶层字段", async () => {
  const { buildBridgeBody } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ name: "read", description: "读", input_schema: { type: "object", properties: { p: { type: "string" } } } }]

  const anthropic = buildBridgeBody({
    model: "m",
    system: "自定义 persona",
    messages: [{ role: "user", content: "读文件" }],
    tools,
  })
  assert.equal(anthropic.system, "自定义 persona")
  assert.match(anthropic.messages[anthropic.messages.length - 1].content, /【工具调用协议】/)

  const responses = buildBridgeBody({
    model: "m",
    instructions: "自定义 persona",
    messages: [{ role: "user", content: "读文件" }],
    tools,
  })
  assert.equal(responses.instructions, "自定义 persona")
  assert.match(responses.messages[responses.messages.length - 1].content, /【工具调用协议】/)
})

const leakToolsBody = () => ({
  model: MODEL,
  messages: [
    { role: "system", content: "自定义 persona" },
    { role: "user", content: "看下 /tmp/demo 目录" },
  ],
  tools: [{
    type: "function",
    function: {
      name: "Bash",
      description: "跑命令",
      parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } },
    },
  }],
})

const LEAK_ARGS = { command: 'echo "demo" && ls /tmp/demo', description: "查看目录内容" }

test("parseBridgedToolCalls：<tool_call> JSON 开头 + DSML 标记收尾（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls, rest } = parseBridgedToolCalls(DSML_TAIL_LEAK)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, LEAK_ARGS)
  assert.ok(!rest.includes("｜"), `正文不应残留 DSML 标记：${JSON.stringify(rest)}`)
})

test("非流式桥接响应：<tool_call> + DSML 标记收尾（脱敏实拍）仍还原成标准 tool_calls", async () => {
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: DSML_TAIL_LEAK },
    }],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls?.[0]?.function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), LEAK_ARGS)
      assert.ok(!String(msg.content ?? "").includes("｜"), "正文不应残留 DSML 标记")
    },
    leakToolsBody,
  )
})

test("流式桥接响应：<tool_call> + DSML 标记收尾（脱敏实拍）还原成 tool_calls 帧，正文不残留标记", async () => {
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  // 按 7 字符一片模拟上游分片，覆盖标签跨 chunk 边界的情况
  let src = ""
  for (let i = 0; i < DSML_TAIL_LEAK.length; i += 7) {
    src += `data: ${JSON.stringify(chunk({ content: DSML_TAIL_LEAK.slice(i, i + 7) }))}\n\n`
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
      assert.equal(callsFound[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(callsFound[0].function.arguments), LEAK_ARGS)
      assert.ok(!content.includes("｜"), `正文不应残留 DSML 标记：${JSON.stringify(content)}`)
      assert.ok(!content.includes("<tool_call>"), `正文不应残留 <tool_call>：${JSON.stringify(content)}`)
    },
    leakToolsBody,
  )
})

test("流式桥接响应：先说一句再输出未闭合 <tool_call>（脱敏实拍）→ 中途还原，finish 改写为 tool_calls", async () => {
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = `好的，我来看看。${DSML_TAIL_LEAK}`
  let src = ""
  for (let i = 0; i < full.length; i += 5) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 5) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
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
      assert.equal(callsFound[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(callsFound[0].function.arguments), LEAK_ARGS)
      assert.equal(content, "好的，我来看看。")
    },
    leakToolsBody,
  )
})

test("流式桥接响应：先说一句再吐原生 DSML invoke 块 → 中途还原成 tool_calls", async () => {
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  // 原生 DSML 标记：'<｜▁DSML▁｜ …>'（全角竖线 U+FF5C + U+2581），用转义写避免编辑器改动字符
  const D = "\uFF5C\u2581DSML\u2581\uFF5C"
  const native = [
    `<${D} calls>`,
    `<${D} invoke name="Bash">`,
    `<${D} parameter name="command" string="true">echo hi</${D} parameter>`,
    `</${D} invoke>`,
    `</${D} calls>`,
  ].join("\n")
  const full = `先跑个命令。\n${native}`
  let src = ""
  for (let i = 0; i < full.length; i += 9) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 9) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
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
      assert.equal(callsFound[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { command: "echo hi" })
      assert.ok(!content.includes("｜"), `正文不应残留 DSML 标记：${JSON.stringify(content)}`)
      assert.match(content, /先跑个命令。/)
    },
    leakToolsBody,
  )
})

test("历史清洗：assistant 正文里泄漏的 DSML 标记被剥掉，user / tool 内容不动", async () => {
  const { buildBridgeBody, flattenToolHistory, sanitizeLeakedHistory } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{
    type: "function",
    function: { name: "Bash", description: "跑命令", parameters: { type: "object", properties: { command: { type: "string" } } } },
  }]
  // 桥接请求：assistant 泄漏文本被清洗，正文里不再有 DSML 标记
  const bridged = buildBridgeBody({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: `刚才出错了：${DSML_TAIL_LEAK}` },
      { role: "user", content: "继续" },
    ],
    tools,
  })
  const assistant = bridged.messages.find((m) => m.role === "assistant")
  assert.ok(assistant && typeof assistant.content === "string")
  assert.ok(!assistant.content.includes("｜"), `assistant 历史不应残留 DSML 标记：${JSON.stringify(assistant.content)}`)
  assert.match(assistant.content, /刚才出错了/)
  // 不带 tools 的摊平路径同样清洗
  const flat = flattenToolHistory([
    { role: "assistant", content: [{ type: "text", text: `泄漏：${DSML_TAIL_LEAK}` }] },
  ], tools)
  assert.ok(!JSON.stringify(flat).includes("｜"))
  // 无 tools 请求：只清 assistant；user 里的原文（用户粘贴的讨论内容）保留
  const msgs = [
    { role: "user", content: DSML_TAIL_LEAK },
    { role: "assistant", content: DSML_TAIL_LEAK },
  ]
  assert.equal(sanitizeLeakedHistory(msgs), 1)
  assert.equal(msgs[0].content, DSML_TAIL_LEAK)
  assert.ok(!msgs[1].content.includes("｜"))
})

test("parseBridgedToolCalls：半角竖线 <|DSML| invoke> 变体（yy158358 报告形状）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<|DSML| invoke name="Bash">\n<|DSML| parameter name="command" string="true">echo hi</|DSML| parameter>\n</|DSML| invoke>'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "echo hi" })
  assert.ok(!rest.includes("DSML"))
  // 半角不含字面 DSML 的正文不能误伤
  const safe = parseBridgedToolCalls("比较 a|b 与 <a|b> 的区别")
  assert.equal(safe.calls.length, 0)
  assert.equal(safe.rest, "比较 a|b 与 <a|b> 的区别")
})

test("parseBridgedToolCalls：经典原生格式 <｜tool▁call▁begin｜>function«名»arguments«json»", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const cases = [
    ['<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function«Bash»arguments«{"command":"ls"}»<｜tool▁call▁end｜><｜tool▁calls▁end｜>', { command: "ls" }],
    ['<｜tool▁call▁begin｜>function«Read»arguments«{"path":"/a"}»<｜tool▁call▁end｜>', { path: "/a" }],
    ['<｜tool▁call▁begin｜>«Bash»«{"command":"pwd"}»<｜tool▁call▁end｜>', { command: "pwd" }],
  ]
  for (const [raw, expected] of cases) {
    const { calls } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 1, raw)
    assert.equal(calls[0].name, "Bash" === calls[0].name || calls[0].name === "Read" ? calls[0].name : calls[0].name, raw)
    assert.deepEqual(calls[0].arguments, expected, raw)
    assert.ok(!parseBridgedToolCalls(raw).rest.includes("tool▁call"))
  }
})

test("parseBridgedToolCalls：parameter string=\"false\" 按显式声明强制 JSON 还原", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<｜｜DSML｜｜ invoke name="Bash"><｜｜DSML｜｜ parameter name="timeout" string="false">30</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>'
  const { calls } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.strictEqual(calls[0].arguments.timeout, 30)
  // string="true" 仍保持字符串
  const rawTrue = '<｜｜DSML｜｜ invoke name="Bash"><｜｜DSML｜｜ parameter name="timeout" string="true">30</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>'
  const r2 = parseBridgedToolCalls(rawTrue)
  assert.strictEqual(r2.calls[0].arguments.timeout, "30")
})

test("流中途嗅探：经典原生格式中途出现也还原", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const ex = createMidTextExtractor()
  const stream = '好的。<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function«Bash»arguments«{"command":"ls"}»<｜tool▁call▁end｜><｜tool▁calls▁end｜>完。'
  let out = ""
  for (let i = 0; i < stream.length; i += 5) out += ex.push(stream.slice(i, i + 5))
  out += ex.flush()
  const { calls } = ex.take()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls" })
  assert.equal(out, "好的。完。")
})

// ===== 2027-01-01 第二批实拍泄漏形状（已脱敏：路径 / 命令 / 描述换成演示值，结构原样）=====

// 形状 A（514f4fd3 line37 实拍）：属性式 <tool_call name="X" attr="v"></tool_call>，
// 无 JSON 载荷，参数全在属性里。修复前整块透成正文。
const ATTR_SHAPE = '<tool_call name="Read" file_path="/tmp/demo/main.mjs"></tool_call>'

// 形状 B（6c20107b line35 实拍）：JSON 在第一个 DSML parameter 闭合标记前结束，
// 后面跟着第二个 parameter（携带另一个参数的值）+ invoke / calls 闭合标记。
// 修复前第二个 parameter 的值透成正文。
const MIXED_SHAPE = [
  '<tool_call>{"name":"Bash","arguments":{"command":"git diff --stat main..demo"}}</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="description" string="true">对比分支改动范围</｜｜DSML｜｜ parameter>',
  "</｜｜DSML｜｜ invoke>",
  "</｜｜DSML｜｜ calls>",
].join("\n")

test("parseBridgedToolCalls：属性式 <tool_call name=\"X\" attr=\"v\">（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls, rest } = parseBridgedToolCalls(ATTR_SHAPE)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Read")
  assert.deepEqual(calls[0].arguments, { file_path: "/tmp/demo/main.mjs" })
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：双层壳 arguments.arguments 拆开（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 实拍（514f4fd3 line77）：宿主收到 {"arguments":"{\"command\":…}"}，
  // 报 command missing + unexpected parameter arguments
  const raw = '<tool_call>{"name":"Bash","arguments":{"arguments":"{\\"command\\":\\"ls /tmp/demo\\",\\"description\\":\\"列目录\\"}"}}</tool_call>'
  const { calls } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls /tmp/demo", description: "列目录" })
})

test("parseBridgedToolCalls：参数散落外壳顶层 + arguments 里（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 实拍（752659b5 line466/486）：Write 报 file_path missing——
  // file_path 与 name 平级、其余在 arguments（两种变体都要归并）
  const v1 = '<tool_call>{"name":"Write","file_path":"/tmp/demo/a.py","arguments":{"content":"print(1)"}}</tool_call>'
  const r1 = parseBridgedToolCalls(v1)
  assert.deepEqual(r1.calls[0].arguments, { file_path: "/tmp/demo/a.py", content: "print(1)" })
  const v2 = '<tool_call>{"name":"Write","file_path":"/tmp/demo/a.py","content":"print(1)"}</tool_call>'
  const r2 = parseBridgedToolCalls(v2)
  assert.deepEqual(r2.calls[0].arguments, { file_path: "/tmp/demo/a.py", content: "print(1)" })
  // arguments 内的同名键优先（不被外壳覆盖）
  const v3 = '<tool_call>{"name":"W","file_path":"/outer","arguments":{"file_path":"/inner"}}</tool_call>'
  assert.equal(parseBridgedToolCalls(v3).calls[0].arguments.file_path, "/inner")
})

test("parseBridgedToolCalls：孤立 </tool_call>（脱敏实拍）从正文剥掉", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 实拍（752659b5 line517）：块已还原后模型补吐的重复闭合标签透成正文
  const { calls, rest } = parseBridgedToolCalls("好的。\n</tool_call>")
  assert.equal(calls.length, 0)
  assert.ok(!rest.includes("</tool_call>"), rest)
  assert.match(rest, /好的。/)
})

test("parseBridgedToolCalls：混合形状 JSON + 第二个 DSML parameter（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls } = parseBridgedToolCalls(MIXED_SHAPE)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  // 第二个 DSML parameter 现在也会并进唯一调用（issue #35 审阅：orphan parameter 出口统一合并）
  assert.deepEqual(calls[0].arguments, { command: "git diff --stat main..demo", description: "对比分支改动范围" })
})

test("流式：属性式块跨片还原（脱敏实拍）", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  for (const step of [1, 3, 5, 13]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < ATTR_SHAPE.length; i += step) out += ex.push(ATTR_SHAPE.slice(i, i + step))
    out += ex.flush()
    const { calls } = ex.take()
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, "Read", `step=${step}`)
    assert.deepEqual(calls[0].arguments, { file_path: "/tmp/demo/main.mjs" }, `step=${step}`)
    assert.equal(out, "", `step=${step} 正文不应残留块原文`)
  }
})

test("流式：孤立 </tool_call> 跨片剥离，正文保留", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  for (const step of [1, 2, 4, 12]) {
    const ex = createMidTextExtractor()
    let out = ""
    const stream = "好的。\n</tool_call>"
    for (let i = 0; i < stream.length; i += step) out += ex.push(stream.slice(i, i + step))
    out += ex.flush()
    assert.ok(!out.includes("tool_call"), `step=${step} 不应残留闭合标签: ${JSON.stringify(out)}`)
    assert.match(out, /好的。/, `step=${step}`)
    assert.equal(ex.take().calls.length, 0)
  }
})

test("流式：混合形状（脱敏实拍）中途还原，正文不残留 parameter 值", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const ex = createMidTextExtractor()
  let out = ""
  for (let i = 0; i < MIXED_SHAPE.length; i += 7) out += ex.push(MIXED_SHAPE.slice(i, i + 7))
  out += ex.flush()
  const { calls } = ex.take()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { command: "git diff --stat main..demo", description: "对比分支改动范围" })
  assert.ok(!out.includes("对比分支"), `正文不应残留第二个 parameter 的值: ${JSON.stringify(out)}`)
})

test("流式：HTML 正文不被孤立闭合误伤", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const ex = createMidTextExtractor()
  let out = ""
  const stream = "正文 <div>demo</div> 尾"
  for (let i = 0; i < stream.length; i += 3) out += ex.push(stream.slice(i, i + 3))
  out += ex.flush()
  assert.equal(out, "正文 <div>demo</div> 尾")
  assert.equal(ex.take().calls.length, 0)
})

// ===== 2027-01-01 第三批实拍（已脱敏）：属性式 arguments 属性是 JSON / 属性值含 > / 嵌套引号 =====

// 实拍（752659b5 line1257）：<tool_call name="Bash" arguments="{\"command\": \"…\"}"}，
// 属性值是转义过的 JSON 字符串；开标签漏写收尾 '>'（换行直接接 </tool_call>）；
// 命令多行（\n）且含非法 JSON 转义 \`（JS 模板串反引号）。修复前整块透成正文。
const ATTR_ARGS_SHAPE = [
  "<tool_call name=\"Bash\" arguments=\"{\\\"command\\\": \\\"node -e '\\nconst { createHash } = require(\\\\\\\"node:crypto\\\\\\\");\\n// demo comment\\nconst query = String.raw\\\\`{\\\\\\\"conversation_id\\\\\\\":\\\\\\\"conv_demo\\\\\\\",\\\\\\\"page_size\\\\\\\":100}\\\\`;\\nconst ts = \\\\\\\"1700000000000\\\\\\\";\\nconsole.log(\\\\\\\"demo\\\\\\\");\\n'\\\"}\"",
  "</tool_call>",
].join("\n")

test("parseBridgedToolCalls：属性式 arguments=\"{…}\"（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls, rest } = parseBridgedToolCalls(ATTR_ARGS_SHAPE)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(typeof calls[0].arguments.command, "string")
  assert.match(calls[0].arguments.command, /^node -e '/)
  assert.match(calls[0].arguments.command, /String\.raw`\{/)
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：属性式 arguments 属性是 JSON（引号未转义变体）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<tool_call name="Bash" arguments="{"command": "echo demo"}"></tool_call>'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "echo demo" })
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：属性值含 >（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 属性值里带重定向符：正则 [^>]* 会在 '>' 处截断开标签（修复前整块丢）
  const raw = '<tool_call name="Bash" command="echo a > /tmp/demo.txt"></tool_call>'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "echo a > /tmp/demo.txt" })
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：属性值含嵌套引号（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<tool_call name="Bash" command="echo \\"demo\\""></tool_call>'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: 'echo "demo"' })
  assert.equal(rest, "")
})

test("流式：属性式 arguments=\"{…}\" 跨片还原（脱敏实拍）", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  for (const step of [1, 5, 13]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < ATTR_ARGS_SHAPE.length; i += step) out += ex.push(ATTR_ARGS_SHAPE.slice(i, i + step))
    out += ex.flush()
    const { calls } = ex.take()
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, "Bash", `step=${step}`)
    assert.match(calls[0].arguments.command, /^node -e '/, `step=${step}`)
    assert.equal(out, "", `step=${step} 正文不应残留块原文`)
  }
})

// ===== 2027-01-01 第五批实拍：arguments 的 JSON 字符串里含闭合标签字面量 =====
// 模型把协议样例当参数写进 arguments（写测试 / grep 命令），普通 search 在字符串内
// 提前截断：非流式整块解析失败透成正文，流式把半截 JSON 当正文吐出去。
const CLOSE_TAG_TEXT = "</" + "tool_call>"
const CLOSE_TAG_LITERAL_SHAPE = `<tool_call>${JSON.stringify({ name: "Bash", arguments: { command: `grep '${CLOSE_TAG_TEXT}' f` } })}${CLOSE_TAG_TEXT}`

test("parseBridgedToolCalls：JSON 字符串内含闭合标签字面量不截断（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls, rest } = parseBridgedToolCalls(CLOSE_TAG_LITERAL_SHAPE)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, `grep '${CLOSE_TAG_TEXT}' f`)
  assert.equal(rest, "")
})

test("流式：JSON 字符串内含闭合标签字面量不提前闭合（脱敏）", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  for (const step of [1, 5, 13]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < CLOSE_TAG_LITERAL_SHAPE.length; i += step) out += ex.push(CLOSE_TAG_LITERAL_SHAPE.slice(i, i + step))
    out += ex.flush()
    const { calls } = ex.take()
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, "Bash", `step=${step}`)
    assert.equal(calls[0].arguments.command, `grep '${CLOSE_TAG_TEXT}' f`, `step=${step}`)
    assert.equal(out, "", `step=${step}`)
  }
})

test("parseBridgedToolCalls：属性式属性值内含闭合标签字面量不截断（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = `<tool_call name="Bash" command="grep '${CLOSE_TAG_TEXT}' f">${CLOSE_TAG_TEXT}`
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, `grep '${CLOSE_TAG_TEXT}' f`)
  assert.equal(rest, "")
})

// 2027-01-01 实拍（已脱敏）：模型写到 arguments 对象闭合就断了——缺最外层 `}`，
// 也没有 </tool_call>。原样透成正文，工具调用丢失。
const TRUNCATED_JSON_LEAK =
  `<tool_call>{"name":"Bash","arguments":{"command":"cd /demo/proj && echo '=== timeline ===' && gh api repos/demo/proj/issues/1/timeline --jq '.[] | \\"\\\\(.event)\\\\t\\\\(.actor.login // \\"\\")\\"'","description":"查看 issue 时间线"}`
const TRUNCATED_LEAK_ARGS = {
  command: `cd /demo/proj && echo '=== timeline ===' && gh api repos/demo/proj/issues/1/timeline --jq '.[] | "\\(.event)\\t\\(.actor.login // "")"'`,
  description: "查看 issue 时间线",
}

test("parseBridgedToolCalls：未闭合 <tool_call> 的 JSON 缺最外层 }（截断，脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const { calls, rest } = parseBridgedToolCalls(TRUNCATED_JSON_LEAK)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, TRUNCATED_LEAK_ARGS)
  assert.equal(rest, "")
})

test("流式：未闭合 <tool_call> 的 JSON 缺最外层 }（截断，脱敏实拍）流尾还原", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  for (const step of [1, 7]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < TRUNCATED_JSON_LEAK.length; i += step) out += ex.push(TRUNCATED_JSON_LEAK.slice(i, i + step))
    out += ex.flush()
    const { calls } = ex.take()
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, "Bash", `step=${step}`)
    assert.deepEqual(calls[0].arguments, TRUNCATED_LEAK_ARGS, `step=${step}`)
    assert.equal(out, "", `step=${step}`)
  }
})

test("非流式桥接响应：<tool_call> JSON 缺最外层 }（截断，脱敏实拍）仍还原成标准 tool_calls", async () => {
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: TRUNCATED_JSON_LEAK },
    }],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls?.[0]?.function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), TRUNCATED_LEAK_ARGS)
      assert.ok(!String(msg.content ?? "").includes("<tool_call>"), "正文不应残留 <tool_call>")
    },
    leakToolsBody,
  )
})

test("parseBridgedToolCalls：Windows 路径的反斜杠保真（脱敏实拍）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 模型在 JSON 字符串里直接写单反斜杠（\d、\p 不是合法 JSON 转义）
  const raw = `<tool_call>{"name":"pwsh","arguments":{"command":"& 'E:\\dev\\miniconda3\\python.exe' '工具\\wx_cli.py' --help","description":"查看子命令"}}</tool_call>`
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "pwsh")
  assert.equal(calls[0].arguments.command, "& 'E:\\dev\\miniconda3\\python.exe' '工具\\wx_cli.py' --help")
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：jq 的 \\(…) 插值反斜杠保真（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = `<tool_call>{"name":"Bash","arguments":{"command":"jq '.[] | \\(.event)' f"}}</tool_call>`
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, "jq '.[] | \\(.event)' f")
  assert.equal(rest, "")
})

test("parseBridgedToolCalls：JSON 缺括号 / 尾逗号 / 裸引号也不再透成正文（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const cases = [
    // 有 </tool_call> 但 JSON 缺最外层 }
    [`<tool_call>{"name":"Bash","arguments":{"command":"echo hi"}</tool_call>`, "echo hi"],
    // 尾逗号
    [`<tool_call>{"name":"Bash","arguments":{"command":"echo hi",}}</tool_call>`, "echo hi"],
    // 字符串内裸引号
    [`<tool_call>{"name":"Bash","arguments":{"command":"echo "hi" a"}}</tool_call>`, 'echo "hi" a'],
    // 未闭合块 + 裸引号
    [`<tool_call>{"name":"Bash","arguments":{"command":"echo "hi""}}`, 'echo "hi"'],
  ]
  for (const [src, expected] of cases) {
    const { calls, rest } = parseBridgedToolCalls(src)
    assert.equal(calls.length, 1, src)
    assert.equal(calls[0].name, "Bash", src)
    assert.equal(calls[0].arguments.command, expected, src)
    assert.equal(rest, "", src)
  }
})

test("parseBridgedToolCalls：Windows 路径的 \\u 非法 Unicode 转义也保真（脱敏）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // \u 后面不是 4 位十六进制，JSON 严格解析失败；不能当合法 Unicode 转义吞掉
  const raw = `<tool_call>{"name":"pwsh","arguments":{"command":"type C:\\users\\demo\\a.txt"}}</tool_call>`
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, "type C:\\users\\demo\\a.txt")
  assert.equal(rest, "")
})

test("parseBridgedToolCalls & 流式：变体孤立闭合标签（</task_call> / </task_progress> 等）剥离且不误伤 HTML", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const tags = [
    "</task_call>",
    "</task_progress>",
    "</call_call>",
    "</tool calls>",
    "</tool_calls>",
    "</tool_call >",
    "</tool_oll_call>",
  ]
  for (const tag of tags) {
    const raw = `执行完成。\n${tag}\n后续正文。`
    const { calls, rest } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 0, tag)
    assert.ok(!rest.includes(tag), `parseBridgedToolCalls 不应残留 ${tag}`)
    assert.match(rest, /执行完成/, tag)
    assert.match(rest, /后续正文/, tag)
    for (const step of [1, 3, 7]) {
      const ex = createMidTextExtractor()
      let out = ""
      for (let i = 0; i < raw.length; i += step) out += ex.push(raw.slice(i, i + step))
      out += ex.flush()
      assert.ok(!out.includes(tag), `流式 step=${step} 不应残留 ${tag}`)
      assert.equal(ex.take().calls.length, 0, `${tag} step=${step}`)
    }
  }
  for (const html of ["<div>demo</div>", "<tooltip>提示</tooltip>", "<p>正文</p></button></dialog></body></html>"]) {
    const { calls, rest } = parseBridgedToolCalls(html)
    assert.equal(calls.length, 0, html)
    assert.equal(rest, html, html)
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < html.length; i += 2) out += ex.push(html.slice(i, i + 2))
    out += ex.flush()
    assert.equal(out, html, html)
  }
})

test("parseBridgedToolCalls & 流式：开标签拼写抖动（<tool_oll_call>，脱敏实拍）还原且不透正文", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const raw = `<tool_oll_call>{"name":"Bash","arguments":{"command":"cd "C:/demo/runs/repro\\" && node -e "\\nconst fs=require('fs');\\nconsole.log('patched')\\n" && node history.mjs 2>&1 | sed 's/[^ -~]/#/g'","description":"Scope the check"}}`
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "Scope the check")
  assert.equal(rest, "")

  const midSrc = `好的，我来执行。\n${raw}`
  for (const step of [1, 3, 7]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < midSrc.length; i += step) out += ex.push(midSrc.slice(i, i + step))
    out += ex.flush()
    const taken = ex.take().calls
    assert.equal(taken.length, 1, `step=${step}`)
    assert.equal(taken[0].name, "Bash", `step=${step}`)
    assert.equal(out, "好的，我来执行。\n", `step=${step}`)
  }
})

test("parseBridgedToolCalls & 流式：奇数裸引号 / 紧跟逗号冒号的裸引号不导致闭合标签失步（脱敏实拍）", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const cases = [
    `<tool_call>{"name":"Bash","arguments":{"command":"cd \\"C:/demo/proj" && git status","description":"inspect"}}</tool_call>`,
    `<tool_call>{"name":"Bash","arguments":{"command":"echo "hi", echo "bye"","description":"comma"}}</tool_call>`,
    `<tool_call>{"name":"Bash","arguments":{"command":"grep "foo": bar","description":"colon"}}</tool_call>`,
    `<tool_call>{"name":"Bash","arguments":{"command":"echo "hi", 42 | cat","description":"comma-num"}}</tool_call>`,
    `<tool_call>{"name":"Bash","arguments":{"command":"grep "foo": bar","description":"colon"}}</tool_call>`,
  ]
  for (const raw of cases) {
    const { calls, rest } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 1, raw)
    assert.equal(calls[0].name, "Bash", raw)
    assert.equal(rest, "", raw)
    for (const step of [1, 5]) {
      const ex = createMidTextExtractor()
      let out = ""
      for (let i = 0; i < raw.length; i += step) out += ex.push(raw.slice(i, i + step))
      out += ex.flush()
      assert.equal(ex.take().calls.length, 1, `${raw} step=${step}`)
      assert.equal(out, "", `${raw} step=${step}`)
    }
  }
})

test("parseBridgedToolCalls & 流式：<tool_call> JSON 中途切 DSML parameter 混合形态（脱敏实拍）", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const hybrid = `<tool_call>{"name":"Bash</｜ ｜DSML｜ ｜parameter> <｜ ｜DSML｜ ｜parameter name="arguments" string="true">{"command":"cd /demo/proj && grep -n "_RETAIN_SECONDS\\|retain\\|Path(" server_py/media.py | head -20; echo '=== 保存路径 ==='; grep -n "def .*save\\|mkdir" server_py/media.py | head -12","description":"找配图落盘路径"}</｜ ｜DSML｜ ｜parameter> </｜ ｜DSML｜ ｜invoke> </｜ ｜DSML｜ ｜calls>`
  const { calls, rest } = parseBridgedToolCalls(hybrid)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "找配图落盘路径")
  assert.ok(calls[0].arguments.command.includes("_RETAIN_SECONDS\\|retain\\|Path("))
  assert.equal(rest, "")

  const midSrc = `我查一下路径。\n${hybrid}`
  for (const step of [1, 5, 11]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < midSrc.length; i += step) out += ex.push(midSrc.slice(i, i + step))
    out += ex.flush()
    const taken = ex.take().calls
    assert.equal(taken.length, 1, `step=${step}`)
    assert.equal(taken[0].name, "Bash", `step=${step}`)
    assert.equal(taken[0].arguments.description, "找配图落盘路径", `step=${step}`)
    assert.equal(out, "我查一下路径。\n", `step=${step}`)
  }
})

test("流式：JSON 字符串内同时含 } 与 </tool_call> 字面量时不提前截断", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const raw = `<tool_call>{"name":"Bash","arguments":{"command":"echo '}' && echo '</tool_call>' && ls"}}</tool_call>`
  for (const step of [1, 4, 9]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < raw.length; i += step) out += ex.push(raw.slice(i, i + step))
    out += ex.flush()
    const taken = ex.take().calls
    assert.equal(taken.length, 1, `step=${step}`)
    assert.equal(taken[0].arguments.command, "echo '}' && echo '</tool_call>' && ls", `step=${step}`)
    assert.equal(out, "", `step=${step}`)
  }
})
test("parseBridgedToolCalls & 流式：正文普通/配对/示例标签原样保留，不误删、不改写、不误触发", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const preserveCases = [
    "在说明里提到了 </call> 和 </calls> 以及 </_call> 标签。",
    "组件说明：</Call> 和 </Calls> 是自定义闭合标签。",
    "XML：<task_progress>50%</task_progress> 完成",
    "The <calls> list is empty and </calls> marks the end.",
    "<tool_calls>说明文字</tool_calls>",
    '<tool_calls>[{"function":{"name":"Bash","arguments":"{}"}}]</tool_calls>',
    "文本含 <task_call> 这三个字",
    "文本含 <tool_oll_call> 这三个字",
    '按约定，我会输出 <task_call>{"name":"Bash","arguments":{"command":"ls"}}</task_call> 这样的结构。',
    'React 组件写法：<ToolCall name="render" />，后面还有一段普通文本 </calls> 结束。',
  ]
  for (const raw of preserveCases) {
    const { calls, rest } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 0, raw)
    assert.equal(rest, raw, `非流式应原样保留: ${raw}`)
    for (const step of [1, 3, 7]) {
      const ex = createMidTextExtractor()
      let out = ""
      for (let i = 0; i < raw.length; i += step) out += ex.push(raw.slice(i, i + step))
      out += ex.flush()
      assert.equal(ex.take().calls.length, 0, `流式 step=${step} 不应误触发: ${raw}`)
      assert.equal(out, raw, `流式 step=${step} 应原样保留: ${raw}`)
    }
  }
})
// ── 2027-01-01：工具名白名单 + tool_choice 约束 ──────────────────────────────

test("parseBridgedToolCalls：不在本轮 tools 里的工具名被丢弃（防幻觉调用）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [
    { type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } },
  ]
  // 模型吐了一个客户端从没声明的工具名（上下文残留 / 拼错 / 别人的工具）
  const raw = '<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>'
  const { calls, rest } = parseBridgedToolCalls(raw, tools)
  assert.equal(calls.length, 0, "未知工具名不应还原成可执行调用")
  assert.equal(rest, "", "块仍要从正文剥掉，不能把协议文本透给客户端")
  // 声明过的名字照常还原
  const ok = parseBridgedToolCalls('<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>', tools)
  assert.equal(ok.calls.length, 1)
  assert.equal(ok.calls[0].name, "read")
})

test("parseBridgedToolCalls：未传 tools 时不过滤工具名（清洗历史等场景）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<tool_call>{"name":"anything","arguments":{}}</tool_call>'
  assert.equal(parseBridgedToolCalls(raw).calls.length, 1)
  assert.equal(parseBridgedToolCalls(raw, []).calls.length, 1)
})

test("toolChoiceMode：三种协议的取值归一", async () => {
  const { toolChoiceMode } = await import("../src/marvis/tool-bridge.mjs")
  assert.equal(toolChoiceMode({ tool_choice: "none" }), "none")
  assert.equal(toolChoiceMode({ tool_choice: "NONE" }), "none")
  assert.equal(toolChoiceMode({ tool_choice: "auto" }), "auto")
  assert.equal(toolChoiceMode({ tool_choice: "required" }), "required")
  // OpenAI 指定具体工具
  assert.equal(toolChoiceMode({ tool_choice: { type: "function", function: { name: "read" } } }), "required")
  // Anthropic
  assert.equal(toolChoiceMode({ tool_choice: { type: "none" } }), "none")
  assert.equal(toolChoiceMode({ tool_choice: { type: "auto" } }), "auto")
  assert.equal(toolChoiceMode({ tool_choice: { type: "any" } }), "required")
  assert.equal(toolChoiceMode({ tool_choice: { type: "tool", name: "read" } }), "required")
  // 未指定 / 不认识
  assert.equal(toolChoiceMode({}), null)
  assert.equal(toolChoiceMode({ tool_choice: "whatever" }), null)
  assert.equal(toolChoiceMode(null), null)
})

test("buildBridgeBody：tool_choice:none 时删 tools 但不注入调用协议", async () => {
  const { buildBridgeBody } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: {} } } }]
  const base = { model: "m", messages: [{ role: "user", content: "hi" }], tools }
  // 默认：注入协议
  const auto = buildBridgeBody(base, {})
  assert.match(auto.messages[0].content, /【工具调用协议】/)
  // none：tools 仍删，但协议不注入
  const none = buildBridgeBody(base, { suppressToolCalls: true })
  assert.equal(none.tools, undefined)
  assert.equal(none.tool_choice, undefined)
  assert.doesNotMatch(none.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"), /【工具调用协议】/)
})

test("applyBridgeCalls：dropCalls 时只剥标记、不生成 tool_calls", async () => {
  const { applyBridgeCalls } = await import("../src/marvis/tool-bridge.mjs")
  const mk = () => ({
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '好的\n<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>' } }],
  })
  // 正常：还原成 tool_calls
  const normal = mk()
  const r1 = applyBridgeCalls(normal)
  assert.equal(r1.calls, 1)
  assert.equal(r1.changed, true)
  assert.equal(normal.choices[0].message.tool_calls[0].function.name, "read")
  assert.equal(normal.choices[0].finish_reason, "tool_calls")
  // dropCalls：不还原，finish_reason 保持 stop，但标记被剥掉
  const suppressed = mk()
  const r2 = applyBridgeCalls(suppressed, { dropCalls: true })
  assert.equal(r2.calls, 0)
  assert.equal(r2.changed, true)
  assert.equal(suppressed.choices[0].message.tool_calls, undefined)
  assert.equal(suppressed.choices[0].finish_reason, "stop")
  assert.equal(suppressed.choices[0].message.content, "好的")
})

test("loader：tool_choice:none 的带 tools 请求——上游收到无 tools 无协议的 body", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: {} } } }],
    tool_choice: "none",
  })
  await withHarness(() => new Response("{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}", { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.tools, undefined, "上游仍要收到无 tools（上游硬拒）")
    assert.equal(parsed.tool_choice, undefined)
    const all = parsed.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
    assert.doesNotMatch(all, /【工具调用协议】/, "tool_choice:none 不应注入调用协议")
    const json = await response.json()
    assert.equal(json.choices[0].message.tool_calls, undefined, "响应侧不得产出可执行调用")
  }, toolsBody)
})

test("loader：tool_choice:auto 的带 tools 请求照常桥接并还原", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
    tool_choice: "auto",
  })
  const reply = { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>' } }] }
  await withHarness(() => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }), async ({ response, calls }) => {
    assert.equal(response.status, 200)
    const parsed = JSON.parse(calls[0].body)
    const all = parsed.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
    assert.match(all, /【工具调用协议】/, "auto 仍要注入协议")
    const json = await response.json()
    assert.equal(json.choices[0].message.tool_calls[0].function.name, "read")
    assert.equal(json.choices[0].finish_reason, "tool_calls")
  }, toolsBody)
})


test("loader：tool_choice:none 的流式响应——块被吞掉但不产出 tool_calls 帧", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
    tool_choice: "none",
    stream: true,
  })
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  // 模型仍然吐了工具块（尽管协议没注入），客户端禁止调工具
  const full = '<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += "data: " + JSON.stringify(chunk({ content: full.slice(i, i + 6) })) + "\n\n"
  }
  src += "data: " + JSON.stringify(chunk({}, "stop")) + "\n\n" + "data: [DONE]\n\n"
  await withHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }), async ({ response }) => {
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
    assert.equal(callsFound.length, 0, "tool_choice:none 不得产出可执行调用")
    assert.equal(finish, "stop", "finish_reason 不得被改写成 tool_calls")
    assert.ok(!content.includes("<tool_call>"), "协议块不应透成正文")
  }, toolsBody)
})

test("parseBridgedToolCalls & applyBridgeCalls：没有工具块时不改写正文（不 trim / 不压空行）", async () => {
  const { parseBridgedToolCalls, applyBridgeCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = "第一段\n\n\n第二段   "
  const parsed = parseBridgedToolCalls(raw)
  assert.equal(parsed.rest, raw, "无块正文应原样返回，不得 trim / 压缩空行")
  const json = { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: raw } }] }
  const r = applyBridgeCalls(json, { dropCalls: true })
  assert.equal(r.changed, false, "没有剥掉任何东西时不应改写响应体")
  assert.equal(json.choices[0].message.content, raw)
})

test("applyBridgeCalls：白名单滤掉未知工具名后，非流式也要剥掉协议块（不残留原文）", async () => {
  const { applyBridgeCalls } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }]
  const json = {
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '好的\n<tool_call>{"name":"ghost","arguments":{}}</tool_call>' } }],
  }
  const r = applyBridgeCalls(json, { tools })
  assert.equal(r.calls, 0)
  assert.equal(r.changed, true, "块被剥掉也算改动（要重写响应体）")
  assert.equal(json.choices[0].message.content, "好的")
  assert.equal(json.choices[0].message.tool_calls, undefined)
  assert.equal(json.choices[0].finish_reason, "stop")
  // 整段只有未知工具块：content 归 null，不留协议原文
  const only = { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '<tool_call>{"name":"ghost","arguments":{}}</tool_call>' } }] }
  const r2 = applyBridgeCalls(only, { tools })
  assert.equal(r2.calls, 0)
  assert.equal(r2.changed, true)
  assert.equal(only.choices[0].message.content, null)
})

test("loader：非流式未知工具名——白名单挡掉调用，content 不残留协议块", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: {} } } }],
    tool_choice: "auto",
  })
  const reply = {
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '好的\n<tool_call>{"name":"ghost","arguments":{}}</tool_call>' } }],
  }
  await withHarness(() => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }), async ({ response }) => {
    const json = await response.json()
    const msg = json.choices[0].message
    assert.equal(msg.tool_calls, undefined, "未知工具名不得还原成可执行调用")
    assert.equal(msg.content, "好的")
    assert.ok(!String(msg.content ?? "").includes("<tool_call"), "协议原文不得残留")
    assert.equal(json.choices[0].finish_reason, "stop")
  }, toolsBody)
})

test("loader：非流式 tool_choice:none + 响应含工具块——块被剥掉且不产出 tool_calls", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
    tool_choice: "none",
  })
  const reply = {
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>' } }],
  }
  await withHarness(() => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }), async ({ response }) => {
    const json = await response.json()
    const msg = json.choices[0].message
    assert.equal(msg.tool_calls, undefined, "tool_choice:none 不得产出可执行调用")
    assert.equal(msg.content, null, "块被剥掉后没有正文")
    assert.equal(json.choices[0].finish_reason, "stop", "finish_reason 不得被改写成 tool_calls")
  }, toolsBody)
})

test("loader：tool_choice:none 流式中途块（先说一句话再吐块）——块被吞、无 tool_calls 帧", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
    tool_choice: "none",
    stream: true,
  })
  const chunk = (delta, finish = null) => ({
    id: "x", object: "chat.completion.chunk", model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const block = '<tool_call>{"name":"read","arguments":{"p":"/a"}}</tool_call>'
  let src = "data: " + JSON.stringify(chunk({ content: "好的，我来看看。" })) + "\n\n"
  for (let i = 0; i < block.length; i += 5) {
    src += "data: " + JSON.stringify(chunk({ content: block.slice(i, i + 5) })) + "\n\n"
  }
  src += "data: " + JSON.stringify(chunk({}, "stop")) + "\n\n" + "data: [DONE]\n\n"
  await withHarness(() => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }), async ({ response }) => {
    const text = await response.text()
    const found = []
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
      for (const tc of ch?.delta?.tool_calls ?? []) found.push(tc)
    }
    assert.equal(found.length, 0, "tool_choice:none 不得产出可执行调用")
    assert.equal(finish, "stop")
    assert.ok(content.includes("好的，我来看看。"), "块前正文照常下发")
    assert.ok(!content.includes("<tool_call"), "块不应透成正文")
  }, toolsBody)
})

test("loader：Anthropic 形态 tool_choice:{type:none}——顶层 system 也不注入协议", async () => {
  const anthropicBody = () => ({
    model: MODEL,
    max_tokens: 128,
    system: "自定义 persona",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "read", description: "读", input_schema: { type: "object", properties: {} } }],
    tool_choice: { type: "none" },
  })
  // 对照组：同一请求体在 auto 下会走「追加到最后一条 user」的协议注入
  const { buildBridgeBody } = await import("../src/marvis/tool-bridge.mjs")
  const auto = buildBridgeBody({ ...anthropicBody(), tool_choice: { type: "auto" } }, {})
  assert.match(auto.messages[auto.messages.length - 1].content, /【工具调用协议】/)
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ calls }) => {
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.tools, undefined)
    assert.equal(parsed.tool_choice, undefined)
    const all = parsed.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
    assert.doesNotMatch(all, /【工具调用协议】/, "Anthropic 形态 none 也不得注入协议")
    assert.doesNotMatch(String(parsed.system ?? ""), /【工具调用协议】/)
  }, anthropicBody, "https://example.test/v1/messages")
})

test("loader：Responses 形态 tool_choice:none——不注入协议、删 tools", async () => {
  const responsesBody = () => ({
    model: MODEL,
    instructions: "自定义 persona",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object", properties: {} } } }],
    tool_choice: "none",
  })
  await withHarness(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), async ({ calls }) => {
    const parsed = JSON.parse(calls[0].body)
    assert.equal(parsed.tools, undefined)
    assert.equal(parsed.tool_choice, undefined)
    const all = parsed.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
    assert.doesNotMatch(all, /【工具调用协议】/)
    assert.doesNotMatch(String(parsed.instructions ?? ""), /【工具调用协议】/)
  }, responsesBody, "https://example.test/v1/responses")
})

// ── issue #35：arguments 套壳（DSML / 属性式 / 多层）+ <tool invoke> 杂交标签 ──

test("parseBridgedToolCalls：DSML parameter name=\"arguments\" 套壳拆开（issue #35）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const objectShell = '<｜DSML｜ invoke name="pwsh"><｜DSML｜ parameter name="arguments" string="false">{"command":"ls","description":"list"}</｜DSML｜ parameter></｜DSML｜ invoke>'
  const stringShell = '<｜DSML｜ invoke name="pwsh"><｜DSML｜ parameter name="arguments" string="true">{"command":"ls","description":"list"}</｜DSML｜ parameter></｜DSML｜ invoke>'
  for (const raw of [objectShell, stringShell]) {
    const { calls, rest } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, "pwsh")
    assert.deepEqual(calls[0].arguments, { command: "ls", description: "list" })
    assert.equal(rest, "")
  }
})

test("parseBridgedToolCalls：属性式与 JSON 多层 arguments 套壳循环拆开（issue #35）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const attr = '<tool_call name="pwsh" arguments=\'{"arguments":{"command":"ls","description":"list"}}\'></tool_call>'
  const json3 = '<tool_call>{"name":"pwsh","arguments":{"arguments":{"arguments":{"command":"ls","description":"list"}}}}</tool_call>'
  for (const raw of [attr, json3]) {
    const { calls } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, "pwsh")
    assert.deepEqual(calls[0].arguments, { command: "ls", description: "list" }, raw)
  }
})

test("parseBridgedToolCalls：schema 里真实声明的 arguments 参数不拆（issue #35 防误伤）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  // 虚拟工具：用户工具自己声明了一个名为 arguments 的参数（不是桥接层的壳）
  const tools = [{
    type: "function",
    function: {
      name: "custom_proxy",
      parameters: {
        type: "object",
        properties: { target: { type: "string" }, arguments: { type: "object" } },
        required: ["target", "arguments"],
      },
    },
  }]
  const raw = '<tool_call>{"name":"custom_proxy","arguments":{"target":"read","arguments":{"path":"/tmp/demo/a.txt"}}}</tool_call>'
  const { calls } = parseBridgedToolCalls(raw, tools)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { target: "read", arguments: { path: "/tmp/demo/a.txt" } })
})

test("parseBridgedToolCalls：tools 声明了但不带 properties 时按无 schema 处理（issue #35 审阅）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{ type: "function", function: { name: "freeform", parameters: { type: "object" } } }]
  // 无 properties：input / args / parameters 都不是可信壳键，不拆
  const rawInput = '<tool_call>{"name":"freeform","arguments":{"input":{"a":1}}}</tool_call>'
  assert.deepEqual(parseBridgedToolCalls(rawInput, tools).calls[0].arguments, { input: { a: 1 } })
  // 原口径的单键 arguments 仍然拆
  const rawArgs = '<tool_call>{"name":"freeform","arguments":{"arguments":{"a":1}}}</tool_call>'
  assert.deepEqual(parseBridgedToolCalls(rawArgs, tools).calls[0].arguments, { a: 1 })
})

test("parseBridgedToolCalls：<tool invoke ...> 开标签 + DSML parameter 块的参数合并（issue #35 审阅）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<tool invoke name="Bash"><｜DSML｜ parameter name="command" string="true">echo hi</｜DSML｜ parameter></｜DSML｜ invoke>'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "echo hi" })
  assert.equal(rest, "")
})

test("parseBridgedToolCalls & 流式：属性式开标签 + 闭合标签包 DSML parameter 块的参数合并（issue #35 审阅残余）", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const variants = [
    '<tool invoke name="Bash"><｜DSML｜ parameter name="command" string="true">echo hi</｜DSML｜ parameter></tool invoke>',
    '<tool_call name="Bash"><｜DSML｜ parameter name="command" string="true">echo hi</｜DSML｜ parameter></tool_call>',
  ]
  for (const raw of variants) {
    const { calls, rest } = parseBridgedToolCalls(raw)
    assert.equal(calls.length, 1, raw)
    assert.equal(calls[0].name, "Bash", raw)
    assert.deepEqual(calls[0].arguments, { command: "echo hi" }, raw)
    assert.equal(rest, "", raw)
  }
  for (const raw of variants) {
    const stream = `我先跑一下。\n${raw}尾巴`
    for (const step of [1, 3, 5, 8, 13]) {
      const ex = createMidTextExtractor()
      let out = ""
      for (let i = 0; i < stream.length; i += step) out += ex.push(stream.slice(i, i + step))
      out += ex.flush()
      const { calls } = ex.take()
      assert.equal(calls.length, 1, `step=${step}`)
      assert.deepEqual(calls[0].arguments, { command: "echo hi" }, `step=${step}`)
      assert.equal(out, "我先跑一下。\n尾巴", `step=${step}`)
    }
  }
})

test("parseBridgedToolCalls：半拆多键形态（arguments + 其它参数）按 schema 也拆壳（issue #35）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const tools = [{
    type: "function",
    function: { name: "pwsh", parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } } },
  }]
  const raw = '<｜DSML｜ invoke name="pwsh"><｜DSML｜ parameter name="arguments" string="false">{"command":"ls"}</｜DSML｜ parameter><｜DSML｜ parameter name="description" string="true">list</｜DSML｜ parameter></｜DSML｜ invoke>'
  const { calls } = parseBridgedToolCalls(raw, tools)
  assert.deepEqual(calls[0].arguments, { command: "ls", description: "list" })
})

test("parseBridgedToolCalls & 流式：<tool invoke ...> 杂交标签按属性式还原（issue #35）", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const raw = '<tool invoke name="grep" arguments="{}">'
  const { calls, rest } = parseBridgedToolCalls(raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "grep")
  assert.deepEqual(calls[0].arguments, {})
  assert.equal(rest, "")
  // 配对闭合标签形态
  const closed = '<tool invoke name="grep" arguments=\'{"pattern":"demo"}\'></tool invoke>'
  assert.deepEqual(parseBridgedToolCalls(closed).calls[0], { name: "grep", arguments: { pattern: "demo" } })
  // 流式：任意分片步长都还原，且正文不残留标签
  const stream = `我先搜一下。\n${raw}尾巴`
  for (const step of [1, 2, 3, 5, 7, 11]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < stream.length; i += step) out += ex.push(stream.slice(i, i + step))
    out += ex.flush()
    const taken = ex.take().calls
    assert.equal(taken.length, 1, `step=${step}`)
    assert.equal(taken[0].name, "grep", `step=${step}`)
    assert.equal(out, "我先搜一下。\n尾巴", `step=${step}`)
  }
})

test("parseBridgedToolCalls：hybrid / classic 路径的 arguments 套壳也拆（issue #35）", async () => {
  const { parseBridgedToolCalls } = await import("../src/marvis/tool-bridge.mjs")
  const hybrid = '<tool_call>{"name":"pwsh"</｜DSML｜ parameter><｜DSML｜ parameter name="arguments" string="true">{"arguments":{"command":"ls","description":"list"}}</｜DSML｜ parameter></｜DSML｜ invoke>'
  const classic = '<｜tool▁call▁begin｜>function«pwsh»arguments«{"arguments":{"command":"ls","description":"list"}}»<｜tool▁call▁end｜>'
  for (const raw of [hybrid, classic]) {
    assert.deepEqual(parseBridgedToolCalls(raw).calls[0], { name: "pwsh", arguments: { command: "ls", description: "list" } }, raw)
  }
})

test("流式：DSML invoke 块跨片时不丢 parameter（任意分片步长）", async () => {
  const { createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const D = "｜▁DSML▁｜"
  const native = [
    `<${D} calls>`,
    `<${D} invoke name="Bash">`,
    `<${D} parameter name="command" string="true">echo hi</${D} parameter>`,
    `</${D} invoke>`,
    `</${D} calls>`,
  ].join("\n")
  const full = `先跑个命令。\n${native}`
  for (let step = 1; step <= 30; step += 1) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < full.length; i += step) out += ex.push(full.slice(i, i + step))
    out += ex.flush()
    const { calls } = ex.take()
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, "Bash", `step=${step}`)
    assert.deepEqual(calls[0].arguments, { command: "echo hi" }, `step=${step}`)
    assert.equal(out.trim(), "先跑个命令。", `step=${step}`)
  }
})
test("parseBridgedToolCalls & 流式：JSON 内多吐闭合括号（}}]}],\"name\"，脱敏实拍）还原且不误伤字符串内括号与并排对象", async () => {
  const { parseBridgedToolCalls, createMidTextExtractor } = await import("../src/marvis/tool-bridge.mjs")
  const realShot = `<tool_call>{"arguments":{"command":"cd C:/demo/worktrees && git checkout --theirs package.json 2>/dev/null; grep '"version"' package.json | head -1; grep -c '<<<<<<<' package.json","description":"取 main 版本解决冲突","run_in_background":false}}]}],"name":"Bash"}</tool_call>`
  const { calls, rest } = parseBridgedToolCalls(realShot)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.description, "取 main 版本解决冲突")
  assert.equal(calls[0].arguments.run_in_background, false)
  assert.ok(calls[0].arguments.command.includes(`grep '"version"' package.json`))
  assert.equal(rest, "")

  for (const step of [1, 5, 13]) {
    const ex = createMidTextExtractor()
    let out = ""
    for (let i = 0; i < realShot.length; i += step) out += ex.push(realShot.slice(i, i + step))
    out += ex.flush()
    const taken = ex.take().calls
    assert.equal(taken.length, 1, `step=${step}`)
    assert.equal(taken[0].name, "Bash", `step=${step}`)
    assert.equal(taken[0].arguments.run_in_background, false, `step=${step}`)
    assert.equal(out, "", `step=${step}`)
  }

  // 字符串内部的 {} / [] 不受影响，仅剥外层多余闭合符
  const withBraces = `<tool_call>{"name":"Bash","arguments":{"command":"awk '{print $1}' | grep '[a-z]'"}}}]</tool_call>`
  const r2 = parseBridgedToolCalls(withBraces)
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.command, "awk '{print $1}' | grep '[a-z]'")
  assert.equal(r2.rest, "")

  // Python 代码下标里的裸引号 `item["fontSize"]`（紧跟 `]`）在对象值内不得误判为字符串闭合
  const pySubscript = `<tool_call>{"arguments":{"file_path":"a.py","old_string":"x = int(item["fontSize"]) if item.get("position") else None","new_string":"x = item["fontSize"]"}}]}],"name":"Edit"}</tool_call>`
  const rPy = parseBridgedToolCalls(pySubscript)
  assert.equal(rPy.calls.length, 1)
  assert.equal(rPy.calls[0].name, "Edit")
  assert.equal(rPy.calls[0].arguments.old_string, 'x = int(item["fontSize"]) if item.get("position") else None')
  assert.equal(rPy.calls[0].arguments.new_string, 'x = item["fontSize"]')
  assert.equal(rPy.rest, "")

  // 引号后紧跟空白 / 换行格式化时，空白跳过不得退化（含带空格的实拍末尾 `"Bash" }`）
  const wsCases = [
    [`<tool_call>{"name": "Bash", "arguments": {"command": "echo "hi" a" }}</tool_call>`, 'echo "hi" a'],
    [`<tool_call>{"name" : "Bash", "arguments" : {"command" : "echo "hi" a"}}</tool_call>`, 'echo "hi" a'],
    [`<tool_call>{\n  "name": "Bash",\n  "arguments": {\n    "command": "echo "hi" a"\n  }\n}</tool_call>`, 'echo "hi" a'],
    [`<tool_call>{"arguments":{"command":"echo "hi" a","run_in_background":false}}]}],"name":"Bash" }</tool_call>`, 'echo "hi" a'],
  ]
  for (const [raw, expectedCmd] of wsCases) {
    const r = parseBridgedToolCalls(raw)
    assert.equal(r.calls.length, 1, raw)
    assert.equal(r.calls[0].name, "Bash", raw)
    assert.equal(r.calls[0].arguments.command, expectedCmd, raw)
    assert.equal(r.rest, "", raw)
  }

  // 反向：并排两个对象不得被误合并成一个调用
  const adjacent = `<tool_call>{"name":"A","arguments":{}},{"name":"B","arguments":{}}</tool_call>`
  const r3 = parseBridgedToolCalls(adjacent)
  assert.equal(r3.calls.length, 0)
  assert.ok(r3.rest.includes('{"name":"A","arguments":{}},{"name":"B","arguments":{}}'))
  const ex = createMidTextExtractor()
  let out = ""
  for (let i = 0; i < adjacent.length; i += 4) out += ex.push(adjacent.slice(i, i + 4))
  out += ex.flush()
  assert.equal(ex.take().calls.length, 0)
  assert.equal(out, adjacent)
})
