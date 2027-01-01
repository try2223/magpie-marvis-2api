// protocol-contract.mjs —— 协议能力声明 + 请求预检 + tool 历史生命周期校验（issue #56）
//
// 原则：适配器明确声明自己支持什么；不确定的一律当不支持，在发往上游之前返回 400。

/** 本适配器已经确认支持的能力（保守声明；改了行为要一起改这里） */
export const CAPABILITIES = Object.freeze({
  chatCompletions: true,
  toolBridge: true, // 工具走文本桥接（去掉 tools，工具定义写进 system 前缀）
  nativeTools: false, // 上游当前拒收非空 tools
  toolHistory: true, // 历史的 tool_calls / role:tool 会被摊平成文本
  systemRole: true,
  developerRole: true,
  parallelTools: true,
  responsesApi: true, // /v1/responses 透传（system 兜底等按原逻辑）
})

const ALLOWED_ROLES = new Set(["system", "developer", "user", "assistant", "tool"])

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function unsupported(code, message) {
  return { ok: false, code, message }
}

/**
 * 请求预检（发往上游之前调用）。返回 { ok: true } 或 { ok: false, code, message }。
 * 只拦「明确不支持 / 结构明显不对」的，不猜。
 */
export function validateRequest(json) {
  if (!isObj(json)) return { ok: true }

  // ---- Responses API（input 形状）：工具协议未实现 → 明确说不支持 ----
  if (json.input !== undefined) {
    if (Array.isArray(json.tools) && json.tools.length > 0) {
      return unsupported("protocol_unsupported", "Responses API 的 tools 不支持（请用 /v1/chat/completions）")
    }
    return { ok: true }
  }

  // ---- 已废弃的旧字段 ----
  if (json.functions !== undefined || json.function_call !== undefined) {
    return unsupported("protocol_unsupported", "不支持已废弃的 functions / function_call 字段")
  }

  // ---- tools ----
  if (json.tools !== undefined && json.tools !== null) {
    if (!Array.isArray(json.tools)) return unsupported("protocol_unsupported", "tools 必须是数组")
    for (const t of json.tools) {
      if (!isObj(t)) return unsupported("protocol_unsupported", "tools 里有非对象条目")
      if (t.type === "function") {
        if (!isObj(t.function) || typeof t.function.name !== "string" || !t.function.name.trim()) {
          return unsupported("protocol_unsupported", "function 工具缺少 function.name")
        }
        continue
      }
      // Anthropic 形状（无 type，直接 name + input_schema）
      if (t.type === undefined && typeof t.name === "string" && t.name.trim() && (t.input_schema !== undefined || t.parameters !== undefined)) {
        continue
      }
      return unsupported("protocol_unsupported", `不支持的 tool 类型：${String(t.type ?? "(无 type)")}`)
    }
  }

  // ---- tool_choice 形状 ----
  if (json.tool_choice !== undefined && json.tool_choice !== null) {
    const tc = json.tool_choice
    const okString = tc === "auto" || tc === "none" || tc === "required"
    const okObj = isObj(tc) && (
      (tc.type === "function" && isObj(tc.function) && typeof tc.function.name === "string" && tc.function.name.trim())
      || (typeof tc.type === "string" && ["auto", "any", "none"].includes(tc.type))
    )
    if (!okString && !okObj) return unsupported("protocol_unsupported", "tool_choice 形状不支持")
  }

  // ---- n / parallel_tool_calls 类型 ----
  if (json.n !== undefined && json.n !== 1) return unsupported("protocol_unsupported", "不支持 n≠1（多候选回复）")
  if (json.parallel_tool_calls !== undefined && typeof json.parallel_tool_calls !== "boolean") {
    return unsupported("protocol_unsupported", "parallel_tool_calls 必须是布尔")
  }

  // ---- messages ----
  if (json.messages !== undefined) {
    if (!Array.isArray(json.messages)) return unsupported("protocol_unsupported", "messages 必须是数组")
    for (const m of json.messages) {
      if (!isObj(m) || typeof m.role !== "string") return unsupported("protocol_unsupported", "messages 里有缺少 role 的条目")
      if (!ALLOWED_ROLES.has(m.role)) return unsupported("protocol_unsupported", `不支持的消息角色：${m.role}`)
    }
  }
  return { ok: true }
}

/**
 * tool 调用生命周期校验（多轮历史的完整性）。
 * 允许并行结果乱序返回；禁止重复/未知的 tool_call_id、未完成就继续下一轮、结尾缺结果。
 * 返回 { ok: true } 或 { ok: false, code: "invalid_tool_history", message }。
 */
export function validateToolHistory(messages) {
  if (!Array.isArray(messages)) return { ok: true }
  const pending = new Set()
  for (const msg of messages) {
    if (!isObj(msg)) continue
    if (msg.role === "tool") {
      if (!pending.delete(msg.tool_call_id)) {
        return { ok: false, code: "invalid_tool_history", message: `未知或重复的 tool 结果 id：${String(msg.tool_call_id)}` }
      }
      continue
    }
    if (pending.size) {
      return { ok: false, code: "invalid_tool_history", message: "assistant 的 tool_calls 还没收齐结果就出现了后续消息" }
    }
    if (msg.role === "assistant" && msg.tool_calls !== undefined) {
      if (!Array.isArray(msg.tool_calls)) return { ok: false, code: "invalid_tool_history", message: "tool_calls 不是数组" }
      // 判重只在「同一轮」（同一条 assistant 消息）内做：id 跨轮复用是合法的
      // （例：网关注入的 call_text_1 每轮从 1 重新编号，见 issue #63）
      const roundSeen = new Set()
      for (const call of msg.tool_calls) {
        const id = call && typeof call === "object" ? call.id : undefined
        if (typeof id !== "string" || !id) return { ok: false, code: "invalid_tool_history", message: "tool_call 缺少有效 id" }
        if (roundSeen.has(id)) return { ok: false, code: "invalid_tool_history", message: `同一轮内 tool_call id 重复：${id}` }
        roundSeen.add(id)
        pending.add(id)
      }
    }
  }
  if (pending.size) return { ok: false, code: "invalid_tool_history", message: "历史里有 tool_calls 没有对应的结果" }
  return { ok: true }
}
