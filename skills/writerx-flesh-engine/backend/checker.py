# -*- coding: utf-8 -*-
"""checker.py —— 改写稿的语义硬校验（把施工图里承诺过、却从未执行的红线变成代码）。

为什么要有它：
  · 9136 的施工图每张都写着「硬红线（写完会过一遍脚本，超了返工）」——
    但 fleshout 从来没跑过任何脚本：marker_metrics 只产 dens/dlg/shot 三个数字，
    没有任何一条红线被判定过。这条承诺一直是空的。
  · 字数、分段、荤词密度只能证明「写了多少」，不能证明「动作连不连、位置跳不跳、
    因果断没断」。而后者正是主人反复说的「还是一镜到底 / 镜头有了但动作是断的」。

本模块只做**可复现的规则判定**（不调模型），给 pipeline 返回违规清单：
  · 被判定违规 → 带清单打回重写（模型知道具体哪儿错了，改得动）；
  · 通过 → 才允许落盘。
规则全部来自施工图自己的硬红线 + 动作连续性，不凭空发明口味标准。
"""
import re

# 施工图硬红线里的「同一动作动词 ≤2 次」：只统计明显的身体/位移动词，避免误伤常用字。
_VERBS = ('摁在', '按在', '压在', '推到', '抵在', '抱起', '抱起来', '翻过', '架起', '分开腿',
          '抬腿', '跪下', '跨坐', '坐上去', '贴在', '靠着', '抵住', '顶进', '插入', '抽出',
          '退出', '拔出', '套弄', '揉', '掐', '捏', '抓', '按住', '扯', '撕', '掀', '褪',
          '解扣', '亲吻', '咬', '舔', '含住', '吮')

# 「抽出类动词」：施工图原话「只进不出是最常见死法」
_EXIT = ('抽出', '退出', '拔出', '退出', '放开', '松开', '离开', '起身', '抽出', '滑出',
         '射', '喷', '流下', '滴')

# 段尾升华/总结（主人反复否掉的写法）
_SUBLIME = ('仿佛', '似乎明白', '终于明白', '这就是', '从此', '原来', '算是', '注定',
            '像是要', '无声地诉说', '定格')

_SENT = re.compile(r'[^。！？!?…\n]{8,}')
_QUOTE = re.compile(r'[「“"]([^」”"]{1,200})[」”"]')


def _bigrams(s):
    s = re.sub(r'[^\u4e00-\u9fff]', '', s or '')
    return {s[i:i + 2] for i in range(max(0, len(s) - 1))}


def stats(expanded):
    """量三个指标。

    ★ 2026-11-03 修（实测误判）：旧版把「只要这一行里出现引号」就算一整行对白，
    于是「三百字动作描写里夹一句『嗯』」也记成 1 行对白。4 段都这样 → 判定 100%，
    整段被打回（真实记录：03:15:43 dialogue_heavy:对白行占 100%）。
    正文里对话本来就必须夹在动作里，按「行」统计必然虚高，所以改成按**字数**：
      quoted_ratio  = 引号内字数 / 全文字数        ← 真正的台词占比，判红用它
      tight_ratio   = 台词字数≥该行 50% 的行占比   ← 纯台词段占比，判红用 max()
    旧字段 dlg_line_ratio 保留，只为兼容台账里已有数据，不再参与判定。
    """
    t = expanded or ''
    lines = [x for x in t.split('\n') if x.strip()]
    dlg_lines = [x for x in lines if ('「' in x or '“' in x or '"' in x)]
    tight = 0
    for x in lines:
        q = sum(len(m) for m in _QUOTE.findall(x))
        if q and q >= max(1, len(re.sub(r'\s', '', x))) * 0.5:
            tight += 1
    quoted = sum(len(m) for m in _QUOTE.findall(t))
    body = max(1, len(re.sub(r'\s', '', t)))
    return {'words': len(re.sub(r'\s', '', t)),
            'segs': len(lines),
            'dlg_lines': len(dlg_lines),
            'dlg_line_ratio': round(len(dlg_lines) / max(1, len(lines)), 3),
            'tight_ratio': round(tight / max(1, len(lines)), 3),
            'quoted_ratio': round(quoted / body, 3)}


