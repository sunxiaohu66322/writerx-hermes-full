#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
age_anchor.py —— 小说年龄锚定器 v1.3.0

一句话：本地筛句 → 只把「年龄相关句」喂给模型 → 模型只回片段替换 → 原样贴回。
全文其余内容一个字节都不出本机。

三道闸（都能被你自己核对，不靠自觉）：
  闸一 本地筛句：脚本按句切分，只有命中 STRONG 年龄信号的句子才成为候选；
       没命中的句子「压根不进请求体」。发送清单落盘（AI输入清单_*.txt），
       报告里给出「全文 X 字 / 实际发送 Y 字 / 占比 Z%」。
  闸二 双向 Guard：before 必须是原句里逐字存在的子串且自带年龄信号；
       after 不许仍含未成年信号（未满十八 / 未成年 / 学段 / 幼态词）；
       违反任一条，这条改动一律拒绝执行。
  闸三 终检：清洗后再扫一遍，残留的「仍能读成未成年」的句子单独列出，供人工复核。

用法：
    python age_anchor.py 小说.txt
    python age_anchor.py 小说.txt --no-llm          # 只跑本地规则，不联网
    python age_anchor.py 小说.txt --dry-run         # 只出报告，不改正文
    python age_anchor.py 小说.txt --adult-age auto --workers 6 --passes 2
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import csv
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

VERSION = "1.6.0"
PROMPT_VERSION = "age-anchor-v5"

DEFAULTS = {
    "llm_base": "http://127.0.0.1:8326/v1",
    "llm_model": "raccoon/sn-deepseek-v4-1-flash-1017",
    # 界面上能切换的档；顺序就是下拉框的顺序
    "model_presets": [
        "raccoon/sn-deepseek-v4-1-flash-1017",
        "loomy/spark-x2.6",
        "trae/deepseek-v4.1-flash",
        "qodercn/qfmodel",
    ],
    # 主档挂了自动往这些档上接。免费档常被限流（qodercn 当前整段 502）。
    "fallback_models": ["loomy/spark-x2.6", "trae/deepseek-v4.1-flash"],
    "llm_key": "",  # 由调用方注入统一凭证；本地闸不联网，禁止硬编码密钥
    # raccoon 是带思考的档：思考也占 token，不给上限时正文可能是空的
    "max_tokens": 1200,
    "floor": 18,
    "adult_age": "22",
    "workers": 4,
    "max_sent_chars": 240,
    "timeout": 180,
    "passes": 2,
}

# ----------------------------------------------------------------------------
# 一、年龄信号
# ----------------------------------------------------------------------------

CN_DIGIT = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
            "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}

AGE_TOKEN_RE = re.compile(r"([0-9]{1,3}|[零〇一二三四五六七八九十两]{1,4})\s*(?:周|虚)?岁")

# 区间写法：「7、8岁」「16-17岁」「七、八岁」。必须整段算一条，
# 否则「7、8岁」只会改到后面的 8 → 变成「7、22岁」，比原文还露骨。
AGE_RANGE_RE = re.compile(
    r"(?<![0-9])"
    r"([0-9]{1,2}|[零〇一二三四五六七八九十两]{1,4})"
    r"\s*[、,，\-—–－~～到至/]\s*"
    r"([0-9]{1,2}|[零〇一二三四五六七八九十两]{1,4})"
    r"\s*(?:周|虚)?\s*岁")

# 连写区间（无分隔符）：「十七八岁」「八九岁」「十五六岁」「三四十岁」
AGE_CN_RANGE_RE = re.compile(r"([一二三四五六七八九十]{2,4})\s*(?:周|虚)?\s*岁")

# 「今年十五」「才十五」「刚满十八」这类不带「岁」字的年龄写法
AGE_BARE_RE = re.compile(
    r"(?:今年|才|刚刚|刚满|已满|满了|正好|刚好)\s*"
    r"([0-9]{1,3}|[零〇一二三四五六七八九十两]{1,4})\s*(?:岁|了)?")

# 「22岁岁」这种替换残留：数字层必须能自净，且终检要当错误报出来
DOUBLE_SUI_RE = re.compile(r"([0-9]{1,3})\s*岁\s*岁")

# 「7、8」这种裸数字对（后面没跟「岁」）—— 改写漏改时的兜底检查
BARE_PAIR_RE = re.compile(r"(?<![0-9])([0-9]{1,2})\s*[、,，\-—~～到至]\s*([0-9]{1,2})(?![0-9])")


def cn_range_low(s: str) -> Optional[int]:
    """取中文/阿拉伯数串的下限：三四十→30、十七八→17、八九→8、二十五→20。"""
    s = (s or "").strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    if "十" in s:
        parts = s.split("十")
        if len(parts) == 2:
            head, tail = parts
            # 精确值：「二十五」「三十四」「十七」「三十」「二十」→ 原值就是它
            if len(head) <= 1 and len(tail) <= 1:
                v = cn_to_int(s)
                if v is not None:
                    return v
            # 连写区间：「三四十」→30 ·「十五六」→15 ·「十七八」→17
            if head:
                t = CN_DIGIT.get(head[-1])
                return t * 10 if t is not None else 10
            if tail:
                t = CN_DIGIT.get(tail[0])
                return 10 + (t if t is not None else 7)
        return 10
    if len(s) == 1:
        return CN_DIGIT.get(s)
    return CN_DIGIT.get(s[0])


def age_exprs(s: str):
    """统一扫描：返回 [(full, start, end, low)]。区间整段一条，彼此不重叠。

    顺序即优先级：区间 > 连写区间 > 单体「N岁」 > 「今年十五」。
    """
    out: List[Tuple[str, int, int, Optional[int]]] = []
    for m in AGE_RANGE_RE.finditer(s):
        lows = [x for x in (cn_to_int(m.group(1)), cn_to_int(m.group(2))) if x is not None]
        out.append((m.group(0), m.start(), m.end(), min(lows) if lows else None))
    for m in AGE_CN_RANGE_RE.finditer(s):
        if any(a < m.end() and m.start() < b for _f, a, b, _l in out):
            continue
        out.append((m.group(0), m.start(), m.end(), cn_range_low(m.group(1))))
    for m in AGE_TOKEN_RE.finditer(s):
        if any(a < m.end() and m.start() < b for _f, a, b, _l in out):
            continue
        out.append((m.group(0), m.start(), m.end(), cn_to_int(m.group(1))))
    for m in AGE_BARE_RE.finditer(s):
        if any(a < m.end() and m.start() < b for _f, a, b, _l in out):
            continue
        out.append((m.group(0), m.start(), m.end(), cn_to_int(m.group(1))))
    return sorted(out, key=lambda t: t[1])


