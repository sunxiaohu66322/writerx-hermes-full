# -*- coding: utf-8 -*-
"""整理.py —— 知识库整理器主程序（挂本地 MoE 模型）。

【为什么这样设计 —— 全是实测推出来的，不是拍脑袋】

实测数据（2026-10-06，本机 llama.cpp 8080 / Qwen3.6-35B-A3B Q4）：
  · n_ctx = 32768, 中文 0.52 token/字
  · 冷启第一次调用 6.2 tok/s（模型加载），**热了之后 14.6 tok/s**
  · 一块 2440 token 输入 + 589 token 输出 = 40.3s
  · 最大的单个 md 是 196KB(79183字/34370 token)，切 2 块约 2.8 分钟
  · **一整本拆书产物的 md 要跑约 56 分钟**

三条设计决策，直接由上面的数字决定：

  1. **必须有单轮预算上限**（默认 45 分钟）—— 56 分钟跑不完，硬跑会跨过下一个凌晨
  2. **必须能断点续跑**（state.json 记进度）—— 跑不完的部分明天接着跑，不从头来
  3. **必须单飞锁**（.lock）—— 防上一轮没跑完、下一个凌晨又来一个，两个进程抢同一张卡

【为什么不做常驻程序】
  常驻进程崩了没人知道 —— 这正是 00-Wiki 那套当年死掉的方式（同步失败 14 天无人察觉）。
  改成"每天定点跑一次、跑完就退"，即使崩了，明天自己会重来，且**每次崩溃都落进告警**。

【退出码对照表（计划任务「上次结果」看的就是它，改这里之前先读）】

  0   正常（含"预算用尽、下次续跑"与"没有待整理的文件"）
  1   真故障：整理过程中有文件出错且没能完成
  2   模型不可用，且守卫也没能把它拉起来 —— 这才是需要人看的
  3   另有一轮正在跑（本次什么都没做）
  4   显卡被拆书占用，本轮让路（设计如此，不是故障）

  ⚠️ **3 与 4 必须与 1/2 分开** —— 任务每天 04:00 起每 10 分钟重试一次，
  第 1 轮常要跑 45 分钟，于是 04:10/04:20/04:30 那几次**必然**撞上"还在跑"。
  若把这种情况报成 1，计划任务里就会显示"连续失败三次"，把正常运行画成故障。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import traceback
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import 分块
import 提示词
import 校验
import 控制

# ---- 路径 ----
BASE = Path(__file__).parent
STATE = BASE / "state.json"
LOCK = BASE / ".lock"
LOG = BASE / "logs"
OUT = BASE / "产出"

WIKI = Path(r"G:\Users\Administrator\Documents\BaiduSyncdisk\obsidian\10-AI互动库\00-Wiki")
RAW = WIKI / "raw"
CONCEPTS = WIKI / "vicky" / "concepts"
MIRROR = WIKI / "hermes-mirror" / ".full"

# ---- 扫描范围（2026-10-07 主人指令：整个知识库都要整理）----
# 主人原话：「整个知识库都是需要整理的，那种几兆的那种小说就不需要整理，
#            其他的都是需要整理的，只有那些小说范文不需要整理」
VAULT = Path(r"G:\Users\Administrator\Documents\BaiduSyncdisk\obsidian")

# ★ 排除一：小说素材库整棵目录（2026-10-09 主人指令）
#   主人原话：「才发现我的小说素材库也在知识库，它现在在花大量的时间扫描我的素材库。
#             你看怎么把素材库作为不要扫描的东西？这个小说是小说内容应该是跟这个没关的吧？」
#   点名的两条路径 `二创实操目录` 与 `8----参考文献` **都是 `00-参考资料库` 的子目录**，
#   所以直接排父目录 = 超集，不必再来一轮。
#   为什么不逐条列子目录：该目录下还有 `标注`（范文批注）与 `种子库`（种子卡），
#   同属「小说素材」，逐条列会漏、以后再新建子目录又要改一次。
#   ⚠️ 上一版只排了 `8----参考文献` 一层 —— `二创实操目录`（含 560KB 的扩写版全本）
#      因此被整本塞进模型，这是主人这次发现的浪费来源。
#   ★ 排除二（同轮查出，才是真正的时间黑洞）：`小说写作\` 整棵
#   实测：`9-分割仓库\` 21 个文件 4.53MB —— 一本《调教影视界》被切成 20 个 117KB 的分卷，
#   每卷进模型要 3 块 × 600~900s ≈ 30~45 分钟；**21 卷 = 十几个小时全烧在小说正文上**
#   （07:05~07:44 的日志实测：`调教影视界_16.txt` / `_17.txt` 各 3 块，单块 577~864s）。
#   这是主人说的「花大量的时间扫描我的素材库」的真身 —— 与 `00-参考资料库` 不是同一处。
EXCLUDE_DIRS = [
    VAULT / r"04-------------个人生活\小说工厂\00-参考资料库",
    VAULT / r"04-------------个人生活\小说写作",
]
# ★ 排除二：产出的目标目录本身 + Obsidian 内部目录
#   —— 不排掉会「自己吃自己」：整理结果写进 concepts/，下一轮又把它当原料读回来。
SKIP_NAMES = {
    "00-Wiki", "vicky", "knowledge-index", "hermes-mirror",
    ".obsidian", ".trash", ".git", "node_modules",
}
# ★ 排除三：超大文件（主人说的「几兆的小说」）。2MB 以上一律不整理 ——
#   一来它们几乎全是整本小说原文，二来单文件几兆会把一轮预算整个吃光。
MAX_FILE_BYTES = 2 * 1024 * 1024

API = "http://127.0.0.1:8080/v1/chat/completions"
MODEL = "qwen3.6-35b"

# ---- 批次与方向（2026-10-07 主人指令：加时间戳，能按批次/方向整批撤）----
# 为什么这两个非得有、而且非得在**开跑时**定：
#   `created` 只精确到秒，**同一天跑的两次完全不同方向会被分不开** ——
#   光有时间戳撤不了"上周按老方向整的那一批"。批次号是把一次运行圈成一个单位，
#   方向标签是记下"当时按什么想法整的"。两者都事后补不回来，所以只能写的时候打。
# 由 main() 按 --direction / --batch 覆盖；不带参数时用下面的默认值。
DIRECTION = ""                                   # 方向标签，如 "手游运营"
BATCH = datetime.now().strftime("kb-%Y%m%d-%H%M%S")   # 批次号，main() 会重设
TPS_HOT = 14.6          # 实测热吞吐
BUDGET_MIN = 45         # 单轮上限（分钟）—— 整本要 56 分钟，所以必须能断点续跑
                        # ⚠️ 可用 `--budget <分钟>` 覆盖（夜间长跑用），见 main()
                        #    不改这个默认值：每天 04:00 那次仍按 45 分钟收工，
                        #    保证它不会跨进主人早上用电脑的时间。
#
# ★ 2026-10-08 主人重新定义了 04:00 那一轮该怎么跑：
#   「既定任务是每天 4 点钟它自动读，而且没有设置它的停止时间。就是如果我这边上班了，
#     我会手动把它停下来。没有停，他就持续在那边把整套数据流程跑着，不要让他停了。」
#
#   ⇒ 04:00 那轮**不再受 45 分钟限制**，而是一直跑到「没有待整理的文件」为止；
#     停止的唯一手段是主人在面板上按「⏸ 暂停」。
#   ⇒ 详见 SCHEDULED_BUDGET_MIN 与 main() 里 --budget 的解析。
SCHEDULED_BUDGET_MIN = 720

# ★ 运行中重扫间隔（2026-10-09 主人报「进度 106%」那一轮加的）
#   主人原话：「每天我这边会在知识库里面存各种不同的东西，而且还要扫描新的东西进去。」
#   一轮（04:00 起）最长跑 12 小时，而原先**只在开跑那一刻采一次文件清单** ——
#   于是白天新写进知识库的东西，要等下一轮（最长 12 小时后）才会被看见。
#   现在每 15 分钟重扫一次：新文件最迟 15 分钟进本轮队列，分母同步变大。
RESCAN_SEC = 15 * 60

# ★ 续跑标记：True = "我这一轮结束后还会有下一轮，别释放模型"。
#   只有 _chain_next() 会把它置 True（见那里的说明）。收尾时 main 的 finally 读它。
_CHAINING = False


class ModelDown(RuntimeError):
    """模型不可用（不是"这一块内容有问题"，是"模型整个没了"）。

    ★ 为什么要跟普通的 RuntimeError 分开：
      两者该做的事完全不同 ——
        · 内容是坏的（JSON 解析失败等）→ **跳过这一块，继续下一块**（一块白跑是小事）
        · 模型没了                   → **立刻停手去修模型**（继续跑 = 每个文件撞一次墙）
      不分开的话，模型全挂时程序会以为"只是这块内容不好"，然后 1147 个文件挨个撞过去。
      实测 14:55 那次就是这样：进程活着、面板显示"正在跑"、一片"模型调用失败"，
      但一个块都算不出来。**"看起来在跑"比"明显停了"更贵** —— 没人会去救。
    """


def log(msg: str, level: str = "INFO", alert: bool = False):
    """写日志。`alert=True` 才进告警文件（总控台弹窗读的就是它）。

    ⚠️ 2026-10-07 修正：原来 `level in ("ERROR","WARN")` **一律进告警**，
    于是"某条依据太短被丢弃""JSON 坏了一块"这类**正常运行中的小事**全被算成告警 ——
    实测一口气堆了 79 条，总控台首页就挂着"有 79 条历史告警"。

    **这等于把报警系统废掉**：真正要人看的事（模型挂了、任务丢了）会被淹没在这些噪声里，
    而主人的反应只会是"哦，又有一堆"—— 报警一旦被忽略，就等于没有报警。
    （这句话是这套系统存在的理由，写在 报警.py 的开头。）

    所以现在的判据是**"这事要不要人管"**，不是"日志级别"：
      · 需要人管（模型不可用、锁冲突、预算耗尽、整理出错）→ alert=True
      · 只是记录（某条被校验丢弃、单文件解析失败、跳过太短文件）→ alert=False，只进主日志
    """
    LOG.mkdir(exist_ok=True)
    line = f"[{datetime.now():%Y-%m-%d %H:%M:%S}] [{level}] {msg}"
    print(line, flush=True)
    with open(LOG / f"整理-{datetime.now():%Y%m%d}.log", "a", encoding="utf-8") as f:
        f.write(line + "\n")
    if alert or level == "ERROR":
        # 告警与主日志分开落盘，供管理端口与弹窗读取
        with open(BASE / "告警.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "ts": datetime.now().isoformat(timespec="seconds"),
                "level": level, "msg": msg,
            }, ensure_ascii=False) + "\n")


def load_state() -> dict:
    if STATE.exists():
        try:
            return json.loads(STATE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"done_files": {}, "total_entries": 0, "runs": 0}


def save_state(s: dict):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(STATE)          # 原子替换，防写一半崩


def call_model(messages, max_tokens=1200, retries=3, prompt_tokens=0):
    """调模型。失败重试，仍失败则抛 —— 不吞错（吞错就是 00-Wiki 那套的死法）。

    ⚠️ 超时**必须按输入规模算**，不能用固定值。
    实测：提示处理 56.5 tok/s，7000 token 的块光"读"就要 124 秒，加上生成可能到 200 秒；
    而最初写死 600s 的版本在 14570 token 的大块上仍然被卡住 —— 因为那时块太大。
    这里按 实测耗时 x 3 倍的余量给超时，既不会误杀慢请求，也不会永久挂死。
    """
    est = int(prompt_tokens / 56.5 + max_tokens / 14.4)   # 实测速率
    timeout = max(300, est * 3)
    body = json.dumps({
        "model": MODEL, "messages": messages, "temperature": 0.3,
        "max_tokens": max_tokens,
        "chat_template_kwargs": {"enable_thinking": False},   # 实测必带，否则 token 全烧在思考里
    }).encode()
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(API, data=body,
                                         headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                d = json.loads(r.read())
            return d["choices"][0]["message"]["content"]
        except Exception as e:
            last = e
            log(f"模型调用失败（第 {i+1}/{retries} 次，超时上限 {timeout}s）：{e}", "WARN", alert=True)
            time.sleep(5 * (i + 1))
    # ★ 抛 ModelDown 而不是普通 RuntimeError —— 上层据此"停手去修模型"，
    #   而不是把 1147 个文件挨个撞过去（见 ModelDown 的 docstring）。
    raise ModelDown(f"模型连续 {retries} 次调用失败：{last}")


def _revive_model() -> bool:
    """模型挂了就把它救回来。救不了返回 False。

    ★ 这是主人第 3 条那句「否则他就要想办法尝试去做其他的修复」的落点。

    【为什么先释放再拉起，而不是直接拉起】
      8080 常见的一种死法是"进程还在、但已经算不动了"（8GB 卡上显存被挤掉之后
      就是这样：进程活着、命令行查得到，敲 /health 却不响应）。
      这时直接调启动器会被它的**同实例守卫**挡住（看到已有 llama-server 就 exit 7），
      结果是"修了个寂寞"。所以顺序是：**先确定它真的死透，再起新的**。
      这也是 服务.py 的 _llama_act("restart") 一直在做的事，两处判据保持一致。
    """
    try:
        import 模型守卫
    except Exception as e:
        log(f"取不到模型守卫：{e}", "ERROR")
        return False
    # 第 1 步：确认真的没有可用实例（有就等它，不要盲目重启）
    ok, why = 模型守卫.probe()
    if ok:
        return True
    # 第 2 步：进程在但端口不通 → 半死状态，必须干掉重起
    if 模型守卫._running():
        log("8080 进程在但端口不通（半死）—— 先停掉再重起", "WARN")
        控制.model_release("半死，重启前的清理")
    # 第 3 步：拉起并等到真通
    ok, why = 模型守卫.ensure(log=log)
    log(f"救模型：{'成功' if ok else '失败'} —— {why}", "INFO" if ok else "ERROR")
    return ok


def health_check() -> tuple:
    """开跑前确认模型真的在。不在就不跑 —— 不猜、不假装。"""
    try:
        req = urllib.request.Request("http://127.0.0.1:8080/health")
        with urllib.request.urlopen(req, timeout=10) as r:
            d = json.loads(r.read())
        return d.get("status") == "ok", d.get("status", "unknown")
    except Exception as e:
        return False, str(e)


def collect_sources() -> list:
    """收集待整理的素材。**只读**，不改动任何源文件。

    2026-10-07 起范围从「00-Wiki 的两个子目录」扩到**整个 Obsidian 库**
    （主人指令）。排除项见文件头 EXCLUDE_DIRS / SKIP_NAMES / MAX_FILE_BYTES。
    """
    srcs = []
    # ① 主人手工丢进 raw/ 的原料（这是视频那套的入口）
    if RAW.exists():
        for p in RAW.rglob("*"):
            if p.is_file() and p.suffix.lower() in (".md", ".txt"):
                if p.name.startswith("_"):
                    continue
                srcs.append(("raw", p))
    # ② 101 拉回来的镜像（wiki 原文）—— 只读，且跳过索引类
    if MIRROR.exists():
        for p in MIRROR.rglob("*.md"):
            if p.name in ("_index.md", "_log.md", "_README.md"):
                continue
            srcs.append(("mirror", p))
    # ③ 整个 Obsidian 库（新增 2026-10-07）
    for p in VAULT.rglob("*"):
        if not p.is_file() or p.suffix.lower() not in (".md", ".txt"):
            continue
        if p.name.startswith("_"):
            continue
        parts = set(p.relative_to(VAULT).parts)
        if parts & SKIP_NAMES:                      # 产出目录 / 内部目录
            continue
        if any(_is_under(p, ex) for ex in EXCLUDE_DIRS):
            continue
        try:
            if p.stat().st_size > MAX_FILE_BYTES:   # 整本小说，跳过
                continue
        except OSError:
            continue
        srcs.append(("vault", p))
    # 去重（raw/mirror 可能落在库内），保持顺序
    seen, out = set(), []
    for kind, p in srcs:
        k = str(p).lower()
        if k in seen:
            continue
        seen.add(k)
        out.append((kind, p))
    return out


def _is_under(p: Path, parent: Path) -> bool:
    try:
        p.relative_to(parent)
        return True
    except ValueError:
        return False


def process_file(path: Path, kind: str, state: dict, deadline: float) -> int:
    """整理单个文件。返回新增条目数。**幂等**：按 mtime+size 判是否已处理。"""
    key = str(path)
    st = path.stat()
    sig = f"{int(st.st_mtime)}:{st.st_size}"
    rec = state["done_files"].get(key)
    # ⚠️ 2026-10-07 实弹测试抓出的 bug：`partial` 必须排在 `sig` 相同判断**前面**。
    #    原来的顺序是 `if rec and sig相同: return 0` 在前 —— 于是"被暂停的文件"
    #    内容没变、sig 相同，**直接被当成已完成跳过，永远续不上**。
    #    实测证据：暂停后 66 个文件标了 partial，恢复再跑 → "本轮完成，新增 0 条"。
    #    这个 bug 平时不显形（只在"暂停/预算用尽后续跑"时暴露），所以必须靠实弹测出来。
    partial = bool(rec and rec.get("partial"))
    if rec and rec.get("sig") == sig and not partial:
        return 0                       # 没变过、且不是半途停下的，跳过
    start_chunk = rec.get("next_chunk", 0) if partial else 0

    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except Exception as e:
        log(f"读不了 {path.name}：{e}", "WARN", alert=True)
        return 0
    if len(text.strip()) < 200:
        state["done_files"][key] = {"sig": sig, "entries": 0, "note": "太短，跳过"}
        return 0

    try:
        chunks = 分块.chunk_text(text)
    except 分块.ChunkError as e:
        log(f"{path.name} 分块失败：{e}", "WARN", alert=True)
        state["done_files"][key] = {"sig": sig, "entries": 0, "note": f"分块失败: {e}"}
        return 0

    added = 0
    for i, c in enumerate(chunks):
        if i < start_chunk:
            continue
        if time.time() > deadline:
            # 到点了：记成"部分完成"，明天从这里接着跑（不从头来）
            state["done_files"][key] = {"sig": sig, "entries": added,
                                        "partial": True, "next_chunk": i,
                                        "note": f"预算用尽，停在块 {i}/{len(chunks)}"}
            log(f"预算用尽，{path.name} 停在块 {i}/{len(chunks)}，明天续跑", "WARN")
            save_state(state)
            return added
        # ★ 主人按了"暂停"或"停止" —— 在**块边界**停，不杀正在算的那一块。
        #   理由：正在算的块已经花了 3 分钟 token 和电，杀掉要重跑；
        #   块边界停最干净，最多多跑完一块（约 3 分钟）。这就是"不用杀进程"的意思。
        if 控制.should_stop():
            state["done_files"][key] = {"sig": sig, "entries": added,
                                        "partial": True, "next_chunk": i,
                                        "note": f"被暂停，停在块 {i}/{len(chunks)}"}
            log(f"收到暂停信号，{path.name} 停在块 {i}/{len(chunks)}", "WARN")
            save_state(state)
            return added
        t0 = time.time()
        log(f"  {path.name} 块{i+1}/{len(chunks)} 开始（{c['tokens']} token，"
            f"预计 {c['tokens']/56.5 + 600/14.4:.0f}s）")
        raw = call_model(提示词.build_messages(c["text"], i, len(chunks)),
                         prompt_tokens=c["tokens"])
        entries, err = 提示词.parse_entries(raw)
        if err:
            # ★ 失败原文必须留证（2026-10-07 加）。
            #   起初这一块只写一行日志，结果是：解析失败报得出"失败在哪"，
            #   却**永远复现不了** —— 模型输出用完就丢，日志里只有报错字符串。
            #   实测 5.3% 的块就这么静默丢掉了，其中"尾逗号"占一半，本可一行修掉。
            #   落盘后可以直接 findstr 出全部失败样本、归类、回归验证修法。
            #   只留最近 40 个，避免长跑把盘撑满。
            try:
                FAIL = BASE / "_失败原文"
                FAIL.mkdir(exist_ok=True)
                stamp = f"{datetime.now():%m%d-%H%M%S}_{path.stem[:24]}_b{i}"
                (FAIL / f"{stamp}.txt").write_text(raw, encoding="utf-8")
                olds = sorted(FAIL.glob("*.txt"), key=lambda p: p.stat().st_mtime)
                for p in olds[:-40]:
                    p.unlink(missing_ok=True)
            except Exception:
                pass          # 留证失败不能拖垮整理本身
            log(f"{path.name} 块{i} 解析失败：{err}", "WARN")
            continue
        if entries:
            # ★ 回原文核对："原文依据"必须能逐字找到，核不上的整条作废（校验.py）
            kept, dropped = 校验.verify_entries(entries, text)
            if dropped:
                for e, why in dropped:
                    log(f"{path.name} 块{i} 丢弃「{e.get('title','?')}」：{why}", "WARN")
            added += write_entries(kept, path, kind, i)
        log(f"  {path.name} 块{i+1}/{len(chunks)} · {c['tokens']}token · "
            f"{time.time()-t0:.0f}s · 得 {len(kept) if entries else 0} 条"
            f"{'（丢 ' + str(len(dropped)) + ' 条）' if entries and dropped else ''}")

    state["done_files"][key] = {"sig": sig, "entries": added,
                                "note": f"{len(chunks)} 块完成"}
    # ⚠️ total_entries 必须是"当前留存条目数"，不能累加 ——
    #    原来的 += 写法在"同一文件内容变了、重新整理"时会重复计数，
    #    而 done_files 是按文件覆盖写的 → 两处口径不一致，数字越跑越假。
    state["total_entries"] = sum(
        r.get("entries", 0) for r in state["done_files"].values())
    save_state(state)
    return added


def _out_name(src: Path, kind: str, chunk_idx: int, stamp: str) -> str:
    """算输出卡片的文件名。**必须带上来源子目录**，否则不同目录的同名文件会互相覆盖。

    ⚠️ 2026-10-07 实弹抓出的 bug —— 这是最隐蔽的一个，因为它**不报错、日志还正常**：

      镜像目录下 `concepts/skill-hub.md` 和 `entities/skill-hub.md` **同名**，
      而旧算法只用 `src.stem`（文件名，不含目录）→ 两边算出**同一个输出文件名** →
      **后写的把先写的整份覆盖掉**。

      为什么它特别难发现：
        · 日志显示 `得 7 条` 然后又 `得 3 条`，**两条都正常写完了**，看不出被覆盖；
        · 卡片文件里只剩后一个来源的内容，**前一个来源的条目凭空消失**；
        · 更要命的是 —— **校验器把编造条目丢掉之后，被覆盖的是"干净"的那份**，
          于是磁盘上留下的是**没经过校验的那份**。这就是"明明接了校验，卡片里还有编造"的真因。

      修法：把 `src.parent.name`（来源子目录名）拼进文件名。
      留 legacy 兼容：先按新名找，找不到再回退旧名，避免历史卡片失去对应。
    """
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in src.stem)[:40]
    sub = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in src.parent.name)[:16]
    return f"自动-{stamp}-{sub}-{safe}-b{chunk_idx}.md"


def write_entries(entries: list, src: Path, kind: str, chunk_idx: int) -> int:
    """把条目落成 md 词条。**每个来源子目录 + 每块各一个文件**，杜绝互相覆盖。

    【时间戳与批次（2026-10-07 主人指令）】
    词条头写 `created`（精确到秒，读系统默认时区）+ `batch`（本轮开跑时定下的批次号）。
    ⚠️ `batch` 必须由 main() 在**开跑时**定一次并传进来，**不许在这里现算** ——
       同一轮跑的几百个文件必须在同一个批次里，否则"整批撤"就散成几百批、失去意义。
    """
    CONCEPTS.mkdir(parents=True, exist_ok=True)
    stamp = f"{datetime.now():%Y%m%d}"
    fn = CONCEPTS / _out_name(src, kind, chunk_idx, stamp)
    if not entries:
        # ⚠️ 2026-10-07 修：**得 0 条时必须把旧卡片删掉**，不能直接 return。
        #
        # 旧写法是 `if not entries: return 0` —— 看着无害，实际是个**静默过期**的洞：
        #   第 N 轮整理出 2 条 → 落盘；
        #   第 N+1 轮重跑同一个文件，校验把那 2 条全判无效 → 得 0 条；
        #   旧代码直接返回，**第 N 轮那张卡原样留在盘上**，而 state 记的是 0。
        #
        # 结果：**盘上的东西比 state 多、而且是被判过无效的旧内容**。
        # 实测抓到：`死胡同三层防御V1` 那张卡停在 03:30 的版本（2 条），
        # 而 04:12 那轮已经把它判为"没有原文依据"、得 0 条。
        # 这条如果没发现，将来审计时会被当成"校验器漏放"，实际是**旧文件没清**。
        #
        # 删掉才是对的：**这一轮判定它没有可用条目，盘上就不该留着上一轮的结论** ——
        # 否则"最终产物"里混着被推翻的旧结果，而日志、state 全都显示正常。
        if fn.exists():
            fn.unlink()
            log(f"  {src.name} 块{chunk_idx} 本轮得 0 条，已清掉旧的同名卡片", "WARN")
        return 0
    lines = [
        "---",
        "source: 自动整理",
        f"from: {kind}",
        f"origin: {src.name}",
        f"origin_dir: {src.parent.name}",
        f"created: {datetime.now().astimezone().isoformat(timespec='seconds')}",
        # 【2026-10-08 主人指令：词条必须带 updated】
        # 原先只写 created，**没有 updated** —— 765 篇里只有 5 篇有（还是 6/30 的旧字段），
        # 结果 AI 打开词条库**分不清哪篇是新的**，就会拿旧结论当真（这是主人报「记忆混乱」的病根之一）。
        # `updated` 与 `created` 同值落笔；日后词条被改写时，改的人负责把它刷新。
        # ⚠️ 必须与 SCHEMA.md 概念页模板的字段名保持一致 —— 模板里写的就是 created/updated。
        f"updated: {datetime.now().astimezone().isoformat(timespec='seconds')}",
        f"batch: {BATCH}",
        f"direction: {DIRECTION}",
        f"chunk: {chunk_idx}",
        "status: draft",
        "superseded_by: ''",   # 作废不删除：被谁取代写这里，空 = 仍有效
        "---",
        "",
        f"# 自动整理 · {src.stem}（第 {chunk_idx+1} 块）",
        "",
        f"> 来源：`{src.parent.name}/{src.name}` ｜ 由本地模型整理，**未经人工确认**，一律 `status: draft`。",
        "",
    ]
    for e in entries:
        lines += [
            f"## {e['title']}", "",
            e["body"], "",
        ]
        if e.get("why"):
            lines += [f"**为什么重要**：{e['why']}", ""]
        if e.get("evidence"):
            lines += [f"**原文依据**：> {e['evidence']}", ""]
    fn.write_text("\n".join(lines), encoding="utf-8")
    return len(entries)


def remaining_count() -> int:
    """还剩多少个文件没整理完（现算，不读 state 缓存）。

    ★ 2026-10-08 主人要求「没停就一直跑」所必需：一轮跑完（预算用尽）之后，
      必须知道"还有没有活干"，有就接着开下一轮。
    """
    try:
        state = load_state()
        done = state.get("done_files", {})
        n = 0
        for _kind, p in collect_sources():
            key = str(p)
            try:
                st = p.stat()
            except OSError:
                continue
            sig = f"{int(st.st_mtime)}:{st.st_size}"
            rec = done.get(key)
            if rec and rec.get("sig") == sig and not rec.get("partial"):
                continue
            n += 1
        return n
    except Exception as e:
        log(f"统计剩余文件失败：{e}", "WARN")
        return -1


def _chain_next(budget_min: int) -> int:
    """起下一轮（自动续跑）。**这是"不点停就一直跑"的实现。**

    【关键细节 1：续跑这一跳不能释放模型】
      释放模型放在 main 的 finally 里（正常收尾都释放）。但"续跑"不是收尾 ——
      要是在这一跳里把模型停了，下一轮起来又要冷加载 20~60 秒，
      **一整晚就是在"加载-跑45分钟-卸载-再加载"里循环**，白烧一半时间。
      所以续跑前置一个标记 `__chaining`，让 finally 跳过释放；
      真正收尾（跑完/被停）时才释放。
      —— 这样做还有一个好处：**"释放"这件事只发生在"这一轮之后不会再有下一轮"时**，
         语义正好等于主人说的"整套读完了，就释放模型"。

    【关键细节 2：必须先把锁和租约让出来再起新进程】
      新进程启动第一件事是抢 .lock 和显卡租约。
      当前进程还持着它们时起新进程 → 新进程判定"已有实例在跑" → 直接退出（锁死）。
      所以顺序是：**先 unlink 锁 + 释放租约，再 spawn**，最后才 return。
      （这两样在 main 的 finally 里还会再清一次，unlink(missing_ok=True) 与
        只有 owner+pid 都是自己才删的 lease_release 都是幂等的，重复调用无害。）
    """
    global _CHAINING
    try:
        LOCK.unlink(missing_ok=True)
        控制.lease_release("kb")
    except Exception as e:
        log(f"续跑前让出锁/租约失败：{e} —— 不再续跑，避免卡死", "WARN")
        return 0

    _CHAINING = True
    try:
        py = sys.executable
        args = [py, str(BASE / "整理.py"), "--budget", str(budget_min), "--batch", BATCH]
        if DIRECTION:
            args += ["--direction", DIRECTION]
        subprocess.Popen(args, cwd=str(BASE),
                         creationflags=控制.NOWIN | subprocess.DETACHED_PROCESS,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL)
        log(f"已起下一轮（预算 {budget_min} 分钟），本进程退出")
        return 0
    except Exception as e:
        _CHAINING = False
        log(f"续跑失败：{e} —— 本进程保持退出，下一轮由定时任务补", "ERROR")
        return 0


def main():
    global BATCH, DIRECTION
    force = "--force" in sys.argv

    # ---- 批次号：本轮开跑时定一次，整轮所有词条共用 ----
    # 支持 `--batch <名字>` 复用已有批次（断点续跑时接着上次那批，不要新开一批），
    # 不带就用开跑时刻。**这是"整批撤"的唯一抓手**，所以绝不能每个文件各算一次。
    if "--batch" in sys.argv:
        try:
            BATCH = sys.argv[sys.argv.index("--batch") + 1]
        except IndexError:
            log("--batch 后面要跟批次名，已按开跑时刻生成", "WARN")
    else:
        BATCH = datetime.now().strftime("kb-%Y%m%d-%H%M%S")
    if "--direction" in sys.argv:
        try:
            DIRECTION = sys.argv[sys.argv.index("--direction") + 1]
        except IndexError:
            log("--direction 后面要跟方向名，已留空", "WARN")
    log(f"本轮批次 {BATCH}｜方向 {DIRECTION or '(未指定)'}")
    # ---- 单轮预算可覆盖：夜间长跑用 `--budget 480`，默认仍是 45 ----
    # 主人 2026-10-07 要求"开一晚上把它跑完"。长跑与日常要分开：
    #   · 日常（04:00 定时）保持 45 分钟 —— 保证不跨进早上用电脑的时间
    #   · 夜间手动长跑用 --budget 给足时间，一次把积压清空
    #
    # ★ 2026-10-08 主人改了口径：「4 点钟它自动读，没有设置停止时间，
    #    我上班了会手动停下来，没停它就持续跑着。」
    #   ⇒ 04:00 那轮现在由计划任务传 `--budget 720`（见 装任务.py），
    #     跑满 12 小时或跑完为止，**停止的唯一手段是面板上的「⏸ 暂停」**。
    #   ⚠️ 720 不是"无限"：真正的兜底是"没有待整理的文件就结束"（循环自然退出），
    #      12 小时只是防止"文件列表异常膨胀"时它永远不退出。
    budget = BUDGET_MIN
    if "--budget" in sys.argv:
        try:
            budget = max(1, int(sys.argv[sys.argv.index("--budget") + 1]))
        except (IndexError, ValueError):
            log("--budget 后面要跟分钟数，已按默认 45 分钟跑", "WARN")
    # ---- 暂停闸门：4:00 那次自动运行也会走到这里 ----
    # 主人早上上班按了暂停，定时任务已被禁用；但**万一禁用没生效**（权限、被别人重启用），
    # 这里还有第二道 —— 程序自己看标记，看标记就不跑。两道都做，不给"以为停了其实在跑"留缝。
    if 控制.is_paused() and not force:
        log("已暂停（见 暂停.flag），本次不跑。要强制跑加 --force", "WARN")
        return 3
    # ---- 单飞锁：防两个进程抢同一张卡 ----
    # ⚠️ 2026-10-07 实弹教训：锁里必须存 PID 并检查它是否还活着。
    #    原来只按"锁文件年龄 < 6 小时"判断 —— 于是**上一轮被意外杀掉之后
    #    （DSH 崩溃、任务被终止、机器重启），那个锁要干等 6 小时才失效**，
    #    期间所有续跑全被挡在门外，而且日志只写"已有实例在跑"，看不出是死锁。
    #    实测：DSH 崩溃两次，两次都得我手工删 .lock 才能续跑 —— 这不该由人兜。
    #    现在：PID 已不在 → 立刻判定残留锁并接管，不再等 6 小时。
    #
    # ⚠️ 2026-10-08 补充：**判据要与 控制.lock_alive() 保持一致**。
    #    面板用 控制.snapshot() 的 running 决定「▶ 立刻跑一轮」按钮启不启用；
    #    如果这里用的是另一套判据，就会出现「面板说没跑、程序说在跑」的自相矛盾，
    #    表现就是主人报的「点了没反应」。
    if LOCK.exists():
        age = time.time() - LOCK.stat().st_mtime
        stale = False
        old = 控制.lock_pid()
        if old and not 控制._pid_alive(old):
            stale = True
            log(f"发现残留锁（PID {old} 已不在），接管", "WARN")
        elif not old:
            # 2026-10-08 实测补：**锁文件在、但里面读不出 PID** 的情况。
            #
            # 怎么会有空锁：文件先被创建、PID 还没写进去的那个瞬间。
            # 实测抓到过（14:52 起测试轮次时 `.lock` 存在但内容为空）。
            #
            # ⚠️ 这里**故意不立即接管** —— 空锁恰恰出现在"正要写入"的窗口里，
            #    若此时判它为残留，两个进程就会同时开跑、抢同一张卡。
            #    所以给一个新锁一个很短的宽限期（60 秒）：
            #      · 60 秒内 → 认定是正在写，报"已有实例在跑"
            #      · 超过 60 秒还是空的 → 那确实是死锁（写锁的进程没活到写完），接管
            #    宽限期比"6 小时"短得多，所以不会重蹈"死锁干等 6 小时"的覆辙。
            if age > 60:
                stale = True
                log(f"锁文件读不出 PID 且已存在 {age/60:.1f} 分钟 —— 判定死锁，接管", "WARN")
            else:
                log(f"锁文件刚建（{age:.0f} 秒）但还没写 PID —— 认定另一进程正在写入，本次退出", "WARN")
                return 3
        elif age > 6 * 3600:
            stale = True
            log(f"锁已超龄（{age/3600:.1f} 小时），接管", "WARN")
        if not stale and not force:
            # 2026-10-08：改为退出码 3（"没事可做"），不再是 1。
            #
            # 为什么必须改 —— 它和这次新装的 Repetition 直接冲突：
            #   重试机制是「04:00 起每 10 分钟再跑一次」，而第 1 轮往往要跑 45 分钟。
            #   于是 04:10 / 04:20 / 04:30 那几次**必然**撞上"上一轮还在跑"。
            #   原来这里 return 1 —— 计划任务里就会看到一串「上次结果 1」，
            #   把「正常运行中」显示成「连续失败三次」。
            #
            # 实测（2026-10-08 14:29，真锁 PID 27272 在跑时起第二轮）：
            #   退出码 = 1  ← 就是这个值在骗人
            #
            # 3 的含义：另有一轮在跑 = 这事正在被处理，不是故障。与 4（让路给拆书）同类。
            # 告警保留 —— 但它本来就是 dedup 过的，连撞三次不会连响三次。
            log(f"已有实例在跑（锁 {age/60:.0f} 分钟前建，PID {old or '?'}），本次退出", "WARN", alert=True)
            return 3
    # 2026-10-08：改成**原子写** —— 先写临时文件再 rename。
    # 原来直接 `LOCK.write_text(...)`，那会先建空文件、再写内容，
    # 中间有一个"文件在、内容空"的窗口（上面那段就是为它兜底的）。
    # rename 在同一分区上是原子的：别人要么看不到 .lock，要么看到的就是带 PID 的完整文件。
    _tmp_lock = LOCK.with_suffix(".lock.tmp")
    _tmp_lock.write_text(str(os.getpid()), encoding="utf-8")
    os.replace(_tmp_lock, LOCK)
    # ---- 显卡租约：抢不到就让路，绝不把拆书挤死 ----
    got, why = 控制.lease_acquire("kb", "知识库整理")
    if not got and not force:
        log(f"显卡没抢到：{why} —— 本轮让路，不跑（这是设计，不是故障）", "WARN", alert=True)
        LOCK.unlink(missing_ok=True)
        return 4
    try:
        ok, why = health_check()
        if not ok:
            # 2026-10-08：模型不在时**先自己把它拉起来**，拉不起来才算故障。
            # 之前这里直接 return 2 —— 于是 04:00 那轮 2 秒就退出，而没有任何
            # 东西负责把 8080 准备好，第二天 4:00 再撞一次同样的墙。
            # 复用 启动.cmd（实测调参都在里面），不自己拼命令行。
            log(f"模型不可用（{why}）—— 先尝试拉起 8080", "WARN")
            try:
                import 模型守卫
                ok, why2 = 模型守卫.ensure(log=log)
            except Exception as e:
                ok, why2 = False, f"守卫自身出错：{e}"
            if not ok:
                log(f"拉起失败（{why2}）—— 拒绝开跑。这是报警，不是静默跳过。", "ERROR")
                return 2
            ok, why = health_check()
            if not ok:
                log(f"拉起后仍不可用（{why}）—— 拒绝开跑。这是报警。", "ERROR")
                return 2
            log("模型已由守卫拉起，继续本轮", "INFO")
        log(f"模型就绪，开始整理。单轮预算 {budget} 分钟")
        state = load_state()
        state["runs"] = state.get("runs", 0) + 1
        state["last_run"] = datetime.now().isoformat(timespec="seconds")
        deadline = time.time() + budget * 60
        srcs = collect_sources()
        log(f"待整理 {len(srcs)} 个文件")
        # ★ 2026-10-09（主人报「进度 106%」）：把本轮分母落进 state。
        #   面板算百分比时用它对照 —— 分子与分母必须是**同一份清单**，
        #   否则历史记录（已排除的目录、已删除的文件）混进分子就会出现 106%。
        state["total_sources"] = len(srcs)
        state["total_sources_at"] = datetime.now().isoformat(timespec="seconds")
        seen_keys = {str(p) for _k, p in srcs}
        next_rescan = time.time() + RESCAN_SEC
        total = 0
        consecutive_model_fail = 0     # ★ 连续多少个文件因"模型不可用"失败
        for kind, p in srcs:
            # ★ 运行中重扫（2026-10-09 加）：主人每天会往知识库加新东西，
            #   而一轮要跑 12 小时。不重扫的话，新文件要等下一轮才被看见。
            #   list 迭代会拾取 append 进来的元素，所以直接 extend 即可。
            if time.time() > next_rescan:
                next_rescan = time.time() + RESCAN_SEC
                try:
                    fresh = [(k, q) for k, q in collect_sources() if str(q) not in seen_keys]
                except Exception as e:
                    log(f"运行中重扫失败（不影响本轮已排队的文件）：{e}", "WARN")
                    fresh = []
                if fresh:
                    for k, q in fresh:
                        seen_keys.add(str(q))
                    srcs.extend(fresh)
                    state["total_sources"] = len(srcs)
                    state["total_sources_at"] = datetime.now().isoformat(timespec="seconds")
                    save_state(state)
                    log(f"重扫发现 {len(fresh)} 个新文件（运行中新写入的），"
                        f"并入本轮，分母更新为 {len(srcs)}")
            if time.time() > deadline:
                log("预算用尽，本轮结束（下次续跑）", "WARN")
                break
            try:
                total += process_file(p, kind, state, deadline)
                consecutive_model_fail = 0
            except ModelDown as e:
                # ★ 2026-10-08 主人第 3 条的要求落到实处：
                #   「一定要确认这一套流程会由那个 MoE 模型在运行了才算完……
                #     否则他就要想办法尝试去做其他的修复。」
                #
                # 【为什么必须单独接住这一种异常】
                #   实测（14:55）：8080 掉了约 40 秒，而整理器**每个文件都去撞一次墙**，
                #   每次重试 3 遍、每遍超时上限 621 秒。结果是：
                #     · 进程看着还在（没退出），面板显示"正在跑"；
                #     · 但它**一个块都算不出来**，1147 个文件挨个撞过去 = 整轮白跑；
                #     · 日志刷满"模型调用失败"，把真正的告警淹掉。
                #   这跟主人骂的"发了个消息就啥都不管了"是同一类病。
                #
                # 【正确做法】立刻停手，去修模型。修好就接着跑，修不好就带着
                #   明确原因退出（退出码 2 = "需要人看"，不是静默）。
                consecutive_model_fail += 1
                log(f"{p.name} 因模型不可用跳过（连续第 {consecutive_model_fail} 个）", "WARN")
                if consecutive_model_fail >= 3:
                    log("连续 3 个文件都因模型不可用失败 —— 停止本轮，尝试救模型", "ERROR")
                    if _revive_model():
                        log("模型已救回，接着跑（刚才那 3 个文件本轮跳过，下轮会重新处理）", "INFO")
                        consecutive_model_fail = 0
                        continue
                    log("模型救不回来 —— 本轮到此为止（这是报警，不是静默跳过）", "ERROR")
                    return 2
            except Exception as e:
                log(f"{p.name} 整理出错：{e}\n{traceback.format_exc()}", "ERROR")
        state["total_entries"] = state.get("total_entries", 0)
        state["last_done"] = datetime.now().isoformat(timespec="seconds")
        state["last_added"] = total
        save_state(state)
        # 【2026-10-08 主人指令：整理轮次要写进 _log.md】
        # 原先 `_log.md` **只记 sync（Hermes 镜像同步）** —— 它今天跑了 18 轮、产出 2000+
        # 条词条，日志里一行都没有。后果：**"上次整理到哪"在日志里查不到**，
        # AI 打开只能看到一堆 sync，就以为整理没在跑。
        # 按 SCHEMA.md 定的格式追加：`## [YYYY-MM-DD HH:MM] ingest | 扫了 X 篇 → 更新 Y 个概念页`。
        # ⚠️ `_log.md` 是**追加式**（SCHEMA 明令只追加不修改），所以这里只 append，绝不重写。
        #
        # 2026-10-08 补：**新增 0 条的空转轮次不写 `_log.md`。**
        # 起因是这次新装的重试：任务从 04:00 起每 10 分钟再来一次，第 1 轮还在跑（或已跑完）
        # 时，后面几次都会走到这里。若照写，`_log.md` 一夜会多出 4 行
        # 「扫 1146 篇 → 新增 0 条」—— 把「正常」记成「空转」，下一个人读日志只会更糊涂。
        # 判据：这一轮真产出了条目才留痕；没产出就不占篇幅（`logs/` 里有完整过程）。
        if total > 0:
            try:
                LOG_WIKI = WIKI / "_log.md"
                with open(LOG_WIKI, "a", encoding="utf-8") as f:
                    f.write(
                        f"## [{datetime.now():%Y-%m-%d %H:%M}] ingest | "
                        f"批次 {BATCH}｜扫 {len(srcs)} 篇 → 新增 {total} 条词条"
                        + (f"｜方向 {DIRECTION}" if DIRECTION else "")
                        + "\n"
                    )
            except Exception as e:
                log(f"写 _log.md 失败（不影响整理结果）：{e}", "WARN")
        log(f"本轮完成，新增 {total} 条")
        # ★ 2026-10-08 主人：「没停，它就要持续在那边把整套流程跑着，不要让它停了。」
        #
        # 【为什么不能靠"04:00 起每 10 分钟重试"来实现持续】
        #   那条重试链有三个洞：① 一轮跑了 45 分钟，其间 4 次重试全部撞锁空转；
        #   ② 跑完之后要等到下一个 10 分钟的整点才继续，中间干等最多 10 分钟；
        #   ③ 12 小时之后重试链会耗尽（Repeat: Until: Duration: Disabled 时不会，
        #      但那是靠任务定义撑着，改一次定义就断）。
        #   真正干净的实现是：**整理器自己判断"还有没有活"，有就接着开下一轮。**
        #
        # 【怎么做到"不占第二个进程"】
        #   不能原地递归（会栈溢出、且锁是"我这一个 PID"）；做法是**重新起一个进程**，
        #   然后把当前这一轮正常结束掉 —— 新进程接手锁、接手显卡租约，无缝续跑。
        #   这也让"每轮一个新进程"成为天然的内存复位点（长跑不涨内存）。
        #
        # 【停止条件 三选一，任一命中就不再续】
        #   ① 主人按了「⏸ 暂停」    → 控制.is_paused()
        #   ② 没有待整理的文件了     → remaining == 0（这就是"读完了"的定义）
        #   ③ 没有活干 / 出错了       → remaining < 0（统计失败，宁可停）
        #   ④ 不是"自动跑"的模式     → --once（手动点一次就跑一轮，跑完就退）
        if "--once" in sys.argv or "--no-chain" in sys.argv:
            log("本轮按 --once 结束，不自动续跑")
            return 0
        if 控制.should_stop():
            log("收到暂停信号，本轮结束且不再续跑", "WARN")
            return 0
        left = remaining_count()
        if left == 0:
            log("知识库已全部整理完毕（剩余 0 个文件），不再续跑")
            return 0
        if left < 0:
            log("统计剩余文件失败，稳妥起见不再自动续跑", "WARN")
            return 0
        log(f"还有 {left} 个文件待整理 —— 自动续跑下一轮")
        return _chain_next(budget)
    finally:
        LOCK.unlink(missing_ok=True)
        控制.lease_release("kb")
        # ★ 2026-10-08 主人第 4 条：「4 点钟读完以后，它就要开始自己释放模型，
        #   不要在那占着位置，让模型一直卡在那。」
        #
        # 【为什么释放要放在 finally 里】
        #   这一轮的三种结束方式都必须释放：正常跑完 / 预算用尽 / 出错退出。
        #   放在 return 之后会漏掉后两种 —— 而"预算用尽"恰恰是最常见的一种
        #   （45 分钟跑不完是常态，要断点续跑）。
        #
        # 【为什么只在这里释放、不在巡检里释放】
        #   巡检要负责"模型死了拉起来"（那是它的活），让它同时负责"释放"就会互相打架
        #   （一个拉一个杀）。释放的时机只有整理器自己知道：**这一轮不会再有下一块了**。
        #
        # 【开关】
        #   放一个 `不自动释放模型.flag` 就能关掉（主人今天还要接着拆书时用），
        #   不改代码、不用重启。默认是开的。
        try:
            if not 控制.auto_release_enabled():
                log("本轮结束；「不自动释放模型.flag」在，模型继续留着", "WARN")
            elif _CHAINING:
                log("本轮结束但已起下一轮 —— 不释放模型（避免每轮都冷加载）", "INFO")
            else:
                控制.model_release("本轮整理结束")
        except Exception as e:
            # 释放失败绝不能影响"整理已经完成"这个结论 —— 只记一笔。
            log(f"释放模型失败（不影响整理结果）：{e}", "WARN")


if __name__ == "__main__":
    sys.exit(main())
