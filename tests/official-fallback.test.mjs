// issue #47：官方 system 兜底要把所有 system 类内容收拢成一条官方开头（原实现只改第一条）
import test from "node:test"
import assert from "node:assert/strict"

import { withOfficialSystemFallback } from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_FALLBACK } from "../src/marvis/official-system.mjs"

const PREFIX = OFFICIAL_SYSTEM_FALLBACK.slice(0, 40)

test("两条 system/developer → 合成一条（官方模板开头，内容都在）", () => {
  const out = withOfficialSystemFallback({
    model: "x",
    messages: [
      { role: "system", content: "SYS-A" },
      { role: "user", content: "hi" },
      { role: "developer", content: "SYS-B" },
      { role: "assistant", content: "yo" },
    ],
  })
  const sys = out.messages.filter((m) => m.role === "system" || m.role === "developer")
  assert.equal(sys.length, 1, "只能留一条 system")
  assert.equal(sys[0].role, "system")
  assert.ok(sys[0].content.startsWith(PREFIX), "必须以官方模板开头")
  assert.ok(sys[0].content.includes("SYS-A") && sys[0].content.includes("SYS-B"))
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user", "assistant"], "其余消息保持顺序")
})

test("messages 里有 system + 顶层 system 也一起收拢（顶层删掉）", () => {
  const out = withOfficialSystemFallback({
    system: "TOP-SYS",
    messages: [{ role: "system", content: "MSG-SYS" }, { role: "user", content: "hi" }],
  })
  assert.equal(out.system, undefined, "messages 协议下顶层 system 不应残留")
  const sys = out.messages.filter((m) => m.role === "system")
  assert.equal(sys.length, 1)
  assert.ok(sys[0].content.startsWith(PREFIX))
  assert.ok(sys[0].content.includes("TOP-SYS") && sys[0].content.includes("MSG-SYS"))
})

test("只有顶层 system（Anthropic 形状）→ 加官方前缀", () => {
  const out = withOfficialSystemFallback({ system: "ONLY-TOP", messages: null })
  assert.ok(out.system.startsWith(PREFIX))
  assert.ok(out.system.includes("ONLY-TOP"))
})

test("只有 instructions（Responses 形状）→ 加官方前缀", () => {
  const out = withOfficialSystemFallback({ instructions: "INS" })
  assert.ok(out.instructions.startsWith(PREFIX))
  assert.ok(out.instructions.includes("INS"))
})

test("没有 system 的 messages → 直接加一条官方 system 在最前", () => {
  const out = withOfficialSystemFallback({ messages: [{ role: "user", content: "hi" }] })
  assert.equal(out.messages[0].role, "system")
  assert.ok(out.messages[0].content.startsWith(PREFIX))
  assert.equal(out.messages.length, 2)
})
