"""科研交接的短时调用适配器。TAT 先降为 ubuntu，再从标准输入接收一条已编码的请求。

这里没有另一套实验库。选轮、锁、事件去重、写入、启动和收尾均使用已部署的 handoff.py。
本文件只核对版本、将结构化数据交给它并核验结果，不安装文件、不读聊天、不调用模型。
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

ROOT = Path('/home/ubuntu/research-lab')
SCRIPT = ROOT / 'projects/research-handoff/src/handoff.py'
GUIDE = ROOT / 'docs/research-handoff.md'
PIN = {
    'script': '1111111111111111111111111111111111111111111111111111111111111111',
    'guide': '2222222222222222222222222222222222222222222222222222222222222222',
}


def need(ok, code):
    """遇到异常只发固定代码。参数、命令输出、环境与异常堆栈都不交给聊天端。"""
    if not ok:
        raise ValueError(code)


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def digest(path):
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_size <= 65536 and path.resolve() == path
         and st.st_uid == os.getuid() and st.st_nlink == 1 and not st.st_mode & 0o022,
         'UNSAFE_HANDOFF_FILE')
    return hashlib.sha256(path.read_bytes()).hexdigest()


def call(op, *argv, data=None):
    """参数列表和计划分别走 argv 与 stdin。前台程序的输出不能冒充交接 JSON。

    handoff.py 把前台程序的两个输出流都转到 stderr。受管实验应自行把原始日志写到
    本轮目录。此处只取脚本的 stdout，避免输出中的伪回执、敏感日志和大段文本。
    """
    proc = subprocess.run(
        ['/usr/bin/python3', '-I', '-B', str(SCRIPT), '--server', server, op, *argv],
        input=b'' if data is None else encode(data), shell=False,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=ROOT,
    )
    need(len(proc.stdout) <= 65536, 'OVERSIZE_RECEIPT')
    value = json.loads(proc.stdout)
    need(value.get('server') == server, 'WRONG_SERVER')
    if value.get('ok') is not True:
        code = value.get('error_code', '')
        need(False, code if re.fullmatch('[A-Z_]{1,45}', code) else 'HANDOFF_ERROR')
    need(proc.returncode == 0 or (op == 'run' and proc.returncode == 1), 'WRAPPER_FAILED')
    return value


def verify_record(row, project, run=None, revision=None):
    """历史查询另有 revision。只有最新一版的 read_ref 能用于后续写入。"""
    need(row.get('project') == project, 'WRONG_PROJECT')
    need(row.get('run') and (not run or row['run'] == run), 'WRONG_RUN')
    need(row['revision'] == (revision or row['latest']) and row['latest'] >= row['revision']
         and re.fullmatch('[a-f0-9]{32}', row['read_ref']) and row.get('goal'), 'BAD_RECORD')
    return row


def artifacts(row):
    """只核实清单内相对路径的类型与大小。逐级拒绝符号链接，不返回内容，也不推断结论。"""
    result = []
    for name in row.get('artifacts', []):
        parts = name.split('/')
        entry = {'path': name, 'state': 'UNVERIFIED'}
        result.append(entry)
        if (any(not part or part.startswith('.') for part in parts)
                or parts[0] == 'projects'
                or (parts[0] in ('runs', 'handover') and parts[1:3] != [row['run'], server])
                or ({'shanghai', 'siliconvalley'} - {server}) & set(parts)):
            entry['state'] = 'WRONG_ARTIFACT_RUN'
            continue
        fd = None
        try:
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
            fd = os.open(ROOT / 'projects' / row['project'], flags)
            for part in parts[:-1]:
                nxt = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = nxt
            st = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
            if stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                entry.update(state='FILE', bytes=st.st_size)
            elif stat.S_ISDIR(st.st_mode):
                entry.update(state='DIRECTORY')
        except FileNotFoundError:
            entry['state'] = 'MISSING'
        except OSError:
            pass
        finally:
            if fd is not None:
                os.close(fd)
    return result


def read_record(op, project, run, revision=None):
    args = [project] + ([run] if run else [])
    if revision is not None:
        args.extend(['--revision', str(revision)])
    row = call(op, *args)
    if op == 'context' and row.get('selection') != 'SELECTED':
        need(run is None and row.get('project') == project and
             row.get('selection') in ('NO_HANDOFF', 'AMBIGUOUS_RUN') and
             all(e.get('project') == project for e in row['entries']), 'WRONG_RUN')
        row['next_offset'] = len(row['entries']) if len(row['entries']) < row['total'] else None
        return row
    return verify_record(row, project, run, revision)


# INSERT_TELEMETRY_LAUNCH


def change(req, op, project, run):
    """保持同一事件的原始数据。版本不符时交给共享脚本区分精确重放与真实冲突。

    先读只为校验位置、目标和关联任务，不把读到的新版本或新引用写回提交参数。
    最终的版本和引用检查在 handoff.py 持有独占锁时进行。
    """
    data = req['data']
    old = None
    if data['expected_revision']:
        old = read_record('show', project, run)
    if 'task_id' in data:
        task = call('jobs', '--task', data['task_id'])['task']
        need(task.get('task_id') == data['task_id'], 'WRONG_TASK')
        need(task.get('project') == project, 'WRONG_PROJECT')
        need(task.get('run') == run, 'WRONG_RUN')
    if 'tat_id' in data:
        # 只准使用 Worker 从原实例云端回执校验过的启动事件，不能借用同机另一轮编号。
        execution = (old or {}).get('execution') or {}
        need(old and execution.get('channel') == 'tat'
             and execution.get('start_event') == req.get('verified_event')
             and execution.get('exit_code') == req.get('verified_exit')
             and execution.get('state') == req.get('verified_state'), 'WRONG_TASK')
    argv = ['--', *req['argv']] if op == 'run' else []
    if op == 'run':
        # 先核对目标再检查本项目的入口。检查不导入实验代码，不登记启动，不调用模型。
        # 原有冲突和重复事件必须由共享脚本在锁内判定，不能用接入建议掩盖。
        check = inspect_entry(req, old)
        if check in ('NO_WRITER', 'ISOLATED_IMPORT', 'UNINSPECTABLE'):
            verify_plan_before_setup(project, run, old, data)
            return dict(error_code='TELEMETRY_SETUP_REQUIRED', command_started=False,
                        preflight=check, verified=False)
        # 只传递本次公开坐标和不可用于调用接口的摘要。子进程不需要 TAT 凭据。
        context = dict(root=str(ROOT), server=server, project=project, run=run,
                       event_id=data['event_id'], launch_id=hashlib.sha256(req['binding'].encode()).hexdigest())
        os.environ['HOLMES_PROGRESS_CONTEXT'] = encode(context).decode('utf-8')
        started = time.time()
        with mounted_sdk(check == 'SDK'):
            result = call(op, project, run, *argv, data=data)
    else:
        result = call(op, project, run, *argv, data=data)
    start = result['start'] if op == 'run' else result
    need(start['event_id'] == data['event_id']
         and start['revision'] == data['expected_revision'] + 1, 'WRONG_EVENT')
    facts = dict(written_revision=start['revision'], replayed=start['replayed'])
    if op == 'run':
        facts['command_started'] = result['command_started']
        facts['execution'] = result.get('execution')
        facts['receipt_revision'] = (result.get('receipt') or {}).get('revision')
        facts['preflight'] = check
        if not start['replayed'] and result.get('command_started'):
            facts['final_telemetry'] = final_sample(context, started)
    # 在 append/run 已经返回的情况下，即使 show 失败也不能把提交说成“未执行”。
    try:
        current = read_record('show', project, run)
        if op == 'append':
            # 在写与读之间恰逢另一人追加时，精确回读本次版本，同时给出当前版本。
            saved = current if current['revision'] == start['revision'] else read_record(
                'show', project, run, start['revision'])
            need(all(saved.get(k) == v for k, v in data.items()
                     if k not in ('expected_revision', 'read_ref')), 'WRONG_EVENT')
        else:
            done = result.get('execution')
            if done is None and start['replayed']:
                need(current.get('active_event') == data['event_id'], 'MISSING_RECEIPT')
            else:
                receipt = result.get('receipt') or {}
                row = current
                if receipt and receipt['revision'] != current['latest']:
                    row = read_record('show', project, run, receipt['revision'])
                actual = row.get('execution') or {}
                need(done and actual.get('channel') == 'tat' and actual.get('start_event') == data['event_id']
                     and all(actual.get(k) == done[k] for k in ('state', 'exit_code'))
                     and (not receipt or receipt['revision'] > start['revision']), 'MISSING_RECEIPT')
        return dict(handoff=current, checked_artifacts=artifacts(current), verified=True, **facts)
    except (OSError, KeyError, ValueError, TypeError):
        return dict(error_code='READBACK_REQUIRED', verified=False, **facts)


def handle(req):
    op, project, run = req['op'], req.get('project'), req.get('run')
    need(os.geteuid() != 0 and pwd.getpwuid(os.getuid()).pw_name == 'ubuntu', 'USE_UBUNTU')
    hashes = dict(script=digest(SCRIPT), guide=digest(GUIDE))
    if hashes != PIN:
        return dict(error_code='HANDOFF_VERSION_MISMATCH', observed=hashes)
    info = call('info')
    need(info.get('workflow_version') == 2 and info.get('format') == 1
         and info.get('sha256') == PIN, 'HANDOFF_VERSION_MISMATCH')
    if op == 'info':
        return dict(handoff=info, verified=True)
    if op in ('list', 'jobs'):
        args = [project] if project else []
        if req.get('task_id'):
            args.extend(['--task', req['task_id']])
        args.extend(['--limit', str(req['limit']), '--offset', str(req['offset'])])
        page = call(op, *args)
        if project:
            need(all(row['project'] == project for row in page['entries']), 'WRONG_PROJECT')
        if req.get('task_id'):
            need(page['task']['task_id'] == req['task_id'], 'WRONG_TASK')
        return dict(handoff=page, verified=True)
    if op == 'context' and not run:
        # 请求哪一页就只交付哪一页。先经共享目录核实总数，绝不逐轮 show。
        # 唯一候选也由 CLI 再判一次，避免目录读完刚好出现第二个实验。
        offset = req['offset']
        page = call('list', project, '--limit', str(req['limit']), '--offset', str(offset))
        need(all(e.get('project') == project for e in page['entries']), 'WRONG_PROJECT')
        need(not any(e.get('error') for e in page['entries']), 'INVALID_CANDIDATE')
        if page['total'] != 1 or offset:
            page.update(project=project, selection='AMBIGUOUS_RUN' if page['total'] else 'NO_HANDOFF')
            return dict(handoff=page, verified=True)
        row = read_record('context', project, None)
        need(row.get('selection') == 'SELECTED' and
             row.get('run') == page['entries'][0]['run'], 'CATALOG_CHANGED')
        return dict(handoff=row, verified=True, checked_artifacts=artifacts(row))
    if op in ('context', 'show'):
        row = read_record(op, project, run, req.get('revision'))
        return dict(handoff=row, verified=True, checked_artifacts=artifacts(row))
    need(op in ('append', 'run'), 'BAD_OPERATION')
    return change(req, op, project, run)


# 唯一输入为 Worker 生成的 Base64 数据，脚本正文固定。客户端不能选择 Python 模块或运行账号。
# 只输出一个有边界的 JSON。TAT 退出状态、程序退出码和研究判断分别报告。
os.umask(0o077)
request = json.loads(base64.b64decode(sys.stdin.buffer.read().strip(), validate=True))
server = request['server']
try:
    reply = handle(request)
except (ValueError, TypeError, KeyError, OSError, IndexError, RecursionError) as exc:
    code = str(exc)
    reply = dict(error_code=code if isinstance(exc, ValueError) and re.fullmatch('[A-Z_]{1,45}', code)
                 else 'CHECK_INPUT_OR_STORAGE')
reply.update(workflow_version=2, format=1, server=server, op=request['op'], binding=request['binding'])
raw = encode(reply)
if len(raw) > 23800:
    raw = encode(dict(workflow_version=2, format=1, server=server, op=request['op'],
                      binding=request['binding'], error_code='OVERSIZE_RECEIPT'))
sys.stdout.buffer.write(raw + b'\n')
if 'error_code' in reply or len(encode(reply)) > 23800:
    sys.exit(2)
if request['op'] == 'run' and (reply.get('execution') or {}).get('state') != 'SUCCEEDED':
    sys.exit(1)
