#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""切章器 · WriterX 内化版

来源：Link OS 的 `_切章.py`。作用是把某章的独立三件套**投影**到 InkOS 引擎
实际读取的 `story/current_focus.md` 与 `story/brief.md`。

为什么需要：InkOS 只读那两个单例文件。每章独立三件套再完整，不切过去引擎
照样照着上一章写。原作者实测过「第 2 章重复第 1 章」。

安全设计（作者授权范围：写前备份、只在副本跑）
------------------------------------------------
· 副本根目录必须存在 `.writerx-test-copy` 标记，否则拒绝写单例；
  正式书库没有这个标记 → 天然防误操作。
· 每次投影前把两个单例整份备份到 `story/focus/backup/<时间戳>/`。
· `restore` 从最近一次备份整份恢复。
· 绝不改正文，绝不删原文件。

用法
----
  python switch.py switch  --book <副本目录> --ch 2 [--dry-run] [--allow-canonical]
  python switch.py restore --book <副本目录>
  python switch.py status  --book <副本目录> --ch 2
"""
import argparse
import datetime
import hashlib
import io
import json
import os
import shutil
import sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

MARK = ".writerx-test-copy"
BEGIN = "<!-- WRITERX-FOCUS-PROJECTION"
END = "<!-- /WRITERX-FOCUS-PROJECTION -->"


def book_of(p):
    p = os.path.abspath(p)
    if os.path.basename(p).lower() == "story":
        p = os.path.dirname(p)
    return p


def story(book):
    return os.path.join(book, "story")


def focus_dir(book):
    return os.path.join(story(book), "focus")


def read(p):
    if not os.path.exists(p):
        return ""
    with open(p, "r", encoding="utf-8") as f:
        return f.read()


def sha(s):
    return hashlib.sha1(s.encode("utf-8")).hexdigest()[:16]


def guard(book, allow_canonical):
    """只允许在带标记的副本上写引擎读取位。"""
    if allow_canonical:
        return True, "（显式 --allow-canonical，跳过副本检查）"
    ok = os.path.exists(os.path.join(book, MARK))
    return ok, ("副本标记存在" if ok else "缺少 %s 标记" % MARK)


def _stamp():
    return datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def switch(a):
    book = book_of(a.book)
    fd = focus_dir(book)
    n = a.ch
    bp = os.path.join(fd, "ch%02d.brief.md" % n)
    fp = os.path.join(fd, "ch%02d.focus.md" % n)
    sp = os.path.join(fd, "ch%02d.state.json" % n)

    for p in (bp, fp):
        if not os.path.exists(p):
            print("✗ 缺 %s，先跑 flow.py build --ch %d" % (os.path.relpath(p, book), n))
            return 2
    brief, focus = read(bp), read(fp)

    ok, why = guard(book, a.allow_canonical)
    if not ok:
        print("✗ 拒绝写引擎读取位：%s" % why)
        print("  正式书库没有副本标记。请建副本、在副本根目录放一个空的 %s 文件再跑。" % MARK)
        return 2

    curf = os.path.join(story(book), "current_focus.md")
    curf_b = os.path.join(story(book), "brief.md")
    bakdir = os.path.join(fd, "backup", _stamp())

    if a.dry_run:
        print("[dry-run] 将投影第 %d 章：" % n)
        print("  %s ← %s (%d 字)" % (os.path.relpath(curf, book), os.path.relpath(fp, book), len(focus)))
        print("  %s ← %s (%d 字)" % (os.path.relpath(curf_b, book), os.path.relpath(bp, book), len(brief)))
        print("  备份到 %s" % os.path.relpath(bakdir, book))
        return 0

    os.makedirs(bakdir, exist_ok=True)
    for src in (curf, curf_b):
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(bakdir, os.path.basename(src)))

    def project(src_txt, marker):
        return "%s ch=%d at=%s src=%s -->\n%s\n%s" % (
            marker, n, datetime.datetime.now().isoformat(timespec="seconds"),
            sha(src_txt), src_txt.strip(), END)

    with open(curf, "w", encoding="utf-8") as f:
        f.write(project(focus, BEGIN))
    with open(curf_b, "w", encoding="utf-8") as f:
        f.write(project(brief, BEGIN))

    rec = {
        "chapter": n, "at": datetime.datetime.now().isoformat(timespec="seconds"),
        "backup_dir": os.path.relpath(bakdir, book),
        "focus_sha": sha(focus), "brief_sha": sha(brief),
        "focus_file": os.path.relpath(fp, book),
        "brief_file": os.path.relpath(bp, book),
        "book": book, "copy_mark": MARK,
    }
    with open(os.path.join(fd, "ch%02d.switch.json" % n), "w", encoding="utf-8") as f:
        json.dump(rec, f, ensure_ascii=False, indent=2)

    print("✓ 第 %d 章焦点已投影到引擎读取位" % n)
    print("  %s (%d 字)" % (os.path.relpath(curf, book), len(focus)))
    print("  %s (%d 字)" % (os.path.relpath(curf_b, book), len(brief)))
    print("  备份：%s" % os.path.relpath(bakdir, book))
    return 0


def restore(a):
    book = book_of(a.book)
    root = os.path.join(focus_dir(book), "backup")
    if not os.path.isdir(root):
        print("✗ 没有备份目录")
        return 2
    ds = sorted([d for d in os.listdir(root) if os.path.isdir(os.path.join(root, d))], reverse=True)
    if not ds:
        print("✗ 没有任何备份")
        return 2
    d = os.path.join(root, ds[0])
    for name in ("current_focus.md", "brief.md"):
        src = os.path.join(d, name)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(story(book), name))
            print("✓ 恢复 %s" % name)
    print("  来源备份：%s" % os.path.relpath(d, book))
    return 0


def status(a):
    book = book_of(a.book)
    fd = focus_dir(book)
    n = a.ch
    sw = os.path.join(fd, "ch%02d.switch.json" % n)
    curf = read(os.path.join(story(book), "current_focus.md"))
    fp = read(os.path.join(fd, "ch%02d.focus.md" % n))

    # 投影文件带 BEGIN/END 包装层，比对前先剥掉，否则恒为假阴性
    inner = curf
    bi = inner.find(BEGIN)
    if bi != -1:
        arrow = inner.find("-->", bi)
        if arrow != -1:
            inner = inner[arrow + 3:]
        ei = inner.find(END)
        if ei != -1:
            inner = inner[:ei]

    same = bool(curf) and bool(fp) and sha(inner.strip()) == sha(fp.strip())
    print("第 %d 章切章状态：" % n)
    print("  本章 focus 存在：%s (%d 字)" % ("✓" if fp else "✗", len(fp)))
    print("  本章卡片已固化：%s" % ("✓" if os.path.exists(os.path.join(fd, "ch%02d.card.md" % n)) else "✗"))
    print("  current_focus 是本章投影：%s" % ("✓" if same else "✗（不是本章，或未投影）"))
    print("  带投影标记：%s" % ("✓" if BEGIN in curf else "✗"))
    print("  切换记录：%s" % (os.path.relpath(sw, book) if os.path.exists(sw) else "无"))
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    for nm in ("switch", "restore", "status"):
        s = sub.add_parser(nm)
        s.add_argument("--book", required=True)
        if nm in ("switch", "status"):
            s.add_argument("--ch", type=int, required=True)
        if nm == "switch":
            s.add_argument("--dry-run", action="store_true")
            s.add_argument("--allow-canonical", action="store_true")
    a = ap.parse_args()
    if not a.cmd:
        print(__doc__)
        return 2
    return {"switch": switch, "restore": restore, "status": status}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
