// SnowLuma 网关状态查询 MCP server（stdio）。
// 由 DSH 的 MCP 客户端 spawn（cordis.patch.yml 里 mcp-snowluma-host 行）。
//
// 工具：
//   snowluma_status   —— 检查网关是否在线（只读：HTTP get_login_info）与账号信息
//
// ── 为什么这里**没有**启停 SnowLuma 的工具（2026-09-20 移除，不要加回来）────────────
//
// 曾经有 `start_snowluma` / `stop_snowluma`（`spawn launcher.bat` / `taskkill`），默认关闭、
// 需要 `snowluma.allowProcessControl: true` 才注册。它们被移除，理由不是"危险"，而是**许可**：
//
//   SnowLuma EULA §5.4（中文为准）：「除事先取得著作权人的书面授权外，您仅可为 LICENSE 允许的
//   非商业用途，以专有组件随本软件提供的形式运行该组件；不得复制、修改、单独再分发或再许可该组件。
//   **将其并入第三方安装包或 Docker 镜像、通过自动化脚本部署**，或者将其用于任何商业用途，
//   均须事先取得书面授权。」
//
// 原生组件是**专有组件**；由本程序**程序化启动/结束**它，落在"通过自动化脚本部署"的射程内。
// 即便是"用户已装好、我们帮忙拉起"，也不值得为这点便利去踩一条需要书面授权的条款。
//
// 设计不变量 L6（见规划集 QSH_PLAN.md §6.0）：**QSH 只探测、不部署**——
// 永不安装、复制、打包或自动部署 SnowLuma 及其原生组件，也不程序化启停其进程。
// 用户在 QQ 侧不可用时得到的应该是**可操作的提示**（"请自行启动 SnowLuma"），而不是被代劳。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function getConfig() {
  return loadConfig();
}

function getHostConfig() {
  const c = getConfig();
  const httpUrl = (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const homeDir = c.snowluma?.homeDir ?? (c.snowluma?.launcherPath ? path.dirname(c.snowluma.launcherPath) : '');
  return { httpUrl, homeDir, token: c.snowluma?.accessToken ?? '' };
}

async function gatewayInfo() {
  const { httpUrl, token } = getHostConfig();
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请改为 OneBot HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error) };
  }
}

const server = new McpServer({ name: 'snowluma-host', version: '0.2.0-r4' });

server.tool(
  'host_stats',
  '查看这台机器（宿主）当前的 CPU 使用率、内存占用、负载、磁盘和运行时长——只读。' +
    '主人问「电脑卡不卡」「内存还够吗」时用。数据来自 /proc 与 cgroup。',
  {},
  async () => {
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const mb = (n) => (n / 1024 / 1024);
      const gb = (n) => (n / 1024 / 1024 / 1024);
      const readCpu = () => {
        const line = fs.readFileSync('/proc/stat', 'utf8').split('\n').find((l) => l.startsWith('cpu '));
        const p = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = (p[3] || 0) + (p[4] || 0);
        const total = p.reduce((a, b) => a + b, 0);
        return { idle, total };
      };
      let cgCpu = 0, cgCpu1 = 0;
      try {
        const m = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8').match(/usage_usec\s+(\d+)/);
        cgCpu1 = m ? Number(m[1]) : 0;
      } catch {}
      const t0 = Date.now();
      const c1 = readCpu();
      await sleep(300);
      const c2 = readCpu();
      const t1 = Date.now();
      const dTotal = c2.total - c1.total;
      const cpuPct = dTotal > 0 ? Math.max(0, Math.min(100, 100 * (1 - (c2.idle - c1.idle) / dTotal))) : 0;
      try {
        const m = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8').match(/usage_usec\s+(\d+)/);
        const now = m ? Number(m[1]) : cgCpu1;
        cgCpu = Math.max(0, Math.min(100 * os.cpus().length, 100 * (now - cgCpu1) / Math.max(1, (t1 - t0) * 1000)));
        cgCpu = Math.round(cgCpu / os.cpus().length * 10) / 10; // 折算成"单核百分比"
      } catch {}
      let mem = {};
      try {
        for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
          const parts = line.split(/:\s+/);
          if (parts.length === 2) mem[parts[0]] = parseFloat(parts[1]);
        }
      } catch {}
      const memTotal = (mem.MemTotal || 0) * 1024;
      const memAvail = ((mem.MemAvailable ?? mem.MemFree ?? 0)) * 1024;
      const memUsed = Math.max(0, memTotal - memAvail);
      const swapTotal = (mem.SwapTotal || 0) * 1024;
      const swapFree = (mem.SwapFree || 0) * 1024;
      let cgroupMem = null;
      try {
        const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
        const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
        cgroupMem = { used: cur, max: maxRaw === 'max' ? null : Number(maxRaw) };
      } catch {}
      let disk = null;
      try {
        const s = fs.statfsSync('/');
        const total = s.blocks * s.bsize;
        const free = s.bavail * s.bsize;
        disk = { total, free, usedPct: total > 0 ? 100 * (total - free) / total : 0 };
      } catch {}
      const la = os.loadavg();
      const lines = [
        `CPU：${cpuPct.toFixed(1)}%（${os.cpus().length} 核）  负载：${la.map((x) => x.toFixed(2)).join(' / ')}（1/5/15 分钟）`,
        `内存：${gb(memUsed).toFixed(2)} GB / ${gb(memTotal).toFixed(2)} GB（${memTotal ? (100 * memUsed / memTotal).toFixed(1) : 0}%）；可用 ${gb(memAvail).toFixed(2)} GB`,
      ];
      if (swapTotal > 0) lines.push(`Swap：${gb(swapTotal - swapFree).toFixed(2)} GB / ${gb(swapTotal).toFixed(2)} GB`);
      if (cgroupMem) lines.push(`容器 dsh 内存：${mb(cgroupMem.used).toFixed(0)} MB${cgroupMem.max ? ` / ${mb(cgroupMem.max).toFixed(0)} MB` : ''}`);
      if (disk) lines.push(`磁盘 /：已用 ${gb(disk.total - disk.free).toFixed(1)} GB / ${gb(disk.total).toFixed(1)} GB（${disk.usedPct.toFixed(1)}%）；剩 ${gb(disk.free).toFixed(1)} GB`);
      const up = os.uptime();
      lines.push(`运行时长：${(up / 3600).toFixed(1)} 小时`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读系统状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'snowluma_status',
  '检查 SnowLuma OneBot 网关是否在线（只读探活 get_login_info）。返回网关可达性、QQ 在线状态与账号信息。网关不可达时返回可操作的提示（本程序不会代你启动 SnowLuma）。',
  {},
  async () => {
    const hc = getHostConfig();
    const info = await gatewayInfo();
    // 只读工具：不再暴露本机路径/PID（那需要进程控制能力，而该能力已被移除）。
    const payload = { ...info };
    if (info.reachable === false) {
      payload.hint = 'SnowLuma 网关不可达。请自行启动 SnowLuma（本程序不代装、不代启，原因见项目文档的合规说明 L6）。'
        + (hc.homeDir ? '' : ' 若 config.json 的 snowluma.httpUrl 与实际端口不一致，也请一并检查。');
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

await server.connect(new StdioServerTransport());
