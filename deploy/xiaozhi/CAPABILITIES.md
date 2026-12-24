# 能力总地图（CAPABILITIES）

> 她是「小鱼」——一只住在 QQ 里、有手有脚的 AI。这张表是**唯一总账**：
> 每个能力由哪个平台提供、工具叫什么、代码在哪、数据放哪、是自研还是第三方。
>
> 最后更新：2026-12-12（按平台重构后）

## 架构一层图

```
QQ App ── QQ协议 ──> SnowLuma（网关，OneBot :3001/:3000）
                        │
                        ├── bridge.js（桥接：消息收发/状态/白名单/审计）
                        │        │
                        │        └──> DSH（她的大脑）
                        │
                        └── MCP 服务（她主动调的工具，按平台划分）
                              qq / qzone / bili / heybox / album / board / web / host
```

**核心约定**：工具按平台归属；**跨平台的东西不进平台目录**（如「相册」属于她自己，不属于 QQ 或 B站）。

---

## 一、平台能力总表

### QQ（消息 / 资料）— `mcp__qq__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `qq` |
| 工具数 | 56 |
| 源码 | [`mcp/qq/mcp-qq.js`](mcp/qq/mcp-qq.js) |
| 部署 | `/root/.dsh/surfcore/src/mcp-qq.js` |
| 依赖 | SnowLuma 网关（OneBot HTTP/WS）+ 桥接控制台 |
| 归属 | **自研薄层**（基于网关能力，我们写工具与安全边界） |

能力分组：

| 组 | 工具 |
|---|---|
| 收发消息 | `qq_send_message` `qq_send_private_message` `qq_send_group_message` `qq_reply` `qq_send_burst` `qq_send_poke` |
| 读消息 | `qq_get_unread_messages` `qq_get_recent_messages` `qq_wait_for_messages` `qq_get_message_detail` `qq_get_message_images` `qq_get_forward_msg` `qq_get_my_recent_messages` |
| 翻更早的历史 | `qq_history`（读长期归档，**可翻到 11/1**；用返回的 `nextBeforeTime` 作 `beforeTime` 翻页） |
| 会话管理 | `qq_get_prompt` `qq_social_state` `qq_mark_read` `qq_close_conversation` `qq_set_wake_config` |
| 群 | `qq_list_groups` `qq_get_group_members` `qq_get_active_members` `qq_get_group_history` |
| 语音 | `qq_send_voice` `qq_list_voices` |
| 表情包 | `qq_list_stickers` `qq_get_sticker_image` `qq_send_sticker` `qq_collect_sticker` `qq_sticker_note` |
| 图片 | `qq_send_image` |
| 分享 B站 | `qq_send_bili_card`（封面图 + 「【B站】标题 + 链接」） `qq_send_card` 同理。**QQ 普通号发不了真卡片**（踩坑档案 #24） |
| 自己的资料/头像 | `qq_my_profile` `qq_my_avatar` `qq_set_profile` `qq_set_avatar` `qq_get_self_image` |
| 别人的资料/头像 | `qq_profile`（任意 QQ 资料） `qq_avatar`（任意 QQ 头像） |
| 名片赞 | `qq_like_profile`（给好友点赞） `qq_profile_likes`（看收到的赞/谁赞的） |
| 戳一戳/拍一拍 | `qq_recent_pokes`（谁戳了谁、动作、后缀） `qq_send_poke`（去戳别人） |
| 自由戳 | `qq_poke_anyone`（想戳谁就戳谁：主人授权、同一人 60 秒 1 次、每小时 20 次） |
| 被拍文案 | qq_my_poke_suffix（看自己的拍一拍后缀；自戳时自动拼上） |
| 本子（日记） | `qq_note_append` `qq_note_list` `qq_note_read` |
| 记忆 | `qq_memory_append` `qq_memory_query` `qq_memory_remove` `qq_memory_clear` |
| 黑话 | `qq_slang_query` `qq_slang_submit` |
| 状态/反馈 | `qq_status` `qq_report_feedback` |

> 注：`qq_get_self_image` 是**Q 版小鲸鱼形象**（本地图），`qq_my_avatar` 才是**真实 QQ 头像**，两者别混。

### QQ空间 — `mcp__qzone__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `qzone` |
| 工具数 | 10 |
| 源码 | [`mcp/qzone/mcp-qzone.js`](mcp/qzone/mcp-qzone.js) + [`qzone_media.py`](mcp/qzone/qzone_media.py) |
| 部署 | `src/mcp-qzone.js`、`im/bin/qzone_media.py` |
| 依赖 | Qzone web cookies（经网关 `get_cookies`）+ 网关 `comment_qzone` 等动作 |
| 归属 | **自研薄层** |

