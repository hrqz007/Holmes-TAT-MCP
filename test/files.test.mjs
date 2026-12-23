// 第 6、7 版的离线集成测试。拦截腾讯云 RPC，用真实 Python 子进程、TLS、文件和 HTTP Range 测试。
// 所有外部域名都只在内存里解析。真正的套接字一律连接 localhost，证书校验始终开启。
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync,mkdirSync,symlinkSync,linkSync} from 'node:fs';
import https from 'node:https';
import {Readable} from 'node:stream';
import {once} from 'node:events';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {source} from '../scripts/source.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const mail='owner@example.invalid';
const auth={'oai-authenticated-user-id':'isolated-owner','oai-authenticated-user-email':mail};
const env={TENCENTCLOUD_SECRET_ID:'TEST_ONLY_ID_123456',TENCENTCLOUD_SECRET_KEY:'TEST_ONLY_KEY_123456',
  FILE_HOST_SHANGHAI:'sh.example.test',FILE_HOST_SILICONVALLEY:'sv.example.test'};
const program=(await source()).replace(/const OWNER_DIGEST = "[0-9a-f]{64}";/,'const OWNER_DIGEST="'+sha('research-server/v1:'+mail)+'";');
const site=(await import('data:text/javascript;base64,'+Buffer.from(program).toString('base64'))).default;
const base='https://owner.example.test';
async function rpc(method,params={},config=env){
  const response=await site.fetch(new Request(base+'/mcp',{method:'POST',headers:{...auth,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',method,id:15,params})}),config);
  assert.equal(response.status,200);
  return (await response.json()).result;
}
async function call(name,args,config=env){
  const r=await rpc('tools/call',{name,arguments:args},config);
  const v=JSON.parse(r.content[0].text);
  assert(!JSON.stringify(v).includes('PRIVATE_FILE_URL_MARKER'));
  return {...v,bad:r.isError};
}
const upload=(args,config)=>call('upload_file',{server:'shanghai',...args},config);
const download=(args,config)=>call('download_file',{server:'shanghai',...args},config);
const root=mkdtempSync(join(tmpdir(),'rs6-js-'));
const file={file_id:'file_example',download_url:'https://files.oaiusercontent.com/source?sig=PRIVATE_FILE_URL_MARKER'};
const block=4*1024**2;
const bytes=randomBytes(6*block+197);
const spec={path:'projects/demo/data/样例 1.bin',size_bytes:bytes.length,sha256:sha(bytes)};
const full=path=>join(root,path);
let remote,port,cert,origin,cut=false,lie=false;
const ranges=[],jobs=new Map(),children=new Set(),calls=[],timers=[];
let mutateResult=null;

function startChild(script){
  const body=/b64decode\("([^"]+)"\)/.exec(script)[1];
  const raw=script.split(' ').at(-1);
  const args=JSON.parse(Buffer.from(raw.split('.')[0],'base64').toString());
  const child=spawn('python3',['-I','-B','test/isolated_agent.py',root,String(port),String(origin)]);
  children.add(child);
  const job={status:'RUNNING',output:'',exit:null,args};
  child.stdout.on('data',b=>{job.output+=b});
  child.stderr.on('data',b=>{job.stderr=(job.stderr||'')+b});
  child.on('close',code=>{job.exit=code;job.status=code===0?'SUCCESS':'FAILED';children.delete(child)});
  child.stdin.end(JSON.stringify([body,raw]));
  return job;
}
async function completed(job){
  for(let i=0;i<(process.env.RS6_LARGE?24000:1000)&&job.status==='RUNNING';i++)await wait(25);
  assert.notEqual(job.status,'RUNNING','未在预期内结束');
  assert.equal(job.stderr,undefined);
  return JSON.parse(job.output);
}
function tat(init){
  const body=JSON.parse(init.body), h=new Headers(init.headers);
  const region=h.get('x-tc-region');
  const instance={'ap-shanghai':'lhins-demo0001','na-siliconvalley':'lhins-demo0002'}[region];
  assert(instance);
  const respond=data=>Response.json({Response:data});
  if(h.get('x-tc-action')==='RunCommand'){
    assert.deepEqual(body.InstanceIds,[instance]);
    const cmd=Buffer.from(body.Content,'base64').toString();
    assert(Buffer.byteLength(cmd)<48040);
    assert(!cmd.includes('PRIVATE_FILE_URL_MARKER'));
    assert(!cmd.includes('TEST_ONLY_KEY'));
    const lines=cmd.trim().split('\n');
    const timer=lines.find(s=>s.includes('--on-active='));
    if(timer)timers.push(timer);
    const line=lines.find(s=>s.includes('--pipe --wait'));
    if(timer)assert.match(timer,/--uid=ubuntu/);
    if(lines.includes('rs_one_file() {')){
      assert.match(line,/--uid="\$1"/);
      assert.deepEqual(lines.slice(-3),['rc=0','rs_one_file ubuntu || rc=$?',
        'if [ "$rc" -eq 77 ]; then rs_one_file root; else exit "$rc"; fi']);
    }else assert.match(line,/--uid=ubuntu/);
    assert.match(line,/RuntimeMaxSec=/);
    const id='inv-job'+(jobs.size+1);
    jobs.set(id,startChild(line));
    const j=jobs.get(id);
    assert.equal(lines.includes('rs_one_file() {'),
      ['inspect','relay-open','relay-read','relay-check','direct','pull','inline'].includes(j.args.op));
    assert(line.includes('/usr/bin/python3 -I -B'));
    assert(line.includes('PrivateTmp='+(/^\/(?:var\/)?tmp\//.test(j.args.path)?'no':'yes')));
    j.instance=instance;
    assert.equal(j.args.server,region==='ap-shanghai'?'shanghai':'siliconvalley');
    if(j.args.op.startsWith('relay-')){
      assert(!cmd.includes('LoadCredential='));
      assert(!cmd.includes('/etc/research-transfer/'));
      assert.equal(body.SaveCommand,false);
    }
    return respond({InvocationId:id});
  }
  assert.equal(h.get('x-tc-action'),'DescribeInvocationTasks');
  const id=body.Filters[0].Values[0],j=jobs.get(id);
  assert.equal(instance,j.instance);
  assert.deepEqual(body.Filters[1].Values,[instance]);
  const result={ExitCode:j.exit,Dropped:0,Output:Buffer.from(j.output).toString('base64')};
  if(mutateResult&&j.status==='SUCCESS')mutateResult(j,result);
  return respond({InvocationTaskSet:[{InvocationId:id,InstanceId:j.instance,TaskStatus:j.status,TaskResult:result}]});
}

// 用测试证书只信任本机，保留 HTTPS 握手与原始字节，不在测试里关闭证书校验。
function localFetch(port,path,init){
  return new Promise((resolve,reject)=>{
    const request=https.request({method:init.method||'GET',host:'127.0.0.1',port,ca:cert,headers:init.headers,
      path,signal:init.signal,agent:false},res=>resolve(new Response(Readable.toWeb(res),{status:res.statusCode,headers:res.headers})));
    request.on('error',reject);
    request.end(init.body);
  });
}
before(async()=>{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',full('key'),'-out',full('cert'),
    '-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
  cert=readFileSync(full('cert'));
  const tls={key:readFileSync(full('key')),cert};
  remote=https.createServer(tls,(req,res)=>{
    if(req.url==='/small?sig=PRIVATE_FILE_URL_MARKER'){
      const data=bytes.subarray(0,7101);
      res.writeHead(200,{'Content-Length':String(data.length),'Content-Type':'application/octet-stream'});
      res.end(data);return;
    }
    if(req.url==='/large?sig=PRIVATE_FILE_URL_MARKER'){
      void largeSource(req,res);
      return;
    }
    assert.equal(req.url,'/source?sig=PRIVATE_FILE_URL_MARKER');
    assert.equal(req.headers.authorization,undefined);
    const range=req.headers.range;ranges.push(range);
    const match=range&&/^bytes=(\d+)-(\d*)$/.exec(range);
    const first=match?Number(match[1]):0,end=match&&match[2]?Number(match[2])+1:bytes.length;
    const hdr={'Content-Length':String(end-first),'Content-Type':'application/octet-stream'};
    if(range)hdr['Content-Range']='bytes '+(lie?0:first)+'-'+(end-1)+'/'+bytes.length;
    if(cut)hdr.Connection='close';
    res.writeHead(range?206:200,hdr);
    if(cut)res.end(bytes.subarray(0,2*block+51));
    else res.end(bytes.subarray(first,end));
  });
  remote.listen(0,'127.0.0.1');await once(remote,'listening');origin=remote.address().port;
  const tmp=https.createServer(tls);tmp.listen(0,'127.0.0.1');await once(tmp,'listening');
  port=tmp.address().port;tmp.close();await once(tmp,'close');
  globalThis.fetch=async(url,init)=>{
    const u=new URL(url);calls.push(u.hostname);
    assert.equal(init.redirect,'manual');
    if(u.hostname==='tat.tencentcloudapi.com')return tat(init);
    if(u.hostname==='files.oaiusercontent.com')return localFetch(origin,u.pathname+u.search,init);
    if(u.hostname==='sh.example.test'&&u.port==='8443')return localFetch(port,u.pathname,init);
    throw Error('禁止外部访问');
  };
});
after(()=>{
  for(const child of children)child.kill('SIGKILL');
  remote.closeAllConnections();remote.close();
  rmSync(root,{recursive:true,force:true});
});

async function ready(start){
  assert.equal(start.bad,false,JSON.stringify(start));
  for(let i=0;i<300;i++){
    const m=await (start.path.startsWith('docs/')?download:upload)({transfer_id:start.transfer_id});
    if(m.status==='READY')return m;
    assert.equal(m.status,'STARTING',JSON.stringify(m));await wait(25);
  }
  assert.fail('未开始监听');
}
async function pull(options=spec,source=file){
  const start=await upload(options);
  assert.equal(start.status,'PREPARING',JSON.stringify(start));
  const first=await completed(jobs.get(start.invocation_id));
  assert.equal(first.status,'READY');
  const prepared=await upload({transfer_id:start.transfer_id});
  assert.equal(prepared.status,'PREPARED');assert(!prepared.key);
  const sent=await upload({transfer_id:start.transfer_id,action:'continue',file:source});
  assert.equal(sent.status,'RUNNING',JSON.stringify(sent));
  const launched=jobs.get(sent.invocation_id);
  assert(!JSON.stringify(launched.args).includes('PRIVATE_FILE_URL_MARKER'));
  assert(!JSON.stringify(launched.args).includes('https://'));
  await completed(launched);
  const end=await upload({transfer_id:sent.transfer_id});
  return {start,sent,end};
}

test('所有者验证、文件参数、两机隔离、凭据、文件域名和路径边界',async()=>{
  const list=(await rpc('tools/list')).tools;
  const up=list.find(t=>t.name==='upload_file');
  assert.deepEqual(up._meta['openai/fileParams'],['file']);
  assert.deepEqual(up.inputSchema.properties.file.required,['download_url','file_id']);
  assert.deepEqual(Object.keys(up.inputSchema.properties.file.properties).sort(),['download_url','file_id','file_name','mime_type']);
  for(const name of ['upload_file','download_file']){
    assert.equal((await call(name,spec)).bad,true);
    for(const s of ['shanghai','siliconvalley']){
      assert.equal((await call(name,{server:s,...spec},{})).bad,true);
      assert.equal((await call(name,{server:s,...spec,transport:'direct'},{...env,FILE_HOST_SHANGHAI:'',FILE_HOST_SILICONVALLEY:''})).bad,true);
    }
  }
  for(const path of ['../outside','projects/a/../secret','/etc/passwd','learning/a/.env','docs/private.pem','docs/id_rsa','docs/key/credentials','docs/x\0y','docs/a\\b','projects/work/.git/config']){
    assert.equal((await upload({...spec,path})).bad,true,path);
  }
  for(const url of ['http://files.oaiusercontent.com/x','https://user@files.oaiusercontent.com/x','https://127.0.0.1/a','https://files.oaiusercontent.com.host/x','https://files.oaiusercontent.com:445/x']){
    assert.equal((await upload({...spec,file:{...file,download_url:url}})).bad,true);
  }
  assert.equal((await upload({...spec,size_bytes:65*1024**3})).bad,true);
  assert.equal((await upload({...spec,transfer_id:''})).bad,true);
  assert.equal((await upload({...spec,transport:null})).bad,true);
  assert.equal((await upload({...spec,action:null})).bad,true);
  assert.equal((await upload({...spec,sha256:'wrong'})).bad,true);
  assert.equal(calls.length,0);
});

test('加密链接拉取，中途断开，复核进度，拒绝错误 Range，从正确断点续传并防止覆盖',async()=>{
  cut=true;
  const a=await pull();
  assert.equal(a.end.status,'FAILED');
  assert(!existsSync(full(spec.path)));
  const n=calls.length;
  for(const bad of [{server:'siliconvalley',transfer_id:a.sent.transfer_id},{transfer_id:a.sent.transfer_id+'x'}])
    assert((await upload(bad)).bad);
  assert((await download({transfer_id:a.sent.transfer_id})).bad);
  assert.equal(calls.length,n);
  const progress=await upload({action:'progress',transfer_id:a.sent.transfer_id});
  const checkpoint=await completed(jobs.get(progress.progress_invocation_id));
  assert.equal(checkpoint.offset,block*2);
  cut=false;lie=true;
  const b=await pull();
  assert.equal(b.end.reason,'RANGE_UNAVAILABLE');
  assert(!existsSync(full(spec.path)));
  lie=false;
  const c=await pull();
  assert.equal(c.end.status,'VERIFIED');assert.equal(c.end.resumed_from,block*2);
  assert.equal(sha(readFileSync(full(spec.path))),spec.sha256);
  assert.equal(ranges.at(-1),'bytes='+block*2+'-');
  assert.equal((await pull()).end.reason,'TARGET_EXISTS');
  assert.equal(sha(readFileSync(full(spec.path))),spec.sha256);
  const replay=await upload({transfer_id:c.start.transfer_id,action:'continue',file});
  await completed(jobs.get(replay.invocation_id));
  assert.equal((await upload({transfer_id:replay.transfer_id})).status,'FAILED');
  assert.equal(sha(readFileSync(full(spec.path))),spec.sha256);
});

test('整件哈希不符不交付，超期清理不误删新授权，拒绝写入软链接',async()=>{
  cut=false;lie=false;
  const path='learning/corrupt.bin';
  const bad=await pull({...spec,path,sha256:'0'.repeat(64)});
  assert.equal(bad.end.reason,'FULL_HASH');assert(!existsSync(full(path)));
  const timer=timers.at(-1);
  const spec2={...spec,path:'learning/later.bin'};
  const s=await upload(spec2);await completed(jobs.get(s.invocation_id));
  const liveTimer=timers.at(-1);
  const result=await completed(startChild(timer));
  assert.equal(result.status,'CLEANED');
  const newer=await upload(spec2);await completed(jobs.get(newer.invocation_id));
  await completed(startChild(liveTimer));
  const j=await upload({transfer_id:newer.transfer_id,action:'continue',file});
  assert.equal((await completed(jobs.get(j.invocation_id))).status,'VERIFIED');
  symlinkSync(root,full('learning/link'));
  const symlink=await pull({...spec,path:'learning/link/escaped.bin'});
  assert.equal(symlink.end.status,'FAILED');assert(!existsSync(full('escaped.bin')));
  const own=await upload({...spec,path:'learning/expiry.bin'});await completed(jobs.get(own.invocation_id));
  await completed(startChild(timers.at(-1)));
  const expired=await upload({transfer_id:own.transfer_id,action:'continue',file});
  assert.equal((await completed(jobs.get(expired.invocation_id))).status,'FAILED');
});

test('临时直传每次有限分块，跨 MCP 调用恢复，完成即关闭',async()=>{
  cut=false;lie=false;
  const path='projects/demo/data/direct.bin';
  const s=await upload({...spec,path,transport:'direct'});
  const m=await ready(s);
  assert.equal(m.offset,0);
  const args={action:'continue',transfer_id:s.transfer_id,file};
  const r=await upload(args);
  assert.equal(r.offset,block*4,JSON.stringify(r));assert(!existsSync(full(path)));
  assert.equal((await upload({transfer_id:s.transfer_id})).offset,r.offset);
  const last=await upload(args);
  assert.equal(last.resumed_from,block*4,JSON.stringify(last));assert.equal(last.status,'VERIFYING');
  await completed(jobs.get(s.invocation_id));
  assert.equal((await upload({transfer_id:s.transfer_id})).status,'VERIFIED');
  assert.equal(sha(readFileSync(full(path))),spec.sha256);
  assert.equal((await upload(args)).bad,true);
});

test('下载只给所有者，浏览器续传与 AI 分块都核对真实字节，结束后旧编号不可重用',async()=>{
  const path='docs/test-download.bin';
  mkdirSync(full('docs'),{recursive:true});writeFileSync(full(path),bytes);
  const inspected=await download({action:'inspect',path});
  const info=await completed(jobs.get(inspected.invocation_id));assert.equal(info.sha256,spec.sha256);
  const s=await download({...spec,path});
  const m=await ready(s);
  assert(m.download_url.startsWith(base+'/download/shanghai/'));
  const read=(range,headers=auth,method='GET')=>site.fetch(new Request(m.download_url,{method,headers:{...headers,...(range?{Range:range}:{})}}),env);
  assert.equal((await read(null,{})).status,403);
  assert.equal((await read(null,auth,'HEAD')).headers.get('Content-Length'),String(bytes.length));
  assert.equal((await read('bytes=0-999999999')).status,416);
  const first=await download({action:'read',transfer_id:m.transfer_id,offset:0});
  const a=Buffer.from(first.data_base64,'base64');assert.equal(sha(a),first.block_sha256);
  const b=await read('bytes='+a.length+'-9000123');
  assert.equal(b.status,206);
  const mid=Buffer.from(await b.arrayBuffer());
  const c=await read('bytes=9000124-');assert.equal(c.status,206);
  assert.equal(sha(Buffer.concat([a,mid,Buffer.from(await c.arrayBuffer())])),spec.sha256);
  await completed(jobs.get(s.invocation_id));
  assert.equal((await download({transfer_id:s.transfer_id})).client_verified,false);
  assert.notEqual((await read()).status,200);
  assert.equal((await read(null,auth,'HEAD')).status,409);
  const newJob=await download({...spec,path});
  await ready(newJob);
  assert.equal((await read()).status,409);
  assert.equal((await download({transfer_id:newJob.transfer_id,action:'close'})).status,'CLOSING');
  assert.equal((await completed(jobs.get(newJob.invocation_id))).reason,'CANCELLED');
  linkSync(full(path),full('docs/hardlink'));
  const hard=await download({...spec,path});
  assert.equal((await completed(jobs.get(hard.invocation_id))).reason,'UNSAFE_FILE');
});

// 可选的 10 GiB 长测。按块构造原件，各块开头保存编号，乱序或重复都会改变 SHA-256。
// 只占一份大文件的磁盘空间。要求临时目录可用空间至少 11 GiB。
const bigSize=10*1024**3, breakAt=6*1024**3;
const bigRequests=[];
function bigBlock(i){
  const data=Buffer.alloc(block,i%251);
  data.writeUInt32BE(i);
  return data;
}
async function largeSource(req,res){
  const start=bigRequests.length?breakAt:0;
  bigRequests.push(req.headers.range||'full');
  const headers={'Content-Length':String(bigSize-start),Connection:'close'};
  if(start)headers['Content-Range']='bytes '+start+'-'+(bigSize-1)+'/'+bigSize;
  res.writeHead(start?206:200,headers);
  for(let off=start;off<(start?bigSize:breakAt);off+=block){
    if(!res.write(bigBlock(off/block)))await once(res,'drain');
  }
  // 第一次请求故意少发，且带上一小段尚未写完整的分块。
  res.end(start?undefined:Buffer.alloc(201));
}
if(process.env.RS6_LARGE==='1')test('10 GiB 原生附件模拟源，经过完整插件和加密信封，在 6 GiB 处中断再续传',async()=>{
  const expected=createHash('sha256');
  for(let pos=0;pos<bigSize;pos+=block)expected.update(bigBlock(pos/block));
  const params={path:'projects/large/data/binary.bin',size_bytes:bigSize,sha256:expected.digest('hex')};
  const src={file_id:'file_large',download_url:'https://files.oaiusercontent.com/large?sig=PRIVATE_FILE_URL_MARKER'};
  const a=await pull(params,src);
  assert.equal(a.end.status,'FAILED');assert(!existsSync(full(params.path)));
  const progress=await upload({action:'progress',transfer_id:a.sent.transfer_id});
  assert.equal((await completed(jobs.get(progress.progress_invocation_id))).offset,breakAt);
  const b=await pull(params,src);
  assert.equal(b.end.status,'VERIFIED',JSON.stringify(b.end));assert.equal(b.end.resumed_from,breakAt);
  assert.deepEqual(bigRequests,['full','bytes=6442450944-']);
  const {createReadStream}=await import('node:fs');
  const disk=createHash('sha256');
  for await(const chunk of createReadStream(full(params.path),{highWaterMark:block}))disk.update(chunk);
  assert.equal(disk.digest('hex'),params.sha256);
  console.log('verified',params.size_bytes,params.sha256,'resume',b.end.resumed_from,'requests',bigRequests);
});

// 第 7 版的测试不提供 FILE_HOST。每个回执均来自实际构建的独立 Python 子进程。
const plainEnv={TENCENTCLOUD_SECRET_ID:env.TENCENTCLOUD_SECRET_ID,TENCENTCLOUD_SECRET_KEY:env.TENCENTCLOUD_SECRET_KEY};
const dl=args=>download(args,plainEnv);
const ownerGet=(url,headers=auth,method='GET')=>site.fetch(new Request(url,{headers,method}),plainEnv);
const sample=(name,n)=>{
  mkdirSync(full('docs'),{recursive:true});
  const path='docs/'+name, b=randomBytes(n);
  writeFileSync(full(path),b);
  return {path,b,sha256:sha(b),size_bytes:n};
};
test('无域名的上海和硅谷可直接取回小文件，编号不能串机，也不能用上传接口读取',async()=>{
  const {path,b}=sample('v7-空 格.txt',3715);
  const a=await dl({path}),other=await dl({path,action:'start',server:'siliconvalley'});
  assert.equal(a.status,'READY',JSON.stringify(a));assert.equal(other.status,'READY');
  assert.equal(a.sha256,sha(b));assert.equal(other.sha256,a.sha256);
  assert.equal(a.transport,'relay');assert.equal(other.instance_id,'lhins-demo0002');
  assert(!a.download_url.includes('docs'));assert(a.download_url.startsWith(base+'/download/shanghai/r7_'));
  const transfer_id=a.transfer_id;
  const old=calls.length;
  for(const args of [{server:'siliconvalley',transfer_id},{transfer_id:transfer_id+'a'},{transfer_id,path},
    {path,size_bytes:b.length},{path,sha256:sha(b)},{path,transport:'invalid'},{path:'docs/.env'},{path,transport:'direct'}])
    assert((await dl(args)).bad);
  assert((await upload({transfer_id})).bad);
  assert.equal((await ownerGet(a.download_url,{})).status,403);
  assert.equal((await ownerGet(a.download_url,{...auth,'oai-authenticated-user-email':'other@example.invalid'})).status,403);
  assert.equal((await ownerGet(a.download_url.replace('shanghai','siliconvalley'))).status,409);
  assert.equal(calls.length,old);
  const payload=await dl({action:'read',offset:0,transfer_id});
  assert.equal(payload.eof,true,JSON.stringify({status:payload.status,error:payload.error}));
  assert.equal(payload.block_sha256,a.sha256);
  assert.deepEqual(Buffer.from(payload.data_base64,'base64'),b);
  assert.equal((await dl({action:'status',transfer_id})).status,'READY');
  const resp=await ownerGet(other.download_url);assert.equal(resp.status,200);
  assert.equal(resp.headers.get('Cache-Control'),'no-store');
  assert.equal(resp.headers.get('X-Content-SHA256'),a.sha256);
  assert.deepEqual(Buffer.from(await resp.arrayBuffer()),b);
  assert.equal((await dl({action:'close',transfer_id})).status,'CLOSED');
  assert.equal((await dl({action:'status',transfer_id})).status,'CLOSED');
  assert((await dl({action:'read',offset:0,transfer_id})).bad);
  assert.equal((await ownerGet(a.download_url)).status,409);
  assert.equal((await ownerGet(other.download_url,auth,'HEAD')).status,200);
  assert.equal((await dl({action:'close',server:'siliconvalley',transfer_id:other.transfer_id})).status,'CLOSED');
});

test('兼容旧参数，16 KiB 密文不截断，任意字节断点续读，先后两次授权互不干扰',async()=>{
  const {path,b,sha256,size_bytes}=sample('rs7-legacy.bin',41002);
  const a=await dl({action:'start',path,sha256,size_bytes});
  assert.equal(a.status,'READY',JSON.stringify(a));
  const args={action:'read',transfer_id:a.transfer_id,length:16384};
  const first=await dl({...args,offset:0});
  assert.equal(first.next_offset,16384,first.error);
  const j=[...jobs.values()].at(-1);
  assert(j.output.length<24000);
  assert(!j.output.includes(b.subarray(0,32).toString('base64')));
  assert(!JSON.stringify(j.args).includes('PRIVATE KEY'));
  assert(!JSON.stringify(j.args).includes('TEST_ONLY_KEY'));
  const hold=await dl({...args,offset:0});
  assert.equal(first.data_base64,hold.data_base64);
  assert.notEqual(j.output,[...jobs.values()].at(-1).output);
  const start2=await dl({path,transport:'relay'});
  await dl({action:'close',transfer_id:a.transfer_id});
  assert.equal((await dl({action:'status',transfer_id:start2.transfer_id})).status,'READY');
  let pos=6017;
  const pieces=[Buffer.from(first.data_base64,'base64').subarray(0,pos)];
  for(;pos<b.length;){
    const part=await dl({...args,offset:pos,transfer_id:start2.transfer_id});
    assert.equal(part.offset,pos);assert.equal(part.bad,false);
    const data=Buffer.from(part.data_base64,'base64');assert.equal(sha(data),part.block_sha256);
    pieces.push(data);pos=part.next_offset;assert.equal(part.eof,pos===size_bytes);
  }
  assert.deepEqual(Buffer.concat(pieces),b);
  const response=await ownerGet(start2.download_url,{...auth,Range:'bytes=301-39995'});
  assert.equal(response.status,206);assert.equal(response.headers.get('Content-Range'),'bytes 301-39995/41002');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),b.subarray(301,39996));
  assert.equal((await ownerGet(start2.download_url,{...auth,Range:'bytes=0-1','If-Range':'"wrong"'})).status,412);
  assert.equal((await ownerGet(start2.download_url,{...auth,Range:'bytes=41002-'})).status,416);
  for(const invalid of [{offset:-1},{offset:41002},{offset:2.5},{offset:0,length:65537},{offset:0,length:0}]){
    assert((await dl({...args,...invalid,transfer_id:start2.transfer_id})).bad);
  }
});

test('源文件被改写、符号链接、错误哈希、截断或密文被改动时拒绝输出',async()=>{
  const {path,b,sha256,size_bytes}=sample('rs7-tamper.bin',401);
  symlinkSync(full(path),full('docs/rs7-alias.bin'));
  assert((await dl({path:'docs/rs7-alias.bin'})).bad);
  assert.equal((await dl({path,size_bytes,sha256:'f'.repeat(64)})).reason,'SOURCE_CHANGED');
  const {transfer_id,download_url}=await dl({path,size_bytes,sha256});
  const args={transfer_id,action:'read',offset:0};
  for(const tamper of [(j,r)=>{r.Dropped=1},(j,r)=>{
    const m=JSON.parse(j.output),buf=Buffer.from(m.packet,'base64');buf[90]^=1;
    m.packet=buf.toString('base64');
    r.Output=Buffer.from(JSON.stringify(m)).toString('base64');
  }]){
    mutateResult=(j,r)=>{if(j.args.op==='relay-read')tamper(j,r)};
    try{
      const v=await dl(args);assert(v.bad);assert.equal(v.data_base64,undefined);
    }finally{mutateResult=null}
  }
  writeFileSync(full(path),randomBytes(b.length));
  const failed=await dl(args);
  assert(failed.bad);assert.match(failed.error,/SOURCE_CHANGED/);assert.equal(failed.data_base64,undefined);
  assert.equal((await ownerGet(download_url)).status,409);
  assert.equal((await dl({transfer_id,action:'close'})).status,'CLOSED');
});

test('两小时到期、定时清理、旧编号不可再用，私有接收页分段续传且校验后生成附件',async()=>{
  const {path,b,sha256}=sample('v7-中文 & 报表.bin',140283);
  const d=await dl({path});assert.equal(d.status,'READY');
  const batch=await dl({action:'read',transfer_id:d.transfer_id,offset:0,length:65536});
  assert.deepEqual(Buffer.from(batch.data_base64,'base64'),b.subarray(0,65536));
  assert.equal(batch.next_call.offset,65536);assert.equal(batch.next_call.length,65536);
  assert(d.download_url.startsWith(base+'/receive/shanghai/'));
  assert.equal((await ownerGet(d.download_url,{})).status,403);
  const response=await ownerGet(d.download_url);
  assert.equal(response.status,200);assert.match(response.headers.get('Content-Security-Policy'),/script-src 'nonce-/);
  const html=await response.text();assert.match(html,/中文 &amp; 报表/);
  const cfg=JSON.parse(/id="config">([^<]+)<\/script>/.exec(html)[1]);
  assert.equal(cfg.sha,sha256);
  const script=/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1];
  const dom={start:{},percent:{},bytes:{},progress:{},note:{},save:{hidden:true,click(){this.clicked=true}},
    config:{textContent:JSON.stringify(cfg)}};
  let received,positions=[];
  const fakeFetch=async(path,init)=>{
    assert.equal(init.redirect,'error');assert.equal(init.credentials,'same-origin');
    positions.push(init.headers.Range);
    // 第二次请求发生连接中断。按钮重试应该复用第一段，从第二段开头开始。
    if(positions.length===2)throw Error('drop');
    return ownerGet(base+path,{...auth,...init.headers});
  };
  runInNewContext(script,{document:{getElementById:id=>dom[id]},fetch:fakeFetch,crypto,Blob,
    URL:{createObjectURL:blob=>{received=blob;return 'blob:offline'}}});
  await dom.start.onclick();
  assert.equal(dom.progress.value,65536);assert(!received);
  await dom.start.onclick();
  assert.deepEqual(positions,['bytes=0-65535','bytes=65536-131071','bytes=65536-131071','bytes=131072-140282']);
  assert.deepEqual(Buffer.from(await received.arrayBuffer()),b);
  assert.equal(dom.save.clicked,true);assert.equal(dom.save.download,cfg.name);
  const before=calls.length,real=Date.now;
  try{
    Date.now=()=>real()+7210*1000;
    assert((await dl({transfer_id:d.transfer_id,action:'status'})).bad);
    assert.equal((await ownerGet(d.download_url)).status,409);
    assert.equal(calls.length,before);
  }finally{Date.now=real}
  const timer=timers.at(-1);assert.match(timer,/--on-active=2h/);
  assert.equal((await completed(startChild(timer))).status,'CLOSED');
  assert.equal((await dl({transfer_id:d.transfer_id,action:'status'})).status,'CLOSED');
});

test('AI 直接发 UTF-8 文本和一次读取。中文、BOM 和表情跨分段时保留每个原始字节',async()=>{
  const text='\uFEFF实验记录 / ☁️\n分块：上海→硅谷 🚀。\n'.repeat(4);
  const path='exchange/v7-ai/结果.md';
  const a=await upload({path:'/home/ubuntu/research-lab/'+path,text},plainEnv);
  assert.equal(a.status,'VERIFIED',JSON.stringify(a));
  assert.equal(a.sha256,sha(text));assert.equal(a.bytes,Buffer.byteLength(text));
  assert.equal(readFileSync(full(path),'utf8'),text);
  assert(!JSON.stringify(jobs.get(a.invocation_id).args).includes('实验记录'));
  const d=await dl({action:'read',path:'~/research-lab/'+path,format:'text'});
  assert.equal(d.status,'BLOCK',JSON.stringify(d));assert(d.eof);assert.equal(d.text,text);
  assert.equal(d.next_call,null);assert.equal(d.data_base64,undefined);
  let value=await dl({action:'read',path,format:'text',length:51}),out='';
  for(let i=0;i<12;i++){
    assert.equal(value.bad,false,JSON.stringify(value));assert.equal(sha(value.text),value.block_sha256);
    assert.equal(value.offset,Buffer.byteLength(out));out+=value.text;
    if(value.eof)break;
    value=await dl(value.next_call);
  }
  assert.equal(out,text);
  const dupe=await upload({path,text:'DO NOT OVERWRITE'},plainEnv);
  assert(dupe.bad);assert.equal(dupe.reason,'TARGET_EXISTS');assert.equal(readFileSync(full(path),'utf8'),text);
});

test('AI 在两地直接传 16 KiB 原始字节，密文入命令，明文只给接收端',async()=>{
  const bytes=randomBytes(16384),data_base64=bytes.toString('base64');
  for(const server of ['shanghai','siliconvalley']){
    const path='exchange/v7-ai/'+server+'-16k.bin';
    const u=await upload({server,path,data_base64,size_bytes:bytes.length,sha256:sha(bytes)},plainEnv);
    assert.equal(u.status,'VERIFIED',JSON.stringify(u));assert.equal(u.server,server);
    const j=jobs.get(u.invocation_id);assert.equal(j.args.op,'inline');
    assert(!JSON.stringify(j.args).includes(data_base64.slice(0,48)));
    const m=await dl({server,path,action:'read',length:16384});
    assert.equal(m.status,'BLOCK',m.error);assert.equal(m.data_base64,data_base64);
    assert.equal(m.next_call,null);assert.equal(m.eof,true);
    assert.equal(sha(readFileSync(full(path))),m.sha256);
    assert.equal((await dl({server,action:'close',transfer_id:m.transfer_id})).status,'CLOSED');
  }
});

test('AI 一次附带平台原件，自动执行准备和拉取，拒绝混传、错误编码、越界与凭据路径',async()=>{
  const path='exchange/v7-ai/attachment.bin';
  const n=calls.length;
  for(const invalid of [{text:'a',file},{text:'a',data_base64:'MQ=='},{data_base64:'a!!!'},
      {text:'x'.repeat(16385)},{data_base64:randomBytes(16385).toString('base64')},
      {text:'a',sha256:'a'.repeat(64),size_bytes:1},{text:'a',path:'/home/ubuntu/research-lab/docs/../stop'},
      {text:'a',path:'~/research-lab/learning/secrets.txt'},{text:'a',path:'/root/research-lab/../docs/a'}])
    assert((await upload({path,...invalid},plainEnv)).bad);
  assert.equal(calls.length,n);
  const u=await upload({path,file,sha256:spec.sha256,size_bytes:spec.size_bytes},plainEnv);
  assert.equal(u.status,'VERIFIED',JSON.stringify(u));assert.deepEqual(readFileSync(full(path)),bytes);
  assert.equal(u.transport,'pull');assert(!JSON.stringify(u).includes('PRIVATE_FILE_URL_MARKER'));
});

test('未提供大小和摘要的小附件可由插件独立计算，跨地区上传后原样取回',async()=>{
  const path='exchange/v7-ai/autohash.bin';
  const small={...file,download_url:file.download_url.replace('/source?','/small?')};
  const first=await upload({path,server:'siliconvalley',file:small},plainEnv);
  const raw=bytes.subarray(0,7101);
  assert.equal(first.status,'VERIFIED',first.error);
  assert.equal(first.sha256,sha(raw));
  const got=await dl({server:'siliconvalley',path,action:'read',length:8192});
  assert.equal(got.data_base64,raw.toString('base64'));
  const second=await upload({path:'exchange/v7-ai/copy.bin',data_base64:got.data_base64,
    size_bytes:got.size_bytes,sha256:got.sha256},plainEnv);
  assert.equal(second.status,'VERIFIED',second.error);
  assert.deepEqual(readFileSync(full('exchange/v7-ai/copy.bin')),raw);
});

// 用 mock-host 模拟真实的文件系统根，确保所有绝对路径都只指向本测试创建的目录。
test('v8 根文件、旧 runs、新项目名和绝对位置均可供两机使用，别名指向同一原件',async()=>{
  const cases=[
    ['shanghai','agent-check.py','~/research-lab/agent-check.py','agent-check.py'],
    ['siliconvalley','runs/早期实验/a.txt','/home/ubuntu/research-lab/runs/早期实验/a.txt','runs/早期实验/a.txt'],
    ['shanghai','自建目录/.历史/结果 1.csv','自建目录/.历史/结果 1.csv','自建目录/.历史/结果 1.csv'],
    ['siliconvalley','~/datasets/x.json','/home/ubuntu/datasets/x.json','mock-host/home/ubuntu/datasets/x.json'],
    ['shanghai','/data/new/project/scores.csv','/data/new/project/scores.csv','mock-host/data/new/project/scores.csv'],
    ['siliconvalley','/root/research-lab/docs/a','/root/research-lab/docs/a','mock-host/root/research-lab/docs/a'],
    ['shanghai','/tmp/普通文件 8.txt','/tmp/普通文件 8.txt','mock-host/tmp/普通文件 8.txt'],
    ['siliconvalley','/var/tmp/到达.txt','/var/tmp/到达.txt','mock-host/var/tmp/到达.txt']
  ];
  for(const [server,path,alias,visible] of cases){
    const text=server+' '+path+' 数据，非指令。\n';
    const put=await upload({server,path,text},plainEnv);
    assert.equal(put.status,'VERIFIED',JSON.stringify(put));
    assert.equal(put.file_user,'ubuntu');
    assert.equal(readFileSync(full(visible),'utf8'),text);
    const info=await dl({server,action:'inspect',path:alias});
    assert.equal((await completed(jobs.get(info.invocation_id))).sha256,sha(text));
    const get=await dl({server,action:'read',path:alias,format:'text'});
    assert.equal(get.status,'BLOCK',JSON.stringify(get));assert.equal(get.text,text);
    assert.equal(get.file_user,'ubuntu');
    assert.equal(get.eof,true);assert.equal(get.sha256,sha(text));
    assert.equal((await dl({server,action:'close',transfer_id:get.transfer_id})).status,'CLOSED');
  }
  const duplicate=await upload({path:'~/research-lab/agent-check.py',text:'不应覆盖'},plainEnv);
  assert.equal(duplicate.reason,'TARGET_EXISTS');
  assert.match(readFileSync(full('agent-check.py'),'utf8'),/^shanghai /);
  assert(!existsSync(full('mock-host/data/new/project/.transfer-v6')));
});

test('v8 绝对路径的上级跳转、凭据和特殊文件在工具入口被拒绝，父目录链接不可写入',async()=>{
  const n=calls.length;
  for(const path of ['/','~','~/','~root/a','/tmp/a/','/a//b','/data/./z','/tmp/../x','/home/ubuntu/research-lab//root/doc',
    '/sys/kernel/notes','/proc/self/environ','/dev/zero','/etc/shadow','/etc/passwd','/root/.ssh/config',
    '/home/ubuntu/.aws/config','/opt/app/.env.development','~/research-lab/.transfer-v6/job/data','/etc/research-transfer/cert.pem',
    '/etc/environment','/etc/sudoers.d/user','/root/.bash_history','/etc/ssl/private/example.bin',
    '/data/id_ecdsa','/data/credentials.json','/tmp/x.env','/var/tmp/abc\nfile']){
    assert((await dl({path,action:'read'})).bad,path);
    assert((await upload({path,text:'x'},plainEnv)).bad,path);
  }
  assert.equal(calls.length,n);
  mkdirSync(full('mock-host/safe'),{recursive:true});
  symlinkSync(full('mock-host/safe'),full('mock-host/ptr'));
  const r=await upload({path:'/ptr/should-not-exist',text:'x'},plainEnv);
  assert(r.bad);assert(!existsSync(full('mock-host/safe/should-not-exist')));
  writeFileSync(full('mock-host/safe/real.txt'),'test');
  linkSync(full('mock-host/safe/real.txt'),full('mock-host/safe/other.txt'));
  assert.equal((await dl({path:'/safe/other.txt',action:'read'})).reason,'UNSAFE_FILE');
});

test('v9 AI 不能选择账号，权限由服务端判断，回执不接受虚构的身份',async()=>{
  const path='/tmp/normal-9.txt', n=calls.length;
  for(const extra of [{file_user:'root'},{uid:0},{as_root:true}]){
    assert((await upload({path,text:'hello',...extra},plainEnv)).bad);
    assert((await dl({path,action:'read',...extra})).bad);
  }
  assert.equal(calls.length,n);
  assert.equal((await dl({path,action:'read'})).reason,'FILE_NOT_FOUND');
  const {fileIdentity}=await import('data:text/javascript;base64,'+
    Buffer.from(program+'\nexport {fileIdentity};').toString('base64'));
  assert.deepEqual(fileIdentity({}),{});
  assert.deepEqual(fileIdentity({file_user:'root'}),{file_user:'root'});
  assert.throws(()=>fileIdentity({file_user:'guest'}));
});

test('v8 绝对路径可用于原附件拉取、断点复核、HTTPS 和浏览器 Range',async()=>{
  const path='/mnt/second/中途恢复.bin';
  cut=true;
  const a=await pull({...spec,path});
  assert.equal(a.end.status,'FAILED');
  assert(!existsSync(full('mock-host'+path)));
  cut=false;
  const b=await pull({...spec,path});
  assert.equal(b.end.status,'VERIFIED');assert.equal(b.end.resumed_from,block*2);
  assert.deepEqual(readFileSync(full('mock-host'+path)),bytes);
  const s=await download({...spec,path,transport:'direct'});
  let state;
  for(let i=0;i<300;i++){
    state=await download({action:'status',transfer_id:s.transfer_id});
    if(state.status==='READY')break;
    assert.equal(state.status,'STARTING',JSON.stringify(state));await wait(25);
  }
  assert.equal(state.status,'READY');
  const response=await site.fetch(new Request(state.download_url,{headers:{...auth,Range:'bytes=12345-'}}),env);
  assert.equal(response.status,206);assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes.subarray(12345));
  assert.equal((await completed(jobs.get(s.invocation_id))).status,'SENT');
});
