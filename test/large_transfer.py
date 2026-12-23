"""用真实 TLS 和磁盘验证临时服务。仅在 127.0.0.1，数据和测试证书退出即清理。
用法：python3 -B test/large_transfer.py 1024 （整数单位 MiB），或用 idle 检查完整的 300 秒。
"""
import multiprocessing
import socket
import shutil
import subprocess
import tempfile

# 本地从工作树载入实际程序。双机测试把同一份源代码与本脚本组合后直接在内存中载入。
if 'Upload' not in globals():
    import pathlib
    program = (pathlib.Path(__file__).resolve().parents[1]/'worker/transfer.py').read_text()
    exec(compile(program.split("if __name__=='__main__':")[0],'transfer.py','exec'),globals())

BIND = '127.0.0.1'
CTX = multiprocessing.get_context('fork')


def block(i):
    """生成带有位置特征的可重算内容，不需要再存第二份超大源文件。"""
    page = hashlib.sha256(('example-%d'%i).encode()).digest()
    return page*(BLOCK//len(page))


def begin(p,seconds=6):
    global PORT
    with socket.socket() as sock:
        sock.bind((BIND,0))
        PORT = sock.getsockname()[1]
    def child():
        global IDLE
        IDLE = seconds
        try:
            r=run(p)
            assert r['status'] in ('VERIFIED','SENT')
        except Deadline as e:
            assert str(e)=='IDLE_TIMEOUT'
            raise SystemExit(13)
        except Refused as e:
            if str(e)=='CANCELLED':
                raise SystemExit(14)
            raise
    proc=CTX.Process(target=child,daemon=True)
    proc.start()
    jobs.append(proc)
    for _ in range(3000):
        if not proc.is_alive():
            raise AssertionError('listener failed '+str(proc.exitcode))
        try:
            if call('GET','/meta')[0]==200:
                return proc,PORT
        except (ConnectionRefusedError,ConnectionResetError):
            time.sleep(.04)
    raise AssertionError('listener timeout')


def call(method,path,body=b'',extra=None,auth=None,port=None):
    conn=http.client.HTTPSConnection(BIND,port or PORT,context=client,timeout=120)
    try:
        conn.request(method,path,body,{'Authorization':auth or token,**(extra or {})})
        res=conn.getresponse()
        return res.status,res.read(),res.getheader('X-Block-SHA256')
    finally:
        conn.close()


def put(i,data,expected=200,port=None):
    code,raw,_=call('PUT','/block',data,{'X-Offset':str(i*BLOCK),'X-Block-SHA256':digest(data)},port=port)
    assert code==expected,(code,raw[:200])
    if code==200:
        assert json.loads(raw)['offset']==i*BLOCK+len(data)


def closed(proc,port,code=0):
    proc.join(15)
    assert proc.exitcode==code,(proc.exitcode,code)
    with socket.socket() as sock:
        sock.settimeout(1)
        assert sock.connect_ex((BIND,port))!=0


def interrupted_upload(i):
    """只发 1/4 个分块就直接断开 TLS。断点不能把这段内容视为完成。"""
    conn=http.client.HTTPSConnection(BIND,PORT,context=client,timeout=20)
    conn.putrequest('PUT','/block')
    for k,v in [('Authorization',token),('X-Offset',str(i*BLOCK)),('Content-Length',str(BLOCK)),('X-Block-SHA256',digest(block(i)))]:
        conn.putheader(k,v)
    conn.endheaders()
    conn.send(block(i)[:BLOCK//4])
    conn.close()
    assert json.loads(call('GET','/meta')[1])['offset']==i*BLOCK


def real_clock(spec):
    """两个并行监听，一个从未收到数据，一个在中途收到有效分块。"""
    global PORT
    a,pa=begin({**spec,'path':'exchange/idle.bin'},300)
    b,pb=begin(spec,300)
    start=time.monotonic()
    time.sleep(115)
    put(0,block(0),port=pb)
    assert call('GET','/meta',port=pa)[0]==200
    time.sleep(120)
    assert call('GET','/meta',auth='wrong',port=pa)[0]==401
    put(1,block(1),port=pb)
    a.join(78)
    elapsed=time.monotonic()-start
    closed(a,pa,13)
    assert 297<elapsed<323
    time.sleep(6)
    put(2,block(2),port=pb)
    closed(b,pb)
    assert time.monotonic()-start>300
    print('PASS idle_closed_s=%.1f active_complete_s=%.1f'%(elapsed,time.monotonic()-start),flush=True)


def large(count,spec,target):
    """先中断，再破坏检查点末尾一块，重新授权并从最后正确位置继续。"""
    start=time.monotonic()
    split=count*3//5
    proc,port=begin(spec,12)
    assert call('GET','/meta',auth='incorrect')[0]==401
    assert call('PUT','/block',block(0),{'X-Offset':'0','X-Block-SHA256':'0'*64})[0]==422
    assert call('GET','/stream',extra={'X-Offset':'0','X-End':'2'})[0]==403
    for i in range(split):
        put(i,block(i))
    put(0,block(0),409)
    interrupted_upload(split)
    assert not target.exists()
    # 模拟机器意外杀死进程，此时数据库、网络连接和内存状态均不可用。
    proc.kill()
    closed(proc,port,-9)
    spec['nonce']=os.urandom(16).hex()
    proc,port=begin(spec,60)
    offset=json.loads(call('GET','/meta')[1])['offset']
    assert offset==split*BLOCK
    put(split,block(split))
    proc.kill()
    closed(proc,port,-9)
    data=ROOT/'.transfer-v6'/transfer_key(spec)/'data'
    with data.open('r+b') as f:
        f.seek(split*BLOCK+100)
        f.write(b'damaged-checkpoint')
        f.seek(0,2)
        f.write(b'uncommitted-tail')
    spec['nonce']=os.urandom(16).hex()
    proc,port=begin(spec,100)
    recovered=json.loads(call('GET','/meta')[1])['offset']
    assert recovered==split*BLOCK and data.stat().st_size==recovered
    for i in range(split,count):
        put(i,block(i))
    closed(proc,port)
    assert target.stat().st_size==spec['size']
    assert target.stat().st_mode&0o777==0o600
    assert not data.exists()
    print('PASS upload bytes=%d resume=%d repaired_at=%d closed=yes seconds=%.1f'%(spec['size'],offset,recovered,time.monotonic()-start),flush=True)
    # 下载在中途断线后，重新连接并只请求剩余的字节。客户端独立核对最终 SHA-256。
    spec.update(direction='down',nonce=os.urandom(16).hex())
    proc,port=begin(spec,150)
    h=hashlib.sha256()
    cursor=0
    while cursor<spec['size']:
        stop=spec['size']
        conn=http.client.HTTPSConnection(BIND,port,context=client,timeout=90)
        conn.request('GET','/stream',headers={'Authorization':token,'X-Offset':str(cursor),'X-End':str(stop)})
        res=conn.getresponse()
        assert res.status==200 and int(res.getheader('Content-Length'))==stop-cursor
        assert int(res.getheader('X-Offset'))==cursor
        goal=stop if cursor else split*BLOCK+77
        while cursor<goal:
            buf=res.read(min(1024*1024,goal-cursor))
            assert buf
            h.update(buf)
            cursor+=len(buf)
        res.close()
        conn.close()
    closed(proc,port)
    assert h.hexdigest()==spec['sha']
    print('PASS download range=%d sha256=%s closed=yes total_s=%.1f'%(split*BLOCK+77,h.hexdigest(),time.monotonic()-start),flush=True)


def exercise(arg,server):
    global ROOT,client,jobs,token
    jobs=[]
    with tempfile.TemporaryDirectory(prefix='rs6-test-') as temporary:
        ROOT=Path(temporary)
        assert os.geteuid()!=0
        cert,key=ROOT/'cert',ROOT/'key'
        os.environ['CREDENTIALS_DIRECTORY']=str(ROOT)
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',str(key),'-out',str(cert),
                         '-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],capture_output=True,check=True)
        client=ssl.create_default_context(cafile=str(cert))
        token='Bearer '+os.urandom(32).hex()
        count=3 if arg=='idle' else int(arg)//4
        assert count>=3 and count*BLOCK+500*1024**2 < shutil.disk_usage(ROOT).free
        h=hashlib.sha256()
        for i in range(count):
            h.update(block(i))
        spec={'server':server,'direction':'up','path':'exchange/验证.bin','size':count*BLOCK,
              'sha':h.hexdigest(),'nonce':os.urandom(16).hex(),'verifier':digest(token.encode()),'op':'direct'}
        try:
            if arg=='idle':
                real_clock(spec)
            else:
                large(count,spec,ROOT/spec['path'])
        finally:
            for proc in jobs:
                if proc.is_alive():
                    proc.kill()
                    proc.join(3)
    assert not ROOT.exists()
    print('PASS sandbox_removed=true loopback_only=true',flush=True)


if __name__=='__main__':
    exercise(sys.argv[1],sys.argv[2] if len(sys.argv)>2 else 'shanghai')
