#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""对拍器：我的引擎 vs 9136 端口服务。

为什么不能直接比整体输出：
  选场在多副骨架并列时会 random.choice 抽一张（选场.py:392），
  所以两次调用骨架不同是正常现象，不代表搬运出错。

对拍分两层：
  ① 抽签池一致 —— 两边观察到过的骨架集合必须相同（我的不能少、不能多出对方没有的）
  ② 渲染逐字一致 —— 钉死同一副骨架后，施工图正文必须逐字相同

用法：
  python verify.py                         默认参数，各抽 12 次
  python verify.py --times 20             加大抽样
  python verify.py --offline              只跑我方（9136 没开时用，验引擎不崩）
"""
import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = "http://127.0.0.1:9136"

DEFAULT_PARAMS = {
    "type": "full", "rel": "couple", "stage": "已确立", "where": "私密",
    "temp": "2", "goal": "给满足", "level": "2",
    "crowd": "solo", "exposure": "closed", "partner_stance": "none",
}


def engine():
    p = os.path.join(HERE, "服务", "服务.py")
    spec = importlib.util.spec_from_file_location("scene_engine_core", p)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def skel_of(txt):
    m = re.search(r"##\s*本场：(\S+)", txt or "")
    return m.group(1) if m else ""


def strip_sucai(txt):
    """摘掉「参考素材」块。

    注入.py 查素材库用的是 `ORDER BY RANDOM() LIMIT n`，两边同源同池但抽样不同，
    这属于设计上的随机，不是搬运走样。其余每一字都必须一致。
    """
    if not txt:
        return ""
    m = re.search(r"^###\s*(?:参考素材|公共技法参考).*?$", txt, re.M)
    if not m:
        return txt
    tail = txt[m.end():]
    n = re.search(r"^##\s", tail, re.M)
    keep = txt[:m.start()] + (tail[n.start():] if n else "")
    return keep


def sucai_head(txt):
    """素材段的条目标题（不含原文细节），用来粗验抽样池是否同源。"""
    if not txt:
        return []
    m = re.search(r"^###\s*(?:参考素材|公共技法参考).*?$", txt, re.M)
    if not m:
        return []
    tail = txt[m.end():]
    n = re.search(r"^##\s", tail, re.M)
    seg = tail[:n.start()] if n else tail
    return re.findall(r"\*\*\d+\.\s*([^*]+)\*\*", seg)


def mine_once(e, params):
    qs = {k: [v] for k, v in params.items()}
    r = e._select(qs)
    if not isinstance(r, dict) or not r.get("ok", True):
        return "", "选场失败: %s" % str(r)[:200]
    txt = e.build_inject(r, compact=False, sucai_book=None, sucai_n=3)
    return txt, ""


def srv_once(params):
    q = urllib.parse.urlencode(params)
    with urllib.request.urlopen("%s/api/inject?%s" % (BASE, q), timeout=20) as r:
        return r.read().decode("utf-8", "replace"), ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--times", type=int, default=12)
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--params", default="", help="JSON，覆盖默认参数")
    a = ap.parse_args()

    params = dict(DEFAULT_PARAMS)
    if a.params:
        params.update(json.loads(a.params))

    e = engine()
    print("规则版本：%s" % getattr(e, "RULE_VERSION", "?"))
    print("参数：%s" % json.dumps(params, ensure_ascii=False))
    print()

    mine = {}
    for i in range(a.times):
        txt, err = mine_once(e, params)
        if err:
            print("我方失败：%s" % err)
            return 1
        mine.setdefault(skel_of(txt), txt)
    print("① 我方抽到的骨架（%d 种）：%s" % (len(mine), "、".join(mine)))

    if a.offline:
        print("\n(--offline) 未对拍 9136")
        return 0

    srv = {}
    try:
        for i in range(a.times):
            txt, _ = srv_once(params)
            srv.setdefault(skel_of(txt), txt)
    except Exception as ex:
        print("\n9136 不可达：%s —— 只验了我方" % ex)
        return 0
    print("② 9136 抽到的骨架（%d 种）：%s" % (len(srv), "、".join(srv)))

    only_mine = set(mine) - set(srv)
    only_srv = set(srv) - set(mine)
    print()
    if only_mine or only_srv:
        print("✗ 抽签池不一致")
        if only_mine:
            print("  只有我方能抽到：%s" % "、".join(only_mine))
        if only_srv:
            print("  只有 9136 能抽到：%s（抽样不足，可加大 --times）" % "、".join(only_srv))
        pool_ok = False
    else:
        print("✓ 抽签池一致：%d 种骨架两边都能抽到" % len(mine))
        pool_ok = True

    print()
    same = [n for n in mine if n in srv]
    if not same:
        print("✗ 没有可对拍的共同骨架")
        return 1
    bad = 0
    for n in sorted(same):
        a_, b_ = strip_sucai(mine[n]).strip(), strip_sucai(srv[n]).strip()
        sa, sb = sucai_head(mine[n]), sucai_head(srv[n])
        if a_ == b_:
            print("✓ 规则渲染逐字一致：%s（%d 字，素材 %d 条已摘除）" % (n, len(a_), len(sa)))
            if set(sa) != set(sb):
                print("  · 素材抽样不同（正常）：我方 %s ／ 9136 %s" % (sa, sb))
        else:
            bad += 1
            i = 0
            while i < min(len(a_), len(b_)) and a_[i] == b_[i]:
                i += 1
            print("✗ 规则渲染不一致：%s  首个差异在第 %d 字" % (n, i))
            print("   我方：%r" % a_[max(0, i - 30):i + 60])
            print("   9136：%r" % b_[max(0, i - 30):i + 60])
    print()
    if pool_ok and bad == 0:
        print("★ 全部通过：抽签池一致，共同骨架渲染逐字一致")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
