"""在每台已获准的 Ubuntu 主机上，以 ubuntu 只读核对交接依赖。

不会导入或执行被检查的程序。输出属于站点私有资料。只与独立可信基线比较。
"""
import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import sys


def require(value):
    if not value:
        raise ValueError()


def read_safe(path):
    # 与服务器端适配器的文件条件保持一致。不接触任何轮次或凭据。
    require(path.resolve() == path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        st = os.fstat(handle.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_size <= 65536 and st.st_nlink == 1)
        require(st.st_uid == os.getuid() and not st.st_mode & 0o022)
        raw = handle.read(65537)
        require(0 < len(raw) <= 65536)
        return raw


def inspect(root, server):
    require(os.geteuid() == os.getuid() != 0 and pwd.getpwuid(os.getuid()).pw_name == "ubuntu")
    require(re.fullmatch(r"/home/ubuntu/[a-z][a-z0-9_-]{0,62}", str(root)))
    code = read_safe(root / "projects/research-handoff/src/handoff.py")
    guide = read_safe(root / "docs/research-handoff.md")
    # 仅提取已知 v2 源码中的字面量，不用 eval，也不执行 info。
    values = {}
    for item in ast.parse(code).body:
        if isinstance(item, ast.Assign) and len(item.targets) == 1 and isinstance(item.targets[0], ast.Name):
            key = item.targets[0].id
            if key in {"HOSTS", "ROOT", "RUN"}:
                require(key not in values)
                values[key] = item.value
    hosts = ast.literal_eval(values["HOSTS"])
    require(type(hosts) is dict and set(hosts) == {"shanghai", "siliconvalley"})
    require(hosts[server] == socket.gethostname() and len(set(hosts.values())) == 2)
    path = values["ROOT"]
    require(isinstance(path, ast.Call) and isinstance(path.func, ast.Name) and path.func.id == "Path"
            and len(path.args) == 1 and ast.literal_eval(path.args[0]) == str(root))
    run = values["RUN"]
    require(isinstance(run, ast.BinOp) and isinstance(run.op, ast.Add))
    match = re.search(r"\(\?:holmes\|([a-z][a-z0-9]{0,30})\|([a-z][a-z0-9]{0,30})\)", ast.literal_eval(run.left))
    require(match and match[1] != match[2])
    return {"root": str(root), "roles": {"reviewer": match[1], "operator": match[2]},
            "handoff": {"script": hashlib.sha256(code).hexdigest(), "guide": hashlib.sha256(guide).hexdigest()}}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", required=True, type=Path)
    ap.add_argument("--server", choices=["shanghai", "siliconvalley"], required=True)
    args = ap.parse_args()
    try:
        result = inspect(args.root, args.server)
    except (ValueError, KeyError, TypeError, SyntaxError, OSError, RecursionError):
        sys.exit("停止。当前账号、路径、权限、主机标识或交接源码结构不匹配。未执行远端脚本。")
    print(json.dumps(result, indent=2))
