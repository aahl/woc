# ACP 智能体接入

> 状态：设计已定，尚未实现（2026-12-09）。
> 本版已吸收独立审查的结论：scoped token 代次/撤销、`queue_resume` 收紧为 B、媒体作为例外、`turnId` 防重复、`is_self` 作为硬前置、凭据外部化、模型按会话配置。
> 仍待定：成本预算（§13）；队列目标身份的加固（见 §6.4，不纳入 ACP 范围）。

## 1. 目标与边界

让每个微信实例下的**每个群聊 / 每个私聊**可以单独配置一个 ACP 智能体：它读这个会话的消息，决定要不要回，并通过现有的写队列把回复发出去。

边界：

- 不锁定单一 agent。默认 OpenCode，CodeBuddy 作为第二个内置档案；任何满足“stdio ACP v1 + HTTP MCP”的 agent 都可以接。
- 复用现有读侧（解密库查询、事件流、媒体）和写侧（`woc_open_chat` / `woc_queue_send`），不引入协议号、wechaty 或新的微信客户端。
- 默认关闭。每个会话默认 `off`，需要显式开成 `observe` 或 `auto`。
- 不做发送前逐条人工确认（用户已选 B）；用 `observe` 模式做安全试运行。

## 2. 结论摘要

| 决策 | 结论 |
|------|------|
| 发送权限 | agent 直接持有写工具，自己决定发给谁；不设“只读 + 面板代发”，不设人工确认 |
| 工具面 | 本会话读工具 + `queue_send` / `queue_status` / `queue_cancel` / `queue_resume`；不给 `open_chat`、`click`、`scroll`、`screenshot`；媒体读取给，但作为 token 的例外 |
| 令牌 | 每会话一个 scoped token；服务端 `SessionRecord` 带 `gen`，改权限立即作废；每次调用强制 instance/wxid/chat |
| 账号 | 首次启用绑定**不带后缀的 wxid**；读时解析到实际目录；切号只暂停、不自动改绑（§5.2） |
| 防重复 | 面板生成 `turnId`（仅内存）；一轮最多一次 `queue_send`；先写游标再启动本轮；重启丢在途任务、不补发、不重发 |
| 会话 | 每个群/私聊一个会话，群按 `@chatroom` username 绑定，不按成员拆 |
| 容器 | 每个会话一个容器，session = container = process；非 root、只读根、无 docker.sock |
| 生命周期 | 按需启动；空闲 30 分钟销毁；活跃 6 小时或 40 轮换新会话 |
| 触发 | 每实例白名单；私聊全量；群聊 `@` 或该群关键词，或该群设为 `all`；**依赖三态 `is_self` 先修好** |
| 回复 | 纯文本；群聊由 agent 按提示词在正文开头写 `@群成员昵称 `；不引用；MVP 不发图；硬顶 500 字 |
| 配置 | Agent 档案全局（预装命令 / ACP 命令 / 挂载目录）+ 实例默认提示词 + 会话覆盖（profile / model / 模式 / 关键词 / 提示词） |
| 面板 | 实例设置里的「智能体」卡片，两标签抽屉：会话 / 运行；档案在面板级「智能体档案」页；仅 admin |
| 部署 | 通用 node 镜像；profile 配预装命令 + 任意 `acpCommand`；会话只读挂载 `/opt/agents` |
| ACP | 协议 v1，stdio ndjson；MCP 直连 HTTP，stdio 代理只做兜底 |
| 凭据 | 面板**不管理模型 key**；agent 环境通过镜像或 profile 的 `mounts` 自行认证 |
| 网络 | 专用 `woc-agents` 网络 + 面板别名；**v1 不阻断局域网**，靠“只绑定信任会话”的提示承担风险 |
| 异常 | 有限重试后降级；失败回合推进游标不重放；认证失败按档案暂停；重启丢在途任务、不重发 |

## 3. 架构

```
微信实例 ──本地库轮询──> EventHub ──内部订阅──> 会话管理（panel/server/src/agent-manager.ts）
                                                    │ ACP v1 / stdio
                                                    ▼
                                          agent 容器（每会话一个，非 root）
                                                    │ HTTP MCP
                                                    ▼
                                          POST /mcp（会话级 scoped token）
                                                    │
                              woc_get_messages / woc_queue_send
                                                    │
                                          面板队列 → 微信 GUI → 发送
```

面板新增的职责：

- **EventHub 内部订阅**：已实现 `registerConsumer`，内部消费者计入轮询条件；智能体启动时做一次从落盘游标的补齐，之后只消费事件流，不再自己轮询，同一实例每轮只解密/读库一次。
- **独立消费游标**：不依赖 SSE 的 ring / `woc/gap`；agent 自己持久化游标，用于启动补齐和去重。
- **会话管理**：状态、游标、`turnId`、每日计数；游标和状态落盘 `agent-state.json`，原子写；在途发送只在内存。
- **ACP 客户端**：薄的 ndjson JSON-RPC v1 客户端，不依赖特定 SDK。
- **容器启动器**：用 dockerode 创建/附加/回收 agent 容器；容器打 `woc.agent` 标签。
- **令牌签发**：每会话 scoped token + `SessionRecord`；`/mcp` 校验后过滤工具和参数。
- **UI**：实例设置里的智能体卡片 + 面板级智能体档案页。

## 4. 权限模型

### 4.1 工具面

| 工具 | 给不给 | 约束 |
|------|--------|------|
| `woc_get_messages` / `woc_search_messages` | 给 | `chat` 必须等于本会话；`search` 不带 `chat` 时自动填本会话或拒绝 |
| `woc_get_chat_members` | 给 | 仅本群 |
| `woc_get_media` | 给 | 仅本会话的消息；返回 `media_id` + `url`，见 §4.4 |
| `woc_queue_send` | 给（`auto`） | `username` 必须等于本会话；MVP 只允许 `kind='text'`；一轮最多一次 |
| `woc_queue_status` | 给 | 只能看本会话的任务；建议要求 `job_id` |
| `woc_queue_cancel` | 给 | 只能取消本会话未开始的任务 |
| `woc_queue_resume` | 给（见 §4.3） | 只能解本会话自己的 `blocked_job_id`，且 `human_in_control` + `dispatched='no'` |
| `woc_open_chat` | 不给 | `queue_send` 会自己打开；`open_chat` 会清未读 |
| `woc_click` / `woc_scroll` | 不给 | 万能后门 |
| `woc_screenshot` | 不给 | 隐私；整屏会泄露别的会话 |
| 图片 / 视频发送 | 不给 | MVP 只发文字 |

