// Marvis 云端 WS relay（agent.run over WebSocket）—— 纯 JS 直连
//
// 官方客户端 2027-01-01 起主对话改走长连接（HTTP /v1/chat/completions 只剩 observation 压缩器）。
// 这里按实抓的帧协议复刻一条最小链路：
//
//   1. POST /v3/marvis_device_report            先注册设备（见下「踩坑 1」）
//   2. POST /v3/marvis_create_longlink_session  → session_id / session_token / ws_url
//   3. WS 连接 ws_url?v=3&action=agent.run&marvis_id=<openid>
//        头：ual-access-guid / ual-access-marvis-id / ual-access-openid /
//            marvis-req-platform: mac / marvis-ll_session_id / marvis-ll_session_token
//   4. 发 biz agent.run（ext_meta.qimei36 + 376 字符 mac uskey + uskey_nonce + uskey_version）
//   5. 等 ack（拿 conversation_id / response_id）→ 发 conversation.subscribe + agent.action responses.get
//   6. 收 stream 帧（chunks 是 base64 JSON）里的 ag_ui_event：
//        TEXT_MESSAGE_END.data.content 是正文全文（PROGRESS 只有 charCount，没有增量正文）
//        subscription.end(terminal) 结束
//
// 踩坑 1（2027-01-01 实测）：**不先调一次 /v3/marvis_device_report**，agent.run 会 ack 成功
//   但随即 `subscription.error {code:"RECOVERY_REQUIRED", reason:"OPERATION_REJECTED"}`，
//   云端落一条「消息发送失败了，再发一次试试？」(submission_failed)。补一次 device_report 就正常。
// 踩坑 2：这些 /v3 接口的 `Ual-Access-Login-Type` 要用 **6**（账号自己的 QQ/微信 1/2 会 403
//   request auth fail）——businessHeaders 的 acct.loginType 在这里强制覆盖成 6。
// 踩坑 3：`Ual-Access-Guid` 必须用账号的 guid（e100…），不能用 qimei（会 403）。
//   `ext_meta.qimei36` 必须**每次现申请**（随机 mac → generateQimei 拿一枚新的）：
//   - 旧的缓存 qimei（12-19 申请的 e86f…）→ ack 直接报「任务服务调用失败」；
//   - 官方客户端那枚 a097… 也能用（客户端一直在用它，等于活跃）；
//   - 同一会话每轮都换新 qimei 不影响 conversation_id 记忆（实测三轮 42/42 一致）。

import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { BASE } from "../context.mjs";
import { businessHeaders } from "./protocol.mjs";
import { macBusInfo, macUskeyVersion, mintMacUskey } from "../fingerprint/mac-uskey.mjs";

const CLIENT_VERSION = "1.60.3218";
const ENGINE_VERSION = "1.0.0+10241";
const OS_VERSION = "macOS 26.3.1";
const TIMEZONE = "Asia/Shanghai";
const LOCALE = "zh-CN";

/** 官方 mac 客户端 agent.run metadata.feature_flags 实抓值 */
export const FEATURE_FLAGS = Object.freeze({
  code_agent_codex_switch: true,
  commerce_ordering_enabled: true,
  coupon_activity_mcp_switch: true,
  file_del_permanently_enable: true,
  luckin_ordering_switch: true,
  mcp_manage_tools_enabled: true,
  remote_control_ioa_switch: false,
  remote_control_switch: true,
  venus_ppt_generate: true,
  venus_video_generate: false,
});

export class RelayError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "RelayError";
    this.detail = detail;
  }
}

function defaultDeviceName() {
  try {
    return hostname() || "Mac";
  } catch {
    return "Mac";
  }
}

function defaultWorkspacePath(openid) {
  return join(
    process.env.HOME ?? "",
    "Library/Application Support/com.tencent.mac.marvis/MarvisData/User",
    String(openid ?? ""),
    "workspace",
  );
}

function originalLoginTypeOf(acct) {
  // metadata.loginType：1=QQ(QC) 2=微信(WX)
  const t = String(acct?.loginType ?? "");
  if (t === "2") return "WX";
  return "QC";
}

