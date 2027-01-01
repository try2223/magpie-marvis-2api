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

/* ---------- JSON Schema 校验（常用关键字；$ref / 未知行为按不支持拒绝） ---------- */

function typeOk(value, type) {
  if (type === "null") return value === null
  if (type === "array") return Array.isArray(value)
  if (type === "object") return isObj(value)
  if (type === "string") return typeof value === "string"
  if (type === "boolean") return typeof value === "boolean"
  if (type === "integer") return typeof value === "number" && Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  return false
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]))
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a), kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
  }
  return false
}

/** 返回 null 表示通过，否则返回原因字符串 */
export function validateArgs(value, schema, path = "$") {
  if (schema === true) return null
  if (schema === false) return `${path}:false`
  if (!isObj(schema)) return null
  if (typeof schema.$ref === "string" || typeof schema.$dynamicRef === "string") return "unsupported_schema_ref"

  if (schema.const !== undefined && !deepEqual(value, schema.const)) return `${path}:const`
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) return `${path}:enum`

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((t) => typeOk(value, t))) return `${path}:type`
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${path}:minLength`
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${path}:maxLength`
    if (typeof schema.pattern === "string") {
      let re
      try { re = new RegExp(schema.pattern, "u") } catch { return "unsupported_schema_pattern" }
      if (!re.test(value)) return `${path}:pattern`
    }
  }

  if (typeof value === "number") {
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const q = value / schema.multipleOf
      if (Math.abs(q - Math.round(q)) > 1e-9) return `${path}:multipleOf`
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path}:minimum`
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path}:maximum`
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return `${path}:exclusiveMinimum`
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return `${path}:exclusiveMaximum`
  }

  if (isObj(value)) {
    const keys = Object.keys(value)
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) return `${path}:minProperties`
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) return `${path}:maxProperties`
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
      } else if (isObj(schema.additionalProperties)) {
        const r = validateArgs(v, schema.additionalProperties, `${path}.${k}`)
        if (r) return r
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path}:minItems`
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path}:maxItems`
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) if (deepEqual(value[i], value[j])) return `${path}:uniqueItems`
      }
    }
    if (isObj(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const r = validateArgs(value[i], schema.items, `${path}[${i}]`)
        if (r) return r
      }
    } else if (Array.isArray(schema.items)) {
      for (let i = 0; i < Math.min(value.length, schema.items.length); i += 1) {
        const r = validateArgs(value[i], schema.items[i], `${path}[${i}]`)
        if (r) return r
      }
    }
  }

  if (Array.isArray(schema.allOf)) for (const sub of schema.allOf) { const r = validateArgs(value, sub, path); if (r) return r }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => validateArgs(value, sub, path) === null)) return `${path}:anyOf`
  }
  if (Array.isArray(schema.oneOf)) {
    const ok = schema.oneOf.filter((sub) => validateArgs(value, sub, path) === null).length
    if (ok !== 1) return `${path}:oneOf`
  }
  if (schema.not !== undefined && validateArgs(value, schema.not, path) === null) return `${path}:not`
  return null
}

/* ---------- 严格 JSON 解析（重复键直接拒，不做补齐） ---------- */

