# -*- coding: utf-8 -*-
"""tplscan.py —— 提示词模板「文件夹即插即用」。

为什么要有这个文件：
    模板原来**只存在数据库**（prompt_templates 表），没有文件夹。
    所以往任何目录丢 .json 都读不到 —— 这是主人的原话。

现在：data/templates/ 下的文件会被自动扫进库。
    丢进去 → 打开「提示词策略」下拉就能选到，不用点任何按钮。
    改文件 → 覆盖同一个模板（按文件名认），不会增生一堆同名。

支持三种文件（文件名 = 模板名）：
    ① xxx.json         完整格式 {"name","identify","rewrite","breakthrough","summary"}
                       rewrite 可以是 {"commonPrompt","categoryPrompts"} 也可以是纯文本
    ② xxx.md / xxx.txt 正文直接当「通用改写要求」
    ③ xxx.identify.json 配合同名 md/txt，提供类别识别表（可选）

幂等：
    · 同一文件名 → 同一 id（文件名 hash），改文件就是覆盖
    · 指纹 (mtime,size) 存在 _sync-state.json，未变则跳过，不反复写库
    · updated_at 写正常时间戳（**不能塞指纹**，否则会打乱「最近模板」排序）
    · 单文件解析失败只记错误，不影响其它模板和列表接口
"""
import hashlib
import json
import os
import sqlite3
import time

from db import DATA, db, now

TPL_DIR = os.path.join(DATA, 'templates')
STATE_FILE = os.path.join(TPL_DIR, '.sync-state.json')
# 说明书不当作模板（改过一次：它先前被当模板导进库里了）
README_NAME = '_说明书-把模板丢进这个文件夹.txt'
IGNORE = {README_NAME.lower()}

# ── 镜像目标：同一个文件夹也往「原版 exe」的库里写一份 ────────────────────
# 原版 exe（F:\...\AppData\Local\FleshOut\fleshout.exe）是闭源 Tauri 壳，
# 无法改它的代码，只能把模板写进它自己的库（表结构实测与开源版完全一致）。
# 这样「丢一次文件，两个软件都能选到」。
MIRROR_CONF = os.path.join(DATA, 'mirror-targets.json')
DEFAULT_MIRROR = os.path.join(
    os.environ.get('APPDATA') or os.path.expanduser('~'),
    'com.fleshout.app', 'fleshout.db')

_STATE = {'last': 0.0, 'errors': []}
THROTTLE_SEC = 1.5          # 一秒内多次调用只扫一次


def ensure_dir():
    os.makedirs(TPL_DIR, exist_ok=True)
    readme = os.path.join(TPL_DIR, README_NAME)
    if not os.path.exists(readme):
        try:
            with open(readme, 'w', encoding='utf-8') as f:
                f.write(
                    '这个文件夹是两个软件共用的模板仓库（开源版 + 原版 exe）。\n'
                    '往里丢文件 → 两个软件都能选到；在软件里改模板 → 这里也会多出/更新对应文件。\n\n'
                    '认三种文件：\n'
                    '  1) 名字.json          —— 完整模板（识别 / 改写 / 破甲 / 摘要）\n'
                    '  2) 名字.md 或 .txt    —— 正文直接当「通用改写要求」\n'
                    '  3) 名字.identify.json —— 配合同名 md/txt 提供类别识别表（可选）\n\n'
                    '· 文件名就是模板名字；改文件名 = 改模板名（软件里也会跟着改）。\n'
                    '· 从软件导出的 json 里带 "_originId"，改它就是在改那个模板，不会多出一份。\n'
                    '· 同名文件覆盖同一个模板，不会越丢越多。\n'
                    '· 删掉文件 → 两个软件里对应模板也删掉（只删这个文件夹出身的模板，\n'
                    '  在软件界面里自己新建的模板不受影响）。\n'
                )
        except Exception:
            pass
    return TPL_DIR


def _tid(name):
    h = hashlib.sha1(('file:' + name).encode('utf-8')).hexdigest()[:12]
    return 'tpl_file_' + h


def _as_text(v):
    if v is None:
        return None
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return v


def _read(path):
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        return f.read()


