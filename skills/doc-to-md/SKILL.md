---
name: doc-to-md
description: 把 PDF / DOCX / PPTX / XLSX / CSV / HTML / 图片等非文本文件先转成 Markdown 再读，省 token。当主人发来（或指向）一个 PDF、Word、PPT、Excel、扫描件、图片，而你不需要逐字看原件时使用。Use when a PDF, DOCX, PPTX, XLSX, CSV, HTML, or scanned document must be read cheaply — convert it to Markdown first, then read that.
---

# 文档 → Markdown（喂 AI 用）

**一句话：主人给 PDF / Word / PPT / Excel / 扫描件时，别直接读原件 —— 先跑本技能转成 `.md`，再 `read` 那个 md。**
省的是 token，得到的是干净文本（标题层级保留、表格转 markdown、公式与图保留位置）。

## 命令（唯一入口）

```powershell
python I:\DSHHome\skills\doc-to-md\convert.py "<文件或目录>" [--out <输出目录>] [--txt] [--ocr] [--force]
```

产物默认落在**原文件同级的 `_md\` 目录**，文件名 = `<原名><原后缀>.md`（如 `保单.pdf.md`）。
脚本会打印 `[RESULT] <路径>` —— **读这个路径，不要读原文件**。

## 两条路

| 路 | 何时走 | 耗时 | 依赖 |
|:--|:--|:--|:--|
| **快路（默认）** | PDF 有文本层、docx / pptx / xlsx / csv / html | 毫秒~秒级 | 只靠 PyMuPDF / python-docx 等，**零模型** |
| **慢路 `--ocr`** | PDF 是**扫描件**（图片型）、要 OCR 图片上的字 | 分钟级 | 需 `mineru`（**本机未装**，见下） |

**判据**：脚本抽完后会打印 `{'pages': N, 'chars': M, 'per_page': X}`。
**`per_page` < 50 就是扫描件** —— 这时加 `--ocr`。

## 支持格式

- **PDF** → 按字号还原 `#`/`##`/`###` 标题层级，分页插 `<!-- page N -->`
- **DOCX** → 标题 / 列表 / 表格（转 markdown 表）
- **PPTX** → 每页一节（`## 第 N 页`）
- **XLSX** → 每表一节（`## 工作表: 名称`）+ markdown 表
- **CSV/TSV** → markdown 表；**JSON** → 美化；**HTML** → 剥标签取正文
- 各类代码 / 配置 / 日志 → 原样规整（自动试 utf-8 / gb18030 / utf-16）

## 已验证（2026-10-08 实测）

```
财产查控清单20250910.pdf.pdf   2 页  → 0.32s · 696 字 · 168KB → 1.8KB
电子保单--20285176.pdf        50 页 → 3.83s · 45553 字 · 3082KB → 123KB
docx/pptx/xlsx/csv/json 样本     → 全部 <0.5s
```

## 图片不转，直接给我路径

`.png/.jpg/.webp` **不要**转文本 —— **DSH 能直接看图**，把绝对路径发来即可。
只有「图片上有字、你要的是字」时才加 `--ocr`。

## 扫描件（OCR）怎么开

```powershell
python -m pip install -U "mineru[core]" -i https://pypi.tuna.tsinghua.edu.cn/simple
python I:\DSHHome\skills\doc-to-md\convert.py "扫描件.pdf" --ocr
```

**首次跑会下模型（1~2GB，走 ModelScope 镜像）。本机 8GB 卡够跑 pipeline 后端。**
没装时脚本会**明确报出来**，不会静默给一个空结果。

## 坑（踩过的，别再踩）

1. **输出名必须带原后缀** —— 否则 `样本.docx` / `样本.xlsx` / `样本.csv` 同名互相覆盖，只剩最后一个。
2. **MuPDF 的 C 层告警会刷几百行**（坏内容流），脚本已关掉；自己写脚本时要 `pymupdf.TOOLS.mupdf_display_errors(False)`。
3. **旧项目 `J:\SimonApp\tools\mineru-venv` 是 Linux venv**（`bin/` 是 Linux ELF，`pyvenv.cfg` 里 `home=/usr/bin`）
   —— **在 Windows 上跑不了**，那套是当初在 101（Ubuntu）上建的。Windows 上要自己 `pip install mineru`。

## 全局约定

**每次会话、任何文件的转换都走这一个脚本** —— 不要临时写第二份转换代码。
要加格式就改 `convert.py` 的 `PLAIN_EXT` / 新增 `xxx_to_md()`。
