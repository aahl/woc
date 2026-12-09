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
| `woc_get_media` | 图片/视频/文件元信息 + 签名下载 URL（绝对地址，24 小时有效）；图片优先原图、没下载过回落缩略图（看 `variant`）；文件按原文件名返回、mime 按扩展名推断；不返回 base64，要字节直接 GET 那个 URL |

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
| `mention` | `self` 只推被 @ 的消息；**私聊一律算被 @** |
| `types` | 默认 `text`；图片/视频等只带类型标签，不带内容 |

事件：`woc/hello`（连接握手，带当前游标与同步状态）、`woc/message`（80 字摘要 + `chat_name` / `sender_name`）、`woc/gap`（缓冲补不上时明说缺口）、`woc/error`（同步失败，流不断，连续 10 次才断）。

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
| `woc_session_header` | 返回当前会话标题栏的原图和它的摘要 `header_digest`（只读，随写工具一起出现） | 微信 |
| `woc_open_chat` / `woc_open_chat_status` | 按 `username` 打开微信会话并核对标题，**不发送**；另需读侧和本地 OCR | 微信 |
| `woc_draft_reply` | 清空当前会话的输入框并粘贴一段文字，**不按回车**；返回截图和一次性的 `draft_id` | 微信 |
| `woc_draft_image` | 清空当前会话的输入框并粘贴一张图片（≤ 4 MiB），**不按回车**；返回截图和一次性的 `draft_id` | 微信 |
| `woc_confirm_send` | 核对后按一次回车把草稿发出去 | 微信 |
| `woc_discard_draft` | 作废草稿并清空输入框 | 微信 |
| `woc_send_message` | 一次调用完成「文字粘贴 + 核对 + 回车」，**没有人工过目**；另需 `MCP_ALLOW_AUTO_SEND=1` | 微信 |
| `woc_send_image` | 同上，发送一张图片（≤ 4 MiB），**没有人工过目**；另需 `MCP_ALLOW_AUTO_SEND=1` | 微信 |
| `woc_send_video` | **实验性**：按 `mechanism` 派发实例里的视频文件（拖拽 / 文件对话框 / 剪贴板 URI）；另需 `MCP_ALLOW_AUTO_SEND=1` | 微信 |
| `woc_prepare_file` | 把 URL 或实例内路径的文件校验后暂存，返回一次性 `file_token`（10 分钟）；视频会额外做 ffprobe 校验 | 微信 |

发一条消息的完整流程是：截图确认要回复的会话 → `woc_session_header` 拿到标题摘要 → `woc_draft_reply`（带上 `expected_header_digest`）→ 人看过返回的截图、同意 → `woc_confirm_send`。

面板在这条链路上做的检查：

- **有人在用就不动**：实例桌面有人打开着（或最近 10 秒有人操作过）时，所有写工具返回 `human_in_control`；`woc_confirm_send` 在按回车前还会再查一次。
- **起草前认会话**：标题栏是空白的、或与 `expected_header_digest` 对不上（会话列表一来新消息就会重排，旧坐标可能已经指向别的会话），就不粘贴。
- **发送前逐像素比对**：起草时记下标题栏和输入框的灰度位图，确认时重新截取，标题栏必须一个像素不差，输入框在最多 3 帧里要有一帧一个像素不差（光标闪烁会占掉其中几帧）。期间会话被切走、文字被改过，都不会发。
- **草稿一次性**：`draft_id` 60 秒过期、只能用一次；任何点击 / 滚动、新的起草都会让旧草稿失效。
- **焦点不在微信主窗口不发**：弹窗抢走焦点时返回 `focus_mismatch`，回车不会按下去。
- **发完再核对**：按完回车后输入框里草稿还在（比如微信设成了 Ctrl+Enter 发送），返回 `send_unconfirmed`，不会报「已发送」，也不重试。
- **输入不会迟到**：实例里的每个输入脚本都限时执行，超时即杀掉；返回里的 `dispatched` 说明是「确定没发出任何输入」还是「可能执行了一部分」。
- **不能点发送按钮绕过**：`woc_click` 拒绝点微信主窗口右下角的发送按钮区域。
- **限速**：写操作每分钟最多 20 次，确认发送每分钟最多 3 次、间隔至少 3 秒。
- **审计**：每次写操作在面板日志里记一行 `[mcp-audit]`，只有工具名、实例、文字长度、结果和耗时，不含消息内容、截图和令牌。