/** 与 JSON.parse 同语义，但同一对象里出现重复键 → 抛 duplicate_json_key */
export function parseJsonStrict(text) {
  let i = 0
  const n = text.length
  const bad = (r) => { throw new BridgeValidationError(r) }
  const skipWs = () => { while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i += 1 }
  function str() {
    if (text[i] !== '"') bad("invalid_json")
    i += 1
    while (i < n) {
      const c = text[i]
      if (c === "\\") { i += 2; continue }
      if (c === '"') { i += 1; return }
      i += 1
    }
    bad("invalid_json")
  }
  function value(depth) {
    if (depth > 64) bad("json_too_deep")
    skipWs()
    const c = text[i]
    if (c === '"') return str()
    if (c === "{") {
      i += 1
      skipWs()
      if (text[i] === "}") { i += 1; return }
      const seen = new Set()
      for (;;) {
        skipWs()
        const ks = i
        str()
        let key
        try { key = JSON.parse(text.slice(ks, i)) } catch { bad("invalid_json") }
        if (seen.has(key)) bad("duplicate_json_key")
        seen.add(key)
        skipWs()
        if (text[i] !== ":") bad("invalid_json")
        i += 1
        value(depth + 1)
        skipWs()
        const d = text[i]
        i += 1
        if (d === "}") return
        if (d !== ",") bad("invalid_json")
      }
    }
    if (c === "[") {
      i += 1
      skipWs()
      if (text[i] === "]") { i += 1; return }
      for (;;) {
        value(depth + 1)
        skipWs()
        const d = text[i]
        i += 1
        if (d === "]") return
        if (d !== ",") bad("invalid_json")
      }
    }
    const m = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(i))
    if (!m) bad("invalid_json")
    i += m[0].length
  }
  value(0)
  skipWs()
  if (i !== n) bad("invalid_json")
  let parsed
  try { parsed = JSON.parse(text) } catch { bad("invalid_json") }
  return parsed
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
  if (!src.trim()) return withEmpty(src, tools, request)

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

  const allowPreamble = Boolean(request && request.allow_preamble === true)
  const fenceIdx = src.search(/```[ \t]*exec\b/i)
  const trimmed = src.trim()
  const startsOk = trimmed.startsWith("```exec")

  // 没有出现 exec 围栏：要么是普通文本（200），要么只差 tool_choice=required 之类的约束
  if (fenceIdx === -1) return withEmpty(src, tools, request)

  let remaining
  let preamble = ""
  if (!startsOk) {
    if (!allowPreamble) return { calls: [], rest: src, echo: false, rejected: "mixed_content_with_call" }
    // 允许「说明文字 + 代码块」：正文剥出来，代码块照样严格校验
    preamble = trimmed.slice(0, fenceIdx).trim()
    remaining = trimmed.slice(fenceIdx)
  } else {
    remaining = trimmed
  }

  const calls = []
  const restParts = preamble ? [preamble] : []
  try {
    while (remaining) {
      const at = remaining.search(/```[ \t]*exec\b/i)
      if (at > 0) {
        if (!allowPreamble) return { calls: [], rest: src, echo: false, rejected: "mixed_content_with_call" }
        restParts.push(remaining.slice(0, at).trim())
        remaining = remaining.slice(at)
      } else if (at === -1) {
        // 尾部正文：同样只有在 allowPreamble 时才容忍
        if (!allowPreamble) fail("mixed_content_with_call")
        restParts.push(remaining.trim())
        break
      }
      const m = EXEC_FRAME.exec(remaining)
      if (!m) fail("ambiguous_or_incomplete_frame")
      const payload = parseJsonStrict(m[1])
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
    // fail-closed：整批丢弃
    if (err instanceof BridgeValidationError) return { calls: [], rest: src, echo: false, rejected: err.reason }
    return { calls: [], rest: src, echo: false, rejected: "internal" }
  }
  const rest = restParts.filter(Boolean).join("\n\n").trim()
  return { calls, rest, echo: false }
}

/** 没有候选调用时也要走约束检查（tool_choice=required / 指定函数必须至少调一次） */
function withEmpty(src, tools, request) {
  try {
    validateBatch([], tools, request)
    return { calls: [], rest: src, echo: false }
  } catch (err) {
    if (err instanceof BridgeValidationError) return { calls: [], rest: src, echo: false, rejected: err.reason }
    return { calls: [], rest: src, echo: false, rejected: "internal" }
  }
}

/** 批次校验：工具名精确命中 + 参数 schema + tool_choice / parallel_tool_calls */
export function validateBatch(calls, tools = [], request = {}) {
  const tc = request && request.tool_choice
  if (tc === "none" && calls.length) fail("tool_choice_none")
  let forced = null
  if (tc && typeof tc === "object") {
    const fn = tc.function && typeof tc.function === "object" ? tc.function : tc
    if (typeof fn.name === "string" && fn.name.trim()) forced = fn.name.trim()
  } else if (typeof tc === "string" && tc !== "auto" && tc !== "none" && tc !== "required") {
    forced = tc
  }
  if ((tc === "required" || forced) && !calls.length) fail("tool_choice_required")
  if (forced) {
    for (const c of calls) if (c.name !== forced) fail("tool_choice_mismatch")
  }
  if (request && request.parallel_tool_calls === false && calls.length > 1) fail("parallel_tool_calls_false")
  if (!calls.length) return calls
  const table = buildToolTable(tools)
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
