# -*- coding: utf-8 -*-
"""场景推理器（9136）桥：把 FleshOut 识别出的场景类别翻译成一张「施工图」。

链路：stage3 出 marker（categoryId/categoryName/expandDescription）
      → 本模块映射成 9136 的 type/rel/stage/where/temp/goal/level
      → GET /api/inject 拿纯文施工图（骨架+落点+变形+红线+自查）
      → stage4 把施工图插进扩写指令（替换模型自己脑补的位置）。

设计原则：
  · 9136 挂了/超时 → 返回 None，pipeline 照旧走模板，绝不阻塞整本书；
  · 同一组参数只请求一次（本章内多个 marker 参数不同则各取一张，骨架自然轮换）；
  · 不猜题材：映射表只按语义关键词，认不出就归到最泛的 tension/full。
"""
import json
import re
import socket
import threading
import urllib.parse
import urllib.request

BASE = 'http://127.0.0.1:9136'
TIMEOUT = 6.0
_cache = {}
_clock = threading.Lock()

# FleshOut 类别 → 9136 场景 type（按 id 片段与名称关键词双重匹配）
TYPE_RULES = [
    (('gaze', 'peek', '窥', '视', '盯', '看'), 'peek'),
    (('public', 'secret', '公开', '隐秘', '场合', '地铁', '公车', '车'), 'public_secret'),
    (('hand', 'touch', 'contact', '接', '触', '碰', '摸'), 'private_contact'),
    (('kiss', '唇', '吻', '亲'), 'kiss'),
    (('bath', 'wash', '洗澡', '浴', '清洗', '沐浴'), 'bath'),
    (('dress', 'cloth', '换装', '衣', '制服', '装束'), 'dress'),
    (('massage', '按摩', '推拿', '揉'), 'massage'),
    (('drink', 'tipsy', '醉', '酒', '醺'), 'tipsy'),
    (('sleep', 'bed', '同床', '睡', '就寝', '留宿'), 'bed_share'),
    (('feed', '喂', '喂食'), 'feeding'),
    (('warm', '体温', '取暖', '寒'), 'share_warmth'),
    (('after', '事后', '余韵', '收拾'), 'after_wash'),
    (('role', 'play', '扮演', '模仿', '游戏'), 'roleplay'),
    (('command', 'power', '胁迫', '权力', '命令', '主仆', '支配'), 'command'),
    (('status', 'identity', '身份', '地位', '展示'), 'status_display'),
    (('tension', 'confront', '对峙', '张', '僵', '角力'), 'tension'),
    (('embrace', 'hug', '抱', '怀抱'), 'embrace'),
    (('near', 'alone', '靠近', '独处', '同室', '距离'), 'touch'),
    (('sex', 'intercourse', '正戏', '性交', '做爱', '高潮', '插入', '完'), 'full'),
]

# 场所（where）：按 expandDescription/正文关键词。顺序即优先级 —— 具体的房间名必须
# 排在"公开/半公开"前面，否则「浴室」会被别的场景词吞掉（实测过一次：洗澡戏被判成车内）。
WHERE_RULES = [
    (('浴室', '卫生间', '淋浴', '花洒', '浴缸', '洗澡水', '洗手台', '浴巾'), '浴室'),
    (('办公室', '工位', '公司', '会议室', '加班'), '办公室'),
    (('卧室', '床上', '被', '床单', '枕头', '房间', '屋', '家'), '床上'),
    (('出租车', '公交', '地铁', '驾驶座', '后座', '车内', '车里', '车上'), '车内'),
    (('走廊', '门口', '楼道', '阳台', '电梯', '候'), '半公开'),
    (('教室', '舞台', '餐厅', '店里', '街上', '人群', '聚'), '公开'),
]

