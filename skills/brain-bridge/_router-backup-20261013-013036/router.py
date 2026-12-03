#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Query Intent Router —— brain.py 前面的一层「参数翻译机」。

它自己不做检索，只做三件事：
  ① 判意图（Intent）  ② 定参数  ③ 调现成工具并合并结果

三条硬约束（主人 2026-10-13 指令）：
  · 不修改 brain.py     —— 只以子进程调用它，源码零改动
  · 不增加数据库        —— 规则表 router_rules.json 是配置不是知识
  · 不增加知识源        —— 只用现有四个源（人工Wiki / Memory / 项目档案 / memhub）

用法：
    python router.py "<问句>" [--limit N] [--debug]
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
RULES_PATH = HERE / "router_rules.json"

PYTHON = Path(r"F:\pyenvs\douyin\Scripts\python.exe")
BRAIN = HERE / "brain.py"
MEMHUB_BASE = "http://192.168.0.101:8791"
MEMHUB_PATH = "/api/hybrid_search"

BRAIN_TIMEOUT = 30
MEMHUB_TIMEOUT = 20


# ─────────────────────────── 规则表 ───────────────────────────

def load_rules() -> dict:
    """每次调用现读 —— 改了规则立刻生效，不用重启。"""
    return json.loads(RULES_PATH.read_text(encoding="utf-8"))


# ─────────────────────────── Intent 判定 ───────────────────────────

_WS = re.compile(r"\s+")
_FULLWIDTH = str.maketrans("？！，。：；（）", "?!,.:;()")


def normalize(text: str) -> str:
    return _WS.sub("", text.translate(_FULLWIDTH))


