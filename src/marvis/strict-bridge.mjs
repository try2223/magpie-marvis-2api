// strict-bridge.mjs —— 文本桥接的 fail-closed 校验（issue #56）
//
// 原则：解析结果只有「完全符合约定协议且校验通过」才交给客户端执行；
// 其余一律当普通文本，不做猜测、不修补、不补齐。
//   · 只接受整条正文就是一个或多个完整 ```exec 代码块（没有其它正文、解释、示例）
//   · 每个块必须是 {"name": string, "arguments": object}，且 name 必须精确命中本轮工具表
//   · arguments 必须通过该工具 JSON Schema 的基础校验（type / required / properties / enum / items）
//   · 遵守 tool_choice（none / 指定函数 / required）与 parallel_tool_calls=false
//   · 协议复述（模型念提示词）一律不产出调用

import { randomUUID } from "node:crypto"

export class BridgeValidationError extends Error {
  constructor(reason) {
    super(`bridge rejected: ${reason}`)
    this.name = "BridgeValidationError"
    this.reason = reason
  }
}

const fail = (reason) => { throw new BridgeValidationError(reason) }
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v)

/** 取本轮工具表 { name -> parameters }；重名/空名直接拒（fail-closed） */
export function buildToolTable(tools) {
  const table = new Map()
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t !== "object") continue
    const fn = t.function && typeof t.function === "object" ? t.function : t
    const name = typeof fn.name === "string" ? fn.name.trim() : ""
    if (!name) continue
    if (table.has(name)) fail("duplicate_tool_name")
    const params = fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} }
    table.set(name, isObj(params) ? params : { type: "object" })
  }
  if (!table.size) fail("no_tools")
  return table
}

/* ---------- 最小 JSON Schema 校验（只认常见关键字；$ref/未知关键字按不拦处理） ---------- */

function typeOk(value, type) {
  if (type === "null") return value === null
  if (type === "array") return Array.isArray(value)
  if (type === "object") return isObj(value)
  if (type === "string") return typeof value === "string"
  if (type === "boolean") return typeof value === "boolean"
  if (type === "integer") return typeof value === "number" && Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  return true
}

/** 返回 null 表示通过，否则返回原因字符串 */
export function validateArgs(value, schema, path = "$") {
  if (!isObj(schema)) return null
  if (typeof schema.$ref === "string") return "unsupported_schema_ref"
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((t) => typeOk(value, t))) return `${path}:type`
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path}:enum`
  }
  if (isObj(value)) {
    if (Array.isArray(schema.required)) {
      for (const k of schema.required) if (!Object.hasOwn(value, k)) return `${path}.${k}:required`
    }
    const props = isObj(schema.properties) ? schema.properties : {}
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        const r = validateArgs(v, props[k], `${path}.${k}`)
        if (r) return r
      } else if (schema.additionalProperties === false) {
        return `${path}.${k}:additional`
      }
    }
  }
  if (Array.isArray(value) && isObj(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      const r = validateArgs(value[i], schema.items, `${path}[${i}]`)
      if (r) return r
    }
  }
  return null
}

/* ---------- 严格解析 ---------- */

const EXEC_FRAME = /^```exec[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/

/**
 * 把整段文本按严格协议解析。返回 { calls, rest, echo }：
 *   · calls 非空 = 通过校验的调用（已确认工具名与参数合法）
 *   · calls 空、rest 原文 = 任何不满足协议的情况一律按普通文本
 *   · echo = 检出协议复述（模型念提示词）—— 调用方应丢弃正文
 */
export function parseStrictBridge(text, tools = [], request = {}) {
  const src = typeof text === "string" ? text : ""
  if (!src.trim()) return { calls: [], rest: src, echo: false }

  // 协议复述判定（与 tool-bridge.looksLikeProtocolEcho 一致的口径）
  const markers = [
    "【本地执行器协议】",
    "本会话没有原生函数调用接口",
    "可用动作（名称",
    "parameters: {",
    "A concise 5-10 word summary",
    "Execute a command in an isolated Linux process",
  ]
  let hits = 0
  for (const m of markers) if (src.includes(m)) hits += 1
  if (hits >= 2 || (src.match(/^### [a-z_]+$/gim) || []).length >= 3) {
    return { calls: [], rest: src, echo: true }
  }

  // 只认整条正文都是 exec 围栏（中间可夹空白）；混进任何其它正文/示例都不执行
  let remaining = src.trim()
  if (!remaining.startsWith("```exec")) return { calls: [], rest: src, echo: false }
  const calls = []
  try {
    while (remaining) {
      const m = EXEC_FRAME.exec(remaining)
      if (!m) fail("ambiguous_or_incomplete_frame")
      let payload
      try { payload = JSON.parse(m[1]) } catch { fail("invalid_json") }
      if (!isObj(payload)) fail("payload_not_object")
      const keys = Object.keys(payload)
      if (keys.length !== 2 || !Object.hasOwn(payload, "name") || !Object.hasOwn(payload, "arguments")) fail("invalid_envelope")
      if (typeof payload.name !== "string" || !payload.name.trim()) fail("invalid_tool_name")
      if (!isObj(payload.arguments)) fail("arguments_not_object")
      calls.push({ name: payload.name.trim(), arguments: payload.arguments })
      if (calls.length > 64) fail("too_many_calls")
      remaining = remaining.slice(m[0].length).trimStart()
    }
    validateBatch(calls, tools, request)
  } catch (err) {
    // fail-closed：整批丢弃，原文按普通文本返回
    if (err instanceof BridgeValidationError) return { calls: [], rest: src, echo: false, rejected: err.reason }
    return { calls: [], rest: src, echo: false, rejected: "internal" }
  }
  return { calls, rest: "", echo: false }
}

/** 批次校验：工具名精确命中 + 参数 schema + tool_choice / parallel_tool_calls */
export function validateBatch(calls, tools = [], request = {}) {
  const table = buildToolTable(tools)
  const tc = request && request.tool_choice
  if (tc === "none" && calls.length) fail("tool_choice_none")
  let forced = null
  if (tc && typeof tc === "object") {
    const fn = tc.function && typeof tc.function === "object" ? tc.function : tc
    if (typeof fn.name === "string" && fn.name.trim()) forced = fn.name.trim()
  } else if (typeof tc === "string" && tc !== "auto" && tc !== "none" && tc !== "required") {
    forced = tc
  }
  if (forced) {
    for (const c of calls) if (c.name !== forced) fail("tool_choice_mismatch")
  }
  if (request && request.parallel_tool_calls === false && calls.length > 1) fail("parallel_tool_calls_false")
  for (const c of calls) {
    if (!table.has(c.name)) fail("unknown_tool")
    const r = validateArgs(c.arguments, table.get(c.name))
    if (r) fail(`schema:${r}`)
  }
  return calls
}

export function newBridgeCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}
