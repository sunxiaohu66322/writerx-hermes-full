#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""brain.py — DSH ⇄ 主机知识源桥接检索器。

把"统一记忆库"(I:/.hermes/memories) 与 "Obsidian 主知识库" 变成 DSH 智能体
可直接调用的证据来源：关键词检索、按名读取、列出主题、写入新胶囊。

设计约束：
- 只读优先。唯一的写操作是 `write` 子命令，且必须过 validate_capsule.py 闸门。
- 纯标准库（os/json/re/argparse/hashlib/tempfile），不假设任何第三方依赖。
- 输出是给智能体看的：命中绝对路径 + 行号 + 片段，便于直接 read 下钻。

用法示例：
    python brain.py status
    python brain.py search 记忆库 部署 --source memory
    python brain.py search "网银 输入框" --limit 5
    python brain.py read cc-switch-control-mode-truth
    python brain.py read "I:/.hermes/memories/INDEX.md" --lines 40
    python brain.py topics --limit 30
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

CONFIG_NAME = "config.json"
SKILL_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = SKILL_DIR / CONFIG_NAME

TEXT_SUFFIXES = {".md", ".markdown", ".txt", ".canvas", ".json", ".yaml", ".yml"}

# ---------------------------------------------------------------------------
# 配置与基础工具
# ---------------------------------------------------------------------------


def load_config() -> dict:
    if not CONFIG_PATH.exists():
        die(f"配置缺失: {CONFIG_PATH}")
    with CONFIG_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def norm_path(raw: str) -> Path:
    """把配置里的 I:/.hermes/... 这类正斜杠盘符路径还原成平台路径。"""
    text = str(raw).replace("\\", "/")
    match = re.match(r"^([A-Za-z]):/(.*)$", text)
    if match and os.name == "nt":
        return Path(f"{match.group(1)}:\\" + match.group(2).replace("/", "\\"))
    return Path(text)


def die(message: str, code: int = 2) -> None:
    print(f"ERROR: {message}", file=sys.stderr)
    raise SystemExit(code)


def read_text(path: Path) -> str:
    """宽容读取：BOM/UTF-8/GB18030 依次尝试，最后丢字符保底。"""
    data = path.read_bytes()
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def is_probably_text(path: Path) -> bool:
    if path.suffix.lower() in TEXT_SUFFIXES:
        return True
    return path.suffix == ""


def short(path: Path, base: Path | None = None) -> str:
    if base is not None:
        try:
            return str(path.relative_to(base)).replace("\\", "/")
        except ValueError:
            pass
    return str(path)


# ---------------------------------------------------------------------------
# 遍历
# ---------------------------------------------------------------------------


def iter_files(root: Path, globs: list[str], skip_dirs: list[str], max_bytes: int, cap: int):
    """按 glob 白名单遍历，跳过重目录与超大文件；超过 cap 个文件即停。"""
    skipped = {name.lower() for name in skip_dirs}
    count = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d.lower() not in skipped]
        current = Path(dirpath)
        for name in filenames:
            candidate = current / name
            if not is_probably_text(candidate):
                continue
            try:
                rel = candidate.relative_to(root).as_posix()
            except ValueError:
                continue
            if not any(fnmatch.fnmatch(rel, pattern) or candidate.match(pattern) for pattern in globs):
                continue
            try:
                if candidate.stat().st_size > max_bytes:
                    continue
            except OSError:
                continue
            count += 1
            if count > cap:
                return
            yield candidate


# ---------------------------------------------------------------------------
# 检索
# ---------------------------------------------------------------------------


def build_matchers(query: str) -> list[re.Pattern]:
    """把查询拆成词元；引号内短语当成整体，其余按空白分词（全部命中才算命中）。"""
    terms: list[str] = []
    for phrase in re.findall(r'"([^"]+)"|“([^”]+)”', query):
        picked = phrase[0] or phrase[1]
        if picked.strip():
            terms.append(picked.strip())
    residue = re.sub(r'"[^"]+"|“[^”]+”', " ", query)
    terms.extend(token for token in re.split(r"[\s,，、]+", residue) if token)
    if not terms:
        die("查询为空")
    return [re.compile(re.escape(term), re.IGNORECASE) for term in terms]


