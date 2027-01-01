// Marvis 上游协议 —— 请求头与签名
//
// 两个上游，两套鉴权，**不能混**：
//   /v1/chat/completions  模型网关 → 只要 Ual-Access-Openid/Access-Token/Login-Type/Guid
//                                       + Ual-Access-MarvisExt（uskey 指纹）。**不要**签名。
//   /v3/*                 业务接口 → 要 md5(query + timestamp + accessKey + nonce) 签名。
//
// 把签名头加到模型网关上是**错**的：会从 403 风控变成 401 登录态过期（实测）。
//
// ⚠ 模型网关的 UA 必须是 `AsyncOpenAI/Python 2.32.0`（Marvis agent 自己的）。
//   换成浏览器 UA 或 magpie 自己的 UA 都会被风控拦（4100404）。

import { createHash, createCipheriv, randomBytes, randomUUID } from "node:crypto"
import * as zlib from "node:zlib"
import { ACCESS_KEY, BUSINESS_ID, CLIENT, BROWSER_UA, BASE } from "../context.mjs"
import { uskeyOf, pairOf } from "./fingerprint.mjs"

/**
 * 模型网关要求的 `Ual-Access-MarvisExt` 值。
 *
 * 字段来源（照抄 Marvis agent 的 `build_llm_auth_headers`）：
 *   qimei36 / osVersion / guid / uskey（现签）/ nonce（uuid）/ reqScene / taskType / clientVersion / isIoa
 *
 * @param {{ guid: string, clientVersion?: string }} acct
 * @returns {string} 紧凑 JSON（不能有空格，服务端按原文字符串校验）
 */
/**
 * 按客户端真实格式拼 bus_info —— uskey 必须与这次请求的这些字段一一对应。
 * 顺序固定（与逆向结果一致），不要改。
 */
export function busInfoOf({ agentTag, conversationId, responseId, scene, model, nonce, openid }) {
  return [
    "marvisAgentTag=" + (agentTag || "main"),
    "marvisConversationID=" + (conversationId || ""),
    "marvisResponseID=" + (responseId || ""),
    "marvisScene=" + (scene || "agent_chat"),
    "model=" + (model || "main-auto"),
    "nonce=" + (nonce || ""),
    "originOpenID=" + (openid || ""),
  ].join("&")
}


// ── NAS 登录协议（官方 libmarvis_crypto 的纯 JS 复刻，2026-12-23） ──
// loginType=6（NAS）：登录签名 / 回调解密 / token 续期。
// 已与宿主 libmarvis_crypto.so 逐字节比对一致。

/** marvis_login_sign 解包密钥（libmarvis_crypto.so kMarvisLoginSignWrappedAccessKey） */
export const NAS_LOGIN_SIGN_SECRET = "4ZNSCKIvV9-AI6scq53xRZxEMdw3UrxGLfmqj6zLWOM"

/** encryptCallbackUrl 的默认 AES-256-GCM 密钥（解密默认包装得到） */
export const NAS_CALLBACK_KEY = Buffer.from(
  "9d72f890bc34e82a6190f3d56782bc9134e89f2a6d4c8b7e3a901f23456789ab",
  "hex",
)

/**
 * marvis_encrypt_callback_url：AES-256-GCM 加密回调地址。
 * 输出 hex = nonce(12) || tag(16) || ciphertext。
 * @param {string} url
 * @returns {string}
 */
