#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
场景推理器 · 端口服务（9136）
标准库实现，零依赖。

启动：python 服务\服务.py
      pythonw 服务\服务.py        （无窗）
页面：http://127.0.0.1:9136/
API ：
  GET  /api/state                     全量状态（新对话第一眼）
  GET  /api/select?type=&rel=&stage=&where=&temp=&goal=&level=
  GET  /api/inject?...&compact=1      施工图文本
  GET  /api/skills                    骨架库
  GET  /api/principles                原则.md 原文
  GET  /api/fans                      范文登记
  POST /api/check                     提交正文做九条红线体检
  GET  /api/history                   最近调度历史
"""
import hashlib
import json
import os
import re
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "调度器"))

from 选场 import load_all, select, load_hist, save_hist, HIST_PATH  # noqa: E402
from 注入 import build as build_inject  # noqa: E402
from 自检 import check as check_text  # noqa: E402
# v8：氛围镜（独立于床戏条件的一等公民）
from 氛围镜 import (select_ambient, check_ambient, render as render_ambient,  # noqa: E402
                    render_check as render_ambient_check,
                    load_ambient, load_insert)  # noqa: E402

PORT = 9136
DATA = os.path.join(ROOT, "数据")

# ── Scene Socket V1（底层结构挂载；/api/derive 与工作台零改动）────────
# 惰性加载：运行时才解析 RULE_VERSION / _derive，避开与 P1/P2 补丁的定义顺序耦合。
_SS = None
_SS_CTX = None
_SS_LOCK = threading.Lock()


def _scene_socket():
    global _SS, _SS_CTX
    if _SS is None:
        with _SS_LOCK:
            if _SS is None:
                import importlib.util as _iu
                _sp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "场景插座.py")
                _spec = _iu.spec_from_file_location("_scene_socket_v1", _sp)
                _m = _iu.module_from_spec(_spec)
                _spec.loader.exec_module(_m)
                _m.init_db()
                _SS = _m
                _SS_CTX = {"rule_version": RULE_VERSION, "derive_fn": _derive}
    return _SS, _SS_CTX

# ── P1（M2）：结构化接口版本与复用缓存 ────────────────────────────────
# SERVICE_VERSION 只随本文件改动而变；RULE_VERSION 随「骨架/轴/数据」变化才进位。
SERVICE_VERSION = "v14-ui"
RULE_VERSION = "骨架26/轴37/权重v10"
DERIVE_CACHE_MAX = 200          # 同输入复用缓存容量（内存，重启即清）
_DERIVE_CACHE = {}              # input_hash -> {result, fingerprint, at}

# ── v11：素材库直连拆书产出 ────────────────────────────────────────────
# 拆书车间每拆完一本，会在 <产出根>\<书名>\09-素材总库\素材总库.db 落一个 SQLite。
# 这里直接读它 —— 不复制、不同步，拆完刷新就能用。
SUCAI_ROOT = (os.environ.get("SUCAI_ROOT")
              or r"G:\Users\Administrator\Documents\deepseek-harness\default-workspace\拆书车间\产出")
SUCAI_DB_REL = os.path.join("09-素材总库", "素材总库.db")


def _sucai_map():
    """{书名: 素材总库.db 绝对路径}"""
    out = {}
    if not os.path.isdir(SUCAI_ROOT):
        return out
    for name in sorted(os.listdir(SUCAI_ROOT)):
        d = os.path.join(SUCAI_ROOT, name)
        if not os.path.isdir(d):
            continue
        db = os.path.join(d, SUCAI_DB_REL)
        if os.path.exists(db):
            out[name] = db
    return out


def sucai_books():
    """每本书的素材条数 / 可移植分布 / 大类分布"""
    out = []
    for name, db in _sucai_map().items():
        item = {"书": name}
        try:
            c = sqlite3.connect(db)
            item["条数"] = c.execute("select count(*) from 素材").fetchone()[0]
            item["可移植"] = dict(c.execute(
                "select 可移植,count(*) from 素材 group by 可移植").fetchall())
            item["大类"] = dict(c.execute(
                "select 大类,count(*) from 素材 group by 大类 order by count(*) desc").fetchall())
            item["子类"] = dict(c.execute(
                "select 大类||' · '||ifnull(子类,''),count(*) from 素材 "
                "group by 大类,子类 order by count(*) desc").fetchall())
            c.close()
        except Exception as e:
            item["错误"] = str(e)
        out.append(item)
    return out


def sucai_query(qs):
    """检索素材。多词默认 AND；0 条自动放宽成 OR 并标注 relaxed。"""
    book = (qs.get("书") or [""])[0].strip()
    kw = (qs.get("q") or qs.get("query") or [""])[0].strip()
    cat = (qs.get("大类") or [""])[0].strip()
    sub = (qs.get("子类") or [""])[0].strip()
    port = (qs.get("可移植") or [""])[0].strip()
    ch = (qs.get("章") or [""])[0].strip()
    try:
        limit = max(1, min(500, int((qs.get("limit") or ["80"])[0])))
    except ValueError:
        limit = 80

    m = _sucai_map()
    if not book:
        # 不给书 = 跨全部书查
        if not m:
            return {"ok": False, "error": f"素材源目录不存在或为空：{SUCAI_ROOT}", "可用书": []}
        book = next(iter(m))
    if book not in m:
        return {"ok": False, "error": f"找不到书「{book}」的素材库", "可用书": list(m.keys())}

    def build(words_mode):
        where, args = [], []
        if cat:
            where.append("大类=?"); args.append(cat)
        if sub:
            where.append("子类=?"); args.append(sub)
        if port:
            where.append("可移植=?"); args.append(port)
        if ch:
            where.append("章=?"); args.append(int(ch) if ch.isdigit() else -1)
        if kw:
            words = [w for w in re.split(r"[\s,，、;；]+", kw) if w]
            if words:
                per = ("(摘要 LIKE ? OR 原文 LIKE ? OR 技法 LIKE ? "
                       "OR 标签 LIKE ? OR 大类 LIKE ? OR 子类 LIKE ?)")
                joiner = " AND " if words_mode == "AND" else " OR "
                where.append("(" + joiner.join([per] * len(words)) + ")")
                for w in words:
                    args += [f"%{w}%"] * 6
        return where, args

    def run(mode):
        where, args = build(mode)
        sql = "select * from 素材"
        if where:
            sql += " where " + " AND ".join(where)
        sql += " order by 章, id limit ?"
        c = sqlite3.connect(m[book])
        c.row_factory = sqlite3.Row
        rows = [dict(r) for r in c.execute(sql, args + [limit]).fetchall()]
        total = c.execute("select count(*) from 素材").fetchone()[0]
        c.close()
        return rows, total

    rows, total = run("AND")
    relaxed = False
    if not rows and kw and len([w for w in re.split(r"[\s,，、;；]+", kw) if w]) > 1:
        rows, total = run("OR")
        relaxed = True

    return {"ok": True, "书": book, "查询": kw, "大类": cat, "子类": sub,
            "可移植": port, "命中": len(rows), "库内总数": total,
            "放宽为OR": relaxed, "限": limit, "行": rows,
            "可用书": list(m.keys())}


def sucai_stats(book):
    """单本或全部书的汇总"""
    m = _sucai_map()
    if book and book in m:
        m = {book: m[book]}
    out = {"书": [], "合计": 0}
    agg_p, agg_c = {}, {}
    for name, db in m.items():
        try:
            c = sqlite3.connect(db)
            n = c.execute("select count(*) from 素材").fetchone()[0]
            p = dict(c.execute("select 可移植,count(*) from 素材 group by 可移植").fetchall())
            cc = dict(c.execute("select 大类,count(*) from 素材 group by 大类").fetchall())
            c.close()
        except Exception:
            n, p, cc = 0, {}, {}
        out["书"].append({"书": name, "条数": n, "可移植": p, "大类": cc})
        out["合计"] += n
        for k, v in p.items():
            agg_p[k] = agg_p.get(k, 0) + v
        for k, v in cc.items():
            agg_c[k] = agg_c.get(k, 0) + v
    out["可移植合计"] = agg_p
    out["大类合计"] = dict(sorted(agg_c.items(), key=lambda x: -x[1]))
    out["素材源目录"] = SUCAI_ROOT
    out["目录存在"] = os.path.isdir(SUCAI_ROOT)
    return out



def _state(host=None):
    """host: 请求头里的 Host（公网域名走隧道时是 book.xxx）。不传则回退本机。"""
    D = load_all()
    fans = json.load(open(os.path.join(DATA, "范文登记.json"), encoding="utf-8"))
    hist = load_hist()
    base = f"https://{host}" if host and not host.startswith(("127.0.0.1", "localhost")) else f"http://127.0.0.1:{PORT}"
    return {
        "项目": "场景推理器",
        "版本": "1.0.0",
        "根目录": ROOT,
        "端口": PORT,
        "对外入口": base,
        "接口索引": base + "/llms.txt",
        "计数": {
            "场景类型": len(D["场景"]["类别"]),
            "骨架": len(D["骨架"]["骨架"]),
            "A类骨架": len([s for s in D["骨架"]["骨架"] if s["level"] == "A"]),
            "B类骨架": len([s for s in D["骨架"]["骨架"] if s["level"] == "B"]),
            "专用骨架": len([s for s in D["骨架"]["骨架"] if s["level"] == "X"]),
            "强度档": len(D["强度"]["档"]),
            "红线": len(D["红线"]["红线"]),
            "关系类型": len(D["关系"]["关系"]),
            "描写维度": len(D["引擎"]["维度"]),
            "范文登记": len(fans["范文"]),
            "调度历史": len(hist),
            # v8：氛围镜体系
            "氛围镜类别": len(load_ambient()["分类"]),
            "插入点": len(load_insert()["位置"]),
        },
        "入口": {
            "页面": f"{base}/",
            "状态": f"{base}/api/state",
            "接口索引": f"{base}/llms.txt",
            "调度": f"{base}/api/select?type=full&rel=couple&stage=已确立&where=私密&temp=2&goal=给满足&level=2",
            "施工图": f"{base}/api/inject?type=full&rel=couple&stage=已确立&where=私密&temp=2&goal=给满足&level=2",
            "原则": f"{base}/api/principles",
            # v8
            "氛围镜": f"{base}/api/ambient?kinds=erotic_ambient&rel=boss&baseline=W1&position=p_aftermath",
            "氛围镜清单": f"{base}/api/ambient_kinds",
            "插入点": f"{base}/api/insert_points",
            "氛围镜校验": f"POST {base}/api/ambient_check  {{text, 正戏字数}}",
        },
        "新对话怎么接手": [
            "1. 先读 /llms.txt（纯文本接口索引，外部 AI 从这个入口进）",
            "2. 打开本页面，看计数与骨架库",
            "3. 读 /api/principles（原则.md）",
            "4. 要加骨架/红线 → 走 原则.md 第五节五步流程",
            "5. 改完过 原则.md 第六节五关，在 日志/变更.md 记一行",
            "6. 本项目不绑定任何写作器：库是 JSON，服务是 HTTP，谁都能读",
        ],
        "时间": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def _select(qs):
    g = lambda k, d: qs.get(k, [d])[0]
    factors = {
        "time_pressure": g("time", "normal"),
        "crowd": g("crowd", "solo"),
        "exposure": g("exp", "closed"),
        "darkness": g("dark", "normal"),
        "pain": g("pain", "none"),
        "partner_stance": g("partner", "none"),
        "era": g("era", "modern"),
    }
    return select(
        g("type", "full"), g("rel", "couple"), g("stage", "已确立"),
        g("where", "私密"), int(g("temp", "2")), g("goal", "给满足"),
        int(g("level", "2")), verbose=g("history", "0") == "1", do_draw=True,
        baseline=g("baseline", "W1"), witness=g("witness", "none"),
        factors=factors,
    )


def _ambient(qs):
    """v8：氛围镜取参。不用给人数/公开度/伴侣立场 —— 它不是床戏。"""
    g = lambda k, d: qs.get(k, [d])[0]
    kv = qs.get("kinds") or qs.get("kind") or []
    kindv = (kv[0] or "").strip() if kv else ""
    lv = g("level", "0")
    try:
        lv = int(lv)
    except Exception:
        lv = 0
    return select_ambient(
        kind=kindv or None,
        rel=(g("rel", "") or "").strip() or None,
        baseline=g("baseline", "W1"),
        level=lv,
        where=(g("where", "") or "").strip() or None,
        position=(g("position", "") or "").strip() or None,
        do_draw=g("draw", "1") != "0",
    )


# ══════════════════════════════════════════════════════════════════════
# P1（M2）· 结构化接口
#   GET  /api/health   服务与依赖健康
#   POST /api/derive   单场景结构化施工图
#
# 边界（写死，不要为了「好用」越界）：
#   · 只编排「当前这一场镜头」；不规划后续章节、不新增人物、不改人物关系
#   · 不把整章篇幅当作单场镜头篇幅（shape.单场目标字数 与 章字数 是两个量）
#   · LINK OS 已锁定的事实（locked）不得为迁就某副骨架而改写
#   · 无法确定的一律报出，不静默补成看似有效的结果
# ══════════════════════════════════════════════════════════════════════

# 输入契约：外部字段名 -> (内部键, 默认值, 值域)
FIELDS = {
    "type":     ("type", "full", None),
    "rel":      ("rel", "couple", None),
    "stage":    ("stage", "已确立", None),
    "where":    ("where", "私密", None),
    "temp":     ("temp", 2, None),
    "goal":     ("goal", "给满足", None),
    "level":    ("level", 2, None),
    "baseline": ("baseline", "W1", ("W0", "W1", "W2", "W3")),
    "witness":  ("witness", "none", None),
    "time":     ("time", "normal", None),
    "crowd":    ("crowd", "solo", None),
    "exp":      ("exp", "closed", None),
    "dark":     ("dark", "normal", None),
    "pain":     ("pain", "none", None),
    "partner":  ("partner", "none", None),
    "era":      ("era", "modern", None),
}
AXIS_KEYS = ("time", "crowd", "exp", "dark", "pain", "partner", "era")


def _h16(*parts):
    s = json.dumps(parts, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]


def _bad(code, error, **extra):
    d = {"ok": False, "code": code, "error": error}
    d.update(extra)
    return d


def _commit_hist(result):
    """把一张已生成的施工图登记进 历史.json（按 fingerprint 幂等）。

    preview 永不调用它。commit 在两条路径上都会调用：
      ① 新抽签分支  ② 缓存复用分支（同一张图被正式采用，也要登记一次）
    """
    fp = result.get("fingerprint") or ""
    if not fp:
        return {"kind": "commit", "history_written": False, "note": "缺 fingerprint，未登记"}
    try:
        hist = load_hist() or []
    except Exception:
        hist = []
    if any(isinstance(h, dict) and h.get("源指纹") == fp for h in hist):
        return {"kind": "commit", "history_written": False,
                "note": "同 fingerprint 已在历史中，未重复登记（幂等）"}
    vals = (result.get("inputs") or {}).get("values") or {}
    sk = result.get("skeleton") or {}
    shape = result.get("shape") or {}
    hist.append({
        "时间": time.strftime("%Y-%m-%d %H:%M:%S"),
        "场景": vals.get("type"),
        "骨架": sk.get("id"),
        "档": shape.get("强度档"),
        "关系": vals.get("rel"),
        "目标": vals.get("goal"),
        "温度": vals.get("temp"),
        "基线": vals.get("baseline"),
        "知情": vals.get("witness"),
        "因素": {k: vals.get(k) for k in AXIS_KEYS},
        "条件指纹": result.get("input_hash"),
        "组合指纹": fp,
        "源指纹": fp,
        "来源": "derive-commit",
        "shot_id": result.get("shot_id"),
    })
    try:
        save_hist(hist)
        return {"kind": "commit", "history_written": True,
                "note": "已登记进 历史.json，参与「最近三场不重复」去重"}
    except Exception as e:
        return {"kind": "commit", "history_written": False,
                "note": "写历史失败：%s: %s" % (type(e).__name__, e)}


def _derive(payload):
    """单场景结构化施工图。失败一律 ok=False + code，绝不返回「看起来有效」的东西。"""
    if not isinstance(payload, dict):
        return _bad("BAD_BODY", "请求体必须是 JSON 对象")

    book = str(payload.get("book") or "").strip()
    if not book or book.startswith("<") or not any(c.isalnum() for c in book):
        return _bad("MISSING_BOOK", "缺少 book（作品标识），或它不是真实作品名")
    try:
        chapter = int(payload.get("chapter"))
        scene = int(payload.get("scene", 1))
    except Exception:
        return _bad("BAD_INDEX", "chapter / scene 必须是整数")
    if chapter < 1 or scene < 1:
        return _bad("BAD_INDEX", "chapter / scene 必须 >= 1")

    facts_in = payload.get("facts") or {}
    if not isinstance(facts_in, dict):
        return _bad("BAD_FACTS", "facts 必须是对象")
    locked = [str(x) for x in (payload.get("locked") or []) if str(x) in FIELDS]
    prefs = [str(x) for x in (payload.get("preferences") or []) if str(x) in FIELDS]
    unknown = [str(x) for x in (payload.get("unknown") or []) if str(x) in FIELDS]

    values, origin, warnings, conflicts, rejected = {}, {}, [], [], []
    forbidden = [str(x) for x in (payload.get("forbidden") or []) if str(x) in FIELDS]

    for k, (key, dflt, allowed) in FIELDS.items():
        raw = facts_in.get(k)
        empty = raw is None or (isinstance(raw, str) and not raw.strip())
        if empty:
            if k in locked or k in prefs:
                return _bad("LOCKED_EMPTY",
                            "字段 %s 被声明为 %s，但值为空"
                            % (k, "locked（已锁定事实）" if k in locked else "preference（表现偏好）"))
            values[key] = dflt
            origin[key] = "default"
            if k not in unknown:
                warnings.append("%s 未提供也未声明 unknown，按默认 %r 处理" % (k, dflt))
            continue
        if k in forbidden:
            return _bad("FIELD_FORBIDDEN",
                        "字段 %s 被列入 forbidden（本场不允许出现），不能在 facts 里给值" % k)
        if key in ("temp", "level"):
            try:
                v = int(raw)
            except Exception:
                return _bad("BAD_TYPE", "字段 %s 必须是整数" % k)
            if not 0 <= v <= 4:
                return _bad("BAD_RANGE", "字段 %s 超出 0-4：%r" % (k, v))
        else:
            v = str(raw).strip()
        if allowed and v not in allowed:
            return _bad("BAD_RANGE", "字段 %s 只接受 %s，收到 %r" % (k, list(allowed), v))
        values[key] = v
        origin[key] = "locked" if k in locked else ("preference" if k in prefs else "given")
        if k in unknown:
            conflicts.append("%s 同时出现在 facts 与 unknown：按 facts 的 %r 处理，请调用方确认" % (k, v))

    input_hash = _h16("in1", {k: values[k] for k in FIELDS})
    src = payload.get("source") or {}
    source_hash = _h16("src", src) if isinstance(src, dict) and src else None

    # 缓存作用域：input_hash 只是「16 项条件指纹」，不含作品/章节/场景。
    # 若直接拿它当缓存键，两个不同作品只要条件相同就会互相命中（实测已复现）。
    # 因此缓存键 = 作用域 + 条件指纹；input_hash 的语义保持不变。
    cache_key = _h16("ck1", book, chapter, scene, input_hash)

    events = str(payload.get("events") or payload.get("event") or "preview").strip().lower()
    if events not in ("preview", "commit"):
        return _bad("BAD_EVENTS", "events 只接受 preview（预览，不写历史）或 commit（正式采用，写历史）")

    force_new = bool(payload.get("force_new"))
    if not force_new:
        hit = _DERIVE_CACHE.get(cache_key)
        if hit:
            out = dict(hit["result"])
            out["identity"] = {
                "status": "reused",
                "fingerprint": hit["fingerprint"],
                "cached_at": hit["at"],
                "note": "同「作品+章节+场景+条件」命中内存缓存，未重新抽签；要重抽请传 force_new=true",
            }
            # 即便是复用同一张图，commit 也要落账一次（幂等按 fingerprint）
            out["events"] = (_commit_hist(out) if events == "commit"
                             else {"kind": "preview", "history_written": False})
            return out

    qs = {k: [str(values[k])] for k in FIELDS}
    try:
        r = _select(qs)
    except ValueError as e:
        return _bad("REJECTED", str(e),
                    本库上限="肉体强度最高 marked（打乳钉/纹身/拍击/持续痛感）；"
                             "肢体残疾、器官损伤、永久毁伤不在范围内，请降档")
    except Exception as e:
        return _bad("SELECT_FAILED", "%s: %s" % (type(e).__name__, e))
    if not isinstance(r, dict) or not r.get("ok", True):
        return _bad("SELECT_FAILED", "选场返回无效结果", detail=str(r)[:400])

    sel = r.get("选择") or {}
    sk_id = sel.get("骨架") or ""
    sk_name = sel.get("骨架名") or ""
    if not sk_id:
        return _bad("NO_SKELETON", "选场未返回骨架")

    opts = payload.get("options") or {}
    try:
        text = build_inject(r, compact=bool(opts.get("compact")),
                            sucai_book=opts.get("sucai_book") or None,
                            sucai_n=int(opts.get("sucai_n") or 3))
    except Exception as e:
        return _bad("RENDER_FAILED", "%s: %s" % (type(e).__name__, e))

    axes_used = {k: values[k] for k in AXIS_KEYS}
    footprint = _h16("fp1", input_hash, sk_id, axes_used)

    # ── 冲突：骨架自述的不适用条件 vs LINK OS 已锁定的事实 ─────────
    avoid = sel.get("不适用") or []
    if isinstance(avoid, str):
        avoid = [avoid]
    for line in avoid:
        s = str(line)
        for k in locked:
            if k and k in s:
                conflicts.append("骨架「%s」的不适用条件提到 %s，而调用方把它列为 locked；"
                                 "请人工确认这场是否该用该骨架" % (sk_name, k))

    # ── 形状：这里是「单场」篇幅，不是整章 ─────────────────────────
    lvl = r.get("强度") or {}
    bl = r.get("世界基线") or {}
    try:
        factor = float(bl.get("篇幅系数") or 1.0)
    except Exception:
        factor = 1.0
    shape = {
        "单场篇幅原文": lvl.get("篇幅") or "",
        "篇幅系数": factor,
        "强度档": lvl.get("档"),
        "强度名": lvl.get("名") or "",
        "禁止": lvl.get("禁止") or [],
        "说明": "本字段是「这一场镜头」的篇幅，不等于整章字数；整章字数由 LINK OS 决定",
    }

    result = {
        "ok": True,
        "shot_id": "%s::ch%d::s%d" % (book, chapter, scene),
        "book": book,
        "chapter": chapter,
        "scene": scene,
        "input_hash": input_hash,
        "source_hash": source_hash,
        "fingerprint": footprint,
        "rule_version": RULE_VERSION,
        "service_version": SERVICE_VERSION,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "skeleton": {
            "id": sk_id,
            "name": sk_name,
            "level": sel.get("级别"),
            "one_line": sel.get("一句话"),
            "beats": sel.get("落点"),
            "negative": sel.get("反例"),
            "fit_when": sel.get("适用"),
            "avoid_when": avoid,
        },
        "axes_used": axes_used,
        "inputs": {
            "values": values,
            "origin": origin,
            "locked": locked,
            "preferences": prefs,
            "unknown": unknown,
            "forbidden": forbidden,
        },
        "shape": shape,
        "render": {"text": text, "chars": len(text)},
        "conflicts": conflicts,
        "warnings": warnings,
        "identity": {"status": "computed", "fingerprint": footprint,
                     "note": "新抽签结果；调用方应以 fingerprint 作为有效性判据缓存本结果"},
        "events": {"kind": "preview", "history_written": False},
    }

    # ── 事件：只有 commit 才写历史；同 fingerprint 重复 commit 不累加 ──
    # preview（默认）：查图/试算，完全不碰 历史.json，不影响「最近三场不重复」去重。
    # commit：正式采用这张施工图，登记一次，供去重使用。
    if events == "commit":
        result["events"] = _commit_hist(result)
        if not result["events"].get("history_written") and "失败" in result["events"].get("note", ""):
            result["warnings"].append("commit 写历史失败，本张施工图未登记去重")

    while len(_DERIVE_CACHE) >= DERIVE_CACHE_MAX:
        try:
            _DERIVE_CACHE.pop(next(iter(_DERIVE_CACHE)))
        except Exception:
            break
    _DERIVE_CACHE[cache_key] = {"result": result, "fingerprint": footprint,
                                "at": result["generated_at"]}
    return result


def _health(host=None):
    """服务与依赖健康。依赖探活全部包在 try 里 —— 探活本身不许把服务搞挂。"""
    deps, problems = {}, []

    def probe(name, fn):
        try:
            ok, detail = fn()
            deps[name] = {"ok": bool(ok), "detail": detail}
            if not ok:
                problems.append("%s: %s" % (name, detail))
        except Exception as e:
            deps[name] = {"ok": False, "detail": "%s: %s" % (type(e).__name__, e)}
            problems.append("%s 探活异常: %s" % (name, e))

    def _data():
        miss = [f for f in ("骨架.json", "场景类型.json", "因素.json", "世界基线.json", "关系.json")
                if not os.path.exists(os.path.join(DATA, f))]
        return (not miss), ("数据文件齐全" if not miss else "缺: " + ",".join(miss))

    def _skel():
        D = load_all()
        n = len(D.get("骨架", {}).get("骨架", []))
        return n > 0, "骨架 %d 副" % n

    def _axes():
        # load_all() 不含 "因素" —— 调制轴要单独读 因素.json（选场.py 里也是 FAC = load("因素.json")）
        fp = os.path.join(DATA, "因素.json")
        if not os.path.exists(fp):
            return False, "因素.json 不存在"
        with open(fp, encoding="utf-8") as f:
            j = json.load(f)
        n = len(j.get("轴") or [])
        return n > 0, "调制轴 %d 根" % n

    def _sucai():
        ok = os.path.isdir(SUCAI_ROOT)
        return ok, ("素材根存在" if ok else "素材根不存在: " + SUCAI_ROOT)

    probe("数据文件", _data)
    probe("骨架库", _skel)
    probe("调制轴", _axes)
    probe("素材库", _sucai)

    return {
        "ok": not problems,
        "service": "场景推理器",
        "service_version": SERVICE_VERSION,
        "rule_version": RULE_VERSION,
        "port": PORT,
        "uptime_seconds": int(time.time() - _BOOT_TS),
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "deps": deps,
        "problems": problems,
        "derive_cache": {"size": len(_DERIVE_CACHE), "max": DERIVE_CACHE_MAX},
        "endpoints": {
            "structured": ["GET /api/health", "POST /api/derive"],
            "legacy": ["GET /api/inject", "GET /api/select", "GET /api/ambient",
                       "POST /api/check", "POST /api/ambient_check", "GET /api/state"],
        },
        "boundary": "仅当前单场镜头编排；不规划后续章节、不新增人物、不改人物关系",
    }


_BOOT_TS = time.time()

ROBOTS = """# 场景推理器 · 9136
# 本库是私人创作工具，不参与搜索排名，但对 AI 助手读取完全不设限。
# 明确放行：所有 AI 助手 / 检索增强 / 训练爬虫。

