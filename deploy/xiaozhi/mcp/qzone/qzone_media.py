#!/usr/bin/env python3
"""QQ空间图片工具：拉说说/相册，把图片下载到本地，输出 JSON 给 AI 看。

用法：
  qzone_media.py feeds [--uin N] [--num N]        列说说（含图片 URL）
  qzone_media.py photos <tid> [--uin N]           下载某条说说的全部图片
  qzone_media.py albums [--uin N]                 列相册（含封面下载）
  qzone_media.py album <albumId> [--uin N]        列相册里的照片（若接口受限会说明）

登录态复用 NapCat 的 qzone cookie（和 mcp-qzone 同一套）。
下载的图片放在 /root/.dsh/im/qzone-media/ 下，方便 AI 用 read_image 看。
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request

CFG = "/root/.dsh/surfcore/config.json"
NAP = "http://127.0.0.1:3000"
OUT_DIR = "/root/.dsh/im/qzone-media"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")


def load_token():
    try:
        cfg = json.load(open(CFG))
        return str((cfg.get("snowluma") or {}).get("accessToken") or "")
    except Exception:
        return os.environ.get("NAPCAT_TOKEN", "")


TOKEN = load_token()


def default_target(self_uin):
    """不传 uin 时该查谁。

    2026-11-04 修：以前默认查**登录号自己**（机器人账号 3754123574），
    那个号下一个相册都没有 —— 于是 qzone_albums 永远返回空列表，
    看起来像"接口挂了"，其实是查错了对象。
    现在默认查**主人**（config.json 的 ownerQQ / admin.qq），查不到才退回自己。
    """
    try:
        cfg = json.load(open(CFG))
        for key_path in (("ownerQQ",), ("admin", "qq"), ("owner", "qq")):
            node = cfg
            for k in key_path:
                node = node.get(k) if isinstance(node, dict) else None
            if node and str(node).strip():
                return str(node).strip()
    except Exception:
        pass
    return str(self_uin)


def napcat(action, params):
    req = urllib.request.Request(
        NAP + "/" + action, data=json.dumps(params).encode(),
        headers={"content-type": "application/json", "authorization": "Bearer " + TOKEN},
    )
    return json.load(urllib.request.urlopen(req, timeout=10))


def hash33(s):
    h = 5381
    for ch in s:
        h = ((h << 5) + h + ord(ch)) & 0xFFFFFFFF
    return h & 0x7FFFFFFF


def strip_jsonp(t):
    i = t.find("(")
    j = t.rfind(")")
    return t[i + 1:j] if i >= 0 and j > i else t


def auth():
    c = napcat("get_cookies", {"domain": "qzone.qq.com"})
    cookies = str(c.get("data", {}).get("cookies") or "")
    uin = (re.search(r"uin=o(\d+)", cookies) or [None, ""])[1]
    pskey = (re.search(r"p_skey=([^;]+)", cookies) or [None, ""])[1]
    gtk = hash33(pskey) if pskey else 0
    if not cookies or not uin:
        raise SystemExit(json.dumps({"ok": False, "error": "拿不到 QQ空间登录态：NapCat 没登录或没有 qzone cookie"}, ensure_ascii=False))
    return cookies, uin, gtk


def qzone_get(cookies, gtk, host, path, params):
    qs = urllib.parse.urlencode({**params, "g_tk": str(gtk), "t": str(int(time.time())), "format": "json", "callbackFun": "shine0"})
    # 说说接口在 taotao 用 cgi-bin；相册接口在 photo 用 fcgi-bin，写错会 500
    seg = "fcgi-bin" if host.startswith("photo.") else "cgi-bin"
    url = f"https://user.qzone.qq.com/proxy/domain/{host}/{seg}/{path}?{qs}"
    req = urllib.request.Request(url, headers={"cookie": cookies, "referer": "https://user.qzone.qq.com/"})
    text = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "ignore")
    try:
        return json.loads(strip_jsonp(text))
    except Exception:
        return {"_raw": text[:300]}


def pick_pic_url(pic):
    for k in ("url1", "url2", "url3", "smallurl"):
        u = pic.get(k)
        if isinstance(u, str) and u.startswith("http"):
            return u
    return None


def download(url, path):
    req = urllib.request.Request(url, headers={"user-agent": UA, "referer": "https://user.qzone.qq.com/"})
    data = urllib.request.urlopen(req, timeout=40).read()
    with open(path, "wb") as f:
        f.write(data)
    return len(data)


def ensure_dir(name):
    d = os.path.join(OUT_DIR, name)
    os.makedirs(d, exist_ok=True)
    return d


def cmd_feeds(uin, num):
    cookies, self_uin, gtk = auth()
    target = str(uin or default_target(self_uin))
    d = qzone_get(cookies, gtk, "taotao.qq.com", "emotion_cgi_msglist_v6",
                  {"uin": target, "ftype": "0", "sort": "0", "pos": "0", "num": str(min(num, 20))})
    feeds = []
    for f in (d.get("msglist") or []):
        pics = f.get("pic") or []
        urls = [u for u in (pick_pic_url(p) for p in pics) if u]
        feeds.append({
            "tid": f.get("tid"),
            "text": str(f.get("content") or "")[:300],
            "time": f.get("createTime2") or f.get("created_time") or "",
            "comments": int(f.get("cmtnum") or 0),
            "imageCount": len(urls),
            "images": urls,
        })
    return {"ok": True, "uin": target, "total": d.get("msgTotal") or len(feeds), "feeds": feeds}


def cmd_photos(tid, uin):
    cookies, self_uin, gtk = auth()
    target = str(uin or default_target(self_uin))
    d = qzone_get(cookies, gtk, "taotao.qq.com", "emotion_cgi_msgdetail_v6",
                  {"uin": target, "tid": str(tid)})
    msg = d.get("msglist", [d])[0] if isinstance(d.get("msglist"), list) else d
    pics = msg.get("pic") or []
    if not pics:
        # 详情接口个别时候不带图，退回列表里找同 tid 的那条
        lst = cmd_feeds(target, 20)
        feed = next((x for x in lst.get("feeds", []) if x.get("tid") == str(tid)), None)
        urls = (feed or {}).get("images") or []
    else:
        urls = [u for u in (pick_pic_url(p) for p in pics) if u]
    d_dir = ensure_dir(str(tid))
    files = []
    for i, u in enumerate(urls):
        path = os.path.join(d_dir, f"{i + 1:02d}.jpg")
        try:
            size = download(u, path)
            thumb = os.path.join(d_dir, f"{i + 1:02d}.thumb.jpg")
            try:
                subprocess.run(
                    ["ffmpeg", "-loglevel", "error", "-y", "-i", path,
                     "-vf", "scale=800:-1", "-q:v", "4", thumb],
                    timeout=20, check=True,
                )
            except Exception:
                thumb = ""
            files.append({"path": path, "thumb": thumb, "bytes": size, "url": u})
        except Exception as e:
            files.append({"error": str(e)[:120], "url": u})
    return {"ok": True, "tid": str(tid), "count": len(files), "files": files,
            "tip": "图片会在工具结果里直接附带；没附带的可以用 read_image 看 files[].path" if files else "这条说说没有图片"}


def cmd_albums(uin):
    cookies, self_uin, gtk = auth()
    target = str(uin or default_target(self_uin))
    d = qzone_get(cookies, gtk, "photo.qzone.qq.com", "fcg_list_album_v3", {
        "uin": self_uin, "hostUin": target, "appid": "4", "inCharset": "utf-8",
        "outCharset": "utf-8", "source": "qzone", "plat": "qzone", "notice": "0",
        "filter": "1", "handset": "4", "pageNumModeSort": "40", "pageNumModeClass": "15",
        "needUserInfo": "1", "idcNum": "4",
    })
    albums = (d.get("data") or {}).get("albumListModeSort") or []
    out = []
    for a in albums:
        item = {"id": a.get("id"), "name": a.get("name"), "count": a.get("total"),
                "desc": str(a.get("desc") or "")[:80], "cover": a.get("pre") or ""}
        out.append(item)
    return {"ok": True, "uin": target, "albums": out}


def cmd_album(album_id, uin):
    cookies, self_uin, gtk = auth()
    target = str(uin or default_target(self_uin))
    d = qzone_get(cookies, gtk, "photo.qzone.qq.com", "fcg_list_photo_v2", {
        "uin": self_uin, "hostUin": target, "appid": "4", "inCharset": "utf-8",
        "outCharset": "utf-8", "source": "qzone", "plat": "qzone", "notice": "0",
        "filter": "1", "handset": "4", "pageStart": "0", "pageNum": "30",
        "topicId": album_id, "noTopic": "0", "skipCmtCount": "0", "singleurl": "1",
    })
    code = d.get("code")
    photos = (d.get("data") or {}).get("photoList") or []
    if code != 0 or not photos:
        # 2026-11-04：实测 QQ 空间对「非本人查看相册照片」是硬限制，不是参数问题。
        # 复测过：albumId/topicId、大小写、h5/直连/user 三个域、uin 带 o 前缀、
        # 空 qzonetoken、iPhone/MQQBrowser UA 的服务端渲染页 —— 全部 -4003（subcode -10803）。
        # 前人记录也指向同一结论：/root/.dsh/im/qq-ops-kit/docs/qzone.md
        #
        # 所以这里不再只回错误：自动回退到**说说的图片**（那条链路是通的），
        # 并把"要怎么才能看到相册"直接告诉她，而不是让模型自己猜。
        fallback = {"code": code, "message": str(d.get("message") or "")[:60]}
        if str(target) != str(self_uin):
            try:
                lst = cmd_feeds(target, 30)
                imgs = []
                for f in (lst.get("feeds") or []):
                    for u in (f.get("images") or [])[:4]:
                        if len(imgs) >= 12:
                            break
                        imgs.append({"from": (f.get("desc") or "")[:40],
                                     "time": str(f.get("time") or ""),
                                     "url": u})
                fallback["feedsImages"] = imgs
            except Exception as e:
                fallback["feedsError"] = f"{type(e).__name__}: {e}"[:120]
        return {"ok": False, "code": code,
                "message": "QQ 空间的相册『照片墙』只对相册主人开放；非本人账号拿不到照片列表（不是参数问题）。",
                "hint": ("想看照片有三条路：① 看看说里的图（fallback.feedsImages 里已经带上了最近的，"
                         "可以直接下载/给她看）；② 让主人把相册照片发成说说；③ 让主人直接在 QQ 里发图。"
                         "相册封面（qzone_albums 返回的 cover）是可以看的。"),
                "fallback": fallback}
    out = []
    for p in photos:
        u = p.get("raw") or p.get("url") or p.get("url1") or ""
        if not str(u).startswith("http"):
            u = ""
        out.append({"name": p.get("name"), "time": p.get("uploadtime"), "url": u})
    return {"ok": True, "albumId": album_id, "count": len(out), "photos": out,
            "tip": "拿到 url 后可以再单独下载（脚本未内置这一步）"}


def main(argv):
    if not argv:
        print(__doc__)
        return 1
    cmd, rest = argv[0], argv[1:]
    opts = {}
    args = []
    i = 0
    while i < len(rest):
        a = rest[i]
        if a.startswith("--"):
            k = a[2:]
            v = rest[i + 1] if i + 1 < len(rest) else ""
            opts[k] = v
            i += 2
        else:
            args.append(a)
            i += 1
    uin = int(opts["uin"]) if opts.get("uin", "").isdigit() else None
    num = int(opts["num"]) if opts.get("num", "").isdigit() else 10
    try:
        if cmd == "feeds":
            r = cmd_feeds(uin, num)
        elif cmd == "photos":
            r = cmd_photos(args[0], uin)
        elif cmd == "albums":
            r = cmd_albums(uin)
        elif cmd == "album":
            r = cmd_album(args[0], uin)
        else:
            r = {"ok": False, "error": f"未知命令 {cmd}"}
    except Exception as e:
        r = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    print(json.dumps(r, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