export function nasEncryptCallbackUrl(url) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", NAS_CALLBACK_KEY, iv, { authTagLength: 16 })
  const ct = Buffer.concat([cipher.update(String(url), "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ct]).toString("hex")
}

/**
 * marvis_make_login_sign：sha256(callbackUrl=..&client_type=nas&guid=..&login_type=..&state=..&accessKey=..)
 * @param {{ callbackUrl: string, guid: string, loginType: string, state: string }} p
 * @returns {string} 64 hex
 */
export function nasLoginSign({ callbackUrl, guid, loginType, state }) {
  const raw =
    `callbackUrl=${callbackUrl}&client_type=nas&guid=${guid}` +
    `&login_type=${loginType}&state=${state}&accessKey=${NAS_LOGIN_SIGN_SECRET}`
  return createHash("sha256").update(raw).digest("hex")
}

export const NAS_LLM_SECRET = "hPpuvG8XTZ55APIFaYPJUf0E3yryl0kKP5e3AKqOnWE"

/**
 * NAS 登录态（loginType=6）的 LLM 签名。
 * 官方 libmarvis_crypto 的 marvis_make_nas_llm_sign：
 *   md5(`${timestamp},${unwrap(accessKeyId)},${nonce},${guid},${openid}`)
 * accessKeyId=marvis_nas_llm 解开后的密钥即 NAS_LLM_SECRET。
 */
export function nasLlmSignature(timestamp, accessKeyId, nonce, guid, openid) {
  return createHash("md5").update(`${timestamp},${NAS_LLM_SECRET},${nonce},${guid},${openid}`).digest("hex")
}

export async function marvisExt(acct, opts = {}) {
  const guid = acct.guid ?? ""
  if (String(acct.loginType ?? "") === "6") {
    // 官方 NAS Agent 实测值（login_type=6, clientPlatform=linux_fn）
    return JSON.stringify({
      guid,
      reqScene: opts.reqScene ?? 0,
      taskType: "user",
      clientVersion: acct.clientVersion ?? "a72ff3ef",
      clientPlatform: "linux_fn",
    })
  }
  const nonce = randomUUID()
  const busInfo = busInfoOf({
    agentTag: opts.agentTag,
    conversationId: opts.conversationId,
    responseId: opts.responseId,
    scene: opts.scene,
    model: opts.model,
    nonce,
    openid: acct.openid,
  })
  // 一次拿回 uskey 与**同源**的 qimei36：v4 出票桥按 bus_info 里的 originOpenID
  // 分配设备（有真机值共用，没有则每账号一台随机设备），分开取会拿到不同设备 → 4100404。
  const pair = await pairOf(busInfo, acct.guid ?? "", { fresh: opts.qimeiFresh === true })
  const qimei = pair.qimei36 || ""
  const uskey = pair.uskey || uskeyOf(BUSINESS_ID, busInfo, acct.guid ?? "")
  return JSON.stringify({
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: "Windows-10-10.0.20348",
    guid: acct.guid ?? "",
    uskey,
    nonce,
    reqScene: opts.scene === "agent_chat" ? 0 : 1,
    taskType: "user",
    clientVersion: acct.clientVersion ?? "1.60.3800.870",
    clientPlatform: "Windows",
    clientPlatformVersion: "1.60.3800.108",
    isIoa: false,
  })
}

/**
 * 模型网关的完整请求头。
 *
 * loginType=6（NAS 登录态）走官方 Agent 实测头型：
 *   Ual-Access-Login-Type: 6 + Marvis-Auth-Type: nas + Marvis-Nas-{Timestamp,Nonce,Signature}
 *   + 极简 Ual-Access-MarvisExt（5 字段，无 qimei/uskey）。
 * 其他 loginType 保留原 OAuth 头（历史路径）。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ scene?: string, agentTag?: string, conversationId?: string, responseId?: string }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
// 运行时能不能解 zstd —— Node 22.15+ 的 zlib 有 zstdDecompressSync；Node 18 没有。
// 官方是 "gzip, deflate, br, zstd"：能解就照发，解不了就不发（发了收到 zstd 会变乱码）。
const ZSTD_OK = typeof zlib.zstdDecompressSync === "function"
export const ACCEPT_ENCODING = ZSTD_OK ? "gzip, deflate, br, zstd" : "gzip, deflate, br"

export async function llmHeaders(acct, opts = {}) {
  const ext = await marvisExt(acct, opts)
  const guid = acct.guid ?? ""
  const loginType = String(acct.loginType ?? "1")
  const isNas = loginType === "6"
  const ts = String(Date.now())
  const nonce = randomUUID()
  const responseId = opts.responseId ?? ""
  const headers = {
    Accept: "application/json",
    "Accept-Encoding": ACCEPT_ENCODING,
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": isNas ? "Linux" : "Windows",
    "X-Stainless-Arch": isNas ? "x64" : "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": isNas ? "3.11.2" : "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Raw-Response": "true",
    "X-Stainless-Read-Timeout": "600.0",
    "X-Stainless-Retry-Count": "0",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    // 聊天请求恒为 6（官方 agent_chat 抓包）；QQ/微信的 1/2 只用于 /v3 业务接口
    "Ual-Access-Login-Type": "6",
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Requestid": opts.responseId ?? "",
    "Marvis-AgentTag": opts.agentTag ?? "auto_discovery",
    "Marvis-Conversation-ID": opts.conversationId ?? "",
    "Marvis-Response-ID": responseId,
    "Marvis-Scene": opts.scene ?? "preload_summary",
    "Ual-Access-Requestid": responseId,
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": guid,
    "Ual-Access-MarvisExt": ext,
  }
  if (isNas) {
    headers["Marvis-Auth-Type"] = "nas"
    headers["Marvis-Nas-Timestamp"] = ts
    headers["Marvis-Nas-Nonce"] = nonce
    headers["Marvis-Nas-Signature"] = nasLlmSignature(ts, "marvis_nas_llm", nonce, guid, acct.openid)
  }
  return headers
}

/**
 * `/v3/*` 业务接口的签名。
 *
 * 逆向自 Marvis 主进程：`md5(query + timestamp + accessKey + nonce)`，
 * accessKey 硬编码在渲染层（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`）。
 * 实测重放真实请求返回 200。
 *
 * @param {string} query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 * @param {string} timestamp 毫秒时间戳
 * @param {string} nonce 4 位随机数
 * @returns {string} 32 位小写 hex
 */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

/**
 * `/v3/*` 业务接口的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ query: string, method?: string }} opts
 * @returns {Record<string, string>}
 */
export function businessHeaders(acct, { query, method = "GET" }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? "1",
    "Ual-Access-Openid": acct.openid,
    // NAS 登录态（loginType=6）的 /v3/* 业务接口要带这个头：
    // 不带时 /v3/marvis_get_wallet 返回 {"code":0,"msg":"success","data":null}；
    // 带上后正常返回钱包数据（实测同一 token 对比）。
    ...(String(acct.loginType ?? "") === "6" ? { "Marvis-Auth-Type": "nas" } : {}),
  }
}

/** 模型网关地址 */
export const CHAT_URL = `${BASE}/v1/chat/completions`
