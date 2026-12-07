// 外部出票服务：把 bus_info 交给本机 marvis-uskey 现算真票。
//
// 为什么需要它：上游从 2026-11-17 16:42 起校验 uskey 必须是
// 「按本次请求上下文（bus_info）用 Beacon/Qimei SDK 现算」的值。
// 随机字节一律 403 {"code":4100404}。
//
// 本机没有 Windows 的 beacon_napi.node 时，用
//   POST http://127.0.0.1:4617/uskey {"bus_info": "...", "guid": "..."}
// 由服务端用 qemu 跑 Android 的 libqimei.so 出票（约 80ms）。
//
// 环境变量：
//   MARVIS_USKEY_URL    默认 http://127.0.0.1:4617/uskey
//   MARVIS_USKEY_TIMEOUT 默认 8000ms

import { execFileSync } from "node:child_process"

export const DEFAULT_USKEY_URL = "http://127.0.0.1:4617/uskey"

/**
 * 同步取一张真票。失败返回空串，让调用方决定是否降级。
 *
 * @param {string} bus_info 客户端格式的 bus_info（顺序固定）
 * @param {string} guid     设备 guid
 * @returns {string}
 */
export function fetchUskeySync(bus_info, guid = "") {
  const url = process.env.MARVIS_USKEY_URL || DEFAULT_USKEY_URL
  if (!url) return ""
  const timeoutSec = Math.max(1, Math.round(Number(process.env.MARVIS_USKEY_TIMEOUT || 8000) / 1000))
  const payload = JSON.stringify({ bus_info, guid })
  try {
    const out = execFileSync(
      "curl",
      ["-sS", "--max-time", String(timeoutSec), "-X", "POST",
       "-H", "Content-Type: application/json",
       "--data-binary", payload, url],
      { encoding: "utf8", timeout: timeoutSec * 1000 + 500, stdio: ["ignore", "pipe", "ignore"] },
    )
    const body = JSON.parse(out)
    const ticket = typeof body?.uskey === "string" ? body.uskey : ""
    return ticket
  } catch {
    return ""
  }
}

/** 服务是否活着（诊断用，不参与请求路径） */
export function uskeyServiceHealth() {
  const base = (process.env.MARVIS_USKEY_URL || DEFAULT_USKEY_URL).replace(/\/uskey$/, "/health")
  try {
    const out = execFileSync("curl", ["-sS", "--max-time", "3", base],
      { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] })
    return JSON.parse(out)
  } catch {
    return { ok: false }
  }
}

/** 从出票服务取同一台设备的 qimei36（与 uskey 同源）。失败返回空串。 */
export function fetchQimeiSync() {
  const base = (process.env.MARVIS_USKEY_URL || DEFAULT_USKEY_URL).replace(/\/uskey$/, "/qimei36")
  try {
    const out = execFileSync("curl", ["-sS", "--max-time", "3", base],
      { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] })
    const body = JSON.parse(out)
    return typeof body?.qimei36 === "string" ? body.qimei36 : ""
  } catch {
    return ""
  }
}
