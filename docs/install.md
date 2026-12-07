# 在已有的 magpie 上装这个插件

> 前提：**magpie 已经装好并在跑**（`magpie --version` 能出版本）。
> 下面只讲这个插件本身：装、配出票、登录、验证。

---

## 0. 这个插件缺什么、需要你补什么

```
插件本体        装上去就有（额度、模型列表、8 个模型、首行改写都在里面）
登录态          你自己 QQ/微信 登录一次（30 天，自动续）
出票            ← 唯一需要动手的地方：上游要求 uskey 每次请求现算
qimei36         ← 从一台真跑过 Marvis 客户端的机器上取一次
```

搞定后：额度可见、模型可选、对话能通、每日额度 1000 万计费 token。

---

## 1. 装插件

```bash
# ① 下载 Release 里的 zip，解开指向目录（不需要 git、不需要 npm 账号）
unzip magpie-marvis-2api-0.2.73.zip -d ~/magpie-marvis-2api-0.2.73
magpie plugin add ~/magpie-marvis-2api-0.2.73

# ② 直接从 GitHub
magpie plugin add github:try2223/magpie-marvis-2api
```

> ⚠ 别用 `.tgz`：`magpie plugin add xxx.tgz` 会报
> `exports no OpenCode plugin function`，它把压缩包当 JS 读了。

```bash
magpie plugin list
# magpie-marvis-2api  on
#   marvis (腾讯 Marvis TENCENT, 8 models)  not signed in
```

---

## 2. 配出票（二选一）

### 方式 A：Windows 这台机器直接出票

把 Marvis 客户端里的 4 个文件复制到**插件目录**下的 `native/`：

```
%ProgramFiles%\Tencent\Marvis\Application\<版本>\win32-native\
  beacon_napi.node
  beacon_wrapper.dll
  beacon_sdk.dll
  qimei.dll
```

```powershell
mkdir <插件目录>\native
copy "C:\Program Files\Tencent\Marvis\Application\<版本>\win32-native\*" <插件目录>\native\
```

拷完就结束，**不用配任何环境变量**，插件自己调 SDK 出票。

### 方式 B：跑一个出票服务（Linux / 容器 / NAS）

magpie 和客户端不在同一台机器时走这条。接口只有两个端点，说明见
[uskey-service.md](./uskey-service.md)，仓库自带参考实现
`examples/uskey-service/`。

```bash
export MARVIS_QIMEI36=<36 位，见第 3 节>
export MARVIS_MINT_CMD="<你的出票命令>"
python3 examples/uskey-service/uskey_service.py     # 只听 127.0.0.1:4617
```

然后告诉 magpie 去哪儿要票：

```bash
systemctl edit magpie
# [Service]
# Environment=MARVIS_USKEY_URL=http://127.0.0.1:4617/uskey
systemctl daemon-reload && systemctl restart magpie
```

自检：

```bash
curl -s http://127.0.0.1:4617/health      # {"ok":true,"qimei36":true}
curl -s http://127.0.0.1:4617/qimei36     # {"ok":true,"qimei36":"ae4d…"}
```

---

## 3. 取 qimei36（只能从真机，取一次）

设备级常量，不是账号级。在一台装过 Marvis 客户端并登录过的机器上找：

```
Windows   %APPDATA%\Tencent\Marvis\electron_data\IndexedDB\...\*.log
Android   应用私有目录的 IndexedDB
模式      .qimei36"$<36 位十六进制>
```

> **红线**：一个 qimei36 只给一台机器用。两台同时用会互相踩 ——
> 表现是「刚还能用，突然所有请求 403 4100404」。

---

## 4. 登录

```bash
magpie plugin login marvis
```

```
1. Marvis 账号（浏览器登录）      ← 本机有桌面，自动开浏览器
2. Marvis 账号（粘贴回调地址）    ← 服务器 / 容器 / 无显示环境
3. 从本机 Marvis 导入（需已安装）  ← 仅 Windows
```

选 **2** 时它打印一条 `https://…/portal#/login?...`：

```
① 任意浏览器打开（手机也行），手机号 + 滑块 + 验证码登录
② 跳转到 http://127.0.0.1:<port>/auth/callback?code=…&state=…（打不开，正常）
③ 把地址栏整条 URL 粘回 magpie
```

> 登录页只有手机号，没有邮箱/密码入口。

成功后：

```bash
magpie accounts
# ● marvis  账号1  令牌用量 24% (2,434,217 / 10,000,000)  ↻13h
```

---

## 5. 验证

```bash
magpie quota                # 额度
magpie plugin list          # 8 models + signed in
```

打一发（端口和 key 换成你自己的）：

```bash
curl -s http://127.0.0.1:3424/v1/chat/completions \
  -H "Authorization: Bearer <magpie key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"marvis/deepseek-v4-1-flash-261017",
       "messages":[{"role":"user","content":"hi"}],"max_tokens":16}'
```

**8 个模型**：

```
deepseek-v4-1-flash-261017              1M
deepseek-v4-1-flash-261017-antidowngrade
deepseek-v4-flash-ga-260731             1M
hy3                                     1M
claude-sonnet-4-6 / claude-opus-4-6     这两个可能回落到 deepseek，看返回体的 model
gpt-5.4-2026-03-05
HY-Vision-2.0-instruct                  32K
```

---

## 6. 接进路由组（可选）

```bash
# 面板 → 路由组 → 把 marvis/<模型> 加进去
magpie web                     # 打开面板
```

多账号：`magpie accounts add marvis` 再登一个。
启用/禁用某个账号没有 CLI，改 `~/.config/magpie/logins.json` 里那条的 `"on"`，重启 magpie 生效。

---

## 7. 日常维护

| 事项 | 说明 |
|---|---|
| 令牌 30 天 | `refresh` 成对轮换，旧 token 立刻失效。**同一账号只能一处持有**，两处会互相顶掉 |
| 额度 | 每号每天 1000 万**计费** token；缓存读取不计费，输入输出各五折 |
| uskey | 一张票只能用两次，插件每次请求现签 |
| 上游变更 | 协议一变就 403 4100404，提 issue |

---

## 故障对照

| 现象 | 先查 |
|---|---|
| 一发对话 `4100404` | 出票通不通（`/qimei36` 有值吗）、`MARVIS_USKEY_URL` 设没设 |
| 时好时坏 | 两台机器是不是用了同一个 qimei36 |
| `invalid_api_key` | `plugin-auth.json` 里有同名的旧条目，删掉多余的再重启 |
| 401 `登录态过期` | 别给 `/v1/chat/completions` 加 UAL 签名，那是 `/v3/*` 的事 |
| `exports no OpenCode plugin function` | 用 `.tgz` 装了，换 zip 解开的目录 |
| `sign-in gave no key` | 插件 authorize 没返回 `key`；本仓库已修，别自行改 |
| `502 context_overflow` | **正常**：上游拒收这一发，插件已交给宿主换下一个 provider |
| `400 max input token error` | 上游输入上限；插件的 0.2.67 起会翻成 502 并降级。若每个请求都 400，说明对话确实超长 |
