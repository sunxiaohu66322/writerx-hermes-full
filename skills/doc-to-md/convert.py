#!/usr/bin/env python3
"""把一个非文本文件转成 Markdown / 纯文本，供 AI 低 token 读取。

用法:
    python convert.py <文件> [<文件> ...] [--out 输出目录] [--txt] [--ocr] [--force]

设计: 两条路
  ① 快路（默认, 秒级, 零模型）
     PDF  → PyMuPDF 抽文本层，按字号还原标题层级
     DOCX → python-docx（标题/列表/表格）
     PPTX → python-pptx（每页一节）
     XLSX → openpyxl（每表一节 markdown 表格）
     CSV/TXT/HTML/JSON/代码 → 直接规整
  ② 慢路（--ocr, 需要 mineru）
     PDF 是扫描件、没有文本层时用。没装 mineru 会明确报出来，不静默降级。

判据: 抽取出来的纯文本 < 50 字/页 → 判定为扫描件 → 提示改用 --ocr。
"""
from __future__ import annotations

import argparse
import csv
import html
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# ---------- 可读格式清单 ----------
PLAIN_EXT = {
    ".txt", ".text", ".log", ".md", ".markdown", ".json", ".yaml", ".yml",
    ".csv", ".tsv", ".ini", ".cfg", ".conf", ".xml", ".html", ".htm",
    ".py", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".java", ".c", ".h", ".cpp",
    ".cs", ".go", ".rs", ".rb", ".php", ".sh", ".bat", ".cmd", ".ps1", ".sql",
    ".css", ".scss", ".vue", ".lua", ".r", ".m",
}
DOC_EXT = {".pdf", ".docx", ".pptx", ".xlsx"}
IMG_EXT = {".png", ".jpg", ".jpeg", ".bmp", ".tiff", ".tif", ".webp"}


def log(tag: str, msg: str) -> None:
    print(f"[{tag}] {msg}", flush=True)


# ---------------- PDF ----------------
def pdf_to_md(path: Path) -> tuple[str, dict]:
    """PyMuPDF 抽文本 + 按字号推标题层级。返回 (markdown, 统计)。"""
    try:
        import pymupdf as fitz  # PyMuPDF ≥1.24 的新名字，无弃用警告
    except ImportError:
        import fitz
    try:  # 压低 MuPDF 的 C 层告警：坏内容流会刷几百行，把有用输出冲掉
        fitz.TOOLS.mupdf_display_errors(False)
        fitz.TOOLS.mupdf_display_warnings(False)
    except Exception:
        pass

    doc = fitz.open(path)
    parts: list[str] = []
    chars = 0
    pages = doc.page_count

    # 第一遍: 收集全文字号分布，用来定标题阈值
    sizes: dict[float, int] = {}
    for page in doc:
        d = page.get_text("dict")
        for block in d.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    txt = span.get("text", "").strip()
                    if len(txt) < 2:
                        continue
                    sz = round(float(span.get("size", 0)), 1)
                    sizes[sz] = sizes.get(sz, 0) + len(txt)

    if not sizes:
        doc.close()
        return "", {"pages": pages, "chars": 0, "scanned": True}

    # 正文字号 = 出现字数最多的字号
    body_size = max(sizes.items(), key=lambda kv: kv[1])[0]
    h_sizes = sorted([s for s in sizes if s > body_size + 0.4], reverse=True)
    # 最多认 3 级标题
    h_sizes = h_sizes[:3]

    def level_of(sz: float) -> int:
        for i, s in enumerate(h_sizes):
            if abs(sz - s) < 0.4:
                return i + 1
        return 0

    for pno, page in enumerate(doc, 1):
        d = page.get_text("dict")
        buf: list[str] = []  # 当前段落的 span 文本
        cur_level = 0

        def flush() -> None:
            nonlocal buf
            if not buf:
                return
            text = "".join(buf).strip()
            buf = []
            if not text:
                return
            if cur_level:
                parts.append("#" * cur_level + " " + text)
            else:
                parts.append(text)

        for block in d.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                line_text = ""
                line_level = 0
                max_size = 0.0
                bold = False
                for span in line.get("spans", []):
                    line_text += span.get("text", "")
                    max_size = max(max_size, float(span.get("size", 0)))
                    if "bold" in (span.get("font", "") or "").lower() or \
                       (span.get("flags", 0) & 2 ** 4):
                        bold = True
                t = line_text.strip()
                if not t:
                    continue
                lv = level_of(max_size)
                # 只有粗体或大字号且短的行才算标题，避免把正文句误判
                if lv and len(t) <= 40:
                    flush()
                    parts.append("#" * lv + " " + t)
                elif lv and bold and len(t) <= 60:
                    flush()
                    parts.append("#" * lv + " " + t)
                else:
                    if cur_level:
                        flush()
                        cur_level = 0
                    buf.append(t)
                chars += len(t)
            # 块结束 = 换段
            if buf:
                flush()

        if pno < pages:
            parts.append(f"\n<!-- page {pno + 1} -->\n")

        _ = cur_level
    doc.close()

    md = "\n\n".join(x for x in parts if x.strip())
    md = re.sub(r"\n{3,}", "\n\n", md)
    stats = {
        "pages": pages,
        "chars": chars,
        "per_page": round(chars / pages, 1) if pages else 0,
        "scanned": chars < 50 * max(pages, 1),
    }
    return md, stats


