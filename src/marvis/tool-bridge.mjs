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
import { wrapBridgedStreamResponse } from "./bridge-stream.mjs"

// 兼容模型自己跑偏的写法：<toolcall> / <tool_call> / 带 DeepSeek 特殊符的 <｜tool_call｜>
const TOOL_CALL_BLOCK = /<[｜|\s]*tool[_-]?call[｜|\s]*>\s*([\s\S]*?)\s*<[／/｜|\s]*tool[_-]?call[｜|\s]*>/gi
// DeepSeek 原生 DSML 工具调用：<｜｜DSML｜｜invoke name="x"> … <｜｜DSML｜｜parameter name="p">v</…>
const DSML_TOKEN = /<[｜|]*\s*DSML\s*[｜|]*[^>]*>/gi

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
export function toolBridgePrompt(tools) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return ""
  const lines = [
    "【本地执行器协议】",
    "本会话没有原生函数调用接口。需要执行动作时，在回复里插入一个代码块，语言标记写 exec，里面只放一个 JSON 对象：",
    "```exec",
    '{"name":"动作名","arguments":{参数}}',
    "```",
    "- 一个动作一个代码块，需要多个就写多个块；块内只能是合法 JSON（字符串里的双引号必须转义）。",
    "- 不需要执行动作时正常回答即可，不要写这些代码块。",
    "- 严格禁止输出任何 XML/HTML 标签或特殊符号（如 <tool_call>、<parameter>、DSML、<call 1>、function_call 等），只能用上面的代码块。",
    "可用动作（名称 / 说明 / 参数 JSON Schema）：",
  ]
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
  const prompt = toolBridgePrompt(tools)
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


/** 把模型写的名字归一到请求里的真实工具名；对不上就按参数名反推 */
function normalizeToolName(rawName, args, tools) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return rawName || ""
  const raw = String(rawName || "").trim()
  if (raw) {
    const hit = defs.find((d) => normKey(d.name) === normKey(raw))
    if (hit) return hit.name
    const loose = defs.find((d) => {
      const a = normKey(d.name)
      const b = normKey(raw)
      return a && b && (a.includes(b) || b.includes(a))
    })
    if (loose) return loose.name
    // 给了名字但对不上任何工具：单工具时就用它，多工具时保留原名（绝不按参数猜成别的工具）
    return defs.length === 1 ? defs[0].name : raw
  }
  const byKeys = guessToolByKeys(args || {}, tools)
  if (byKeys) return byKeys
  if (defs.length === 1) return defs[0].name
  return raw
}

/** 归一化键名（去下划线/大小写）：tooltitle ≈ tool_title，shellexecute ≈ shell_execute */
const normKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "")

/** 按参数名反推工具名（模型把调用拍平成 {tooltitle, command} 这类形状时用） */
function guessToolByKeys(obj, tools) {
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  if (!defs.length) return null
  const keys = Object.keys(obj || {}).filter((k) => normKey(k) !== "tooltitle").map(normKey)
  let best = null
  let bestScore = 0
  let tied = false
  for (const d of defs) {
    const props = Object.keys((d.parameters && d.parameters.properties) || {}).map(normKey)
    const score = keys.filter((k) => props.includes(k)).length
    if (score > bestScore) {
      bestScore = score
      best = d.name
      tied = false
    } else if (score > 0 && score === bestScore) {
      tied = true
    }
  }
  if (bestScore > 0) return tied ? null : best
  if (defs.length === 1) return defs[0].name
  const byNameMatches = defs.filter((d) => {
    const n = normKey(d.name)
    return keys.some((k) => (k && n && (k.includes(n) || n.includes(k))))
  })
  return byNameMatches.length === 1 ? byNameMatches[0].name : null
}

