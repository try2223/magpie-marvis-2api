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
import { parseStrictBridge } from "./strict-bridge.mjs"
import { wrapBridgedStreamResponse } from "./bridge-stream.mjs"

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
      // system 原样保留 —— 2027-01-01 起上游已放开 system，一级兜底就是要保住它的权重。
      // 需要换官方模板 / 折成 user 时由 buildToolBridgeBody 的 systemMode 统一处理。
      out.push(m)
      continue
    }
    out.push(m)
  }
  return mergeAdjacentUser(out)
}

/** 工具定义 + 调用格式说明（写进最后一条 user 消息） */
export function toolBridgePrompt(tools, request = {}) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return ""
  const lines = [
    "【本地执行器协议】",
    "本会话没有原生函数调用接口。需要执行动作时，在回复里插入一个代码块，语言标记写 exec，里面只放一个 JSON 对象：",
    "```exec",
    '{"name":"动作名","arguments":{参数}}',
    "```",
    "- 一个动作一个代码块，需要多个就写多个块；块内只能是合法 JSON（字符串里的双引号必须转义）。",
    "- 调用工具时整条回复只能包含这些代码块，不要加任何其他文字（否则不会被执行）。",
    "- 工具名必须与下面列出的完全一致（区分大小写），参数必须严格符合该工具的 JSON Schema。",
    "- 不需要执行动作时正常回答即可，不要写这些代码块。",
    "- 严格禁止输出任何 XML/HTML 标签或特殊符号（如 <tool_call>、<parameter>、DSML、<call 1>、function_call 等），只能用上面的代码块。",
    "可用动作（名称 / 说明 / 参数 JSON Schema）：",
  ]
  const tc = request && request.tool_choice
  if (tc === "none") lines.push("- 本轮禁止调用任何工具，只能正常回答。")
  else if (request && request.parallel_tool_calls === false) lines.push("- 本轮最多只能有一个工具调用。")
  for (const d of defs) {
    let schema = "{}"
    try { schema = JSON.stringify(d.parameters ?? {}) } catch { schema = "{}" }
    lines.push(`### ${d.name}\n${d.description}\nparameters: ${schema}`)
  }
  return lines.join("\n")
}

export const BRIDGE_PROMPT_HEADER = "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】\n"

/** 把协议块接进 system 固定前缀（messages[0]）；没有 system 就 unshift 一条 */
function injectSystemPrompt(messages, block) {
  if (!block) return
  const first = messages[0]
  if (first && first.role === "system") {
    if (Array.isArray(first.content)) {
      messages[0] = { ...first, content: [...first.content, { type: "text", text: `\n\n${block}` }] }
    } else {
      const text = textOf(first.content)
      messages[0] = { ...first, content: (text ? `${text}\n\n` : "") + block }
    }
    return
  }
  messages.unshift({ role: "system", content: block })
}

/** user 档（system 折成 user）没有 system 了：协议跟着折好的那条最前面 user 消息走，位置仍固定在开头 */
function injectFirstUserPrompt(messages, block) {
  if (!block) return
  const first = messages[0]
  if (first && first.role === "user") {
    if (Array.isArray(first.content)) {
      messages[0] = { ...first, content: [...first.content, { type: "text", text: `\n\n${block}` }] }
    } else {
      const text = textOf(first.content)
      messages[0] = { ...first, content: (text ? `${text}\n\n` : "") + block }
    }
    return
  }
  messages.unshift({ role: "user", content: block })
}

/** 历史里如果漂进了旧协议（旧版曾注入 user），整段剥掉，避免逐轮累积 */
function stripBridgeBlocks(messages) {
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    if (typeof m.content === "string" && m.content.includes(BRIDGE_PROMPT_HEADER)) {
      m.content = m.content.split(BRIDGE_PROMPT_HEADER)[0].trimEnd()
    } else if (Array.isArray(m.content)) {
      m.content = m.content
        .map((b) => (b && typeof b.text === "string" && b.text.includes(BRIDGE_PROMPT_HEADER)
          ? { ...b, text: b.text.split(BRIDGE_PROMPT_HEADER)[0].trimEnd() }
          : b))
        .filter((b) => !(b && b.type === "text" && b.text === ""))
    }
  }
  return messages
}

