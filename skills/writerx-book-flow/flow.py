#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""章焦点生成器 · WriterX 内化版

来源：Link OS 的 `_章焦点生成.py`（作者自写，补 InkOS 单例焦点缺陷）。
搬的是机制，不是文案 —— 原脚本里 80% 的规则是 qingmo-4 那本书专属的
（11800 字目标、第一人称、情色配额 25—35%、"大伟确认真相"等硬编码禁令），
照搬到别的书上会直接写废。本版把规则全部改为「从书里读」，脚本不再持有任何一本书的设定。

它解决什么问题
--------------
InkOS 的 brief.md / current_focus.md 是全书单例。写第 N 章时若仍是第 N-1 章的内容，
新章会照着旧章写（原作者实测：第 2 章重复第 1 章、第 3 章用上旧规划）。
所以每一章必须有自己那份 brief 与 focus，开写前切换。

本版做法
--------
· 每章三件套独立落盘：story/focus/chNN.brief.md、chNN.focus.md、chNN.state.json
· 本章内容来源按优先级：
    1) story/focus/chNN.card.md        —— 本章事件链卡（作者确认过的格式）
    2) story/current_focus.md          —— 若卡上的章号与目标章一致
    3) story/outline/story_frame.md    —— `### 第 N 章` 分章结构（Link OS 原格式）
· 规则来源：书目录里的 story/book_rules.md 与 设定/文风.md，**引用真源，不复述、不概括**
· 字数来源：book.yml 的 chapter_words（回落 book.json 的 targetWords）
· 缺关键输入时明确报错，不静默使用默认值

用法
----
  python flow.py show    --book <书目录> --ch 2        看本章解析出什么（不写文件）
  python flow.py build   --book <书目录> --ch 2        生成三件套
  python flow.py build   --book <书目录> --ch 2 --force 覆盖已存在
  python flow.py check   --book <书目录> --ch 2        校验已生成的焦点是否与卡一致
