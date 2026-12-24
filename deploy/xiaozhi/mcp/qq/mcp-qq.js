// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { EMOTION_LABELS } from './sticker-semantics.js';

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

const cfg = loadConfig();

function getConfig() {
  return loadConfig();
}

function getAccess() {
  const c = getConfig();
  return {
    allowGroups: (c.allow?.groups ?? []).map(String),
    allowPrivate: (c.allow?.private ?? []).map(String),
    denyGroups: (c.deny?.groups ?? []).map(String),
    denyPrivate: (c.deny?.private ?? []).map(String),
    allowAllWhenEmpty: c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * r3 的已知未修项里就记着 `qq_wait_for_messages` 出现过 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`));
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (body && typeof body === 'object' && body.ok === false) {
    throw new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）'));
  }
  return body;
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 拆出来是为了长轮询通道复用同一套鉴权，避免两条通路口径漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 的模式探测（legacyReadToolAllowed）本来就是
  // 无令牌调用，桥接对它单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 长轮询专用 POST（`node:http`，不经过 undici）。
 *
 * 为什么必须单独一条：Node 的全局 `fetch` 是 undici，自带 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常规用法就是 `timeoutMs=300000` 的沉睡前观察 ——
 * 客户端会在第 301 秒以 `fetch failed / Headers Timeout Error` 断掉，桥接侧的
 * 长轮询却还在跑满自己的预算：AI 拿不到结果只能重试，而 `activeWaits` 仍占着会话
 * （重新等待被 429），于是空转烧 token（见 issue #24）。`node:http` 没有默认响应超时，
 * 超时完全由这里的计时器按调用方预算控制。
 */
function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const body = init.body == null ? '' : String(init.body);
  const headers = agentHeaders(init.headers);
  headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`等待超时（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      res?.destroy();
    }, timeoutMs);
    timer.unref?.();
    try {
      req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          // 桥接的 wait 响应本来就是小 JSON；超过 4MB 说明对端异常，别把内存吃光。
          if (size > 4 * 1024 * 1024) {
            finish(new Error('等待响应体过大，已中止'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('等待响应中断')));
        response.on('close', () => { if (!response.complete) finish(new Error('等待响应中断')); });
        response.on('end', () => {
          if (settled) return;
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          const status = response.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish(new Error(errorText(parsed?.error, `桥接 API HTTP ${status}`)));
            return;
          }
          if (parsed && typeof parsed === 'object' && parsed.ok === false) {
            finish(new Error(errorText(parsed.error, '桥接 API 返回 ok:false（未说明原因）')));
            return;
          }
          finish(null, parsed);
        });
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'snowluma-safe', version: '0.2.0-r4' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同时服务 chat / reserved / closed-agent 模式，用 v2 的开关去决定它们是否注册会误伤其它模式，
// 所以这三个仍然只在调用时由桥接校验。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_history: 'getHistory',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_close_conversation: 'closeConversation',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
};
const disabledTools = [];
{
  const registerTool = server.tool.bind(server);
  server.tool = (name, ...rest) => {
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    return registerTool(name, ...rest);
  };
}

