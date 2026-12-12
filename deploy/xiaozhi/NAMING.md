# 命名规范（NAMING）

> 目标：**看名字就知道它属于谁、干什么、在哪**。
> 2026-12-12 按平台重构后确立，后续新增一律照此执行。

## 一、平台划分（固定）

| 平台 | serverName | 工具名前缀 | 源码目录 |
|---|---|---|---|
| QQ 消息/资料 | `qq` | `qq_*` | `mcp/qq/` |
| QQ空间 | `qzone` | `qzone_*` | `mcp/qzone/` |
| B站 | `bili` | `bili_*`（第三方）/ 无前缀（自研互动） | `mcp/bili/` |
| 小黑盒 | `heybox` | `heybox_*` | `mcp/heybox/` |
| 她自己的相册 | `album` | `album_*` | `mcp/album/` |
| 房间板子 | `board` | `board_*` | `mcp/board/` |
| 联网搜索 | `web` | `web_*` | `mcp/web/` |
| 宿主内部 | `host` | — | `mcp/host/` |

**规则**：*平台名 = MCP serverName = 目录名 = 工具名前缀*（第三方插件给的 `bili_*` 保持原样）。
跨平台能力（相册）按**归属**命名，不按来源。

## 二、工具命名

### 对外暴露名（模型看到的）

```
mcp__<平台>__<工具名>
例：mcp__qq__send_message、mcp__qzone__comment、mcp__album__save
```

### 工具名规则

| 场景 | 规则 | 例 |
|---|---|---|
| 新工具 | `<动词>_<对象>`，**不再重复平台词** | `send_image` / `list_stickers` / `comment` |
| 历史工具（已大量引用） | 保留现有 `<平台>_<动词>_<对象>` | `qq_send_message`、`qzone_publish` |
| 第三方插件工具 | **保持原样，不改** | `bili_subtitle`、`bili_watch` |

> 为什么允许历史遗留的 `qq_` 前缀：提示词、桥接的 `TOOL_CONFIG_FLAGS`、她的行为习惯都按这批名字写好了。
> 改名的收益（少两个词）远小于回归风险。**新工具不继承这个债。**

### 动词表（统一用词，避免同义混用）

| 动词 | 含义 | 反例（不要用） |
|---|---|---|
| `send` | 发消息/发图/发语音 | `post`、`push` |
| `get` | 读单个对象 | `fetch`、`read`（读文件除外） |
| `list` | 列多个 | `all`、`query`（搜索才用 search） |
| `search` | 关键词搜 | `find`、`lookup` |
| `set` | 改设置/资料 | `update`、`modify` |
| `save` | 存进自己的仓库（相册） | `add`、`upload` |
| `comment` / `like` | 社区互动 | `reply`（回复评论用 comment 的 comment_id 参数） |
| `publish` | 发布内容（说说/动态） | `post` |

## 三、文件命名

| 类型 | 规则 | 例 |
|---|---|---|
| MCP 服务 | `mcp-<平台>.js` | `mcp-qq.js`、`mcp-qzone.js` |
| Python 辅助 | `<平台>_<用途>.py` | `qzone_media.py` |
| 桥接/底座 | 保持原名（surfcore 自带） | `bridge.js`、`safe-fetch.js` |
| 补丁 | `<四位序号>-<平台>-<说明>.patch` | `0020-qzone-comment.patch` |
| 模板 | `<用途>.cordis.yml` | `preset.agent.cordis.yml` |

## 四、数据目录

```
/root/.dsh/
  fish-album/          她自己的相册（跨平台）
  surfcore/state/      桥接状态（notebook、stickers、social-v2…）
  xjy-memory/          记忆与人格（git 仓库）
  bili-duty/           B站插件数据与凭证
```

规则：**一功能一目录**；凭证类文件权限 0600，永不进 git。

## 五、新增一个能力的 checklist

```
□ 先定平台：qq / qzone / bili / heybox / album / board / web
□ 写进对应 mcp/<平台>/mcp-<平台>.js（第三方能覆盖的，优先用插件，不重复造）
□ 工具名用 <动词>_<对象>
□ 数据放 /root/.dsh/<功能>/ ，凭证 0600
□ 注册：bootstrap/templates/profile.cordis.patch.yml（serverName 用平台名）
□ 放行：plugins/surfcore/qq-tool-restrict.mjs 的 SAFE_EXACT / SAFE_PREFIXES
□ 提示词：bootstrap/templates/preset.agent.cordis.yml 加一段（含分寸要求）
□ 总地图：CAPABILITIES.md 更新一行
□ 部署：bootstrap/install.sh 跑一遍 + 重启 + 冒烟测试
□ 提交：git commit（补丁另存 deploy/patches/）
```

## 六、禁止事项

1. 不在 `mcp/` 之外再放 MCP 服务源码。
2. 不修改第三方插件源码（要改就写补丁 + 标记，见 `third-party/PLUGINS.md`）。
3. 不同平台的能力不进同一个 MCP 服务（例：发说说在 `qzone`，不在 `qq`）。
4. 不新增与现有工具功能重叠的工具；重叠先删旧的或合并参数。
5. 工具名里不再出现平台词前缀（历史遗留除外）。
