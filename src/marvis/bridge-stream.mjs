// bridge-stream.mjs —— 流式文本桥接（#45 建议 + 我们的协议/全量解析器兜底）
//
// 背景：桥接请求去掉 tools 后上游允许 stream:true。与其强制 stream:false 等整条说完再合成 SSE，
// 不如边收边发：正文（以及 reasoning_content）照常往下流，遇到我们约定的 ```exec 代码块
// （或模型跑偏写出的 <tool_call> 标签）就当场翻成 OpenAI 的 delta.tool_calls。
//
// 两条约束：
//   1. 半截标记必须留在缓冲里（不能把 "```ex" 当正文发出去）
//   2. 流结束时缓冲里剩下的东西，交给全量解析器（parseBridgedToolCalls）兜底：
//      能解析成调用就翻，否则当普通文本发出去（总比吞掉强）

import { randomUUID } from "node:crypto"
import { parseBridgedToolCalls, looksLikeProtocolEcho } from "./tool-bridge.mjs"

const FENCE = "```"
const TOOL_CALL_BLOCK = /^<[｜|\s]*tool[_-]?call[｜|\s]*>\s*([\s\S]*?)\s*<[／/｜|\s]*tool[_-]?call[｜|\s]*>/i
// 可能是模型工具调用开头的标记（DSML / invoke / <call N: 标题> / 我们协议之外的写法）
const MARKER_PREFIXES = ["<tool_call", "<toolcall", "<tool-call", "<invoke", "<call ", "<parameter", "<｜", "｜｜DSML｜｜"]

function classifyStart(s) {
  for (const m of MARKER_PREFIXES) if (s.startsWith(m)) return "marker"
  for (const m of MARKER_PREFIXES) if (m.length > s.length && m.startsWith(s)) return "pending"
  return ""
}

/** 流式增量改写器：pushText(text) 返回待发事件，finish() 收尾。 */
export function createBridgeStreamRewriter({ tools = [] } = {}) {
  let buffer = ""
  let suppressed = false // 检出协议复述（模型念提示词）：后面的正文全部丢弃
  let seenText = ""

  function emitBlock(events, block) {
    const r = parseBridgedToolCalls(block, tools)
    if (r.calls.length) {
      if (r.rest) events.push({ text: r.rest })
      events.push({ calls: r.calls })
    } else {
      events.push({ text: block })
    }
  }

  function drain(events) {
    for (;;) {
      if (!buffer) return
      const iFence = buffer.indexOf(FENCE)
      let iTag = -1
      for (let i = 0; i < buffer.length; i += 1) {
        const c = buffer[i]
        if (c === "<" || c === "｜") { iTag = i; break }
      }
      let idx = -1
      if (iFence !== -1 && (iTag === -1 || iFence < iTag)) idx = iFence
      else idx = iTag
      if (idx === -1) {
        // 尾巴可能是围栏前缀（` 或 ``）——留着等下一帧，别当正文发掉
        let hold = 0
        if (buffer.endsWith("``")) hold = 2
        else if (buffer.endsWith("`")) hold = 1
        const safe = buffer.length - hold
        if (safe > 0) events.push({ text: buffer.slice(0, safe) })
        buffer = buffer.slice(safe)
        return
      }
      if (idx > 0) { events.push({ text: buffer.slice(0, idx) }); buffer = buffer.slice(idx); continue }

      if (buffer.startsWith(FENCE)) {
        const end = buffer.indexOf(FENCE, FENCE.length)
        if (end === -1) return // 等闭合围栏
        const block = buffer.slice(0, end + FENCE.length)
        buffer = buffer.slice(end + FENCE.length)
        emitBlock(events, block)
        continue
      }
      // 以 < 或 ｜ 开头
      const kind = classifyStart(buffer)
      if (kind === "pending") return
      if (kind === "marker") {
        if (/^<[｜|\s]*tool[_-]?call/i.test(buffer)) {
          const m = buffer.match(TOOL_CALL_BLOCK)
          if (!m) return // 等闭合标签
          buffer = buffer.slice(m[0].length)
          emitBlock(events, m[0])
          continue
        }
        return // invoke / DSML / <call N>：留到 finish 交给全量解析器
      }
      // 不是标记：吐一个字符继续（把 "<" / "｜" 当普通文本）
      events.push({ text: buffer.slice(0, 1) })
      buffer = buffer.slice(1)
    }
  }

  return {
    get suppressed() { return suppressed },
    pushText(text) {
      const events = []
      if (typeof text !== "string" || !text) return events
      seenText += text
      if (seenText.length > 8000) seenText = seenText.slice(-4000)
      if (
        looksLikeProtocolEcho(seenText) ||
        seenText.includes("【本地执行器协议】") ||
        seenText.includes("本会话没有原生函数调用接口")
      ) {
        suppressed = true
        buffer = ""
        return events
      }
      if (suppressed) return events
      buffer += text
      drain(events)
      return events
    },
    finish() {
      const events = []
      if (suppressed) return events
      if (buffer) {
        const r = parseBridgedToolCalls(buffer, tools)
        if (r.calls.length) {
          if (r.rest) events.push({ text: r.rest })
          events.push({ calls: r.calls })
        } else {
          events.push({ text: buffer })
        }
        buffer = ""
      }
      return events
    },
  }
}

