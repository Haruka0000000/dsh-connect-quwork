# dsh-connect-quwork

把本机 **QuWork**（`quwork-desktop`，同样是基于 DeepSeek Harness 的客户端）里已经登录的模型
接入当前的 DeepSeek Harness，并自动完成 QuWork 的**每日签到**（领取积分）。

> 走这条路由的每次请求都**扣 QuWork 账号积分**。
>
> ⚠️ **这是非官方插件**，与 QuWork、DeepSeek 官方均无关系。它复用你**本机已登录** QuWork 客户端的
> 凭据去调用 QuWork 的接口。请自行确认这符合你与 QuWork 的服务条款；账号风险自负。
>
> 实测消耗（连续做重活时）：签到领到的 100 积分，大约十来分钟的重活就会烧掉
> （经验值：约 15 次请求 / 80 积分）。用 `/quwork` 随时看余额；重活建议换回别的路由。

> ⚠️ 如果你在 GUI 里把某个会话的模型切成 `qurwork/...`，**那个会话的每一轮都在花 QuWork 积分**，
> 而且切模型是按会话记的，不会自动切回来。用完记得切回去。

## 前置条件

| 条件 | 说明 |
|---|---|
| 已安装 DeepSeek Harness | 桌面版或 `dsh web` |
| 已安装并登录 QuWork 客户端 | 插件要读它留在本机的会话与模型密钥 |
| Node.js 22.19+ 或 24+ | DSH 自带运行时即可 |

插件**不会**自己登录 QuWork，也不保存任何账号密码——它只读 QuWork 已经写在本机的凭据文件。

## 它读本机的哪些文件

| 文件 | 用途 |
|---|---|
| `~/.qurwork-desktop-dsh/.dsh/.credentials.yaml` | 读 `QURIVS_LLM_API_KEY`（模型密钥） |
| `%APPDATA%/qurwork-desktop/qurwork-desktop.sqlite` | 读 `auth_session` 表里的登录 token（签到用） |

两者都**只读**，不会被修改。读到的模型密钥会写进 DSH 自己的凭据库（`QURWORK_LLM_API_KEY`），
不落在插件配置里。

## 它做什么

| 功能 | 实现 |
|---|---|
| 注册 `qurwork` 模型路由 | `lib/adapter.js` 实现 OpenAI chat-completions（SSE）适配器，`ctx.llm.registerAdapter(['qurwork'], …)`；端点 `https://llm.quwork.cn/v1` |
| 自动同步模型密钥 | 读 QuWork 的 `~\.qurwork-desktop-dsh\.dsh\.credentials.yaml` 里的 `QURIVS_LLM_API_KEY`，写进本 harness 凭据库 `QURWORK_LLM_API_KEY`（配置文件里不落明文，换了 Key 自动更新） |
| 每日自动签到 | 读 QuWork 的 `qurwork-desktop.sqlite`（`auth_session` 表）里的登录 token，调 `daily-reward/status` 与 `daily-reward/claim`，按服务端 `next_refresh_at` 排下一次 |
| **QuWork 模型下显示余额** | `lib/client.js` 挂到 `conversation.composer.dock`，只在当前会话选择 `qurwork` 模型时显示 `QuWork 1234.56 · 连续 2 天`（数字是你自己的余额）；点一下展开签到详情，显示期间每 60 秒刷新 |
| 图片输入 | 走 DSH 附件服务 `attachments.readImageRequest` 取像素（自动缩到长边 1568、重编码），转成 data URL 真发给支持图片的模型 |
| `/quwork` 命令 | 显示登录状态、积分余额、最近一次签到；`/quwork checkin` 立即签到 |

## 余额显示

余额读数**只在当前会话选择 `qurwork` 模型时出现**：

- 用户刚在模型选择器里切到 QuWork、还没发消息时，就会立即显示。
- 切到任何其他 provider（包括 DeepSeek 官方、Zhipu、AutoClaw 等）时立即消失。
- 隐藏时不会请求余额接口，也不会继续轮询；切回 QuWork 才重新开始每 60 秒刷新。

实现上读取 DSH 官方的 `modelSelection` 投影，`next`（待使用的新选择）优先于 `lastUsed`（上一次请求用过的选择），与模型选择器自身的显示口径一致。

余额读数只在**本机**可见，数据来自宿主侧的只读路由 `/plugins/dsh-connect-quwork/balance`：

```json
{"ok":true,"signedIn":true,"total":1234.56,"permanent":1234.56,"limited":0,
 "consecutiveDays":2,"lastResult":"already_claimed","nextRefreshAt":0,
 "expiresAt":0}
```

> 上面是**示例数据**，`nextRefreshAt` / `expiresAt` 是 Unix 秒/毫秒时间戳，实际值由你的账号决定。

读数会随状态变色：绿色 = 正常、橙色 = 登录过期、灰色 = 未连接。界面半侧不接触任何凭据，只读这一个数字接口。

该路由有四道防护（已实测）：

