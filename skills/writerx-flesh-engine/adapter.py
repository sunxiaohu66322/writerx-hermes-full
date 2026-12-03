#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""加料引擎 · WriterX 适配层（不含项目库、不含网页界面）

原有 engine（pipeline / checker / shotplan / ai / 文风层）原样搬运不改一行算法，
本文件只做三件事：
  1. 把「模板」从文件读成它需要的 pr 配置（不查它的项目库）
  2. 把场景推演换成内化的本地引擎（sched.py 已改，不打 9136 端口）
  3. 把文风层从数据库绑定改成按文件加载

命令：
  python adapter.py selftest                          自检：模板/类别/提示词长度（不调模型）
  python adapter.py prompts <正文文件> [--template X]  生成识别与改写提示词并打印（不调模型）
  python adapter.py check <正文文件>                   九条红线 + 语义硬校验
  python adapter.py identify <正文文件> [--template X] --go   真调模型做落点识别
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.join(HERE, "backend")
DATA = os.path.join(HERE, "data")
TPL_DIR = os.path.join(DATA, "templates")
STYLES = os.path.join(DATA, "styles")
sys.path.insert(0, BACKEND)

for d in ("workspace",):
    os.makedirs(os.path.join(DATA, d), exist_ok=True)

import ai          # noqa: E402
import checker     # noqa: E402
import pipeline    # noqa: E402
import sched       # noqa: E402
import style_assembler  # noqa: E402

DEFAULT_MODEL = {
    "base_url": os.environ.get("FLESH_BASE_URL", "http://127.0.0.1:8326/v1"),
    "model": os.environ.get("FLESH_MODEL", "trae/deepseek-v4.1-flash"),
    "api_key": os.environ.get("DSH_API_KEY", ""),
    "temperature": 0.9,
    "max_tokens": 12000,
    "timeout": 900,
}

CRED = os.path.join(os.path.expanduser("~"), "AppData", "Roaming",
                    "WriterX Hermes", "dsh-home", ".credentials.yaml")


def _api_key():
    if DEFAULT_MODEL["api_key"]:
        return DEFAULT_MODEL["api_key"]
    try:
        with open(CRED, "r", encoding="utf-8") as f:
            for line in f:
                m = re.match(r"\s*DSH_API_KEY\s*:\s*(.+)", line)
                if m:
                    return m.group(1).strip().strip('"').strip("'")
    except Exception:
        pass
    return ""


# ── 模板 → pr ─────────────────────────────────────────────────────────
def list_templates():
    out = []
    for fn in sorted(os.listdir(TPL_DIR)):
        if fn.endswith(".json") and not fn.startswith("."):
            out.append(fn[:-5])
    return out


def load_template(name=None):
    """按名字取模板文件；不指定则取最近修改的一个。"""
    if name:
        p = os.path.join(TPL_DIR, name + ("" if name.endswith(".json") else ".json"))
        if not os.path.exists(p):
            raise FileNotFoundError("模板不存在：%s" % name)
    else:
        files = [os.path.join(TPL_DIR, f) for f in os.listdir(TPL_DIR) if f.endswith(".json")]
        if not files:
            raise FileNotFoundError("模板目录为空：%s" % TPL_DIR)
        p = max(files, key=os.path.getmtime)
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f), os.path.basename(p)[:-5]


