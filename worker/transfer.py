"""科研服务器 v9 文件传输器。由现有 TAT 临时启动，无需驻留进程。

阅读顺序为 main → run → Upload → pull / serve。两台机器绝不共用当前任务。
普通上传让服务器主动获取已授权的聊天附件，临时 HTTPS 模式也能收发文件。
无专用主机名时，下载按段加密回传。TAT 中不放文件明文、解密私钥或附件原始链接。
"""
import base64
import errno
import fcntl
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import ssl
import stat
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

ROOT = Path('/home/ubuntu/research-lab')
HOST_ROOT = Path('/')            # 只有明确的绝对路径才从系统根目录开始。
BLOCK = 4 * 1024 * 1024         # 每完成 4 MiB 才持久化一次进度，最后一块可以更短。
MAX_SIZE = 64 * 1024**3
IDLE = 300
TTL = 86400
PORT = 8443
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
DIR = READ | os.O_DIRECTORY
NAME = re.compile(r'[0-9a-f]{64}')
NONCE = re.compile(r'[0-9a-f]{32}')
READ_OPS = ('inspect','relay-open','relay-check','relay-read','direct')
WRITE_OPS = ('pull','inline','direct')
# 每条命令都是独立的短进程。只有普通账号访问指定数据文件受阻时，才有这条私有通道。
PORTAL = None
TLS_CONTEXT = None


class NeedFileAccess(Exception):
    """仅在第一次访问数据路径时发出。不得把网络、解密、状态目录的故障当作权限不足。"""


class Refused(Exception):
    """只向调用方传递固定错误码，不回显链接、凭据或文件内容。"""


class Deadline(BaseException):
    """即使正在等待 TLS 握手或读取数据也能中断，不能被普通的网络异常吞掉。"""


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checked_path(path):
    """独立验证已规范化的文件路径，不假设客户端已经正确检查。

    只去掉绝对路径的第一个斜杠，其他空层级、.、.. 都直接拒绝。
    普通目录无需注册。系统伪文件、认证材料和传输内部文件仍不属于数据文件。
    """
    require(isinstance(path, str) and 0 < len(path.encode()) <= 1024
            and not path.startswith(('~','/home/ubuntu/research-lab/'))
            and not re.match(r'^/(?:proc|sys)(?:/|$)|^/dev/(?!shm/)', path)
            and not re.match(r'^/etc/(?:shadow|gshadow|passwd|group|environment)(?:-|$)|^/etc/(?:research-transfer|ssl/private|sudoers(?:\.d)?)(?:/|$)', path), 'PATH')
    parts = path.removeprefix('/').split('/')
    for name in parts:
        low = name.lower()
        require(0 < len(name.encode()) <= 255 and name not in ('.','..') and name == name.strip()
                and not re.search(r'[\x00-\x1f\x7f\\:]', name)
                and low not in ('.transfer-v6','.ssh','.gnupg','.aws','.kube','.git','.netrc','.npmrc',
                                '.pypirc','.docker','.bash_history','.zsh_history','.git-credentials',
                                'id_rsa','id_ed25519','id_ecdsa','id_dsa','authorized_keys','keys')
                and not low.startswith('.env.') and not re.fullmatch('ssh_host_.*_key',low)
                and not re.search(r'(^|[._-])(secrets?|credentials?|passwords?|tokens?|api[_-]?keys?)([._-]|$)',low)
                and not low.endswith(('.key','.pem','.p12','.pfx','.env','.kdbx')), 'PATH')
    return parts


def directory(parts, create=False, *, base=None):
    """从已打开的目录逐级定位，禁止跟随符号链接。返回目录描述符，调用者负责关闭。"""
    fd = os.open(ROOT if base is None else base, DIR)
    try:
        for part in parts:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def data_folder(p, parts, create=False):
    """只改变文件所在位置。任务标记、断点和临时密钥仍固定保存在原来的私有目录。"""
    base = HOST_ROOT if p['path'].startswith('/') else ROOT
    return directory(parts[:-1], create, base=base)


def read_source(folder, name):
    """读共享文件时尊重 Linux 读取权限，不要求文件必须由 ubuntu 创建。

    打开前先排除目录、设备和管道。打开后再核对同一 inode，防止检查后被替换。
    内部密钥和传输进度用下方更严格的 file_fd，不放宽其归属检查。
    """
    before = os.stat(name, dir_fd=folder, follow_symlinks=False)
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, 'UNSAFE_FILE')
    fd = os.open(name, READ, dir_fd=folder)
    after = os.fstat(fd)
    if not (os.path.samestat(before, after) and stat.S_ISREG(after.st_mode) and after.st_nlink == 1):
        os.close(fd)
        raise Refused('UNSAFE_FILE')
    return fd


