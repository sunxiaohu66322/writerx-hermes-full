#!/usr/bin/env python
# -*- coding: utf-8 -*-
r"""
注入器：把一次调度结果压成"给写作器看的提示片段"。

原则 3：只交选中的几条，绝不交全库。
实测依据：5,372 字规则 → 模型段落只 75 字（要求 300–600），规则越长越被忽略。

用法：
  python 注入.py --type full --rel couple --stage 已确立 --where 私密 --temp 2 --goal 给满足 --level 2
  python 注入.py ... --out ..\..\某书\story\_scene_card.md      # 落盘给 InkOS 读
  python 注入.py ... --compact                                  # 极简版（约 300 字）
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from 选场 import select  # noqa: E402


def _mod_block(r):
    """v3：把调制结果压成写作器看得懂的段落"""
    m = r.get("调制")
    if not m or not m.get("ok"):
        return None
    L = []
    L.append(f"## 本场变形（同一个骨架在「{'/'.join(a['取值名'] for a in m['轴'] if a['取值id'] not in ('normal','solo','closed'))}」下的样子）")
    for x in m["变形"]:
        if not x["指令"]:
            continue
        star = "★" if x["本骨架敏感"] else "·"
        L.append(f"### {star} {x['轴名']}·{x['取值']}")
        for i in x["指令"]:
            L.append(f"- {i}")
    L.append("")
    if m.get("禁令"):
        L.append("### 本场硬禁令（不是建议，出现即不合格）")
        for b in m["禁令"]:
            L.append(f"- ✖ {b['内容']}　（{b['来自']}）")
        L.append("")
    if m.get("提示"):
        L.append("### 结构提示")
        for t in m["提示"]:
            L.append(f"- {t}")
        L.append("")
    return "\n".join(L)


# ── v12 素材参考：把拆书素材库接到施工图上 ────────────────────────────
# 判据：按「需求」检索，不是随机抓。骨架决定这场戏要干什么 →
#       干什么就查对应的大类；可移植性决定「能不能搬到你正写的这个世界」。
SUCAI_ROOT = (os.environ.get("SUCAI_ROOT")
              or r"G:\Users\Administrator\Documents\deepseek-harness\default-workspace\拆书车间\产出")
SUCAI_DB_REL = os.path.join("09-素材总库", "素材总库.db")

# 骨架 → 素材大类（顺序即优先级）
_KIND_BY_SKEL = {
    "对白推进": ["台词", "人物塑造"],
    "阶梯对话": ["台词", "人物塑造"],
    "双线叠压": ["台词", "描写素材"],
    "物件承载": ["描写素材", "精彩片段"],
    "视线收束": ["描写素材"],
    "静动衬托": ["描写素材"],
    "后果前置": ["精彩片段"],
    "事先回望": ["精彩片段"],
    "中心展台": ["床戏", "描写素材"],
    "低速特写": ["床戏", "描写素材"],
    "三叠递进": ["床戏"],
    "轮转接力": ["床戏"],
    "失语凝视": ["床戏", "描写素材"],
    "打断循环": ["床戏", "描写素材"],
    "平行剪辑": ["床戏", "描写素材"],
    "时限边缘": ["床戏"],
    "慵懒漂流": ["床戏"],
    "旁观视角": ["描写素材", "精彩片段"],
    "视角切换": ["描写素材", "精彩片段"],
    "边缘试探": ["床戏", "台词"],
}
# 场景 id → 补一类（骨架没命中时兜底）
_KIND_BY_SCENE = {
    "full": "床戏", "private_contact": "床戏", "kiss": "床戏", "touch": "床戏",
    "embrace": "床戏", "bath": "床戏", "massage": "床戏", "bed_share": "床戏",
    "roleplay": "床戏", "feeding": "床戏", "after_wash": "床戏",
    "tension": "台词", "public_secret": "台词", "command": "台词",
    "dress": "描写素材", "peek": "描写素材", "tipsy": "描写素材",
    "share_warmth": "描写素材", "status_display": "人物塑造",
}
# 只有「原文」或「技法」至少一项的才值得给模型看；两类都不给等于噪音
_KIND_DROP = {"世界观"}          # 实测全空，接进来只是占字数


def _sucai_map():
    """{书名: db 路径}，只认有 09-素材总库\\素材总库.db 的"""
    out = {}
    if not os.path.isdir(SUCAI_ROOT):
        return out
    for name in sorted(os.listdir(SUCAI_ROOT)):
        db = os.path.join(SUCAI_ROOT, name, SUCAI_DB_REL)
        if os.path.isfile(db) and os.path.getsize(db) > 4096:
            out[name] = db
    return out


def _sucai_pick(book=None, kinds=None, portable=None, n=3):
    """按大类 + 可移植性取素材。优先「有原文」的 —— 原文是能给模型当参照的东西，技法只是说明。"""
    import sqlite3
    m = _sucai_map()
    if not m:
        return [], f"素材源目录无 素材总库.db：{SUCAI_ROOT}"
    if book and book in m:
        picks = {book: m[book]}
    elif book:
        return [], f"未找到素材库：{book}（可用：{'、'.join(m)}）"
    else:
        # 不指定就取「高可移植 + 有原文」最多的那一本
        best, best_score = None, -1
        for name, db in m.items():
            try:
                c = sqlite3.connect(db)
                q = ("SELECT COUNT(*) FROM 素材 WHERE 可移植='高' "
                     "AND TRIM(COALESCE(原文,''))<>''")
                s = c.execute(q).fetchone()[0]
                c.close()
            except Exception:
                s = 0
            if s > best_score:
                best, best_score = name, s
        picks = {best: m[best]} if best else m

    kinds = [k for k in (kinds or []) if k not in _KIND_DROP]
    rows = []
    for name, db in picks.items():
        try:
            c = sqlite3.connect(db)
            c.row_factory = sqlite3.Row
            cur = c.cursor()
            for kind in kinds:
                if len(rows) >= n:
                    break
                cond = ["大类=?", "TRIM(COALESCE(原文,''))<>''"]
                args = [kind]
                if portable:
                    cond.append("可移植 IN (" + ",".join("?" * len(portable)) + ")")
                    args += list(portable)
                # 高可移植优先，其余随机取 —— 全取高会让同一类每次都是那几条
                sql = (f"SELECT 大类,子类,摘要,原文,技法,可移植,章 FROM 素材 "
                       f"WHERE {' AND '.join(cond)} "
                       f"ORDER BY CASE 可移植 WHEN '高' THEN 0 WHEN '中' THEN 1 ELSE 2 END, "
                       f"RANDOM() LIMIT ?")
                args.append(n - len(rows))
                for r in cur.execute(sql, args).fetchall():
                    d = dict(r)
                    d["书"] = name
                    rows.append(d)
            c.close()
        except Exception as e:
            return rows, f"读 {name} 失败：{e}"
    return rows, ""


def _sucai_block(r, book=None, n=3, portable=("高", "中")):
    """施工图里的「参考素材」段。只交 2-3 条，绝不交全库（原则 3）。"""
    if n <= 0:
        return None
    sel, inp = r["选择"], r["输入"]
    skel = sel.get("骨架名", "")
    kinds = list(_KIND_BY_SKEL.get(skel) or [])
    if not kinds:
        sid = _KIND_BY_SCENE.get(_scene_id_of(r))
        if sid:
            kinds = [sid]
    if not kinds:
        kinds = ["描写素材", "台词"]
    # 「人物塑造」的「下意识动作 / 口头禅」任何骨架都用得上，放最后垫底
    if "人物塑造" not in kinds and len(kinds) < 2:
        kinds.append("人物塑造")

    rows, err = _sucai_pick(book=book, kinds=kinds, portable=portable, n=n)
    if err and not rows:
        return None
    if not rows:
        return None

    # 两类资料严格分开（作者 2026-11-11 定调）：
    #   · 公共技术能力 —— 动作设计 / 镜头语言 / 场景技法 / 节奏方法 / 骨架变形，
    #     可以在不同小说之间共享、持续积累扩展，不因项目隔离而关掉。
    #   · 具体小说的原文、人物、剧情、世界观 —— 必须按当前项目上下文读取，
    #     绝不自动把别书原文带进当前创作。
    # 所以这里只输出「技法」方法描述，不输出「原：」句、不输出来源书名与章号。
    L = ["### 公共技法参考（方法层，不含任何小说原文）"]
    L.append(f"> 按骨架「{skel}」检索 ｜ 这些是动作／镜头／节奏的写法，换到当前世界里重写")
    for i, d in enumerate(rows, 1):
        tag = f"{d['大类']}/{d['子类']}" if d.get("子类") else d["大类"]
        L.append(f"- **{i}. {tag}**（{d.get('可移植','')}可移植）")
        if d.get("技法"):
            L.append(f"  - 技：{d['技法'].strip()[:100]}")
    L.append("")
    return "\n".join(L)


def _scene_id_of(r):
    """从返回体里反查场景 id（选场只回中文名，映射表按 id 建的）"""
    name = r["输入"].get("场景", "")
    if not name:
        return ""
    try:
        import json as _j
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "数据", "场景类型.json")
        d = _j.load(open(p, encoding="utf-8"))
        for c in d.get("类别", []):
            if c.get("name") == name:
                return c.get("id", "")
    except Exception:
        pass
    return ""


def build(r, compact=False, sucai_book=None, sucai_n=3):
    if not r.get("ok"):
        return f"<!-- 调度失败：{r.get('error')} -->"

    sel, lv, rel, inp = r["选择"], r["强度"], r["关系"], r["输入"]
    m = r.get("调制") or {}
    # v3：篇幅以调制后为准（调制器已按 4 根轴算过系数）
    length = m.get("篇幅") or lv["篇幅"]
    mod_rules = [b["内容"] for b in (m.get("禁令") or [])]

    if compact:
        beats = "；".join(f"{i}){b}" for i, b in enumerate(sel["落点"], 1))
        dims = "、".join(d["名"] for d in r["描写维度"][:3])
        axes = "/".join(f"{a['轴名']}{a['取值名']}" for a in (m.get("轴") or [])
                        if a["取值id"] not in ("normal", "solo", "closed"))
        # v7 修正：原来每根轴只取「指令[0]」且最多 2 根 → 敏感轴的后几条（往往是硬要求）
        # 会被整个丢掉。实测 pain=marked 只带出「过程才是戏」，丢了「她参与决定」「事后第一天」。
        # 现在：敏感轴全取，不敏感轴取第一条；以「禁令：」开头的统一提到硬禁令，不当建议。
        # 默认值档（normal/solo/closed/none）的指令是"什么都不用做"，塞进去只会稀释重点
        DEFAULTS = {"normal", "solo", "closed", "none"}
        keys, axis_bans = [], []
        for x in (m.get("变形") or []):
            if not x["指令"]:
                continue
            is_default = x.get("取值id") in DEFAULTS
            if is_default:
                continue
            inst = x["指令"]
            for one in inst:
                if one.startswith("禁令："):
                    axis_bans.append(one[3:].strip() + f"（{x['轴名']}）")
                else:
                    keys.append(one)
        out = (
            f"本场写法：{sel['骨架名']}。{sel['一句话']}\n"
            f"必须兑现：{beats}\n"
        )
        if axes:
            out += f"本场条件：{axes}\n"
        if keys:
            out += "核心变形：" + "；".join(keys) + "\n"
        out += (
            f"篇幅 {length}。档 {lv['档']}（{lv['名']}）。"
            f"称呼：{'/'.join(rel['称呼_她叫他'][:2]) or '—'}。"
            f"不许碰：{'；'.join(rel['禁忌线'])}。\n"
        )
        all_bans = list(mod_rules) + axis_bans
        if all_bans:
            out += f"本场硬禁令：{'；'.join(all_bans)}\n"
        out += f"每段挑 2-3 维：{dims}。写坏的样子：{sel['反例']}\n"
        # v12：极简版只带一条素材（一行），多了反而挤掉硬要求
        srows, _e = _sucai_pick(book=sucai_book,
                                kinds=(_KIND_BY_SKEL.get(sel.get("骨架名", ""))
                                       or ["描写素材"]), n=1)
        if srows and srows[0].get("技法"):
            out += f"参考技法：{srows[0]['技法'].strip()[:70]}\n"
        return out

    L = []
    L.append("<!-- 场景推理器生成 · 本场施工图 · 正文不得出现本文件任何内容 -->")
    L.append("")
    L.append(f"## 本场：{sel['骨架名']}")
    L.append(f"**{sel['一句话']}**")
    L.append("")
    L.append("### 必须兑现的结构落点（逐条都要写到，顺序不能乱）")
    for i, b in enumerate(sel["落点"], 1):
        L.append(f"{i}. {b}")
    L.append("")

    # v12：参考素材插在结构落点之后 —— 先知道要写什么，再看别人怎么写
    sb = _sucai_block(r, book=sucai_book, n=sucai_n)
    if sb:
        L.append(sb)

    # v3：调制段落插在结构落点之后、篇幅之前
    mb = _mod_block(r)
    if mb:
        L.append(mb)

    L.append("### 篇幅与档位")
    L.append(f"- {length}")
    L.append(f"- 档 {lv['档']}：{lv['名']} —— {lv['特征']}")
    if r.get("世界基线", {}).get("名"):
        L.append(f"- 世界基线 {r['世界基线']['id']} {r['世界基线']['名']}")
    L.append("")
    L.append("### 本档明确禁止")
    for x in lv["禁止"]:
        L.append(f"- {x}")
    L.append("")
    L.append("### 这一对的关系约束")
    L.append(f"- 称呼：{'、'.join(rel['称呼_她叫他']) or '—'}")
    L.append(f"- 禁忌线（不许说出口）：{'；'.join(rel['禁忌线'])}")
    L.append(f"- 底色：{rel['心理底色']}")
    L.append("")
    L.append("### 每段挑 2–3 维（不要全上）")
    for d in r["描写维度"]:
        L.append(f"- **{d['名']}**：{d['用法']}")
    L.append("")
    L.append("### 这条骨架写坏长什么样（照这个自查）")
    L.append(f"> {sel['反例']}")
    L.append("")
    L.append("### 硬红线（写完会过一遍脚本，超了返工）")
    L.append("- 对白占非空行 ≤ 40%")
    L.append("- 呻吟类词占对白 ≤ 30%")
    L.append("- 同一动作动词 ≤ 2 次（第 3 次必须换变量）")
    L.append("- **抽出类动词 ≥ 1 次**（只进不出是最常见死法）")
    L.append("- 不出现：灼热/战栗/沉沦/潮水/欲火/情难自禁")
    L.append("- 每段身体反应 ≤ 2 处，相邻段不同部位")
    L.append("- 段尾不许升华总结（收在动作或物件上）")
    L.append("- 段长 <100 字的段不超过一半")
    L.append("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--type", default="full")
    ap.add_argument("--rel", default="couple")
    ap.add_argument("--stage", default="已确立")
    ap.add_argument("--where", default="私密")
    ap.add_argument("--temp", type=int, default=2)
    ap.add_argument("--goal", default="给满足")
    ap.add_argument("--level", type=int, default=2)
    ap.add_argument("--baseline", default="W1")
    ap.add_argument("--witness", default="none")
    ap.add_argument("--time", dest="time_pressure", default="normal",
                    help="时间压力 ample/normal/tight/interrupted")
    ap.add_argument("--crowd", default="solo", help="人数 solo/one_many/many_one/shared/orgy")
    ap.add_argument("--exp", dest="exposure", default="closed",
                    help="公开度 closed/half/seen/watched/displayed")
    ap.add_argument("--dark", dest="darkness", default="normal",
                    help="支配深度 normal平等/transgressive倾斜/owned归属/extreme绝对")
    ap.add_argument("--pain", default="none",
                    help="肉体强度 none/mild/marked（上限 marked；severe 及以上拒绝）")
    ap.add_argument("--partner", dest="partner_stance", default="none",
                    help="伴侣立场 none/unaware/suspicious/knowing_tolerate/"
                         "knowing_arousal/red_hat/open_consent")
    ap.add_argument("--compact", action="store_true")
    ap.add_argument("--sucai-book", default=None,
                    help="素材库用哪本书；不指定则自动取高可移植最多的那本")
    ap.add_argument("--sucai-n", type=int, default=3,
                    help="参考素材条数，0=关闭；原则 3 是「只交选中的几条」")
    ap.add_argument("--out", default="")
    ap.add_argument("--history", action="store_true")
    a = ap.parse_args()

    factors = {"time_pressure": a.time_pressure, "crowd": a.crowd,
               "exposure": a.exposure, "darkness": a.darkness,
               "pain": a.pain, "partner_stance": a.partner_stance}
    r = select(a.type, a.rel, a.stage, a.where, a.temp, a.goal, a.level,
               verbose=a.history, do_draw=True, baseline=a.baseline,
               witness=a.witness, factors=factors)
    txt = build(r, compact=a.compact, sucai_book=a.sucai_book, sucai_n=a.sucai_n)

    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        with open(a.out, "w", encoding="utf-8") as f:
            f.write(txt)
        print(f"已写入 {a.out}（{len(txt)} 字符）")
    else:
        print(txt)


if __name__ == "__main__":
    main()
