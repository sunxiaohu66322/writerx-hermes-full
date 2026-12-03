#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本章剧情锚点 · 上下文供给（不是剧情审批器）

作者 2026-11-11 定调：
  · 真正重要的是「剧情不能跑偏」，但办法是**把作者已确定的剧情方向
    放进写作上下文**，让模型在正确的上下文里创作，不是加一道 AI 审批。
  · 允许模型自由发挥：动作细节、环境氛围、表情、心理、对白互动、
    镜头节奏、场景衔接、合理细节补充。留白处允许合理创作。
  · 不得擅自改变：本章主事件、人物身份与基本关系、主要动机、
    重要因果、已定结果、章际关键衔接。
  · 必要的程序运行检查（空输入、缺章卡）可以保留；不做复杂剧情审核。

所以本模块只做两件事：
  ① `core_anchors(card)` —— 从本章事件链卡抽出「作者已定的核心内容」，
     作为纯上下文交给写作环节，不派生成禁令、不判违规。
  ② `check()` —— 只查空正文与缺章卡这两项程序性条件，其余一律放行。

用法：
  python constraint_gate.py check <改写稿> --card <chNN.card.md> [--json]
  python constraint_gate.py anchors --card <chNN.card.md>        # 只看锚点
"""
import argparse
import json
import os
import re
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# 章卡里属于「作者已确定的剧情方向」的节；其余（舞台、单据口径等资料性文字）
# 不进锚点，避免把说明文字当禁令。
ANCHOR_SECTIONS = (
    "一句话", "主事件", "事件链八步", "副事件",
    "章末钩子", "在场人物", "留给下一章的线",
)


def read(p):
    return open(p, "r", encoding="utf-8").read() if os.path.exists(p) else ""


def sections_of(card_text):
    """按 `### ` 切节 → {规范化节名: 正文}。括号里的说明不作为节名。"""
    out, cur, buf = {}, "", []
    for line in (card_text or "").splitlines():
        m = re.match(r"^###\s+(.+?)\s*$", line)
        if m:
            if cur:
                out[cur] = "\n".join(buf).strip()
            cur = re.sub(r"[（(].*$", "", m.group(1)).strip()
            buf = []
        else:
            buf.append(line)
    if cur:
        out[cur] = "\n".join(buf).strip()
    return out


def core_anchors(card_text):
    """→ 纯文本：本章作者已确定的核心剧情，供注入写作提示词。

    只做摘录，不做推断、不生成禁令、不把没写出来的东西当禁止事项。
    章卡有意留白的地方保持留白，留给模型合理创作。
    """
    sec = sections_of(card_text)
    L = []
    for name in ANCHOR_SECTIONS:
        body = sec.get(name)
        if body:
            L.append("### " + name)
            L.append(body)
            L.append("")
    return "\n".join(L).strip()


def check(rewritten, card_text, excerpt="", roles_text=""):
    """只做必要的程序性检查；剧情方向靠锚点供给，不靠规则审批。"""
    violations = []
    if not (rewritten or "").strip():
        violations.append({"code": "empty_input", "msg": "改写正文为空，无法交付"})
    if not (card_text or "").strip():
        violations.append({"code": "missing_card", "msg": "缺少本章事件链卡，无法提供剧情上下文"})
    return {
        "pass": not violations,
        "violations": violations,
        "warnings": [],
        "sources": {
            "anchor_sections": [s for s in ANCHOR_SECTIONS if sections_of(card_text).get(s)],
            "mode": "上下文供给（非剧情审批）",
        },
    }


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    c = sub.add_parser("check")
    c.add_argument("file")
    c.add_argument("--card", required=True)
    c.add_argument("--excerpt", default="")
    c.add_argument("--roles", default="")
    c.add_argument("--json", action="store_true")
    an = sub.add_parser("anchors")
    an.add_argument("--card", required=True)
    a = ap.parse_args()

    if a.cmd == "anchors":
        print(core_anchors(read(a.card)))
        return 0
    if a.cmd != "check":
        print(__doc__)
        return 2

    r = check(read(a.file), read(a.card), read(a.excerpt) if a.excerpt else "",
              read(a.roles) if a.roles else "")
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print("章卡上下文检查：%s" % ("✓ 通过" if r["pass"] else "✗ 程序性条件不满足"))
        for v in r["violations"]:
            print("  - [%s] %s" % (v["code"], v["msg"]))
        print("  读到锚点节：%s" % "、".join(r["sources"]["anchor_sections"]))
        print("  模式：%s" % r["sources"]["mode"])
    return 0 if r["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
