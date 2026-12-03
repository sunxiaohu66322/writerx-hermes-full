#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""收藏视频检索 —— 补上 brain.py 扫不到的「只有标题、还没转写」那一层。

背景（2026-10-22 验收结论 B）：
  收藏 5377 → 有可读标题 5277 → 落地知识卡 938 → 进向量索引 513。
  brain.py 只扫 md 文件，所以前面那 5277 条**连标题都搜不到**。
  本脚本不改索引、不建库、不动采集流程 —— 只是把已有的 sqlite 表读出来做匹配。

边界（必须遵守）：
  · 只读 knowledge_pipeline.db，不写入、不更新任何 status 字段。
  · 链接是 **由 aweme_id 构造** 的（videos 表没有 url 字段），输出里逐条标注，
    不得当成库中真值。
  · 不做语义向量检索 —— 这里只做「词命中」，语义那部分走 9123 的 kb/search。

用法：
  python video_search.py "商品图 白底图 换背景"
  python video_search.py "AI商品图 白底图 换背景 换角度" --limit 5
  python video_search.py "商品图 换背景" --json
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sqlite3
import sys
from pathlib import Path

DB_DEFAULT = Path(
    r"G:\Users\Administrator\Documents\deepseek-harness\default-workspace"
    r"\重建车间\数据\knowledge_pipeline.db"
)

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_LONG_CJK_MIN = 6

# 与 brain.py 保持同一份停用词（长词必须先替换，否则「我之前」会被「我」切坏）
_STOP_WORDS = sorted((
    "我之前", "你之前", "我们之前", "是什么", "为什么", "怎么办", "怎么样",
    "应该", "可以", "是不是", "是否", "哪些", "哪个", "什么", "怎么", "如何",
    "这个", "那个", "这些", "那些", "一个", "一下", "现在", "之前", "以后",
    "的", "了", "过", "着", "吗", "呢", "啊", "吧", "对", "和", "与", "在",
    "有", "是", "我", "你", "他", "她", "它", "这", "那", "就", "都", "也",
    "还", "把", "被", "让", "给", "从", "到", "说", "做", "会", "能", "不",
    "很", "最", "更", "又", "再", "才", "只", "里", "上", "下",
), key=len, reverse=True)


def core_segments(text: str) -> list[str]:
    """长中文串 → 实义段。虚词当分隔符丢掉。"""
    for word in _STOP_WORDS:
        text = text.replace(word, " ")
    return [piece for piece in text.split() if len(piece) >= 2]


def build_segments(query: str) -> list[str]:
    """查询 → 参与匹配的段。先按空格/逗号切；每块过长且含中文才降级。"""
    segments: list[str] = []
    for token in re.split(r"[\s,，、]+", query):
        token = token.strip()
        if not token:
            continue
        if len(token) >= _LONG_CJK_MIN and _CJK_RE.search(token):
            segments.extend(core_segments(token))
        else:
            segments.append(token)
    # 去重保序
    seen: set[str] = set()
    ordered: list[str] = []
    for segment in segments:
        key = segment.casefold()
        if key not in seen:
            seen.add(key)
            ordered.append(segment)
    return ordered


def load_rows(db_path: Path) -> list[dict]:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        cursor = conn.execute(
            "SELECT aweme_id, title, author, folder_name, category_tags, "
            "download_status, subtitle_status, knowledge_status, "
            "subtitle_path, knowledge_path, video_path, publish_time "
            "FROM videos"
        )
        return [dict(row) for row in cursor]
    finally:
        conn.close()


def exists(path_text) -> bool:
    if not path_text:
        return False
    try:
        return Path(path_text).exists()
    except OSError:
        return False


def score_row(row: dict, segments: list[str], raw_query: str, weights: dict) -> dict | None:
    title = row.get("title") or ""
    blob = " ".join((
        title,
        row.get("author") or "",
        row.get("folder_name") or "",
        row.get("category_tags") or "",
    ))
    hit = [segment for segment in segments if segment.casefold() in blob.casefold()]
    if not hit:
        return None

    # 用 IDF 式权重：同一个词命中的视频越多，它越不说明问题。
    # 「商品图」可能几百条都用，「换角度」可能只有几条 —— 后者才是线索。
    weight_sum = 0.0
    for segment in hit:
        base = weights.get(segment.casefold(), 1.0)
        in_title = segment.casefold() in title.casefold()
        weight_sum += base * (2.0 if in_title else 1.0)
    score = weight_sum * 10.0

    # 完整查询串原样出现在标题里 = 最强信号
    if raw_query.strip() and raw_query.strip().casefold() in title.casefold():
        score += 20.0
    # 标题过短更像噪声（很多只有「#ai」这类标签），轻微降权
    if len(title) < 10:
        score -= 3.0

    return {
        "aweme_id": row.get("aweme_id"),
        "title": title,
        "author": row.get("author") or "",
        "folder": row.get("folder_name") or "",
        "tags": row.get("category_tags") or "",
        "publish_time": row.get("publish_time") or "",
        "url": f"https://www.douyin.com/video/{row.get('aweme_id')}",
        "url_note": "由 aweme_id 构造，非库中存储值",
        "hit_segments": hit,
        "hit_count": len(hit),
        "term_count": len(segments),
        "score": round(score, 1),
        "subtitle_status": row.get("subtitle_status"),
        "knowledge_status": row.get("knowledge_status"),
        "has_subtitle_file": exists(row.get("subtitle_path")),
        "has_knowledge_file": exists(row.get("knowledge_path")),
        "has_video_file": exists(row.get("video_path")),
    }


