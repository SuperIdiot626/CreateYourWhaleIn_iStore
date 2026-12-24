# 换台电脑怎么快速复刻

> 目标：**新机器上从零到「她在 QQ 里能回复、工具齐全」**，尽量一条命令。

## 一、前置（这些不是本仓库能装的）

复刻依赖一个已经存在的宿主，需要提前准备：

| 前置 | 说明 | 检查 |
|---|---|---|
| Linux 宿主 + Docker | iStore / 任意 Debian 系 | `docker version` |
| 容器 `dsh` | 里面跑 DSH + SurfCore + 桥接 | `docker inspect dsh` |
| DSH 0.2.1-rc.2 | `dsh --version` | Web 界面能开 |
| SurfCore | `/root/.dsh/surfcore`（link 到 profile） | `docker exec dsh ls /root/.dsh/surfcore/src/bridge.js` |
| SnowLuma 容器 | QQ 网关（OneBot :3001/:3000） | `docker inspect snowluma` |
| QQ 登录 | SnowLuma 里已登录机器人 QQ | 网关能 `get_login_info` |
| B站 凭证 | `/root/.dsh/bili-duty/bili_credential.json` | 有 sessdata/bili_jct/buvid3/buvid4 |
| 小黑盒 凭证 | `~/.heybox-ai/credentials.json` | 插件设置页扫码一次 |

## 二、复刻步骤（在 iStore 宿主上）

```bash
# 1) 拿代码
git clone <CreateYourWhaleIn_iStore 仓库> ~/whale
cd ~/whale

# 2) 体检（不改任何东西）
./deploy/xiaozhi/bootstrap/install.sh --check

# 3) 正式部署（会备份、装插件、写注册、放白名单、部署提示词、重启、冒烟）
./deploy/xiaozhi/bootstrap/install.sh

# 4) 如果桥接没自己起来（重启后的老毛病）
docker exec -d dsh sh -c 'cd /root/.dsh/surfcore && DSH_WEB_URL=http://127.0.0.1:3080 setsid node src/bridge.js >> state/bridge.spawn.log 2>&1 &'
```

## 三、脚本做了什么

| 步骤 | 内容 | 幂等 |
|---|---|---|
| ① MCP 服务 | 把 `mcp/<平台>/*.js` 投到 `/root/.dsh/surfcore/src/`、python 辅助到 `im/bin/` | 是 |
| ② 第三方插件 | `dsh plugin --profile web add`（已装则跳过） | 是 |
| ③ 数据目录 | 建 `/root/.dsh/fish-album/{files,thumbs}` | 是 |
| ④ MCP 注册 | 把 `templates/profile.cordis.patch.yml` 里缺的 `mcp-*` 块合并进 profile | 是 |
| ⑤ 白名单 | 确保 `qq-tool-restrict.mjs` 放行全部平台前缀 | 是 |
| ⑥ 提示词 | 部署 `templates/preset.agent.cordis.yml`（先备份线上） | 覆盖 |
| ⑦ 重启 | 重启 DSH、拉起 PT 中继、重启桥接 | — |
| ⑧ 冒烟 | 列出 MCP 进程 + 桥接最后一行日志 | — |

## 四、还要手动做的（一次性）

1. **QQ 登录**：SnowLuma 里扫码登录机器人号。
2. **小黑盒登录**：DSH 设置 → 小黑盒 → 扫码（凭证进 `~/.heybox-ai/`）。
3. **B站凭证**：从 bili-duty 复制到 `~/.dsh/bili-watch/credential.json`（需要 buvid4，见 `mcp/qzone` 上方的说明）。
4. **房间板子**（可选）：PC 上跑 `deploy/xiaozhi/server/server.mjs`，板子 OTA 指向 PC 的 IP（写死在固件里）。
5. **surfcore 补丁**：如果 SurfCore 不是我们改过的版本，要按 `deploy/patches/` 逐个打（脚本不自动打，避免误伤）。

## 五、验证清单

```bash
# 工具数（预期：qq 46 / qzone 10 / bili 8 / heybox 8 / album 7 / board 5 / web 2 / host 1）
docker exec dsh sh -c 'ls /root/.dsh/surfcore/src/mcp-*.js'

# 桥接活着
docker exec dsh sh -c 'tail -1 /root/.dsh/surfcore/state/bridge.log'

# 她在 QQ 里回一句话（最直观）
```

## 六、回滚

- profile / preset / restrict 的改动都自动备份在 `/root/.dsh/backups/*.bak-install-*`。
- 数据（相册/本子/记忆）不受脚本影响。
## 七、聊天历史归档（宿主侧，一次性）

qq_history 读的是长期归档 state/chat-archive/<key>.jsonl；它由宿主 cron 的
chat-archive-sync.py 从 SnowLuma 的本地库（/app/data/data/<uin>/messages.db）每 2 分钟同步。
新机器上：

  1. 把 deploy/xiaozhi/scripts/chat-archive-sync.py 放到宿主 /mnt/sata<n>/dsh/home/surfcore/chat-archive-sync.py
  2. 首次全量跑一次：python3 .../chat-archive-sync.py 0
  3. 加 cron：*/2 * * * * python3 .../chat-archive-sync.py 180 >/dev/null 2>&1
  4. 脚本里的 ARCHIVE_DIR / DB_GLOB 按新机器的实际路径改一下

> 为什么需要它：SnowLuma 的 get_friend_msg_history 走 QQ 服务端漫游，只能回约一天
>（C2C 的 message_seq 是发送方各自编号，锚点翻页会断）；本地 messages.db 才有完整历史。
