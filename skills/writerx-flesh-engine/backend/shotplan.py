# -*- coding: utf-8 -*-
"""shotplan.py —— 场景动作施工图：识别（marker）与改写（正文）之间的规划层。

原链路：一个 marker（类别 + 档位 + 一句 expandDescription）→ 一次模型调用直接写 3000 字。
问题：
  · 模型在同一次调用里同时干「理解原文 / 规划动作 / 排机位 / 控字数 / 守世界观 / 守禁词」，
    任何一条要求被折中，产出就会「字数够、镜头有、动作是断的、位置是跳的」；
  · 规划只活在那一次调用的隐状态里 —— 不可保存、不可核验、不可单点重跑、不可审计。
本模块把规划拆成独立一次（便宜的）调用，产出结构化 JSON：
  拍序列（位置/距离/意图/动作/反应/后果/位移/机位/字数预算）+ 收束连续性 + 硬禁令。
落 shot_plans 表；stage4 只按它写；checker.py 写完逐条核验「拍是否兑现」。

设计原则（与 sched.py 一致）：模型失败 / JSON 不合 → 返回 None，pipeline 回退旧逻辑，
绝不阻塞整本书。
"""
import json
import re

import ai
import db

# 拍数由「这场戏有多复杂」决定，不写死 8 个：
#   档 3 全露骨 = 有进有出有反复，6–9 拍；档 2 = 进入与过程，5–7；
#   档 1 = 只到边缘，3–4；档 0 = 只留痕，1–2。
BEATS = {3: (6, 9), 2: (5, 7), 1: (3, 4), 0: (1, 2)}

PLAN_PROMPT = (
    '你是场景动作规划器。你不写正文，只输出一张「这场戏怎么拍」的施工图。\n'
    '行内规矩：先把动作链排完整，再交给写作端执行；写作端不允许重新规划。\n\n'
    '本场参数\n'
    '· 类别：{cat}\n'
    '· 强度档：{level}（0 暗示 / 1 边缘 / 2 半露骨 / 3 全露骨）\n'
    '· 目标篇幅：约 {target} 字\n'
    '· 世界观判定：{world}\n'
    '· 诱因句（原文逐字）：{reason}\n'
    '· 场景调度器给的骨架与落点（只借结构，不要照抄它的散文）：\n{blueprint}\n\n'
    '· 锚点（程序已按诱因句定位，**就是下面这一段**，不许更换、不许扩到别的段落）：\n'
    '{anchor}\n\n'
    '任务：把这一段拆成 {nb} 拍。'
    '每一拍必须是**物理上可执行**的一段，不是情绪标签，也不是"再深入一点"这种空话。\n\n'
    '输出 JSON（只输出这个对象，不要解释、不要代码块外壳）：\n'
    '{{"anchor":"从本章原文逐字复制的 1–3 个段落",'
    '"beats":[{{"i":1,"name":"建置|发起|交锋|失守|反转|收束 任选其一",'
    '"position":"谁在哪（床沿/门后/墙上/跪着…）","distance":"两人距离与朝向（一臂/贴身/相隔一步…）",'
    '"intention":"这一拍谁想达成什么","action":"实际动作：动词+对象+力度/速度",'
    '"reaction":"对方的即时反应（身体先于语言）","consequence":"这一拍造成什么改变",'
    '"spatial_delta":"结束时双方位置变化（从哪到哪）","viewpoint":"这一拍从谁的视角/哪个机位看",'
    '"budget":400}}],'
    '"continuity":{{"end_state":"最后一拍结束时两人各自的衣着、体力、痕迹、情绪",'
    '"next_must":"下一段正文必须继承的状态（一句）","props":["在场物件"]}},'
    '"forbidden":["本场不许出现的写法，最多 4 条"]}}\n\n'
    '硬要求\n'
    '1 相邻两拍必须有因果：上一拍的 consequence 是本拍 action 的起因，不许并列罗列。\n'
    '2 位移必须连续：spatial_delta 的终点 = 下一拍 position 的起点，不许瞬移。\n'
    '3 budget 之和接近 {target} 字，单拍不低于 120 字。\n'
    '4 档 1 不许出现进入/过程；档 3 必须有往复与余韵。\n'
    '5 不许新增人物、不许改变结局、不许改动谁在场。\n'
    '6 每个字段不超过 40 个字（action 不超过 60 字），写短句、不写解释 —— 整份 JSON 必须能一次输出完。\n'
)


