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

权重表（2026-10-13 主人指令 · 第 2 部分）：
  status 权重、同源折叠、来源权重照做；
  ⚠️ `updated` 时间权重默认关闭 —— 库里 1275/1281 篇都是 10-07~10-10 整理的，
  加"最近 30 天 +10"会让全部切片同额加分（等于没加），却把 6 篇真正的人工词条
  （2026-06-30）压到"超 180 天 +0"。要用时间做版本新旧判断，走同源折叠里的 updated 比较，
  那条只在"同一个 origin 的多个版本之间"起作用，不会跨条目误伤。
  要开这一档：环境变量 BRAIN_DATE_WEIGHT=1。

新增三件（第 2/3/4 部分）：
  ① `_frontmatter()` —— 解析 YAML 头（status / updated / created / origin），不引第三方。
  ② `knowledge_date` —— 事件发生时间：正文日期 → origin 文件名日期 → created，取不到为 None。
     与 `updated`（最后一次整理时间）分槽存放，绝不混用。
  ③ `origin` 归组折叠 —— 同一 origin 只出最新一条，其余折成"历史版本 N 个"。
     只影响输出，不删文件、不改文件。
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
from datetime import datetime, timezone
from pathlib import Path

CONFIG_NAME = "config.json"
SKILL_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = SKILL_DIR / CONFIG_NAME

TEXT_SUFFIXES = {".md", ".markdown", ".txt", ".canvas", ".json", ".yaml", ".yml"}

# --- 知识路由权重表（2026-10-13） -------------------------------------------
STATUS_WEIGHT = {"active": 30.0, "confirmed": 20.0, "draft": -20.0, "": 0.0}

# 来源权重：人工词条 > 自动切片 > 镜像副本
SOURCE_ROLE_WEIGHT = {"manual_wiki": 30.0, "auto_wiki": 10.0, "mirror": -20.0}

# ⚠️ 默认关闭，原因见文件头 docstring（会让 1275 篇同额加分、反而压掉 6 篇人工词条）
DATE_WEIGHT_ENABLED = os.environ.get("BRAIN_DATE_WEIGHT", "0") == "1"
DATE_WEIGHT_BANDS = ((30, 10.0), (180, 5.0))   # (天数上限, 加分)

# 同一 origin 的多个版本按 updated 折叠；非 Wiki 源默认不折叠
FOLD_MIN_GROUP = 2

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


# --- 长中文串的命中兜底（2026-10-22 修） -------------------------------------
_LONG_CJK_MIN = 6
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
# 长句降级用的停用词（**必须先替换长的**，否则「我之前」会被「我」切坏）
_STOP_WORDS = sorted((
    "我之前", "你之前", "我们之前", "是什么", "为什么", "怎么办", "怎么样",
    "应该", "可以", "是不是", "是否", "哪些", "哪个", "什么", "怎么", "如何",
    "这个", "那个", "这些", "那些", "一个", "一下", "现在", "之前", "以后",
    "的", "了", "过", "着", "吗", "呢", "啊", "吧", "对", "和", "与", "在",
    "有", "是", "我", "你", "他", "她", "它", "这", "那", "就", "都", "也",
    "还", "把", "被", "让", "给", "从", "到", "说", "做", "会", "能", "不",
    "很", "最", "更", "又", "再", "才", "只", "里", "上", "下",
), key=len, reverse=True)


def _core_segments(term: str) -> list[str]:
    """长中文串 → 实义段。虚词一律当分隔符丢掉。"""
    text = term
    for word in _STOP_WORDS:
        text = text.replace(word, " ")
    return [piece for piece in text.split() if len(piece) >= 2]


def _term_hits(matcher: re.Pattern, text: str) -> int:
    """单个词元在这份文件里的命中强度：0 = 不命中，>0 = 命中（数值即段数）。

    2026-10-22 实测缺陷：中文没有空格，build_matchers 会把一整句中文当成**一个**
    词元，长句永远不可能作为连续子串出现 —— 必然 0 命中。

    修法：**短词完全不动**（<6 字或非中文仍要求精确命中）。只对长中文串先剥离
    虚词降级成实义段，例如「我之前对验证等级的判断是什么」→ ["验证等级", "判断"]，
    至少一半实义段精确出现才算命中。

    ⚠️ 第一版我用的是纯 bigram 兜底，实测**不能用**：它靠「是什么」「的判断」这类
    虚词凑出假命中，让 172 个无关文件通过门槛，而评分里它们 hits=0、只靠
    status 权重（30 分）排到最前 —— 比原来的 0 命中更误导。所以改成先降级、再匹配。
    """
    if matcher.search(text):
        return 1
    term = matcher.pattern
    if len(term) < _LONG_CJK_MIN or not _CJK_RE.search(term):
        return 0
    segments = _core_segments(term)
    if not segments:
        return 0
    hit_segments = [segment for segment in segments if segment in text]
    if not hit_segments:
        return 0
    # 至少命中一半实义段
    if len(hit_segments) * 2 < len(segments):
        return 0
    # 且必须有一个「长段」（≥3 字）命中 —— 否则「判断」这类 2 字泛词就能混进门，
    # 实测长句会因此放出 611 条无关命中，比原来的 0 命中更误导
    if not any(len(segment) >= 3 for segment in hit_segments):
        return 0
    return sum(min(len(segment), 6) for segment in hit_segments)


