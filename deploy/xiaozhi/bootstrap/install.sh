#!/usr/bin/env bash
# 小鱼（QQ 里的 AI）· 一键部署 / 复刻脚本
#
# 用法（在 iStore 宿主上跑，仓库已 clone 到本机）：
#   ./deploy/xiaozhi/bootstrap/install.sh --check     # 只体检，不改任何东西
#   ./deploy/xiaozhi/bootstrap/install.sh            # 部署
#   ./deploy/xiaozhi/bootstrap/install.sh --no-restart # 部署但不重启 DSH
#
# 设计原则：
#   · 幂等：重复跑结果一样；已存在的配置不重复插
#   · 先备份：动 profile / preset / restrict 前都备份到 /root/.dsh/backups
#   · 平台隔离：每个平台一个 MCP 服务一个目录（见 ../CAPABILITIES.md）
#   · 不改第三方插件源码（只接线；surfcore 的补丁另见 deploy/patches/）
set -euo pipefail

CONTAINER="${DSH_CONTAINER:-dsh}"
DRY=0
RESTART=1
for arg in "$@"; do
  case "$arg" in
    --check) DRY=1 ;;
    --no-restart) RESTART=0 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 1 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"             # -> deploy/xiaozhi（mcp/ 所在目录）
TPL="$HERE/templates"
STAMP="$(date +%Y%m%d-%H%M%S)"

