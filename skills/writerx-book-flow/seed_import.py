#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""笔阵创作种子包（V4.2）→ WriterX/YTX 原创项目导入。

只读取种子包，只写入目标项目目录（+ 已有 style-assets/methods 增量）；不动原作。
- manifest 逐文件 bytes+SHA256 校验
- seed.json status / quality-report allowedAssets 决定可用范围
- COMPLETE：全部可用；PARTIAL：只用 include 且排除 excludeStatuses，degraded 章节不得进入自动正文；
  FAILED：只留参考分析，不建章节任务、不挂资产
- 原作人物/事件仅存 参考/笔阵种子/（隔离参考事实），原创项目事实写在 设定/ 与 大纲/
用法：
  python seed_import.py --zip <seed.zip> --book <项目目录> [--check] [--report <json>]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile

FLOW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "flow.py")
STYLE_ASSETS_ROOT = None  # 运行时解析


def style_assets_root():
    home = os.environ.get("DSH_HOME") or os.path.join(os.environ.get("APPDATA", ""), "WriterX Hermes", "dsh-home")
    return os.path.join(home, "writerx-style-assets")


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def verify_zip(zip_path: str):
    problems = []
    with zipfile.ZipFile(zip_path) as z:
        names = set(z.namelist())
        manifest = json.loads(z.read("manifest.json").decode("utf-8"))
        entries = manifest.get("files") or []
        for e in entries:
            p = e.get("path")
            if p not in names:
                problems.append("missing:" + p)
                continue
            data = z.read(p)
            if len(data) != int(e.get("bytes", -1)):
                problems.append("bytes:" + p)
            if sha256_bytes(data) != e.get("sha256"):
                problems.append("sha256:" + p)
        listed = {e.get("path") for e in entries} | {"manifest.json"}
        extra = sorted(n for n in names if n not in listed and not n.endswith("/"))
        seed = json.loads(z.read("seed.json").decode("utf-8"))
        quality = json.loads(z.read("quality-report.json").decode("utf-8"))
    return {"ok": not problems, "problems": problems, "manifest_files": len(entries), "extra": extra,
            "sha256": sha256_bytes(open(zip_path, "rb").read()), "seed": seed, "quality": quality}


def allowed_method(m, allowed, status):
    if status == "FAILED":
        return False
    if allowed.get("all") is True:
        return True
    st = str(m.get("status") or "verified")
    if st in (allowed.get("excludeStatuses") or []):
        return False
    inc = allowed.get("include")
    if inc:
        return st in inc
    return st != "unavailable"


def write_file(path: str, text: str):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        raise RuntimeError("拒绝覆盖已存在文件: " + path)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def upsert_book_yml(book: str, patch: dict):
    p = os.path.join(book, "book.yml")
    lines = []
    if os.path.exists(p):
        lines = open(p, encoding="utf-8").read().splitlines()
    out, seen = [], set()
    for ln in lines:
        m = None
        for k in patch:
            if ln.startswith(k + ":"):
                m = k
        if m:
            out.append("%s: %s" % (m, patch[m]))
            seen.add(m)
        else:
            out.append(ln)
    for k, v in patch.items():
        if k not in seen:
            out.append("%s: %s" % (k, v))
    open(p, "w", encoding="utf-8", newline="\n").write("\n".join(out) + "\n")