def score_file(path: Path, base: Path, matchers: list[re.Pattern]) -> dict | None:
    """对单个文件打分。标题/标签命中权重高，正文命中权重低。"""
    text = read_text(path)
    lines = text.splitlines()
    rel = short(path, base)

    # 全量命中门槛：每个词元都必须出现在文件里
    if not all(matcher.search(text) for matcher in matchers):
        return None

    frontmatter = text[:1200] if text.startswith("---") else ""
    score = 0.0
    for matcher in matchers:
        if matcher.search(rel):
            score += 12.0
        if matcher.search(frontmatter):
            score += 8.0

    best_line = 0
    best_text = ""
    best_hits = 0
    for number, line in enumerate(lines, start=1):
        hits = sum(1 for matcher in matchers if matcher.search(line))
        if hits == 0:
            continue
        if line.startswith("#"):
            hits += 1
        if hits > best_hits or (hits == best_hits and not best_text):
            best_hits = hits
            best_line = number
            best_text = line.strip()
    score += best_hits * 3.0

    total_hits = sum(len(matcher.findall(text)) for matcher in matchers)
    score += min(total_hits, 20) * 0.4
    if path.name == "INDEX.md" or path.name == "MEMORY.md":
        score += 6.0

    return {
        "path": str(path),
        "rel": rel,
        "base": str(base),
        "line": best_line,
        "snippet": best_text[:400],
        "score": round(score, 1),
        "hits": total_hits,
    }


def source_roots(source: str, config: dict) -> list[tuple[str, Path, dict]]:
    """返回 (名称, 根路径, 源配置) 列表。

    vaultAiHub 是 vault 的子树，默认 all 只取 vault，避免同一文件重复命中；
    需要只搜 AI 互动库时显式传 --source vaultAiHub。
    """
    sources = config["sources"]
    if source == "all":
        names = ["memory", "vault"]
    elif source == "memory":
        names = ["memory"]
    else:
        names = [source]
    picked = []
    for name in names:
        entry = sources.get(name)
        if entry is None:
            die(f"未知数据源: {name}（可选: {', '.join(sources)}）")
        picked.append((name, norm_path(entry["path"]), entry))
    return picked


def cmd_search(args, config: dict) -> int:
    matchers = build_matchers(args.query)
    defaults = config["defaults"]
    limit = args.limit or defaults["limit"]
    snippet_chars = defaults["snippetChars"]
    cap = defaults["maxScanFiles"]

    results: list[dict] = []
    seen: set[str] = set()
    scanned = 0
    for name, root, entry in source_roots(args.source, config):
        if not root.exists():
            print(f"[warn] 数据源不可用，跳过: {name} -> {root}", file=sys.stderr)
            continue
        max_bytes = entry.get("maxFileBytes", 4194304)
        skip_dirs = entry.get("skipDirs", [])
        globs = entry.get("globs") or [entry.get("glob", "**/*.md")]
        globs = [globs] if isinstance(globs, str) else list(globs)
        if args.include_extra:
            extra = entry.get("alsoGlobs", [])
            globs.extend([extra] if isinstance(extra, str) else list(extra))
        for path in iter_files(root, globs, skip_dirs, max_bytes, cap):
            key = str(path.resolve()).casefold()
            if key in seen:
                continue
            seen.add(key)
            scanned += 1
            hit = score_file(path, root, matchers)
            if hit is not None:
                hit["source"] = name
                hit["snippet"] = hit["snippet"][:snippet_chars]
                results.append(hit)

    results.sort(key=lambda item: item["score"], reverse=True)
    top = results[:limit]

    print(f"# brain search: {args.query}")
    print(f"扫描文件 {scanned} 个，命中 {len(results)} 个，显示前 {len(top)} 个\n")
    if not top:
        print("（无命中）建议：换更短的关键词；或先跑 `topics` 看记忆库主题分布。")
        return 1
    for index, hit in enumerate(top, start=1):
        print(f"{index}. [{hit['source']}] {hit['rel']}")
        print(f"   文件: {hit['path']}")
        if hit["line"]:
            print(f"   行 {hit['line']}: {hit['snippet']}")
        print(f"   score={hit['score']} hits={hit['hits']}")
    print("\n下钻：python brain.py read <文件路径或胶囊名>")
    return 0


