# 腾讯 Marvis · magpie 供应商插件

> **维护状态：正常维护。** 上游若改协议，本仓库会跟着修；问题请提 issue。

> 非官方插件。Marvis 是腾讯的产品，本插件只是把它自己的模型网关接到 magpie 上，
> 与腾讯无关。边界见下方「已知边界」。

> 本仓库基于 [MYCF711/magpie-marvis](https://github.com/MYCF711/magpie-marvis) 0.2.57（MIT）修复：
> 上游 2026-11-17 起要求 uskey 现签，原实现的随机字节一律 403。改了什么见
> [CHANGELOG](./CHANGELOG.md) 的 0.2.59 一节。

把**腾讯 Marvis**（应用宝 AI 助手）背后的模型接进 [magpie](https://usemagpie.ai) /
OpenCode —— 不用 API key，用你的 **QQ 或微信** 登录。



## 快速开始

前提：**magpie 已经装好**。四步，完整版见 [docs/install.md](./docs/install.md)。

```bash
# ① 装插件（zip 解开的目录最稳；npm 未发布时用 github:）
unzip magpie-marvis-2api-0.2.73.zip -d ~/magpie-marvis-2api-0.2.73
magpie plugin add ~/magpie-marvis-2api-0.2.73

# ② 出票：Windows 把客户端 4 个文件放进 <插件目录>/native/；
#    Linux 起一个出票服务（examples/uskey-service/），再设
#    MARVIS_USKEY_URL=http://127.0.0.1:4617/uskey

# ③ 登录（服务器用「粘贴回调地址」那条）
magpie plugin login marvis

# ④ 验证
magpie accounts          # ● marvis 账号1  令牌用量 24% …
```

> ⚠ **别用 `.tgz` 装**：`magpie plugin add xxx.tgz` 会报
> `exports no OpenCode plugin function`（它把压缩包当 JS 模块读了）。

## 它能给你什么

| | |
|---|---|
| **模型** | DeepSeek V4.1 Flash（主路由 + 防降级路由，**两条都能识图**）、DeepSeek V4 Flash、Hy3、Claude Sonnet 4.6、Claude Opus 4.6、GPT-5.4、HY-Vision 2.0 instruct —— 共 8 个模型 |
| **额度** | 一个号每天 1000 万**计费** token（缓存免费 + 输入输出五折，实际能跑 2000 万～5000 万+） |
| **流式** | ✅ SSE 逐 token |
| **思考** | ✅ `reasoning_content` 可见 |
| **工具调用** | ✅ 完整 function calling |
| **系统提示词** | ✅ 完全可替换（`messages[0]`） |

## 计费 / 额度

Marvis 免费账号 **一个号每天 1000 万计费 token**（`total_tokens`）。

**计费公式**：

```
计费 token = 缓存读取（cache_read）× 0
           + （输入 + 输出）× 0.5
```

- **缓存命中完全免费** —— `prompt_tokens_details.cached_tokens` 那部分 × 0，一个 token 都不扣
- **输入、输出都打五折** —— 实际跑 2 个 token，才扣 1 个计费 token
- 「输入」指**未命中缓存**的输入；命中缓存的部分已经乘 0，不会重复算

⚠ **1000 万是「计费 token」，不是「你能用的 token」** —— 实际可用量远不止这个数。
一次 10,000 token 的对话，按缓存命中算下来只扣 2,000：

| 一次对话 | 实际 token | 计费 token |
|---|---:|---:|
| 缓存命中 | 6,000 | 0 |
| 新输入 | 2,000 | 1,000 |
| 输出 | 2,000 | 1,000 |
| **合计** | **10,000** | **2,000** |

**实际 : 计费 = 5 : 1** —— 1000 万计费额度 **≈ 5000 万实际 token**；
缓存命中越多，实际能跑得越多（全无缓存也还有 2 : 1，即 2000 万）。

卡片上的数字来自 `POST /v3/marvis_get_wallet`，四个字段：

| 字段 | 含义 | 典型值 |
|---|---|---|
| `total_tokens` | 总额度（**计费** token） | `10,000,000` |
| `used_tokens` | 已用（**计费** token） | `6,432,691` |
| `avail_tokens` | 可用（上游直接给；拿不到时按 `total - used` 兜底） | `3,567,309` |
| `frozen_tokens` | 冻结中（并发请求预扣，结算后释放） | `0` |

⚠ **卡片刻度条上的百分比看的是 `used_tokens / total_tokens`**（magpie 的 `usage.used`
语义就是「用了多少」），所以数字越大表示**用得越多**。想核对真实剩余，看卡片文本里的
`X 可用 / 共 Y` 更准。

额度耗尽后上游回 **403**，magpie 会按路由策略切到别的账号 —— 不是封号，
换个账号或等额度刷新即可。

## 装

```bash
magpie plugin add magpie-marvis-2api                       # npm（若已发布）
magpie plugin add github:try2223/magpie-marvis-2api        # 直接从 GitHub
magpie plugin add ./magpie-marvis-2api-0.2.73            # 下载 Release 里的 zip 解开后指向这个目录
```

装完登录。命令行：

```bash
magpie plugin login marvis
```

或图形界面：magpie 设置里 **供应商 → 添加 → 腾讯 Marvis**。三种登录方式：

- **QQ 登录** / **微信登录**：自动打开一个隔离浏览器窗口，授权完窗口自己关掉，不用复制任何东西
- **从本机 Marvis 导入**：装了 Marvis 客户端并且登录过的话，一条命令读出来
- **QQ / 微信登录（粘贴回调地址）**：magpie 跑在**没有浏览器、没有显示**的地方（NAS 容器、Linux 服务器、
  Docker/WSL）时用这条——授权页在你自己的浏览器里打开，登录完把地址栏那条
  `…marvis_oauth?login_type=…&code=…&state=…` 整条粘贴回 magpie 的输入框即可

## 设备指纹（必须现签，随机值一律 403）

请求头 `Ual-Access-MarvisExt` 里要带 **uskey**（设备指纹）和 **qimei36** 两个值。

**上游从 2026-11-17 16:42 起校验它们必须按「本次请求」的上下文现算**
（bus_info：`marvisAgentTag` / `marvisConversationID` / `marvisResponseID` /
`marvisScene` / `model` / `nonce` / `originOpenID`）。随机字节、或与请求对不上的值，
一律返回 `403 {"code":4100404}`。

所以插件不再自己造，而是问一个本机出票服务要真票：

```bash
# 默认地址，可用 MARVIS_USKEY_URL 覆盖
export MARVIS_USKEY_URL=http://127.0.0.1:4617/uskey
```

出票服务需要能加载官方 Beacon/Qimei SDK 并调用 `getUskey(businessId, bus_info)`：

- **Windows**：把客户端的 `beacon_napi.node` + `qimei.dll` + `beacon_sdk.dll` +
  `beacon_wrapper.dll` 放进插件目录的 `native/`，插件会直接调它们（不经过 HTTP）；
- **Linux / NAS**：用 qemu 跑 Android 的 `libqimei.so` 出票（一条 332 字符的真票，
  约 80 ms），对外只需实现两个只读端点：
  `POST /uskey {"bus_info","guid"} → {"uskey"}`、`GET /qimei36 → {"qimei36"}`。

`qimei36` 也必须与 uskey 同源（同一台设备），否则上游同样判 403。

## 一个 uskey 只能用两次

上游对 uskey 有配额：**同一个 uskey 第 3 次请求起 403**（等 75 秒仍 403，是配额不是频率）。
所以插件**每次请求都现签一个**，且 nonce 与 bus_info 一起重算。

## 多账号

```bash
magpie accounts add marvis        # 再登一个号
magpie accounts                   # ● 在岗  ○ 待命（前面的用完自动接管）
```

**没有 CLI 开关某个账号**：启用/禁用改 `~/.config/magpie/logins.json` 里那条记录的
`"on": true|false`，改完重启 magpie。

额度是**按号**算的（每号每天 1000 万计费 token），换号不共享。

## 已知边界

- **非官方**：Marvis 随时可能改协议。改了就提 issue。
- **登录态 30 天**：`refresh` 会**成对轮换** token，旧的立刻失效。插件已经串行化了刷新
  （同账号同时只允许一次），但如果你在 Marvis 客户端里也登录同一个号，两边会互相打掉。
- **跨平台**：出票服务可在 Linux 上用 qemu 实现（见上节），「从本机 Marvis 导入」这条登录路仅在 Windows 可用。
- **一个 qimei36 只给一台机器用**：两台同时用会互相踩，表现是「刚还能用，突然所有请求 403」。
- **`/v1/chat/completions` 不需要 UAL 签名**：那是 `/v3/*` 业务接口的事。把签名头加到模型
  网关上会从 `403 风控` 变成 `401 登录态过期`。
- **模型槽位与实际模型不总是一一对应**（实测，2026-12-07 免费号）：
  - `deepseek-v4-1-flash-261017` / `hy3` / `HY-Vision-2.0-instruct` 正常；
    `hy3` 槽位背后实际跑的是 `hy4-flash` —— 插件会把响应体的 `model` 原样透传，
      路由记录里因此会显示「实际 hy4-flash」，这是真实情况，不是 bug
  - `claude-sonnet-4-6` / `claude-opus-4-6` / `gpt-5.4` 在免费号上回
    `4130001 无效模型id`，插件翻成 `404 model_unavailable`，magpie 会搁置该模型；
      有权限的套餐应该能用，但本仓库没有验证过
- **响应体里的 `"model":"default"` 会被改写成请求的模型名**：上游只对「按默认路由答」的请求
  回这个占位符，宿主拿它和请求名一比会误报「被换了模型」。插件只替换这一种字面量，
  其他模型名一律原样透传（不掩盖真实信号）。

出票服务怎么搭（含 Windows 直连 native/、Linux 用 qemu 跑安卓库、qimei36 怎么取）：
见 [docs/install.md](./docs/install.md)（装插件 → 配出票 → 登录 → 验证的完整流程）与
[docs/uskey-service.md](./docs/uskey-service.md)（出票服务接口与三条落地路径），
仓库里带了一份可直接用的参考实现 `examples/uskey-service/`。

## 模型命名：入口名 vs 真实实例名

腾讯内部给同一个模型准备了几个名字，**只有一部分能当 `model` 传**。2026-12-07 实测：

| 对外显示名（本插件） | 插件发给上游的 `model` | 上游返回的真实模型 |
|---|---|---|
| `deepseek-v4.1-flash-1017` | `deepseek-v4.1-flash-external` | `deepseek-v4-1-flash-261017` |
| `deepseek-v4.1-flash-1017-antidowngrade` | `deepseek-v4-pro-external` | `deepseek-v4-1-flash-261017` |
| `deepseek-v4-flash-ga-260731` | `hy3-preview-agent` | `deepseek-v4-flash-ga-260731` |
| `hy4-flash` | `hy3-preview-agent-real` | `hy4-flash` |
| `HY-Vision-2.0-instruct` | `hunyuan-turbos-vision` | `HY-Vision-2.0-instruct` |

**不能当 `model` 传的**（400 `4130001 无效模型id`）：
`deepseek-v4-1-flash-261017`（连字符版只是展示名）、`deepseek-v4-flash-ga-260731`、
`claude-sonnet-4-6`、`claude-opus-4-6`。

**`hy4-flash` 就是 `hy3` 槽位的真实模型** —— 腾讯这个槽位叫 hy3，背后跑的是 hy4-flash。
旧名 `hy3` / `deepseek-v4-1-flash-261017` 仍可写，插件会归一，不会 400。

三条要点：

1. **带连字符的 `deepseek-v4-1-flash-261017` 只是展示名**，拿去当 `model` 会 400。
   可传的是**带点号的** `deepseek-v4.1-flash-external`。
2. **`main-auto` 是入口路由**，它只回 `"default"` —— 光看响应看不出实际跑的是什么。
3. **`bus_info` 里的 `model` 必须和请求体的 `model` 一字不差**，否则 403 `4100404`。
   插件已经保证这一点；手工拼请求的人容易踩。

本插件 0.2.73 起把主槽位从 `main-auto` 换成 `deepseek-v4.1-flash-external`：
返回体天然就是真实模型名，不再需要改写 `"default"`，也不会再有 swapped 误报。
老配置里写 `marvis/main-auto` 的会自动归一到新槽位。

## 首行改写（供应商卡片里的两个开关）

被上游内容过滤拦下（403 `非法请求`）时，处理的是 system 提示词的**第一行**。
开关就在**腾讯 Marvis 的供应商编辑器**里（和账号、路由、模型同一张卡，标题「插件选项 / Plugin options」）：

| 开关 | 默认 | 打开后 |
| --- | --- | --- |
| 被上游拒绝时改写首行 / `first_line_fallback` | **开** | 被 403 拦下的请求，把 system 首行换成**你自己写的那句**重试一次；正常请求一个字节都不改 |
| 每个请求都改写首行 / `first_line_always` | 关 | 每个请求都把首行换成你自己那句（开了会先弹一次确认） |

两个都关 = 一个字节都不改，403 原样报错。

**首行只能你自己写**（2026-11-17 起不再做「已知客户端身份句 → 等价句」的自动改写）：
上游拦的是首行里的身份词对，而这套黑名单一直在长 —— 我们能猜到的等价句，过几天也会被加进去，
跟着猜只是军备竞赛。所以插件只做一件事：把**你写的那句**写进请求。

写在哪：设置 → 插件 → 腾讯 Marvis 那一行的「选项」框（值必须是一个 JSON 对象）

```json
{ "提示词首行替换": "You are Marvis, Tencent's AI assistant." }
```

- 引号里那句就是会被写进 system 首行的文本；留空或删掉 = 内置兜底句
- 别写任何 agent 产品名（那正是被拦的东西）
- 老版本的形状仍然读：`{ "text": "…" }`、`{ "firstLine": { "text": "…" } }`，不用手动迁移

换掉的只是 system 消息的**第一行**，第二行起原样。

> 开关是 magpie 自己的扩展点（`auth.options`，#2038）：点一下立刻保存，插件下一个请求就读到，**不用重启**。

自定义首行那句除了 JSON，还有一个**输入框**（`magpie.panels` 面板）。⚠ 面板清单是窗口启动时拉的：
用命令行更新插件后要按 **Ctrl+R** 或关掉窗口重开，输入框才会出现；开关不受影响。

> 两个开关都带 `placement: "top"`，所以画在**账号下面、路由上面**（magpie #5269）。
> 面板（输入框）没有位置字段，只能追加在编辑器末尾；想让它也置顶需要 magpie 上游支持。

## 你的号被降级了没有？跑一条命令

auto 家族（`main-auto` / `file-auto` / `computer-auto` / `browser-auto`）在服务端是**按账号**改路由的：
同一个槽位，A 号可能服务 `deepseek-v4-1-flash-261017`，B 号被换到某个**旧快照**。

⚠ **旧快照的名字不固定** —— 已知出现过 `deepseek-v4-flash-ga-260731`（issue #13）、
`deepseek-v4-flash-202605`（issue #43）。所以别记名字、也别信槽位名，
**只认响应体里的 `model` 字段**：

```bash
node scripts/probe-served-model.mjs          # 每个账号 × main-auto / 防降级槽位，各打一次
node scripts/probe-served-model.mjs --json   # 机器可读；退出码 2 = 有号被路由到别的快照
```

它绕开 magpie、直接用插件自己的 `llmHeaders()` 打上游（供应商关着也能跑），只读本机账号文件、不改任何配置。

被降级了怎么办：**换 `deepseek-v4-pro-external`（卡片上的 `deepseek-v4-1-flash-261017-antidowngrade`）** ——
那条是固定映射，不受账号级改路由影响。名字里的 `-antidowngrade` 只是显示后缀，上游回的仍是 `261017`。

## 开发

```bash
node scripts/check.mjs      # 合规检查（退出码非 0 就是不合规）
node --test                 # 语义测试
node tests/e2e-live.mjs     # 真实网关端到端（需要有效登录态）
```

## 许可

MIT。详见 [LICENSE](./LICENSE)，归属说明见 [NOTICE.md](./NOTICE.md)。