| 组 | 工具 |
|---|---|
| 看 | `qzone_feeds` `qzone_friends` `qzone_comment_detail` `qzone_feed_images` `qzone_albums` `qzone_album_photos` |
| 写 | `qzone_publish`（发说说） `qzone_comment`（评论/回复评论） `qzone_like` `qzone_unlike` |

> 关键约束：**评论/点赞好友的说说必须带 `target_uin`**（说说主人）。
> 工具会自动从 `qzone_feeds` 建立的 tid→主人 缓存里查；查不到就报错并提示补一步，**绝不猜**。
> 相册照片墙只对本人开放（QQ 限制），非本人会回 -4003，工具会回退到"说说的图"。

### B站 — `mcp__bili__*` + 插件工具

| 项 | 内容 |
|---|---|
| MCP serverName | `bili` |
| 自研工具数 | 8（互动类） |
| 源码 | [`mcp/bili/mcp-bili.js`](mcp/bili/mcp-bili.js) |
| 部署 | `src/mcp-bili.js` |
| 第三方补充 | `dsh-bili-scroll`（浏览/字幕，约 20 个 `bili_*`）、`dsh-bili-watch`（读视频正文 `bili_watch`） |
| 归属 | 自研薄层 + **第三方插件（不动）** |

| 组 | 工具 | 来源 |
|---|---|---|
| 互动 | `mcp__bili__comment_like` `video_like` `video_fav` `comment_replies` `received_replies` `dynamic_post` `dynamic_list` `dynamic_remove` | 自研 |
| 浏览 | `bili_search` `bili_comments` `bili_subtitle` `bili_danmaku` `bili_video_info` `bili_reply` `bili_crawl` `bili_hot_videos` `bili_rank` `bili_user_*` … | 🔒 dsh-bili-scroll |
| 读正文 | `bili_watch`（官方字幕 → 本地 ASR → 抽帧 OCR） | 🔒 dsh-bili-watch |

> **看视频的标准动作**：`bili_subtitle` 听台词 → `video_storyboard` 看画面。
> `bili_watch` 是备用：一次拿到正文+摘要。

### 小黑盒 — `mcp__heybox__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `heybox` |
| 工具数 | 8 |
| 源码 | [`mcp/heybox/mcp-heybox.js`](mcp/heybox/mcp-heybox.js) |
| 部署 | `src/mcp-heybox.js` |
| 第三方 | `dsh-heybox`（设置页/扫码登录/生物钟，🔒 不动） |
| 归属 | 自研 MCP 包装 + 第三方插件 |

`heybox_whoami` `heybox_feed` `heybox_post` `heybox_comments` `heybox_search` `heybox_games` `heybox_topic` `heybox_like`

### 她自己的相册 — `mcp__album__*`（跨平台）

| 项 | 内容 |
|---|---|
| MCP serverName | `album` |
| 工具数 | 7 |
| 源码 | [`mcp/album/mcp-album.js`](mcp/album/mcp-album.js) |
| 部署 | `src/mcp-album.js` |
| 数据 | `/root/.dsh/fish-album/`（files / thumbs / index.json） |
| 归属 | **纯自研**；存储与来源无关（QQ 图 / B站封面 / 空间照片 / 网页图都能存） |

`album_save` `album_save_from_message` `album_list` `album_get` `album_tag` `album_delete` `album_stats`

### 房间的板子 — `mcp__board__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `board` |
| 工具数 | 5 |
| 源码 | [`mcp/board/mcp-board.js`](mcp/board/mcp-board.js) + 仓库根 `server/server.mjs`（PC 端） |
| 数据 | 无（板子连 PC 后端 `:8003`） |
| 归属 | **纯自研硬件** |

`board_say` `board_status` `board_led` `board_device_tools` `board_device_call`

### 联网搜索 — `mcp__web__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `web` |
| 工具数 | 2 |
| 源码 | [`mcp/web/mcp-web.js`](mcp/web/mcp-web.js) |
| 归属 | 自研安全层（SSRF 防护） |

`web_search` `web_fetch`

### 宿主内部 — `mcp__host__*`

| 项 | 内容 |
|---|---|
| MCP serverName | `host` |
| 工具数 | 2 |
| 源码 | [`mcp/host/mcp-host-server.js`](mcp/host/mcp-host-server.js) |
| 归属 | 宿主内部，不建议给模型直接用 |
| 工具 | `snowluma_status`（网关探活）、`host_stats`（CPU / 内存 / 负载 / 磁盘，2026-12-18） |

