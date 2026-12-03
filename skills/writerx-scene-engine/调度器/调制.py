#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
调制器 —— 调度器的第二层。

第一层（选场.py）决定「用哪个骨架」（离散，有限，25 种）。
第二层（本文件）决定「这个骨架在今天的条件下长成什么样」（连续，近乎无限）。

核心：骨架只给结构原型；因素给变形。同一个骨架 + 不同因素 = 两场完全不同的戏。
这解决「同样条件配出同样骨架会不会重复」——真实世界没有两个条件完全相同的场景，
只要轴够多，组合指纹几乎不会重样。

用法：
  python 调制.py --bone three_fold --time tight --crowd shared --exp half --dark normal --level 2
  python 调制.py --selftest        # 自测：同骨架不同因素必须产出不同施工图
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "数据")

# 叠加优先级：数字越小越优先（冲突时优先保留）
PRIORITY = {"partner_stance": 0, "darkness": 1, "pain": 2, "exposure": 3, "crowd": 4, "time_pressure": 5}


def load(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return json.load(f)


def _norm(v):
    """把中文名也认下来（用户可能写 '紧迫' 而不是 'tight'）"""
    return str(v).strip()


def build_axes(factors, given):
    """given: {axis_id: value_id 或 中文名} → 解析成 [{id,名,取值对象}]"""
    out = []
    for ax in factors["轴"]:
        want = _norm(given.get(ax["id"], ax.get("默认")))
        hit = next((v for v in ax["取值"] if v["id"] == want), None)
        if hit is None:
            hit = next((v for v in ax["取值"] if v["名"] == want), None)
        if hit is None:
            # 未知取值 → 取默认
            hit = next(v for v in ax["取值"] if v["id"] == ax.get("默认"))
            note = f"⚠ 轴「{ax['名']}」不认识取值「{want}」，已按默认「{hit['名']}」处理"
        else:
            note = None
        out.append({"轴id": ax["id"], "轴名": ax["名"], "取值id": hit["id"],
                    "取值名": hit["名"], "一句话": hit.get("一句话", ""),
                    "调制": hit.get("调制", []), "篇幅系数": hit.get("篇幅系数", 1.0),
                    "禁令": hit.get("禁令", []), "适配骨架": hit.get("适配骨架", []),
                    "警告": note})
    return out


def parse_len(s):
    """'1800-3000' / '2000-3500 字（多人可到 4000）' → (lo, hi)"""
    s = str(s)
    import re
    m = re.search(r"(\d+)\s*-\s*(\d+)", s)
    if m:
        return int(m.group(1)), int(m.group(2))
    m = re.search(r"(\d+)", s)
    if m:
        n = int(m.group(1))
        return n, n
    return None


def compose(bone_id, axes_given, level, bones=None, tiers=None, factors=None):
    """核心：骨架 × 因素 → 施工图"""
    bones = bones or load("骨架.json")
    tiers = tiers or load("强度档.json")
    factors = factors or load("因素.json")

    b = next((x for x in bones["骨架"] if x["id"] == bone_id), None)
    if b is None:
        cands = [x["id"] for x in bones["骨架"]]
        # 允许用中文名
        b = next((x for x in bones["骨架"] if x["name"] == bone_id), None)
        if b is None:
            return {"ok": False, "error": f"未知骨架：{bone_id}", "可选项": cands}

    axes = build_axes(factors, axes_given)

    # ---- 1. 禁令合并（去重，保留来源）----
    bans = []
    seen = set()
    for a in axes:
        for x in a["禁令"]:
            if x not in seen:
                seen.add(x)
                bans.append({"内容": x, "来自": f"{a['轴名']}·{a['取值名']}"})

    # ---- 2. 变形按优先级排序 ----
    mods = []
    for a in axes:
        if not a["调制"]:
            continue
        sensitive = a["轴id"] in (b.get("mod", {}).get("敏感性") or [])
        mods.append({
            "轴": a["轴id"], "轴名": a["轴名"], "取值": a["取值名"], "取值id": a["取值id"],
            "本骨架敏感": sensitive,
            "指令": a["调制"],
            "_p": PRIORITY.get(a["轴id"], 9),
        })
    mods.sort(key=lambda m: (m["_p"], not m["本骨架敏感"]))
    for m in mods:
        m.pop("_p", None)

    # ---- 3. 篇幅 ----
    # 多根轴各自放大，纯连乘会失控（ample×shared×watched×extreme = 2.52 倍 → 8800 字）。
    # 用幂次加权收敛：时间压力是篇幅的直接决定者（权 0.7），其余轴共同（权 0.3）。
    lv = next((x for x in tiers["档"] if x["档"] == level), None)
    base = parse_len(lv["篇幅"]) if lv else None
    tp_factor = 1.0
    others = 1.0
    for a in axes:
        if a["轴id"] == "time_pressure":
            tp_factor = a["篇幅系数"]
        else:
            others *= a["篇幅系数"]
    raw = (tp_factor ** 0.7) * (others ** 0.3)
    factor = max(0.55, min(1.6, raw))          # 硬夹：任何组合都不超过 ±60%/‑45%
    if base:
        lo, hi = int(base[0] * factor), int(base[1] * factor)
        detail = f"基数 {base[0]}-{base[1]} × 系数 {factor:.2f}"
        if abs(factor - (tp_factor * others)) > 0.05:
            detail += f"（原始连乘 {tp_factor*others:.2f}，已收敛）"
        length = f"{lo}-{hi} 字（{detail}）"
    else:
        length = "未定"

    # ---- 4. 组合指纹（去重的钥匙）----
    fp = "|".join([b["id"]] + [f"{a['轴id']}={a['取值id']}" for a in axes])

    # ---- 5. 骨架本身的结构约束 ----
    md = b.get("mod", {})
    structure = {
        "节拍数": len(b["beats"]),
        "节拍可压缩": md.get("节拍可压缩", False),
        "注意力方向": md.get("注意力方向", "未标注"),
        "本骨架敏感轴": md.get("敏感性", []),
    }

    # 节拍可压缩 且 时间紧迫 → 提示压缩
    tips = []
    if structure["节拍可压缩"] and axes_given.get("time_pressure") in ("tight", "interrupted", "紧迫", "会被打断"):
        tips.append(f"本骨架 {structure['节拍数']} 拍可压缩：把最后一拍切在最高点，不写完成")
    if structure["节拍可压缩"] is False and axes_given.get("time_pressure") in ("tight", "紧迫"):
        tips.append("本骨架节拍不可压缩——改用「截断最后一个落点」而不是减少节拍数")

    return {
        "ok": True,
        "骨架": {"id": b["id"], "名": b["name"], "级别": b["level"],
                 "一句话": b["one_line"], "落点": b["beats"],
                 "反例": b["negative"], "适用": b.get("fit_when", []),
                 "不适用": b.get("avoid_when", [])},
        "结构": structure,
        "轴": [{k: v for k, v in a.items() if k not in ("调制", "适配骨架")} for a in axes],
        "变形": mods,
        "禁令": bans,
        "提示": tips,
        "篇幅": length,
        "篇幅系数": round(factor, 3),
        "组合指纹": fp,
        "档": {"档": level, "名": lv["名"] if lv else "", "特征": lv.get("特征") if lv else ""},
    }


def render(r):
    if not r.get("ok"):
        return f"❌ {r.get('error')}\n可选：{r.get('可选项')}"
    L = []
    L.append("=" * 64)
    L.append(f"■ 骨架：{r['骨架']['名']}（{r['骨架']['级别']}类，{r['结构']['节拍数']} 拍）")
    L.append(f"  {r['骨架']['一句话']}")
    L.append(f"  注意力方向：{r['结构']['注意力方向']}")
    L.append("=" * 64)
    L.append("")
    L.append("【必须兑现的落点（结构骨架，不含变形）】")
    for i, x in enumerate(r["骨架"]["落点"], 1):
        L.append(f"  {i}. {x}")
    L.append("")
    L.append("【本场变形 —— 同一个骨架，不同条件长成不同的戏】")
    for m in r["变形"]:
        star = "★" if m["本骨架敏感"] else " "
        L.append(f" {star} {m['轴名']}·{m['取值']}{'（本骨架核心敏感）' if m['本骨架敏感'] else ''}")
        for x in m["指令"]:
            L.append(f"      · {x}")
    L.append("")
    if r["禁令"]:
        L.append("【硬禁令（不是建议，出现即不合格）】")
        for b in r["禁令"]:
            L.append(f"  ✖ {b['内容']}   ← {b['来自']}")
        L.append("")
    if r["提示"]:
        L.append("【结构提示】")
        for t in r["提示"]:
            L.append(f"  ▸ {t}")
        L.append("")
    L.append(f"【写坏的样子】{r['骨架']['反例']}")
    L.append(f"【篇幅】{r['篇幅']}")
    L.append(f"【组合指纹】{r['组合指纹']}")
    return "\n".join(L)


def selftest():
    """自测：证明「同骨架 + 不同因素 = 不同施工图」"""
    tests = [
        # (说明, 骨架, 因素, 档)
        ("厨房·岳父快下班", "three_fold",
         {"time_pressure": "tight", "crowd": "solo", "exposure": "half", "darkness": "normal"}, 2),
        ("厨房·整个下午", "three_fold",
         {"time_pressure": "ample", "crowd": "solo", "exposure": "closed", "darkness": "normal"}, 2),
        ("餐厅·客人不知情·共享", "double_line",
         {"time_pressure": "normal", "crowd": "shared", "exposure": "half", "darkness": "transgressive"}, 1),
        ("宴席·桌上转盘·极端", "center_stage",
         {"time_pressure": "ample", "crowd": "shared", "exposure": "displayed", "darkness": "extreme"}, 3),
    ]
    ok = True
    fps = []
    for name, bone, f, lv in tests:
        r = compose(bone, f, lv)
        if not r["ok"]:
            print("FAIL", name, r.get("error"))
            ok = False
            continue
        fps.append(r["组合指纹"])
        print(f"\n{'—' * 60}\n【{name}】\n{'-' * 60}")
        print(render(r))
    uniq = len(set(fps)) == len(fps)
    print(f"\n{'=' * 64}")
    print(f"自测：{len(tests)} 组，组合指纹 {'各不相同 ✅' if uniq else '有重复 ❌'}")
    print(f"骨架数：{len({t[1] for t in tests})}")
    return ok and uniq


def main():
    ap = argparse.ArgumentParser(description="场景推理器 · 调制器")
    ap.add_argument("--bone", help="骨架 id 或中文名")
    ap.add_argument("--time", dest="time_pressure", default="normal",
                    help="时间压力 ample充裕/normal正常/tight紧迫/interrupted会被打断")
    ap.add_argument("--crowd", default="solo",
                    help="人数 solo/one_many/many_one/shared/orgy")
    ap.add_argument("--exp", dest="exposure", default="closed",
                    help="公开度 closed/half/seen/watched/displayed")
    ap.add_argument("--pain", default="none")
    ap.add_argument("--dark", dest="darkness", default="normal",
                    help="黑暗度 normal/transgressive/extreme")
    ap.add_argument("--level", type=int, default=2)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()

    if a.selftest:
        sys.exit(0 if selftest() else 1)

    if not a.bone:
        ap.error("需要 --bone（或用 --selftest）")

    r = compose(a.bone, {"time_pressure": a.time_pressure, "crowd": a.crowd,
                         "exposure": a.exposure, "darkness": a.darkness, "pain": a.pain}, a.level)
    print(json.dumps(r, ensure_ascii=False, indent=2) if a.json else render(r))


if __name__ == "__main__":
    main()
