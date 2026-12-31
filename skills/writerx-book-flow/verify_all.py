#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""WriterX 统一创作系统 · 一键本地回归（不调模型、不花钱、不写正式书库）

把三个内化技能的自检串成一次运行，输出汇总。用于每次改动后确认没跑偏。

用法：
  python verify_all.py
"""
import datetime
import json
import os
import subprocess
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

PY = sys.executable
# 相对本脚本定位 skills 目录（writerx-book-flow 的上一级），不再写死 I:\DSHHome\skills
SKILLS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FLESH = os.path.join(SKILLS, "writerx-flesh-engine")
# 副本产物仅用于「只读反例/正例」核对，不存在时相应项跳过
COPY = (r"G:\Users\Administrator\Documents\WriterX\作品"
        r"\诸天1.0-68c9ba23-aceb-4f76-9b81-1e1db2908d26"
        r"\.hermes\tmp\flow-test\zhutian-copy")
CLOSED = os.path.join(COPY, ".hermes", "tmp", "闭环-ch01")


def C(name, cmd, expect_zero=True, optional=False):
    return {"name": name, "cmd": cmd, "expect_zero": expect_zero, "optional": optional}


CHECKS = [
    C("场景推演引擎 · 规则渲染对拍 14 次",
      [PY, os.path.join(SKILLS, "writerx-scene-engine", "verify.py"), "--times", "14"]),
    C("加料引擎 · 模板/文风/引擎连通性自检",
      [PY, os.path.join(FLESH, "adapter.py"), "selftest"]),
    C("年龄硬闸 · 正例（成年人应放行）",
      [PY, os.path.join(FLESH, "backend", "age_gate.py"), "check", "--text",
       "她三十岁，靠在门边看他算账，手没有拿开。"]),
    C("年龄硬闸 · 反例（未成年应拦截）",
      [PY, os.path.join(FLESH, "backend", "age_gate.py"), "check", "--text",
       "她才十六岁，还是高中生，脸颊带着稚嫩的娃娃脸。"], expect_zero=False),
    C("章卡上下文检查 · 反例（缺事件链卡应拦截）",
      [PY, os.path.join(FLESH, "backend", "constraint_gate.py"), "check",
       os.path.join(CLOSED, "_excerpt.txt"),
       "--card", os.path.join(COPY, "story", "focus", "ch99.card.md"),
       "--excerpt", os.path.join(CLOSED, "_excerpt.txt")],
      expect_zero=False),
    C("章卡上下文检查 · 正例（有章卡应放行，非剧情审批）",
      [PY, os.path.join(FLESH, "backend", "constraint_gate.py"), "check",
       os.path.join(CLOSED, "_excerpt.txt"),
       "--card", os.path.join(COPY, "story", "focus", "ch01.card.md"),
       "--excerpt", os.path.join(CLOSED, "_excerpt.txt")],
      optional=True),
]


def run_one(item):
    # optional 项依赖测试副本产物，缺文件就跳过（不算失败）
    if item.get("optional"):
        for p in item["cmd"]:
            if isinstance(p, str) and p.startswith(COPY) and not os.path.exists(p):
                return {"name": item["name"], "ok": None, "exit": None,
                        "seconds": 0, "tail": "测试副本产物不存在，跳过", "skipped": True}
    t0 = datetime.datetime.now()
    try:
        p = subprocess.run(item["cmd"], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=300)
        out = (p.stdout or "") + (p.stderr or "")
        rc = p.returncode
    except Exception as e:
        out, rc = str(e), -1
    ok = (rc == 0) if item["expect_zero"] else (rc != 0)
    return {
        "name": item["name"], "ok": ok, "exit": rc,
        "expect": "放行" if item["expect_zero"] else "预期拦截",
        "seconds": round((datetime.datetime.now() - t0).total_seconds(), 1),
        "tail": "\n".join(out.strip().splitlines()[-5:]),
    }


def main():
    print("═ WriterX 统一创作系统 · 一键本地回归 ═")
    print("  （不调模型、不产生费用、不写正式书库）\n")
    results = [run_one(c) for c in CHECKS]
    for r in results:
        if r["ok"] is None:
            mark = "—"
        else:
            mark = "✓" if r["ok"] else "✗"
        print("  %s  %s  [%s] (%ss, exit=%s)" % (
            mark, r["name"], r.get("expect", ""), r["seconds"], r["exit"]))
        if r["ok"] is False:
            for ln in r["tail"].splitlines():
                print("      " + ln)
    active = [r for r in results if r["ok"] is not None]
    passed = sum(1 for r in active if r["ok"])
    print("\n  合计：%d/%d 通过（跳过 %d 项）" % (passed, len(active), len(results) - len(active)))

    rep = {"at": datetime.datetime.now().isoformat(timespec="seconds"),
           "passed": passed, "total": len(active), "skipped": len(results) - len(active),
           "results": results}
    outp = os.path.join(SKILLS, "writerx-book-flow", "verify_all.last.json")
    with open(outp, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    print("  报告：%s" % outp)
    return 0 if passed == len(active) else 1


if __name__ == "__main__":
    sys.exit(main())