def cmd_read(args, config: dict) -> int:
    target = args.target
    path = Path(target)
    if not path.exists():
        resolved = resolve_capsule(target, config)
        if resolved is None:
            die(f"找不到条目: {target}（既不是存在的路径，也不是记忆库里的胶囊名）")
        path = resolved

    text = read_text(path)
    lines = text.splitlines()
    total = len(lines)
    limit = args.lines or 250
    shown = lines[:limit]
    print(f"# {path}")
    print(f"# 行数 {total}，显示前 {len(shown)} 行\n")
    for number, line in enumerate(shown, start=1):
        print(f"{number:>4}| {line}")
    if total > len(shown):
        print(f"\n... 省略 {total - len(shown)} 行；用 --lines {total} 读全文")
    return 0


def resolve_capsule(name: str, config: dict) -> Path | None:
    """按文件名（可省略 .md）模糊定位记忆库胶囊。"""
    root = norm_path(config["sources"]["memory"]["path"])
    wanted = name.strip().lower()
    if not wanted.endswith(".md"):
        wanted += ".md"
    exact = root / wanted
    if exact.exists():
        return exact
    candidates = []
    for path in root.rglob("*.md"):
        stem = path.name.lower()
        if stem == wanted:
            return path
        if wanted.removesuffix(".md") in stem:
            candidates.append(path)
    if len(candidates) == 1:
        return candidates[0]
    if candidates:
        listing = "\n  ".join(short(item, root) for item in candidates[:20])
        die(f"「{name}」匹配到多个胶囊，请写更精确的名字：\n  {listing}")
    return None


def cmd_topics(args, config: dict) -> int:
    root = norm_path(config["sources"]["memory"]["path"])
    if not root.exists():
        die(f"记忆库不可用: {root}")
    limit = args.limit or 40
    rows = []
    for path in sorted(root.rglob("*.md")):
        try:
            stat = path.stat()
        except OSError:
            continue
        rows.append((stat.st_mtime, path, stat.st_size))
    rows.sort(reverse=True)
    print(f"# 记忆库主题（{root}）")
    print(f"共 {len(rows)} 个文件，按修改时间倒序显示前 {limit} 个\n")
    for mtime, path, size in rows[:limit]:
        stamp = __import__("datetime").datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M")
        print(f"{stamp}  {size:>7}B  {short(path, root)}")
    print("\n索引速查：python brain.py read INDEX.md --lines 80")
    return 0


def cmd_write(args, config: dict) -> int:
    """写入新经验胶囊：校验闸门 -> 原子写 -> 登记 bridge 索引。"""
    content = args.content
    if content is None:
        content = sys.stdin.read()
    if not content.strip():
        die("内容为空，未写入")
    if "触发" not in content or "行动" not in content:
        die("拒绝写入：胶囊必须包含「触发:」与「行动:」字段（铁律1）")

    target_dir = norm_path(config["writeTarget"]["dir"])
    target_dir.mkdir(parents=True, exist_ok=True)

    slug = args.name
    if not slug:
        stamp = __import__("datetime").datetime.now().strftime("%Y%m%d-%H%M%S")
        slug = f"dsh-capsule-{stamp}"
    if not slug.endswith(".md"):
        slug += ".md"
    target = target_dir / slug

    validator = norm_path(config["sources"]["memory"].get("validator", ""))
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".md", delete=False) as handle:
        handle.write(content)
        staged = Path(handle.name)
    try:
        if validator.exists():
            proc = subprocess.run(
                [sys.executable, str(validator), str(staged)],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
            )
            if proc.stdout.strip():
                print(proc.stdout.strip())
            if proc.stderr.strip():
                print(proc.stderr.strip(), file=sys.stderr)
            if proc.returncode != 0:
                die("校验未通过，未写入（先修格式再重试）", 1)
        else:
            print(f"[warn] 未找到校验器 {validator}，跳过格式校验", file=sys.stderr)

        with target.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(content if content.endswith("\n") else content + "\n")
    finally:
        staged.unlink(missing_ok=True)

    index = norm_path(config["writeTarget"]["bridgeIndex"])
    index.parent.mkdir(parents=True, exist_ok=True)
    from datetime import datetime
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    header = "# DSH 桥接写入登记\n\n> 由 DSH brain-bridge 写入的胶囊登记（主人维护的 INDEX.md 不在此处改动）。\n\n| 时间 | 文件 |\n|------|------|\n"
    if not index.exists():
        index.write_text(header, encoding="utf-8")
    with index.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write(f"| {stamp} | {slug} |\n")

    print(f"已写入: {target}")
    print(f"已登记: {index}")
    print("提醒：写入已登记到 L1-bridge-index.md；INDEX.md / MEMORY.md 由主人维护，不要手改。")
    return 0