/** 合并所有 system / developer 文本（official 档保留调用方原文用） */
function collectSystemText(messages) {
  const parts = []
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    if (m.role === "system" || m.role === "developer") {
      const t = textOf(m.content).trim()
      if (t) parts.push(t)
    }
  }
  return parts.join("\n\n")
}

/**
 * 构造文本桥接请求体：去掉 tools 等字段、摊平工具历史、把工具说明写进 user 消息、强制非流式。
 * system 的处理由 opts.systemMode 决定（三级兜底）：
 *   keep（默认，一级）原样保留客户端 system；official（二级）换成官方模板；user（三级）折成最前面一条 user。
 * 没有工具或没有 messages 时返回 null（不桥接）。
 */
export function buildToolBridgeBody(json, tools, opts = {}) {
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
  // 流式桥接（bridge-stream.mjs）：客户端要 stream:true 就保留，上游会回 SSE 逐帧改写；
  // 不要的仍按非流式走（wrapBridgedResponse 的 JSON 路径）。
  out.stream = json.stream === true
  out.messages = flattenToolHistory(out.messages)

  // system 的三种处理（三级兜底，越往后越激进）：
  //   keep     原样保留客户端的 system（权重最高，2027-01-01 起上游已放开 system）
  //   official 换成官方 Marvis 模板（只留一条；上游只认逐字官方模板时用）
  //   user     折成最前面一条独立 user 消息（连任何 system 都不收时用）
  const o = typeof opts === "string" ? { systemMode: "official", officialSystem: opts } : (opts || {})
  const mode = o.systemMode || "keep"
  const official = typeof o.officialSystem === "string" ? o.officialSystem : ""
  const prompt = toolBridgePrompt(tools, { tool_choice: json.tool_choice, parallel_tool_calls: json.parallel_tool_calls })
  const block = prompt ? BRIDGE_PROMPT_HEADER + prompt : ""

  // 协议写进 system 固定前缀（cache）：位置固定在请求开头，连续轮次逐字节一致；
  // 再也不追加到最后一条 user（那条每轮都变，DeepSeek 前缀缓存从这里往后全废）
  stripBridgeBlocks(out.messages)
  if (mode === "official" && official.trim()) {
    // 官方模板只要逐字在 system 开头就行（3,535 字前缀），后面可以跟调用方原文
    const clientText = collectSystemText(out.messages)
    const content = clientText ? `${official}\n\n${clientText}` : official
    out.messages = [{ role: "system", content }, ...stripSystemMessages(out.messages)]
    injectSystemPrompt(out.messages, block)
  } else if (mode === "user") {
    out.messages = foldSystemIntoUser(out.messages, typeof o.deepenPrefix === "string" ? o.deepenPrefix : "")
    injectFirstUserPrompt(out.messages, block)
  } else {
    injectSystemPrompt(out.messages, block)
  }
  return out
}

/** 摘掉所有 system / developer 消息（其余保持顺序） */
function stripSystemMessages(messages) {
  return messages.filter((m) => !(m && typeof m === "object" && (m.role === "system" || m.role === "developer")))
}

/** 把所有 system / developer 合并成最前面一条独立 user 消息 */
function foldSystemIntoUser(messages, prefix) {
  const parts = []
  const rest = []
  for (const m of messages) {
    if (m && typeof m === "object" && (m.role === "system" || m.role === "developer")) {
      const t = textOf(m.content).trim()
      if (t) parts.push(t)
      continue
    }
    rest.push(m)
  }
  if (!parts.length) return messages
  return [{ role: "user", content: prefix + parts.join("\n\n") }, ...rest]
}


/**
 * 模型有时会把提示词里的协议/工具定义复述出来（尤其它自己调用失败之后）。
 * 这类复述绝不能当正文显示给用户 —— 检出就直接丢掉。
 */