`observe` 模式下，token 里没有 `queue_send` / `status` / `cancel` / `resume`，只有读工具和媒体。agent 的最终回答文本被面板记为“建议回复”。

### 4.2 令牌与代次

`/mcp` 现在只有一个全局 `MCP_AUTH_TOKEN`。新增每会话 scoped token + 服务端记录：

```
SessionRecord = { instance, wxid, chat, caps, gen, state }
token claims = { v:1, sid, gen, exp }
```

`wxid` 是不带目录后缀的账号身份；文件系统访问时再解析成实际目录，见 §5.2。

- 用 `MCP_AUTH_TOKEN` 派生的密钥做 HMAC 签名；签名只证明“是我发的”，**有效性由 `SessionRecord` 决定**。
- `/mcp` 每次调用都查 `SessionRecord`：`sid` 存在、`gen` 相等、`state` 有效、`caps` 覆盖该工具；否则拒绝。
- 以下动作立即 `gen++`，旧 token 立刻失效：`off`、`auto→observe` 降级、实例停止、账号变化、profile 变更、删除会话、面板判定异常。
- `observe ↔ auto` 必须销毁并重建 ACP 会话；工具列表和 headers 都变了，只 bump gen 不够。
- 每次调用强制：`instance_id` 等于绑定实例；读工具的 `chat` 等于绑定会话；`account` 参数不接受客户端自填，服务端一律用绑定的 wxid；`queue_send` 的 `username` 等于绑定会话；`job_id` 属于本会话。
- `tools/list`、`tools/call`、`initialize.instructions` 使用同一份权限投影。
- `initialize.instructions` 按 token 分叉：全局 token 保留“发送前要用户批准”；agent token 明确“只发本会话、直接入队、不要请求人工批准”。
- TTL 覆盖会话最长寿命（默认 8 小时 > 6 小时回收）；立即作废靠 `gen`，不等过期。
- `job_id` 归属用 `SessionRecord` 的内存集合：`queue_send` 受理后登记；`status/cancel/resume` 只能操作自己登记过的任务，别人的一律 `job_not_found`；`request_id` 撞到别的会话已有任务时返回 `request_id_conflict`，不认领。
- `SessionRecord` 只在内存：面板重启后旧 token 全部失效（fail-closed）；agent 容器本来也会被清掉重建。

### 4.3 `queue_resume` 的边界

- 入参是 **`blocked_job_id`**，不是 `job_id`。
- 语义是**解除整个实例的暂停**，放行该实例后续排队任务；**不重发被卡住的那一条**。
- agent 只允许解自己的任务，且必须同时满足：`blocked_reason === 'human_in_control'`、`dispatched === 'no'`。
- 其他 `blocked` 原因（`send_unconfirmed`、`send_uncertain`、`operation_uncertain`、`editor_cleanup_unconfirmed` 等）必须由人在 VNC 里看过再解。
- `resume` 加限速（例如 10 分钟一次）和审计；连续解同一个原因要停。
- agent 要补发被卡的消息，必须重新入队并用新的 `request_id`；`resume` 本身不补发。

### 4.4 媒体例外

用户明确要求：**事件给 `media_id` + `url`，工具也给 `woc_get_media`，不收紧。**

- `woc/message` 的 `media` 字段带 `media_id` 和绝对 `url`；prompt 两者都传。
- `media_id` 是 24 小时有效的匿名取件码，只验签名、不需要 Bearer；scoped token 管不住它。
- handle **不绑定实例/账号**；同一张 handle 换到另一个实例路径上有重放可能。这是已知例外，风险由用户承担。
- 泄漏后果：拿到 URL 的人在 24 小时内可以下载该文件；日志和审计不记录 URL/`media_id`，避免二次泄漏。
- 以后若要收紧：下载端点改成需要同一个 Bearer，并把 `instance/account/chat` 绑进 handle；当前不做。

### 4.5 模型凭据

- 面板**不管理模型 API key**：不要求填、不保存、不透传、不做 key 输入框。
- agent 容器必须已经具备认证：镜像内配置、profile 的 `mounts` 挂载的 auth 目录、宿主机上的本地代理等。
- `auth_required` / 401 / 403 → 暂停该 profile 下所有会话，标 `auth_failed`，等人处理。
- profile 只配 `preinstall` / `acpCommand` / `mounts`；模型在会话级配，见 §8。

## 5. 会话模型

- 会话 key：`instanceId + username`。群聊的 username 是 `xxx@chatroom`，私聊是联系人 username。
- 群聊一个群算一个会话；所有成员共享上下文，不按成员拆。
- 每个会话一个容器：`session == container == process`。容器崩溃、空闲销毁只影响一个群。
- 状态机：`idle → starting → ready → prompting → stopping`，异常进 `error`。

生命周期：

- 第一条符合条件的消息触发时创建容器；空闲 30 分钟销毁，但**只在没有在途 prompt 时**回收。
- 活跃 6 小时或累计 40 轮，在轮次边界换新会话，用同样的冷启动简报重建；另设硬超时，不能靠持续输出无限续命。
- **不依赖 agent 的 `session/load`**：上下文由面板保存，重连时重放最近 N 条。
- 容器销毁不影响已经入队的发送：队列在面板里，agent 交完任务就可以退出。

冷启动简报（第一条 prompt）包含：

- 实例和会话身份：`chat_name`、`chat_type`（群/私聊）、`username`；
- 当前时间；
- 最近 20 条消息（发送者 + 文本，单条截断）；
- 当前这批新消息（含 `local_id`、发送者、类型、文本/媒体元信息）；
- 触发原因：`mention` / `keyword:<词>` / `all` / `private`；
- 规矩（§7）和当前模式（`observe` / `auto`）。

后续轮次只发新一批消息 + 两行提醒，不重复灌历史。

### 5.1 消费游标与 `turnId`