# 关系（rel）与阶段（stage）
REL_RULES = [
    # ★ 2026-10-31 补：9136 原本没有 father_daughter，桥就把所有亲属兜到 stranger，
    #   等于把最强的禁忌轴整根丢掉 —— 骨架/变形/基线全按"陌生人"算，写出来当然千篇一律。
    #   顺序 = 从最具体到最泛，先命中先用。继亲、姻亲必须排在直系前面，否则"继父"会被父女吞掉。
    (('继父', '后爸', '后爹', '养父'), 'step_father_daughter'),
    (('继母', '后妈', '养母'), 'step_mother_son'),
    (('公公', '儿媳', '儿媳妇'), 'father_in_law_son'),
    (('小叔子', '嫂子', '弟媳', '兄嫂'), 'brother_in_law'),
    (('舅舅', '舅妈', '叔叔', '侄女', '甥女', '外甥女'), 'uncle_niece'),
    (('房东', '房客', '租客', '租户'), 'landlord_tenant'),
    (('债主', '欠债', '讨债', '抵押'), 'creditor_debtor'),
    (('医生', '大夫', '病人', '患者', '护士'), 'doctor_patient'),
    (('教练', '学员', '徒弟', '师父'), 'coach_student'),
    (('父女', '爸爸', '父亲', '爹'), 'father_daughter'),
    (('母子', '母亲', '妈妈'), 'mother_son'),
    (('母女',), 'mother_daughter'),
    (('兄妹', '姐弟', '哥哥', '妹妹', '弟弟', '姐姐'), 'sibling'),
    (('岳母', '丈母娘', '婆婆'), 'mother_in_law'),
    (('岳父',), 'father_in_law'),
    (('小姨子', '妻妹'), 'sister_in_law'),
    (('主仆', '奴', '婢', '佣人', '女仆', '主人'), 'master_servant'),
    (('上司', '下属', '老板', '领导', '总', '经理', '客户'), 'boss'),
    (('老师', '教授', '师生', '导师', '学生'), 'teacher'),
    (('同事', '同学', '朋友', '闺蜜', '兄弟'), 'colleague'),
    (('妻', '夫妻', '情侣', '恋人', '男女朋友', '老公', '老婆'), 'couple'),
    (('情人', '偷情', '出轨', '小三', '幽会'), 'lover'),
    (('陌生', '初次', '第一次见'), 'stranger'),
]
STAGE_RULES = [
    (('陌生', '刚认识', '初见'), '陌生'),
    (('确立', '在一起', '已婚', '情侣关系'), '已确立'),
    (('暧昧', '挑明', '还没', '未挑明', '试探'), '暧昧'),
    (('熟', '认识', '同事', '同学', '朋友'), '熟人'),
    (('背叛', '破裂', '质变', '崩溃'), '质变后'),
]

LEVEL_WORDS = {  # expandDescription 里的强度档直接采信
    '1': 1, '2': 2, '3': 3,
    '暗示': 0, '留白': 0, '边缘': 1, '半露骨': 1, '露骨': 2, '全露骨': 3, '极致': 3,
}


def _norm(s):
    return re.sub(r'\s+', '', str(s or ''))


def map_type(cid, cname):
    """categoryId / categoryName → 9136 场景 type。认不出 → full。"""
    hay = _norm(cid).lower() + '|' + _norm(cname)
    for keys, t in TYPE_RULES:
        for k in keys:
            if k in hay:
                return t
    return 'full'


