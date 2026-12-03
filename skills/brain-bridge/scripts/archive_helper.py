#!/usr/bin/env python3
"""archive_helper.py — Obsidian 项目档案辅助工具

只做四件事：
  1. 读取 Obsidian 项目档案目录
  2. 计算下一个 A 编号
  3. 按模板生成新的 md 文件骨架
  4. 输出创建结果

它不总结聊天、不判断价值、不调 memhub、不改规则文件。
它写出来的骨架是「空壳」：正文段落留给写的人（AI 或主人）去填。

用法:
    python archive_helper.py next                        # 看下一个编号是多少
    python archive_helper.py next --json                 # 机读格式
    python archive_helper.py new  --slug kb-router --title "知识路由"
                                 [--type 应用项目] [--tags 归档,路由]
                                 [--path D:/x/y] [--host windows] [--port 无]
                                 [--related "[[A0319]]"] [--dir 自建资产]
                                 [--dry-run]             # 只打印不落盘

退出码: 0 成功 / 1 参数或环境错误 / 2 编号冲突或输入非法
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

# ── 配置 ────────────────────────────────────────────────────────────────
VAULT_ARCHIVE = Path(
    r"G:\Users\Administrator\Documents\BaiduSyncdisk\obsidian"
    r"\10-AI互动库\02-项目档案"
)
DEFAULT_DIR = "自建资产"

# 该目录下这些子目录都参与编号扫描（编号必须全局唯一，不能只看一个目录）
SCAN_SUBDIRS = ["自建资产", "归档存档", "依附配置", "外部引入"]

ID_RE = re.compile(r"^A(\d{3,4})\b")
# slug 允许前导下划线/点（库里已存在 A0066-CUsers... 这类实际文件名），
# 但必须含至少一个字母或数字，且不得有空格与路径分隔符。
SLUG_RE = re.compile(r"^[_a-z0-9][_a-z0-9.-]*$")

# 受控词表：type（取自库里实际在用、出现频次最高的值）
KNOWN_TYPES = [
    "应用项目", "技能MCP", "项目配置", "归档", "自建资产",
    "外部引入", "依附配置", "方案重构", "扫描附属",
]

# 标准 8 字段模板（294–301 / 302 个现有档案都用这个形状）
TEMPLATE = """\
---
id: {id}
status: {status}
type: {type}
tags: [{tags}]
related: {related}
host: {host}
port: {port}
path: {path}
---

# {title}

> 项目目录: {path_display}

## 用途

（待填写）

## 关键结论

（待填写）

## 状态

- 状态：{status}
- 位置：{host}
- 端口：{port}

## 主人笔记

（待填写）