/** /v3 业务接口头：businessHeaders + relay 需要的额外头（Login-Type 固定 6） */
function relayHeaders(acct, body, extra = {}) {
  const headers = businessHeaders(
    { openid: acct.openid, accessToken: acct.accessToken, guid: acct.guid, loginType: "6" },
    { query: body, method: "POST" },
  );
  return {
    ...headers,
    "Ual-Access-Marvis-Id": acct.openid,
    "Marvis-Req-Platform": "mac",
    "Marvis-Req-Plat-Id": "2",
    "Marvis-Req-Is-Intel-Cpu": "0",
    "Marvis-Gateway-Version": ENGINE_VERSION,
    Referer: "https://marvis-client.yyb.qq.com/",
    ...extra,
  };
}

async function postSignedJson(url, acct, body, { fetchImpl = fetch, signal, extraHeaders } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: relayHeaders(acct, body, extraHeaders),
    body,
    signal,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 下面统一报错 */
  }
  return { status: res.status, ok: res.ok, text, json };
}

/** POST /v3/marvis_create_longlink_session → { sessionId, sessionToken, wsUrl, expireTs } */
export async function createLonglinkSession(acct, opts = {}) {
  const body = JSON.stringify({
    client_version: opts.clientVersion ?? CLIENT_VERSION,
    device_name: opts.deviceName ?? defaultDeviceName(),
  });
  const { status, text, json } = await postSignedJson(
    `${BASE}/v3/marvis_create_longlink_session`,
    acct,
    body,
    { fetchImpl: opts.fetchImpl, signal: opts.signal },
  );
  if (!json) throw new RelayError(`create_longlink_session 返回非 JSON（HTTP ${status}）：${text.slice(0, 200)}`);
  if (Number(json.ret_code) !== 0) {
    throw new RelayError(`create_longlink_session 失败：ret_code=${json.ret_code} ${json.ret_msg ?? ""}`, json);
  }
  if (!json.session_id || !json.session_token || !json.ws_url) {
    throw new RelayError("create_longlink_session 响应缺字段", json);
  }
  return {
    sessionId: String(json.session_id),
    sessionToken: String(json.session_token),
    wsUrl: String(json.ws_url),
    expireTs: Number(json.expire_ts ?? 0),
  };
}

/** POST /v3/marvis_device_report —— 设备注册（不做这步 agent.run 的 submission 会失败） */
export async function reportDevice(acct, opts = {}) {
  const body = JSON.stringify({
    language: "zh-CN",
    device_name: opts.deviceName ?? defaultDeviceName(),
    is_intel_cpu: false,
    work_mode: "cloud",
    os_type: "macos",
    os_version: OS_VERSION,
    is_support_create_schedule: true,
    is_enable_client_sandbox: false,
    is_knowledgebase_ready: false,
    timezone: TIMEZONE,
    client_platform: "mac",
    client_platform_version: CLIENT_VERSION,
    engine_version: ENGINE_VERSION,
    client_qimei36: opts.qimei36 ?? "",
    workspace_path: opts.workspacePath ?? defaultWorkspacePath(acct.openid),
  });
  const { status, ok, text } = await postSignedJson(
    `${BASE}/v3/marvis_device_report`,
    acct,
    body,
    {
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
      extraHeaders: { "Ual-Access-Requestid": String(1000 + Math.floor(Math.random() * 9000)) },
    },
  );
  if (!ok) throw new RelayError(`device_report 失败：HTTP ${status} ${text.slice(0, 200)}`);
}

const reportedDevices = new Set();

async function ensureDeviceReported(acct, opts = {}) {
  const key = `${acct.openid}|${acct.guid}|${opts.qimei36}`;
  if (reportedDevices.has(key)) return;
  await reportDevice(acct, opts);
  reportedDevices.add(key);
}

/** 测试用：清掉 device_report 记忆 */
export function _resetRelayCaches() {
  reportedDevices.clear();
}