# ── 原创项目事实（不得照搬种子原作的人物/事件/独特表达） ─────────────────────
ORIGINAL = {
    "title": "笔阵种子试作run27",
    "premise": "市档案馆在汛期前完成一批1980年代水利工程底图的数字化。临时负责人陆见川发现修订签名与公开审批记录对不上，一张被涂改的堤坝剖面图牵出当年的一条改线。",
    "cast": [
        ("陆见川", "34岁，市档案馆数字化项目临时负责人，做事一板一眼，不善应酬。"),
        ("沈知微", "38岁，市博物馆策展人，熟悉本地城建史，是陆见川唯一能请教的人。"),
        ("祁德海", "58岁，旧书与图纸修复师，认得当年那批制图员的笔迹。"),
        ("许听澜", "29岁，审计事务所项目经理，查账时发现一份对不上的领料单。"),
    ],
    "roles": {
        "陆见川": "主角。只想按时交差，却被一张图拖着走。",
        "沈知微": "合作者。提供档案之外的历史线索，不做工具人。",
        "祁德海": "知情者，只说自己见过的，不下定论。",
        "许听澜": "外部推动者。她的账目问题与档案问题互相咬合。",
    },
    "outline": [
        ("第 1 章 · 交接", "陆见川接手数字化项目，翻到图号 0-17 的剖面图上盖了两次印。", "项目验收只剩一周，前任负责人调走没说清遗留问题。", "他把图单独抽出来，记在交接单的备注里。"),
        ("第 2 章 · 缺页", "缺第 14 页，管库的老同事含糊其辞。", "缺的页正是改线那一段的图例。", "库房登记簿上多了一个不相干的借阅名字。"),
        ("第 3 章 · 旧名", "祁德海认出 1987 年那次修订的笔迹，属于一个早已退休的制图员。", "老人不愿多谈，只让陆见川去查当年的领料单。", "领料单上的数字与图纸用量对不上。"),
        ("第 4 章 · 对账", "许听澜查账，发现同一年有两份编号相同的领料单。", "审计程序要求她上报，她先找陆见川核实。", "两份单据的签字日期只差一天，却不是同一个人签的。"),
        ("第 5 章 · 清单", "一份夹在图纸袋里的「末年清单」被找到，列着改线后被换掉的所有图号。", "清单在谁手里，谁就要决定这份东西去哪。", "陆见川把清单复印了一份，原件放回原处。"),
    ],
    "tasks": [
        {"chapter": 1, "title": "交接", "goal": "交代主角职业身份与项目时限，引出 0-17 号图的两次盖印。",
         "conflict": "deadline 与 遗留问题的冲突：项目验收只剩一周。", "hook": "交接单备注写下第 17 号图的异常。",
         "bare": "陆见川接手数字化项目，第一天就发现图纸盖了两次印。", "chain": ["馆长催验收进度", "前任留下的交接单语焉不详", "翻到 0-17 号剖面图", "两次盖印日期相差四年", "他把异常写进备注"]},
        {"chapter": 2, "title": "缺页", "goal": "发现缺页，建立档案被人动过的疑点。",
         "conflict": "库房老同事的含糊态度让查证受阻。", "hook": "登记簿上多出一个不相干的借阅人。",
         "bare": "清点底图时发现第 14 页不见，借阅记录也对不上。", "chain": ["清点到第 14 页发现缺失", "管库同事说按规定补录即可", "陆见川要求调原始登记簿", "登记簿上有一个陌生借阅名字", "他抄下名字"]},
        {"chapter": 3, "title": "旧名", "goal": "借老修复师之口，把 1987 年的修订笔迹对应到具体的人。",
         "conflict": "知情老人不愿多谈当年的改线。", "hook": "老人让他去查当年的领料单。",
         "bare": "祁德海一眼认出修订者的笔迹，却不肯多说。", "chain": ["陆见川带图找祁德海", "祁认出笔迹属于老制图员", "提到当年改线", "老人闭口不谈", "只指路去查领料单"]},
        {"chapter": 4, "title": "对账", "goal": "两条线索汇合：档案异常与账目异常对上。",
         "conflict": "审计程序要求上报，许听澜仍先私下核实。", "hook": "两张同号领料单，签字不是同一个人。",
         "bare": "许听澜查账发现同号的两份领料单，找陆见川核对。", "chain": ["审计抽到异常单号", "发现同年同号两份", "许听澜暂缓上报", "约陆见川核对", "两张单据签字人对不上"]},
        {"chapter": 5, "title": "清单", "goal": "找到末年清单，收束调查线并留下选择。",
         "conflict": "公开还是暂缓：两人意见不一。", "hook": "他复印了一份，原件放回原处。",
         "bare": "图纸袋里找到末年清单，列着改线后被换掉的全部图号。", "chain": ["整理最后一批图纸", "袋底摸到一张清单", "清单列着被换掉的图号", "陆见川决定复印", "原件归位，复印件留在书里"]},
    ],
}

STYLE_CARD = """# 文风卡 · 冷静写实

> 读起来：短句为主，少形容词，场景靠动作与对话推进。
> 自动用在哪：章节执笔、改稿。

## 写法
- 第三人称限知，视角固定在当前场景的在场者。
- 段落短，一句一事；不堆形容词，不写解释性旁白。
- 对话要贴身，不客套，不念说明。
- 环境只写推动动作的两三样东西。
- 不写与本章任务无关的回忆回放。

## 禁止
- 不写「仿佛」「似乎」「仿佛在述说着」这类套话堆叠。
- 不写大段心理独白。
- 不替读者总结人物动机。
"""


