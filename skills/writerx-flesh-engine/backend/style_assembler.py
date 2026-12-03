# -*- coding: utf-8 -*-
"""style_assembler.py —— 把「文风核心 + 当前处方」拼成一段可注入的提示词，并记账。

为什么要单独一层：
  · 接线正确性必须**可验证**。只把文件读进内存不算接通 —— 这里产出的是
    「最终会发给模型的那一段字符串」，pipeline 只是把它插进提示词，任何一层都能
    单独打印出来核对（验收第 5/6 条就是这么来的）。
  · 去重要在这里做：核心与处方都讲「用逗号推到底」「不许升华」，重复注入会让模型
    收到互相加权的同一句话，越讲越极端。按「条」去重，不按整篇。
  · 记账要在这里做：每次组装都把 (核心版本, 处方 id, 处方版本, 字符数) 落一条
    stage_events('style-inject')，报告里可直接引用。

优先级（与 style_loader 注释一致）：
    安全与年龄底线 > 剧情与结局 > 文风处方 > 文风核心 > 通用模板语言规则
"""
import json
import re

import style_loader as SL

_HEAD = ('\n\n【文风层 · 以下是「怎么落笔」的规则，不是「写什么」】\n'
         '本层只改句子的写法（句长、断句、感官次序、对白腔调、收场方式），'
         '不改剧情、不改人物、不改事件结果。\n'
         '与文风冲突时的优先顺序（高位压低位，不许反过来）：\n'
         '① 内容安全与年龄底线 ② 本场施工图的落点与拍序列 ③ 文风处方 ④ 文风核心 '
         '⑤ 通用模板里的语言规则。\n'
         '也就是说：通用模板里的固定偏好（统一长句、统一必须骂一句、统一感官次序）'
         '遇到处方必须让路；处方没写的，才回落到核心。\n')


def _norm(s):
    """去掉标点/空白/编号，只留实质文字，用于判重。"""
    return re.sub(r'[\s\u3000\W_]+', '', s or '')


def _lines(text):
    out = []
    for ln in (text or '').split('\n'):
        s = ln.strip()
        if not s:
            continue
        out.append(s)
    return out


def dedupe(core, rx):
    """处方优先：与处方实质重复的核心行直接丢掉（不重复注入同一规则）。"""
    if not rx:
        return core
    if not core:
        return ''
    rset = set()
    for ln in _lines(rx):
        n = _norm(ln.lstrip('·-*0123456789.、 '))
        if len(n) >= 6:
            rset.add(n)
    keep = []
    for ln in _lines(core):
        n = _norm(ln.lstrip('·-*0123456789.、 '))
        if len(n) >= 6 and n in rset:
            continue
        keep.append(ln)
    return '\n'.join(keep)


def build(pid, title_hint='', rx_id=None):
    """返回 dict：{block, core_ver, rx_id, rx_ver, chars, on, note, override}

    block 为空串表示「本段没有任何文风内容可注入」（系统关了 / 没装核心 / 没选处方）。
    rx_id 给了具体处方 → **本次临时改用这份**（章节文风试验用），但**不收窄文风核心**；
    None → 走项目绑定的全局默认处方。两套功能共用同一套文件与组装，只是处方来源不同。
    """
    res = {'block': '', 'core_ver': '', 'rx_id': '', 'rx_ver': '',
           'chars': 0, 'on': SL.STYLE_ON, 'note': '', 'override': ''}
    if not SL.STYLE_ON:
        res['note'] = '文风系统已关闭（FELSH_STYLE=0）'
        return res
    core = SL.core_text()
    if rx_id:
        rx, info = SL.rx_by_id(rx_id)
        if rx:
            res['override'] = rx_id
    else:
        rx, info = SL.rx_text(pid)
    res['rx_id'] = (info or {}).get('id') or ''
    res['rx_ver'] = (info or {}).get('version') or ''
    if info and info.get('missing'):
        res['note'] = '项目绑定的处方文件不存在：%s.md（已忽略）' % res['rx_id']
        res['rx_id'] = ''
        res['rx_ver'] = ''
    # 核心的版本：多份核心合成一个指纹，便于报告里写清「用的是哪一版」
    cores = SL.scan()['cores']
    res['core_ver'] = '+'.join('%s:%s' % (c['file'], c['version']) for c in cores) or 'none'
    rx_body = SL.rx_for_prompt(rx) if rx else ''
    core_body = dedupe(core, rx_body) if rx_body else (core or '')
    if not rx_body and not core_body:
        res['note'] = res['note'] or '没有安装文风核心，也没有选择处方'
        return res
    parts = [_HEAD]
    if rx_body:
        # 处方文件自己常带一行「【文风处方 · 本书专属…】」抬头，外层再加一个就成了两个抬头，
        # 模型会把同一段规则读两遍（重复注入）。这里去掉内层抬头，只留外层。
        rx_body = re.sub(r'^\s*【文风处方[^】]*】\s*\n?', '', rx_body, count=1)
        parts.append('【文风处方 · 当前项目已选 · 优先级高于文风核心与通用模板的语言规则】\n'
                     + rx_body)
    if core_body:
        parts.append('【文风核心 · 通用写作规则 · 处方没写的部分按这里】\n' + core_body)
    block = '\n\n'.join(parts).strip()
    res['block'] = block
    res['chars'] = len(block)
    return res


def ledger(pid, ch_id, asm, marker_i=None):
    """记一条 style-inject 事件（供界面与报告核对「到底注入了什么」）。"""
    try:
        from db import db, now
        c = db()
        c.execute('INSERT INTO stage_events(project_id,stage,chapter_id,event,detail,'
                  'created_at) VALUES(?,?,?,?,?,?)',
                  (pid, 4, ch_id, 'style-inject',
                   json.dumps({'i': marker_i, 'core': asm.get('core_ver'),
                               'rx': asm.get('rx_id'), 'rx_ver': asm.get('rx_ver'),
                               'chars': asm.get('chars'), 'on': asm.get('on'),
                               'note': asm.get('note')}, ensure_ascii=False),
                   now()))
        c.commit()
    except Exception:
        pass