- agent 使用**独立持久游标**，从 `msgdbWatch` 按 `local_id` 升序分页；不使用 SSE 的 ring/`gap`，也不拿 `woc_get_messages` 的截断结果推进游标（它没有精确 `local_id` 参数，截断可能跳过消息）。
- 每批触发生成 `turnId`（只在内存）；`/mcp` 对 `queue_send` 做一轮最多一次准入：同一个 `turnId` 第二次调用返回 `turn_already_sent`。
- 实现上不把 `turnId` 放进 token：`AgentSessions` 按 sid 记当前轮，面板在 `prompt` 前 `beginTurn`、结束后 `endTurn`；`queue_send` 先占位，入队成功后提交。第二轮返回 `turn_already_sent`，轮次结束后返回 `turn_closed`；校验失败最多重试 3 次，之后 `turn_attempts_exceeded`。
- **顺序是：先把这个会话的游标写进 `agent-state.json`，写成功后才把这一批消息交给 agent、启动本轮。**
- 没有发送台账。面板重启后，内存里的在途发送直接丢失：
  - 游标已经过了 → 这条不会再来一遍，回复丢了就丢了；
  - 不会出现“同一条回两遍”；
  - 不补发、不重试、不在 UI 标“结果未知”。
- `session/cancel`、ACP 断连、容器销毁都不撤回已受理任务；重启后这些任务也不恢复。

### 5.2 实例账号绑定

账号是实例级身份锚点：决定读哪个库、发给哪个界面。

- 绑定值存**不带后缀的 wxid**（`wxid_example`），不是目录名 `wxid_example_1234`。后缀是安装实例标识，重装/重新登录后可能变，wxid 不变。
- 读的时候再解析成实际目录：目录名等于 wxid 直接用；否则按「去掉 4 位 hex 后缀后相等」匹配；找不到 → `account_not_found`；同一个 wxid 命中多个目录 → `account_ambiguous`。
- 面板、令牌、日志、审计统一用 wxid；只有真正访问文件系统时才用带后缀的目录名。

探测命令 `msgdb accounts`：只做目录 stat，不解密、不读文件内容。输出数据账号（目录名、wxid、最近 db mtime、库大小、分片数、是否有 session/contact）、`all_users/login` 登录记录、`plain/` 缓存账号、推荐值和 `needs_choice`。

真实实例（2026-12-11）实测：`all_users/login/<wxid>/key_info.db` 的目录名就是无后缀 wxid，与数据目录去后缀后相等；该实例只有一个数据账号、一个登录记录，`needs_choice=false`。`key_info.db` 的 mtime 比消息库旧一天，不能当「当前账号」信号；当前账号按 `db_storage` 里 `.db` 的最新 mtime 判断。

首次启用时（见 §12.2）：

| 数据账号数 | 行为 |
|------------|------|
| 0 | 状态 `no_account`，不启用；总开关不可用 |
| 1 | 自动绑定，不弹窗 |
| >1 | 列出候选（wxid、昵称、最近写入、库大小、是否在 `login` 里），推荐 mtime 最新的一个，**必须人工确认**；时间并列不猜 |

后端接口：`GET /api/admin/instances/:id/agent/accounts` 返回探测结果；`PUT /api/admin/instances/:id/agent/account`，body `{wxid}` 绑定、`{wxid:null}` 清除。绑定值存实例元数据的 `wxid`（不带目录后缀）；`msgdb watch` 和媒体定位默认带上它。

运行期检测（仅绑定后）：

- 保存水位：上次探测时各数据目录和登录记录的时间。只有**晚于水位**的新活动才算信号，避免历史目录反复误报。
- 时机：每次触发前跑一次探测；启用期间每 60 秒一次；`sync` 结束后顺带检查。
- 信号：新的 `login` 记录、新的数据目录出现且晚于水位、绑定目录消失、绑定目录停止写入而别的目录在前进。
- 任一命中 → `account_suspect`：暂停该实例触发，**同时暂停队列派发**（已排队任务不执行），`gen++` 作废令牌，UI 红条；**不自动恢复**，即使切回原号也要人工确认。
- 不自动改绑：自动改绑等于 agent 悄悄换号读消息，比停下来更危险。

`is_self` 与账号绑定是两层：`is_self` 只判断「这条消息是不是当前读的这个库的主人发的」，切号不会把它变成 `null`，也不会自动修正；账号是否还是绑定的那个，由本节的状态负责。

实现约定：

- 面板启动时给已绑定的实例重建水位（不探测历史）；之后每 60 秒跑一次 `msgdb accounts`，间隔可用 `WOC_AGENT_ACCOUNT_POLL_MS` 调。
- 发现可疑 → 队列进入实例级暂停：拒绝新任务、已排队任务不派发；`GET /api/admin/instances/:id/agent/account` 查状态，`POST .../agent/account/confirm` 重新探测并建立新水位后恢复。
- 守卫状态只在内存：面板重启后旧水位丢失，停机期间发生的切号不会被追溯；重启后没有新触发，风险窗口有限。

## 6. 触发

| 项 | 默认 |
|----|------|
| 会话范围 | 每实例一个显式白名单，默认空 = 不启用 |
| 私聊 | 对方发来的所有消息（`is_self === false`） |
| 群聊 | `mention_self` 或命中该群关键词；单个群可设为 `all` |
| 消息类型 | 文字 + 图片（图片只给元信息，agent 需要时调 `woc_get_media`） |
| 合并 | 3 秒静默，或 10 条 / 4000 字先发；按消费到的 DB 消息算，不是微信实时去抖 |
| 去重 | 独立持久游标 + `local_id`；收到缺口时用 `msgdbWatch` 从游标补 |
| 冷却 | 同会话两次至少 10 秒；每小时最多 20 轮 |
| 启动积压 | 超过 15 分钟的消息不回 |
| 并发 | 同会话最多 1 个在途 prompt；期间新消息攒着 |

### 6.1 `is_self` 是硬前置

原实现只有 `mention_self`：私聊无条件为 true，`watch.py` 的 self 身份取自第一个会话所在分片的 `Name2Id WHERE rowid=2`；跨分片 rowid 不通用，会取错。结果是 agent 会被自己刚发的消息再次触发。

循环启动前必须按三态实现：

- self 解析：用绑定的 wxid（或账号目录名去 `_[0-9a-f]{4}` 后缀）在每个分片里按 `user_name` 反查自己的 rowid；查不到 → 该分片身份未知。`rowid=2` 只在它的 `user_name` 也等于候选 wxid 时接受，否则未知。
- `is_self` 是 **`true` / `false` / `null`**：
  - `false` 只表示「确认是别人」；
  - `null` 表示「无法确认」：缺 `Name2Id` / `user_name` / `real_sender_id` 列、自己解析失败、候选歧义、分片间身份冲突、`real_sender_id` 为空/0/查不到映射、旧镜像输出没有这个字段。
