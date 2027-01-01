// ④ auth.loader —— 接管所有出站请求
//
// 这里只做四件事：
//   1. 每次请求按本次请求上下文（conv / resp / scene / model / nonce / openid）**现签一个 uskey**
//   2. 换成这个账号的 Ual-Access-* 头（模型网关不认 Bearer，只认这套）
//   3. 把「模型不可用」翻成 404、「登录失效」翻成 401 + X-Magpie-Sign-In: expired
//   4. **把 Response 原样交回去** —— 绝不在 fetch 里读流（读了就是「只有第一段就结束」）
//
// ⚠ 实测：把 UAL 签名头（md5 body+ts+accessKey+nonce）加到模型网关上是**错的** ——
//   会从 403 风控变成 401 登录态过期。那套只用于 /v3/*。

import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, PROVIDER, canonicalModelId, isUnavailableModel, IMAGE_SLOT } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { ImageError, generateImages } from "../marvis/image.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { normalizeParams } from "../marvis/params.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"
import { prependOfficialSystem } from "../marvis/system-prefix.mjs"
import {
  buildBridgeBody,
  toolChoiceMode,
  parseBridgedToolCalls,
  applyBridgeCalls,
  looksLikeToolCallStart,
  createMidTextExtractor,
  sanitizeLeakedHistory,
} from "../marvis/tool-bridge.mjs"
import { unpackToolCallStream } from "../marvis/tool-unpack-stream.mjs"
import { requestGate } from "../marvis/request-gate.mjs"

/**
 * 上游说「模型不行」的信号 —— 只收**模型级**的，映射成 404（搁置这个模型，不打死账号）。
 *
 * ⚠ `4130001` = `无效模型id`（请求体里的 model 不是注册表里的槽位）。
 * ⚠ `5104002` 是 **RPC 500**，这个业务码本身不等于模型失效 —— 不能加进来：
 *   把 5104002 全局映射成 404 会把正常模型的上游抖动误判成「模型不可用」，
 *   能用的模型和账号都会被标成失效。
 */
const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i

/** 风控（设备/出口/账号累计判定）—— **fail-fast，绝不重试** */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * 上游 403「非法请求」的统一提示（本插件自己的文案，不发给上游）。
 *
 * 403 4100406 有两类成因，用户从状态码分不出来：
 *   · 上游收紧了 system 模板校验（例：2027-01-01 10:29Z 起要求前缀含「## Windows 环境身份补充」段）：
 *     任何请求（包括只发一句「你好」的最小请求）都会 403，升级插件即可；
 *   · 本次请求的上下文触发内容拦截：最小请求正常，只有这个请求 403。
 * 旧文案一律说「系统提示词内容被拦下，请检查上下文」，模板过期时会把用户带偏。
 */
const CONTENT_FILTER_HINT =
  "上游拒绝了本次请求（403 / 4100406 非法请求，不是密钥或登录问题）。" +
  "请先用最小请求（只发一句「你好」）区分：最小请求也 403，通常是上游收紧了 system 模板校验、插件内置的官方前缀已过期，请先升级插件；" +
  "最小请求正常、只有本请求 403，才是本次上下文触发了内容拦截，请检查请求里的 system / 消息内容。" +
  "已内置官方 Marvis 模板前缀与工具文本桥接。"

/** magpie 原生布尔插件选项：读不到或抛错就用 fallback */
function optionBoolean(input, key, fallback = false) {
  try {
    const value = input?.magpie?.option?.(PROVIDER, key)
    return typeof value === "boolean" ? value : fallback
  } catch {
    return fallback
  }
}

/**
 * 构造一个错误 Response。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
/** 请求头构造失败（uskey 现签）—— 与「连不上上游」不是一类故障，别混成同一个 503 */
class HeaderUnavailable extends Error {}

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/**
 * 处理 magpie 的图像生成请求（/v1/images/generations）。
 *
 * magpie 的 draw 把请求打到插件 baseURL + /images/generations，**经插件的 fetch**；
 * 这里转去 Marvis 的 A2A vedas.image（见 src/marvis/image.mjs）。
 * 响应是标准 OpenAI images 形状：{ created, data: [{ b64_json }] }。
 *
 * @param {{ openid: string, accessToken: string, guid?: string, loginType?: string }} creds
 * @param {RequestInit | undefined} init
 * @param {string} url
 */