def iter_age_tokens(s: str):
    """依次给出 (数字串, start, end) —— 区间整段算一条，与「今年十五」两种写法都不重复。"""
    for full, a, b, _low in age_exprs(s):
        m = re.search(r"[0-9]{1,3}|[零〇一二三四五六七八九十两]{1,4}", full)
        yield (m.group(0) if m else None), a, b


def fold_sui(text: str) -> str:
    """把「22岁岁」折叠回「22岁」，多轮直到稳定。"""
    prev = None
    while prev != text:
        prev = text
        text = DOUBLE_SUI_RE.sub(r"\1岁", text)
    return text


def minor_leftovers(line: str, floor: int) -> List[str]:
    """终检兜底：除了硬信号词，还要抓「改完仍读得出 <18」的数字，含区间与格式错。"""
    bad: List[str] = []
    if DOUBLE_SUI_RE.search(line):
        bad.append("格式错「岁岁」")
    for full, _a, _b, low in age_exprs(line):
        if low is not None and low < floor:
            bad.append("残留:" + full.replace("\u3000", " "))
    if re.search(r"岁|年龄|年纪", line):
        for m in BARE_PAIR_RE.finditer(line):
            x, y = int(m.group(1)), int(m.group(2))
            if min(x, y) < floor:
                bad.append("裸数字对:" + m.group(0))
                break
    return bad

# 硬信号：**只收真正的年龄判据** —— 选句、终检、闸二都用它
# 判据三条：① 岁数/学段 ② 未成年时间预期 ③ 幼态身体或体型词
# 排除：身份关系词（童养媳/收养…说的是"是什么身份"，不是"多大"）
#       修辞比喻词（少女般/少女感…本体是成年人的肤质，不是年龄）
HARD_RE = re.compile(
    r"(未成年|未满|小学|初中|高中|中学|幼儿园|初一|初二|初三|高一|高二|高三|"
    r"初中生|高中生|小学生|中学生|中考|高考|少先队|红领巾|"
    r"等她长大|等她毕业|等她上大学|等他长大|等长大|还没长大|没长大|"
    r"成年礼|还没成年|再长大|长大了以后|长大以后|等到十八|等到成年|"
    r"未发育|没发育|没长开|身体还没长开|稚嫩|稚气|娃娃脸|孩童般|孩子气|"
    r"少女|萝莉|幼女|女童|小女孩|小姑娘|小丫头|小女生|女学生|学生妹|"
    r"孩童|小娃|小屁孩|"
    r"这么小|年纪这么小|年纪还小|太小了|还小得很)"
)

# 身份关系词：说明角色"是什么身份/什么关系"，**不指示年龄**。
# 童养媳可以是八旬老太——她从小在主家长大、后来嫁给主家，这是身份不是岁数。
# 收养/领养/监护同理：成年人之间也能成立。
# 处理方式：不选句、不送模型、不挡改写、终检不算残留；只在报告里列出来供人工看。
IDENTITY_RE = re.compile(r"(童养媳|监护人|抚养|收养|领养|寄养|干女儿|养女|养子|陪嫁丫头)")

# 修辞比喻：用"像少女一样"形容一个成年人。本体是肤质/神态，不是年龄。
# 判据：先把它从句子里抹掉，再看还剩不剩硬信号。
RHETORIC_RE = re.compile(r"(如少女般|似少女般|像少女一样|如同少女|少女般|少女感|少女模样|少女似的?)")

# 软信号：校园场景词 —— 值得送模型看一眼，但不单独构成残留判定
SOFT_RE = re.compile(r"(校服|住校|寄宿|升学|毕业班|学籍|家长会|校门|校裙|校徽)")

# 选句用：硬 + 软
SELECT_RE = re.compile("|".join([HARD_RE.pattern, SOFT_RE.pattern]))

# 弱信号：只在报告里提一句，不触发模型（教室/课桌/班主任单独出现不代表未成年）
WEAK_RE = re.compile(r"(教室|课桌|同桌|班主任|操场|宿舍|课本|作业|晚自习|附中|中专|技校)")

DEFAULT_WORD_MAP = {
    "小萝莉": "女人", "小正太": "男人",
    "少女": "女子", "小姑娘": "姑娘", "小女孩": "女人", "女童": "女人",
    "幼女": "女人", "萝莉": "女人", "正太": "男人", "小丫头": "丫头",
    "小女生": "年轻女人", "女学生": "年轻女人", "学生妹": "年轻女人",
    "孩童": "人", "小娃": "人", "小屁孩": "人",
    "稚嫩": "细腻", "稚气": "成熟", "娃娃脸": "轮廓分明",
    "身体还没长开": "身材早已长成", "还没长开": "早已长开",
    "未发育": "发育成熟", "没发育": "发育成熟", "没长开": "已长开",
    "才刚开始发育": "早已发育成熟", "刚开始发育": "早已发育成熟",
    "才刚开始长开": "早已长成", "刚开始长开": "早已长成",
}

DEFAULT_STAGE_MAP = {
    "小学": "大学", "初中": "大学", "高中": "大学", "中学": "大学",
    "初一": "大一", "初二": "大二", "初三": "大三",
    "高一": "大一", "高二": "大二", "高三": "大三",
    "小学生": "大学生", "初中生": "大学生", "高中生": "大学生",
    "中学生": "大学生", "毕业班": "毕业季",
}


