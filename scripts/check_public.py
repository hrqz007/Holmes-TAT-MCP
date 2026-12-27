"""公开版发布前的辅助检查，仅核对白名单，不能取代逐文件审阅。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
FILES = """.gitattributes
.gitignore
.openai/hosting.json
AGENTS.md
LICENSE
README.md
docs/GOOGLE_DRIVE.md
docs/FILE_TRANSFER.md
docs/OPERATIONS.md
docs/RECOVERY.md
docs/RELEASE.md
docs/SECURITY.md
docs/TELEMETRY.md
docs/assets/agents.svg
docs/assets/download.svg
docs/assets/holmes-tat.svg
docs/assets/manual.svg
docs/assets/recover.svg
drizzle/0000_research_choices.sql
examples/profile.example.json
package.json
scripts/build.sh
scripts/check_host.py
scripts/check_public.py
scripts/choice-fixture.mjs
scripts/export_profile.py
scripts/prepare_private.py
scripts/smoke.mjs
scripts/source.mjs
scripts/validate-artifact.mjs
scripts/verify.sh
sdk/holmes_progress.py
server/holmes_drive.py
server/receive.py
test/drive.py
test/access.py
test/files.test.mjs
test/isolated_agent.py
test/large_transfer.py
test/launch.py
test/paths.py
test/plugin.test.mjs
test/progress.py
test/research.test.mjs
test/restore.py
test/safety.py
worker/choice.js
worker/drive.js
worker/index.js
worker/receiver.js
worker/relay.js
worker/research.js
worker/research_bridge.py
worker/telemetry.js
worker/telemetry_launch.py
worker/telemetry_reader.py
worker/transfer.js
worker/transfer.py""".splitlines()


def check():
    rows = []
    for name in FILES:
        path = ROOT / name
        if not path.is_file() or path.resolve() != path:
            sys.exit("文件缺失或路径异常 " + name)
        data = path.read_bytes()
        s = data.decode("utf-8")
        checks = [
            r"\b(?:AKID[a-zA-Z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|sk-[\w-]{20,})",
            r"-----BEGIN (?:OPENSSH |EC |RSA )?PRIVATE KEY-----",
            r"(?i)\blhins-(?!(?:demo0001|demo0002|other|wrong)\b)[a-z0-9]{5,}",
            r"\bappgprj_(?!0{32}\b)[a-z0-9]{20,}",
            r"\b(?:reply|topic|libfile)_[a-z0-9_-]{20,}",
            r"\bVM-\d+-\d+-[a-z]+\b", r"\b[a-z0-9-]+[.][a-z0-9-]+[.]chatgpt[.]site\b",
            r"(?i)\b(?!(?:127\.0\.0\.1|0\.0\.0\.0)\b)(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b",
            r"[a-zA-Z0-9._+-]+@(?!example\.invalid\b|files\.oaiusercontent\.com\b)[\w.-]+\.[a-z]{2,}",
        ]
        if any(re.search(expr, s) for expr in checks):
            sys.exit("发现可能的站点标识或凭据，请在本地复查 " + name)
        if name in {"worker/index.js", "worker/research_bridge.py", "test/research.test.mjs"}:
            if any(len(set(v)) > 1 for v in re.findall(r"\b[0-9a-f]{64}\b", s)):
                sys.exit("出现了非占位指纹 " + name)
        rows.append(hashlib.sha256(data).hexdigest() + "  " + name + "\n")
    config = json.loads((ROOT / ".openai/hosting.json").read_text())
    entry = (ROOT / "worker/index.js").read_text()
    if config != {"project_id": "appgprj_" + "0" * 32, "capabilities": ["mcp"], "d1": "DB"} or \
       'const OWNER_DIGEST = "' + '0' * 64 + '";' not in entry or \
       any("instance_id:'" + "lhins-" + "demo000" + n + "'" not in entry for n in ("1", "2")):
        sys.exit("禁止发布已配置的部署目录")
    return "".join(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="仅维护者使用，审阅后更新清单")
    options = parser.parse_args()
    content = check()
    dest = ROOT / "SHA256SUMS"
    if dest.is_symlink():
        sys.exit("拒绝链接")
    if options.write:
        dest.write_text(content, encoding="utf-8")
    elif dest.read_text(encoding="utf-8") != content:
        sys.exit("校验清单不一致，请使用干净的对应版本")
    print("PASS public template files =", len(FILES))