"""
import argparse
import hashlib
import io
import json
import os
import re
import sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")


# ── 书籍定位 ──────────────────────────────────────────────────────────
def find_book(path):
    """接受书目录本身，或它的 story/ 子目录。"""
    p = os.path.abspath(path)
    if os.path.basename(p).lower() == "story" and os.path.isdir(p):
        return os.path.dirname(p)
    return p


def story_dir(book):
    return os.path.join(book, "story")


def focus_dir(book):
    d = os.path.join(story_dir(book), "focus")
    os.makedirs(d, exist_ok=True)
    return d


def read_text(p):
    if not p or not os.path.exists(p):
        return ""
    with open(p, "r", encoding="utf-8") as f:
        return f.read()


def read_first(*paths):
    for p in paths:
        t = read_text(p)
        if t.strip():
            return t, p
    return "", ""


# ── 书籍事实（字数、规则文件位置）─────────────────────────────────────
def book_facts(book):
    """字数与规则来源一律取自书本身，脚本不持有任何一本书的设定。"""
    f = {"book": book, "title": "", "chapter_words": 0, "book_rules": "", "style_doc": "",
         "rules_path": "", "style_path": ""}

    # book.yml（一行一键，宽松解析）
    yml = read_text(os.path.join(book, "book.yml"))
    if yml:
        for k in ("title", "chapter_words"):
            m = re.search(r"(?m)^\s*%s\s*:\s*(.+)$" % k, yml)
            if m:
                v = m.group(1).strip().strip('"').strip("'")
                if k == "chapter_words":
                    try:
                        f["chapter_words"] = int(re.sub(r"\D", "", v) or 0)
                    except Exception:
                        pass
                else:
                    f["title"] = v

    # book.json（引擎侧）
    bj = read_text(os.path.join(book, "book.json"))
    if bj:
        try:
            j = json.loads(bj)
            f["title"] = f["title"] or (j.get("title") or j.get("name") or "")
            if not f["chapter_words"]:
                for k in ("targetWords", "chapterWords", "wordsPerChapter"):
                    if isinstance(j.get(k), int):
                        f["chapter_words"] = j[k]
                        break
            f["engine_book_id"] = j.get("id") or j.get("bookId") or ""
        except Exception:
            pass

    # 规则真源
    f["book_rules"], f["rules_path"] = read_first(
        os.path.join(story_dir(book), "book_rules.md"),
        os.path.join(book, "story", "book_rules.md"))
    cand = [os.path.join(book, "设定", "文风.md"),
            os.path.join(book, "设定", "文风卡.md"),
            os.path.join(story_dir(book), "style_guide.md")]
    for p in cand:
        t = read_text(p)
        if t.strip():
            f["style_doc"], f["style_path"] = t, p
            break
    return f


# ── 来源一：本章事件链卡 ──────────────────────────────────────────────
CARD_SECTIONS = {
    "一句话": "one_line", "主事件": "main", "舞台": "stage", "副事件": "sub",
    "章末钩子": "hook", "在场人物": "cast", "硬约束": "constraints",
    "荤场接口": "intimate",
    "留给下一章的线": "next_lines", "事件链": "chain_raw",
}


def _section_key(name):
    """节名容差匹配：允许带括号补充说明、允许「事件链八步」这类后缀。

    卡片是作者手写的，节名不固定；精确匹配会静默丢掉整节内容 —— 这正是
    原版生成器最容易出错的地方，这里必须宽松。
    """
    base = re.sub(r"[（(].*?[)）]", "", name or "").strip()
    if not base:
        return None
    for k, v in CARD_SECTIONS.items():
        kb = re.sub(r"[（(].*?[)）]", "", k).strip()
        if base == kb or base.startswith(kb):
            return v
    return None


def parse_card(md):
    """解析「第 N 章 · 事件链卡」格式。"""
    d = {"num": 0, "title": "", "one_line": "", "main": "", "stage": "", "sub": "",
         "chain": [], "hook": "", "cast": "", "constraints": "", "intimate": "",
         "next_lines": "", "raw": md}

    m = re.search(r"(?m)^##\s*第\s*(\d+)\s*章\s*[·•\.\-—]?\s*(.*)$", md)
    if m:
        d["num"] = int(m.group(1))
        d["title"] = m.group(2).strip()
        # 「第 N 章 · 事件链卡」里的「事件链卡」是卡片类型标签，不是章名
        if d["title"] in ("事件链卡", "焦点卡", "事件链", "本章卡", "细纲", ""):
            d["title"] = ""

    # 按三级标题切节
    secs = {}
    cur = None
    buf = []
    for line in md.splitlines():
        h = re.match(r"^###\s+(.+?)\s*$", line)
        if h:
            if cur:
                secs[cur] = "\n".join(buf).strip()
            cur = h.group(1).strip()
            buf = []
            continue
        if cur is not None:
            buf.append(line)
    if cur:
        secs[cur] = "\n".join(buf).strip()

    for name, body in secs.items():
        key = _section_key(name)
        if not key:
            continue
        if key == "chain_raw":
            items = []
            for line in body.splitlines():
                s = line.strip()
                mm = re.match(r"^\d+[\.、]\s*(.+)$", s)
                if mm:
                    items.append(mm.group(1).strip())
            d["chain"] = items
        else:
            d[key] = body
    return d


# ── 来源二：story_frame 的 ### 第 N 章 ────────────────────────────────
def parse_frame(md):
    """Link OS 原格式：### 第 N 章 · 标题 + **时间**/**场所**/- 情节条目/钩子 等。"""
    out = {}
    parts = re.split(r"(?m)^###\s*第\s*(\d+)\s*章\s*[·\-—]?\s*(.*)$", md)
    for i in range(1, len(parts) - 2, 3):
        num = int(parts[i])
        title = parts[i + 1].strip()
        body = parts[i + 2]
        d = {"num": num, "title": title, "one_line": "", "main": "", "stage": "",
             "sub": "", "chain": [], "hook": "", "cast": "", "constraints": "",
             "intimate": "", "next_lines": "", "raw": body, "time": "", "place": "",
             "biz": "", "traces": ""}
        for k, pat in (("time", r"\*\*时间\*\*[：:]\s*(.+)"), ("place", r"\*\*场所\*\*[：:]\s*(.+)"),
                       ("biz", r"\*\*现实事务\*\*[：:]\s*(.+)"), ("traces", r"\*\*痕迹\*\*[：:]\s*(.+)"),
                       ("hook", r"\*\*钩子\*\*[：:]\s*(.+)")):
            m = re.search(pat, body)
            if m:
                d[k] = m.group(1).strip()
        for line in body.splitlines():
            s = line.strip()
            if not s.startswith("- "):
                continue
            if re.match(r"\*\*(时间|场所|现实事务|痕迹|钩子)\*\*", s[2:]):
                continue
            item = s[2:].strip()
            if item:
                d["chain"].append(item)
        out[num] = d
    return out