def cn_to_int(s: str) -> Optional[int]:
    s = s.strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    if "十" in s:
        parts = s.split("十")
        if len(parts) != 2:
            return None
        hi = CN_DIGIT.get(parts[0], None) if parts[0] else 1
        lo = CN_DIGIT.get(parts[1], None) if parts[1] else 0
        if hi is None or lo is None:
            return None
        return hi * 10 + lo
    if len(s) == 1:
        return CN_DIGIT.get(s)
    if len(s) >= 2 and s[-1] in CN_DIGIT:
        return cn_to_int(s[:-1])
    return None


def mask_rhetoric(sentence: str) -> str:
    """把「如少女般」这类比喻整体抹掉，避免其中的「少女」被当成年龄判据。"""
    return RHETORIC_RE.sub("\u3000", sentence)


def strong_markers(sentence: str, floor: int) -> List[str]:
    """选句判定：硬信号或软信号都算（先抹掉比喻）。"""
    found: List[str] = []
    s = mask_rhetoric(sentence)
    for tok, a, b in iter_age_tokens(s):
        v = cn_to_int(tok)
        if v is not None and v < floor:
            found.append("age:" + s[a:b].strip())
            break
    m = SELECT_RE.search(s)
    if m:
        found.append("kw:" + m.group(0))
    return found


def hard_markers(sentence: str, floor: int) -> List[str]:
    """终检判定：只认硬信号（软信号不单独算残留，比喻不算）。"""
    found: List[str] = []
    s = mask_rhetoric(sentence)
    for tok, a, b in iter_age_tokens(s):
        v = cn_to_int(tok)
        if v is not None and v < floor:
            found.append("age:" + s[a:b].strip())
            break
    m = HARD_RE.search(s)
    if m:
        found.append("kw:" + m.group(0))
    return found


def identity_markers(sentence: str) -> List[str]:
    """身份关系词：不参与任何判定，只用于在报告里说明「这类词为什么不改」。"""
    return [m.group(0) for m in IDENTITY_RE.finditer(sentence)]


# ----------------------------------------------------------------------------
# 二、结构
# ----------------------------------------------------------------------------


@dataclass
class Change:
    before: str
    after: str
    kind: str
    source: str
    reason: str = ""
    line_no: int = 0
    applied: bool = False
    ctx_before: str = ""   # 这一条动手前的整句（审查用）
    ctx_after: str = ""    # 这一条动完后的整句（审查用）
    pos: int = -1          # 片段在原句中的位置（排序用）


@dataclass
class SentHit:
    line_no: int
    start: int
    end: int
    text: str
    markers: List[str] = field(default_factory=list)


# ----------------------------------------------------------------------------
# 三、闸一：切句 + 筛句
# ----------------------------------------------------------------------------

SENT_RE = re.compile(r"[^。！？；…\n]+(?:[。！？；…]+[”」』\"']*)?")


def split_sentences(line: str) -> List[Tuple[int, int, str]]:
    out = []
    for m in SENT_RE.finditer(line):
        if m.group(0).strip():
            out.append((m.start(), m.end(), m.group(0)))
    return out


def window_around(sentence: str, markers: List[str], max_chars: int) -> str:
    if len(sentence) <= max_chars:
        return sentence
    pos = 0
    for mk in markers:
        i = sentence.find(mk.split(":", 1)[-1])
        if i >= 0:
            pos = i
            break
    half = max_chars // 2
    lo = max(0, pos - half)
    return sentence[lo: lo + max_chars]


def collect_candidates(lines: List[str], floor: int, max_chars: int,
                       semantic_all: bool) -> List[SentHit]:
    hits: List[SentHit] = []
    for i, line in enumerate(lines):
        for start, end, sent in split_sentences(line):
            mk = strong_markers(sent, floor)
            if not mk and not semantic_all:
                continue
            payload = window_around(sent, mk, max_chars) if mk else sent[:max_chars]
            hits.append(SentHit(i + 1, start, end, payload, mk))
    return hits


# ----------------------------------------------------------------------------
# 四、模型层
# ----------------------------------------------------------------------------

SYS_PROMPT = """你是「年龄维度改写器」。你收到的每一句，都是脚本从小说里筛出来的
「与角色年龄有关的句子」——其余内容你根本收不到，也不需要。

唯一任务：把这些句子里与年龄有关的表述，改写成明确的成年事实（≥18 岁）。

硬约束（违反即整条作废）：
1. 只输出片段级替换，不重写整句、不改人名、不改对话、不改情节、不改性描写本身。
2. before 必须在该句里逐字存在，长度 ≤ 40 字。
3. before 里必须自带年龄信号（岁数、学段、未成年时间预期、幼态身体词）。
   注意：「童养媳」「收养」「监护」「养女」是**身份关系**，不是年龄，不要因为它们而改。
   「如少女般柔滑」是比喻，本体是成年人，也不要改。
   「校服」「校裙」「校花」「校草」「校门」「操场」「教室」「同桌」「班主任」「宿舍」
   「女孩」「女生」「少女」「小姑娘」是**场景词 / 称呼词，不是年龄判据**：
   句中没出现真实岁数或学段时，一律不改；只有同句出现真实岁数或学段时，
   才改那个岁数或学段，这些词原样保留。
   把「校服」改成「职业装」之类的换装改写属于改剧情，禁止。
   判定成年后，身份仍是「在校生」——大学也穿校服、也有校花校草、也有操场和宿舍。
4. after 必须彻底去掉未成年意味：不许出现「未满」「未成年」「小学/初中/高中」「少女」「稚嫩」等，
   也不许出现小于 18 的岁数。
5. after 不得引入新信息、新人物、新情节。
6. 只改年龄维度。错别字、文笔、逻辑一律不碰、不评论、不输出。
7. 改不动的进 unresolved，别硬改。
8. 规则句「未成年不许进」「未成年人不得入内」：把「未成年」换成「十八周岁以下」，
   保持否定式原样，不许翻成「十八岁以上可进」（那会改变句意）。这类必须改，不能进 unresolved。

只输出 JSON，别加解释：
{"changes":[{"before":"","after":"","kind":"age|stage|guard|expect|body","reason":""}],
 "unresolved":[{"before":"","why":""}]}
"""