# ---------------- DOCX ----------------
def docx_to_md(path: Path) -> tuple[str, dict]:
    import docx as _docx  # python-docx

    d = _docx.Document(str(path))
    parts: list[str] = []
    chars = 0
    for p in d.paragraphs:
        t = p.text.strip()
        if not t:
            continue
        chars += len(t)
        style = (p.style.name or "").lower()
        m = re.match(r"heading (\d+)", style)
        if m:
            lv = min(int(m.group(1)), 6)
            parts.append("#" * lv + " " + t)
        elif "list" in style:
            parts.append("- " + t)
        else:
            parts.append(t)
    for ti, table in enumerate(d.tables, 1):
        parts.append(f"\n### 表 {ti}\n")
        rows = [[c.text.strip().replace("\n", " ") for c in r.cells] for r in table.rows]
        if rows:
            parts.append("| " + " | ".join(rows[0]) + " |")
            parts.append("|" + "---|" * len(rows[0]))
            for r in rows[1:]:
                parts.append("| " + " | ".join(r) + " |")
    md = "\n\n".join(parts)
    md = re.sub(r"\n{3,}", "\n\n", md)
    return md, {"chars": chars}


# ---------------- PPTX ----------------
def pptx_to_md(path: Path) -> tuple[str, dict]:
    from pptx import Presentation

    prs = Presentation(str(path))
    parts: list[str] = []
    chars = 0
    for i, slide in enumerate(prs.slides, 1):
        parts.append(f"## 第 {i} 页\n")
        for shape in slide.shapes:
            if shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    t = "".join(r.text for r in para.runs).strip()
                    if t:
                        chars += len(t)
                        parts.append("- " + t if para.level else t)
            if getattr(shape, "has_table", False):
                rows = [[c.text.strip() for c in r.cells] for r in shape.table.rows]
                if rows:
                    parts.append("| " + " | ".join(rows[0]) + " |")
                    parts.append("|" + "---|" * len(rows[0]))
                    for r in rows[1:]:
                        parts.append("| " + " | ".join(r) + " |")
    md = "\n\n".join(parts)
    md = re.sub(r"\n{3,}", "\n\n", md)
    return md, {"chars": chars, "slides": len(prs.slides)}