# ── 取本章内容 ────────────────────────────────────────────────────────
def load_chapter(book, num):
    """按优先级取第 num 章的结构化内容。返回 (dict, 来源说明)。"""
    fd = os.path.join(story_dir(book), "focus")

    # 1) 本章专属卡
    for name in ("ch%02d.card.md" % num, "ch%03d.card.md" % num, "第%d章.card.md" % num):
        p = os.path.join(fd, name)
        t = read_text(p)
        if t.strip():
            d = parse_card(t)
            d["num"] = d["num"] or num
            return d, os.path.relpath(p, book)

    # 2) 当前焦点文件（章号一致才算）
    t = read_text(os.path.join(story_dir(book), "current_focus.md"))
    if t.strip():
        d = parse_card(t)
        if d["num"] == num:
            return d, "story/current_focus.md"

    # 3) 故事框架分章
    t = read_text(os.path.join(story_dir(book), "outline", "story_frame.md"))
    if t.strip():
        fr = parse_frame(t)
        if num in fr and fr[num]["chain"]:
            return fr[num], "story/outline/story_frame.md"

    return None, ""


# ── 渲染 ──────────────────────────────────────────────────────────────
def _norm_rules_block(facts, which):
    """规则一律引用真源，不复述不概括 —— 概括规则是走样的第一步。"""
    if which == "rules":
        txt, path = facts["book_rules"], facts["rules_path"]
        if not txt.strip():
            return "> ⚠ 未找到 story/book_rules.md，本章硬规则缺口，需补齐后再写。\n"
        heads = [h.strip() for h in re.findall(r"(?m)^##\s+(.+)$", txt)][:14]
        return ("- 硬规则真源：`%s`（本章开写前必须整篇过一遍，不得凭记忆）\n"
                "- 该文件包含的章节：%s\n"
                % (os.path.relpath(path, facts["book"]),
                   "；".join(heads) if heads else "（无二级标题）"))
    txt, path = facts["style_doc"], facts["style_path"]
    if not txt.strip():
        return "> ⚠ 未找到文风卡（设定/文风.md），本章文风缺口。\n"
    heads = [h.strip() for h in re.findall(r"(?m)^##\s+(.+)$", txt)][:14]
    return ("- 文风真源：`%s`（段落形态、禁止项、句法一律照它，不在本文件复述）\n"
            "- 该文件包含的章节：%s\n"
            % (os.path.relpath(path, facts["book"]),
               "；".join(heads) if heads else "（无二级标题）"))