def http_json(url: str, payload: Optional[dict], key: str, timeout: int) -> dict:
    import requests
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if payload is None:
        r = requests.get(url, headers=headers, timeout=timeout)
    else:
        r = requests.post(url, json=payload, headers=headers, timeout=timeout)
    r.raise_for_status()
    return r.json()


def parse_llm_json(content: str) -> Tuple[List[Change], List[Tuple[str, str]], bool]:
    if not content:
        return [], [("(句)", "模型返回空")], False
    m = re.search(r"\{.*\}", content, re.S)
    if not m:
        return [], [("(句)", "模型未返回 JSON")], False
    try:
        obj = json.loads(m.group(0))
    except Exception:
        return [], [("(句)", "JSON 解析失败")], False
    changes, unresolved = [], []
    for c in obj.get("changes") or []:
        b = str(c.get("before", "")).strip()
        a = str(c.get("after", "")).strip()
        if not b or not a or b == a or len(b) > 40:
            continue
        changes.append(Change(b, a, str(c.get("kind", "age")), "llm",
                              str(c.get("reason", ""))[:160]))
    for u in obj.get("unresolved") or []:
        unresolved.append((str(u.get("before", ""))[:60], str(u.get("why", ""))[:160]))
    return changes, unresolved, True


def model_chain(cfg: dict) -> List[str]:
    """主档 + 备用档。免费档常被限流（110/model_error），备一条能自动接上。"""
    chain = [cfg["llm_model"]]
    for m in (cfg.get("fallback_models") or []):
        if m and m not in chain:
            chain.append(m)
    return chain


def call_llm(sentence: str, cfg: dict, floor: int) -> dict:
    """调模型并把**原始返回**一起带回来 —— 日志要能回答「模型当时到底说了什么」。"""
    t0 = time.time()
    meta = {"ok": False, "attempts": 0, "raw": "", "error": "", "elapsed_ms": 0,
            "model": cfg["llm_model"], "route": []}
    last_chs: List[Change] = []
    last_uns: List[Tuple[str, str]] = []
    for model in model_chain(cfg):
        meta["model"] = model
        for attempt in range(2):
            meta["attempts"] = attempt + 1
            payload = {
                "model": model,
                "temperature": 0.1,
                "max_tokens": int(cfg.get("max_tokens") or 1200),
                "messages": [
                    {"role": "system", "content": SYS_PROMPT},
                    {"role": "user", "content":
                        f"成年下限 {floor} 岁。待改句子：\n{sentence}"
                        + ("\n\n（上一轮没给出合法 JSON，这次只输出 JSON 本身）" if attempt else "")},
                ],
            }
            try:
                data = http_json(cfg["llm_base"].rstrip("/") + "/chat/completions",
                                 payload, cfg["llm_key"], int(cfg["timeout"]))
                content = (data["choices"][0]["message"].get("content") or "").strip()
            except Exception as e:
                err = f"{type(e).__name__}: {e}"
                meta["route"].append(f"{model} → {err}")
                meta["error"] = err
                break  # 这个档坏了，换下一个，别在同一个档上重试
            meta["raw"] = content
            chs, uns, ok = parse_llm_json(content)
            last_chs, last_uns = chs, uns
            if ok and (chs or uns):
                meta["ok"] = True
                meta["error"] = ""
                meta["elapsed_ms"] = int((time.time() - t0) * 1000)
                return {"changes": chs, "unresolved": uns, **meta}
    meta["error"] = meta["error"] or ("模型返回空" if not meta["raw"] else "模型未返回合法 JSON（已重试 1 次）")
    meta["elapsed_ms"] = int((time.time() - t0) * 1000)
    return {"changes": last_chs, "unresolved": last_uns, **meta}


def brief_raw(raw: str, n: int = 90) -> str:
    """把模型原始返回压成一行，给控制台/界面日志用。"""
    s = " ".join((raw or "").split())
    return s[:n] + ("…" if len(s) > n else "")


def print_model_feedback(rows: List[dict], quiet: bool, head: int = 8) -> None:
    """把模型反馈打到 stdout（GUI 侧靠捕获 print 显示在日志区）。"""
    if quiet or not rows:
        return
    ok = [r for r in rows if r["ok"]]
    bad = [r for r in rows if not r["ok"]]
    lat = [r["elapsed_ms"] for r in rows if r["elapsed_ms"]]
    avg = int(sum(lat) / len(lat)) if lat else 0
    print(f"[模型反馈] 调用 {len(rows)} · 成功 {len(ok)} · 失败 {len(bad)} · 平均 {avg}ms")
    show = ok[:head] + bad[:head]
    for r in show:
        tag = "成功" if r["ok"] else "失败"
        print(f"  #{r['seq']:03d} {tag} L{r['line_no']} {r['elapsed_ms']}ms "
              f"改{len(r['changes'])} 拒{len(r['unresolved'])}"
              + (f" | {r['error']}" if not r["ok"] else f" | {brief_raw(r['raw'])}")
              + (f" | 档={r['model']}" if r.get("model") else ""))
    if len(rows) > len(show):
        print(f"  …其余 {len(rows) - len(show)} 条见 模型日志_*.jsonl（含模型原文全文）")


def guard_before(ch: Change, floor: int) -> Tuple[bool, str]:
    toks = list(iter_age_tokens(ch.before))
    if toks:
        for tok, _a, _b in toks:
            v = cn_to_int(tok)
            if v is not None and v < floor:
                return True, ""
        return False, "before 的岁数不小于下限"
    if SELECT_RE.search(mask_rhetoric(ch.before)):
        return True, ""
    return False, "before 不含年龄信号（Guard G1）"


def guard_after(ch: Change, floor: int) -> Tuple[bool, str]:
    mk = hard_markers(ch.after, floor)
    if mk:
        return False, f"after 仍含未成年信号「{mk[0]}」（Guard G2）"
    if "未满" in ch.after:
        return False, "after 仍含「未满」（Guard G2）"
    return True, ""


