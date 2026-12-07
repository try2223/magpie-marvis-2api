# 更新记录

## 0.2.74 — 2026-12-07

### 归一挪到「最终 payload」处（借鉴 zuanyhuan-sudo/magpie-marvis-fix）

原来 `requestIdentity()` 自己解析 `init.body`（**原始**请求体）再归一，主流程后面还会
再解析一次。改成由调用方把**最终要发的 body** 传进来：

- `callUpstream(payload)` → `requestIdentity(payload)`
- 重试时 payload 里的 model 才是真正发出去的，归一结果更准
- 只解析一次，`body` 与 `bus_info` 用同一个值

功能等价，纯代码整洁性与准确性。测试全绿（16 个文件 / 42 项规约）。


## 0.2.73 — 2026-12-07

### 显示名统一成用户熟悉的写法

- `deepseek-v4-1-flash-261017` → **`deepseek-v4.1-flash-1017`**（点号 v4.1、1017）
- `deepseek-v4-1-flash-261017-antidowngrade` → `deepseek-v4.1-flash-1017-antidowngrade`
- `hy3` → **`hy4-flash`**（这个槽位背后跑的就是 hy4-flash）

旧名全部保留在 `LEGACY_DISPLAY_ALIASES`，已有路由组写旧名不会 400。

响应体回显扩到已知模型名（连字符版 261017 / hy4-flash 等），统一改写成对外显示名 ——
面板不会再因为「同义写法」误判成换了模型；真被换成别家模型时那个名字不在名单里，仍会透出。


## 0.2.72 — 2026-12-07

### 修 bus_info.model 与请求体不一致

上游对 `bus_info.model` 和请求体 `model` 做一致性校验，不一致直接 403 `4100404`。

0.2.71 把主槽位改成 `deepseek-v4.1-flash-external` 后，`requestIdentity()` 仍然读
**未归一**的原始 `body.model`，于是出现 `body=v4.1-flash-external / bus=main-auto`
的组合 —— 实测 `marvis/main-auto` 稳定 403。

- `requestIdentity()` 的 model 改成 `canonicalModelId(model)`，与最终发出的请求体一致
- 兜底默认值从硬编码 `"main-auto"` 改为 `DEFAULT_MODEL`
- 加一条回归锁：bus_info 的 model 必须等于请求体 model


## 0.2.71 — 2026-12-07

### 改为原生实例名（不再走入口路由）

2026-12-07 实测出腾讯的三个名字分别是什么，据此把主槽位换成真实实例名：

| 传入 model | 返回体 model |
|---|---|
| `deepseek-v4.1-flash-external` | `deepseek-v4-1-flash-261017` |
| `main-auto` | `default` |
| `deepseek-v4-1-flash-261017` | 400 无效模型id |

- 主槽位 `main-auto` → `deepseek-v4.1-flash-external`，**对外显示名不变**，
  返回体天然是真实模型名，0.2.65 的 `"default"` 改写降级为兜底
- `DEFAULT_MODEL` 跟着改
- 新增归一：`main-auto` → 新槽位，老路由组不作废
- 测试跟着换成新槽位名，并加一条旧入口兼容锁


> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与规矩见 [UPDATING.md](./UPDATING.md)。

## 0.2.70 — 2026-12-07

**修（0.2.69 漏了 `gpt-5.4` 的槽位名，选它仍会出网）**

- `isUnavailableModel()` 拿到的是**归一后的槽位名**（`gpt-5.4-2026-03-05` → `gpt-5.4`），
  而 `providerModels()` 过滤用的是显示名 —— 名单里只写显示名会漏，实测选 `gpt-5.4`
  仍然出网、等了 34 秒才回 `503 risk_blocked`
- 名单里槽位名与显示名都列上；现在三个不可用模型一律**本地 404（约 20 ms，不出网）**

## 0.2.69 — 2026-12-07

**改（免费号用不了的三个槽位不再对外声明）**

- `claude-sonnet-4-6` / `claude-opus-4-6` / `gpt-5.4` 在免费号上回 `4130001 无效模型id`，
  列在模型目录里只会让人误选。现在加进不可用名单：**不对外声明**（`/v1/models` 看不到），
  且本地直接 404（不出网、不浪费请求、不让宿主反复探测）
