# -*- coding: utf-8 -*-
"""style_loader.py —— 文风核心 + 文风处方的目录扫描与加载。

目录（相对本包）：
  data/styles/core/*.md            文风核心，自动加载（全部串联）
  data/styles/prescriptions/*.md   文风处方，界面选一本（按当前项目绑定）
  data/styles/manifest.json        索引缓存（自动重写，删掉会自动重建）
  data/styles/versions/<id>/       导入/更新时留下的旧版本（可回滚）

约定：
  · 处方名 = 文件名（去扩展名）；同一本书放多份就按文件名区分（书籍A / 书籍B）。
  · 版本 = 文件内容的 sha1 前 8 位 + mtime。改了内容版本自动变，界面据此提示。
  · 只读、不碰数据库；绑定关系存在 projects.style_preset（见 db.migrate）。
  · 任何异常都返回空串，绝不让文风把整本书的改写流程搞挂。
"""
import hashlib
import json
import os
import re
import shutil
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(HERE)
STYLE_DIR = os.path.join(PKG, 'data', 'styles')
CORE_DIR = os.path.join(STYLE_DIR, 'core')
RX_DIR = os.path.join(STYLE_DIR, 'prescriptions')
VER_DIR = os.path.join(STYLE_DIR, 'versions')
MANIFEST = os.path.join(STYLE_DIR, 'manifest.json')

# 文风系统总开关：FELSH_STYLE=0 → 装回旧流程（只换处方不生效，见 pipeline.compose_rewrite）
STYLE_ON = os.environ.get('FELSH_STYLE', '1') not in ('0', 'false', 'off')


def ensure_dirs():
    for d in (STYLE_DIR, CORE_DIR, RX_DIR, VER_DIR):
        os.makedirs(d, exist_ok=True)


def _read(path):
    """读文本：先严格 UTF-8，再按 books.sniff_bytes 兜底（GBK 处方也认）。"""
    try:
        with open(path, 'rb') as f:
            raw = f.read()
    except Exception:
        return ''
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        try:
            import books
            t, _ = books.sniff_bytes(raw)
            return t
        except Exception:
            return raw.decode('utf-8', 'replace')


def _ver(text, path):
    h = hashlib.sha1((text or '').encode('utf-8', 'replace')).hexdigest()[:8]
    try:
        mt = int(os.path.getmtime(path))
    except Exception:
        mt = 0
    return '%s-%s' % (h, time.strftime('%m%d%H%M', time.localtime(mt)))


def _title_of(text, fallback):
    """处方标题：优先取文件第一个 # 标题，其次文件名。"""
    for ln in (text or '').split('\n')[:6]:
        s = ln.strip()
        if s.startswith('# '):
            return s[2:].strip()[:60]
    return fallback


def scan():
    """扫描两个目录，返回 {cores:[...], prescriptions:[...]}，并重写 manifest.json。"""
    ensure_dirs()
    out = {'cores': [], 'prescriptions': []}
    for kind, d, arr in (('core', CORE_DIR, out['cores']),
                         ('rx', RX_DIR, out['prescriptions'])):
        try:
            names = sorted(os.listdir(d))
        except Exception:
            names = []
        for n in names:
            if not n.lower().endswith('.md'):
                continue
            fp = os.path.join(d, n)
            if not os.path.isfile(fp):
                continue
            t = _read(fp)
            base = os.path.splitext(n)[0]
            arr.append({'id': base if kind == 'rx' else n,
                        'name': base, 'title': _title_of(t, base),
                        'file': n, 'path': fp, 'bytes': len(t or ''),
                        'chars': len(t or ''), 'version': _ver(t, fp),
                        'mtime': time.strftime('%Y-%m-%d %H:%M:%S',
                                               time.localtime(os.path.getmtime(fp)))})
    out['scanned_at'] = time.strftime('%Y-%m-%d %H:%M:%S')
    try:
        with open(MANIFEST, 'w', encoding='utf-8') as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
    except Exception:
        pass
    return out


# ───────────── 加载（带缓存：按 mtime+size 失效，改文件立刻生效）─────────────
_CACHE = {}


def _load_file(fp):
    try:
        st = os.stat(fp)
    except Exception:
        return ''
    key = (st.st_mtime, st.st_size)
    hit = _CACHE.get(fp)
    if hit and hit[0] == key:
        return hit[1]
    t = _read(fp)
    _CACHE[fp] = (key, t)
    return t


