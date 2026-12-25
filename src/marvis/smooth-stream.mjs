// 流式平滑 —— 把上游「一大块一大块」的 SSE 摊平成打字机节奏
//
// 为什么需要这一层（2026-12-25 实测，见 README「流式输出是一块一块的」）：
//   Marvis 网关不是逐 token flush，而是**攒到 ~4KB 才发一片**：直连上游抓到的 read 大小
//   扎堆在 4090 / 4096B，正文每 1.3~1.8 秒才到 100~160 字。客户端拿到的粒度就是
//   「停一下、蹦一段」，任何客户端都做不出打字机效果 —— 数据里就没有那个粒度。
//
// 这层不改上游、不改生成速度，只做一件事：把**已经收到的正文**先收进缓冲，按节奏放给宿主。
// 代价只有一个：最后一个字出现得晚一点。两个旋钮：
//   budgetMs（默认 800）= 常态滞后的**时间常数**：缓冲里通常压着约这么多秒的字；
//   tailMs  （默认 400）= 收尾的**硬上限**：看到 finish_reason 后最多这么久把缓冲放完。
// 上游侧的首字延迟 / 生成速度 / token 计费都不变。
//
// ═══ 三条铁律 ═══════════════════════════════════════════════════════
//   1. **只动 `choices[].delta.content`**。role、tool_calls、finish_reason、usage、
//      `[DONE]`、注释行一律原样透传 —— 改了它们等于改了协议，宿主会解析失败。
//   2. **一个字都不能丢、顺序不能变**。收尾必须把缓冲放完再发 finish_reason；
//      正文和 tool_calls 混排时，先把缓冲放掉再发那条含 tool_calls 的事件。
//   3. **速率必须自适应**。固定速率（比如 1 字/16ms = 62.5 字/s）在上游平均 70 字/s 时
//      队列每秒积一点，13 秒后尾巴会晚 2.6 秒 —— 那才是真的「影响速度」。
//      这里按社区 weir 的「积压比例速率」放：cps = 积压 / 允许滞后秒数 ——
//      那条公式单独放在 weir-pacing.mjs，本文件只管 SSE 协议侧（分帧、保序、收尾）。
//
// ⚠ 别在 fetch 里读流做这件事之外的任何聚合：读流会毁掉上游的背压，见 loader.mjs 文件头。
//
// 分工：本文件 = SSE 协议侧（分帧 / 保序 / 收尾），节奏在 weir-pacing.mjs。
// 想去掉平滑：删本文件 + weir-pacing.mjs，把 loader.mjs 里那处 smoothStream(...) 换回 normalized。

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
   */
  tailMs: 400,
  minCps: PACING_DEFAULTS.minCps,
  maxCps: PACING_DEFAULTS.maxCps,
})

/**
 * 用模板信封拼一个「只有正文」的 chunk 事件。
 * 只用上游给过的 id / created / model / object，绝不自己编字段。
 *
 * @param {Record<string, any> | null} template
 * @param {string} content
 * @returns {string} 完整的 SSE 事件文本
 */