/**
 * 组一帧 `biz agent.run`（含 uskey）。
 *
 * @param {object} p
 * @param {{openid:string,accessToken:string,guid:string,loginType?:string}} p.acct
 * @param {string} p.qimei36
 * @param {string} p.message
 * @param {string} [p.conversationId] 给了就是续聊（uskey_version=2），不给就是新会话（=3）
 * @param {string} [p.uskeyNonce]
 * @param {string} [p.uskey] 不给则现签（mintMacUskey）
 * @returns {{ frame: object, uskeyNonce: string }}
 */
export function buildAgentRunFrame({
  acct,
  qimei36,
  message,
  conversationId = "",
  uskeyNonce,
  uskey,
  nowMs = Date.now(),
  msgId,
  requestId,
  traceId,
  clientRequestId,
  rnd8,
  prefix,
} = {}) {
  if (!acct?.openid) throw new Error("buildAgentRunFrame 需要 acct.openid");
  if (!qimei36) throw new Error("buildAgentRunFrame 需要 qimei36");
  if (message === undefined || message === null) throw new Error("buildAgentRunFrame 需要 message");

  const nonce = uskeyNonce ?? randomUUID();
  const busInfo = macBusInfo({ openid: acct.openid, conversationId, nonce, message: String(message) });
  const uskeyStr = uskey ?? mintMacUskey({ qimei36, busInfo, nowMs, rnd8, prefix });
  const continuing = Boolean(conversationId);

  const inner = {
    attachments: [],
    ...(continuing
      ? { client_request_id: clientRequestId ?? randomUUID(), conversation_id: conversationId }
      : { new_conversation: true }),
    login: { accessToken: acct.accessToken, loginType: "6", openid: acct.openid },
    mcp_manage_tools_enabled: true,
    message: String(message),
    metadata: {
      client_platform: "mac",
      client_platform_version: CLIENT_VERSION,
      client_qimei36: qimei36,
      feature_flags: FEATURE_FLAGS,
    },
    trace_id: traceId ?? `mac-${randomBytes(8).toString("hex")}`,
  };

  const frame = {
    cmd: "biz",
    ext_meta: {
      locale: LOCALE,
      manufacturer: "",
      originalLoginType: originalLoginTypeOf(acct),
      osVersion: OS_VERSION,
      phoneType: "",
      qimei36,
      timezone: TIMEZONE,
      uskey: uskeyStr,
      uskey_nonce: nonce,
      uskey_version: macUskeyVersion({ conversationId }),
    },
    msg_id: msgId ?? `${randomUUID()}-${Math.floor(Math.random() * 1000)}`,
    payload: {
      agent_run_server_time_ms: nowMs,
      event: "agent.run",
      input_exposure_server_time_ms: nowMs,
      payload: inner,
      requestId: requestId ?? randomUUID(),
    },
    ts: Math.floor(nowMs / 1000),
  };
  return { frame, uskeyNonce: nonce };
}

function bizEnvelope(event, payload, { msgId, requestId } = {}) {
  return {
    cmd: "biz",
    ext_meta: { locale: LOCALE, timezone: TIMEZONE },
    msg_id: msgId ?? `${randomUUID()}-${Math.floor(Math.random() * 1000)}`,
    payload: { event, payload, requestId: requestId ?? randomUUID() },
    ts: Math.floor(Date.now() / 1000),
  };
}

function subscribeFrame(conversationId, responseId) {
  return bizEnvelope("conversation.subscribe", {
    conversation_id: conversationId,
    response_id: responseId,
    subscription_generation: String(Date.now() * 1e6),
    subscription_id: randomUUID(),
  });
}

function responsesGetFrame(responseId) {
  return bizEnvelope("agent.action", { action: "responses.get", response_id: responseId });
}

// ---------------------------------------------------------------------------
// 官方工具 / 审批流的最小响应
//
// 官方 agent（main）在任务里会通过 `agent.call` push 把工具下发到设备执行（如 shell_executor / delete）。
// 我们不实现这些工具，但不回就会一直挂到 timeout —— 所以收到 tool.call 后按实抓形状：
//   1. 回 `agent.call` ack（ok=true）
//   2. 立刻回 `agent.call` result，llm_content 写「未实现该工具」，让模型自己收尾（不阻塞）
// 实抓里 delete 会先走 blocking-query → blocking.start → blocking.reply 的确认流；
// 我们直接回失败结果，不发起 blocking-query，所以正常不会收到 blocking.start。
// 万一收到，按最小形状回 blocking.reply {decision:"rejected"}；blocking.resolve 回 resolve.ack。
// ---------------------------------------------------------------------------