def cmd_status(args, config: dict) -> int:
    print("# brain-bridge 状态\n")
    print(f"技能目录 : {SKILL_DIR}")
    print(f"配置     : {CONFIG_PATH}\n")
    for name, entry in config["sources"].items():
        root = norm_path(entry["path"])
        exists = root.exists()
        files = 0
        size = 0
        if exists:
            for path in root.rglob("*.md"):
                try:
                    stat = path.stat()
                except OSError:
                    continue
                files += 1
                size += stat.st_size
        flag = "OK " if exists else "缺失"
        print(f"[{flag}] {name:<12} {entry['label']}")
        print(f"        {root}")
        if exists:
            print(f"        md 文件 {files} 个，{size / 1048576:.2f} MB")
        print()
    memory = config["sources"]["memory"]
    validator = norm_path(memory.get("validator", ""))
    print(f"校验器   : {validator} {'OK' if validator.exists() else '缺失'}")
    print(f"写入目标 : {norm_path(config['writeTarget']['dir'])}")
    print(f"写入登记 : {norm_path(config['writeTarget']['bridgeIndex'])}")
    return 0


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="brain.py",
        description="DSH 记忆库/知识库桥接检索器",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_search = sub.add_parser("search", help="跨库关键词检索")
    p_search.add_argument(
        "query", nargs="+",
        help="关键词（可写多个词，全部命中才算命中；双引号内为整短语）",
    )
    p_search.add_argument("--source", default="all", help="all|memory|vault|vaultAiHub（默认 all）")
    p_search.add_argument("--limit", type=int, default=0, help="显示条数（默认取配置）")
    p_search.add_argument(
        "--include-extra", action="store_true", dest="include_extra",
        help="额外搜明细层（记忆库的 phoenix/facts.json 事实库）",
    )
    p_search.set_defaults(func=cmd_search)

    p_read = sub.add_parser("read", help="按路径或胶囊名读取")
    p_read.add_argument("target", help="绝对/相对路径，或记忆库胶囊名（可省 .md）")
    p_read.add_argument("--lines", type=int, default=0, help="显示行数（默认 250）")
    p_read.set_defaults(func=cmd_read)

    p_topics = sub.add_parser("topics", help="列出记忆库最近修改的主题")
    p_topics.add_argument("--limit", type=int, default=0)
    p_topics.set_defaults(func=cmd_topics)

    p_write = sub.add_parser("write", help="写入经验胶囊（过校验闸门）")
    p_write.add_argument("--name", default="", help="文件名（默认 dsh-capsule-<时间戳>.md）")
    p_write.add_argument("--content", default=None, help="胶囊正文；省略则读 stdin")
    p_write.set_defaults(func=cmd_write)

    p_status = sub.add_parser("status", help="数据源可用性与规模")
    p_status.set_defaults(func=cmd_status)

    return parser


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    parser = build_parser()
    args = parser.parse_args()
    if args.command == "search":
        args.query = " ".join(args.query)
    config = load_config()
    return args.func(args, config)


if __name__ == "__main__":
    raise SystemExit(main())
