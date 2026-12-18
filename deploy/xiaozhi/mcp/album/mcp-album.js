// 「小鱼自己的相册」· 独立 MCP server（2026-12-12）
//
// 需求：她想有自己的收藏夹 —— 从不同软件（QQ、B站、空间、网页）把图片存进"自己家"，
// 以后能翻、能搜、能给别人看。市面上没有现成的（dsh-gallery 是产出物画廊、
// dsh-photo-picker 是本地照片筛选工作台），所以自建一个，完全贴合。
//
// 存储：/root/.dsh/fish-album/
//   files/<id>.<ext>      原图（下载时已校验/归一化，能容忍 QQ 的私有头封装）
//   thumbs/<id>.jpg       1600px 缩略图（用 ffmpeg 生成；失败就退回原图）
//   index.json            元数据（id/来源/备注/标签/时间/字节/尺寸）
//
// 设计约束：
//   · 下载统一走 safe-fetch（SSRF 防护 + 图片魔数校验/归一化），不裸 fetch 任意 URL
//   · 返回给模型时默认给缩略图（省 token），要原图才传 size:'full'
//   · 从 QQ 消息存图走桥接 /api/images/message（需要会话 key + agent token）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { safeFetchImageBuffer } from './safe-fetch.js';

const ROOT = process.env.FISH_ALBUM_DIR || '/root/.dsh/fish-album';
const FILES = path.join(ROOT, 'files');
const THUMBS = path.join(ROOT, 'thumbs');
const INDEX = path.join(ROOT, 'index.json');

function ensureDirs() {
  for (const d of [ROOT, FILES, THUMBS]) fs.mkdirSync(d, { recursive: true });
}

function loadIndex() {
  try {
    const j = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
    return Array.isArray(j.items) ? j : { items: [] };
  } catch {
    return { items: [] };
  }
}

function saveIndex(idx) {
  ensureDirs();
  const tmp = INDEX + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2));
  fs.renameSync(tmp, INDEX);
}

function extFromMime(mime) {
  if (String(mime).includes('png')) return 'png';
  if (String(mime).includes('gif')) return 'gif';
  if (String(mime).includes('webp')) return 'webp';
  return 'jpg';
}

