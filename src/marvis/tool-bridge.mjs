// tool-bridge.mjs —— 上游对部分账号「只要带 tools 就 403 4100406」（2027-01-01 起，
// 连唯一一个 invoke_mcp_tool 也被拒，见 issue #45）。
//
// 文本桥接（403 兜底）：去掉 tools 重发一次——
//   1. 工具定义（名字 / 说明 / 参数 schema）与调用格式写进最后一条 user 消息；
//   2. 历史里的 assistant.tool_calls / role:"tool" 摊平成纯文本（无 tools 的请求不能带这些结构）；
//   3. 上游强制 stream:false，拿到完整正文后解析 <tool_call>{...}</tool_call>；
//   4. 还原成标准 OpenAI tool_calls：非流式回 JSON，客户端要流式就按 SSE 合成。

import { randomUUID } from "node:crypto"
import { unpackToolCall } from "./tool-pack.mjs"

const TOOL_CALL_BLOCK = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi

/** 统一取工具定义（兼容 { type, function } 与 Anthropic 扁平 { name, input_schema }） */
function toolDef(tool) {
  if (!tool || typeof tool !== "object") return null
  const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
  if (typeof fn.name !== "string" || !fn.name.trim()) return null
  return {
    name: fn.name.trim(),
    description: typeof fn.description === "string" ? fn.description.trim() : "",
    parameters: fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} },
  }
}

/** content 可能是 string / [{type:"text",text}] / {text} —— 统一取成字符串 */
function textOf(c) {
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === "string" ? b.text : typeof b === "string" ? b : "")).filter(Boolean).join("\n")
  if (c && typeof c.text === "string") return c.text
  return ""
}

/** 合并两条 user 消息的 content（有图片数组就保留数组形态） */
function joinContent(a, b) {
  if (!Array.isArray(a) && !Array.isArray(b)) {
    return [textOf(a), textOf(b)].filter(Boolean).join("\n\n")
  }
  const parts = []
  for (const c of [a, b]) {
    if (Array.isArray(c)) {
      if (parts.length && c.length) parts.push({ type: "text", text: "\n\n" })
      parts.push(...c)
    } else if (typeof c === "string" && c) {
      parts.push({ type: "text", text: c })
    } else if (c && typeof c === "object") {
      parts.push(c)
    }
  }
  return parts
}

/** 连续的同角色 user 消息合并成一条（去掉 tools 后有些后端对连续 user 更挑） */
function mergeAdjacentUser(messages) {
  const out = []
  for (const m of messages) {
    const prev = out[out.length - 1]
    if (prev && prev.role === "user" && m.role === "user") {
      out[out.length - 1] = { ...prev, content: joinContent(prev.content, m.content) }
    } else {
      out.push(m)
    }
  }
  return out
}

/**
 * 把历史里的工具调用 / 工具结果摊平成纯文本：
 *   assistant.tool_calls → 正文里追加 <tool_call>{"name","arguments"}</tool_call>
 *   role:"tool"          → role:"user" + 【工具结果 工具名】正文
 */
function flattenToolHistory(messages) {
  const callNames = new Map()
  const out = []
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const m = { ...raw }
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const blocks = []
      for (const tc of m.tool_calls) {
        // 0.5.15 把历史里的 tool_call 改成了 invoke_mcp_tool 别名，这里先还原成原工具名
        const restored = unpackToolCall(tc)
        const fn = restored && typeof restored === "object"
          ? (restored.function && typeof restored.function === "object" ? restored.function : restored)
          : null
        const name = typeof fn?.name === "string" ? fn.name.trim() : ""
        if (!name) continue
        let args = fn.arguments
        if (typeof args === "string") {
          try { args = JSON.parse(args) } catch { args = {} }
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) args = {}
        if (tc && tc.id) callNames.set(tc.id, name)
        blocks.push(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`)
      }
      const text = textOf(m.content)
      m.content = [text, blocks.join("\n")].filter(Boolean).join("\n") || null
      delete m.tool_calls
      delete m.function_call
      out.push(m)
      continue
    }
    if (m.role === "tool" || m.role === "function") {
      const name = callNames.get(m.tool_call_id) || (typeof m.name === "string" ? m.name : "")
      const text = textOf(m.content)
      out.push({ role: "user", content: `【工具结果${name ? ` ${name}` : ""}】\n${text}` })
      continue
    }
    if (m.role === "system" || m.role === "developer") {
      // 正常已被 foldSystemToUser 折掉；万一残留，按 user 发（上游拒绝非空 system）
      out.push({ role: "user", content: textOf(m.content) })
      continue
    }
    out.push(m)
  }
  return mergeAdjacentUser(out)
}

/** 工具定义 + 调用格式说明（写进最后一条 user 消息） */
export function toolBridgePrompt(tools) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return ""
  const lines = [
    "【工具调用协议】",
    "本次对话没有原生工具接口。需要调用工具时，请在回复正文里输出 <tool_call> 块；系统会执行它，并把结果放到下一条用户消息里返回给你。",
    "可用工具（名称 / 说明 / 参数 JSON Schema）：",
  ]
  for (const d of defs) {
    let schema = "{}"
    try { schema = JSON.stringify(d.parameters ?? {}) } catch { schema = "{}" }
    lines.push(`### ${d.name}\n${d.description}\nparameters: ${schema}`)
  }
  lines.push(
    "调用格式（每个工具调用一个块，需要多个就连续输出多个）：",
    '<tool_call>{"name": "工具名", "arguments": {参数对象}}</tool_call>',
    "要求：name 必须是上面列出的工具名；arguments 必须是符合对应 parameters 的 JSON 对象；不需要调用工具时直接正常回答，不要输出 <tool_call>；不要自己编造工具结果。",
  )
  return lines.join("\n")
}

/** 把工具说明追加到最后一条 user 消息；没有 user 消息就补一条 */
function injectPrompt(messages, prompt) {
  if (!prompt) return
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== "user") continue
    if (Array.isArray(m.content)) {
      messages[i] = { ...m, content: [...m.content, { type: "text", text: `\n\n${prompt}` }] }
    } else {
      const text = textOf(m.content)
      messages[i] = { ...m, content: (text ? `${text}\n\n` : "") + prompt }
    }
    return
  }
  messages.push({ role: "user", content: prompt })
}

