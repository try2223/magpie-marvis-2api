// 多种「system 形状」的折叠能力（foldSystemToUser）—— 2027-01-01 起它只作为 403 最后一级兜底使用，
// 平时 system 原样发送（上游已放开 system）。这里直接测折叠函数本身，覆盖四种上游协议形状。
import test from "node:test"
import assert from "node:assert/strict"
import { foldSystemToUser, DEEPEN_PREFIX } from "../src/hooks/loader.mjs"

const BAD = "You are a helpful assistant."

const noSystem = (out) =>
  assert.ok(!(out.messages || []).some((m) => m.role === "system" || m.role === "developer"), "折完后不应再有 system/developer")

test("形状1：messages[].system 字符串 → 折成前置 user（带常量前缀）", () => {
  const out = foldSystemToUser({ model: "x", messages: [{ role: "system", content: BAD + "\n第二行保留" }, { role: "user", content: "hi" }] })
  noSystem(out)
  assert.equal(out.messages[0].role, "user")
  assert.ok(out.messages[0].content.startsWith(DEEPEN_PREFIX), "要垫常量前缀，把原首句顶到第二行")
  assert.match(out.messages[0].content, /You are a helpful assistant/)
  assert.match(out.messages[0].content, /第二行保留/)
  assert.equal(out.messages[1].content, "hi", "原 user 消息保持在后面")
})

test("形状2：messages[].system 内容块数组 → 同样折叠", () => {
  const out = foldSystemToUser({ model: "x", messages: [{ role: "system", content: [{ type: "text", text: BAD + "\n第二行" }] }, { role: "user", content: "hi" }] })
  noSystem(out)
  assert.ok(String(out.messages[0].content).includes(BAD), "块数组里的文本要保留")
})

test("形状3：Anthropic 顶层 system 字符串 / 数据块 → 折叠并删除顶层字段", () => {
  for (const sys of [BAD + "\n第二行", [{ type: "text", text: BAD + "\n第二行" }]]) {
    const out = foldSystemToUser({ model: "x", system: sys, messages: [{ role: "user", content: "hi" }] })
    assert.equal(out.system, undefined, "顶层 system 应被删掉")
    assert.equal(out.messages[0].role, "user")
    assert.ok(String(out.messages[0].content).includes(BAD))
  }
})

test("形状4：responses 顶层 instructions → 折进 input 最前的 user 消息", () => {
  const out = foldSystemToUser({ model: "x", instructions: BAD + "\n第二行", input: "hi" })
  assert.equal(out.instructions, undefined)
  assert.ok(Array.isArray(out.input), "input 要变成数组")
  assert.equal(out.input[0].role, "user")
  const t = out.input[0].content.map((b) => b.text).join("\n")
  assert.match(t, /You are a helpful assistant/)
})

test("形状5：没有 system 类字段 → 原对象原样返回（引用不变）", () => {
  const body = { model: "x", messages: [{ role: "user", content: "hi" }] }
  assert.equal(foldSystemToUser(body), body)
})

test("形状6：多条 system + developer → 合并成一条前置 user", () => {
  const out = foldSystemToUser({
    model: "x",
    messages: [
      { role: "system", content: "第一条" },
      { role: "developer", content: "第二条" },
      { role: "user", content: "hi" },
    ],
  })
  noSystem(out)
  assert.equal(out.messages.length, 2)
  assert.match(out.messages[0].content, /第一条[\s\S]*第二条/)
})
