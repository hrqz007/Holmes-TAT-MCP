"""在两个独立临时目录验证文件定位、跨盘发布、原件完整性和并发同名保护。

第一个位置默认使用当前工作目录所在盘，第二个优先使用 /tmp 或 /dev/shm。
不会读写任何真实的业务文件。只能使用当前账户已经具备的普通权限。
"""
from contextlib import ExitStack
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import hashlib
import os
import tempfile


spec = spec_from_file_location('rs8', Path(__file__).resolve().parents[1]/'worker'/'transfer.py')
engine = module_from_spec(spec)
spec.loader.exec_module(engine)


def refused(thunk, reason):
    try:
        thunk()
    except engine.Refused as exc:
        assert str(exc) == reason, str(exc)
    else:
        raise AssertionError(f'应拒绝 {reason}')


for name in ('runs/result.md', 'agent-check.py', '/mnt/files/x', '/tmp/example/内容.txt',
             '/home/ubuntu/outside/1.txt', '/opt/实验一/.cache/ok.txt'):
    assert engine.checked_path(name)[-1] == name.split('/')[-1]
for name in ('/tmp//other','/tmp/../a','docs/./q','/etc/shadow','/proc/self/cmdline',
             '/dev/null','/tmp/project/.ssh/id_rsa','/tmp/.env.local','/tmp/credentials.json',
             '/var/tmp/.transfer-v6/upload/data','/etc/research-transfer/key.pem'):
    refused(lambda:engine.checked_path(name), 'PATH')


with ExitStack() as stack:
    def folder(base):
        return Path(stack.enter_context(tempfile.TemporaryDirectory(dir=base,prefix='rs8-test-')))

    src = folder(Path.cwd())
    dst = None
    for mount in ['/tmp','/dev/shm']:
        if Path(mount).is_dir() and os.access(mount,os.W_OK) and os.stat(mount).st_dev!=src.stat().st_dev:
            dst = folder(mount)
            break
    # 只有一个可写挂载点的机器，仍会直接测试下面的复制分支。
    different = dst is not None
    dst = dst or folder(src)
    engine.ROOT = src
    engine.HOST_ROOT = dst
    data = os.urandom(engine.BLOCK+139)
    p = {'size':len(data),'sha':hashlib.sha256(data).hexdigest(),'path':'/data/extra/payload.bin'}
    parts = engine.checked_path(p['path'])
    dest = engine.data_folder(p,parts,True)
    stack.callback(os.close,dest)

    # 检查相同内容的断点。第一段已经写入，但目标目录中不能出现未完成文件。
    work = engine.directory(['checkpoint'],True)
    stack.callback(os.close,work)
    upload = engine.Upload(p,work,dest,parts[-1])
    upload.put(0,data[:engine.BLOCK],engine.digest(data[:engine.BLOCK]))
    assert not list((dst/'data/extra').iterdir())
    os.close(upload.data)
    os.close(upload.log)
    upload = engine.Upload(p,work,dest,parts[-1])
    assert upload.offset==engine.BLOCK
    upload.put(upload.offset,data[engine.BLOCK:],engine.digest(data[engine.BLOCK:]))
    assert upload.done and not os.listdir(work)
    final = dst/'data/extra/payload.bin'
    assert final.read_bytes()==data and final.stat().st_mode&0o777==0o600
    assert final.stat().st_nlink==1
    os.close(upload.data)
    os.close(upload.log)
    # 指纹不符和并发同名不能破坏既有目标，也不能留下副本。
    fd = engine.read_source(dest,parts[-1])
    stack.callback(os.close,fd)
    refused(lambda:engine.publish_copy(fd,dest,'bad.bin',{**p,'sha':'0'*64}), 'FULL_HASH')
    (final.parent/'existing.txt').write_text('unchanged',encoding='utf-8')
    try:
        engine.publish_copy(fd,dest,'existing.txt',p)
        raise AssertionError('同名目标不应覆盖')
    except FileExistsError:
        pass
    assert (final.parent/'existing.txt').read_text(encoding='utf-8')=='unchanged'
    assert set(os.listdir(dest))=={'payload.bin','existing.txt'}
    print('PASS different_devices=%s resume=%d hash=%s no_overwrite=yes' %
          (different,engine.BLOCK,p['sha']))