def transfer_source(p, parts):
    """租约验证之后才读文件。文件不存在、链接、非法路径均不能触发管理员重试。"""
    if PORTAL is not None:
        return request_file()
    try:
        return read_source(data_folder(p,parts),parts[-1])
    except PermissionError:
        raise NeedFileAccess()


def upload_folder(p, parts):
    """在解密一次性凭证或接收正文之前决定权限，避免把同一份上传执行两遍。"""
    if PORTAL is not None:
        return None
    try:
        folder = data_folder(p,parts,True)
    except PermissionError:
        raise NeedFileAccess()
    if not os.access('.',os.W_OK | os.X_OK,dir_fd=folder,effective_ids=True):
        require(not os.fstatvfs(folder).f_flag & os.ST_RDONLY,'READ_ONLY')
        raise NeedFileAccess()
    return folder


def file_fd(folder, name, flags=READ):
    """仅接收本账号拥有的普通单链接文件，拒绝设备、管道及硬链接。"""
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=folder)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.geteuid():
        os.close(fd)
        raise Refused('UNSAFE_FILE')
    return fd


def write_all(fd, buf):
    """一次系统调用可能只写出部分字节，循环到这一块写完。"""
    rest = memoryview(buf)
    while rest:
        n = os.write(fd, rest)
        require(n > 0, 'WRITE_FAILED')
        rest = rest[n:]


def fingerprint(fd):
    """只占一块内存，计算实际文件的完整哈希。pread 不改变各请求的读写位置。"""
    h = hashlib.sha256()
    pos = 0
    while data := os.pread(fd, BLOCK, pos):
        h.update(data)
        pos += len(data)
    return pos, h.hexdigest()


