"""离线核对传输器的安全边界和截止时间。测试只使用独立临时目录。"""
from pathlib import Path
import importlib.util
import os
import signal
import tempfile
import time

spec=importlib.util.spec_from_file_location("engine",Path(__file__).resolve().parents[1]/"worker"/"transfer.py")
engine=importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)

assert engine.clock_limit(1)==900
assert engine.clock_limit(10*1024**3)==21600
assert engine.clock_limit(64*1024**3)==21600
assert engine.IDLE==300 and engine.TTL==86400
# 用较短的硬时限反复模拟有效进度，确保它不会随空闲计时器一起延期。
t=time.monotonic()
clock=engine.Clock(0.6)
try:
    for _ in range(50):
        time.sleep(.04)
        clock.progress()
    raise AssertionError('超过硬时限')
except engine.Deadline as error:
    assert str(error)=='HARD_TIMEOUT'
    assert .5<=time.monotonic()-t<1.3
finally:
    signal.setitimer(signal.ITIMER_REAL,0)

# 跨服务器、文件和方向的断点键都必须不相同。
p={'server':'shanghai','direction':'up','sha':'a'*64,'size':12,'path':'learning/a.bin'}
keys={engine.transfer_key({**p,**patch}) for patch in [
    {},{'server':'siliconvalley'},{'direction':'down'},{'path':'learning/b.bin'},{'size':13},{'sha':'b'*64}]}
assert len(keys)==6
for url in ['https://127.0.0.1/a','file:///etc/foo','http://files.oaiusercontent.com/a',
            'https://files.oaiusercontent.com:8443/a','https://files.oaiusercontent.com.evil.invalid/']:
    try:
        engine.source_url(url)
        raise AssertionError('不应允许此地址')
    except engine.Refused:
        pass

# 模拟主机重启造成瞬时定时器丢失，再次调用时按新的授权代次和保留期回收。
with tempfile.TemporaryDirectory(prefix='rs6-safety-') as tmp:
    engine.ROOT=Path(tmp)
    folder=engine.directory(['.transfer-v6'],True)
    name=engine.transfer_key(p)
    state=engine.ROOT/'.transfer-v6'/name
    state.mkdir(mode=0o700)
    (state/'data').write_bytes(b'incomplete')
    (state/'log').write_bytes(b'incomplete')
    now=time.time()
    os.utime(state,(now-86000,now-86000))
    engine.clean(folder,name)
    assert state.exists()
    os.utime(state,(now-86800,now-86800))
    working=os.open(state,engine.DIR)
    engine.lock_dir(working)
    engine.clean(folder,name)
    assert state.exists()
    os.close(working)
    engine.clean(folder,name)
    assert not state.exists()
    os.close(folder)
print('PASS hard_limit, per-file identity, URL boundary, TTL, active lock')
