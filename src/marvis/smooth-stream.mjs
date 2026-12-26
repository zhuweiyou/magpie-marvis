// 流式平滑 —— 把上游「一大块一大块」的 SSE 摊平成打字机节奏
//
// 为什么需要这一层（2026-12-25 实测，见 README「流式输出是一块一块的」）：
//   Marvis 网关不是逐 token flush，而是**攒到 ~4KB 才发一片**：直连上游抓到的 read 大小
//   扎堆在 4090 / 4096B，正文每 1.1~1.8 秒才到 100~170 字。客户端拿到的粒度就是
//   「停一下、蹦一段」，任何客户端都做不出打字机效果 —— 数据里就没有那个粒度。
//
// 这层不改上游、不改生成速度，只做一件事：把**已经收到的正文**先收进缓冲，按节奏放给宿主。
// 代价只有一个：最后一个字出现得晚一点。两个旋钮：
//   budgetMs（默认 800）= 常态滞后的**时间常数**：缓冲里通常压着约这么多秒的字；
//   tailMs （默认 max(400, budget/2)）= 收尾的**硬上限**：进入收尾后最多这么久把缓冲放完。
// 上游侧的首字延迟 / 生成速度 / token 计费都不变。
//
// ═══ 四条铁律 ═══════════════════════════════════════════════════════
//   1. **只动 `choices[].delta.content`**，而且只认 chat/completions 的形状。role、
//      tool_calls、finish_reason、usage、`[DONE]`、注释行一律原样透传 —— 改了它们等于
//      改了协议，宿主会解析失败。`/messages`、`/responses` 的 delta 形状不同，loader 不包这层。
//   2. **一个字都不能丢、顺序不能变**。收尾必须把缓冲放完再发 finish_reason；
//      正文和 tool_calls 混排时，先把缓冲放掉再发那条含 tool_calls 的事件（工具调用延迟敏感）。
//   3. **速率必须自适应**。固定速率（比如 1 字/16ms = 62.5 字/s）在上游平均 70 字/s 时
//      队列每秒积一点，13 秒后尾巴会晚 2.6 秒 —— 那才是真的「影响速度」。
//      这里按社区 weir 的「积压比例速率」放：cps = 积压 / 允许滞后秒数 ——
//      那条公式单独放在 weir-pacing.mjs（署名与许可见 THIRD-PARTY.md），本文件只管协议侧。
//   4. **上游断了就是断了**：不把截断伪装成「正常结束」，流以 error 收尾，宿主才能重试。
//
// ⚠ 别在 fetch 里读流做这件事之外的任何聚合：读流会毁掉上游的背压，见 loader.mjs 文件头。
//   这一层是**有界**的例外：缓冲最多压 budget，收尾最多 tailMs，然后立刻关流。
//
// 分工：本文件 = SSE 协议侧（分帧 / 保序 / 收尾）+ 开关解析（smoothSetting），节奏在 weir-pacing.mjs。
// 想去掉平滑：删本文件 + weir-pacing.mjs（以及两个测试、demo），去掉 loader.mjs 里的 `maybeSmooth`，
// 再删 context.mjs 里的 `smooth_stream` 选项。

import { PACING_DEFAULTS, createPacer } from "./weir-pacing.mjs"

const DEFAULTS = Object.freeze({
  frameMs: PACING_DEFAULTS.frameMs,
  /**
   * 允许「显示」落后「到达」多少毫秒 —— 也就是缓冲里最多压着多少字。
   * 唯一的平滑度旋钮：调大更顺、尾部更晚；调小更跟手、抖动更明显。
   */
  budgetMs: PACING_DEFAULTS.catchupS * 1000,
  catchupEndS: PACING_DEFAULTS.catchupEndS,
  /**
   * 收尾必须多久把缓冲放完（毫秒）—— 这是**硬上限**，不是时间常数。
   * 上游常把「最后一块正文 + finish_reason」一起 flush 过来，缓冲里压着 150~200 字：
   * 太快（比如 90ms）= 最后一段砸出来；纯按时间常数抽干 = 尾巴拖 1 秒以上。
   * 所以收尾按剩余字数和剩余帧数均摊，既摊得开、又能准时结束。
   * 不显式传时按 max(400, budgetMs/2) 联动：预算调大后缓冲更大，收尾也得跟着放宽，
   * 否则最后还是要在 400ms 里把更大一坨砸出去。
   */
  tailMs: 400,
  minCps: PACING_DEFAULTS.minCps,
  maxCps: PACING_DEFAULTS.maxCps,
})

