"""离线灾难恢复自测。临时目录、虚拟身份、模拟主机、禁止外部网络。"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE / "scripts"))
import prepare_private as restore
import check_host
import export_profile
from unittest.mock import patch


def dummy():
    return {"project_id": "appgprj_" + "a" * 32, "owner_email": "Owner@example.invalid",
            "instances": {name: "lhins-" + "test000" + str(n)
                          for n, name in enumerate(restore.SERVER, 1)},
            "root": "/home/ubuntu/test-lab", "roles": {"reviewer": "tester", "operator": "helper"},
            "operator_title": "测试助手",
            "handoff": {name: hashlib.sha256(name.encode()).hexdigest() for name in ("script", "guide")}}


class RestoreTest(unittest.TestCase):
    def setUp(self):
        box = tempfile.TemporaryDirectory()
        self.addCleanup(box.cleanup)
        self.cfg = Path(box.name).resolve() / "example.private.json"
        self.out = self.cfg.parent / "deploy"
        self.cfg.write_text(json.dumps(dummy()))
        self.cfg.chmod(0o600)

    def test_sanitized_only(self):
        p = json.loads((SOURCE / "examples/profile.example.json").read_text())
        with self.assertRaises(ValueError):
            restore.render(p)
        self.assertEqual(json.loads((SOURCE / ".openai/hosting.json").read_text())["project_id"], restore.PROJECT)
        self.assertIn('const OWNER_DIGEST = "' + "0" * 64 + '";', (SOURCE / "worker/index.js").read_text())

    def test_bad_inputs(self):
        variants = [{"owner_email": ""}, {"owner_digest": "f" * 64}, {"root": "/root"},
                    {"project_id": restore.PROJECT}, {"roles": {"operator": "a", "reviewer": "a"}},
                    {"roles": {"operator": "bad|x", "reviewer": "ok"}}, {"operator_title": "<script>"},
                    {"handoff": {"script": "1"*64, "guide": "2"*64}}, {"instances": restore.SERVER},
                    {"instances": dict.fromkeys(restore.SERVER, "lhins-" + "test0001")},
                    {"instances": {"shanghai": "x"}}, {"TENCENTCLOUD_SECRET_KEY": "NOT-A-KEY"}]
        for change in variants:
            with self.assertRaises(ValueError):
                restore.render(dummy() | change)
        with self.assertRaises(ValueError):
            json.loads('{"root":"a","root":"b"}', object_pairs_hook=restore.distinct)

    def test_paths_and_permissions(self):
        for path in (SOURCE / "never-create", self.out.parent / "alias" / ".." / "bad"):
            with self.assertRaises(ValueError):
                restore.prepare(self.cfg, path)
        self.cfg.chmod(0o644)
        with self.assertRaises(ValueError):
            restore.prepare(self.cfg, self.out)
        self.assertFalse(self.out.exists())
        self.cfg.chmod(0o600)
        alias = self.cfg.parent / "link"
        alias.symlink_to(self.cfg)
        with self.assertRaises(ValueError):
            restore.prepare(alias, self.out)
        self.out.mkdir()
        with self.assertRaises(FileExistsError):
            restore.prepare(self.cfg, self.out)
        self.assertTrue(self.out.is_dir())

    def test_private_build(self):
        restore.prepare(self.cfg, self.out)
        self.assertEqual(sum(p.is_file() for p in self.out.rglob("*")), len(restore.FILES))
        body = (self.out / "worker/index.js").read_text()
        self.assertNotIn("example.invalid", body)
        self.assertNotIn("lhins-demo", body)
        config = dummy()
        config.pop("owner_email")
        config["owner_digest"] = hashlib.sha256(b"research-server/v1:owner@example.invalid").hexdigest()
        self.assertEqual(body, restore.render(config)["worker/index.js"])
        backup = self.cfg.parent / "backup.private.json"
        export_profile.export(self.out, backup)
        self.assertEqual(json.loads(backup.read_text()), config)
        with self.assertRaises(FileExistsError):
            export_profile.export(self.out, backup)
        with tempfile.TemporaryDirectory() as alt:
            recovered = Path(alt) / "restored"
            restore.prepare(backup, recovered)
            for name in restore.FILES:
                self.assertEqual((self.out / name).read_bytes(), (recovered / name).read_bytes())
        for cmd in [["bash", "scripts/build.sh"], ["node", "scripts/validate-artifact.mjs"],
                    ["node", str(SOURCE / "scripts/smoke.mjs")]]:
            subprocess.run(cmd, cwd=self.out, check=True)

    def test_host_preflight(self):
        # 假主机只在此测试中存在。源程序中故意放一个异常，确认核对程序没有执行源码。
        fixture = b'''ROOT = Path("/home/ubuntu/test-lab")
HOSTS = {"shanghai":"host-a","siliconvalley":"host-b"}
RUN = "(?:holmes|tester|helper)-" + PROJECT
raise AssertionError("untrusted code executed")
'''
        with patch.object(check_host, "read_safe", side_effect=lambda p: fixture if p.suffix == ".py" else b"guide"), \
             patch.object(check_host.socket, "gethostname", return_value="host-a"), \
             patch.object(check_host.pwd, "getpwuid") as user, \
             patch.object(check_host.os, "getuid", return_value=1000), \
             patch.object(check_host.os, "geteuid", return_value=1000):
            user.return_value.pw_name = "ubuntu"
            result = check_host.inspect(Path(dummy()["root"]), "shanghai")
            self.assertEqual(result["roles"], dummy()["roles"])
            self.assertEqual(result["handoff"]["script"], hashlib.sha256(fixture).hexdigest())
            with self.assertRaises(ValueError):
                check_host.inspect(Path(dummy()["root"]), "siliconvalley")


if __name__ == "__main__":
    unittest.main(verbosity=2)