async function handleImageRequest(creds, init, url) {
  if (/\/images\/edits\b/.test(url)) {
    return errorResponse(400, "unsupported_operation", "文生图暂不支持编辑（images/edits），请用 images/generations。")
  }
  const body = init?.body
  let json = null
  if (typeof body === "string") {
    try {
      json = JSON.parse(body)
    } catch {
      /* 下面统一报错 */
    }
  }
  if (!json || typeof json !== "object") {
    return errorResponse(400, "invalid_request", "图像生成请求体不是 JSON")
  }
  try {
    const images = await generateImages(creds, { prompt: json.prompt, size: json.size, n: json.n, signal: init?.signal })
    return new Response(
      JSON.stringify({ created: Math.floor(Date.now() / 1000), data: images.map((image) => ({ b64_json: image.base64 })) }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  } catch (err) {
    if (err instanceof ImageError) {
      // 登录失效要带 X-Magpie-Sign-In: expired —— 宿主据此只把这个账号标为失效，
      // 不把它当「整个 provider 挂了」去冷却其它还有额度的账号
      return errorResponse(err.status, err.code, err.message, err.signIn ? { "X-Magpie-Sign-In": err.signIn } : {})
    }
    if (err?.name === "AbortError") throw err
    return errorResponse(502, "image_failed", `文生图失败：${err?.message ?? err}`)
  }
}

// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单，当前只有 `kimi-k2.5`），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（当前只有 `kimi-k2.5`）。
 * TABLE 外的旧真实槽位不归这里管 —— 它们照常出网，可用性由上游响应决定。
 *
 * 为什么是 404 而不是 401/500（AGENTS 坑 6）：
 *   · 401 会被宿主当登录问题，failover 到**每一个账号**；
 *   · 500 会被当可重试的上游故障，同一个请求连打 8 次（kimi-k2.5 的 5104002 现场）；
 *   · 404 只搁置这个模型，文案把用户引导回模型列表里**真实模型名**的条目。
 */
function modelUnavailableResponse(id) {
  const example = DISPLAY_BY_SLOT[DEFAULT_MODEL] ?? DEFAULT_MODEL
  return errorResponse(
    404,
    "model_unavailable",
    `模型「${String(id).slice(0, 120)}」已被标记为持续不可用（上游稳定失败），` +
      `这次请求没有发往上游。请在模型列表里重新选择一个真实模型名条目（例如 ${example}）。`,
  )
}

/** 从账号凭据里取模型网关要的四件套 */
function credsOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    openid: String(meta.openid ?? auth?.uid ?? ""),
    accessToken: String(auth?.access ?? auth?.key ?? ""),
    guid: String(meta.guid ?? ""),
    loginType: String(meta.loginType ?? "1"),
  }
}