def raw_of(rid, kind='rx'):
    """取处方/核心的**完整原文**（含人读部分），供界面「查看 / 编辑」用。
    与 rx_for_prompt 的区别：那个是给模型看的（砍掉元信息），这个是给人改的。"""
    d = RX_DIR if kind == 'rx' else CORE_DIR
    fp = os.path.join(d, rid if (rid or '').lower().endswith('.md') else (rid or '') + '.md')
    if not os.path.isfile(fp):
        return '', None
    t = _read(fp)
    return t, {'id': os.path.splitext(os.path.basename(fp))[0],
               'file': os.path.basename(fp), 'chars': len(t),
               'version': _ver(t, fp),
               'title': _title_of(t, os.path.splitext(os.path.basename(fp))[0])}


def core_text():
    """全部文风核心（core/*.md 按文件名顺序串联）。没有文件 → 空串。"""
    if not STYLE_ON:
        return ''
    ensure_dirs()
    try:
        names = sorted(n for n in os.listdir(CORE_DIR) if n.lower().endswith('.md'))
    except Exception:
        return ''
    parts = []
    for n in names:
        t = _load_file(os.path.join(CORE_DIR, n))
        if t.strip():
            parts.append(t.strip())
    return '\n\n'.join(parts)


def rx_text(pid):
    """按「本项目的有效处方」取正文。id 为空/文件不在/系统关闭 → 空串。
    有效处方 = 项目自绑的处方（projects.style_preset）> 全局默认处方（app_config）。"""
    if not STYLE_ON:
        return '', None
    rid = effective_of(pid)
    if not rid:
        return '', None
    return rx_by_id(rid)


def rx_by_id(rid):
    """按处方 id 直接取正文（章节文风试验用：临时改用某份处方，不走项目绑定）。"""
    if not STYLE_ON or not rid:
        return '', None
    fp = os.path.join(RX_DIR, rid + '.md')
    if not os.path.isfile(fp):
        return '', {'id': rid, 'missing': True}
    t = _load_file(fp)
    info = {'id': rid, 'name': rid, 'version': _ver(t, fp),
            'file': rid + '.md', 'chars': len(t)}
    return t, info


# ───────────── 全局默认处方（提示词管理器 → 文风处方 里选）─────────────
# 两套功能的分工（主人要求分开）：
#   · 全局默认 = 平时所有章节改写自动用它（存 app_config.style_global_rx）；
#   · 项目自绑（projects.style_preset）= 单本书想换时的覆盖，优先级更高；
#   · 章节试验（style_trial）= 只影响那一章的那一次生成，不写这里。
GLOBAL_KEY = 'style_global_rx'


def global_default():
    """全局默认处方 id（没设过 → ''）。"""
    try:
        from db import db, rows
        r = rows(db().execute('SELECT value FROM app_config WHERE key=?', (GLOBAL_KEY,)))
        if not r:
            return ''
        v = (r[0].get('value') or '').strip()
        if v.startswith('{'):
            import json as _j
            try:
                return str(_j.loads(v).get('id') or '')
            except Exception:
                return ''
        return v
    except Exception:
        return ''


def set_global_default(rid):
    """设置/清除全局默认处方。rid='' → 清除（只注入文风核心）。"""
    from db import db, now
    rid = (rid or '').strip()
    if rid and not os.path.isfile(os.path.join(RX_DIR, rid + '.md')):
        return False, '处方不存在：%s.md' % rid
    c = db()
    try:
        c.execute('INSERT INTO app_config(key,value,updated_at) VALUES(?,?,?) '
                  'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
                  (GLOBAL_KEY, rid, now()))
        c.commit()
        return True, rid
    except Exception as e:
        # 老库 app_config 可能没有 updated_at 列，退回两步写法
        try:
            c.execute('DELETE FROM app_config WHERE key=?', (GLOBAL_KEY,))
            c.execute('INSERT INTO app_config(key,value) VALUES(?,?)', (GLOBAL_KEY, rid))
            c.commit()
            return True, rid
        except Exception:
            return False, '%s: %s' % (type(e).__name__, e)