/**
 * 把上游 SSE（stream:true）逐帧改写成 OpenAI chat.completion.chunk 的 SSE。
 * 客户端要的是流式（loader 只在 clientWantsStream 时走这里）。
 */
export function wrapBridgedStreamResponse(upstreamRes, fallbackModel, tools = []) {
  const rewriter = createBridgeStreamRewriter({ tools })
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let id = null
  let created = null
  let model = fallbackModel || ""
  let finishReason = null
  let toolIndex = 0
  let sawToolCalls = false
  let leftover = ""

  const sse = (delta, fr = null) => `data: ${JSON.stringify({
    id: id || "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: fr }],
  })}\n\n`

  const stream = new ReadableStream({
    async start(controller) {
      const write = (s) => { if (s) controller.enqueue(enc.encode(s)) }
      const handle = (events) => {
        for (const ev of events) {
          if (ev.text) {
            if (!rewriter.suppressed) write(sse({ content: ev.text }))
          } else if (Array.isArray(ev.calls) && ev.calls.length) {
            sawToolCalls = true
            write(sse({
              tool_calls: ev.calls.map((c) => ({
                index: toolIndex++,
                id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
              })),
            }))
          }
        }
      }
      try {
        const reader = upstreamRes.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          leftover += dec.decode(value, { stream: true })
          let nl
          while ((nl = leftover.indexOf("\n")) >= 0) {
            const line = leftover.slice(0, nl).replace(/\r$/, "").trim()
            leftover = leftover.slice(nl + 1)
            if (!line.startsWith("data:")) continue
            const payload = line.slice(5).trim()
            if (!payload || payload === "[DONE]") continue
            let j = null
            try { j = JSON.parse(payload) } catch { continue }
            if (!id && typeof j.id === "string") id = j.id
            if (created == null && typeof j.created === "number") created = j.created
            if (typeof j.model === "string" && j.model) model = j.model
            const ch = j.choices && j.choices[0]
            if (!ch) continue
            const d = ch.delta || {}
            if (typeof d.reasoning_content === "string" && d.reasoning_content) {
              write(sse({ reasoning_content: d.reasoning_content }))
            }
            if (typeof d.content === "string" && d.content) handle(rewriter.pushText(d.content))
            if (ch.finish_reason) finishReason = ch.finish_reason
          }
        }
        handle(rewriter.finish())
        if (rewriter.suppressed && !sawToolCalls) {
          write(sse({ content: "（模型复述了内部提示词，已丢弃；请重试或换个说法）" }))
        }
        write(sse({}, sawToolCalls ? "tool_calls" : (finishReason || "stop")))
        write("data: [DONE]\n\n")
      } catch (e) {
        try { controller.error(e) } catch { /* ignore */ }
        return
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}
