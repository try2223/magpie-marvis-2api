// 设备级请求闸门（0.5.13）
//
// 目的：压住同一设备（guid）的瞬时突发——不按时间锁死账号，也不制造长冷却。
// 默认值按我们自己的额度设定的：10 秒内最多 5 次「发起」（≈ 每 2 秒 1 次），
// 同设备最多 2 个在飞；超出的请求排队，最多等 10 秒，等不到返回 429 request_busy。
//
// 和 magpie 的 maxRPM 分工：maxRPM 是「每分钟总量」配额（允许 1 秒内打满 15 次再停一分钟），
// 这里是「发射间隔」的平滑 —— 两个叠在一起，既不会瞬发连打、也不会超过每分钟额度。
//
// 环境变量可调：MARVIS_REQ_MAX_CONCURRENT / MARVIS_REQ_WINDOW_MS /
//              MARVIS_REQ_MAX_STARTS / MARVIS_REQ_WAIT_MS

const LIMITS = Object.freeze({ maxConcurrent: 2, windowMs: 10_000, maxStarts: 5, waitMs: 10_000 })

function envInt(name, fallback) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback
}

export function gateLimits() {
  return {
    maxConcurrent: envInt("MARVIS_REQ_MAX_CONCURRENT", LIMITS.maxConcurrent),
    windowMs: envInt("MARVIS_REQ_WINDOW_MS", LIMITS.windowMs),
    maxStarts: envInt("MARVIS_REQ_MAX_STARTS", LIMITS.maxStarts),
    waitMs: envInt("MARVIS_REQ_WAIT_MS", LIMITS.waitMs),
  }
}

/** 设备 key → { inFlight, launchTimes[], queue[], wakeTimer } */
export function createGate(limits = gateLimits()) {
  const buckets = new Map()

  const bucket = (key) => {
    let b = buckets.get(key)
    if (!b) {
      b = { inFlight: 0, launchTimes: [], queue: [], wakeTimer: null }
      buckets.set(key, b)
    }
    return b
  }

  /** 丢掉窗口之外的发起点 */
  const trim = (b, now) => {
    const floor = now - limits.windowMs
    while (b.launchTimes.length && b.launchTimes[0] <= floor) b.launchTimes.shift()
  }

  const ready = (b) => b.inFlight < limits.maxConcurrent && b.launchTimes.length < limits.maxStarts

  /** 放行队头；队列还堵着就按窗口剩余时间定一个唤醒 */
  const drain = (key, now = Date.now()) => {
    const b = bucket(key)
    trim(b, now)
    while (b.queue.length && ready(b)) {
      const w = b.queue.shift()
      if (w.finished) continue
      clearTimeout(w.timer)
      w.finished = true
      b.inFlight += 1
      b.launchTimes.push(Date.now())
      w.ok()
    }
    if (b.queue.length && b.launchTimes.length >= limits.maxStarts && !b.wakeTimer) {
      const wait = b.launchTimes[0] + limits.windowMs - now
      if (wait > 0) {
        b.wakeTimer = setTimeout(() => {
          b.wakeTimer = null
          drain(key)
        }, wait + 1)
      }
    }
  }

  return {
    /** 取一张票；调用方必须在 finally 里 release(key) */
    take(key) {
      const b = bucket(key)
      trim(b, Date.now())
      if (b.queue.length === 0 && ready(b)) {
        b.inFlight += 1
        b.launchTimes.push(Date.now())
        return Promise.resolve()
      }
      return new Promise((ok, fail) => {
        const w = { ok, timer: null, finished: false }
        w.timer = setTimeout(() => {
          if (w.finished) return
          w.finished = true
          const at = b.queue.indexOf(w)
          if (at >= 0) b.queue.splice(at, 1)
          fail(new Error("请求闸门等待超时"))
        }, limits.waitMs)
        b.queue.push(w)
        drain(key)
      })
    },
    release(key) {
      const b = bucket(key)
      b.inFlight = Math.max(0, b.inFlight - 1)
      drain(key)
    },
  }
}

export const gate = createGate()
