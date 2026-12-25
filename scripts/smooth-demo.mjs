// 流式平滑的 A/B 演示 —— 同一份上游字节，一条走「原始」、一条走「平滑」，并排量给你看
//
// 用法：
//   node scripts/smooth-demo.mjs                                       # 默认模型 + 800ms 预算
//   node scripts/smooth-demo.mjs marvis/hy4 800
//   node scripts/smooth-demo.mjs marvis/deepseek-v4.1-flash-external 1500
//   npm run demo:smooth -- marvis/deepseek-v4.1-flash-external 800     # 等价写法
//
// 后面两个参数只在调收尾时用得上：
//   node scripts/smooth-demo.mjs <model> <budgetMs> <catchupEndS> <tailMs>
//   （tailMs 不传时按 max(400, budgetMs/2) 联动）
//
// 做法：对本地 magpie 网关发一次流式请求，用 `body.tee()` 把**同一份字节**分两路 ——
//   一路原样统计（客户端现在看到的粒度），一路进平滑层（开着这个开关后看到的粒度）。
// 这样两条时间线来自同一次生成，模型快慢不会干扰对比。

import { smoothStream } from "../src/marvis/smooth-stream.mjs"

const GATEWAY = process.env.MAGPIE_GATEWAY ?? "http://127.0.0.1:3425/v1/chat/completions"
const model = process.argv[2] ?? "marvis/deepseek-v4.1-flash-external"
const budgetMs = Number(process.argv[3] ?? 800)
const catchupEndS = Number(process.argv[4] ?? 0.4)
const tailMs = Number(process.argv[5] ?? Math.max(400, Math.round(budgetMs / 2)))
const PROMPT = "写 500 字中文散文，主题是深夜末班地铁上的陌生人。直接正文，不要标题、不要列表、不要解释。"

/** 流式计数器：把字节流切成行，只数 delta.content 的字数（半行留到下次，避免重复计数） */
function counter() {
  let buffer = ""
  return (text) => {
    buffer += text
    let chars = 0
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "")
      buffer = buffer.slice(index + 1)
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      try {
        const piece = JSON.parse(data)?.choices?.[0]?.delta?.content
        if (typeof piece === "string") chars += [...piece].length
      } catch {
        /* 不是 JSON 就算了 */
      }
    }
    return chars
  }
}

/** 100ms 窗口覆盖率：从第一段正文到最后一段之间，有多少个 100ms 收到过新字 */
function coverage(samples, windowMs = 100) {
  if (!samples.length) return 0
  const buckets = new Set(samples.map((s) => Math.floor(s.t / windowMs)))
  const span = Math.floor(samples.at(-1).t / windowMs) - Math.floor(samples[0].t / windowMs) + 1
  return (buckets.size / Math.max(1, span)) * 100
}

/** 每 200ms 一格的时间线：数字 = 这一格里到了多少字 */
function timeline(samples, stepMs = 200) {
  if (!samples.length) return ["（没有正文）"]
  const start = samples[0].t
  const buckets = new Map()
  for (const s of samples) {
    const key = Math.floor((s.t - start) / stepMs)
    buckets.set(key, (buckets.get(key) ?? 0) + s.chars)
  }
  const max = Math.max(...buckets.keys())
  let row = ""
  for (let i = 0; i <= max; i++) row += String(buckets.get(i) ?? 0).padStart(4)
  return [row, `    ↑ 每格 ${stepMs}ms，起点是这一路第一个字出现的时刻`]
}

function summarize(label, samples) {
  const chars = samples.reduce((n, s) => n + s.chars, 0)
  const gaps = samples.slice(1).map((s, i) => s.t - samples[i].t)
  const sorted = [...gaps].sort((a, b) => a - b)
  const per = samples.map((s) => s.chars).sort((a, b) => a - b)
  console.log(`\n【${label}】`)
  console.log(`  正文 ${chars} 字，落在 ${samples.length} 次「有新字出现」上`)
  console.log(`  最长空档 ${(sorted.at(-1) ?? 0).toFixed(0)}ms   中位间隔 ${(sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(0)}ms`)
  console.log(`  每次出现的新字数 p50=${per[Math.floor(per.length / 2)] ?? "-"} max=${per.at(-1) ?? "-"}`)
  console.log(`  100ms 窗口里有新字的比例 ${coverage(samples).toFixed(0)}%`)
  for (const line of timeline(samples)) console.log(`  ${line}`)
  // 收尾那 200ms 放了多少字 —— 这一段是「最后一下蹦出来」的量，越小越好
  const tailWindow = samples.filter((s) => s.t >= (samples.at(-1)?.t ?? 0) - 200)
  const tailChars = tailWindow.reduce((n, s) => n + s.chars, 0)
  return {
    chars,
    last: samples.at(-1)?.t ?? 0,
    stall: sorted.at(-1) ?? 0,
    coverage: coverage(samples),
    tailChars,
  }
}

console.log(`请求 ${model}（平滑预算 ${budgetMs}ms）…`)
const started = performance.now()
const response = await fetch(GATEWAY, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "text/event-stream" },
  body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: PROMPT }], max_tokens: 1400 }),
})
if (!response.ok) {
  console.error(`网关回了 ${response.status}：${(await response.text()).slice(0, 300)}`)
  process.exit(1)
}

// 同一份字节分两路：tee 出来的两条流都会拿到完全一样的 chunk 与到达时刻
const [rawBranch, smoothBranch] = response.body.tee()

const rawSamples = []
const smoothSamples = []
const countRaw = counter()

const rawTask = (async () => {
  const reader = rawBranch.getReader()
  const decoder = new TextDecoder()
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    const t = performance.now() - started
    const chars = countRaw(decoder.decode(value, { stream: true }))
    if (chars > 0) rawSamples.push({ t, chars })
  }
})()

const smoothed = smoothStream(
  new Response(smoothBranch, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
  {
    budgetMs,
    catchupEndS,
    tailMs,
    onRelease: (chars) => smoothSamples.push({ t: performance.now() - started, chars }),
  },
)
const smoothTask = (async () => {
  for await (const _chunk of smoothed.body) {
    /* 时刻由 onRelease 记，这里只负责把流抽干 */
  }
})()

await Promise.all([rawTask, smoothTask])
console.log(`整条流结束：${((performance.now() - started) / 1000).toFixed(1)}s`)

const raw = summarize("原始（上游怎么来就怎么给 —— 客户端现在看到的）", rawSamples)
const smooth = summarize(`平滑后（预算 ${budgetMs}ms —— 开着开关后看到的）`, smoothSamples)

console.log("\n对照：")
console.log(`  字数 ${raw.chars} → ${smooth.chars}${raw.chars === smooth.chars ? "（一致 ✓）" : "（不一致 ✗）"}`)
console.log(`  最长空档 ${raw.stall.toFixed(0)}ms → ${smooth.stall.toFixed(0)}ms`)
console.log(`  100ms 覆盖率 ${raw.coverage.toFixed(0)}% → ${smooth.coverage.toFixed(0)}%`)
console.log(`  最后一个字：${(raw.last / 1000).toFixed(2)}s → ${(smooth.last / 1000).toFixed(2)}s（尾部 +${(smooth.last - raw.last).toFixed(0)}ms）`)
console.log(`  收尾 200ms 内蹦出来的字数：${raw.tailChars} → ${smooth.tailChars}（越小越不像「最后一下全砸出来」）`)