function parseCallPayload(inner, tools = []) {
  let s = String(inner).trim()
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  let obj = null
  try { obj = JSON.parse(s) } catch { return null }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null
  const fn = obj.function && typeof obj.function === "object" ? obj.function : obj
  const name = fn.name ?? obj.tool_name ?? obj.tool ?? obj.name
  if (typeof name !== "string" || !name.trim()) {
    // 拍平形态：{tooltitle, command,} —— 从参数名反推是哪个工具
    const guessed = guessToolByKeys(obj, tools)
    if (!guessed) return null
    const args = { ...obj }
    delete args.tooltitle
    delete args.tool_title
    return { name: guessed, arguments: args }
  }
  let args = fn.arguments ?? fn.parameters ?? fn.input ?? obj.arguments ?? obj.input ?? {}
  if (typeof args === "string") {
    try { args = JSON.parse(args) } catch { args = {} }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {}
  return { name: normalizeToolName(name.trim(), args, tools), arguments: args }
}

/** 从模型正文里解析 <tool_call> 块；返回 { calls, rest }，rest 是去掉这些块后的正文 */

/** 从文本里截出第一个完整的 JSON 对象（大括号配平，跳过字符串内的括号） */
function extractFirstJsonObject(text) {
  const src = String(text || "")
  const start = src.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < src.length; i += 1) {
    const c = src[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (c === "\\") { esc = true; continue }
      if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; continue }
    if (c === "{") depth += 1
    else if (c === "}") {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return null
}


/**
 * 解析 DeepSeek 原生 DSML 工具调用（模型不按我们约定输出时的兜底）。
 * 形如：invoke name="shell_execute" + parameter name="command"…>值</parameter>
 */
function parseDsmlCalls(text, tools = []) {
  const src = String(text || "")
  const calls = []
  const invokeRe = /<invoke\s+name\s*=\s*"([^"]+)"/gi
  const starts = []
  let m
  while ((m = invokeRe.exec(src)) !== null) starts.push({ name: m[1], at: m.index })
  for (let i = 0; i < starts.length; i += 1) {
    const segEnd = i + 1 < starts.length ? starts[i + 1].at : src.length
    const seg = src.slice(starts[i].at, segEnd)
    // 按 parameter 起点切片：值 = 到下一个 parameter 之前（不依赖闭合标签，模型常写错）
    const pRe = /<parameter\s+name\s*=\s*"([^"]+)"[^>]*>/gi
    const marks = []
    let pm
    while ((pm = pRe.exec(seg)) !== null) marks.push({ key: pm[1].trim(), start: pm.index, end: pRe.lastIndex })
    const args = {}
    for (let k = 0; k < marks.length; k += 1) {
      let val = seg.slice(marks[k].end, k + 1 < marks.length ? marks[k + 1].start : seg.length)
      val = val.replace(/<\/?\s*parameter\s*>/gi, "").replace(/<\/?\s*invoke\s*>/gi, "").replace(/<\/?\s*calls?\s*>/gi, "").trim()
      val = val.replace(/^<parameter[^>]*>/i, "").trim()
      const inner = extractFirstJsonObject(val)
      if (inner) {
        try {
          const obj = JSON.parse(inner)
          if (obj && typeof obj === "object" && !Array.isArray(obj)) { Object.assign(args, obj); continue }
        } catch { /* 不是 JSON 就当普通值 */ }
      }
      if (val) args[marks[k].key] = val
    }
    let name = starts[i].name.trim()
    if (!name) continue
    name = normalizeToolName(name, args, tools)
    if (!Object.keys(args).length) continue
    calls.push({ name, arguments: args })
  }
  return calls
}


/** 解析裸 <parameter name="X">值 块（模型连 invoke 外壳都省了、闭合标签还写错时用） */
function parseFlattenedParams(text, tools = []) {
  const src = String(text || "")
  const re = /<parameter\s+name\s*=\s*"([^"]+)"[^>]*>/gi
  const marks = []
  let m
  while ((m = re.exec(src)) !== null) marks.push({ key: m[1].trim(), start: m.index, end: re.lastIndex })
  if (!marks.length) return { calls: [], rest: src }
  const args = {}
  for (let i = 0; i < marks.length; i += 1) {
    const raw = src.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].start : src.length)
    const value = raw.replace(/<\/?[^>]*>/g, "").trim()
    const inner = extractFirstJsonObject(value)
    if (inner) {
      try {
        const obj = JSON.parse(inner)
        if (obj && typeof obj === "object" && !Array.isArray(obj)) { Object.assign(args, obj); continue }
      } catch { /* 不是 JSON */ }
    }
    if (value) args[marks[i].key] = value
  }
  if (!Object.keys(args).length) return { calls: [], rest: src }
  const name = guessToolByKeys(args, tools)
  if (!name) return { calls: [], rest: src }
  return { calls: [{ name, arguments: args }], rest: src.slice(0, marks[0].start).trim() }
}


/** 抢救式提取：模型写的 JSON 里常带未转义引号（如命令里的 echo "…"），标准 parse 必然失败 */
function salvageFlatObject(text) {
  const src = String(text || "")
  const obj = {}
  const re = /"([A-Za-z0-9_]+)"\s*:\s*"/g
  const marks = []
  let m
  while ((m = re.exec(src)) !== null) marks.push({ key: m[1], start: re.lastIndex })
  for (let i = 0; i < marks.length; i += 1) {
    const nextStart = i + 1 < marks.length ? marks[i + 1].start : src.length
    let seg = src.slice(marks[i].start, nextStart)
    // 去掉指向下一个键的尾巴  ","key":
    seg = seg.replace(/","[A-Za-z0-9_]+"\s*:\s*"?$/, "")
    seg = seg.replace(/[\s"}\]]+$/, "").trim()
    if (seg) obj[marks[i].key] = seg
  }
  return obj
}

/** 从一段文本里抢救出工具调用（名字可从 name 字段或参数名反推） */
function salvageCall(text, tools = []) {
  const src = String(text || "")
  const nameM = /"name"\s*:\s*"([^"]+)"/i.exec(src)
  let obj = null
  const jsonText = extractFirstJsonObject(src)
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed
    } catch { /* 下面抢救 */ }
  }
  if (!obj) obj = salvageFlatObject(src)
  if (!obj || !Object.keys(obj).length) return null
  const args = obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments) ? { ...obj.arguments } : { ...obj }
  delete args.name
  delete args.function
  let name = normalizeToolName(nameM ? nameM[1].trim() : "", args, tools)
  if (!name) return null
  if (!Object.keys(args).length) return null
  return { name, arguments: args }
}


