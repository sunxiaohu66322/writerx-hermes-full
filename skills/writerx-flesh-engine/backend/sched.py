# -*- coding: utf-8 -*-
"""场景推演桥 · WriterX 本地版

原版：GET http://127.0.0.1:9136/api/inject —— 依赖外部端口服务。
本版：直接调用内化的场景推演引擎（writerx-scene-engine），不依赖任何端口。

同时修正原版两处键名错误：
  原版发 exposure / partner_stance，而引擎只认 exp / partner，
  于是「公开程度」「伴侣立场」两根轴被静默丢弃（实测 24/24 全落默认值）。
  这里统一改成引擎真实键名。

对外接口与原版完全一致：alive / plan / blueprint / blueprint_seed / skel_name / infer_axes
调用方（pipeline.py）一行都不用改。
"""
import importlib.util
import os
import re
import threading

import sched_rules as _R  # noqa: F401  原版的类型/关系/场所映射表，原样复用

ENGINE_PY = os.environ.get(
    "SCENE_ENGINE_PY",
    r"I:\DSHHome\skills\writerx-scene-engine\服务\服务.py")

# 16 项条件字段的真实键名
AXIS_KEYS = ("type", "rel", "stage", "where", "temp", "goal", "level",
             "baseline", "witness", "time", "crowd", "exp", "dark",
             "pain", "partner", "era")

_ENGINE = None
_ENGINE_ERR = None
_cache = {}
_clock = threading.Lock()
_lk = threading.Lock()

_GOALS = ("给满足", "留悬念", "推进关系", "埋伏笔")


def engine():
    """惰性加载本地推演引擎。异常记住，让 alive() 诚实返回 False。"""
    global _ENGINE, _ENGINE_ERR
    if _ENGINE is not None:
        return _ENGINE
    with _lk:
        if _ENGINE is not None:
            return _ENGINE
        try:
            spec = importlib.util.spec_from_file_location("scene_engine_core", ENGINE_PY)
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            _ENGINE = m
            _ENGINE_ERR = None
        except Exception as e:
            _ENGINE_ERR = "%s: %s" % (type(e).__name__, e)
            raise
    return _ENGINE


def alive(timeout=0.8):
    try:
        engine()
        return True
    except Exception:
        return False


def last_error():
    return _ENGINE_ERR


# ── 键名归一：原版写错的两个轴 ─────────────────────────────────────────
_KEY_FIX = {"exposure": "exp", "partner_stance": "partner"}


def fix_keys(p):
    out = dict(p or {})
    for bad, good in _KEY_FIX.items():
        if bad in out:
            v = out.pop(bad)
            out.setdefault(good, v)
    return out


def infer_axes(marker, summary="", content_head=""):
    """沿用原版关键词推断，但把两个错误键名纠正过来。"""
    return fix_keys(_R.infer_axes(marker, summary, content_head))


# ── 施工图 ────────────────────────────────────────────────────────────
def blueprint(p):
    """→ 施工图纯文本；引擎不可用或结果可疑时返回 None（调用方须容 None）。

    sucai_book：指定本书专属素材库。不指定时引擎会自动挑「原文最多」的那一本，
    实测会把别的小说原文（李万成、凌白冰）带进施工图 —— 这是素材串书的根因。
    指定后找不到专属库，引擎返回空、不注入任何原文，天然隔离。
    """
    import os
    p = fix_keys(p)
    sb = os.environ.get("SUCAI_BOOK") or p.get("_sucai_book") or None
    key = "&".join("%s=%s" % (k, p[k]) for k in AXIS_KEYS if k in p) + "|sucai=" + str(sb)
    with _clock:
        if key in _cache:
            return _cache[key]
    try:
        e = engine()
        qs = {k: [str(p[k])] for k in AXIS_KEYS if k in p}
        r = e._select(qs)
        if not isinstance(r, dict) or not r.get("ok", True):
            return None
        txt = e.build_inject(r, compact=False, sucai_book=sb, sucai_n=3)
        if len(txt) < 200 or "施工图" not in txt[:120]:
            return None
        with _clock:
            _cache[key] = txt
        return txt
    except Exception:
        return None


def plan(marker, summary="", content_head=""):
    """一步到位：marker → (参数, 施工图|None)。"""
    if not alive():
        return None, None
    p = infer_axes(marker, summary, content_head)
    return p, blueprint(p)


def skel_name(txt):
    """从施工图首行区抠出骨架名（『## 本场：三叠递进』）。"""
    if not txt:
        return ""
    m = re.search(r"##\s*本场：(\S+)", txt)
    return m.group(1) if m else ""


def blueprint_seed(params, idx, avoid_names=()):
    """同章第 2、3 个 marker 参数撞车时换一张骨架。

    不能复用原版实现 —— 它闭包的是原版 HTTP 的 blueprint，会绕过本地引擎。
    逻辑照抄，只换底层。
    """
    if idx <= 0 or not params:
        return params, blueprint(params)
    tried = set(avoid_names or ())
    base = dict(params)
    try:
        base_temp = int(base.get("temp", 2))
    except Exception:
        base_temp = 2
    for goal in _GOALS:
        for dt in (0, 1):
            p = dict(base)
            p["goal"] = goal
            p["temp"] = min(3, max(0, base_temp + dt))
            bp = blueprint(p)
            nm = skel_name(bp)
            if bp and nm and nm not in tried:
                return p, bp
    return base, blueprint(base)


def map_type(cid, cname):
    return _R.map_type(cid, cname)