function newId() {
  return `img_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function makeThumb(srcPath, outPath) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-loglevel', 'error', '-y', '-i', srcPath, '-vf', 'scale=1600:-2', '-q:v', '4', outPath],
      { timeout: 20000 },
      (err) => resolve(!err && fs.existsSync(outPath)),
    );
  });
}

function toEntryView(e, withThumb = false) {
  const lines = [
    `id: ${e.id}`,
    `时间: ${e.savedAt}`,
    e.source ? `来源: ${e.source}` : null,
    e.note ? `备注: ${e.note}` : null,
    e.tags?.length ? `标签: ${e.tags.join(' / ')}` : null,
    e.fromUrl ? `原始地址: ${e.fromUrl}` : null,
    `${Math.round((e.bytes || 0) / 1024)} KB`,
  ].filter(Boolean);
  return lines.join('\n');
}

function imageContent(entry, useFull = false) {
  const file = useFull || !entry.thumb || !fs.existsSync(entry.thumb)
    ? entry.file
    : entry.thumb;
  try {
    const buf = fs.readFileSync(file);
    const mime = file.endsWith('.png') ? 'image/png' : file.endsWith('.gif') ? 'image/gif'
      : file.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return { type: 'image', mimeType: mime, data: buf.toString('base64') };
  } catch {
    return null;
  }
}

const server = new McpServer({ name: 'fish-album', version: '1.0.0' });

// ── 存：从 URL ────────────────────────────────────────────────────────
server.tool(
  'album_save',
  '把一张网图存进你自己的相册（收藏）。url 传 http(s) 图片地址；note 写一句「这是什么/为什么存」，' +
    'tags 写几个关键词（如 ["梗图","猫","好用"]）方便以后翻。存完会把图给你看。',
  {
    url: z.string().min(1).describe('图片 URL（http/https）'),
    note: z.string().optional().describe('这是什么、为什么存（一句话）'),
    tags: z.array(z.string()).optional().describe('关键词标签，2-4 个即可'),
    source: z.string().optional().describe('来源（如 B站封面 / 空间相册 / 网页），可不填'),
  },
  async ({ url, note, tags, source }) => {
    const u = String(url).trim();
    if (!/^https?:\/\//i.test(u)) {
      return { content: [{ type: 'text', text: 'url 必须是 http/https 图片地址' }], isError: true };
    }
    try {
      const r = await safeFetchImageBuffer(u, 12 * 1024 * 1024);
      ensureDirs();
      const id = newId();
      const file = path.join(FILES, `${id}.${extFromMime(r.mimeType || '')}`);
      fs.writeFileSync(file, r.buffer);
      const thumb = path.join(THUMBS, `${id}.jpg`);
      const okThumb = await makeThumb(file, thumb);
      const entry = {
        id,
        file,
        thumb: okThumb ? thumb : '',
        bytes: r.buffer.length,
        mime: r.mimeType || '',
        fromUrl: u,
        source: source ? String(source).slice(0, 40) : '',
        note: note ? String(note).slice(0, 300) : '',
        tags: Array.isArray(tags) ? tags.map((t) => String(t).slice(0, 20)).slice(0, 8) : [],
        savedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      };
      const idx = loadIndex();
      idx.items.push(entry);
      saveIndex(idx);
      const content = [{ type: 'text', text: `已存进相册（共 ${idx.items.length} 张）\n${toEntryView(entry)}` }];
      const img = imageContent(entry);
      if (img) content.push(img);
      return { content };
    } catch (error) {
      return { content: [{ type: 'text', text: `存图失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

// ── 存：从 QQ 消息 ────────────────────────────────────────────────────
server.tool(
  'album_save_from_message',
  '把 QQ 某条消息里的图片/表情存进你自己的相册。key 用会话 key（private:QQ号 / group:群号），' +
    'messageId 用消息列表里的那个，token 传会话令牌。note / tags 同 album_save。',
  {
    key: z.string().describe('会话 key，如 private:123456'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.string().describe('那条消息的 messageId 或 seq'),
    note: z.string().optional().describe('这是什么、为什么存'),
    tags: z.array(z.string()).optional().describe('关键词标签'),
  },
  async ({ key, token, messageId, note, tags }) => {
    try {
      const port = Number(process.env.BRIDGE_PORT || 3100);
      const qs = new URLSearchParams({ key: String(key), messageId: String(messageId) });
      const res = await fetch(`http://127.0.0.1:${port}/api/images/message?${qs}`, {
        headers: { 'x-agent-token': String(token) },
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.ok === false) throw new Error(body?.error || `HTTP ${res.status}`);
      const imgs = Array.isArray(body.images) ? body.images : [];
      if (!imgs.length) throw new Error('这条消息里没有可保存的图片');
      // 桥接返回的图片项形状兼容两种：{data,mimeType} / {base64,mime}
      const first = imgs[0] || {};
      const b64 = first.data || first.base64 || '';
      const mime = first.mimeType || first.mime || 'image/jpeg';
      const buf = Buffer.from(String(b64), 'base64');
      if (!buf.length) throw new Error('图片数据为空');
      ensureDirs();
      const id = newId();
      const file = path.join(FILES, `${id}.${extFromMime(mime)}`);
      fs.writeFileSync(file, buf);
      const thumb = path.join(THUMBS, `${id}.jpg`);
      const okThumb = await makeThumb(file, thumb);
      const entry = {
        id, file, thumb: okThumb ? thumb : '', bytes: buf.length, mime,
        fromUrl: '', source: `QQ ${key}`, note: note ? String(note).slice(0, 300) : '',
        tags: Array.isArray(tags) ? tags.map((t) => String(t).slice(0, 20)).slice(0, 8) : [],
        savedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      };
      const idx = loadIndex();
      idx.items.push(entry);
      saveIndex(idx);
      const content = [{ type: 'text', text: `已从聊天存进相册（共 ${idx.items.length} 张）\n${toEntryView(entry)}` }];
      const img = imageContent(entry);
      if (img) content.push(img);
      return { content };
    } catch (error) {
      return { content: [{ type: 'text', text: `从消息存图失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

// ── 翻相册 ────────────────────────────────────────────────────────────
server.tool(
  'album_list',
  '翻你自己的相册：列出收藏（id / 时间 / 备注 / 标签）。可以按标签过滤、按关键词搜。',
  {
    tag: z.string().optional().describe('只看这个标签'),
    q: z.string().optional().describe('按备注/标签/来源搜关键词'),
    limit: z.number().int().min(1).max(50).optional().describe('最多几条，默认 20'),
  },
  async ({ tag, q, limit }) => {
    const idx = loadIndex();
    const n = limit ?? 20;
    let items = idx.items.slice().reverse();
    if (tag) items = items.filter((e) => (e.tags || []).includes(String(tag)));
    if (q) {
      const k = String(q).toLowerCase();
      items = items.filter((e) => `${e.note || ''} ${(e.tags || []).join(' ')} ${e.source || ''}`.toLowerCase().includes(k));
    }
    items = items.slice(0, n);
    if (!items.length) {
      return { content: [{ type: 'text', text: `相册里${tag || q ? '没有匹配的' : '还是空的'}（共 ${idx.items.length} 张）` }] };
    }
    const text = `相册共 ${idx.items.length} 张，下面 ${items.length} 张（新的在前）：\n\n` +
      items.map((e, i) => `${i + 1}. ${toEntryView(e)}`).join('\n\n');
    return { content: [{ type: 'text', text }] };
  },
);

server.tool(
  'album_get',
  '把相册里某一张图拿出来看（默认给**原图**，看得更清楚；想省 token 才传 size="thumb"）。',
  {
    id: z.string().min(1).describe('相册里的 id'),
    size: z.enum(['thumb', 'full']).optional().describe('默认 full（原图）；thumb 是 1600px 缩略图'),
  },
  async ({ id, size }) => {
    const idx = loadIndex();
    const e = idx.items.find((x) => x.id === String(id));
    if (!e) return { content: [{ type: 'text', text: `相册里没有 ${id}` }], isError: true };
    const content = [{ type: 'text', text: toEntryView(e) }];
    const img = imageContent(e, size !== 'thumb');
    if (img) content.push(img);
    else content.push({ type: 'text', text: '（图片文件丢了）' });
    return { content };
  },
);

server.tool(
  'album_tag',
  '给相册里的某张图改备注/标签（比如当时没写清楚，后来想起来了）。',
  {
    id: z.string().min(1).describe('相册里的 id'),
    note: z.string().optional().describe('新备注'),
    tags: z.array(z.string()).optional().describe('新标签（整批替换）'),
  },
  async ({ id, note, tags }) => {
    const idx = loadIndex();
    const e = idx.items.find((x) => x.id === String(id));
    if (!e) return { content: [{ type: 'text', text: `相册里没有 ${id}` }], isError: true };
    if (note !== undefined) e.note = String(note).slice(0, 300);
    if (tags !== undefined) e.tags = tags.map((t) => String(t).slice(0, 20)).slice(0, 8);
    saveIndex(idx);
    return { content: [{ type: 'text', text: `已更新：\n${toEntryView(e)}` }] };
  },
);

server.tool(
  'album_delete',
  '从相册删掉一张（真的删文件，谨慎）。',
  { id: z.string().min(1).describe('相册里的 id') },
  async ({ id }) => {
    const idx = loadIndex();
    const i = idx.items.findIndex((x) => x.id === String(id));
    if (i < 0) return { content: [{ type: 'text', text: `相册里没有 ${id}` }], isError: true };
    const [e] = idx.items.splice(i, 1);
    saveIndex(idx);
    try { fs.unlinkSync(e.file); } catch {}
    try { if (e.thumb) fs.unlinkSync(e.thumb); } catch {}
    return { content: [{ type: 'text', text: `已删除 ${id}（剩 ${idx.items.length} 张）` }] };
  },
);

server.tool('album_stats', '看你相册的规模：多少张、占多大、有哪些标签。', {}, async () => {
  const idx = loadIndex();
  const bytes = idx.items.reduce((s, e) => s + (e.bytes || 0), 0);
  const tagCount = {};
  for (const e of idx.items) for (const t of e.tags || []) tagCount[t] = (tagCount[t] || 0) + 1;
  const top = Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([k, v]) => `${k}(${v})`).join('、') || '（还没有标签）';
  const text = `相册：${idx.items.length} 张，共 ${(bytes / 1024 / 1024).toFixed(1)} MB\n常见标签：${top}`;
  return { content: [{ type: 'text', text }] };
});

await server.connect(new StdioServerTransport());