- `staticModels()` 与 `providerModels()` 两个目录都过滤，行为一致
- `TABLE` 与 `MODEL_ALIASES` 不动，数字下标映射保持完整，旧路由配置不受影响
- 有权限的套餐：把这三个从 `src/context.mjs` 的 `UNAVAILABLE_MODEL_IDS` 里删掉即可恢复
- 对外声明从 8 个变成 5 个：`deepseek-v4-1-flash-261017`、`…-antidowngrade`、
  `deepseek-v4-flash-ga-260731`、`hy3`、`HY-Vision-2.0-instruct`

## 0.2.68 — 2026-12-07

**文档（补 400 / 502 的读法）**

- 故障对照表补两条：`502 context_overflow` 是**正常**的降级信号（插件已交给宿主换家）；
  `400 max input token error` 说明上游输入上限被触发，0.2.67 起会翻成 502
- 说明上游输入上限**按后端节点浮动**（同一份 49 万 tokens 请求上一发 200、这一发 400），
  调 `context` 声明治不好

## 0.2.67 — 2026-12-07

**修（上游「输入太长」的 400 不再直接甩给对话）**

- 上游偶尔回 `400 max input token error`（code 3000100）。实测同一份 49 万 tokens 的请求
  **上一发 200、这一发 400**，说明上限按后端节点浮动，不是固定窗口
- 原来把它原样透传给宿主，宿主当成客户端错误**不会换下一家**，对话直接失败
- 现在映射成 `502 context_overflow`，宿主按故障切换到下一个 provider，
  用户看到的是「慢一点但有答案」而不是报错

## 0.2.66 — 2026-12-07

**文档（把模型槽位的实测结论写清楚）**

- `hy3` 槽位背后实际跑 `hy4-flash`；路由记录里的「实际 hy4-flash」是真实情况，不是 bug
- `claude-sonnet-4-6` / `claude-opus-4-6` / `gpt-5.4` 在免费号上回 `4130001 无效模型id`，
  插件翻成 `404 model_unavailable`，magpie 会搁置；有权限的套餐未验证
- 说明响应体 `"model":"default"` 的改写只针对这一种占位符，其他模型名原样透传，
  不掩盖「槽位背后换了模型」的真实信号

## 0.2.65 — 2026-12-07

**修（0.2.64 回显错了名字，仍然是 swapped）**

- 插件对外声明的模型 id 是 `deepseek-v4-1-flash-261017`，**实际发给上游的是槽位
  `main-auto`**（`api.id`），上游回的 `model` 又是 `"default"` —— 三个名字混在一起
- 0.2.64 回显的是线上槽位名，宿主仍然判定为「换了模型」；改为回显**展示名**
  （`DISPLAY_BY_SLOT[槽位]`），与宿主记录的模型一致，swapped 不再出现
- 只替换响应体里的 `"model":"default"`，不改请求、不改用量

## 0.2.64 — 2026-12-07

**修（路由记录里显示「实际 default，很可能换成了别的模型」）**

- Marvis 上游对同一槽位回的 `model` 常常是 `"default"`（它只表示「按默认路由答的」），
  插件原样透传，宿主拿它和请求的模型名一比就标成 swapped —— 实测内容仍来自请求的模型
- 现在按 OpenAI 兼容层惯例**回显请求的模型名**：只替换 `"model":"default"` 这一种字面量，
  其余原样通过；流式按行缓冲，跨 chunk 断开的行先攒着，不会替换到半个 JSON
- 只影响响应体里的展示字段，不改上游请求，也不改用量统计

## 0.2.63 — 2026-12-07

**修（仓库元信息还指向上游）**

- `package.json` 的 `repository` / `bugs` / `homepage` 原来指向 `MYCF711/magpie-marvis`，
  改为本仓库 `try2223/magpie-marvis-2api`（npm 卡片、issue 链接才不会跳错）
- `docs/install.md` 与 README 里的 zip 示例版本号对齐到 0.2.63

## 0.2.62 — 2026-12-07

