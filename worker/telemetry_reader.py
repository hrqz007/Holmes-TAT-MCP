# 构建时接在 research_bridge.py 的只读前缀之后。以下代码没有目录或文件名入参。
import contextlib
import datetime as dt
import math
import time

NAMES = ('server', 'project', 'run', 'event_id')
STATES = set('PLANNED PENDING RUNNING WAITING WAITING_API PAUSED BLOCKED SUCCEEDED COMPLETED FAILED CANCELLED TIMEOUT'.split())
KINDS = set('START STEP API_START API_OK API_ERROR RATE_LIMIT TIMEOUT CHECKPOINT BRANCH_DONE END ERROR'.split())
COUNTS = ('requests succeeded failed pending input_tokens output_tokens cached_tokens cache_read_tokens '
          'cache_write_tokens reasoning_tokens total_tokens budget_tokens remaining_tokens actions '
          'rate_limited timeouts other_errors').split()
ALIASES = dict(requests=('api_requests', 'request_count', 'api_calls', 'total_requests', 'requests_total', 'request_total', 'n_requests'), succeeded=('successes', 'successful_requests', 'api_successes', 'requests_succeeded', 'api_success', 'successful_api_calls', 'success_count'),
               failed=('failures', 'failed_requests', 'api_failures', 'requests_failed', 'api_failed', 'failed_api_calls'), pending=('pending_requests', 'in_flight', 'api_pending', 'requests_pending', 'pending_api_requests', 'inflight'),
               input_tokens=('prompt_tokens','total_input_tokens','input_tokens_total'), output_tokens=('completion_tokens','total_output_tokens','output_tokens_total'),
               total_tokens=('tokens_used','tokens_total','total_tokens_used','token_total','used_tokens'),
               cached_tokens=('cache_tokens','cached_input_tokens'), reasoning_tokens=('reasoning_output_tokens',),
               budget_tokens=('token_budget','token_limit','total_budget_tokens'), remaining_tokens=('remaining_budget','budget_remaining','tokens_remaining'),
               actions=('action_count', 'steps', 'environment_actions', 'env_steps', 'step_count', 'env_actions', 'steps_taken', 'steps_done', 'action_calls', 'actions_taken', 'total_actions', 'environment_steps', 'actions_done'))
MAX_INT = 2**53 - 1


class Unsafe(Exception):
    """身份、坐标、链接或启动证据不一致。禁止读取其他来源来猜测。"""


class BadData(Exception):
    """可选遥测本次无法解释。"""


def secure(condition):
    if not condition:
        raise Unsafe()


def expect(condition):
    if not condition:
        raise BadData()


def safe_stat(s):
    secure(s.st_uid == os.getuid() and not s.st_mode & 0o022)


@contextlib.contextmanager
def folder(*parts):
    """固定受信任根目录，每个组件单独 openat，不跟随链接。"""
    f = None
    try:
        secure(ROOT.resolve() == ROOT)
        for name in (ROOT, *parts):
            if f is not None:
                secure(isinstance(name, str) and name not in ('', '.', '..') and '/' not in name)
            try:
                new = os.open(name, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=f)
            except FileNotFoundError:
                raise
            except OSError as exc:
                raise Unsafe() from exc
            if f is not None:
                os.close(f)
            f = new
            safe_stat(os.fstat(f))
        yield f
    finally:
        if f is not None:
            os.close(f)


