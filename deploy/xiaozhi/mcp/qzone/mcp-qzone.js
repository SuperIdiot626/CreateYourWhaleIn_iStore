import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const NAPCAT = 'http://127.0.0.1:3000';
const MEDIA = '/root/.dsh/im/bin/qzone_media.py';
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync('/root/.dsh/surfcore/config.json', 'utf8')); } catch {}
const TOKEN = String(cfg?.snowluma?.accessToken ?? process.env.NAPCAT_TOKEN ?? '');

async function napcat(action, params = {}) {
  const r = await fetch(NAPCAT + '/' + action, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN }, body: JSON.stringify(params) });
  if (!r.ok) throw new Error('NapCat ' + action + ' HTTP ' + r.status);
  return r.json();
}
function hash33(s) { let h = 5381; for (const ch of String(s)) h = ((h << 5) + h + String(ch).charCodeAt(0)) >>> 0; return h & 0x7fffffff; }
function stripJsonp(t) { const i = t.indexOf('('); const j = t.lastIndexOf(')'); return i >= 0 && j > i ? t.slice(i + 1, j) : t; }

let cache = { at: 0, cookies: '', uin: '', gtk: 0 };
async function auth() {
  if (cache.cookies && Date.now() - cache.at < 240000) return cache;
  // 登录态偶尔会"空一拍"（网关刚重启、或 cookie 尚未刷新）—— 重试两次再判失败。
  let cookies = '';
  let uin = '';
  let pskey = '';
  let gtk = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const c = await napcat('get_cookies', { domain: 'qzone.qq.com' });
      cookies = String(c?.data?.cookies ?? '');
      uin = (cookies.match(/uin=o(\d+)/) || [])[1] || '';
      pskey = (cookies.match(/p_skey=([^;]+)/) || [])[1] || '';
      gtk = pskey ? hash33(pskey) : 0;
      if (!gtk) { try { const cs = await napcat('get_csrf_token', { domain: 'qzone.qq.com' }); gtk = Number(cs?.data?.token ?? 0); } catch {} }
      if (cookies && uin) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 800));
  }
  if (!cookies || !uin) {
    throw new Error(`拿不到 QQ空间登录态（已重试 3 次）：cookie ${cookies ? '有' : '空'}，uin ${uin || '无'}，p_skey ${pskey ? '有' : '无'}。多半是 QQ 侧登录失效，需要在设置页重新登录。`);
  }
  cache = { at: Date.now(), cookies, uin, gtk };
  return cache;
}
async function qzone(pathname, params) {
  const a = await auth();
  const qs = new URLSearchParams({ ...params, g_tk: String(a.gtk), format: 'jsonp', callbackFun: 'x' });
  const r = await fetch('https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/' + pathname + '?' + qs.toString(), { headers: { cookie: a.cookies, referer: 'https://user.qzone.qq.com/' } });
  const text = await r.text();
  try { return JSON.parse(stripJsonp(text)); } catch { throw new Error('QQ空间返回非 JSON：' + text.slice(0, 120)); }
}
function pickComments(list) { return (list || []).slice(0, 10).map((c) => ({ name: c.name || c.uinname || '', content: String(c.content ?? '').slice(0, 300), time: c.createTime2 || c.createTime || '' })); }
function pickPicUrl(pic) {
  for (const k of ['url1', 'url2', 'url3', 'smallurl']) {
    const u = pic?.[k];
    if (typeof u === 'string' && u.startsWith('http')) return u;
  }
  return '';
}

// 图片/相册这类重活交给独立脚本（下载落盘，返回本地路径），MCP 只做转发。
function runMedia(args) {
  return new Promise((resolve) => {
    execFile('python3', [MEDIA, ...args], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && !stdout) resolve(JSON.stringify({ ok: false, error: String(error.message || error), stderr: String(stderr || '').slice(0, 300) }));
      else resolve(String(stdout || '').trim() || JSON.stringify({ ok: false, error: '脚本没有输出' }));
    });
  });
}

