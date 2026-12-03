#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""年龄硬闸 · 专业场景处理前的本地校验

来源：`年龄锚定器/age_anchor.py`（1049 行，作者自写）。本文件**只包一层**，
不重写任何判定逻辑 —— 直接复用它的 `hard_markers` / `minor_leftovers`。

定位区别（任务书要求「纳入专业场景处理前的硬校验」）：
  · 原脚本是「清洗器」：把既有文本里的未成年信号替换掉，会改正文、会联网。
  · 本闸是「前置拦截」：只读、不联网、不改一个字。改写/加料之前先过一遍，
    命中就拒绝进入专业场景处理，并列出逐字证据。

为什么用 hard_markers 而不是 strong_markers：
  strong_markers 含 SOFT_RE（校服/住校/家长会等校园词），那是「送模型看一眼」
  的选句信号，成年人回忆校园也会被命中，拿来拦截会大面积误杀。
  hard_markers 只认 HARD_RE（学段、幼态词、<18 岁数）与修辞抹除后的残留，
  才是「这个人可能被读成未成年」的判据。

用法：
  python age_gate.py check <正文文件> [--floor 18] [--json]
  python age_gate.py check --text "……" [--json]
"""
import argparse
import io
import json
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import age_anchor as A  # noqa: E402


def gate(text, floor=18):
    """→ dict：pass / hits / checked_sentences / reason。纯本地，不联网。"""
    hits = []
    checked = 0
    for line_no, line in enumerate((text or "").splitlines(), 1):
        if not line.strip():
            continue
        for sent in A.split_sentences(line):
            # split_sentences 返回 (start, end, sentence)
            s = sent[2] if isinstance(sent, tuple) and len(sent) >= 3 else str(sent)
            if not s.strip():
                continue
            checked += 1
            hard = A.hard_markers(s, floor)
            left = A.minor_leftovers(s, floor)
            if hard or left:
                hits.append({
                    "line": line_no,
                    "sentence": s.strip()[:160],
                    "hard": hard,
                    "leftovers": left,
                    "identity": A.identity_markers(s),
                })
    return {
        "pass": not hits,
        "floor": floor,
        "checked_sentences": checked,
        "hits": hits,
        "reason": ("命中 %d 句未成年信号，拒绝进入专业场景处理" % len(hits)) if hits
                  else "未命中未成年硬信号，放行",
        "engine": "age_anchor.py v%s / %s（本地规则，不联网）" % (A.VERSION, A.PROMPT_VERSION),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["check"])
    ap.add_argument("file", nargs="?")
    ap.add_argument("--text")
    ap.add_argument("--floor", type=int, default=18)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    if a.text is not None:
        txt = a.text
    elif a.file:
        with open(a.file, "r", encoding="utf-8") as f:
            txt = f.read()
    else:
        print(__doc__)
        return 2

    r = gate(txt, a.floor)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print("年龄硬闸：%s" % ("✓ 放行" if r["pass"] else "✗ 拦截"))
        print("  %s" % r["reason"])
        print("  检查句数：%d ｜ 判定引擎：%s" % (r["checked_sentences"], r["engine"]))
        for h in r["hits"][:10]:
            print("  L%d  %s" % (h["line"], h["sentence"]))
            print("      硬信号=%s 残留=%s" % (h["hard"], h["leftovers"]))
            if h["identity"]:
                print("      （身份词不参与判定，仅供人工看：%s）" % h["identity"])
    return 0 if r["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