def infer_axes(marker, summary, content_head):
    """从 marker.expandDescription + 章摘要 + 正文开头，推出 inject 参数。"""
    ed = _norm(marker.get('expandDescription') or '')
    cname = _norm(marker.get('categoryName') or '')
    sm = _norm(summary or '')[:400]
    head = _norm(content_head or '')[:600]
    probe_w = ed + cname + head
    probe_r = ed + cname + sm + head

    where = '私密'
    for keys, w in WHERE_RULES:
        if any(k in probe_w for k in keys):
            where = w
            break

    rel = 'couple'
    for keys, r_ in REL_RULES:
        if any(k in probe_r for k in keys):
            rel = r_
            break

    stage = '暧昧'
    for keys, s in STAGE_RULES:
        if any(k in probe_r for k in keys):
            stage = s
            break

    # 强度档：expandDescription 里「｜2｜」这种位置最可靠
    level = 2
    m = re.search(r'[｜|]\s*([0-3])\s*[｜|]', ed)
    if m:
        level = int(m.group(1))
    else:
        for k, v in LEVEL_WORDS.items():
            if k in ed:
                level = v
                break

    # 情绪温度：由强度与禁令词推
    temp = min(3, max(0, level))
    if any(k in ed for k in ('压抑', '克制', '不敢', '忍')):
        temp = max(0, temp - 1)

    # 目标：留悬念 or 给满足（看收束方式那句）
    goal = '给满足'
    tail = ed[-60:]
    if any(k in tail for k in ('打断', '停住', '门外', '电话', '未', '中断', '离开')):
        goal = '留悬念'
    elif any(k in tail for k in ('关系', '挑明', '答应', '承认')):
        goal = '推进关系'

    # ★ 2026-10-31 补：原来只发 7 个参数，9136 的 crowd/exposure/partner_stance
    #   三根轴永远停在默认值 —— 那就是"每场戏长得一样"的直接原因之一。
    crowd = 'solo'
    if any(k in cname + ed for k in ('多人', '轮着', '群', '几个人', '三男', '两男')):
        crowd = 'one_many'
    exp = 'closed'
    if where in ('公开', '车内', '半公开'):
        exp = 'half' if where == '半公开' else 'seen'
    stance = 'none'
    if any(k in probe_r for k in ('丈夫', '她老公', '她妈', '岳', '妻', '瞒着', '不知道')):
        stance = 'unaware'
    if any(k in probe_r for k in ('偷看', '看见', '目睹', '被发现', '撞见')):
        stance = 'suspicious'

    return {'type': map_type(marker.get('categoryId') or '', cname),
            'rel': rel, 'stage': stage, 'where': where,
            'temp': temp, 'goal': goal, 'level': level,
            'crowd': crowd, 'exposure': exp, 'partner_stance': stance}


def alive(timeout=0.8):
    try:
        s = socket.create_connection(('127.0.0.1', 9136), timeout)
        s.close()
        return True
    except OSError:
        return False


def blueprint(p):
    """GET /api/inject → 施工图纯文本；任何异常返回 None（调用方须容 None）。"""
    q = urllib.parse.urlencode([(k, p[k]) for k in
                                ('type', 'rel', 'stage', 'where', 'temp', 'goal', 'level',
                                 'crowd', 'exposure', 'partner_stance') if k in p])
    key = q
    with _clock:
        if key in _cache:
            return _cache[key]
    try:
        with urllib.request.urlopen(BASE + '/api/inject?' + q, timeout=TIMEOUT) as r:
            txt = r.read().decode('utf-8', 'replace')
        if len(txt) < 200 or '施工图' not in txt[:120]:
            return None
        # 施工图里若引用了具体称谓（公/婆/老师…），桥不背这个责任：原样透传，
        # 因为通用模板不含题材规则，题材由类别要求控制。
        with _clock:
            _cache[key] = txt
        return txt
    except Exception:
        return None


def plan(marker, summary='', content_head=''):
    """一步到位：marker → (参数, 施工图|None)。"""
    if not alive():
        return None, None
    p = infer_axes(marker, summary, content_head)
    return p, blueprint(p)


_GOALS = ('给满足', '留悬念', '推进关系', '埋伏笔')


def skel_name(txt):
    """从施工图首行区里抠出骨架名（『## 本场：三叠递进』）。"""
    if not txt:
        return ''
    m = re.search(r'##\s*本场：(\S+)', txt)
    return m.group(1) if m else ''


def blueprint_seed(params, idx, avoid_names=()):
    """同章第 2、3 个 marker 参数撞车时换一张骨架：
    依次换 goal / temp，取第一张骨架名不在 avoid_names 里的施工图。"""
    if idx <= 0 or not params:
        return params, blueprint(params)
    tried = set(avoid_names)
    base = dict(params)
    for goal in _GOALS:
        for dt in (0, 1):
            p = dict(base)
            p['goal'] = goal
            p['temp'] = min(3, max(0, base['temp'] + dt))
            bp = blueprint(p)
            nm = skel_name(bp)
            if bp and nm and nm not in tried:
                return p, bp
    return base, blueprint(base)
