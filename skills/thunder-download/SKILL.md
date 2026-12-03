---
name: Thunder Download
description: 大文件下载（模型/数据集/镜像）—— 多线程分片下载器打底，迅雷只在它独占的场景（磁力链/电驴/网盘）才用
when: 下载|download|大文件|模型下载|gguf|磁力链|magnet|迅雷|thunder|huggingface下载|hf下载
---

# 大文件下载技能

**触发**：要下几个 GB 以上的文件（模型权重、数据集、镜像、安装包），或者拿到的是
`magnet:` / `ed2k:` / 网盘分享链接。

**结论先说**：本机下 HTTP 大文件**不要用迅雷**，用 `多线程下载.py`。迅雷只在
**磁力链 / 电驴 / 网盘** 这三种"只有它能下"的场景才用。下面是依据。

---

## 一、先测速，再决定 —— 别凭感觉选工具

单连接下载在本机被限速，**多连接才能叠出带宽**（2026-10-03 实测，HuggingFace）：

| 连接数 | 吞吐 |
| --: | --: |
| 1 | 3.94 MB/s |
| 8 | 4.79 MB/s |
| **16** | **8.70 MB/s** |
| 32 | 8.73 MB/s |

→ **16 连接就到底了，32 无收益**。所以默认 `-n 16`。

正常跑：

```powershell
cd 'G:\Users\Administrator\Documents\deepseek-harness\default-workspace\下载工具'
python 多线程下载.py <URL> -o '<输出文件>' -n 16 --proxy http://127.0.0.1:7890 `
       --sha256 <期望的SHA256>
```

- **进度看状态文件**：`<输出文件>.status.txt`（每 3 秒覆写一次），不是看 stdout ——
  后台跑时 stdout 被缓冲，看不见。
- **中断直接重跑同一条命令**，按 `<输出文件>.progress.json` 续传。
- **`--seconds 45`** = 只跑 45 秒测速，不跑完。

从 HuggingFace 取 SHA256（校验用）：

```
GET https://huggingface.co/api/models/<repo>/tree/main      → 每个文件 lfs.oid 就是 sha256
```

---

## 二、迅雷的真实情况（别再走弯路）

**迅雷 v11.1.12.1692**（"[Windows] 迅雷v11.1.12.1692 不限速最终版"）在
`E:\Program Files (x86)\[Windows] 迅雷v11.1.12.1692 不限速最终版 [Hybase.com]黑域基地\...\Thunder\Program\Thunder.exe`
（路径含 `[` `]`，PowerShell 里**必须用 `-LiteralPath`**，否则 `[` 被当通配符、`Test-Path` 假报不存在）。

| 接口 | 实测结果 |
| :-- | :-- |
| `ThunderAgent.Agent64.1` COM | **注册表里有，能 new 出来，`AddTask` 不报错，但 `CommitTasks()` 抛 `Unexpected HRESULT`** —— 死接口 |
| `GetInfo` / `GetTaskInfo` | 一律 `Value cannot be null (Parameter 'ptr')`，同因 |
| `DownloadSDKServer` 端口 | `9080` 回 **HTTP 400 / `Server: XunLeiDLSDK`**，`/command` `/api` 全 400，无可用 JSON API |
| STA 重试（PowerShell 5.1） | 同样失败 |
| `Thunder.exe <URL>` | **能跑**，但弹「新建任务」窗口要人点确认 |

**结论**：迅雷 11 移除了可脚本化的 COM 通道（2026-07-19 的记忆胶囊就写过「需 GUI 确认」，
2026-10-03 复测确认仍如此）。**要脚本化就只能走 GUI 让人点一下。**

**它值不值得用**：迅雷的"多线程加速"原理就是多连接 HTTP —— 这一点我们自己已经做到（8.7 MB/s）。
它的额外价值只有 **P2P / 离线下载 / 磁力链解析**，**对 HF、GitHub、普通直链毫无加成**，
反而多一个要人点确认的步骤。所以：

| 链接类型 | 用什么 |
| :-- | :-- |
| http/https 直链（HF、GitHub、镜像站） | **`多线程下载.py`** |
| `magnet:` / `ed2k:` / 迅雷专用链 | **迅雷**（只有它能下） |
| 网盘分享（百度/夸克/迅雷云盘） | 迅雷或对应客户端 |

要让迅雷下磁力链，只能"启动 + 人确认"：

```powershell
$t = 'E:\Program Files (x86)\[Windows] 迅雷v11.1.12.1692 不限速最终版 [Hybase.com]黑域基地\[Windows] 迅雷v11.1.12.1692 不限速最终版 [Hybase.com]黑域基地\Thunder\Program\Thunder.exe'
Start-Process -FilePath $t -ArgumentList '"magnet:?xt=urn:btih:..."'
# 然后告诉主人：迅雷弹了确认框，点一下「立即下载」；默认目录在迅雷设置里改
```

---

## 三、踩过的坑（都是实测，不是推测）

1. **预分配会骗人**：`f.truncate(total)` 先把文件撑到满尺寸，
   `Get-Item.Length` 立刻就是满的 —— **拿文件大小当进度会得到完全错误的结论**（本次就被骗了一轮：
   以为下到 91%，其实只有 2.4%）。**进度只看 status.json / SHA256，不看大小。**
2. **多线程写同一个文件会被 NTFS 拖死**：16 个线程各自 `open(...,"r+b")` + `seek` + `write`，
   实测只有 **2.5 MB/s**；同样的 16 连接纯读却是 8.7 MB/s。**慢在写盘，不在网络**。
   解法就是现在的 v2：**网络并发、磁盘只有一个写线程**（有界队列 + 单句柄）。
3. **本机 `NO_PROXY` 含 `[::1]`** —— Python 的 `urllib`/`httpx` 走环境变量会直接炸
   （`httpx.InvalidURL: Invalid port: ':1]'`）。所以脚本里**显式构造 `ProxyHandler`**，
   永远不吃环境变量。
4. **HF 直连不通、必须走代理 `http://127.0.0.1:7890`**；
   `hf-mirror.com` **直连**可用（不用代理），速度与 HF 走代理相当。
5. **分片索引与分片大小绑死**：改 `CHUNK` 会让旧的 `.progress.json` 失效（本次就踩了：
   32MB 片 → 8MB 块，旧索引得乘 4 换算）。**改块大小前先换算或删掉进度文件。**
6. 存档位置：`G:\Users\Administrator\Documents\deepseek-harness\default-workspace\下载工具\多线程下载.py`

---

## 四、下载完必须做的事

1. **校验 SHA256**（`--sha256` 参数会自动校验，不一致返回码 2）。
2. **确认落盘位置**：本机 SSD 只有 C/D/E/I 四块（E 盘最小但常有空间），
   F/G/H/J 全是**机械盘** —— 模型放机械盘会让加载慢好几倍。
3. 下到模型目录后，记进对应的服务配置（如 `E:\AI\Models\`）。