/**
 * 读「流式平滑」开关（loader 与测试共用；env 压过供应商卡片上的开关）。
 *
 * 优先级：
 *   `MARVIS_SMOOTH=off|0|false|no`                  → 关
 *   `MARVIS_SMOOTH=on|1|true|yes`                   → 开，默认预算
 *   `MARVIS_SMOOTH=800`                             → 开，滞后预算 800ms
 *   插件选项 `smooth_stream`（布尔，默认关）          → 用户在供应商卡片里点的那一下
 *
 * ⚠ 别名（`on` / `1` / `true`）必须**先**判、再判数字：否则 `MARVIS_SMOOTH=1` 会被
 *   `Number("1")` 吃掉，变成 1ms 预算（等于没有平滑）。
 *
 * @param {any} input magpie 给插件的 input（`input.magpie.option` 在里面）
 * @param {{ provider?: string, env?: string | undefined }} [options]
 * @returns {{ enabled: boolean, budgetMs?: number }}
 */
export function smoothSetting(input, { provider = "marvis", env = process.env.MARVIS_SMOOTH } = {}) {
  const raw = String(env ?? "").trim().toLowerCase()
  if (raw) {
    if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return { enabled: false }
    if (raw === "on" || raw === "1" || raw === "true" || raw === "yes") return { enabled: true }
    const ms = Number(raw)
    if (Number.isFinite(ms) && ms > 0) return { enabled: true, budgetMs: ms }
  }
  let on = false
  try {
    const value = input?.magpie?.option?.(provider, "smooth_stream")
    if (typeof value === "boolean") on = value
  } catch {
    /* 老 magpie 没有 option()，按默认（关） */
  }
  return { enabled: on }
}

/**
 * 用模板信封拼一个「只有正文」的 chunk 事件。
 * 模板就是上游那条正文事件的**全部顶层字段**（id / created / model / object /
 * system_fingerprint…），这里只换 choices —— 不自己编字段，也不丢字段。
 *
 * @param {Record<string, any> | null} template
 * @param {number} index choice 下标（只可能是 0，多候选会被整条透传）
 * @param {string} content
 * @returns {string} 完整的 SSE 事件文本
 */
function chunkEvent(template, index, content) {
  const base = template && typeof template === "object" ? { ...template } : {}
  delete base.choices
  delete base.usage
  base.object = base.object ?? "chat.completion.chunk"
  base.choices = [{ index, delta: { content }, finish_reason: null }]
  return `data: ${JSON.stringify(base)}\n\n`
}

/** 去掉 delta 里的正文，其余字段（role / tool_calls / finish_reason 的载体）原样留着 */
function withoutContent(delta) {
  const next = { ...delta }
  delete next.content
  return next
}

/**
 * delta 里有没有**真的带内容**的「必须排在正文之后」字段。
 *
 * 只认非空的 `tool_calls` 数组与非空的 `function_call` 对象：上游 / 前置代理常把
 * 空的 `tool_calls: []`、`function_call: {}` 也序列化进每条 delta，把它们当成
 * 顺序敏感字段，会让每一条正文 delta 都走立即放行 —— 平滑静默失效（回归测试守着）。
 *
 * @param {Record<string, any>} delta
 * @returns {boolean}
 */
function hasOrderSensitiveDelta(delta) {
  if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) return true
  const call = delta?.function_call
  return Boolean(call && typeof call === "object" && !Array.isArray(call) && Object.keys(call).length > 0)
}

