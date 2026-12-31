#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""场景连接器 · WriterX 内化版

来源：Link OS 的 `_场景连接.py`（第一版 LINK OS ⇄ 9136 联动）。
原版靠 HTTP 打 9136，本版直接调内化的场景推演引擎，不启端口、不改正文。

保留原版最值钱的三条机制
--------------------------
1. **三态严格分开**：配置里明确写的 → locked；从书里读出来的 → given（报出来但不锁）；
   读不出的 → unknown，**绝不猜**。原版注释写过教训：全文搜关键词会把
   「未来妹夫」误判成科幻时代，一旦进了 locked 就是拿假事实喂模型。
2. **只认声明式年代**：「时代：／年代：／背景设定：／世界观：」，其余不认。
3. **splice 只替换受管区块**，区块外一个字不动；没有区块才追加。

本版新增（任务书要求）
----------------------
· 16 轴全部使用推演引擎真实字段名，且逐键校验枚举值，非法直接报错
· 自动从书里读：年代、世界基线、人物关系（读不到就报 unknown，不静默默认）
· 施工图按 `scene_id` 关联 `slot_id`（插口位置），落进 scene_table 与机器可读结果
· 不写正文、不写引擎单例、不调用任何外部服务

用法
----
  python scene_link.py probe  --book <书目录> --ch 2     # 只报告探测到什么（只读）
  python scene_link.py link   --book <书目录> --ch 2 [--dry-run]
  python scene_link.py link   --book <书目录> --ch 2 --force  # 重抽施工图