def clock_limit(size):
    # 按约 256 KiB/s 的保守速度加 10 分钟余量，至少 15 分钟，最多 6 小时。
    return min(21600, max(900, 600 + (size + 262143) // 262144))


class Clock:
    """只认有效进度。状态查询、重复分块、错误口令都不能延期。"""
    def __init__(self, seconds):
        self.end = time.monotonic() + seconds
        signal.signal(signal.SIGALRM, self.expire)
        self.progress()

    def expire(self, *_):
        raise Deadline('HARD_TIMEOUT' if time.monotonic() >= self.end else 'IDLE_TIMEOUT')

    def progress(self):
        remaining = self.end - time.monotonic()
        if remaining <= 0:
            raise Deadline('HARD_TIMEOUT')
        signal.setitimer(signal.ITIMER_REAL, min(IDLE, remaining))


def transfer_key(p):
    # 相同内容、目标和路径才可接续。新授权的随机数不影响旧进度。
    return digest(json.dumps([p['server'],p['direction'],p['path'],p['size'],p['sha']],
                             ensure_ascii=False, separators=(',', ':')).encode())


def publish_copy(source, dest, name, spec):
    """数据盘和断点目录不在同一文件系统时，在目标盘准备完整副本。

    逐块复制，校验前不出现正式文件名。优先使用没有名字的临时文件；
    文件系统不支持时改用随机独占的临时名，最后仍由 link 保证绝不覆盖。
    """
    tmp = None
    try:
        fd = os.open('.', os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=dest)
    except OSError as exc:
        if exc.errno not in (errno.EOPNOTSUPP,errno.EISDIR,errno.EINVAL,errno.ENOSYS):
            raise
        tmp = '.rs-copy-' + os.urandom(16).hex()
        fd = os.open(tmp, os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW, 0o600, dir_fd=dest)
    try:
        pos = 0
        while pos < spec['size']:
            buf = os.pread(source, min(BLOCK,spec['size']-pos), pos)
            require(buf, 'SOURCE_CHANGED')
            write_all(fd,buf)
            pos += len(buf)
        os.fsync(fd)
        require(fingerprint(fd)==(spec['size'],spec['sha']), 'FULL_HASH')
        if tmp is None:
            # 编号只来自本进程刚打开的临时文件，与客户端提交的路径无关。
            os.link('/proc/self/fd/'+str(fd),name,dst_dir_fd=dest,follow_symlinks=True)
        else:
            require(os.path.samestat(os.fstat(fd),os.stat(tmp,dir_fd=dest,follow_symlinks=False)), 'UNSAFE_FILE')
            os.link(tmp,name,src_dir_fd=dest,dst_dir_fd=dest,follow_symlinks=False)
    finally:
        try:
            if tmp is not None and os.path.samestat(os.fstat(fd),os.stat(tmp,dir_fd=dest,follow_symlinks=False)):
                os.unlink(tmp,dir_fd=dest)
        finally:
            os.close(fd)


def vacant(folder, name):
    """提前报告同名冲突。最后写入时还要靠 link 的原子性抵御并发重名。"""
    try:
        os.stat(name,dir_fd=folder,follow_symlinks=False)
    except FileNotFoundError:
        return
    raise Refused('TARGET_EXISTS')


def serve_file(channel, p, uid):
    """仅响应一次。另一端不能传递路径、账号、命令或第二个文件名。

    下载只给只读描述符。上传只收已校验的临时文件描述符，独立复算整件摘要，
    发布新副本，避免把普通账号仍能修改的临时文件直接当成管理员文件。
    """
    fds = []
    try:
        action, fds, flags, _ = socket.recv_fds(channel,1,1)
        if not action:  # 例如客户端已关闭下载，子进程无需读源文件。
            return
        parts = checked_path(p['path'])
        require(not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC),'SPEC')
        if action == b'R' and not fds:
            require(p['direction']=='down' and p['op'] in READ_OPS,'DIRECTION')
            fd = read_source(data_folder(p,parts),parts[-1])
            socket.send_fds(channel,[b'OK'],[fd])
            return
        require(action==b'W' and len(fds)==1 and p['direction']=='up'
                and p['op'] in WRITE_OPS,'DIRECTION')
        st = os.fstat(fds[0])
        require(stat.S_ISREG(st.st_mode) and st.st_uid==uid and st.st_nlink==1
                and st.st_size==p['size'],'UNSAFE_FILE')
        dest = data_folder(p,parts,True)
        vacant(dest,parts[-1])
        publish_copy(fds[0],dest,parts[-1],p)
        os.fsync(dest)
        channel.send(b'OK')
        return
    except Refused as exc:
        error = str(exc)
    except OSError as exc:
        error = {errno.EEXIST:'TARGET_EXISTS',errno.ENOENT:'FILE_NOT_FOUND',errno.EROFS:'READ_ONLY',
                 errno.ENOSPC:'NO_SPACE',errno.ELOOP:'UNSAFE_FILE',errno.ENOTDIR:'UNSAFE_DIRECTORY',
                 errno.EACCES:'PERMISSION_DENIED'}.get(exc.errno,'STORAGE')
    finally:
        for fd in fds:
            os.close(fd)
    channel.send(error.encode('ascii'))


def request_file(source=None):
    """匿名本机套接字仅在父子进程之间生效，不绑定地址或网络端口。"""
    require(PORTAL is not None,'NO_ACCESS')
    if source is None:
        PORTAL.send(b'R')
    else:
        socket.send_fds(PORTAL,[b'W'],[source])
    reply, fds, flags, _ = socket.recv_fds(PORTAL,64,1)
    if reply!=b'OK':
        raise Refused(reply.decode('ascii') if re.fullmatch(b'[A-Z_]{2,45}',reply) else 'STORAGE')
    require(not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
            and len(fds)==int(source is None),'STORAGE')
    return fds[0] if fds else None


def single_file_session(p):
    """父进程只守住一个已校验的目标。子进程永久降权后才允许接触任务状态、网络和正文。"""
    global PORTAL, TLS_CONTEXT
    require((p['direction']=='down' and p['op'] in READ_OPS)
            or (p['direction']=='up' and p['op'] in WRITE_OPS),'OP')
    account = pwd.getpwnam('ubuntu')
    uid, gid = account.pw_uid, account.pw_gid
    require(uid>0 and gid>0,'ACCOUNT')
    left, right = socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
    child = os.fork()
    if child:
        right.close()
        try:
            with left:
                serve_file(left,p,uid)
        except OSError:
            pass  # 收端已关闭时只转交子进程的退出码，不打印第二份回执。
        _, status = os.waitpid(child,0)
        return 0 if status==0 else 1
    left.close()
    # 仅兼容原有可选直连模式，systemd 的只读证书副本在降权后不可再次打开。
    if p['op']=='direct':
        TLS_CONTEXT = tls_context()
    os.initgroups('ubuntu',gid)
    os.setresgid(gid,gid,gid)
    os.setresuid(uid,uid,uid)
    require(os.getresuid()==(uid,uid,uid) and os.getresgid()==(gid,gid,gid),'ACCOUNT')
    PORTAL = right
    return None


class Upload:
    """data 存实际字节，log 每项固定 32 字节，按序记录已落盘分块的 SHA-256。"""
    def __init__(self, spec, work, dest, filename):
        self.spec, self.work, self.dest, self.name = spec, work, dest, filename
        self.size, self.offset, self.done = spec['size'], 0, False
        if dest is None:
            require(PORTAL is not None,'NO_ACCESS')
        else:
            vacant(dest,filename)
        self.data = file_fd(work, 'data', os.O_RDWR | os.O_CREAT)
        self.log = file_fd(work, 'log', os.O_RDWR | os.O_CREAT)
        self.restore()

    def restore(self):
        """重新计算每个已确认分块的哈希。断电、少写、篡改时只保留连续正确的前缀。"""
        valid = 0
        while self.offset < self.size:
            expected = os.pread(self.log, 32, valid)
            if len(expected) != 32:
                break
            n = min(BLOCK, self.size - self.offset)
            data = os.pread(self.data, n, self.offset)
            if len(data) != n or hashlib.sha256(data).digest() != expected:
                break
            self.offset += n
            valid += 32
        for fd, pos in [(self.data,self.offset),(self.log,valid)]:
            os.ftruncate(fd,pos)
            os.lseek(fd,pos,os.SEEK_SET)
        require(self.size - self.offset + 32*1024**2 < os.fstatvfs(self.data).f_bavail * os.fstatvfs(self.data).f_frsize,
                'NO_SPACE')
        if self.offset == self.size:
            self.finish()

    def put(self, offset, block, sha):
        """顺序写入。先同步数据，再同步校验记录，最后才向客户端确认。"""
        require(not self.done and offset == self.offset, 'OFFSET')
        require(len(block) == min(BLOCK, self.size-offset), 'LENGTH')
        actual = hashlib.sha256(block)
        require(hmac.compare_digest(sha, actual.hexdigest()), 'BLOCK_HASH')
        write_all(self.data, block)
        os.fsync(self.data)
        write_all(self.log, actual.digest())
        os.fsync(self.log)
        self.offset += len(block)
        if self.offset == self.size:
            self.finish()

    def finish(self):
        """再读磁盘核验整件。原子创建目标，绝不覆盖已存在的同名文件。"""
        if fingerprint(self.data) != (self.size, self.spec['sha']):
            # 来源内容与声明不同，清除错误前缀，让下一次正确的来源能够从零重传。
            os.ftruncate(self.log, 0)
            os.ftruncate(self.data, 0)
            self.offset = 0
            raise Refused('FULL_HASH')
        old = os.fstat(self.data)
        require(old.st_nlink == 1 and os.path.samestat(old, os.stat('data', dir_fd=self.work, follow_symlinks=False)),
                'UNSAFE_FILE')
        if self.dest is None:
            request_file(self.data)
        else:
            try:
                try:
                    os.link('data', self.name, src_dir_fd=self.work, dst_dir_fd=self.dest, follow_symlinks=False)
                except OSError as exc:
                    if exc.errno!=errno.EXDEV:
                        raise
                    publish_copy(self.data,self.dest,self.name,self.spec)
            except FileExistsError:
                raise Refused('TARGET_EXISTS')
            os.fsync(self.dest)
        os.unlink('data', dir_fd=self.work)
        os.unlink('log', dir_fd=self.work)
        self.done = True


def open_source(parts, p):
    """下载前对照已知原件，防止续传时把两个不同版本拼在一起。"""
    source = transfer_source(p,parts)
    st = os.fstat(source)
    require(st.st_size == p['size'] and fingerprint(source) == (p['size'],p['sha']), 'SOURCE_CHANGED')
    return source, (st.st_size,st.st_mtime_ns,st.st_ctime_ns)


def prepare(work, p):
    """为单次拉取生成短期密钥。只把公钥交给插件，私钥从不进入命令或回显。"""
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.hazmat.primitives import serialization as ser
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    fd = file_fd(work,'once-'+p['nonce'],os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    with os.fdopen(fd,'wb') as f:
        f.write(key.private_bytes(ser.Encoding.DER,ser.PrivateFormat.PKCS8,ser.NoEncryption()))
    pub = key.public_key().public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo)
    return base64.b64encode(pub).decode()


def unwrap(work, p):
    """一次性私钥解开 AES 密钥。密文绑定文件和授权批次，即使重放也不可再次读取。"""
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    name = 'once-'+p['nonce']
    with os.fdopen(file_fd(work,name),'rb') as f:
        os.unlink(name, dir_fd=work)
        require(0 <= time.time()-os.fstat(f.fileno()).st_mtime < 600,'KEY_EXPIRED')
        key = serialization.load_der_private_key(f.read(), password=None)
    wrapped, iv, data = [base64.b64decode(s,validate=True) for s in p['envelope']]
    secret = key.decrypt(wrapped,padding.OAEP(mgf=padding.MGF1(hashes.SHA256()),algorithm=hashes.SHA256(),label=None))
    # 给 AI 直接发送的字节单独绑定用途，不能拿一件文本附件去冒充下载地址。
    inline = p['op']=='inline'
    aad = transfer_key(p) + p['nonce'] + (':inline' if inline else '')
    body = AESGCM(secret).decrypt(iv,data,aad.encode())
    return body if inline else body.decode()


def source_url(url):
    """只允许宿主提供的 HTTPS 文件域名，不访问重定向和用户提供的任意站点。"""
    u = urlsplit(url)
    require(u.scheme == 'https' and not u.username and not u.password and u.port in (None,443)
            and not u.fragment and u.hostname and re.fullmatch(
            r'(?:[a-z0-9-]+\.oaiusercontent\.com|oaisd(?:mnt|sor)pr[a-z0-9]+\.blob\.core\.windows\.net|oaisdmntpr[a-z0-9-]+aws\.s3\.[a-z0-9-]+\.amazonaws\.com)',u.hostname),
            'SOURCE_HOST')
    return u


def pull(url, upload, clock):
    """从已确认的字节继续下载。206 必须匹配偏移，拒绝把整文件误追加到断点后。"""
    u = source_url(url)
    pos, size = upload.offset, upload.size
    conn = http.client.HTTPSConnection(u.hostname,timeout=IDLE)
    try:
        headers = {'Accept-Encoding':'identity'}
        if pos:
            headers['Range'] = 'bytes=%d-' % pos
            # 对 Azure 文件源也提供对应的偏移头，二者必须指向同一段。
            if u.hostname.endswith('.blob.core.windows.net'):
                headers['x-ms-range'] = headers['Range']
        conn.request('GET',(u.path or '/')+('?' + u.query if u.query else ''),headers=headers)
        res = conn.getresponse()
        if pos:
            require(res.status == 206 and res.getheader('Content-Range') == f'bytes {pos}-{size-1}/{size}', 'RANGE_UNAVAILABLE')
        else:
            require(res.status == 200, 'SOURCE_HTTP')
        require(res.getheader('Content-Encoding','identity')=='identity'
                and res.getheader('Content-Length') in (None,str(size-pos)), 'SOURCE_LENGTH')
        while upload.offset < size:
            n = min(BLOCK,size-upload.offset)
            block = res.read(n)
            require(len(block)==n, 'SOURCE_INTERRUPTED')
            if upload.offset + n == size:
                require(not res.read(1), 'SOURCE_LENGTH')
            upload.put(upload.offset,block,digest(block))
            clock.progress()
    finally:
        conn.close()

def tls_context():
    certdir = Path(os.environ['CREDENTIALS_DIRECTORY'])
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(certdir/'cert', certdir/'key')
    return context


def serve(p, clock, upload=None, source=None):
    """单次临时服务，文件、方向、大小和授权都是启动时固定的，不提供目录或任意路径。"""
    context = TLS_CONTEXT or tls_context()
    done = False
    last = 0
    failure = None
    size = p['size']

    class Handler(BaseHTTPRequestHandler):
        # 不记请求头、地址或文件正文，阻止授权信息进入服务日志。
        def log_message(self,*args):
            pass

        def info(self, status=200):
            payload = json.dumps({'nonce':p['nonce'],'size':size,'offset':upload.offset if upload else last,
                                  'complete':bool(upload and upload.done)}).encode()
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def handle_file(self):
            nonlocal done,last,failure
            authorization = self.headers.get('Authorization','')
            # TAT 只见口令的摘要。错误请求无法查看文件元数据或延长计时。
            if not hmac.compare_digest(digest(authorization.encode()), p['verifier']):
                return self.send_error(401)
            route = self.command, self.path
            if route == ('GET','/meta'):
                return self.info()
            if route == ('POST','/close'):
                done, failure = True, 'CANCELLED'
                return self.info()
            pos = self.headers.get('X-Offset','')
            if not re.fullmatch('[0-9]{1,12}',pos) or int(pos)>=size:
                return self.send_error(416)
            start = int(pos)
            if route == ('PUT','/block') and upload:
                n = min(BLOCK, size-start)
                if self.headers.get('Content-Length') != str(n) or 'Transfer-Encoding' in self.headers:
                    return self.send_error(413)
                block = self.rfile.read(n)
                if len(block) != n:
                    return
                if start != upload.offset:
                    return self.info(409)
                checksum = self.headers.get('X-Block-SHA256','')
                if checksum != digest(block):
                    return self.send_error(422)
                try:
                    upload.put(start,block,checksum)
                except (Refused,OSError) as exc:
                    done, failure = True, str(exc) if isinstance(exc,Refused) else 'STORAGE'
                    return self.send_error(409)
                done = upload.done
                clock.progress()
                return self.info()
            if not source or route not in [('GET','/block'),('GET','/stream')]:
                return self.send_error(403)
            fd, signature = source
            end = self.headers.get('X-End','')
            if not re.fullmatch('[0-9]{1,12}',end) or not start < int(end) <= size:
                return self.send_error(416)
            end = int(end)
            if self.path=='/block' and end-start>BLOCK:
                return self.send_error(413)
            pos = start
            while pos < end:
                chunk = os.pread(fd,min(BLOCK,end-pos),pos)
                st = os.fstat(fd)
                if not chunk or (st.st_size,st.st_mtime_ns,st.st_ctime_ns)!=signature:
                    done, failure = True, 'SOURCE_CHANGED'
                    if pos==start:
                        self.send_error(409)
                    return
                if pos==start:
                    self.send_response(200)
                    self.send_header('Content-Length',str(end-start))
                    self.send_header('Content-Type','application/octet-stream')
                    self.send_header('X-Nonce',p['nonce'])
                    self.send_header('X-Offset',str(start))
                    if self.path=='/block':
                        self.send_header('X-Block-SHA256',digest(chunk))
                    self.end_headers()
                self.wfile.write(chunk)
                pos += len(chunk)
                if pos > last:
                    last = pos
                    clock.progress()
            # 结束只说明服务器已经发送，客户端仍必须独立计算哈希。
            if end == size:
                done = True

        do_GET = do_PUT = do_POST = handle_file

    class Server(HTTPServer):
        def get_request(self):
            req, addr = super().get_request()
            try:
                req.settimeout(20)
                return context.wrap_socket(req,server_side=True), addr
            except BaseException:
                req.close()
                raise
        def handle_error(self, *_):
            # 中途断开的连接不污染下次请求，也不重置计时器。
            if not isinstance(sys.exc_info()[1],OSError):
                raise Refused('REQUEST')

    # 生产环境由管理员显式允许。测试只在隔离回环地址创建监听。
    with Server((BIND,PORT),Handler) as server:
        while not done:
            server.handle_request()
    if failure:
        raise Refused(failure)
    return upload.offset if upload else last


BIND = '0.0.0.0'


def lock_dir(folder):
    """同一传输只容许一个写入者。目录文件锁由内核在进程退出时释放。"""
    try:
        fcntl.flock(folder,fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Refused('BUSY')


def clean(folder, name, nonce=None):
    """只清理本插件创建的普通文件。旧的定时器不能删掉新授权正在续传的文件。"""
    if not NAME.fullmatch(name):
        return
    try:
        work = os.open(name, DIR, dir_fd=folder)
    except OSError:
        return
    try:
        try:
            lock_dir(work)
        except Refused:
            return
        entries = os.listdir(work)
        if nonce and 'lease-'+nonce not in entries:
            return
        if not nonce and time.time()-os.fstat(work).st_mtime<TTL:
            return
        for item in entries:
            if item in ('data','log') or re.fullmatch(r'(?:lease|once)-[0-9a-f]{32}',item):
                os.unlink(item,dir_fd=work)
        if not os.listdir(work):
            os.rmdir(name,dir_fd=folder)
    finally:
        os.close(work)


def source_version(fd):
    """在读取前后都核对同一个文件描述符，发现替换、截断或原地改写就停止。"""
    st = os.fstat(fd)
    return digest(repr((st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)).encode())


def encrypt_part(p, data):
    """每段都生成新密钥。只交换公钥，解密所需的另一半私钥只在本次插件请求内存中。

    HKDF 派生 AES 密钥，GCM 附加数据绑定服务器、文件、批次、区间。
    即使两台机器上有一模一样的文件，密文也不能交换使用。
    """
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    peer = ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(), base64.b64decode(p['public_key'], validate=True))
    key = ec.generate_private_key(ec.SECP256R1())
    pub = key.public_key().public_bytes(serialization.Encoding.X962,
                                        serialization.PublicFormat.UncompressedPoint)
    context = (transfer_key(p) + p['nonce'] + ':' + str(p['offset']) + ':' + str(len(data))).encode()
    secret = HKDF(algorithm=hashes.SHA256(), length=32, salt=context,
                  info=b'research-server/relay/v7').derive(key.exchange(ec.ECDH(), peer))
    iv = os.urandom(12)
    sealed = AESGCM(secret).encrypt(iv, data, context)
    return {'status':'PART', 'packet':base64.b64encode(pub + iv + sealed).decode('ascii')}


def relay(p, parts, state):
    """每个下载会话只创建一个空标记，用于主动关闭。源文件和解密密钥都不复制到磁盘。

    标记按随机批次隔离，新的下载或旧定时器不能关闭同一文件的其他会话。
    临时目录沿用 v6 的 0700 私有目录和超时清理机制。
    """
    require(p['direction'] == 'down', 'DIRECTION')
    task = digest(('relay7:' + p['server'] + ':' + p['nonce']).encode())
    mark = 'lease-' + p['nonce']
    op = p['op']
    if op in ('relay-close', 'relay-expire'):
        clean(state, task, p['nonce'])
        require(task not in os.listdir(state), 'BUSY')
        return {'status':'CLOSED'}
    require(op in ('relay-open','relay-check','relay-read'), 'OP')
    require(time.time() < p['expires'] <= time.time()+7300, 'EXPIRED')
    if op != 'relay-open':
        try:
            work = directory(['.transfer-v6',task])
            fcntl.flock(work, fcntl.LOCK_SH)
            os.close(file_fd(work,mark))
        except FileNotFoundError:
            return {'status':'CLOSED'}
    try:
        fd = transfer_source(p,parts)
    except FileNotFoundError:
        raise Refused('FILE_NOT_FOUND')
    stamp = source_version(fd)
    size = os.fstat(fd).st_size
    require(0 < size <= MAX_SIZE, 'SIZE')
    if op == 'relay-open':
        # 开始时只计算一次整件哈希。后续用文件版本检测变化，客户端落盘后再核对全件。
        if p['pinned']:
            require(p['size'] == size, 'SOURCE_CHANGED')
        count, sha = fingerprint(fd)
        require(count == size and stamp == source_version(fd), 'SOURCE_CHANGED')
        require(not p['pinned'] or sha == p['sha'], 'SOURCE_CHANGED')
        for old in os.listdir(state):
            clean(state,old)
        work = directory(['.transfer-v6',task],True)
        lock_dir(work)
        os.close(file_fd(work,mark,os.O_WRONLY|os.O_CREAT|os.O_EXCL))
        return {'status':'READY','server':p['server'],'path':p['path'],'size_bytes':size,
                'sha256':sha,'stamp':stamp,'expires':p['expires']}
    require(stamp == p['stamp'] and p['size'] == size, 'SOURCE_CHANGED')
    if op == 'relay-check':
        return {'status':'READY'}
    start, length = p['offset'], p['length']
    require(0 <= start < size and 0 < length <= min(16384, size-start), 'OFFSET')
    part = os.pread(fd, length, start)
    require(len(part) == length and source_version(fd) == stamp, 'SOURCE_CHANGED')
    return encrypt_part(p, part)


def validated_parts(p):
    require(p['server'] in ('shanghai','siliconvalley') and p['direction'] in ('up','down')
            and 0 < p['size'] <= MAX_SIZE and NAME.fullmatch(p['sha']) and NONCE.fullmatch(p['nonce']), 'SPEC')
    return checked_path(p['path'])


def run(p):
    """执行一次有限任务。输出结构化回执，不把异常堆栈或签名地址带出主机。"""
    os.umask(0o077)
    require(os.geteuid()!=0,'ROOT_DENIED')
    parts = validated_parts(p)
    task = transfer_key(p)
    mode = p['op']
    if mode=='inspect':
        require(p['direction']=='down','DIRECTION')
        fd = transfer_source(p,parts)
        require(0 < os.fstat(fd).st_size <= MAX_SIZE,'SIZE')
        size, sha = fingerprint(fd)
        return {'status':'SOURCE','size_bytes':size,'sha256':sha}
    state = directory(['.transfer-v6'],True)
    require(os.fstat(state).st_uid==os.geteuid() and not os.fstat(state).st_mode & 0o077, 'UNSAFE_STATE')
    if mode.startswith('relay-'):
        return relay(p, parts, state)
    if mode=='clean':
        clean(state,task,p['nonce'])
        return {'status':'CLEANED'}
    if mode=='progress':
        try:
            work = directory(['.transfer-v6',task])
            n = os.stat('log',dir_fd=work,follow_symlinks=False).st_size // 32
        except FileNotFoundError:
            n = 0
        return {'status':'CHECKPOINT','offset':min(n*BLOCK,p['size'])}
    # 即便宿主机重启丢失临时计时器，下一次使用也会清理超期的旧目录。
    for previous in os.listdir(state):
        clean(state,previous)
    try:
        # 过期或重放的拉取请求不能重新创建旧目录，也不能消耗新一轮的授权。
        work = directory(['.transfer-v6',task],mode not in ('pull','inline'))
    except FileNotFoundError:
        raise Refused('KEY_EXPIRED')
    lock_dir(work)
    if mode in ('pull','inline'):
        require({'lease-'+p['nonce'],'once-'+p['nonce']} <= set(os.listdir(work)),'KEY_EXPIRED')
    else:
        for f in os.listdir(work):
            if re.fullmatch(r'(?:lease|once)-[0-9a-f]{32}',f):
                os.unlink(f,dir_fd=work)
        os.close(file_fd(work,'lease-'+p['nonce'],os.O_WRONLY|os.O_CREAT|os.O_EXCL))
    if mode=='prepare':
        require(p['direction']=='up','DIRECTION')
        return {'status':'READY','key':prepare(work,p),'binding':task+p['nonce']}
    require(mode in ('pull','direct','inline'),'OP')
    clock = Clock(clock_limit(p['size']))
    if p['direction']=='up':
        dest = upload_folder(p,parts)
        source = unwrap(work,p) if mode in ('pull','inline') else None
        upload = Upload(p,work,dest,parts[-1])
        start = upload.offset
        if not upload.done:
            if mode=='inline':
                require(len(source)==p['size']<=16384 and not start, 'LENGTH')
                upload.put(0,source,p['sha'])
            elif mode=='pull':
                pull(source,upload,clock)
            else:
                serve(p,clock,upload=upload)
        require(upload.done,'INTERRUPTED')
        result = {'status':'VERIFIED','resumed_from':start,'bytes':upload.offset,'sha256':p['sha']}
    else:
        require(mode=='direct','DIRECTION')
        source = open_source(parts,p)
        serve(p,clock,source=source)
        result = {'status':'SENT','size_bytes':p['size'],'sha256':p['sha'],'client_verified':False}
    signal.setitimer(signal.ITIMER_REAL,0)
    os.unlink('lease-'+p['nonce'],dir_fd=work)
    os.rmdir(task,dir_fd=state)
    return result


def main(p):
    try:
        if os.geteuid()==0:
            os.umask(0o077)
            validated_parts(p)
            code = single_file_session(p)
            if code is not None:
                return code
        r = run(p)
        if r['status'] in ('VERIFIED','SENT','SOURCE','PART') or (
                r['status']=='READY' and p['op'] in ('relay-open','relay-check')):
            r['file_user'] = 'root' if PORTAL is not None else 'ubuntu'
    except NeedFileAccess:
        # 只返回专用退出码，不输出半条 JSON。外层仅可按原参数再启动一次。
        return 77 if PORTAL is None else 1
    except (Refused,Deadline) as exc:
        r = {'status':'FAILED','reason':str(exc)}
    except PermissionError:
        r = {'status':'FAILED','reason':'PERMISSION_DENIED'}
    except NotADirectoryError:
        r = {'status':'FAILED','reason':'UNSAFE_DIRECTORY'}
    except (TimeoutError,ConnectionError,http.client.HTTPException):
        r = {'status':'FAILED','reason':'CONNECTION_INTERRUPTED'}
    except OSError as exc:
        reasons={errno.EXDEV:'CROSS_DEVICE',errno.EROFS:'READ_ONLY',errno.ENOSPC:'NO_SPACE',
                 errno.ELOOP:'UNSAFE_FILE',errno.ENOENT:'FILE_NOT_FOUND'}
        r = {'status':'FAILED','reason':reasons.get(exc.errno,'CHECK_PATH_CERT_OR_STORAGE')}
    except Exception:
        r = {'status':'FAILED','reason':'CHECK_PATH_CERT_OR_STORAGE'}
    print(json.dumps(dict(r,nonce=p['nonce']),separators=(',',':')),flush=True)
    return int(r['status']=='FAILED')


def unpack_spec(raw):
    """与 commandFor 中的结构化参数一一对应。分隔符不会出现在标准 Base64 中。"""
    info, sep, payload = raw.partition('.')
    p = json.loads(base64.b64decode(info,validate=True))
    if sep:
        require(p['op']=='inline' and len(p['envelope'])==2,'SPEC')
        p['envelope'].append(payload)
    return p


if __name__=='__main__':
    sys.exit(main(unpack_spec(sys.argv[1])))
