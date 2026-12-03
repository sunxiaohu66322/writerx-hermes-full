#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""场景推演引擎 · 独立入口（不依赖 9136 端口服务）

用法：
  python cli.py derive  <payload.json>            出结构化施工图（JSON）
  python cli.py text    <payload.json>            只出施工图纯文本
  python cli.py inject  type=full rel=couple ...  直接给轴，出施工图文本
  python cli.py check   <正文文件>                 九条红线体检
  python cli.py state                             引擎与规则库自检
  python cli.py skills                            骨架库清单

设计原则：
  · 引擎本体原样搬运，不重写算法 —— 行为必须与 9136 逐字一致。
  · 不启端口、不写历史（events=preview）；需要写历史才显式传 commit。
"""
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
_P = os.path.join(HERE, "服务", "服务.py")

_M = None


def engine():
    """惰性加载引擎本体。它自己会把 调度器/ 加进 sys.path。"""
    global _M
    if _M is None:
        spec = importlib.util.spec_from_file_location("scene_engine_core", _P)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        _M = m
    return _M


def _print(o):
    print(json.dumps(o, ensure_ascii=False, indent=2))


def cmd_derive(path):
    with open(path, "r", encoding="utf-8") as f:
        payload = json.load(f)
    r = engine()._derive(payload)
    _print(r)
    return 0 if r.get("ok") else 1


def cmd_text(path):
    with open(path, "r", encoding="utf-8") as f:
        payload = json.load(f)
    r = engine()._derive(payload)
    if not r.get("ok"):
        _print(r)
        return 1
    print(r["render"]["text"])
    print()
    print("— 骨架：%s ｜ 指纹：%s ｜ 字数：%d"
          % (r["skeleton"]["name"], r["fingerprint"], r["render"]["chars"]))
    return 0


def cmd_inject(kvs):
    qs = {}
    for kv in kvs:
        if "=" not in kv:
            continue
        k, v = kv.split("=", 1)
        qs[k] = [v]
    e = engine()
    try:
        r = e._select(qs)
    except Exception as ex:
        print("选场失败：%s: %s" % (type(ex).__name__, ex))
        return 1
    if not isinstance(r, dict) or not r.get("ok", True):
        print("选场返回无效：%s" % str(r)[:400])
        return 1
    txt = e.build_inject(r, compact=False, sucai_book=None, sucai_n=3)
    print(txt)
    return 0


def cmd_check(path):
    with open(path, "r", encoding="utf-8") as f:
        txt = f.read()
    r = engine().check_text(txt)
    _print(r)
    return 0


def cmd_state():
    e = engine()
    print("服务版本：%s" % getattr(e, "SERVICE_VERSION", "?"))
    print("规则版本：%s" % getattr(e, "RULE_VERSION", "?"))
    print("数据目录：%s" % getattr(e, "DATA", "?"))
    print("条件字段：%d 项" % len(getattr(e, "FIELDS", {})))
    st = e._state()
    print()
    _print(st)
    return 0


def cmd_skills():
    e = engine()
    st = e._state()
    print(json.dumps(st.get("骨架库", st), ensure_ascii=False, indent=2)[:6000])
    return 0


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    c = argv[1]
    if c == "derive":
        return cmd_derive(argv[2])
    if c == "text":
        return cmd_text(argv[2])
    if c == "inject":
        return cmd_inject(argv[2:])
    if c == "check":
        return cmd_check(argv[2])
    if c == "state":
        return cmd_state()
    if c == "skills":
        return cmd_skills()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