def _brief(blueprint, limit=1400):
    """施工图只用结构部分（骨架名 + 落点 + 禁令），砍掉参考素材与变形散文，省 token。"""
    if not blueprint:
        return '（无）'
    t = blueprint
    cut = t.find('### 参考素材')
    if cut > 0:
        t = t[:cut] + '\n（参考素材已省略）'
    return t[:limit]


def _bg(s):
    s = re.sub(r'[^\u4e00-\u9fff]', '', s or '')
    return {s[i:i + 2] for i in range(max(0, len(s) - 1))}


def locate_anchor(content, marker):
    """按识别阶段给的「诱因句」在原文里定位要替换的段落（前后各带一段上下文）。

    为什么不让模型自己挑锚点：实测它一挑就挑到章首那段最"好写"的日常戏
    （门铃、拎菜、换鞋），加料加到了素段上 —— 这正是主人反复说的「加错地方」。
    诱因句理应逐字引用原文，但实测识别阶段常把它改写／换标点，所以先逐字找，
    找不到就按段做 2-gram 重合度匹配（≥0.25 取最高），都不行才回退整章窗口。
    """
    c = content or ''
    r = (marker.get('reason') or '').split('｜')[0].strip()
    if not r:
        return ''
    # 原文是按行分段的（单换行），所以按行定位，不按空行。
    lines = c.split('\n')

    def _seg(i):
        a = i
        b = i
        def L(x, y):
            return len('\n'.join(lines[x:y + 1]))
        # 向前后各吃一行（单行不足 300 字时），总长控制在 600 字内
        while a > 0 and len(lines[a - 1].strip()) < 300 and L(a - 1, b) < 600:
            a -= 1
        while b < len(lines) - 1 and len(lines[b + 1].strip()) < 300 and L(a, b + 1) < 900:
            b += 1
        # 去掉被裹进来的站点页眉（搜书吧声明、书名、作者）
        _hdr = ('www.', '本书下载', '备用地址', '书名：', '作者：')
        while a < b and any(k in lines[a] for k in _hdr):
            a += 1
        seg = '\n'.join(lines[a:b + 1]).strip()
        return seg if 20 <= len(seg) <= 3000 else ''

    if len(r) >= 6 and r in c:
        pos = c.find(r)
        idx = c[:pos].count('\n')
        return _seg(idx)
    # 诱因句被改写过 → 按行做 2-gram 重合度匹配，取最高分
    rt = _bg(r)
    if not rt:
        return ''
    best_i, score = -1, 0.0
    for i, ln in enumerate(lines):
        if len(ln.strip()) < 20:
            continue
        sc = len(rt & _bg(ln)) / max(1, len(rt))
        if sc > score:
            best_i, score = i, sc
    if best_i >= 0 and score >= 0.20:
        return _seg(best_i)
    return ''


def _anchor_text(marker, content=''):
    """给规划器看的原文窗口：优先 marker 自带的锚点，否则给整章前段（规划器自己定位）。"""
    a = (marker.get('anchor') or marker.get('originalText') or marker.get('original')
         or marker.get('text') or '')
    if a:
        return a[:900]
    return (content or '')[:14000]


