#!/usr/bin/env bash
# 只用于无凭据的公开源码副本。先确认发布来源，再执行此脚本。
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(id -u)" == 0 ]]; then
  echo '请在 Linux 的普通用户下运行，避免触碰系统目录。' >&2
  exit 1
fi
unset RS6_LARGE RESEARCH_TEST_CLI
sha256sum --check --strict SHA256SUMS
python3 -IB scripts/check_public.py
bash scripts/build.sh
node scripts/validate-artifact.mjs
python3 -IB test/restore.py
python3 -IB test/progress.py
python3 -IB test/launch.py
python3 -IB test/drive.py
python3 -B test/safety.py
python3 -B test/paths.py
python3 -B test/access.py
node --test