| 请求 | 结果 |
|---|---|
| 正常本机 GET | 200 + 数据 |
| 伪造外部 `Origin` | **403** |
| 伪造外部 `Host` | **403** |
| 非 GET 方法 | **405** |

## 使用

1. 装好插件后，模型选择器里选 **QuWork** 下的模型。
2. 输入 `/quwork` 查看状态：

```
👤 已登录 QuWork，登录有效期至 <日期>
💰 积分余额：1234.56
📌 最近一次签到：✅ 今天已签到
   时间：2026-11-29 23:45
   已连续签到 1 天
   今日积分：100
   下次可领：2026-11-30 00:00
```

3. `/quwork checkin` 手动触发一次签到（接口幂等，已领过只会提示"今天已签到"）。

## 模型目录（12 个对话模型）

| 模型 | 图片 | 思考档位 |
|---|---|---|
| DeepSeek-V4.1-Flash (`deepseek-flash`) | ✅ | off / low / high / max |
| DeepSeek-V4-Pro (`deepseek-v4-pro`) | — | off / low / high / max |
| DeepSeek-V4-Flash (`deepseek-v4-flash`) | — | off / low / high / max |
| GLM-5.3-Flash (`glm-5.3-flash`) | ✅ | off / low / high / max |
| GLM-5.2 (`glm-5.2`) | — | off / low / high / max |
| Kimi-K2.7-Code (`kimi-k2.7-code`) | — | 不可调 |
| Kimi-K3 (`kimi-k3`) | — | 不可调 |
| Qwen3.8-Max (`qwen3.8-max`) | — | off / low / high / max |
| Qwen3.8-Flash (`qwen3.8-flash`) | ✅ | off / low / high / max |
| Qwen3.7-Plus (`qwen3.7-plus`) | ✅ | off / low / high / max |
| MiniMax-M2.5 (`MiniMax-M2.5`) | — | 不可调 |
| Doubao-Seed-2.0-Code (`Doubao-Seed-2.0-Code`) | — | 不可调 |

上下文/输出上限、是否支持图片取自 QuWork 的远程模型配置缓存。

## 思考开关是怎么定的（对照实验）

对网关直接发请求，只看**推理增量有没有归零**，不信模型自己怎么说：

| 请求里带的字段 | deepseek-flash | deepseek-v4-pro | glm-5.3-flash | qwen3.8-flash |
|---|---|---|---|---|
| 什么都不带 | 56 字 | 67 字 | 82 字 | 145 字 |
| `thinking:{type:disabled}` | **0** | **0** | 3 | **0** |
| `reasoning_effort:"off"` | **HTTP 400** | **HTTP 400** | 400 | 400 |
| `enable_thinking:false` | 63 字 | 71 字 | 74 字 | **0** |

结论：

- **关思考用 `thinking:{type:"disabled"}`**。
- `reasoning_effort:"off"` 会被上游**直接拒绝**（`value off is invalid`），所以适配器从不发它。
- `enable_thinking:false` 只对 qwen 有效，对 deepseek/glm 无效。
- **kimi-k3 在网关后端其实是 Claude**（报错里出现 `Claude thinking budget`），任何开关都不理会，所以不声明档位。
- glm-5.3-flash 关思考后仍残留 3 个字符，是上游行为，不影响使用。

## 已验证

适配器单测（`accept-quwork.mjs`，全部 PASS）：

- 思考开关：deepseek-flash 默认 64 字 → off **0 字**；qwen3.8-flash 102 字 → off **0 字**；答案都正确
- 图片（用户贴在消息里的）：给一张「左红圆、右蓝方块」的测试图，两个模型都准确说出 *"Left: red circle, Right: blue square"*
- 纯文本模型（kimi-k3）带图 → 明确报 `UNSUPPORTED_INPUT`，不悄悄丢图
- 工具调用：`get_time({"timezone":"Asia/Shanghai"})`，`finish=tool-calls`

工具结果里的图片（`accept-tool-image.mjs`，全部 PASS）：

- 模拟 DSH 的 `read_image`（图片在 **tool 消息**里，不在 user 消息里）→ deepseek-flash 准确回答 *"red circle on the left, blue square on the right"*

余额显示门槛（`test-model-gate.mjs`，全部 PASS）：

- 待使用的 `next` 是 `qurwork` → 显示（即使 `lastUsed` 还是别的 provider）
- 待使用的 `next` 是其他 provider → 立即隐藏（即使 `lastUsed` 还是 `qurwork`）
- 没有待使用选择时回退到 `lastUsed`；两者都没有则隐藏
- 投影缺失或 provider 非法时隐藏，不报错
- 轮询 effect 位于内层余额组件，外层门槛返回 `null` 时不会挂载它

DSH 内端到端：

- `qurwork/qwen3.8-flash` 与 `qurwork/deepseek-flash` 均返回真实回答
- 子代理在 `qurwork/deepseek-flash` 上用 `read_image` 读测试图 → 答「左边是红色圆形，右边是蓝色正方形」
- `/quwork` 命令在 DSH 会话里实际执行成功，输出登录状态、余额、签到记录
- **自动签到实测**：观察 `nextRefreshAt` 为次日 00:00；00:01:30（刷新点后 90 秒）插件**在无人干预下自动领取**，`lastResult` 从 `already_claimed` 变为 `claimed`、`granted:100`、连续天数 +1，账号余额同步增加 100

