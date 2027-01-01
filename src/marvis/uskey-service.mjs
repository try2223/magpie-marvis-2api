// 外部出票服务：把 bus_info 交给本机 marvis-uskey 现算真票。
//
// 为什么需要它：上游从 2026-11-17 16:42 起校验 uskey 必须是
// 「按本次请求上下文（bus_info）用 Beacon/Qimei SDK 现算」的值。
// 随机字节一律 403 {"code":4100404}。
//
// 插件按账号（openid）派生一台虚拟设备、向它申请 qimei36 并现签 uskey；
// 出票桥（可选）:
//   POST http://127.0.0.1:4617/uskey {"bus_info": "...", "guid": "..."}
//
// ⚠ 0.2.88 起全部改成 fetch（原来用 execFileSync 调 curl）：
//   · Windows 上 curl.exe 不是一个可靠的依赖（Win10 1803 才有），
//     而且 `--data-binary @-` 从 stdin 读二进制在 cmd.exe 下有编码风险；
//   · 这些函数本来就在 async 调用链上，没有理由同步阻塞事件循环。
//
// 环境变量：
//   MARVIS_USKEY_URL    默认 http://127.0.0.1:4617/uskey
//   MARVIS_USKEY_TIMEOUT 默认 8000ms

export async function fetchPair(busInfo, guid = "", opts = {}) {
  // ⚠ 只在显式配置了 MARVIS_USKEY_URL 时才发请求。
  //   不默认兜到 localhost —— 单元测试会把全局 fetch 换成 mock 来数调用次数，
  //   一次多余的「探测本机出票桥」就会打乱那些计数（0.2.88 曾因此挂 37 个测试）。
  const url = process.env.MARVIS_USKEY_URL
  if (!url) return { uskey: "", qimei36: "" }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bus_info: busInfo, guid, ...(opts.fresh === true ? { fresh: true } : {}) }),
      signal: AbortSignal.timeout(timeoutMs()),
    })
    if (!res.ok) return { uskey: "", qimei36: "" }
    const body = await res.json()
    return {
      uskey: typeof body?.uskey === "string" ? body.uskey : "",
      qimei36: typeof body?.qimei36 === "string" ? body.qimei36 : "",
    }
  } catch {
    return { uskey: "", qimei36: "" }
  }
}
