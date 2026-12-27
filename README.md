<p align="center">
  <img src="docs/assets/holmes-tat.svg" width="100%" alt="Holmes TAT MCP · 科研服务器，连接上海与硅谷">
</p>

<p align="center"><strong>在 ChatGPT 里管理两台腾讯云服务器，收发文件，按轮次接手科研实验，查看运行中的真实进展。</strong></p>

<p align="center">
  <a href="https://github.com/hrqz007/Holmes-TAT-MCP/archive/refs/heads/main.zip"><img src="docs/assets/download.svg" width="146" alt="下载主分支源码 ZIP"></a>&nbsp;
  <a href="docs/RECOVERY.md"><img src="docs/assets/recover.svg" width="146" alt="部署与恢复"></a>&nbsp;
  <a href="docs/OPERATIONS.md"><img src="docs/assets/manual.svg" width="146" alt="操作手册"></a>&nbsp;
  <a href="AGENTS.md"><img src="docs/assets/agents.svg" width="146" alt="AI 接手指南"></a>
</p>

**2.9.1 · 按需存入 Google Drive**　[上传与回读](docs/GOOGLE_DRIVE.md) · [传输选择](docs/FILE_TRANSFER.md) ·　[怎么看进度](docs/TELEMETRY.md) · [Python 接入](sdk/holmes_progress.py) · [验收与限制](docs/RELEASE.md)

