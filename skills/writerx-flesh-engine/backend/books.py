# -*- coding: utf-8 -*-
"""books.py —— 编码探测 + TXT 拆章（对齐前端 TxtSplitConfig 的规则字段）。

规则对象字段（从 Wizard-*.js 的 TxtSplitConfig 里逐字读出）：
  mode:              "simple" | "advanced"
  useLinePrefix:     bool     行首标识
  linePrefix:        "第" | "卷" | "[第卷]"
  numberFormat:      "mixed" | "arabic" | "chinese"
  chapterSuffix:     "章回卷节集部"  可选后缀字符集
  additionalPattern: 正则（默认 序言|楔子|番外…）
  customPattern:     正则
预览返回（preview_txt_chapters → data.chapters）：
  { index, title, lineNumber, wordCount }
"""
import os, re

# 前端传来的 rules 里带 BOM 风险：这里只认 ASCII 键名，取值时兼容 snake/camel
_NUM_CLS = {
    'mixed': r'[0-9零〇一二两三四五六七八九十百千万]+',
    'arabic': r'[0-9]+',
    'chinese': r'[零〇一二两三四五六七八九十百千万]+',
}

_CANDIDATES = ['utf-8-sig', 'utf-8', 'gb18030', 'gbk', 'big5', 'utf-16']


def sniff_bytes(raw):
    """按 BOM → 高字节合理性 → 容错解码 的顺序判编码。返回 (text, enc)。"""
    if raw[:3] == b'\xef\xbb\xbf':
        return raw.decode('utf-8-sig', 'replace'), 'utf-8-sig'
    if raw[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return raw.decode('utf-16', 'replace'), 'utf-16'
    # 先试 UTF-8（严格），成功即定
    try:
        return raw.decode('utf-8'), 'utf-8'
    except UnicodeDecodeError:
        pass
    # 中文 Windows 的旧文本：GBK 家族命中率高
    for enc in ('gb18030', 'gbk', 'big5'):
        try:
            t = raw.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
        # 用 CJK 占比做质量判断，避免把 UTF-8 误判成 GBK 乱码
        cjk = len(re.findall(r'[\u4e00-\u9fff]', t))
        bad = len(re.findall(r'[毛氳鎲鈺鎷楼]', t))  # GBK 误解 UTF-8 时的典型碎片
        if cjk and cjk >= bad * 3:
            return t, enc
    return raw.decode('gb18030', 'replace'), 'gb18030'


def read_text(path):
    with open(path, 'rb') as f:
        raw = f.read()
    text, enc = sniff_bytes(raw)
    return text, enc, len(raw)


def count_words(s):
    """按原版口径：CJK 逐字 + 连续西文/数字算一词，标点与空白不计。"""
    if not s:
        return 0
    cjk = len(re.findall(r'[\u4e00-\u9fff\u3400-\u4dbf]', s))
    latin = len(re.findall(r'[A-Za-z0-9]+', s))
    return cjk + latin


def build_patterns(rules):
    """把前端规则对象编译成一组正则。"""
    rules = rules or {}
    mode = (rules.get('mode') or 'simple').lower()
    use_prefix = rules.get('useLinePrefix')
    if use_prefix is None:
        use_prefix = rules.get('use_line_prefix')
    prefix = rules.get('linePrefix') or rules.get('line_prefix') or '第'
    nf = (rules.get('numberFormat') or rules.get('number_format') or 'mixed').lower()
    suffix = rules.get('chapterSuffix') or rules.get('chapter_suffix') or '章回卷节集部'
    add = rules.get('additionalPattern') or rules.get('additional_pattern')
    custom = rules.get('customPattern') or rules.get('custom_pattern')

    out = []
    numcls = _NUM_CLS.get(nf, _NUM_CLS['mixed'])
    if use_prefix is not False and mode == 'simple':
        pfx = prefix if prefix and prefix != '[第卷]' else '第卷'
        if prefix == '[第卷]':
            head = r'(?:第|卷)'
        elif pfx == '第卷':
            head = r'[第卷]'
        else:
            head = re.escape(pfx)
        suf = '[%s]' % re.escape(suffix) if suffix else r'[章回卷节集部篇章节]'
        out.append(re.compile(r'^\s*%s\s*%s\s*%s' % (head, numcls, suf)))
    for extra in (custom, add):
        if extra:
            try:
                out.append(re.compile(extra))
            except re.error:
                pass
    if not out:
        out.append(re.compile(r'^\s*(?:第|卷)\s*[0-9零〇一二两三四五六七八九十百千万]+\s*[章回卷节集部篇]'))
        out.append(re.compile(r'^\s*(?:序言|楔子|前言|后记|尾声|番外|最终章)'))
    return out


_BOOK_TITLE = re.compile(r'^\s*[<《【]?\s*([^\n<>《》【】]{1,60})\s*[>》】]?\s*$')


def split_text(text, rules=None, filename=None):
    """返回 chapters 列表 [{index,title,lineNumber,wordCount,content}]。"""
    lines = text.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    pats = build_patterns(rules)
    hits = []
    for i, ln in enumerate(lines):
        s = ln.strip()
        if not s or len(s) > 45:
            continue
        if any(p.match(s) for p in pats):
            hits.append((i, s))

    if not hits:
        # 整本一章：标题优先取 <书名> 行或文件名词干
        title = None
        for ln in lines[:6]:
            m = _BOOK_TITLE.match(ln)
            if m and len(m.group(1).strip()) >= 2:
                title = m.group(1).strip()
                break
        if not title and filename:
            title = os.path.splitext(os.path.basename(filename))[0]
        body = '\n'.join(lines).strip()
        start = 0
        if title and lines and title in lines[0]:
            body = '\n'.join(lines[1:]).strip()
            start = 1
        return [{'index': 1, 'title': title or '正文', 'lineNumber': start + 1,
                 'wordCount': count_words(body), 'content': body}]

    chapters = []
    for k, (li, title) in enumerate(hits):
        end = hits[k + 1][0] if k + 1 < len(hits) else len(lines)
        body = '\n'.join(lines[li + 1:end]).strip()
        chapters.append({'index': k + 1, 'title': title.strip(), 'lineNumber': li + 1,
                         'wordCount': count_words(body), 'content': body})
    # 第一章之前的引言（书名行 / 作者行）不丢：并到首章开头
    head = '\n'.join(lines[:hits[0][0]]).strip()
    if head:
        chapters[0]['content'] = head + '\n\n' + chapters[0]['content']
        chapters[0]['wordCount'] = count_words(chapters[0]['content'])
    return chapters


def parse_book(path, rules=None):
    """对齐前端 parse_book 的返回：{title,author,publisher,language,description,chapters,totalChapters,totalWords,fileSize,coverImage}"""
    text, enc, size = read_text(path)
    chs = split_text(text, rules, path)
    base = os.path.splitext(os.path.basename(path))[0]
    m = re.match(r'^(.{1,80}?)\s*[－—\-–]\s*(.+)$', base)
    title, author = (m.group(1), m.group(2)) if m else (base, None)
    return {
        'title': title,
        'author': author,
        'publisher': None,
        'language': 'zh',
        'description': None,
        'encoding': enc,
        'chapters': [{'index': c['index'], 'title': c['title'],
                      'lineNumber': c['lineNumber'], 'wordCount': c['wordCount']} for c in chs],
        'totalChapters': len(chs),
        'totalWords': sum(c['wordCount'] for c in chs),
        'fileSize': size,
        'coverImage': None,
        '_chapters_full': chs,
    }