say()  { printf '\033[36m[install]\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

need() {
  docker inspect "$CONTAINER" >/dev/null 2>&1 || die "找不到容器 $CONTAINER（先装好 DSH/SurfCore，见 bootstrap/README.md）"
}

# 宿主机路径 -> 容器内路径（仓库在宿主机上，用 docker cp 投递）
deploy_file() { # $1 host file, $2 container path
  local src="$1" dst="$2"
  if [ "$DRY" = 1 ]; then
    say "将部署 $src → $CONTAINER:$dst"
    return
  fi
  docker exec "$CONTAINER" sh -c "mkdir -p \"$(dirname "$dst")\""
  docker cp "$src" "$CONTAINER:$dst"
  ok "部署 $(basename "$dst")"
}

say "工程目录: $REPO"
need

# ── 1) MCP 服务（按平台）─────────────────────────────────────────────
say "① 部署 MCP 服务"
deploy_file "$REPO/mcp/qq/mcp-qq.js"            /root/.dsh/surfcore/src/mcp-qq.js
deploy_file "$REPO/mcp/qzone/mcp-qzone.js"      /root/.dsh/surfcore/src/mcp-qzone.js
deploy_file "$REPO/mcp/qzone/qzone_media.py"    /root/.dsh/im/bin/qzone_media.py
deploy_file "$REPO/mcp/bili/mcp-bili.js"        /root/.dsh/surfcore/src/mcp-bili.js
deploy_file "$REPO/mcp/heybox/mcp-heybox.js"    /root/.dsh/surfcore/src/mcp-heybox.js
deploy_file "$REPO/mcp/album/mcp-album.js"      /root/.dsh/surfcore/src/mcp-album.js
deploy_file "$REPO/mcp/board/mcp-board.js"      /root/.dsh/surfcore/src/mcp-board.js
deploy_file "$REPO/mcp/web/mcp-web.js"          /root/.dsh/surfcore/src/mcp-web.js
deploy_file "$REPO/mcp/host/mcp-host-server.js" /root/.dsh/surfcore/src/mcp-host-server.js

# ── 2) 第三方插件（只装不改）─────────────────────────────────────────
say "② 第三方插件"
PLUGINS=(
  "@xmanrui/dsh-im"
  "dsh-bili-scroll"
  "dsh-bili-watch"
  "dsh-heybox"
  "dsh-video-storyboard"
)
if [ "$DRY" = 1 ]; then
  say "将安装/检查插件: ${PLUGINS[*]}"
else
  for p in "${PLUGINS[@]}"; do
    if docker exec "$CONTAINER" sh -c "test -d /root/.dsh/profiles/web/node_modules/$p"; then
      ok "$p 已安装"
    else
      say "安装 $p"
      docker exec "$CONTAINER" dsh plugin --profile web add "$p" >/dev/null 2>&1 \
        || warn "$p 安装失败（手动跑 dsh plugin --profile web add $p 看原因）"
    fi
  done
fi

# ── 3) 数据目录 ───────────────────────────────────────────────────────
say "③ 数据目录"
if [ "$DRY" = 1 ]; then say "将创建 /root/.dsh/fish-album/{files,thumbs}"; else
  docker exec "$CONTAINER" sh -c 'mkdir -p /root/.dsh/fish-album/files /root/.dsh/fish-album/thumbs'
  ok "fish-album"
fi

# ── 4) profile：MCP 注册（幂等合并）──────────────────────────────────
say "④ MCP 注册（profile）"
if [ "$DRY" = 1 ]; then
  say "将用 templates/profile.cordis.patch.yml 的 mcp-* 块合并进 profile"
else
  docker cp "$TPL/profile.cordis.patch.yml" "$CONTAINER:/tmp/profile.tpl.yml"
  docker exec -i "$CONTAINER" python3 - <<'PY'
import re, shutil, time, os
P = '/root/.dsh/profiles/web/cordis.patch.yml'
tpl = open('/tmp/profile.tpl.yml', encoding='utf-8').read()
cur = open(P, encoding='utf-8').read()
# 抽取模板里所有 mcp-* 注册块（以两个空格缩进的 "- id: mcp-" 起，到下一个同级或更外层为止）
blocks = re.findall(r'(?ms)^    - id: mcp-[a-z-]+\n.*?(?=^    - id: \S|\Z)', tpl)
added = []
for b in blocks:
    m = re.search(r'id: (mcp-[a-z-]+)', b)
    if not m: continue
    mid = m.group(1)
    if re.search(r'(?m)^    - id: %s$' % re.escape(mid), cur):
        continue
    cur = cur.rstrip('\n') + '\n' + b.rstrip('\n') + '\n'
    added.append(mid)
if added:
    shutil.copy2(P, P + '.bak-install-' + time.strftime('%Y%m%d-%H%M%S'))
    open(P, 'w', encoding='utf-8').write(cur)
    print('  + 新增注册:', ', '.join(added))
else:
    print('  = 注册已齐，无需改动')
PY
fi

# ── 5) 工具白名单（幂等）─────────────────────────────────────────────
say "⑤ 工具白名单"
if [ "$DRY" = 1 ]; then say "将确保 SAFE_PREFIXES 含 mcp__{qq,qzone,bili,heybox,album,board,web,host}__"; else
  docker exec -i "$CONTAINER" python3 - <<'PY'
import re, shutil, time
P = '/root/.dsh/surfcore/plugins/surfcore/qq-tool-restrict.mjs'
s = open(P, encoding='utf-8').read()
need = ['mcp__qzone__','mcp__qq__','mcp__host__','mcp__web__','mcp__bili__','mcp__board__','mcp__heybox__','mcp__album__']
missing = [p for p in need if p not in s]
if missing:
    shutil.copy2(P, P + '.bak-install-' + time.strftime('%Y%m%d-%H%M%S'))
    m = re.search(r'const SAFE_PREFIXES = \[(.*?)\];', s, re.S)
    if not m:
        raise SystemExit('SAFE_PREFIXES 没找到')
    inner = m.group(1).rstrip()
    add = ''.join('\n  %r,' % p for p in missing).replace("'", "'")
    s = s[:m.start(1)] + inner + ''.join("\n  '%s'," % p for p in missing) + s[m.end(1):]
    open(P, 'w', encoding='utf-8').write(s)
    print('  + 放行:', ', '.join(missing))
else:
    print('  = 白名单已齐')
PY
fi

# ── 6) 提示词（preset）───────────────────────────────────────────────
say "⑥ 她的人设/规则（preset）"
if [ "$DRY" = 1 ]; then
  say "将部署 preset（会先备份线上版本）"
else
  docker exec "$CONTAINER" sh -c "cp /root/.dsh/surfcore/dsh/agent-presets/qq-chat-v2/agent.cordis.yml /root/.dsh/backups/preset-preinstall-$STAMP.yml 2>/dev/null || true"
  deploy_file "$TPL/preset.agent.cordis.yml" /root/.dsh/surfcore/dsh/agent-presets/qq-chat-v2/agent.cordis.yml
fi

# ── 7) 重启 + 拉起 ───────────────────────────────────────────────────
if [ "$RESTART" = 1 ] && [ "$DRY" = 0 ]; then
  say "⑦ 重启 DSH 并拉起桥接"
  docker restart "$CONTAINER" >/dev/null
  echo "  等待 DSH 启动…"; sleep 55
  docker exec -d "$CONTAINER" sh -c 'cd /root/.dsh/im/pt-work && nohup python3 announce_bridge.py 8899 >> bridge.out 2>&1 &'
  sleep 3
  docker exec "$CONTAINER" sh -c 'for d in /proc/[0-9]*; do c=$(tr "\0" " " < $d/cmdline 2>/dev/null); case "$c" in *src/bridge.js*) kill -TERM $(basename $d) 2>/dev/null;; esac; done' || true
  sleep 5
  docker exec -d "$CONTAINER" sh -c 'cd /root/.dsh/surfcore && DSH_WEB_URL=http://127.0.0.1:3080 setsid node src/bridge.js >> state/bridge.spawn.log 2>&1 &'
  sleep 20
  ok "重启完成"
fi

# ── 8) 冒烟测试 ───────────────────────────────────────────────────────
say "⑧ 冒烟测试"
if [ "$DRY" = 1 ]; then say "跳过（--check 模式）"; exit 0; fi
docker exec "$CONTAINER" sh -c 'for d in /proc/[0-9]*; do c=$(tr "\0" " " < $d/cmdline 2>/dev/null); case "$c" in *mcp-*.js*) echo "  $c";; esac; done' | sed 's#.*/src/##' | grep -v '^sh ' | sort -u
echo
docker exec "$CONTAINER" sh -c 'tail -n 1 /root/.dsh/surfcore/state/bridge.log'
echo
say "完成。工具清单见 ../CAPABILITIES.md；改完记得提交 git。"