export function looksLikeProtocolEcho(text) {
  const t = String(text || "")
  if (!t) return false
  const markers = [
    "【本地执行器协议】",
    "本会话没有原生函数调用接口",
    "可用动作（名称",
    "parameters: {",
    "A concise 5-10 word summary",
    "Execute a command in an isolated Linux process",
  ]
  let hits = 0
  for (const m of markers) if (t.includes(m)) hits += 1
  if (hits >= 2) return true
  // 出现 3 个以上 "### 工具名" 也算复述
  const heads = (t.match(/^### [a-z_]+$/gim) || []).length
  return heads >= 3
}

/**
 * 严格解析（fail-closed，issue #56）：只有整条正文都是一个或多个完整 exec 代码块、
 * 工具名精确命中本轮工具表、参数通过 JSON Schema 基础校验时才产出调用；
 * 其余情况（协议复述 / 裸 JSON / 混合正文 / 未闭合 / 未知工具 / 歧义）一律当普通文本。
 */
export function parseBridgedToolCalls(text, tools = [], request = {}) {
  const r = parseStrictBridge(text, tools, request)
  return { calls: r.calls, rest: r.rest, echo: r.echo, rejected: r.rejected }
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** 把 choices[].message.content 里的 <tool_call> 块变成标准 tool_calls（就地改） */


export function applyBridgeCalls(json, tools = [], request = {}) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return { count: 0, rejected: null }
  let count = 0
  let rejected = null
  for (const choice of json.choices) {
    const msg = choice && choice.message
    if (!msg || typeof msg !== "object") continue
    // 我们发的是文本桥接请求（已去掉 tools）：上游不该返回原生 tool_calls / function_call
    if ((Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) || msg.function_call) {
      rejected = "unexpected_native_tool_calls"
      continue
    }
    if (typeof msg.content !== "string") continue
    const r = parseBridgedToolCalls(msg.content, tools, request)
    if (r.rejected) rejected = r.rejected
    if (!r.calls.length) {
      if (r.echo || looksLikeProtocolEcho(msg.content)) {
        msg.content = "（上一步的调用格式有误，已丢弃模型复述的协议文本；请重试）"
      }
      try {
        console.error("[marvis] bridge " + JSON.stringify({
          protocol_mode: "bridge",
          protocol_validation: r.rejected ? "fail" : "none",
          validated_tool_calls: 0,
          rejected: r.rejected || null,
          echo: Boolean(r.echo),
          tool_execution_status: "unknown",
        }))
      } catch { /* 无 console */ }
      continue
    }
    msg.tool_calls = r.calls.map((c) => ({
      id: newCallId(),
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
    }))
    msg.content = r.rest || null
    choice.finish_reason = "tool_calls"
    count += r.calls.length
    try {
      console.error("[marvis] bridge " + JSON.stringify({
        protocol_mode: "bridge",
        protocol_validation: "pass",
        validated_tool_calls: r.calls.length,
        tool_execution_status: "unknown",
      }))
    } catch { /* 无 console */ }
  }
  return { count, rejected }
}

/** 桥接校验失败：明确的 422（不是 200 文本，免得客户端当作任务完成） */
export function bridgeInvalidResponse(reason, wantsStream = false) {
  const message = `工具调用校验失败（${reason}），未交付任何 tool_calls；请重试`
  try { console.error("[marvis] bridge " + JSON.stringify({ protocol_mode: "bridge", protocol_validation: "fail", rejected: reason, tool_execution_status: "unknown" })) } catch { /* 无 console */ }
  return new Response(JSON.stringify({ error: { type: "invalid_tool_call", code: "tool_bridge_invalid", message } }), {
    status: 422,
    headers: { "content-type": "application/json; charset=utf-8", "x-marvis-bridge-validation": "failed" },
  })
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
export async function wrapBridgedResponse(upstreamRes, wantsStream, fallbackModel, tools = [], request = {}) {
  // 上游回 SSE（流式桥接）：走增量改写器（bridge-stream.mjs）
  const ct = upstreamRes.headers.get("content-type") || ""
  if (/text\/event-stream/i.test(ct)) {
    return wrapBridgedStreamResponse(upstreamRes, fallbackModel, tools, request)
  }
  let json = null
  try { json = await upstreamRes.clone().json() } catch { return upstreamRes }
  if (!json || typeof json !== "object" || Array.isArray(json)) return upstreamRes
  const outcome = applyBridgeCalls(json, tools, request)
  if (outcome.rejected) return bridgeInvalidResponse(outcome.rejected, wantsStream)
  if (!wantsStream) {
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  }
  return jsonToSseResponse(json, fallbackModel)
}