场景配置：`story/focus/chNN.scenes.json`
{
  "chapter": 2,
  "scenes": [
    {
      "scene_id": "ch02-s01",
      "tag": "岳母上门·客厅",
      "facts": {"type": "tension", "rel": "mother_in_law", "level": 1, "where": "私密"},
      "note": "只挖口，不展开",
      "slot_id": "正文/第002章_岳母上门.md#荤场接口",
      "target_chars": 1760
    }
  ]
}
"""
import argparse
import datetime
import hashlib
import importlib.util
import io
import json
import os
import random
import re
import sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

ENGINE_PY = os.environ.get(
    "SCENE_ENGINE_PY",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 "writerx-scene-engine", "服务", "服务.py"))

BEGIN = "<!-- SCENE-DERIVE-BEGIN"
END = "<!-- SCENE-DERIVE-END -->"

# 16 项条件字段真实键名（顺序固定）
AXIS_KEYS = ("type", "rel", "stage", "where", "temp", "goal", "level",
             "baseline", "witness", "time", "crowd", "exp", "dark",
             "pain", "partner", "era")

# 关系词典：从人物库身份栏读出来的中文 → 引擎 rel 值
REL_HINTS = {
    "岳母": "mother_in_law", "丈母娘": "mother_in_law", "岳父": "father_in_law",
    "妻姐": "sister_in_law", "妻妹": "sister_in_law", "小姨子": "sister_in_law",
    "妻兄": "brother_in_law", "正妻": "couple", "妻子": "couple", "丈夫": "couple",
    "上司": "boss", "主管": "boss", "同事": "colleague",
}

ERA_HINTS = [
    ("现代都市", "modern"), ("当代都市", "modern"), ("都市", "modern"),
    ("现代", "modern"), ("当代", "modern"), ("古代", "ancient"),
    ("古风", "ancient"), ("民国", "republic"), ("架空", "fantasy"),
    ("末世", "apocalypse"), ("星际", "scifi"),
]
DECL_RE = re.compile(r"(?:时代|年代|背景设定|世界观)\s*[:：]\s*([^\n]{1,24})")


def book_of(p):
    p = os.path.abspath(p)
    return os.path.dirname(p) if os.path.basename(p).lower() == "story" else p


def story(b):
    return os.path.join(b, "story")


def focus_dir(b):
    return os.path.join(b, "story", "focus")


def read(p):
    return open(p, "r", encoding="utf-8").read() if os.path.exists(p) else ""


def sha(s):
    return hashlib.sha1(s.encode("utf-8")).hexdigest()[:16]


def engine():
    spec = importlib.util.spec_from_file_location("scene_engine_core", ENGINE_PY)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


# ── 从书里探测条件（只认明确来源，读不出就报 unknown）─────────────────
BOOK_YEAR_RE = re.compile(r"(?:19|20)\d{2}\s*年")
BOOK_YEAR_CTX = ("上海", "背景", "故事", "现实线", "发生在", "时间", "年代", "设定")


def era_from_year(brief, world):
    """声明式年代之外的**兜底**：只认『2006 年』这类明确年份，且必须带
    「上海／背景／发生在…」这类上下文。相对词（未来、后来、多年后）一律不认 ——
    原版教训就是把「未来妹夫」误判成科幻时代，进了 locked 等于拿假事实喂模型。
    兜底读出来的也只标 given，不锁定。
    """
    for name, txt in (("brief", brief), ("world", world)):
        for line in (txt or "").splitlines():
            if BOOK_YEAR_RE.search(line) and any(c in line for c in BOOK_YEAR_CTX):
                return "modern", "明确年份叙述（%s：%s）→ given，未锁定" % (name, line.strip()[:34])
    return None, ""


# 规则库内部的轴 id → 引擎对外字段名（规则库用 exposure/partner_stance，
# API 层叫 exp/partner；原版桥发的正是内部名，所以那两根轴一直被静默丢弃）
AXIS_ID_MAP = {
    "time_pressure": "time", "crowd": "crowd", "exposure": "exp",
    "darkness": "dark", "pain": "pain", "partner_stance": "partner", "era": "era",
}


def allowed_values(e):
    """从引擎规则库读出各轴真实允许值，而不是自己另编一份白名单。

    注意：FIELDS 里 16 轴只有 baseline 自带枚举，其余 15 轴引擎不做值校验 ——
    所以必须直接读规则库，否则非法值会被静默收下（实测 where='客厅' 就这么漏了）。
    """
    data_dir = os.path.join(os.path.dirname(os.path.dirname(ENGINE_PY)), "数据")
    out = {}

    def ids_of(blob, key):
        v = blob.get(key) if isinstance(blob, dict) else None
        if isinstance(v, list):
            return [str(x.get("id")) for x in v if isinstance(x, dict) and x.get("id")]
        if isinstance(v, dict):
            return [str(x) for x in v.keys()]
        return []

    p = os.path.join(data_dir, "场景类型.json")
    if os.path.exists(p):
        vals = ids_of(json.load(open(p, encoding="utf-8")), "类别")
        if vals:
            out["type"] = vals

    p = os.path.join(data_dir, "关系.json")
    if os.path.exists(p):
        vals = ids_of(json.load(open(p, encoding="utf-8")), "关系")
        if vals:
            out["rel"] = vals

    p = os.path.join(data_dir, "因素.json")
    if os.path.exists(p):
        blob = json.load(open(p, encoding="utf-8"))
        for item in (blob.get("轴") or []):
            if not isinstance(item, dict):
                continue
            key = AXIS_ID_MAP.get(str(item.get("id")))
            vals = [str(x.get("id")) for x in (item.get("取值") or [])
                    if isinstance(x, dict) and x.get("id")]
            if key and vals:
                out[key] = vals

    # FIELDS 自带的枚举最权威，覆盖同名项
    for k, (_key, _dflt, allowed) in e.FIELDS.items():
        if allowed:
            out[k] = [str(x) for x in allowed]
    return out


def probe_book(book):
    out = {"era": None, "era_from": "", "baseline": None, "baseline_from": "",
           "rels": [], "rel_from": "", "declarations": []}

    docs = {
        "book_rules": read(os.path.join(story(book), "book_rules.md")),
        "world": read(os.path.join(story(book), "outline", "world.md")),
        "intent": read(os.path.join(story(book), "author_intent.md")),
        "brief": read(os.path.join(story(book), "brief.md")),
    }
    blob = "\n".join(docs.values())

    # 年代：只认声明式写法
    for m in DECL_RE.finditer(blob):
        seg = m.group(1)
        out["declarations"].append(m.group(0).strip()[:40])
        for kw, val in ERA_HINTS:
            if kw in seg and not out["era"]:
                out["era"] = val
                out["era_from"] = "声明式「%s」" % kw
    if not out["era"]:
        # 声明式读不到 → 只认「2006 年上海」这类明确年份叙述，且只标 given
        yr, why = era_from_year(docs["brief"], docs["world"])
        if yr:
            out["era"], out["era_from"] = yr, why
        else:
            out["era_from"] = "未找到声明式年代，也没有明确年份叙述（不猜，进 unknown）"

    # 世界基线：W0-W3，且要与中文标签同时出现才算数
    hints = {"0": "无羞耻", "1": "普通", "2": "高羞耻", "3": "极端"}
    rules = docs["book_rules"] + "\n" + docs["world"]
    for k, label in hints.items():
        if ("W" + k) in rules and label in rules:
            out["baseline"] = "W" + k
            out["baseline_from"] = "book_rules/world 里 W%s「%s」" % (k, label)
            break
    if not out["baseline"]:
        out["baseline_from"] = "未找到 W0–W3 声明（不猜，进 unknown）"

    # 人物关系：只从人物库的身份栏读
    roles = read(os.path.join(book, "设定", "人物库.md"))
    if roles:
        for kw, val in REL_HINTS.items():
            if kw in roles and val not in [r[1] for r in out["rels"]]:
                out["rels"].append((kw, val))
        out["rel_from"] = "设定/人物库.md 身份栏"
    else:
        out["rel_from"] = "未找到 设定/人物库.md"
    return out


# ── 装配一场的请求 ────────────────────────────────────────────────────
def build_payload(book_id, book, chapter, idx, scene, pb, e, force, allowed_map):
    FIELDS = e.FIELDS
    facts = dict(scene.get("facts") or {})
    locked, given, unknown, notes = [], [], [], []

    # ① 配置明确写的 → locked，并逐键校验真实字段名、真实允许值
    for k, v in facts.items():
        if k not in FIELDS:
            raise ValueError("字段名不是引擎真实键：%r（16 轴见 SKILL.md）" % k)
        allowed = allowed_map.get(k) or FIELDS[k][2]
        if k in ("temp", "level"):
            try:
                iv = int(v)
            except Exception:
                raise ValueError("%s 必须是 0-4 整数，收到 %r" % (k, v))
            if not 0 <= iv <= 4:
                raise ValueError("%s 超出 0-4：%r" % (k, v))
            facts[k] = iv
        elif allowed and str(v) not in [str(x) for x in allowed]:
            raise ValueError("%s 只接受 %s，收到 %r" % (k, list(allowed), v))
        locked.append(k)
        notes.append("%s=%r：场景配置明确给出 → locked" % (k, v))

    # ② 从书里读出来的 → given（报出来，不锁定）
    if pb["era"] and "era" not in facts:
        facts["era"] = pb["era"]
        given.append("era")
        notes.append("era=%s：%s → given（未锁定）" % (pb["era"], pb["era_from"]))
    if pb["baseline"] and "baseline" not in facts:
        facts["baseline"] = pb["baseline"]
        given.append("baseline")
        notes.append("baseline=%s：%s → given（未锁定）" % (pb["baseline"], pb["baseline_from"]))

    # ③ 其余一律 unknown —— 不猜、不静默套默认
    for k in AXIS_KEYS:
        if k not in facts:
            unknown.append(k)
    notes.append("未给且未读出的 %d 根轴全部列入 unknown：%s" % (len(unknown), "/".join(unknown)))

    return {
        "book": book_id, "chapter": chapter, "scene": idx,
        "events": "preview",           # 预演绝不写历史
        "force_new": bool(force),
        "facts": facts,
        "locked": sorted(set(locked)),
        "preferences": [],
        "unknown": sorted(set(unknown)),
        "forbidden": [],
        "source": {"scene_id": scene.get("scene_id"), "tag": scene.get("tag"),
                   "slot_id": scene.get("slot_id"), "config": "story/focus/chNN.scenes.json"},
        "_triage": {"locked": sorted(set(locked)), "given": sorted(set(given)),
                    "unknown": sorted(set(unknown)), "notes": notes},
    }


def render_table(chapter, rows):
    L = [BEGIN + " ch=%d at=%s -->" % (chapter, datetime.datetime.now().isoformat(timespec="seconds")), "",
         "# 第 %d 章 · 场景施工图表（本地推演引擎产出）" % chapter, "",
         "> 骨架只规定怎么组织，正文一个字都不许照抄。每场骨架不许雷同。", ""]
    for r in rows:
        d, sc, p = r["derive"], r["scene"], r["payload"]
        t = p["_triage"]
        L += ["## %s · %s" % (sc.get("scene_id") or ("第%d场" % r["idx"]), sc.get("tag") or ""), "",
              "- **骨架**：%s（`%s`）" % (d["skeleton"]["name"], d["skeleton"]["id"]),
              "- **指纹**：`%s`　条件：`%s`" % (d["fingerprint"], d["input_hash"]),
              "- **插口**：`%s`　目标篇幅：%s 字" % (sc.get("slot_id") or "未指定", sc.get("target_chars") or "未指定"),
              "- **三态**：locked=%s ｜ given=%s ｜ unknown=%s" % (
                  ",".join(t["locked"]) or "无", ",".join(t["given"]) or "无", ",".join(t["unknown"]) or "无"), ""]
        if d.get("conflicts"):
            L.append("- ⚠ 冲突：")
            L += ["  - %s" % c for c in d["conflicts"]]
        if d.get("warnings"):
            L.append("- ⚠ 引擎提示（未给字段按默认处理，已列入 unknown）：")
            L += ["  - %s" % w for w in d["warnings"][:8]]
        if sc.get("note"):
            L += ["", "**本场作者指令（优先于骨架）**：%s" % sc["note"]]
        L += ["", "```", d["render"]["text"].strip(), "```", ""]
    L += ["## 本章骨架总表（自查：不许雷同）"]
    for r in rows:
        L.append("- %s · %s → **%s**" % (
            r["scene"].get("scene_id") or ("第%d场" % r["idx"]),
            r["scene"].get("tag") or "", r["derive"]["skeleton"]["name"]))
    L += ["", END]
    return "\n".join(L)


def splice(path, block, dry):
    """只替换受管区块，区块外一个字不动。"""
    src = read(path)
    i = src.find(BEGIN)
    if i != -1:
        j = src.find(END, i)
        if j == -1:
            raise RuntimeError("%s 有 BEGIN 没有 END，文件被改坏，拒绝写入" % os.path.basename(path))
        out = src[:i] + block.strip() + src[j + len(END):]
        act = "替换受管区块"
    else:
        out = src.rstrip() + "\n\n" + block + "\n"
        act = "追加受管区块"
    if not dry:
        with open(path, "w", encoding="utf-8") as f:
            f.write(out)
    return act, len(out)


def load_scenes(book, chapter):
    p = os.path.join(focus_dir(book), "ch%02d.scenes.json" % chapter)
    if not os.path.exists(p):
        raise FileNotFoundError("缺场景配置 %s（格式见文件头注释）" % os.path.relpath(p, book))
    j = json.loads(read(p))
    sc = j.get("scenes") or []
    if not sc:
        raise LookupError("第 %d 章没有场景条目" % chapter)
    for i, s in enumerate(sc, 1):
        if not s.get("scene_id"):
            raise ValueError("第 %d 场缺 scene_id（施工图必须按 scene_id 关联插口）" % i)
    return sc, p


def cmd_probe(a):
    book = book_of(a.book)
    pb = probe_book(book)
    print("书籍条件探测（只读，不猜）：")
    print("  年代 era       : %s  [%s]" % (pb["era"] or "读不出 → unknown", pb["era_from"]))
    print("  世界基线       : %s  [%s]" % (pb["baseline"] or "读不出 → unknown", pb["baseline_from"]))
    print("  人物关系可读   : %s  [%s]" % (
        ", ".join("%s→%s" % r for r in pb["rels"]) or "无", pb["rel_from"]))
    print("  声明式年代命中 : %s" % (pb["declarations"] or "无"))
    print()
    print("→ 读不出的轴会全部列入 unknown，并出现在施工图 warnings 里，不静默套默认值。")
    return 0


def cmd_link(a):
    book = book_of(a.book)
    try:
        scenes, cfgp = load_scenes(book, a.ch)
    except Exception as ex:
        print("✗ %s" % ex)
        return 2

    e = engine()
    pb = probe_book(book)
    am = allowed_values(e)
    book_id = os.path.basename(book.rstrip(os.sep)) or "book"
    if a.debug_values:
        for k in AXIS_KEYS:
            v = am.get(k)
            print("  %-10s %s" % (k, (", ".join(v[:8]) + ("…" if len(v) > 8 else "")) if v else "（规则库无值表，自由文本）"))
        return 0

    rows = []
    for idx, sc in enumerate(scenes, 1):
        # 选场在多副骨架并列时会 random.choice 抽签。若不固定种子，同一
        # scene_id 每次跑出不同骨架，fingerprint 失效、施工图无法复现，
        # 「按 scene_id 精确关联插口」就成了空话。种子只由书/章/场/条件决定。
        seed_material = "%s|%d|%s|%s" % (
            book_id, a.ch, sc.get("scene_id"),
            json.dumps(sc.get("facts") or {}, sort_keys=True, ensure_ascii=False))
        random.seed(int(hashlib.sha1(seed_material.encode("utf-8")).hexdigest()[:8], 16))
        try:
            p = build_payload(book_id, book, a.ch, idx, sc, pb, e, a.force, am)
            d = e._derive(p)
        except Exception as ex:
            print("✗ %s：%s" % (sc.get("scene_id"), ex))
            return 1
        if not d.get("ok"):
            print("✗ %s：推演失败 %s / %s" % (sc.get("scene_id"), d.get("code"), d.get("error")))
            return 1
        rows.append({"idx": idx, "scene": sc, "payload": p, "derive": d})
        print("✓ %-14s 骨架=%-8s 指纹=%s  locked=%d given=%d unknown=%d" % (
            sc.get("scene_id"), d["skeleton"]["name"], d["fingerprint"][:12],
            len(p["_triage"]["locked"]), len(p["_triage"]["given"]), len(p["_triage"]["unknown"])))

    table = render_table(a.ch, rows)
    tp = os.path.join(focus_dir(book), "ch%02d.scene_table.md" % a.ch)
    rp = os.path.join(focus_dir(book), "ch%02d.scenes.result.json" % a.ch)

    if a.dry_run:
        print()
        print("[dry-run] 将写入 %s（%d 字）与 %s" % (os.path.relpath(tp, book), len(table), os.path.relpath(rp, book)))
        return 0

    act, size = splice(tp, table, False)
    result = {
        "chapter": a.ch, "book": book_id, "at": datetime.datetime.now().isoformat(timespec="seconds"),
        "engine": "writerx-scene-engine(local)", "rule_version": e.RULE_VERSION,
        "service_version": e.SERVICE_VERSION,
        "probe": {"era": pb["era"], "era_from": pb["era_from"],
                  "baseline": pb["baseline"], "baseline_from": pb["baseline_from"],
                  "rels": pb["rels"]},
        "scenes": [{
            "scene_id": r["scene"]["scene_id"], "tag": r["scene"].get("tag"),
            "slot_id": r["scene"].get("slot_id"), "target_chars": r["scene"].get("target_chars"),
            "skeleton": r["derive"]["skeleton"]["name"], "skeleton_id": r["derive"]["skeleton"]["id"],
            "fingerprint": r["derive"]["fingerprint"], "input_hash": r["derive"]["input_hash"],
            "beats": r["derive"]["skeleton"]["beats"],
            "axes_used": r["derive"]["axes_used"],
            "shape": r["derive"]["shape"],
            "triage": r["payload"]["_triage"],
            "warnings": r["derive"].get("warnings", []),
            "conflicts": r["derive"].get("conflicts", []),
            "blueprint_chars": r["derive"]["render"]["chars"],
        } for r in rows],
        "table_file": os.path.relpath(tp, book), "table_sha": sha(table),
    }
    with open(rp, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print()
    print("✓ %s：%s（%d 字）" % (os.path.relpath(tp, book), act, size))
    print("✓ %s（机器可读契约）" % os.path.relpath(rp, book))
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    for nm in ("probe", "link"):
        s = sub.add_parser(nm)
        s.add_argument("--book", required=True)
        s.add_argument("--ch", type=int, required=True)
        if nm == "link":
            s.add_argument("--dry-run", action="store_true")
            s.add_argument("--force", action="store_true")
            s.add_argument("--debug-values", action="store_true",
                           help="只打印各轴真实允许值，不推演")
    a = ap.parse_args()
    if not a.cmd:
        print(__doc__)
        return 2
    return {"probe": cmd_probe, "link": cmd_link}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