def segment_weights(rows: list[dict], segments: list[str]) -> tuple[dict, dict]:
    """每个查询段的区分度权重与命中文档数。

    权重 ln((N+1)/(df+1)) + 0.5 —— 0.5 是底，保证即使某段命中全库也不会变成 0 分。
    df=0 表示该词在标题/作者/收藏夹这一层**完全不存在**，调用方须显式提示，
    不能与「命中但排不上」混为一谈。
    """
    total = len(rows) or 1
    weights: dict = {}
    dfs: dict = {}
    for segment in segments:
        needle = segment.casefold()
        df = 0
        for row in rows:
            blob = " ".join((
                row.get("title") or "",
                row.get("author") or "",
                row.get("folder_name") or "",
                row.get("category_tags") or "",
            )).casefold()
            if needle in blob:
                df += 1
        dfs[needle] = df
        weights[needle] = round(math.log((total + 1) / (df + 1)) + 0.5, 3)
    return weights, dfs


def coverage(db_path: Path) -> dict:
    """四层覆盖率（每次现算，不缓存 —— 数字变化本来就是被观测对象）。"""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        total = conn.execute("SELECT COUNT(*) FROM videos").fetchone()[0]
        titled = conn.execute(
            "SELECT COUNT(*) FROM videos WHERE title IS NOT NULL AND LENGTH(TRIM(title)) >= 8"
        ).fetchone()[0]
        kn = conn.execute(
            "SELECT COUNT(*) FROM videos WHERE knowledge_path IS NOT NULL AND knowledge_path != ''"
        ).fetchone()[0]
        sub = conn.execute(
            "SELECT COUNT(*) FROM videos WHERE subtitle_path IS NOT NULL AND subtitle_path != ''"
        ).fetchone()[0]
    finally:
        conn.close()
    return {"total": total, "titled": titled, "knowledge_path_nonempty": kn,
            "subtitle_path_nonempty": sub}


def main() -> int:
    parser = argparse.ArgumentParser(description="收藏视频模糊检索（读 knowledge_pipeline.db）")
    parser.add_argument("query", help="模糊描述，空格分隔多个关键词")
    parser.add_argument("--limit", type=int, default=5, help="返回条数，默认 5")
    parser.add_argument("--db", default=str(DB_DEFAULT), help="数据库路径")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--coverage", action="store_true", help="只打印四层覆盖率")
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"[错误] 数据库不存在: {db_path}", file=sys.stderr)
        return 2

    cov = coverage(db_path)
    if args.coverage:
        print(json.dumps(cov, ensure_ascii=False, indent=2))
        return 0

    segments = build_segments(args.query)
    if not segments:
        print("[错误] 查询里没有可用于匹配的实义段", file=sys.stderr)
        return 2

    rows = load_rows(db_path)
    weights, dfs = segment_weights(rows, segments)
    hits = [hit for hit in (score_row(row, segments, args.query, weights) for row in rows) if hit]
    # 命中多的优先，其次加权分高（IDF 让稀有词命中排在常见词前面），最后按发布时间新到旧
    hits.sort(key=lambda item: (item["hit_count"], item["score"], item["publish_time"]), reverse=True)
    top = hits[: args.limit]

    if args.json:
        print(json.dumps({
            "query": args.query,
            "segments": segments,
            "weights": weights,
            "doc_freq": dfs,
            "absent_in_title_layer": [seg for seg in segments if dfs.get(seg.casefold(), 0) == 0],
            "coverage": cov,
            "total_hits": len(hits),
            "results": top,
        }, ensure_ascii=False, indent=2))
        return 0

    print(f"# video search: {args.query}")
    print(f"分词: {segments}")
    print("词权重(越低越常见): " + "  ".join(f"{k}={v}" for k, v in weights.items()))
    # df=0 的词说明：这一层（标题/作者/收藏夹）里**完全不存在**该词。
    # 这不是「没搜到」，是「这层没有」—— 必须和「命中但排不上」区分开。
    absent = [seg for seg in segments if dfs.get(seg.casefold(), 0) == 0]
    if absent:
        print(f"⚠ 标题层零命中词: {absent} —— 这部分内容只可能存在于字幕/正文层（9123 kb/search）")
    print(
        f"库容量: 收藏 {cov['total']} · 有可读标题 {cov['titled']} · "
        f"有字幕路径 {cov['subtitle_path_nonempty']} · 有知识卡路径 {cov['knowledge_path_nonempty']}"
    )
    print(f"标题层命中 {len(hits)} 条，显示前 {len(top)} 条\n")

    if not top:
        print("（未命中）说明：标题层没有同时含上述词的记录。")
        print("下一步：① 换更短的关键词；② 让 9123 的 /api/douyin/kb/search 做语义检索（覆盖已转写那 513 条）。")
        return 1

    for index, hit in enumerate(top, start=1):
        flags = []
        flags.append("字幕✓" if hit["has_subtitle_file"] else "字幕✗")
        flags.append("知识卡✓" if hit["has_knowledge_file"] else "知识卡✗")
        print(f"{index}. {hit['title']}")
        print(f"   作者={hit['author']} 收藏夹={hit['folder']} 发布={hit['publish_time']}")
        print(f"   命中 {hit['hit_count']}/{hit['term_count']} 词: {hit['hit_segments']} score={hit['score']}")
        print(f"   落地: {' '.join(flags)}")
        print(f"   链接: {hit['url']}  （{hit['url_note']}）")
    print("\n注：本脚本只搜标题/作者/收藏夹，不含字幕与正文 —— 那部分走 9123 kb/search。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
