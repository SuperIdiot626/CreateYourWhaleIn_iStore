# 数据目录（她自己的东西）

> 代码在 git，**数据不在**。备份/迁移时看这张表。

| 数据 | 线上路径 | 备份方式 | 说明 |
|---|---|---|---|
| **相册** | `/root/.dsh/fish-album/` | `tar czf fish-album.tgz -C /root/.dsh fish-album` | `files/` 原图、`thumbs/` 缩略图、`index.json` 元数据 |
| 本子（日记） | `/root/.dsh/surfcore/state/notebook/*.md` | 随 surfcore state 备份 | 按天分文件，她自己写 |
| 收藏表情 | `state/stickers.json` | 随 surfcore state 备份 | 含备注/情绪标注 |
| 社交状态 | `state/social-v2.json` | 随 surfcore state 备份 | 会话、冷却、agent token |
| 记忆/人格 | `/root/xjy-memory` | **git 仓库，每日 04:00 自动推** | 私有仓库，不在本仓库 |
| B站凭证 | `/root/.dsh/bili-duty/bili_credential.json` | **不要进 git**（0600） | 重新扫码可得 |
| 小黑盒凭证 | `~/.heybox-ai/credentials.json` | **不要进 git**（0600） | 插件自管 |
| 板子固件备份 | 本机 `DSH/backup/` | 手动保留 | 官方固件整片备份 |

## 相册结构

```
/root/.dsh/fish-album/
  files/img_xxx.jpg      原图（下载即校验/归一化）
  thumbs/img_xxx.jpg     800px 缩略图（给模型看，省 token）
  index.json             [{ id, file, thumb, bytes, mime, fromUrl, source, note, tags[], savedAt }]
```

## 备份/恢复一组命令

```bash
# 备份
docker exec dsh sh -c 'tar czf - -C /root/.dsh fish-album' > fish-album-$(date +%F).tgz
docker exec dsh sh -c 'tar czf - -C /root/.dsh/surfcore state' > surfcore-state-$(date +%F).tgz

# 恢复
docker exec -i dsh sh -c 'tar xzf - -C /root/.dsh' < fish-album-2026-12-12.tgz
```

> 凭证类（B站/小黑盒/QQ 登录态）**不随包迁移**，新机器重新登录即可。