- 私聊 `mention_self` 只在 `is_self === false` 时为 true；群聊 @ 同样要求 `is_self === false`；`null` 一律不触发。
- mention 只对文本消息计算；系统消息（`base_type >= 10000`）不参与 @ 判定。
- 昵称回退要求 `@昵称` 后面不是字母/数字/汉字（或已到结尾），避免 `@AnBot2` 命中 `@AnBot`。
- 分片缺表/缺列不能抛异常拖垮整批：该分片消息标 `null`，其余会话照常返回。
- `WatchMessage` 和 SSE 事件都带 `is_self`；`msgdb.ts` 不做协议校验，消费方必须把**缺字段当 `null`**，不能当 `false`。
- agent 循环只对 `is_self === false` 的消息触发；`true` 跳过；`null` 跳过并记审计。

### 6.2 关键词

- 按群配置，实例可给默认列表，群级覆盖；默认空 = 只靠 `@`。
- 去空格/全角空格后做子串匹配，忽略英文大小写；不做正则；至少 2 个字符。
- 按批判定：一批里任意一条命中即触发，prompt 标明命中的词。
- 事件流的 `preview` 只有 80 字；预览被截断且该群配了关键词时，用 `local_id` 取全文再判一次。

### 6.3 人在接管

- 如果在 GUI（或手机）里亲自回了一条，面板识别到“这条 self 消息不是最近 agent 任务造成的”，该会话静默 10 分钟，并丢掉这期间攒下的触发。
- 手机发出的 self 消息没有可靠的来源关联；拿不准时宁可少回一次。

### 6.4 目标身份（不纳入 ACP 范围）

`username` 不等于 GUI 实际收件人：`open-chat` 按 username 查库，但搜索只按显示名 + OCR 可见唯一候选 + 标题，候选和标题都不证明 GUI 里的 username；同名联系人/群、切号、旧卷都可能错。这是**队列/`open-chat` 的既有问题**，任何 MCP 客户端调 `woc_queue_send` 都一样，ACP agent 没有引入新的识别机制，也无法在 agent 侧修。

ACP 侧只做两件事：

- 明确“发对人”的保证沿用 `woc_queue_send` 现状，不额外承诺；
- `auto` 只允许绑定到信任的会话，并在 UI 上提示风险。

要彻底修，另开队列加固项（同名检查、账号一致性、指纹、草稿保护），不在本文范围。

## 7. 提示词与回复

### 7.1 提示词

- **实例默认提示词**：存在实例元数据 `agentPrompt`，面板 UI 编辑；上限 16 KB。
- **会话覆盖**：`agentChats[username].promptOverride`，留空用实例默认。
- 占位符由面板填充：`{{chat_name}}`、`{{chat_type}}`、`{{username}}`、`{{sender_name}}`、`{{trigger}}`、`{{mode}}`。
- 修改只对新建会话生效；运行中的会话不换规则。提供「重启该实例的智能体会话」按钮。
- 注入方式：
  - 作为会话第一条 prompt 的一部分（通用）；
  - 如果 agent 在 `cwd` 读指令文件（OpenCode 读 `AGENTS.md` / `CLAUDE.md`），同时在会话 tmpfs 目录写一份 `AGENTS.md`；只放静态规则，不放正文、密钥或每轮变量，也不当安全边界；
  - 每轮再带两行提醒：`<no_reply>`、@ 规则、500 字上限。

默认模板：

```
你是这个微信会话的回复助手。
会话：{{chat_type}}「{{chat_name}}」，发送时 username 用 {{username}}。
本轮触发原因：{{trigger}}。当前模式：{{mode}}。

规矩：
- 要回复就调用 woc_queue_send，username 用上面这个；不要只在回答里写正文。
- 群聊的发送文本以 "@{{sender_name}} " 开头（普通文字，不是真 @）；私聊不要加。
- 不需要回复时不要调用 woc_queue_send；observe 模式下不回复才输出 <no_reply>，
  有建议回复时直接输出正文。
- 一轮最多发一条；发完结束，不要连续调用发送。
- 纯文本，不用 Markdown、列表、代码块；不超过 500 字，尽量 200~300。
- 只根据工具查到的内容回答，不确定就说不知道，不要编。
- 只能发到上面这个 username，不要尝试发给别人。
{{extra_persona}}
```

### 7.2 回复

- 群聊的 `@` 由 **agent 自己写**，面板不统一加。它是粘贴出来的纯文本，不会真的通知对方；私聊不加。
- 不引用原消息；需要指向某条时用文字描述。
- MVP 不发图片 / 视频；读媒体可以，发媒体不行。
- 正文硬顶 500 字（`MAX_DRAFT_TEXT_CHARS`，由 `woc_queue_send` 强制）。超过时工具返回错误，让 agent 自己改短；单轮最多 3 次 `queue_send`，其中成功受理最多 1 次。
- `auto` 模式：agent 调 `woc_queue_send` 后结束回合；面板不再发送 agent 的最终回答文本，避免重复。
- `observe` 模式：`queue_send` 不在工具列表里；agent 把本应发送的正文作为最终回答输出，面板存为“建议回复”，不发送。不回复才输出 `<no_reply>`；有建议回复时不要输出 `<no_reply>`。
- `request_id`：prompt 里给一个确定值（如 `chat:local_id`），让 agent 原样传给 `queue_send`；服务端用 `turnId` 做最终准入，不依赖模型自觉。

## 8. 配置模型

三层：

1. **Agent 档案（profile）**：管“用哪个 agent”，**面板级全局定义**。
   - 当前已实现：`id`、`name`、`image`（空 = 内置镜像）、`acpCommand`（空 = 内置命令）、`model`（空 = agent 默认）、`preinstall`（预装命令列表）、`mounts`（宿主目录映射）。
   - 会话的 `model` 覆盖档案的 `model`；两者都空则用 agent 默认。
   - 改一次全局生效（会重建受影响实例的会话）；删除时把引用它的实例回落到默认档案。
2. **提示词**：实例默认 + 会话覆盖（§7）。
3. **会话配置**：`username`、`profileId`、`model`（可选）、`mode`（`off` / `observe` / `auto`）、`keywords`、`promptOverride`、`cooldownSec`。
   - 默认全部 `off`；新同步进来的会话也是 `off`。

模型解析：

