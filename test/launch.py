"""直接测试构建产物中的启动代码。不联网，不读取真实服务器配置。"""
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1]
bundle = (SOURCE/'dist/server/index.js').read_text()
packed = re.search(r'const researchBridge="([A-Za-z0-9+/=]+)"', bundle)[1]
program = gzip.decompress(base64.b64decode(packed)).decode()
r = types.ModuleType('adapter')
exec(compile(program.split('# 唯一输入为 Worker')[0], 'adapter', 'exec'), r.__dict__)

CODE = """import sys, os
sys.path.insert(0, os.environ['HOLMES_PROGRESS_SDK'])
from holmes_progress import Progress
p = Progress()
p.update('START',program_state='RUNNING')
p.update('STEP',advance=True,actions=3)
"""


class Launch(unittest.TestCase):
    def setUp(self):
        box = tempfile.TemporaryDirectory()
        self.addCleanup(box.cleanup)
        self.base = r.ROOT = Path(box.name)
        self.project = self.base/'projects'/'test'
        self.entry = self.project/'src'/'job.py'
        self.entry.parent.mkdir(parents=True)
        self.entry.write_text(CODE)
        (self.project/'README.md').write_text('fixture')
        self.req = dict(server='shanghai',project='test',run='20261225-120000-holmes-unit',
                        data=dict(expected_revision=0,event_id='unit-test'),
                        binding='local-test',argv=[sys.executable,'-I','-B','src/job.py'])
        self.ctx = dict(root=str(self.base),project='test',server='shanghai',run=self.req['run'],
                        launch_id=hashlib.sha256(b'local-test').hexdigest(),event_id='unit-test')
        r.server = self.req['server']
        self.file = self.project/'runs'/self.req['run']/'shanghai'/'progress.json'

    def test_missing_before_program_or_handoff(self):
        for text in ("open('unwanted','w').close()",
                     "# from holmes_progress import Progress\n# p=Progress();p.update('START')",
                     "from holmes_progress import Progress\np=Progress()\nd={}\nd.update({})"):
            self.entry.write_text(text)
            with patch.object(r,'call',side_effect=AssertionError('must not launch')):
                v=r.change(self.req,'run','test',self.req['run'])
                self.assertEqual(v['error_code'],'TELEMETRY_SETUP_REQUIRED')
                self.assertFalse(v['command_started'])
        self.assertFalse((self.project/'handover').exists())
        self.assertFalse((self.project/'unwanted').exists())

    def test_isolated_and_aliases(self):
        self.assertEqual(r.inspect_entry(self.req,None),'SDK')
        self.entry.write_text("import holmes_progress as h\np=h.Progress()\np.update('START')")
        self.assertEqual(r.inspect_entry(self.req,None),'ISOLATED_IMPORT')
        self.req['argv']=[sys.executable,'-m','src.job']
        self.assertEqual(r.inspect_entry(self.req,None),'SDK')
        self.req['argv']=[sys.executable,'-c','from holmes_progress import Progress as P\np=P()\np.update("START")']
        self.assertEqual(r.inspect_entry(self.req,None),'SDK')

    def test_modes(self):
        self.entry.write_text("print('local')")
        for mode in ('legacy','custom'):
            self.assertEqual(r.inspect_entry(dict(self.req,telemetry_mode=mode),None),mode.upper())
        self.assertEqual(r.inspect_entry(self.req,{'execution':{'state':'SUCCEEDED'}}),'LEGACY')
        self.assertEqual(r.inspect_entry(dict(self.req,argv=['/usr/bin/true']),None),'NATIVE')
        self.assertRaises(ValueError,r.inspect_entry,dict(self.req,telemetry_mode='guess'),None)

    def test_paths_symlinks_and_previous_events(self):
        for arg in ('../job.py','/tmp/job.py','handover/file.py','runs/a.py','.private.py'):
            self.assertEqual(r.inspect_entry(dict(self.req,argv=[sys.executable,arg]),None),'UNINSPECTABLE')
        self.entry.unlink()
        self.entry.symlink_to(self.project/'README.md')
        with self.assertRaisesRegex(ValueError,'UNSAFE_ENTRY'):
            r.inspect_entry(self.req,None)
        old = self.project/'handover'/self.req['run']/'shanghai'
        old.mkdir(parents=True)
        (old/'00000001.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'REVISION_CONFLICT'):
            r.verify_plan_before_setup('test',self.req['run'],None,self.req['data'])

    def test_package_is_ephemeral_no_global_install(self):
        started=time.time()
        before=os.environ.get('PYTHONPATH')
        with r.mounted_sdk(True):
            directory=Path(os.environ['HOLMES_PROGRESS_SDK'])
            self.assertEqual((directory/'holmes_progress.py').read_bytes(),(SOURCE/'sdk/holmes_progress.py').read_bytes())
            self.assertEqual(directory.stat().st_mode & 0o777,0o700)
            env=dict(os.environ,HOLMES_PROGRESS_CONTEXT=json.dumps(self.ctx))
            subprocess.run(self.req['argv'],cwd=self.project,env=env,check=True)
            self.assertEqual(r.final_sample(self.ctx,started),'UPDATED')
        self.assertEqual(os.environ.get('PYTHONPATH'),before)
        self.assertFalse(directory.exists())
        self.assertEqual(json.loads(self.file.read_text())['write_seq'],2)
        self.assertEqual(r.final_sample(dict(self.ctx,launch_id='other'),started),'BINDING_FAILED')

    def test_standard_import_and_one_snapshot(self):
        started=time.time()
        with r.mounted_sdk(True):
            subprocess.run([sys.executable,'-B','-c','from holmes_progress import Progress\np=Progress()\np.update("START")'],
                           cwd=self.project,env=dict(os.environ,HOLMES_PROGRESS_CONTEXT=json.dumps(self.ctx)),check=True)
        self.assertEqual(r.final_sample(self.ctx,started),'SNAPSHOT')
        self.assertEqual(r.final_sample(self.ctx,time.time()+10),'STALE')

    def test_no_fabricated_heartbeat(self):
        self.assertEqual(r.final_sample(self.ctx,0),'MISSING')
        self.file.parent.mkdir(parents=True)
        self.file.write_text('{')
        self.assertEqual(r.final_sample(self.ctx,0),'INVALID')
        self.file.write_text('{"actions":1}')
        self.assertEqual(r.final_sample(self.ctx,0),'LEGACY_UNVERIFIED')
        self.file.write_text(json.dumps(dict(self.ctx,schema_version=1,write_seq=8)))
        self.assertEqual(r.final_sample(self.ctx,0),'INVALID')
        self.file.unlink()
        self.file.symlink_to(self.entry)
        self.assertEqual(r.final_sample(self.ctx,0),'BINDING_FAILED')


if __name__=='__main__':
    unittest.main(verbosity=2)
