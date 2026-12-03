#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
自检器：按 数据/负面红线.json 数一遍成稿，红了就报，并给修法。

原则 5：只写"不许"会被绕过，所以每条红线都必须能被脚本数出来。

用法：
  python 自检.py 某章.md
  python 自检.py 某章.md --json
  python 自检.py 某章.md --strict      # 有红即 exit 1（给流水线用）
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "数据")

MOAN = set("啊嗯哦唔嘶呀噢唉哼")
QUOTE_RE = re.compile(r"[「『\"“]([^」』\"”]*)[」』\"”]")
BODY_WORDS = ["心跳", "呼吸", "发烫", "发麻", "腿软", "腰酸", "脸热", "耳根", "手心出汗",
              "喘", "抖", "颤", "绷", "软", "僵", "酥", "紧"]
MOTION_VERBS = ["顶", "撞", "插", "抽", "进", "动", "送", "磨", "碾"]
WITHDRAW_WORDS = ["抽出", "退出", "拔出", "退出去", "离开", "空出来", "抽离", "退开",
                  "滑出来", "退到", "抽回去", "退出来"]
LIFT_TAIL = ["这一切", "或许", "也许", "终于明白", "代价才", "从此", "原来", "说到底",
             "是啊", "人生", "命运"]


def load(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return json.load(f)


def split_paras(text):
    ps = re.split(r"\n\s*\n", text)
    return [p.strip() for p in ps if p.strip()]


def han_len(s):
    return len(re.findall(r"[\u4e00-\u9fff]", s))


def check(text):
    lines = [l for l in text.split("\n") if l.strip()]
    paras = split_paras(text)
    total_lines = len(lines)
    total_han = han_len(text) or 1

    quotes = QUOTE_RE.findall(text)
    q_lines = [l for l in lines if QUOTE_RE.search(l)]
    q_han = sum(han_len(q) for q in quotes)

    moan_cnt = sum(1 for ch in "".join(quotes) if ch in MOAN)

    res = []
    red = 0

    def add(rid, name, ok, actual, threshold, hint):
        nonlocal red
        if not ok:
            red += 1
        res.append({"id": rid, "名": name, "通过": ok, "实测": actual,
                    "阈值": threshold, "修法": hint})

    # 1 大面积对话
    ratio = len(q_lines) / total_lines if total_lines else 0
    add("dialogue_heavy", "大面积对话", ratio <= 0.40,
        f"{ratio:.1%}（{len(q_lines)}/{total_lines} 行）", "≤40%",
        "删掉一半对白，把被删掉的信息各用一个小动作补回来")

    # 2 无意义呻吟
    mr = moan_cnt / q_han if q_han else 0
    add("moan_noise", "无意义呻吟", mr <= 0.30,
        f"{mr:.1%}（{moan_cnt}/{q_han} 字）", "≤30%",
        "每三声删两声，留的那一声前面加一个动作说明它为什么漏出来")

    # 3 单动词重复
    vc = {}
    for v in MOTION_VERBS:
        n = len(re.findall(v, text))
        if n:
            vc[v] = n
    worst = max(vc.items(), key=lambda x: x[1]) if vc else ("—", 0)
    add("single_verb", "一个动作写到底", worst[1] <= 2,
        f"「{worst[0]}」{worst[1]} 次" + (f"；全部：{vc}" if vc else ""), "单动词≤2",
        "第 2 次换角度，第 3 次换成'她的反应'，第 4 次换成'他没做到的事'")

    # 4 只进不出（最硬的一条）
    wc = {w: len(re.findall(w, text)) for w in WITHDRAW_WORDS}
    wsum = sum(wc.values())
    add("no_withdraw", "只写结论不写过程（只进不出）", wsum >= 1,
        f"抽出类动词 {wsum} 次" + (f" {({k:v for k,v in wc.items() if v})}" if wsum else ""), "≥1",
        "在第二次进入前插入一次退出，写三样：带出的、残留的、她主动凑回来的")

    # 5 昭告式抒情
    purple = load("负面红线.json")
    pw = []
    for r in purple["红线"]:
        if r["id"] == "purple_words":
            pw = re.findall(r"[^、/]+", r["阈值"].split("任一：")[-1]) if "任一：" in r["阈值"] else []
    hit = [w.strip() for w in pw if w.strip() and w.strip() in text]
    add("purple_words", "昭告式抒情", len(hit) == 0,
        f"命中 {hit}" if hit else "0", "0 处",
        "把每个抒情词替换成一个可以被看见的东西（暖气片烫手、玻璃上的雾、指节发白）")

    # 6 器官状态报告
    bad_paras = []
    for i, p in enumerate(paras, 1):
        n = sum(1 for w in BODY_WORDS if w in p)
        if n > 2:
            bad_paras.append((i, n))
    add("organ_report", "器官状态报告", len(bad_paras) == 0,
        f"{len(bad_paras)} 段超标 {bad_paras[:5]}" if bad_paras else "0 段", "每段≤2 处",
        "一段只留最有力的一处，其余删掉或换成环境反应")

    # 7 段末升华
    lift = []
    for i, p in enumerate(paras, 1):
        tail = p[-40:]
        if any(t in tail for t in LIFT_TAIL):
            lift.append(i)
    add("ending_lift", "段末升华", len(lift) == 0,
        f"{len(lift)} 段 {lift[:6]}" if lift else "0 段", "0 段",
        "删掉最后一句，如果删完更完整，就说明它本来该删")

    # 8 段落碎裂
    short = sum(1 for p in paras if han_len(p) < 100)
    sr = short / len(paras) if paras else 0
    avg = round(sum(han_len(p) for p in paras) / len(paras), 1) if paras else 0
    add("fragment_para", "段落碎裂", sr <= 0.50,
        f"{sr:.1%}（{short}/{len(paras)} 段<100字，段均 {avg} 字）", "≤50%",
        "把小段按场景内的时间顺序合并，中间用动作承接而不是空行")

    # 9 制作批注
    notes = re.findall(r"第[一二三四五六七八九十\d]+场|镜头|批注|（此处|待补|【注】", text)
    add("craft_notes", "制作批注混入正文", len(notes) == 0,
        f"{len(notes)} 处 {list(set(notes))[:5]}" if notes else "0", "0 处",
        "全部删除；需要的批注迁到 current_focus 或本项目的场次卡")

    # ============ v2 新增：AI 味六条（可数） ============
    per_k = (total_han / 1000.0) or 1.0

    META_ADV = ["然而", "于是", "顿时", "不禁", "不由得", "缓缓", "微微", "轻轻", "悄然", "默默"]
    ma_c = {w: len(re.findall(w, text)) for w in META_ADV}
    ma_sum = sum(ma_c.values())
    ma_rate = ma_sum / per_k
    add("meta_adverb", "连接词副词堆积", ma_rate <= 8,
        f"每千字 {ma_rate:.1f} 次（合计 {ma_sum}）" + (f" {({k: v for k, v in ma_c.items() if v})}" if ma_sum else ""),
        "≤8/千字",
        "删掉，靠句序与动作承接推进；两句话的顺序本身就是逻辑")

    SIM_WORDS = ["仿佛", "宛如", "如同", "好似", "像是"]
    sim_c = sum(len(re.findall(w, text)) for w in SIM_WORDS)
    sim_rate = sim_c / per_k
    add("simile_overload", "比喻过载", sim_rate <= 5,
        f"每千字 {sim_rate:.1f} 次（合计 {sim_c}）", "≤5/千字",
        "换成一个可见的物理事实：暖气片烫手、杯壁的水珠、指节发白")

    EMO_WORDS = ["愤怒", "羞涩", "痛苦", "快感", "满足", "兴奋", "紧张", "羞耻", "欲望"]
    emo_c = sum(len(re.findall(w, text)) for w in EMO_WORDS)
    emo_rate = emo_c / per_k
    add("tell_emotion", "直接命名情绪", emo_rate <= 3,
        f"每千字 {emo_rate:.1f} 次（合计 {emo_c}）", "≤3/千字",
        "写身体做了什么（她把手从桌沿收回来，藏到腿上）")

    SUMM_WORDS = ["这一刻", "从此", "终于明白", "不知不觉", "仿佛时间", "原来他", "原来她"]
    sm_hit = [w for w in SUMM_WORDS if w in text]
    add("summary_sentence", "总结句与顿悟句", len(sm_hit) == 0,
        f"命中 {sm_hit}" if sm_hit else "0", "0 处",
        "收在一个动作或一件物件上；让读者自己总结")

    heads = []
    for p in paras:
        head = re.split(r"[，。！？；、]", p)[0][:4]
        if head:
            heads.append(head)
    dup_heads = sorted({h for h in heads if heads.count(h) >= 3})
    add("parallel_pairs", "排比对仗（句首重复）", len(dup_heads) == 0,
        f"重复句首 {dup_heads[:4]}" if dup_heads else "0", "同句首≤2 段",
        "把其中一句砍成两个字，或者并进上一句")

    complete = 0
    for q in quotes:
        qq = q.strip()
        if len(qq) >= 12 and not re.search(r"[，…—？！]|呢|吧|啊|么|嘛", qq):
            complete += 1
    cr = complete / len(quotes) if quotes else 0
    add("too_complete_dialogue", "对白过于完整", cr <= 0.60,
        f"{cr:.0%}（{complete}/{len(quotes)} 句无口语痕迹且≥12字）", "≤60%",
        "每三句至少一句是半句、反问、或答非所问")

    # 参考指标（不算红）
    info = {
        "汉字": total_han,
        "非空行": total_lines,
        "段落数": len(paras),
        "段均字": avg,
        "对白占行": f"{ratio:.1%}",
        "抽出类动词": wsum,
        "AI味_每千字": {"连接词": round(ma_rate, 1), "比喻": round(sim_rate, 1), "情绪词": round(emo_rate, 1)},
        "说明_描写分配": "描写是否平均分配（偏心度）需按角色名人工核对，本版不作自动判定",
    }
    return {"红线数": red, "通过": red == 0, "明细": res, "指标": info}


def render(r, path=""):
    L = []
    L.append(f"■ {os.path.basename(path) if path else '正文'}")
    i = r["指标"]
    L.append(f"  汉字 {i['汉字']} · 非空行 {i['非空行']} · 段 {i['段落数']} · 段均 {i['段均字']} 字 · 对白占行 {i['对白占行']}")
    L.append("")
    if r["通过"]:
        L.append("✅ 九条红线全过")
    else:
        L.append(f"🔴 {r['红线数']} 条未过：")
    for d in r["明细"]:
        mark = "✅" if d["通过"] else "🔴"
        L.append(f"  {mark} {d['名']}：{d['实测']}（阈值 {d['阈值']}）")
        if not d["通过"]:
            L.append(f"     → 修法：{d['修法']}")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args()

    with open(a.path, encoding="utf-8") as f:
        text = f.read()
    r = check(text)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(render(r, a.path))
    if a.strict and not r["通过"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