```
chat.model ? chat.model : agent 自己的默认
```

- `session/new` 返回 `configOptions`，找到 `id === 'model'` 的项；
- 设置了 `chat.model` 且它在 `options` 里 → `session/set_config_option`；
- 不在列表里 → `model_unavailable`，不静默回退；
- agent 没有 `model` 配置项却指定了模型 → `model_unsupported`；
- 不指定 → 不调用 `set_config_option`，用 agent 默认；会话创建后把 `currentValue` 显示出来；
- 运行中改模型 → 重建会话，不热切。

存储：

- 档案存面板 settings（`accounts.json` 的 `agentProfiles`），不放在 `Instance` 里。
- 实例只存 `defaultProfileId` 和 `agentChats`（按 `username` 的会话配置）。
- 只存引用和覆盖项，不复制命令和长 prompt；群改名不丢配置；群被删了配置变孤儿，列表里标出来，不自动清。
- `accounts.json` 每次同步全量重写；只存稀疏覆盖，会话列表从 DB 分页，不物化所有默认 `off` 会话。
- 运行游标 / 会话状态单独存（`agent-state.json`），不写进 `accounts.json`。
- 实例字段：`wxid`、`agentEnabled`、`agentPrompt`、`agentChats`（按 username 的稀疏配置）。
- 已提供管理员接口：`GET .../agent/config`、`PUT .../agent/enabled`、`PUT .../agent/prompt`、`PUT .../agent/chats/:username`。

`mounts`：

```json
{
  "hostPath": "/volume1/docker/woc-agent-auth/opencode",
  "containerPath": "/home/agent/.local/share/opencode",
  "readOnly": true
}
```

- 已实现：profile 的 `mounts` 数组，最多 10 条；UI 每行 `宿主:容器[:rw]`。
- `hostPath` / `containerPath` 必须是绝对路径，拒绝 `..` 和冒号（Docker bind 语法分隔符）；路径是**宿主机**的，不是面板容器里的。
- 默认只读；需要 agent 刷新 token 时才允许 RW。
- 拒绝列表：`/`、`/proc`、`/sys`、`/dev`、`/boot`、`/run`、任何以 `docker.sock` 结尾的路径、`/var/lib/docker`；容器路径不能是 `/`、`/home/agent`、`/tmp`。
- 仅 `admin` 可配；面板只把路径传给 Docker，不读取内容。

## 9. 容器与部署

### 9.1 镜像

- 通用镜像 `woc-agent`：`node:22-slim` + `npm/npx` + `ca-certificates` + 可选 `/opt/woc/mcp-proxy.mjs`。
- 不预装 agent；由 profile 的 `preinstall` 在预热容器里装到 `/opt/agents`，会话只读复用。
- 非 root（UID 10001）；`HOME=/home/agent`；`cwd` 每个会话一个 tmpfs 目录。
- 非 Node 的 agent（Python / Go 等）需要派生镜像，或在 `preinstall` 里自行安装运行时。

### 9.2 预装与缓存

**预热容器（可写）**

- 已实现：共享命名卷 `woc-agent-prefix`；首次使用用一个 root 的短容器把卷属主改成 10001，之后预装容器以非 root 运行。只有配置了 `preinstall` 的档案才挂这个卷（避免空卷盖住镜像里已有的 agent）。
- 预装命令逐条 `sh -lc` 执行；同一份命令的标记文件写在 `/opt/agents/.woc-prewarm/<hash>.done`，跨面板重启不重复装；并发预装串行执行。
- 同一个镜像、非 root，挂可写卷 `/opt/agents`，并挂 `/cache/npm` 作为 npm 缓存。
- 环境：`AGENT_PREFIX=/opt/agents`、`npm_config_prefix=$AGENT_PREFIX`、`npm_config_cache=/cache/npm`。
- 逐条 `sh -lc` 执行 profile 的 `preinstall`；任一条失败即停止，日志进「运行」页。
- 预装必须装到 `$AGENT_PREFIX`（`npm_config_prefix`），不要装 `/usr/local`，否则会话看不到。
- 改 `preinstall` 后重新预热；直接装到 `/opt/agents`，失败就停下，修好后重跑；不做版本化构建或自动切换。
- 预热加全局锁，一次只跑一个；可以写一个简单的 manifest 记录装过什么，仅用于展示，不做解析或自动清理。

**会话容器（只读）**

- `/opt/agents` 只读挂载；`PATH=/opt/agents/bin:/opt/agents/node_modules/.bin:$PATH`。
- `NPM_CONFIG_CACHE=/tmp/npm-cache`（tmpfs，可写）；agent 临时 `npx` 新包走这里，退出即清。
- 启动时 `sh -lc 'export PATH=/opt/agents/bin:/opt/agents/node_modules/.bin:$PATH; <acpCommand>'`；登录 shell 会重置镜像 ENV 里的 PATH，所以必须显式补一次。`acpCommand` 可以是 `opencode acp`、绝对路径、`python -m ...`，不再限制 `npx`。

**共享边界**

- `/opt/agents` 是所有会话共享的只读安装树，等于管理员在 `preinstall` 里选的信任边界；锁版本、只装可信来源。
- 会话不能改 `/opt/agents`；临时装包只写自己的 `/tmp/npm-cache`。

### 9.3 沙箱与挂载

`docker run --rm -i`：

- `--user 10001:10001`
- `--read-only`
- `--tmpfs /tmp:rw,size=512m,uid=10001,gid=10001,mode=1777`
- `--tmpfs /home/agent:rw,size=256m,uid=10001,gid=10001,mode=0700`（tmpfs 挂上去会盖住镜像里的属主，必须显式给 uid/gid）
- `--cap-drop ALL`
- `--security-opt no-new-privileges`
- `--network woc-agents`
- `--add-host=host.docker.internal:host-gateway`（需要访问宿主服务时）
- `--memory` / `--pids-limit`
- 不挂 `docker.sock`、不挂实例卷
- 只读挂载 `/opt/agents`（预装树）
- 只挂 profile `mounts` 显式配置的宿主路径，默认只读
- 标签：`woc.agent=1`、`woc.agent.instance=<id>`、`woc.agent.chat=<hash>`

面板启动时按标签清理残留容器，且只清理本面板所有的容器。

### 9.4 网络

