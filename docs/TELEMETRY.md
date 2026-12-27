# 运行中怎样知道实验做到哪一步

适用版本为 MCP 2.8.0 和 2.9.1。查询仍然只需要启动时保存的服务器和 TAT 编号。下面的编号均为示例。不要替换成 HRM 的 task_id。

```json
{"server":"shanghai","invocation_id":"inv-example"}
```

若要续读，只给同一执行号传上一次得到的数字游标。首次可以省略。只想看原 TAT 状态和终态回执时加 `include_progress=false`。

```json
{"server":"shanghai","invocation_id":"inv-example","after_seq":16}
```

## 看懂结果

`source_checks` 单独报告 `progress`、`result`、`ledger`、`tasks`。`TOO_LARGE` 表示超出读取上限，`UNBOUND` 表示旧记录缺少必要坐标，`UNRECOGNIZED` 表示没有可映射的指标。某个可选来源损坏时保留其他有效指标。来源坐标冲突时整次停止。

先看 `stop`。值为 true 时按回执停下，不能换机、换轮、猜编号、用命令或文件补查。只给项目名的接手任务仍然先用 `research_context`，多轮由用户直接在聊天选择。已明确要求查询原执行号时，不需要为了看状态再开一次项目清单。

外层 `server / region / instance_id / project / run / invocation_id / event_id` 确定实验。`status` 是原 TAT 任务状态。原任务运行时 `verified=false` 表示还没有最终回执。`telemetry.bound=true` 只说明采样与当次活动启动匹配，不能证明实验数据正确。时间使用 UTC，末尾 Z，对照北京时间加 8 小时。

| 问题 | 读哪个字段 | 怎样解释 |
|---|---|---|
| 程序还在吗 | `process_present` | 同一用户、进程号和 Linux 启动时钟均匹配，且进程未成僵尸。没上报身份时未知 |
| 还在回应吗 | `heartbeat_at`、`heartbeat` | 明确上报后 60 秒以内为 FRESH，超过为 STALE。与 TAT 客户端心跳无关 |
| 有实质进展吗 | `last_progress_at`、`progress_age_s`、`actions` | 对照上次有效推进时间和任务指标。一次心跳、日志刷新、发起请求都不能证明取得进展 |
| 正在做什么 | `program_state`、`branches`、`score`、`completed` | 状态由程序报告，分支只回数字编号及白名单指标。分支编号由写入端固定，旧列表没有编号时按原位置从 1 编号 |
| 是在等模型吗 | `pending`、`api_wait_s`、`api_latency_ms` | 请求未决或明确等待 API 时才按显式 `waiting_since` 算等待秒数。最近请求耗时以毫秒计 |
| 用了多少 | `requests / succeeded / failed / pending`，Token 字段 | 使用报告值。缓存和推理可能已包含在输入或输出内，不重复加总。剩余额度不自行用总量推算 |
| 主机有压力吗 | `host` | 约 80 毫秒整机 CPU 采样，内存、Swap、项目所在文件系统的总量、已用、可用均为字节。不能当作实验独占资源 |
| 上次看到哪里 | `events / next_seq / log_gap`、`trajectory` | 最近 12 条枚举事件，按序号过滤。缺口为 true 表示前面的事件已滚出。轨迹只给已存在的固定项目相对路径 |

例如 TAT 仍为 RUNNING，进程在、心跳新鲜、上次推进是 95 秒前、请求已等 93 秒。可以报告“进程还在响应，95 秒未报告新动作，当前请求已等 93 秒”。不能据此判死、取消或重跑。

`UNKNOWN` 表示无可用证据。没有样本时不要把字段解释为 0、空日志或失败。`MISSING / INVALID / UNSUPPORTED / STALE / PARTIAL` 分别表示文件缺失、损坏、格式或布局不支持、文件早于启动、只取得部分来源。无论运行中如何，终态沿用原回执的 `query_succeeded`、`verified`、`program_state`、`program_exit_code` 和 `tat_exit_code`。`PROGRAM_FAILED` 是已取得程序失败的回执。遥测不覆盖终态，也不追加交接。

## 默认接入与启动核验

新智能体实验由编写代码的 AI 负责接入，用户无需专门提醒。运行入口仍为 `research_run`，默认 `telemetry_mode=auto`。只在用户已授权范围内启动。沿用原来的服务器、项目、选轮、读回、模型、预算和失败停止规则。