def _load_state():
    try:
        with open(STATE_FILE, 'r', encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _save_state(d):
    try:
        with open(STATE_FILE, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
    except Exception:
        pass


# ── 镜像库读写 ──────────────────────────────────────────────────────────
def mirror_targets():
    """返回要镜像写入的其它 fleshout.db 路径（不含自己）。可人工改 mirror-targets.json。"""
    paths = []
    try:
        with open(MIRROR_CONF, 'r', encoding='utf-8') as f:
            d = json.load(f)
        v = d.get('databases') if isinstance(d, dict) else None
        if isinstance(v, list):
            paths = [str(x) for x in v if str(x).strip()]
        elif isinstance(v, str):
            paths = [v]
    except Exception:
        paths = []
    if not paths:
        paths = [DEFAULT_MIRROR]
    own = os.path.abspath(os.path.join(DATA, 'fleshout.db'))
    out, seen = [], set()
    for p in paths:
        ap = os.path.abspath(os.path.expanduser(p))
        if ap == own or ap in seen or not os.path.isfile(ap):
            continue
        seen.add(ap)
        out.append(ap)
    return out


def _mirror_conn(path):
    """原版 exe 可能正在跑（WAL 模式）：给足 busy timeout，只碰 prompt_templates。"""
    c = sqlite3.connect(path, timeout=8.0)
    c.execute('PRAGMA busy_timeout=8000')
    cols = [r[1] for r in c.execute('PRAGMA table_info(prompt_templates)')]
    need = {'id', 'name', 'summary_template', 'rewrite_template',
            'breakthrough_template', 'identify_template', 'created_at', 'updated_at'}
    if not need.issubset(set(cols)):
        c.close()
        raise ValueError('表结构不匹配，跳过镜像：%s' % path)
    return c


def _mirror_apply(changed_ids, by_id, seen_all, gone_ids, backed):
    """把模板写进所有镜像库（原版 exe 的库）。
    · changed_ids：本地这次写过的 —— 重写一遍（保证两边内容一致）
    · 镜像库缺的 —— 补上（含首次把库里原有模板同步过去）
    · 镜像库里由【本模块】建过、但文件夹已没有的 —— 删掉
      判定依据是 id 以 tpl_file_ 开头，或出现在导出记录里；
      **绝不按「没见过就删」** —— 原版自己建的 14 个模板不能被动。
    原版 exe 运行中也能写（WAL + busy_timeout），它刷新界面即可看到。"""
    report = []
    targets = mirror_targets()
    if not targets:
        return report
    for path in targets:
        st = {'db': path, 'written': 0, 'removed': 0, 'error': None}
        try:
            c = _mirror_conn(path)
            try:
                there = {r[0] for r in c.execute('SELECT id FROM prompt_templates')}
                todo = set(changed_ids) | {tid for tid in by_id if tid not in there}
                for tid in sorted(todo):
                    d = by_id.get(tid)
                    if not d:
                        continue
                    if tid in there:
                        c.execute(
                            'UPDATE prompt_templates SET name=?, summary_template=?, rewrite_template=?, '
                            'breakthrough_template=?, identify_template=?, updated_at=? WHERE id=?',
                            (d['name'], d['summary'], d['rewrite'], d['breakthrough'],
                             d['identify'], now(), tid))
                    else:
                        c.execute(
                            'INSERT INTO prompt_templates(id,name,summary_template,rewrite_template,'
                            'breakthrough_template,identify_template,created_at,updated_at) '
                            'VALUES(?,?,?,?,?,?,?,?)',
                            (tid, d['name'], d['summary'], d['rewrite'], d['breakthrough'],
                             d['identify'], now(), now()))
                    st['written'] += 1
                dels = {tid for tid in there
                        if tid not in seen_all and (tid.startswith('tpl_file_') or tid in backed)}
                for tid in sorted(dels | set(gone_ids)):
                    c.execute('DELETE FROM prompt_templates WHERE id=?', (tid,))
                    st['removed'] += 1
                c.commit()
            finally:
                c.close()
        except Exception as e:
            st['error'] = '%s: %s' % (os.path.basename(path), e)
        report.append(st)
    return report


def _parse_one(path, stem, is_json):
    raw = _read(path)
    if not (raw or '').strip():
        raise ValueError('文件是空的')

    if is_json:
        try:
            d = json.loads(raw)
        except Exception as e:
            raise ValueError('JSON 解析失败: %s' % e)
        if not isinstance(d, dict):
            raise ValueError('JSON 顶层必须是对象')
        ident = d.get('identify') or d.get('identifyTemplate') or d.get('identifyPrompt')
        rew = d.get('rewrite') or d.get('rewriteTemplate') or d.get('rewritePrompt')
        brk = d.get('breakthrough') or d.get('breakthroughTemplate') or d.get('breakthroughPrompt')
        summ = d.get('summary') or d.get('summaryTemplate') or d.get('summaryPrompt')
        if isinstance(rew, str) and rew.strip() and not rew.lstrip().startswith('{'):
            rew = {'commonPrompt': rew}
        elif isinstance(rew, str) and rew.lstrip().startswith('{'):
            try:
                rew = json.loads(rew)
            except Exception:
                pass
        origin = (d.get('_originId') or '').strip() or None
        # 名字取谁：
        #   带 _originId（本模块导出的）→ 用文件里的 name，跟着库里的模板名走
        #   不带 _originId（主人手写/复制/改名丢进来的）→ 用文件名，文件叫什么模板就叫什么
        # 之前一律用 d['name']，导致「复制一份改名丢进来」看不到新名字，还多出一份同名模板
        tname = (d.get('name') or '').strip()
        if not origin or not tname:
            tname = stem.strip() or tname
        return {
            'name': tname,
            'identify': _as_text(ident),
            'rewrite': _as_text(rew),
            'breakthrough': brk if isinstance(brk, str) else _as_text(brk),
            'summary': _as_text(summ),
            # 由本模块【导出】的文件会带上原始 id：导回去时覆盖同一行，不会多出一份
            'originId': origin,
        }

    ident = None
    side = os.path.join(os.path.dirname(path), stem + '.identify.json')
    if side:
        if os.path.exists(side):
            try:
                ident = _as_text(json.loads(_read(side)))
            except Exception:
                ident = None
    return {
        'name': stem.strip(),
        'identify': ident,
        'rewrite': json.dumps({'commonPrompt': raw, 'categoryPrompts': {}}, ensure_ascii=False),
        'breakthrough': None,
        'summary': None,
        'originId': None,
    }


# ── 反向导出：库里的模板 → 文件夹里的 .json ─────────────────────────────
EXPORT_STATE = os.path.join(TPL_DIR, '.export-state.json')
_BAD = '\\/:*?"<>|'


def _safe_name(name, fallback='template'):
    s = ''.join('_' if ch in _BAD else ch for ch in (name or '')).strip().strip('.')
    return (s or fallback)[:80]


def export_all(force=False, represented=None):
    """把库里【还没有任何文件代表】的模板写成 .json —— 只补缺，不重复造。

    represented：{id: 代表它的文件名}（本轮从文件夹导入的）。
                 这些模板不导出，否则「丢一个 md 进去」会立刻多出一份同名 json。

    · 文件名 = 模板名（非法字符换 _），重名时加 __<id前8位>
    · 文件里带 `_originId`，导回去时覆盖同一行，不会变成重复模板
    · **模板名在库里改了** → 把代表它的文件重命名（不新增、不丢内容）
    · 主人手动改文件名 → 不抢（只在名字字段真变时才动）
    · 用户手改过的文件内容不覆盖（以文件为准）"""
    ensure_dir()
    rep = dict(represented or {})
    c = db()
    rows = list(c.execute(
        'SELECT id,name,summary_template,rewrite_template,breakthrough_template,'
        'identify_template,updated_at FROM prompt_templates'))
    try:
        with open(EXPORT_STATE, 'r', encoding='utf-8') as f:
            done = json.load(f)
        if not isinstance(done, dict):
            done = {}
    except Exception:
        done = {}

    files_now = set(os.listdir(TPL_DIR))
    written = skipped = 0
    errors = []
    made = []
    for (tid, name, summ, rew, brk, ident, upd) in rows:
        try:
            base = _safe_name(name, tid[:8])
            fn = base + '.json'
            prev = done.get(tid) or {}
            prev_name = prev.get('name')
            cur_file = rep.get(tid) or prev.get('file')
            # 文件名始终跟模板名一致：库里改名、或文件内容里的 name 与文件名不符 → 重命名
            # （主人直接在资源管理器改文件名的情况：内容里的 name 还是旧的，
            #   会被改回模板名 —— 这是刻意的，文件夹与界面永远同名，不会对不上）
            if cur_file and cur_file != fn and cur_file in files_now and fn not in files_now:
                if prev_name is None:
                    try:
                        side = json.loads(_read(os.path.join(TPL_DIR, cur_file)))
                        prev_name = side.get('name') if isinstance(side, dict) else None
                    except Exception:
                        prev_name = None
                if prev_name:
                    try:
                        os.replace(os.path.join(TPL_DIR, cur_file), os.path.join(TPL_DIR, fn))
                        files_now.discard(cur_file)
                        files_now.add(fn)
                        made.append(fn)
                        done[tid] = {'file': fn, 'name': name, 'updated_at': upd}
                    except Exception:
                        pass
            if tid in rep:
                skipped += 1
                continue
            if fn in files_now:
                try:
                    side = json.loads(_read(os.path.join(TPL_DIR, fn)))
                    same = (side.get('_originId') == tid) if isinstance(side, dict) else False
                except Exception:
                    same = False
                if not same:
                    fn = '%s__%s.json' % (base, tid[:8])
                    if fn in files_now and not force:
                        skipped += 1
                        continue
                elif not force:
                    skipped += 1
                    continue
            obj = {'_originId': tid, 'name': name}
            if summ:
                obj['summary'] = summ
            if rew:
                try:
                    obj['rewrite'] = json.loads(rew)
                except Exception:
                    obj['rewrite'] = rew
            if brk:
                obj['breakthrough'] = brk
            if ident:
                try:
                    obj['identify'] = json.loads(ident)
                except Exception:
                    obj['identify'] = ident
            with open(os.path.join(TPL_DIR, fn), 'w', encoding='utf-8') as f:
                json.dump(obj, f, ensure_ascii=False, indent=1)
            files_now.add(fn)
            done[tid] = {'file': fn, 'name': name, 'updated_at': upd}
            made.append(fn)
            written += 1
        except Exception as e:
            errors.append('导出 %s: %s' % (name, e))
    try:
        with open(EXPORT_STATE, 'w', encoding='utf-8') as f:
            json.dump(done, f, ensure_ascii=False, indent=1)
    except Exception:
        pass
    return {'exported': written, 'skipped': skipped, 'files': made, 'errors': errors}


def sync(force=False):
    # 不再按时间节流：只遍历目录里那几个文件做 stat 比对，微秒级；
    # 节流会导致「刚丢进文件、第一次打开看不到」（实测踩过）。

    ensure_dir()
    try:
        files = sorted(os.listdir(TPL_DIR))
    except OSError as e:
        return {'added': 0, 'updated': 0, 'skipped': 0, 'errors': ['目录读不了: %s' % e]}

    state = {k: v for k, v in _load_state().items() if k in files}
    c = db()
    have = {r[0] for r in c.execute('SELECT id FROM prompt_templates')}
    added = updated = skipped = 0
    errors = []
    desired = []          # [(d, tid, sig, fn)] 文件夹里的全部有效模板
    changed_ids = set()   # 本地这次真正写过的

    for fn in files:
        full = os.path.join(TPL_DIR, fn)
        if not os.path.isfile(full):
            continue
        low = fn.lower()
        if low.startswith('.') or low.endswith('.identify.json') or low in IGNORE:
            continue
        ext = os.path.splitext(fn)[1].lower()
        if ext not in ('.json', '.md', '.txt', '.markdown'):
            continue
        stem = os.path.splitext(fn)[0]
        if stem.endswith('.identify'):
            continue
        try:
            st = os.stat(full)
            sig = '%d:%d' % (int(st.st_mtime), st.st_size)
            d = _parse_one(full, stem, ext == '.json')
            # 本模块导出的文件带 _originId —— 用它当 id，导回去覆盖同一行，不会多一份
            tid = d.get('originId') or _tid(fn)
            desired.append((d, tid, sig, fn))
            if state.get(fn) == sig and tid in have:
                skipped += 1
                continue
            if tid in have:
                c.execute(
                    'UPDATE prompt_templates SET name=?, summary_template=?, rewrite_template=?, '
                    'breakthrough_template=?, identify_template=?, updated_at=? WHERE id=?',
                    (d['name'], d['summary'], d['rewrite'], d['breakthrough'],
                     d['identify'], now(), tid))
                updated += 1
            else:
                c.execute(
                    'INSERT INTO prompt_templates(id,name,summary_template,rewrite_template,'
                    'breakthrough_template,identify_template,created_at,updated_at) '
                    'VALUES(?,?,?,?,?,?,?,?)',
                    (tid, d['name'], d['summary'], d['rewrite'], d['breakthrough'],
                     d['identify'], now(), now()))
                have.add(tid)
                added += 1
            state[fn] = sig
            changed_ids.add(tid)
        except Exception as e:
            errors.append('%s: %s' % (fn, e))

    c.commit()
    # 文件夹里删掉的模板文件 → 对应的模板也删掉。
    # 只删「文件有实体」的那两类：本模块生成的 tpl_file_ 前缀、以及本模块导出过的 id。
    # 绝不能按「没见过就删」处理 —— 导出失败/目录暂时读不到会误删主人自己的模板。
    seen = {tid for (d, tid, sig, fn) in desired}
    seen_file = {tid: fn for (d, tid, sig, fn) in desired}
    backed = set()
    try:
        with open(EXPORT_STATE, 'r', encoding='utf-8') as f:
            es = json.load(f)
        if isinstance(es, dict):
            backed = set(es.keys())
    except Exception:
        backed = set()
    removed = 0
    gone = set()
    try:
        for (tid_,) in list(c.execute('SELECT id FROM prompt_templates')):
            if tid_ in seen:
                continue
            if not (tid_.startswith('tpl_file_') or tid_ in backed):
                continue
            c.execute('DELETE FROM prompt_templates WHERE id=?', (tid_,))
            gone.add(tid_)
            removed += 1
        if removed:
            c.commit()
    except Exception as e:
        errors.append('清理失效模板: %s' % e)

    # ── 反向导出：库里有、文件夹里没有的模板 → 补一个 .json 文件 ─────────
    # 主人在软件里看到 16 个模板、文件夹里 0 个文件，就是这个方向没做。
    exported = {'exported': 0, 'skipped': 0, 'files': [], 'errors': []}
    try:
        # 已有文件代表的 id 不再导出，否则「丢一个 md 进去」会立刻多出一份同名 json
        exported = export_all(represented=seen_file)
        for fn in exported.get('files') or []:
            full = os.path.join(TPL_DIR, fn)
            try:
                st = os.stat(full)
                state[fn] = '%d:%d' % (int(st.st_mtime), st.st_size)
            except OSError:
                pass
        for e in exported.get('errors') or []:
            errors.append(e)
    except Exception as e:
        errors.append('反向导出失败: %s' % e)

    # ── 镜像到原版 exe 的库：本地刚写过的 + 镜像库缺的，一起补齐 ──────────
    mirror = []
    try:
        by_id = {tid: d for (d, tid, sig, fn) in desired}
        # 刚导出的模板也要进镜像（desired 是导入前扫到的，导出的是库里原有的）
        for (tid, name, summ, rew, brk, ident, upd) in list(c.execute(
                'SELECT id,name,summary_template,rewrite_template,breakthrough_template,'
                'identify_template,updated_at FROM prompt_templates')):
            if tid in by_id:
                continue
            by_id[tid] = {'name': name, 'summary': summ, 'rewrite': rew,
                          'breakthrough': brk, 'identify': ident}
        seen_all = set(by_id.keys())
        mirror = _mirror_apply(changed_ids, by_id, seen_all, gone, backed)
        for m in mirror:
            if m.get('error'):
                errors.append('镜像 %s' % m['error'])
    except Exception as e:
        errors.append('镜像失败: %s' % e)

    _save_state(state)
    _STATE['errors'] = errors
    return {'added': added, 'updated': updated, 'skipped': skipped,
            'removed': removed, 'exported': exported.get('exported', 0),
            'mirror': mirror, 'errors': errors}


def list_files():
    ensure_dir()
    out = []
    try:
        for fn in sorted(os.listdir(TPL_DIR)):
            full = os.path.join(TPL_DIR, fn)
            if not os.path.isfile(full) or fn.lower().startswith('.') or fn.lower() in IGNORE:
                continue
            if fn.lower().endswith('.identify.json'):
                continue
            ext = os.path.splitext(fn)[1].lower()
            if ext not in ('.json', '.md', '.txt', '.markdown'):
                continue
            out.append({'file': fn, 'templateId': _tid(fn), 'size': os.path.getsize(full)})
    except OSError:
        pass
    return out