- 新建 `woc-agents` bridge，面板接入并起别名 `woc-panel`；agent 容器只接这个网络。
- agent 能访问 `http://woc-panel:8080/mcp`，能出网连模型 API。
- **v1 不阻断局域网**：不做 iptables/nftables 的 LAN、metadata、实例网络隔离。风险由用户承担。
- 面板在把会话切到 `auto` 时提示：“只在信任的会话绑定 ACP agent，agent 可访问局域网”。
- `/mcp` 的 Host 放行 `woc-panel`（否则请求在路由前就会被拒）。
- 不要把 `woc-agents` 网段加进 `dockerProxySubnets()` / 可信反代，避免登录限速误信 agent IP。
- 内置工具（Bash / 文件 / 网络）仍应通过 profile 命令禁用（OpenCode `permission` 配置、CodeBuddy `--tools ""` / `--disallowedTools`）；ACP 权限只对已知的 `woc_*` 工具回 allow，其他 reject。

### 9.5 ACP 客户端

- 协议 v1，stdio，换行分隔 UTF-8 JSON-RPC；Docker attach 不开 TTY，拆分 stdout/stderr；给帧、输出和握手设上限。
- `initialize {protocolVersion:1, clientCapabilities:{}}`，以返回的 `protocolVersion` 为准。
- `session/new {cwd, mcpServers:[{type:'http', name:'woc', url:'http://woc-panel:8080/mcp', headers:[{name:'Authorization', value:'Bearer <scoped>'}]}]}`；`cwd` 必须是绝对路径。
- 如果 agent 不支持 HTTP MCP（`mcpCapabilities.http !== true`），退回 stdio 代理：`{type:'stdio', name:'woc', command:'/usr/local/bin/node', args:['/opt/woc/mcp-proxy.mjs'], env:[...]}`；`command` 用绝对路径。
- 可选：设置模型（§8）。
- `session/prompt {sessionId, prompt: ContentBlock[]}`；最终正文是该轮 `agent_message_chunk` 的汇总，完成信号是原请求返回的 `stopReason`；`session/cancel` 是通知，不是请求。
- 不声明 `fs` / `terminal` / `auth.terminal` / `elicitation.form` 能力。
- `session/request_permission`：只对已知 `woc_*` 工具回 allow，且必须回 agent 提供的 **`optionId`**（不是字面 `allow_once`）；其他 reject；取消回 `cancelled`。
- `auth_required` 按认证失败处理（§11）。

### 9.6 兼容性探针

本机探针（CodeBuddy CLI、OpenCode v2.4.4）：

| 项 | CodeBuddy | OpenCode |
|----|-----------|----------|
| 命令 | `codebuddy --acp` | `opencode acp` |
| ACP 协议 | 1 | 1 |
| HTTP MCP | 是 | 是 |
| `configOptions` | mode / model / thought_level / sandbox / multitask | model / effort / mode |
| 设模型 | `set_config_option(model)` | 同左 |
| 认证 | iOA / Google·GitHub / 微信 / 企业域 | `opencode-login` |

默认档案用 OpenCode；CodeBuddy 作为第二个可选档案。两者用同一份客户端代码。

**这是本机探针，不等于目标 Linux 镜像的验收**：锁定版本、空 HOME、真实面板 `/mcp`、真实模型 prompt 都要在 P0 重新跑。

## 10. 模型凭据

面板不管理模型凭据。实现约束：

- 不要求 API key；不保存、不透传、不提供 key 输入框。
- agent 环境自行认证：镜像内配置、profile 的 `mounts` 挂载的 auth 目录、宿主机上的本地代理等。
- `auth_required` / 401 / 403 → 暂停该 profile 下所有会话，标 `auth_failed`，改环境后手动恢复。
- 日志和审计不记录任何凭据值；`mounts` 只记录路径。
- P0 的模型验证依赖外部已认证的 agent 环境；面板不负责把它配起来。

## 11. 失败处理

| 情况 | 面板行为 |
|------|----------|
| 容器崩溃 / 非零退出 | 立即重启 1 次，再退避 5s、30s；3 次仍失败 → 该会话 `error`，停止触发 10 分钟；不重放这一轮 |
| 单轮超时 | 120 秒无输出 → `session/cancel`，5 秒后杀容器，按崩溃处理 |
| 认证失败（401/403 / `auth_required`） | 不重试；该 profile 在所有实例下的会话暂停并标 `auth_failed`，改环境后手动恢复 |
| OCR / 数据库没就绪 | `auto` 触发前预检；不满足就跳过并标 `degraded`，不起容器、不调模型；`observe` 只读 DB，不因 OCR 停摆 |
| 实例已停止 | 跳过触发；队列里的任务标 `instance_stopped` |
| 账号可疑 / 切号 | 暂停该实例触发 **并暂停队列派发**，`gen++`，标 `account_suspect`；不自动恢复，人工确认后继续 |
| 绑定账号找不到 / 同 wxid 多目录 | 标 `account_mismatch` / `account_ambiguous`，同上；UI 提供「重新选择账号」 |
| `is_self = null` | 跳过该条，不触发、不计数；记一条审计，不拖垮这一批 |
| 队列 `blocked` | 只通知人；`human_in_control` + `dispatched='no'` 可让 agent 解（§4.3），其他原因人解 |
| 队列满 | 拒绝新任务 `queue_full`，agent 结束回合，不重试本轮 |
| 越权工具调用 | 拒绝 + 审计；同一会话累计 5 次 → 降为 `observe` |
| 文本超 500 / 参数错 | 返回错误让 agent 自己改；单轮最多 3 次 `queue_send`，成功受理最多 1 次 |
| token 代次失效 | 拒绝 `token_revoked`；容器下次调用失败，按会话重建处理 |
| 面板重启 | 杀掉残留容器；在途发送丢失；游标和计数从 `agent-state.json` 继续；不补发、不重发、不标未知 |

状态语义：

- `queued` / `running` 不等于已发；`sent` 只表示 GUI 发送后检查通过，不代表对方收到；`opened` / `dispatched` 同理。
- `failed(dispatched:'no')`、`canceled`、`expired` 与 `blocked` 分开处理；`blocked` 保留 `no/unknown/true` 和实例围栏。
- MCP 401/403（令牌、来源、权限）不能按模型认证失败连坐。

关键策略：

1. 失败的回合**推进游标，不自动重放**；要重来由人在运行页点「重新生成这一条」。
2. 面板重启丢在途发送，不补发、不重发；游标在启动本轮前已落盘，保证同一条不会回两遍。
3. 认证失败按 profile 暂停，不按实例。
4. 所有错误落到「运行」页，带一句人话提示，不允许静默失败。