/** <call 2: 标题> 后面跟裸命令的伪格式：标题当 tool_title，随后正文当 command */
function parsePseudoCallBlocks(text, tools) {
  const src = String(text || "")
  const re = /<call\s*\d+\s*:\s*([^>]*)>/gi
  const marks = []
  let m
  while ((m = re.exec(src)) !== null) marks.push({ title: m[1].trim(), start: m.index, end: re.lastIndex })
  if (!marks.length) return { calls: [], rest: src }
  const defs = (Array.isArray(tools) ? tools : []).map(toolDef).filter(Boolean)
  const cmdTool = defs.find((d) => Object.keys((d.parameters && d.parameters.properties) || {}).some((k) => normKey(k) === "command"))
  if (!cmdTool) return { calls: [], rest: src }
  const calls = []
  for (let i = 0; i < marks.length; i += 1) {
    const body = src.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].start : src.length).trim()
    if (!body) continue
    calls.push({ name: cmdTool.name, arguments: { tool_title: marks[i].title, command: body } })
  }
  if (!calls.length) return { calls: [], rest: src }
  return { calls, rest: src.slice(0, marks[0].start).trim() }
}


/**
 * 归一化 DeepSeek 的 DSML 标记。
 * 实际形态是「｜｜DSML｜｜invoke」这种：竖线包着 DSML，代替了 '<' 和标签名开头。
 * 归一成普通尖括号标签后，后续解析器（含裸 parameter）就能正常处理。
 */