1. **写程序时**，用下面的模板在主进程初始化。先记录 START，再进行环境初始化或模型请求。为每个分支记录有效动作、请求开始和返回、异常及已知用量。应用按需发心跳。不要把心跳当作有效推进，不要代填缺失指标。
2. **启动前**，原 TAT 适配器以 ubuntu 静态检查可识别的 Python 入口。只解析本项目内安全的 Python 源文件（上限 512 KiB）、可定位的模块文件或内联语句。检查导入、Progress 实例和 update 调用。不导入或试跑实验代码，注释、字符串和其他对象的 update 不能代替启动检查。间接调用、动态导入和条件分支不能完全靠静态分析确认。
3. **发现遗漏时**，若同时收到 `telemetry_check=SETUP_REQUIRED`、`command_started=false`、`next_action=ADD_TELEMETRY`，说明这次 TAT 预检已经结束，本次没有登记启动事件或执行实验程序。检查 preflight 字段。NO_WRITER 表示没找到写入点，ISOLATED_IMPORT 表示隔离解释器需要明确导入路径，UNINSPECTABLE 表示无法安全识别入口。由 AI 在已有授权范围补齐并复核交接。只有确认未执行、授权和版本仍有效，才可提交修正后的程序。拒绝查询、超时、未知结果或真正的程序失败均不可借此重发。
4. **启动后**，对 Python、常见包装器和显式模式，插件会有限等候，按原执行号自动采样一次。快速结束时核验实际产生的文件。只在核准坐标内检查。运行中没有样本时仍可能处于排队或初始化阶段。只用原号稍后复查。插件不在后台长期轮询，不自动修改、重启或终止已运行的实验。
5. **兼容模式**，旧程序必须原样运行时可显式用 `legacy`。续做已带执行记录的历史程序时，可识别未接组件的普通入口。已有等效上报或经独立模块接入时，核实后可用 `custom`。两者都不自动挂载 SDK。非 Python 命令保留原权限，原生二进制不做 Python 语法判断。不得为跳过新程序接入而改用旧模式、改走普通命令或切换服务器。

| telemetry_check | 含义与下一步 |
|---|---|
| STARTING / UNKNOWN | 首份报告未确认。运行中保留原号复查 |
| SNAPSHOT | 一份本次启动的 v1 快照已通过核验。只凭这一份不能宣称持续更新 |
| UPDATED | 当前 SDK 的 write_seq 至少为 2。只说明报告写过多次，实际推进另看动作、分数与 last_progress_at |
| MISSING / INVALID / STALE | 报告缺失、无效或过期。报告限制并保留现场。禁止用重跑修复 |
| LEGACY_UNVERIFIED / REPLAY | 旧格式没有完整 v1 证据，或这次仅返回已有事件。不能当作新实验已接入 |
| BINDING_FAILED | 归属冲突，停止。即使终态已有退出码也不能归入错误轮次 |

`telemetry_check` 说明上报状态，不证明科研结论正确。程序真正的结果以 `query_result` 的终态回执为准。提交时已返回终态也要保存原编号，不能再调用一次启动。SDK 与运行代码只共用本轮进程环境，正常结束后清理临时组件。它不会修改全局 Python、模型配置、交接脚本或项目源文件。

## 新 Python 实验的最小接法

默认模式识别后自动挂载 [holmes_progress.py](../sdk/holmes_progress.py)，无需手工上传或安装。仅在已获准的新轮次中使用 `research_run` 启动。SDK 使用标准库，无需安装服务。一个启动只由前台主进程创建一个实例，分支把累计值交给它。线程共享该实例。下面只模拟一次环境动作，不联网。

```python
import os
import sys

# 由插件在这一次运行时提供，在 -I 隔离模式下也能使用。
sys.path.insert(0, os.environ["HOLMES_PROGRESS_SDK"])
from holmes_progress import Progress, utc_now

p = Progress()
p.update("START", program_state="RUNNING", actions=0, completed=False)
p.update("STEP", advance=True, actions=1, score=0.25,
         branches=[{"branch": 1, "program_state": "RUNNING", "actions": 1}])
p.heartbeat()  # 只证明这个调用点还有响应。不会把进展时间推后。
p.update("END", advance=True, program_state="COMPLETED", completed=True)
```

实际发起模型请求前，可在原有统一模型调用处记 `p.update("API_START", program_state="WAITING_API", waiting_since=utc_now(), pending=1)`。收到结果后传实测累计用量并用 `waiting_since=None` 清除等待。阻塞调用期间只有显式调用 `heartbeat()` 才刷新心跳。并行等待用各自分支时间，不把某个请求的等待算到所有分支。异常使用固定类别，保留原异常和退出语义，不把异常文本送给 SDK。组件不调用模型，不自动重试或切换供应商。

## progress.json v1

