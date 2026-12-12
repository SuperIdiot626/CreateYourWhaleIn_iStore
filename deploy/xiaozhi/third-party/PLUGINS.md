# 第三方插件清单（🔒 原则上不动）

> 规则：**能不改就不改。** 必须改时，改动以「补丁文件」形式记录在 `deploy/patches/`，
> 并在下表登记；插件升级后要按补丁重新打一遍（升级会覆盖）。
>
> 最后核对：2026-12-12 · DSH 0.2.1-rc.2

## 一、已安装（profile: web）

| 包名 | 版本 | 作用 | 我们改过吗 | 升级注意 |
|---|---|---|---|---|
| `surfcore` | 0.7.1 | **底座**：桥接 `bridge.js`、控制台、社交状态、工具白名单 | ⚠️ **改过**（补丁 0001–0022） | 升级会覆盖 `bridge.js` / `safe-fetch.js` / `qq-tool-restrict.mjs`，须重打补丁 |
| `@deepseek-ai/dsh-base` | — | DSH 基础 bundle | 否 | — |
| `@deepseek-ai/dsh-web-app` | — | Web 界面 | 否 | — |
| `@xmanrui/dsh-im` | 5.6.0 | IM 底座（SnowLuma 连接） | 否 | — |
| `dsh-bili-scroll` | 2.2.2 | B站浏览/字幕/热榜（约 20 个 `bili_*` 工具） | 否 | Python venv 在 `/root/.dsh/bili-duty/.venv`，插件自带安装脚本 |
| `dsh-bili-watch` | 0.4.5 | B站「读正文」`bili_watch`（字幕→ASR→OCR） | 否（只配了凭证） | 凭证 `~/.dsh/bili-watch/credential.json`（0600） |
| `dsh-heybox` | 0.1.7 | 小黑盒设置页/扫码登录/生物钟 | 否 | 凭证 `~/.heybox-ai/credentials.json` |
| `dsh-video-storyboard` | 0.6.7 | 视频宫格图（`video_storyboard` 等 4 个工具） | 否 | ASR 走 `~/.dsh/asr.json`（当前未配，故意不走本地） |

## 二、我们的改动登记（只管 surfcore）

| 补丁 | 改的文件 | 说明 |
|---|---|---|
| 0001 | `src/*` | 记录 body 用 base64（surfcore 原生） |
| 0002 / 0003 | `src/bridge.js` | 入站自愈 / 对账 |
| 0005 | `src/bridge.js` | 媒体超限提示 |
| 0006 / 0007 | `src/bridge.js`、`plugins/surfcore/lib/http-guard.js` | 控制台局域网入口 / 设置页 Host 允许 |
| 0008 | `src/bridge.js` | QQ 分享卡片（json 段）解析 |
| 0010 | `src/bridge.js` | 收藏表情改 `base64://`（SnowLuma 没挂 napcat 目录） |
| 0011 | `src/safe-fetch.js`、`src/bridge.js` | 容忍 QQ 图片私有头封装 |
| 0013 | `im/bin/qzone_media.py` | 默认目标改主人 |
| 0014 | `plugins/surfcore/qq-tool-restrict.mjs` | 放行 `bili_watch` |
| 0015 | `src/mcp-qq.js`（原 snowluma-safe） | 自己的资料/头像工具 |
| 0016 | 同上 | 签名改「回读校验」（OIDB 999 假失败） |
| 0018 | `src/bridge.js`、`src/mcp-qq.js` | 发图接口 + `qq_send_image` |
| 0019 | `src/mcp-qzone.js` | 空间登录态重试 |
| 0020 | `src/mcp-qzone.js` | 空间评论/回复/点赞 |
| 0021 | `src/mcp-qzone.js` | 好友说说 `target_uin` 推断 |
| 0022 | `src/mcp-qzone.js` | 不猜主人 + `qzone_friends` |

> 完整说明见 `deploy/patches/README.md` 与 `deploy/xiaozhi/README.md` 各阶段。

## 三、绝对不要动的东西

1. `@deepseek-ai/*` 官方包 —— 版本与 DSH 强绑定，装了不兼容的（如 `@deepseek-ai/dsh-tools@0.0.1-rc.1`）会被拒装，强行豁免有崩风险。
2. 第三方插件的 `node_modules` 内部文件 —— 升级即覆盖。
3. `dsh-bili-scroll` 的 Python venv —— 用插件自带 `scripts/` 重建，不要手改。

## 四、升级第三方插件的安全流程

```bash
# 1) 先备份线上
docker exec dsh sh -c 'cp -r /root/.dsh/surfcore /root/.dsh/backups/surfcore-$(date +%F-%H%M)'

# 2) 升级
docker exec dsh dsh plugin --profile web add surfcore@latest

# 3) 重打补丁（升级会覆盖）
for p in deploy/patches/00*.patch; do
  docker exec dsh sh -c "cd /root/.dsh/surfcore && patch -p1 --dry-run < /tmp/$(basename $p)"
done

# 4) 重启 + 冒烟测试
docker restart dsh
# 验证：mcp 服务都在、工具数对、她回消息正常
```

## 五、版本与兼容矩阵

| 组件 | 版本 | 备注 |
|---|---|---|
| DSH | 0.2.1-rc.2 | 不要装 `@deepseek-ai/dsh-tools`（不兼容） |
| Node | v22.x（容器内 `/usr/local/bin/node`） | MCP 服务都用它 |
| SnowLuma | 容器 `snowluma`，:3001 WS / :3000 HTTP | QQ 网关 |
| Python | 3.11（bili-duty venv） | B站插件 |
