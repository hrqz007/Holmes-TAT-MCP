"""实验端可选的单写者遥测组件。只用 Python 标准库，不发网络请求。

由 research_run 启动后在主进程创建一个 Progress 实例。多个分支将汇总值交给同一实例。
heartbeat 只表示还在响应，advance=True 必须由实验在取得实际进展时明确传入。
"""
import copy
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import secrets
import stat
from threading import RLock

STATES = set('PLANNED PENDING RUNNING WAITING WAITING_API PAUSED BLOCKED SUCCEEDED COMPLETED FAILED CANCELLED TIMEOUT'.split())
KINDS = set('START STEP API_START API_OK API_ERROR RATE_LIMIT TIMEOUT CHECKPOINT BRANCH_DONE END ERROR'.split())
COUNTS = set(('requests succeeded failed pending input_tokens output_tokens cached_tokens cache_read_tokens '
              'cache_write_tokens reasoning_tokens total_tokens budget_tokens remaining_tokens actions '
              'rate_limited timeouts other_errors').split())


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def require(ok):
    if not ok:
        raise ValueError('请检查受管启动上下文、遥测字段或目录权限')


def valid_number(n):
    return type(n) in (float, int) and abs(n) < 2**53 and math.isfinite(n)


def check(fields, branch=False):
    """写入前也只接受标准字段。不得把模型原文、异常或凭据作为自定义字段。"""
    require(isinstance(fields, dict))
    for key, val in fields.items():
        if key in COUNTS or (branch and key == 'branch'):
            require(type(val) is int and 0 <= val < 2**53)
        elif key == 'completed':
            require(type(val) is bool)
        elif key == 'program_state':
            require(val in STATES)
        elif key == 'last_error':
            require(val in ('TIMEOUT', 'RATE_LIMIT', 'NETWORK', 'AUTH', 'SERVER', 'INVALID_RESPONSE', 'OTHER'))
        elif key in ('api_latency_ms', 'score'):
            require(valid_number(val) and (key == 'score' or val >= 0))
        elif key == 'waiting_since':
            require(isinstance(val, str) and 20 <= len(val) <= 40)
            require(datetime.fromisoformat(val.replace('Z', '+00:00')).tzinfo is not None)
        elif key == 'branches' and not branch:
            require(isinstance(val, list) and len(val) <= 64)
            for item in val:
                check(item, True)
                require('branch' in item)
            require(len({item['branch'] for item in val}) == len(val))
        else:
            require(False)


class Progress:
    def __init__(self):
        ctx = json.loads(os.environ.get('HOLMES_PROGRESS_CONTEXT', '{}'))
        require(isinstance(ctx, dict) and set(ctx) == {'root', 'project', 'run', 'server', 'event_id', 'launch_id'})
        root = Path(ctx.pop('root'))
        require(root.is_absolute() and root.resolve(strict=True) == root and os.geteuid() != 0)
        require(ctx['server'] in ('shanghai', 'siliconvalley') and re.fullmatch('[a-z0-9-]{1,80}', ctx['project']))
        require(re.fullmatch('[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,104}', ctx['run']))
        require(re.fullmatch('[a-zA-Z0-9_-]{1,80}', ctx['event_id']) and re.fullmatch('[0-9a-f]{64}', ctx['launch_id']))
        self._lock = RLock()
        self._root = root
        self._parts = ('projects', ctx['project'], 'runs', ctx['run'], ctx['server'])
        self.directory = root.joinpath(*self._parts)
        self._pid = os.getpid()
        ticks = int(Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19])
        self._state = dict(ctx, schema_version=1, pid=self._pid, pid_start_ticks=ticks, events=[])

    def _open(self):
        fd = os.open(self._root, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for index, part in enumerate((*self._parts, None)):
                s = os.fstat(fd)
                require(s.st_uid == os.getuid() and not s.st_mode & 0o022)
                if part is None:
                    return fd
                if index >= 2:
                    try:
                        os.mkdir(part, 0o700, dir_fd=fd)
                    except FileExistsError:
                        pass
                child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
        except BaseException:
            os.close(fd)
            raise

    def _save(self, data):
        raw = json.dumps(data, allow_nan=False, separators=(',', ':')).encode()
        require(len(raw) <= 65536)
        directory = self._open()
        tmp = '.progress-' + secrets.token_hex(12)
        created = False
        try:
            try:
                s = os.stat('progress.json', dir_fd=directory, follow_symlinks=False)
                require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == os.getuid())
            except FileNotFoundError:
                pass
            fh = os.open(tmp, os.O_WRONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
            created = True
            with os.fdopen(fh, 'wb') as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            # 只有完整 JSON 才能成为新快照。同目录替换保证读者看见旧版或新版。
            os.replace(tmp, 'progress.json', src_dir_fd=directory, dst_dir_fd=directory)
            created = False
            os.fsync(directory)
        finally:
            try:
                if created:
                    os.unlink(tmp, dir_fd=directory)
            finally:
                os.close(directory)

    def update(self, kind=None, *, advance=False, branch=None, **values):
        """传累计值。显式 None 清除旧指标，例如请求结束用 waiting_since=None。"""
        with self._lock:
            require(os.getpid() == self._pid and type(advance) is bool)
            if branch is not None:
                require(kind is not None and type(branch) is int and 0 <= branch < 2**53)
            state = copy.deepcopy(self._state)
            for k, v in copy.deepcopy(values).items():
                if v is None:
                    require(k in COUNTS or k in ('completed','program_state','score','api_latency_ms','last_error','waiting_since','branches'))
                    state.pop(k, None)
                else:
                    check({k:v})
                    state[k] = v
            t = utc_now()
            # 写入次数仅用于证明快照刷新。心跳也会增加它，不能当作实验行动次数。
            state.update(updated_at=t, heartbeat_at=t, write_seq=state.get('write_seq',0)+1)
            if advance:
                state['last_progress_at'] = t
            if kind is not None:
                require(kind in KINDS)
                events = state['events']
                item = dict(seq=events[-1]['seq']+1 if events else 1, at=t, kind=kind)
                if branch is not None:
                    item['branch'] = branch
                state['events'] = events[-11:] + [item]
            self._save(state)
            self._state = state

    def heartbeat(self):
        """不递增动作、Token、有效进展时间或日志序号。"""
        self.update()