# ---------------- XLSX ----------------
def xlsx_to_md(path: Path) -> tuple[str, dict]:
    import openpyxl

    wb = openpyxl.load_workbook(str(path), data_only=True)
    parts: list[str] = []
    chars = 0
    for ws in wb.worksheets:
        parts.append(f"## 工作表: {ws.title}\n")
        rows = []
        for row in ws.iter_rows(values_only=True):
            vals = ["" if v is None else str(v).replace("\n", " ").strip() for v in row]
            if any(vals):
                rows.append(vals)
        if not rows:
            parts.append("(空)")
            continue
        width = max(len(r) for r in rows)
        rows = [r + [""] * (width - len(r)) for r in rows]
        parts.append("| " + " | ".join(rows[0]) + " |")
        parts.append("|" + "---|" * width)
        for r in rows[1:]:
            parts.append("| " + " | ".join(r) + " |")
            chars += sum(len(x) for x in r)
    md = "\n\n".join(parts)
    return md, {"chars": chars, "sheets": len(wb.worksheets)}


# ---------------- 纯文本类 ----------------
def plain_to_md(path: Path) -> tuple[str, dict]:
    raw = path.read_bytes()
    text = None
    for enc in ("utf-8-sig", "utf-8", "gb18030", "utf-16", "latin-1"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    assert text is not None
    ext = path.suffix.lower()
    if ext in (".html", ".htm"):
        text = re.sub(r"(?is)<(script|style).*?</\1>", "", text)
        text = re.sub(r"(?i)<br\s*/?>", "\n", text)
        text = re.sub(r"(?i)</(p|div|tr|h[1-6]|li)>", "\n", text)
        text = re.sub(r"(?s)<[^>]+>", "", text)
        text = html.unescape(text)
        text = re.sub(r"\n{3,}", "\n\n", text)
    if ext in (".json",):
        try:
            text = json.dumps(json.loads(text), ensure_ascii=False, indent=2)
        except Exception:
            pass
    if ext in (".csv", ".tsv"):
        delim = "\t" if ext == ".tsv" else ","
        rows = list(csv.reader(io.StringIO(text), delimiter=delim))
        if rows:
            w = max(len(r) for r in rows)
            rows = [r + [""] * (w - len(r)) for r in rows]
            out = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * w]
            out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
            text = "\n".join(out)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{4,}", "\n\n\n", text)
    return text.strip(), {"chars": len(text)}


# ---------------- 慢路: MinerU ----------------
def find_mineru() -> str | None:
    exe = shutil.which("mineru") or shutil.which("mineru.exe")
    if exe:
        return exe
    for cand in (
        Path(sys.executable).parent / "mineru.exe",
        Path(sys.executable).parent / "mineru",
    ):
        if cand.exists():
            return str(cand)
    try:
        import mineru  # noqa: F401
        return sys.executable + " -m mineru"
    except Exception:
        return None


def mineru_convert(path: Path, out_dir: Path) -> Path | None:
    exe = find_mineru()
    if not exe:
        log("ERROR", "没装 mineru（OCR 后端）。装法: python -m pip install -U 'mineru[core]'")
        log("ERROR", "或改用别的办法：扫描件先用微信/QQ 的『提取文字』，或截图给我（我能看图）")
        return None
    out_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.setdefault("MINERU_MODEL_SOURCE", "modelscope")
    cmd = exe.split() + ["-p", str(path), "-o", str(out_dir), "-b", "pipeline"]
    log("OCR", " ".join(cmd))
    t0 = time.monotonic()
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=3600)
    log("OCR", f"exit={proc.returncode} {time.monotonic() - t0:.1f}s")
    if proc.stdout:
        print(proc.stdout[-2000:], flush=True)
    if proc.stderr:
        print(proc.stderr[-2000:], file=sys.stderr, flush=True)
    if proc.returncode != 0:
        return None
    cands = list(out_dir.rglob("*.md"))
    if not cands:
        return None
    return max(cands, key=lambda p: p.stat().st_size)


