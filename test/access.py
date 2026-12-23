"""第 9 版单文件通道的离线测试。只用临时文件和本机进程，不需要真正的管理员权限。

这里验证数据和权限请求的处理约束。systemd 切换账号及真正的文件归属由双机测试检查。
"""
from contextlib import contextmanager, redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
from unittest.mock import patch
import json
import os
import socket
import tempfile

spec = spec_from_file_location("rs9", Path(__file__).resolve().parents[1]/"worker"/"transfer.py")
engine = module_from_spec(spec)
spec.loader.exec_module(engine)
assert os.geteuid()!=0, '请以普通账号测试'


@contextmanager
def session(p, uid=None):
    """子进程代表拿着既定路径的文件处理方。测试主进程不能在消息里传递新路径。"""
    a, b = socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
    child = os.fork()
    if not child:
        b.close()
        try:
            with a:
                engine.serve_file(a,p,os.geteuid() if uid is None else uid)
        except BaseException:
            os._exit(1)
        os._exit(0)
    a.close()
    engine.PORTAL = b
    try:
        yield b
    finally:
        b.close()
        engine.PORTAL = None
        assert os.waitpid(child,0)[1]==0


def refused(fn, reason):
    try:
        fn()
    except engine.Refused as exc:
        assert str(exc)==reason, str(exc)
        return
    raise AssertionError('错误地允许了 '+reason)


def invoke(p):
    out = StringIO()
    with redirect_stdout(out):
        code = engine.main(p)
    return code, json.loads(out.getvalue()) if out.getvalue() else None


with tempfile.TemporaryDirectory() as folder:
    engine.HOST_ROOT = engine.ROOT = base = Path(folder)
    payload = os.urandom(engine.BLOCK + 27)
    blob = base/'scratch.bin'
    blob.write_bytes(payload)
    sha = engine.digest(payload)
    up = dict(path='/private/result.bin',op='inline',direction='up',sha=sha,size=len(payload),
              nonce='b'*32,server='shanghai')
    down = dict(up,op='inspect',direction='down')
    target = base/'private'/'result.bin'
    with blob.open('rb') as f:
        # 编辑暂存文件会破坏摘要，目标不得提前出现。调用方也不能谎报方向或文件所有者。
        for args, reason, uid in [
            (dict(up,sha='0'*64),'FULL_HASH',None),
            (up,'UNSAFE_FILE',os.geteuid()+1),
            (down,'DIRECTION',None),
            (dict(up,op='clean'),'DIRECTION',None),
            (dict(up,path='/root/.ssh/config'),'PATH',None),
            (dict(up,path='/private/../test'),'PATH',None)]:
            with session(args,uid):
                refused(lambda:engine.request_file(f.fileno()),reason)
            assert not target.exists()
        with session(up):
            refused(engine.request_file,'DIRECTION')
        with session(up) as peer:
            peer.send(b'W/other/path')
            assert peer.recv(64)==b'SPEC'
        assert not target.exists()

        # 断点目录留在普通账号侧。校验通过后才生成独立副本，其 inode 不能与原始暂存文件相同。
        work = engine.directory(['partial'],True)
        with session(up):
            writer = engine.Upload(up,work,None,target.name)
            writer.put(0,payload[:engine.BLOCK],engine.digest(payload[:engine.BLOCK]))
            assert not target.exists()
            writer.put(engine.BLOCK,payload[engine.BLOCK:],engine.digest(payload[engine.BLOCK:]))
            assert writer.done and not os.listdir(work)
            assert not os.path.samestat(os.fstat(writer.data),target.stat())
            os.close(writer.data)
            os.close(writer.log)
        os.close(work)
        with session(up):
            refused(lambda:engine.request_file(f.fileno()),'TARGET_EXISTS')
        assert target.read_bytes()==payload and target.stat().st_mode&0o777==0o600
        with session(down):
            code, result = invoke(down)
            assert code==0 and result['file_user']=='root' and result['sha256']==sha
        with session(down):
            fd = engine.request_file()
            assert engine.fingerprint(fd)==(len(payload),sha)
            try:
                os.write(fd,b'a')
            except OSError:
                pass
            else:
                raise AssertionError('只读描述符不允许写')
            os.close(fd)
        assert target.read_bytes()==payload

    # 链接、设备、路径跳转均不得借用管理员步骤。缺少文件也不会触发重试。
    (base/'link').symlink_to(target)
    os.link(target,base/'hardlink')
    for path, err in [('/link','UNSAFE_FILE'),('/hardlink','UNSAFE_FILE'),
                      ('/missing','FILE_NOT_FOUND'),('/dev/null','PATH')]:
        with session(dict(down,path=path)):
            refused(engine.request_file,err)
    (base/'hardlink').unlink()
    os.mkfifo(base/'pipe')
    with session(dict(down,path='/pipe')):
        refused(engine.request_file,'UNSAFE_FILE')
    (base/'ptr').symlink_to(base/'private',target_is_directory=True)
    with session(dict(down,path='/ptr/result.bin')):
        refused(engine.request_file,'UNSAFE_DIRECTORY')

    # 专用退出码只能由实际文件访问受阻触发，不能由状态目录错误或二次核验失败触发。
    assert invoke(dict(down,path='/missing'))[1]['reason']=='FILE_NOT_FOUND'
    with patch.object(engine,'read_source',side_effect=PermissionError()):
        assert invoke(down)==(77,None)
    with patch.object(engine,'directory',side_effect=PermissionError()):
        assert invoke(dict(up,op='prepare'))[1]['reason']=='PERMISSION_DENIED'
    with patch.object(engine,'fingerprint',side_effect=PermissionError()):
        assert invoke(down)[1]['reason']=='PERMISSION_DENIED'
    # 已关闭的会话不能申请打开管理员文件，即使原件还在也不能再读取。
    import time
    with session(dict(down,op='relay-read')):
        code, result=invoke(dict(down,op='relay-read',expires=int(time.time())+90))
        assert code==0 and result['status']=='CLOSED' and 'file_user' not in result
print('PASS single-file RPC, permissions, verified publish, no-clobber, direction, links, closed lease')
