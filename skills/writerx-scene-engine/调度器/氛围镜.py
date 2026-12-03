#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
氛围镜（v8）—— 独立于床戏条件的一等公民

它回答一个原先这套库回答不了的问题：
    「这一场不是正戏，但我需要读者闻到这个世界的味道。用什么？」

氛围镜不是「床戏的余波」，它是能插进任何过渡情节的短镜头（80-300 字）：
用旁人的一个小动作交代权力，用两只杯子交代时间，用一句没人接的闲话交代规则。

三层：
    数据/氛围镜.json    7 类，每类：抓什么 / 镜头语法 / 判据 / 正例 / 反例 / 禁忌 / 要点
    数据/插入点.json    6 个位置：该插什么、为什么有效、插错会怎样 + 量化约束
    本文件              选镜（select_ambient）/ 归因（classify）/ 校验（check_ambient）

用法：
    python 氛围镜.py --list
    python 氛围镜.py --kind erotic_ambient --rel boss --baseline W1
    python 氛围镜.py --rel colleague --baseline W2 --position p_dialogue_gap
    python 氛围镜.py --check 某段.md --正戏字数 2000
"""
import argparse
import json
import os
import random
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "数据")

HAN_RE = re.compile(r"[\u4e00-\u9fff]")

# 越界词：氛围镜一出现这些词，就说明它在干正戏的活或在解释自己
ADVANCE_WORDS = ["于是", "结果", "因此", "所以", "终于", "这才", "随后", "接下来", "从此之后"]
EXPLAIN_WORDS = ["气氛", "氛围", "暧昧", "弥漫", "荷尔蒙", "仿佛", "似乎", "像是", "似乎有什么",
                 "空气中", "说不清", "莫名", "无形"]

DEFAULT_CONSTRAINT = {
    "单镜字数": {"下限": 80, "上限": 300},
    "密度": {"基准字数": 2000, "上限镜数": 2},
}


# ---------------- 加载 ----------------
def _load(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return json.load(f)


def load_ambient():
    return _load("氛围镜.json")


def load_insert():
    return _load("插入点.json")


def kinds():
    return load_ambient()["分类"]


def get_kind(kid):
    k = str(kid or "").strip().lower()
    for c in kinds():
        if c["id"] == k or c["名"] == kid:
            return c
    return None


def positions():
    return load_insert()["位置"]


def get_position(pid):
    for p in positions():
        if p["id"] == pid or p["名"] == pid:
            return p
    return None


def constraint():
    c = dict(DEFAULT_CONSTRAINT)
    try:
        for k, v in load_insert()["量化约束"].items():
            if isinstance(v, dict) and k in ("单镜字数", "密度"):
                c[k] = v
    except Exception:
        pass
    return c


def han_len(s):
    return len(HAN_RE.findall(str(s or "")))


# ---------------- 归因：这段文字像哪一类氛围镜 ----------------
def classify(text):
    """关键词打分。返回 {id,名,得分,命中词,次选}；得分 <2 视为判不出。"""
    t = str(text or "")
    scored = []
    for c in kinds():
        hits = [w for w in c.get("识别词", []) if w and w in t]
        scored.append((len(hits), c, hits))
    scored.sort(key=lambda x: -x[0])
    best = scored[0]
    second = scored[1] if len(scored) > 1 else (0, None, [])
    if best[0] < 2:
        return {"id": None, "名": "判不出（识别词命中不足 2 个）", "得分": best[0],
                "命中词": best[2], "次选": None,
                "说明": "判不出不等于写得不好：可能是新类，也可能这一镜太短/太抽象"}
    return {
        "id": best[1]["id"],
        "名": best[1]["名"],
        "得分": best[0],
        "命中词": best[2],
        "次选": ({"id": second[1]["id"], "名": second[1]["名"], "得分": second[0]} if second[1] else None),
    }


# ---------------- 选镜 ----------------
def select_ambient(kind=None, rel=None, baseline="W1", level=None, where=None,
                   position=None, hist=None, do_draw=True, factors=None):
    """
    kind      指定类别 id（省略则按关系/基线/位置选）
    rel       关系 id（适配关系过滤；未知关系不淘汰）
    baseline  W0/W1/W2/W3（影响建议字数与提示）
    level     正戏档位（氛围镜永远按 0-1 档写，此处只用于提示）
    position  插入点 id（优先该位置建议的类别）
    hist      [{"类别": id}, …] 近几镜，用来避开连用同类
    """
    A = load_ambient()
    INS = load_insert()
    hist = hist or []
    baseline = str(baseline or "W1").upper()
    if baseline not in ("W0", "W1", "W2", "W3"):
        baseline = "W1"
    reasons = []
    pool = list(A["分类"])
    reasons.append(f"氛围镜共 {len(pool)} 类：{[c['id'] for c in pool]}")

    # ① 指定类别
    if kind:
        k = get_kind(kind)
        if not k:
            return {"ok": False, "error": f"未知氛围镜类别：{kind}",
                    "可选项": [c["id"] for c in A["分类"]]}
        pool = [k]
        reasons.append(f"① 指定类别「{k['名']}」")

    # ② 关系适配（未知关系不淘汰 —— 氛围镜本来就是通用的）
    if rel and len(pool) > 1:
        relk = str(rel).strip()
        d = [c for c in pool if c.get("适配关系") and relk not in c["适配关系"]]
        if d and len(d) < len(pool):
            pool = [c for c in pool if c not in d]
            reasons.append(f"② 关系「{relk}」淘汰 {[c['id'] for c in d]}（不适配）")

    # ③ 世界基线可用性
    if len(pool) > 1:
        d = [c for c in pool if baseline not in c.get("基线可用", ["W0", "W1", "W2", "W3"])]
        if d and len(d) < len(pool):
            pool = [c for c in pool if c not in d]
            reasons.append(f"③ 基线 {baseline} 淘汰 {[c['id'] for c in d]}")

    # ④ 插入点偏好
    pref_pos = None
    if position:
        p = get_position(position)
        if not p:
            return {"ok": False, "error": f"未知插入点：{position}",
                    "可选项": [x["id"] for x in INS["位置"]]}
        pref_pos = p
        want = [c for c in pool if c["id"] in p["该插什么类型"]]
        if want:
            pool = want
            reasons.append(f"④ 插入点「{p['名']}」偏好 {[c['id'] for c in want]}")

    # ⑤ 近 3 镜同类去重
    if len(pool) > 1:
        recent = {h.get("类别") for h in hist[-3:] if h.get("类别")}
        d = [c for c in pool if c["id"] in recent]
        if d and len(d) < len(pool):
            pool = [c for c in pool if c not in d]
            reasons.append(f"⑤ 近 3 镜用过 {[c['id'] for c in d]}，本轮避开")

    if not pool:
        pool = list(A["分类"])
        reasons.append("⚠ 条件过严导致候选全空，回退到全部 7 类")

    ids = sorted(c["id"] for c in pool)
    drawn = random.choice(ids) if (do_draw and len(ids) > 1) else ids[0]
    reasons.append(f"⑥ 在 {ids} 中抽签 → {drawn}" if len(ids) > 1 else f"⑥ 唯一候选 → {drawn}")
    k = get_kind(drawn)

    # 字数与提示
    bf = A["基线系数"].get(baseline, A["基线系数"]["W1"])
    words = bf.get("建议字数", "100-260")
    try:
        lo, hi = [int(x) for x in str(words).split("-")[:2]]
    except Exception:
        lo, hi = 100, 260
    if level is not None and int(level) >= 2:
        reasons.append(f"⑦ 档 {level} 属正戏档：氛围镜仍按 0-1 档写（80-300 字），不参与正戏篇幅")

    con = constraint()
    cap = k.get("单章上限", 2)
    return {
        "ok": True,
        "输入": {"类别": k["id"], "关系": rel, "基线": baseline, "档": level,
                 "场所": where, "插入点": position},
        "选择": {
            "id": k["id"],
            "名": k["名"],
            "抓什么": k["抓什么"],
            "镜头语法": k["镜头语法"],
            "判据": k["判据"],
            "要点": k.get("要点", []),
            "正例": k["正例"],
            "反例": k["反例"],
            "禁忌": k["禁忌"],
            "建议字数": f"{lo}-{hi} 字（硬边界 {con['单镜字数']['下限']}-{con['单镜字数']['上限']}）",
            "基线提示": (k.get("基线提示") or {}).get(baseline, ""),
            "单章上限": cap,
            "关联骨架": k.get("关联骨架", []),
            "需要第三方": k.get("需要第三方", False),
        },
        "插入点": ({
            "id": pref_pos["id"], "名": pref_pos["名"], "在哪里": pref_pos["在哪里"],
            "为什么有效": pref_pos["为什么这个位置有效"], "插错会怎样": pref_pos["插错会怎样"],
        } if pref_pos else None),
        "插入点候选": [
            {"id": p["id"], "名": p["名"]} for p in INS["位置"] if k["id"] in p["该插什么类型"]
        ],
        "量化约束": INS["量化约束"],
        "密度": {
            "基准": f"每 {con['密度']['基准字数']} 字正戏配 1-{con['密度']['上限镜数']} 镜",
            "本类单章上限": cap,
            "不许连续两镜": True,
            "不许承担推进": True,
            "不许解释": True,
        },
        "注入纪律": "只注入「抓什么 + 镜头语法 + 禁忌 + 字数」。正例只作校准，不许照抄句子（照抄 = 抄自己的库，且会写成 AI 味）。",
        "理由链": reasons,
    }


def render(r):
    if not r.get("ok"):
        return f"❌ {r.get('error')}\n可选：{r.get('可选项')}"
    s = r["选择"]
    L = []
    L.append("=" * 62)
    L.append(f"氛围镜：{s['名']}（{s['id']}）　建议 {s['建议字数']}")
    L.append(f"世界基线：{r['输入']['基线']}　关系：{r['输入']['关系'] or '—'}　档：{r['输入']['档']}")
    L.append("=" * 62)
    L.append(f"■ 抓什么：{s['抓什么']}")
    L.append("")
    L.append("■ 镜头语法（按顺序兑现，不许跳）：")
    for i, x in enumerate(s["镜头语法"], 1):
        L.append(f"  {i}. {x}")
    L.append("")
    if s["要点"]:
        L.append("■ 三条要点（缺一条这一镜就废）：")
        for x in s["要点"]:
            L.append(f"  · {x}")
        L.append("")
    L.append("■ 什么时候用（判据）：")
    for x in s["判据"]:
        L.append(f"  · {x}")
    L.append("")
    L.append(f"■ 正例（校准用，不许照抄）：\n  {s['正例']}")
    L.append(f"■ 写坏的样子：{s['反例']}")
    L.append("")
    L.append("■ 禁忌：")
    for x in s["禁忌"]:
        L.append(f"  ✗ {x}")
    if s["基线提示"]:
        L.append(f"\n■ 本基线提示（{r['输入']['基线']}）：{s['基线提示']}")
    if r.get("插入点"):
        p = r["插入点"]
        L.append(f"\n■ 该插在哪：{p['名']} —— {p['在哪里']}")
        L.append(f"  为什么有效：{p['为什么有效']}")
        L.append(f"  插错会怎样：{p['插错会怎样']}")
    L.append("\n■ 量化约束：")
    for k, v in r["量化约束"].items():
        L.append(f"  · {k}：{v.get('说明') if isinstance(v, dict) else v}")
    L.append("\n■ 选择理由（可核对）：")
    for x in r["理由链"]:
        L.append(f"  {x}")
    return "\n".join(L)


# ---------------- 校验 ----------------
def split_paras(text):
    ps = re.split(r"\n\s*\n", str(text or ""))
    ps = [p.strip() for p in ps if p.strip()]
    if len(ps) <= 1:
        lines = [l.strip() for l in str(text or "").split("\n") if l.strip()]
        if len(lines) >= 3:
            return lines
    return ps


def judge_len(text):
    con = constraint()
    lo, hi = con["单镜字数"]["下限"], con["单镜字数"]["上限"]
    n = han_len(text)
    if n < lo:
        return {"汉字": n, "通过": False, "问题": f"过短：{n} 字 < {lo}",
                "修法": f"补 1-2 个可测的细节（一个物件状态 + 一个多余动作），补到 {lo} 字以上"}
    if n > hi:
        return {"汉字": n, "通过": False, "问题": f"过长：{n} 字 > {hi}",
                "修法": f"超过 {hi} 字就不再是氛围镜而是正戏：砍到 {hi} 以内，或改用 A 类骨架单独成场"}
    return {"汉字": n, "通过": True, "问题": "", "修法": ""}


def detect_mirrors(text):
    """逐段判定哪些段是氛围镜段。返回 [{序, 类, 类名, 汉字, 得分}]"""
    out = []
    for i, p in enumerate(split_paras(text), 1):
        cl = classify(p)
        n = han_len(p)
        if cl["id"] and n <= constraint()["单镜字数"]["上限"] + 120:
            out.append({"序": i, "类": cl["id"], "类名": cl["名"], "汉字": n, "得分": cl["得分"]})
    return out


def check_ambient(text, 正戏字数=None, 镜数=None):
    """
    校验一段文字里的氛围镜：单镜字数 / 密度 / 不连续 / 同类连用 / 不推进 / 不解释。
    正戏字数 缺省则不判密度（标「未判定」，不算失败）。
    """
    con = constraint()
    text = str(text or "")
    paras = split_paras(text)
    mir = detect_mirrors(text)
    k = int(镜数) if 镜数 is not None else len(mir)
    total_han = han_len(text)

    issues = []

    def add(i, name, ok, actual, threshold, hint):
        issues.append({"id": i, "名": name, "通过": bool(ok), "实测": actual,
                       "阈值": threshold, "修法": "" if ok else hint})

    # 1 单镜字数
    bad_len = []
    for m in mir:
        n = m["汉字"]
        lo, hi = con["单镜字数"]["下限"], con["单镜字数"]["上限"]
        if n < lo or n > hi:
            bad_len.append(f"第{m['序']}段 {n} 字")
    if mir:
        add("amb_len", "单镜字数", not bad_len,
            f"{len(mir)} 镜" + (f"，越界：{bad_len}" if bad_len else "，全部在界内"),
            f"{con['单镜字数']['下限']}-{con['单镜字数']['上限']} 字",
            f"过短的补细节，过长的砍（>300 字就不再是氛围镜，改用 A 类骨架）")
    else:
        add("amb_len", "单镜字数", True, f"未识别到独立镜段（全文 {total_han} 字）",
            f"{con['单镜字数']['下限']}-{con['单镜字数']['上限']} 字", "")

    # 2 密度
    if 正戏字数:
        base = con["密度"]["基准字数"]
        capn = max(1, int(int(正戏字数) * con["密度"]["上限镜数"] / base))
        add("amb_density", "密度（每 2000 字正戏 1-2 镜）", k <= capn,
            f"{k} 镜 / 正戏 {正戏字数} 字 → 上限 {capn} 镜", f"≤{capn} 镜",
            f"删到 {capn} 镜以内；把被删的那些并进正戏，或整章只留最有力的 1-2 镜")
    else:
        add("amb_density", "密度（每 2000 字正戏 1-2 镜）", True,
            f"{k} 镜（未提供正戏字数，未判定）", "需提供正戏字数", "")

    # 3 不连续
    seq = [m["序"] for m in mir]
    adj = [(a, b) for a, b in zip(seq, seq[1:]) if b - a == 1]
    add("amb_adjacent", "不许连续两镜", not adj,
        f"连续：{adj}" if adj else "无连续",
        "相邻两镜之间必须有真戏",
        "两镜之间插一段实质动作或正戏；连续两镜读起来就是流水账")

    # 4 同类连用
    same = []
    for a, b in zip(mir, mir[1:]):
        if b["序"] - a["序"] == 1 and a["类"] == b["类"]:
            same.append(f"第{a['序']}-{b['序']}段同为 {a['类']}")
    add("amb_same_kind", "相邻两镜不许同类", not same,
        f"{same}" if same else "无同类连用", "相邻两镜类别必须不同",
        "换一类：色情→权力、权力→时间、时间→旁观者反应")

    # 5 不许承担推进
    hits = []
    for i, p in enumerate(paras, 1):
        if not any(m["序"] == i for m in mir):
            continue
        w = [x for x in ADVANCE_WORDS if x in p]
        if w:
            hits.append(f"第{i}段 {w}")
    add("amb_advance", "不许承担情节推进", not hits,
        f"{hits}" if hits else "无推进词", f"命中 {ADVANCE_WORDS} 即违规",
        "删掉因果词；推进交给正戏，氛围镜只负责味道与信息")

    # 6 不许解释
    exh = []
    for i, p in enumerate(paras, 1):
        if not any(m["序"] == i for m in mir):
            continue
        w = [x for x in EXPLAIN_WORDS if x in p]
        if w:
            exh.append(f"第{i}段 {w}")
    add("amb_explain", "不许解释（镜末总结）", not exh,
        f"{exh}" if exh else "无解释词", f"命中 {EXPLAIN_WORDS} 即违规",
        "删掉总结句，让最后一个具体动作/物件自己收尾")

    passed = all(x["通过"] for x in issues)
    return {
        "通过": passed,
        "镜数": k,
        "识别到": mir,
        "汉字": total_han,
        "段落数": len(paras),
        "问题": issues,
        "未过数": len([x for x in issues if not x["通过"]]),
        "归因": (classify(text) if len(mir) <= 1 else {"id": None, "名": f"多镜（{len(mir)} 段）", "得分": 0,
                                                      "命中词": [], "次选": None}),
    }


def render_check(r):
    L = [f"{'✅ 通过' if r['通过'] else '🔴 ' + str(r['未过数']) + ' 项未过'}"
         f"　汉字 {r['汉字']} · 段 {r['段落数']} · 镜 {r['镜数']}"]
    if r["识别到"]:
        L.append("识别： " + "；".join(f"第{m['序']}段→{m['类名']}（{m['汉字']}字）" for m in r["识别到"]))
    for d in r["问题"]:
        L.append(f"  {'✅' if d['通过'] else '🔴'} {d['名']}：{d['实测']}（阈值 {d['阈值']}）")
        if not d["通过"]:
            L.append(f"     → 修法：{d['修法']}")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser(description="氛围镜 · 选镜与校验")
    ap.add_argument("--kind", default=None, help="类别 id（省略则按关系/基线/位置选）")
    ap.add_argument("--rel", default=None)
    ap.add_argument("--baseline", default="W1")
    ap.add_argument("--level", type=int, default=None)
    ap.add_argument("--where", default=None)
    ap.add_argument("--position", default=None, help="插入点 id")
    ap.add_argument("--check", default=None, help="校验一个文本文件")
    ap.add_argument("--正戏字数", dest="main_words", type=int, default=None)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()

    if a.list:
        print("■ 氛围镜类别：")
        for c in kinds():
            print(f"  {c['id']:<22}{c['名']:<8} 抓：{c['抓什么'][:34]}…")
        print("\n■ 插入点：")
        for p in positions():
            print(f"  {p['id']:<16}{p['名']:<28} 建议：{'/'.join(p['该插什么类型'])}")
        print("\n■ 量化约束：")
        for k, v in load_insert()["量化约束"].items():
            print(f"  {k}：{v.get('说明') if isinstance(v, dict) else v}")
        return

    if a.check:
        with open(a.check, encoding="utf-8") as f:
            t = f.read()
        r = check_ambient(t, 正戏字数=a.main_words)
        print(json.dumps(r, ensure_ascii=False, indent=2) if a.json else render_check(r))
        return

    r = select_ambient(kind=a.kind, rel=a.rel, baseline=a.baseline, level=a.level,
                       where=a.where, position=a.position)
    print(json.dumps(r, ensure_ascii=False, indent=2) if a.json else render(r))


if __name__ == "__main__":
    main()