def _frontmatter(text: str) -> dict:
    """解析 md 的 YAML 头。只手写平铺 `key: value`，不引 yaml 依赖。

    取不出就返回空 dict —— 调用方一律按"无字段"处理，绝不因为解析失败而丢文件。
    """
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end < 0:
        return {}
    fields: dict = {}
    for line in text[3:end].splitlines():
        line = line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, _, value = line.partition(":")
        fields[key.strip().lower()] = value.strip().strip("'\"")
    return fields


# 2026-10-13、2026/10/13、2026年10月13日 三种写法都要认
_DATE_PATTERNS = (
    re.compile(r"(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})"),
    re.compile(r"(20\d{2})年(\d{1,2})月(\d{1,2})日"),
)


def _as_date(value: str):
    """把字符串里的第一个日期抽成 datetime；抽不到返回 None。"""
    if not value:
        return None
    for pattern in _DATE_PATTERNS:
        match = pattern.search(str(value))
        if not match:
            continue
        try:
            year, month, day = (int(part) for part in match.groups())
            return datetime(year, month, day, tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _knowledge_date(fields: dict, text: str, path: Path):
    """知识**发生**时间，与 `updated`（最后一次整理时间）分槽存放。

    优先级（第 3 部分原文）：① 正文日期 → ② origin 文件名日期 → ③ created/ctime。
    取不到返回 None，**不拿整理时间冒充** —— 冒充正是"记忆混乱"的病根。
    """
    body = text.split("\n---", 1)[-1] if text.startswith("---") else text
    hit = _as_date(body[:2000])
    if hit:
        return hit

    for key in ("knowledge_date", "origin", "source"):
        hit = _as_date(fields.get(key, ""))
        if hit:
            return hit

    hit = _as_date(fields.get("created", ""))
    if hit:
        return hit

    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
    except OSError:
        return None


def source_role(rel: str) -> tuple[str, float]:
    """判定条目角色并给出来源权重（第 2 部分第 3 条）。

    人工 Wiki = 人工写的词条（vicky/concepts 里非 `自动-` 前缀的）
    自动 Wiki = 整理器产出的切片（`自动-` 前缀）
    mirror    = hermes-mirror 同步副本（第三份拷贝，检索里该沉底）
    """
    low = rel.replace("\\", "/").lower()
    name = low.rsplit("/", 1)[-1]
    if "hermes-mirror" in low:
        return "mirror", SOURCE_ROLE_WEIGHT["mirror"]
    if "/concepts/" in low or "00-wiki" in low:
        if name.startswith("自动-"):
            return "auto_wiki", SOURCE_ROLE_WEIGHT["auto_wiki"]
        return "manual_wiki", SOURCE_ROLE_WEIGHT["manual_wiki"]
    return "other", 0.0


def _date_weight(updated) -> float:
    """`updated` 时间权重。默认关闭 —— 打开会误伤 6 篇人工词条，见文件头说明。"""
    if not DATE_WEIGHT_ENABLED or updated is None:
        return 0.0
    age = (datetime.now(timezone.utc) - updated).days
    for limit, bonus in DATE_WEIGHT_BANDS:
        if age <= limit:
            return bonus
    return 0.0


def score_file(path: Path, base: Path, matchers: list[re.Pattern]) -> dict | None:
    """对单个文件打分。标题/标签命中权重高，正文命中权重低。

    2026-10-13 追加三档权重（status / 来源 / updated）与 knowledge_date 抽取。
    **老的四项（rel / frontmatter / best_hits / total_hits）一个没动** —— 只是往上加。
    """
    text = read_text(path)
    lines = text.splitlines()
    rel = short(path, base)

    # 命中门槛（2026-10-22 二次修）：单词查询仍要求全中，多词查询改为「按词元数递减」。
    # 原因：build_matchers 会把用户用空格分开的中文词各自成一个词元，全中要求
    # 使「白底图 换背景」「商品图 白底图 换背景」这类自然描述必然 0 命中
    # （实测 brain.py 0 条、同义查询走 9123 有 5 条）。门槛放宽后靠 miss 扣分
    # 与 hit_count 排序压噪声，而不是靠「全中」这个过于严格的闸门。
    term_hits = [_term_hits(matcher, text) for matcher in matchers]
    hit_count = sum(1 for strength in term_hits if strength > 0)
    miss_count = len(matchers) - hit_count
    # 1 个词元：必须命中（与改前完全一致）；2 个：中 1 个即可；≥3 个：至少中 2 个
    need_hits = 1 if len(matchers) <= 2 else 2
    if hit_count < need_hits:
        return None

    fields = _frontmatter(text)
    status = fields.get("status", "").lower()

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
    # 长句降级命中同样计分 —— 否则「关键词一个没命中、只靠 status 权重」的文件
    # 会排到最前（2026-10-22 实测过这个假象：hits=0 却 score=30 排第 1）
    score += sum(term_hits) * 6.0
    # 未命中的词元逐个扣分（2026-10-22）：放宽门槛后必须让「只沾一个词」的文件
    # 沉下去，否则常见词（商品图/视频/AI）会把库刷满。留痕见 reports 实测。
    if miss_count:
        score -= miss_count * 4.0
    if path.name == "INDEX.md" or path.name == "MEMORY.md":
        score += 6.0

    # --- 新增三档 -----------------------------------------------------------
    role, role_bonus = source_role(rel)
    status_bonus = STATUS_WEIGHT.get(status, 0.0)
    updated = _as_date(fields.get("updated", "")) or _as_date(fields.get("created", ""))
    date_bonus = _date_weight(updated)
    score += status_bonus + role_bonus + date_bonus

    return {
        "path": str(path),
        "rel": rel,
        "base": str(base),
        "line": best_line,
        "snippet": best_text[:400],
        "score": round(score, 1),
        "hits": total_hits,
        "hit_count": hit_count,
        "term_count": len(matchers),
        "miss_count": miss_count,
        "partial": miss_count > 0,
        # 折叠与排序用的元数据（第 3/4 部分）
        "status": status,
        "role": role,
        "origin": fields.get("origin", "") or path.stem,
        "updated": updated,
        "knowledge_date": _knowledge_date(fields, text, path),
        "superseded_by": fields.get("superseded_by", ""),
        "bonus": {"status": status_bonus, "role": role_bonus, "date": date_bonus},
    }


def _fmt_date(value) -> str:
    return value.strftime("%Y-%m-%d") if value else "—"


def fold_versions(hits: list[dict]) -> list[dict]:
    """同源折叠（第 2 部分第 4 条 / 第 4 部分）：同一 origin 只留最新一条。

    **只改返回集，不碰磁盘** —— 历史版本全部原样留在 `concepts/` 里，
    折叠掉的数量写进 `history_count`，输出时显示成"历史版本 N 个"。
    最新 = updated 最大；updated 相同时按分数高的那条。
    """
    groups: dict[str, list[dict]] = {}
    order: list[str] = []
    for hit in hits:
        key = (hit.get("origin") or hit["rel"]).casefold()
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(hit)

    kept: list[dict] = []
    for key in order:
        members = groups[key]
        if len(members) < FOLD_MIN_GROUP:
            kept.extend(members)
            continue
        members = sorted(
            members,
            key=lambda h: (h.get("updated") or datetime.min.replace(tzinfo=timezone.utc), h["score"]),
            reverse=True,
        )
        winner = members[0]
        dropped = members[1:]
        winner["history_count"] = len(dropped)
        winner["history_files"] = [h["rel"] for h in dropped]
        # 被折叠的旧版本，把 earliest→latest 的事件时间窗带上去（第 6 部分测试 4 要用）
        stamps = [h.get("knowledge_date") for h in members if h.get("knowledge_date")]
        if stamps:
            winner["knowledge_span"] = (min(stamps), max(stamps))
        kept.append(winner)
    return kept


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

    raw_hits = len(results)
    results.sort(key=lambda item: (item["score"], item.get("hit_count", 0)), reverse=True)

    # 第 2 部分第 4 条：同源折叠。**只改返回集，磁盘上一个文件不动。**
    if not getattr(args, "no_fold", False):
        results = fold_versions(results)
        results.sort(key=lambda item: (item["score"], item.get("hit_count", 0)), reverse=True)

    top = results[:limit]

    print(f"# brain search: {args.query}")
    if raw_hits != len(results):
        print(f"扫描文件 {scanned} 个，命中 {raw_hits} 个，同源折叠后 {len(results)} 条，显示前 {len(top)} 个\n")
    else:
        print(f"扫描文件 {scanned} 个，命中 {len(results)} 个，显示前 {len(top)} 个\n")
    if not top:
        print("（无命中）建议：换更短的关键词；或先跑 `topics` 看记忆库主题分布。")
        return 1
    for index, hit in enumerate(top, start=1):
        tag = f"[{hit['source']}]" + (f" [{hit.get('role')}]" if hit.get("role", "other") != "other" else "")
        status = hit.get("status") or "—"
        print(f"{index}. {tag} {hit['rel']}")
        print(f"   文件: {hit['path']}")
        print(f"   status={status} updated={_fmt_date(hit.get('updated'))} 事件时间={_fmt_date(hit.get('knowledge_date'))}")
        if hit["line"]:
            print(f"   行 {hit['line']}: {hit['snippet']}")
        print(f"   score={hit['score']} hits={hit['hits']} 加权={hit.get('bonus')}"
              + (f" [部分命中 {hit['hit_count']}/{hit['term_count']} 词]" if hit.get("partial") else ""))
        if hit.get("history_count"):
            print(f"   ↳ 同一来源另有历史版本 {hit['history_count']} 个（未删除，原件在库）")
            for old in hit.get("history_files", [])[:3]:
                print(f"     · {old}")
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
    p_search.add_argument("--no-fold", action="store_true", help="关闭同源折叠，显示全部历史版本")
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
