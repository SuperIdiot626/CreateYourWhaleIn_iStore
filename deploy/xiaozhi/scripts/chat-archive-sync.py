#!/usr/bin/env python3
# 把 SnowLuma 的本地消息库同步成小鱼的长期聊天归档（2026-12-24）。
#
# 背景：SnowLuma 的 messages.db 里有完整私聊记录（11/1 起 3800+ 条），
# 但 get_friend_msg_history 走 QQ 服务端漫游，只能回到约一天前（12/23）。
# 所以这里直接把本地库导出成 NDJSON，供桥接的 /api/socialV2/history 读取。
#
# 由宿主 cron 每 2 分钟跑一次（幂等：按 message_hash 去重）。
import glob
import json
import os
import sqlite3
import sys

ARCHIVE_DIR = '/mnt/sata1-4/dsh/home/surfcore/state/chat-archive'
DB_GLOB = '/mnt/sata1-4/snowluma/data/data/*/messages.db'


def find_db():
    cands = sorted(glob.glob(DB_GLOB))
    if not cands:
        raise SystemExit('messages.db not found: ' + DB_GLOB)
    # 取最大的那个（多账号时通常只有一个活跃）
    return max(cands, key=lambda p: os.path.getsize(p))


def load_seen():
    seen = set()
    for path in glob.glob(os.path.join(ARCHIVE_DIR, '*.jsonl')):
        try:
            with open(path, 'r', encoding='utf-8') as f:
                for line in f:
                    try:
                        rec = json.loads(line)
                        h = rec.get('h')
                        if h:
                            seen.add(h)
                    except Exception:
                        pass
        except Exception:
            pass
    return seen


def normalize(row, bot_uin):
    ts, seq, is_group, session_id, data = row
    try:
        ev = json.loads(data) if data else {}
    except Exception:
        ev = {}
    sender = ev.get('sender') or {}
    segs = ev.get('message') if isinstance(ev.get('message'), list) else []
    text = ev.get('raw_message')
    if text is None:
        parts = []
        for s in segs:
            if not isinstance(s, dict):
                continue
            d = s.get('data') or {}
            if s.get('type') == 'text':
                parts.append(str(d.get('text') or ''))
            elif s.get('type') == 'image':
                parts.append('[图片]')
            elif s.get('type') == 'at':
                parts.append('@' + str(d.get('qq') or ''))
        text = ''.join(parts)
    img = any(isinstance(s, dict) and s.get('type') in ('image', 'mface') for s in segs)
    uid = str(ev.get('user_id') or sender.get('user_id') or '')
    is_self = bool(bot_uin and (uid == str(bot_uin) or ev.get('post_type') == 'message_sent'))
    t = int(ts or 0)
    t_ms = t * 1000 if t and t < 10**11 else t
    try:
        from_name = str(sender.get('card') or sender.get('nickname') or uid)
    except Exception:
        from_name = uid
    return {
        'h': ev.get('message_hash') or '',
        't': t_ms,
        'id': ev.get('message_id'),
        'from': from_name,
        'fromId': uid,
        'self': is_self,
        'text': str(text or '')[:1000],
        'img': img,
        'seq': seq,
        'sess': str(session_id),
        'grp': bool(is_group),
    }


def main():
    limit_seconds = 0
    if len(sys.argv) > 1 and sys.argv[1].isdigit():
        limit_seconds = int(sys.argv[1])  # 只处理最近 N 秒（首次 0=全部）
    os.makedirs(ARCHIVE_DIR, exist_ok=True)
    db = find_db()
    conn = sqlite3.connect('file:%s?mode=ro' % db, uri=True)
    cur = conn.cursor()
    # bot uin：取 data 目录名（.../data/<uin>/messages.db）
    bot_uin = os.path.basename(os.path.dirname(db))
    where = ''
    params = ()
    if limit_seconds > 0:
        import time
        where = 'WHERE timestamp >= ?'
        params = (int(time.time()) - limit_seconds,)
    rows = cur.execute(
        'SELECT timestamp, sequence, is_group, session_id, data FROM messages %s ORDER BY timestamp, sequence' % where,
        params,
    ).fetchall()
    seen = load_seen()
    files = {}
    written = 0
    newest = 0
    for row in rows:
        rec = normalize(row, bot_uin)
        if not rec['t']:
            continue
        if rec['t'] > newest:
            newest = rec['t']
        # 去重键：优先用 data 里的 message_hash（normalize 读不到就退回 t|seq|id）
        key = rec['h'] or ('%s|%s|%s' % (rec['t'], rec['seq'], rec['id']))
        if key in seen:
            continue
        seen.add(key)
        rec['h'] = key
        prefix = 'group' if rec['grp'] else 'private'
        path = os.path.join(ARCHIVE_DIR, '%s_%s.jsonl' % (prefix, rec['sess']))
        files.setdefault(path, []).append(json.dumps(rec, ensure_ascii=False))
        written += 1
    for path, lines in files.items():
        with open(path, 'a', encoding='utf-8') as f:
            for line in lines:
                f.write(line + '\n')
    try:
        with open(os.path.join(ARCHIVE_DIR, '.last'), 'w') as f:
            f.write(str(newest))
    except Exception:
        pass
    print('archive-sync: db=%s rows=%d new=%d files=%d' % (db, len(rows), written, len(files)))


if __name__ == '__main__':
    main()