/**
 * 构造文本桥接请求体：去掉 tools 等字段、摊平工具历史、把工具说明写进 user 消息、强制非流式。
 * 实测上游现在连无 system 的请求也会 403，所以传入 officialSystem 时把它（官方 Marvis 模板）放在 system 里。
 * 没有工具或没有 messages 时返回 null（不桥接）。
 */
export function buildToolBridgeBody(json, tools, officialSystem = "") {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!json || typeof json !== "object" || !defs.length) return null
  if (!Array.isArray(json.messages) || json.messages.length === 0) return null
  let out = null
  try { out = JSON.parse(JSON.stringify(json)) } catch { return null }
  delete out.tools
  delete out.tool_choice
  delete out.parallel_tool_calls
  delete out.functions
  delete out.function_call
  delete out.stream_options
  out.stream = false
  out.messages = flattenToolHistory(out.messages)
  injectPrompt(out.messages, toolBridgePrompt(tools))
  if (typeof officialSystem === "string" && officialSystem.trim()) {
    out.messages = [{ role: "system", content: officialSystem }, ...out.messages]
  }
  return out
}

function parseCallPayload(inner) {
  let s = String(inner).trim()
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  let obj = null
  try { obj = JSON.parse(s) } catch { return null }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null
  const fn = obj.function && typeof obj.function === "object" ? obj.function : obj
  const name = fn.name ?? obj.tool_name ?? obj.tool
  if (typeof name !== "string" || !name.trim()) return null
  let args = fn.arguments ?? fn.parameters ?? fn.input ?? obj.arguments ?? obj.input ?? {}
  if (typeof args === "string") {
    try { args = JSON.parse(args) } catch { args = {} }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {}
  return { name: name.trim(), arguments: args }
}

/** 从模型正文里解析 <tool_call> 块；返回 { calls, rest }，rest 是去掉这些块后的正文 */
export function parseBridgedToolCalls(text) {
  const src = typeof text === "string" ? text : ""
  if (!src) return { calls: [], rest: src }
  const calls = []
  const rest = src.replace(TOOL_CALL_BLOCK, (whole, inner) => {
    const call = parseCallPayload(inner)
    if (!call) return whole
    calls.push(call)
    return ""
  })
  if (!calls.length) return { calls, rest: src }
  return { calls, rest: rest.replace(/\n{3,}/g, "\n\n").trim() }
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** 把 choices[].message.content 里的 <tool_call> 块变成标准 tool_calls（就地改） */
export function applyBridgeCalls(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return 0
  let count = 0
  for (const choice of json.choices) {
    const msg = choice && choice.message
    if (!msg || typeof msg !== "object" || typeof msg.content !== "string") continue
    const { calls, rest } = parseBridgedToolCalls(msg.content)
    if (!calls.length) continue
    msg.tool_calls = calls.map((c) => ({
      id: newCallId(),
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
    }))
    msg.content = rest ? rest : null
    choice.finish_reason = "tool_calls"
    count += calls.length
  }
  return count
}

/** 把非流式 chat.completion JSON 合成为 OpenAI SSE 流（客户端要流式时用） */
export function jsonToSseResponse(json, fallbackModel) {
  const id = json.id || `chatcmpl-${randomUUID().slice(0, 8)}`
  const created = typeof json.created === "number" ? json.created : Math.floor(Date.now() / 1000)
  const model = json.model || fallbackModel || ""
  const lines = []
  const emit = (delta, finish = null) => {
    lines.push(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`)
  }
  const choice = (Array.isArray(json.choices) && json.choices[0]) || {}
  const msg = (choice && choice.message) || {}
  emit({ role: "assistant" })
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : ""
  if (reasoning) emit({ reasoning_content: reasoning })
  if (typeof msg.content === "string" && msg.content) emit({ content: msg.content })
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    emit({
      tool_calls: msg.tool_calls.map((tc, index) => ({
        index,
        id: tc.id || newCallId(),
        type: tc.type || "function",
        function: tc.function ?? { name: "", arguments: "{}" },
      })),
    })
  }
  emit({}, choice.finish_reason || "stop")
  lines.push("data: [DONE]\n\n")
  return new Response(lines.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

/**
 * 处理文本桥接请求的上游响应：解析 <tool_call> 块并还原成 tool_calls。
 * 客户端要流式就合成 SSE，否则回 JSON。上游不是 JSON 就原样返回。
 */
export async function wrapBridgedResponse(upstreamRes, wantsStream, fallbackModel) {
  let json = null
  try { json = await upstreamRes.clone().json() } catch { return upstreamRes }
  if (!json || typeof json !== "object" || Array.isArray(json)) return upstreamRes
  applyBridgeCalls(json)
  if (!wantsStream) {
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  }
  return jsonToSseResponse(json, fallbackModel)
}