def effective_of(pid):
    """本项目实际会用哪份处方：项目自绑 > 同名自动 > 全局默认 > 空。

    ★ 2026-11-04 加「同名自动」这一层（主人原话：「文风好像都没有用上，之前设定的那些
      文风，写出来的感觉不对」）。实测根因：项目 style_preset 为空 → 落到全局默认，
      而全局默认是《诸天调制模式-庆余年》—— 于是拿庆余年的句长 29.1 字、感官配比、
      对白 20.2% 去写《青魔冷枪》，每一项统计参数都是别的书量出来的。
      处方目录里明明有 `青魔冷枪-01.md`，只是从没被绑定过。
      现在：项目名与处方同名（或互为前缀）→ 自动用那一份，不再跨书套参数。
    """
    rid = bound_of(pid) if pid else ''
    if rid:
        return rid
    return auto_of(pid) or global_default()


def auto_of(pid):
    """按项目名找**完全同名**的处方。找不到 → ''（交给全局默认）。

    ★ 2026-11-04 收紧（主人原话：「文风是需要根据我的选择，它自己来适配的。并不是说
      强调绑定某一个……这个不要绑死」）。上一版还带着「互为前缀取最长」的模糊匹配，
      那会让《青魔冷枪》这类新书被悄悄吸到某本旧书的处方上 —— 等于替他做了选择。
      现在只认**名字一模一样**的：同名算巧合、可以自动；差一个字就必须他自己选。
    """
    if not pid:
        return ''
    try:
        from db import db, rows
        r = rows(db().execute('SELECT name FROM projects WHERE id=?', (pid,)))
        nm = (r[0].get('name') or '').strip() if r else ''
    except Exception:
        return ''
    if not nm:
        return ''
    try:
        names = [n for n in os.listdir(RX_DIR) if n.lower().endswith('.md')]
    except Exception:
        return ''
    ids = [os.path.splitext(n)[0] for n in names]
    return nm if nm in ids else ''


def source_of(pid):
    """处方来源，界面显示用：project / same-name / global / none。"""
    if pid and bound_of(pid):
        return 'project'
    if pid and auto_of(pid):
        return 'same-name'
    return 'global' if global_default() else 'none'


def bound_of(pid):
    """读项目绑定：projects.style_preset（没有该列/没有项目 → ''）。"""
    if not pid:
        return ''
    try:
        from db import db, rows
        r = rows(db().execute('SELECT style_preset FROM projects WHERE id=?', (pid,)))
        return (r[0].get('style_preset') or '') if r else ''
    except Exception:
        return ''


def bind(pid, rid):
    """把处方绑定到项目。rid='' → 解绑（回到只用文风核心）。"""
    from db import db, now, touch_project
    rid = (rid or '').strip()
    if rid and not os.path.isfile(os.path.join(RX_DIR, rid + '.md')):
        return False, '处方不存在：%s.md' % rid
    c = db()
    try:
        c.execute('UPDATE projects SET style_preset=?, updated_at=? WHERE id=?',
                  (rid, now(), pid))
        c.commit()
        return True, rid
    except Exception as e:
        return False, '%s: %s' % (type(e).__name__, e)


# ───────────── 导入 / 更新 / 版本 ─────────────
def import_file(src_path, kind='rx', name=None):
    """把外部 .md 拷进处方目录（或核心目录）。同名先归档旧版本，再原子覆盖。

    返回 (ok, info_or_msg)。kind='rx' → prescriptions/，kind='core' → core/。
    """
    ensure_dirs()
    if not os.path.isfile(src_path):
        return False, '文件不存在：%s' % src_path
    if not src_path.lower().endswith('.md'):
        return False, '只接受 .md 文件'
    base = name or os.path.splitext(os.path.basename(src_path))[0]
    base = re.sub(r'[\\/:*?"<>|]+', ' ', base).strip()[:80] or 'unnamed'
    d = RX_DIR if kind == 'rx' else CORE_DIR
    fn = (base if kind == 'rx' else os.path.basename(src_path))
    if not fn.lower().endswith('.md'):
        fn += '.md'
    dst = os.path.join(d, fn)
    old = ''
    if os.path.isfile(dst):
        old = _read(dst)
        vd = os.path.join(VER_DIR, os.path.splitext(fn)[0])
        os.makedirs(vd, exist_ok=True)
        try:
            shutil.copy2(dst, os.path.join(vd, 'old_%s.md' % _ver(old, dst)))
        except Exception:
            pass
    new = _read(src_path)
    if not new.strip():
        return False, '源文件是空的：%s' % src_path
    _atomic_write(dst, new)
    _CACHE.pop(dst, None)
    return True, {'id': os.path.splitext(fn)[0], 'file': fn, 'bytes': len(new),
                  'version': _ver(new, dst), 'replaced': bool(old),
                  'title': _title_of(new, os.path.splitext(fn)[0])}