## 状态文件

`%USERPROFILE%\.dsh\.quwork-auto-checkin.json`：

```json
{
  "points": 100,
  "consecutiveDays": 1,
  "claimed": true,
  "nextRefreshAt": 1795968000,
  "lastAttemptAt": "2026-11-29T15:45:24.875Z",
  "lastResult": "already_claimed"
}
```

`lastResult` 取值：`claimed`（本次领取成功）、`already_claimed`（今天已领）、`not_claimable`、
`claim_rejected`、`token_expired`（登录过期，需在 QuWork 里重新登录）、`no_token`（QuWork 未登录）、`error`。

## 目录

```
package.json        # name / main / dsh.bundle.patch
cordis.patch.yml    # 只插入本插件一行
lib/host.js         # 密钥同步 + 签到调度 + /quwork 命令 + 余额路由
lib/adapter.js      # OpenAI 兼容流式适配器（文本 / 推理 / 工具调用 / 图片）
lib/client.js       # 界面半侧：仅 qurwork 模型下显示余额胶囊
icon.svg
README.md
```

## 安装（详细）

1. 把本目录整体放到一个固定位置，例如 `F:\DeepSeek Harness\dsh-plugins\dsh-connect-quwork`。
2. 在 DSH 里用插件管理器安装这个**目录**（不是压缩包）。
3. 重启 DSH 或刷新页面。

装好后在模型选择器里应能看到 **QuWork**。

> 用**包名**安装，不要填 GitHub 地址——从 GitHub 直接装的插件拿不到更新提示。

### 生效方式

| 改了哪里 | 怎么生效 |
|---|---|
| `lib/host.js`、`package.json`、`cordis.patch.yml`、`locale/*.json` | **彻底退出 DSH 再启动**（宿主是 Node 进程，没有热重载） |
| `lib/client.js` | 页面里 **Ctrl+Shift+R 硬刷新**（Ctrl+R 只从内存缓存重载，最容易误判「改了没用」） |

## 版本

当前 `0.10.0`。本版按 `dsh-model-provider-plugin` 规范补齐：三件注册（含 `registerConfigurableProviders` 与 `registerModelDiscovery`）、`providerRetryPolicy` 只重试传输/超时、locale 双语、图标、peer 依赖声明。

## 许可证

MIT，见 [LICENSE](./LICENSE)。

## 免责

本项目仅用于个人学习与研究，非官方、无任何担保。使用前请自行评估对 QuWork 服务条款的影响；
因使用本项目造成的账号、积分或数据损失，作者不承担责任。

## 实现上踩过的坑（给以后改的人）

- **不能再挂一份 `@deepseek-ai/dsh-llm-pi-ai` 来复用**：它无条件注册整套内置 provider 目录，第二次挂会被 `amazon-bedrock is already declared` 拒绝。
- **不能在插件运行时改配置**：`configEditor.edit` 会报 `HMR transactions cannot be nested`。所以只能自己写适配器、用 `ctx.llm.registerAdapter` 注册。
- **不能 `import '@deepseek-ai/dsh-llm'`**：它只在 asar 里，插件目录解析不到。DSH 对适配器是按结构调用的（不做 `instanceof`），所以直接提供同名方法即可。
- **SSE 必须走 `node:https`**：本机 Electron 宿主里 `fetch` 到该网关会 `fetch failed`。
- **`/quwork` 命令的契约**：`handler(invocation)` 单参数（原始输入在 `invocation.rawInput`），必须返回 `{ kind: 'success'|'error', text }`；`commands.register()` 本身返回 disposer，不要再包 `ctx.effect`。
- **图片要同时处理 user 消息和 tool 消息**：DSH 的 `read_image` 把图片放在 **tool 消息的 content 里**，而 OpenAI 的 `tool` 角色不能带图。只处理 `role === 'user'` 会导致模型只看到"图片元数据 256×128"却看不到像素，表现为模型说"我没有看到任何形状"——这个 bug 实际发生过一次。修法：把这些图收集起来，紧跟在该 tool 消息后用一条 user 消息补发（见 `toOpenAiMessages`）。
- **积分余额字段**：`GET /api/user/self` → `data.points_entitlement.total_points`，是**字符串**（如 `"1234.56"`）。
- **claim 接口不返回 `next_refresh_at`**（只有 `granted/points/consecutive_days`），下一次刷新点沿用 status 给的。

## 边界

- 只读 QuWork 的凭据与 sqlite，不修改 QuWork 任何文件。
- 模型目录只含对话模型，不含绘图 / 视频 / TTS。
- 登录过期后不会自动续期——QuWork 的刷新凭据在它自己的加密存储里，插件拿不到。过期后打开 QuWork 重新登录即可。
