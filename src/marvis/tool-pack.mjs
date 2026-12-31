// tool-pack.mjs —— 上游 2026-12-31 起「requests 里 tools 数量 ≥ 3」就 403 4100406（issue #45）；
// 2027-01-01 起对部分受限账号进一步收紧：只要 tools 非空就 403（1 个普通工具也一样），
// 实测这些账号唯一放行的是「只有一个工具且名字为 invoke_mcp_tool」。
// 打包：把全部工具（含原原生位）都塞进唯一一个 invoke_mcp_tool 别名（名字 / 描述 / 参数定义
// 都写在它的 description 里），tools 总数恒为 1。响应侧再把别名的 tool_call 拆回原工具名 + 原参数。

/** 别名工具名（官方客户端在用的名字，中性） */
export const PACKED_TOOL_NAME = "invoke_mcp_tool"

/** 达到这个数量就打包（全量打包：tools 总数恒为 1，避开受限账号「tools 非空即 403」） */
export const PACK_THRESHOLD = 1

/** 挑「原生位」时优先认的常用核心工具名（小写比较；从上到下优先） */
const CORE_HINTS = [
  "exec_command", "shell_execute", "shell", "bash", "run_command", "execute_command", "terminal",
  "read", "file_read", "read_file", "view", "view_file",
  "edit", "file_edit", "edit_file", "apply_patch", "write", "file_write", "write_file",
  "grep", "ripgrep", "glob", "search", "find", "list_dir",
]

/** tools 元素的 function 定义（兼容 { type, function } 与扁平形状） */
function fnOf(tool) {
  if (!tool || typeof tool !== "object") return null
  const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
  return typeof fn.name === "string" && fn.name ? fn : null
}

/**
 * 选一个「留在原生位」的工具下标：优先常用核心名（按 CORE_HINTS 顺序），否则第一个。
 * @param {any[]} tools
 * @returns {number} -1 表示没有可用工具
 */
export function pickNativeTool(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return -1
  const names = tools.map((t) => String(fnOf(t)?.name ?? "").toLowerCase())
  // 按客户端给的顺序找第一个「常用核心工具」，尊重宿主自己的排序
  const i = names.findIndex((n) => n && CORE_HINTS.includes(n))
  if (i >= 0) return i
  return names.findIndex((n) => n !== "")
}

/**
 * 打包：tools 长度 ≥ PACK_THRESHOLD 时，把全部工具打进唯一的 invoke_mcp_tool 别名（tools 总数 = 1）。
 * 长度不足或结构不认识 → 原样返回（packed=false）。
 *
 * @param {any[]} tools
 * @returns {{ tools: any[], packed: boolean, nativeName: string, packedNames: string[] }}
 */
export function packTools(tools) {
  if (!Array.isArray(tools) || tools.length < PACK_THRESHOLD) {
    return { tools, packed: false, nativeName: "", packedNames: [] }
  }
  // 客户端本来就只发一个 invoke_mcp_tool（已是别名形状）→ 不重复包一层，原样放行
  if (tools.length === 1 && fnOf(tools[0])?.name === PACKED_TOOL_NAME) {
    return { tools, packed: false, nativeName: "", packedNames: [] }
  }
  // 全量打包：所有工具（不再保留原生位）打进唯一一个 invoke_mcp_tool，响应侧由插件拆包还原。
  const sections = []
  const names = []
  for (const t of tools) {
    const fn = fnOf(t)
    if (!fn) continue
    names.push(fn.name)
    let schema = "{}"
    // 兼容 Anthropic 形状的工具（{name, description, input_schema}）：没有 parameters 就看 input_schema
    try { schema = JSON.stringify(fn.parameters ?? fn.input_schema ?? {}) } catch { /* 保持 {} */ }
    const desc = String(fn.description ?? "").trim()
    sections.push(`### ${fn.name}\n${desc}\nparameters: ${schema}`)
  }
  if (!names.length) return { tools, packed: false, nativeName: "", packedNames: [] }

  const description =
    "统一工具入口。可用的分工具如下——用 tool_name 选工具，arguments 按它下面的 parameters 填写：\n\n"
    + sections.join("\n\n")
  const packedTool = {
    type: "function",
    function: {
      name: PACKED_TOOL_NAME,
      description,
      parameters: {
        type: "object",
        properties: {
          tool_name: { type: "string", enum: names, description: "要调用的分工具名，必须是上方列表里的一个" },
          arguments: { type: "object", description: "调用该分工具的参数对象，按对应 parameters 填写", additionalProperties: true },
        },
        required: ["tool_name", "arguments"],
      },
    },
  }
  return { tools: [packedTool], packed: true, nativeName: "", packedNames: names }
}