# ---------------- 主流程 ----------------
def convert_one(src: Path, out_dir: Path | None, as_txt: bool, force: bool,
                ocr: bool) -> Path | None:
    ext = src.suffix.lower()
    if not src.exists():
        log("ERROR", f"找不到文件: {src}")
        return None

    # 输出路径
    if out_dir:
        dst_dir = out_dir
    else:
        dst_dir = src.parent / "_md"
    dst_dir.mkdir(parents=True, exist_ok=True)
    suffix = ".txt" if as_txt else ".md"
    # 带上原后缀，否则 样本.docx / 样本.xlsx / 样本.csv 会互相覆盖，只剩最后一个
    dst = dst_dir / (src.stem + src.suffix.lower() + suffix)

    if dst.exists() and not force and dst.stat().st_mtime > src.stat().st_mtime:
        log("SKIP", f"已是最新: {dst}")
        print(f"[RESULT] {dst}", flush=True)
        return dst

    t0 = time.monotonic()
    stats: dict = {}

    if ext in PLAIN_EXT:
        md, stats = plain_to_md(src)
        if ext in (".md", ".markdown") and as_txt:
            md = re.sub(r"^#{1,6}\s*", "", md, flags=re.M)
            md = re.sub(r"\*\*(.+?)\*\*", r"\1", md)
        if ext in (".md", ".markdown"):
            dst = dst_dir / src.name  # 已是 md，只搬不改名
    elif ext == ".pdf":
        md, stats = pdf_to_md(src)
        if stats.get("scanned") and not ocr:
            log("WARN", f"PDF 疑似扫描件（每页仅 {stats.get('per_page')} 字）。"
                        f"如果是图片型 PDF，请加 --ocr 重跑")
        elif stats.get("scanned") and ocr:
            log("OCR", "判定为扫描件，转 MinerU")
            got = mineru_convert(src, dst_dir)
            if got:
                log("OK", f"OCR 完成: {got}")
                print(f"[RESULT] {got}", flush=True)
                return got
            log("ERROR", "OCR 没出结果，保留空文本层结果")
    elif ext == ".docx":
        md, stats = docx_to_md(src)
    elif ext == ".pptx":
        md, stats = pptx_to_md(src)
    elif ext == ".xlsx":
        md, stats = xlsx_to_md(src)
    elif ext in IMG_EXT:
        log("ERROR", f"图片不转文本 —— 直接给我路径就行，我能看图（{src.name}）")
        log("ERROR", "要 OCR 成文字的话: python convert.py --ocr " + str(src))
        if not ocr:
            return None
        got = mineru_convert(src, dst_dir)
        if got:
            print(f"[RESULT] {got}", flush=True)
            return got
        return None
    else:
        log("ERROR", f"不支持的后缀: {ext}")
        return None

    if not md.strip():
        log("WARN", "抽出来是空的")

    dst.write_text(md, encoding="utf-8")
    dt = time.monotonic() - t0
    log("OK", f"{dt:.2f}s · {len(md)} 字 · {stats} · 原文件 {src.stat().st_size / 1024:.0f} KB")
    print(f"[RESULT] {dst}", flush=True)
    return dst


def main() -> int:
    ap = argparse.ArgumentParser(description="文档 → Markdown/文本（喂 AI 用）")
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--out", default=None, help="输出目录（默认 <原目录>/_md/）")
    ap.add_argument("--txt", action="store_true", help="输出 .txt 而不是 .md")
    ap.add_argument("--ocr", action="store_true", help="扫描件走 MinerU（慢）")
    ap.add_argument("--force", action="store_true", help="已存在也重转")
    a = ap.parse_args()

    out_dir = Path(a.out).resolve() if a.out else None
    ok = 0
    for s in a.inputs:
        p = Path(s)
        if p.is_dir():
            files = [x for x in sorted(p.rglob("*"))
                     if x.is_file() and x.suffix.lower() in (PLAIN_EXT | DOC_EXT | IMG_EXT)]
            log("DIR", f"{p} 里 {len(files)} 个可转文件")
        else:
            files = [p]
        for f in files:
            if convert_one(f, out_dir, a.txt, a.force, a.ocr):
                ok += 1
    log("DONE", f"{ok} 个文件转完")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
