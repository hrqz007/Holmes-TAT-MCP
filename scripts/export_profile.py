"""从受信任的旧版私有源码中找回部署参数，不会读取 Secrets 或执行旧项目。"""
import argparse
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare_private as template


def extract(source):
    # 仅识别与本发布版完全兼容的项目。按模板匹配后还要重新生成并逐个比较。
    source = source.resolve(strict=True)
    data = {}
    for name in template.FILES:
        file = source / name
        template.require(file.is_file() and file.resolve() == file and file.stat().st_size <= 262144, "目标文件异常")
        data[name] = file.read_bytes().decode("utf-8")

    def field(filename, expression):
        found = re.findall(expression, data[filename])
        template.require(len(found) == 1, "未识别的模板")
        return found[0]

    entry = "worker/index.js"
    bridge = "worker/research_bridge.py"
    roles = field("worker/research.js", r"const rhActors=\['([a-z0-9]+)','([a-z0-9]+)','holmes','tat-check'\]")
    profile = {
        "project_id": json.loads(data[".openai/hosting.json"])["project_id"],
        "owner_digest": field(entry, r'const OWNER_DIGEST = "([0-9a-f]{64})";'),
        "instances": {s: field(entry, "server:'" + s + r"', server_name:.*?instance_id:'(lhins-[a-z0-9]+)'")
                      for s in template.SERVER},
        "root": field(bridge, r"ROOT = Path\('(/home/ubuntu/[a-z0-9_-]+)'\)"),
        "roles": dict(zip(("reviewer", "operator"), roles)),
        "operator_title": field(entry, r"<h2>在 ChatGPT 或([^<>]{1,24})的对话中核对连接</h2>"),
        "handoff": {key: field(bridge, "'" + key + r"': '([a-f0-9]{64})'") for key in ("script", "guide")}
    }
    template.require(template.render(profile) == data, "本版本无法无损还原该项目")
    return profile


def export(source, output):
    template.outside(output)
    data = json.dumps(extract(source), ensure_ascii=False, indent=2) + "\n"
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        out.write(data)


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--source", required=True, type=Path)
    args.add_argument("--out", required=True, type=Path)
    options = args.parse_args()
    try:
        export(options.source, options.out)
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit("无法无损提取，请检查第 12 版私有源码和输出位置。保留现有资料，不要强行覆盖。")
    print("私有参数已保存。请加密保管，禁止上传到 GitHub。腾讯云 Secrets 仍需另行保管。")