/** 默认的官方工具失败结果文本（llm_content） */
export function defaultOfficialToolReply(inner) {
  const name = inner?.payload?.params?.tool_name ?? "unknown";
  return `执行状态：失败\n错误：当前客户端未实现官方工具「${name}」，无法执行该操作。`
}

function agentCallAckFrame(inner, requestId) {
  return {
    cmd: "biz",
    ext_meta: { locale: LOCALE, timezone: TIMEZONE },
    msg_id: `${randomUUID()}-0`,
    payload: {
      data: {
        conversation_id: inner.conversation_id,
        error_code: "OK",
        ok: true,
        response_id: inner.response_id,
      },
      event: "agent.call",
      requestId,
      type: "ack",
    },
    ts: Math.floor(Date.now() / 1000),
  };
}

function agentCallResultFrame(inner, requestId, llmContent) {
  return {
    cmd: "biz",
    ext_meta: { locale: LOCALE, timezone: TIMEZONE },
    msg_id: `${randomUUID()}-0`,
    payload: {
      data: {
        conversation_id: inner.conversation_id,
        device_id: inner.device_id,
        marvis_id: inner.marvis_id,
        message_type: inner.message_type ?? "tool.call",
        operation_id: inner.operation_id,
        payload: { data: { llm_content: String(llmContent) } },
        request_id: randomBytes(32).toString("hex"),
        response_id: inner.response_id,
        stage_id: inner.stage_id,
      },
      event: "agent.call",
      requestId,
      type: "result",
    },
    ts: Math.floor(Date.now() / 1000),
  };
}

function blockingReplyFrame(interactionId, cardRevision, proto, decision, reason = []) {
  return {
    cmd: "biz",
    ext_meta: { locale: LOCALE, timezone: TIMEZONE },
    msg_id: `${randomUUID()}-${Math.floor(Math.random() * 1000)}`,
    payload: {
      event: "blocking.reply",
      payload: {
        answer: { decision, reason, remember: false },
        card_revision: cardRevision ?? 1,
        interaction_id: interactionId,
        proto: proto ?? "ask_user",
      },
      requestId: randomUUID(),
    },
    ts: Math.floor(Date.now() / 1000),
  };
}

function blockingResolveAckFrame(f) {
  const p = f.payload ?? {};
  const inner = p.payload ?? {};
  return {
    cmd: "biz",
    ext_meta: { locale: LOCALE, timezone: TIMEZONE },
    msg_id: `${randomUUID()}-0`,
    payload: {
      conversation_id: p.conversation_id,
      payload: {
        blocking_id: inner.blocking_id,
        data: { status: "received" },
        device_id: inner.device_id,
        method: "blocking.resolve.ack",
      },
      replay_id: p.replay_id,
      request_id: p.request_id,
      response_id: p.response_id,
    },
    ts: Math.floor(Date.now() / 1000),
  };
}

/** 把 stream 帧的 chunks（base64 JSON）解成对象数组；坏块跳过 */
export function decodeRelayChunks(chunks = []) {
  const out = [];
  for (const chunk of chunks ?? []) {
    try {
      out.push(JSON.parse(Buffer.from(String(chunk), "base64").toString("utf8")));
    } catch {
      /* 非 JSON / 坏 base64：跳过 */
    }
  }
  return out;
}

