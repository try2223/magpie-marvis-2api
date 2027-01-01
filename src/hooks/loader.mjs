// ④ auth.loader —— 接管所有出站请求
//
// 这里只做四件事：
//   1. 每次请求**现签一个 uskey**（同一 uskey 只给 2 次，第 3 次 403）
//   2. 换成这个账号的 Ual-Access-* 头（模型网关不认 Bearer，只认这套）
//   3. 把「模型不可用」翻成 404、「登录失效」翻成 401 + X-Magpie-Sign-In: expired
//   4. **把 Response 原样交回去** —— 绝不在 fetch 里读流（读了就是「只有第一段就结束」）
//
// ⚠ 实测：把 UAL 签名头（md5 body+ts+accessKey+nonce）加到模型网关上是**错的** ——
//   会从 403 风控变成 401 登录态过期。那套只用于 /v3/*。

import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, PROVIDER, canonicalModelId, isUnavailableModel, SERVED_BY_SLOT, IMAGE_SLOT, sameModelFamily, displayForFamily } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { buildToolBridgeBody, wrapBridgedResponse } from "../marvis/tool-bridge.mjs"
import { gate as requestGate } from "../marvis/request-gate.mjs"
import { ImageError, generateImages } from "../marvis/image.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"
import { OFFICIAL_SYSTEM_FALLBACK } from "../marvis/official-system.mjs"
import { validateRequest, validateToolHistory } from "../marvis/protocol-contract.mjs"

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

/** 风控（uskey 配额用完 / 缺 MarvisExt）—— 可重试，但要换新 uskey */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * Marvis 的内容过滤拦的是「**system 首行 + 词对 + 单个空格**」（issue #22 / #26）。
 *
 * 2026-11-15 首次定位 + 2026-11-16 复测（直打上游，只换 system prompt 第一句）：
 *
 *   `You are an AI agent powered by DeepSeek Harness.`      → 403 非法请求
 *   中文写法（由 DeepSeek Harness 驱动…）                    → 403 非法请求
 *   全小写同一句                                             → 403（大小写不敏感）
 *   句末加 ! 或 ,                                            → 403（句末符号无效）
 *   同一句放第 2 行 / 行内带前缀 / user 或 assistant 角色     → 200
 *   `DeepSeek-Harness` / `DeepSeek — Harness`               → 200（词间插字符放行）
 *
 * ⇒ 判据是「首行里的词对」，不是「整句模板」。只认英文整句会漏掉中文与本地化写法 ——
 *   它们照样 403，而且因为不命中模板，连 content_filtered 诊断都不会触发，
 *   用户看到的仍是宿主那句「API 密钥无效」。
 */
/**
 * 上游内容过滤拦截时的**统一**提示（本插件自己的 403 文案，不发给上游）。
 *
 * ⚠ 措辞必须同时成立三件事：
 *   ① 性质是内容过滤，不是密钥或登录（否则用户去重登，白折腾）；
 *   ② 说明**怎么自己解决** —— 首行是用户自己的事，插件只负责把它写进去；
 *   ③ 给出「还是被拦」时的上报动作（把首行带到群里）。
 * ⚠ 不要把「改哪一句」写死成唯一修法：不同客户端首句不同（issue #38 的 ZCode 提示词不可配置，
 *   用户侧根本没有可改的地方），写死一家会在别家命中时把人带偏。
 */
/** 403 同签名短路缓存（body hash → 时间戳），issue #32：客户端会把同一份内容重打几十次 */
const BLOCKED_SIG_TTL_MS = 60_000
const blockedSignatures = new Map()

/**
 * 上次成功的兜底级别 + 时间。上游规则一天变好几次（system 放开/收紧、tools 全禁），
 * 记住最近一次成功的级别当起点，避免每次都先打一发注定失败的请求。10 分钟后重新从「keep」试。
 */
const TIER_TTL_MS = 30 * 60 * 1000
/** 探针间隔：30 分钟用一次 1-token 的极小请求确认「原 system 能不能过」，据此切换起步级别 */
const PROBE_INTERVAL_MS = 30 * 60 * 1000
let lastProbeAt = 0
let tierPreference = { mode: "keep", at: 0 }

/**
 * 当前兜底级别状态（给插件页面展示用）。
 * mode: 现行起步级别；at: 上次判定时间；ageMs: 距今毫秒；剩余有效期。
 */
export function getTierStatus() {
  const now = Date.now()
  const ageMs = tierPreference.at ? now - tierPreference.at : -1
  return {
    mode: tierPreference.mode,
    decidedAt: tierPreference.at ? new Date(tierPreference.at).toISOString() : null,
    ageMs,
    ttlMs: TIER_TTL_MS,
    expiresInMs: tierPreference.at ? Math.max(0, TIER_TTL_MS - ageMs) : 0,
    probeIntervalMs: PROBE_INTERVAL_MS,
    lastProbeAgoMs: lastProbeAt ? now - lastProbeAt : -1,
  }
}