def build_pr(tpl=None, name=None):
    """复刻原 prompts_of 的拼装逻辑，但数据源是模板文件而不是项目库。"""
    if tpl is None:
        tpl, _ = load_template(name)

    out = {
        "summary": tpl.get("summary") or ai.DEFAULT_SUMMARY_PROMPT,
        "identify": ai.DEFAULT_IDENTIFY_PROMPT,
        "rewrite": ai.DEFAULT_REWRITE_PROMPT,
        "breakthrough": "",
        "generalRequirements": "",
        "categoryPrompts": {},
        "categories": None,
    }

    # identify：{"categories":[...]} 或 {"prompt": "..."}
    idf = tpl.get("identify")
    if isinstance(idf, dict):
        out["categories"] = idf.get("categories")
        if idf.get("prompt") or idf.get("template"):
            out["identify"] = idf.get("prompt") or idf.get("template")
    elif isinstance(idf, str) and idf.lstrip().startswith("{"):
        try:
            j = json.loads(idf)
            out["categories"] = j.get("categories")
            if j.get("prompt") or j.get("template"):
                out["identify"] = j.get("prompt") or j.get("template")
        except Exception:
            pass

    # rewrite：{"commonPrompt": ..., "categoryPrompts": {...}}
    rw = tpl.get("rewrite")
    if isinstance(rw, dict):
        inner = rw.get("commonPrompt")
        if isinstance(inner, str):
            out["generalRequirements"] = inner
        if rw.get("categoryPrompts"):
            out["categoryPrompts"] = rw["categoryPrompts"]
        if rw.get("categories"):
            out["categories"] = out["categories"] or rw["categories"]
    elif isinstance(rw, str) and rw.lstrip().startswith("{"):
        try:
            j = json.loads(rw)
            if j.get("commonPrompt"):
                out["generalRequirements"] = j["commonPrompt"]
            if j.get("categoryPrompts"):
                out["categoryPrompts"] = j["categoryPrompts"]
        except Exception:
            pass

    # 破甲：复用原逻辑（按阶段裁剪 + 文件兜底）
    try:
        out["breakthrough"] = pipeline._compose_breakthrough(tpl.get("breakthrough"))
    except Exception:
        out["breakthrough"] = tpl.get("breakthrough") or ai.BREAKTHROUGH_PREFIX
    if not isinstance(out["breakthrough"], str):
        out["breakthrough"] = ai.BREAKTHROUGH_PREFIX
    return out


# ── 文风层：从文件装，不查项目库 ────────────────────────────────────────
_STYLE_CACHE = {}


def style_block(prescription=None):
    """文风核心（全部串联）+ 指定处方。返回可直接追加的提示词块。"""
    key = prescription or ""
    if key in _STYLE_CACHE:
        return _STYLE_CACHE[key]
    core_dir = os.path.join(STYLES, "core")
    parts = []
    if os.path.isdir(core_dir):
        for fn in sorted(os.listdir(core_dir)):
            if fn.endswith(".md"):
                with open(os.path.join(core_dir, fn), "r", encoding="utf-8") as f:
                    parts.append(f.read().strip())
    rx = ""
    if prescription:
        p = os.path.join(STYLES, "prescriptions", prescription + ".md")
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                rx = f.read().strip()
    if not parts and not rx:
        _STYLE_CACHE[key] = ""
        return ""
    bits = ["\n\n---\n【文风层 · 只改写法，不改剧情与事实】"]
    if parts:
        bits.append("【文风核心】\n" + "\n\n".join(parts))
    if rx:
        bits.append("【本书文风处方：%s】\n%s" % (prescription, rx))
    bits.append("以上只约束句法、节奏、用词与感官落点；事件、人物、结局以正文与施工图为准。")
    blk = "\n\n".join(bits)
    _STYLE_CACHE[key] = blk
    return blk


_ORIG_BUILD = style_assembler.build


def _patched_build(pid, title_hint="", rx_id=None):
    """把原来的「按项目查库」换成「按名字读文件」。"""
    blk = style_block(rx_id)
    return {"block": blk, "core": [], "prescription": rx_id or "", "source": "file"}


style_assembler.build = _patched_build


# ── 组装 ──────────────────────────────────────────────────────────────
def ch_of(title="", summary=""):
    return {"title": title or "", "summary": summary or ""}


def identify_prompt(content, template=None, title="", summary=""):
    pr = build_pr(name=template)
    return pipeline.compose_identify(pr, ch_of(title, summary), content)