def build_brief(facts, d, prev_md, prev_hk):
    n = d["num"]
    nb = len(d["chain"])
    words = facts["chapter_words"] or 0
    per = (words // nb) if (words and nb) else 0
    L = []
    A = L.append
    A("# 创作 brief · 第 %d 章%s（唯一权威，覆盖其他所有旧文件）" % (n, ("《%s》" % d["title"]) if d["title"] else ""))
    A("")
    A("> **本文件只管第 %d 章。** 第 1—%d 章已落盘，一个字都不许重写、不许回放、不许回忆复述。" % (n, n - 1))
    A(">")
    A("> `story/brief.md` 是全书简介，`story/current_focus.md` 是上一轮的焦点——**本章一律不参照它们的情节安排**，只认本文件。")
    A("")
    A("---")
    A("")
    A("## 零、绝对禁令（违反即整章作废）")
    A("")
    A("**前 %d 章写过的场次，本章一条都不许再写、不许倒回去补、不许换个地点重写一遍。**" % (n - 1))
    A("")
    A("**本章要的是「下一件事」，不是「上一件事的重讲」。** 开场若回到前几章任何场景，整章作废。")
    A("")
    if prev_md.strip():
        A("**上一章结束时的状态（本章从它之后往前推，不许回到它之前）：**")
        A("")
        A("```")
        A(prev_md.strip())
        A("```")
        A("")
    A("---")
    A("")
    A("## 一、本章一句话")
    A("")
    A(d["one_line"] or "（卡片未写，需补）")
    A("")
    A("---")
    A("")
    A("## 二、本章必须落地（逐条对应，缺一即废）")
    A("")
    if d.get("main"):
        A("**主事件：** %s" % d["main"])
        A("")
    if d.get("stage"):
        A("**舞台：** %s" % d["stage"])
        A("")
    A("**共 %d 条，按序推进，不许重排、不许合并、不许自编、不许挪到下一章。**" % nb)
    A("")
    for i, b in enumerate(d["chain"], 1):
        A("%d. %s" % (i, b))
    A("")
    if d.get("sub"):
        A("**副事件（必须咬在主事件上，不许另开线）：** %s" % d["sub"])
        A("")
    if d.get("hook"):
        A("**章末钩子（必须落地，不许提前解答）：** %s" % d["hook"])
        A("")
    A("---")
    A("")
    A("## 三、篇幅")
    A("")
    if words:
        A("**目标 %d 字。**" % words)
        A("")
        if per:
            A("%d 条，平均每条约 %d 字。情节没写透就凑字数，同样算废章。" % (nb, per))
    else:
        A("> ⚠ book.yml 未给 chapter_words，字数缺口。")
    A("")
    A("---")
    A("")
    A("## 四、规则（引用真源，本条不重复内容）")
    A("")
    A(_norm_rules_block(facts, "rules"))
    A(_norm_rules_block(facts, "style"))
    A("")
    if d.get("constraints"):
        A("**本章专属硬约束：**")
        A("")
        A(d["constraints"])
        A("")
    A("---")
    A("")
    A("## 五、在场人物")
    A("")
    A(d.get("cast") or "（卡片未写，需补；人物细节查 `设定/人物库.md`）")
    A("")
    if d.get("intimate"):
        A("---")
        A("")
        A("## 六、荤场接口")
        A("")
        A(d["intimate"])
        A("")
    A("---")
    A("")
    A("## 七、绝对不许出现")
    A("")
    A("- 前 %d 章任何场次的重写、回放、回忆复述。" % (n - 1))
    A("- 提前解答本章钩子。")
    A("- 本文件与卡片之外的任何新场景、新人物、新主线。")
    return "\n".join(L)


def build_focus(facts, d, prev_hk):
    n = d["num"]
    nb = len(d["chain"])
    words = facts["chapter_words"] or 0
    L = []
    A = L.append
    A("> ⚠️ **【第 %d 章焦点 · 覆盖一切】**" % n)
    A("> 本章只有一份真源：本文件的「%d 条」与 `story/focus/ch%02d.brief.md` 的硬清单。" % (nb, n))
    A("> **前 %d 章已落盘，一个字都不许重写、不许回放、不许回忆复述。**" % (n - 1))
    A("> 凡本文件没有的场景，一律不许出现。")
    A("")
    A("# 第 %d 章焦点%s" % (n, (" · " + d["title"]) if d["title"] else ""))
    A("")
    A("> **唯一验收标准：%d 条一件不许少，且不与前 %d 章重复。**" % (nb, n - 1))
    A("")
    A("---")
    A("")
    A("## ✅ 三条硬规则")
    A("")
    A("**规则一：不许重复前章。** 前 %d 章写完的场次，一条都不许再写；开场若回到旧场景，整章作废。" % (n - 1))
    A("")
    if words:
        A("**规则二：字数 %d。** 字数是结果不是目标；没写透却凑字数，同样是废章。" % words)
    else:
        A("**规则二：字数见 `book.yml` 的 chapter_words。**")
    A("")
    A("**规则三：条目是容器，不是剧本。** 每条写什么看下面清单；写成什么样看文风卡。")
    A("")
    A("---")
    A("")
    A("## 情节清单（%d 条 · 逐条必须落地）" % nb)
    A("")
    for i, b in enumerate(d["chain"], 1):
        A("**%d.** %s" % (i, b))
        A("")
    A("---")
    A("")
    if d.get("main"):
        A("## 主事件")
        A("")
        A(d["main"])
        A("")
    if d.get("stage"):
        A("## 舞台")
        A("")
        A(d["stage"])
        A("")
    if d.get("sub"):
        A("## 副事件（咬在主事件上）")
        A("")
        A(d["sub"])
        A("")
    if d.get("hook"):
        A("## 钩子（必须落地，不许解答）")
        A("")
        A(d["hook"])
        A("")
    if d.get("intimate"):
        A("## 荤场接口（只挖口，不展开）")
        A("")
        A(d["intimate"])
        A("")
    if prev_hk.strip():
        A("## 上一章留下的未收线（本章酌情推进，不必全收）")
        A("")
        A("```")
        A(prev_hk.strip())
        A("```")
        A("")
    A("---")
    A("")
    A("## 文风与硬规则（真源，不在本文件复述）")
    A("")
    A(_norm_rules_block(facts, "style"))
    A(_norm_rules_block(facts, "rules"))
    A("")
    if d.get("constraints"):
        A("## 本章专属硬约束")
        A("")
        A(d["constraints"])
        A("")
    A("---")
    A("")
    A("## 自检（写完逐条核）")
    A("")
    A("- [ ] %d 条逐条有对应段落" % nb)
    A("- [ ] 开场不是前 %d 章的任何场景" % (n - 1))
    A("- [ ] 章节字数符合 book.yml 的 chapter_words")
    A("- [ ] 文风卡里的禁止项一条没犯")
    if d.get("hook"):
        A("- [ ] 钩子落地且未解答")
    A("- [ ] 没有卡片之外的新场景、新人物")
    return "\n".join(L)


def build_state(facts, d, src):
    return {
        "book": facts.get("title") or os.path.basename(facts["book"]),
        "chapter": d["num"],
        "title": d["title"],
        "source": src,
        "chain_count": len(d["chain"]),
        "chapter_words": facts["chapter_words"],
        "rules": os.path.relpath(facts["rules_path"], facts["book"]) if facts["rules_path"] else "",
        "style": os.path.relpath(facts["style_path"], facts["book"]) if facts["style_path"] else "",
        "fingerprint": hashlib.sha1(
            (json.dumps(d, ensure_ascii=False, sort_keys=True)).encode("utf-8")).hexdigest()[:16],
        "generated_by": "writerx-book-flow/1.0",
    }


# ── 命令 ──────────────────────────────────────────────────────────────
def cmd_show(a):
    book = find_book(a.book)
    facts = book_facts(book)
    d, src = load_chapter(book, a.ch)
    print("书目录：%s" % book)
    print("书名：%s ｜ 每章目标：%s 字" % (facts.get("title") or "?", facts["chapter_words"] or "未设置"))
    print("规则真源：%s" % (os.path.relpath(facts["rules_path"], book) if facts["rules_path"] else "缺失"))
    print("文风真源：%s" % (os.path.relpath(facts["style_path"], book) if facts["style_path"] else "缺失"))
    print()
    if not d:
        print("✗ 第 %d 章找不到内容来源。" % a.ch)
        print("  需要在下列任一位置提供：")
        print("    story/focus/ch%02d.card.md   本章事件链卡（推荐）" % a.ch)
        print("    story/current_focus.md       章号一致时视为本章卡")
        print("    story/outline/story_frame.md 含 `### 第 %d 章` 分章段" % a.ch)
        return 1
    print("来源：%s" % src)
    print("章号：%d ｜ 标题：%s ｜ 情节条目：%d 条" % (d["num"], d["title"] or "（无）", len(d["chain"])))
    print()
    print("— 一句话 —")
    print("  " + (d["one_line"][:200] or "（空）"))
    print("— 情节条目 —")
    for i, b in enumerate(d["chain"], 1):
        print("  %d. %s" % (i, b[:100]))
    print("— 钩子 —")
    print("  " + (d["hook"][:200] or "（空）"))
    print("— 硬约束 —")
    print("  " + (d["constraints"][:300] or "（空）"))
    return 0


def cmd_build(a):
    book = find_book(a.book)
    facts = book_facts(book)
    d, src = load_chapter(book, a.ch)
    if not d:
        print("✗ 第 %d 章无内容来源，拒绝生成（不静默套默认）。" % a.ch)
        return 1
    if not d["chain"]:
        print("✗ 第 %d 章解析出 0 条情节，拒绝生成。" % a.ch)
        return 1
    if not facts["chapter_words"]:
        print("⚠ book.yml 未设置 chapter_words，篇幅部分会留缺口。")

    fd = focus_dir(book)
    n = d["num"]

    # 固化来源：若本章内容来自单例 current_focus.md，先另存一份本章卡片。
    # 否则切章器把单例投影成焦点后，这个可变文件就再也不是卡片，
    # 下一轮 build / show 会解析不到本章 —— 这正是「单例不能当唯一状态来源」的实害。
    if src.replace("\\", "/").endswith("story/current_focus.md"):
        cardp = os.path.join(fd, "ch%02d.card.md" % n)
        if not os.path.exists(cardp):
            with open(cardp, "w", encoding="utf-8") as f:
                f.write(read_text(os.path.join(story_dir(book), "current_focus.md")))
            print("  + 固化本章卡片：%s" % os.path.relpath(cardp, book))
            src = src + " → 已固化为 ch%02d.card.md" % n

    bp = os.path.join(fd, "ch%02d.brief.md" % n)
    fp = os.path.join(fd, "ch%02d.focus.md" % n)
    sp = os.path.join(fd, "ch%02d.state.json" % n)
    if not a.force and (os.path.exists(bp) or os.path.exists(fp)):
        print("· 第 %d 章已存在（加 --force 覆盖）。" % n)
        return 0

    prev_md = read_text(os.path.join(story_dir(book), "snapshots", str(n - 1), "current_state.md")) if n > 1 else ""
    prev_hk = read_text(os.path.join(story_dir(book), "snapshots", str(n - 1), "pending_hooks.md")) if n > 1 else ""

    brief = build_brief(facts, d, prev_md, prev_hk)
    focus = build_focus(facts, d, prev_hk)
    state = build_state(facts, d, src)

    if a.dry_run:
        print("[dry-run] 将写入：")
        print("  %s  (%d 字)" % (os.path.relpath(bp, book), len(brief)))
        print("  %s  (%d 字)" % (os.path.relpath(fp, book), len(focus)))
        print("  %s" % os.path.relpath(sp, book))
        return 0

    for p, txt in ((bp, brief), (fp, focus)):
        with open(p, "w", encoding="utf-8") as f:
            f.write(txt)
    with open(sp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    print("✓ 第 %d 章《%s》 %d 条" % (n, d["title"] or "无题", len(d["chain"])))
    print("  %s (%d 字)" % (os.path.relpath(bp, book), len(brief)))
    print("  %s (%d 字)" % (os.path.relpath(fp, book), len(focus)))
    print("  %s" % os.path.relpath(sp, book))
    print("  来源：%s" % src)
    return 0


def cmd_check(a):
    book = find_book(a.book)
    fd = os.path.join(story_dir(book), "focus")
    n = a.ch
    bp = os.path.join(fd, "ch%02d.brief.md" % n)
    if not os.path.exists(bp):
        print("✗ 第 %d 章还没有 brief。" % n)
        return 1
    txt = read_text(bp)
    print("第 %d 章焦点体检：" % n)
    print("  brief 存在 ✓  %d 字" % len(txt))
    print("  focus 存在 %s" % ("✓" if os.path.exists(os.path.join(fd, "ch%02d.focus.md" % n)) else "✗"))
    d, src = load_chapter(book, n)
    if d:
        miss = [i + 1 for i, b in enumerate(d["chain"]) if b[:18] and b[:18] not in txt]
        print("  情节条目 %d 条，brief 中缺 %d 条 %s" % (len(d["chain"]), len(miss), miss or ""))
    print("  含「不许重复前章」约束：%s" % ("✓" if ("不许" in txt and "前" in txt) else "✗"))
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    for name, fn in (("show", cmd_show), ("build", cmd_build), ("check", cmd_check)):
        s = sub.add_parser(name)
        s.add_argument("--book", required=True)
        s.add_argument("--ch", type=int, required=True)
        s.set_defaults(fn=fn)
        if name == "build":
            s.add_argument("--force", action="store_true")
            s.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if not getattr(a, "fn", None):
        print(__doc__)
        return 2
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
