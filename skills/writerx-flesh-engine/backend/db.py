# -*- coding: utf-8 -*-
"""db.py —— 数据访问、信封、安全文件名、工作区路径。
字段命名规矩（从前端反推出来的硬事实）：
  数据库 snake_case  →  前端 camelCase   （Rust 侧 serde rename_all = camelCase）
返回信封（所有命令统一）：
  { "success": true, "data": {...} }  /  { "success": false, "error": {"message": "..."} }
"""
import json, os, re, shutil, sqlite3, threading, time, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(HERE)
WEB = os.path.join(PKG, 'web')
DATA = os.path.join(PKG, 'data')
WS = os.path.join(DATA, 'workspace')
DB_SRC = r'F:\Users\Administrator\AppData\Roaming\com.fleshout.app\fleshout.db'
DB = os.path.join(DATA, 'fleshout.db')
LOG = os.path.join(DATA, 'rpc.log')

os.makedirs(WS, exist_ok=True)
if not os.path.exists(DB) and os.path.exists(DB_SRC):
    shutil.copy2(DB_SRC, DB)


# ───────────────── 信封 ─────────────────
def ok(data=None):
    return {'success': True, 'data': data}


def err(msg):
    return {'success': False, 'error': {'message': str(msg)}}


def g(args, *names, default=None):
    """参数名归一化：projectId / project_id / id 都认。"""
    norm = {(k or '').replace('_', '').lower(): v for k, v in (args or {}).items()}
    for n in names:
        k = n.replace('_', '').lower()
        if k in norm and norm[k] is not None:
            return norm[k]
    return default


def camel(row):
    if isinstance(row, list):
        return [camel(x) for x in row]
    if not isinstance(row, dict):
        return row
    out = {}
    for k, v in row.items():
        parts = k.split('_')
        key = parts[0] + ''.join(p[:1].upper() + p[1:] for p in parts[1:])
        out[key] = v
    return out


def snake_get(d, *keys, default=None):
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
        ck = re.sub(r'(_[a-z0-9])', lambda m: m.group(1)[1].upper(), k)
        if ck in d and d[ck] is not None:
            return d[ck]
    return default


# ───────────────── 连接 ─────────────────
_conn_local = threading.local()


def db():
    c = getattr(_conn_local, 'c', None)
    if c is None:
        c = sqlite3.connect(DB, timeout=30, check_same_thread=False)
        c.row_factory = sqlite3.Row
        _conn_local.c = c
    return c


def rows(cur):
    return [dict(r) for r in cur.fetchall()]


def now():
    return time.strftime('%Y-%m-%d %H:%M:%S')


def new_id(prefix=''):
    s = str(uuid.uuid4())
    return (prefix + s) if prefix else s


WLOCK = threading.Lock()


def touch_project(pid, **fields):
    fields = dict(fields)
    fields['updated_at'] = now()
    c = db()
    sets = ','.join('%s=?' % k for k in fields)
    c.execute('UPDATE projects SET %s WHERE id=?' % sets, list(fields.values()) + [pid])
    c.commit()


# ───────────────── 安全文件名 ─────────────────
# 原版病根：项目名里的 【】：！()空格 在拼路径时被破坏（：→/、!→l、]丢失），
# 导致 Windows 报「找不到文件」。这里统一下沉一个清洗函数，前后端各一份同规则。
_BAD = set('\\/:*?"<>|')
_DROP = '【】〔〕《》「」『』【'  # 保留中文书名号内的字，只删括号本身


def safe_name(name, maxlen=80):
    """把书名/项目名清洗成 Windows 安全且不会被程序自身破坏的形式。"""
    s = (name or 'untitled').strip()
    out = []
    trans = {'：': ' ', '：': ' ', '，': ' ', '；': ' ', '！': '', '（': ' ', '）': ' ',
             '【': ' ', '】': ' ', '《': ' ', '》': ' ', '「': ' ', '」': ' ',
             '/': ' ', '\\': ' ', ':': ' ', '*': '', '?': '', '"': '', '<': '', '>': '', '|': '', "'": ''}
    for ch in s:
        out.append(trans.get(ch, ch))
    s = ''.join(out)
    s = re.sub(r'[\s\-_]{2,}', ' ', s).strip(' .-_')
    s = re.sub(r'[^\w\u4e00-\u9fff \.\-]', '', s).strip()
    if not s:
        s = 'untitled'
    return s[:maxlen]


# ───────────────── 工作区路径 ─────────────────
def workspace_of(project):
    """每本书一个独立工作区，避免不同书编号撞车（旧版病根之一）。"""
    pid = project['id']
    root = os.path.join(WS, pid[:8])
    for sub in ('chapters', 'output', 'merged'):
        os.makedirs(os.path.join(root, sub), exist_ok=True)
    return root


def path_api(project):
    """返回前端 t() 会算出来的那个路径结构（保持它自己的拼接习惯）。"""
    root = workspace_of(project)
    return {
        'root': root,
        'chapters': os.path.join(root, 'chapters'),
        'output': os.path.join(root, 'output'),
        'merged': os.path.join(root, 'merged'),
    }


def read_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


# ─────────── 轻量迁移：只动本包副本库（原库不碰） ───────────
def migrate():
    c = db()
    have = {r[1] for r in c.execute('PRAGMA table_info(projects)')}
    for col in ('txt_split_rules', 'merged_path'):
        if col not in have:
            c.execute('ALTER TABLE projects ADD COLUMN %s TEXT' % col)
    have2 = {r[1] for r in c.execute('PRAGMA table_info(ai_models)')}
    if 'is_default' not in have2:
        c.execute('ALTER TABLE ai_models ADD COLUMN is_default INTEGER DEFAULT 0')
    # 2026-11-02 新增：项目绑定的文风处方 id（data/styles/prescriptions/<id>.md）。
    # 非破坏性：只加列、不动既有数据；旧项目该列为 NULL = 不选处方，行为与升级前一致。
    if 'style_preset' not in have:
        c.execute('ALTER TABLE projects ADD COLUMN style_preset TEXT')
    c.execute('''CREATE TABLE IF NOT EXISTS stage_events(
                 id TEXT PRIMARY KEY, project_id TEXT, stage INTEGER,
                 chapter_id TEXT, event TEXT, detail TEXT, created_at TEXT)''')
    # 2026-10-31 新增：场景动作施工图（识别与改写之间的规划层，可审计可单点重跑）
    c.execute('''CREATE TABLE IF NOT EXISTS shot_plans(
                 id TEXT PRIMARY KEY, project_id TEXT, chapter_id TEXT,
                 marker_idx INTEGER, level INTEGER, target INTEGER,
                 plan TEXT, created_at TEXT)''')
    # 2026-11-02 新增：章节文风试验的候选版本（只加表，不动 chapters/output 任何结构）
    c.execute('''CREATE TABLE IF NOT EXISTS chapter_style_trials(
                 id TEXT PRIMARY KEY, project_id TEXT, chapter_id TEXT,
                 rx_id TEXT, rx_ver TEXT, core_ver TEXT, path TEXT,
                 words INTEGER, status TEXT, note TEXT, created_at TEXT,
                 adopted_at TEXT, prev_path TEXT, restored_at TEXT)''')
    c.commit()


def project_rules(p):
    """项目上存的拆章规则（JSON 文本），没有就用全局默认。"""
    v = p.get('txt_split_rules') if hasattr(p, 'get') else None
    try:
        if v:
            return json.loads(v)
    except Exception:
        pass
    return None
