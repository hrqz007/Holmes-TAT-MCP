"""No network, account, or system writes. Use a private temporary directory and fake endpoint."""
import sys, tempfile, os, hashlib, unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
import holmes_drive as drive
import receive

class TestDrive(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.dir=Path(tmp.name)
        self.file=self.dir/'样本 (1).txt'
        self.file.write_bytes(b'example')
        self.cfg={'server':'shanghai','root':str(self.dir)}
        self.req={'op':'drive_upload','server':'shanghai','path':str(self.file)}
    def run_req(self,**kw):
        return drive.execute(self.cfg,{**self.req,**kw})
    def echo(self,server,h,f):
        b=f.read()
        d=hashlib.sha256(b).hexdigest()
        return dict(status='VERIFIED',path='Holmes-Research/Shanghai/'+d[:16]+'-'+h['name'],
                    bytes=len(b),readback_bytes=len(b),sha256=d,readback_sha256=d,relay_clean=True)
    def test_upload(self):
        with patch.object(drive,'transfer',self.echo):
            self.assertEqual(self.run_req()['status'],'VERIFIED')
        self.assertEqual(self.file.read_bytes(),b'example')
    def test_readback(self):
        for k,v in [('bytes',0),('relay_clean',False),('readback_sha256','0'*64),('path','wrong'),('readback_bytes',1)]:
            with patch.object(drive,'transfer',lambda *x:{**self.echo(*x),k:v}):
                with self.assertRaises(drive.Refuse): self.run_req()
    def test_nolinks(self):
        link=self.dir/'a'
        for target in [self.file,self.dir]:
            link.symlink_to(target)
            with self.assertRaises(OSError): self.run_req(path=str(link if target==self.file else link/self.file.name))
            link.unlink()
        os.link(self.file,link)
        with self.assertRaises(drive.Refuse): self.run_req()
    def test_location(self):
        for p in ['../q','/proc/self/mem','/tmp/id_rsa','/tmp/.env','/tmp/x/../y','/tmp/密钥.txt','/tmp/client_secret.json','/tmp/abc;ls']:
            with self.assertRaises(drive.Refuse): self.run_req(path=p)
        with self.assertRaises(drive.Refuse): self.run_req(server='siliconvalley')
        with self.assertRaises(drive.Refuse): self.run_req(command='id')
        with self.assertRaises(drive.Refuse): self.run_req(path=str(self.dir/'projects/q/runs/a/file'))
    def test_context(self):
        run='20261224-000000-holmes-demo'
        data={'project':'demo','run':run,'expected_revision':3,'read_ref':'0'*32}
        path=str(self.dir/'projects'/'demo'/'runs'/run/'report.csv')
        drive.source(path,self.dir,data)
        with self.assertRaises(drive.Refuse): drive.source(path.replace(run,'wrong'),self.dir,data)
        with self.assertRaises(drive.Refuse): drive.source(path,self.dir,{**data,'project':'wrong'})
    def test_changed(self):
        def change(*args):
            r=self.echo(*args)
            self.file.write_bytes(b'changed!')
            return r
        with patch.object(drive,'transfer',change):
            with self.assertRaises(drive.Refuse): self.run_req()
    def test_readback_retry(self):
        e=receive.TransferError('READBACK_NOT_FOUND')
        with patch.object(receive.time,'sleep'),patch.object(receive,'call',side_effect=[e,e,(7,'ok')]) as fn:
            self.assertEqual(receive.readback('test'),(7,'ok'))
            self.assertEqual(fn.call_count,3)
            self.assertTrue(all(v.args==(['cat','test'],'READBACK') for v in fn.call_args_list))
        for code,limit in [('READBACK_AUTH',1),('READBACK_QUOTA',3),('READBACK_MISMATCH',1)]:
            with patch.object(receive.time,'sleep'),patch.object(receive,'call',side_effect=receive.TransferError(code)) as fn:
                with self.assertRaises(receive.TransferError): receive.readback('test')
                self.assertEqual(fn.call_count,limit)
    def test_quota(self):
        r=dict(status='READY',quota_bytes={'total':100,'free':60,'account_used':40})
        with patch.object(drive,'transfer',return_value=r):
            self.assertEqual(drive.execute(self.cfg,dict(op='drive_status',server='shanghai')),r)
            r['quota_bytes']['free']=1
            with self.assertRaises(drive.Refuse): drive.execute(self.cfg,dict(op='drive_status',server='shanghai'))

if __name__=='__main__': unittest.main()