def _atomic_write(fp, text):
    """原子写入：先写同目录临时文件再 os.replace（中途断电不留半截文件）。"""
    tmp = fp + '.tmp-%d' % int(time.time() * 1000)
    d = os.path.dirname(fp)
    if d:
        os.makedirs(d, exist_ok=True)
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
        f.flush()
        try:
            os.fsync(f.fileno())
        except Exception:
            pass
    os.replace(tmp, fp)


def save_text(rid, text, kind='rx'):
    """界面「编辑并保存」：内容有变化才归档旧版本，然后原子写回。

    返回 (ok, info_or_msg)。空内容拒绝（防止手滑把处方清成 0 字节）。
    """
    ensure_dirs()
    rid = re.sub(r'[\\/:*?"<>|]+', ' ', (rid or '').strip())[:80]
    if not rid:
        return False, '处方 id 为空'
    if text is None:
        return False, '内容为空'
    if not str(text).strip():
        return False, '拒绝保存空内容（会把处方清成 0 字节）'
    d = RX_DIR if kind == 'rx' else CORE_DIR
    fp = os.path.join(d, rid if rid.lower().endswith('.md') else rid + '.md')
    old = _read(fp) if os.path.isfile(fp) else ''
    if old.strip() and old != text:
        vd = os.path.join(VER_DIR, os.path.splitext(os.path.basename(fp))[0])
        os.makedirs(vd, exist_ok=True)
        try:
            shutil.copy2(fp, os.path.join(vd, 'old_%s.md' % _ver(old, fp)))
        except Exception:
            pass
    _atomic_write(fp, str(text))
    _CACHE.pop(fp, None)
    return True, {'id': os.path.splitext(os.path.basename(fp))[0],
                  'file': os.path.basename(fp), 'bytes': len(str(text)),
                  'version': _ver(str(text), fp), 'replaced': bool(old.strip()),
                  'title': _title_of(str(text), os.path.splitext(os.path.basename(fp))[0])}


def versions_of(rid):
    vd = os.path.join(VER_DIR, rid)
    try:
        return sorted(os.listdir(vd))
    except Exception:
        return []


# ───────────── 组装：档位优先级归一 ─────────────
# 冲突优先级（硬约定，不靠模型自觉）：
#   安全/年龄底线 > 剧情与结局 > 文风处方 > 文风核心 > 通用模板语言规则
# 术后处理：处方文件里的「和通用模板的冲突处理」一节是给人看的分歧说明，
# 不是给模型的指令，注入前必须切掉，否则等于把「谁说了算」的争论塞进提示词。
_CUT = re.compile(r'(和通用模板的冲突处理|与通用模板的冲突|冲突处理)')


def rx_for_prompt(text):
    """处方正文 → 可注入片段：砍掉人读部分（冲突说明 / 用法说明），只留规则。"""
    t = (text or '').strip()
    if not t:
        return ''
    # 1) 有「机器注入块」代码块就只取那一段（处方自己就是这么设计的）
    m = re.search(r'```text\s*([\s\S]*?)```', t)
    if m and len(m.group(1).strip()) > 80:
        return m.group(1).strip()
    # 2) 否则整篇注入，但切掉冲突说明一节
    lines, keep, dropping = t.split('\n'), [], False
    for ln in lines:
        if _CUT.search(ln) and ln.lstrip().startswith('#'):
            dropping = True
            continue
        if dropping and ln.lstrip().startswith('## '):
            dropping = False
        if not dropping:
            keep.append(ln)
    out = '\n'.join(keep).strip()
    # 3) 「人的部分/为什么这么定」这类元信息对模型无益，能砍就砍
    out = re.sub(r'\n##\s*一、人读部分[\s\S]*?(?=\n##\s)', '\n', out)
    return out.strip()