def regular(fd, name):
    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
    safe_stat(st)
    secure(stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    return st


def read(fd, name, limit=65536, *, tail=False):
    """拒绝 FIFO、硬链接、超大文件和写到一半的快照，连替换前后的 inode 也核对。"""
    before = regular(fd, name)
    expect(0 < before.st_size and (before.st_size <= limit or (tail and name=='resources.jsonl')))
    try:
        h = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
    except OSError as exc:
        raise BadData() from exc
    def key(s):
        return (s.st_dev, s.st_ino, s.st_mtime_ns, s.st_ctime_ns, s.st_size)
    with os.fdopen(h, 'rb') as stream:
        expect(key(before) == key(os.fstat(h)))
        size = min(before.st_size, limit)
        if size != before.st_size:
            stream.seek(-size, os.SEEK_END)
        raw = stream.read(limit + 1)
        expect(len(raw) == size and key(before) == key(os.fstat(h)))
    expect(key(before) == key(regular(fd, name)))
    return raw, before.st_mtime


def strict(raw):
    def obj(pairs):
        out = dict(pairs)
        expect(len(out) == len(pairs))
        return out
    def invalid(_):
        raise BadData()
    data = json.loads(raw.decode('utf8'), object_pairs_hook=obj, parse_constant=invalid)
    expect(isinstance(data, dict))
    return data


def timestamp(value):
    if type(value) in (int, float) and 1000000000000 <= value < 10000000000000:
        return value/1000
    if type(value) in (int, float) and 1000000000 <= value < 10000000000:
        return value
    expect(isinstance(value, str) and 20 <= len(value) <= 40)
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    expect(parsed.tzinfo is not None)
    return parsed.timestamp()


def utc(t):
    return dt.datetime.fromtimestamp(t, dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def count(v):
    return type(v) is int and 0 <= v <= MAX_INT


def number(v):
    return type(v) in (int, float) and abs(v) <= MAX_INT and math.isfinite(v)


def pick(row, *names):
    for name in names:
        if name in row:
            return row[name]


def metrics(row, start, now):
    """只复制已知数字、布尔和固定枚举。旧版字段没有明确定义的，留给客户端标 UNKNOWN。"""
    expect(isinstance(row, dict))
    result = {}
    sources = [row] + [row[k] for k in ('metrics','usage','tokens','api','budget','totals','token_usage',
              'api_usage','api_stats','counters','resources','progress','summary','token_counts','token_totals','counts','usage_total','stats','global') if isinstance(row.get(k), dict)]
    for field in COUNTS:
        for source in sources:
            v = pick(source, field, *ALIASES.get(field, ()))
            if count(v):
                result[field] = v
                break
    score = pick(row, 'score', 'task_score', 'current_score', 'normalized_score', 'scoreNormalized', 'score_normalized')
    if number(score):
        result['score'] = score
    done = pick(row, 'completed', 'task_completed', 'done', 'is_completed','task_complete','taskCompleted','is_done')
    if type(done) is bool:
        result['completed'] = done
    state = pick(row, 'program_state', 'state', 'status', 'phase', 'program_status')
    if isinstance(state,str) and state.upper() in ('DONE','FINISHED','SUCCESS','ERROR','WAITING_FOR_API'):
        state = {'DONE':'COMPLETED','FINISHED':'COMPLETED','SUCCESS':'SUCCEEDED','ERROR':'FAILED','WAITING_FOR_API':'WAITING_API'}[state.upper()]
    if isinstance(state, str) and state.upper() in STATES:
        result['program_state'] = state.upper()
    error = row.get('last_error')
    if error in ('RATE_LIMIT', 'TIMEOUT', 'OTHER', 'NETWORK', 'AUTH', 'SERVER', 'INVALID_RESPONSE'):
        result['last_error'] = error
    latency = pick(row, 'api_latency_ms', 'latency_ms')
    if number(latency) and latency >= 0:
        result['api_latency_ms'] = latency
    since = pick(row, 'waiting_since', 'request_started_at', 'api_wait_since','pending_since')
    if since and (result.get('program_state') == 'WAITING_API' or result.get('pending', 0) > 0):
        t = timestamp(since)
        expect(start <= t <= now)
        result['api_wait_s'] = round(now - t, 2)
    return result


def identity(row, q, required=()):
    secure(all(k not in row or row[k] == q[k] for k in (*NAMES, 'launch_id', 'invocation_id')))
    for alias, key in (('server_id','server'), ('project_name','project'), ('run_id','run'), ('run_name','run')):
        if alias in row:
            secure(row[alias] == q[key])
    expect(all(k in row for k in required))


def check_source(row, q, modified, start, now, run_only):
    identity(row, q, NAMES[:3] if run_only and not q.get('legacy_proof') else ())
    if 'schema_version' in row:
        expect(type(row['schema_version']) is int and row['schema_version'] == 1)
        identity(row, q, (*NAMES, 'launch_id'))
        expect('updated_at' in row)
    elif 'version' in row:
        expect(type(row['version']) is int and row['version'] == 1)
    # 旧轮次被再次启动时，只有显式声明本次事件的旧文件才可复用。
    if q['expected_revision'] and 'event_id' not in row:
        raise BadData()
    expect(start <= modified <= now + 1)
    if 'updated_at' in row:
        expect(start <= timestamp(row['updated_at']) <= now + 1)


def pid_alive(row):
    # 只核对同一账号、同一次启动的进程。PID 复用、僵尸和退出均不算存活。
    pid, ticks = row.get('pid'), row.get('pid_start_ticks')
    if not (count(pid) and 0 < pid < 2**31 and count(ticks)):
        return None
    path = Path('/proc') / str(pid) / 'stat'
    try:
        if path.stat().st_uid != os.getuid():
            return None
        fields = path.read_text().rsplit(')', 1)[1].split()
        return int(fields[19]) == ticks and fields[0] not in ('Z', 'X', 'x')
    except FileNotFoundError:
        return False
    except (OSError, ValueError, IndexError):
        return None


def events(seq, start, now):
    expect(isinstance(seq, list) and len(seq) <= 256)
    out, last = [], 0
    for record in seq:
        expect(isinstance(record, dict))
        n, kind, at = record.get('seq'), record.get('kind'), timestamp(record.get('at'))
        expect(count(n) and n > last and kind in KINDS and start <= at <= now + 1)
        last = n
        item = dict(seq=n, kind=kind, at=utc(at))
        if count(record.get('branch')):
            item['branch'] = record['branch']
        out.append(item)
    return out[-12:]


def progress(row, q, start, now):
    result = metrics(row, start, now)
    for key in ('updated_at', 'heartbeat_at', 'last_progress_at'):
        value = pick(row, key, 'last_heartbeat_at' if key == 'heartbeat_at' else key)
        if value is not None:
            t = timestamp(value)
            expect(start <= t <= now + 1)
            result[key] = utc(t)
            if key == 'heartbeat_at':
                result['heartbeat'] = 'FRESH' if now-t <= 60 else 'STALE'
            if key == 'last_progress_at':
                result['progress_age_s'] = round(max(0, now-t), 2)
    if 'events' in row:
        try:
            result['events'] = events(row['events'], start, now)
        except (BadData, ValueError, TypeError):
            if 'schema_version' in row:
                raise
    sub = pick(row, 'branches', 'tasks', 'task_results', 'task_states', 'task_progress', 'runs',
               'per_task', 'results', 'by_task', 'experiments', 'workers', 'task_status', 'agents')
    if not sub and 'schema_version' not in row:
        # 旧程序可用任务名直接作键。只认带行动、得分或完成字段的记录，不输出键名。
        sub = [v for k,v in row.items() if isinstance(v, dict) and k not in ('summary','metrics','totals','global','progress','stats')
               and any(key in v for key in ('actions','steps','score','completed','env_steps','task_score','task_completed'))]
    if isinstance(sub, dict):
        sub = list(sub.values())
    if isinstance(sub, list) and sub:
        branches = []
        for index, item in enumerate(sub[:8], 1):
            if not isinstance(item, dict):
                continue
            identity(item, q)
            branch = item.get('branch', index)
            if not count(branch) and 'schema_version' not in row:
                branch = index
            expect(count(branch) and all(x['branch'] != branch for x in branches))
            branches.append(dict(branch=branch, **metrics(item, start, now)))
        if branches:
            result.update(branches=branches, branches_truncated=len(sub)>8)
    if row.get('schema_version') == 1:
        result['process_present'] = pid_alive(row)
        if count(row.get('write_seq')) and row['write_seq'] > 0:
            result['write_seq'] = row['write_seq']
    return result


def ledger(raw, q, modified, start, now, run_only):
    """只认完整快照或有唯一编号的逐请求终态账本。不能用尾部几行推断总量。"""
    expect(raw.endswith(b'\n'))
    lines = raw.splitlines()
    expect(1 <= len(lines) <= 1024)
    rows = [strict(line) for line in lines]
    for row in rows:
        check_source(row, q, modified, start, now, run_only)
    if rows[-1].get('kind') == 'snapshot' or 'requests' in rows[-1] or 'api_requests' in rows[-1]:
        return metrics(rows[-1], start, now)
    ids = set()
    for row in rows:
        key = row.get('request_id')
        expect(isinstance(key, str) and key and key not in ids)
        ids.add(key)
        expect(row.get('status') in ('success','failed','pending'))
    out = {'requests':len(rows)}
    for status, field in (('success','succeeded'),('failed','failed'),('pending','pending')):
        out[field] = sum(x['status'] == status for x in rows)
    # 缺一个值，整个字段未知，包括未决请求尚未确定的用量。
    for field in COUNTS[4:11]:
        if all(count(x.get(field)) for x in rows):
            out[field] = sum(x[field] for x in rows)
    return out


def task_results(fd, parts, q, start, run_only):
    """只查看固定深度的 result.json，不递归，不返回原文件名或任务描述。"""
    import itertools
    def scan(directory, base):
        with os.scandir(directory) as entries:
            names = [e.name for e in itertools.islice(entries, 65) if e.is_dir(follow_symlinks=False)]
        found = [s for s in names if re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}',s)
                 and s not in ('shanghai','siliconvalley','runs','handover','src','configs','logs','data','private')]
        out, incomplete = [], False
        for name in sorted(found)[:8]:
            try:
                with folder(*base, name) as sub:
                    raw, mtime = read(sub, 'result.json')
                row = strict(raw)
                now = time.time()
                check_source(row, q, mtime, start, now, run_only)
                values = metrics(row, start, now)
                if not values:
                    incomplete = True
                    continue
                # 数字目录保留原编号。其他目录使用本次启动内稳定的短数字，避免泄露名称。
                match = re.fullmatch(r'(?:task[-_]?|branch[-_]?)?(\d{1,6})', name)
                label = hashlib.sha256((q['launch_id']+'|'+name).encode()).hexdigest()
                n = int(match[1]) if match else 1000000 + int(label[:9],16)
                expect(all(x['branch'] != n for x in out))
                out.append(dict(branch=n, **values))
            except FileNotFoundError:
                continue
            except CONTENT_ERRORS:
                incomplete = True
        return out, len(names)>64 or len(found)>8, incomplete
    try:
        with folder(*parts, 'tasks') as tasks:
            return scan(tasks, (*parts, 'tasks'))
    except FileNotFoundError:
        return scan(fd, parts)


# 内容错误只影响自己的来源。Unsafe 永不被下面的内容异常捕获。
CONTENT_ERRORS = (BadData, OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError)


def sample(fd, parts, q, start, run_only):
    checks = {}
    result = dict(sources=[], layout='RUN' if run_only else 'SERVER', snapshot='MISSING', checks=checks)
    for key, name in [('progress','progress.json'), ('result','result.json'), ('ledger','resources.jsonl')]:
        try:
            # 在读取前限制每个来源的开销。超长账本不能掩盖正常的主快照。
            meta = regular(fd, name)
            if meta.st_mtime < start:
                checks[key] = 'STALE'
                continue
            cap = 262144 if key=='ledger' else 65536
            if meta.st_size > cap:
                checks[key] = 'TOO_LARGE'
                if key=='ledger':
                    # 尾部仅取最后一条完整累计快照。不按尾部的行数估算请求数。
                    tail, modified = read(fd, name, 65536, tail=True)
                    lines = tail.split(b'\n')
                    if len(lines) >= 3 and lines[-1] == b'':
                        last = strict(lines[-2])
                        check_source(last, q, modified, start, time.time(), run_only)
                        if last.get('kind')=='snapshot' or any(k in last for k in ('api_requests','total_requests','requests')):
                            values = metrics(last,start,time.time())
                            if values:
                                result['sources'].append('LEDGER')
                                checks[key]='TAIL_SNAPSHOT'
                                for k,v in values.items():
                                    result.setdefault(k,v)
                continue
            raw, modified = read(fd, name, cap)
            now = time.time()
            if key == 'ledger':
                values = ledger(raw, q, modified, start, now, run_only)
                label = 'LEDGER'
            else:
                row = strict(raw)
                identity(row, q)
                if run_only and not q.get('legacy_proof') and not all(k in row for k in NAMES[:3]):
                    checks[key] = 'UNBOUND'
                    continue
                if row.get('schema_version',1) != 1 or ('schema_version' not in row and row.get('version',1) != 1):
                    checks[key] = 'UNSUPPORTED'
                    continue
                check_source(row, q, modified, start, now, run_only)
                if key=='progress':
                    label = 'PROGRESS_V1' if 'schema_version' in row else 'LEGACY_PROGRESS'
                    values = progress(row, q, start, now)
                else:
                    label, values = 'RESULT', metrics(row, start, now)
            checks[key] = 'OK' if values else 'UNRECOGNIZED'
            if values:
                result['sources'].append(label)
                for k, v in values.items():
                    result.setdefault(k, v)
        except FileNotFoundError:
            checks[key] = 'MISSING'
        except CONTENT_ERRORS:
            checks[key] = 'INVALID'
    # 旧进度常常只列已完成部分。单独给出分任务快照，绝不混加或以顺序猜配。
    if 'PROGRESS_V1' not in result['sources'] or not result.get('branches'):
        try:
            branches, truncated, incomplete = task_results(fd, parts, q, start, run_only)
            if branches:
                if result.get('branches'):
                    result.update(task_results=branches, task_results_truncated=truncated)
                else:
                    result.update(branches=branches, branches_truncated=truncated)
                result['sources'].append('BRANCHES')
            checks['tasks'] = 'INVALID' if incomplete else 'OK' if branches else 'MISSING'
        except CONTENT_ERRORS:
            checks['tasks'] = 'INVALID'
    bad = [x for x in checks.values() if x not in ('MISSING','OK')]
    if result['sources']:
        result['snapshot'] = 'PARTIAL' if bad else 'OK'
        if not run_only or q.get('legacy_proof'):
            for name in ('trajectory.jsonl', 'trace.jsonl', 'trajectories.jsonl'):
                try:
                    if regular(fd, name).st_mtime >= start:
                        result['trace'] = name
                        break
                except FileNotFoundError:
                    pass
    elif bad:
        result['snapshot'] = bad[0] if bad[0] in ('UNSUPPORTED','STALE') else 'INVALID'
    return result


def model_snapshot(fd, parts, q, start):
    """旧规范的本机/提供商/模型布局。只认唯一、有明确文件的安全子目录，歧义时放弃。"""
    import itertools
    providers = ('openai', 'deepseek', 'minimax', 'meituan', 'longcat', 'local')
    eligible = []
    for provider in providers:
        try:
            with folder(*parts, provider) as sub:
                with os.scandir(sub) as scan:
                    names = [item.name for item in itertools.islice(scan, 17)
                             if item.is_dir(follow_symlinks=False) and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}',item.name)]
                if len(names) > 16:
                    return dict(snapshot='UNSUPPORTED')
                for model in names:
                    with folder(*parts, provider, model) as target:
                        for filename in ('progress.json','result.json','resources.jsonl'):
                            try:
                                if regular(target, filename).st_mtime >= start:
                                    eligible.append((provider, model))
                                    break
                            except FileNotFoundError:
                                pass
                    if len(eligible) > 1:
                        return dict(snapshot='UNSUPPORTED')
        except FileNotFoundError:
            continue
    if not eligible:
        return dict(snapshot='MISSING')
    with folder(*parts, *eligible[0]) as target:
        result = sample(target, (*parts, *eligible[0]), q, start, False)
        # 目录中的模型名不来自可信模板，不把它拼进对外路径。
        result.pop('trace', None)
        return result


def host_metrics(fd):
    """主机级资源，不把整机 CPU 或内存说成实验独占。"""
    def cpu():
        values = [int(x) for x in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
        return sum(values), sum(values[3:5])
    host = {}
    try:
        a, b = cpu()
        time.sleep(0.08)
        c, d = cpu()
        if c > a and 0 <= d-b <= c-a:
            host['cpu_percent'] = round(100*(1-(d-b)/(c-a)), 2)
        mem = {k:int(v)*1024 for k,v in re.findall(r'^(\w+):\s+(\d+) kB', Path('/proc/meminfo').read_text(), re.M)}
        for key, total, available in [('memory','MemTotal','MemAvailable'), ('swap','SwapTotal','SwapFree')]:
            host[key+'_total_bytes'] = mem[total]
            host[key+'_available_bytes'] = mem[available]
            host[key+'_used_bytes'] = mem[total]-mem[available]
        disk = os.fstatvfs(fd)
        host.update(disk_total_bytes=disk.f_frsize*disk.f_blocks, disk_available_bytes=disk.f_frsize*disk.f_bavail,
                    disk_used_bytes=disk.f_frsize*(disk.f_blocks-disk.f_bfree))
    except (KeyError, ValueError, OSError, IndexError):
        pass
    return host


def old_layout(fd, base, q):
    """只接受本机独占的旧根布局。验证同机同轮首个启动，不接受外来分支和混合布局。"""
    def absent(parent, child):
        try:
            os.stat(child,dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:
            return True
        return False
    other = 'siliconvalley' if server=='shanghai' else 'shanghai'
    with folder(*base, 'handover', q['run']) as h:
        secure(absent(h, other))
    secure(absent(fd, other) and absent(fd, server))
    if q['expected_revision'] != 0:
        return None
    # 不能仅凭同名文件和相近时间替代签名。无签名轮次参数时用文件内完整坐标。
    return 'SIGNED_RUN' if q.get('named_run') is True else None


def sample_verified(q):
    project, run = q['project'], q['run']
    secure(server in ('shanghai','siliconvalley') and re.fullmatch('[a-z0-9-]{1,80}',project)
           and re.fullmatch('[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,104}', run) and count(q['expected_revision']))
    secure(os.geteuid() != 0 and pwd.getpwuid(os.getuid()).pw_name == 'ubuntu')
    secure(dict(script=digest(SCRIPT), guide=digest(GUIDE)) == PIN)
    info = call('info')
    secure(info.get('workflow_version') == 2 and info.get('format') == 1 and info.get('sha256') == PIN)
    revision = q['expected_revision'] + 1
    base = ('projects', project)
    def active():
        row = call('show', project, run)
        secure(all(row.get(k)==q[k] for k in NAMES[:3]) and row['revision']==row['latest']>=revision)
        if not row.get('active_event'):
            return False  # TAT 终态可能比交接收尾稍晚，下一次仍只查原编号。
        secure(row['active_event']==q['event_id'])
        return True
    if not active():
        return {}
    with folder(*base, 'handover', run, server) as fd:
        record = strict(read(fd, f'{revision:08d}.json')[0])
        secure(record['format']==1 and record['revision']==revision and all(record[k]==q[k] for k in NAMES[:3]))
        secure(record['data']['event_id']==q['event_id'] and record['data']['status']=='running' and
               record['data']['expected_revision']==q['expected_revision'] and
               record['launch']==dict(channel='tat', digest=q['argv_hash']))
        start = timestamp(record['time'])
        secure(start <= time.time())
        host = host_metrics(fd)
    parts = (*base, 'runs', run)
    try:
        try:
            with folder(*parts, server) as fd:
                result = sample(fd, (*parts, server), q, start, False)
                if result['snapshot'] == 'MISSING':
                    result = model_snapshot(fd, (*parts, server), q, start)
        except FileNotFoundError:
            with folder(*parts) as fd:
                proof = old_layout(fd, base, q)
                result = sample(fd, parts, dict(q,legacy_proof=proof), start, True)
                secure(proof == old_layout(fd, base, q))
                result['binding_mode'] = proof or 'EXPLICIT_RUN'
    except FileNotFoundError:
        result = dict(snapshot='MISSING')
    except (BadData, OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
        result = dict(snapshot='INVALID')
    if not active():
        return {}
    now = time.time()
    if result.get('layout')=='SERVER':
        result['binding_mode']='SERVER_DIRECTORY'
    result.update(bound=True, started_at=utc(start), elapsed_s=round(now-start, 2), sampled_at=utc(now), host=host)
    return result


def read_probe(q):
    out = {'_rs_probe':q['challenge'], **{k:q[k] for k in (*NAMES, 'launch_id','invocation_id')}}
    try:
        sample_data = sample_verified(q)
        if len(encode(sample_data)) >= 14000:
            sample_data.pop('task_results',None)
            sample_data['task_results_truncated']=True
        if len(encode(sample_data)) < 14000:
            out.update(sample_data)
    except Exception:
        out.update(stop=True)
    return encode(out)


if __name__ == '__main__':
    server_request = json.loads(base64.b64decode(sys.stdin.buffer.read().strip(), validate=True))
    server = server_request['server']
    print(read_probe(server_request).decode())