- 目录为项目下 `runs/<run>/<server>/progress.json`。SDK 从 `HOLMES_PROGRESS_CONTEXT` 读取本次启动的坐标与启动摘要。不要打印环境变量或手造上下文。启动摘要来自签名绑定的 SHA-256，不能当作认证令牌。文件包含整数 `schema_version=1`、`server`、`project`、`run`、`event_id`、`launch_id`、带时区的 `updated_at`。不保存云端凭据、启动命令或提示词。
- 可选时间有 `heartbeat_at`、`last_progress_at`、`waiting_since`。进程证据为 `pid`、`pid_start_ticks`。`started_at` 和 `elapsed_s` 由已核验的启动事件计算，`sampled_at` 是本次探针采样完成时间。旧文件的修改时间不代替心跳或有效进展。
- 可选累计非负整数有 `requests succeeded failed pending input_tokens output_tokens cached_tokens cache_read_tokens cache_write_tokens reasoning_tokens total_tokens budget_tokens remaining_tokens actions rate_limited timeouts other_errors`。可用 `api_latency_ms`、`score`、布尔 `completed`。未报告的字段省略，显式传 None 可清除。给出的 0 与未知不同。
- `program_state` 允许 PLANNED、PENDING、RUNNING、WAITING、WAITING_API、PAUSED、BLOCKED、SUCCEEDED、COMPLETED、FAILED、CANCELLED、TIMEOUT。`last_error` 只接受 RATE_LIMIT、TIMEOUT、NETWORK、AUTH、SERVER、INVALID_RESPONSE、OTHER。`branches` 中每个条目有独立数字 `branch` 及相同指标，最多返回 8 个，查看 `branches_truncated`。
- `events` 仅保留递增整数 `seq`、带时区 `at`、可选数字 `branch` 及 `kind`。事件只接受 START、STEP、API_START、API_OK、API_ERROR、RATE_LIMIT、TIMEOUT、CHECKPOINT、BRANCH_DONE、END、ERROR。`advance=True` 必须由实验依据实际完成的动作明确传入。使用同目录临时文件、fsync 和原子替换，文件权限 0600，快照上限 64 KiB。

## 旧程序与边界

1. 原来普通命令有机会返回运行中的部分输出。共享交接程序把实验 stdout 和 stderr 都交给标准错误，适配器仅接收正式 JSON。旧查询在 RUNNING 时只给定位与状态。保持原有隔离，严禁透传原始实验输出。
2. 仅对命令正文和签名一致、原实例与原号匹配、未截断的活动 `research_run` 额外发起一次固定只读 TAT 命令。先后检查待选和活动事件，核验所有者、主机、脚本指纹、启动版本、事件和参数摘要。探针以 ubuntu 执行，最久 12 秒。插件短暂等候并查询探针，无常驻服务、端口、写交接、模型调用或实验重发。原状态和采样有几秒时间差，等待与收尾竞态可显示未知。仅按需查询，避免密集轮询。TAT 控制台会有短任务记录。
3. 本机轮次目录中依次识别 `progress.json`、`result.json`、`resources.jsonl`、`tasks/task-1/result.json` 等任务结果。主快照优先。若旧进度只列部分分支，额外的每任务回执单列在 `task_results`。不要和 `branches` 重复相加，或按数组下标猜配。纯数字目录保留编号，其他安全目录名仅显示本次启动内稳定的数字代号。完整账本最多 256 KiB、1024 行，接受累计快照或有唯一请求号、明确 success/failed/pending 状态的逐请求记录。超长时最多读末端 64 KiB，只有最后一行完整、且本身报告累计值才按 `TAIL_SNAPSHOT` 取值。其他情况标记 `TOO_LARGE`，不从行数外推。分支目录最多检查 64 个目录项和 8 个任务目录，只识别固定深度的 `result.json`。标准轨迹名为 `trajectory.jsonl`、`trace.jsonl`、`trajectories.jsonl`，不读轨迹正文。
4. 旧版 `<server>/<provider>/<model>` 仅接受白名单提供商下唯一匹配的模型目录，多候选不拼接。缺少本机子目录时，先确认原实例、交接主机、签名、活动事件与启动记录，排除同轮多机混放。旧根文件可用显式三项坐标（`EXPLICIT_RUN`）。若旧程序没写全坐标，仅限本轮头一次启动，还要满足签名启动参数精确指向该轮（`SIGNED_RUN`）。同目录的两个文件在相近时间写入，不能单独作为归属证明。前后两次核对布局，出现相反坐标或其他服务器分支就停止。旧格式依赖主机和账号下的文件完整性，不能证明旧数据由指定进程亲自写入。文件必须在本次启动后写入，非首版还要提供事件号。旧格式仅认显式字段和有限别名，不能保证任意自定义实验都可恢复内部状态。不要为查询改动在跑实验。
5. 拒绝软硬链接、越界、其他属主、组或全局可写路径、写入中的文件、未知版本、坐标冲突。读取端和 MCP 两层过滤。`telemetry.bound` 表示位置证据通过，不保证同账号写出的计数真实。旧版没有 PID 证据时返回 UNKNOWN。工具未提供遥测的其他客户端不能换用命令或文件绕过限制。升级后重新加载工具定义即可使用可选参数。