// ── tid → 说说主人 uin 的映射（2026-12-12）──────────────────────────────
//
// 为什么必须有：QQ空间接口在**评论/点赞/详情**时都要 `target_uin`（说说主人）。
// 不带或传成自己的号，QQ 会去自己空间找这条 tid，找不到就回
//   -8  「原文已经被删除」/ -10052 「该条内容已被删除」
// 这正是她「评论没成」的原因：工具默认传了自己，而那条说说是你的。
//
// 做法：每次 qzone_feeds / qzone_comment_detail 成功时记住 tid→owner，
// 评论/点赞时自动查表；查不到再用配置里的主人号兜底。持久化到 state 下。
const TID_OWNER_FILE = '/root/.dsh/surfcore/state/qzone-tid-owner.json';
let tidOwnerMap = null;
function loadTidOwner() {
  if (tidOwnerMap) return tidOwnerMap;
  tidOwnerMap = {};
  try {
    const j = JSON.parse(fs.readFileSync(TID_OWNER_FILE, 'utf8'));
    if (j && typeof j === 'object') tidOwnerMap = j;
  } catch {}
  return tidOwnerMap;
}
function rememberTidOwner(tid, uin) {
  const t = String(tid || '').trim();
  const u = String(uin || '').trim();
  if (!t || !/^\d+$/.test(u)) return;
  const m = loadTidOwner();
  if (m[t] === u) return;
  m[t] = u;
  try {
    // 控制大小：超过 2000 条就丢最早的一半
    const keys = Object.keys(m);
    if (keys.length > 2000) {
      for (const k of keys.slice(0, keys.length - 1000)) delete m[k];
    }
    fs.writeFileSync(TID_OWNER_FILE, JSON.stringify(m));
  } catch {}
}
function lookupTidOwner(tid) {
  const m = loadTidOwner();
  return m[String(tid || '').trim()] || '';
}
/** 解析「该用哪个 target_uin」：显式参数 > tid 缓存 > 配置主人 > 自己 */
function resolveTargetUin(tid, explicit) {
  // 显式参数 > tid 缓存 > **不猜**。
  // 之前查不到会退回配置里的 ownerQQ —— 那是错的：她以后会有别的好友，
  // 猜成主人只会得到 "该条内容已被删除"，而且错误藏着掖着很难查。
  // 现在返回 undefined 表示"不知道"，让网关按自己空间处理；失败时给出补救提示。
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') return Number(explicit);
  const cached = lookupTidOwner(tid);
  if (cached) return Number(cached);
  return undefined;
}

const server = new McpServer({ name: 'qzone', version: '0.2.0' });

server.tool('qzone_feeds', '只读：读取指定 QQ 号（默认登录号）的 QQ空间说说列表，含正文、时间、评论数、前几条评论，以及说说里的图片 URL。不发布、不点赞、不修改。', { uin: z.number().optional(), pos: z.number().optional(), num: z.number().optional() }, async ({ uin, pos, num }) => {
  const a = await auth();
  const target = String(uin ?? a.uin);
  const d = await qzone('emotion_cgi_msglist_v6', { uin: target, ftype: '0', sort: '0', pos: String(pos ?? 0), num: String(Math.min(num ?? 10, 20)) });
  for (const f of (d.msglist || [])) rememberTidOwner(f.tid, target);
  const feeds = (d.msglist || []).map((f) => ({
    tid: f.tid,
    ownerUin: Number(target),
    content: String(f.content ?? '').slice(0, 500),
    time: f.createTime2 || f.created_time || f.createTime || '',
    commentCount: Number(f.cmtnum ?? 0),
    fwdCount: Number(f.fwdnum ?? 0),
    images: (f.pic || []).map(pickPicUrl).filter(Boolean),
    comments: pickComments(f.commentlist),
  }));
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, uin: target, total: d.msgTotal ?? d.sum ?? feeds.length, feeds }, null, 2) }] };
});

// ── 空间互动：评论 / 回复评论 / 点赞（2026-12-12）──────────────────────
//
// 网关（SnowLuma）原生支持 comment_qzone / like_qzone / unlike_qzone。
// 关键：**回复一级评论**要 comment_id + comment_uin，而 web 接口不给这两个字段；
// 网关自己的 get_qzone_msg_detail 给（comments[].comment_id / uin / replies）。
// 所以详情优先走网关，失败再退回 web。