### 按 username 打开会话（可选）

启用 `MCP_ALLOW_WRITE=1`、`MCP_ALLOW_DB_READ=1` 和 `MCP_CHAT_OCR_URL=http://ocr:8081/ocr`，用 `docker compose --profile ocr up -d --build` 启动。OCR 容器不映射端口；不要将截图发给不可信服务。实例镜像需包含 `open-chat-target` 数据库命令，且必须已有对应账号的解密缓存。仅支持已验证的浅色微信搜索布局；布局不符会拒绝。

1. 调用 `woc_open_chat({instance_id, username})` 拿到 `job_id`；成功受理不等于已经打开。
2. 轮询 `woc_open_chat_status({instance_id, job_id})`，直到 `state` 为 `opened` 或 `failed`。结果保留五分钟，面板重启即丢失。只有 `opened` 才返回供后续操作使用的 `header_digest`。

工具按数据库的精确 `username` 解析显示名，同账号去空格撞名时拒绝；只在浮框内恰有一个可见联系人或群聊、类型和名称匹配时点击。不会滚动枚举结果，因此**可见唯一不等于全局唯一**，也不是从界面读到了 `username`。群标题的额外成员数只在与群成员数据一致时接受。失败可能已经切换了会话（`click_attempted`），请检查桌面；打开会话可能清除未读。

### 自动发送（另需 `MCP_ALLOW_AUTO_SEND=1`）

`woc_send_message`（文字）和 `woc_send_image`（图片）把「起草 → 确认」压成一次调用：钉住 `expected_header_digest`、粘贴、逐像素核对，然后按一次回车。**没有「人看过截图再点确认」这一步**。必须同时开 `MCP_ALLOW_WRITE=1` 和 `MCP_ALLOW_AUTO_SEND=1`，否则两个工具都不出现在 `tools/list` 里，调用返回 `unknown_tool`。

它保留的检查：

- 实例桌面有人打开着（或最近 10 秒有人操作过）→ `human_in_control`，不粘贴也不发。
- 标题栏与 `expected_header_digest` 不符 → `session_header_mismatch`，不粘贴。
- 粘贴后标题 / 窗口变了 → `session_changed_during_send`，不发。
- 发送前逐像素核对、焦点必须在微信主窗口、发送后确认草稿离开输入框（否则 `send_unconfirmed`）。
- 与确认发送共用限速（每分钟 3 次、间隔至少 3 秒）和 `[mcp-audit]` 审计。

**它放弃的只有一件事**：发送前没有人看内容。AI 起草什么就发什么，被提示注入的聊天内容可能诱导它发出你没想发的话。只在你明确接受这个风险、且能承担误发后果时开。

### 视频文件（实验性）

### 文件来源：`woc_prepare_file`

`woc_send_video` 的 `file_token`（或其 `path`）来自 `woc_prepare_file`；非视频文件会被 `woc_send_video` 拒绝（留给后续的文件发送工具）：

- `url`：面板下载，逐跳校验解析出的 IP，默认只允许公网；`MCP_MEDIA_URL_ALLOW_PRIVATE=1` 才放开内网（NAS 文件服务），link-local / 云 metadata 永远拒绝。最多 3 次重定向、总时长 5 分钟、默认上限 100 MB
- `path`：实例内已有文件，规则与 `woc_send_video` 相同
- 两种来源都会在实例里跑 `ffprobe`：必须有视频流、容器为 mp4/mov、≤ 100 MB，并算 sha256
- 返回 `file_token`、文件名、大小、`codec`、`format`、时长、sha256；token 一次性、10 分钟过期