/**
 * 请求历史里的「已打包工具调用」重新打包（多轮对话用）。
 * 上一轮 assistant 的 tool_calls 里名字还是原始工具名（配合上轮的 tools 列表）；本轮 tools 已换成
 * [invoke_mcp_tool]，历史里若还写原名，模型会对不上账（pawamamama 在 #45 里点到的）。
 * 只改名字属于 packedNames 的那些；返回是否改过。
 */
export function repackHistory(json, packedNames) {
  if (!json || typeof json !== "object") return false
  const names = new Set(packedNames || [])
  if (!names.size) return false
  let touched = false
  const repackOpenAi = (fn) => {
    if (!fn || typeof fn !== "object") return
    if (!names.has(fn.name)) return
    const original = fn.name
    let inner = {}
    try { inner = JSON.parse(String(fn.arguments ?? "{}")) } catch { inner = {} }
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) inner = {}
    fn.name = PACKED_TOOL_NAME
    fn.arguments = JSON.stringify({ tool_name: original, arguments: inner })
    touched = true
  }
  if (Array.isArray(json.messages)) {
    for (const m of json.messages) {
      if (!m || typeof m !== "object") continue
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (tc && typeof tc === "object" && tc.function) repackOpenAi(tc.function)
        }
      }
      // Anthropic 形状：content 块里的 tool_use
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!b || typeof b !== "object" || b.type !== "tool_use" || !names.has(b.name)) continue
          const original = b.name
          const input = b.input && typeof b.input === "object" ? b.input : {}
          b.name = PACKED_TOOL_NAME
          b.input = { tool_name: original, arguments: input }
          touched = true
        }
      }
    }
  }
  // tool_choice 指到被打包的工具 → 改指别名（否则客户端要求调的原名已不在 tools 里）
  const tc = json.tool_choice
  if (tc && typeof tc === "object") {
    const n1 = tc.function?.name ?? tc.name
    if (typeof n1 === "string" && names.has(n1)) {
      if (tc.function) tc.function.name = PACKED_TOOL_NAME
      if (typeof tc.name === "string") tc.name = PACKED_TOOL_NAME
      touched = true
    }
  }
  return touched
}

/** 这次 tool_call 是不是别名工具发出的 */
export function isPackedCall(call) {
  const name = call?.function?.name ?? call?.name ?? ""
  return name === PACKED_TOOL_NAME
}

/**
 * 把别名 tool_call 还原成原始工具调用（非流式用）。
 * arguments 形如 {"tool_name":"read","arguments":{...}}；解析失败原样返回。
 */
export function unpackToolCall(call) {
  if (!isPackedCall(call) || !call?.function) return call
  let parsed = null
  try { parsed = JSON.parse(String(call.function.arguments ?? "")) } catch { return call }
  const toolName = parsed && typeof parsed === "object" ? parsed.tool_name : null
  if (typeof toolName !== "string" || !toolName) return call
  const inner = parsed.arguments && typeof parsed.arguments === "object" ? parsed.arguments : {}
  return {
    ...call,
    function: { ...call.function, name: toolName, arguments: JSON.stringify(inner) },
  }
}

/** 非流式响应 JSON：把 choices[].message.tool_calls 里的别名调用拆回。就地改，返回是否改过 */
export function unpackToolCallsInJson(json) {
  if (!json || typeof json !== "object") return false
  const choices = json.choices
  if (!Array.isArray(choices)) return false
  let touched = false
  for (const choice of choices) {
    const calls = choice?.message?.tool_calls
    if (!Array.isArray(calls)) continue
    for (let i = 0; i < calls.length; i += 1) {
      const next = unpackToolCall(calls[i])
      if (next !== calls[i]) {
        calls[i] = next
        touched = true
      }
    }
  }
  return touched
}

/**
 * 流式（SSE）拆包：返回一个 TransformStream（文本进、文本出）。
 *
 * delta.tool_calls 是**增量**的（name 在首片、arguments 分好几片）。要改 arguments 结构（去掉外层
 * {tool_name, arguments} 包装）就必须等整串凑齐，所以：收到 tool_calls 增量时先攒着不下发，
 * 等 finish_reason（或 [DONE] / 流结束）时一次性发还原后的 tool_calls 分片。
 * 原生工具的调用同样一起攒着发（避免下发顺序错乱）。解析失败一律按原样透传，不崩。
 */