## 12. 人工干预与面板

### 12.1 三层控制

- **每个会话**：`off` / `observe` / `auto`，默认 `off`。
- **每个实例**：`暂停`（停新触发，不杀会话）、`停止`（杀容器 + 取消待执行任务）、`恢复队列`（只解 `blocked`，不重发）。
- **全局**：`ACP_AGENT_ENABLED=0`，一键停掉所有触发和容器。

### 12.2 面板

实例设置里的「智能体」卡片，点开两标签抽屉，仅 `admin`：

- **会话**：同步会话、搜索、批量设置；顶部「默认档案」下拉；行内编辑档案（引用全局）、模型（可选，留空用 agent 默认）、模式、关键词、提示词覆盖、冷却；状态列显示“未触发原因 / 冷却中 / 运行中 / 队列第 N 位 / 被卡住：原因”。
- **运行**：顶部「实例账号」行（`unbound` / `bound` / `mismatch` / `account_ambiguous` / `no_account`，显示 wxid 和「更换」）；队列、`blocked` 原因、最近 50 条动作（含 `observe` 的建议回复预览）、错误；暂停/停止/恢复按钮。
- 账号选择只在三种时机出现：首次启用（`unbound` 且多个数据账号）、绑定失效后点「重新选择账号」、手动点「更换」。已绑定且正常时不重复弹窗；`unbound` 且只有一个数据账号时直接绑定、不弹。聊天触发时没有任何交互 UI，读不到就按 `account_mismatch` 停。
- 档案不在这里：面板设置新增「智能体档案」页（全局），新建/编辑/删除、预装命令列表、ACP 命令、目录映射、「预热」和「测试连接」；实例抽屉只显示当前默认档案和「管理档案」入口。
- 右上角「默认提示词」编辑弹窗。
- 切到 `auto` 时弹一句：“只在信任的会话绑定 ACP agent，agent 可访问局域网。”
- `observe` 的建议回复可复制，但不提供“一键发送”。

### 12.3 可见性

- 最近动作只放内存（有界，重启丢失）；不存思考、工具原始输出或令牌。
- 审计只记工具名、会话哈希、任务 ID、结果和耗时，不记正文、`media_id`/URL 和令牌。
- 卡片摘要显示：已启用会话数、模式分布、凭据/OCR/DB/账号异常角标。
- MVP 先做单页弹窗（实例菜单 →「智能体」）：账号绑定/确认、总开关、默认提示词、逐会话模式与关键词、观察模式的建议回复；两标签抽屉后续再拆。

## 13. 成本与预算（待定）

用户要求先不考虑。候选：全局/实例/会话三级上限，轮次 + token（有 `usage` 用 `usage`，没有就估算），每天零点重置，80% 提醒，100% 降为 `observe`，已入队发送不撤销。实现前再定。

## 14. 风险

- **目标身份**：`username` 不证明 GUI 收件人；同名、切号、旧卷都可能错。这是队列既有问题，ACP 不额外承诺；`auto` 只给信任会话。
- **切号**：绑定后切到别的号，`is_self` 不会发现（它只描述被读的那个库）；靠账号水位探测，发现即停触发和队列、不自动恢复。切走期间的消息 agent 看不到；切回原号也要人工确认。
- **提示注入**：聊天内容是别人写的。agent 被注入后最多用本会话的写工具发错话，不能跨会话；仍然需要 `observe` 试运行和事后审计。
- **局域网**：不阻断；agent 若自带 Bash，被注入后可以扫/打局域网。这是用户接受的部署选择。
- **媒体**：`media_id`/URL 是 24 小时匿名取件码，不绑实例/账号；泄漏 = 文件在 24h 内泄漏。scoped token 管不住，已知例外。
- **令牌**：每会话 scoped token 会出现在 agent 容器环境里；agent 自己能读到，但只能读/发本会话。绝不传全局 `MCP_AUTH_TOKEN`。
- **自激**：`is_self` 修好前不能上线循环；否则私聊里 agent 会被自己刚发的消息再次触发。
- **重启丢在途回复**：面板崩溃时正在发/准备发的回复会丢，不补发；这是用“可能少一条”换“不会回两遍”的取舍。
- **容器边界**：不挂 `docker.sock`、不挂实例卷；agent 自带 Bash 只能在自己容器里执行。
- **挂载**：profile 可以挂宿主目录；拒绝列表之外由 admin 负责，RW 挂载等于把宿主目录交给 agent。
- **共享预装**：`preinstall` 装出来的 `/opt/agents` 是所有会话共享的只读树；管理员选的命令就是信任边界；锁版本，只装可信来源。
- **npx 缓存**：会话只读，预热容器可写；避免一个会话改缓存影响其他会话。
- **GUI 自动化**：写队列本身的限制和风险见 `doc/MCP.md`；agent 只是调用方，不新增 GUI 操作。
- **OCR**：打开会话依赖 OCR 识别搜索结果；OCR 不可用时降级跳过，不猜。
- **隐私**：读工具覆盖本会话历史；`accounts.json` 里有会话名、关键词、提示词、mounts 路径，备份会一起带走。

## 15. P0 验证

在写业务代码之前完成；任一硬项不过，方案要调整。P0 分两段：不依赖模型的部分先做，依赖模型的部分等 agent 环境认证好再做。

### A. 不依赖模型

| # | 验证 | 通过标准 |
|---|------|----------|
| 1 | 沙箱与挂载 | 非 root、只读根、tmpfs、无 `docker.sock`；只读 auth 目录挂载成功；挂 `docker.sock` 被拒绝 |
| 2 | 预装与 ACP 握手 | 预热执行 `preinstall` 后，会话能直接运行 `acpCommand`（如 `opencode acp`）；`initialize` → `session/new` 正常，stdout 只有 ACP 帧 |
| 3 | 真实面板 `/mcp` | 用会话 token 把 `http://woc-panel:8080/mcp` 作为 HTTP MCP 传入；agent 能看到 `woc_*` 并成功调用一个读工具 |
| 4 | 令牌与代次 | 别的 `instance/chat/账号/job_id` 全部拒绝并审计；`gen++` 后旧 token 立即失效；`observe` token 看不到 `queue_send` |
| 5 | 自激与游标 | 修复后的三态 `is_self` 让 agent 自己的消息不触发；`null` 不触发；断线/重启后游标续读，不跳消息 |
| 6 | 预装与只读树 | 预装后断网启动 agent；会话只读挂载 `/opt/agents`；临时 `npx` 只写 `/tmp/npm-cache` |
| 7 | 账号绑定 | `msgdb accounts` 在真实实例上列出数据账号、登录记录和缓存；单账号自动绑定、多账号要求确认；切号后标 `account_suspect`，触发和队列同时暂停 |

