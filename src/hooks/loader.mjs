// ④ auth.loader —— 0.6.0 直通版
//
// 只做三件事：换鉴权头、模型名归一（老数字别名 → 槽位名）、错误分流。
// **不改请求内容**：system / tools / stream / messages 原样发给上游；
// 没有 403 兜底重试、没有探针、没有文本桥接、没有首行清洗、没有请求闸门。
//
// 鉴权两条路（见 marvis/protocol.mjs llmHeaders 按 loginType 分流）：
//   · loginType=6（NAS 登录）→ Marvis-Auth-Type: nas + Marvis-Nas-* 签名，极简 MarvisExt，无 qimei/uskey
//   · loginType=1/2（OAuth）→ Ual-Access-MarvisExt（qimei36 + 现签 uskey）+ 旧头

import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { configDir } from "../marvis/fingerprint.mjs"
import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, canonicalModelId, isUnavailableModel, SERVED_BY_SLOT, sameModelFamily, displayForFamily } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { startTiming, markHeaders, markFirst, markDone, markRouted } from "../ui/timing.mjs"
import { ImageError, generateImages } from "../marvis/image.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"

/** 页面账号模块的端点探针结果（marvis-endpoint.json）：白号 = /v1/chat/completions 可用 */
function accountChatAvailable(openid) {
  try {
    const f = join(configDir(), "marvis-endpoint.json")
    if (!existsSync(f)) return false
    const d = JSON.parse(readFileSync(f, "utf8"))
    const rec = d && typeof d === "object" ? d[String(openid || "")] : null
    return Boolean(rec && rec.endpoint === "chat")
  } catch { return false }
}

/** /v1/messages 上还活着的内部槽位（5104002 时按顺序换一个重发） */
const ALIVE_FALLBACK_MODELS = ["main-auto", "observation-compress-model", "qwen-memory-compression-int8"]

/** 上游说「模型不行」的信号 → 404（只搁置这个模型，不打死账号） */
const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i
const RISK_BLOCK = /4100404|风控拦截/
const AUTH_EXPIRED = /4100403|登录态过期|未登录/


// 请求体太大时（半黑号走 /v1/messages 的备用槽位，实测 > ~200KB 就 3000101）：
// 保留 system + 最近的消息，把最早的历史丢掉，直到压到 LIMIT 以下。
const TRIM_LIMIT = 150_000

export function trimTooBigMessages(json, limit = TRIM_LIMIT) {
  if (!json || !Array.isArray(json.messages)) return null
  const size = JSON.stringify(json).length
  if (size <= limit) return null
  const msgs = json.messages
  const isSys = (m) => m && (m.role === "system" || m.role === "developer")
  const sysLen = msgs.filter(isSys).reduce((n, m) => n + JSON.stringify(m).length, 0)
  const toolsLen = Array.isArray(json.tools) ? JSON.stringify(json.tools).length : 0
  let budget = Math.max(limit - sysLen - toolsLen - 200, 20_000)
  const keep = []
  let used = 0
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (isSys(msgs[i])) continue
    const len = JSON.stringify(msgs[i]).length
    if (keep.length && used + len > budget) break
    keep.unshift(msgs[i])
    used += len
  }
  // 开头不能是 tool 结果（会变成「未知 tool_call_id」）；assistant 的 tool_calls 也可能被切断 → 往前跳过
  while (keep.length && (keep[0].role === "tool" || (keep[0].role === "assistant" && Array.isArray(keep[0].tool_calls) && keep[0].tool_calls.length))) keep.shift()
  if (!keep.length) return null
  const sys = msgs.filter(isSys)
  const dropped = msgs.length - keep.length - sys.length
  if (dropped <= 0) return null
  return {
    json: { ...json, messages: [...sys, ...keep] },
    dropped,
    kept: keep.length,
    before: size,
    after: JSON.stringify({ ...json, messages: [...sys, ...keep] }).length,
  }
}

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/**
 * 给上游响应体套一层计时 tap：第一块到达时记 first，流结束时记 total。
 * 不改内容、不缓冲——只是路过时看一眼时间戳（首字计时用）。
 */