告诉助手“查上海到网盘的通道和余量，不上传文件”。要归档时，明确给出服务器和已脱敏的文件。助手用原机原号确认云端回读。没有定时备份。部署前请看[服务器端前置条件](docs/RECOVERY.md#drive)。

新 Python 实验由 AI 编写上报代码。插件默认在启动前检查入口、提供组件，启动后核验实际快照。漏接时会先通知 AI 补齐。告诉助手“用这次启动的原服务器和执行号查进度”。它会分别报告进程、心跳、最后一次有效进展、分支和实际用量。没有证据的字段显示 `UNKNOWN`。

## 插件不见了，怎么找回？

先检查原来的 ChatGPT Sites 项目。**如果只是断开连接，重新安装原插件就够了。** 需要重建时，再用这里保存的[主分支源码](https://github.com/hrqz007/Holmes-TAT-MCP/archive/refs/heads/main.zip)。需要回滚时保留了 [v2.6.1](https://github.com/hrqz007/Holmes-TAT-MCP/releases/tag/v2.6.1)。

| 你遇到的情况 | 下一步 |
| :--- | :--- |
| 聊天工具栏里找不到插件 | [找回原连接](docs/RECOVERY.md#step1)　核对账号、工作区和原站点 |
| 更新后插件无法使用 | [回滚版本](docs/RECOVERY.md#rollback)　保留原有密钥、数据库和未结束的任务 |
| 整个站点已经删除 | [从源码重建](docs/RECOVERY.md#step2)　在仓库外填写私有参数，分别验收两台主机 |
| 服务器上的交接程序也丢了 | [恢复交接依赖](docs/RECOVERY.md#host)　保护现有实验记录，先核对可信备份 |

<details>
<summary><strong>交给 AI 恢复</strong>　展开后可直接复制这段提示语</summary>

把下面的指令发给能操作 GitHub 和 ChatGPT Sites 的助手。即使没有历史聊天，它也能从仓库接手。

~~~text
请帮我恢复 ChatGPT Sites 版「科研服务器」。
仓库 https://github.com/hrqz007/Holmes-TAT-MCP

先读 AGENTS.md 和 docs/RECOVERY.md，核对 2.9.1 和实际提交号。
先查原插件和原站点，能重新连接或回滚时就复用原项目。
若需重建，先校验源码并离线自测，再按授权私有部署。
只在仓库外填写私有参数，腾讯云密钥由我在站点私有设置中配置。
保持仅本人访问，禁止输出密钥、扩大权限或覆盖已有实验。
分别核对上海和硅谷的实例、在线状态、只读命令回查和交接版本。
不启动付费任务，不重发结果未知的命令。
完成后逐台报告通过项、未验证项和回滚方法。
~~~

如果只想先检查能否恢复，加一句“生成恢复方案后停止，暂不部署”。

</details>

> [!IMPORTANT]
> 公开模板已脱敏，不能直接部署到生产环境。真实站点应设为**仅本人访问**。密钥、实例 ID 和实验数据需要单独保管。[查看安全说明](docs/SECURITY.md)

## 在聊天里使用

| 可以这样说 | 插件怎样处理 |
| :--- | :--- |
| **“分别看看两台服务器还剩多少磁盘空间。”** | 分别查询上海和硅谷。每条命令只发给指定的实例，按原执行号取回结果。 |
| **“把上海这轮实验的报告下载给我。”** | 先核对项目、轮次和文件，再生成私有下载链接。AI 也能分段取回文件并核对完整性。 |
| **“接着做硅谷的记忆实验。”** | 先读该项目的交接。有多轮时只列候选，等你在聊天里回复“选第二个”。 |
| **“分析完把进度交给下一个 AI。”** | 重读最新记录，补上证据、结论、风险和下一步，再回读确认保存的版本。 |

<details>
<summary><strong>查看全部 10 个 MCP 工具</strong>　命令管理 · 文件传输 · 科研交接</summary>

每次调用都要明确指定 `shanghai` 或 `siliconvalley`。接手实验时再核对项目和完整轮次。

| 功能 | 工具 | 使用要点 |
| :--- | :--- | :--- |
| 服务器管理 | `server_status`<br>`execute_command`<br>`query_result` | 普通命令以 `root` 执行。只提交一次，结果未知时保留原执行号。 |
| 双向传输 | `upload_file`<br>`download_file` | 支持断点续传和 SHA-256 校验，默认无需开放新的入站端口。 |
| Google Drive | `drive_status`<br>`drive_upload` | 上海经硅谷，硅谷直传。仅按需上传一个文件，回读核对字节和 SHA-256。需单独部署服务器程序。 |
| 实验交接 | `research_context`<br>`research_run`<br>`research_update` | 受管实验以 `ubuntu` 运行。定位失败就停止，纯查询不写入交接。 |

[打开操作手册，查看参数、完整示例与错误处理 →](docs/OPERATIONS.md)

</details>

### 实验记录存在哪里？

实验记录和结果文件留在各自的服务器上。私有 Sites 站点通过 `/mcp` 接收请求，由腾讯云自动化助手（TAT）执行并回查。D1 只保存短期选轮状态。

Windows 桌面端 [Holmes Research MCP](https://github.com/hrqz007/Holmes-Research-MCP) 可以复用同一份已核验的交接程序。恢复网页版时无需重装桌面端。

## 本地验证

使用 Linux 或 WSL 的普通用户，在 Linux 文件系统中运行。需要 Git、Bash、Node.js 24、Python 3.12、cryptography、OpenSSL 和 GNU coreutils。无需云账号或 npm 依赖。

~~~bash
git clone --branch main --depth 1 https://github.com/hrqz007/Holmes-TAT-MCP.git
cd Holmes-TAT-MCP
sha256sum -c SHA256SUMS
bash scripts/verify.sh
~~~

下载 ZIP 后，在解压目录运行最后两行即可。离线测试使用模拟身份、临时目录、内存数据库和本机回环网络。上线后还要分别验证两台主机。

**[2.9.1 验收记录](docs/RELEASE.md)**　73 项 Node 测试 · 8 项网盘客户端测试 · 7 项启动检查 · 13 项遥测测试 · 5 组恢复自测

<details>
<summary><strong>源码导读</strong>　从一条命令如何抵达服务器读起</summary>

| 想了解的内容 | 代码入口 |
| :--- | :--- |
| 谁能访问、命令发往哪台主机、怎样回查结果 | [worker/index.js](worker/index.js) 中的 `isOwner`、`targets`、`dispatch`、`live` |
| AI 收到的默认指令、参数检查和实验回执 | [worker/research.js](worker/research.js) 中的 `serverInstructions`、`validateResearch`、`interpretResearch` |
| 多轮选择、定位失败和错误分类 | [worker/choice.js](worker/choice.js) · [D1 迁移](drizzle/0000_research_choices.sql) |
| 怎样调用和核验已有的交接程序 | [worker/research_bridge.py](worker/research_bridge.py) |
| 上传、下载、接收界面和临时传输进程 | [transfer.js](worker/transfer.js) · [relay.js](worker/relay.js) · [receiver.js](worker/receiver.js) · [transfer.py](worker/transfer.py) |
| 怎样检查启动和提供组件 | [启动适配器](worker/telemetry_launch.py) · [Python 组件](sdk/holmes_progress.py) |
| 怎样核对进度与脱敏 | [查询接口](worker/telemetry.js) · [只读采样](worker/telemetry_reader.py) · [遥测规范](docs/TELEMETRY.md) |
| 怎样构建 Worker | [scripts/source.mjs](scripts/source.mjs) · [scripts/build.sh](scripts/build.sh) |
| 怎样导出和恢复私有参数 | [参数模板](examples/profile.example.json) · [导出](scripts/export_profile.py) · [生成](scripts/prepare_private.py) |

</details>

---

<p align="center">
  <strong>包头师范学院-人工智能科研虚拟教研室</strong><br>
  <a href="LICENSE">MIT + NO CLAUDE（MITNC-1.0）</a> · 许可含使用方排除条款，复制和再分发时请保留声明。
</p>