---
*由 archive_helper.py 生成于 {today} · 正文为骨架，内容待填写*
"""


@dataclass
class ScanResult:
    max_num: int = 0
    total: int = 0
    used: dict = field(default_factory=dict)   # 编号 -> 文件路径
    malformed: list = field(default_factory=list)

    @property
    def next_num(self) -> int:
        return self.max_num + 1


# ── 1. 读取目录 / 2. 计算编号 ────────────────────────────────────────────
def scan(root: Path) -> ScanResult:
    """扫遍所有子目录，收集已用编号。编号是全局唯一的，只看一个目录会撞号。"""
    res = ScanResult()
    if not root.is_dir():
        raise SystemExit(f"[错误] 档案根目录不存在: {root}")

    targets = [root / d for d in SCAN_SUBDIRS if (root / d).is_dir()]
    if not targets:
        targets = [root]

    for d in targets:
        for f in d.glob("A*.md"):
            m = ID_RE.match(f.stem)
            if not m:
                res.malformed.append(str(f))
                continue
            num = int(m.group(1))
            res.total += 1
            if num in res.used:
                # 撞号 —— 这是本工具存在的理由，必须报出来
                res.malformed.append(f"撞号 A{num:04d}: {res.used[num]} <-> {f.name}")
            else:
                res.used[num] = f.name
            res.max_num = max(res.max_num, num)
    return res


def fmt_id(num: int) -> str:
    return f"A{num:04d}"


# ── 输入校验 ────────────────────────────────────────────────────────────
def validate(args, res: ScanResult) -> list[str]:
    errs = []
    if not SLUG_RE.match(args.slug):
        errs.append(
            f"slug 非法: {args.slug!r} —— 只允许小写字母/数字/._-（可前导下划线），"
            "不含空格与路径分隔符"
        )
    elif not re.search(r"[a-z0-9]", args.slug):
        errs.append(f"slug 非法: {args.slug!r} —— 至少要含一个字母或数字")
    if res.used.get(res.next_num):
        errs.append(f"编号 {fmt_id(res.next_num)} 已被占用: {res.used[res.next_num]}")
    if args.type and args.type not in KNOWN_TYPES:
        # 不阻断，只提示 —— 允许新类型，但要看得见
        errs.append(
            f"type 不在受控词表内: {args.type!r}（已知: {', '.join(KNOWN_TYPES)}）"
        )
    return errs


# ── 3. 生成骨架 ─────────────────────────────────────────────────────────
def render(new_id: str, args) -> str:
    path = args.path or ""
    return TEMPLATE.format(
        id=new_id,
        status="active",
        type=args.type,
        tags=", ".join(t.strip() for t in args.tags.split(",") if t.strip()),
        related=f"'{args.related}'" if args.related else "''",
        host=args.host,
        port=args.port,
        path=path,
        path_display=path or "（待填写）",
        title=args.title or args.slug,
        today=date.today().isoformat(),
    )


def unique_target(d: Path, slug: str) -> Path:
    """文件名撞车时加 -2 / -3 后缀，绝不覆盖已有文件。"""
    t = d / f"{slug}.md"
    n = 2
    while t.exists():
        t = d / f"{slug}-{n}.md"
        n += 1
    return t


# ── 4. 输出 ─────────────────────────────────────────────────────────────
def show_next(root: Path, as_json: bool):
    res = scan(root)
    if as_json:
        print(json.dumps({
            "next_id": fmt_id(res.next_num),
            "next_num": res.next_num,
            "max_used": fmt_id(res.max_num),
            "total": res.total,
            "malformed": res.malformed,
        }, ensure_ascii=False, indent=2))
        return 0

    print(f"档案根目录 : {root}")
    print(f"已用编号数 : {res.total}")
    print(f"当前最大号 : {fmt_id(res.max_num)}")
    print(f"下一个编号 : {fmt_id(res.next_num)}")
    if res.malformed:
        print(f"\n[警告] {len(res.malformed)} 处异常:")
        for m in res.malformed:
            print(f"  - {m}")
    return 0


def create(root: Path, args) -> int:
    res = scan(root)
    errs = validate(args, res)

    hard = [e for e in errs if not e.startswith("type 不在")]
    soft = [e for e in errs if e.startswith("type 不在")]

    if hard:
        print("[拒绝执行]", file=sys.stderr)
        for e in hard:
            print(f"  - {e}", file=sys.stderr)
        return 2
    for e in soft:
        print(f"[提示] {e}", file=sys.stderr)

    new_id = fmt_id(res.next_num)
    body = render(new_id, args)

    out_dir = root / args.dir
    target = unique_target(out_dir, f"{new_id}-{args.slug}")

    print(f"编号      : {new_id}")
    print(f"落点目录  : {out_dir}")
    print(f"目标文件  : {target.name}")
    print(f"字节数    : {len(body.encode('utf-8'))}")

    if args.dry_run:
        print("\n--- DRY RUN，未落盘 ---")
        print(body)
        return 0

    if not out_dir.is_dir():
        print(f"[错误] 目录不存在: {out_dir}", file=sys.stderr)
        return 1

    # 独占创建：文件已存在就报错，不覆盖
    try:
        with open(target, "x", encoding="utf-8", newline="\n") as fh:
            fh.write(body)
    except FileExistsError:
        print(f"[错误] 文件已存在，未覆盖: {target}", file=sys.stderr)
        return 2

    # 落盘后再核一遍编号唯一性
    after = scan(root)
    uniq = len(after.used)
    print(f"\n[成功] 已创建: {target}")
    print(f"[校验] 扫描到编号 {after.total} 个，去重后 {uniq} 个，当前最大号 {fmt_id(after.max_num)}")
    print(f"[校验] 本次新号未撞车: {'是' if uniq == after.total else '否（存在历史撞号，见 next 的警告）'}")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(
        prog="archive_helper.py",
        description="Obsidian 项目档案辅助工具 —— 算编号 / 出骨架",
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    pn = sub.add_parser("next", help="计算下一个 A 编号")
    pn.add_argument("--json", action="store_true")
    pn.add_argument("--root", default=str(VAULT_ARCHIVE))

    pw = sub.add_parser("new", help="生成一个新档案骨架")
    pw.add_argument("--slug", required=True, help="文件名主体，小写英文，如 kb-router")
    pw.add_argument("--title", default="", help="档案标题（中文可）")
    pw.add_argument("--type", default="自建资产", help="受控词表: " + " / ".join(KNOWN_TYPES))
    pw.add_argument("--tags", default="", help="逗号分隔")
    pw.add_argument("--related", default="", help='如 "[[A0319]] [[A0320]]"')
    pw.add_argument("--host", default="windows")
    pw.add_argument("--port", default="无")
    pw.add_argument("--path", default="", help="项目路径，建议用 / 分隔")
    pw.add_argument("--dir", default=DEFAULT_DIR, help=f"落点子目录，默认 {DEFAULT_DIR}")
    pw.add_argument("--dry-run", action="store_true", help="只打印不落盘")
    pw.add_argument("--root", default=str(VAULT_ARCHIVE))

    a = p.parse_args()
    root = Path(a.root)

    if a.cmd == "next":
        return show_next(root, a.json)
    return create(root, a)


if __name__ == "__main__":
    sys.exit(main())