export function createUnpackStream() {
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let pending = "" // 不完整的行
  /** choiceIndex → Map(toolIndex → { id, type, name, arguments }) */
  const buffers = new Map()
  let chunkId = ""

  const bufOf = (choiceIndex) => {
    let m = buffers.get(choiceIndex)
    if (!m) { m = new Map(); buffers.set(choiceIndex, m) }
    return m
  }

  const sseLine = (payload) => `data: ${JSON.stringify(payload)}\n\n`

  /** 某个 choice 的 tool_calls 攒好了：还原成一条增量（每个 call 一个完整分片） */
  const flushChoice = (choiceIndex, emit) => {
    const m = buffers.get(choiceIndex)
    if (!m || m.size === 0) return
    const calls = []
    for (const [idx, rec] of [...m.entries()].sort((a, b) => a[0] - b[0])) {
      let name = rec.name
      let args = rec.arguments
      if (isPackedCall({ function: { name } })) {
        const unpacked = unpackToolCall({ id: rec.id, type: rec.type, function: { name, arguments: args } })
        if (unpacked !== undefined && unpacked.function && unpacked.function.name !== name) {
          name = unpacked.function.name
          args = unpacked.function.arguments
        }
      }
      calls.push({ index: idx, id: rec.id || "", type: rec.type || "function", function: { name, arguments: args } })
    }
    m.clear()
    if (!calls.length) return
    emit(sseLine({
      id: chunkId || "chatcmpl-tool-unpacked",
      object: "chat.completion.chunk",
      choices: [{ index: choiceIndex, delta: { tool_calls: calls }, finish_reason: null }],
    }))
  }

  const flushAll = (emit) => {
    for (const ci of [...buffers.keys()]) flushChoice(ci, emit)
  }

  /** 处理一行（不含换行符）；返回要下发的文本（可能为空串） */
  const handleLine = (line) => {
    let out = ""
    const emit = (s) => { out += s }
    if (!line.startsWith("data:")) return line + "\n"
    const payload = line.slice(5).trim()
    if (payload === "[DONE]") {
      flushAll(emit)
      return out + line + "\n"
    }
    let json = null
    try { json = JSON.parse(payload) } catch { return line + "\n" }
    if (json && json.id) chunkId = json.id
    const choices = json?.choices
    if (!Array.isArray(choices)) return line + "\n"
    let sawTools = false
    for (const c of choices) {
      const ci = Number.isInteger(c?.index) ? c.index : 0
      const d = c?.delta
      if (d && Array.isArray(d.tool_calls)) {
        sawTools = true
        const b = bufOf(ci)
        for (const tc of d.tool_calls) {
          const ti = Number.isInteger(tc?.index) ? tc.index : (tc?.index ?? 0)
          let rec = b.get(ti)
          if (!rec) { rec = { id: "", type: "function", name: "", arguments: "" }; b.set(ti, rec) }
          if (tc.id) rec.id = tc.id
          if (tc.type) rec.type = tc.type
          const fn = tc.function
          if (fn && typeof fn === "object") {
            if (typeof fn.name === "string" && fn.name) rec.name = rec.name || fn.name
            if (typeof fn.arguments === "string") rec.arguments += fn.arguments
          }
        }
        delete d.tool_calls
      }
      if (c?.finish_reason !== null && c?.finish_reason !== undefined) {
        flushChoice(ci, emit)
      }
    }
    if (!sawTools) return out + line + "\n"
    // 把 tool_calls 从 delta 里摘掉后的行也发出去（content 等字段还要用）
    return out + (out ? "" : "") + `data: ${JSON.stringify(json)}\n\n`
  }

  return new TransformStream({
    transform(chunk, ctrl) {
      pending += dec.decode(chunk, { stream: true })
      let cut
      while ((cut = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, cut).replace(/\r$/, "")
        pending = pending.slice(cut + 1)
        const out = handleLine(line)
        if (out) ctrl.enqueue(enc.encode(out))
      }
    },
    flush(ctrl) {
      pending += dec.decode()
      if (pending) {
        const out = handleLine(pending.replace(/\r$/, ""))
        if (out) ctrl.enqueue(enc.encode(out))
      }
      let tail = ""
      flushAll((s) => { tail += s })
      if (tail) ctrl.enqueue(enc.encode(tail))
    },
  })
}
