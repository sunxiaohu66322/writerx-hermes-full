#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""wxmem.py — WriterX 小号记忆系统（改编自 DSH brain.py 检索范式）。

给 WhiteX（DSH 套壳的写作软件）一套自己的记忆来源：新开对话也能查回
「这本 / 那本 / 全局 / 之前哪次对话」说过什么，每条命中带出处可下钻。

设计约束：
- 纯标准库（os/json/re/argparse/sqlite3/datetime/pathlib），无第三方依赖。
- 物理隔离：所有路径必须落在 config.json 的 confine.allowRoots 内，越界即拒。
  绝不读 I:/.hermes、I:/DSHHome、G:/...obsidian、101 记忆管家 —— 那些是 DSH 的记忆。
- 只读优先：search/read/books/topics/status 全只读；唯一写入是 note（只写记忆库内）。
- 按书分区：书身份来自 <书>\.hermes\project.json 的 id，不靠目录名猜。
- 对话胶囊：只读接入 WhiteX 自己的 graph-memory.db（gm_turn_memories 等），不写回。
- 中文友好：多词 OR + 按命中种类数排序（brain.py 的「多词全中」缺陷在此不重演）。

用法：
    python wxmem.py status
    python wxmem.py books
    python wxmem.py search 文风 白底图 --limit 8
    python wxmem.py search 人物 --book 诸天 --scope book
    python wxmem.py search 偏好 --scope all --with-chats
    python wxmem.py read "记忆/02-书卡/诸天1.0/书卡.md" --lines 60
    python wxmem.py note --book 诸天 --title "口味反馈" --text "第3章太慢，环境减半"
    python wxmem.py topics --limit 20
