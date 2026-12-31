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
import { foldSystemToUser } from "../marvis/system-to-user.mjs"
import { packTools, unpackToolCall, PACKED_TOOL_NAME } from "../marvis/tool-pack.mjs"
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

/** 上游内容过滤拦截时的统一提示（本插件自己的 403 文案，不发给上游）。 */
const CONTENT_FILTER_HINT =
  "上游内容过滤拦截（403）：系统提示词内容被上游拦下（不是密钥或登录问题）。" +
  "插件已尝试注入官方 Marvis 模板、把 system 折成 user 重试；仍失败时请检查请求里的 system / 上下文内容。"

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
        const officialSystemAlways = optionBoolean(input, "official_system_always", false)
        // 开了就发送前直接把 system 折成 user（默认，替代官方模板注入）；
        // 不开时官方模板优先，仍被 403 拒才折 system 重试。
        const systemToUserAlways = optionBoolean(input, "system_to_user_always", true)
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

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

        /** 上游给流式响应时带的是 text/plain，但 body 是标准 SSE —— 归一化 content-type */
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /**
         * 响应侧工具还原：把打包工具（invoke_mcp_tool）的 tool_calls 还原成用户的
         * 原始工具名。流式（SSE）逐 chunk 处理 delta.tool_calls；非流式直接改 JSON。
         * 没有打包时原样返回响应，一个字节都不动（成功响应绝不读流，见文件头 ⚠）。
         */
        const unpackResponse = (res) => {
          if (!packedThisRequest) return res
          const ct = res.headers.get("content-type") ?? ""
          if (/event-stream|text\/plain/i.test(ct) && res.body) {
            // 流式：TransformStream 逐行改写 SSE data
            const decoder = new TextDecoder()
            const encoder = new TextEncoder()
            let buf = ""
            const stream = res.body.pipeThrough(
              new TransformStream({
                transform(chunk, controller) {
                  buf += decoder.decode(chunk, { stream: true })
                  const lines = buf.split("\n")
                  buf = lines.pop() ?? ""
                  for (const line of lines) {
                    controller.enqueue(encoder.encode(rewriteSseLine(line) + "\n"))
                  }
                },
                flush(controller) {
                  if (buf) controller.enqueue(encoder.encode(rewriteSseLine(buf) + "\n"))
                },
              }),
            )
            return new Response(stream, { status: res.status, headers: res.headers })
          }
          // 非流式：一次性读 JSON（只在打包时才会读成功响应）
          return (async () => {
            let text = ""
            try {
              text = await res.text()
            } catch {
              return res
            }
            try {
              const json = JSON.parse(text)
              const choices = json?.choices
              if (Array.isArray(choices)) {
                let changed = false
                for (const choice of choices) {
                  const calls = choice?.message?.tool_calls
                  if (!Array.isArray(calls)) continue
                  for (let i = 0; i < calls.length; i++) {
                    const next = unpackToolCall(calls[i])
                    if (next !== calls[i]) {
                      calls[i] = next
                      changed = true
                    }
                  }
                }
                if (changed) return new Response(JSON.stringify(json), {
                  status: res.status,
                  headers: res.headers,
                })
              }
            } catch {
              /* 不是 JSON 就原样透出 */
            }
            return new Response(text, { status: res.status, headers: res.headers })
          })()
        }

        /** SSE 一行的 tool_calls 还原。data: {...} 里的 delta.tool_calls[].function.name/arguments */
        const rewriteSseLine = (line) => {
          const trimmed = line.trim()
          if (!trimmed.startsWith("data:")) return line
          const payload = trimmed.slice(5).trim()
          if (!payload || payload === "[DONE]") return line
          try {
            const json = JSON.parse(payload)
            const calls = json?.choices?.[0]?.delta?.tool_calls
            if (Array.isArray(calls)) {
              for (let i = 0; i < calls.length; i++) {
                const fn = calls[i]?.function
                if (!fn) continue
                if (fn.name === PACKED_TOOL_NAME) {
                  // 名字只在首个分片出现（后续分片只有 arguments 增量，没有 name）。
                  // 增量 arguments 第一片可能是 "{"tool_name":"read","arg
                  // （可能不完整，解析不了就先透传原样，名字留给已有分片）。
                  const args = String(fn.arguments ?? "")
                  const name = extractPackedToolName(args)
                  if (name) fn.name = name
                  // 内部标记不能写给下游
                  const { _unpacked, ...rest } = calls[i]
                  calls[i] = rest
                }
              }
              return `data: ${JSON.stringify(json)}`
            }
          } catch {
            /* 非 JSON 行原样透出 */
          }
          return line
        }

        /** 从打包工具的增量 arguments 里尽力提前解析 tool_name */
        const extractPackedToolName = (args) => {
          // 完整 JSON
          try {
            const parsed = JSON.parse(args)
            if (parsed?.tool_name) return String(parsed.tool_name)
          } catch {
            /* 不完整，往下试 */
          }
          // 增量前缀：找 "tool_name":"..." 的完整值
          const match = /"tool_name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(args)
          if (match) {
            try {
              return JSON.parse(`"${match[1]}"`)
            } catch {
              return null
            }
          }
          return null
        }

        /**
         * 403 内容过滤兜底：把官方 Marvis system 模板放到 system 最前面，重试一次。
         *
         * 2026-12-28 实测：部分微信账号拒绝自定义 system（4100406），但官方模板在前、
         * 自定义内容在后时可以 200；带 magpie-purge / 不带都适用，和 uskey 504/524 无关。
         */
        const retryWithOfficialSystemPrefix = async (json) => {
          const next = prependOfficialSystem(json)
          if (next === json) return null // 没有 system / 空 system / 已经是官方开头
          try {
            const retry = await callUpstream(JSON.stringify(next))
            return retry.ok ? await unpackResponse(normalizeStreaming(retry)) : null
          } catch {
            return null
          }
        }

        /**
         * 403 第二级兜底：把 system / developer 折成前置 user 消息，重试一次。
         *
         * 上游对「存在非空 system」的判定收紧时，官方模板前缀也可能不被接受；
         * 折成 user 后请求里不再有 system，指令仍保留在最前面。
         */
        const retryWithFoldedSystem = async (json) => {
          const next = foldSystemToUser(json)
          if (next === json) return null // 没有 system 可折
          try {
            const retry = await callUpstream(JSON.stringify(next))
            return retry.ok ? await unpackResponse(normalizeStreaming(retry)) : null
          } catch {
            return null
          }
        }

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 归一化后的原始请求体（system 处理之前）—— 403 兜底重试用它重建 body */
        let requestJson = null
        /** 本次请求是否把 tools 打包成了单个 invoke_mcp_tool */
        let packedThisRequest = false
        /** 本次请求首次对 system 做了什么："folded" | "prefixed" | "" */
        let systemHandled = ""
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
              // 工具打包：把用户的全部 tools 打包成单个 invoke_mcp_tool（官方白名单名），
              // 绕开上游「tools ≥ 3 时校验工具名白名单」的内容过滤（2026-12-31 实测）。
              // 响应侧在 unpackResponse 里把 tool_calls 还原回原始工具名。
              const packed = packTools(json.tools)
              if (packed) {
                json.tools = [packed]
                packedThisRequest = true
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


              // 发送前处理 system，两种形态互斥：
              //   official_system_always 显式打开 → 注入官方模板前缀（保留 system）；
              //   否则 system_to_user_always（默认开）→ 折成前置 user；
              //   两个都关 → 原样发送，等 403 后再兜底。
              if (officialSystemAlways) {
                const prefixed = prependOfficialSystem(json)
                if (prefixed !== json) {
                  json = prefixed
                  systemHandled = "prefixed"
                  changed = true
                }
              } else if (systemToUserAlways) {
                const folded = foldSystemToUser(json)
                if (folded !== json) {
                  json = folded
                  systemHandled = "folded"
                  changed = true
                }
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
          if (requestJson) {
            // 第一级：官方 Marvis system 模板放在最前面。部分账号只认这个开头。
            // 本次已经注入过前缀就跳过，避免重复发同一形态。
            if (systemHandled !== "prefixed") {
              const retried = await retryWithOfficialSystemPrefix(requestJson)
              if (retried) return retried
            }
            // 第二级：折成前置 user。本次已经折过就跳过。
            if (systemHandled !== "folded") {
              const folded = await retryWithFoldedSystem(requestJson)
              if (folded) return folded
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
