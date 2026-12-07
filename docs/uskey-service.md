# 出票服务（uskey / qimei36）

> 读这篇之前先看 README 的「设备指纹」一节：**为什么必须现签**。
> 一句话：上游 2026-11-17 16:42 起校验 uskey 必须按本次请求的 bus_info 现算，
> 随机值一律 `403 {"code":4100404}`。

插件本身只做一件事：**每次请求把 bus_info 交给一个出票服务，换回一张真票**。
出票服务不在本仓库里（它需要平台相关的 SDK），但接口只有两个端点，很容易自己实现。

## 一、接口契约

只监听本机，两个端点，都不需要鉴权（不要暴露到公网）：

### POST /uskey

```json
// 请求
{
  "bus_info": "marvisAgentTag=main&marvisConversationID=…&marvisResponseID=…&marvisScene=agent_chat&model=main-auto&nonce=…&originOpenID=…",
  "guid": "88794da1538a404eb354ae66ebbbf948"
}
// 响应
{ "ok": true, "uskey": "CCDVDCER…", "len": 332 }
```

- `bus_info` 的**字段顺序不能改**，上游按原文字符串校验；
- 一张票**只能用两次**（第 3 次 403），所以不能缓存后复用；
- 失败请返回非 200，插件会退回随机值（然后必然 403）。

### GET /qimei36

```json
{ "ok": true, "qimei36": "…36 位十六进制…" }
```

**必须与出票用的是同一台设备**。两条来源对不上，上游照样 403。

## 二、最小实现（参考）

仓库里带了一份可用的骨架，两个文件：

```
examples/uskey-service/uskey_service.py     HTTP 壳，把请求交给下面的 mint 命令
examples/uskey-service/mint-win.mjs         Windows：直接调官方 beacon_napi.node
```

启动：

```bash
export MARVIS_QIMEI36=<你自己的 36 位>
export MARVIS_MINT_CMD="node /path/to/mint-win.mjs"     # 或你自己写的出票命令
python3 examples/uskey-service/uskey_service.py
# listening on 127.0.0.1:4617
```

然后在 magpie 里：

```bash
export MARVIS_USKEY_URL=http://127.0.0.1:4617/uskey
```

`MARVIS_MINT_CMD` 的约定：**argv[1] = bus_info，stdout 输出票据原文**，失败退出码非 0。

## 三、Windows：最简单，可以不要服务

Windows 上有官方 4 个文件时，**把服务这件事省掉** —— 直接放进插件目录：

```
<插件目录>/native/
  beacon_napi.node
  qimei.dll
  beacon_sdk.dll
  beacon_wrapper.dll
```

从 Marvis 客户端安装目录取（版本号会变）：

```
C:\Program Files\Tencent\Marvis\Application\<版本>\win32-native\
```

插件检测到 `native/` 就自己调 SDK，`MARVIS_USKEY_URL` 可以不设。

## 四、Linux / NAS / 容器：用 qemu 跑 Android 的库

官方只发布 Windows 二进制，但 Marvis 的 Android 包里有一份 aarch64 的
`libqimei.so`，可以用 qemu 在 x86_64 上直接跑它出票（约 70～90 ms/张）：

```
x86_64 宿主 → qemu-aarch64 → mint_uk（aarch64 小程序）
                              ├─ libqimei_patched.so（打过 .gnu.version 补丁）
                              ├─ libjni_stub.so（假 JNIEnv）
                              └─ aarch64 glibc（ld / libc / libm / libdl）
```

大致步骤：

1. 从 Marvis 安卓安装包（`com.tencent.android.marvis_x.y.z.apk`）里取
   `lib/arm64-v8a/libqimei.so`；
2. 把它的 `.gnu.version` 段改成全局索引（否则 bionic 与 glibc 的版本表对不上，
   一加载就崩）；
3. 写一个几十行的 C 小程序，按 `uk(appkey, qimei36, guid, busid, bus_info)`
   的顺序调进 `libqimei.so`，把返回值打到 stdout；
4. 用 `qemu-aarch64-static` 跑它，`-L` 指向上面的 aarch64 glibc。

这部分的产物（.so、垫片、小程序）**不随本仓库分发**：它们来自网易/腾讯的客户端包，
体积大且涉及平台条款，请自行从你自己安装的客户端里提取。

## 五、qimei36 从哪来

它是**设备级常量**，同一台机器换账号、换 guid 都不变。只能从跑过客户端的机器里取：

**Windows**

```
%APPDATA%\Tencent\Marvis\electron_data\IndexedDB\
  https_marvis-client.yyb.qq.com_0.indexeddb.leveldb\000003.log
```

在这个文件里搜 `qimei36"$` 后面跟 36 位十六进制，或搜 `qimei36` 附近的值。

**Android**

```
/data/data/com.tencent.android.marvis/…
```

（需要 root 或 adb backup；同一台设备取一次即可）

## 六、三条红线

1. **一个 qimei36 只给一台机器用。** 多台同时用会互相踩，前后脚的请求会把对方顶掉，
   表现为「刚还能用，突然全 403」。想多机部署，就多取几个真机指纹。
2. **不要共享出票服务。** 出票服务绑定了某个设备的指纹，把它开放给别人，
   等于多台机器共用同一张身份证——风控画像会立刻异常，账号可能被连坐。
3. **不要缓存票据复用。** 一张票只能用两次；插件每次请求都换 nonce 现签，
   是为了错开上游的配额。

## 七、排错

| 现象 | 先看什么 |
|---|---|
| 一发对话就 `4100404` | `curl http://127.0.0.1:4617/qimei36` 有没有值；出票服务的 qimei36 与它是否同一个 |
| 时好时坏 | 是不是两台机器用了同一个 qimei36（红线 1） |
| 出票服务返回非 200 | `MARVIS_MINT_CMD` 单独跑一次，把 bus_info 当参数传进去，看报错 |
| Windows 上装了 native/ 还是不工作 | 4 个文件必须齐全且同目录；缺一个插件就退回随机值 |