server.tool(
  'qzone_publish',
  '发一条 QQ 空间说说（纯文字或带图）。**只在主人明确要求、或你真心想分享时用**，别刷屏。',
  {
    content: z.string().describe('说说正文'),
    images: z.array(z.string()).optional().describe('图片地址列表（可选，http(s)）'),
    ugcRight: z.union([z.number(), z.string()]).optional().describe('查看权限：1 公开 / 4 仅好友'),
  },
  async ({ content, images, ugcRight }) => {
    try {
      const payload = { content };
      if (Array.isArray(images) && images.length) payload.images = images;
      if (ugcRight !== undefined) payload.ugc_right = ugcRight;
      const d = await napcat('send_qzone_msg', payload);
      if (d?.status !== 'ok' || d?.retcode !== 0) throw new Error(d?.wording || `retcode=${d?.retcode}`);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: d.data }, null, 2) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `发说说失败：${e?.message ?? e}` }], isError: true };
    }
  },
);

server.tool(
  'qzone_friends',
  '列出你的 QQ 好友（QQ号 + 昵称）。想去谁的空间看看/评论前，先用它拿到对方 QQ 号，' +
    '再 qzone_feeds(uin=那个号) 拉对方的说说。',
  {},
  async () => {
    try {
      const d = await napcat('get_friend_list');
      const list = (Array.isArray(d?.data) ? d.data : []).map((f) => ({
        uin: Number(f.user_id),
        name: f.remark || f.nickname || '',
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, count: list.length, friends: list }, null, 2) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `拿好友列表失败：${e?.message ?? e}` }], isError: true };
    }
  },
);

server.tool(
  'qzone_comment_detail',
  '看某条说说的详情与评论（含**评论 id**，回复评论时要用）。tid 从 qzone_feeds 拿。' +
    '不是自己空间的说说要带 target_uin（说说主人QQ号）；qzone_feeds 拉过对方空间后会自动记住。',
  { tid: z.string(), target_uin: z.number().optional().describe('说说主人QQ号（好友的说说必填）'), uin: z.number().optional().describe('target_uin 的旧别名') },
  async ({ tid, target_uin, uin }) => {
    try {
      const a = await auth();
      const target = resolveTargetUin(tid, target_uin ?? uin);
      if (target !== undefined) rememberTidOwner(tid, target);
      const detailParams = { tid: String(tid) };
      if (target !== undefined) detailParams.target_uin = target;
      const d = await napcat('get_qzone_msg_detail', detailParams);
      if (d?.status !== 'ok' || d?.retcode !== 0) throw new Error(d?.wording || `retcode=${d?.retcode}`);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tid, target_uin: target, ...d.data }, null, 2) }] };
    } catch (e) {
      const hint = /已删除|deleted|-8|-10052/i.test(String(e?.message ?? e))
        ? '\n提示：这条可能不是你空间里的说说。带上 target_uin（说说主人的QQ号）再试；如果不知道是谁的，先用 qzone_feeds 拉对方空间。'
        : '';
      return { content: [{ type: 'text', text: `读评论详情失败：${e?.message ?? e}${hint}` }], isError: true };
    }
  },
);

server.tool(
  'qzone_comment',
  '在 QQ空间说说下评论，或回复某条评论。' +
    'tid 来自 qzone_feeds；普通评论只传 tid + content。' +
    '回复一级评论要再加 comment_id + comment_uin（来自 qzone_comment_detail）。' +
    '**只在主人要求、或你真有话想说时用**，别到处刷评论。',
  {
    tid: z.string().describe('说说 tid'),
    content: z.string().describe('评论内容（回复楼中楼只能纯文字）'),
    target_uin: z.number().optional().describe('说说所属 QQ 号（默认自己）'),
    comment_id: z.string().optional().describe('一级父评论 id（回复评论时给，来自 qzone_comment_detail）'),
    comment_uin: z.number().optional().describe('一级父评论作者 QQ 号'),
    reply_uin: z.number().optional().describe('楼中楼里要回复的人的 QQ 号'),
    reply_name: z.string().optional().describe('楼中楼里要回复的人的昵称'),
  },
  async ({ tid, content, target_uin, comment_id, comment_uin, reply_uin, reply_name }) => {
    if (comment_id !== undefined && comment_uin === undefined) {
      return { content: [{ type: 'text', text: '回复评论时必须同时给 comment_id 和 comment_uin' }], isError: true };
    }
    if (reply_uin !== undefined && !reply_name) {
      return { content: [{ type: 'text', text: '楼中楼回复要同时给 reply_uin 和 reply_name' }], isError: true };
    }
    try {
      const a = await auth();
      const owner = resolveTargetUin(tid, target_uin);
      if (owner !== undefined) rememberTidOwner(tid, owner);
      const params = {
        tid: String(tid),
        content: String(content),
      };
      if (owner !== undefined) params.target_uin = owner;
      if (comment_id !== undefined) {
        params.comment_id = String(comment_id);
        params.comment_uin = Number(comment_uin);
      }
      if (reply_uin !== undefined) {
        params.reply_uin = Number(reply_uin);
        params.reply_name = String(reply_name);
      }
      const d = await napcat('comment_qzone', params);
      if (d?.status !== 'ok' || d?.retcode !== 0) throw new Error(d?.wording || `retcode=${d?.retcode}`);
      return { content: [{ type: 'text', text: `评论已发（comment_id=${d?.data?.comment_id ?? '?'}）` }] };
    } catch (e) {
      const hint = /已删除|deleted|-8|-10052/i.test(String(e?.message ?? e))
        ? '\n提示：这条说说不在当前账号自己的空间里，需要 target_uin（说说主人QQ号）。先用 qzone_feeds 拉对方空间再评论。'
        : '';
      return { content: [{ type: 'text', text: `评论失败：${e?.message ?? e}${hint}` }], isError: true };
    }
  },
);

