// tests/timing.test.mjs —— 首字计时环形缓存
import test from "node:test"
import assert from "node:assert/strict"

const mod = await import("../src/ui/timing.mjs")

test("startTiming → 记录进入环形缓存，初始 running", () => {
  const e = mod.startTiming({ model: "hy4-flash", stream: true, tools: 3 })
  const p = mod.timingsPayload()
  const hit = p.entries.find((x) => x.id === e.id)
  assert.ok(hit, "新记录应该在列表里")
  assert.equal(hit.model, "hy4-flash")
  assert.equal(hit.stream, true)
  assert.equal(hit.tools, 3)
  assert.equal(hit.status, "running")
  assert.equal(hit.firstMs, null)
})

test("markHeaders / markFirst / markDone 依次填值，first 只记第一次", () => {
  const e = mod.startTiming({ model: "m", stream: false, tools: 0 })
  mod.markHeaders(e, 2.4)
  mod.markFirst(e, 640.2)
  mod.markFirst(e, 900) // 不应覆盖
  mod.markDone(e, 1200.6, "ok")
  assert.equal(e.hdrMs, 2)
  assert.equal(e.firstMs, 640)
  assert.equal(e.totalMs, 1201)
  assert.equal(e.status, "ok")
})

test("环形缓存最多 40 条，新的在，最老的被挤掉", () => {
  const first = mod.startTiming({ model: "old", stream: false, tools: 0 })
  for (let i = 0; i < 45; i++) mod.startTiming({ model: "n" + i, stream: false, tools: 0 })
  const p = mod.timingsPayload()
  assert.equal(p.entries.length, 40)
  assert.ok(!p.entries.some((x) => x.id === first.id), "最早那条应被挤掉")
  assert.equal(p.entries[0].model, "n44", "最新一条在最前")
})

test("没开开关时不打日志、不抛错", () => {
  const e = mod.startTiming({ model: "x", stream: false, tools: 0 })
  const before = process.env.MARVIS_TIMING
  delete process.env.MARVIS_TIMING
  try {
    mod.markDone(e, 12, "ok")
    assert.equal(mod.timingLogOn(), false)
  } finally {
    if (before !== undefined) process.env.MARVIS_TIMING = before
  }
})

test("markRouted 记录上游路由（level 数字，名字原样）", () => {
  const e = mod.startTiming({ model: "m", stream: true, tools: 0 })
  mod.markRouted(e, "qwen-finetune-Dpo-router-1112", "2")
  assert.equal(e.routedModel, "qwen-finetune-Dpo-router-1112")
  assert.equal(e.modelLevel, 2)
  mod.markRouted(e, "", null) // 空值不覆盖
  assert.equal(e.routedModel, "qwen-finetune-Dpo-router-1112")
  assert.equal(e.modelLevel, 2)
})

test("超过 2 分钟仍是 running 的条目，读取时标成「未收尾」", () => {
  const e = mod.startTiming({ model: "stale", stream: true, tools: 0 })
  e.at = Date.now() - 130_000
  const hit = mod.timingsPayload().entries.find((x) => x.id === e.id)
  assert.equal(hit.status, "未收尾")
  assert.equal(e.status, "running", "原始对象不改")
})