/** 按偏好排序的三级（keep / official / user） */
function orderedTiers(allowKeep = true) {
  const all = allowKeep ? ["keep", "official", "user"] : ["official", "user"]
  const stale = Date.now() - tierPreference.at > TIER_TTL_MS
  const pref = stale ? 0 : Math.max(0, all.indexOf(tierPreference.mode))
  return all.slice(pref).concat(all.slice(0, pref))
}
const loggedSigs = new Set()
/** 单测里默认不启用短路（同一进程内多次相同 body 会互相污染）；需要测时设 MARVIS_BLOCK_SIG_TEST=1 */
function blockSigEnabled() {
  return !process.env.NODE_TEST_CONTEXT || process.env.MARVIS_BLOCK_SIG_TEST === "1"
}
function hashText(text) {
  return createHash("sha1").update(String(text || "")).digest("hex").slice(0, 16)
}

/** 把原请求里与工具调用约束相关的字段带进桥接校验（tool_choice / parallel_tool_calls） */
function bridgeRequestOf(originalJson, allowPreamble = false) {
  const out = {}
  if (originalJson && typeof originalJson === "object") {
    if (originalJson.tool_choice !== undefined) out.tool_choice = originalJson.tool_choice
    if (originalJson.parallel_tool_calls !== undefined) out.parallel_tool_calls = originalJson.parallel_tool_calls
  }
  if (allowPreamble === true) out.allow_preamble = true
  return out
}

const CONTENT_FILTER_HINT =
  "上游内容过滤拦截（403 4100406）：不是密钥或登录问题。" +
  "插件发送前会把 tools 折成文本（协议写进 system 固定前缀），system 依次按" +
  "「原样 → 官方模板前缀 + 原文 → 折成 user」三级自动降级，通常不用手动干预。" +
  "三级都过了还是 403，就把 system 原文贴到插件的 issue：https://github.com/try2223/magpie-marvis-2api/issues 。"

/**
 * 折叠后垫在最前面的常量说明行（0.5.12）。
 * 目的只有一个：把原 system 的第一句顶到第二行——万一上游把「首行黑名单」从 system
 * 扩到任何消息的首行，这一行能挡住。它本身不含任何指令语气，也不随请求变化（不影响缓存）。
 */
export const DEEPEN_PREFIX = "（以下为本次会话的设定与背景信息）\n"

/**
 * 把请求里的 system / developer 折成最前面一条独立 user 消息（0.5.12 起的默认路径）。
 * 与 403 后的第三级兜底是同一个函数，只是多垫一行 DEEPEN_PREFIX。
 */
export function foldSystemToUser(json) {
  return systemToUserBody(json, DEEPEN_PREFIX)
}

/** 设备 qimei 模式开关（`qimei_fresh`，默认关）：true = 强制每个请求现申请一枚新 qimei36 */
function qimeiFreshOption(input) {
  try {
    const v = input?.magpie?.option?.(PROVIDER, "qimei_fresh")
    return v === true
  } catch {
    return false
  }
}

/**
 * 读一次插件开关（magpie 每次调用现读，点一下就到，不用重启）：
 *   system_to_user           发送前把 system 折成 user（默认开）
 *   official_system_fallback 折叠后仍 403 时改用官方 system 模板重试一次（默认关）
 */
function firstLineOption(input) {
  const switched = (key, fallback) => {
    try {
      const v = input?.magpie?.option?.(PROVIDER, key)
      return typeof v === "boolean" ? v : fallback
    } catch {
      return fallback
    }
  }
  return {
    systemToUser: switched("system_to_user", true),
    keepSystem: switched("keep_system", true),
    officialFallback: switched("official_system_fallback", true),
    // 0.5.14：上游 tools ≥3 就 403（issue #45）→ 打包成 [1 原生 + 1 别名]（默认开）
    // 0.5.16：上游对部分账号「只要带 tools 就 403」→ 去掉 tools 改文本桥接（默认开）
    toolsBridge: switched("tools_bridge", true),
    // 0.5.20：允许 exec 代码块前先有一段说明文字（默认关；issue #61）
    preamble: switched("bridge_preamble", false),
  }
}

/**
 * 0.5.13 官方 system 兜底：把官方模板放进 system（官方原文 + 追加原 system 内容）。
 * 上游只认「system 以官方模板逐字开头」（实测改一个字就 403，追加允许）。
 */
export function withOfficialSystemFallback(json, official = OFFICIAL_SYSTEM_FALLBACK) {
  if (!json || typeof json !== "object") return json
  const textOf = (c) => {
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === "string" ? b.text : typeof b === "string" ? b : "")).join("\n")
    if (c && typeof c.text === "string") return c.text
    return ""
  }
  const joinText = (t) => (t && t.trim() ? `${official}\n\n${t}` : official)
  // issue #47：原实现只改第一条 system/developer，第二条 system 或顶层 system/instructions 会残留
  // → 折完官方模板后仍然带着一条非官方 system，照样 403。现在把所有 system 类文本收拢成**一条**。
  const parts = []
  const rest = []
  if (Array.isArray(json.messages)) {
    for (const m of json.messages) {
      if (m && typeof m === "object" && (m.role === "system" || m.role === "developer")) {
        const t = textOf(m.content).trim()
        if (t) parts.push(t)
        continue
      }
      rest.push(m)
    }
  }
  for (const v of [json.instructions, json.system]) {
    const t = textOf(v).trim()
    if (t) parts.push(t)
  }
  const changedLocal = parts.length > 0 || Array.isArray(json.messages)
  if (!changedLocal) return json
  const out = { ...json }
  if (Array.isArray(json.messages)) {
    out.messages = [{ role: "system", content: joinText(parts.join("\n\n")) }, ...rest]
    delete out.instructions
    delete out.system
  } else if (json.system !== undefined || json.instructions !== undefined) {
    if (json.system !== undefined) out.system = joinText(textOf(json.system))
    if (json.instructions !== undefined) out.instructions = joinText(textOf(json.instructions))
  }
  return out
}