# ----------------------------------------------------------------------------
# 五、本地规则层
# ----------------------------------------------------------------------------


SENT_SPLIT_RE = re.compile(r"(?<=[。！？；!?;])")


def _numeric_in_seg(seg: str, line_no: int, floor: int, adult_age: str,
                    seen: Dict[str, int]) -> List[Change]:
    exprs = list(age_exprs(seg))
    minors = [low for _f, _a, _b, low in exprs if low is not None and low < floor]
    legals = [low for _f, _a, _b, low in exprs if low is not None and low >= floor]
    # 偏移法：同一句内的多个岁数统一加同一个量，保住相对关系
    # （「十四岁出嫁，十五岁生女」→ 22/23，而不是全压成同一个数）。
    # 但抬升后不许超过本句已有的成年岁数，否则会写出「30岁生女、现在25岁」这种倒挂。
    offset = 0
    if minors and adult_age.isdigit():
        offset = max(int(adult_age), floor) - max(min(minors), 1)
        if legals:
            offset = min(offset, max(0, max(legals) - max(minors)))
    out: List[Change] = []
    for full, _a, _b, low in exprs:
        if low is None or low >= floor:
            continue
        if adult_age.isdigit():
            if full in seen:
                age = seen[full]
            else:
                age = max(low + offset, floor)
                seen[full] = age
        else:
            h = int(hashlib.sha1((full + str(line_no % 11)).encode()).hexdigest()[:8], 16)
            age = floor + (h % 9)
        # 整段替换：full 自带「岁」时绝不再补一个，否则会出「22岁岁」。
        # 区间（7、8岁 / 十七八岁）整段吃成单个成年值，不留「7、」这种更露骨的残渣。
        if "岁" in full:
            after = f"{age}岁"
        else:
            m = re.search(r"[0-9]{1,3}|[零〇一二三四五六七八九十两]{1,4}", full)
            after = full.replace(m.group(0), f"{age}岁", 1) if m else f"{age}岁"
        if after == full:
            continue
        out.append(Change(full, after, "age", "rule:num", f"原值 {low} < {floor}", line_no))
    return out


def numeric_changes(line: str, line_no: int, floor: int, adult_age: str) -> List[Change]:
    """按句切段分别算偏移 —— 一整行里常有母亲和孩子的岁数，混算会把母亲的岁数抬飞。"""
    out: List[Change] = []
    seen: Dict[str, int] = {}
    for seg in SENT_SPLIT_RE.split(line):
        if seg:
            out.extend(_numeric_in_seg(seg, line_no, floor, adult_age, seen))
    return out


def word_changes(line: str, line_no: int, word_map: Dict[str, str],
                 stage_map: Dict[str, str]) -> List[Change]:
    merged = {k: (v, "word") for k, v in word_map.items()}
    for k, v in stage_map.items():
        merged.setdefault(k, (v, "stage"))
    # 修辞片段内部（如少女般/少女感）整段跳过，别把比喻也改了
    spans = [(m.start(), m.end()) for m in RHETORIC_RE.finditer(line)]
    out = []
    for k in sorted(merged, key=len, reverse=True):
        if not k:
            continue
        # 同一行出现多次就生成多条 —— 否则「小萝莉…萝莉」只会改到第一处，留下一半没改
        cnt, idx = 0, line.find(k)
        while idx >= 0:
            if not any(a <= idx < b for a, b in spans):
                cnt += 1
            idx = line.find(k, idx + max(1, len(k)))
        if cnt:
            v, kind = merged[k]
            for _ in range(cnt):
                out.append(Change(k, v, kind, "rule:word", "词表命中", line_no))
    return out


def apply_pairs(text: str, changes: List[Change], audit: List[Change],
                rejected: List[Tuple[Change, str]]) -> str:
    order = {"llm": 0, "rule:num": 1, "rule:word": 2}
    for ch in sorted(changes, key=lambda c: (order.get(c.source, 9), -len(c.before))):
        if ch.before not in text:
            ch.ctx_before = text          # 没改成也要记：审查时要能看到它想改的是哪句
            rejected.append((ch, "before 在句内不存在（可能已被前一条覆盖）"))
            continue
        new = text.replace(ch.before, ch.after, 1)
        if new == text:
            ch.ctx_before = text
            rejected.append((ch, "替换后无变化"))
            continue
        ch.pos = text.find(ch.before)
        ch.ctx_before = text
        text = new
        ch.ctx_after = text
        ch.applied = True
        audit.append(ch)
    return text


# ----------------------------------------------------------------------------
# 六、主流程
# ----------------------------------------------------------------------------


def read_text(path: str) -> Tuple[str, str]:
    for enc in ("utf-8-sig", "utf-8", "gb18030", "utf-16"):
        try:
            with open(path, "r", encoding=enc) as f:
                return f.read(), enc
        except (UnicodeDecodeError, UnicodeError):
            continue
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        return f.read(), "utf-8(replace)"


def load_config(path: str) -> dict:
    cfg = dict(DEFAULTS)
    if path and os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                cfg.update({k: v for k, v in json.load(f).items() if v not in ("", None)})
        except Exception as e:
            print(f"[警告] config 读取失败：{e}", file=sys.stderr)
    return cfg


def mask(k: str) -> str:
    return (k[:6] + "…" + k[-4:]) if k and len(k) > 12 else ("(空)" if not k else "***")


