#!/usr/bin/python3 -I
"""Fixed on-demand Drive client. Request over stdin. Never log command output or credentials."""
import base64, hashlib, ipaddress, json, os, pwd, re, stat, subprocess, sys
from pathlib import Path

CONF=Path('/etc/holmes-relay/drive.json')
HOSTS=CONF.with_name('known_hosts')
RECEIVER='/usr/local/lib/holmes-relay/receive.py'
ENV={'LANG':'C.UTF-8','PATH':'/usr/bin:/bin','HOME':'/nonexistent'}
SSH=["-F","/dev/null","-T","-i","/etc/holmes-relay/sender","-o","StrictHostKeyChecking=yes","-o","UserKnownHostsFile=/etc/holmes-relay/known_hosts","-o","GlobalKnownHostsFile=/dev/null","-o","IdentitiesOnly=yes","-o","IdentityAgent=none","-o","BatchMode=yes","-o","ConnectTimeout=15","-o","ServerAliveInterval=25","-o","ServerAliveCountMax=5","-o","ClearAllForwardings=yes","-o","HostKeyAlgorithms=ssh-ed25519","-o","UpdateHostKeys=no","-o","ForwardAgent=no","-o","PasswordAuthentication=no"]
COORD={'project','run','expected_revision','read_ref'}
SECRET=re.compile(r'(?:^|[._ -])(?:secrets?|credentials?|private|keys?|tokens?|passwords?|passwd|auth|oauth|cookies?|api[_-]?key|id_rsa|id_ed25519|id_ecdsa|rclone|shadow|gshadow|ssh|gnupg|holmes-relay|env)(?:[._ -]|$)|\.(?:pem|key|p12|pfx|kdbx|jks|ovpn)$|密钥|口令|密码|凭据',re.I)
class Refuse(Exception): pass

def check(ok,code):
    if not ok: raise Refuse(code)

def source(path,root,req):
    check(type(path) is str and path.startswith('/') and len(path.encode())<=4096,'BAD_PATH')
    parts=path[1:].split('/')
    check(parts[0] not in ('etc','sys','dev','proc','root','boot','run','var','usr','bin','sbin','lib','lib64')
          and all(s and not s.startswith('.') and not SECRET.search(s)
                  and re.fullmatch(r'[\w .()@+-]+',s) and not s.endswith((' ','.')) for s in parts)
          and re.fullmatch(r'\w[\w .()@+-]*',parts[-1]) and len(parts[-1].encode())<=190,'UNSAFE_PATH')
    base=str(root/'projects')+'/'
    if path.startswith(base):
        child=path[len(base):].split('/')
        check(len(child)>=2 and COORD<=req.keys() and req['project']==child[0]
              and re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*',child[0]) and len(child[0])<=80
              and type(req['run']) is str and re.fullmatch('[0-9]{8}-[0-9]{6}-[a-z0-9-]+',req['run']) and len(req['run'])<=120
              and type(req['expected_revision']) is int and req['expected_revision']>0
              and re.fullmatch('[0-9a-f]{32}',req['read_ref']),'CONTEXT_REQUIRED')
        check(child[1]!='handover' and (child[1]!='runs' or (len(child)>=4 and child[2]==req['run'])),'WRONG_RUN')
    else:
        check(not COORD.intersection(req) and 'projects' not in parts,'WRONG_PROJECT')
    return parts

def open_source(parts):
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    d=os.open('/',flags)
    try:
        for part in parts[:-1]:
            nxt=os.open(part,flags,dir_fd=d)
            os.close(d)
            d=nxt
        f=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
        st=os.fstat(f)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1:
            os.close(f)
            raise Refuse('NOT_SINGLE_FILE')
        return os.fdopen(f,'rb')
    finally: os.close(d)

def identity(st):
    return st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns

def check_context(cfg,req):
    if 'project' not in req: return
    root=Path(cfg['root'])
    cli=root/'projects/research-handoff/src/handoff.py'
    for p,k in [(cli,'script'),(root/'docs/research-handoff.md','guide')]:
        check(p.resolve()==p and hashlib.sha256(p.read_bytes()).hexdigest()==cfg[k],'HANDOFF_VERSION_MISMATCH')
    u=pwd.getpwnam('ubuntu')
    p=subprocess.run(['/usr/bin/python3','-I','-B',str(cli),'--server',req['server'],'context',req['project'],req['run']],
        user=u.pw_uid,group=u.pw_gid,extra_groups=[],cwd=root,env={**ENV,'HOME':u.pw_dir},
        stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20)
    check(not p.returncode and len(p.stdout)<=65536,'CONTEXT_FAILED')
    row=json.loads(p.stdout)
    check(row.get('ok') is True and row.get('selection')=='SELECTED'
        and all(row.get(k)==req[k] for k in ('server','project','run','read_ref'))
        and row.get('latest')==row.get('revision')==req['expected_revision'],'CONTEXT_CONFLICT')

def endpoint(server):
    if server=='siliconvalley':
        return ['/usr/bin/python3','-I','-B',RECEIVER,'--local'],pwd.getpwnam('ubuntu')
    h=HOSTS.read_text().split()
    check(len(h)==3 and h[1]=='ssh-ed25519','HOST_PIN')
    host=str(ipaddress.ip_address(h[0]))
    return ['/usr/bin/ssh',*SSH,'holmes-drop@'+host,'holmes-put-v1'],pwd.getpwnam('holmes-send')

def transfer(server,header,f=None):
    cmd,u=endpoint(server)
    with subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                user=u.pw_uid,group=u.pw_gid,extra_groups=[],cwd='/',env={**ENV,'HOME':u.pw_dir}) as p:
        try:
            p.stdin.write(json.dumps(header,separators=(',',':')).encode()+b'\n')
            if f is not None:
                left=header['bytes']
                while left:
                    data=f.read(min(left,1048576))
                    if not data: break
                    p.stdin.write(data)
                    left-=len(data)
        except BrokenPipeError: pass
        finally:
            try: p.stdin.close()
            except BrokenPipeError: pass
        raw=p.stdout.read(8192)
    check(not p.returncode and raw,'CHANNEL_UNCONFIRMED')
    r=json.loads(raw)
    code=r.get('status','')
    if code not in ('VERIFIED','READY'):
        raise Refuse(code if re.fullmatch('[A-Z0-9_]{1,48}',code) else 'NOT_VERIFIED')
    return r

def execute(cfg,req):
    server=req['server']
    check(server in ('shanghai','siliconvalley') and server==cfg['server'],'WRONG_SERVER')
    basic={'op','server','proof'}
    if req['op']=='drive_status':
        check(req.keys()<=basic,'BAD_STATUS_REQUEST')
        r=transfer(server,dict(v=1,op='status'))
        q=r['quota_bytes']
        check(r['status']=='READY' and all(type(v) is int and v>=0 for v in q.values())
              and q['total']-q['free']==q['account_used'],'QUOTA_UNKNOWN')
        return dict(status='READY',quota_bytes={k:q[k] for k in ('total','free','account_used','used','other','trashed') if k in q})
    check(req['op']=='drive_upload' and req.keys()<=basic|COORD|{'path'},'BAD_UPLOAD_REQUEST')
    parts=source(req['path'],Path(cfg['root']),req)
    with open_source(parts) as f:
        st=os.fstat(f.fileno())
        d=hashlib.file_digest(f,'sha256').hexdigest()
        f.seek(0)
        check_context(cfg,req)
        check(identity(os.fstat(f.fileno()))==identity(st),'SOURCE_CHANGED')
        r=transfer(server,dict(v=1,bytes=st.st_size,name=parts[-1],sha256=d),f)
        with open_source(parts) as current:
            check(identity(os.fstat(current.fileno()))==identity(st),'SOURCE_CHANGED')
        folder='Shanghai' if server=='shanghai' else 'SiliconValley'
        remote='Holmes-Research/'+folder+'/'+d[:16]+'-'+parts[-1]
        check(r.get('status')=='VERIFIED' and r.get('path')==remote and r.get('relay_clean') is True
            and r.get('sha256')==r.get('readback_sha256')==d and r.get('bytes')==r.get('readback_bytes')==st.st_size,'NOT_VERIFIED')
        return {k:r[k] for k in ('status','path','bytes','readback_bytes','sha256','readback_sha256','relay_clean')}

def main():
    out={'protocol':'holmes-drive-v1','version':'2.9.1'}
    try:
        check(os.geteuid()==0,'ROOT_REQUIRED')
        check(sys.argv[1:] in (['--json'],['--base64']),'BAD_MODE')
        raw=sys.stdin.buffer.read(16385)
        check(len(raw)<=16384,'REQUEST_TOO_LONG')
        req=json.loads(base64.b64decode(raw.strip(),validate=True) if sys.argv[1]=='--base64' else raw)
        if 'proof' in req:
            check(re.fullmatch(r'[a-zA-Z0-9_-]{1,1200}\.[a-f0-9]{64}',req['proof']),'BAD_PROOF')
            out['proof']=req['proof']
        cfg=json.loads(CONF.read_text())
        out['server']=cfg['server']
        check(req.get('op') in ('drive_status','drive_upload'),'BAD_OPERATION')
        out['operation']=req['op']
        out.update(execute(cfg,req))
    except Refuse as exc: out['status']=str(exc)
    except FileNotFoundError: out['status']='FILE_OR_CONFIG_MISSING'
    except OSError: out['status']='UNSAFE_OR_IO'
    except Exception: out['status']='UNCONFIRMED'
    print(json.dumps(out,separators=(',',':')))
    return 0 if out['status'] in ('VERIFIED','READY') else 1

if __name__=='__main__': sys.exit(main())