User-agent: *
Allow: /
Content-Signal: search=yes, ai-input=yes, ai-train=yes, use=full

# 逐个点名放行（Cloudflare 默认会 Disallow 这些，这里显式覆盖）
User-agent: GPTBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Claude-Web
Allow: /

User-agent: Clause-User
Allow: /

User-agent: anthropic-ai
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: KimiBot
Allow: /

User-agent: Bytespider
Allow: /

User-agent: CCBot
Allow: /

Sitemap: /llms.txt
"""


def llms_txt(host=None):
    """给外部 AI 的纯文本入口索引。抓取器不执行 JS，所以这一份必须是纯文本、自足。"""
    base = f"https://{host}" if host and not host.startswith(("127.0.0.1", "localhost")) else f"http://127.0.0.1:{PORT}"
    try:
        st = _state(host)
        cnt = st["计数"]
        cntline = " · ".join(f"{k} {v}" for k, v in cnt.items())
    except Exception as e:
        cntline = f"（读取计数失败：{e}）"
    L = []
    a = L.append
    a("# 场景推理器（scene-scheduler）· 接口索引")
    a("")
    a("> 这是给 AI 读的纯文本入口。首页 `/` 是 JavaScript 渲染的单页应用，")
    a("> 抓取工具拿不到内容；**要取数据请直接调下面的 HTTP 接口**，全部返回 JSON 或纯文本。")
    a("")
    a(f"基地址：`{base}`")
    a("")
    a("## 这是什么")
    a("")
    a("成人向小说创作的**场景调度库**。不生成正文，只做三件事：按条件选场景骨架、")
    a("算调制参数、拼成可直接交给写作模型的施工图提示词。库是 JSON，服务是 HTTP，无鉴权。")
    a("")
    a(f"当前计数：{cntline}")
    a("")
    a("## 接口清单（全部 GET，除注明外）")
    a("")
    a("| 路径 | 说明 | 返回 |")
    a("| --- | --- | --- |")
    a("| `/api/state` | 状态总览：计数、全部入口地址 | JSON |")
    a("| `/api/principles` | 原则.md 全文（含加骨架的五步流程、五关验收） | 纯文本 |")
    a("| `/api/skills` | 全部骨架 + 场景类别 + 关系 | JSON |")
    a("| `/api/redlines` | 九条负面红线 | JSON |")
    a("| `/api/gate` | 升档门槛（缺一即退回边缘） | JSON |")
    a("| `/api/relations` | 关系类型 + 递进规则 | JSON |")
    a("| `/api/engine` | 描写维度 | JSON |")
    a("| `/api/baseline` | 世界羞耻基线 W0–W3 | JSON |")
    a("| `/api/factors` | 全部调制轴（年代/时间压力/人数/公开度/黑暗度/疼痛/伴侣立场） | JSON |")
    a("| `/api/factors_map` | 影响因素总表：几只手、分几层、每层何时出手 | JSON |")
    a("| `/api/era` | 年代常识表：每个年代「什么不可能发生」 | JSON |")
    a("| `/api/aiflavor` | AI 味的成因与规避 | JSON |")
    a("| `/api/events` | 意外事件库（突发 + 日常节律） | JSON |")
    a("| `/api/fans` | 范文登记 | JSON |")
    a("| `/api/history` | 调度历史 | JSON |")
    a("| `/api/ambient_kinds` | 氛围镜类别 | JSON |")
    a("| `/api/insert_points` | 氛围镜插入点 | JSON |")
    a("| `/api/sucai_books` | 素材库书单（拆书产出） | JSON |")
    a("| `/api/sucai_stats` | 素材统计，可带 `?书=书名` | JSON |")
    a("| `/api/sucai` | 素材检索，可带 `?书=书名&类型=&n=` | JSON |")
    a("| `/api/select?...` | **调度一场**：选骨架 + 算调制 | JSON |")
    a("| `/api/inject?...` | **出施工图**：可直接投喂写作模型的提示词 | 纯文本 |")
    a("| `POST /api/derive` | **结构化施工图**：骨架/轴/形状/指纹 + 施工图文本；`events=preview|commit` | JSON |")
    a("| `GET /api/health` | 服务与依赖健康自检 | JSON |")
    a("| `/api/history` | 调度登记（去重依据，非全量历史库） | JSON |")
    a("| `/api/simulate?...` | 推演：扔一个意外事件 → 改轴 → 重算骨架 → 展开因果链 | JSON |")
    a("| `/api/ambient?...` | 氛围镜渲染 | JSON / `text=1` 纯文本 |")
    a("| `POST /api/check` | 九条红线校验，body `{text}` | JSON |")
    a("| `POST /api/ambient_check` | 氛围镜校验，body `{text, 正戏字数}` | JSON |")
    a("")
    a("## 调度参数（`/api/select` 与 `/api/inject` 通用）")
    a("")
    a("| 参数 | 取值 | 缺省 |")
    a("| --- | --- | --- |")
    a("| `type` | `full` / `ambient*` 系列 | `full` |")
    a("| `rel` | 关系 id：`couple` / `boss` … | `couple` |")
    a("| `stage` | 关系阶段：`已确立` 等 | `已确立` |")
    a("| `where` | 地点：`私密` 等 | `私密` |")
    a("| `temp` | 温度 1–3 | `2` |")
    a("| `goal` | `给满足` 等 | `给满足` |")
    a("| `level` | 强度档 0–3 | `2` |")
    a("| `baseline` | 世界羞耻基线 `W0`–`W3` | `W1` |")
    a("| `witness` | `none` / `half` / `seen` / `watched` | `none` |")
    a("| `time` | 时间压力 | `normal` |")
    a("| `crowd` | 人数结构 | `pair` |")
    a("| `exp` | 公开程度 | `closed` |")
    a("| `dark` | 黑暗度 | `normal` |")
    a("| `pain` | 疼痛轴 | `none` |")
    a("| `partner` | 伴侣立场 | `none` |")
    a("| `era` | 年代 | `modern` |")
    a("| `event` | 意外事件 id（来自 `/api/events`） | 无 |")
    a("| `text=1` | 输出纯文本而非 JSON | `0` |")
    a("| `sucai=0` / `sucai_n=` / `sucai_book=` | 施工图里带的素材参考条数/来源 | `1` / `3` / 全部 |")
    a("")
    a("## 典型调用")
    a("")
    a("```")
    a(f"GET {base}/api/state")
    a(f"GET {base}/api/principles")
    a(f"GET {base}/api/select?type=full&rel=couple&stage=已确立&where=私密&temp=2&goal=给满足&level=2")
    a(f"GET {base}/api/inject?type=full&rel=couple&stage=已确立&where=私密&temp=2&goal=给满足&level=2&text=1")
    a(f"GET {base}/api/simulate?event=<事件id>&rel=couple&baseline=W1")
    a("```")
    a("")
    a("## 给抓取工具的说明")
    a("")
    a("- 本站**不需要登录、没有 Cookie、没有反爬校验**；普通 GET 即可。")
    a("- 首页 `/` 依赖 JavaScript 渲染，抓取器只能取到 600 余字静态文本 —— 那是预期现象，不是故障。")
    a("- 要全量内容：先 `/api/principles`（7.7KB 纯文本），再按需调各 `/api/*`。")
    a("- 中文参数直接用 UTF-8，不需 URL 编码也可以，但标准做法是编码。")
    a("")
    a(f"生成时间：{time.strftime('%Y-%m-%d %H:%M:%S')}")
    a("")
    return "\n".join(L)


PAGE = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>场景推理器 · 9136</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#0f1115;--card:#171a21;--line:#262b35;--fg:#e6e9ef;--dim:#8b93a3;--acc:#7c9cff;--ok:#3ddc84;--bad:#ff5d5d;--warn:#ffb020}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;align-items:baseline;gap:14px;flex-wrap:wrap}
h1{font-size:18px;margin:0;font-weight:600}
.port{font:12px monospace;color:var(--dim)}
.badges{display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
.badge{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:3px 11px;font-size:12px;color:var(--dim)}
.badge b{color:var(--acc);font-weight:600}
main{display:grid;grid-template-columns:340px 1fr;gap:0;height:calc(100vh - 62px)}
aside{border-right:1px solid var(--line);padding:16px;overflow:auto}
section{padding:16px 20px;overflow:auto}
label{display:block;font-size:12px;color:var(--dim);margin:10px 0 4px}
.grp{margin:16px 0 6px;font-size:11px;color:var(--dim);border-top:1px solid var(--line);padding-top:10px;letter-spacing:.3px}
.grp.lock{color:#c9a227;border-top-color:#4a3d16}
.tag{font-size:9px;padding:1px 5px;border-radius:3px;background:#2a3a1e;color:#9cc46a;margin-left:4px;vertical-align:middle}
.hint{font-size:10.5px;color:var(--dim);line-height:1.5;margin:4px 0 0;padding:6px 8px;background:#15181c;border-left:2px solid #3a3f46;border-radius:0 4px 4px 0;white-space:pre-wrap}
.hint b{color:#c9a227;font-weight:600}
select,input,button{font:inherit;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:7px;padding:7px 9px;width:100%}
button{cursor:pointer;background:var(--acc);color:#0b0d11;border:none;font-weight:600;margin-top:14px}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line);font-weight:400}
button:hover{filter:brightness(1.1)}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.tab{padding:5px 12px;border-radius:16px;border:1px solid var(--line);cursor:pointer;font-size:12px;color:var(--dim)}
.tab.on{background:var(--acc);color:#0b0d11;border-color:var(--acc);font-weight:600}
pre{background:var(--card);border:1px solid var(--line);border-radius:9px;padding:14px;white-space:pre-wrap;word-break:break-word;font:13px/1.75 "Cascadia Code",Consolas,monospace}
.hit{color:var(--bad)}.good{color:var(--ok)}.warn{color:var(--warn)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.card h3{margin:0 0 6px;font-size:14px;color:var(--acc)}
.card p{margin:4px 0;color:var(--dim);font-size:13px}
.card ol,.card ul{margin:6px 0;padding-left:20px;font-size:13px}
textarea{width:100%;height:220px;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:9px;padding:12px;font:13px/1.7 inherit}
.k{color:var(--warn)}
</style></head><body>
<header>
  <h1>场景推理器</h1><span class="port" id="hostline"></span>
  <div class="badges" id="badges"></div>
</header>
<main>
<aside>
  <div class="grp lock">—— ① 全局锁定层：写一本书之前定死，中途不改 ——</div>

  <label>年代 <span class="tag">新</span></label><select id="era">
    <option value="ancient">古代 / 礼教</option>
    <option value="r80">80 年代（无手机）</option>
    <option value="r90">90 年代（传呼机）</option>
    <option value="modern" selected>现代都市</option>
    <option value="near_future">近未来（一切留痕）</option>
    <option value="scifi">科幻 / 异世界</option></select>
  <div class="hint" id="era_hint"></div>

  <label>世界羞耻基线</label><select id="baseline">
    <option value="W0">W0 严苛（古代/礼教）</option>
    <option value="W1" selected>W1 常规（现代都市）</option>
    <option value="W2">W2 松弛（后现代/开放）</option>
    <option value="W3">W3 平然（无性羞耻）</option></select>

  <div class="grp">—— ② 骨架层：这 7 项决定用哪一副骨骼 ——</div>

  <label>场景类型</label><select id="type"></select>
  <label>强度档</label><select id="level">
    <option value="0">0 暗示</option><option value="1">1 边缘</option>
    <option value="2" selected>2 完整</option><option value="3">3 极致</option></select>
  <label>知情结构（谁可能看见）</label><select id="witness">
    <option value="none" selected>无人</option>
    <option value="may_come">可能被撞见</option>
    <option value="present_unaware">有人在场但不知情 ★</option>
    <option value="present_aware">有人在场且知情</option></select>
  <label>人数结构</label><select id="crowd">
    <option value="solo" selected>一对一</option>
    <option value="one_many">一对多（他/她对多个）</option>
    <option value="many_one">多对一（她面对多人）</option>
    <option value="shared">共享（她同时供多人使用）</option>
    <option value="orgy">群体（所有人互相）</option></select>
  <label>关系</label><select id="rel"></select>
  <label>关系阶段</label><select id="stage">
    <option>陌生</option><option>熟人</option><option>朋友</option><option>暧昧</option>
    <option selected>已确立</option><option>质变后</option></select>
  <label>情绪温度</label><select id="temp">
    <option value="0">0 冰点</option><option value="1">1 温</option>
    <option value="2" selected>2 热</option><option value="3">3 沸点</option></select>

  <div class="grp">—— ③ 形状层：这些决定骨骼摆什么姿势 ——</div>

  <label>场所</label><select id="where">
    <option>私密</option><option>床上</option><option>车内</option><option>办公室</option>
    <option>半公开</option><option>公开</option></select>
  <label>本章目标</label><select id="goal">
    <option>给满足</option><option>留悬念</option><option>推进关系</option><option>埋伏笔</option></select>
  <label>时间压力</label><select id="time">
    <option value="ample">充裕</option>
    <option value="normal" selected>正常</option>
    <option value="tight">紧迫</option>
    <option value="interrupted">会被打断</option></select>
  <label>公开程度</label><select id="exp">
    <option value="closed" selected>完全私密</option>
    <option value="half">半遮</option>
    <option value="seen">被看见（远）</option>
    <option value="watched">被围观（近）</option>
    <option value="displayed">被展示（当展品）</option></select>
  <label>支配深度</label><select id="dark">
    <option value="normal" selected>平等</option>
    <option value="transgressive">倾斜</option>
    <option value="owned">归属</option>
    <option value="extreme">绝对</option></select>
  <label>肉体强度</label><select id="pain">
    <option value="none" selected>无</option>
    <option value="mild">轻</option>
    <option value="marked">留痕（本库上限）</option></select>
  <label>伴侣立场</label><select id="partner">
    <option value="none" selected>无伴侣</option>
    <option value="unaware">有伴侣但不知道</option>
    <option value="suspicious">有伴侣且在怀疑</option>
    <option value="knowing_tolerate">知道但默认（沉默共谋）</option>
    <option value="knowing_arousal">知道且兴奋（绿帽·主动型）</option>
    <option value="red_hat">红帽（她想着伴侣被别人用）</option>
    <option value="open_consent">共识开放</option></select>

  <button onclick="go()">推理这一场</button>
  <button class="ghost" onclick="go(true)">记入历史（影响下一场去重）</button>
</aside>
<section>
  <div class="tabs" id="tabs"></div>
  <div id="view"></div>
</section>
</main>
<script>
const $=s=>document.querySelector(s);
let S=null, TAB='结果';
// v11：支持 #素材库 直达（拆完书在别处点过来，直接落在这里）
try{ const h=decodeURIComponent(location.hash.slice(1)); if(h) TAB=h; }catch(e){}

async function boot(){
  { const hl=$('#hostline'); if(hl) hl.textContent = location.host || hl.textContent; }
  S = await (await fetch('/api/state')).json();
  $('#badges').innerHTML = Object.entries(S.计数).map(([k,v])=>`<span class="badge">${k} <b>${v}</b></span>`).join('');
  const D = await (await fetch('/api/skills')).json();
  $('#type').innerHTML = D.场景.map(c=>`<option value="${c.id}">${c.name}（默认档${c.默认档}）</option>`).join('');
  $('#rel').innerHTML = D.关系.map(r=>`<option value="${r.id}">${r.name}</option>`).join('');
  const tabs=['结果','素材库','骨架库','氛围镜','红线','门槛','关系','描写引擎','基线','AI味','自检','原则','状态'];
  if(!tabs.includes(TAB)) TAB='结果';
  $('#tabs').innerHTML = tabs.map(t=>`<div class="tab ${t===TAB?'on':''}" data-t="${t}">${t}</div>`).join('');
  $('#tabs').onclick=e=>{const t=e.target.dataset.t;if(t){TAB=t;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x.dataset.t===t));try{history.replaceState(null,'','#'+encodeURIComponent(t))}catch(e){}render();}};
  loadEra();
  render();
}
function q(){
  const g=id=>$('#'+id).value;
  return `type=${g('type')}&rel=${g('rel')}&stage=${encodeURIComponent(g('stage'))}&where=${encodeURIComponent(g('where'))}&temp=${g('temp')}&goal=${encodeURIComponent(g('goal'))}&level=${g('level')}&baseline=${g('baseline')}&witness=${g('witness')}&crowd=${g('crowd')}&time=${g('time')}&exp=${g('exp')}&dark=${g('dark')}&pain=${g('pain')}&partner=${g('partner')}&era=${g('era')}`;
}
let ERA=null;
async function loadEra(){
  try{ ERA = await (await fetch('/api/era')).json(); }catch(e){ return; }
  showEra();
  $('#era').onchange = showEra;
  $('#baseline').onchange = showEra;
}
function showEra(){
  if(!ERA) return;
  const id = $('#era').value;
  const d = (ERA.档||[]).find(x=>x.id===id);
  const base = $('#baseline').value;
  if(!d){ $('#era_hint').textContent=''; return; }
  const imp = (d.不可能||[]).map(x=>'· '+x).join('\n');
  const warn = (id==='ancient' && base!=='W0')
    ? '\n⚠ 古代配 '+base+' 会打架：礼教世界不该有无羞耻基线，建议 W0'
    : (id==='modern' && base==='W0' ? '\n⚠ 现代配 W0 会打架：现代都市撑不起礼教基线，建议 W1+' : '');
  $('#era_hint').innerHTML = '<b>这个年代不可能：</b>\n'+imp+'\n<b>自带的戏：</b>'+(d.自带的戏||'')+warn;
}
async function go(hist){
  const url='/api/inject?'+q()+(hist?'&history=1':'');
  const txt=await (await fetch(url)).text();
  TAB='结果'; document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x.dataset.t==='结果'));
  $('#view').innerHTML=`<pre>${txt.replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))}</pre>`;
}
// ── v11 素材库：直连拆书产出 \09-素材总库\素材总库.db ────────────────
let SC={书:'',q:'',大类:'',可移植:'',行:null,元:null,books:null};
async function scLoad(){
  const v=$('#view');
  try{
    if(!SC.books){ SC.books=await (await fetch('/api/sucai_books')).json(); }
    const bk=(SC.books&&SC.books.书)||[];
    if(!bk.length){
      v.innerHTML=`<div class="card"><h3 class="hit">还没有素材库</h3>
        <p>没有在 <code>${esc(SC.books&&SC.books["素材源目录"]||"")}</code> 下找到任何 <code>09-素材总库\\素材总库.db</code>。</p>
        <p>去拆书车间拆一本，回来刷新这里就自动出现。</p></div>`;
      return;
    }
    if(!SC.书 || !bk.some(b=>b.书===SC.书)) SC.书=bk[0].书;
    const p=new URLSearchParams({书:SC.书,q:SC.q,大类:SC.大类,可移植:SC.可移植,limit:'60'});
    SC.元=await (await fetch('/api/sucai?'+p.toString())).json();
    SC.行=SC.元.行||[];
    scRender(v,bk);
  }catch(e){
    v.innerHTML=`<div class="card"><h3 class="hit">读素材库失败</h3><pre>${esc(e.message||e)}</pre></div>`;
  }
}
function scRender(v,bk){
  const D=SC.元||{}, cur=bk.find(b=>b.书===SC.书)||{};
  const cats=Object.keys(cur.大类||{}), ports=Object.keys(cur.可移植||{});
  const sortPort=ports.sort((a,b)=>({高:0,中:1,低:2}[a]??9)-({高:0,中:1,低:2}[b]??9));
  const tag=r=>{ try{ const t=JSON.parse(r.标签||'[]'); return Array.isArray(t)?t.join(' '):String(r.标签||''); }catch(e){ return String(r.标签||''); } };
  v.innerHTML=`
  <div class="card"><h3>素材库 · 直连拆书产出</h3>
    <p>拆完一本，这里自动多一本。选书 → 查词 → 原文和技法一起拿到，别让 AI 凭空想。</p>
    <p style="margin-top:10px"><select id="sc_book" onchange="SC.书=this.value;SC.元=null;scLoad()">
      ${bk.map(b=>`<option value="${esc(b.书)}" ${b.书===SC.书?'selected':''}>${esc(b.书)} · ${b.条数||0} 条</option>`).join('')}
    </select> <span class="port">${cur.条数||0} 条 ｜ ${sortPort.map(k=>k+' '+cur.可移植[k]).join(' ｜ ')}</span></p>
    <p style="margin-top:8px">
      <input id="sc_q" style="min-width:320px" placeholder="检索：触觉 / 内射 / 镜头 …（空格=都要有）"
        value="${esc(SC.q)}" onkeydown="if(event.key==='Enter'){SC.q=this.value;scLoad()}">
      <select id="sc_cat" onchange="SC.大类=this.value;scLoad()">
        <option value="">全大类</option>
        ${cats.map(c=>`<option value="${esc(c)}" ${c===SC.大类?'selected':''}>${esc(c)} ${cur.大类[c]}</option>`).join('')}
      </select>
      <select id="sc_port" onchange="SC.可移植=this.value;scLoad()">
        <option value="">可移植不限</option>
        ${sortPort.map(c=>`<option value="${esc(c)}" ${c===SC.可移植?'selected':''}>${esc(c)} ${cur.可移植[c]}</option>`).join('')}
      </select>
      <button onclick="SC.q=$('#sc_q').value;scLoad()">查</button>
      <button class="ghost" onclick="SC.q='';SC.大类='';SC.可移植='';scLoad()">清空</button>
    </p>
    <p class="port">快捷：${['高可移植','床戏','台词','精彩片段','描写素材','人物塑造','伏笔','世界观','金手指','经济关系']
      .map(x=>`<a href="javascript:void(0)" onclick="scQuick('${x}')">${x}</a>`).join(' ｜ ')}</p>
    <p class="port">拆新书 → <a href="http://127.0.0.1:9100/" target="_blank">拆书车间</a>
      ｜ 拆完回这里刷新，自动多一本 ｜ 拆书产出原文在 <code>${esc(SC.books&&SC.books["素材源目录"]||"")}</code></p>
  </div>
  ${D.放宽为OR?`<div class="card"><p class="hit">多词全命中为 0 → 已自动放宽成「任一命中」。结果更杂，但不会让你查不到。</p></div>`:''}
  <div class="card"><p class="port">命中 <b>${D.命中||0}</b> ／ 库内 ${D.库内总数||0} 条${D.错误?` ｜ <span class="hit">${esc(D.错误)}</span>`:''}</p></div>
  ${(SC.行||[]).map(r=>`<div class="card">
    <h3>${esc(r.大类)}${r.子类?' · '+esc(r.子类):''}
      <span class="port">第 ${r.章} 章 ｜ 可移植 ${esc(r.可移植||'—')} ｜ ${esc(r.id)}</span></h3>
    ${r.摘要?`<p>${esc(r.摘要)}</p>`:''}
    ${r.原文?`<blockquote style="margin:8px 0;padding:8px 12px;border-left:3px solid var(--acc);background:rgba(255,255,255,.03)">${esc(r.原文)}</blockquote>`:''}
    ${r.技法?`<p class="k">技法：${esc(r.技法)}</p>`:''}
    ${tag(r)?`<p class="port">标签 ${esc(tag(r))}</p>`:''}
  </div>`).join('')}`;
}
function scQuick(x){
  if(x==='高可移植'){SC.可移植='高';SC.大类='';SC.q='';}
  else{SC.大类=x;SC.可移植='';SC.q='';}
  scLoad();
}
async function render(){
  const v=$('#view');
  if(TAB==='素材库'){ return await scLoad(); }
  if(TAB==='结果'){ v.innerHTML='<p style="color:#8b93a3">左边选条件 → 点「调度这一场」。<br>也可以直接 GET <code>/api/inject?'+q()+'</code></p>'; return; }
  if(TAB==='骨架库'){
    const D=await (await fetch('/api/skills')).json();
    v.innerHTML = D.骨架.map(s=>`<div class="card"><h3>${s.name} <span class="port">${s.id} · ${s.level}类 · 档${s.intensity}</span></h3>
      <p>${s.one_line}</p><ol>${s.beats.map(b=>`<li>${esc(b)}</li>`).join('')}</ol>
      <p class="k">写坏的样子：${esc(s.negative)}</p></div>`).join('');
    return;
  }
  if(TAB==='红线'){
    const D=await (await fetch('/api/redlines')).json();
    v.innerHTML = D.map(r=>`<div class="card"><h3>${r.名}</h3><p>阈值：<span class="k">${esc(r.阈值)}</span></p>
      <p>为什么坏：${esc(r.为什么坏)}</p><p class="good">正向替代：${esc(r.正向替代)}</p></div>`).join('');
    return;
  }
  if(TAB==='门槛'){
    const D=await (await fetch('/api/gate')).json();
    v.innerHTML=`<div class="card"><h3>关系递进</h3><table style="width:100%;font-size:13px">
      <tr><th align=left>阶段</th><th align=left>允许档</th><th align=left>手段</th><th align=left>禁止</th></tr>
      ${D.关系递进.map(x=>`<tr><td>${x.阶段}</td><td>${x.允许}</td><td>${x.手段.join('、')}</td><td>${x.禁止.join('、')}</td></tr>`).join('')}
      </table></div>
      <div class="card"><h3>升档三条件（缺一即退回边缘）</h3><ol>${D.升级三条件.条件.map(c=>`<li><b>${c.名}</b>：${c.要求}</li>`).join('')}</ol></div>
      <div class="card"><h3>篇幅</h3>${Object.entries(D.篇幅分配.单场).map(([k,x])=>`<p>档 ${k}：${x} 字</p>`).join('')}
      <p class="k">${D.篇幅分配.密度节奏}</p></div>`;
    return;
  }
  if(TAB==='关系'){
    const D=await (await fetch('/api/relations')).json();
    v.innerHTML = D.map(r=>`<div class="card"><h3>${r.name}</h3>
      <p>禁忌线：<span class="k">${r.禁忌线.join('；')}</span></p><p>底色：${r.心理底色}</p>
      <p class="port">常用骨架：${r.常用骨架.join('、')}</p></div>`).join('');
    return;
  }
  if(TAB==='描写引擎'){
    const D=await (await fetch('/api/engine')).json();
    v.innerHTML = D.map(d=>`<div class="card"><h3>${d.名}</h3><p>${esc(d.用法||'')}</p>
      ${d.词?`<p class="port">${d.词.join(' / ')}</p>`:''}${d.阶?`<p class="port">${d.阶.join(' → ')}</p>`:''}</div>`).join('');
    return;
  }
  if(TAB==='自检'){
    v.innerHTML=`<p style="color:#8b93a3">粘贴正文，按九条红线数一遍。</p>
      <textarea id="ta" placeholder="把写好的段落粘进来……"></textarea>
      <button onclick="doCheck()">体检</button><div id="ck"></div>`;
    return;
  }
  if(TAB==='基线'){
    const D=await (await fetch('/api/baseline')).json();
    v.innerHTML = `<div class="card"><h3>世界羞耻基线</h3><p>${esc(D['为何必须有']||'')}</p></div>` +
      D.基线.map(b=>`<div class="card"><h3>${b.id} · ${b.name}</h3>
      <p>${esc(b.定义)}</p>
      <p class="k">档位偏移 ${b.档位偏移}</p>
      <p>${(b.写作后果||[]).map(esc).join('；')}</p>
      <p class="port">动作映射：${Object.entries(b.动作映射||{}).map(([k,x])=>k+'→'+x).join(' ｜ ')}</p></div>`).join('');
    return;
  }
  if(TAB==='AI味'){
    const D=await (await fetch('/api/aiflavor')).json();
    v.innerHTML = `<div class="card"><h3>AI 味不是「给了规范」造成的</h3><p>${esc(D['核心结论']||'')}</p>
      <p class="k">${(D['注入纪律']||[]).map(esc).join(' ')}</p></div>` +
      D.红线.map(r=>`<div class="card"><h3>${r.名}</h3><p class="k">${esc(r.阈值)}</p>
      <p>${esc(r['正向替代']||'')}</p></div>`).join('');
    return;
  }
  if(TAB==='氛围镜'){
    const A=await (await fetch('/api/ambient_kinds')).json();
    const I=await (await fetch('/api/insert_points')).json();
    const q=A['量化约束']||{};
    v.innerHTML = `<div class="card"><h3>氛围镜 · 独立于床戏的一等公民</h3>
      <p>${esc(A['说明']||'')}</p>
      <p class="k">单镜 ${(q['单镜字数']||{}).下限||80}-${(q['单镜字数']||{}).上限||300} 字 ｜ 每 ${(q['密度']||{}).基准字数||2000} 字正戏 1-${(q['密度']||{}).上限镜数||2} 镜 ｜ 不许连续两镜 ｜ 不承担推进 ｜ 不解释</p></div>` +
      A.分类.map(c=>`<div class="card"><h3>${c.名} <span class="port">${c.id}</span></h3>
        <p>抓什么：${esc(c['抓什么'])}</p>
        <ol>${c['镜头语法'].map(x=>`<li>${esc(x)}</li>`).join('')}</ol>
        <p>${esc(c['正例'])}</p>
        <p class="k">写坏的样子：${esc(c['反例'])}</p>
        <p class="port">禁忌：${c['禁忌'].map(esc).join(' ｜ ')}</p></div>`).join('') +
      `<div class="card"><h3>插入点（${I['位置'].length} 个）</h3>` +
      I['位置'].map(p=>`<p><b>${p.名}</b>：${esc(p['在哪里'])}<br>
        <span class="port">建议：${p['该插什么类型'].join(' / ')} ｜ 插错：${esc(p['插错会怎样'])}</span></p>`).join('') +
      `</div>`;
    return;
  }
  if(TAB==='原则'){
    const t=await (await fetch('/api/principles')).text();
    v.innerHTML=`<pre>${esc(t)}</pre>`; return;
  }
  if(TAB==='状态'){
    v.innerHTML=`<pre>${esc(JSON.stringify(S,null,2))}</pre>`; return;
  }
}
async function doCheck(){
  const text=$('#ta').value;
  const r=await (await fetch('/api/check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text})})).json();
  $('#ck').innerHTML=`<div class="card"><h3 class="${r.通过?'good':'hit'}">${r.通过?'九条全过':'🔴 '+r.红线数+' 条未过'}</h3>
    <p class="port">汉字 ${r.指标.汉字} · 行 ${r.指标.非空行} · 段 ${r.指标.段落数} · 段均 ${r.指标.段均字} 字 · 对白占行 ${r.指标.对白占行}</p>
    ${r.明细.map(d=>`<p class="${d.通过?'good':'hit'}">${d.通过?'✅':'🔴'} ${d.名}：${esc(d.实测)}（阈值 ${esc(d.阈值)}）${d.通过?'':`<br><span style="color:#8b93a3">→ ${esc(d.修法)}</span>`}</p>`).join('')}</div>`;
}
function esc(s){return String(s).replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))}
boot();
</script></body></html>
"""