export function loaderHook(input, options = {}) {
  return async (getAuth) => {
    const initial = credsOf(await getAuth())
    if (!initial.accessToken || !initial.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        // ⚠ 每次请求都现读开关：magpie 的 option() 本来就是现查的，改了立刻生效
        // system / tools 的处理已全部内置（官方模板必注入、tools 走文本桥接），不再有开关。
        // 可选：平滑流式输出（插件卡上的开关，默认关）。环境变量 MARVIS_STREAM_SMOOTH=1 也认。
        const streamSmooth = optionBoolean(input, "stream_smooth", false)
          || String(process.env.MARVIS_STREAM_SMOOTH ?? "").trim() === "1"
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

        // 请求形状按 URL 定，不靠字段猜：Anthropic 的 system 是顶层字段、Responses 用 instructions，
        // 只看 messages 分不清「Anthropic 没传 system」和「OpenAI chat 没传 system」。
        const wireShape = /\/messages\b/.test(url) ? "anthropic" : /\/responses\b/.test(url) ? "responses" : "chat"

        // 文生图：magpie 的 draw 把 /images/generations 打到插件 baseURL 上。
        // 这条不走模型网关：转去 A2A vedas.image（src/marvis/image.mjs），返回 OpenAI images 形状。
        const isImageRequest = /\/images\/(?:generations|edits)\b/.test(url)

        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        // 三种补全协议都要进来：/chat/completions、/messages（Anthropic）、/responses，
        // 否则那两种协议下的 system 处理会漏。
        if (!isImageRequest && !/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        // ⚠ 每个请求都重新取账号（single 的 loader 语义）：token 可能在两次请求之间续期，
        //   闭包里缓存 creds 会把旧 token 一直用在后续请求上。
        let creds
        try {
          creds = credsOf(await getAuth())
        } catch {
          creds = { openid: "", accessToken: "", guid: "", loginType: "" }
        }
        if (!creds.openid || !creds.accessToken || !creds.guid) {
          return errorResponse(401, "sign_in_expired", "没有可用的 Marvis 登录态，请重新登录一次。", {
            "X-Magpie-Sign-In": "expired",
          })
        }

        const gateKey = creds.guid || creds.openid
        let gateAcquired = false
        try {
          await requestGate.acquire(gateKey)
          gateAcquired = true
        } catch {
          return errorResponse(
            429,
            "request_busy",
            "同一设备的请求闸门等待超时，请稍后再试或切换账号。",
            { "retry-after": "3" },
          )
        }
        try {
          if (isImageRequest) {
            return handleImageRequest(creds, init, url)
          }

          /**
           * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        const callUpstream = async (payload) => {
          let headers
          try {
            // uskey 必须与本次请求上下文（conv/resp/scene/model/nonce/openid）绑定。
            // 每次真正发请求都重新生成一套 identity；403 兜底重试也会走这里，所以不会复用旧票。
            let payloadModel = DEFAULT_MODEL
            try {
              const payloadText =
                typeof payload === "string"
                  ? payload
                  : Buffer.isBuffer(payload)
                    ? payload.toString("utf8")
                    : String(payload ?? "")
              const parsed = JSON.parse(payloadText)
              payloadModel = canonicalModelId(parsed?.model) || DEFAULT_MODEL
            } catch {
              /* 不是 JSON 就用默认槽位，交给上游判 */
            }
            headers = await llmHeaders(creds, {
              // 槽位名写进 busInfo.model；请求体里的 model 与此一致
              model: payloadModel,
              // 聊天请求的 Ual-Access-Login-Type 恒为 6（账号的 QQ/微信 1/2 只用于 /v3 业务接口）
            })
          } catch (err) {
            throw new HeaderUnavailable(err?.message ?? String(err))
          }
          // 保留调用方传的 stream / 业务体，只换鉴权头。
          // ⚠ 必须**按小写判重**：magpie 传进来的头是普通对象、键的大小写不固定
          //   （`user-agent` 与 `User-Agent` 同时存在时，Headers 会把两条**用逗号连起来**，
          //   于是上游收到 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0` —— 既不是官方 UA，
          //   也可能被当成伪造头触发 4100404 风控）。
          const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
          // ⚠ magpie 自己塞进来的 `x-magpie-*` 头（caller-agent / caller-name / fallback）
          //   不能带给上游：上游按「请求头是不是官方客户端那一套」判风控，多出来的头会 4100404。
          const keepIncoming = (key) => {
            const lower = String(key).toLowerCase()
            return !oursLower.has(lower) && !lower.startsWith("x-magpie-")
          }
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              if (keepIncoming(key)) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              if (keepIncoming(key)) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              if (keepIncoming(key)) merged[key] = value
            }
          }
          Object.assign(merged, headers)
          if (payload !== init?.body) {
            // body 变了，长度 / 压缩头必须去掉，让 fetch 重新算
            delete merged["content-length"]
            delete merged["Content-Length"]
            delete merged["content-encoding"]
            delete merged["Content-Encoding"]
          }
          return fetch(url, { ...init, body: payload, headers: merged })
        }

        /**
         * 上游给流式响应时带的是 text/plain（实测 100% 是 SSE）—— 归一化 content-type。
         * ⚠ 只改写 text/plain：application/json 是真·非流式响应，不能动，
         *   否则下游 isSse 判定会把它当 SSE 处理（桥接层 flush 只出 [DONE]）。
         */
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && /text\/plain/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /**
         * 响应侧处理：
         *   · 桥接请求（tools 已摊平成文本）：流式对「疑似 <tool_call> 开头」的正文
         *     短暂缓冲、流尾解析还原成标准 tool_calls（普通文本零缓冲直通）；
         *     非流式聚合后 applyBridgeCalls 就地改。
         *   · 未桥接请求：只有开了 stream_smooth 才进 tool-unpack-stream（节拍），
         *     否则原样返回，一个字节都不动（成功响应绝不读流，见文件头 ⚠）。
         */
        const unpackResponse = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          const isSse = /event-stream|text\/plain/i.test(ct) && res.body

          if (bridgedThisRequest) {
            if (isSse) {
              const bridged = bridgeStreamResponse(res)
              // 桥接层自己不做节拍：上游攒批会原样透出，界面照样一段一段跳。
              // 开了 stream_smooth 就在桥接输出上再叠一层纯节拍（packed:false 模式），
              // 这样 agent 请求（带 tools）的开关才真的生效。
              return streamSmooth ? unpackToolCallStream(bridged, { packed: false, smooth: true }) : bridged
            }
            // 非流式：聚合后解析 <tool_call> 还原 tool_calls
            return (async () => {
              let text = ""
              try {
                text = await res.text()
              } catch {
                return res
              }
              try {
                const json = JSON.parse(text)
                const tools = Array.isArray(requestJson?.tools) ? requestJson.tools : undefined
                const result = applyBridgeCalls(json, { tools, dropCalls: suppressToolCalls })
                if (result.changed) {
                  return new Response(JSON.stringify(json), { status: res.status, headers: res.headers })
                }
              } catch {
                /* 不是 JSON 就原样透出 */
              }
              return new Response(text, { status: res.status, headers: res.headers })
            })()
          }

          if (isSse) {
            if (!streamSmooth) return res
            return unpackToolCallStream(res, { packed: false, smooth: true })
          }
          return res
        }

        /**
         * 桥接流式：上游保持 SSE。模型按协议把工具调用放正文开头；
         * 只有正文开头「疑似 <tool_call> / JSON」才缓冲，普通文本零缓冲直通。
         * finish 帧到达时解析缓冲内容：是工具调用 → 合成 tool_calls + finish_reason=tool_calls；
         * 不是 → 原样吐回正文 + 原 finish_reason。
         *
         * 直通后仍要防「中途块」：模型偶尔先说一句话再调工具（协议要求放最开头，
         * 但模型不总遵守——2027-01-01 实测翻车）。decided 后由 createMidTextExtractor
         * 继续嗅探，块被吞掉并还原成 tool_calls 帧，块前后的正文照常下发。
         */
        const bridgeStreamResponse = (res) => {
          const decoder = new TextDecoder()
          const encoder = new TextEncoder()
          /** 工具定义（DSML 参数按 schema 还原类型 + 工具名白名单；取不到也无妨） */
          const bridgeTools = Array.isArray(requestJson?.tools) ? requestJson.tools : undefined
          /** 客户端本轮禁止调工具：解析出的调用一律丢弃（只剥标记、不生成 tool_calls 帧） */
          const dropCalls = suppressToolCalls
          let sseBuf = ""
          let textBuf = "" // 疑似工具调用的正文缓冲
          let decided = false // 是否已判定为普通文本（判定后零缓冲直通）
          let finishSeen = null
          let heldFinish = null // 块还没闭合时先扣住的 finish_reason，等闭合 / 流尾再补发
          let meta = null
          const mid = createMidTextExtractor(bridgeTools) // 直通路径的中途块嗅探器
          /** 已下发的 tool_calls 数（中途块还原用；决定 finish_reason 改写与否） */
          let midCalls = 0

          /** 中途块还原出的 tool_calls 帧（index 接着已下发的数） */
          const emitMidToolCalls = (controller, calls) => {
            if (!calls.length) return
            if (dropCalls) return // tool_choice:"none"：块已从正文吞掉，但不产生任何可执行调用
            const startIdx = midCalls
            midCalls += calls.length
            const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
            const tcPayload = {
              ...base,
              object: base.object || "chat.completion.chunk",
              choices: [{
                index: 0,
                delta: {
                  tool_calls: calls.map((c, index) => ({
                    index: startIdx + index,
                    id: `call_${String(startIdx + index + 1).padStart(24, "0")}`,
                    type: "function",
                    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
                  })),
                },
                finish_reason: null,
              }],
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(tcPayload)}\n\n`))
          }

          /** 扣住的 finish 帧（块闭合 / 流尾后补发；已有中途调用时改写成 tool_calls） */
          const emitHeldFinish = (controller) => {
            if (heldFinish === null) return
            const fr = midCalls > 0 ? "tool_calls" : heldFinish
            heldFinish = null
            finishSeen = fr
            const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
            const payload = {
              ...base,
              object: base.object || "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: fr }],
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
          }

          const emitToolCalls = (controller) => {
            const { calls, rest } = parseBridgedToolCalls(textBuf, bridgeTools)
            if (calls.length > 0 && !dropCalls) {
              const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
              const payload = {
                ...base,
                object: base.object || "chat.completion.chunk",
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: calls.map((c, index) => ({
                      index,
                      id: `call_${String(index + 1).padStart(24, "0")}`,
                      type: "function",
                      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
                    })),
                  },
                  finish_reason: "tool_calls",
                }],
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
              if (rest) {
                const restPayload = { ...base, choices: [{ index: 0, delta: { content: rest }, finish_reason: null }] }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(restPayload)}\n\n`))
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            } else {
              // 不是工具调用：把缓冲正文（已剥掉泄漏的 DSML 标记）按原 finish 吐回
              textBuf = rest
              if (textBuf) {
                const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
                const payload = {
                  ...base,
                  choices: [{ index: 0, delta: { content: textBuf }, finish_reason: finishSeen ?? "stop" }],
                }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
              } else if (finishSeen !== null) {
                const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishSeen ?? "stop" }] })}\n\n`))
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            }
          }

          const handleData = (controller, payloadText) => {
            if (!payloadText || payloadText === "[DONE]") return
            let json
            try {
              json = JSON.parse(payloadText)
            } catch {
              controller.enqueue(encoder.encode(`data: ${payloadText}\n\n`))
              return
            }
            const choice = json?.choices?.[0]
            const delta = choice?.delta ?? {}
            const finish = choice?.finish_reason ?? null
            if (json?.choices) meta = json

            const piece = typeof delta.content === "string" ? delta.content : ""
            if (piece) {
              if (!decided) {
                textBuf += piece
                // 还没看出开头：继续缓冲（前缀空白不算内容）
                if (textBuf.trim() === "") {
                  return
                }
                if (looksLikeToolCallStart(textBuf)) {
                  return // 继续缓冲
                }
                // 判定为普通文本：把缓冲交给中途嗅探器（它同样会拦截块 / DSML 标记），
                // 之后零缓冲直通
                decided = true
                delta.content = mid.push(textBuf)
                textBuf = ""
              } else {
                // 直通路径：继续喂中途嗅探器，块被吞掉、正文照发
                delta.content = mid.push(piece)
              }
              // 嗅探器刚完整解析出块：把 tool_calls 帧插在本帧前面
              if (mid.hasResult()) {
                const { calls, rest } = mid.take()
                emitMidToolCalls(controller, calls)
                // 块的 rest（块间正文）并进本帧
                delta.content = (delta.content ?? "") + rest
              }
            }
            if (finish !== null) {
              finishSeen = finish
              // 还在开头缓冲（疑似 <tool_call> / JSON）时不能先发 finish 帧：
              // 正文全在 textBuf 里，此时发出去网关只看到 finish_reason=stop 且无内容，
              // 会判「空回复」把这一路 502 掉；流尾 emitToolCalls() 会统一发 finish 帧
              if (!decided) return
              if (mid.inBlock()) {
                // 块还没闭合（如 <tool_call> 缺闭合标签）：先扣住 finish 帧，
                // 否则客户端先收到 stop，后面流尾还原出来的 tool_calls 会被忽略
                heldFinish = finish
                return
              }
              // 上游带 finish 时若已有中途块还原，finish_reason 要改成 tool_calls
              //（客户端以 finish_reason 判断这轮是否执行工具）
              if (midCalls > 0) {
                const choices = (json.choices ?? []).map((c, i) =>
                  i === 0 ? { ...c, finish_reason: "tool_calls" } : c,
                )
                json = { ...json, choices }
              }
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(json)}\n\n`))
            // 块刚闭合：补发之前扣住的 finish 帧
            if (heldFinish !== null && !mid.inBlock()) emitHeldFinish(controller)
          }

          const body = res.body.pipeThrough(new TransformStream({
            transform(chunk, controller) {
              sseBuf += decoder.decode(chunk, { stream: true })
              const lines = sseBuf.split("\n")
              sseBuf = lines.pop() ?? ""
              for (const line of lines) {
                const trimmed = line.trim()
                if (!trimmed.startsWith("data:")) {
                  if (trimmed) controller.enqueue(encoder.encode(`${trimmed}\n`))
                  continue
                }
                handleData(controller, trimmed.slice(5).trim())
              }
            },
            flush(controller) {
              sseBuf += decoder.decode()
              if (sseBuf.trim()) {
                const trimmed = sseBuf.trim()
                if (trimmed.startsWith("data:")) handleData(controller, trimmed.slice(5).trim())
              }
              // 流尾：若还在缓冲（疑似工具调用），一次性判定并输出
              if (!decided) {
                emitToolCalls(controller)
              } else {
                // 普通文本直通路径：流尾把残料处理掉——未闭合块（<tool_call>{...} 缺
                // 闭合标签、被截断的 DSML 块）里能解析的调用也还原出来，
                // 剩余正文补发，避免截断流的尾巴被吞。补 [DONE]。
                const leftover = mid.flush()
                if (mid.hasResult()) {
                  const { calls } = mid.take()
                  emitMidToolCalls(controller, calls)
                }
                if (leftover) {
                  const base = meta && typeof meta === "object" ? meta : { object: "chat.completion.chunk" }
                  const payload = {
                    ...base,
                    choices: [{ index: 0, delta: { content: leftover }, finish_reason: null }],
                  }
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
                }
                emitHeldFinish(controller)
                controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              }
            },
          }))
          return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
        }

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 归一化后的原始请求体（system 处理之前）—— 403 兜底重试用它重建 body */
        let requestJson = null
        /** 本次请求是否走了文本桥接（tools 已摊平，响应需要解析还原） */
        let bridgedThisRequest = false
        /** 客户端本轮禁止调工具（tool_choice:"none"）——桥接但**不注入协议、不还原 calls** */
        let suppressToolCalls = false
        if (typeof body === "string") {
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            let changed = false
            // OpenAI 参数形状归一：developer→system、max_completion_tokens→max_tokens、
            // reasoningEffort→reasoning_effort —— 上游不认这些写法。
            const normalizedParams = normalizeParams(json)
            if (normalizedParams !== json) {
              json = normalizedParams
              changed = true
            }
            requestJson = json
            const canonical = canonicalModelId(json.model)
            if (canonical === IMAGE_SLOT) {
              // 图像生成模型不能当对话模型用：本地 404（模型级错误，不打死账号）。
              return errorResponse(404, "model_unavailable", `${IMAGE_SLOT} 是图像生成模型：请在 magpie 的「图像生成」里选它，不要用于对话。`)
            }
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              // 明确不可用名单（当前只有 kimi-k2.5）：本地挡掉，不出网、不 fallback。
              unavailableModel = String(json.model)
            }
            if (unavailableModel === null) {
              // Marvis 要求每个工具 parameters 显式 type:"object"；
              // DSH 的部分工具省略了它，缺一个就 400 invalid parameter。
              const tools = normalizeTools(json.tools)
              if (tools !== json.tools) {
                json.tools = tools
                changed = true
              }
              // 文本桥接（2027-01-01 起上游拒绝任何非空 tools 字段，issue #22）：
              // 删 tools / tool_choice，工具定义与协议写进 system 固定前缀（issue #31），历史摊平成文本。
              // 响应侧在 unpackResponse 里解析 <tool_call> 还原成标准 tool_calls。
              //
              // ⚠ tool_choice:"none"（客户端禁止本轮调工具）：字段照样删（上游硬拒 tools），
              //   但不注入调用协议、响应侧也不还原 tool_calls——否则把「不许调」改写成「可以调」。
              suppressToolCalls = toolChoiceMode(json) === "none"
              const bridged = buildBridgeBody(json, { suppressToolCalls })
              if (bridged) {
                json = bridged
                bridgedThisRequest = true
                changed = true
              } else if (Array.isArray(json.messages) && sanitizeLeakedHistory(json.messages, json.tools) > 0) {
                // 无 tools 的请求也可能带着上一轮泄漏的 DSML 历史文本（模型会照着学）——同样清洗
                changed = true
              }
              try {
                // 图片 URL / 裸 base64 / Anthropic image 显式归一为 data URI；
                // 转换不了就本地 400，不再静默丢图或把无效输入交给上游。
                const messages = await normalizeMessages(json.messages)
                if (messages !== json.messages) {
                  json.messages = messages
                  changed = true
                }
              } catch (err) {
                if (err instanceof InvalidImageError) {
                  return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
                }
                throw err
              }


              // 官方 Marvis system 模板无条件前置（2027-01-01 起上游硬性要求：
              // 普通 system / 折成 user / 无 system 一律 403，见 issue #22）。
              // 无 system 的请求由 prependOfficialSystem 自动补一个。
              // ⚠ 必须把协议形状传进去：Anthropic 的 system 在**顶层字段**、不在 messages 里，
              //   只靠字段推断会把 Anthropic 请求误判成 chat。
              const prefixed = prependOfficialSystem(json, wireShape)
              if (prefixed !== json) {
                json = prefixed
                changed = true
              }
            }
            if (changed) body = JSON.stringify(json)
          }
        }

        // 明确不可用模型：本地 404，一次 fetch 都不发
        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel)
        }

        let response
        try {
          response = await callUpstream(body)
        } catch (err) {
          if (err instanceof HeaderUnavailable) {
            return errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`)
          }
          return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
        }

        if (response.ok) {
          return await unpackResponse(normalizeStreaming(response))
        }

        // —— 错误分流：只读 **错误** 的 body（成功响应绝不读，见文件头 ⚠）——
        let text = ""
        try {
          text = await response.clone().text()
        } catch {
          /* 读不出来就按状态码判 */
        }

        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        if (RISK_BLOCK.test(text)) {
          return errorResponse(
            429,
            "risk_blocked",
            "上游风控拦截（4100404）：这是 Marvis 按设备指纹 / 出口 / 账号累计判定的风控，"
              + "不是登录失效，也不是密钥错。换账号或稍后重试不会立即解决；请先在官方客户端确认恢复。"
              + `原始返回：${text.slice(0, 300)}`,
          )
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
        }
        // ⚠ 403 +「非法请求」一律按内容过滤处理，**不再看是否命中已知指纹**。
        //   理由：上游的指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏；
        //   而 403 + 这个组合目前只出现在内容过滤上（模型无权限是 400「无效模型id」）。
        //   宁可多给一句「进群」，也不要把人甩回宿主那句「API 密钥无效」。
        if (response.status === 403 && /非法请求|permission_error/i.test(text)) {
          // 官方前缀已在首发无条件注入；折 user 已被上游否定（2027-01-01 起无效）。
          // 兜底：首发若因结构异常没桥接成功，这里用 requestJson 再桥接一次。
          // tool_choice:"none" 的约束同样带进重试，否则兜底一次就把「不许调」放开。
          if (requestJson && !bridgedThisRequest) {
            const bridged = buildBridgeBody(requestJson, { suppressToolCalls })
            if (bridged) {
              const withPrefix = prependOfficialSystem(bridged)
              const retryBody = withPrefix !== bridged ? withPrefix : bridged
              try {
                const retry = await callUpstream(JSON.stringify(retryBody))
                if (retry.ok) {
                  bridgedThisRequest = true
                  return await unpackResponse(normalizeStreaming(retry))
                }
              } catch { /* 兜底失败走统一 403 */ }
            }
          }
          return errorResponse(403, "content_filtered", CONTENT_FILTER_HINT)
        }
        // 其余原样透出
        return new Response(text || null, {
          status: response.status,
          headers: response.headers,
        })
      } finally {
        if (gateAcquired) requestGate.release(gateKey)
      }
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf }
