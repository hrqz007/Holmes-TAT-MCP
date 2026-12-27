#!/usr/bin/python3 -I
"""One framed upload over the local systemd socket. No remote commands or arbitrary paths."""
import time
import sys, os, json, re, shutil, fcntl, hashlib, subprocess, signal, uuid, tempfile
from datetime import datetime, timezone
from pathlib import Path
os.umask(0o077)
state = Path("/var/lib/holmes-relay")
pending, receipts = state/"pending", state/"receipts"
config = "/home/ubuntu/.config/rclone/rclone.conf"
block = 1024*1024
stream = sys.stdin.buffer
class TransferError(Exception): pass

def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')

def alarm(sig,frame):
    raise TransferError('RECEIVE_TIMEOUT')

def safe_name(s):
    return isinstance(s,str) and len(s.encode('utf-8'))<=190 and bool(re.fullmatch(r'[\w][\w .()@+-]*',s)) and not s.endswith(('.', ' '))

def verify_header():
    signal.signal(signal.SIGALRM,alarm)
    signal.alarm(45)
    h=stream.readline(2049)
    if len(h)>2048 or not h.endswith(b'\n'): raise TransferError("BAD_HEADER")
    try: obj=json.loads(h)
    except (ValueError,UnicodeError): raise TransferError('BAD_JSON')
    if not isinstance(obj,dict) or obj.get('v')!=1: raise TransferError('BAD_VERSION')
    if obj=={'v':1,'op':'status'}:
        signal.alarm(0)
        return None
    name,n,d=obj.get("name"),obj.get("bytes"),obj.get("sha256")
    if not safe_name(name) or type(n)!=int or n<0 or not isinstance(d,str) or not re.fullmatch('[0-9a-f]{64}',d):
        raise TransferError('BAD_METADATA')
    return name,n,d

def receive(n,d):
    if n>shutil.disk_usage(state).free-2*1024**3: raise TransferError('INSUFFICIENT_STAGING_SPACE')
    fd,path=tempfile.mkstemp(dir=pending,prefix='.part-')
    try:
        digest=hashlib.sha256()
        with os.fdopen(fd,'wb') as sink:
            left=n
            while left:
                signal.alarm(180)
                chunk=stream.read(min(left,block))
                if not chunk: raise TransferError('INCOMPLETE')
                sink.write(chunk)
                digest.update(chunk)
                left-=len(chunk)
            signal.alarm(30)
            if stream.read(1): raise TransferError('TRAILING_DATA')
            if digest.hexdigest()!=d: raise TransferError('DIGEST_MISMATCH')
            signal.alarm(0)
            sink.flush()
            os.fsync(sink.fileno())
        dest=pending/d
        os.replace(path,dest)
        return dest
    finally:
        signal.alarm(0)
        Path(path).unlink(missing_ok=True)

def call(args, mode):
    cmd=['/usr/bin/rclone','--config',config,'--ask-password=false',
         '--drive-root-folder-id','root','--contimeout','15s','--timeout','90s',
         '--low-level-retries','5','--retries','1','--retries-sleep','5s',
         '--tpslimit','3','--tpslimit-burst','3','--log-level','ERROR']+args
    with tempfile.TemporaryFile() as err:
        dig=hashlib.sha256()
        size=0
        with subprocess.Popen(cmd,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=err) as p:
            for buf in iter(lambda:p.stdout.read(block),b''):
                dig.update(buf); size+=len(buf)
        if p.returncode:
            err.seek(0)
            e=err.read(32768).lower()
            if any(w in e for w in (b'quota exceeded',b'ratelimit',b'rate limit',b'error 429')): reason='QUOTA'
            elif b'invalid_grant' in e or b'error 401' in e: reason='AUTH'
            elif b'permission denied' in e: reason='PERMISSION'
            elif b'error 403' in e: reason='FORBIDDEN'
            elif b'not found' in e: reason='NOT_FOUND'
            elif b'timeout' in e: reason='TIMEOUT'
            else: reason='EXIT_'+str(p.returncode)
            raise TransferError(mode+'_'+reason)
        return size,dig.hexdigest()

def readback(remote_path):
    # A new Drive entry can be briefly invisible. Only repeat the read, never the upload.
    for delay in (0,4,12):
        if delay: time.sleep(delay)
        try:
            return call(['cat',remote_path],'READBACK')
        except TransferError as exc:
            if delay==12 or str(exc) not in ('READBACK_NOT_FOUND','READBACK_QUOTA','READBACK_TIMEOUT'):
                raise

def quota():
    args=['/usr/bin/rclone','--config',config,'--ask-password=false','about','gdrive:',
          '--drive-root-folder-id','root','--json','--contimeout','10s','--timeout','20s',
          '--retries','1','--low-level-retries','3']
    try:
        p=subprocess.run(args,stdin=subprocess.DEVNULL,capture_output=True,timeout=55)
        if p.returncode:
            err=p.stderr.lower()
            if b'invalid_grant' in err or b'error 401' in err: raise TransferError('AUTH')
            if b'quota' in err or b'ratelimit' in err or b'429' in err: raise TransferError('QUOTA')
            raise TransferError('ABOUT_FAILED')
        q=json.loads(p.stdout)
        result={k:q[k] for k in ('total','free','used','other','trashed') if type(q.get(k)) is int and q[k]>=0}
        if not 0<=result['free']<=result['total']: raise TransferError('QUOTA_UNKNOWN')
        result['account_used']=result['total']-result['free']
        return {'status':'READY','quota_bytes':result,'checked':now()}
    except (KeyError,ValueError,subprocess.TimeoutExpired):
        raise TransferError('QUOTA_UNKNOWN')

def deliver():
    for sub in (pending,receipts):
        sub.mkdir(mode=0o700,exist_ok=True)
    header=verify_header()
    if header is None:
        return quota()
    name,n,d=header
    with (state/'receive.lock').open('a') as lk:
        try: fcntl.flock(lk,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise TransferError('BUSY')
        path=receive(n,d)
        filename=d[:16]+'-'+name
        remote='Holmes-Research/'+('SiliconValley' if sys.argv[1:]==['--local'] else 'Shanghai')+'/'+filename
        report={'bytes':n,'sha256':d,'path':remote,'received':now()}
        proof=receipts/(uuid.uuid4().hex+'.json')
        remote_path='gdrive:'+remote
        try:
            call(['copyto',str(path),remote_path,'--immutable','--checksum','--no-update-modtime','--drive-upload-cutoff','8M','--drive-chunk-size','8M'],'UPLOAD')
            report['uploaded']=now()
            sz,dh=readback(remote_path)
            if sz!=n or dh!=d: raise TransferError('READBACK_MISMATCH')
            report.update(status='VERIFIED',verified=now(),readback_sha256=dh,readback_bytes=sz)
            proof.write_text(json.dumps(report,ensure_ascii=False)+'\n')
            path.unlink()
            report['relay_clean']=not path.exists()
            proof.write_text(json.dumps(report,ensure_ascii=False)+'\n')
        except TransferError as exc:
            report.update(status=str(exc),staging_preserved=path.exists())
            proof.write_text(json.dumps(report,ensure_ascii=False)+'\n')
        return report

if __name__=='__main__':
    try: result=deliver()
    except TransferError as exc: result={'status':str(exc)}
    except Exception as exc:
        import traceback
        print("failure",type(exc).__name__,getattr(exc,'errno',None),[f.lineno for f in traceback.extract_tb(exc.__traceback__)],file=sys.stderr)
        result={'status':'INTERNAL_ERROR'}
    print(json.dumps(result,ensure_ascii=True),flush=True)