# ══════════════════════════════════════════════════════════════════════
# v14 · 新页面：web/index.html（按 mtime 热读，改完刷新即生效）
#   · 页面与本文件解耦：UI 迭代不再需要改这段 Python
#   · 读不到就回退上面的内置 PAGE（单文件仍可独立跑）
# ══════════════════════════════════════════════════════════════════════
WEB_PAGE = os.path.join(ROOT, "web", "index.html")
_PAGE_CACHE = {"mtime": None, "html": None}


def page_html():
    try:
        mt = os.path.getmtime(WEB_PAGE)
        if _PAGE_CACHE["html"] is None or _PAGE_CACHE["mtime"] != mt:
            with open(WEB_PAGE, encoding="utf-8") as f:
                _PAGE_CACHE["html"] = f.read()
            _PAGE_CACHE["mtime"] = mt
        return _PAGE_CACHE["html"]
    except Exception:
        return PAGE


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        b = body if isinstance(body, bytes) else str(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(b)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False, indent=2))

    def do_GET(self):
        u = urlparse(self.path)
        p, qs = u.path, parse_qs(u.query)
        host = (self.headers.get("Host") or "").strip()
        try:
            # Scene Socket V1：独立路由前缀，未命中交回原逻辑
            if p.startswith("/api/socket/"):
                _ss, _ctx = _scene_socket()
                _r = _ss.handle_get(p, qs, self.headers, _ctx)
                if _r is not None:
                    return self._json(_r[1], _r[0])
            if p in ("/", "/index.html"):
                return self._send(200, page_html(), "text/html; charset=utf-8")
            # 外部 AI 的纯文本入口（抓取器不执行 JS，靠这一份）
            if p in ("/llms.txt", "/llms-full.txt"):
                return self._send(200, llms_txt(host), "text/plain; charset=utf-8")
            if p == "/robots.txt":
                return self._send(200, ROBOTS, "text/plain; charset=utf-8")
            if p == "/api/state":
                return self._json(_state(host))
            if p == "/api/principles":
                fp = os.path.join(ROOT, "原则.md")
                return self._send(200, open(fp, encoding="utf-8").read(), "text/plain; charset=utf-8")
            if p == "/api/skills":
                D = load_all()
                return self._json({"骨架": D["骨架"]["骨架"], "场景": D["场景"]["类别"], "关系": D["关系"]["关系"]})
            if p == "/api/redlines":
                return self._json(load_all()["红线"]["红线"])
            if p == "/api/gate":
                return self._json(load_all()["门槛"])
            if p == "/api/relations":
                return self._json(load_all()["关系"]["关系"])
            if p == "/api/engine":
                return self._json(load_all()["引擎"]["维度"])
            if p == "/api/baseline":
                return self._json(json.load(open(os.path.join(DATA, "世界基线.json"), encoding="utf-8")))
            if p == "/api/factors":
                return self._json(json.load(open(os.path.join(DATA, "因素.json"), encoding="utf-8")))
            if p == "/api/factors_map":
                # v7：影响因素总表 —— 到底几只手、分几层、每层什么时候出手
                fp = os.path.join(DATA, "影响因素总表.json")
                if not os.path.exists(fp):
                    return self._json({"error": "影响因素总表.json 不存在，先跑 _建_影响因素总表.py"})
                return self._json(json.load(open(fp, encoding="utf-8")))
            if p == "/api/era":
                # v10：年代常识表 —— 每个年代「什么不可能发生」，那才是新戏的来源
                fac = json.load(open(os.path.join(DATA, "因素.json"), encoding="utf-8"))
                era = next((a for a in fac.get("轴", []) if a.get("id") == "era"), None)
                if not era:
                    return self._json({"error": "因素.json 里没有 era 轴"})
                out = {"说明": era.get("说明", ""), "核心问句": era.get("核心问句", ""), "档": []}
                for v in era.get("取值", []):
                    out["档"].append({
                        "id": v.get("id"), "名": v.get("名"),
                        "一句话": v.get("一句话", ""),
                        "不可能": v.get("不可能", []),
                        "自带的戏": v.get("自带的戏", ""),
                        "篇幅系数": v.get("篇幅系数"),
                        "适配骨架": v.get("适配骨架", []),
                    })
                return self._json(out)
            if p == "/api/aiflavor":
                return self._json(json.load(open(os.path.join(DATA, "AI味.json"), encoding="utf-8")))
            if p == "/api/events":
                return self._json(json.load(open(os.path.join(DATA, "意外事件.json"), encoding="utf-8")))
            if p == "/api/simulate":
                # v4：推演器 —— 选一个意外 → 改轴 → 重算骨架 → 展开因果链
                import importlib.util
                sp = os.path.join(ROOT, "调度器", "推演.py")
                spec = importlib.util.spec_from_file_location("_tuiyan", sp)
                m = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(m)
                ctx = {
                    # 2026-10-29 修复：默认值此前与 _select 不一致（crowd=pair / exp=private
                    # 都不是合法取值），且漏了 pain 与 era 两根轴 —— 推演重算会丢条件。
                    "type": qs.get("type", ["full"])[0],
                    "rel": qs.get("rel", ["couple"])[0],
                    "stage": qs.get("stage", ["已确立"])[0],
                    "where": qs.get("where", ["私密"])[0],
                    "temp": int(qs.get("temp", ["2"])[0]),
                    "goal": qs.get("goal", ["给满足"])[0],
                    "level": int(qs.get("level", ["2"])[0]),
                    "baseline": qs.get("baseline", ["W1"])[0],
                    "witness": qs.get("witness", ["none"])[0],
                    "time": qs.get("time", ["normal"])[0],
                    "crowd": qs.get("crowd", ["solo"])[0],
                    "exp": qs.get("exp", ["closed"])[0],
                    "dark": qs.get("dark", ["normal"])[0],
                    "pain": qs.get("pain", ["none"])[0],
                    "partner": qs.get("partner", ["none"])[0],
                    "era": qs.get("era", ["modern"])[0],
                }
                ev = qs.get("event", [None])[0]
                r = m.推演(ctx, event_id=ev)
                if qs.get("text", ["0"])[0] == "1":
                    return self._send(200, m.render(r), "text/plain; charset=utf-8")
                return self._json(r)
            if p == "/api/fans":
                return self._json(json.load(open(os.path.join(DATA, "范文登记.json"), encoding="utf-8")))
            # ── v8：氛围镜三件套 ────────────────────────────────────────
            if p == "/api/ambient_kinds":
                return self._json(load_ambient())
            if p == "/api/insert_points":
                return self._json(load_insert())
            if p == "/api/ambient":
                r = _ambient(qs)
                if qs.get("text", ["0"])[0] == "1":
                    return self._send(200, render_ambient(r), "text/plain; charset=utf-8")
                return self._json(r)
            if p == "/api/history":
                return self._json(load_hist())
            if p == "/api/select":
                try:
                    return self._json(_select(qs))
                except ValueError as e:
                    return self._json({
                        "ok": False, "error": str(e),
                        "本库上限": "只做成年人。肉体强度最高 marked（打乳钉/纹身/拍击/持续痛感）；"
                                    "肢体残疾、器官损伤、永久毁伤不在范围内，请降档。"}, 400)
            if p == "/api/inject":
                # v8：type=ambient* 走氛围镜渲染器（它没有正戏的强度/关系字段，不能进注入器）
                if (qs.get("type", ["full"])[0] or "").startswith("ambient"):
                    return self._send(200, render_ambient(_ambient(qs)), "text/plain; charset=utf-8")
                r = _select(qs)
                compact = qs.get("compact", ["0"])[0] == "1"
                # v12：素材参考 —— sucai=0 关掉，sucai_book=书名 指定，sucai_n=条数
                sn = 0 if qs.get("sucai", ["1"])[0] == "0" else int(qs.get("sucai_n", ["3"])[0] or 3)
                sb = qs.get("sucai_book", [""])[0] or None
                return self._send(200, build_inject(r, compact=compact, sucai_book=sb, sucai_n=sn),
                                  "text/plain; charset=utf-8")
            if p == "/api/health":
                return self._json(_health(host))
            if p == "/api/free-ports":
                return self._json({"本服务": PORT})
            # ── v11：素材库（直连拆书产出，拆完刷新即用）─────────────
            if p == "/api/sucai_books":
                return self._json({"素材源目录": SUCAI_ROOT,
                                   "目录存在": os.path.isdir(SUCAI_ROOT),
                                   "书": sucai_books()})
            if p == "/api/sucai_stats":
                return self._json(sucai_stats((qs.get("书") or [""])[0].strip()))
            if p == "/api/sucai":
                return self._json(sucai_query(qs))
            return self._send(404, "404", "text/plain; charset=utf-8")
        except Exception as e:
            import traceback
            return self._json({"ok": False, "error": str(e), "trace": traceback.format_exc()[-1500:]}, 500)

    def do_POST(self):
        u = urlparse(self.path)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n).decode("utf-8") if n else "{}"
            body = json.loads(raw or "{}")
            # Scene Socket V1：独立路由前缀，未命中交回原逻辑
            if u.path.startswith("/api/socket/"):
                _ss, _ctx = _scene_socket()
                _r = _ss.handle_post(u.path, body, self.headers, _ctx)
                if _r is not None:
                    return self._json(_r[1], _r[0])
            if u.path == "/api/derive":
                r = _derive(body)
                return self._json(r, 200 if r.get("ok") else 400)
            if u.path == "/api/check":
                text = body.get("text", "")
                if not text.strip():
                    return self._json({"ok": False, "error": "text 为空"}, 400)
                return self._json(check_text(text))
            # v8：氛围镜校验 —— 单镜字数 / 密度 / 不连续 / 同类连用 / 不推进 / 不解释
            if u.path == "/api/ambient_check":
                text = body.get("text", "")
                if not text.strip():
                    return self._json({"ok": False, "error": "text 为空"}, 400)
                zw = body.get("正戏字数") or body.get("main_words")
                js = body.get("镜数")
                r = check_ambient(text, 正戏字数=(int(zw) if zw else None),
                                 镜数=(int(js) if js is not None else None))
                if body.get("text_out"):
                    return self._send(200, render_ambient_check(r), "text/plain; charset=utf-8")
                return self._json(r)
            return self._send(404, "404", "text/plain; charset=utf-8")
        except Exception as e:
            return self._json({"ok": False, "error": str(e)}, 500)


def main():
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(f"场景推理器已启动 → http://127.0.0.1:{PORT}/")
    print(f"状态接口 → http://127.0.0.1:{PORT}/api/state")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