> **图片视野（2026-12-18）**：DSH 默认会把 >4MP / >4MB 的图自动压缩（她原来"看不清大图"的原因）。
> 已在 profile 给 `attachment-local` 放行到 **8MP / 8MB**；桥接单条媒体上限调到 **16MB**；
> 相册缩略图 800→**1600px**，`album_get` 默认给**原图**。

---

## 二、第三方插件（🔒 原则上不动）

详见 [`third-party/PLUGINS.md`](third-party/PLUGINS.md)。摘要：

| 包 | 作用 | 我们是否改过 |
|---|---|---|
| `surfcore` | 桥接/控制台/社交状态（底座） | **改过**（补丁 0001–0022，见 `deploy/patches/`） |
| `dsh-bili-scroll` | B站浏览/字幕 | 未改（只接线+提示词） |
| `dsh-bili-watch` | B站读正文 | 未改 |
| `dsh-heybox` | 小黑盒登录/设置/生物钟 | 未改 |
| `dsh-video-storyboard` | 视频宫格图 | 未改（升级 0.6.7） |
| `@xmanrui/dsh-im` | IM 底座 | 未改 |

## 三、数据在哪（备份/迁移必看）

| 数据 | 位置 | 说明 |
|---|---|---|
| 相册 | `/root/.dsh/fish-album/` | 图 + 缩略图 + index.json |
| 本子（日记） | `/root/.dsh/surfcore/state/notebook/*.md` | 按天分文件 |
| 表情库 | `/root/.dsh/surfcore/state/stickers.json` | 收藏表情 + 备注 |
| 社交状态 | `state/social-v2.json` | 会话/冷却/agent token |
| 记忆/人格 | `/root/xjy-memory`（git，每日 04:00 备份） | 人格卡 + 记忆快照 |
| B站 凭证 | `/root/.dsh/bili-duty/bili_credential.json` | 0600 |
| 小黑盒 凭证 | `~/.heybox-ai/credentials.json` | 0600，插件自管 |
| 空间/QQ cookies | 网关内存（SnowLuma 登录态） | 不落盘 |

## 四、已知边界与"不算重复"的说明

| 现象 | 说明 |
|---|---|
| `album` 不属于任何平台 | 它是她自己的收藏，来源跨 QQ/B站/空间/网页 —— 按"归属"而不是"来源"放 |
| `qq_get_self_image` vs `qq_my_avatar` | 前者 Q 版形象，后者真实 QQ 头像，两条产线 |
| `qzone_feed_images` vs `album_save` | 前者"看这条说说的图"，后者"存进我相册" |
| `bili_subtitle` vs `bili_watch` | 字幕是"听台词"；bili_watch 是"整套读正文"（含 ASR/OCR 兜底） |

## 五、改代码时的入口

| 想改什么 | 改哪个文件 | 部署方式 |
|---|---|---|
| QQ 消息/资料能力 | `mcp/qq/mcp-qq.js` | `bootstrap/install.sh` |
| 空间能力 | `mcp/qzone/mcp-qzone.js` | 同上 |
| B站互动 | `mcp/bili/mcp-bili.js` | 同上 |
| 小黑盒 | `mcp/heybox/mcp-heybox.js` | 同上 |
| 相册 | `mcp/album/mcp-album.js` | 同上 |
| 板子 | `mcp/board/mcp-board.js` + `server/` | 同上 |
| 桥接行为 | `deploy/patches/*.patch`（改 surfcore） | 打补丁 + 重启 |
| 她的人设/规则 | `bootstrap/templates/preset.agent.cordis.yml` | 部署 + 重启 DSH |
| MCP 注册 | `bootstrap/templates/profile.cordis.patch.yml` | 部署 + 重启 DSH |

### 自主时间（2026-12-12）

让她**不等别人说话**也能自己找事做。桥接里每 60 秒 tick 一次，满足条件就唤醒她并下发一件具体任务（随机抽）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `autonomy.enabled` | true | 总开关 |
| `autonomy.gapMinMs` / `gapMaxMs` | 45 / 120 分钟 | 两次自由时间的随机间隔 |
| `autonomy.dailyMax` | 6 | 每天最多几次 |
| `autonomy.quietStart` / `quietEnd` | 00:30 / 08:30 | 安静时段不打扰 |
| `autonomy.idleMinMs` | 10 分钟 | 她还在跟人聊天时跳过 |

任务池：刷 B站热榜 / 逛小黑盒 / 逛 QQ空间 / 写本子 / 翻相册。
规则：必须至少调用一个工具（收尾不算）；给主人发消息是可选的、最多一条。
状态：`state/autonomy.json`；日志关键字 `[自主]`。