### 本机已完成的 P0 验证（2026-12-11）

- 沙箱：`woc-agent:dev` 非 root、只读根、`/tmp` 与家目录 tmpfs、无 `docker.sock`、`touch /x` 被拒。
- ACP：容器内 `opencode acp` 完成 `initialize`（protocolVersion 1）→ `session/new` → `session/prompt`；stdout 只有 ACP 帧。
- 真实面板 `/mcp`：把 `http://<宿主局域网 IP>:36080/mcp` 作为 HTTP MCP 传入，agent 依次调用 `woc_list_instances`、`woc_list_chats`、`woc_get_messages` 并拿到真实数据；`Authorization` 头被正确带上。
- 未完成：真实面板上的 scoped token 联调（运行中的面板镜像还是旧代码）；这条要用新面板镜像再跑一次。

### B. 依赖模型

| # | 验证 | 通过标准 |
|---|------|----------|
| 8 | 一轮 prompt | agent 能跑一轮、调 `woc_get_messages`，最终正文/工具调用可观察 |
| 9 | 模型覆盖 | 同一 profile 下两个会话，一个指定模型、一个不指定；后者用 agent 默认；指定不存在的模型报 `model_unavailable` |
| 10 | 发送与防重复 | 测试群 `@` → `queue_send` → 队列发出；同 `turnId` 第二次被拒；`observe` 零发送 |
| 11 | `resume` 门禁 | `human_in_control` + `dispatched='no'` 可解；`send_unconfirmed` 被拒，必须人解 |
| 12 | 故障注入 | 准入前后、GUI 派发前后分别中断面板；不跨会话、不把同一轮发两遍、不跳未消费消息；允许丢在途回复；关停后无新准入 |

### P0 最先验证的 3 件事

1. 真实容器到真实 `/mcp`：锁定版本、空 HOME、带 token、调通读工具。
2. 权限与实际目标都不串：两实例、两会话、旧 token、模式降级、外部任务、媒体下载、网络可达性。
3. 从消息到发送的故障注入：self 回流、积压超一页、同轮并发、队列满、`blocked`、取消、晚到调用、面板重启。

## 16. 分阶段落地

- **P0 前置**：修 `is_self`（§6.1）；实现 `SessionRecord + gen`、scoped token、`turnId`（内存）；账号绑定与切号探测（§5.2）；profile `preinstall` / `mounts`；专用网络和 Host 放行。这些不是“以后再说”，是循环开工的前提。
- **P1（只观察）**：EventHub 内部订阅、独立游标、会话管理、容器启动器、ACP 客户端、读工具、媒体、`observe` 模式。只开一个会话，建议回复只显示在面板。
  - 当前 MVP 已实现：按实例轮询、按会话惰性起容器、observe/auto 房卡、触发判定、冷启动/增量提示词、游标和建议回复落盘（`agent-state.json`）、启动时按标签清理残留容器。
  - 事件流订阅已接：智能体不再单独轮询；启动时先补齐一次，与订阅之间最多一个轮询间隔的消息可能漏掉（P1 接受）。
  - 验收：真实群跑 24 小时，建议质量可看、容器不崩、没有越权、没有自激。
- **P2（能发）**：`queue_send`、`auto` 模式、`turnId` 准入、人在接管静默、智能体卡片。先给一个测试群或非主力号。
  - 验收：连续几天没有重复发送、没有发错会话、一键停止有效。
- **P3（多会话）**：全局档案、按会话模型、关键词、预热清单、多群并发。
  - 验收：三个以上会话各自独立，改一个档案不影响未引用它的会话。
- **P4（挂起项）**：成本（§13）。

队列目标身份的加固（§6.4）不在这条线里，另开一项；不修也能上 `auto`，但只对信任会话开。

回滚：关总开关 + 按标签杀容器；只加可选字段、不改现有表和接口；关掉 agent 后 `/mcp`、事件流、队列和现在完全一样。

实现文件（建议）：

- `panel/server/src/agent-manager.ts`：会话管理、状态、游标、turnId（当前 MVP 未含 turnId）。
- `panel/server/src/agent-acp.ts`：ACP v1 客户端。
- `panel/server/src/agent-trigger.ts`：触发判定（私聊/@/关键词/冷却/积压/self 过滤）。
- `panel/server/src/agent-prompt.ts`：冷启动简报和每轮提醒。
- `panel/server/src/agent-state.ts`：游标和建议回复落盘。
- `panel/server/src/agent-container.ts`：容器创建/附加/回收、mounts。
- `panel/server/src/agent-prewarm.ts`：预装容器、`preinstall` 执行、`/opt/agents` 发布与清理。
- `panel/server/src/agent-token.ts`：scoped token、SessionRecord、gen。
- `panel/server/src/agent-account.ts`：账号绑定、`msgdb accounts` 调用、水位与切号探测。
- `panel/server/src/mcp.ts`：工具过滤、参数校验、turnId 准入、resume 门禁。
- `panel/server/src/events.ts`：内部订阅钩子、`is_self`。
- `panel/server/src/msgdb.ts`：读路径统一传绑定的 wxid。
- `docker/msgdb/accounts.py`：账号目录与登录记录探测（只 stat）。
- `docker/msgdb/watch.py`：self 身份、三态 `is_self`、mention。
- `docker/msgdb/query.py`：`Reader` 接受 wxid 并解析成实际目录。
- `panel/server/src/store.ts`：全局 `agentProfiles`、实例 `defaultProfileId` / `agentChats`。
- `panel/web/src/pages/Admin.tsx`：智能体卡片与全局档案页。
- `doc/agent.md`：本文。

## 17. 开放问题

1. 成本预算（§13）。
2. 队列目标身份加固（§6.4）：同名检查、账号一致性、指纹、草稿保护；是否单独立项。
3. 局域网出站策略：当前不阻断；以后是否加域名白名单/代理。
4. 媒体以后是否改成 Bearer + handle 绑实例/账号；当前按用户要求不收紧。