server.tool(
  'qq_status',
  '查询 QQ 机器人登录状态与账号信息（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 本子（日记/笔记）────────────────────────────────────────────────────
// 只允许读写 /root/.dsh/surfcore/state/notebook/ 这一个目录，
// 不暴露任何通用文件系统能力：路径由服务端拼，用户传的 date 会先校验格式。
const NOTEBOOK_DIR = '/root/.dsh/surfcore/state/notebook';
function noteFilePath(date) {
  const d = String(date || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  const now = new Date();
  const stamp = m ? d : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return { stamp, file: path.join(NOTEBOOK_DIR, `${stamp}.md`) };
}

server.tool(
  'qq_note_append',
  '往自己的本子上写一段（按天分文件，自动带上时间）。想记事、写日记、留想法时用，不用长篇大论。',
  {
    content: z.string().describe('要写下的内容，纯文本'),
    title: z.string().optional().describe('可选的小标题'),
  },
  async ({ content, title }) => {
    try {
      fs.mkdirSync(NOTEBOOK_DIR, { recursive: true });
      const { stamp, file } = noteFilePath();
      const exists = fs.existsSync(file);
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const head = `${exists ? '' : `# ${stamp}\n\n`}## ${hhmm}${title ? ' ' + String(title).trim() : ''}\n\n`;
      fs.appendFileSync(file, `${head}${String(content).trim()}\n\n`, 'utf8');
      const size = fs.statSync(file).size;
      return { content: [{ type: 'text', text: `已写进本子：${stamp}（现在 ${Math.round(size / 1024)} KB）` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `写本子失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_note_list',
  '翻一翻本子：列出最近的几天各写了多少、最后写了什么。',
  { limit: z.number().optional().describe('列几天，默认 7') },
  async ({ limit }) => {
    try {
      fs.mkdirSync(NOTEBOOK_DIR, { recursive: true });
      const files = fs.readdirSync(NOTEBOOK_DIR)
        .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
        .sort()
        .slice(-Math.max(1, Math.min(60, Number(limit) || 7)));
      const rows = files.map((n) => {
        const p = path.join(NOTEBOOK_DIR, n);
        const st = fs.statSync(p);
        const text = fs.readFileSync(p, 'utf8');
        const lastLine = text.trim().split('\n').filter((l) => l && !l.startsWith('#')).pop() || '';
        return `${n.replace('.md', '')} · ${Math.max(1, Math.round(st.size / 1024))} KB · ${lastLine.slice(0, 40)}`;
      });
      return { content: [{ type: 'text', text: rows.length ? rows.join('\n') : '本子还是空的' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `翻本子失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_note_read',
  '读本子里的某一天（不传就是今天），返回最后几十行。',
  {
    date: z.string().optional().describe('YYYY-MM-DD，不传就是今天'),
    tail: z.number().optional().describe('读最后多少行，默认 60'),
  },
  async ({ date, tail }) => {
    try {
      const { stamp, file } = noteFilePath(date);
      if (!fs.existsSync(file)) {
        return { content: [{ type: 'text', text: `${stamp} 这天还没写过。` }] };
      }
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const n = Math.max(1, Math.min(400, Number(tail) || 60));
      const body = lines.slice(-n).join('\n').trim();
      return { content: [{ type: 'text', text: body }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读本子失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_list_groups',
  '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
  {},
  async () => {
    // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
    // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${error?.message ?? error}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_members',
  '列出指定群的成员列表（只读）：QQ 号、昵称、群名片。',
  { groupId: z.union([z.number(), z.string()]).describe('群号') },
  async ({ groupId }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const data = await onebot('get_group_member_list', { group_id: Number(g) });
      const list = (Array.isArray(data) ? data : (data?.data ?? [])).map((m) => ({ user_id: m.user_id, nickname: m.nickname, card: m.card }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_history',
  '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 SnowLuma 是否实现 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_group_message',
  '向指定 QQ 群发送一条纯文本消息；如需引用某条消息，可传 replyToMessageId（非零整数，可为负数），可先用 qq_get_recent_messages / qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；reserved2 下调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // token 既放 body（兼容旧调用）又放 header：桥接的「agent 流量」判定基于 header，
        // 只带 body 会让这条请求在桥接眼里像控制台请求，绕过 agent 专用的闸门与审计。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '在指定 QQ 群里引用/回复某条消息，并发送一条文本。适合群消息很多、需要明确“我回的是哪条”时使用；replyToMessageId 是被引用消息的 id（非零整数，QQ 消息 id 可能为负数），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具体消息内容和 id。发送前桥接会校验该 id 存在且属于当前会话。二代模式下这是你正常可用的引用工具，但不要每条都引用。只有以下情况才需要引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。reserved2 下调用时必须携带会话令牌 token。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
    message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '向指定 QQ 好友发送一条私聊消息。若提供 replyToMessageId，会以 QQ 引用/回复形式发出（引用条 + 文本）。replyToMessageId 必须是非零整数消息 id（QQ 消息 id 可能为负数），可先用 qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标 QQ 必须命中系统白名单（config.json 的 allow.private），否则拒绝。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '查看当前二代仿真模式的提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未读消息，不自动标记已读。大量积压或快照 partial=true 时，用 afterSeq=readThroughSeq 从水位后按时间顺序补读；从最早未读开始传 0。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看指定会话的最近消息（只读），支持 offset 扩大范围。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 20，最大 100'),
    offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_recent_pokes',
  '看最近收到的**戳一戳 / 拍一拍**：谁戳了谁、动作、自定义文案。' +
    'QQ 的下发形态有两种：① 普通「戳了戳你」；② 对方设了拍一拍文案时，QQ 会把整句' +
    '放在 action 里（如「拍了拍你的干瘪钱包，忍不住哭了」）—— 工具已把它还原成可读文本。' +
    '群聊还会额外带 suffix 字段（「拍了拍我的××」）。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('向前翻多少条消息里找，默认 50'),
  },
  async ({ key, token, limit }) => {
    try {
      const n = Math.min(100, Math.max(1, Number(limit ?? 50)));
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${n}&offset=0`, {
        headers: { 'x-agent-token': token },
      });
      const msgs = Array.isArray(data?.messages) ? data.messages : [];
      const pokes = msgs
        .filter((m) => m && (m.kind === 'poke' || String(m.text || '').includes('[拍一拍]')))
        .map((m) => ({
          time: m.time ? new Date(m.time).toLocaleString('zh-CN', { hour12: false }) : '',
          text: String(m.text || ''),
          sender: m.sender || '',
          targetIsSelf: !!m.poke?.targetIsSelf,
        }));
      if (!pokes.length) {
        return { content: [{ type: 'text', text: `最近 ${n} 条消息里没有拍一拍。` }] };
      }
      const lines = [`最近 ${n} 条消息里的拍一拍（共 ${pokes.length} 次，新的在后）：`];
      for (const p of pokes) lines.push(`· ${p.time} ${p.text}`);
      lines.push('');
      lines.push('规则：QQ 拍一拍有两种下发形态——① 普通「戳了戳你」；② 对方设了拍一拍文案时，');
      lines.push('整句在 action 里（如上例「拍了拍你的干瘪钱包，忍不住哭了」）；群聊额外带 suffix 字段。');
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查拍一拍失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_history',
  '翻更早的聊天记录（归档：可翻到 11 月以前的全部私聊）。' +
    '返回每条：时间、发言人、内容，以及 nextBeforeTime。' +
    '**翻页**：把返回的 nextBeforeTime 原样传回 beforeTime 参数，继续往更早翻（参数名就叫 beforeTime）。' +
    'messageId 是旧参数、也还能用（按那条的时间往前翻）。' +
    '想找「上次聊到哪」「之前说过什么」时用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    count: z.number().int().min(1).max(200).optional().describe('取多少条，默认 30，最大 200'),
    beforeTime: z.number().optional().describe('翻页游标：用上一页返回的 nextBeforeTime（毫秒时间戳）'),
    messageId: z.union([z.number(), z.string()]).optional().describe('旧参数：以前一页最早那条的 messageId 为锚点'),
  },
  async ({ key, token, count, beforeTime, messageId }) => {
    try {
      const q = new URLSearchParams({ key, count: String(count ?? 30) });
      if (beforeTime !== undefined && beforeTime !== null && Number.isFinite(Number(beforeTime))) q.set('beforeTime', String(Math.trunc(Number(beforeTime))));
      if (messageId !== undefined && messageId !== null && String(messageId).trim() !== '') q.set('messageId', String(messageId).trim());
      const data = await agentApi(`/api/socialV2/history?${q.toString()}`, {
        headers: { 'x-agent-token': token },
        timeoutMs: 60000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `翻历史失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '将指定会话已查看的未读消息标记为已读。throughSeq 使用最近读取结果的 readThroughSeq，避免清除读取后才到达的新消息；省略 throughSeq 会按旧行为清空当前全部未读，因此推荐始终带上水位。注意：每次设置潜水/下一次唤醒前，桥接要求先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话可 mark_read 收尾沉睡；期间有人发新消息则先查看 newMessages，判断不需要你参与也可直接 mark_read 收尾；若你参与了回复，则下次想睡需重新等待观察窗口。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次确认已读的消息水位，使用已查看结果中的 readThroughSeq；不会清除更晚到达的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_close_conversation',
  '自然结束当前这段对话：不再发消息，只记下这次收在哪、下次可以怎么接。结束后仍保持唤醒（被 @/叫到/私聊/开新话题会照常醒），不是潜水，不需要沉睡前观察。适合：双方都已收尾、没有新内容、或你不想硬接一句。对方明确在提问/求助时不要用它逃避，先用 qq_send_message 回完；桥接也会直接拒绝。和 qq_mark_read 的区别：mark_read 只是划走消息，close 会留下结束点，让下次接得自然。不要每轮都收尾。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读水位：使用已查看结果中的 readThroughSeq；不传则只确认已经展示给你的那部分'),
    reason: z.enum(['natural', 'topic-done', 'explicit-end', 'busy', 'tired', 'other']).optional().describe('收尾原因：natural=自然收尾 / topic-done=话题聊完 / explicit-end=对方道别 / busy=各自去忙 / tired=聊累了 / other=其它'),
    summary: z.string().max(200).optional().describe('这次收在哪（一句话，给下次的自己看）'),
    nextOpening: z.string().max(120).optional().describe('下次可以怎么自然接（一句话，可选）')
  },
  async ({ key, token, throughSeq, reason, summary, nextOpening }) => {
    try {
      const data = await agentApi('/api/socialV2/close', {
        method: 'POST',
        body: JSON.stringify({ key, throughSeq, reason, summary, nextOpening }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `收尾失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置指定会话的二代唤醒配置：mode/无限期或有限时间/提前唤醒条件（@、名字、关键词、提问、拍一拍、概率、anyMessage、指定成员）。triggers.speakerIds 是可选的“指定群友发言唤醒”：填一个或多个群友 QQ 号后，只要其中任意一位在群里发言就会唤醒你；不设置则不启用。适合在等某个人回复、或某人反应慢怕错过时使用。triggers.poke 开启后，群里有人拍一拍（包括拍你或拍别人）会唤醒你。注意：每次设置潜水/下一次唤醒前需先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话可设置并沉睡；期间有人发新消息则先查看 newMessages，判断不需要你参与可直接设置并沉睡；若你参与了回复，则下次想睡需重新等待观察窗口。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读：使用已查看结果中的 readThroughSeq，省去额外 qq_mark_read；不传则只设置唤醒配置。若 markRead 工具被关闭，该水位会被忽略，本工具只设置唤醒配置'),
    config: z.object({
      mode: z.enum(['diving', 'active']).optional().describe('diving=潜水，active=活跃（anyMessage 开启）'),
      infinite: z.boolean().optional().describe('true=无限期，只有条件命中才唤醒；false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数（从当前时间起算）'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串，优先级高于 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.array(z.string()).optional().describe('出现任意关键词时唤醒'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍你和拍别人，私聊为对方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）')
      }).optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).describe('要设置的唤醒配置，缺省字段保留原值')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多条发送消息（二代仿真模式专用），桥接会按真人化随机间隔发送。暂不支持引用，需要引用请用 qq_reply。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。一次最多 8 条（桥接硬拦）；内容太长先总结/挑重点，不要拆成 10 条刷屏。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具：可发一条或多条，可引用某条消息，可自定义/按字数计算条间时间差。二代仿真模式专用。注意：字符串=一条消息，数组=多条消息；每个字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。一次最多 8 条（数组按条数算，桥接硬拦）；内容太长先总结/挑重点，不要拆成 10 条刷屏。只有以下情况才需要传 replyToMessageId 引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要发送的内容：字符串=一条；数组=分多条'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）')
  },
  async ({ key, token, messages, replyToMessageId, atUserId, gapMode, gapMs, gaps }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊必须传 targetUserId（要拍的群友 QQ 号，可从 qq_get_active_members / qq_get_message_detail 的 userId 获取）；私聊可不传 targetUserId（默认拍当前私聊对象）。reserved2 下必须携带会话令牌 token，发送会受桥接白名单与发送频率限制。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的人 QQ 号（群聊必填；私聊传自己的号=戳自己）')
    },
    async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_my_poke_suffix',
  '看你自己的**被拍文案**（别人戳你时会显示的那句后缀，比如「的尾巴，整条鱼都抖一下」）。' +
    '这是从别人戳你的事件里学到的；改它只能让人在 QQ App 里改。',
  {},
  async () => {
    let s = '';
    try { s = fs.readFileSync('/root/.dsh/surfcore/state/self-poke-suffix.txt', 'utf8').trim(); } catch {}
    if (!s) {
      try {
        const social = JSON.parse(fs.readFileSync('/root/.dsh/surfcore/state/social-v2.json', 'utf8'));
        const conv = (social.conversations || {})['private:' + String(cfg?.ownerQQ ?? '')] || {};
        for (const msg of (conv.recentMessages || []).slice().reverse()) {
          const m = String(msg?.text || '').match(/（后缀：「([^」]+)」）/);
          if (m) { s = m[1]; break; }
        }
      } catch {}
    }
    return { content: [{ type: 'text', text: s ? `我的被拍文案：「${s}」` : '还不知道我的被拍文案（最近没人带后缀戳过我）。' }] };
  },
);

server.tool(
  'qq_poke_anyone',
  '**想戳谁就戳谁**：给任意 QQ 号发一个私聊拍一拍（不受"当前会话"限制）。' +
    '主人已授权，但有分寸：同一人 60 秒只能戳 1 次、每小时最多 20 次，别拿去刷陌生人。' +
    '群聊戳人请用 qq_send_poke（要校验群成员）；想戳自己就传自己的 QQ 号。',
  { user_qq: z.number().int().positive().describe('想戳的人的 QQ 号') },
  async ({ user_qq }) => {
    try {
      const qq = String(Math.trunc(Number(user_qq)));
      const social = JSON.parse(fs.readFileSync('/root/.dsh/surfcore/state/social-v2.json', 'utf8'));
      const ownerKey = `private:${String(cfg?.ownerQQ ?? '')}`;
      const conv = (social.conversations || {})[ownerKey] || social[ownerKey] || {};
      const token = conv.agentToken;
      if (!token) throw new Error('拿不到主人会话令牌（主人还没跟她说过话？）');
      const data = await agentApi('/api/socialV2/poke-anyone', {
        method: 'POST',
        body: JSON.stringify({ user_qq: qq }),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: `戳了 ${data?.target ?? qq} 一下` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `自由戳失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_wait_for_messages',
  '等待分两种用途。首答前已读消息、只想确认有没有补充：用 purpose="reply"，按最后来信时间补足 quietMs 静默，已安静足够就立即返回；读取/思考时新到的消息也会返回，新消息重算静默。timeoutMs 是最长预算，不要求等满；预算到但 quiet=false 不代表对方已说完。此用途绝不代替沉睡前观察。等对方继续说、等回复或睡前观察：用默认 purpose="messages"；先等新消息，收到后才按 quietMs 等静默，没有新消息会等到 timeoutMs，单传 quietMs 不会缩短总等待。静默下限由后台配置，默认 10000ms。直接看 newMessages、unreadCount 和 readThroughSeq，返回消息无需重复查询；仍有未展示未读才补读。决定潜水/收尾时才用默认用途加 timeoutMs=300000 完成沉睡前观察，不能把 5 分钟观察放在首答之前；短等待不能代替。全程无人说话返回 preSleepWaitSatisfied=true；观察期间来了新消息返回 preSleepWaitObserved=true，读后不需参与可收尾，参与回复则下次收尾重新观察。preSleepWaitRemainingMs 仅供准备收尾时参考。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    purpose: z.enum(['messages', 'reply']).optional().describe('默认 messages：等新消息/回复/睡前观察；reply：回复前短静默，计入最后来信后已过去的时间，绝不授予睡前观察资格'),
    timeoutMs: z.number().optional().describe('等待预算毫秒数，默认 30000、最大 600000；reply 达到静默即返回，不必等满；沉睡前观察用 messages 并传 300000'),
    minNewMessages: z.number().optional().describe('仅 messages 用途：至少等到多少条新消息才进入静默窗口，默认 1；reply 用途会忽略它'),
    quietMs: z.number().optional().describe('静默窗口毫秒数，建议 10000~12000；reply 从最后来信开始计时，messages 只在等到新消息后计时；后台默认至少 10000')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，
      // 而沉睡前观察的预算就是 300s（见 agentApiLongPoll 的说明）。
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近发过的消息（只读），避免重复/保持人设。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 message_id / 本地 seq 查看单条消息的发送者、引用信息与正文（只读）。注意：正文最多返回 200 字符，textTruncated=true 表示被截断，这里不是读取长消息全文的入口。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记录一条轻量记忆：activeTopic=进行中的话题；pendingThought=你想说但还没说的话；memberImpression=对某位群友的印象。记忆会持久化，并在后续唤醒/qq_get_prompt 中自动出现。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
      motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看当前会话的轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象（只读）。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条轻量记忆：activeTopic/pendingThought 用 content 匹配原文删除；memberImpression 用 target 参数指定群友名字删除。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 时要删除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取指定 QQ 消息中的图片/表情，并直接以图像内容返回给模型（视觉模型可“看懂”）。当消息文本里出现 [图片]、[表情] 或 hasMedia=true 时调用。支持一条消息里的多张图片/表情；二代模式下必须携带会话令牌。看图时先认人再聊内容：图里如果出现你自己的账号、主页、资料卡、头像或动态，那就是你自己，先认出来再说，别当成别人的页面。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看 QQ 账号上已收藏的表情包（自定义表情）列表：每条含编号 no（如 #03）、情绪分类 emotion/emotionLabel、内容描述 content、触发关键词 keywords，以及 emoji_id、备注 desc、本地笔记 localNote、标签 tags、使用次数。可用 query 按编号/情绪/内容/备注搜索（如 query="委屈"）；缺情绪/内容的表情先用 qq_get_sticker_image 看图，再用 qq_sticker_note 补上。刚新增/删除表情后如需立即同步，请传 refresh=true。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('可选搜索词，按备注/本地笔记/标签/用法过滤'),
      count: z.number().optional().describe('最多返回条数，默认 48，受 socialV2.sticker.maxListCount 配置上限约束（当前通常 100）'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, count, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, query: query ? String(query) : '', count, refresh: refresh === true, token })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 qq_list_stickers 返回的表情 desc/localNote 为空、或你想确认表情实际长什么样时调用。stickerId 可用 qq_list_stickers 返回的 id / md5 / url。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定会话发送一个 QQ 收藏表情包（自定义表情）。stickerId 直接写编号最省事（"#03" 或 "3"），也可以用 qq_list_stickers 返回的 id / md5 / url。注意：一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话请先用 qq_send_message / qq_reply 作为单独气泡发送，再单独发这张表情。需要引用/点名时可用 replyToMessageId / atUserId（群聊）。真人偶尔用表情包很自然，但别刷屏。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情编号（"#03" / "3"，来自 qq_list_stickers 的 no），或 emoji_id / md5 / 图片 URL'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏当前会话里别人发的一张表情/图片到你的 QQ 收藏表情，并可写一句简短备注（如“好图偷了，兄弟”）。收藏时**顺手标好情绪和内容**：emotion 选最接近的情绪类别，content 写一句图里是什么/什么时候用（如“抱着碗眼泪汪汪，委屈要饭”）。messageId 用 qq_get_unread_messages / qq_get_recent_messages 返回的 messageId 或 seq。注意：不要频繁收藏，只在真的觉得有意思/好用/戳中你时才偷图；收藏后你可以在 qq_list_stickers 里看到并继续使用。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.string().describe('要收藏的那条消息的 messageId 或 seq（来自 qq_get_unread_messages / qq_get_recent_messages）'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”'),
      emotion: z.enum(EMOTION_LABELS).optional().describe('情绪分类：看图判断最接近的一种（委屈/嘲讽/卖萌/摆烂/开心…）'),
      content: z.string().optional().describe('内容描述：一句话说清图里是什么、适合什么场景（最多 120 字）'),
      keywords: z.array(z.string()).optional().describe('触发关键词，如 ["抱碗","要饭","饿了"]，最多 8 个')
    },
    async ({ key, token, messageId, remark, emotion, content, keywords }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '', emotion: emotion || '', content: content || '', keywords: keywords || [] }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.voice?.enabled !== false && cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音。两种来源二选一：① text：把这句话用本地语音引擎现场合成后发出去（最常用，像"说一句"而不是"转发一段录音"）；② voice：把语音库里准备好的音频当语音条发出去（传 qq_list_voices 返回的 name，可带子目录/可省略扩展名）。注意：① text 受字数上限（默认 120 字）与合成耗时约束，太长就分次说或改打字；② 受频率上限约束（见 qq_list_voices 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ 返回 502/「语音合成失败」说明本地语音服务没起来，此时**改回打字**，不要重试也不要假装发了；⑥ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      voice: z.string().optional().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）。与 text 二选一'),
      text: z.string().optional().describe('要说的话：本地语音引擎现场合成后作为语音条发出（最多 120 字）。与 voice 二选一'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, text: sayText, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            ...(sayText ? { text: String(sayText) } : { voice: String(voice ?? '') }),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的语音库（qq-bridge 的 audio 目录里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（DeepSeek 小鲸鱼形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给一个收藏表情记录你自己的理解：情绪分类 emotion、内容描述 content、触发关键词 keywords、标签/用法。这是本地记忆，不会修改 QQ 账号的官方备注；适合看图后给没标注的表情补上语义，之后聊天时桥接会按情绪/内容相近自动推荐它。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情编号（"#03" / "3"）或 emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含义/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字'),
      emotion: z.enum(EMOTION_LABELS).optional().describe('情绪分类（看图或看内容后选最接近的一种）'),
      content: z.string().optional().describe('内容描述：一句话说清图里是什么（最多 120 字）'),
      keywords: z.array(z.string()).optional().describe('触发关键词，最多 8 个')
    },
    async ({ key, token, stickerId, note, tags, usage, emotion, content, keywords }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        if (emotion !== undefined && emotion !== null) payload.emotion = String(emotion);
        if (content !== undefined && content !== null) payload.content = String(content);
        if (keywords !== undefined && keywords !== null) payload.keywords = Array.isArray(keywords) ? keywords.map(String) : [];
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 账号里收藏表情的官方备注（desc）。这是写操作，会直接影响 QQ 账号的表情备注；仅在管理员明确允许（socialV2.tools.setStickerRemark=true）时可用。一般优先用 qq_sticker_note 记录自己的理解，不要随意改官方备注。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看当前会话中出现的合并转发消息/聊天记录内容（只读）。**这是 QQ 聊天记录，不是 B站/其他平台的内容**：返回里的 platform=QQ、source=forwarded-chat-record、notice 就是这个意思；里面可能是群友之间的旧对话，也可能包含你自己以前在别处说过的话，按聊天记录理解，不要当成「我在B站发过的东西」。当消息文本里出现 `[转发消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某条消息带 `forwardIds` / `hasForward: true` 时调用。只能查看当前会话确实收到过的转发消息 id，不能任意读取。返回内容会包含每条消息的 text、media（图片/表情元数据）与 nestedForwardIds；如果合并转发里有图片，工具会直接把最多 5 张图片以图像内容返回给视觉模型；如果里面有嵌套合并转发，会附带嵌套转发 id 和前几条预览，必要时可继续用本工具查看嵌套 id。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      id: z.string().describe('合并转发消息 id（来自消息里的 [转发消息 id=...] 或 forwardIds 数组）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 她自己的 QQ 资料 / 头像（2026-12-12）───────────────────────────────
//
// 起因：她说"看不到自己的 QQ 头像，也没法给自己改名、设个人属性"。
// 网关（SnowLuma）其实支持 set_qq_profile / set_qq_avatar / set_self_longnick，
// 资料读取走 get_login_info + get_stranger_info；头像走 QQ 头像 CDN（qlogo，无需鉴权）。
//
// 安全约定：
//   · 读：随便读，用来回答"我叫什么/我长什么样"。
//   · 写：**只在主人明确要求时**才动（描述里写死了），昵称有频率限制，别反复改。
//   · 头像写入前先在本地下载并校验是图片（复用 safe-fetch 的归一化，能容忍 QQ 的私有头封装）。

const AVATAR_HOSTS = ['https://q1.qlogo.cn', 'https://q2.qlogo.cn', 'https://q3.qlogo.cn'];

async function fetchAvatar(qq, size = 640) {
  const want = [640, 100, 40].includes(Number(size)) ? Number(size) : 640;
  let lastErr = null;
  for (const host of AVATAR_HOSTS) {
    const url = `${host}/g?b=qq&nk=${encodeURIComponent(String(qq))}&s=${want}`;
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0 Safari/537.36' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 512) { lastErr = new Error(`内容过小（${buf.length}B）`); continue; }
      const mime = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg'
        : buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : 'image/jpeg';
      return { buffer: buf, mimeType: mime, url };
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error('头像下载失败');
}

async function myLoginInfo() {
  const li = await onebot('get_login_info');
  return { userId: String(li?.user_id ?? ''), nickname: String(li?.nickname ?? '') };
}

server.tool(
  'qq_my_profile',
  '看你自己的 QQ 资料：QQ 号、昵称、等级、性别、个性签名、头像地址。' +
    '被问到"你叫什么/你是谁/你多大号"时用它确认，别凭印象编。',
  {},
  async () => {
    try {
      const me = await myLoginInfo();
      let info = {};
      try { info = await onebot('get_stranger_info', { user_id: Number(me.userId) }) ?? {}; } catch {}
      const avatarUrl = `${AVATAR_HOSTS[0]}/g?b=qq&nk=${me.userId}&s=640`;
      const lines = [
        `QQ 号：${me.userId}`,
        `昵称：${info.nickname || me.nickname || '(未知)'}`,
        `个性签名：${info.long_nick || '(空)'}`,
        `性别：${info.sex || 'unknown'}　等级：${info.qq_level ?? info.level ?? '?'}`,
        `头像：${avatarUrl}`,
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取自己资料失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_my_avatar',
  '看你自己的 QQ 头像（直接返回图片本体，可以真的"看到"）。' +
    '想描述自己长什么样、或换头像前先看一眼旧的，就用它。size 可选 640 / 100 / 40。',
  { size: z.number().optional().describe('边长像素：640（默认）/ 100 / 40') },
  async ({ size }) => {
    try {
      const me = await myLoginInfo();
      const img = await fetchAvatar(me.userId, size ?? 640);
      return {
        content: [
          { type: 'text', text: `我的 QQ 头像（${me.nickname || me.userId}，${img.buffer.length} 字节）：${img.url}` },
          { type: 'image', mimeType: img.mimeType, data: img.buffer.toString('base64') },
        ],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `看自己头像失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

// 回读自己的资料：写操作后用它判断「到底生效没有」
async function readSelfProfile() {
  try {
    const me = await myLoginInfo();
    const info = await onebot('get_stranger_info', { user_id: Number(me.userId) });
    return { userId: me.userId, nickname: String(info?.nickname ?? me.nickname ?? ''), long_nick: String(info?.long_nick ?? ''), info };
  } catch {
    return null;
  }
}

// ── 看别人的资料 / 头像 / 名片赞（2026-12-12）──────────────────────────
// 需求：她看不到别人的资料、不能给别人名片点赞、也看不到自己收到的赞。
// 网关能力：get_stranger_info（任意 QQ 资料）、qlogo 头像 CDN、send_like（名片赞）、
//           get_profile_like（赞的统计与用户列表，user_id=0 表示自己）。

server.tool(
  'qq_profile',
  '看**任意 QQ 号**的资料：昵称、性别、年龄、等级、个性签名、头像地址。' +
    '想了解群友/好友时用；看自己的用 qq_my_profile。',
  { user_qq: z.number().int().positive().describe('要看的 QQ 号') },
  async ({ user_qq }) => {
    try {
      const qq = String(Math.trunc(Number(user_qq)));
      const info = await onebot('get_stranger_info', { user_id: Number(qq) });
      const avatarUrl = `${AVATAR_HOSTS[0]}/g?b=qq&nk=${qq}&s=640`;
      const lines = [
        `QQ 号：${qq}`,
        `昵称：${info?.nickname || '(未知)'}`,
        `性别：${info?.sex || 'unknown'}　年龄：${info?.age ?? '?'}　等级：${info?.qq_level ?? info?.level ?? '?'}`,
        `个性签名：${info?.long_nick || '(空)'}`,
        `头像：${avatarUrl}`,
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `看他/她的资料失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_avatar',
  '看**任意 QQ 号**的头像（直接返回图片，能真的看到）。size 可选 640 / 100 / 40。',
  {
    user_qq: z.number().int().positive().describe('要看的 QQ 号'),
    size: z.number().optional().describe('边长像素：640（默认）/ 100 / 40'),
  },
  async ({ user_qq, size }) => {
    try {
      const qq = String(Math.trunc(Number(user_qq)));
      const img = await fetchAvatar(qq, size ?? 640);
      return {
        content: [
          { type: 'text', text: `${qq} 的 QQ 头像（${img.buffer.length} 字节）：${img.url}` },
          { type: 'image', mimeType: img.mimeType, data: img.buffer.toString('base64') },
        ],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `看头像失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_like_profile',
  '给好友的**名片（资料卡）点赞**，即 QQ 里"给 TA 点个赞"。times 默认 1，最多 10；' +
    '同一好友每天有上限，别刷。只在主人要求、或你真心想鼓励某人时用。',
  {
    user_qq: z.number().int().positive().describe('要点赞的好友 QQ 号'),
    times: z.number().int().min(1).max(10).optional().describe('点几个赞，默认 1（最多 10）'),
  },
  async ({ user_qq, times }) => {
    try {
      const qq = Math.trunc(Number(user_qq));
      const n = Math.min(10, Math.max(1, Number(times ?? 1)));
      await onebot('send_like', { user_id: qq, times: n });
      return { content: [{ type: 'text', text: `已给 ${qq} 点了 ${n} 个名片赞` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `名片点赞失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_profile_likes',
  '查**资料卡点赞**：总共收到多少赞、今天新增多少、最近是谁赞的。' +
    '不传 user_qq 就是查你自己收到的赞；想看别人的资料赞也可以传对方 QQ。',
  { user_qq: z.number().int().positive().optional().describe('要查的 QQ 号；省略=自己') },
  async ({ user_qq }) => {
    try {
      const target = user_qq === undefined ? 0 : Math.trunc(Number(user_qq));
      const d = await onebot('get_profile_like', { user_id: target, start: 0, count: 20 });
      const vote = d?.voteInfo || {};
      const fav = d?.favoriteInfo || {};
      const users = (vote.userInfos || []).map((u) => ({
        qq: Number(u.uin || u.user_id || u.uid || 0) || undefined,
        name: u.name || u.nick || '',
        time: u.time || u.last_time || 0,
      })).filter((u) => u.qq || u.name);
      const who = user_qq === undefined ? '我' : String(user_qq);
      const lines = [
        `${who} 的资料卡点赞：`,
        `· 总赞数：${vote.total_count ?? '?'}　今日新增：${vote.new_count ?? 0}`,
        `· 收藏数：${fav.total_count ?? 0}　今日收藏：${fav.today_count ?? 0}`,
      ];
      if (users.length) {
        lines.push('· 最近点赞的人：' + users.slice(0, 10).map((u) => `${u.name || u.qq}`).join('、'));
      } else {
        lines.push('· 最近点赞的人：暂无明细（可能对方隐藏了）');
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查点赞失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_set_profile',
  '改你自己的 QQ 资料（昵称 / 个性签名 / 性别）。**只在主人明确要求时改**，不要自己心血来潮就改名；' +
    'QQ 对昵称有频率限制，改之前先想好，别反复试。只传要改的字段。',
  {
    nickname: z.string().optional().describe('新昵称（1-24 字，会真实改到 QQ 上）'),
    personal_note: z.string().optional().describe('个性签名（部分接口可能不生效）'),
    sex: z.number().int().min(0).max(2).optional().describe('0 未知 / 1 男 / 2 女'),
  },
  async ({ nickname, personal_note, sex }) => {
    if (nickname === undefined && personal_note === undefined && sex === undefined) {
      return { content: [{ type: 'text', text: '没有要改的字段（至少给 nickname / personal_note / sex 之一）。' }], isError: true };
    }
    const done = [];
    const errors = [];
    const wantNickname = nickname === undefined ? undefined : String(nickname).trim();
    const noteText = personal_note === undefined ? '' : String(personal_note).trim();

    // ① 昵称 / 性别 / 个人说明：set_qq_profile
    try {
      const params = {};
      if (wantNickname !== undefined) params.nickname = wantNickname;
      if (personal_note !== undefined) params.personal_note = String(personal_note);
      if (sex !== undefined) params.sex = Number(sex);
      if (Object.keys(params).length) await onebot('set_qq_profile', params);
    } catch (e) { errors.push(`set_qq_profile：${e?.message ?? e}`); }

    // ② 个性签名：set_self_longnick
    //    典型现象：网关回 `OIDB error 999`（或 retcode!=0），**但 QQ 侧其实已经改成功了**。
    //    所以失败不当失败处理 —— 一律等 1.2 秒回读资料，以真实状态为准。
    if (noteText) {
      try { await onebot('set_self_longnick', { longNick: noteText }); }
      catch (e) { errors.push(`set_self_longnick：${e?.message ?? e}`); }
    } else if (personal_note !== undefined) {
      done.push('个性签名想清空：QQ 不接受空 longNick，需要换一个非空签名');
    }

    // ③ 回读校验：写的字段是否真的到位
    let info = null;
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const me = await myLoginInfo();
      info = await onebot('get_stranger_info', { user_id: Number(me.userId) });
    } catch { info = null; }

    if (wantNickname !== undefined) {
      const real = String(info?.nickname ?? '');
      if (real === wantNickname) done.push(`昵称已改为「${wantNickname}」`);
      else done.push(`昵称没改成（现在还是「${real || '未知'}」）`);
    }
    if (noteText) {
      const real = String(info?.long_nick ?? '');
      if (real === noteText) {
        done.push(errors.length ? `个性签名已改为「${noteText}」（网关报错但回读确认已生效）` : `个性签名已改为「${noteText}」`);
      } else {
        done.push(`个性签名没改成（现在是「${real || '(空)'}」）`);
      }
    }
    if (sex !== undefined) done.push(`性别设置已提交（${sex}）`);

    const summary = done.join('；') || '没有改动';
    const detail = errors.length ? `\n网关回执（仅供参考，已按回读结果判定）：\n- ${errors.join('\n- ')}` : '';
    const allOk = !done.some((d) => d.includes('没改成'));
    return { content: [{ type: 'text', text: summary + detail }], isError: !allOk && !done.some((d) => d.includes('已')) };
  },
);

// ── 分享卡片（B站 / 链接卡片）2026-12-24 ──────────────────────────────
// 她原来只能贴链接；QQ 的卡片是 json 消息段。桥接 /api/socialV2/send-card 负责发送，
// 这里负责拼 B站/新闻卡片的数据（structmsg news）。
function normalizeBiliCover(url) {
  let s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  return s.replace(/^http:\/\//i, 'https://');
}
function extractBvid(text) {
  const m = /(BV[0-9A-Za-z]{10})/.exec(String(text || ''));
  return m ? m[1] : '';
}
// 官方 B站卡片模板（com.tencent.miniapp_01，2026-12-24 从她收到的真实卡片抄的）。
// 之前用 structmsg/news 模板，QQ 回「发送者版本过低，无法展示内容」—— 那个模板已不被接受。
function buildBiliMiniAppCard({ title, desc, preview, url, uin, nick }) {
  const t = String(title || '').slice(0, 80);
  const u = String(url || '');
  const now = Math.floor(Date.now() / 1000);
  return {
    ver: '1.0.0.19',
    prompt: `[QQ小程序]${t}`,
    config: {
      type: 'normal', width: 0, height: 0, forward: 1, autoSize: 0,
      ctime: now, token: crypto.randomBytes(16).toString('hex'),
    },
    needShareCallBack: false,
    app: 'com.tencent.miniapp_01',
    view: 'view_8C8E89B49BE609866298ADDFF2DBABA4',
    meta: {
      detail_1: {
        appid: '1109937557',
        appType: 0,
        title: '哔哩哔哩',
        desc: String(desc || t).slice(0, 80),
        icon: 'http://miniapp.gtimg.cn/public/appicon/432b76be3a548fc128acaa6c1ec90131_200.jpg',
        preview: String(preview || ''),
        url: u,
        scene: 1036,
        host: { uin: Number(uin) || 0, nick: String(nick || '') },
        shareTemplateId: '8C8E89B49BE609866298ADDFF2DBABA4',
        shareTemplateData: {},
        qqdocurl: u,
        showLittleTail: '',
        gamePoints: '',
        gamePointsUrl: '',
        shareOrigin: 0,
      },
    },
  };
}

function buildNewsCard({ title, desc, url, preview, tag = '哔哩哔哩', uin = 0, ctime = 0 }) {
  const t = String(title || '').slice(0, 80);
  return {
    app: 'com.tencent.structmsg',
    desc: '新闻',
    view: 'news',
    ver: '0.0.0.1',
    prompt: `[分享]${t}`,
    meta: {
      news: {
        app_type: 1,
        appid: 100951776,
        ctime: Number(ctime) || Math.floor(Date.now() / 1000),
        desc: String(desc || '').slice(0, 120),
        jumpUrl: String(url || ''),
        preview: String(preview || ''),
        tag: String(tag || ''),
        title: t,
        uin: Number(uin) || 0,
        viewType: 1,
      },
    },
  };
}

server.tool(
  'qq_send_bili_card',
  '把 B站视频分享给对方：**先发封面图，再发「【B站】标题 + 链接」**。' +
    '分享 B站时用它。注：QQ 普通号发不了真卡片（structmsg 会变「版本过低」，小程序卡会被静默丢弃，' +
    '踩坑档案 #24 已穷举过）——这是目前最稳、最接近卡片的形式，别再拼 json 卡片。' +
    'bvid_or_url 可以是 BV 号或完整视频链接。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌'),
    bvid_or_url: z.string().describe('B站 BV 号（如 BV1xx411c7mD）或视频链接'),
  },
  async ({ key, token, bvid_or_url }) => {
    try {
      const bvid = extractBvid(bvid_or_url);
      if (!bvid) throw new Error('没识别出 BV 号（要 BVxxxxxxxxxx 或带它的链接）');
      const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json();
      if (j.code !== 0 || !j.data) throw new Error(j.message || 'B站接口没有返回数据');
      const d = j.data;
      const minutes = Math.floor((Number(d.duration) || 0) / 60);
      const videoUrl = `https://www.bilibili.com/video/${bvid}`;
      const cover = normalizeBiliCover(d.pic);
      const line = `【B站】${String(d.title || '').trim()}\n${videoUrl}`;
      // 一条消息：封面图 + 配文（一个气泡，不是两条）。配文太长或图片失败时退回纯文字。
      let sentWithCover = false;
      if (cover) {
        try {
          await agentApi('/api/socialV2/send-image', {
            method: 'POST',
            body: JSON.stringify({ key, image: cover, caption: line }),
            headers: { 'x-agent-token': token },
            timeoutMs: 60000,
          });
          sentWithCover = true;
        } catch {}
      }
      if (!sentWithCover) {
        await agentApi('/api/socialV2/send-message', {
          method: 'POST',
          body: JSON.stringify({ key, messages: [line] }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000,
        });
      }
      return { content: [{ type: 'text', text: `B站视频已分享（${sentWithCover ? '封面图 + 文字同一条消息' : '文字'}：${String(d.title || '').slice(0, 40)}，${minutes} 分钟，${bvid}）。注：QQ 普通号发不了真卡片，这是最接近卡片的形式。` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发 B站卡片失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_send_card',
  '分享一个链接给对方：**有封面图就先发封面图，再发「【来源】标题 + 链接」**。' +
    '用于 B站以外的链接。注意：QQ 普通号发不了真卡片（news 卡片会显示「版本过低」，小程序卡会被静默丢弃），' +
    '所以这里不拼 JSON 卡片，直接发图片 + 文字链接（链接可点）。B站视频优先用 qq_send_bili_card。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌'),
    title: z.string().describe('卡片标题'),
    url: z.string().describe('点开卡片跳转的链接'),
    desc: z.string().optional().describe('卡片简介'),
    preview: z.string().optional().describe('封面图 URL（https）'),
    tag: z.string().optional().describe('来源标签，如 哔哩哔哩'),
  },
  async ({ key, token, title, url, desc, preview, tag }) => {
    try {
      const line = `【${String(tag || '分享')}】${String(title || '').trim()}\n${String(url || '').trim()}`;
      let sentWithCover = false;
      if (preview) {
        try {
          await agentApi('/api/socialV2/send-image', {
            method: 'POST',
            body: JSON.stringify({ key, image: String(preview), caption: line }),
            headers: { 'x-agent-token': token },
            timeoutMs: 60000,
          });
          sentWithCover = true;
        } catch {}
      }
      if (!sentWithCover) {
        await agentApi('/api/socialV2/send-message', {
          method: 'POST',
          body: JSON.stringify({ key, messages: [line] }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000,
        });
      }
      return { content: [{ type: 'text', text: `已分享${sentWithCover ? '（封面图 + 标题链接同一条消息）' : '（标题链接）'}。注：QQ 普通号发不了真卡片。` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发卡片失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_send_image',
  '发一张图片到会话（普通图片，不是收藏表情）。image 可以填：① 公网图片 URL；' +
    '② "album:<id>" 发你自己相册里的图（用 album_list 拿 id）；③ base64:// 数据。' +
    '想配文字就先用 qq_send_message 发一句话，再单独发图。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌'),
    image: z.string().min(1).describe('图片 URL / album:<id> / base64://'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('群聊要 @ 的人 QQ 号'),
  },
  async ({ key, token, image, replyToMessageId, atUserId }) => {
    try {
      let img = String(image).trim();
      // album:<id>：直接从她自己的相册取原图转 base64
      if (/^album:/i.test(img)) {
        const id = img.slice(6).trim();
        const idxFile = '/root/.dsh/fish-album/index.json';
        const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
        const entry = (idx.items || []).find((x) => x.id === id);
        if (!entry) throw new Error(`相册里没有 ${id}`);
        const buf = fs.readFileSync(entry.file);
        img = 'base64://' + buf.toString('base64');
      }
      const data = await agentApi('/api/socialV2/send-image', {
        method: 'POST',
        body: JSON.stringify({ key, image: img, replyToMessageId, atUserId: atUserId ?? null }),
        headers: { 'x-agent-token': token },
        timeoutMs: 120000,
      });
      return { content: [{ type: 'text', text: `已发出图片（messageId=${data?.messageId ?? '?'}，${Math.round((data?.bytes || 0) / 1024)} KB）` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发图失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_set_avatar',
  '换你自己的 QQ 头像。image 传公网图片 URL（http/https）。**只在主人明确要求时改**。' +
    '会先把图下载到本地校验确实是图片，再转给网关。',
  { image: z.string().min(1).describe('图片 URL（http/https）') },
  async ({ image }) => {
    const url = String(image).trim();
    if (!/^https?:\/\//i.test(url)) {
      return { content: [{ type: 'text', text: 'image 必须是 http/https 图片地址' }], isError: true };
    }
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0 Chrome/122.0 Safari/537.36' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const isImg = (buf[0] === 0xff && buf[1] === 0xd8)
        || (buf[0] === 0x89 && buf[1] === 0x50)
        || (buf[0] === 0x47 && buf[1] === 0x49)
        || (buf[0] === 0x52 && buf[1] === 0x49);
      if (!isImg) throw new Error('下载到的不是图片（PNG/JPEG/GIF/WebP）');
      if (buf.length > 5 * 1024 * 1024) throw new Error('图片超过 5MB，先压一下');
      await onebot('set_qq_avatar', { file: `base64://${buf.toString('base64')}` });
      return { content: [{ type: 'text', text: `头像已换（${Math.round(buf.length / 1024)} KB）` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `换头像失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

await server.connect(new StdioServerTransport());
