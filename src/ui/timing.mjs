// src/ui/timing.mjs —— 每次请求的「首字计时」环形缓存（页面可见）+ 可选写 journal 日志
//
// 为什么放这里：loader 与页面服务（3439）跑在同一个 magpie 进程里，
// 模块级数组就是两边共享的最省事的通道；不写磁盘、不发网络。
//
// 采集是**常开**的（几十字节一条，代价可忽略）；写 journal 日志默认关，
// 由环境变量 MARVIS_TIMING=1 或页面上的开关（落盘 configdir/marvis-timing.json）打开。

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { configDir } from "../marvis/fingerprint.mjs"

const MAX = 40
const ring = []
let seq = 0

function flagFile() {
  try { return join(configDir(), "marvis-timing.json") } catch { return "" }
}

function flagOn() {
  const f = flagFile()
  if (!f) return false
  try {
    if (!existsSync(f)) return false
    const d = JSON.parse(readFileSync(f, "utf8"))
    return d && d.log === true
  } catch { return false }
}

/** 是否往 journal / 控制台打日志 */
export function timingLogOn() {
  return process.env.MARVIS_TIMING === "1" || flagOn()
}

/** 页面开关：写不写 journal 日志（返回写入后的状态） */
export function setTimingLog(on) {
  const f = flagFile()
  if (!f) return false
  try {
    writeFileSync(f, JSON.stringify({ log: on === true }, null, 2) + "\n")
    return on === true
  } catch {
    return false
  }
}

/** 开一条记录（请求进来时立即放进环形缓存，页面能实时看到 running） */
export function startTiming(meta = {}) {
  seq += 1
  const entry = {
    id: seq,
    at: Date.now(),
    model: String(meta.model ?? ""),
    stream: meta.stream === true,
    tools: Number(meta.tools ?? 0) || 0,
    bytes: Number(meta.bytes ?? 0) || 0,
    parts: meta.parts || null,
    hdrMs: null,
    firstMs: null,
    totalMs: null,
    routedModel: "",
    modelLevel: null,
    status: "running",
  }
  ring.push(entry)
  while (ring.length > MAX) ring.shift()
  return entry
}

export function markHeaders(entry, ms) {
  if (entry) entry.hdrMs = Math.round(ms)
}

/** 上游会回 marvis-routed-model / marvis-model-level：用来判断这次落到哪条内部路由（level 1 常 500） */
export function markRouted(entry, routedModel, modelLevel) {
  if (!entry) return
  if (routedModel) entry.routedModel = String(routedModel)
  if (modelLevel === null || modelLevel === undefined || modelLevel === "") return
  const n = Number(modelLevel)
  if (Number.isFinite(n)) entry.modelLevel = n
}

export function markFirst(entry, ms) {
  if (entry && entry.firstMs === null) entry.firstMs = Math.round(ms)
}

/** 收尾：填总耗时 + 状态；日志开关打开时打一行（不记录 prompt / 参数内容） */
export function markDone(entry, ms, status = "ok") {
  if (!entry) return
  entry.totalMs = Math.round(ms)
  entry.status = status
  if (timingLogOn()) {
    try {
      console.error(
        `[marvis] 计时 hdr=${entry.hdrMs ?? "-"}ms first=${entry.firstMs ?? "-"}ms total=${entry.totalMs}ms ` +
          `model=${entry.model} stream=${entry.stream ? 1 : 0} tools=${entry.tools} status=${status}`,
      )
    } catch { /* 没有 console 就算了 */ }
  }
}

/** 给页面用：最近 N 条（新的在前）+ 日志开关状态 */
export function timingsPayload() {
  const now = Date.now()
  const entries = [...ring].reverse().map((e) => {
    // 客户端中途断开时流的 flush 不会被调用 → 这条永远是 running；超过 2 分钟就标成「未收尾」
    if (e.status === "running" && now - e.at > 120_000) return { ...e, status: "未收尾" }
    return e
  })
  return { log: timingLogOn(), max: MAX, entries }
}
