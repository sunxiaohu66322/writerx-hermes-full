#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""云端真实闭环 · 识别 → 推演施工图 → 章卡剧情锚点 → 改写 → 质量记录 → 合并 → 回写

只在副本上跑。不碰正式正文，不写引擎单例。
剧情不跑偏靠「把作者已定的方向放进写作上下文」，不靠规则审批；
篇幅只作参考信息，不设上限、不因超出预设字数阻断；
年龄锚定只在显式引入外部素材时做一次辅助标记，标记不阻断。
每一步的真实调用与产物都记进 `闭环报告.json`。

用法：
  python run.py --book <副本书目录> --ch 1 --go
  python run.py --book <副本书目录> --ch 1            # dry-run，只组装不调模型
  python run.py --book <副本书目录> --ch 1 --go --external-material   # 附一次年龄辅助标记
"""
import argparse
import datetime
import io
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "backend"))

import adapter as AD          # noqa: E402
import ai                     # noqa: E402
import age_gate               # noqa: E402
import constraint_gate        # noqa: E402

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def read(p):
    return open(p, "r", encoding="utf-8").read() if os.path.exists(p) else ""


def write(p, s):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        f.write(s)


def log(report, step, **kw):
    report["steps"].append(dict(step=step, at=datetime.datetime.now().isoformat(timespec="seconds"), **kw))
    print("  [%s] %s" % (step, " / ".join("%s=%s" % (k, str(v)[:60]) for k, v in kw.items() if k not in ("prompt", "raw"))))


def call_model(cfg, prompt, label, report):
    """一次真实云端调用，记录证据。ai.chat 返回 (text, latency_ms)。"""
    res = ai.chat(cfg, [{"role": "user", "content": prompt}])
    if isinstance(res, tuple):
        txt, latency = res[0], res[1]
    else:
        txt, latency = res, None
    txt = txt or ""
    rec = {
        "model": cfg.get("model"), "base_url": cfg.get("base_url"),
        "prompt_chars": len(prompt), "reply_chars": len(txt),
        "latency_ms": latency, "label": label,
    }
    report["cloud_calls"].append(rec)
    log(report, "云端调用/" + label, model=cfg.get("model"), 入=len(prompt), 出=len(txt),
        网关耗时毫秒=latency)
    return txt


def parse_markers(raw):
    """识别结果鲁棒解析：兼容裸 JSON、```json 围栏、前后夹说明文字。"""
    if not raw:
        return None
    s = raw.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", s, re.S)
    if m:
        s = m.group(1).strip()
    i, j = s.find("{"), s.rfind("}")
    if i == -1 or j <= i:
        return None
    try:
        return json.loads(s[i:j + 1])
    except Exception:
        return None


def extract_body(raw):
    """改写模型返回 {"anchor":…, "expanded":…}；合并时只取 expanded，
    不能把整个 JSON 塞进正文。解析失败就原样返回（并在报告里标注）。"""
    try:
        j = json.loads(raw.strip())
        if isinstance(j, dict) and isinstance(j.get("expanded"), str):
            return j["expanded"], True
    except Exception:
        pass
    s = raw.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", s, re.S)
    if m:
        try:
            j = json.loads(m.group(1).strip())
            if isinstance(j, dict) and isinstance(j.get("expanded"), str):
                return j["expanded"], True
        except Exception:
            pass
    return raw, False


def target_excerpt(content):
    """取本章「荤场接口」那一节作为改写目标，带一小段前文作承接。"""
    lines = content.splitlines()
    start = None
    for i, ln in enumerate(lines):
        if re.match(r"^###\s*荤场接口", ln):
            start = max(0, i - 4)
            break
    if start is None:
        # 找不到就取最后 12 行（章末）
        start = max(0, len(lines) - 12)
    end = min(len(lines), start + 16)
    return "\n".join(lines[start:end]).strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--book", required=True)
    ap.add_argument("--ch", type=int, required=True)
    ap.add_argument("--template", default="通用模板_v4")
    ap.add_argument("--go", action="store_true", help="真调云端模型；不加则只组装不调用")
    ap.add_argument("--external-material", action="store_true",
                    help="本次引入了外部素材：跑一次年龄辅助标记（只标记、不阻断）")
    ap.add_argument("--no-resume", action="store_true",
                    help="忽略已有产物，全部重跑（默认复用已落盘步骤，避免重复付费调用）")
    a = ap.parse_args()

    reuse = not a.no_resume

    book = os.path.abspath(a.book)
    # 公共技法库（动作设计／镜头语言／场景技法／节奏方法）照常共享、持续扩展；
    # 别书原文不进入施工图，由渲染层负责剥离，这里不再按书关闭素材注入。
    # 本书篇幅只作参考信息，不设上限、不因超出预设字数阻断改写或合并。
    _m = re.search(r"(?m)^chapter_words\s*:\s*(\d+)", read(os.path.join(book, "book.yml")))
    chapter_words = int(_m.group(1)) if _m else 3000
    # 副本硬闸
    if not os.path.exists(os.path.join(book, ".writerx-test-copy")):
        print("✗ 拒绝运行：目录没有 .writerx-test-copy 标记，可能不是测试副本")
        return 2

    chapter_file = os.path.join(book, "chapters", "%04d_加班费那一栏.md" % a.ch)
    if not os.path.exists(chapter_file):
        cands = [os.path.join(book, "chapters", f) for f in os.listdir(os.path.join(book, "chapters"))
                 if f.endswith(".md")] if os.path.isdir(os.path.join(book, "chapters")) else []
        if not cands:
            print("✗ 副本里没有章节正文")
            return 2
        chapter_file = sorted(cands)[0]
    content = read(chapter_file)
    excerpt = target_excerpt(content)

    out_dir = os.path.join(book, ".hermes", "tmp", "闭环-ch%02d" % a.ch)
    report = {"book": book, "chapter": a.ch, "chapter_file": os.path.relpath(chapter_file, book),
              "template": a.template, "started_at": datetime.datetime.now().isoformat(timespec="seconds"),
              "steps": [], "cloud_calls": [], "dry_run": not a.go,
              "resume": reuse, "external_material": a.external_material, "status": "running"}

    def cached(name):
        """断点续跑：已有非空产物就复用，不再重复付费调用云端。"""
        if not reuse:
            return None
        p = os.path.join(out_dir, name)
        return read(p) if os.path.exists(p) and os.path.getsize(p) > 0 else None

    def note_reuse(label, txt):
        log(report, "断点复用/" + label, 字数=len(txt), 说明="已有落盘产物，跳过云端调用（不重复付费）")
        report["cloud_calls"].append({"label": label, "reused": True,
                                      "reply_chars": len(txt), "prompt_chars": 0})

    print("═ 云端真实闭环 · 第 %d 章 ═" % a.ch)
    print("  正文：%s（%d 字）" % (os.path.relpath(chapter_file, book), len(content)))
    print("  目标片段：%d 字" % len(excerpt))
    print()

    # ── ① 年龄辅助标记（仅引入外部素材时跑一次；只标记，不阻断）────────
    g = None
    if a.external_material:
        g = age_gate.gate(content, floor=18)
        write(os.path.join(out_dir, "01_年龄辅助标记.json"), json.dumps(g, ensure_ascii=False, indent=2))
        log(report, "年龄辅助标记", 命中=len(g["hits"]), 说明="仅供人工确认，不阻断流程")
        if g["hits"]:
            print("  ⚠ 年龄表述待人工确认 %d 处（只标记，不阻断）" % len(g["hits"]))
            for h in g["hits"][:3]:
                print("    L%d %s" % (h["line"], h["sentence"][:60]))

    # ── ② 识别提示词 ────────────────────────────────────────────────
    ip = AD.identify_prompt(excerpt, a.template, title="第 %d 章" % a.ch)
    write(os.path.join(out_dir, "02_识别提示词.txt"), ip)
    log(report, "识别提示词", 字数=len(ip))

    cfg = dict(AD.DEFAULT_MODEL)
    cfg["api_key"] = AD._api_key()
    cfg["max_tokens"] = 8000
    if not a.go:
        print("[dry-run] 未调模型；识别提示词已落盘。加 --go 真跑。")
        write(os.path.join(out_dir, "闭环报告.json"), json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    # ── ③ 真实识别（已有产物则断点复用）────────────────────────────────
    raw = cached("03_识别原始返回.txt")
    if raw is None:
        raw = call_model(cfg, ip, "识别", report)
        write(os.path.join(out_dir, "03_识别原始返回.txt"), raw)
    else:
        note_reuse("识别", raw)
    parsed = parse_markers(raw)
    markers = ((parsed or {}).get("analysis") or {}).get("markers") or []
    log(report, "识别结果", 有效JSON=bool(parsed), marker数=len(markers),
        hasTarget=((parsed or {}).get("analysis") or {}).get("hasTargetContent"))

    # 识别不到时构造兜底 spec，并在报告里明确标注（不伪装成识别成功）
    fallback = not markers
    if fallback:
        spec = {
            "categoryId": "cat_1793400000001",
            "categoryName": "亲密接触场景",
            "expandDescription": "触觉（她的手按住他）｜2｜扩到 900 字｜不新增人物、不改变结局、不写场景之外的情节｜收在她没把手拿开。当下状态：夜里，屋里只有两人，账没算完。",
            "reason": "她把他的手按住，说「别算了」。",
            "worldRule": "A 平权型",
        }
        log(report, "识别兜底", 原因="模型未返回 marker，使用副本测试用 spec（已标注，非识别结果）")
    else:
        spec = dict(markers[0])
    write(os.path.join(out_dir, "04_改写规格.json"), json.dumps(spec, ensure_ascii=False, indent=2))

    # ── ④ 改写提示词（含本地推演引擎出的施工图 + 本章剧情锚点）──────────
    # 剧情不跑偏靠「把作者已定的方向放进上下文」，不靠规则审批。
    cardp = os.path.join(book, "story", "focus", "ch%02d.card.md" % a.ch)
    anchors = constraint_gate.core_anchors(read(cardp))
    write(os.path.join(out_dir, "04b_本章剧情锚点.md"), anchors)
    log(report, "本章剧情锚点", 字数=len(anchors), 事件链卡存在=bool(read(cardp)))
    tw_req = min(900, int(chapter_words * 0.3))
    rp, tw, bp = AD.rewrite_prompt(excerpt, spec, a.template, title="第 %d 章" % a.ch,
                                   target_words=tw_req, with_blueprint=True)
    # 篇幅只作参考信息，不设上限、不因超出预设字数阻断。
    # 视角、心理／外部描写、文风由当前章创作要求决定，这里不固化成模板。
    rp += ("\n\n【本章创作上下文 · 优先级高于模板里的任何通用写法】\n"
           "本书每章参考篇幅约 %d 字，只作参考：剧情合理、细节有价值时写多写少都不受限；"
           "不要为凑字数灌水，也不要为控字数提前收笔。\n"
           "只输出改写后的正文，不要输出 JSON、不要输出 anchor 字段、不要加说明。\n\n"
           "【本章已确定的剧情锚点（作者已定，以下不得改动）】\n%s\n\n"
           "动作细节、环境氛围、人物表情、心理活动、对白互动、镜头节奏、场景衔接、"
           "合理细节补充都留给你自由创作；章卡有意留白的地方允许合理创作，"
           "不要把没写出来的东西当成禁止事项。\n"
           % (chapter_words, anchors or "（未读到本章事件链卡）"))
    write(os.path.join(out_dir, "05_改写提示词.txt"), rp)
    write(os.path.join(out_dir, "06_施工图.txt"), bp or "（未注入）")
    log(report, "改写提示词", 字数=len(rp), 参考篇幅=chapter_words, 目标篇幅=tw,
        施工图字数=len(bp or ""), 施工图注入=bool(bp), 剧情锚点注入=bool(anchors))

    # ── ⑤ 真实改写（已有产物则断点复用）────────────────────────────────
    rewritten = cached("07_改写返回.txt")
    if rewritten is None:
        cfg2 = dict(cfg)
        cfg2["max_tokens"] = 16000
        rewritten = call_model(cfg2, rp, "改写", report)
        write(os.path.join(out_dir, "07_改写返回.txt"), rewritten)
    else:
        note_reuse("改写", rewritten)
    log(report, "改写结果", 字数=len(rewritten))

    # ── ⑤b 解析改写正文（模型返回 JSON，合并只取 expanded）─────────────
    body, json_ok = extract_body(rewritten)
    write(os.path.join(out_dir, "07b_改写正文.txt"), body)
    log(report, "改写正文解析", 取到expanded=json_ok, 正文字数=len(body))

    # ── ⑥ 质量校验（只记录，不阻断）──────────────────────────────────
    chk = AD.check_text(body)
    write(os.path.join(out_dir, "08_checker.json"), json.dumps(chk, ensure_ascii=False, indent=2))
    sem = chk.get("semantic") or {}
    quality_notes = list(sem.get("violations") or [])
    red = chk.get("redline")
    log(report, "质量校验提示", 条数=len(quality_notes), 详情=str(quality_notes[:2])[:160])

    # ── ⑥b 章卡上下文检查（只查空正文／缺章卡这类程序性条件）──────────
    cg = constraint_gate.check(body, read(cardp))
    write(os.path.join(out_dir, "10_章卡上下文检查.json"), json.dumps(cg, ensure_ascii=False, indent=2))
    log(report, "章卡上下文检查", 通过=cg["pass"], 锚点节数=len(cg["sources"]["anchor_sections"]),
        模式=cg["sources"]["mode"])

    # ── ⑦ 只拦程序性条件不满足；质量提示一律不阻断合并 ─────────────────
    if cg["violations"]:
        pending = os.path.join(out_dir, "09_待审改写稿.txt")
        write(pending, body)
        report["finished_at"] = datetime.datetime.now().isoformat(timespec="seconds")
        report["status"] = "needs_review"
        report["result"] = {
            "age_marker_hits": len(g["hits"]) if g else None,
            "identify_fallback": fallback, "marker_count": len(markers),
            "blueprint_injected": bool(bp), "rewrite_chars": len(body),
            "checker": chk, "card_context": cg,
            "merged": False, "pending_file": os.path.relpath(pending, book),
            "reason": "程序性条件不满足（空正文／缺事件链卡），原稿与改写稿均保留",
        }
        write(os.path.join(out_dir, "闭环报告.json"), json.dumps(report, ensure_ascii=False, indent=2))
        print("✗ 程序性条件不满足：拒绝合并")
        for v in cg["violations"]:
            print("    - %s：%s" % (v.get("code"), v.get("msg")))
        return 2
    if quality_notes or red or sem.get("error"):
        print("  ⚠ 质量校验提示 %d 条（不阻断，已记录在报告）" % (len(quality_notes) + (1 if red else 0)))

    # ── ⑧ 合并（把目标片段替换成改写正文，其余一字不动）────────────────
    if excerpt and excerpt in content:
        merged = content.replace(excerpt, body.strip(), 1)
        merge_kind = "精确替换目标片段"
    else:
        merged = content.rstrip() + "\n\n<!-- 改写结果（未能定位原片段，附于章末供人工合并） -->\n\n" + body.strip()
        merge_kind = "未能定位，附于章末"
    mp = os.path.join(out_dir, "09_合并稿.md")
    write(mp, merged)
    log(report, "合并", 方式=merge_kind, 合并稿字数=len(merged), 原稿字数=len(content))

    # ── ⑧ 回写：报告 ────────────────────────────────────────────────
    report["finished_at"] = datetime.datetime.now().isoformat(timespec="seconds")
    report["status"] = "completed"
    report["result"] = {
        "age_marker_hits": len(g["hits"]) if g else None,
        "identify_fallback": fallback, "marker_count": len(markers),
        "blueprint_injected": bool(bp), "rewrite_chars": len(body),
        "merged_file": os.path.relpath(mp, book), "merged_chars": len(merged),
        "checker": chk, "card_context": cg, "quality_notes": quality_notes,
        "chapter_words_reference": chapter_words, "anchors_injected": bool(anchors),
        "merged": True,
    }
    write(os.path.join(out_dir, "闭环报告.json"), json.dumps(report, ensure_ascii=False, indent=2))
    real = [c for c in report["cloud_calls"] if not c.get("reused")]
    reused = [c for c in report["cloud_calls"] if c.get("reused")]
    print()
    print("✓ 闭环完成：%s" % os.path.relpath(out_dir, book))
    print("  本次真实云端调用 %d 次（断点复用 %d 次）｜真实输入 %d 字 / 输出 %d 字" % (
        len(real), len(reused),
        sum(c["prompt_chars"] for c in real), sum(c["reply_chars"] for c in real)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