/**
 * 跑一轮 agent.run，等它结束，返回正文。
 *
 * @param {{openid:string,accessToken:string,guid:string,loginType?:string}} acct
 * @param {object} opts
 * @param {string} opts.qimei36
 * @param {string} opts.message
 * @param {string} [opts.conversationId] 续聊的 conversation_id
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @param {(ev: object) => void} [opts.onEvent] 每条解码后的 stream 事件
 * @param {(frame: object) => void} [opts.onPush] 每条 push 帧（调试用）
 * @param {(call: {toolName: string, arguments: object, raw: object}) => string | void} [opts.onOfficialToolCall]
 *   官方工具下发（agent.call tool.call）时的处理钩子；返回字符串则作为 llm_content 回传，
 *   不提供（或返回非字符串）则回「未实现该工具」的失败文本
 * @returns {Promise<{conversationId:string,responseId:string,text:string,reasoning:string,status:string,usage:object|null,events:object[]}>}
 */
export async function runAgentTurn(acct, opts = {}) {
  const {
    qimei36,
    message,
    conversationId = "",
    signal,
    timeoutMs = 180_000,
    onEvent,
    onPush,
    onOfficialToolCall,
    deviceName,
    fetchImpl = fetch,
    WebSocketImpl = globalThis.WebSocket,
  } = opts;

  if (!acct?.openid || !acct?.accessToken || !acct?.guid) {
    throw new Error("runAgentTurn 需要 acct.openid / accessToken / guid");
  }
  if (!qimei36) throw new Error("runAgentTurn 需要 qimei36");
  if (message === undefined || message === null) throw new Error("runAgentTurn 需要 message");
  if (typeof WebSocketImpl !== "function") throw new Error("runAgentTurn 需要 WebSocket 实现");

  await ensureDeviceReported(acct, { qimei36, deviceName, fetchImpl, signal });
  const session = await createLonglinkSession(acct, { deviceName, fetchImpl, signal });

  const url = `${session.wsUrl}?v=3&action=agent.run&marvis_id=${encodeURIComponent(acct.openid)}`;
  const { frame, uskeyNonce } = buildAgentRunFrame({ acct, qimei36, message, conversationId });

  return await new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    let conversation = conversationId || "";
    let responseId = "";
    let text = "";
    let lastMainText = "";
    let finalText = "";
    let reasoning = "";
    let status = "";
    let usage = null;
    const events = [];

    const timer = setTimeout(() => fail(new RelayError(`relay 超时（${timeoutMs}ms）`)), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => fail(signal?.reason ?? new RelayError("relay aborted"));
    if (signal?.aborted) return fail(signal.reason ?? new RelayError("relay aborted"));
    signal?.addEventListener?.("abort", onAbort, { once: true });

    try {
      ws = new WebSocketImpl(url, {
        headers: {
          "ual-access-guid": acct.guid,
          "ual-access-marvis-id": acct.openid,
          "ual-access-openid": acct.openid,
          "marvis-req-platform": "mac",
          "marvis-ll_session_id": session.sessionId,
          "marvis-ll_session_token": session.sessionToken,
        },
      });
    } catch (err) {
      return fail(new RelayError(`WS 连接失败：${err?.message ?? err}`));
    }

    const send = (obj) => {
      try {
        ws.send(JSON.stringify(obj));
      } catch (err) {
        fail(new RelayError(`WS 发送失败：${err?.message ?? err}`));
      }
    };

    const handleStreamChunk = (ev) => {
      if (!ev || typeof ev !== "object") return;
      events.push(ev);
      try {
        onEvent?.(ev);
      } catch {
        /* 回调异常不影响主流程 */
      }
      if (ev.event === "subscription.ready") return;
      if (ev.event === "subscription.error") {
        const data = ev.data ?? {};
        fail(new RelayError(`subscription.error：${data.code ?? ""} ${data.reason ?? ""}`.trim(), data));
        return;
      }
      if (ev.event === "subscription.end") {
        // 最终正文的优先级：
        //   1. CUSTOM message_complete(isFinal) 的 content —— 主 agent 明确给出的最终答复；
        //   2. 主 agent 最后一条 TEXT_MESSAGE_END（无 agentId 的那些）—— 实抓里主 agent 会先发
        //      几条「正在分派任务 / 正在查找可用工具」过程文本，最后一条才是答复；
        //   3. 都没有时退回所有 TEXT_MESSAGE_END 的拼接。
        // 子 agent 的 TEXT_MESSAGE_END 带 agentId/agentName（过程文本），不参与最终正文。
        const outText = finalText || lastMainText || text;
        done({ conversationId: conversation, responseId, text: outText, reasoning, status, usage, events, uskeyNonce });
        return;
      }
      if (ev.event === "ag_ui_event") {
        const data = ev.data ?? {};
        if (data.type === "TEXT_MESSAGE_END") {
          const content = String(data.content ?? "");
          text += content;
          if (!data.agentId) lastMainText = content;
          const tu = data.rawEvent?.token_usage;
          if (tu && typeof tu === "object") usage = tu;
        } else if (data.type === "CUSTOM") {
          if (data.name === "message_complete" && data.value?.metadata?.isFinal) {
            finalText = String(data.value.content ?? "");
          }
        } else if (data.type === "REASONING_MESSAGE_END") {
          reasoning += String(data.content ?? "");
        } else if (data.type === "RUN_FINISHED") {
          status = String(data.status ?? "");
        } else if (data.type === "RUN_ERROR") {
          fail(new RelayError(`RUN_ERROR：${data.message ?? data.error ?? "unknown"}`, data));
        }
      }
    };

    const handleFrame = (raw) => {
      let f;
      try {
        f = JSON.parse(raw);
      } catch {
        return;
      }
      const cmd = f.cmd;

      if (cmd === "stream") {
        for (const ev of decodeRelayChunks(f.chunks)) handleStreamChunk(ev);
        return;
      }

      if (cmd === "ack") {
        const p = f.payload ?? {};
        if (p.event === "agent.run") {
          const data = p.data ?? {};
          if (p.type === "error" || data.ok === false) {
            fail(new RelayError(`agent.run 被拒：${p.message ?? data.error_code ?? "unknown"}`, p));
            return;
          }
          conversation = data.conversation_id || conversation;
          responseId = data.response_id || "";
          // 官方客户端在 ack 之后立刻订阅 + 拉 responses
          send(subscribeFrame(conversation, responseId));
          send(responsesGetFrame(responseId));
        }
        return;
      }

      if (cmd === "push") {
        const p = f.payload ?? {};
        try {
          onPush?.(f);
        } catch {
          /* ignore */
        }
        if (p.event === "conversation.stream.started") {
          conversation = p.data?.conversation_id ?? conversation;
          responseId = p.data?.response_id ?? responseId;
          return;
        }
        if (p.event === "agent.call") {
          const inner = p.payload ?? {};
          if (inner.message_type === "tool.call") {
            const requestId = p.requestId ?? inner.request_id ?? randomUUID();
            send(agentCallAckFrame(inner, requestId));
            let llmContent;
            try {
              llmContent = onOfficialToolCall?.({
                toolName: inner.payload?.params?.tool_name ?? "",
                arguments: inner.payload?.params?.arguments ?? {},
                raw: inner,
              });
            } catch {
              /* 钩子抛错走默认失败文本 */
            }
            if (typeof llmContent !== "string" || !llmContent) llmContent = defaultOfficialToolReply(inner);
            send(agentCallResultFrame(inner, requestId, llmContent));
          }
          return;
        }
        if (p.event === "blocking.start") {
          const d = p.data ?? {};
          if (d.interaction_id) {
            send(
              blockingReplyFrame(
                d.interaction_id,
                d.revision ?? 1,
                d.payload?.proto ?? "ask_user",
                "rejected",
              ),
            );
          }
          return;
        }
        if (p.payload?.method === "blocking.resolve") {
          send(blockingResolveAckFrame(f));
          return;
        }
        return;
      }
      // welcome / pong / 其他：忽略
    };

    ws.onopen = () => {
      send(frame);
    };
    ws.onmessage = (e) => {
      try {
        handleFrame(typeof e.data === "string" ? e.data : String(e.data));
      } catch (err) {
        fail(err);
      }
    };
    ws.onerror = (e) => {
      fail(new RelayError(`WS 错误：${e?.message ?? e?.error?.message ?? "unknown"}`));
    };
    ws.onclose = (e) => {
      if (!settled) fail(new RelayError(`WS 关闭（code=${e?.code ?? "?"}）`));
    };
  });
}