def check(expanded, plan=None, level=2, target=0):
    """返回 {'violations':[{code,msg,hint}], 'stats':{...}}；空 violations = 通过。"""
    t = expanded or ''
    st = stats(t)
    v = []

    # ① 拍覆盖：施工图上排的每一拍，正文里能不能找到它的动作痕迹。
    if plan and plan.get('beats'):
        beats = plan['beats']
        miss = []
        for b in beats:
            toks = _bigrams(b.get('action') or '') | _bigrams(b.get('reaction') or '')
            if toks and not any(x in t for x in toks):
                miss.append('第%d拍(%s)' % (b.get('i'), (b.get('name') or '—')))
        allow = max(0, int(len(beats) * 0.3))
        if len(miss) > allow:
            v.append({'code': 'beat_missing',
                      'msg': '施工图 %d 拍里有 %d 拍没写出来：%s' % (len(beats), len(miss),
                                                            '、'.join(miss[:5])),
                      'hint': '按施工图顺序把缺的拍补上，每拍都要有具体动作与对方反应；'
                              '不许用一句概括代替整拍。'})

    # ② 对白占比（硬红线 ≤40%，**按字数算**，见 stats() 里的说明）
    _dlg = max(st['quoted_ratio'], st['tight_ratio'])
    if st['words'] >= 150 and _dlg > 0.40:
        v.append({'code': 'dialogue_heavy',
                  'msg': '对白占 %.0f%%（台词 %d 字 / 全文 %d 字，红线 ≤40%%）'
                         % (_dlg * 100, round(st['quoted_ratio'] * st['words']), st['words']),
                  'hint': '把部分台词改成动作与身体反应；对话只保留推动情节的那几句。'})

    # ③ 同一动作动词 ≤2 次
    worst, worst_n = '', 0
    for w in _VERBS:
        n = t.count(w)
        if n > worst_n:
            worst, worst_n = w, n
    if worst_n > 3:
        v.append({'code': 'verb_repeat',
                  'msg': '动作词「%s」出现 %d 次（红线 ≤2，最多容忍 3）' % (worst, worst_n),
                  'hint': '同一个动作只能重复两次；第三次起换变量（换手/换角度/换施力点/换对象）。'})

    # ④ 抽出类动词（档 2/3 必须有；「只进不出」是施工图点名的最常见死法）
    if level >= 2 and len(t) > 300 and not any(w in t for w in _EXIT):
        v.append({'code': 'no_exit',
                  'msg': '全段没有一次抽出/退出/释放类动作（档%d 必须有）' % level,
                  'hint': '写清退出来那一刻：谁先退、退到哪、留下什么。'})

    # ⑤ 段尾升华
    tail = (t.strip().split('\n')[-1] if t.strip() else '')[-60:]
    if any(w in tail for w in _SUBLIME):
        v.append({'code': 'ending_sublime',
                  'msg': '结尾停在总结/升华句：%s' % tail[-24:],
                  'hint': '把最后一句改成具体动作或物件上，不要解释意义。'})

    # ⑥ 复读：同一句 8 字以上重复出现
    seen, dup = {}, []
    for s in _SENT.findall(t):
        s2 = s.strip()
        if len(s2) < 8:
            continue
        seen[s2] = seen.get(s2, 0) + 1
        if seen[s2] == 2:
            dup.append(s2[:16])
    if dup:
        v.append({'code': 'repeat_sentence',
                  'msg': '整句复读：%s' % '／'.join(dup[:3]),
                  'hint': '重复的句子删掉或改写，换成新的观察角度。'})

    # ⑦ 点号污染：模型为了躲过滤会在词中间插「.」（实测「右边.乳房」「.乳头」）——
    #    这既不是原文风格，也会让正文读起来像乱码，必须拦。
    dirty = re.findall(r'[\u4e00-\u9fff][.·・][\u4e00-\u9fff]', t)
    if dirty:
        v.append({'code': 'dot_pollution',
                  'msg': '词中间被插入点号 %d 处（如「%s」）' % (len(dirty), dirty[0]),
                  'hint': '正文里不许出现分隔点，直接连写：乳头、乳房、小穴。'})

    # ⑧ 该有台词却没有（档 2/3 的档位令原本就要求 2-4 句办事的对话，旧逻辑从不核）
    if level >= 2 and st['words'] >= 600 and st['dlg_lines'] == 0:
        v.append({'code': 'no_dialogue',
                  'msg': '全段没有一句台词（档%d 要求 2-4 句）' % level,
                  'hint': '补 2-4 句办事的短台词：要求、讨价、命令、嘴硬、抱怨，不要交代关系的说明句。'})

    # ⑦ 注水：浅档写超预算（档 0/1 只该点到即止）
    # ★ 2026-11-03 修（实测互相打架）：pipeline 现在按档位给「字数下限」并要求必须写够，
    #   这里却按 1.7 倍判注水 —— 档1 目标 800，模型写 1442（下限 680 的两倍，很正常），
    #   判 1360 就超了，于是「写少了打回、写够了也打回」，整段永远过不去
    #   （真实记录：03:21:07 semantic-check viol=[inflated]）。上限放到 2.4 倍且至少留 600 字余量。
    if target and level <= 1 and st['words'] > max(target * 2.4, target + 600):
        v.append({'code': 'inflated',
                  'msg': '档%d 写了 %d 字，超预算 %d 字的 1.7 倍' % (level, st['words'], target),
                  'hint': '删掉重复铺陈，只留最有力的两三个镜头；浅档不靠字数取胜。'})

    return {'violations': v, 'stats': st, 'beats': len((plan or {}).get('beats') or [])}


def summarize(res):
    """把违规清单压成一行，供 stage_events / 界面显示。"""
    vs = (res or {}).get('violations') or []
    if not vs:
        return 'ok'
    return '；'.join('%s:%s' % (x['code'], x['msg']) for x in vs[:4])