/**
 * 判断这个响应该不该平滑：只有 SSE（`text/event-stream`）才有意义。
 *
 * @param {Response} response
 * @returns {boolean}
 */
export function isEventStream(response) {
  if (!response || !response.body) return false
  const type = String(response.headers?.get?.("content-type") ?? "")
  return /event-stream/i.test(type)
}

/**
 * 把上游的 SSE 响应包一层「打字机节奏」。
 *
 * @param {Response} response        上游（或 normalizeStreaming 之后的）SSE 响应
 * @param {{ frameMs?: number, budgetMs?: number, catchupEndS?: number, tailMs?: number, minCps?: number, maxCps?: number, onRelease?: (chars: number) => void }} [options]
 * @returns {Response} 同样的状态码与响应头，body 换成平滑后的流
 */
export function smoothStream(response, options = {}) {
  // 不是 SSE、或没有 body → 一个字节都不动（非流式请求、图片请求都走这里）
  if (!isEventStream(response)) return response
  const opts = resolveOptions(options)

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  /** 可选观测钩子：每放出一段正文字数回调一次（演示脚本 / 测试用，线上不传） */
  const onRelease = typeof options?.onRelease === "function" ? options.onRelease : null
  const released = (count) => {
    if (onRelease && count > 0) {
      try {
        onRelease(count)
      } catch {
        /* 观测钩子出错不能影响流 */
      }
    }
  }

  /** 还没吐出去的正文 —— 按 code point 存（不能用字符串下标切，会切断代理对） */
  let pending = []
  /** pending 里已经放出去的游标，避免每帧都 slice 整个数组 */
  let head = 0
  /** 正文事件的信封模板（id / created / model / object / system_fingerprint…） */
  let template = null
  /** 正文事件对应的 choice 下标（只可能是 0） */
  let choiceIndex = 0
  /** 收尾开始（finish_reason / [DONE] / 上游结束）的时刻，用来给「放完缓冲」定硬上限 */
  let endingStartedAt = 0
  /** 收尾要原样发出的事件（finish_reason / usage / `[DONE]` / 注释） */
  const tail = []
  /** 上游字节流是否已结束 */
  let upstreamDone = false
  /** 上游是否已经进入收尾（finish_reason 或 [DONE]） */
  let finishing = false
  /** 上游是不是**出错**断的（不是正常结束）：收尾用 error 而不是 close */
  let fatal = null
  /** 见到多候选（n>1 / index≠0）就整条透传 —— 绝不把别的 choice 的正文并到 index 0 */
  let passthrough = false
  /** 还没解析完的半行 */
  let buffer = ""
  /** 当前事件的原始行 */
  let lines = []
  let timer = null
  let stopped = false

  const stop = (reason) => {
    if (stopped) return
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    try {
      // cancel() 返回 Promise：上游已 errored 时它会 reject，同步 try/catch 接不住 ——
      // 不接住就是进程级 unhandledRejection（Node 默认直接 throw）。
      void Promise.resolve(reader.cancel(reason)).catch(() => {})
    } catch {
      /* 上游已经关了 */
    }
  }

  const emit = (controller, text) => {
    if (stopped || !text) return
    try {
      controller.enqueue(encoder.encode(text))
    } catch {
      stop("consumer closed")
    }
  }

  // 节奏器：只负责「这帧放几个字」，SSE 语义不归它管
  const pacer = createPacer({
    frameMs: opts.frameMs,
    catchupS: opts.budgetMs / 1000,
    catchupEndS: opts.catchupEndS,
    minCps: opts.minCps,
    maxCps: opts.maxCps,
  })

  /** 缓冲里还剩多少字 */
  const backlog = () => pending.length - head

  /** 收进缓冲（按 code point 推入，不展开大数组，避免栈溢出） */
  const pushContent = (text) => {
    for (const char of text) pending.push(char)
  }

  /** 游标走远了才压缩一次，别每帧都重建数组 */
  const compact = () => {
    if (head > 4096 && head * 2 >= pending.length) {
      pending = pending.slice(head)
      head = 0
    }
  }

  /** 缓冲立刻放完（保序用：正文后面跟着 tool_calls 时不能等） */
  const drainNow = (controller) => {
    const size = backlog()
    if (!size) return
    const piece = pending.slice(head).join("")
    pending = []
    head = 0
    emit(controller, chunkEvent(template, choiceIndex, piece))
    released(size)
  }

  /** 一帧：把缓冲按节奏放出去；收尾时把 tail 发掉并关流 */
  const tick = (controller) => {
    if (stopped) return
    // 上游是出错断的：不拖、也不假装正常结束 —— 立刻把错误交给宿主（缓冲里的字按截断处理，
    // 和直连上游时一样），宿主才能重试，而不是把半截回复当成完整答案存下来。
    if (upstreamDone && fatal) {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      try {
        controller.error(fatal)
      } catch {
        /* 已经关了 */
      }
      return
    }

    const size = backlog()
    if (size > 0) {
      let take = pacer.next(size, { ending: finishing || upstreamDone })
      // 收尾硬上限：剩下的字按「离 tailMs 还有几帧」均摊，保证准时结束又不会一下砸完
      if ((finishing || upstreamDone) && endingStartedAt) {
        const leftFrames = Math.max(1, Math.round((opts.tailMs - (performance.now() - endingStartedAt)) / opts.frameMs))
        take = Math.max(take, Math.ceil(size / leftFrames))
      }
      take = Math.min(Math.max(1, take), size)
      const piece = pending.slice(head, head + take).join("")
      head += take
      emit(controller, chunkEvent(template, choiceIndex, piece))
      released(take)
      compact()
    }
    if (!backlog() && tail.length) {
      for (const raw of tail) emit(controller, raw)
      tail.length = 0
    }
    if (upstreamDone && !backlog() && !tail.length) {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      try {
        controller.close()
      } catch {
        /* 已经关了 */
      }
    }
  }

  /**
   * 处理一个完整事件（行已经收齐）。
   *
   * @param {ReadableStreamDefaultController<Uint8Array>} controller
   */
  const flushEvent = (controller) => {
    if (!lines.length) return
    const eventLines = lines
    lines = []
    const raw = `${eventLines.join("\n")}\n\n`

    const dataLine = eventLines.find((line) => line.startsWith("data:"))
    // 注释行 / event: / id: 这类：原样转发
    if (!dataLine) {
      emit(controller, raw)
      return
    }
    const data = dataLine.slice(5).trim()
    if (data === "[DONE]") {
      // 收尾标记：等缓冲放完再发，否则宿主会认为流已结束、把后半段丢掉；
      // 同时起收尾时钟 —— 只发 [DONE]、不发 finish_reason 的上游也得受 tailMs 约束。
      finishing = true
      if (!endingStartedAt) endingStartedAt = performance.now()
      tail.push(raw)
      return
    }

    let json
    try {
      json = JSON.parse(data)
    } catch {
      emit(controller, raw) // 不是 JSON 就别碰
      return
    }

    const choices = Array.isArray(json?.choices) ? json.choices : null
    const choice = choices?.[0] ?? null
    // 多候选（n>1，或者 index≠0）不在这一层的设计范围内：一旦看见就整条透传。
    // 只按 choices[0] 重建会把别的候选的正文并到 index 0 —— 那是静默改内容。
    if (choices && (choices.length > 1 || (choices.length === 1 && Number(choice?.index ?? 0) !== 0))) {
      passthrough = true
    }
    if (passthrough) {
      drainNow(controller)
      emit(controller, raw)
      return
    }

    const delta = choice?.delta ?? {}
    const content = typeof delta.content === "string" ? delta.content : ""
    const finish = choice?.finish_reason ?? null
    // 只有「真的带内容」的字段才必须先把缓冲放完：上游几乎每个 event 都带 `role`，
    // 前置代理还会把空数组 `tool_calls: []` / 空对象 `function_call: {}` 序列化进每条 delta。
    // 按「非 undefined」判定的话，每个 delta 都会立即放行 —— 平滑层等于没开。
    const orderSensitive = hasOrderSensitiveDelta(delta)

    if (content) {
      // 纯正文 → 收进缓冲（模板存整条事件的顶层字段，发正文时再用）
      template = { ...json }
      delete template.choices
      choiceIndex = choice?.index ?? 0
      pushContent(content)
      // 同一条事件里既有正文又有 finish_reason：正文照常进缓冲按 tailMs 摊开，
      // 这条事件排到 tail 里等缓冲放完 —— 直接 drainNow 会把最后一块一次性砸出去。
      if (finish) {
        finishing = true
        if (!endingStartedAt) endingStartedAt = performance.now()
        const clone = { ...json, choices: [{ ...choice, delta: withoutContent(delta) }] }
        tail.push(`data: ${JSON.stringify(clone)}\n\n`)
        return
      }
      // 工具调用延迟敏感：先把正文放完，再发「去掉 content」的这条，顺序与上游一致
      if (orderSensitive) {
        drainNow(controller)
        const clone = { ...json, choices: [{ ...choice, delta: withoutContent(delta) }] }
        emit(controller, `data: ${JSON.stringify(clone)}\n\n`)
      }
      return
    }

    if (finish) {
      finishing = true
      if (!endingStartedAt) endingStartedAt = performance.now()
      tail.push(raw) // 收尾事件：等缓冲放完
      return
    }

    // 收尾之后到达的非正文事件（usage / ping）也排队：这时候再 drainNow，
    // 会把缓冲里剩下的正文一次性倒给宿主，tailMs 就白算了。
    if (finishing || upstreamDone) {
      tail.push(raw)
      return
    }

    // role / tool_calls / 空 delta：先保序把缓冲放掉，再原样发
    drainNow(controller)
    emit(controller, raw)
  }

  const handleLine = (controller, line) => {
    if (line === "") {
      flushEvent(controller)
      return
    }
    lines.push(line)
  }

  const pump = async (controller) => {
    timer = setInterval(() => tick(controller), opts.frameMs)
    try {
      while (!stopped) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "")
          buffer = buffer.slice(index + 1)
          handleLine(controller, line)
          if (stopped) return
        }
      }
      if (buffer.trim()) {
        handleLine(controller, buffer.replace(/\r$/, ""))
        buffer = ""
      }
      handleLine(controller, "") // 冲掉最后一个事件
    } catch (err) {
      // 上游断了：记下来，由 tick 用 error 收尾（参数错 / 半行都不往外发，
      // 免得宿主收到半截 JSON 之后再收错误）
      fatal = err instanceof Error ? err : new Error(String(err))
    } finally {
      upstreamDone = true
      // 正常结束 / 断流都要有收尾时钟：只有 finish_reason 才起时钟的话，
      // 只发 [DONE] 或直接断流的上游会按指数尾巴慢慢滴，实测能拖到 2.4 秒。
      if (!endingStartedAt) endingStartedAt = performance.now()
    }
  }

  const body = new ReadableStream({
    start(controller) {
      pump(controller)
    },
    cancel(reason) {
      stop(reason)
    },
  })

  // body 已经由 fetch 解压、长度也变了：这两个头继续留着就是错的
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(body, { status: response.status, headers })
}

/** 合并默认值；`tailMs` 没显式给时按预算联动 */
function resolveOptions(options) {
  const given = pickNumbers(options)
  const opts = { ...DEFAULTS, ...given }
  if (!given.tailMs) opts.tailMs = Math.max(DEFAULTS.tailMs, Math.round(opts.budgetMs / 2))
  return opts
}

/** 只接受有限数字，避免宿主传进来一个字符串把节奏搞成 NaN */
function pickNumbers(options) {
  /** @type {Record<string, number>} */
  const out = {}
  if (!options || typeof options !== "object") return out
  for (const key of Object.keys(DEFAULTS)) {
    const value = Number(options[key])
    if (Number.isFinite(value) && value > 0) out[key] = value
  }
  return out
}