def score_intents(query: str, rules: dict) -> tuple[dict[str, int], list[str]]:
    """按关键词表给每个 intent 打分，返回 (分数表, 命中说明)。

    通配词规则（实测教训，见规则表 generic_words）：
      某个 intent 若**仅**由通配词命中（「是什么」「在哪」这类），它的分数记 0 ——
      否则「最初的想法是什么」会被 I5 的「是什么」抢走。
      一旦同 intent 另有非通配词命中，通配词就不再单独生效，正常计分。
    """
    q = normalize(query)
    generic = {normalize(w) for w in rules.get("generic_words", {}).get("words", [])}
    scores: dict[str, int] = {}
    notes: list[str] = []
    generic_only: dict[str, list[str]] = {}

    for intent in rules["intents"]:
        hit = [kw for kw in intent["keywords"] if normalize(kw) in q]
        specific = [kw for kw in hit if normalize(kw) not in generic]
        if hit and not specific:
            # 只有通配词命中 → 暂不计分，留待「无人认领」时再救回（见下）
            scores[intent["id"]] = 0
            generic_only[intent["id"]] = hit
            continue
        weight = sum(max(1, len(normalize(kw)) // 3) for kw in specific)
        scores[intent["id"]] = weight
        if hit:
            notes.append(f"{intent['id']} 命中 {hit}")

    # 通配词救回：若没有任何 intent 被具体词命中，则通配词照常计分。
    # 语义依据：「9150 是什么」本来就该走事实层 —— I5 的天赋词表就是通配词。
    # 只有「别人已经用具体词认领了这个问题」时，通配词才必须让路（Q04 的情形）。
    if generic_only and max(scores.values(), default=0) == 0:
        for iid, hit in generic_only.items():
            scores[iid] = sum(max(1, len(normalize(kw)) // 3) for kw in hit)
            notes.append(f"{iid} 命中 {hit}（通配词救回：无其他 intent 认领）")

    for mod in rules.get("modifiers", []):
        hit = [w for w in mod["words"] if normalize(w) in q]
        if not hit:
            continue
        if mod.get("require_intent") and max(scores.values(), default=0) <= 0:
            notes.append(f"{mod['id']} 命中 {hit} → 但未识别到 intent，不生效")
            continue
        for target, boost in (mod.get("boost") or {}).items():
            scores[target] = scores.get(target, 0) + boost
        notes.append(f"{mod['id']} 命中 {hit}")

    return scores, notes


def decide(query: str, rules: dict) -> dict:
    """判定 Intent 与 time_mode。判定完全在本地做 —— 保证同句两次跑出同一结果。"""
    scores, notes = score_intents(query, rules)
    ranked = sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))
    best_id, best_score = ranked[0] if ranked else ("I0", 0)
    second_score = ranked[1][1] if len(ranked) > 1 else 0

    fallback = rules["fallback"]

    # 无命中，或并列（差距为 0），或跌破置信线 → 兜底
    if best_score == 0 or best_score == second_score or best_score < fallback["low_confidence_threshold"]:
        intent_id = fallback["tie_goes_to"]
        confidence = 0.0
        reason = "无命中" if best_score == 0 else ("并列" if best_score == second_score else "置信不足")
        notes.append(f"→ 走兜底（{reason}）")
        is_fallback = True
    else:
        intent_id = best_id
        # 置信度表达的是「赢得多干脆」，不是命中几个词 ——
        # 关键词长度不同，命中数 1 与 3 之间没有可比性。
        # 实测教训：原来按 best_score/12 算，正确答案也只报 0.08～0.17，
        # 看着像「很不确定」，其实决策毫无争议。
        margin = best_score - second_score
        confidence = round(min(1.0, 0.6 + 0.4 * (margin / max(best_score, 1))), 2)
        reason = "关键词命中"
        is_fallback = False

    time_mode = resolve_time_mode(query, intent_id, rules)

    if intent_id == "I0":
        name = fallback["I0"]["name"]
    else:
        name = next(i["name"] for i in rules["intents"] if i["id"] == intent_id)

    return {
        "intent": intent_id,
        "intent_name": name,
        "confidence": confidence,
        "reason": reason,
        "is_fallback": is_fallback,
        "time_mode": time_mode,
        "notes": notes,
    }


def resolve_time_mode(query: str, intent_id: str, rules: dict) -> str:
    """time_mode 与 intent 解耦：显式时点词可以给任何**已识别**的 intent 升级成 series。

    但兜底态（I0）不允许被修饰词升级 —— 否则一个「以前」就会把未识别的问句
    伪装成 series，看起来像识别成功了。I0 的 time_mode 由规则表固定给出。
    """
    if intent_id == "I0":
        return rules["fallback"]["I0"]["time_mode"]

    # I6「经验复用」的 both 是两层语义（结论取最新 + 原文补细节），
    # 不能被时点修饰词降级成纯 series —— 那样就丢了「现在的定论」那一层。
    if intent_id == "I6":
        return "both"

    q = normalize(query)
    for mod in rules.get("modifiers", []):
        if not mod.get("force_time_mode"):
            continue
        if any(normalize(w) in q for w in mod["words"]):
            return mod["force_time_mode"]

    for intent in rules["intents"]:
        if intent["id"] == intent_id:
            return intent["time_mode"]
    return "latest"


# ─────────────────────────── 检索调用 ───────────────────────────

def extract_terms(query: str, rules: dict) -> str:
    """把整句问句抽成 brain.py 吃得下的短词串。

    为什么必须抽：brain.py 的 build_matchers 按空白分词、且要求**全部命中**。
    中文整句没有空格 → 整句变成一个 token → 什么都匹配不上 → 返回「无命中」。
    实测：`search "以后部署服务要注意什么"` 命中 0；`search "部署服务 注意"` 命中 1。
    这是「看着像没记录、其实没查成」的根源，必须在 Router 侧消化掉。

    抽法分两步，不依赖完整的停用词表（那种表永远列不全）：
      ① 剥疑问框架词 —— 缩小噪声
      ② 剩下的长段按 2 字滑窗切成短词 —— 保证每个词都能独立命中
    第 ② 步是关键：整段留着会 AND 落空；切成短词后每个词各自有机会命中，
    再由 brain.py 自己的排序把真正相关的顶上来。
    """
    q = query.strip()
    frame = re.compile(
        r"(以后|应该|要怎么|要怎么办|怎么办|怎么样|怎样|如何|什么情况下|什么|哪些|"
        r"是不是|有没有|吗|呢|我|你|请|一下|告诉我|要注意|注意|要|的|了)"
    )
    cleaned = frame.sub(" ", q)

    terms: list[str] = []
    for seg in re.split(r"[\s,，、。？?！!：:；;]+", cleaned):
        seg = seg.strip()
        if len(seg) < 2:
            continue
        if len(seg) <= 4:
            terms.append(seg)
        else:
            # 长段按 2 字滑窗切 —— 每个短词都能独立命中，避免 AND 落空
            terms.extend(seg[i:i + 2] for i in range(0, len(seg) - 1, 2))

    if not terms:
        return q                   # 抽空了就说原话，交给 brain.py 自己处理

    seen: set[str] = set()
    picked: list[str] = []
    for t in terms:
        if t not in seen:
            seen.add(t)
            picked.append(t)
    # 段数越多 AND 越严：上限 4 个
    return " ".join(picked[:4])


def call_brain(query: str, source: str, limit: int, fold: bool) -> dict:
    """子进程调 brain.py —— 它的源码一个字节不动。"""
    terms = extract_terms(query, {}) if query.strip() else query
    cmd = [str(PYTHON), str(BRAIN), "search", terms, "--source", source, "--limit", str(limit)]
    if not fold:
        cmd.append("--no-fold")
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=BRAIN_TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"brain.py 超时（>{BRAIN_TIMEOUT}s）", "rows": [], "raw": ""}
    if proc.returncode not in (0, 1):
        return {"ok": False, "error": f"brain.py 退出码 {proc.returncode}: {proc.stderr.strip()[:300]}", "rows": [], "raw": ""}
    return {"ok": True, "error": None, "rows": parse_brain(proc.stdout), "raw": proc.stdout}


_ROW_RE = re.compile(r"^(\d+)\.\s+\[([^\]]+)\](?:\s+\[([^\]]+)\])?\s+(.+)$")
_FILE_RE = re.compile(r"^\s+文件:\s*(.+)$")
_META_RE = re.compile(r"^\s+status=(.+?)\s+updated=(.+?)\s+事件时间=(.+)$")
_HIST_RE = re.compile(r"^\s+↳\s+同一来源另有历史版本\s+(\d+)\s+个")


def parse_brain(stdout: str) -> list[dict]:
    """解析 brain.py 的文本输出 —— 它的输出格式是既成事实，我们只读不改。"""
    rows: list[dict] = []
    cur: dict | None = None
    for line in stdout.splitlines():
        m = _ROW_RE.match(line)
        if m:
            if cur:
                rows.append(cur)
            cur = {"index": int(m.group(1)), "source": m.group(2),
                   "role": m.group(3) or "", "title": m.group(4).strip(),
                   "layer": "brain"}
            continue
        if cur is None:
            continue
        if (m := _FILE_RE.match(line)):
            cur["file"] = m.group(1).strip()
        elif (m := _META_RE.match(line)):
            cur["status"], cur["updated"], cur["event_time"] = m.group(1), m.group(2), m.group(3)
        elif (m := _HIST_RE.match(line)):
            cur["history_count"] = int(m.group(1))
    if cur:
        rows.append(cur)
    return rows


def call_memhub(query: str, scope: str, limit: int) -> dict:
    """调记忆管家。参数名是 q（不是 query）—— 实测确认，插件源码亦同。"""
    params = urllib.parse.urlencode({"q": query, "scope": scope, "limit": str(limit)})
    url = f"{MEMHUB_BASE}{MEMHUB_PATH}?{params}"
    try:
        with urllib.request.urlopen(url, timeout=MEMHUB_TIMEOUT) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001 - 网络层的任何失败都归为「不可用」
        return {"ok": False, "error": f"memhub 不可用: {type(exc).__name__}: {exc}", "rows": []}

    rows = []
    for item in payload.get("results") or []:
        kind = item.get("type")
        if kind == "turn":
            ts = item.get("ts_iso") or ""
            text = (item.get("preview") or "").replace("\n", " ")
        else:
            unix = item.get("created_at")
            ts = (datetime.fromtimestamp(unix, tz=timezone.utc).isoformat()
                  if isinstance(unix, (int, float)) else "")
            text = item.get("fact") or ""
        rows.append({
            "layer": f"memhub:{kind}", "kind": kind,
            "id": item.get("id"), "time": ts,
            "agent": item.get("agent") or "", "role": item.get("role") or "",
            "score": item.get("score"), "text": text[:200],
        })
    return {"ok": True, "error": None, "rows": rows}


# ─────────────────────────── 输出 ───────────────────────────

def render(result: dict, debug: bool) -> str:
    out: list[str] = []
    a = out.append
    meta = result["meta"]

    a(f"【Intent】{meta['intent']} {meta['intent_name']} · 置信度 {meta['confidence']} · {meta['reason']}")
    a(f"【采信顺序】{result['order_text']}")
    a(f"【时间取向】{meta['time_mode']}")
    if meta["is_fallback"]:
        a("【注意】意图未识别，已全源检索 —— 以下结果未按意图筛选")
    a("")

    for warning in result["warnings"]:
        a(f"⚠️ {warning}")
    if result["warnings"]:
        a("")

    a("── 结果 ──────────────────────────")
    if not result["rows"]:
        a("（无命中）已查各源，确实无记录。")
    for i, row in enumerate(result["rows"], start=1):
        if row["layer"] == "brain":
            a(f"[{i}] {row['source']}{' · ' + row['role'] if row['role'] else ''} · updated={row.get('updated', '—')} 事件时间={row.get('event_time', '—')}")
            a(f"    {row['title']}")
            if row.get("history_count"):
                a(f"    ↳ 另有历史版本 {row['history_count']} 个（时序保留）")
        else:
            a(f"[{i}] {row['layer']} · id={row['id']} · {row['time']}")
            a(f"    {row['text']}")
    a("──────────────────────────────────")

    brain_rows = sum(1 for r in result["rows"] if r["layer"] == "brain")
    hub_rows = len(result["rows"]) - brain_rows
    a(f"共 {brain_rows} 条本地 · {hub_rows} 条原文 · 时序 {meta['time_mode']}")

    if debug:
        a("\n── debug ──")
        a(json.dumps(result["meta"], ensure_ascii=False, indent=2))
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser(description="Query Intent Router —— 判断意图并选择检索层")
    ap.add_argument("query", help="问句")
    ap.add_argument("--limit", type=int, default=0, help="每源显示条数（默认取规则表）")
    ap.add_argument("--debug", action="store_true", help="输出判定细节")
    args = ap.parse_args()

    rules = load_rules()
    decision = decide(args.query, rules)

    intent_id = decision["intent"]
    time_mode = decision["time_mode"]
    routing = rules["routing"]

    source = routing["brain_source"].get(intent_id, "all")
    scope = routing["memhub_scope"].get(intent_id)
    b_limit = args.limit or routing["brain_limit"].get(intent_id, 8)
    m_limit = args.limit or routing["memhub_limit"].get(intent_id, 8)

    # 实测结论：折叠保留「同源最新版」并把更新的排前；no-fold 反而让最新的排最后
    # （四版本同分并列时按扫描顺序）。所以 series 也用折叠，旧版从 history_files 取。
    fold = rules["time_mode_rule"][time_mode]["fold"]

    warnings: list[str] = []
    rows: list[dict] = []

    brain_res = call_brain(args.query, source, b_limit, fold)
    if brain_res["ok"]:
        rows.extend(brain_res["rows"])
    else:
        warnings.append(f"本地检索失败：{brain_res['error']}（这是「没查成」，不是「没有记录」）")

    if scope:
        hub_res = call_memhub(args.query, scope, m_limit)
        if hub_res["ok"]:
            rows.extend(hub_res["rows"])
        else:
            warnings.append(f"原文层降级：{hub_res['error']}｜时序可能不完整 —— 未查到的部分不等于不存在")
    else:
        warnings.append("本例不调原文层（要的是结论，不是历史原话）")

    if time_mode == "series":
        order_text = "保留时序 —— 旧版本不删，见各行「另有历史版本」"
    elif time_mode == "latest":
        order_text = "只取最新版 —— 旧版本不作为答案"
    else:
        order_text = "结论取最新 + 原文补细节（两层分开）"

    result = {
        "meta": decision,
        "rows": rows,
        "warnings": warnings,
        "order_text": order_text,
    }
    print(render(result, args.debug))
    return 0


if __name__ == "__main__":
    sys.exit(main())