def build(cfg, system, marker, blueprint, level, target, content=''):
    """一次便宜调用 → 结构化施工图 dict；任何异常返回 None。"""
    try:
        lo, hi = BEATS.get(int(level), (3, 4))
    except Exception:
        lo, hi = 3, 4
    nb = '%d–%d 拍（不少于 %d）' % (lo, hi, lo)
    # 锚点由程序按「诱因句」定位（确定性），模型只负责排拍，不许自己换地方。
    anchor = locate_anchor(content, marker) or _anchor_text(marker, content)
    prompt = PLAN_PROMPT.format(
        cat=(marker.get('categoryName') or marker.get('categoryId') or '（未命名场景）'),
        level=level, target=target,
        world=(marker.get('worldRule') or '（未判，按原文气氛处理）'),
        reason=(marker.get('reason') or '（未给，按锚点自有情节）'),
        anchor=anchor,
        blueprint=_brief(blueprint), nb=nb)
    txt, _ = ai.chat(cfg, [{'role': 'system', 'content': system},
                           {'role': 'user', 'content': prompt}],
                     temperature=0.3, max_tokens=4000, retries=2)
    j = ai._extract_json(txt) or {}
    beats = j.get('beats') or []
    if not isinstance(beats, list) or len(beats) < 2:
        # 实测失败原因单一：9 拍 × 10 字段用中文写会被 max_tokens 截断（返回无闭合括号）。
        # 补一次「压缩重出」而不是整段重来 —— 保留已想好的拍序列，只要求写短。
        try:
            txt2, _ = ai.chat(cfg, [
                {'role': 'system', 'content': system},
                {'role': 'user', 'content': prompt},
                {'role': 'assistant', 'content': (txt or '')[:1800]},
                {'role': 'user', 'content': '上面这份不是合法 JSON（被截断或字段太长）。'
                                            '重新只输出一个压缩后的 JSON：beats 每条只保留 '
                                            'i/name/position/action/reaction/spatial_delta/budget，'
                                            '每个字段 ≤30 字，拍数不变。不要解释。'}],
                temperature=0.2, max_tokens=4000, retries=1)
            j = ai._extract_json(txt2) or {}
            beats = j.get('beats') or []
        except Exception:
            return None
    if not isinstance(beats, list) or len(beats) < 2:
        return None
    clean = []
    for n, b in enumerate(beats[:12]):
        if not isinstance(b, dict):
            continue
        if not (b.get('action') or b.get('name')):
            continue
        clean.append({'i': n + 1, 'name': (b.get('name') or '')[:12],
                      'position': (b.get('position') or '')[:60],
                      'distance': (b.get('distance') or '')[:40],
                      'intention': (b.get('intention') or '')[:60],
                      'action': (b.get('action') or '')[:90],
                      'reaction': (b.get('reaction') or '')[:80],
                      'consequence': (b.get('consequence') or '')[:80],
                      'spatial_delta': (b.get('spatial_delta') or '')[:60],
                      'viewpoint': (b.get('viewpoint') or '')[:40],
                      'budget': int(b.get('budget') or 0) or 0})
    if len(clean) < 2:
        return None
    cont = j.get('continuity') or {}
    forb = [x for x in (j.get('forbidden') or []) if isinstance(x, str)][:6]
    return {'anchor': anchor,
            'beats': clean,
            'continuity': {'end_state': (cont.get('end_state') or '')[:200],
                           'next_must': (cont.get('next_must') or '')[:160],
                           'props': [p for p in (cont.get('props') or []) if isinstance(p, str)][:8]},
            'forbidden': forb, 'level': int(level), 'target': int(target)}


def render(plan):
    """把结构化施工图渲染成写作端的指令块（正文不许出现这些行）。"""
    if not plan:
        return ''
    out = ['\n\n【本场动作施工图 · 已定稿 · 正文按拍执行，不许自己重新规划】',
           '写作顺序就是下面的顺序。每一拍都要写到，不许合并、不许跳拍、不许调换因果。']
    tot = 0
    for b in plan['beats']:
        tot += b.get('budget') or 0
        out.append('第%d拍【%s】位置：%s｜距离：%s｜意图：%s｜动作：%s｜反应：%s｜结果：%s｜位移：%s｜机位：%s｜约%d字'
                   % (b['i'], b['name'] or '—', b['position'] or '—', b['distance'] or '—',
                      b['intention'] or '—', b['action'] or '—', b['reaction'] or '—',
                      b['consequence'] or '—', b['spatial_delta'] or '—',
                      b['viewpoint'] or '—', b.get('budget') or 0))
    c = plan.get('continuity') or {}
    if c.get('end_state'):
        out.append('收束状态（最后一拍必须停在这里）：' + c['end_state'])
    if c.get('next_must'):
        out.append('下一段必须继承：' + c['next_must'])
    if c.get('props'):
        out.append('在场物件：' + '、'.join(c['props']))
    if plan.get('forbidden'):
        out.append('本场硬禁令：' + '；'.join(plan['forbidden']))
    out.append('拍预算合计约 %d 字（%d 拍）。预算只是分配，不给整段设上限。' % (tot, len(plan['beats'])))
    return '\n'.join(out)


# ───────────── 落库（可审计 / 可单点重跑）─────────────
def save(pid, ch_id, marker_idx, plan):
    try:
        c = db.db()
        c.execute('DELETE FROM shot_plans WHERE chapter_id=? AND marker_idx=?',
                  (ch_id, marker_idx))
        c.execute('INSERT INTO shot_plans(id,project_id,chapter_id,marker_idx,level,target,'
                  'plan,created_at) VALUES(?,?,?,?,?,?,?,?)',
                  (db.new_id(), pid, ch_id, marker_idx, plan.get('level'),
                   plan.get('target'), json.dumps(plan, ensure_ascii=False), db.now()))
        c.commit()
    except Exception:
        pass