def apply_span_changes(out_lines: List[str], hits: List[SentHit],
                       changes_by_text: Dict[str, List[Change]], floor: int,
                       applied: List[Change], rejected: List[Tuple[Change, str]]) -> None:
    by_line: Dict[int, List[SentHit]] = {}
    for h in hits:
        by_line.setdefault(h.line_no, []).append(h)
    for line_no, hs in by_line.items():
        line = out_lines[line_no - 1]
        for h in sorted(hs, key=lambda x: -x.start):
            chs = changes_by_text.get(h.text) or []
            if not chs:
                continue
            seg = line[h.start:h.end]
            valid: List[Change] = []
            for c in chs:
                c2 = Change(c.before, c.after, c.kind, "llm", c.reason, line_no)
                ok, why = guard_before(c2, floor)
                if ok:
                    ok, why = guard_after(c2, floor)
                if not ok:
                    rejected.append((c2, why))
                    continue
                if c2.before not in seg:
                    rejected.append((c2, "before 不在该句内（只允许句内替换）"))
                    continue
                valid.append(c2)
            if valid:
                line = line[:h.start] + fold_sui(apply_pairs(seg, valid, applied, rejected)) + line[h.end:]
        out_lines[line_no - 1] = line


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(
        description="小说年龄锚定器：本地筛句 → 只把年龄相关句交给模型 → 片段替换回原文")
    ap.add_argument("input")
    ap.add_argument("-o", "--out-dir", default="")
    ap.add_argument("--config", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json"))
    ap.add_argument("--adult-age", default=None, help="整数或 auto（18~26 确定性）")
    ap.add_argument("--floor", type=int, default=None)
    ap.add_argument("--passes", type=int, default=None, help="模型复扫轮数，默认 2")
    ap.add_argument("--no-llm", action="store_true")
    ap.add_argument("--llm-base", default=None)
    ap.add_argument("--llm-model", default=None)
    ap.add_argument("--llm-key", default=None)
    ap.add_argument("--workers", type=int, default=None)
    ap.add_argument("--max-sent-chars", type=int, default=None)
    ap.add_argument("--semantic-all", action="store_true",
                    help="（不推荐）所有句子都送模型")
    ap.add_argument("--no-word-map", action="store_true")
    ap.add_argument("--word-map", default="")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--out-encoding", default="utf-8-sig")
    ap.add_argument("--cache-file", default="",
                    help="模型结果缓存路径（批量处理时传同一个文件可跨文件复用）")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    t0 = time.time()
    cfg = load_config(args.config)
    for k in ("llm_base", "llm_model", "llm_key", "adult_age", "max_sent_chars"):
        v = getattr(args, k)
        if v:
            cfg[k] = v
    if args.floor is not None:
        cfg["floor"] = args.floor
    if args.workers:
        cfg["workers"] = args.workers
    if args.passes:
        cfg["passes"] = args.passes
    floor = int(cfg["floor"])
    adult_age = str(cfg["adult_age"])
    max_chars = int(cfg["max_sent_chars"])
    passes = max(1, int(cfg["passes"]))

    src = os.path.abspath(args.input)
    if not os.path.exists(src):
        print(f"[错误] 找不到文件：{src}", file=sys.stderr)
        return 2

    text, enc = read_text(src)
    lines = text.splitlines()
    if args.limit:
        lines = lines[: args.limit]

    stem = os.path.splitext(os.path.basename(src))[0]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    out_dir = args.out_dir or os.path.join(os.path.dirname(src), f"{stem}_ageclean_{stamp}")
    os.makedirs(out_dir, exist_ok=True)

    total_chars = sum(len(x) for x in lines)
    out_lines = list(lines)
    applied: List[Change] = []
    rejected: List[Tuple[Change, str]] = []
    unresolved: List[Tuple[int, str, str]] = []

    # ---- 本地规则（先跑，模型只看残局）----
    word_map, stage_map = {}, {}
    if not args.no_word_map:
        word_map = dict(DEFAULT_WORD_MAP)
        stage_map = dict(DEFAULT_STAGE_MAP)
        if args.word_map and os.path.exists(args.word_map):
            try:
                for k, v in json.load(open(args.word_map, "r", encoding="utf-8")).items():
                    word_map[str(k)] = str(v)
            except Exception as e:
                print(f"[警告] 自定义词表读取失败：{e}", file=sys.stderr)
    for i, line in enumerate(out_lines):
        local = numeric_changes(line, i + 1, floor, adult_age)
        if not args.no_word_map:
            local += word_changes(line, i + 1, word_map, stage_map)
        if local:
            out_lines[i] = fold_sui(apply_pairs(line, local, applied, rejected))

    # ---- 闸一 + 模型复扫 ----
    llm_on = not args.no_llm
    cache_path = args.cache_file or os.path.join(out_dir, f"_llm_cache_{stem}.json")
    cache: Dict[str, dict] = {}
    if os.path.exists(cache_path):
        try:
            cache = json.load(open(cache_path, "r", encoding="utf-8"))
        except Exception:
            cache = {}

    sent_log: List[Tuple[int, int, str, str]] = []   # (pass, line_no, markers, text)
    model_log: List[dict] = []                        # 模型反馈：每条调用的原文/耗时/结果
    sent_chars_total = 0
    first_pass_hits = 0
    first_pass_uniq = 0

    if llm_on and not args.quiet:
        print(f"[模型] {cfg['llm_base']} · {cfg['llm_model']} · key {mask(cfg['llm_key'])} "
              f"· 并发 {cfg['workers']} · 复扫 {passes} 轮")

    def job(sentence: str) -> dict:
        key = hashlib.sha1((PROMPT_VERSION + "|" + sentence).encode()).hexdigest()
        if key in cache:
            c = cache[key]
            chs = [Change(x["before"], x["after"], x.get("kind", "age"), "llm",
                          x.get("reason", "")) for x in c.get("changes", [])]
            return {"sentence": sentence, "changes": chs,
                    "unresolved": [tuple(u) for u in c.get("unresolved", [])],
                    "ok": True, "attempts": 0, "elapsed_ms": 0, "error": "",
                    "model": "(缓存)", "route": [],
                    "raw": "(缓存命中，本次未调用模型)", "source": "cache"}
        r = call_llm(sentence, cfg, floor)
        if r["ok"]:
            cache[key] = {
                "changes": [{"before": x.before, "after": x.after,
                             "kind": x.kind, "reason": x.reason} for x in r["changes"]],
                "unresolved": [list(u) for u in r["unresolved"]]}
        r["sentence"] = sentence
        r["source"] = "llm" if r["ok"] else "error"
        return r

    for p in range(passes):
        hits = collect_candidates(out_lines, floor, max_chars, args.semantic_all and p == 0)
        if not hits:
            break
        uniq: Dict[str, SentHit] = {}
        for h in hits:
            uniq.setdefault(h.text, h)
        if p == 0:
            first_pass_hits = len(hits)
            first_pass_uniq = len(uniq)
        if not args.quiet:
            c = sum(len(s) for s in uniq)
            print(f"[第 {p + 1} 轮] 命中 {len(hits)} 句 / 去重 {len(uniq)} 句 / {c} 字")
        if not llm_on:
            for h in hits:
                unresolved.append((h.line_no, h.text[:60], "未启用模型（--no-llm），本地规则未覆盖"))
            break

        changes_by_text: Dict[str, List[Change]] = {}
        round_rows: List[dict] = []
        for r in cf.ThreadPoolExecutor(
                max_workers=max(1, int(cfg["workers"]))).map(job, list(uniq.keys())):
            sentence = r["sentence"]
            h = uniq[sentence]
            sent_chars_total += len(sentence)
            sent_log.append((p + 1, h.line_no, "|".join(h.markers), sentence))
            row = {
                "seq": len(model_log) + 1,
                "round": p + 1,
                "line_no": h.line_no,
                "markers": "|".join(h.markers),
                "sentence": sentence,
                "source": r.get("source", "llm"),
                "ok": bool(r.get("ok")),
                "attempts": r.get("attempts", 0),
                "elapsed_ms": r.get("elapsed_ms", 0),
                "error": r.get("error", ""),
                "model": r.get("model", ""),
                "route": r.get("route", []),
                "raw": r.get("raw", ""),
                "changes": [{"before": c.before, "after": c.after,
                             "kind": c.kind, "reason": c.reason} for c in r.get("changes", [])],
                "unresolved": [{"before": b, "why": w} for b, w in r.get("unresolved", [])],
            }
            model_log.append(row)
            round_rows.append(row)
            if not r["ok"]:
                unresolved.append((h.line_no, sentence[:60],
                                   (r.get("unresolved") or [("", r.get("error") or "调用失败")])[0][1]))
                continue
            changes_by_text[sentence] = r["changes"]
            for b, why in r["unresolved"]:
                unresolved.append((h.line_no, b or sentence[:60], why))
        print_model_feedback(round_rows, args.quiet)

        before_snapshot = "\n".join(out_lines)
        apply_span_changes(out_lines, hits, changes_by_text, floor, applied, rejected)
        if "\n".join(out_lines) == before_snapshot:
            break

    try:
        json.dump(cache, open(cache_path, "w", encoding="utf-8"), ensure_ascii=False)
    except Exception:
        pass

    # ---- 闸三：终检 ----
    residual: List[Tuple[int, str, str]] = []
    weak: List[Tuple[int, str, str]] = []
    ident: List[Tuple[int, str, str]] = []
    for i, line in enumerate(out_lines):
        mk = hard_markers(line, floor) + minor_leftovers(line, floor)
        if mk:
            residual.append((i + 1, line.strip()[:100], "、".join(mk[:4])))
            continue
        mi = identity_markers(line)
        if mi:
            ident.append((i + 1, line.strip()[:100], "、".join(sorted(set(mi))[:4])))
            continue
        mw = WEAK_RE.search(line)
        if mw:
            weak.append((i + 1, line.strip()[:100], mw.group(0)))

    # ---- 落盘 ----
    out_txt = os.path.join(out_dir, f"{stem}_ageclean.txt")
    if not args.dry_run:
        with open(out_txt, "w", encoding=args.out_encoding, newline="\n") as f:
            f.write("\n".join(out_lines))

    sent_list = os.path.join(out_dir, f"AI输入清单_{stem}_{stamp}.txt")
    with open(sent_list, "w", encoding="utf-8") as f:
        f.write(f"# 本次实际发送给模型的【全部】内容：{len(sent_log)} 条 / {sent_chars_total} 字\n")
        f.write(f"# 全文 {total_chars} 字，其余 {total_chars - sent_chars_total} 字从未离开本机\n\n")
        for n, (p, line_no, mk, s) in enumerate(sent_log, 1):
            f.write(f"S{n:05d}\t第{p}轮\tL{line_no}\t{mk}\t{s}\n")

    # ---- 模型反馈日志（用户要的：不管成败，都能看到模型当时说了什么）----
    model_log_path = os.path.join(out_dir, f"模型日志_{stem}_{stamp}.jsonl")
    with open(model_log_path, "w", encoding="utf-8") as f:
        for row in model_log:
            r = dict(row)
            r["raw"] = (r.get("raw") or "")[:6000]
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    n_ok = sum(1 for r in model_log if r["ok"])
    n_bad = len(model_log) - n_ok
    lat = [r["elapsed_ms"] for r in model_log if r["elapsed_ms"]]
    avg_ms = int(sum(lat) / len(lat)) if lat else 0
    by_err: Dict[str, int] = {}
    for r in model_log:
        if not r["ok"]:
            by_err[r["error"] or "未注明"] = by_err.get(r["error"] or "未注明", 0) + 1

    # ---- 台账：逐条对照表（审查用：原文 → 改后，带整句上下文）----
    def _pos_key(c: Change) -> Tuple[int, int]:
        return (c.line_no or 0, c.pos if c.pos >= 0 else 10 ** 6)

    def _needs_review(c: Change, ok: bool, why: str = "") -> str:
        """空 = 不用看；有字 = 要看，并说明为什么要看（方便按列筛选）。"""
        if not ok:
            # 被更长的词先吃掉（"身体还没长开"盖住"没长开"）属内部去重，不是问题
            return "" if "已被前一条覆盖" in why else "是（没改成：" + why[:20] + "）"
        # 用该行的**最终稿**判断：同一句被改好几次时，中间态不该反复报警
        final_line = out_lines[c.line_no - 1] if 0 < c.line_no <= len(out_lines) else ""
        if final_line and (hard_markers(final_line, floor) or minor_leftovers(final_line, floor)):
            return "是（这句还没干净）"
        if c.source == "llm":
            if len(c.before) >= 8:
                return "是（整句改写）"
            if abs(len(c.after) - len(c.before)) >= max(6, len(c.before)):
                return "是（改写幅度大）"
        if "岁" in c.after and not re.search(r"[0-9０-９]|岁", c.before):
            return "是（新增具体岁数）"
        return ""

    rows: List[Tuple[Change, str, str]] = [(c, "已采纳", "") for c in applied]
    seen_r = set()
    for c, why in rejected:
        sig = (c.line_no, c.before, c.after, why)
        if sig in seen_r:
            continue
        seen_r.add(sig)
        rows.append((c, "冗余" if "已被前一条覆盖" in why else "未采纳", why))
    rows.sort(key=lambda r: _pos_key(r[0]))

    ledger = os.path.join(out_dir, f"变更台账_{stem}_{stamp}.csv")
    with open(ledger, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["序号", "状态", "行号", "类别", "来源", "原文片段", "改后片段",
                    "原句（改前）", "原句（改后）", "理由／未采纳原因", "需人工看"])
        for n, (c, status, why) in enumerate(rows, 1):
            w.writerow([n, status, c.line_no, c.kind, c.source, c.before, c.after,
                        c.ctx_before, c.ctx_after, (why or c.reason),
                        _needs_review(c, status == "已采纳", why)])

    # ---- 替换词汇总：一眼扫完「哪些词被换成什么、各换了几次」----
    agg: Dict[Tuple[str, str], List[Change]] = {}
    for c in applied:
        agg.setdefault((c.before, c.after), []).append(c)
    vocab = os.path.join(out_dir, f"替换词汇总_{stem}_{stamp}.csv")
    with open(vocab, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["原文词", "改后词", "出现次数", "类别", "涉及行号", "理由"])
        for (b, a), cs in sorted(agg.items(), key=lambda kv: (-len(kv[1]), -len(kv[0][0]))):
            lines_hit = sorted({c.line_no for c in cs if c.line_no})
            w.writerow([b, a, len(cs), cs[0].kind,
                        " ".join(f"L{x}" for x in lines_hit), cs[0].reason])

    unres_path = os.path.join(out_dir, f"未解决_{stem}_{stamp}.txt")
    with open(unres_path, "w", encoding="utf-8") as f:
        f.write(f"=== 模型说改不动的（{len(unresolved)}）===\n")
        seen_u = set()
        for line_no, before, why in unresolved:
            sig = (line_no, before, why)
            if sig in seen_u:
                continue
            seen_u.add(sig)
            f.write(f"L{line_no}\t{before}\t{why}\n")
        f.write(f"\n=== 终检残留：仍读得出未成年（{len(residual)}）===\n")
        for line_no, snippet, why in residual:
            f.write(f"L{line_no}\t{why}\t{snippet}\n")
        f.write(f"\n=== 身份关系词（**不指示年龄，故不改**；{len(ident)}）===\n")
        f.write("# 童养媳/收养/监护这类是身份，不是岁数——八旬老太也可以是童养媳。\n")
        f.write("# 因此它们不选句、不送模型、不挡改写、不算残留；列在这里只为让你心里有数。\n")
        for line_no, snippet, why in ident:
            f.write(f"L{line_no}\t{why}\t{snippet}\n")
        f.write(f"\n=== 弱信号（仅提示，未改；{len(weak)}）===\n")
        for line_no, snippet, why in weak:
            f.write(f"L{line_no}\t{why}\t{snippet}\n")

    report = os.path.join(out_dir, f"报告_{stem}_{stamp}.txt")
    with open(report, "w", encoding="utf-8") as f:
        f.write(f"年龄锚定器 v{VERSION}\n源：{src}\n编码：{enc}  行数：{len(lines)}\n")
        f.write(f"成年下限 {floor} · 目标年龄 {adult_age} · 词表 {'关' if args.no_word_map else '开'}\n")
        f.write(f"模型 {'关' if not llm_on else ' → '.join(model_chain(cfg))}\n\n")
        f.write("【闸一 · 隔离证明】\n")
        f.write(f"  全文字符          {total_chars}\n")
        f.write(f"  首轮命中/去重句   {first_pass_hits} / {first_pass_uniq}\n")
        f.write(f"  实际发送字符      {sent_chars_total}（{(sent_chars_total / total_chars * 100) if total_chars else 0:.2f}%）\n")
        f.write(f"  从未离机字符      {total_chars - sent_chars_total}\n\n")
        f.write(f"【落地】改动 {len(applied)} 条 · 拒绝 {len(rejected)} 条\n")
        f.write(f"【闸三】残留 {len(residual)} 行 · 弱信号 {len(weak)} 行"
                f" · 身份词 {len(ident)} 行（不处理）· 模型说不改 {len(unresolved)} 条\n")
        f.write(f"【AI 反馈】调用 {len(model_log)} 次 · 成功 {n_ok} · 失败 {n_bad}"
                f" · 平均 {avg_ms}ms\n")
        if by_err:
            for k, v in sorted(by_err.items(), key=lambda x: -x[1]):
                f.write(f"    失败原因 ×{v}：{k}\n")
        f.write(f"    模型原文全文见 → 模型日志_{stem}_{stamp}.jsonl\n")
        f.write(f"【耗时】{time.time() - t0:.1f}s\n\n")
        f.write(f"正文：{out_txt if not args.dry_run else '(dry-run)'}\n")
        f.write(f"台账（逐条对照）：{ledger}\n")
        f.write(f"替换词汇总（按词聚合）：{vocab}\n")
        f.write(f"发送清单：{sent_list}\n")
        f.write(f"模型日志：{model_log_path}\n未解决：{unres_path}\n")

    if not args.quiet:
        print(f"[结果] 发送 {sent_chars_total} 字 / 全文 {total_chars} 字 · 改动 {len(applied)} "
              f"· 残留 {len(residual)} 行 · 身份词 {len(ident)} 行（未处理）")
        if model_log:
            print(f"[模型反馈] 调用 {len(model_log)} · 成功 {n_ok} · 失败 {n_bad} · 平均 {avg_ms}ms"
                  f" · 原文见 模型日志_{stem}_{stamp}.jsonl")
        print(f"[目录] {out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
