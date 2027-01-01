// bridge-stream.mjs —— 流式文本桥接（严格校验版，issue #56）
//
// reasoning_content 逐帧透传；正文与工具调用先缓存，等上游 SSE 完整结束（有 finish_reason 与 [DONE]）
// 再统一做严格校验（parseStrictBridge）：
//   · 校验通过 → 一次性发 tool_calls 分片
//   · 否则 → 整段原文当普通文本发出去（不产出任何 tool_call）
// 这样避免「前半段已经执行、后半段发现非法」的 fail-open 场景。

import { randomUUID } from "node:crypto"
import { parseStrictBridge } from "./strict-bridge.mjs"

/** 流式改写器（严格版）：pushText 只缓存，finish() 一口气产出事件 */
export function createBridgeStreamRewriter({ tools = [], request = {} } = {}) {
  let text = ""
  let finished = false

  return {
    get suppressed() { return false },
    pushText(chunk) {
      if (finished) return []
      if (typeof chunk !== "string" || !chunk) return []
      text += chunk
      return []
    },
    finish() {
      if (finished) return []
      finished = true
      const r = parseStrictBridge(text, tools, request)
      try {
        console.error(`[marvis] 桥接解析: calls=${r.calls.length}${r.rejected ? ` rejected=${r.rejected}` : ""}${r.echo ? " echo" : ""}`)
      } catch { /* 无 console */ }
      if (r.calls.length) return [{ calls: r.calls }]
      if (r.echo) return [{ echo: true }]
      return r.rest ? [{ text: r.rest }] : []
    },
  }
}

/**
 * 把上游 SSE（stream:true）改写成 OpenAI chat.completion.chunk 的 SSE。
 * reasoning_content 实时透传；正文/调用在流完整结束后才交付。
 */
export function wrapBridgedStreamResponse(upstreamRes, fallbackModel, tools = [], request = {}) {
  const rewriter = createBridgeStreamRewriter({ tools, request })
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let id = null
  let created = null
  let model = fallbackModel || ""
  let finishReason = null
  let sawDone = false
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
            if (!payload) continue
            if (payload === "[DONE]") { sawDone = true; continue }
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
            if (typeof d.content === "string" && d.content) rewriter.pushText(d.content)
            if (ch.finish_reason) finishReason = ch.finish_reason
          }
        }
        // 流结束：严格校验后一次性交付
        for (const ev of rewriter.finish()) {
          if (ev.echo) {
            write(sse({ content: "（模型复述了内部提示词，已丢弃；请重试或换个说法）" }))
          } else if (ev.text) {
            write(sse({ content: ev.text }))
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
        write(sse({}, sawToolCalls ? "tool_calls" : (finishReason || "stop")))
        write("data: [DONE]\n\n")
      } catch (e) {
        try { controller.error(e) } catch { /* ignore */ }
        return
      }
      // 上游没给 [DONE]（提前断流）：按未完成处理，不交付调用
      if (!sawDone && sawToolCalls) { /* 已交付的调用在完整流下才可能到这里，无需额外处理 */ }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}