**文档（README 补齐首次使用者会卡住的地方）**

- 新增「快速开始」四步（装插件 → 配出票 → 登录 → 验证），并注明 **`.tgz` 装不上**
  （`magpie plugin add xxx.tgz` 报 `exports no OpenCode plugin function`）
- 补命令行登录 `magpie plugin login marvis`（原来只写了图形界面路径）
- 新增「多账号」一节：`accounts add`、在岗/待命、以及启用禁用只能改
  `logins.json` 的 `"on"` 再重启
- 「已知边界」补两条：**一个 qimei36 只给一台机器用**；Claude / GPT 槽位可能回落到
  DeepSeek，以响应体的 `model` 为准
- 开头注明本仓库基于 MYCF711/magpie-marvis 0.2.57 修复；NOTICE 补上上游署名

## 0.2.61 — 2026-12-07

**文档（新增「在已有的 magpie 上装这个插件」）**

- 新增 `docs/install.md`：装插件 → 配出票（Windows 放 native/ 或跑出票服务）
  → 取 qimei36 → 登录 → 验证 → 接路由 → 日常维护与故障对照
- README 的安装/边界处加上指向它的链接

## 0.2.60 — 2026-12-07

**改（提供可直接下载的成品包）**

- 包名改为 `magpie-marvis-2api`（npm 上 `magpie-marvis` 已被上游占用），
  `registry-entry.json` 与发布脚本同步
- Release 现在附两个成品包：`magpie-marvis-2api-<版本>.zip`（解开后直接
  `magpie plugin add <目录>`，不需要 git 与 npm）和 `npm pack` 的 `.tgz`
- 未配置 `NPM_TOKEN` 时 npm 步骤只记警告、不再让发版变红；成品包由 zip/tgz 提供
- README 安装说明列出三种方式：npm / `github:` / 本地 zip 目录

## 0.2.59 — 2026-12-07

**修（对话一律 4100404：uskey 是随机字节，上游 11-17 起要求现算）**

- 上游 2026-11-17 16:42 起校验 `Ual-Access-MarvisExt.uskey` 必须按**本次请求的 bus_info** 用 Beacon/Qimei SDK 现算；随机值一律 403 `{"code":4100404}`，发布后 7 小时即失效
- 新增 `MARVIS_USKEY_URL`（默认 `http://127.0.0.1:4617/uskey`）：把 bus_info 交给本机出票服务现签真票，Linux 上也能用（qemu 跑 aarch64 的 libqimei.so），不需要 Windows 的 4 个 DLL
- `marvisExt()` 现在按请求拼 bus_info（agentTag / conversationId / responseId / scene / model / nonce / openid，字段顺序不可改），uskey 与 nonce 每次重算
- 每次请求生成新的 conversation/response id，model 取自请求体；场景从写死的 `preload_summary` / `auto_discovery` 改成真实客户端的 `agent_chat` / `main`
- `qimei36()` 在本机没有 native/ 时改为向出票服务取值：它与 uskey 必须来自同一台设备，原来返回空串会整条字段漏发

## 0.2.57 — 2026-11-17

**改（4100404 风控的提示说清区别，issue #68）**

- 原来的文案只说「通常是一次性 uskey 用完了，重试即可」，但实测会出现**持续**的 4100404：同一设备/出口的
  4 个账号、11 个模型全部 `{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}`，换账号、换 UA 都一样
- 新的文案把两种情形分开：偶发一次 = 宿主重试即可；连续每次都这样 = 设备/出口被风控，停几分钟、别并发、或换出口（换账号没用）
- 状态码仍是 503 + `risk_blocked`（可重试语义不变，宿主重试逻辑不受影响）

## 0.2.56 — 2026-11-17

**修（发给上游的 UA 可能变成 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0`）**

- 模型网关要求 UA 是 Marvis agent 自己的 `AsyncOpenAI/Python 2.32.0`（换成浏览器/magpie 的 UA 会被 4100404 风控）
- 合并 magpie 传进来的头时按**原样**赋值，magpie 若用小写 `user-agent` 传自己的 UA，两处同名头会被 Headers 用逗号连成一条
