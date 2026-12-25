"""启动前仅静态检查指定的 Python 入口。这里没有 import 实验代码的步骤。
由 source.mjs 装入已验证的 ubuntu 适配器，文件读取复用只读探针。"""
import ast
import gzip
import tempfile

# 构建时来自本仓库中的同一份 SDK。启动命令的签名同时覆盖这份内容。
PACKED_SDK = '__BUNDLED_SDK__'


def python_entry(argv, project):
    """读取常规脚本、项目内模块或内联语句。不查找外部库和其他项目，不解析 shell。"""
    exe = Path(argv[0])
    if exe.suffix == '.py':
        name, isolated = str(exe), False
    elif re.fullmatch(r'(?:python|pypy)(?:\d+(?:\.\d+)*)?', exe.name):
        pos, isolated = 1, False
        while pos < len(argv):
            flag = argv[pos]
            pos += 1
            if flag in ('-c', '-m'):
                if pos >= len(argv):
                    return b'', isolated
                if flag == '-c':
                    return argv[pos].encode(), isolated
                if not re.fullmatch(r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*', argv[pos]):
                    return b'', isolated
                name = argv[pos].replace('.', '/') + '.py'
                break
            if flag == '--':
                if pos >= len(argv):
                    return b'', isolated
                name = argv[pos]
                break
            if not flag.startswith('-'):
                name = flag
                break
            if flag in ('-X', '-W', '--check-hash-based-pycs'):
                pos += 1
            elif re.fullmatch(r'-[IBEuOsSPqtvdRb]+',flag):
                isolated |= 'I' in flag or 'E' in flag
            elif not flag.startswith(('-X','-W')):
                return b'', isolated
        else:
            return b'', isolated
    else:
        return None, False
    base = ROOT / 'projects' / project
    path = Path(name)
    if path.is_absolute():
        if not path.is_relative_to(base):
            return b'', isolated
        path = path.relative_to(base)
    if (path.suffix != '.py' or not path.parts or len(path.parts)>12 or
        any(p.startswith('.') for p in path.parts) or path.parts[0] in ('handover','runs','configs')):
        return b'', isolated
    with folder('projects',project,*path.parts[:-1]) as fd:
        return read(fd, path.name, 524288)[0], isolated


def verify_plan_before_setup(project, run, old, data):
    """只有能确定这次还没有启动时，才把缺少遥测解释成可补代码。"""
    try:
        with folder('projects',project) as fd:
            regular(fd,'README.md')
        if old:
            need(old['latest']==data['expected_revision'], 'REVISION_CONFLICT')
            need(old['read_ref']==data.get('read_ref'), 'WRONG_READ_REF')
            need(not old.get('active_event'), 'RUN_BUSY')
        else:
            try:
                with folder('projects',project,'handover',run,server) as fd:
                    regular(fd,'00000001.json')
                    need(False, 'REVISION_CONFLICT')
            except FileNotFoundError:
                pass
    except (Unsafe, OSError) as exc:
        raise ValueError('PROJECT_NOT_FOUND') from exc


def inspect_entry(req, old):
    """判断是否看得到接入点。命中 AST 不是运行成功的证据，之后必须核验实际快照。"""
    mode = req.get('telemetry_mode','auto')
    need(mode in ('auto','legacy','custom'), 'INVALID_INPUT')
    if mode != 'auto':
        return mode.upper()
    try:
        raw, isolated = python_entry(req['argv'], req['project'])
        if raw is None:
            return 'NATIVE'
        if not raw:
            return 'UNINSPECTABLE'
        tree = ast.parse(raw.decode('utf-8-sig'))
        nodes = list(ast.walk(tree))
        names = {a.asname or a.name for n in nodes if isinstance(n,ast.ImportFrom)
                 and not n.level and n.module=='holmes_progress' for a in n.names if a.name=='Progress'}
        modules = {a.asname or a.name for n in nodes if isinstance(n,ast.Import)
                   for a in n.names if a.name=='holmes_progress'}
        def constructor(node):
            return isinstance(node,ast.Call) and (
                isinstance(node.func,ast.Name) and node.func.id in names or
                isinstance(node.func,ast.Attribute) and node.func.attr=='Progress'
                and isinstance(node.func.value,ast.Name) and node.func.value.id in modules)
        def ref(node):
            if isinstance(node,ast.Name):
                return node.id
            if isinstance(node,ast.Attribute) and isinstance(node.value,ast.Name):
                return node.value.id+'.'+node.attr
        instances = set()
        for node in nodes:
            if isinstance(node,(ast.Assign,ast.AnnAssign)) and constructor(node.value):
                targets = node.targets if isinstance(node,ast.Assign) else [node.target]
                instances.update(ref(t) for t in targets if ref(t))
        writes = any(isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute)
                     and n.func.attr=='update' and (ref(n.func.value) in instances or constructor(n.func.value))
                     for n in nodes)
        if not writes:
            return 'LEGACY' if old and old.get('execution') else 'NO_WRITER'
        if isolated and not any(isinstance(n,ast.Constant) and n.value=='HOLMES_PROGRESS_SDK' for n in nodes):
            # 兼容 v16 在项目内自带组件并显式设置导入目录的旧代码。
            if not any(isinstance(n,ast.Attribute) and n.attr=='path'
                       and isinstance(n.value,ast.Name) and n.value.id=='sys' for n in nodes):
                return 'ISOLATED_IMPORT'
        return 'SDK'
    except Unsafe as exc:
        raise ValueError('UNSAFE_ENTRY') from exc
    except (BadData, SyntaxError, UnicodeError, OSError, RecursionError, ValueError):
        return 'UNINSPECTABLE'