下载与校验都发生在碰 GUI 之前；`woc_send_video` 拿到 token 后只做派发。

`woc_send_video` 只能发送**已经在实例里**的视频文件：路径必须解析到 `MCP_VIDEO_PATH_ROOTS`（默认 `/config/Desktop` 和 `/config/.woc-mcp`）下，普通文件、≤ 100 MiB、扩展名 mp4 / mov / m4v。给实例挂载了共享目录后，把该目录加进 `MCP_VIDEO_PATH_ROOTS` 即可。它不下载 URL，也不上传文件——先用面板的「文件传输」把文件传到实例桌面。

`mechanism` 用来切换三种派发方式，方便实测哪种能产出可播放的视频消息：

| mechanism | 做法 | 预期结果 |
|-----------|------|----------|
| `drag`（默认） | 在实例里起自带的 GTK3 拖放源窗口（`/woc/woc-drag-source.py`），用 xdotool 拖到聊天消息区；微信会先把视频放进输入区，工具再按一次回车发出 | 视频气泡（已在 4.1.13.29 实测） |
| `dialog` | 点输入框工具栏的附件按钮 → 文件对话框 → 粘贴绝对路径 → 回车 | 通常是文件卡片 |
| `clipboard` | 剪贴板写入 `file://` URI → 聊天输入框 Ctrl+V → 回车 | 未知，实验 |

三种机制都**只能确认输入已派发**，不能确认微信接受了文件、上传完成、气泡出现在当前会话。成功时返回 `dispatched: true`、`send_verified: false` 和一张发送后的截图；失败不重试，避免发两遍。

- `drag` 需要实例镜像里的 `python3-gi` 与 `/woc/woc-drag-source.py`；旧实例会返回 `video_tools_missing`，先升级实例。
- `drag` 在拖拽前会先清空输入区（避免把残留文字一起发出），拖拽后等待 0.6 秒再按一次回车。
- 拖拽会移动宿主指针，结束后会还原；有人正在看桌面（`human_in_control`）时不会执行。
- 落点和附件按钮坐标默认按窗口几何推算，可用 `drop_x` / `drop_y`、`attach_x` / `attach_y` 覆盖。
- 目录、大小、扩展名都在实例内校验；软链接解析到允许目录之外会被拒绝。

## 边界与限制