def build_cards(book: str):
    fd = os.path.join(book, "story", "focus")
    os.makedirs(fd, exist_ok=True)
    for t in ORIGINAL["tasks"]:
        n = t["chapter"]
        p = os.path.join(fd, "ch%02d.card.md" % n)
        if os.path.exists(p):
            continue
        body = ["## 第 %d 章 · %s" % (n, t["title"]), "", "### 一句话", t["bare"], "",
                "### 主事件", t["bare"], "", "### 副事件", "（无）", "",
                "### 章末钩子", t["hook"], "", "### 硬约束", "- 本章只写本章焦点，不串前章。", "",
                "### 事件链"]
        for i, c in enumerate(t["chain"], 1):
            body.append("%d. %s" % (i, c))
        body.append("")
        write_file(p, "\n".join(body))


def run_flow(book: str, chapter: int):
    try:
        r = subprocess.run([sys.executable, FLOW, "build", "--book", book, "--ch", str(chapter)],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        return {"rc": r.returncode, "out": (r.stdout or "").strip()[-500:], "err": (r.stderr or "").strip()[-300:]}
    except Exception as e:  # noqa
        return {"rc": -1, "out": "", "err": str(e)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", required=True)
    ap.add_argument("--book", required=True)
    ap.add_argument("--report", default="")
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()

    book = os.path.abspath(a.book)
    rep = {"check": a.check, "at": time.strftime("%Y-%m-%d %H:%M:%S"), "book": book, "zip": os.path.abspath(a.zip)}
    chk = verify_zip(a.zip)
    rep["sha256"] = chk["sha256"]
    rep["manifest"] = {"ok": chk["ok"], "files": chk["manifest_files"], "problems": chk["problems"], "extra": chk["extra"]}
    seed, quality = chk["seed"], chk["quality"]
    status = str(seed.get("status") or quality.get("status") or "FAILED").upper()
    allowed = quality.get("allowedAssets") or seed.get("layers", {}).get("allowedAssets") or {}
    rep["seedStatus"] = status
    rep["allowedAssets"] = allowed
    rep["qualityReasons"] = quality.get("reasons")
    rep["layers"] = {k: v for k, v in (seed.get("layers") or {}).items() if isinstance(v, dict) and v.get("files")}
    if not chk["ok"]:
        rep["result"] = "REJECTED_MANIFEST"
        _emit(rep, a, book)
        return 2

    tasks_raw = json.loads(zipfile.ZipFile(a.zip).read("tasks/chapter-tasks.json")) if "tasks/chapter-tasks.json" in zipfile.ZipFile(a.zip).namelist() else {"tasks": []}
    degraded_ch = set(str(x) for x in (allowed.get("degradedChapters") or []))
    blocks, ready = [], []
    for t in tasks_raw.get("tasks") or []:
        ch = int(t.get("chapter") or 0)
        if str(t.get("status")) == "degraded" or str(ch) in degraded_ch or t.get("reviewRequired"):
            blocks.append(ch)
        else:
            ready.append(ch)
    rep["seedTasks"] = [int(t.get("chapter") or 0) for t in tasks_raw.get("tasks") or []]
    rep["blockedDegradedChapters"] = sorted(blocks)
    rep["readyChapters"] = sorted(ready)

    if status == "FAILED":
        rep["result"] = "FAILED_REFERENCE_ONLY"
        rep["note"] = "种子状态 FAILED：只允许保留全书分析作参考，不建章节任务、不挂创作资产。"
        if not a.check and os.path.isdir(book):
            os.makedirs(os.path.join(book, "参考", "笔阵种子"), exist_ok=True)
            z = zipfile.ZipFile(a.zip)
            for n in ("book/analysis.json", "book/analysis.md"):
                if n in z.namelist():
                    write_file(os.path.join(book, "参考", "笔阵种子", n.replace("/", "_")), z.read(n).decode("utf-8"))
        _emit(rep, a, book)
        return 0

    if a.check:
        rep["result"] = "CHECK_OK"
        _emit(rep, a, book)
        return 0

    if not os.path.isdir(book):
        rep["result"] = "BOOK_DIR_MISSING"
        _emit(rep, a, book)
        return 3

    # 1) 原作参考隔离区
    ref = os.path.join(book, "参考", "笔阵种子")
    os.makedirs(ref, exist_ok=True)
    with zipfile.ZipFile(a.zip) as z:
        for n in z.namelist():
            if n.endswith("/"):
                continue
            dst = os.path.join(ref, n.replace("/", "__"))
            if os.path.exists(dst):
                continue
            with open(dst, "wb") as f:
                f.write(z.read(n))
    write_file(os.path.join(ref, "README-隔离说明.md"),
               "# 笔阵创作种子 · 原作参考（只读隔离）\n\n本目录保存笔阵拆书台 Species 种子包的全部原始 JSON/MD，仅作参考事实与结构对照。\n\n- 原作的人物名、地名、具体事件、关系与独特表达**不得**直接写进原创项目正文或设定。\n- 可迁移的只有写法：`methods/` 的机制、适用条件与限制；本项目改用原创人物与事件。\n- 本项目自己的书卡、人物、大纲在 `设定/`、`大纲/`、`story/`。\n")

    # 2) 原创项目书卡与设定
    upsert_book_yml(book, {"title": ORIGINAL["title"], "form": "long", "platform": "qidian",
                           "genre": "都市·现实悬疑", "audience": "男频", "chapter_words": "2800",
                           "anti_ai": "light", "writing_plan": "冷静写实"})
    write_file(os.path.join(book, "story", "brief.md"),
               "# %s 简介\n\n%s\n\n（原创试作项目：结构参考笔阵种子；人物与事件为原创，不复刻原作。）\n" % (ORIGINAL["title"], ORIGINAL["premise"]))
    write_file(os.path.join(book, "设定", "文风.md"), STYLE_CARD)
    write_file(os.path.join(book, "设定", "文风卡-冷静写实.md"), STYLE_CARD)
    cast_md = ["# 人物（原创）", ""]
    for name, desc in ORIGINAL["cast"]:
        cast_md.append("- **%s**：%s" % (name, desc))
    write_file(os.path.join(book, "设定", "人物.md"), "\n".join(cast_md) + "\n")
    for name, role in ORIGINAL["roles"].items():
        write_file(os.path.join(book, "story", "roles", name + ".md"), "```yaml\nname: %s\nrole: %s\n```\n" % (name, role))
    ol = ["# 大纲（原创）", "", ORIGINAL["premise"], ""]
    for t in ORIGINAL["tasks"]:
        ol.append("- **第 %d 章 · %s**：%s" % (t["chapter"], t["title"], t["bare"]))
    write_file(os.path.join(book, "大纲", "大纲.md"), "\n".join(ol) + "\n")

    # 3) 可迁移方法 → 已有 style-assets/methods（增量，不覆盖）
    store = style_assets_root()
    methods = json.loads(zipfile.ZipFile(a.zip).read("methods/method-assets.json"))
    usable = [m for m in methods if isinstance(m, dict) and m.get("assetId") and allowed_method(m, allowed, status)]
    rep["methodsTotal"] = len(methods)
    rep["methodsUsable"] = len(usable)
    assets = []
    for m in usable:
        aid = m["assetId"]
        dst = os.path.join(store, "methods", aid + ".json")
        if not os.path.exists(dst):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            doc = dict(m); doc["status"] = m.get("status") or "verified"; doc["source"] = "bizhen-run27-seed-v2"
            open(dst, "w", encoding="utf-8", newline="\n").write(json.dumps(doc, ensure_ascii=False, indent=2))
        assets.append({"kind": "method", "assetId": aid, "status": "active", "trust": "verified"})
    if assets:
        write_file(os.path.join(book, "story", "creation_assets.json"),
                   json.dumps({"schemaVersion": 1, "assets": assets}, ensure_ascii=False, indent=2) + "\n")

    # 4) 章节任务 + 事件链卡 + 复用 writerx-book-flow 生成 brief/focus/state
    build_cards(book)
    task_out, flow_out = [], {}
    for t in ORIGINAL["tasks"]:
        ch = t["chapter"]
        if ch in blocks:
            task_out.append({"chapter": ch, "title": t["title"], "status": "blocked_degraded", "reviewRequired": True})
            continue
        if ch not in ready:
            continue
        task_out.append({"chapter": ch, "title": t["title"], "status": "ready", "sourceRef": "chapters/beats.json#chapters[%d]" % (ch - 1),
                         "wordBudget": 2800, "goal": t["goal"], "conflict": t["conflict"], "hook": t["hook"]})
        flow_out[str(ch)] = run_flow(book, ch)
    write_file(os.path.join(book, "story", "chapter_tasks.json"),
               json.dumps({"schemaVersion": 1, "seedStatus": status, "tasks": task_out,
                           "originality": "原创项目任务；原作事实只在 参考/笔阵种子/", "generatedAt": rep["at"]},
                          ensure_ascii=False, indent=2) + "\n")
    rep["tasks"] = task_out
    rep["flow"] = flow_out
    rep["result"] = "IMPORTED" if status == "COMPLETE" else "IMPORTED_PARTIAL"
    _emit(rep, a, book)
    return 0


def _emit(rep, a, book):
    text = json.dumps(rep, ensure_ascii=False, indent=2)
    if a.report:
        os.makedirs(os.path.dirname(os.path.abspath(a.report)), exist_ok=True)
        open(a.report, "w", encoding="utf-8", newline="\n").write(text + "\n")
    else:
        print(text)


if __name__ == "__main__":
    sys.exit(main())