"""
from __future__ import annotations
import argparse, json, os, re, sqlite3, sys
from datetime import datetime
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
# config 真源硬钉在 WTX 自己的 skill 目录。skill 装载器有时会把脚本复制到
# 别的 profile 下运行，那样 __file__ 会指错 —— 以本份（F 盘 WTX）为准，回退才用 SKILL_DIR。
_WTX_CONFIG = Path(r"F:\Users\Administrator\AppData\Roaming\WriterX Hermes\dsh-home\skills\wx-memory\config.json")
CONFIG_PATH = _WTX_CONFIG if _WTX_CONFIG.exists() else (SKILL_DIR / "config.json")
TEXT_SUFFIXES = {".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".canvas"}
STATUS_WEIGHT = {"active": 12.0, "confirmed": 8.0, "draft": -6.0, "": 0.0}
# 分区权重：书卡/提炼词条比原始设定更该排前；正文/备份不进检索
SCOPE_WEIGHT = {"wiki": 6.0, "index": 5.0, "global": 3.0, "book": 0.0}


def load_config() -> dict:
    if not CONFIG_PATH.exists():
        die(f"配置缺失: {CONFIG_PATH}")
    with CONFIG_PATH.open("r", encoding="utf-8") as h:
        return json.load(h)


def die(msg: str, code: int = 2):
    print(f"ERROR: {msg}", file=sys.stderr)
    raise SystemExit(code)


def norm(raw: str) -> Path:
    t = str(raw).replace("\\", "/")
    m = re.match(r"^([A-Za-z]):/(.*)$", t)
    if m and os.name == "nt":
        return Path(f"{m.group(1)}:\\" + m.group(2).replace("/", "\\"))
    return Path(t)


def read_text(p: Path) -> str:
    data = p.read_bytes()
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def confine(cfg: dict, p: Path) -> bool:
    """硬闸门：解析后的绝对路径必须落在 allowRoots 之一内。"""
    roots = [norm(r).resolve() for r in cfg["confine"]["allowRoots"]]
    try:
        rp = p.resolve()
    except OSError:
        return False
    return any(rp == r or r in rp.parents for r in roots)


def frontmatter(text: str) -> dict:
    out = {}
    if text.startswith("---"):
        head = text.split("---", 2)
        if len(head) >= 3:
            for line in head[1].splitlines():
                m = re.match(r"^\s*([A-Za-z_][\w-]*)\s*:\s*(.+?)\s*$", line)
                if m:
                    out[m.group(1).lower()] = m.group(2).strip().strip('"').strip("'")
    return out


def short(p: Path, cfg: dict) -> str:
    root = norm(cfg["writerxRoot"])
    try:
        return str(p.relative_to(root)).replace("\\", "/")
    except ValueError:
        return str(p)


# ---------------------------------------------------------------------------
# LibraryMap：书身份真源
# ---------------------------------------------------------------------------

def library_map(cfg: dict) -> list[dict]:
    root = norm(cfg["sources"]["books"]["root"])
    idfile = cfg["sources"]["books"]["idFile"]
    out = []
    if not root.exists():
        return out
    for d in sorted(root.iterdir(), key=lambda x: x.name):
        if not d.is_dir() or d.name.startswith("."):
            continue
        pj = d / idfile
        bid = ""
        if pj.exists():
            try:
                bid = json.loads(read_text(pj)).get("id", "")
            except Exception:
                bid = ""
        # 目录名去掉尾部 uuid 得到显示名
        name = re.sub(r"-[0-9a-f]{8}-[0-9a-f-]{27,}$", "", d.name, flags=re.I).strip() or d.name
        out.append({"name": name, "dir": str(d), "id": bid, "folder": d.name})
    return out


def match_book(cfg: dict, key: str | None) -> list[dict]:
    books = library_map(cfg)
    if not key:
        return books
    k = key.strip().lower()
    hit = [b for b in books if k in b["name"].lower() or k in b["folder"].lower()
           or (b["id"] and k in b["id"].lower())]
    return hit


# ---------------------------------------------------------------------------
# 文件收集（按 scope）
# ---------------------------------------------------------------------------

def collect(cfg: dict, scope: str, book_key: str | None) -> list[dict]:
    """返回 [{path, scope, book}]。越界/超大/跳过目录一律不收。"""
    items: list[dict] = []
    maxb = cfg["defaults"]["maxFileBytes"]
    cap = cfg["defaults"]["maxScanFiles"]
    skip = set(cfg["sources"]["books"].get("skipDirs", []))

    def add_file(p: Path, sc: str, book: str, globs):
        if len(items) >= cap:
            return
        if p.suffix.lower() not in TEXT_SUFFIXES:
            return
        if not confine(cfg, p):
            return
        try:
            if p.stat().st_size > maxb:
                return
        except OSError:
            return
        items.append({"path": p, "scope": sc, "book": book})

    def walk(base: Path, sc: str, book: str, globs, use_skip: bool):
        if not base.exists():
            return
        if base.is_file():
            add_file(base, sc, book, globs)
            return
        for root, dirs, files in os.walk(base):
            rootp = Path(root)
            if use_skip:
                dirs[:] = [d for d in dirs if d not in skip and not d.startswith(".")]
            else:
                dirs[:] = [d for d in dirs if not d.startswith(".")]
            for fn in files:
                add_file(rootp / fn, sc, book, globs)

    want = scope if scope != "all" else "all"
    if want in ("global", "all"):
        for p in cfg["sources"]["global"]["paths"]:
            walk(norm(p), "global", "（全局）", cfg["sources"]["global"]["globs"], False)
    if want in ("index", "all"):
        walk(norm(cfg["sources"]["index"]["path"]), "index", "（索引）", ["**/*.md"], False)
        # note 写下的偏好/定论也要能被 search 查回（按 index 同源收）
        notes = norm(cfg["writerxRoot"]) / "记忆" / "03-对话胶囊"
        walk(notes, "index", "（偏好记录）", ["**/*.md"], False)
    if want in ("wiki", "all"):
        for p in cfg["sources"]["wiki"]["paths"]:
            walk(norm(p), "wiki", "（Wiki/书卡）", cfg["sources"]["wiki"]["globs"], False)
    if want in ("book", "all"):
        bsrc = cfg["sources"]["books"]
        books = match_book(cfg, book_key)
        for b in books:
            walk(Path(b["dir"]), "book", b["name"], bsrc["globs"], True)
    return items


# ---------------------------------------------------------------------------
# 检索：多词 OR + 按命中种类排序
# ---------------------------------------------------------------------------

def tokenize(q: str) -> list[str]:
    # 空格/逗号/顿号分词；过滤停用单字；保留 ≥2 字词与有意义的单字
    raw = re.split(r"[\s,，、;；]+", q.strip())
    toks = []
    for t in raw:
        t = t.strip().strip('"').strip("'")
        if len(t) >= 2:
            toks.append(t)
        elif len(t) == 1 and "\u4e00" <= t <= "\u9fff":
            toks.append(t)
    return list(dict.fromkeys(toks))


def score_text(text: str, toks: list[str]) -> tuple[float, list[str]]:
    low = text.lower()
    hits = [t for t in toks if t.lower() in low]
    if not hits:
        return 0.0, []
    # 命中种类数为主，总出现次数为辅（封顶防长文刷分）
    total = sum(low.count(t.lower()) for t in hits)
    return len(hits) * 10.0 + min(total, 20) * 0.3, hits


def search_files(cfg: dict, scope: str, book_key: str | None, q: str, limit: int) -> list[dict]:
    toks = tokenize(q)
    if not toks:
        die("检索词为空")
    results = []
    snip = cfg["defaults"]["snippetChars"]
    for it in collect(cfg, scope, book_key):
        p = it["path"]
        try:
            text = read_text(p)
        except OSError:
            continue
        fm = frontmatter(text)
        s, hits = score_text(text, toks)
        if s <= 0:
            continue
        s += STATUS_WEIGHT.get(fm.get("status", "").lower(), 0.0)
        s += SCOPE_WEIGHT.get(it["scope"], 0.0)
        # 取第一条命中行做片段 + 行号
        line_no, snippet = 1, ""
        for i, line in enumerate(text.splitlines(), 1):
            if any(t.lower() in line.lower() for t in hits):
                line_no = i
                snippet = line.strip()[:snip]
                break
        results.append({
            "score": round(s, 1), "scope": it["scope"], "book": it["book"],
            "path": str(p), "rel": short(p, cfg), "line": line_no,
            "hits": ",".join(hits), "snippet": snippet,
            "status": fm.get("status", ""),
        })
    results.sort(key=lambda r: (-r["score"], r["rel"]))
    return results[:limit]


# ---------------------------------------------------------------------------
# 对话胶囊（graph-memory 自有库，只读）
# ---------------------------------------------------------------------------

def search_chats(cfg: dict, q: str, limit: int) -> list[dict]:
    db = norm(cfg["sources"]["capsules"]["db"])
    if not db.exists() or not confine(cfg, db):
        return []
    toks = tokenize(q)
    if not toks:
        return []
    out = []
    try:
        con = sqlite3.connect("file:" + str(db).replace("\\", "/") + "?mode=ro", uri=True, timeout=3)
        # 胶囊摘要
        for r in con.execute("select id,session_id,summary,outcome,created_at from gm_turn_memories"):
            s, hits = score_text(str(r[2]), toks)
            if s > 0:
                out.append({"score": round(s, 1), "kind": "capsule", "id": r[0],
                            "session": r[1], "outcome": r[3], "text": str(r[2])[:200],
                            "at": r[4], "hits": ",".join(hits)})
        # 三元组（导航）
        for r in con.execute("select subject_id,predicate,object_id,memory_id from gm_navigation_triples"):
            blob = " ".join(str(x) for x in r[:3])
            s, hits = score_text(blob, toks)
            if s > 0:
                out.append({"score": round(s * 0.8, 1), "kind": "triple", "text": blob[:200],
                            "hits": ",".join(hits), "memory_id": r[3]})
        con.close()
    except Exception as e:
        return [{"kind": "error", "text": f"对话库只读失败：{e}"}]
    out.sort(key=lambda x: -x["score"])
    return out[:limit]


# ---------------------------------------------------------------------------
# 命令
# ---------------------------------------------------------------------------

def cmd_status(cfg, a):
    print("=== wx-memory 状态 ===")
    print(f"配置: {CONFIG_PATH}")
    for name, s in cfg["sources"].items():
        if name == "capsules":
            db = norm(s["db"])
            ok = db.exists() and confine(cfg, db)
            print(f"  [capsules] {'OK' if ok else 'MISSING/越界'}  {db}")
        elif name == "books":
            bs = library_map(cfg)
            print(f"  [books] {len(bs)} 本: " + ", ".join(f'{b["name"]}({b["id"][:8]})' for b in bs))
        else:
            paths = s.get("paths") or ([s["path"]] if s.get("path") else [])
            for p in paths:
                np = norm(p)
                print(f"  [{name}] {'OK' if np.exists() and confine(cfg, np) else 'MISSING/越界'}  {np}")
    print("隔离闸门 allowRoots:")
    for r in cfg["confine"]["allowRoots"]:
        print("  - " + r)


def cmd_books(cfg, a):
    bs = library_map(cfg)
    print(f"共 {len(bs)} 本：")
    for b in bs:
        print(f'  · {b["name"]}  id={b["id"]}  dir={b["folder"]}')


def print_hits(hits, cfg):
    if not hits:
        print("（搜过，零命中。可减词、换 --scope，或加 --with-chats 查对话胶囊）")
        return
    for i, r in enumerate(hits, 1):
        tag = f'[{r["scope"]}]'
        bk = f'·{r["book"]}' if r["book"] and not r["book"].startswith("（") else ""
        print(f'{i}. {tag}{bk} score={r["score"]} 命中={r["hits"]}')
        print(f'   {r["rel"]} :{r["line"]}')
        if r.get("snippet"):
            print(f'   > {r["snippet"]}')


def cmd_search(cfg, a):
    query = " ".join(a.query) if isinstance(a.query, (list, tuple)) else str(a.query)
    hits = search_files(cfg, a.scope, a.book, query, a.limit)
    print(f'检索「{query}」 scope={a.scope} book={a.book or "全部"} 文件命中 {len(hits)} 条：')
    print_hits(hits, cfg)
    if a.with_chats:
        ch = search_chats(cfg, query, a.limit)
        print(f"\n对话胶囊/图谱命中 {len(ch)} 条（只读 WhiteX 自有库）：")
        for i, c in enumerate(ch, 1):
            print(f'  {i}. [{c.get("kind")}] score={c.get("score","-")} {c.get("text","")}')


def cmd_read(cfg, a):
    # 只接受记忆根/作品根内的相对名，或 confine 内的绝对路径
    key = a.name
    cands = [norm(key)]
    if not Path(key).is_absolute():
        cands = [norm(cfg["writerxRoot"]) / key,
                 norm(cfg["writerxRoot"]) / "记忆" / key]
    target = next((p for p in cands if p.exists() and confine(cfg, p)), None)
    if not target:
        die(f"读不到（不存在或越出隔离根）：{key}")
    lines = read_text(target).splitlines()
    start = max(1, a.line)
    for i in range(start - 1, min(len(lines), start - 1 + a.lines), 1):
        print(f"{i+1:5}: {lines[i]}")


def cmd_note(cfg, a):
    """写入一条记忆到 03-对话胶囊（按书分文件）。轻量闸门：必须有内容。"""
    if not a.text.strip():
        die("note 内容为空")
    root = norm(cfg["writerxRoot"]) / "记忆" / "03-对话胶囊"
    if not confine(cfg, root):
        die("写入目标越界")
    root.mkdir(parents=True, exist_ok=True)
    book = a.book or "全局"
    safe = re.sub(r"[^\w\u4e00-\u9fff.-]", "_", book)[:40]
    fp = root / f"{safe}.md"
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    title = a.title.strip() or "随手记"
    block = (f"\n## {now} · {title}\n\n"
             f"- 触发: 作者记录（{book}）\n"
             f"- 行动: {a.text.strip()}\n")
    if not fp.exists():
        fp.write_text(f"# 对话/偏好记忆 · {book}\n\n> wxmem.py note 写入；每条带时间，只读检索可查回。\n",
                      encoding="utf-8")
    with fp.open("a", encoding="utf-8") as h:
        h.write(block)
    print(f"OK 已写入: {short(fp, cfg)}  ({len(block)} 字符)")


def cmd_topics(cfg, a):
    root = norm(cfg["writerxRoot"]) / "记忆"
    rows = []
    if root.exists():
        for p in root.rglob("*.md"):
            if confine(cfg, p):
                rows.append((p.stat().st_mtime, short(p, cfg)))
    rows.sort(reverse=True)
    print(f"记忆库最近改动 {min(len(rows), a.limit)} 条：")
    for mt, rel in rows[:a.limit]:
        print(f"  {datetime.fromtimestamp(mt).strftime('%m-%d %H:%M')}  {rel}")


def main():
    ap = argparse.ArgumentParser(description="WriterX 小号记忆系统")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    sub.add_parser("books")
    s = sub.add_parser("search")
    s.add_argument("query", nargs="+")
    s.add_argument("--scope", choices=["all", "global", "book", "wiki", "index"], default="all")
    s.add_argument("--book", default=None, help="书名或 id 片段；不给=跨全部书")
    s.add_argument("--limit", type=int, default=10)
    s.add_argument("--with-chats", action="store_true", help="同时只读检索 graph-memory 对话胶囊")
    r = sub.add_parser("read")
    r.add_argument("name")
    r.add_argument("--line", type=int, default=1)
    r.add_argument("--lines", type=int, default=60)
    n = sub.add_parser("note")
    n.add_argument("--book", default=None)
    n.add_argument("--title", default="")
    n.add_argument("--text", required=True)
    t = sub.add_parser("topics")
    t.add_argument("--limit", type=int, default=20)
    a = ap.parse_args()
    cfg = load_config()
    {"status": cmd_status, "books": cmd_books, "search": cmd_search,
     "read": cmd_read, "note": cmd_note, "topics": cmd_topics}[a.cmd](cfg, a)


if __name__ == "__main__":
    main()