def rewrite_prompt(content, spec, template=None, title="", summary="",
                   target_words=None, with_blueprint=True):
    pr = build_pr(name=template)
    level = pipeline.grade_of(spec)
    tw = target_words or pipeline.want_words(spec, level)
    bp = None
    if with_blueprint:
        try:
            params = sched.infer_axes(spec, summary, content[:600])
            bp = sched.blueprint(params)
        except Exception:
            bp = None
    return pipeline.compose_rewrite(pr, ch_of(title, summary), content, spec, tw, blueprint=bp), tw, bp


def check_text(txt):
    r = {}
    try:
        r["redline"] = pipeline.check_text(txt) if hasattr(pipeline, "check_text") else None
    except Exception as e:
        r["redline"] = {"error": str(e)}
    try:
        r["semantic"] = checker.check(txt)
    except Exception as e:
        r["semantic"] = {"error": str(e)}
    return r


# ── CLI ───────────────────────────────────────────────────────────────
def _read(p):
    with open(p, "r", encoding="utf-8") as f:
        return f.read()


def cmd_selftest(a):
    print("模板目录：%s" % TPL_DIR)
    names = list_templates()
    print("模板数：%d" % len(names))
    for n in names[:30]:
        try:
            pr = build_pr(name=n)
            nc = len(pr["categories"] or []) if isinstance(pr["categories"], list) else 0
            print("  %-34s 类别 %2d ｜ 通用要求 %5d 字 ｜ 每类要求 %2d ｜ 破甲 %4d 字"
                  % (n, nc, len(pr["generalRequirements"] or ""),
                     len(pr["categoryPrompts"] or {}), len(pr["breakthrough"] or "")))
        except Exception as e:
            print("  %-34s 读取失败：%s" % (n, e))
    blk = style_block()
    print()
    print("文风核心块：%d 字" % len(blk))
    print("本地推演引擎：%s" % ("可用" if sched.alive() else "不可用（%s）" % sched.last_error()))
    return 0


def cmd_prompts(a):
    content = _read(a.file)
    ip = identify_prompt(content, a.template, a.title, a.summary)
    print("=== 识别提示词（%d 字）===" % len(ip))
    print(ip[:3000])
    print("\n...\n")
    spec = {
        "categoryId": "cat_demo", "categoryName": a.category or "亲密场景",
        "expandDescription": a.expand or "触觉（他的手停在她后颈）｜3｜扩到 2600 字｜不新增人物、不改变结局｜收在她没躲开那一下。当下状态：家居服，两人刚谈完钱的事。",
    }
    rp, tw, bp = rewrite_prompt(content, spec, a.template, a.title, a.summary)
    print("=== 改写提示词（%d 字，目标 %d 字）===" % (len(rp), tw))
    print("施工图：%s" % ("已注入 %d 字" % len(bp) if bp else "未注入"))
    print(rp[:4000])
    return 0


def cmd_check(a):
    txt = _read(a.file)
    print(json.dumps(check_text(txt), ensure_ascii=False, indent=2)[:4000])
    return 0


def cmd_identify(a):
    content = _read(a.file)
    ip = identify_prompt(content, a.template, a.title, a.summary)
    if not a.go:
        print("[未加 --go] 只生成提示词，不调模型。长度 %d 字" % len(ip))
        return 0
    cfg = dict(DEFAULT_MODEL)
    cfg["api_key"] = _api_key()
    msgs = [{"role": "user", "content": ip}]
    txt = ai.chat(cfg, msgs)
    print(txt)
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")

    s = sub.add_parser("selftest")
    s.set_defaults(fn=cmd_selftest)

    for nm, fn in (("prompts", cmd_prompts), ("identify", cmd_identify), ("check", cmd_check)):
        s = sub.add_parser(nm)
        s.add_argument("file")
        s.set_defaults(fn=fn)
        if nm != "check":
            s.add_argument("--template", default=None)
            s.add_argument("--title", default="")
            s.add_argument("--summary", default="")
        if nm == "prompts":
            s.add_argument("--category", default=None)
            s.add_argument("--expand", default=None)
        if nm == "identify":
            s.add_argument("--go", action="store_true")

    a = ap.parse_args()
    if not getattr(a, "fn", None):
        print(__doc__)
        return 2
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
