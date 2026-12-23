# Holmes TAT MCP · 科研服务器

**把 ChatGPT 里的「科研服务器」从源码恢复到自己的私有站点。** 这个仓库保存线上第 12 版（MCP `2.6.1`）的脱敏源码、数据库迁移、构建脚本、测试和中文手册。即使原对话、助手记忆和插件入口都丢了，也可以从这里开始。

[恢复与部署](docs/RECOVERY.md) · [八个工具怎么用](docs/OPERATIONS.md) · [给接手的 AI](AGENTS.md) · [权限与隐私](docs/SECURITY.md) · [版本、验收与校验](docs/RELEASE.md)

> 公开的是程序。真实站点始终应设为仅本人访问。公开模板中没有可用的账号绑定、主机标识、腾讯云凭据或交接文件指纹。不能把此目录直接当成生产站点发布。

## 我误删了什么？

| 现在的情况 | 最短的恢复路径 |
|---|---|
| 只是聊天工具栏找不到插件 | 先查本人账号的已安装插件和原 Sites 项目，再连接原插件。[找回入口](docs/RECOVERY.md#step1) |
| 站点还在，代码被改坏了 | 找回原项目已保存的可用版本，保留 Secrets 与 DB，私有回退。[回滚](docs/RECOVERY.md#rollback) |
| 整个站点已被删除 | 下载这版源码，核对两台主机和所有者，在仓库外生成部署包，重新私有发布。[从零恢复](docs/RECOVERY.md#step2) |
| 交接程序也丢了 | 先恢复受信的服务端依赖，保留历史和锁。[交接程序恢复](docs/RECOVERY.md#host) |
| 只是想本地学习 | 在 Linux 普通用户下运行下方离线检查，不需要云账号。 |

## 复制给没有聊天记忆的 AI

> 请从 https://github.com/hrqz007/Holmes-TAT-MCP 恢复 ChatGPT Sites 版「科研服务器」。先读该仓库 AGENTS.md 和 docs/RECOVERY.md，优先使用经过核验的 v2.6.1 发布版。先区分插件断开、站点版本异常和项目已删，优先复用原项目。若需重建，只在仓库外填写私有参数，保持仅本人访问，腾讯云 Secrets 由本人在私有设置中配置。验证公开版校验清单，运行离线自测，再执行授权内的私有部署。分别检查上海和硅谷的状态、实例归属、只读命令回查与交接版本。禁止输出密钥、公开站点、扩大权限、覆盖实验、启动付费任务或盲目重发。报告每台已验证的项目、未通过项和回滚点。

这段话可以直接发给有 GitHub 和 Sites 操作能力的助手。只想先评估时，把“执行授权内的私有部署”改为“生成恢复方案后停止”。**恢复时不依赖待恢复的插件**，可通过 Sites 管理入口、腾讯云控制台及既有受信 SSH 连接核对资料。

## 它能做什么

| 能力 | 工具 | 关键约束 |
|---|---|---|
| 查状态、运行命令、取回结果 | `server_status`、`execute_command`、`query_result` | 必须指定单台服务器。普通命令以 root 执行，保存执行号，只查不重发 |
| 双向传文件 | `upload_file`、`download_file` | 附件、文本、二进制、续传和完整性校验。默认路径不要求开放新的入站端口 |
| 读交接、执行实验、更新记录 | `research_context`、`research_run`、`research_update` | 服务器、项目和轮次共同定位。多轮先列候选，用户在聊天中选择，实验以 ubuntu 运行 |

插件使用同一个私有 Sites Worker 提供 `/mcp`。腾讯云自动化助手 TAT 负责派发和回查。D1 只保存短期选轮状态。实验记录和成果在各自的服务器上。Windows 桌面版 [Holmes Research MCP](https://github.com/hrqz007/Holmes-Research-MCP) 是独立客户端，两端可复用同一份已核验的交接程序。无需为恢复网页版重装桌面端。

## 本地验证

在 Linux 或 WSL 的 Linux 文件系统中，用普通用户准备 Git、Bash、Node.js 24、Python 3.12、Python cryptography、OpenSSL 和 GNU coreutils。无需安装 npm 依赖。请先确认来源，再运行代码。

~~~bash
git clone --branch v2.6.1 --depth 1 https://github.com/hrqz007/Holmes-TAT-MCP.git
cd Holmes-TAT-MCP
sha256sum -c SHA256SUMS
bash scripts/verify.sh
~~~

也可以从 [发布页](https://github.com/hrqz007/Holmes-TAT-MCP/releases/tag/v2.6.1) 下载 Source code (zip)，在解压后的根目录运行最后两行。测试仅使用临时目录、模拟身份、内存数据库及回环网络。离线通过后，仍需单独验证真正的站点权限和每台云主机。

## 代码从哪里读起

| 想看什么 | 文件 |
|---|---|
| 站点入口、所有者验证、服务器映射、`execute_command`、腾讯云签名与查询过滤 | [worker/index.js](worker/index.js) 中的 `isOwner`、`targets`、`dispatch`、`live` |
| 模型收到的默认 instructions、参数检查、实验回执与旧工具兼容 | [worker/research.js](worker/research.js) 中的 `serverInstructions`、`validateResearch`、`interpretResearch` |
| 多轮实验的聊天选择、定位失败、错误分类 | [worker/choice.js](worker/choice.js) 和 [D1 迁移](drizzle/0000_research_choices.sql) |
| 调用原有交接程序与校验 | [worker/research_bridge.py](worker/research_bridge.py) |
| 上传、下载、接收界面及临时传输进程 | [transfer.js](worker/transfer.js) · [relay.js](worker/relay.js) · [receiver.js](worker/receiver.js) · [transfer.py](worker/transfer.py) |
| 怎样把多份源码装配为一个 Worker | [scripts/source.mjs](scripts/source.mjs) 和 [scripts/build.sh](scripts/build.sh) |
| 如何恢复站点参数 | [参数模板](examples/profile.example.json) · [导出](scripts/export_profile.py) · [私有生成](scripts/prepare_private.py) |

## 署名和许可

包头师范学院-人工智能科研虚拟教研室

沿用同系列项目的 [MIT + NO CLAUDE 许可（MITNC-1.0）](LICENSE)。本项目公开源码，许可包含使用方排除条款。复制、修改和再分发前请阅读完整条款，保留声明。
