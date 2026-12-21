# MCP 端点

面板可以在 `POST /mcp` 上提供一个 [MCP](https://modelcontextprotocol.io)（Model Context Protocol）服务，让支持 MCP 的 AI 客户端查看实例的状态、日志和截图；显式打开写工具后，还能在微信实例里点击、滚动、起草并发送消息。

**默认完全关闭**：不填 `MCP_AUTH_TOKEN` 时这个路径不存在。

> ⚠️ 先读完[风险](#风险)一节再决定开不开，尤其是写工具。

## 开启

1. 在 `.env` 里填一个足够长的随机串：

   ```bash
   MCP_AUTH_TOKEN=$(openssl rand -hex 32)   # 把输出的值写进 .env
   ```

2. `docker compose up -d` 让面板带上新环境重建（只 `docker restart` 不会加载新值）。
3. 在 AI 客户端里添加一个 HTTP 类型的 MCP 服务器，地址是面板地址加 `/mcp`，并带上令牌。多数客户端的配置长这样（字段名以你的客户端文档为准）：

   ```json
   {
     "mcpServers": {
       "woc": {
         "type": "http",
         "url": "http://192.168.1.10:36080/mcp",
         "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN 的值>" }
       }
     }
   }
   ```

关闭：把 `MCP_AUTH_TOKEN` 清空后 `docker compose up -d`。不需要升级实例，也不改动任何数据。

## 只读工具（填了令牌就有）

| 工具 | 作用 |
|------|------|
| `woc_health` | 面板版本、Docker 是否连得上、实例运行 / 停止数量 |
| `woc_list_instances` | 实例列表：运行状态、运行时长、内存、当前有几个人在看桌面 |
| `woc_instance_status` | 单个实例的详细状态（含看门狗阈值、应用安装状态） |
| `woc_get_logs` | 实例容器日志末尾（最多 500 行 / 64 KB），可带上面板保存的历史日志 |
| `woc_list_files` | 实例桌面（文件中转目录）里的文件 |
| `woc_window_info` | 桌面分辨率、微信主窗口的位置和大小 |
| `woc_screenshot` | 桌面截图（PNG，可裁剪 / 缩放） |
| `woc_read_clipboard_image` | 读取实例剪贴板里的原图 PNG（在应用里右键复制图片后取回原图，上限 8 MiB） |
| `woc_read_clipboard_text` | 读取实例剪贴板里的纯 UTF-8 文本（在应用里复制消息/长文后取回，上限 64 KiB，超长按 UTF-8 边界截断并标记 `truncated`） |
| `woc_list_videos` | 仅微信实例：列出明文缓存的视频（`.mp4` 与封面 `.jpg`），按修改时间倒序返回不透明 `video_id`（不读数据库、不暴露 `wxid`） |
| `woc_inspect_video` | 仅微信实例：用实例自带 `ffmpeg` 内存管道提取指定（或最新）缓存视频的均匀关键帧 JPEG（默认 4~6 帧、上限 8 帧、总返回上限 8 MiB、不落临时文件）；`.mp4` 未下载时自动回退封面图 |

这些工具不会启动已停止的实例；实例没在运行时返回 `instance_stopped`。

## 读侧工具（另需 `MCP_ALLOW_DB_READ=1`）

直接读本地数据库（面板先把库解密到实例卷 `/config/.woc-msgdb/plain/`），不截图、不点界面。开关关闭时这些工具**不注册**，调用方看到的是 `unknown_tool`。

| 工具 | 作用 |
|------|------|
| `woc_db_status` | 账号、各库是否已缓存 / 解密页数 / WAL 段、缓存大小、口令是否已配置 |
| `woc_list_chats` | 会话列表（含未读数快照），`before_sort_ts` 翻页 |
| `woc_get_messages` | 单会话消息分页；`local_id` 在会话内单调递增，用 `next_after_local_id` 做增量游标；图片/视频消息带 `media` 元信息 |
| `woc_search_messages` | 关键词搜索（整表 LIKE）；给 `chat` 或 `since` 限定范围，否则可能 `scan_truncated` |
| `woc_list_contacts` | 联系人 / 群搜索（≥2 字符），不返回手机号 |
| `woc_get_chat_members` | 群成员，从群 protobuf 解析（`source=room_data`，全量含潜水的，名字是群昵称）；解析失败回落消息反推（`degraded=true`，只有发过言的） |
| `woc_get_media` | 图片/视频/文件/语音元信息 + 签名下载 URL（绝对地址，24 小时有效）；图片优先原图、没下载过回落缩略图（看 `variant`）；文件按原文件名返回、mime 按扩展名推断；语音解码为 `audio/wav`，`kind:"voice"`；可选 `base64=true` 直接返回 base64 内容（上限 10 MiB） |

- 未读数来自 PC 客户端快照，人一点开会话就清零，只用于展示；读工具不会把消息标记为已读。
- 限速按实例 120 次/分、单会话 30 次/分；单次响应超过 512 KB 会按整条回退并置 `truncated=true`。
- `MCP_DB_INSTANCES` 非空时只允许列出的实例，越权返回 `instance_forbidden`。
- 审计日志只记工具名、实例、会话哈希、字节数和耗时，不记会话名、正文和口令。

## 消息事件流（`GET /api/events`，另需 `MCP_ALLOW_DB_READ=1`）

服务端推送（SSE）：新消息落地后最多一个轮询间隔推给订阅者。与读侧工具**同一个令牌、同一个实例允许列表**，没有独立开关，读侧关着时端点返回 404。

```
curl -N -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  "http://127.0.0.1:36080/api/events?instance_id=<id>&chat=<username>&mention=self"
```

| 参数 | 说明 |
|------|------|
| `instance_id` | 必填 |
| `chat` | 必填，可重复（`?chat=a&chat=b`）；`chat=*` 表示全部会话，`WOC_EVENTS_CHATS` 非空时禁用 |
| `mention` | `self` 只推被 @ 的消息；私人聊天只算对方发来的（`is_self=false`），自己发的不算 |
| `types` | 默认 `text`；可选 `text` / `image` / `voice` / `quote`（引用回复，appmsg type 57）/ `app` 等；图片/视频/语音等只带类型标签与 media 元信息，不带内容 |

事件：`woc/hello`（连接握手，带当前游标与同步状态）、`woc/message`（80 字摘要 + `chat_name` / `sender_name` + `is_self`）、`woc/gap`（缓冲补不上时明说缺口）、`woc/error`（同步失败，流不断，连续 10 次才断）。

引用消息事件类型为 `quote`，摘要取引用消息的 `<title>`（如 `@AnBot 这图说啥`），群聊 `@` 判定同样识别 `source` 里的 atuserlist 和标题里的昵称；`woc_get_messages` 对这类消息额外返回 `quote` 字段（被引用消息的 `type` / `sender` / `sender_name` / `text` 摘要 / `svrid`，同会话能对上时带 `local_id`，图片等媒体可再用 `woc_get_media` 按该 `local_id` 取）。

- `is_self` 是 **`true` / `false` / `null`**：`false` 才表示确认是别人；`null` 表示这条消息的发送者无法确认（缺 `Name2Id` 列、`real_sender_id` 为空/0/查不到映射、旧镜像没有该字段）。消费方必须把缺字段当 `null`，不能当 `false`。

- 事件**不是数据源**，只有摘要；要全文用 `woc_get_messages` 按 `local_id` 取。
- 断线用 `Last-Event-ID` 重连补发；缓冲 500 条 / 10 分钟，更旧的回 `woc/gap`。
- 实例范围受 `MCP_DB_INSTANCES` 限制，会话范围受 `WOC_EVENTS_CHATS` 限制（非空时白名单外返回 `chat_forbidden`）。
- 实测：客户端把消息写进本地库有约 10 秒延迟，事件到达时间以它为准。
- 设计与实现细节见 [聊天记录读取.md](聊天记录读取.md) 第 14 节。

## 写工具（另需 `MCP_ALLOW_WRITE=1`）

| 工具 | 作用 | 适用实例 |
|------|------|----------|
| `woc_click` | 在指定坐标点击 | 全部 |
| `woc_scroll` | 在指定坐标滚动 | 全部 |
| `woc_open_chat` | 按数据库 `username` 入队打开会话，不发送 | 微信 |
| `woc_queue_send` | 按 `username` 入队自动发文字、图片或视频，无人工确认 | 微信 |
| `woc_queue_status` | 查询实例队列，或按 `job_id` 查询打开／发送结果 | 微信 |
| `woc_queue_cancel` | 取消尚未开始的任务 | 微信 |
| `woc_queue_resume` | 检查桌面后解除对应暂停，不重发失败任务 | 微信 |
| `woc_prepare_file` | 把 URL 或实例内路径的文件校验后暂存，返回一次性 `file_token`（10 分钟）；视频会额外做 ffprobe 校验 | 微信 |

### 打开会话和自动发送

启用 `MCP_ALLOW_WRITE=1`、`MCP_ALLOW_DB_READ=1` 和 `MCP_CHAT_OCR_URL=http://ocr:8081/ocr`，用 `docker compose --profile ocr up -d --build` 启动。OCR 容器不映射端口；不要将截图发给不可信服务。实例镜像需包含 `open-chat-target` 数据库命令，且必须已有对应账号的解密缓存。仅支持已验证的浅色微信搜索布局。

**升级提醒：`MCP_ALLOW_WRITE=1` 在数据库和 OCR 就绪时即允许自动发送。原先的独立自动发送开关已移除，旧配置即使曾显式关闭自动发送，升级后也不再阻止发送。** 若不接受此权限变化，升级前关闭写权限。

- `woc_open_chat({instance_id, username})` 只打开会话，可能清除未读。
- `woc_queue_send({instance_id, username, kind, …})` 自行打开并核对目标会话，不需要先调用打开工具，也不需要传标题摘要。`kind` 为 `text`（`text`）、`image`（`image_base64` 和 `mime_type`）或 `video`（`file_token` 或实例内 `path`）。图片解码后不超过 4 MiB。
- 只有自动发送文字或图片时才会清空目标会话的输入框（会丢弃该会话未发送的内容）；确认清空后才粘贴。只打开会话不清草稿；视频发现目标输入框不为空就暂停。切换前的会话不清理。
- 打开和发送均可传 `request_id`。在同一面板进程和结果保留期内，相同实例、同键、同请求返回原任务；同键不同请求拒绝。重启后不保证去重。
- 同一实例严格按入队顺序处理，最多两个实例同时执行。有人操作、输入锁忙或限速时等待，后续任务不插队。每次按 `username` 精确查库，再搜索；数据库同名不直接拦截。找联系人只数联系人，找群只数群聊；目标类型须恰好有一个可见候选，且名称匹配。**可见唯一不等于全局唯一**，标题摘要也不证明界面上的 `username`。
- 返回 `job_id` 只表示已受理。用 `woc_queue_status({instance_id, job_id})` 查询；省略 `job_id` 查看实例队列。`opened` 返回标题摘要；`sent` 表示文字或图片通过发送后检查，不代表对方已收到；`dispatched` 只表示视频操作已派发，不代表微信已接受或上传。
- 实例状态返回 `head_job_id` 和队首的已知 `wait_reason`：人控（`human_in_control`）、实例输入锁忙（`input_busy`）、全局发送进行中（`send_in_progress`）或限速（`rate_limited`）。单项查询的 `position` 从 1 开始，只数待执行任务；只有队首带等待原因。限速时 `retry_after_ms` 表示最早可重试时间，不承诺发送时间。暂停原因另见 `blocked_reason`。
- 搜索在任何点击或按键前被拒绝，或未选中会话且已确认搜索浮框关闭时，只标记当前任务失败，不暂停后续任务。
- 发送结果不确定或留下未确认的桌面状态时，暂停执行但允许继续入队。可用 `woc_queue_cancel({instance_id, job_id})` 取消待执行任务；人工检查桌面后，用 `woc_queue_resume({instance_id, blocked_job_id})` 恢复。恢复不会重跑触发暂停的任务。
- 队列、暂停和历史结果只保存在内存中，重启不恢复、不重放。任务执行前尝试关闭可安全取消的微信弹窗；重启不会额外清理草稿。查不到旧任务不代表没有发送。
- 每实例最多 50 个未完成任务，全局最多 500 个，待执行和执行中的图片合计最多 32 MiB。待执行任务 10 分钟过期；终态最多保留 1 小时，总计最多 500 条。
- 全面板共享限速：默认每分钟最多 20 次写操作、3 次发送，发送间隔至少 3 秒。查状态不扣额度。

### 视频文件（实验性）

视频只支持拖放。可用 `woc_prepare_file` 把 URL 或实例路径的文件准备成一次性 `file_token`；非视频 token 不接受。URL 默认只允许公网，`MCP_MEDIA_URL_ALLOW_PRIVATE=1` 才允许内网，link-local 和云 metadata 始终拒绝。

视频必须已存在于实例内，解析后的路径须在 `MCP_VIDEO_PATH_ROOTS` 下（默认 `/config/Desktop` 和 `/config/.woc-mcp`），为普通文件、不超过 100 MiB。发送时才拖放并核对后触发，队列不下载视频、不保留视频字节。实例缺少 GTK 拖放工具时需要升级实例镜像。

## 边界与限制

- 会话标题栏和输入框按微信 Linux 4.1.x 的布局检测。布局变更、窗口过窄或标题看不清时，队列可能拒绝操作。
- 实例桌面默认被 KasmVNC 跟随浏览器缩放。要让写工具稳定工作，设 `WOC_VNC_RESIZE=scale`（只缩放显示、不改远端分辨率）并用 `WOC_VNC_RESOLUTION=1320x884`（或其它宽度）固定新实例的启动分辨率；已有实例要重建容器才生效。
- 标题完全相同的两个会话，标题摘要也相同，面板分不出来；请靠截图确认。
- 输入框的比对只覆盖看得见的那部分，很长的草稿滚出输入框的行不在比对范围内。
- `woc_click` 是通用点击：点表情面板里的表情会直接发出，右键菜单、转发 / 文件确认框里也有各种按钮。发送按钮区域的拦截只挡住最直接的那一种绕过。
- 截图、会话指纹和队列内容只在面板内存里，不落盘。
- 实例里要有 `xdotool`、`xclip`、`ffmpeg`、`timeout`（目前的实例镜像都自带）。缺了会提示「请先升级实例」。
- 读侧工具要求面板先完成一次同步（`/api/admin/instances/:id/msgdb/sync`）。缓存没跟上时，读到的消息可能比界面少——看 `woc_db_status` 里的 `decrypted_at` 和各库的 `wal_size`。
- 微信会把库文件预分配得比实际大，只解头部声明的页数；WAL 只回放当前世代，更早的段是 checkpoint 残留、不回放。
- 49 类消息只尽力抽 `title` / `des` / `url`；系统消息给 `sub_type` + 可读摘要，原文保留；其它类型只返回类型标签。
- 媒体：图片是 V2 容器，实例侧解码后经签名 URL 下载；**旧视频/图片正文会被微信客户端自动清理**，映射还在但文件不在，返回 `media_not_downloaded`（在客户端里点开那条消息就会重新下载）。
- 群成员解析自群 protobuf，全量含潜水成员，名字是群昵称（和界面一致）；解析失败才回落消息反推。
- 协议上只实现了无状态的 JSON 响应：`initialize`、`ping`、`tools/list`、`tools/call`。没有 SSE 流（`GET /mcp` 返回 405）、不支持批量请求。

## 风险

- **截图会离开你的机器**。AI 客户端把截图发给它背后的模型服务商；截图里有聊天内容、联系人和会话列表。
- **令牌等于访问权**。拿到 `MCP_AUTH_TOKEN` 的人不用登录面板就能看到上面这些；开了写工具，还能以你的身份发微信。只在内网 / VPN 里用，不要把面板裸暴露公网（见 README 的「安全须知」）。
- **自动发送没有人工确认**。AI 读到的聊天内容可能带有提示注入；会话校验不能保证 AI 生成的内容是你想发送的。只对可信客户端开放写权限，优先用非主力号和低频场景。
- **读侧令牌 = 允许范围内的全部历史**。开了 `MCP_ALLOW_DB_READ` 之后，拿到令牌的一方可以翻这个实例（或 `MCP_DB_INSTANCES` 允许的实例）的全部聊天记录，包括很久以前的。只给可信的客户端，必要时用 `MCP_DB_INSTANCES` 把范围缩到一个实例。
- **事件流是实时的**。`MCP_ALLOW_DB_READ=1` 时，拿到令牌的客户端会持续收到允许范围内会话的消息摘要（80 字 + 发送者 + 会话名），不需要去查询。用 `WOC_EVENTS_CHATS` 收窄范围，并且只给可信客户端。
- **明文缓存**。口令和明文库都在实例卷 `/config/.woc-msgdb/` 里；卷备份会一起带走。备份前先在面板里「清除」，或者接受这份备份等于一份明文聊天记录。
- 自动操作微信有被风控的可能，频率请克制。

## 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `MCP_AUTH_TOKEN` | 空（端点关闭） | Bearer 令牌 |
| `MCP_ALLOW_WRITE` | `0` | `1` 开放写工具；数据库和 OCR 就绪时允许队列自动发送 |
| `MCP_CHAT_OCR_URL` | 空 | 微信队列使用的 OCR 端点，如 `http://ocr:8081/ocr` |
| `MCP_VIDEO_PATH_ROOTS` | `/config/Desktop:/config/.woc-mcp` | 视频发送和 `woc_prepare_file` 允许的实例内目录，冒号分隔 |
| `MCP_MEDIA_URL_ALLOW_PRIVATE` | `0` | `1` 允许 `woc_prepare_file` 从内网 URL 下载视频 |
| `MCP_EDITOR_MAX_DIFF_PIXELS` | `0` | 发送前输入框比对允许相差的像素数；一般不调整 |
| `MCP_ALLOW_DB_READ` | `0` | `1` 开放读侧 6 个工具 **和** 消息事件流 `/api/events`（本地库解密后的会话 / 消息 / 联系人） |
| `WOC_EVENTS_CHATS` | 空 | 事件流允许订阅的会话，逗号分隔；空 = 不限制，非空时白名单外返回 `chat_forbidden` 且禁用 `chat=*` |
| `WOC_EVENTS_POLL_MS` | `5000` | 事件流轮询间隔；只影响「库变了之后多久推送」 |
| `WOC_PUBLIC_URL` | 空 | `woc_get_media` 返回的下载链接用的对外 origin（如 `https://woc.example.com`）；空 = 按请求的 Host/`X-Forwarded-*` 推导。反代/隧道把 Host 改写成内部地址时必填 |
| `MCP_DB_INSTANCES` | 空 | 读侧允许的实例 id，逗号分隔；空 = 令牌可见全部实例 |

面板的 Host 白名单（`PANEL_ALLOWED_HOSTS`）对 `/mcp` 同样生效；浏览器带着别的站点的 `Origin` 来访问会被拒绝。