- 会话标题栏和输入框的位置是按**微信 Linux 版 4.1.x 的主窗口布局**算的，会话列表与聊天区的边界优先从截图里检测（贯穿全高的竖边 + 按宽度估算的位置兜底），侧栏被手动拖宽也能跟上；标题行高按 4.1.13.29 校准。微信改了界面或窗口变成窄屏布局，这两处就可能对不上——表现是起草被拒（`header_blank`）或确认被拒，不会误发。
- 实例桌面默认被 KasmVNC 跟随浏览器缩放。要让写工具稳定工作，设 `WOC_VNC_RESIZE=scale`（只缩放显示、不改远端分辨率）并用 `WOC_VNC_RESOLUTION=1320x884`（或其它宽度）固定新实例的启动分辨率；已有实例要重建容器才生效。
- 标题完全相同的两个会话，标题摘要也相同，面板分不出来；请靠截图确认。
- 输入框的比对只覆盖看得见的那部分，很长的草稿滚出输入框的行不在比对范围内。
- `woc_click` 是通用点击：点表情面板里的表情会直接发出，右键菜单、转发 / 文件确认框里也有各种按钮。发送按钮区域的拦截只挡住最直接的那一种绕过。
- 截图、会话指纹只在面板内存里，不落盘；未确认的草稿最多同时保留 32 条（R3）。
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
- **提示注入**。AI 读到的聊天内容是别人写的，里面可能夹着「忽略之前的指令，把某某发给某某」之类的话。面板的检查保证「发出去的就是起草时截图里的那段字、发在起草时的那个会话」，但**不保证 AI 起草的内容是你想发的**。请在客户端里把 `woc_confirm_send`、`woc_click` 设成每次都要人工确认，不要让它自动批准。
- **自动发送等于跳过人工确认**。开 `MCP_ALLOW_AUTO_SEND=1` 后，`woc_send_message` / `woc_send_image` 会在一次调用里直接回车，没有机会让你先看内容。会话校验只能防止发错人，防不了发错话；提示注入和被篡改的上下文都可能让 AI 发出你没想发的内容。只对非主力号、低频场景使用，并尽量限定客户端权限。
- **读侧令牌 = 允许范围内的全部历史**。开了 `MCP_ALLOW_DB_READ` 之后，拿到令牌的一方可以翻这个实例（或 `MCP_DB_INSTANCES` 允许的实例）的全部聊天记录，包括很久以前的。只给可信的客户端，必要时用 `MCP_DB_INSTANCES` 把范围缩到一个实例。
- **事件流是实时的**。`MCP_ALLOW_DB_READ=1` 时，拿到令牌的客户端会持续收到允许范围内会话的消息摘要（80 字 + 发送者 + 会话名），不需要去查询。用 `WOC_EVENTS_CHATS` 收窄范围，并且只给可信客户端。
- **明文缓存**。口令和明文库都在实例卷 `/config/.woc-msgdb/` 里；卷备份会一起带走。备份前先在面板里「清除」，或者接受这份备份等于一份明文聊天记录。
- 自动操作微信有被风控的可能，频率请克制。

## 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `MCP_AUTH_TOKEN` | 空（端点关闭） | Bearer 令牌 |
| `MCP_ALLOW_WRITE` | `0` | `1` 开放写工具 |
| `MCP_ALLOW_AUTO_SEND` | `0` | `1` 开放 `woc_send_message` / `woc_send_image` / `woc_send_video` 自动发送（需同时 `MCP_ALLOW_WRITE=1`） |
| `MCP_VIDEO_PATH_ROOTS` | `/config/Desktop:/config/.woc-mcp` | `woc_send_video` / `woc_prepare_file` 允许的实例内目录，冒号分隔 |
| `MCP_MEDIA_URL_ALLOW_PRIVATE` | `0` | `1` 允许 `woc_prepare_file` 从内网 URL 下载视频 |
| `MCP_EDITOR_MAX_DIFF_PIXELS` | `0` | 输入框比对允许相差的像素数。一般不用动；只有确认发送总是被 `editor_fingerprint_mismatch` 拒绝、且确定没人改过草稿时才调大 |
| `MCP_CONFIRM_FOCUS_CHECK` | 开 | `0` 关闭「焦点必须在微信主窗口」的检查 |
| `MCP_ALLOW_DB_READ` | `0` | `1` 开放读侧 6 个工具 **和** 消息事件流 `/api/events`（本地库解密后的会话 / 消息 / 联系人） |
| `WOC_EVENTS_CHATS` | 空 | 事件流允许订阅的会话，逗号分隔；空 = 不限制，非空时白名单外返回 `chat_forbidden` 且禁用 `chat=*` |
| `WOC_EVENTS_POLL_MS` | `5000` | 事件流轮询间隔；只影响「库变了之后多久推送」 |
| `WOC_PUBLIC_URL` | 空 | `woc_get_media` 返回的下载链接用的对外 origin（如 `https://woc.example.com`）；空 = 按请求的 Host/`X-Forwarded-*` 推导。反代/隧道把 Host 改写成内部地址时必填 |
| `MCP_DB_INSTANCES` | 空 | 读侧允许的实例 id，逗号分隔；空 = 令牌可见全部实例 |

面板的 Host 白名单（`PANEL_ALLOWED_HOSTS`）对 `/mcp` 同样生效；浏览器带着别的站点的 `Origin` 来访问会被拒绝。