function tapTiming(response, entry, t0) {
  if (!entry) return response
  const headers = new Headers(response.headers)
  if (!response.body) {
    markFirst(entry, performance.now() - t0)
    markDone(entry, performance.now() - t0, `http_${response.status}`)
    return response
  }
  let first = false
  const tap = new TransformStream({
    transform(chunk, ctrl) {
      if (!first) { first = true; markFirst(entry, performance.now() - t0) }
      ctrl.enqueue(chunk)
    },
    flush() { markDone(entry, performance.now() - t0, "ok") },
  })
  return new Response(response.body.pipeThrough(tap), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// ── 上下文超限（3000100）时降输出预算重试 ────────────────────────────
// 上游拒的是「输入 + 输出预算 > 模型上下文容量」。输入改不了，但输出预算（max_tokens /
// max_completion_tokens）可以砍一半再发一次。上限 8192（可用 MARVIS_CTX_RETRY_MAX_OUTPUT 覆盖）。
const CONTEXT_OVERFLOW_RX =
  /3000100|max\s*input\s*token|context\s*(?:window|capacity|length|limit|overflow)|input\s+(?:is\s+)?too\s+long/i
const OUTPUT_BUDGET_FIELDS = ["max_tokens", "max_completion_tokens"]
const MIN_RETRY_OUTPUT_BUDGET = 1024

function contextOverflowCap() {
  const n = Number(process.env.MARVIS_CTX_RETRY_MAX_OUTPUT)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8192
}

export function looksLikeContextOverflow(text) {
  return CONTEXT_OVERFLOW_RX.test(String(text || ""))
}

/** 复制一份请求体，把显式给出的输出预算降到 min(上限, 当前值/2)；没得降就返回 null */
export function withReducedOutputBudget(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null
  let next = null
  for (const field of OUTPUT_BUDGET_FIELDS) {
    const raw = json[field]
    const value = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN)
    if (!Number.isFinite(value) || value <= 0) continue
    const target = Math.max(MIN_RETRY_OUTPUT_BUDGET, Math.min(contextOverflowCap(), Math.floor(value / 2)))
    if (target >= value) continue
    next = next || { ...json }
    next[field] = target
  }
  return next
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

/** 文生图：magpie 的 draw 打 /images/generations → 转 Marvis 的 vedas.image */
async function handleImageRequest(creds, init, url) {
  if (/\/images\/edits\b/.test(url)) {
    return errorResponse(400, "unsupported_operation", "文生图暂不支持编辑（images/edits），请用 images/generations。")
  }
  let body = init?.body
  let json = null
  if (typeof body === "string") {
    try { json = JSON.parse(body) } catch { /* 下面统一报错 */ }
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
      return errorResponse(err.status, err.code, err.message, err.signIn ? { "X-Magpie-Sign-In": err.signIn } : {})
    }
    if (err?.name === "AbortError") throw err
    return errorResponse(502, "image_failed", `文生图失败：${err?.message ?? err}`)
  }
}

export function loaderHook(input, options = {}) {
  return async (getAuth) => {
    const auth = await getAuth()
    const creds = credsOf(auth)
    if (!creds.accessToken || !creds.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
        const t0 = performance.now()  // 首字计时起点（含归一、造头、上游首字节）

        if (/\/images\/(?:generations|edits)\b/.test(url)) {
          return handleImageRequest(creds, init, url)
        }
        // 非补全请求（/models 之类）原样放行
        if (!/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        // 白号（页面账号模块探到 chat/completions 能过）照旧走 /v1/chat/completions：能选模型、完整体验。
        // 黑号 chat/completions 被 4100406 拦 → 改打同网关的 /v1/messages（同一套头、OpenAI 形状 body、tools 原生）。
        // 没有探针记录（还没探过）按黑号处理。
        const chatOk = accountChatAvailable(creds.openid)
        const upstreamUrl = chatOk ? url : url.replace(/\/chat\/completions\b/, "/messages")

        // —— body：只做归一（模型名 / 工具 schema / 图片输入），system、tools、stream 等一律原样 ——
        let body = init?.body
        let requestJson = null
        if (typeof body === "string") {
          try { requestJson = JSON.parse(body) } catch { /* 不是 JSON 就原样转发 */ }
          if (requestJson && typeof requestJson === "object") {
            let changed = false
            const canonical = canonicalModelId(requestJson.model)
            if (canonical !== requestJson.model) { requestJson.model = canonical; changed = true }
            if (isUnavailableModel(requestJson.model)) {
              return errorResponse(404, "model_unavailable", `模型「${String(requestJson.model).slice(0, 80)}」已被标记为持续不可用，这次请求没有发往上游。请在模型列表里重新选择一个真实模型名条目。`)
            }
            const tools = normalizeTools(requestJson.tools)
            if (tools !== requestJson.tools) { requestJson.tools = tools; changed = true }
            try {
              const messages = await normalizeMessages(requestJson.messages)
              if (messages !== requestJson.messages) { requestJson.messages = messages; changed = true }
            } catch (err) {
              if (err instanceof InvalidImageError) return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
              throw err
            }
            if (changed) body = JSON.stringify(requestJson)
          }
        }

        // 半黑号走备用端点：请求太大（实测 > ~200KB 会 3000101）→ 丢掉最早的历史，保留 system + 最近的消息
        if (!chatOk && requestJson) {
          const trimmed = trimTooBigMessages(requestJson)
          if (trimmed) {
            requestJson = trimmed.json
            body = JSON.stringify(requestJson)
            try {
              console.error(`[marvis] 请求太大（${trimmed.before} 字节）→ 已裁掉 ${trimmed.dropped} 条最早的消息，保留最近 ${trimmed.kept} 条（${trimmed.after} 字节）`)
            } catch { /* 无 console */ }
          }
        }

        // 鉴权头（每次现签；loginType 6 = NAS 头，1/2 = OAuth uskey 头）
        const id = randomUUID().replace(/-/g, "")
        const model = (requestJson && typeof requestJson.model === "string" && requestJson.model) || DEFAULT_MODEL
        let headers
        try {
          headers = await llmHeaders(creds, {
            scene: "agent_chat",
            agentTag: "main",
            conversationId: "conv_" + id,
            responseId: "resp_" + id,
            model,
          })
        } catch (err) {
          return errorResponse(503, "header_unavailable", `请求头构造失败：${err?.message ?? err}`)
        }

        // 首字计时：造头耗时（OAuth 账号这里含现申请 qimei 的网络往返；NAS 账号通常 < 5ms）
        // 请求体大小拆一下（大请求 3000101 时一眼看出是 tools 还是 system / 历史占的）
        const parts = (() => {
          const p = { sys: 0, tools: 0, msgs: 0 }
          try {
            if (Array.isArray(requestJson?.tools)) p.tools = JSON.stringify(requestJson.tools).length
            if (Array.isArray(requestJson?.messages)) {
              for (const m of requestJson.messages) {
                const len = JSON.stringify(m ?? "").length
                if (m && (m.role === "system" || m.role === "developer")) p.sys += len
                else p.msgs += len
              }
            }
          } catch { /* 拆不出来就算了 */ }
          return p
        })()
        const timing = startTiming({
          model,
          stream: requestJson ? requestJson.stream === true : false,
          tools: Array.isArray(requestJson?.tools) ? requestJson.tools.length : 0,
          bytes: typeof body === "string" ? body.length : 0,
          parts,
        })
        markHeaders(timing, performance.now() - t0)

        // 合并头：我们的优先；宿主注入的 x-magpie-* 不带给上游
        const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
        const keep = (key) => !oursLower.has(String(key).toLowerCase()) && !String(key).toLowerCase().startsWith("x-magpie-")
        const merged = {}
        const incoming = init?.headers
        if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
          incoming.forEach((value, key) => { if (keep(key)) merged[key] = value })
        } else if (Array.isArray(incoming)) {
          for (const [key, value] of incoming) { if (keep(key)) merged[key] = value }
        } else {
          for (const [key, value] of Object.entries(incoming ?? {})) { if (keep(key)) merged[key] = value }
        }
        Object.assign(merged, headers)
        if (body !== init?.body) {
          for (const k of ["content-length", "Content-Length", "content-encoding", "Content-Encoding"]) delete merged[k]
        }

        let response
        try {
          response = await fetch(upstreamUrl, { ...init, body, headers: merged })
          markRouted(timing, response.headers.get("marvis-routed-model"), response.headers.get("marvis-model-level"))
        } catch (err) {
          return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
        }

        if (response.ok) return finalizeResponse(tapTiming(response, timing, t0))

        // —— 错误分流（只读错误响应） ——
        let text = ""
        try { text = await response.clone().text() } catch { /* 读不出来就按状态码判 */ }
        markFirst(timing, performance.now() - t0)
        markDone(timing, performance.now() - t0, `http_${response.status}`)

        // 5104002（RPC 报错 = 这个槽位的后端没了）→ 换还活着的内部槽位重发一次（现签新头）
        let fbNote = ""   // 回退槽最后一次失败的状态码+原文（判断是不是「上下文太大」）
        if (!chatOk && response.status === 500 && /5104002/.test(text) && requestJson && typeof requestJson.model === "string") {
          for (const alt of ALIVE_FALLBACK_MODELS) {
            if (alt === requestJson.model) continue
            try {
              const altBody = JSON.stringify({ ...requestJson, model: alt })
              const id2 = randomUUID().replace(/-/g, "")
              const h2 = await llmHeaders(creds, {
                scene: "agent_chat",
                agentTag: "main",
                conversationId: "conv_" + id2,
                responseId: "resp_" + id2,
                model: alt,
              })
              const merged2 = { ...merged, ...h2 }
              delete merged2["content-length"]
              delete merged2["Content-Length"]
              delete merged2["content-encoding"]
              delete merged2["Content-Encoding"]
              const r2 = await fetch(upstreamUrl, { ...init, body: altBody, headers: merged2 })
              markRouted(timing, r2.headers.get("marvis-routed-model"), r2.headers.get("marvis-model-level"))
              if (r2.ok) {
                try { console.error(`[marvis] 5104002 → 换模型 ${alt} 重试成功（原 ${requestJson.model}）`) } catch { /* 无 console */ }
                markDone(timing, performance.now() - t0, `ok·回退${alt}`)
                return finalizeResponse(r2)
              }
              // 回退也失败：把状态码和原文打出来（以前这里静默，500 时看不出原因）
              try {
                const t2 = await r2.clone().text()
                fbNote = `HTTP ${r2.status} ${String(t2).replace(/\s+/g, " ").slice(0, 200)}`
                console.error(`[marvis] 5104002 回退 ${alt} 失败：${fbNote}（请求 ${altBody.length} 字节）`)
              } catch { /* 读不出来就算了 */ }
            } catch (err) { try { console.error(`[marvis] 5104002 回退 ${alt} 异常：${String(err?.message ?? err)}`) } catch { /* */ } }
          }
        }

        // 回退槽报 3000101 / 3000100 = 请求体太大（实测 50 万字符以上就会），给可读的 502
        if (fbNote && /3000101|3000100|max input token/i.test(fbNote)) {
          return errorResponse(
            502,
            "context_overflow",
            "这一发太大：原模型 5104002（槽位不可用），换的备用槽位也拒收（" + fbNote.slice(0, 120) + "）。"
              + "请缩短对话历史 / 少带点工具或把 max_tokens 调小后重试。",
          )
        }

        // 上下文超限（3000100）：输入+输出预算超容量 → 降输出预算重试一次；还是不行 502
        if (looksLikeContextOverflow(text)) {
          const reduced = requestJson ? withReducedOutputBudget(requestJson) : null
          if (reduced) {
            try {
              const id2 = randomUUID().replace(/-/g, "")
              const h2 = await llmHeaders(creds, {
                scene: "agent_chat",
                agentTag: "main",
                conversationId: "conv_" + id2,
                responseId: "resp_" + id2,
                model: reduced.model || model,
              })
              const merged2 = { ...merged, ...h2 }
              delete merged2["content-length"]
              delete merged2["Content-Length"]
              delete merged2["content-encoding"]
              delete merged2["Content-Encoding"]
              const r2 = await fetch(url, { ...init, body: JSON.stringify(reduced), headers: merged2 })
              if (r2.ok) {
                try {
                  const cut = OUTPUT_BUDGET_FIELDS.filter((f) => reduced[f] !== undefined).map((f) => `${f}=${reduced[f]}`).join(" ")
                  console.error(`[marvis] 上下文超限（3000100）：降输出预算重试成功 ${cut}`)
                } catch { /* 无 console */ }
                return finalizeResponse(normalizeStreaming(r2))
              }
            } catch { /* 重试失败就走 502 */ }
          }
          return errorResponse(
            502,
            "context_overflow",
            "Marvis 这一发拒收：输入历史 + 输出预算超过模型上下文容量（3000100 / max input token，上限按后端节点浮动）。"
              + (reduced ? "已自动降低输出预算重试一次仍被拒；" : "请求里没有可再降低的输出预算；")
              + "请缩短历史消息或调小 max_tokens / max_completion_tokens。"
              + "已交给宿主换下一个 provider。原始返回：" + text.slice(0, 200),
          )
        }

        // 额度耗尽：402 / 3000001 → 429（宿主换账号）
        if (response.status === 402 || /3000001|token\s*不足|额度不足/i.test(text)) {
          return errorResponse(429, "quota_exhausted", "这个 Marvis 账号的令牌额度已用完（上游 402 / 3000001），已交给宿主换下一个账号。")
        }
        // 3000101（瞬时 invalid parameter）→ 503 可重试，交给宿主换账号/重试
        if (response.status === 400 && /3000101/.test(text)) {
          return errorResponse(503, "upstream_transient_invalid_parameter", "上游瞬时 invalid parameter（3000101），已交给宿主换下一个账号重试。")
        }
        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", { "X-Magpie-Sign-In": "expired" })
        }
        if (RISK_BLOCK.test(text)) {
          return errorResponse(429, "risk_blocked", `上游风控拦截（4100404）：Marvis 按设备指纹和出口 IP 判的风控，不是登录失效、也不是密钥错。同一设备上的多个账号会一起被拦，换账号无效。原始返回：${text.replace(/\s+/g, " ").slice(0, 300)}`, { "retry-after": "3" })
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.replace(/\s+/g, " ").slice(0, 300)}`)
        }
        if (response.status === 403) {
          return errorResponse(
            403,
            "content_filtered",
            `上游拒绝（403）：不是密钥或登录问题（重登无效）。上游原文：${text.replace(/\s+/g, " ").slice(0, 300)}。` +
              "若持续出现请把这段原文贴到 https://github.com/try2223/magpie-marvis-2api/issues 。",
          )
        }
        return response

        /** 成功响应收尾：流式 content-type 归一 + 回显请求模型名 + x-marvis-actual-model 头 */
        function finalizeResponse(res) {
          const wire = (requestJson && typeof requestJson.model === "string" && requestJson.model) || null
          const shown = wire ? (DISPLAY_BY_SLOT[wire] ?? canonicalModelId(wire)) : null
          const actualModel = String(res.headers.get("marvis-actual-model") || "").trim()
          let out = echoRequestedModel(normalizeStreaming(res), shown || wire, wire || "")
          const sameFamily = Boolean(actualModel && wire) && sameModelFamily(actualModel, wire)
          const familyDisplay = sameFamily ? displayForFamily(actualModel) : null
          const shownActual = actualModel
            ? (sameFamily ? (familyDisplay || shown || wire) : actualModel)
            : (familyDisplay || shown || wire || "")
          if (!shownActual) return out
          try {
            const hs = new Headers(out.headers)
            hs.set("x-marvis-actual-model", shownActual)
            if (actualModel && shownActual !== actualModel) hs.set("x-marvis-upstream-model", actualModel)
            return new Response(out.body, { status: out.status, statusText: out.statusText, headers: hs })
          } catch {
            return out
          }
        }

        /** 上游流式响应带 text/plain，把 content-type 归一成 text/event-stream（仅 stream:true 请求） */
        function normalizeStreaming(res) {
          const wants = Boolean(requestJson && requestJson.stream === true)
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && wants && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /** 把响应里的 model 回显成请求的模型名（上游常回 "default"），并给 [DONE] 补结尾换行 */
        function echoRequestedModel(res, model, slot = "") {
          if (!res.body || !model) return res
          const dec = new TextDecoder()
          const enc = new TextEncoder()
          const expected = slot ? (SERVED_BY_SLOT[slot] ?? slot) : ""
          const shouldEcho = (found) =>
            found === "default" ||
            found === model ||
            (expected !== "" && found === expected) ||
            sameModelFamily(found, model) ||
            (expected !== "" && sameModelFamily(found, expected))
          const familyRe = /"model"\s*:\s*"([^"]+)"/g
          const patch = (text) =>
            text.replace(familyRe, (whole, found) => (shouldEcho(found) ? `"model":${JSON.stringify(model)}` : whole))
          const ensureDoneTerminated = (text) => {
            if (!/(?:^|\n)data:\s*\[DONE\][ \t]*\n?$/.test(text)) return text
            if (text.endsWith("\n\n")) return text
            return text.endsWith("\n") ? text + "\n" : text + "\n\n"
          }
          let carry = ""
          const stream = new TransformStream({
            transform(chunk, ctrl) {
              carry += dec.decode(chunk, { stream: true })
              const cut = carry.lastIndexOf("\n")
              if (cut < 0) return
              const done = carry.slice(0, cut + 1)
              carry = carry.slice(cut + 1)
              ctrl.enqueue(enc.encode(ensureDoneTerminated(patch(done))))
            },
            flush(ctrl) {
              carry += dec.decode()
              if (carry) ctrl.enqueue(enc.encode(ensureDoneTerminated(patch(carry))))
            },
          })
          return new Response(res.body.pipeThrough(stream), {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          })
        }
      },
    }
  }
}