@contextlib.contextmanager
def mounted_sdk(enabled):
    """只在本次受管 Python 运行中提供标准库组件。保持原 argv、工作目录和交接锁不变。"""
    if not enabled:
        yield
        return
    with tempfile.TemporaryDirectory(prefix='holmes-progress-') as directory:
        path = Path(directory)/'holmes_progress.py'
        with path.open('xb') as stream:
            stream.write(gzip.decompress(base64.b64decode(PACKED_SDK, validate=True)))
        previous = {k:os.environ.get(k) for k in ('HOLMES_PROGRESS_SDK','PYTHONPATH')}
        try:
            os.environ['HOLMES_PROGRESS_SDK'] = directory
            old_path = previous['PYTHONPATH']
            os.environ['PYTHONPATH'] = directory + (os.pathsep+old_path if old_path else '')
            yield
        finally:
            for key, old_value in previous.items():
                if old_value is None:
                    os.environ.pop(key,None)
                else:
                    os.environ[key] = old_value


def final_sample(ctx, started):
    """短任务可能赶在首次在线采样前结束。只核对本次启动产生的 v1 文件，不接受其他轮次。"""
    try:
        with folder('projects',ctx['project'],'runs',ctx['run'],ctx['server']) as fd:
            raw, modified = read(fd,'progress.json')
        row = strict(raw)
        if modified < started:
            return 'STALE'
        if 'schema_version' not in row:
            return 'LEGACY_UNVERIFIED'
        if type(row['schema_version']) is not int or row['schema_version']!=1:
            return 'INVALID'
        secure(all(row.get(k)==ctx[k] for k in ('server','project','run','event_id','launch_id')))
        now = time.time()
        expect(started <= timestamp(row.get('heartbeat_at')) <= timestamp(row.get('updated_at')) <= now+1)
        expect(modified <= now+1)
        n = row.get('write_seq')
        return 'UPDATED' if type(n) is int and 2 <= n < 2**53 else 'SNAPSHOT'
    except FileNotFoundError:
        return 'MISSING'
    except Unsafe:
        return 'BINDING_FAILED'
    except (OSError, BadData, TypeError, ValueError, RecursionError, OverflowError):
        return 'INVALID'
