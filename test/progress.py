"""在临时项目中运行真实 SDK 和读端，不连云服务，也不需要管理员身份。"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE/'sdk'))
from holmes_progress import Progress, utc_now

# 与 scripts/source.mjs 采用同样的只读前缀。替身仅处理主机身份和 CLI 的只读回执。
source = (BASE/'worker/research_bridge.py').read_text().split('def verify_record(')[0]
source += (BASE/'worker/telemetry_reader.py').read_text()
r = types.ModuleType('reader')
exec(compile(source, 'reader', 'exec'), r.__dict__)


class ProgressTest(unittest.TestCase):
    def setUp(self):
        box = tempfile.TemporaryDirectory()
        self.addCleanup(box.cleanup)
        r.ROOT = Path(box.name)
        r.server = 'shanghai'
        self.q = q = dict(server=r.server, project='isolated', run='20261225-120000-holmes-test',
                          event_id='test-1', expected_revision=0, invocation_id='inv-example',
                          launch_id='a'*64, argv_hash='b'*64, challenge='demo')
        self.base = r.ROOT/'projects'/q['project']
        self.run = self.base/'runs'/q['run']
        self.dir = self.run/r.server
        self.file = self.dir/'progress.json'
        self.hand = self.base/'handover'/q['run']/r.server
        self.hand.mkdir(parents=True, mode=0o700)
        self.coords = {k:q[k] for k in r.NAMES[:3]}
        self.row = dict(self.coords, active_event=q['event_id'], revision=1, latest=1)
        self.event = dict(self.coords, format=1, revision=1, time=r.utc(time.time()-200),
                          data=dict(event_id=q['event_id'], expected_revision=0, status='running'),
                          launch=dict(channel='tat', digest=q['argv_hash']))
        (self.hand/'00000001.json').write_bytes(r.encode(self.event))
        def fake_call(op, *args):
            if op == 'info':
                return dict(sha256=r.PIN, workflow_version=2, format=1)
            self.assertEqual((op, *args), ('show', q['project'], q['run']))
            return self.row
        r.call = fake_call
        r.digest = lambda p:r.PIN['guide' if p==r.GUIDE else 'script']
        r.pwd = types.SimpleNamespace(getpwuid=lambda _:types.SimpleNamespace(pw_name='ubuntu'))
        context = dict(self.coords, root=str(r.ROOT), event_id=q['event_id'], launch_id=q['launch_id'])
        env = patch.dict(os.environ, HOLMES_PROGRESS_CONTEXT=json.dumps(context))
        env.start()
        self.addCleanup(env.stop)
        self.p = Progress()

    def probe(self):
        out = json.loads(r.read_probe(self.q))
        self.assertNotIn('DO_NOT_SHOW', str(out))
        return out

    def put(self, row):
        self.dir.mkdir(exist_ok=True, parents=True)
        self.file.write_bytes(r.encode(row))

    def test_advancing_parallel_and_log_bound(self):
        for i in range(16):
            self.p.update('STEP', advance=True, actions=i, score=-0.5, completed=False,
                          branches=[dict(branch=1, program_state='RUNNING', actions=i),
                                    dict(branch=2, program_state='WAITING_API', pending=1)])
        (self.dir/'trajectory.jsonl').write_text('DO_NOT_SHOW')
        x = self.probe()
        self.assertTrue(x['process_present'])
        self.assertEqual((x['actions'], x['score'], x['completed']), (15, -0.5, False))
        self.assertEqual(x['branches'][1]['pending'], 1)
        self.assertEqual([i['seq'] for i in x['events']], list(range(5,17)))
        self.assertEqual(x['trace'], 'trajectory.jsonl')
        self.assertIn('disk_used_bytes',x['host'])
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)

    def test_wait_and_no_progress(self):
        self.p.update('API_START', program_state='WAITING_API', pending=1, waiting_since=r.utc(time.time()-100))
        self.p.heartbeat()
        x = self.probe()
        self.assertGreaterEqual(x['api_wait_s'],100)
        self.assertTrue(x['process_present'])
        self.assertEqual(x['heartbeat'],'FRESH')
        self.assertNotIn('last_progress_at', x)
        self.assertNotIn('total_tokens',x)
        self.p.update('API_OK', advance=True, pending=0, waiting_since=None, program_state='RUNNING')
        previous = json.loads(self.file.read_text())['last_progress_at']
        self.p.heartbeat()
        self.assertEqual(json.loads(self.file.read_text())['last_progress_at'],previous)
        self.assertNotIn('api_wait_s',self.probe())

    def test_stale_heartbeat_and_pid_reuse(self):
        self.p.update('STEP', advance=True)
        row = json.loads(self.file.read_text())
        row.update(heartbeat_at=r.utc(time.time()-70), last_progress_at=r.utc(time.time()-130))
        self.put(row)
        x = self.probe()
        self.assertTrue(x['process_present'])
        self.assertEqual(x['heartbeat'],'STALE')
        self.assertGreater(x['progress_age_s'],120)
        self.put(dict(row, pid_start_ticks=0))
        self.assertFalse(self.probe()['process_present'])

    def test_missing_malformed_version_stale_and_atomic_failure(self):
        self.assertEqual(self.probe()['snapshot'],'MISSING')
        self.p.update('START', actions=0)
        old = self.file.read_bytes()
        with patch('os.replace', side_effect=OSError):
            with self.assertRaises(OSError):
                self.p.update('STEP', actions=1)
        self.assertEqual(self.file.read_bytes(),old)
        self.assertEqual(list(self.dir.iterdir()),[self.file])
        for raw in (b'{',b'{"actions":1,"actions":2}',b'{"score":NaN}',b'x'*65537):
            self.file.write_bytes(raw)
            self.assertEqual(self.probe()['snapshot'],'INVALID')
        self.put({'schema_version':2})
        self.assertEqual(self.probe()['snapshot'],'UNSUPPORTED')
        self.put({'actions':77})
        os.utime(self.file, (1,1))
        self.assertEqual(self.probe()['snapshot'],'STALE')
        self.p.heartbeat()
        self.assertEqual(self.probe()['actions'],0)

    def test_wrong_server_run_event_launch(self):
        self.p.update('START', actions=51)
        original = json.loads(self.file.read_text())
        for k in (*r.NAMES,'launch_id','invocation_id'):
            self.put(dict(original, **{k:'other'}))
            x = self.probe()
            self.assertTrue(x['stop'])
            self.assertNotIn('actions', x)
        self.put(original)
        self.q['argv_hash'] = 'c'*64
        self.assertTrue(self.probe()['stop'])
        self.q['argv_hash'] = 'b'*64
        self.row['active_event']='test-2'
        self.assertTrue(self.probe()['stop'])
        del self.row['active_event']
        self.assertNotIn('bound',self.probe())

    def test_link_escape_fifo_and_directory(self):
        self.put({'actions':1})
        other = self.base/'outside'
        other.write_text('{"actions":99}')
        for make in (lambda:os.link(other,self.file),lambda:self.file.symlink_to(other),lambda:os.mkfifo(self.file)):
            self.file.unlink()
            make()
            self.assertTrue(self.probe()['stop'])
            with self.assertRaises(ValueError):
                self.p.heartbeat()
        self.file.unlink()
        self.dir.rmdir()
        self.dir.symlink_to(self.base)
        self.assertTrue(self.probe()['stop'])
        with self.assertRaises(OSError):
            self.p.heartbeat()

    def test_legacy_progress_results_and_ledger(self):
        self.put(dict(status='running',steps=8, prompt='DO_NOT_SHOW', trace='../../DO_NOT_SHOW'))
        task = self.dir/'tasks'/'task-1'
        task.mkdir(parents=True)
        (task/'result.json').write_text('{"done":true,"score":0.7,"status":"completed"}')
        (self.dir/'result.json').write_text('{"budget_tokens":99}')
        ledger = self.dir/'resources.jsonl'
        ledger.write_text('{"request_id":"one","status":"success","total_tokens":12}\n'
                          '{"request_id":"two","status":"pending"}\n')
        x = self.probe()
        self.assertEqual((x['actions'],x['requests'],x['pending'],x['budget_tokens']),(8,2,1,99))
        self.assertNotIn('total_tokens',x)
        self.assertNotIn('trace',x)
        self.assertTrue(x['branches'][0]['completed'])
        ledger.write_text('{"requests":9,"total_tokens":104}\n')
        self.assertEqual(self.probe()['total_tokens'],104)
        ledger.write_text('{"requests":9,"total_tokens":104}\n{')
        self.assertNotIn('requests',self.probe())

    def test_round_only_and_malicious_text(self):
        self.run.mkdir(parents=True)
        raw = dict(self.coords, status='DO_NOT_SHOW', api_key='DO_NOT_SHOW', actions=5,
                   branches={'DO_NOT_SHOW':dict(score=1)}, tokens={'input_tokens':13})
        (self.run/'progress.json').write_bytes(r.encode(raw))
        x = self.probe()
        self.assertEqual((x['layout'],x['actions'],x['input_tokens']),('RUN',5,13))
        self.assertNotIn('program_state',x)
        (self.run/'progress.json').write_bytes(r.encode(dict(raw,server='siliconvalley')))
        self.assertTrue(self.probe()['stop'])
        for bad in ({'prompt':'DO_NOT_SHOW'},{'events':[]},{'program_state':'DO_NOT_SHOW'},{'actions':True}):
            with self.assertRaises(ValueError):
                self.p.update(**bad)

    def test_verified_flat_legacy_data_and_bounded_tail(self):
        self.run.mkdir(parents=True)
        flat = self.run/'progress.json'
        flat.write_text('{"steps":15,"per_task":{"a":{"score":0.5},"b":{"env_steps":8}}}')
        self.assertEqual(self.probe()['checks']['progress'],'UNBOUND')
        self.q['named_run']=True
        self.assertEqual(self.probe()['binding_mode'],'SIGNED_RUN')
        self.q['named_run']=False
        ledger = self.run/'resources.jsonl'
        ledger.write_bytes(b'{"kind":"snapshot"}\n'*16000 + b'{"kind":"snapshot","requests":177}\n')
        self.assertNotIn('actions',self.probe())
        self.q['named_run']=True
        x=self.probe()
        self.assertEqual((x['binding_mode'],x['actions'],x['requests']),('SIGNED_RUN',15,177))
        self.assertEqual(x['branches'][1]['actions'],8)
        with ledger.open('ab') as f:
            f.write(b'{"request_id":"one","status":"success"}\n')
        self.assertNotIn('requests', self.probe())
        (self.run/'siliconvalley').mkdir()
        self.assertTrue(self.probe()['stop'])

    def test_legacy_branch_and_separate_task_receipts(self):
        self.put({'tasks':[{'completed':True,'actions':12,'requests':23}]})
        task=self.dir/'tasks'/'DO_NOT_SHOW'
        task.mkdir(parents=True)
        (task/'result.json').write_text('{"completed":false,"actions":500,"score":1.25,"prompt":"DO_NOT_SHOW"}')
        x=self.probe()
        self.assertEqual(x['branches'][0]['actions'],12)
        self.assertEqual(x['task_results'][0]['actions'],500)
        self.assertNotIn('actions',x)
        (task/'result.json').write_text('{"run":"another","actions":6}')
        self.assertTrue(self.probe()['stop'])

    def test_bad_secondary_cannot_hide_valid_progress(self):
        self.put({'actions':17,'updated_at':time.time(),'status':'RUNNING'})
        (self.dir/'resources.jsonl').write_bytes(b'X'*262145)
        (self.dir/'result.json').write_text('{')
        result = self.probe()
        self.assertEqual((result['snapshot'],result['actions']),('PARTIAL',17))
        self.assertEqual(result['checks']['ledger'],'TOO_LARGE')
        self.assertEqual(result['checks']['result'],'INVALID')
        (self.dir/'result.json').write_text('{"run":"another"}')
        self.assertTrue(self.probe()['stop'])

    def test_one_legacy_model_only(self):
        for name in ('model-a','model-b'):
            nested = self.dir/'local'/name
            nested.mkdir(parents=True)
            (nested/'progress.json').write_text('{"env_steps":42}')
            if name == 'model-a':
                self.assertEqual(self.probe()['actions'],42)
        self.assertEqual(self.probe()['snapshot'],'UNSUPPORTED')
        self.assertNotIn('actions', self.probe())

    def test_exceptions_and_token_fields(self):
        self.p.update('ERROR',program_state='FAILED',failed=1,pending=0,rate_limited=1,timeouts=2,
                      other_errors=3,api_latency_ms=60123,last_error='TIMEOUT',requests=9,succeeded=8,
                      input_tokens=23,output_tokens=2,cached_tokens=5,reasoning_tokens=1,total_tokens=25,
                      budget_tokens=100,remaining_tokens=75)
        x = self.probe()
        self.assertEqual((x['failed'],x['last_error'],x['remaining_tokens'],x['api_latency_ms']),(1,'TIMEOUT',75,60123))
        self.assertNotIn('cache_write_tokens',x)


if __name__ == '__main__':
    unittest.main(verbosity=2)