// ── 上下文超限（3000100）时降输出预算重试（0.5.13）────────────────────────────
// 上游拒的是「输入 + 输出预算 > 模型上下文容量」。输入改不了，但输出预算（max_tokens /
// max_completion_tokens）可以砍一半再发一次——长对话临界的请求能这样救回来。
// 上限 8192：实测 99.9% 的回答用不到这么多（p99.9≈7.5k）。可用 MARVIS_CTX_RETRY_MAX_OUTPUT 覆盖。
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

function systemToUserBody(json, prefix = "") {
  if (!json || typeof json !== "object") return json
  const textOf = (c) => {
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === "string" ? b.text : typeof b === "string" ? b : "")).join("\n")
    if (c && typeof c.text === "string") return c.text
    return ""
  }
  const parts = []
  const rest = []
  if (Array.isArray(json.messages)) {
    for (const m of json.messages) {
      const role = m && typeof m === "object" ? m.role : undefined
      if (role === "system" || role === "developer") {
        const t = textOf(m.content).trim()
        if (t) parts.push(t)
        continue
      }
      rest.push(m)
    }
  }
  const top = [textOf(json.instructions).trim(), textOf(json.system).trim()].filter(Boolean)
  parts.push(...top)
  if (!parts.length && rest.length === (json.messages || []).length) return json

  const content = prefix + parts.join("\n\n")
  const out = { ...json }
  if (Array.isArray(json.input)) {
    // Responses 协议：instructions 折成 input 最前的一条 user 消息
    out.input = [{ role: "user", content: [{ type: "input_text", text: content }] }, ...json.input]
  } else if (typeof json.input === "string") {
    // input 是裸字符串的形态：包成一条 user 消息再拼
    out.input = [
      { role: "user", content: [{ type: "input_text", text: content }] },
      { role: "user", content: json.input },
    ]
  } else if (Array.isArray(json.messages)) {
    out.messages = [{ role: "user", content }, ...rest]
  } else {
    // 只有顶层 system/instructions、没有消息数组的畸形体：无法折叠，原样返回（留给 403 路径）
    return json
  }
  delete out.instructions
  delete out.system
  return out
}

/**
 * 请求体里**当前**那行 system 首行（三处协议都看）。
 *
 * 403 兜底重试要先问一句「是不是已经是用户那句了」—— 已经是就别再白打一次。
 *
 * @param {object} json
 * @returns {string}
 */
function firstLineInBody(json) {
  if (!json || typeof json !== "object") return ""
  const messages = Array.isArray(json.messages) ? json.messages : []
  for (const message of messages) {
    if (!message || message.role !== "system") continue
    const text = typeof message.content === "string" ? message.content : ""
    if (text.trim()) return firstLineOf(text).trim()
  }
  if (typeof json.instructions === "string" && json.instructions.trim()) {
    return firstLineOf(json.instructions).trim()
  }
  if (typeof json.system === "string" && json.system.trim()) return firstLineOf(json.system).trim()
  if (Array.isArray(json.system)) {
    for (const block of json.system) {
      if (!block || typeof block !== "object" || block.type !== "text") continue
      if (typeof block.text === "string" && block.text.trim()) return firstLineOf(block.text).trim()
    }
  }
  return ""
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
 * 我们转去 Marvis 的 A2A vedas.image（见 src/marvis/image.mjs）。
 * 响应是标准 OpenAI images 形状：{ created, data: [{ b64_json }] }。
 * 失败按模型级 / 服务级分：缺 prompt 400、风控 429、任务失败 502、登录过期 503。
 *
 * @param {{ openid: string, accessToken: string, guid?: string, loginType?: string }} creds
 * @param {RequestInit} init
 * @param {string} url
 */
async function handleImageRequest(creds, init, url) {
  if (/\/images\/edits\b/.test(url)) {
    return errorResponse(400, "unsupported_operation", "文生图暂不支持编辑（images/edits），请用 images/generations。")
  }
  let body = init?.body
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

/**
 * 把会被上游内容过滤拦下的身份句改写成能放行的形态。
 *
 * ⚠ 只改 system 消息**第一行**里的身份短语 —— 那是上游唯一会拦的位置；
 *   user / assistant 里的同一句上游本来就放行，改了反而是多余改动。
 * ⚠ 门禁不变：只把词间那一个空格换成连字符，其余字符一个都不碰；
 *   已经写成连字符 / 破折号的形态没有空格可换，仍然原样发出（0.2.30 的用例继续守着）。
 * ⚠ 返回**新数组**才表示改过 —— 调用方据此决定要不要重新序列化 body（并去掉 content-length）。
 *
 * @param {unknown} messages
 * @returns {unknown}
 */
function firstLineOf(text) {
  const cut = text.indexOf("\n")
  return cut < 0 ? text : text.slice(0, cut)
}

/** content 可能是 string / [{type:"text",text}] / {text} —— 统一取成字符串 */
function textOfContent(c) {
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === "string" ? b.text : typeof b === "string" ? b : "")).filter(Boolean).join("\n")
  if (c && typeof c.text === "string") return c.text
  return ""
}



// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单：0.4.0 起是 6 个 4130001 槽位），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（0.4.0 起：claude/gpt/glm-5v-thinking/memory-compress 6 个）。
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
    const auth = await getAuth()
    const creds = credsOf(auth)
    if (!creds.accessToken || !creds.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        // ⚠ 每次请求都现读开关：magpie 的 option() 本来就是现查的，改了立刻生效
        const firstLine = firstLineOption(input, options)
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

        // 文生图（插件供图）：magpie 的 draw 把 /images/generations 打到插件的 baseURL 上。
        // 这条不走模型网关：转去 A2A vedas.image（src/marvis/image.mjs），返回 OpenAI images 形状。
        if (/\/images\/(?:generations|edits)\b/.test(url)) {
          return handleImageRequest(creds, init, url)
        }

        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        // 三种补全协议都要进来：/chat/completions、/messages（Anthropic）、/responses，
        // 否则那两种协议下「每个请求都改写首行」等于空操作（issue #62）。
        if (!/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        /**
         * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        // 设备级请求闸门（0.5.13）：同一设备最多 2 个在飞、5 秒内最多 2 次发起，超出排队 10 秒。
        const gateKey = creds.guid || creds.openid
        try {
          await requestGate.take(gateKey)
        } catch {
          return errorResponse(429, "request_busy", "同一设备的请求排队超时，请稍后再试或切换账号。", { "retry-after": "3" })
        }
        try {
        const callUpstream = async (payload) => {
          let headers
          try {
            // ⚠ uskey 必须与这次请求的身份字段严格对应：
            //   每次请求换一组 conversation/response id，model 取自请求体。
            // ⚠ 用**最终要发的 body**（payload）而不是原始 init.body：
            //   重试时 payload 里的 model 才是真正发出去的那个，归一也在这里一次做完。
            const requestMeta = requestIdentity(payload)
            requestMeta.qimeiFresh = qimeiFreshOption(input)
            headers = await llmHeaders(creds, requestMeta)
          } catch (err) {
            throw new HeaderUnavailable(err?.message ?? String(err))
          }
          // 保留调用方传的 stream / 业务体，只换鉴权头。
          // ⚠ 必须**按小写判重**：magpie 传进来的头是普通对象、键的大小写不固定
          //   （`user-agent` 与 `User-Agent` 同时存在时，Headers 会把两条**用逗号连起来**，
          //   于是上游收到 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0` —— 既不是官方 UA，
          //   也可能被当成伪造头触发 4100404 风控）。
          const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
          // magpie 自己注入的 x-magpie-* 头（caller-agent / caller-name / fallback…）不能转发给上游：
          // 上游按「请求头是不是官方客户端那一套」判风控，多出来的 x-magpie-* 会被当成伪造头。
          const keep = (key) => !oursLower.has(String(key).toLowerCase()) && !String(key).toLowerCase().startsWith("x-magpie-")
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              if (keep(key)) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              if (keep(key)) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              if (keep(key)) merged[key] = value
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
        // ⚠ 只在**请求本身要流式**时才改写（2026-12-30）：非流式请求上游回的是
        //   普通 application/json，把它标成 text/event-stream 会让严格客户端按 SSE 解析而报错。
        const wantsStream = () => Boolean(requestJson && requestJson.stream === true)
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && wantsStream() && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /**
         * 把响应里的 `model` 换成**实际请求的模型**。
         *
         * 为什么：Marvis 上游对同一槽位回的 `model` 可能是 `"default"`（它只说「按默认路由答的」），
         * 宿主拿它和请求的模型名一比，就以为「被换成了别的模型」，在路由记录里标 swapped。
         * 实测内容仍来自请求的那个模型（旧版代理也是这么回显的），所以这里按 OpenCode /
         * OpenAI 兼容层的惯例回显请求名，既消掉误导提示，也不影响上游语义。
         *
         * 只替换 `"model":"default"` 这一种字面量，其余一律原样通过。
         * 按行缓冲：SSE 是按行切帧的，跨 chunk 断开的行先攒着，避免替换到半个 JSON。
         */
        const echoRequestedModel = (res, model, slot = "") => {
          if (!res.body || !model) return res
          const dec = new TextDecoder()
          const enc = new TextEncoder()
          // ⚠ 2026-12-30 收窄：不再拿全量 KNOWN_WIRE_MODELS 无条件替换。
          //   那样会把「上游真的换了模型」的信号一起抹掉（例：请求 hy4、上游回 hy4-flash，
          //   面板就再也看不到 swapped）。只在该字面量等于「本槽位应返回的模型」、
          //   请求名本身、占位符 default，或与请求/预期同家族时才改写。
          const expected = slot ? (SERVED_BY_SLOT[slot] ?? slot) : ""
          const shouldEcho = (found) =>
            found === "default" ||
            found === model ||
            (expected !== "" && found === expected) ||
            sameModelFamily(found, model) ||
            (expected !== "" && sameModelFamily(found, expected))
          // 同家族尾缀（official/external/h20…）也回显成请求的展示名：
          // 上游按节点返回不同尾缀，宿主拿它一比就标「换成了别的模型」（issue #33）。
          const familyRe = /"model"\s*:\s*"([^"]+)"/g
          const patch = (text) =>
            text.replace(familyRe, (whole, found) =>
              shouldEcho(found) ? `"model":${JSON.stringify(model)}` : whole,
            )
          // issue #43：上游 SSE 的 `data: [DONE]` 后面没有换行（正常的 OpenAI 流是 `\n\n`），
          // 原样透传后 okhttp-sse 等客户端收尾会报 `byteCount < 0: -1`。
          // 在这个结尾处把它补成完整事件（"\n\n"）再放出去。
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

        /**
         * 成功响应的统一收尾：回显展示名 + 写 `x-marvis-actual-model` + 打一行诊断日志。
         *
         * ⚠ 所有「把上游响应交给宿主」的出口都必须走这里 —— 包括 **403 兜底重试成功** 那条
         * （issue #34：dsh 那批请求正好走的重试分支，之前直接 `return retried`，
         * 既不改写也不打日志，宿主拿上游原名一比就标 swapped）。
         */
        const finalizeResponse = async (res) => {
          if (!res || !res.ok) return res
          const wire = (requestJson && typeof requestJson.model === "string" && requestJson.model) || null
          const shown = wire ? (DISPLAY_BY_SLOT[wire] ?? canonicalModelId(wire)) : null
          const actualModel = String(res.headers.get("marvis-actual-model") || "").trim()
          if (actualModel && wire && actualModel !== wire) {
            try {
              console.error(
                sameModelFamily(actualModel, wire)
                  ? `[marvis] 实际落点（同族）：${wire} → ${actualModel}`
                  : `[marvis] 实际落点：${wire} → ${actualModel}`,
              )
            } catch { /* 没有 console 就算了 */ }
          }
          let out = echoRequestedModel(normalizeStreaming(res), shown || wire, wire || "")
          const sameFamily = Boolean(actualModel && wire) && sameModelFamily(actualModel, wire)
          const familyDisplay = sameFamily ? displayForFamily(actualModel) : null
          const shownActual = actualModel
            ? (sameFamily ? (familyDisplay || shown || wire) : actualModel)
            : (familyDisplay || shown || wire || "")
          if (!shownActual) {
            // 静默出口会让人以为「没生效」：留一行日志，至少可见（issue #34）
            try {
              console.error(`[marvis] hdr skip: 拿不到模型名 wire=${wire} upstream=${actualModel || "-"}`)
            } catch { /* 没有 console 就算了 */ }
            return out
          }
          try {
            const hs = new Headers(out.headers)
            hs.set("x-marvis-actual-model", shownActual)
            if (actualModel && shownActual !== actualModel) hs.set("x-marvis-upstream-model", actualModel)
            try {
              // 默认只在「有意义」时打一行：上游落点与请求名不同（同族改写或真换模型）。
              // 每条请求都打太吵（issue #34 的建议）；要看全量就设 MARVIS_DEBUG_HDR=1。
              const verbose = process.env.MARVIS_DEBUG_HDR === "1"
              const interesting = Boolean(actualModel) && actualModel !== wire
              if (verbose || interesting) {
                const streaming = /text\/event-stream/i.test(res.headers.get("content-type") || "")
                console.error(
                  "[marvis] hdr " +
                    JSON.stringify({ wire, upstream: actualModel || null, shown: shownActual, sameFamily, streaming }),
                )
              }
            } catch { /* 没有 console 就算了 */ }
            return new Response(out.body, { status: out.status, statusText: out.statusText, headers: hs })
          } catch {
            return out
          }
        }

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** 改写前的原始请求体 —— 403 诊断要靠它判断上游拦的是哪句身份声明（body 可能已被改写） */
        const originalBody = typeof body === "string" ? body : ""
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 解析后的请求体 —— 403 兜底重试要用它重建 body */
        let requestJson = null
        /** 本次请求是否把 tools 打包成了 [1 原生 + 1 别名]（issue #45 的 tools ≥3 → 403） */
        /** 归一后的原始工具列表（打包前）—— 403 时文本桥接要用它写工具说明 */
        let originalTools = null
        let bridgedUpfront = false
        let clientWantsStream = false
        let bridgedFirstMode = "keep"
        /** 未改动过的原始请求体（0.5.13 官方 system 兜底重试用） */
        let originalJson = null
        if (typeof body === "string") {
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            // issue #56：发往上游之前先做协议预检（不支持的 tool 类型 / 角色 / 历史不完整直接 400）
            const pre = validateRequest(json)
            if (!pre.ok) return errorResponse(400, pre.code, pre.message)
            const hist = validateToolHistory(json.messages)
            if (!hist.ok) return errorResponse(400, hist.code, hist.message)
            requestJson = json
            try { originalJson = JSON.parse(JSON.stringify(json)) } catch { originalJson = json }
            let changed = false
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
              // 明确不可用名单（0.4.0 起 6 个 4130001 槽位）：本地挡掉，不出网、不 fallback。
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
              if (Array.isArray(json.tools) && json.tools.length > 0) originalTools = json.tools.slice()
              // 工具原样发送（不再打包）：被拒时由 tools_bridge 走三级文本桥接。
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
            }
            // 2027-01-01：上游对 tools 完全掐死（非空即 403），且 system 已放开。
            // 一级兜底直接放在发送前：system 原样保留 + 工具定义折成文本（tools_bridge 默认开）。
            // 这样不浪费一次必失败的请求；被拒再升二级（官方模板）、三级（折 user）。
            if (Array.isArray(json.tools) && json.tools.length > 0) clientWantsStream = json.stream === true
            // 探针：每 30 分钟一次，按当前启用的级别顺序逐个试（1-token，不带 tools），
            // 第一个 200 的就是接下来 30 分钟的起步级别。三级（折 user）也在探测范围内。
            if (firstLine.keepSystem !== false && Array.isArray(json.tools) && json.tools.length > 0
                && Date.now() - lastProbeAt > PROBE_INTERVAL_MS) {
              lastProbeAt = Date.now()
              const sysMsg = (Array.isArray(json.messages) ? json.messages : []).find((m) => m && m.role === "system")
              const base = { model: json.model, max_tokens: 1, stream: false }
              const probes = [
                { mode: "keep", gate: true, body: { ...base, messages: [...(sysMsg ? [sysMsg] : []), { role: "user", content: "ok" }] } },
                {
                  mode: "official",
                  gate: firstLine.officialFallback === true,
                  body: { ...base, messages: [...(sysMsg ? [{ role: "system", content: OFFICIAL_SYSTEM_FALLBACK }] : []), { role: "user", content: "ok" }] },
                },
                {
                  mode: "user",
                  gate: firstLine.systemToUser !== false,
                  body: sysMsg ? foldSystemToUser({ ...base, messages: [sysMsg, { role: "user", content: "ok" }] }) : null,
                },
              ]
              for (const p of probes) {
                if (!p.gate || !p.body) continue
                try {
                  const pr = await callUpstream(JSON.stringify(p.body))
                  try { await pr.body?.cancel?.() } catch {}
                  if (pr.ok) {
                    tierPreference = { mode: p.mode, at: Date.now() }
                    try { console.error(`[marvis] 探针：${p.mode} 放行 → 起步级别 ${p.mode}`) } catch {}
                    break
                  }
                  try { console.error(`[marvis] 探针：${p.mode} 被拒(${pr.status})`) } catch {}
                } catch { /* 探针失败继续试下一级 */ }
              }
            }
            if (firstLine.toolsBridge !== false && Array.isArray(json.tools) && json.tools.length > 0) {
              bridgedFirstMode = orderedTiers(firstLine.keepSystem !== false)[0]
              const bridged = buildToolBridgeBody(json, json.tools, {
                systemMode: bridgedFirstMode,
                officialSystem: OFFICIAL_SYSTEM_FALLBACK,
                deepenPrefix: DEEPEN_PREFIX,
              })
              if (bridged) {
                json = bridged
                requestJson = bridged
                bridgedUpfront = true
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

        // 同签名 60 秒内已被判 403 content_filter：本地直接回，不再打上游（issue #32 的 33 连打）
        const blockSig = `${body ? String(body).length : 0}:${hashText(originalBody || body || "")}`
        if (blockSigEnabled()) {
          const nowMs = Date.now()
          for (const [k, at] of blockedSignatures) if (nowMs - at > BLOCKED_SIG_TTL_MS) blockedSignatures.delete(k)
          if (blockedSignatures.has(blockSig)) {
            return errorResponse(
              403,
              "content_filtered",
              CONTENT_FILTER_HINT + "\n\n上游原文：（同一请求 60 秒内已被判 403，本地短路，未再请求上游）\n兜底：skipped",
            )
          }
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
          if (bridgedUpfront) {
            try {
              const wrapped = await wrapBridgedResponse(response, clientWantsStream, String((requestJson && requestJson.model) || ""), originalTools || [], bridgeRequestOf(originalJson, firstLine.preamble === true))
              if (wrapped && wrapped.ok) {
                tierPreference = { mode: bridgedFirstMode, at: Date.now() }
                try { console.error(`[marvis] 发送前工具文本桥接成功 fallback=tool_bridge_${bridgedFirstMode}`) } catch {}
              }
              return finalizeResponse(wrapped)
            } catch { /* 解析失败就按原样返回 */ }
          }
          return finalizeResponse(response)
        }

        // —— 错误分流：只读 **错误** 的 body（成功响应绝不读，见文件头 ⚠）——
        let text = ""
        try {
          text = await response.clone().text()
        } catch {
          /* 读不出来就按状态码判 */
        }

        // 额度耗尽：上游 402 + 3000001「用户名下token不足」。
        // 同样必须是 429 —— 402 的语义是「客户端该付费」，magpie 会把它当终态直接甩给用户，
        // 既不换账号也不重试，等于这个 provider 在这一刻废了。
        if (response.status === 402 || /3000001|token\s*不足|额度不足/i.test(text)) {
          return errorResponse(
            429,
            "quota_exhausted",
            "这个 Marvis 账号今天的令牌额度已用完（上游 402 / 3000001），已交给宿主换下一个账号。",
          )
        }

        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        if (RISK_BLOCK.test(text)) {
          // ⚠ 必须是 429 不能是 503：magpie 把 5xx 当「整个 provider 挂了」并做冷却，
          //   会让同一 provider 下的其它还有额度的账号一起被停用。
          //   4xx 才会被当成「这个账号这次不行」，按路由换下一个账号。
          //   风控本身是设备/出口级的，换账号多半也没用，但至少不会连坐。
          //
          // 0.5.13：不再做本地分级冷却（10→120 分钟）——冷却锁的是账号而风控是设备级，
          //   上游恢复后本地还锁着；改由设备级闸门压并发 + 这里直接 fail-fast 429。
          return errorResponse(
            429,
            "risk_blocked",
            "上游风控拦截（4100404）：Marvis 按设备指纹和出口 IP 判的风控，"
              + "不是登录失效、也不是密钥错。"
              + "偶发一次交给宿主重试即可；如果连续每次都是这句，说明这台机器或出口 IP 被盯上了 —— "
              + "停几分钟别并发打，或换个网络出口。同一设备上的多个账号会一起被拦，换账号无效。"
              + `原始返回：${text.slice(0, 300)}`,
            { "retry-after": "3" },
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
          // 0.5.13：原三级兜底（清洗首行 → 403 换句 → 折 system）已拆。
          // 0.5.16：上游对部分账号「只要带 tools 就 403」（连唯一 invoke_mcp_tool 也拒，issue #45）→
          //   先把工具改写成文本桥接重试一次（去掉 tools，工具定义写进 user 消息，响应侧还原 tool_calls）。
          // 没带工具或桥接没成功时，再走原来的官方 system 兜底（开关 official_system_fallback）。
          let fallback = "none"
          if (bridgedUpfront && firstLine.toolsBridge !== false && Array.isArray(originalTools) && originalTools.length > 0 && originalJson) {
            // 三级兜底（tools 被完全掐死时的递进降级，每级都做文本桥，只改 system 的处理）：
            //   ① keep     保留客户端原 system（权重最高；2027-01-01 实测上游已放开 system）
            //   ② official 换成官方 Marvis 模板
            //   ③ user     折成最前面一条独立 user 消息
            const order = orderedTiers(firstLine.keepSystem !== false)
            const rest = order.slice(order.indexOf(bridgedFirstMode) + 1).concat(order.slice(0, Math.max(0, order.indexOf(bridgedFirstMode))))
            const tiers = rest.map((mode) => ({
              mode,
              name: mode === "official" ? "tool_bridge_official_system" : mode === "user" ? "tool_bridge_system_to_user" : "tool_bridge",
              gate: mode === "official" ? firstLine.officialFallback === true
                : mode === "user" ? firstLine.systemToUser !== false
                : true,
            })).filter((t) => t.mode !== bridgedFirstMode)
            for (const tier of tiers) {
              if (tier.gate === false) continue
              const bridged = buildToolBridgeBody(requestJson || originalJson, originalTools, {
                systemMode: tier.mode,
                officialSystem: OFFICIAL_SYSTEM_FALLBACK,
                deepenPrefix: DEEPEN_PREFIX,
              })
              if (!bridged) continue
              try {
                const r2 = await callUpstream(JSON.stringify(bridged))
                if (r2.ok) {
                  try {
                    const wrapped = await wrapBridgedResponse(r2, clientWantsStream, String(bridged.model || ""), originalTools || [], bridgeRequestOf(originalJson, firstLine.preamble === true))
                    if (wrapped && wrapped.ok) {
                      tierPreference = { mode: tier.mode, at: Date.now() }
                      try { console.error(`[marvis] 403 工具文本桥接重试成功 fallback=${tier.name}`) } catch {}
                    }
                    return finalizeResponse(wrapped)
                  } catch {
                    fallback = `${tier.name}_parse_failed`
                    try {
                      const raw = await r2.clone().text().catch(() => "")
                      console.error(`[marvis] 桥接回包解析失败 tier=${tier.mode} 头部=${String(raw).slice(0, 200).replace(/\s+/g, " ")}`)
                    } catch { /* 日志失败无所谓 */ }
                  }
                } else {
                  fallback = `${tier.name}_still_blocked`
                  try { await r2.body?.cancel?.() } catch {}
                }
              } catch { fallback = `${tier.name}_failed` }
            }
          }
          if (fallback === "none" && firstLine.officialFallback === true && originalJson) {
            const withOfficial = withOfficialSystemFallback(originalJson, OFFICIAL_SYSTEM_FALLBACK)
            if (withOfficial !== originalJson) {
              try {
                const r2 = await callUpstream(JSON.stringify(withOfficial))
                if (r2.ok) {
                  try { console.error("[marvis] 403 官方 system 兜底重试成功 fallback=official_system") } catch {}
                  return finalizeResponse(normalizeStreaming(r2))
                }
                fallback = "official_system_still_blocked"
              } catch { fallback = "official_system_failed" }
            }
          }
          // 最后一级：把 system 折成 user（system_to_user 开关，默认开）。上游若重新收紧 system，无需人工干预。
          // 只在「没走工具桥接」的路径上补这一级（带工具的请求已在桥接三级里折过 system，再折一次没意义）。
          const bridgedPath = Array.isArray(originalTools) && originalTools.length > 0 && firstLine.toolsBridge !== false
          if (!bridgedPath && firstLine.systemToUser !== false && originalJson) {
            const folded = foldSystemToUser(originalJson)
            if (folded !== originalJson) {
              try {
                const r3 = await callUpstream(JSON.stringify(folded))
                if (r3.ok) {
                  try { console.error("[marvis] 403 system→user 兜底重试成功 fallback=system_to_user") } catch {}
                  return finalizeResponse(normalizeStreaming(r3))
                }
                fallback = "system_to_user_still_blocked"
              } catch { fallback = "system_to_user_failed" }
            }
          }
          // 记下签名：60 秒内同样的字节再来就直接本地短路（issue #32）
          if (blockSigEnabled()) blockedSignatures.set(blockSig, Date.now())
          const upstreamSnippet = text.replace(/\s+/g, " ").slice(0, 200)
          // 上游原文进 magpie 日志（同一签名 60 秒只打一次），issue #32 需要的"上游 body 前 300 字"
          if (blockSigEnabled() && !loggedSigs.has(blockSig)) {
            loggedSigs.add(blockSig)
            try { console.error(`[marvis] 403 非法请求 fallback=${fallback} body=${upstreamSnippet}`) } catch {}
          }
          // MARVIS_403_RETRYABLE=1：把这类 403 当"临时状态"回 429 + Retry-After，让客户端退避重试而不是判死
          const retryable = process.env.MARVIS_403_RETRYABLE === "1" || process.env.MARVIS_403_RETRYABLE === "true"
          return errorResponse(
            retryable ? 429 : 403,
            retryable ? "content_filtered_retryable" : "content_filtered",
            CONTENT_FILTER_HINT +
              `\n\n上游原文：${upstreamSnippet}` +
              `\n兜底：${fallback}` +
              (retryable ? "\n（按 MARVIS_403_RETRYABLE 当作临时状态返回 429，建议 60 秒后重试）" : ""),
            retryable ? { "retry-after": "60" } : {},
          )
        }
        // 上游「输入太长」：**必须转成 5xx**，否则宿主把它当客户端错误直接回给对话，
        // 不会换下一家。实测同一份 49 万 tokens 的请求，上一发 200、这一发
        // `400 max input token error`，说明上限是按后端节点浮动的，不是固定窗口 ——
        // 所以正确的处理是「这家这发接不住，换一家」，而不是报错给用户。
        if (looksLikeContextOverflow(text)) {
          // 0.5.13：输入 + 输出预算超过上下文容量。先降输出预算重试一次（救临界的长对话）；
          // 还是不行才 502 —— 宿主会换下一个 provider。
          const srcJson = requestJson || originalJson
          const reduced = srcJson ? withReducedOutputBudget(srcJson) : null
          if (reduced) {
            let r2 = null
            try {
              r2 = await callUpstream(JSON.stringify(reduced))
            } catch {
              r2 = null
            }
            if (r2 && r2.ok) {
              try {
                const cut = OUTPUT_BUDGET_FIELDS.filter((f) => reduced[f] !== undefined).map((f) => `${f}=${reduced[f]}`).join(" ")
                console.error(`[marvis] 上下文超限（3000100）：降输出预算重试成功 ${cut}`)
              } catch { /* 无 console */ }
              return finalizeResponse(normalizeStreaming(r2))
            }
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
        // 上游「瞬时不合法参数」：同一份报文换个账号/重发就 200。
        // 2026-12-30 社区实测（Gyl1219 hub）：11 个账号对同一报文重放，11/11 全 200，
        // 说明 3000101 不是报文错，是账号侧抖动。当硬错误透出，宿主会直接判死、不换号，
        // 所以这里转成 503，让宿主换下一个账号重试。
        if (/"code"\s*:\s*3000101\b/.test(text)) {
          return errorResponse(
            503,
            "upstream_transient_invalid_parameter",
            "Marvis 这一发回了 3000101 invalid parameter（实测属瞬时抖动，换账号重放即 200）；"
              + "已交给宿主换下一个账号重试。原始返回：" + text.slice(0, 200),
          )
        }
        // 其余原样透出
        return new Response(text || null, {
          status: response.status,
          headers: response.headers,
        })
        } finally {
          requestGate.release(gateKey)
        }
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf }
import { randomUUID, createHash } from "node:crypto"

/**
 * 从 magpie 传进来的 init.body 里取 model，并生成一组会话身份。
 * uskey 的 bus_info 要用它，所以每次请求都必须重算，不能复用。
 */
function requestIdentity(bodyText) {
  // 归一在这里一次做完（等价于 zuanyhuan-sudo/magpie-marvis-fix 的 payloadModel 写法）：
  // 解析出的 model 直接过 canonicalModelId，后面 body 与 bus_info 用的都是这个值。
  let model = DEFAULT_MODEL
  try {
    const text = typeof bodyText === "string" ? bodyText : ""
    if (text) {
      const body = JSON.parse(text)
      if (typeof body?.model === "string" && body.model) model = body.model
    }
  } catch {
    /* 解析不了就用默认值 */
  }
  const id = randomUUID().replace(/-/g, "")
  return {
    scene: "agent_chat",
    agentTag: "main",
    conversationId: "conv_" + id,
    responseId: "resp_" + id,
    // ⚠ 必须归一：这个值会进 `Ual-Access-MarvisExt` 里的 bus_info，
    //   而上游要求 **bus_info.model 与请求体 model 一字不差**，否则 403 4100404。
    //   请求体的 model 在下面会被 `canonicalModelId()` 替换（如 main-auto →
    //   deepseek-v4.1-flash-external），这里不跟着归一就会对不上：
    //   实测 `marvis/main-auto` 稳定 403，正是这个原因。
    model: canonicalModelId(model),
  }
}