server.tool(
  'qzone_like',
  '给一条 QQ空间说说点赞（取消用 qzone_unlike）。tid 来自 qzone_feeds。别刷赞。',
  { tid: z.string(), target_uin: z.number().optional() },
  async ({ tid, target_uin }) => {
    try {
      const a = await auth();
      const owner = resolveTargetUin(tid, target_uin);
      if (owner !== undefined) rememberTidOwner(tid, owner);
      const likeParams = { tid: String(tid) };
      if (owner !== undefined) likeParams.target_uin = owner;
      const d = await napcat('like_qzone', likeParams);
      if (d?.status !== 'ok' || d?.retcode !== 0) throw new Error(d?.wording || `retcode=${d?.retcode}`);
      return { content: [{ type: 'text', text: '已点赞' }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `点赞失败：${e?.message ?? e}` }], isError: true };
    }
  },
);

server.tool(
  'qzone_unlike',
  '取消对某条说说的点赞。tid 来自 qzone_feeds。',
  { tid: z.string(), target_uin: z.number().optional() },
  async ({ tid, target_uin }) => {
    try {
      const a = await auth();
      const owner = resolveTargetUin(tid, target_uin);
      const unlikeParams = { tid: String(tid) };
      if (owner !== undefined) unlikeParams.target_uin = owner;
      const d = await napcat('unlike_qzone', unlikeParams);
      if (d?.status !== 'ok' || d?.retcode !== 0) throw new Error(d?.wording || `retcode=${d?.retcode}`);
      return { content: [{ type: 'text', text: '已取消点赞' }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `取消失败：${e?.message ?? e}` }], isError: true };
    }
  },
);

server.tool('qzone_feed_images', '下载某条 QQ空间说说（用 qzone_feeds 返回的 tid）里的全部图片并直接展示出来（最多带 4 张缩略图，其余给路径）。', { tid: z.string(), uin: z.number().optional() }, async ({ tid, uin }) => {
  const args = ['photos', String(tid)];
  if (uin) args.push('--uin', String(uin));
  const out = await runMedia(args);
  const parts = [{ type: 'text', text: out }];
  try {
    const data = JSON.parse(out);
    for (const f of (data.files || []).slice(0, 4)) {
      if (f.thumb && fs.existsSync(f.thumb)) {
        parts.push({
          type: 'image',
          data: fs.readFileSync(f.thumb).toString('base64'),
          mimeType: 'image/jpeg',
        });
      }
    }
  } catch {}
  return { content: parts };
});

server.tool('qzone_albums', '只读：列出某个 QQ 号（默认登录号）的 QQ空间相册（名称、照片数、封面），不下载。', { uin: z.number().optional() }, async ({ uin }) => {
  const args = ['albums'];
  if (uin) args.push('--uin', String(uin));
  const out = await runMedia(args);
  return { content: [{ type: 'text', text: out }] };
});

server.tool('qzone_album_photos', '只读：列出某个相册（用 qzone_albums 返回的 id）里的照片。QQ 空间对好友视角有限制，可能返回 -4003。', { albumId: z.string(), uin: z.number().optional() }, async ({ albumId, uin }) => {
  const args = ['album', String(albumId)];
  if (uin) args.push('--uin', String(uin));
  const out = await runMedia(args);
  return { content: [{ type: 'text', text: out }] };
});

await server.connect(new StdioServerTransport());
