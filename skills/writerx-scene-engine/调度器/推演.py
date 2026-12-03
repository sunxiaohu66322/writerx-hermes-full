#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
场景推理器 · 推演器（v4 第三层）

三层结构：
    第一层  骨架    定「结构原型」（有限）
    第二层  因素    定「这一场的形态」（4 根轴推球）
    第三层  意外    定「这一场凭什么和上一次不一样」（本文件）

核心区别（这决定了它是调度器还是推演器）：
    调度器 = 查表：条件 A → 写法 B
    推演器 = 给条件 + 加一个意外 → 算出「必然往下会发生什么」→ 写法由这条链推出来

用法：
    python 推演.py --type full --rel mother_in_law --where 厨房 --level 2
    python 推演.py --type full --rel mother_in_law --where 厨房 --level 2 --event wife_comes_home
    python 推演.py --list
    python 推演.py --selftest
"""
import argparse
import json
import os
import random
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "数据")
LOG = os.path.join(ROOT, "日志")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from 调制 import compose as _compose
except Exception:
    _compose = None


def load(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return json.load(f)


# ---------- 匹配 ----------
def _hit(rule_val, actual):
    """支持 "*" 通配、单值、列表"""
    if not rule_val:
        return True
    if rule_val == ["*"] or rule_val == "*":
        return True
    vals = rule_val if isinstance(rule_val, list) else [rule_val]
    if "*" in vals:
        return True
    return actual in vals


def matches(ev, ctx):
    """事件是否适配当前上下文"""
    rule = ev.get("触发", {})
    if not _hit(rule.get("关系"), ctx.get("rel")):
        return False
    if not _hit(rule.get("场所"), ctx.get("where")):
        return False
    if not _hit(rule.get("crowd"), ctx.get("crowd")):
        return False
    if not _hit(rule.get("exposure"), ctx.get("exp")):
        return False
    if not _hit(rule.get("time_pressure"), ctx.get("time")):
        return False
    return True


# ---------- 历史（就近避开） ----------
EV_HIST = os.path.join(LOG, "事件历史.json")


def load_ev_hist():
    if not os.path.exists(EV_HIST):
        return []
    try:
        with open(EV_HIST, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []


def save_ev_hist(h):
    os.makedirs(LOG, exist_ok=True)
    with open(EV_HIST, "w", encoding="utf-8") as f:
        json.dump(h[-50:], f, ensure_ascii=False, indent=2)


# ---------- 选事件 ----------
def pick(ctx, lib=None, use_history=True, rng=None):
    """按场景筛 → 就近避开 → 加权抽一个。这一步可以真随机，因为选哪个意外都是对的。"""
    lib = lib or load("意外事件.json")
    rng = rng or random
    cands = [e for e in lib["事件"] if matches(e, ctx)]
    if not cands:
        return None, "无适配事件（触发条件过严）"

    recent = [h.get("event") for h in load_ev_hist()[-3:]] if use_history else []
    pool = [e for e in cands if e["id"] not in recent]
    note = ""
    if not pool:
        pool = cands
        note = "（全部事件最近都用过，放开去重）"

    weights = [max(1, e.get("weight", 2)) for e in pool]
    ev = rng.choices(pool, weights=weights, k=1)[0]
    return ev, note


# ---------- 轴名对照（库里用全名，上下文用短名，必须能互相翻译） ----------
AX_ALIAS = {
    "time_pressure": "time",
    "crowd": "crowd",
    "exposure": "exp",
    "dark": "dark",
    # 2026-10-29 补：库里有这两根轴的全名，此前 canonical 翻译不到，硬前提与调制会漏判
    "darkness": "dark",
    "partner_stance": "partner",
}
AX_ALIAS_BACK = {v: k for k, v in AX_ALIAS.items()}


def canon(ax_name):
    """全名 → 上下文短名"""
    return AX_ALIAS.get(ax_name, ax_name)


# ---------- 应用事件：改轴 ----------
def apply_to_context(ctx, ev):
    """事件改变轴。返回 (新上下文, 变更明细)。库里写全名，上下文用短名，这里负责翻译。"""
    new = dict(ctx)
    changes = []
    for k, v in (ev.get("改轴") or {}).items():
        key = canon(k)
        old = new.get(key)
        if old != v:
            new[key] = v
            changes.append((ax_name_display(k), old, v))
    return new, changes


def ax_name_display(k):
    return k


# ---------- 轴联动（一根轴变了，另一根必须跟着变，否则逻辑矛盾） ----------
# 例：公开度变成「有人看」，知情结构就不可能还是「没人」——
#     不同步改，骨架的硬前提会把正确骨架全踢掉（实测过：double_line 被误杀）
COUPLING = {
    ("exp", "watched"): [("witness", "present_aware")],
    ("exp", "displayed"): [("witness", "present_aware")],
    ("time", "interrupted"): [],          # 被打断不代表有人看见，不联动
    ("dark", "extreme"): [("exp", "private")],   # 越黑越要私密，公开与极端黑暗互斥
}


def couple(new_ctx, changes, explicit_witness=False):
    """应用联动，返回额外变更明细"""
    extra = []
    changed_ax = {canon(c[0]) if c[0] in AX_ALIAS_BACK else c[0] for c in changes}
    for (ax, val), subs in COUPLING.items():
        if new_ctx.get(canon(ax)) != val:
            continue
        for (k, v) in subs:
            if k == "witness" and explicit_witness:
                continue
            if new_ctx.get(k) != v:
                extra.append((k, new_ctx.get(k), v))
                new_ctx[k] = v
    return new_ctx, extra


# ---------- 骨架重算 ----------
def rerank_skulls(ctx, skeleton_lib=None):
    """事件后重算骨架：用骨架倾向 + 轴适配做加权排序（不抽签，给排序）"""
    sk = skeleton_lib or load("骨架.json")
    items = sk["骨架"] if isinstance(sk, dict) and "骨架" in sk else sk
    prefer = set(ctx.get("_prefer_skulls") or [])

    scored = []
    for s in items:
        sid = s.get("id")
        score = 1.0
        why = []
        if sid in prefer:
            score += 3.0
            why.append("事件倾向")
        # 硬前提不满足的直接踢（注意：库里写全名 exposure，上下文是 exp，必须翻译）
        hard = s.get("硬前提") or {}
        ok = True
        for k, allowed in hard.items():
            allowed = allowed if isinstance(allowed, list) else [allowed]
            if ctx.get(canon(k)) not in allowed:
                ok = False
                break
        if not ok:
            continue
        # 时间压力适配加分
        mod = s.get("mod") or {}
        sens = mod.get("敏感") or []
        if "time_pressure" in sens and ctx.get("time"):
            score += 0.3
        scored.append((sid, round(score, 2), why, s.get("名", "")))

    scored.sort(key=lambda x: -x[1])
    return scored[:6]


# ---------- 推演：把因果链展开 ----------
def predict(ev, ctx, mod_result=None):
    """这是「推演」的本体：不止给标签，还给一条往下必然发生的链。"""
    lines = []
    lines.append(f"【意外】{ev['名']} —— {ev.get('一句话','')}")
    lines.append("")
    lines.append("【必然往下会怎样】（按顺序，改顺序就失真）")
    for i, step in enumerate(ev.get("必然后果") or [], 1):
        lines.append(f"  {i}. {step}")
    if ev.get("写作提示"):
        lines.append("")
        lines.append(f"【这一场最容易写砸的地方】{ev['写作提示']}")
    return "\n".join(lines)


# ---------- 主流程 ----------
def 推演(ctx, event_id=None, use_history=True, rng=None, verbose=True):
    """完整推演：选事件 → 改轴 → 重算骨架 → 展开因果链"""
    lib = load("意外事件.json")

    if event_id:
        ev = next((e for e in lib["事件"] if e["id"] == event_id), None)
        if not ev:
            return {"ok": False, "error": f"找不到事件 {event_id}",
                    "可用": [e["id"] for e in lib["事件"]]}
        note = "（指定）"
    else:
        ev, note = pick(ctx, lib, use_history, rng)
        if not ev:
            return {"ok": False, "error": note,
                    "可用": [e["id"] for e in lib["事件"] if matches(e, ctx)]}

    # 记历史
    h = load_ev_hist()
    h.append({"event": ev["id"], "ctx": {k: ctx.get(k) for k in ("rel", "where", "crowd", "exp", "time")}})
    save_ev_hist(h)

    # 改轴
    new_ctx, changes = apply_to_context(ctx, ev)
    # 轴联动：公开度变了，知情结构要跟着变
    explicit_witness = bool(ctx.get("witness") and ctx["witness"] != "none")
    new_ctx, extra = couple(new_ctx, changes, explicit_witness)
    changes = changes + extra
    new_ctx["_prefer_skulls"] = ev.get("骨架倾向") or []
    n_change = len(changes)      # 自测断言用（联动会加条数）

    # 重算骨架
    ranked = rerank_skulls(new_ctx)

    # 调制层重算
    # 2026-10-29 修复：compose() 的签名是 (bone_id, axes_given, level)，
    # 此前只传了一个 ctx，必然 TypeError → 「推演意外」永远拿不到调制参数。
    # 这里按「重算后的头名骨架 + 新轴 + 本场档位」正确调用（与 选场.py 一致）。
    mod_out = None
    if _compose:
        try:
            _top = ranked[0][0] if ranked else ""
            _axes = {}
            for _fk in ("time_pressure", "crowd", "exposure", "darkness",
                        "pain", "partner_stance", "era"):
                _axes[_fk] = new_ctx.get(canon(_fk))
            mod_out = _compose(_top, _axes, int(new_ctx.get("level", 2) or 2))
        except Exception as e:
            mod_out = {"error": "%s: %s" % (type(e).__name__, e)}

    result = {
        "ok": True,
        "event": {"id": ev["id"], "名": ev["名"], "一句话": ev.get("一句话", ""), "note": note},
        "轴变更": [{"轴": k, "从": o, "到": v} for k, o, v in changes],
        "新上下文": {k: v for k, v in new_ctx.items() if not k.startswith("_")},
        "骨架排序": [{"id": a, "置信": b, "理由": c, "名": d} for a, b, c, d in ranked],
        "因果链": ev.get("必然后果") or [],
        "写砸点": ev.get("写作提示", ""),
        "调制": mod_out,
    }
    return result


def render(r):
    """人读版"""
    if not r.get("ok"):
        return f"❌ {r.get('error')}\n可用：{r.get('可用')}"

    ev = r["event"]
    out = []
    out.append("=" * 60)
    out.append(f"【意外】{ev['名']}{ev['note']}")
    if ev.get("一句话"):
        out.append(f"        {ev['一句话']}")
    out.append("=" * 60)

    if r["轴变更"]:
        out.append("")
        out.append("【轴被推了一把】")
        names = {"time_pressure": "时间", "crowd": "人数", "exposure": "公开", "dark": "黑暗"}
        for c in r["轴变更"]:
            out.append(f"  {names.get(c['轴'], c['轴'])}：{c['从']} → {c['到']}")

    out.append("")
    out.append("【必然往下会怎样】（顺序不能改，改了就失真）")
    for i, step in enumerate(r["因果链"], 1):
        out.append(f"  {i}. {step}")

    if r.get("写砸点"):
        out.append("")
        out.append(f"【最容易写砸】{r['写砸点']}")

    out.append("")
    out.append("【重算后的骨架候选】（不是抽签，是排序）")
    for s in r["骨架排序"][:4]:
        mark = "★" if s["理由"] else " "
        out.append(f" {mark} {s['id']:<14} {s['名']:<8} 置信 {s['置信']}  {'/'.join(s['理由']) or '无加成'}")

    if r.get("调制"):
        m = r["调制"]
        if isinstance(m, dict) and not m.get("error"):
            out.append("")
            out.append("【调制结果】")
            for k in ("篇幅", "节拍", "禁令"):
                if m.get(k):
                    v = m[k]
                    if isinstance(v, list):
                        out.append(f"  {k}：")
                        for x in v:
                            out.append(f"    · {x}")
                    else:
                        out.append(f"  {k}：{v}")
    out.append("")
    return "\n".join(out)


# ---------- 自测 ----------
def selftest():
    ok = 0
    fail = 0

    def chk(name, cond, extra=""):
        nonlocal ok, fail
        if cond:
            ok += 1
            print(f"  ✅ {name}")
        else:
            fail += 1
            print(f"  ❌ {name} {extra}")

    print("推演器自测")
    lib = load("意外事件.json")
    chk("事件库可读", len(lib["事件"]) >= 10, f"共 {len(lib['事件'])} 条")

    # 触发条件匹配
    ctx = {"rel": "mother_in_law", "where": "厨房", "crowd": "pair", "exp": "private", "time": "ample"}
    cands = [e for e in lib["事件"] if matches(e, ctx)]
    chk("厨房+岳母 有适配事件", len(cands) >= 3, f"{len(cands)} 条")
    chk("厨房+岳母 含「妻子回来」", any(e["id"] == "wife_comes_home" for e in cands))

    # 无关场景不该出「妻子回来」
    ctx2 = {"rel": "stranger", "where": "办公室", "crowd": "pair", "exp": "private", "time": "normal"}
    cands2 = [e for e in lib["事件"] if matches(e, ctx2)]
    chk("陌生人在办公室 不出「妻子回来」",
        not any(e["id"] == "wife_comes_home" for e in cands2), f"出了 {len(cands2)} 条")

    # 改轴
    ev = next(e for e in lib["事件"] if e["id"] == "wife_comes_home")
    new_ctx, changes = apply_to_context(ctx, ev)
    chk("妻子回来 改轴 ≥3 根（含联动）", len(changes) >= 3, str(changes))
    chk("crowd 变成 audience", new_ctx["crowd"] == "audience")
    chk("exposure 变成 watched", new_ctx["exp"] == "watched")
    chk("时间变成 interrupted", new_ctx["time"] == "interrupted")

    # 因果链
    chk("因果链至少 3 步", len(ev["必然后果"]) >= 3, f"{len(ev['必然后果'])} 步")

    # 重算骨架
    new_ctx["_prefer_skulls"] = ev["骨架倾向"]
    ranked = rerank_skulls(new_ctx)
    chk("重算出骨架排序", len(ranked) > 0)
    chk("事件倾向的骨架排第一", ranked[0][0] in ev["骨架倾向"], f"第一名是 {ranked[0][0]}")

    # 完整推演
    r = 推演(dict(ctx), event_id="wife_comes_home", use_history=False)
    chk("完整推演 ok", r.get("ok") is True)
    chk("推演带因果链", len(r.get("因果链") or []) >= 3)
    chk("推演带轴变更", len(r.get("轴变更") or []) >= 3)
    chk("推演带骨架排序", len(r.get("骨架排序") or []) > 0)

    # 随机挑选不重复
    seen = set()
    for _ in range(12):
        e, _n = pick(ctx, lib, use_history=True)
        seen.add(e["id"])
    chk("连抽 12 次不止 1 种事件", len(seen) >= 2, f"出了 {len(seen)} 种")

    print(f"\n结果：{ok} 通过 / {fail} 失败")
    return fail == 0


def main():
    ap = argparse.ArgumentParser(description="场景推演器：意外 → 轴变更 → 骨架重算 → 因果链")
    ap.add_argument("--type", default="full")
    ap.add_argument("--rel", default="couple")
    ap.add_argument("--stage", default="已确立")
    ap.add_argument("--where", default="私密")
    ap.add_argument("--temp", type=int, default=2)
    ap.add_argument("--goal", default="给满足")
    ap.add_argument("--level", type=int, default=2)
    ap.add_argument("--baseline", default="W1")
    ap.add_argument("--witness", default="none")
    ap.add_argument("--time", default="normal")
    ap.add_argument("--crowd", default="pair")
    ap.add_argument("--exp", default="private")
    ap.add_argument("--dark", default="normal")
    ap.add_argument("--event", help="指定意外事件 id；不给则自动挑")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()

    if a.selftest:
        sys.exit(0 if selftest() else 1)

    lib = load("意外事件.json")
    if a.list:
        print(f"意外事件库（{len(lib['事件'])} 条）\n")
        for e in lib["事件"]:
            trig = e.get("触发", {})
            cond = " ".join(f"{k}={v}" for k, v in trig.items())
            print(f"  {e['id']:<22} {e['名']:<18} 权重{e.get('weight',2)}  [{cond}]")
        return

    ctx = {
        "type": a.type, "rel": a.rel, "stage": a.stage, "where": a.where,
        "temp": a.temp, "goal": a.goal, "level": a.level,
        "baseline": a.baseline, "witness": a.witness,
        "time": a.time, "crowd": a.crowd, "exp": a.exp, "dark": a.dark,
    }
    r = 推演(ctx, event_id=a.event)
    print(json.dumps(r, ensure_ascii=False, indent=2) if a.json else render(r))


if __name__ == "__main__":
    main()
