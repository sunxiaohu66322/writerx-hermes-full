#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Router 20 题回归自检。

验收线：Intent 判定正确 ≥ 18/20，且关键 5 题（「怎么定的」→ memhub）全对。

独立运行，不碰 brain.py、不改规则文件。
    python router_verify.py [--live]
        --live  额外真跑一次检索链路（慢，但能验出网络/参数错误）
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import router  # noqa: E402

# (编号, 问句, 期望 Intent, 期望 time_mode)
# 来源：第一/二/三阶段的真实问题，不新造题，避免自证。
CASES = [
    # I1 决策考古 —— 必须走 memhub
    ("Q01", "我以前为什么放弃认知调度器方案", "I1", "series"),
    ("Q02", "拆书车间当初是怎么定下来的", "I1", "series"),
    ("Q03", "墨枢为什么从主线移除", "I1", "series"),
    # I2 原始讨论 —— 必须走 memhub
    ("Q04", "我最初想做知识库的想法是什么", "I2", "series"),
    ("Q05", "我说过时间戳那件事的原话", "I2", "series"),
    ("Q06", "知识路由规则我们当时是怎么聊的", "I2", "series"),
    # I3 规则查询 —— 走 Wiki，不调 memhub
    ("Q07", "以后部署服务要注意什么", "I3", "latest"),
    ("Q08", "规则应该写在哪一层", "I3", "latest"),
    ("Q09", "什么情况下要停下来问", "I3", "latest"),
    ("Q10", "大任务怎么防止跑偏", "I3", "latest"),
    # I4 偏好查询 —— 人工 Wiki
    ("Q11", "我的写作风格规则是什么", "I4", "latest"),
    ("Q12", "我喜欢什么样的汇报", "I4", "latest"),
    ("Q13", "我对 AI 的态度要求", "I4", "latest"),
    ("Q14", "我不喜欢什么表达", "I4", "latest"),
    # I5 事实定位 —— 只看最新
    ("Q15", "9150 是什么、干什么用的", "I5", "latest"),
    ("Q16", "知识管家在哪、什么端口", "I5", "latest"),
    # I6 经验复用 —— 两层都要
    ("Q17", "我以前踩过哪些坑", "I6", "both"),
    ("Q18", "模型崩过几次、怎么修的", "I6", "both"),
    # I7 变化追踪 —— 必须保留时序
    ("Q19", "我对时间戳的看法是怎么变的", "I7", "series"),
    ("Q20", "知识路由这条路是怎么演进的", "I7", "series"),
]

# 关键题：这 5 题答错即整体不合格（「怎么定的」必须走 memhub）
CRITICAL = {"Q01", "Q02", "Q04", "Q05", "Q19"}

# 期望调 memhub 的题（Intent 决定），以及不该调的题
EXPECT_MEMHUB = {"I1", "I2", "I6", "I7", "I0"}
EXPECT_NO_MEMHUB = {"I3", "I4", "I5"}


def main() -> int:
    live = "--live" in sys.argv
    rules = router.load_rules()

    ok_intent = ok_mode = ok_route = 0
    critical_fail: list[str] = []
    lines: list[str] = []

    for cid, query, want_intent, want_mode in CASES:
        d = router.decide(query, rules)
        got_intent, got_mode = d["intent"], d["time_mode"]

        e_intent = got_intent == want_intent
        e_mode = got_mode == want_mode

        routing = rules["routing"]
        scope = routing["memhub_scope"].get(got_intent)
        want_hub = want_intent in EXPECT_MEMHUB
        got_hub = scope is not None
        e_route = want_hub == got_hub

        ok_intent += e_intent
        ok_mode += e_mode
        ok_route += e_route

        if not e_intent and cid in CRITICAL:
            critical_fail.append(cid)

        mark = "✅" if (e_intent and e_mode and e_route) else "❌"
        lines.append(
            f"{mark} {cid} {query[:26]:<28} "
            f"intent={got_intent}({'ok' if e_intent else 'want ' + want_intent}) "
            f"mode={got_mode}({'ok' if e_mode else 'want ' + want_mode}) "
            f"memhub={'y' if got_hub else 'n'}{'' if e_route else '(ROUTE!)'}"
        )

    print("\n".join(lines))
    total = len(CASES)
    print(f"\n── 汇总 ──")
    print(f"Intent 正确   {ok_intent}/{total}")
    print(f"time_mode 正确 {ok_mode}/{total}")
    print(f"路由正确      {ok_route}/{total}")
    print(f"关键题失败    {critical_fail or '无'}")

    passed = ok_intent >= 18 and ok_mode >= 18 and not critical_fail

    if live:
        print("\n── 实链路抽测 ──")
        for query in ("我以前为什么放弃认知调度器方案", "以后部署服务要注意什么"):
            d = router.decide(query, rules)
            scope = rules["routing"]["memhub_scope"].get(d["intent"])
            br = router.call_brain(query, rules["routing"]["brain_source"][d["intent"]], 3, True)
            print(f"[{d['intent']}] {query}")
            print(f"   brain  ok={br['ok']} rows={len(br['rows'])}" + (f" err={br['error']}" if not br["ok"] else ""))
            if scope:
                hr = router.call_memhub(query, scope, 3)
                print(f"   memhub ok={hr['ok']} rows={len(hr['rows'])}" + (f" err={hr['error']}" if not hr["ok"] else ""))

    print("\n验收：" + ("PASS" if passed else "FAIL"))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
