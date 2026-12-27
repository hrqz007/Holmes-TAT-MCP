"""从公开模板生成独立部署目录。只使用 Python 标准库，不联网，不接收任何云密钥。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys

SOURCE = Path(__file__).resolve().parents[1]
# 只复制运行和构建所需文件，避免把开发机上的未跟踪文件打进私有部署包。
FILES = (
    "package.json", ".openai/hosting.json", "drizzle/0000_research_choices.sql",
    "scripts/build.sh", "scripts/source.mjs", "scripts/validate-artifact.mjs",
    "worker/index.js", "worker/drive.js", "worker/choice.js", "worker/research.js", "worker/research_bridge.py",
    "worker/telemetry.js", "worker/telemetry_reader.py", "worker/telemetry_launch.py", "sdk/holmes_progress.py",
    "worker/receiver.js", "worker/transfer.js", "worker/transfer.py", "worker/relay.js",
)
PROJECT = "appgprj_" + "0" * 32
SERVER = {"shanghai": "lhins-demo0001", "siliconvalley": "lhins-demo0002"}


def require(condition, field):
    if not condition:
        raise ValueError(field)


def distinct(pairs):
    # 默认 JSON 解析会悄悄接受同名字段的最后一个值。恢复时遇到歧义就终止。
    result = {}
    for key, value in pairs:
        require(key not in result, "JSON 字段重复")
        result[key] = value
    return result


def check_string(value, pattern, label):
    require(type(value) is str and re.fullmatch(pattern, value, re.ASCII), label)
    return value


def exact(obj, keys, label):
    require(type(obj) is dict and set(obj) == set(keys), label)


def validate(profile):
    require(type(profile) is dict, "profile")
    identity = "owner_digest" if "owner_digest" in profile else "owner_email"
    exact(profile, ["project_id", identity, "instances", "root", "roles", "operator_title",
                    "handoff"], "字段缺失或多余，禁止把密钥或其他配置写进来")
    project = check_string(profile["project_id"], r"appgprj_[a-z0-9]{32}", "project_id")
    require(project != PROJECT, "project_id 仍是占位符")
    if identity == "owner_email":
        email = check_string(profile[identity], r"[^,\s@<>]+@[^,\s@<>]+\.[^,\s@<>]+", identity)
        # 与 worker/index.js 的 isOwner 完全相同。邮箱原文不会进入生成目录。
        digest = hashlib.sha256(("research-server/v1:" + email.lower()).encode()).hexdigest()
    else:
        digest = check_string(profile[identity], r"[0-9a-f]{64}", identity)
    require(len(set(digest)) > 1, "owner_digest")
    hosts = profile["instances"]
    exact(hosts, SERVER, "instances")
    for name in SERVER:
        item = check_string(hosts[name], r"lhins-[a-z0-9]{8}", name)
        require(item not in SERVER.values() and not item.startswith("lhins-demo"), name)
    require(len(set(hosts.values())) == 2, "两台实例必须不同")
    root = check_string(profile["root"], r"/home/ubuntu/[a-z][a-z0-9_-]{0,62}", "root")
    title = check_string(profile["operator_title"], r"[A-Za-z0-9一-鿿 _-]{1,24}", "operator_title")
    roles = profile["roles"]
    exact(roles, {"reviewer", "operator"}, "roles")
    for value in roles.values():
        check_string(value, r"[a-z][a-z0-9]{0,30}", "roles")
        require(value not in {"holmes", "minimax", "bunny", "kimi", "antigravity"}, "roles")
    require(len(set(roles.values())) == 2, "roles 重复")
    pins = profile["handoff"]
    exact(pins, {"script", "guide"}, "handoff")
    for pin in pins.values():
        check_string(pin, r"[0-9a-f]{64}", "handoff")
        require(len(set(pin)) > 1, "handoff 摘要仍为占位符")
    require(len(set(pins.values())) == 2, "handoff 摘要重复")
    return {PROJECT: project, "0" * 64: digest, SERVER["shanghai"]: hosts["shanghai"],
            SERVER["siliconvalley"]: hosts["siliconvalley"], "research-lab": root.split("/")[-1],
            "桌面助手": title, **roles, "1" * 64: pins["script"], "2" * 64: pins["guide"]}


def render(profile):
    mapping = validate(profile)
    # 一次扫描，避免替换结果被再次解释。改动锚点数量时必须重新审查。
    pattern = re.compile("|".join(map(re.escape, mapping)))
    counts = dict.fromkeys(mapping, 0)

    def fill(match):
        old = match.group()
        counts[old] += 1
        return mapping[old]

    output = {}
    for name in FILES:
        file = SOURCE / name
        require(file.resolve() == file and file.is_file(), "源文件或链接异常")
        data = file.read_text(encoding="utf-8")
        output[name] = pattern.sub(fill, data) if name.startswith(("worker/", ".openai/")) else data
    expected = {key: 1 for key in mapping}
    expected.update({"research-lab": 8, "reviewer": 2, "operator": 2})
    require(counts == expected, "模板标记数量不一致，已停止")
    require(json.loads(output[".openai/hosting.json"]) ==
            {"project_id": profile["project_id"], "capabilities": ["mcp"], "d1": "DB"}, "manifest")
    return output


def outside(path):
    # 不能写回公开源目录，也不能在其他 Git 仓库中留下本地私有参数。
    require(path.is_absolute() and path.resolve() == path, "路径必须是无链接的绝对路径")
    require(not path.is_relative_to(SOURCE) and
            not any((parent / ".git").exists() for parent in path.parents), "请使用 Git 目录外的新路径")


def prepare(config, out):
    outside(config)
    outside(out)
    st = config.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1
            and not st.st_mode & 0o077 and st.st_size <= 8192, "私有参数应为本人持有的单一普通文件，权限 600")
    profile = json.loads(config.read_text("utf-8"), object_pairs_hook=distinct)
    files = render(profile)
    # mkdir 的排他创建成功后才允许清理本次新目录，绝不删除已有文件。
    out.mkdir(mode=0o700)
    try:
        for name, data in files.items():
            dst = out / name
            dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with dst.open("x", encoding="utf-8", newline="\n") as handle:
                handle.write(data)
            dst.chmod(0o700 if name == "scripts/build.sh" else 0o600)
    except BaseException:
        shutil.rmtree(out, ignore_errors=True)
        raise


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    try:
        prepare(args.config, args.out)
    except (OSError, UnicodeError, json.JSONDecodeError, RecursionError):
        sys.exit("停止。检查私有 JSON 文件、路径权限和父目录。输出目录必须尚不存在。")
    except ValueError as exc:
        sys.exit("停止。请核验 " + str(exc))
    print("已生成私有部署源码，尚未构建、上传或部署。不要推送该目录。")