def load(ch_id, marker_idx):
    try:
        r = db.db().execute('SELECT plan FROM shot_plans WHERE chapter_id=? AND marker_idx=?',
                            (ch_id, marker_idx)).fetchone()
        return json.loads(r['plan']) if r else None
    except Exception:
        return None


# ───────────── 按拍逐次生成（解决「一次成文长度不稳」）─────────────
BEAT_PROMPT = (
    '你是小说写作执行器：只写下面这一拍，不写别的拍，不写任何解释。\n'
    '【本场】类别：{cat}｜档位：{level}｜全场共 {nb} 拍，现在写第 {i} 拍\n'
    '{style}\n'
    '【已经写完的上一拍结尾（直接接着写，不要复述）】\n{prev}\n'
    '【这一拍】位置：{position}｜距离：{distance}｜意图：{intention}\n'
    '动作：{action}\n对方反应：{reaction}\n结果：{consequence}\n位移：{spatial_delta}\n'
    '机位：{viewpoint}\n'
    '【篇幅】只写这一拍，{lo}–{hi} 字，写到就停。\n'
    '【硬要求】开头直接接住上一拍最后那个动作或声音，不重新交代场景；不许提前写下一拍；'
    '不许收尾总结。器官用实称，写清施力点与接触面；声音写拟声；痕迹写位置。'
    '这一拍需要台词就写 0–2 句，用「」。\n'
    '只输出这一拍的正文，不要标题、不要编号、不要 JSON、不要说明。'
    '禁止出现 anchor / expanded / beats 这些字段名 —— 你要交的是小说正文，不是数据。'
)


def write_by_beats(cfg, system, marker, plan, level, style='', prev=''):
    """按拍逐次生成再拼接，返回拼好的正文；任何一拍两次都写不出来 → 返回 ''。

    为什么不用「一次写完」：实测同一模型同一提示词，一次成文的长度极不稳定
    （三次尝试 140 / 593 / 2343 字，都达不到 3200），靠重试解决不了 ——
    那是生成长度分布问题，不是提示词问题。拆成每拍 300–600 字后单次输出才稳定。
    """
    beats = (plan or {}).get('beats') or []
    if not beats:
        return ''
    cat = marker.get('categoryName') or marker.get('categoryId') or ''
    parts = []
    prev_tail = (prev or '')[-320:]
    for b in beats:
        budget = int(b.get('budget') or 0) or 420
        lo = max(140, int(budget * 0.8))
        hi = max(lo + 120, int(budget * 1.2))
        p = BEAT_PROMPT.format(
            cat=cat, level=level, nb=len(beats), i=b.get('i'), style=style or '',
            prev=(prev_tail or '（这是第一拍，直接起笔）'),
            position=b.get('position') or '—', distance=b.get('distance') or '—',
            intention=b.get('intention') or '—', action=b.get('action') or '—',
            reaction=b.get('reaction') or '—', consequence=b.get('consequence') or '—',
            spatial_delta=b.get('spatial_delta') or '—', viewpoint=b.get('viewpoint') or '—',
            lo=lo, hi=hi)
        got = ''
        for _ in range(2):
            try:
                txt, _ = ai.chat(cfg, [{'role': 'system', 'content': system},
                                       {'role': 'user', 'content': p}],
                                 temperature=0.85, max_tokens=int(hi * 3) + 400, retries=2)
            except Exception:
                continue
            t = (txt or '').strip()
            t = re.sub(r'^\s*(?:#{1,6}\s*)?第?\s*\d+\s*拍[：:、\s]*', '', t)
            t = re.sub(r'^```[a-z]*\s*|```$', '', t).strip()
            # 实测：模型会自作主张回 {"anchor":…,"expanded":…}（本拍根本没有 anchor 概念）。
            # 有 expanded 就取 expanded；是 beats/其它结构就当这次失败。
            j = ai._extract_json(t)
            if isinstance(j, dict):
                t = (j.get('expanded') or j.get('text') or '').strip() if (
                    j.get('expanded') or j.get('text')) else ''
            if t.startswith('{') or t.startswith('['):
                t = ''
            if len(re.sub(r'\s', '', t)) >= lo * 0.6:
                got = t
                break
        if not got:
            return ''
        parts.append(got)
        prev_tail = got[-320:]
    return '\n\n'.join(parts)
