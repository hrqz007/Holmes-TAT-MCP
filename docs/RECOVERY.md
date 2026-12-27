# 从零找回「科研服务器」

本手册按 ChatGPT Sites 版 MCP 2.9.1 编写。各站独立编号。判断恢复成功看代码版本、身份、工具和两台主机的实测结果。

**源码只解决程序丢失。** 恢复还需要原所有者登录、腾讯云管理权、两台轻量实例、受信的交接依赖及可用的专用凭据。如果这些资料全丢了，先通过对应服务的官方流程找回权限。切勿根据历史截图猜测当前目标。

<a id="step1"></a>
## 1　先找原件

1. 在本人 ChatGPT 账号和原工作区中查插件列表、Sites 列表与项目设置。搜索“科研服务器”及 `research-server`，比对所有者、私有范围、版本和 MCP 连接信息。执行助手有 Sites 工具时，可用 `list_sites`、`get_site(include_mcp_connection=true)`、`list_site_versions` 和 `get_site_version`。同名不代表同一站点。
2. **只是移除或断开**，从原插件卡片连接或重新安装，刷新工具清单，直接按第 6 节验收。无需另建站点、重置密钥或修改实验主机。
3. **站点还在但版本坏了**，先记下当前生产发布、上一个可用版本、访问范围、DB、未结束任务和原执行号。已有可用归档可直接[私有回滚](#rollback)。若当前生产代码比本快照更新，先比较变化。恢复旧版不能覆盖尚未备份的新功能。
4. **站点已删或源码损坏**，继续下面的步骤。确认项目确实不存在时才新建。若只需检查能否恢复，在离线阶段停止。
5. **服务器上的交接文件也损坏**，先保护主机资料，读[依赖恢复](#host)。GitHub 没有保存用户的实验数据、历史对话、TAT 回执或 D1 内容。

<a id="step2"></a>
## 2　取回可信快照并离线验证

在 Linux 或 WSL 的 Linux 文件系统内使用普通用户。参考环境为 Node.js 24、Python 3.12、cryptography、OpenSSL、Bash 和 coreutils。Node 内置 SQLite 用于测试，构建不依赖 npm 包。用运行测试的同一用户准备仓库外的私有目录，不使用共享同步盘或会自动推送的目录。

~~~bash
git clone --branch main --depth 1 https://github.com/hrqz007/Holmes-TAT-MCP.git
cd Holmes-TAT-MCP
git rev-parse HEAD
sha256sum -c SHA256SUMS
node -v
python3 -c 'import cryptography, sqlite3'
openssl version
bash scripts/verify.sh
~~~

若从 [主分支](https://github.com/hrqz007/Holmes-TAT-MCP/archive/refs/heads/main.zip) 下载 ZIP，保留隐藏文件并跳过 Git 命令。将提交号与之前独立保存的发布记录比较。校验清单能发现内容损坏，不能单独证明作者身份。脚本会重建当前副本的 dist，测试默认不访问云服务。任何失败都要先定位。参考结果见 [发布记录](RELEASE.md)。

<a id="step3"></a>
## 3　恢复私有参数

在刚才的仓库根目录打开一个持续的终端会话。下列命令建立全新、仅当前用户可读的工作目录。如果 HOME 自身是 Git 仓库，请改用其他受控的本地目录。保留变量供后续步骤使用。

~~~bash
umask 077
PRIVATE="$(mktemp -d "$HOME/tat-restore.XXXXXXXX")"
PROFILE="$PRIVATE/site.private.json"
~~~

### 路径 A　手里有可信私有源码

导出脚本必须与私有源码版本一致。从 2.8.0 升级时，用[此前的固定提交](https://github.com/hrqz007/Holmes-TAT-MCP/tree/ba68332f78a6162ef82751ee1064f911d8fbee07)导出配置，再切回本版生成部署文件。从第 16 版升级时，先使用 [2.7.3 固定提交](https://github.com/hrqz007/Holmes-TAT-MCP/tree/763f27a79e4b3ec0f0d6b3fc45923506ac88f84c) 的导出脚本，再用本版生成。若从 2.6.1 升级，用 [v2.6.1 模板](https://github.com/hrqz007/Holmes-TAT-MCP/releases/tag/v2.6.1)的脚本完成下面这一次导出，然后回到 2.7.3 目录完成生成和验证。不要跳过任何指纹检查。

使用原项目的私有源码目录，里面应有 worker、drizzle、scripts、package.json 和隐藏的 .openai/hosting.json。不能把这一目录推到 GitHub。将下一行中的路径换成真实的本地绝对路径。

~~~bash
python3 -IB scripts/export_profile.py --source /absolute/path/to/old-private-source --out "$PROFILE"
~~~

脚本只读指定文件，对比重新生成的 19 个文件（2.8.0 为 18 个，2.7.3 为 16 个，2.6.1 为 14 个），必须逐字节相同才导出。输出仅含站点参数和所有者摘要，不会读取环境变量里的云密钥。旧代码不同会拒绝导出。若项目已重建，务必把 `project_id` 改为新站 ID。若登录邮箱变了，独立核验所有者后用 `owner_email` 替换 `owner_digest`。不要同时填写两者。

### 路径 B　只有公开仓库

若原项目已删，在本人账号下创建一个**私有、尚未发布**的 Sites 项目，启用 MCP 插件能力，记下新项目的精确 ID。若原站存在，使用原项目 ID。项目 ID 取自受信 Sites 项目元数据，不能填 GitHub 仓库名、网站地址、插件编号或其他项目的 ID。

~~~bash
install -m 600 examples/profile.example.json "$PROFILE"
~~~

在受控环境用本地编辑器填写这份文件。不要把真实内容发给聊天助手。只有本人能访问的配置目录也需要备份保护。

| 字段 | 从哪里找，如何核对 |
|---|---|
| `project_id` | 目标 Sites 项目的 ID。当前模板校验平台的 `appgprj_` 前缀加 32 个小写字母或数字。格式改变时先审核兼容性 |
| `owner_email` 或 `owner_digest` | 经平台验证的站点所有者邮箱，或旧源码中的所有者摘要。生成器将邮箱转小写并计算带固定前缀的 SHA-256，部署目录不留邮箱原文。摘要同样私密 |
| `instances.shanghai` | 腾讯云轻量应用服务器控制台，核对上海 `ap-shanghai` 的实例 ID，不能填公网 IP 或主机名 |
| `instances.siliconvalley` | 同一控制台核对硅谷 `na-siliconvalley` 的实例 ID。两处 ID 必须不同。本版校验 `lhins-` 后接 8 位小写字母或数字，生成器不能代替地域核对 |
| `root` | 核准的科研根目录，两台相同。格式为 `/home/ubuntu/单段目录名`。通过受信的桌面 HRM 站点清单或服务器管理记录核对，禁止照抄公开示例 |
| `roles.reviewer`、`roles.operator` | 原交接程序中除 holmes 外的两个轮次负责人标识，按原顺序填写。用已有清单和脚本核对，不能改写历史轮次 |
| `operator_title` | 站点提示中展示的助手称呼，不参与登录或授权。恢复相同字节需填原值 |
| `handoff.script`、`handoff.guide` | 两份已审核服务端文件的 SHA-256，小写 64 位。两台应与同一受信基线一致。不要信任单台自报的未知摘要 |

**禁止在此 JSON 里填写腾讯云密钥、模型 API Key、私钥、登录密码、签名链接或令牌。** 生成器拒绝多余字段、同一实例重复、弱占位值、权限过宽的配置、已存在的输出目录和 Git 目录内的输出。

<a id="host"></a>
### 没有旧插件时，如何检查交接依赖

优先从本人维护的私有 HRM 站点清单、独立备份和原服务器控制台恢复信息。在受信账户登录的两台机器上各自核对。普通维护用 TAT 的 root，交接程序与科研实验用 `ubuntu`。服务器应有可用的 TAT 客户端、systemd、runuser、`/usr/bin/python3`（参考 3.12）、其可导入的 cryptography 及已存在的科研根目录。

在**本地**先确认目标主机公钥与受信记录一致。已有授权 SSH 的用户可把下面的占位主机名和根目录换成真实值，通过标准输入送入只读脚本。也可以在可信控制台以 ubuntu 身份运行同一脚本。禁止跳过主机校验。

~~~bash
ssh -o StrictHostKeyChecking=yes ubuntu@SHANGHAI_HOST \
  '/usr/bin/python3 -I -B - --server shanghai --root /home/ubuntu/REPLACE_ME' < scripts/check_host.py
ssh -o StrictHostKeyChecking=yes ubuntu@SILICONVALLEY_HOST \
  '/usr/bin/python3 -I -B - --server siliconvalley --root /home/ubuntu/REPLACE_ME' < scripts/check_host.py
~~~

脚本静态检查两份文件与预期主机映射，不执行被检查的代码。只在私有环境比较输出。根目录下应有以下文件。

- `projects/research-handoff/src/handoff.py` 与 `docs/research-handoff.md`。二者均为 ubuntu 持有、无链接、非组写及非其他用户可写、单文件不超过 64 KiB。
- 原项目的 `projects/<project>/README.md` 及既有实验、交接和规则文件。不要通过重新生成目录或覆盖锁来“修复”版本冲突。

若两台输出不一致、与可信基线不同、脚本缺失或格式变化，停止交接验收。先恢复原来审核过的备份。**新建空白实验室**可参考 [HRM v1.1.0 站点管理员手册](https://github.com/hrqz007/Holmes-Research-MCP/blob/v1.1.0/docs/site.md) 中的主机导出流程。为本插件使用固定别名 `shanghai` 和 `siliconvalley`，核对主机、角色、路径及工作流 v2 / 格式 1，独立审核导出物，受控安装后重验。公开 HRM 的通用示例无法直接替代私人实验记录。恢复原插件无需重装交接程序。

## 4　生成和验证私有部署目录

~~~bash
python3 -IB scripts/prepare_private.py --config "$PROFILE" --out "$PRIVATE/source"
(
  cd "$PRIVATE/source"
  bash scripts/build.sh
  node scripts/validate-artifact.mjs
  tar -C dist -czf "$PRIVATE/preview.tar.gz" .openai server
  tar -tzf "$PRIVATE/preview.tar.gz"
)
~~~

只从公开模板读取 19 份部署文件。检查预览归档根目录中的 `server/index.js`、`.openai/hosting.json` 和 `.openai/drizzle/0000_research_choices.sql`。不能多包一层 dist，也不能漏掉点号目录。`preview.tar.gz` 含私有信息，不能上传到 GitHub 或放到公共下载页。源码、配置和预览均分开放在仓库之外。

## 5　部署到 ChatGPT Sites，保持仅本人访问

下列是当前管理接口的操作顺序，交给已获授权、具备 Sites 管理能力的助手执行。界面和工具名可能变化，以当时账号支持的私有发布流程为准。GitHub Pages 不能运行此后端。没有受信的身份网关或仅本人访问能力就停止。

1. **确认项目**。用 `get_site` 检查所有者和实际访问范围。如需建站，用 `create_site` 建立私有项目并取得项目 ID，再完成第 3、4 节。关闭自动推送发布，确保操作对象是该站点的私有源码分支。切勿把 GitHub 公共仓库设成部署目标。
2. **准备私有提交**。用 Sites 为站点提供的授权检出目标分支。只从 `$PRIVATE/source` 按生成器的 `FILES` 清单复制 19 个相对路径到该私有检出目录，含隐藏清单和迁移，不复制 dist、配置 JSON、压缩包、Git 历史或其他项目。核对差异和执行权限，提交并推送到站点自己的私有远端。发现未知改动先停，不强推。已有归档回滚不需要重新推送。
3. **从已推送的私有提交构建**。确认工作区干净、提交等于站点分支 HEAD，并检查 manifest 的 project_id、`capabilities: ["mcp"]` 和 `d1: "DB"`。在该提交检出目录运行下面命令。传给 Sites 的是私有提交号和此次产物，不能用 GitHub 公开仓库的提交号。

~~~bash
git status --short
git rev-parse HEAD
bash scripts/build.sh
node scripts/validate-artifact.mjs
tar -C dist -czf "$PRIVATE/deploy.tar.gz" .openai server
tar -tzf "$PRIVATE/deploy.tar.gz"
~~~

4. **数据库**。让 Sites 通过归档中的迁移创建 D1 表 `research_choices`，绑定名为 `DB`。原站复用现有绑定及迁移记录，不能重复手工建表、删除数据库或改迁移编号。新站可从空表开始。旧选项失效时重新列候选，不能复用历史选择标识。
5. **发布**。确认目标为仅本人后调用 `save_version_and_deploy_private`，传入项目 ID、站点分支完整 commit_sha 和本地部署归档绝对路径。也可先 `save_site_version` 再 `deploy_private_site_version`。跟踪 `get_deployment_status`，等到 `succeeded`，再核对访问范围和 MCP 连接。失败时先检查版本和部署状态，不盲目重试。按平台提示由所有者查看并安装插件卡片。若平台只能公开或分享给整个工作区，停止。
6. **凭据**。原站复用已有 Secrets，绝不清空有效配置做测试。全新站点可先无凭据测试 mock。之后由本人在目标站点的设置中把 `TENCENTCLOUD_SECRET_ID` 和 `TENCENTCLOUD_SECRET_KEY` 作为两项服务端 Secrets 配置，按当前平台要求重新私有发布使之生效。丢失时由本人通过腾讯云受控换发专用凭据。只有配置过专用 HTTPS 直连时才需要两项 FILE_HOST。见 [最低权限与文件通道](SECURITY.md)。

## 6　双机只读验收

先确认站点只有本人可访问、错误身份被拒绝、客户端工具清单与 [十个工具](OPERATIONS.md) 一致。检查登录与权限应使用平台提供的访问检查或隔离测试，不要在公网上伪造身份头。真实验收须有本人对相应主机的操作授权。

| 检查 | 上海 | 硅谷 | 通过条件 |
|---|---|---|---|
| `server_status` | `shanghai` | `siliconvalley` | 返回插件 2.9.1、正确地域和各自实例 ID，核对控制台 |
| 无凭据模拟（仅新站） | `hostname` | `whoami` | `mode=mock`、`simulated=true`，模拟号仅原机可查。不能据此宣布上线 |
| 两项 Secrets 生效后 | `ap-shanghai` | `na-siliconvalley` | `mode=live`、`simulated=false`、`agent_status` 在线 |
| `execute_command` 后 `query_result` | `hostname` | `hostname` | 每台只提交一次，原机原号，输出逐台符合独立主机记录，退出 0，未截断 |
| `research_context` | `action=info` | `action=info` | `verified=true`、`handoff.workflow_version=2`、`format=1`，摘要及目标一致 |
| 选轮状态 | 授权项目只读 context | 另一个明确项目只读 context | D1 可用，多轮只列候选，未选不读详情，无合适项目时注明未测 |

`info` 和 `context` 会通过 TAT 派发短时读取任务。`context` 可能更新选轮临时状态，纯查询不写实验交接。遇到未终态先用原执行号查回。不要在真实服务器上刻意用错误机器查询任务、制造程序故障或启动付费实验。文件收发、写入交接和实验启动另需明确授权及独立测试资料。不能把未测试能力写成已通过。

### 实时遥测的增量验收

2.9.1 增加网盘适配器和独立的服务器端程序，保留原 D1 迁移、凭据、交接脚本和实验进程。部署前保留可用的旧站版本与构建归档。若升级涉及可能影响在跑任务的主机变更，保持原部署。先通过离线测试，再用获准的隔离项目验证 [Python 示例](TELEMETRY.md)。构建必须包含 `sdk/holmes_progress.py` 和 `worker/telemetry_launch.py`。新 Python 任务运行时自动提供组件，不批量改写旧项目。用隔离脚本核对未接入时程序没有执行，再从新的、已授权的正确示例核验真实快照。检查运行中原机原号能取得绑定的快照、第二次游标能续读、退出码仍可查。没有获准的测试项目时只运行离线验收，并注明尚未实测。

<a id="rollback"></a>
## 7　回滚和收尾

- **2.9.1 的快速回退**。先停止新上传，保留所有执行号，按[手册](GOOGLE_DRIVE.md)恢复上一私有版与服务器文件。无需修改原有实验或数据库。
- **2.8.0 的快速回退**。单次查询可传 `include_progress=false`。若需回退整个插件，在原站私有重新发布升级前已确认的 2.7.3 版本（原站第 16 版），核对访问范围、双机状态、工具清单和已知终态回执。回退后停止传 telemetry_mode，保留原号查询。依赖自动挂载的新脚本在回退后须先按旧版准备 SDK 及导入路径，再启动未来任务。不要重启实验或删除进度文件。
- **已有站点**。暂停新提交，保留所有原执行号，检查原来记录的可用版本是否仍与交接依赖兼容。用 `deploy_private_site_version` 指向原项目的已保存版本，等待成功后重做第 6 节。不要删除 DB。回滚程序不会自动恢复 Secrets、数据、网络设置或已运行程序。
- **全新站点**。未通过验收时保持私有并停用连接。没有上个可用版本就从可信标签重新构建。不要清理旧站、重置原机记录或重复执行原任务。
- **完成后**。在本人受控的加密存储中保存发布标签、提交号、私有参数、访问设置和两份已审核交接文件的备份。云凭据单独保管。确认可恢复后清除本次生成的临时私有副本，避免在共享终端留下内容。今后升级还需刷新公开快照。

相关官方说明见 [Sites 插件的发布与连接](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)、[Sites 的创建与使用](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites) 和 [腾讯云 TAT 资源权限](https://cloud.tencent.com/document/product/598/70026)。

<a id="drive"></a>
## 单独恢复网盘能力

公开包仅含应用源码、CLI 和接收程序，不含任何已授权的账号、私钥、主机地址和本机配置。恢复站点不会自动修改服务器。仅有站点时原八个入口仍可独立工作。以下过程假定已有可信的单向受限通道，不能用普通远程 shell 替代。若原通道已丢失，应先按机主私有基线重建，未核验前保持网盘功能停用。

1. 先保存原两端文件、权限和摘要。检查 Python 3.11+、系统用户 ubuntu、专用账号和各自的研究根目录。核对交接脚本和指南与已信任的版本相同。不要自动信任新机器的任何摘要。
2. 硅谷核对 ubuntu 已配置的 rclone 远端 gdrive 和 drive.file 授权。原接收服务以 ubuntu 运行，使用专用的本地套接字和私有状态目录 /var/lib/holmes-relay。只接受经固定来源和强制命令 holmes-put-v1 送入的标准输入。禁止开放额外端口。安装 server/receive.py 到 /usr/local/lib/holmes-relay/receive.py，root 所有，0755。仅硅谷本机程序可以通过固定参数 --local 选择直传目录。
3. 上海检查专用 holmes-send 账号和原受限通道。/etc/holmes-relay/known_hosts 应只有一条预先核实的目标 IP 和 Ed25519 主机公钥，sender 为该账号专有的既有身份文件。不要把这些文件放进 Git。远端只允许 holmes-drop 的受限子命令，不开放代理或转发。
4. 两地把 server/holmes_drive.py 安装到 /usr/local/bin/holmes-drive，root 所有，0750。分别配置 /etc/holmes-relay/drive.json，root 所有，0600，父目录不可被其他用户修改。四个字段为 server（对应本机名）、root（已验证的绝对研究根目录）、script 和 guide（私有配置 handoff 中核准的两个 SHA-256）。CLI 不接受客户端覆盖目标、账号或配置。示例文档中的 research-lab 要换成本机根目录。
5. 各自运行离线测试，核对身份与受限通道后先查状态。仅在得到上传授权时使用无敏感样本，核对原机原号和完整回执。实际文件与定时任务不会随本仓库恢复。