function normalizeDsml(text) {
  return String(text || "")
    .replace(/<\/[｜|]*\s*DSML\s*[｜|]*\s*/gi, "</")
    .replace(/<[｜|]*\s*DSML\s*[｜|]*\s*/gi, "<")
    .replace(/[｜|]+\s*DSML\s*[｜|]+\s*/gi, "<")
    .replace(/[｜|]{1,}\s*(?:tool[_-]?call|invoke|parameter|calls?)\s*[｜|]{1,}/gi, (m) => "<" + m.replace(/[｜|]/g, ""))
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

function parseBridgedToolCallsRaw(text, tools = []) {
  const src = typeof text === "string" ? text : ""
  if (!src) return { calls: [], rest: src }

  // 归一化 DSML 标记（｜｜DSML｜｜ 其实是 '<' 的占位），再统一交给下面的解析器
  const stripped = normalizeDsml(src)

  // ① 原生 DSML：invoke name="X" + parameter name="P">值</parameter>
  const dsml = parseDsmlCalls(stripped, tools)
  if (dsml.length) {
    const visible = stripped
      .replace(/<\/?(?:calls?|invoke)\b[\s\S]*$/i, "")
      .replace(/invoke\s+name\s*=\s*"[^"]+"[\s\S]*$/i, "")
      .replace(/<parameter[\s\S]*$/i, "")
      .trim()
    return { calls: dsml, rest: visible }
  }

  // ② 裸 parameter 块（连 invoke 外壳都没有）
  if (/<parameter\s+name\s*=\s*"/i.test(stripped)) {
    const flat = parseFlattenedParams(stripped, tools)
    if (flat.calls.length) return { calls: flat.calls, rest: flat.rest }
  }

  // ③ 代码围栏（新协议）：```exec / ```json / ```tool 里的 JSON
  const fenceRe = /```[ \t]*(exec|tool|tool_call|action|json)?[ \t]*\n([\s\S]*?)```/gi
  const fenceCalls = []
  let fenceRest = stripped
  let fm
  while ((fm = fenceRe.exec(stripped)) !== null) {
    const payloadText = fm[2].trim()
    if (!/^[\{\[]/.test(payloadText)) continue
    const call = parseCallPayload(payloadText, tools) || salvageCall(payloadText, tools)
    if (call && Object.keys(call.arguments || {}).length) {
      fenceCalls.push(call)
      fenceRest = fenceRest.replace(fm[0], "")
    }
  }
  if (fenceCalls.length) {
    return { calls: fenceCalls, rest: fenceRest.replace(/\n{3,}/g, "\n\n").trim() }
  }

  // ③ 约定格式 <tool_call>…</tool_call>（含 <toolcall>）
  const calls = []
  let rest = stripped.replace(TOOL_CALL_BLOCK, (whole, inner) => {
    const call = parseCallPayload(inner, tools)
    if (!call) return whole
    calls.push(call)
    return ""
  })
  if (calls.length) {
    const cleanedRest = rest
      .split("\n")
      .filter((line) => !/^\s*[\{\}\[\],]/.test(line))
      .join("\n")
    return { calls, rest: cleanedRest.replace(/\n{3,}/g, "\n\n").trim() }
  }

  // ④ 有 <tool_?call> 开头但没闭合
  const openMatch = /<[｜|\s]*tool[_-]?call[｜|\s]*>/i.exec(stripped)
  if (openMatch) {
    const after = stripped.slice(openMatch.index)
    const jsonText = extractFirstJsonObject(after)
    const call = jsonText ? parseCallPayload(jsonText, tools) : null
    if (call) return { calls: [call], rest: stripped.slice(0, openMatch.index).trim() }
  }

  // ⑤ 抢救：JSON 里有未转义引号（命令里的 echo "…"），标准 parse 必失败
  if (openMatch || /"arguments"\s*:/.test(stripped)) {
    const seg = openMatch ? stripped.slice(openMatch.index) : stripped
    const call = salvageCall(seg, tools)
    if (call) return { calls: [call], rest: openMatch ? stripped.slice(0, openMatch.index).trim() : "" }
  }

  // ⑦ <call 2: 标题> + 裸命令（模型自创格式）
  if (/<call\s*\d+\s*:/i.test(stripped)) {
    const pseudo = parsePseudoCallBlocks(stripped, tools)
    if (pseudo.calls.length) return { calls: pseudo.calls, rest: pseudo.rest }
  }

  // ⑥ 整段就是裸 JSON
  const direct = parseCallPayload(stripped.trim(), tools)
  if (direct && Object.keys(direct.arguments || {}).length) return { calls: [direct], rest: "" }

  return { calls: [], rest: src }
}


/** 清掉解析后残留的 DSML 标签碎片（<invoke>/<parameter>/<calls> 等），只留可见正文 */
const DSML_RESIDUE = /<\/?(?:invoke|calls?|parameter)\b[^>]*>/gi
function cleanRest(text) {
  let t = String(text || "")
  t = t.replace(DSML_RESIDUE, "")
  t = t.split("\n").filter((line) => !/^\s*[\{\}\[\],]+\s*$/.test(line)).join("\n")
  return t.replace(/\n{3,}/g, "\n\n").trim()
}

export function parseBridgedToolCalls(text, tools = []) {
  // 检出模型复述协议文本时 fail-closed：整条丢弃，不产出任何 tool_calls
  if (looksLikeProtocolEcho(text)) return { calls: [], rest: typeof text === "string" ? text : "" }
  const r = parseBridgedToolCallsRaw(text, tools)
  if (!r || !Array.isArray(r.calls)) return r
  if (!r.calls.length) return r
  return { calls: r.calls, rest: cleanRest(r.rest) }
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** 把 choices[].message.content 里的 <tool_call> 块变成标准 tool_calls（就地改） */


export function applyBridgeCalls(json, tools = []) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return 0
  let count = 0
  for (const choice of json.choices) {
    const msg = choice && choice.message
    if (!msg || typeof msg !== "object" || typeof msg.content !== "string") continue
    const { calls, rest } = parseBridgedToolCalls(msg.content, tools)
    if (!calls.length) {
      if (looksLikeProtocolEcho(msg.content)) {
        msg.content = "（上一步的调用格式有误，已丢弃模型复述的协议文本；请重试）"
        count += 0
      }
      continue
    }
    msg.tool_calls = calls.map((c) => ({
      id: newCallId(),
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
    }))
    // 正文里如果混着「协议复述」，一律丢掉：它只可能是模型自己念提示词，不该给用户看
    msg.content = rest && !looksLikeProtocolEcho(rest) ? rest : null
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
export async function wrapBridgedResponse(upstreamRes, wantsStream, fallbackModel, tools = []) {
  // 上游回 SSE（流式桥接）：走增量改写器，边收边翻 tool_calls（bridge-stream.mjs）
  const ct = upstreamRes.headers.get("content-type") || ""
  if (/text\/event-stream/i.test(ct)) {
    return wrapBridgedStreamResponse(upstreamRes, fallbackModel, tools)
  }
  let json = null
  try { json = await upstreamRes.clone().json() } catch { return upstreamRes }
  if (!json || typeof json !== "object" || Array.isArray(json)) return upstreamRes
  applyBridgeCalls(json, tools)
  if (!wantsStream) {
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  }
  return jsonToSseResponse(json, fallbackModel)
}