function chunkEvent(template, content) {
  const base = template && typeof template === "object" ? template : {}
  /** @type {Record<string, any>} */
  const event = {}
  if (base.id !== undefined) event.id = base.id
  event.object = base.object ?? "chat.completion.chunk"
  if (base.created !== undefined) event.created = base.created
  if (base.model !== undefined) event.model = base.model
  event.choices = [{ index: base.index ?? 0, delta: { content }, finish_reason: null }]
  return `data: ${JSON.stringify(event)}\n\n`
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
 * @param {{ frameMs?: number, budgetMs?: number, catchupEndS?: number, minCps?: number, maxCps?: number, onRelease?: (chars: number) => void }} [options]
 * @returns {Response} 同样的状态码与响应头，body 换成平滑后的流
 */
export function smoothStream(response, options = {}) {
  // 不是 SSE、或没有 body → 一个字节都不动（非流式请求、图片请求都走这里）
  if (!isEventStream(response)) return response
  /** @type {Required<typeof DEFAULTS>} */
  const opts = { ...DEFAULTS, ...pickNumbers(options) }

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

  /** 还没吐出去的正文 */
  let pending = ""
  /** 正文事件的信封模板（id / created / model / object / index） */
  let template = null
  /** 收尾开始（看到 finish_reason）的时刻，用来给「放完缓冲」定硬上限 */
  let endingStartedAt = 0
  /** 收尾要原样发出的事件（finish_reason / usage / `[DONE]` / 注释） */
  const tail = []
  /** 上游字节流是否已结束 */
  let upstreamDone = false
  /** 上游是否已经给了 finish_reason（进入收尾） */
  let finishing = false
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
      reader.cancel(reason)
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

  /** 缓冲立刻放完（保序用：正文后面跟着 tool_calls / 结束事件时不能等） */
  const drainNow = (controller) => {
    if (!pending) return
    const piece = pending
    pending = ""
    emit(controller, chunkEvent(template, piece))
    released(Array.from(piece).length)
  }

  /** 一帧：把缓冲按节奏放出去；收尾时把 tail 发掉并关流 */
  const tick = (controller) => {
    if (stopped) return
    const chars = pending ? Array.from(pending) : []
    if (chars.length) {
      let take = pacer.next(chars.length, { ending: finishing || upstreamDone })
      // 收尾硬上限：剩下的字按「离 tailMs 还有几帧」均摊，保证准时结束又不会一下砸完
      if ((finishing || upstreamDone) && endingStartedAt) {
        const leftFrames = Math.max(1, Math.round((opts.tailMs - (performance.now() - endingStartedAt)) / opts.frameMs))
        take = Math.max(take, Math.ceil(chars.length / leftFrames))
      }
      const piece = chars.slice(0, take).join("")
      pending = chars.slice(take).join("")
      emit(controller, chunkEvent(template, piece))
      released(take)
    }
    if (!pending && tail.length) {
      for (const raw of tail) emit(controller, raw)
      tail.length = 0
    }
    if (upstreamDone && !pending && !tail.length) {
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
      // 收尾标记：等缓冲放完再发，否则宿主会认为流已结束、把后半段丢掉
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

    const choice = Array.isArray(json?.choices) ? json.choices[0] : null
    const delta = choice?.delta ?? {}
    const content = typeof delta.content === "string" ? delta.content : ""
    const finish = choice?.finish_reason ?? null
    // 只有「顺序敏感」的字段才必须先把缓冲放完：上游几乎每个 event 都带 `role`，
    // 把它当成需要让路的字段就会变成「每个 delta 都立即放行」—— 平滑层等于没开。
    const orderKeys = ["tool_calls", "function_call"].filter(
      (key) => delta[key] !== undefined && delta[key] !== null,
    )

    if (content) {
      // 纯正文 → 收进缓冲
      template = {
        id: json.id,
        object: json.object,
        created: json.created,
        model: json.model,
        index: choice?.index ?? 0,
      }
      pending += content
      // 同一条事件里既有正文又有关键字段（finish_reason / tool_calls / usage）：
      // 先把正文放完，再发「去掉 content」的这条，顺序和它们原来的相对位置保持一致。
      if (finish || orderKeys.length) {
        drainNow(controller)
        const clone = { ...json, choices: [{ ...choice, delta: { ...delta } }] }
        delete clone.choices[0].delta.content
        if (finish) finishing = true
        emit(controller, `data: ${JSON.stringify(clone)}\n\n`)
      }
      return
    }

    if (finish) {
      finishing = true
      endingStartedAt = performance.now()
      tail.push(raw) // 收尾事件：等缓冲放完
      return
    }

    // role / tool_calls / usage / 空 delta：先保序把缓冲放掉，再原样发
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
    } catch {
      // 上游断了：已收到的正文照常放完，客户端看到的是一个正常结束的流
      handleLine(controller, "")
    } finally {
      upstreamDone = true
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

  return new Response(body, { status: response.status, headers: response.headers })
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
