"""给 Node 端的集成测试运行真正的接收程序。只替换测试目录、回环地址和证书来源。
第一个参数为临时目录，第二个是回环端口，第三个是本次测试的聊天附件服务器端口。
不读实际用户文件，不依赖 systemd，不允许与公网建立连接。
"""
import base64
import gzip
import http.client
import json
import os
from pathlib import Path
import ssl
import sys

# 从 TAT 模板中读出待部署的压缩源程序，最后一行入口交给这里的受控测试环境调用。
root,port,origin=sys.argv[1:4]
bundle,params=json.load(sys.stdin)
source=gzip.decompress(base64.b64decode(bundle)).decode()
exec(compile(source.split("if __name__=='__main__':")[0],'agent.py','exec'),globals())
ROOT=Path(root)
# 绝对路径也只进入本次临时测试目录，避免测试读写开发机器的真实文件。
HOST_ROOT=ROOT/'mock-host'
HOST_ROOT.mkdir(mode=0o700,exist_ok=True)
BIND='127.0.0.1'
PORT=int(port)
os.environ['CREDENTIALS_DIRECTORY']=root


class LocalOrigin(http.client.HTTPSConnection):
    """附件域名依旧经过实际白名单检查，测试网络连接只会发往本机。"""
    def __init__(self,host,timeout):
        assert host=='files.oaiusercontent.com'
        super().__init__('127.0.0.1',int(origin),timeout=timeout,context=ssl.create_default_context(cafile=ROOT/'cert'))


# 只替换测试模块的引用，避免全局修改标准库 HTTPSConnection 的父类查找。
from types import SimpleNamespace
http=SimpleNamespace(client=SimpleNamespace(HTTPSConnection=LocalOrigin,HTTPException=http.client.HTTPException))
sys.exit(main(unpack_spec(params)))
