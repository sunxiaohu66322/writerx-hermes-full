#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
场景推理器 · 选择器
五步排除 + 最后抽签。顺序不可反（见 原则.md 原则 6）。

用法：
  python 选场.py --type full --rel mother_son --stage 已确立 --where 私密 --temp 3 --goal 给满足 --level 2
  python 选场.py --type full --rel couple --stage 已确立 --where 私密 --temp 2 --goal 给满足 --level 2 --history
  python 选场.py --list            # 列出全部可选参数
"""
import argparse
import json
import os
import random
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "数据")
LOG = os.path.join(ROOT, "日志")

# v3：调制层（第二层）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from 调制 import compose as _compose, render as _render_mod
except Exception:                                    # 单独拷走本文件时也不崩
    _compose = None
    _render_mod = None

# ---------- 加载 ----------
def load(name):
    p = os.path.join(DATA, name)
    with open(p, encoding="utf-8") as f:
        return json.load(f)

def load_all():
    return {
        "骨架": load("骨架.json"),
        "场景": load("场景类型.json"),
        "强度": load("强度档.json"),
        "门槛": load("门槛.json"),
        "关系": load("关系.json"),
        "红线": load("负面红线.json"),
        "引擎": load("描写引擎.json"),
        # v5 修复：v2 加了世界基线维度却漏在这里没加载 —— 导致「世界基线」内容永远是空的，
        # 只有 BASELINE_LEN_FACTOR 的硬编码系数在起作用（篇幅对、内容全丢）
        "世界基线": load("世界基线.json"),
    }

# ---------- 历史 ----------
HIST_PATH = os.path.join(LOG, "历史.json")

def load_hist():
    if not os.path.exists(HIST_PATH):
        return []
    try:
        with open(HIST_PATH, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []

def save_hist(h):
    os.makedirs(LOG, exist_ok=True)
    with open(HIST_PATH, "w", encoding="utf-8") as f:
        json.dump(h[-50:], f, ensure_ascii=False, indent=2)

# ---------- 映射表（原则 6 的第 1、2、4、5 步） ----------
# 场所 -> 允许的骨架；不在表里的骨架视为允许
WHERE_BAN = {
    "车内": {"crosscut", "rotation"},          # 空间窄，两条线/多人不成立
    "公开": {"slow_mo", "rotation", "command_chain"},
    "半公开": {"rotation", "command_chain"},
    "办公室": {"rotation", "crosscut"},
    "床上": {"interrupt"},                      # 私密安全空间，没人会来
    "私密": {"interrupt"},
}

# 关系阶段 -> 禁止的骨架
STAGE_BAN = {
    "陌生": {"dialogue", "slow_mo", "command_chain", "rotation", "three_fold"},
    "熟人": {"command_chain", "rotation"},
    "朋友": {"command_chain", "rotation"},
    "暧昧": {"command_chain", "rotation", "aftermath"},
    "已确立": set(),
    "质变后": set(),
}

# 目标 -> 允许的收束意象（用于挑 beats 的最后一条）
GOAL_PREFER = {
    # v10.1 扩池：原每个目标只挂 4-6 个骨架，与场景白名单求交后常只剩 1 个
    # （实测「留悬念」在张力对峙里 8/8 全落 dialogue = 44%）。目标应"优先"不该"锁死"。
    "留悬念": {"interrupt", "flashback", "conseq_first", "witness", "object", "dialogue",
             "gaze_sweep", "double_line", "mirror", "ladder_dialogue", "edge_of_time", "aftermath"},
    "给满足": {"slow_mo", "three_fold", "pov_switch", "rotation", "ladder_dialogue",
             "object", "command_chain", "center_stage", "offering", "commodity", "mute_gaze"},
    "推进关系": {"mirror", "dialogue", "pov_switch", "crosscut", "ladder_dialogue",
             "double_line", "witness", "gaze_sweep", "aftermath", "interrupt"},
    "埋伏笔": {"object", "daily_action", "witness", "aftermath", "conseq_first",
             "gaze_sweep", "dialogue", "edge_of_time", "flashback", "double_line"},
}

# 温度 -> 偏好
TEMP_PREFER = {
    0: {"aftermath", "conseq_first", "witness", "daily_action", "tension", "object"},
    1: {"interrupt", "object", "dialogue", "daily_action", "three_fold"},
    2: {"three_fold", "slow_mo", "pov_switch", "mirror"},
    3: {"slow_mo", "command_chain", "rotation", "mirror", "three_fold"},
}


# 世界基线 -> 骨架偏好（v2 新增；不改五步排除逻辑，只加权与提示）
BASELINE_PREFER = {
    "W0": {"interrupt", "object", "double_line", "gaze_sweep", "ladder_dialogue", "dialogue"},
    "W1": {"three_fold", "slow_mo", "interrupt", "object", "dialogue"},
    "W2": {"mirror", "command_chain", "pov_switch", "crosscut", "ladder_dialogue"},
    "W3": {"mirror", "command_chain", "group_still", "pov_switch", "aftermath"},
}

# 世界基线 -> 篇幅系数（严苛世界同等档位要写得更细，因为一个动作就是一场戏）
BASELINE_LEN_FACTOR = {"W0": 1.6, "W1": 1.0, "W2": 0.8, "W3": 0.7}

# 知情结构 -> 允许/禁止的骨架（v2 新增）
WITNESS_RULES = {
    "none": {"ban": {"double_line"}, "prefer": {"three_fold", "slow_mo", "mirror", "aftermath", "gaze_sweep"}},
    "may_come": {"ban": set(), "prefer": {"interrupt", "object", "dialogue"}},
    "present_unaware": {"ban": set(), "prefer": {"double_line", "dialogue", "object", "gaze_sweep"}},
    "present_aware": {"ban": set(), "prefer": {"group_still", "rotation", "mirror", "command_chain"}},
}


def make_ctx_fp(scene_type, rel, stage, where, temp, goal, level, baseline, witness, factors):
    """条件指纹：不含骨架 id。同样的条件第二次出现时，用它避开上次用过的骨架。"""
    parts = [str(scene_type), str(rel), str(stage), str(where), f"t{temp}",
             str(goal), f"L{level}", str(baseline), str(witness)]
    for k in ("time_pressure", "crowd", "exposure", "darkness", "pain", "partner_stance"):
        parts.append(f"{k}={factors.get(k, '-')}")
    return "|".join(parts)


def select(scene_type, rel, stage, where, temp, goal, level, hist=None, verbose=False,
           do_draw=True, baseline=None, witness=None, factors=None):
    """
    factors: {"time_pressure":..., "crowd":..., "exposure":..., "darkness":..., "pain":...}
             v3 新增 4 轴，v6 新增 pain（肉体强度）。缺失的轴按 因素.json 的默认值。
    """
    # ── v8：氛围镜独立入口 ────────────────────────────────────────────────
    # 氛围镜不需要床戏条件（人数 / 公开度 / 伴侣立场 / 人数），所以它在五步排除之前就分流。
    # type=ambient 或 ambient:<类别id> 走这里；**其余任何类型的行为一字不变**。
    _st = str(scene_type or "")
    if _st == "ambient" or _st.startswith("ambient:"):
        try:
            from 氛围镜 import select_ambient
        except Exception as _e:                      # 模块缺失也不许把老流程带塌
            return {"ok": False, "error": f"氛围镜模块不可用：{_e}"}
        _kind = _st.split(":", 1)[1].strip() if ":" in _st else None
        _f = factors or {}
        return select_ambient(
            kind=_kind or _f.get("kind"),
            rel=rel, baseline=baseline or "W1", level=level, where=where,
            position=_f.get("position"),
            hist=hist, do_draw=do_draw,
        )

    D = load_all()
    hist = hist if hist is not None else load_hist()
    reasons = []
    baseline = (baseline or "W1").upper()
    if baseline not in ("W0", "W1", "W2", "W3"):
        baseline = "W1"
    factors = factors or {}
    # v6 硬上限：肉体强度只到 marked。肢体残疾/器官损伤/永久毁伤不在本库范围，直接拒绝。
    _pain = str(factors.get("pain", "none"))
    PAIN_ALLOWED = ("none", "mild", "marked")
    if _pain not in PAIN_ALLOWED:
        raise ValueError(
            f"肉体强度取值 {_pain!r} 超出本库上限（允许 {PAIN_ALLOWED}）。"
            "本库上限为 marked：打乳钉/纹身/拍击/持续痛感；"
            "肢体残疾、器官损伤、永久毁伤不在范围内。"
        )
    FAC = None
    try:
        FAC = load("因素.json")
    except Exception:
        FAC = None

    # 0. 场景类型
    cat = next((c for c in D["场景"]["类别"] if c["id"] == scene_type), None)
    if cat is None:
        cid = {c["name"]: c for c in D["场景"]["类别"]}
        cat = cid.get(scene_type)
    if cat is None:
        return {"ok": False, "error": f"未知场景类型：{scene_type}",
                "可选项": [c["id"] for c in D["场景"]["类别"]]}

    pool = set(cat["可用骨架"])
    pool0 = set(cat["可用骨架"])          # v3：最初候选池，供全空时回退
    reasons.append(f"场景「{cat['name']}」候选骨架 {len(pool)} 个：{sorted(pool)}")

    # 档位匹配：骨架 level 与 intensity 都要装得下
    by_id = {s["id"]: s for s in D["骨架"]["骨架"]}
    def level_ok(sid):
        s = by_id.get(sid)
        if not s:
            return False
        return level in s.get("intensity", [])

    drop = {sid for sid in pool if not level_ok(sid)}
    if drop:
        pool -= drop
        reasons.append(f"档位 {level} 淘汰 {len(drop)} 个：{sorted(drop)}")

    # 0b. v3b：骨架「硬前提」过滤 —— fit_when 只是说明，这一条才真拦
    # 例：献祭展演必须有第三方在场；中心展台必须被看见/被展示；失语凝视必须在越界以上。
    AXIS_DEFAULT = {}
    if FAC:
        for ax in FAC["轴"]:
            AXIS_DEFAULT[ax["id"]] = ax.get("默认")

    def req_ok(sid):
        s = by_id.get(sid)
        if not s:
            return False
        req = s.get("硬前提") or {}
        for axis, allowed in req.items():
            got = factors.get(axis) or AXIS_DEFAULT.get(axis)
            if got is None:            # 既没传也没默认 → 不因此淘汰
                continue
            if str(got) not in allowed:
                return False
        return True

    drop_req = {sid for sid in pool if not req_ok(sid)}
    if drop_req:
        pool -= drop_req
        reasons.append(f"⓪ 硬前提不满足，淘汰 {len(drop_req)} 个：{sorted(drop_req)}")

    # 1. 场所过滤
    ban = WHERE_BAN.get(where, set())
    d1 = pool & ban
    if d1:
        pool -= d1
        reasons.append(f"① 场所「{where}」淘汰：{sorted(d1)}")

    # 1b. 知情结构过滤（v2 新增）
    witness = (witness or "none").lower()
    wr = WITNESS_RULES.get(witness)
    if wr:
        dw = pool & wr["ban"]
        if dw:
            pool -= dw
            reasons.append(f"①b 知情结构「{witness}」淘汰：{sorted(dw)}")

    # 2. 关系阶段过滤
    ban2 = STAGE_BAN.get(stage, set())
    d2 = pool & ban2
    if d2:
        pool -= d2
        reasons.append(f"② 阶段「{stage}」淘汰：{sorted(d2)}")

    # 3. 近 3 场去重
    recent = [h["骨架"] for h in hist[-3:] if "骨架" in h]
    d3 = pool & set(recent)
    if d3:
        pool -= d3
        reasons.append(f"③ 近 3 场用过，淘汰：{sorted(d3)}")

    # 3b. v3 同条件指纹去重 —— 「同样条件配出同样骨架」的真正解法
    #     同一组条件（含 4 根新轴）历史上用过哪些骨架，这一轮就避开。
    #     候选被全部杀光时才允许重复，并在理由里说明。
    ctx_fp = make_ctx_fp(cat["id"], rel, stage, where, temp, goal, level, baseline, witness, factors)
    used_bones = {h["骨架"] for h in hist if h.get("条件指纹") == ctx_fp}
    if used_bones:
        d3b = pool & used_bones
        if d3b and len(d3b) < len(pool):
            pool -= d3b
            reasons.append(f"③b 同条件已用过 {sorted(d3b)}，本轮避开（指纹 {ctx_fp[:28]}…）")
        elif d3b:
            reasons.append(f"③b ⚠ 同条件下 {len(pool)} 个候选全都用过，本轮允许重复（已到该条件的骨架上限）")

    # 4. 目标过滤（软过滤：先只留下目标偏好的，若空则回退）
    prefer4 = GOAL_PREFER.get(goal, set())
    hard = pool & prefer4
    if hard:
        reasons.append(f"④ 目标「{goal}」优先：{sorted(hard)}（其余 {len(pool - hard)} 个降为备选）")
        pool_ranked = list(hard)
        backup = list(pool - hard)
    else:
        reasons.append(f"④ 目标「{goal}」无匹配，保留全部")
        pool_ranked = list(pool)
        backup = []

    # 5. 温度打平（v2：叠加基线偏好与知情结构偏好；v3：再叠加 4 根调制轴的适配骨架）
    prefer5 = set(TEMP_PREFER.get(temp, set()))
    prefer5 |= BASELINE_PREFER.get(baseline, set())
    if wr:
        prefer5 |= wr["prefer"]

    axis_prefer = set()
    axis_note = []
    if FAC:
        for ax in FAC["轴"]:
            want = str(factors.get(ax["id"], ax.get("默认")))
            v = next((x for x in ax["取值"] if x["id"] == want), None) \
                or next((x for x in ax["取值"] if x["名"] == want), None)
            if v and v.get("适配骨架"):
                axis_prefer |= set(v["适配骨架"])
                axis_note.append(f"{ax['名']}·{v['名']}→{len(v['适配骨架'])}个")
    if axis_prefer:
        prefer5 |= axis_prefer
        reasons.append(f"⑤′ 调制轴适配（{'、'.join(axis_note)}）加入偏好池")
    warm = [s for s in pool_ranked if s in prefer5]
    if warm:
        reasons.append(f"⑤ 温度 {temp} + 基线 {baseline} + 知情 {witness} 偏好：{sorted(warm)}")
        finalists = warm
    else:
        finalists = pool_ranked

    # 5a.（v9 引入，v10 修正）调制轴适配骨架 —— 从「一票压制」改为「加权保留」
    # v9 的写法 finalists = axis_hit 会把未命中的骨架全部踢掉。
    # 实测后果（qingmo-4 真实日志）：25 个骨架实际只在 7 个里转，对白推进占注入 44%；
    # 张力对峙扩容后更是变成 物件承载占 100%（axis_hit 与档0池交集只有 object 一个）。
    # 也就是说「一票压制」只是把默认值从 A 换成 B，候选池照样塌缩。
    # v10：命中的权重 ×2、未命中的保留 ×1 —— 谁都下不了场，只有概率差异，抽签才真正有效。
    if axis_prefer:
        axis_hit = [s for s in pool_ranked if s in axis_prefer]
        if axis_hit:
            rest = [s for s in finalists if s not in axis_hit]
            finalists = list(axis_hit) * 2 + rest
            reasons.append(
                f"⑤a 调制轴适配命中 {len(axis_hit)} 个 → {sorted(axis_hit)}（权重 ×2）；"
                f"其余 {len(rest)} 个保留 ×1：{sorted(rest)}"
            )
        else:
            finalists = [s for s in finalists if s in prefer5] or finalists
            reasons.append("⑤a 调制轴适配与候选池无交集 → 保留温度偏好结果")

    # 5b. 定义性骨架（强优先，不再抽签）
    # 理由：有些条件组合只有一种结构能成立，随机抽会抽歪（实测过）。
    # v3：从「只看知情结构」升级为「知情结构 × 公开程度」组合判定。
    #      被展示（displayed）就是中心展台，无论旁边的人知不知情。
    expo = str(factors.get("exposure", "closed"))
    STRONG_PAIRS = {
        ("present_unaware", "half"): "double_line",
        ("present_unaware", "*"): "double_line",
        ("present_aware", "displayed"): "center_stage",
        ("present_aware", "watched"): "group_still",
        ("present_aware", "*"): "group_still",
        ("*", "displayed"): "center_stage",
    }
    strong = (STRONG_PAIRS.get((witness, expo))
              or STRONG_PAIRS.get((witness, "*"))
              or STRONG_PAIRS.get(("*", expo)))
    strong_note = ""
    if strong:
        if strong in finalists:
            finalists = [strong]
            strong_note = f"⑤b 定义性骨架（{witness} × {expo}）→ {strong}（不抽签）"
            reasons.append(strong_note)
        elif strong in pool_ranked:
            finalists = [strong]
            strong_note = f"⑤b 定义性骨架（{witness} × {expo}）强制取 {strong}（跳过温度偏好）"
            reasons.append(strong_note)
        elif strong in pool0:
            finalists = [strong]
            strong_note = f"⑤b 定义性骨架（{witness} × {expo}）跳过过滤直接取 {strong}"
            reasons.append(strong_note)

    # 6. 抽签（只在最后）
    if not finalists:
        if backup:
            finalists = backup
            reasons.append("前五步后为空，回退到目标以外的备选")
        elif pool:
            finalists = sorted(pool)
            reasons.append("⚠ 全部候选被淘汰，回退到过滤后的剩余候选")
        else:
            # v3：完全空池 → 回退到最初候选池（按档位筛一遍更合适），不再直接报错
            # v7 修正：回退只能撤销「软过滤」（去重/目标偏好），**硬前提不许撤销**。
            # 否则会出现「一对一 + 完全私密」却抽到「献祭展演」（必须有第三方）这种自相矛盾的场。
            fallback = {s for s in pool0 if level_ok(s) and req_ok(s)} or set(pool0)
            finalists = sorted(fallback)
            skipped_req = len({s for s in pool0 if level_ok(s)}) - len(fallback)
            reasons.append(
                f"⚠ 条件过严导致候选全空，回退到「档位 + 硬前提」都满足的 {len(finalists)} 个候选"
                + (f"（硬前提仍淘汰 {skipped_req} 个 —— 这一层不撤销，否则会造出自相矛盾的场）" if skipped_req > 0 else "")
            )

    if not finalists:
        return {"ok": False, "error": "无可用骨架（数据可能不全）", "reasons": reasons}

    drawn = random.choice(sorted(finalists)) if (do_draw and len(finalists) > 1) else sorted(finalists)[0]
    if len(finalists) > 1:
        reasons.append(f"⑥ 在 {sorted(finalists)} 中抽签 → {drawn}")
    else:
        reasons.append(f"⑥ 唯一候选 → {drawn}")

    sk = by_id[drawn]

    # 关系：称呼 + 禁忌线
    rel_obj = next((r for r in D["关系"]["关系"] if r["id"] == rel or r["name"] == rel), None)
    if rel_obj is None:
        return {"ok": False, "error": f"未知关系：{rel}", "可选项": [r["id"] for r in D["关系"]["关系"]]}

    # 强度档内容
    lv = next((x for x in D["强度"]["档"] if x["档"] == level), None)

    # v2：世界基线（档位含义随世界改变，篇幅随之伸缩）
    bl = next((b for b in D.get("世界基线", {}).get("基线", []) if b["id"] == baseline), None)
    len_factor = BASELINE_LEN_FACTOR.get(baseline, 1.0)
    len_note = ""
    if lv and lv.get("篇幅"):
        try:
            lo, hi = [int(x) for x in str(lv["篇幅"]).replace("（", "(").split("-")[:2]]
            len_note = f"{int(lo*len_factor)}-{int(hi*len_factor)} 字（基线 {baseline} 系数 {len_factor}）"
        except Exception:
            len_note = lv.get("篇幅", "")
    wi = witness
    wobj = next((w for w in D.get("门槛", {}).get("知情结构", {}).get("四态", []) if w["id"] == wi), None)

    # 描写维度：按档位给建议（每段 2-3 维）
    engine_pref = {
        0: ["skin", "smell", "touch"],
        1: ["touch", "breath", "skin"],
        2: ["touch", "dynamics", "breath", "fluid", "sound"],
        3: ["dynamics", "muscle", "voice_decay", "breath", "sound"],
    }.get(level, ["touch", "breath"])
    dims = [d for d in D["引擎"]["维度"] if d["id"] in engine_pref]

    # v3：调制层 —— 骨架选出来只是「结构原型」，还要按 4 根轴算成今天的形态
    mod = None
    if _compose is not None and FAC:
        try:
            mod = _compose(sk["id"], factors, level,
                           bones=D["骨架"], tiers=D["强度"], factors=FAC)
            if not mod.get("ok"):
                mod = {"ok": False, "error": mod.get("error")}
        except Exception as e:
            mod = {"ok": False, "error": f"调制失败：{e}"}

    result = {
        "ok": True,
        "输入": {"场景": cat["name"], "关系": rel_obj["name"], "阶段": stage,
                 "场所": where, "温度": temp, "目标": goal, "档": level,
                 "基线": baseline, "知情": witness, "因素": factors},
        "选择": {
            "骨架": sk["id"],
            "骨架名": sk["name"],
            "级别": sk["level"],
            "一句话": sk["one_line"],
            "落点": sk["beats"],
            "反例": sk["negative"],
            "适用": sk["fit_when"],
            "不适用": sk["avoid_when"],
        },
        "强度": {
            "档": level,
            "名": lv["名"] if lv else "",
            "篇幅": len_note or (lv["篇幅"] if lv else ""),
            "特征": lv["特征"] if lv else "",
            "禁止": lv["禁止"] if lv else [],
        },
        "世界基线": {
            "id": baseline,
            "名": (bl.get("name") or bl.get("名") or "") if bl else "",
            "定义": (bl.get("定义") or bl.get("definition") or "") if bl else "",
            # 动作映射（"摸脚" → "档 2-3"）就是这个世界里「什么动作算一场戏」，必须带出来
            "写作后果": (bl.get("写作后果")
                        or [f"{k} → {v}" for k, v in (bl.get("动作映射") or {}).items()]) if bl else [],
            "篇幅系数": len_factor,
            "改写规则": D.get("世界基线", {}).get("改写规则") if baseline != "W1" else None,
        },
        "知情结构": {
            "id": wi,
            "名": wobj["名"] if wobj else "",
            "张力": wobj["张力"] if wobj else "",
            "写法": wobj["写法"] if wobj else "",
        },
        "关系": {
            "类型": rel_obj["name"],
            "称呼_她叫他": rel_obj["称呼"]["她叫他"] if "她叫他" in rel_obj["称呼"] else [],
            "称呼_他叫她": rel_obj["称呼"]["他叫她"] if "他叫她" in rel_obj["称呼"] else [],
            "称呼": rel_obj["称呼"],
            "禁忌线": rel_obj["禁忌线"],
            "心理底色": rel_obj["心理底色"],
        },
        "描写维度": [{"名": d["名"], "用法": d["用法"]} for d in dims],
        "调制": mod,
        "条件指纹": ctx_fp,
        "理由链": reasons,
    }

    if verbose:
        save_hist(hist + [{
            "时间": time.strftime("%Y-%m-%d %H:%M:%S"),
            "场景": cat["id"], "骨架": drawn, "档": level,
            "关系": rel_obj["id"], "目标": goal, "温度": temp,
            "基线": baseline, "知情": wi,
            "因素": factors,
            "条件指纹": ctx_fp,
            "组合指纹": (mod or {}).get("组合指纹", ""),
        }])
        result["已记入历史"] = True

    return result


def render(r):
    if not r.get("ok"):
        return f"❌ {r.get('error')}\n可选：{r.get('可选项')}"
    s, sel, lv, rel = r["选择"], r["选择"], r["强度"], r["关系"]
    out = []
    out.append("=" * 60)
    out.append(f"场景：{r['输入']['场景']}　关系：{rel['类型']}（{r['输入']['阶段']}）")
    out.append(f"场所：{r['输入']['场所']}　温度：{r['输入']['温度']}　目标：{r['输入']['目标']}　档：{lv['档']} {lv['名']}")
    bl = r.get("世界基线", {})
    wi = r.get("知情结构", {})
    out.append(f"世界基线：{bl.get('id','')} {bl.get('名','')}　知情结构：{wi.get('id','')} {wi.get('名','')}")
    out.append("=" * 60)
    out.append(f"■ 骨架：{sel['骨架名']}（{sel['级别']}类）")
    out.append(f"  {sel['一句话']}")
    out.append("")
    out.append("■ 必须兑现的落点：")
    for i, b in enumerate(sel["落点"], 1):
        out.append(f"  {i}. {b}")
    out.append("")
    out.append(f"■ 写坏的样子：{sel['反例']}")
    out.append(f"■ 篇幅：{r['强度']['篇幅']}")
    out.append(f"■ 本档禁止：{'、'.join(lv['禁止'])}")
    if wi.get("写法"):
        out.append(f"■ 知情结构要求：{wi['写法']}（张力：{wi.get('张力','')}）")
    if bl.get("写作后果"):
        out.append(f"■ 世界基线后果：{'；'.join(bl['写作后果'])}")
    out.append("")
    out.append(f"■ 称呼（她叫他）：{'、'.join(rel['称呼_她叫他']) or '—'}　（他叫她）：{'、'.join(rel['称呼_他叫她']) or '—'}")
    out.append(f"■ 禁忌线：{'；'.join(rel['禁忌线'])}")
    out.append(f"■ 心理底色：{rel['心理底色']}")
    out.append("")
    out.append("■ 本段挑 2-3 维：")
    for d in r["描写维度"]:
        out.append(f"  · {d['名']}：{d['用法']}")
    out.append("")
    out.append("■ 选择理由（可核对）：")
    for x in r["理由链"]:
        out.append(f"  {x}")

    # v3：调制层施工图（骨架 + 4 根轴的变形 + 硬禁令 + 篇幅）
    mod = r.get("调制")
    if mod and mod.get("ok") and _render_mod is not None:
        out.append("")
        out.append("═" * 64)
        out.append("　以下为「调制后」的施工图 —— 这才是要交给写作器的成品")
        out.append("═" * 64)
        out.append(_render_mod(mod))
        out.append("")
        out.append(f"■ 条件指纹：{r.get('条件指纹','')}")
        out.append("  （同一组条件再次出现时，会自动避开上次用过的骨架）")

    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser(description="场景推理器 · 选择器")
    ap.add_argument("--type", default="full", help="场景类型 id（见 --list）")
    ap.add_argument("--rel", default="couple", help="关系 id（见 --list）")
    ap.add_argument("--stage", default="已确立", help="陌生/熟人/朋友/暧昧/已确立/质变后")
    ap.add_argument("--where", default="私密", help="车内/公开/半公开/办公室/床上/私密")
    ap.add_argument("--temp", type=int, default=2, help="温度 0-3")
    ap.add_argument("--goal", default="给满足", help="留悬念/给满足/推进关系/埋伏笔")
    ap.add_argument("--level", type=int, default=2, help="强度档 0-3")
    ap.add_argument("--baseline", default="W1", help="世界羞耻基线 W0严苛/W1常规/W2松弛/W3平然")
    ap.add_argument("--witness", default="none", help="知情结构 none/may_come/present_unaware/present_aware")
    ap.add_argument("--time", dest="time_pressure", default="normal",
                    help="时间压力 ample充裕/normal正常/tight紧迫/interrupted会被打断")
    ap.add_argument("--crowd", default="solo",
                    help="人数 solo一对一/one_many一对多/many_one多对一/shared共享/orgy群体")
    ap.add_argument("--exp", dest="exposure", default="closed",
                    help="公开度 closed私密/half半遮/seen被看见/watched被围观/displayed被展示")
    ap.add_argument("--pain", default="none",
                help="肉体强度 none/mild/marked（上限 marked；severe 及以上拒绝）")
    ap.add_argument("--dark", dest="darkness", default="normal",
                    help="支配深度 normal平等/transgressive倾斜/owned归属/extreme绝对")
    ap.add_argument("--partner", dest="partner_stance", default="none",
                    help="伴侣立场 none无伴侣/unaware不知道/suspicious怀疑/"
                         "knowing_tolerate沉默共谋/knowing_arousal知道且兴奋/"
                         "red_hat红帽/open_consent共识开放")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--history", action="store_true", help="记入历史（影响下一次去重）")
    ap.add_argument("--list", action="store_true", help="列出全部可选参数")
    a = ap.parse_args()

    if a.list:
        D = load_all()
        print("■ 场景类型：")
        for c in D["场景"]["类别"]:
            print(f"  {c['id']:<18} {c['name']:<8} 默认档{c['默认档']}")
        print("\n■ 关系：")
        for r in D["关系"]["关系"]:
            print(f"  {r['id']:<16} {r['name']}")
        print("\n■ 骨架：")
        for s in D["骨架"]["骨架"]:
            print(f"  {s['id']:<16} {s['name']:<8} {s['level']}类 档{s['intensity']}")
        print("\n■ 调制轴（v3）：")
        for ax in D.get("因素", {}).get("轴", []):
            print(f"  {ax['id']:<14} {ax['名']}（默认 {ax['默认']}）")
            for v in ax["取值"]:
                print(f"      {v['id']:<12} {v['名']:<8} 篇幅×{v['篇幅系数']}")
        return

    factors = {"time_pressure": a.time_pressure, "crowd": a.crowd,
               "exposure": a.exposure, "darkness": a.darkness, "pain": a.pain,
               "partner_stance": a.partner_stance}
    r = select(a.type, a.rel, a.stage, a.where, a.temp, a.goal, a.level,
               verbose=a.history, do_draw=True, baseline=a.baseline,
               witness=a.witness, factors=factors)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(render(r))


if __name__ == "__main__":
    main()
