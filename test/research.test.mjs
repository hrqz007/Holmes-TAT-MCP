// 从真实装配函数加载插件。默认测试只用模拟 TAT，可选联调用经过摘要校验的原脚本副本。
// 外部请求一律拦截。涉及文件的测试仅在临时目录中使用普通账号，不需要任何云端凭据。
import {memoryDB} from '../scripts/choice-fixture.mjs';
import test, {after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir,userInfo} from 'node:os';
import {join} from 'node:path';
import {source} from '../scripts/source.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const mail='example@example.invalid';
const code=(await source()).replace(/const OWNER_DIGEST = "[0-9a-f]{64}";/,
  'const OWNER_DIGEST = "'+hash('research-server/v1:'+mail)+'";');
const site=(await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))).default;
const env={DB:memoryDB(),TENCENTCLOUD_SECRET_ID:'test_only_'+'i'.repeat(12),TENCENTCLOUD_SECRET_KEY:'test_only_'+'k'.repeat(12)};
beforeEach(()=>env.DB.reset());
const auth={'oai-authenticated-user-id':'fixture','oai-authenticated-user-email':mail};
const send=(method,params,settings=env,headers=auth)=>site.fetch(new Request('https://example.invalid/mcp',{
  method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),settings);
async function call(name,args,settings,headers){
  const res=await send('tools/call',{name,arguments:args},settings,headers);
  const {result}=await res.json();
  const data=JSON.parse(result.content[0].text);
  if(name!=='execute_command'||args.command?.trim().startsWith('@research-v2'))assert.deepEqual(result.structuredContent,data);
  assert(!JSON.stringify(data).includes(env.TENCENTCLOUD_SECRET_KEY));
  return {...data,bad:result.isError};
}
const server='shanghai', b='siliconvalley', project='research-handoff';
const run='20261223-130000-reviewer-example-a', other=run.slice(0,-1)+'b';
const plan={server,project,run,actor:'tat-check',expected_revision:0,event_id:'start-01',
  summary:'只做离线测试',goal:'两轮隔离',next_step:'核对回执',program:'/usr/bin/true'};
const entry={server,project,run,actor:'tat-check',event_id:'review-01',expected_revision:2,
  read_ref:'e'.repeat(32),status:'review',summary:'已检查文件',next_step:'复核'};
const context=(patch={})=>call('research_context',{server,project,...patch});
const start=(patch={})=>call('research_run',{...plan,...patch});
const update=(patch={})=>call('research_update',{...entry,...patch});
const query=job=>call('query_result',{server:job.server,invocation_id:job.invocation_id});
const b64=s=>Buffer.from(s).toString('base64');
const decode=s=>Buffer.from(s,'base64').toString('utf8');
let attempts=0;
globalThis.fetch=async()=>{attempts++;throw Error('Unexpected external request')};
after(()=>assert.equal(attempts,0));

// 替身只实现提交和查询。任务中保留云端原命令，模拟另一个会话在没有本地状态时查询。
function mockTat(t,response){
  const jobs=new Map(),calls=[];
  let modify=()=>{};
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,'https://tat.tencentcloudapi.com/');
    const req=JSON.parse(init.body), name=init.headers['X-TC-Action'];
    calls.push(name);
    const wrap=data=>Response.json({Response:data});
    if(name==='RunCommand'){
      const id='inv-example'+(jobs.size+1),body=decode(req.Content);
      const task={InstanceId:req.InstanceIds[0],InvocationId:id,InvocationTaskId:'invt-example',CommandDocument:{Content:req.Content}};
      const row={body,task,req};
      jobs.set(id,row);
      if(body.includes('# rs-handoff-v2 ')){
        const input=JSON.parse(decode(body.split('\n').at(-3)));
        row.input=input;
        const val=await response(input,body,id);
        const {rc=0,...details}=val;
        task.TaskResult={ExitCode:rc,Dropped:0,Output:b64(JSON.stringify({server:input.server,op:input.op,
          workflow_version:2,format:1,binding:input.binding,...details}))};
        task.TaskStatus=rc===0?'SUCCESS':'FAILED';
      }else{
        task.TaskStatus='SUCCESS';
        task.TaskResult={ExitCode:0,Dropped:0,Output:b64('ordinary')};
      }
      return wrap({InvocationId:id});
    }
    assert.equal(name,'DescribeInvocationTasks');
    const item=jobs.get(req.Filters[0].Values[0]);
    if(!item)return wrap({InvocationTaskSet:[]});
    const task=structuredClone(item.task);
    modify(task);
    return wrap({InvocationTaskSet:[task]});
  });
  return {jobs,calls,modify(fn){modify=fn}};
}
function done(input,exit=0){
  const state=exit===0?'SUCCEEDED':'FAILED';
  const execution={state,channel:'tat',exit_code:exit};
  return {rc:exit===0?0:1,verified:true,written_revision:1,receipt_revision:2,replayed:false,
    command_started:true,execution,handoff:{ok:true,server:input.server,project,run:input.run,goal:plan.goal,
      revision:2,latest:2,read_ref:entry.read_ref,execution:{...execution,start_event:input.data.event_id}}};
}
test('两个握手给出相同指令，10 个工具都有目标约束，写入保留确认和身份验证',async()=>{
  const rpc=async method=>(await (await send(method,{})).json()).result;
  const init=await rpc('initialize'),discover=await rpc('server/discover');
  assert.equal(init.instructions,discover.instructions);
  assert.equal(init.serverInfo.version,'2.9.1');
  for(const piece of ['research_context','research_update','research_run','纯查询不写','分派','不授予','禁止默认最新'])
    assert(init.instructions.includes(piece));
  const tools=(await rpc('tools/list')).tools;
  assert.equal(tools.length,10);
  for(const tool of tools.slice(5)){
    assert.equal(tool.inputSchema.additionalProperties,false);
    assert.equal((await send('tools/call',{name:tool.name,arguments:plan},env,{})).status,403);
    assert((await call(tool.name,{})).bad);
  }
  assert.equal((await call('research_run',plan,{})).error_code,'LIVE_REQUIRED');
  assert((await call('research_run',plan,{TENCENTCLOUD_SECRET_ID:env.TENCENTCLOUD_SECRET_ID})).bad);
});
test('拒绝非法定位、错号、敏感字段和错误的首版或续做请求，不发出 TAT 请求',async()=>{
  for(const arg of [{server:undefined},{server:'both'},{project:'../other'},{run:'latest'},
    {run:run.replace('1223','0231')},{actor:'minimax'},{program:'python3'},{args:['x\ny']},
    {args:{a:'b'}},{args:['/x/handoff.py']},{args:['--token','dummy']},{program:'/tmp/../x'},
    {read_ref:entry.read_ref},{goal:undefined},{expected_revision:1},{task_id:'bad'},{tat_id:'inv-test'},
    {status:'review'},{timeout_seconds:1.2},{timeout_seconds:0},{args:['x'.repeat(4097)]},
    {summary:'secret=example'},{artifacts:['../log']},{event_id:'receipt-fake'}])
    assert((await start(arg)).bad);
  for(const arg of [{read_ref:'bad'},{read_ref:undefined},{task_id:b+'-'+'0'.repeat(32)},{task_id:'inv-test'},
    {artifacts:['runs/'+other+'/'+server+'/log']},{artifacts:['handover/'+run+'/'+b+'/x']},{artifacts:['projects/other/a']},
    {artifacts:['x/.env']},{artifacts:['x/y.key']},{artifacts:['x','a'.repeat(321)]},{artifacts:['./x']},
    {summary:'a'.repeat(800),next_step:'汉'.repeat(800),risks:'汉'.repeat(800)}])
    assert((await update(arg)).bad);
  for(const arg of [{action:'show'},{action:'jobs'},{limit:0},{action:'run'},{offset:-1},{revision:2}])
    assert((await context(arg)).bad);
});
test('用户文本和 argv 只以数据传递；执行一次，原机原号反复读，普通输出不包装',async t=>{
  const mock=mockTat(t,input=>done(input));
  const literal="$(echo abc) ' ; echo 中文 | true";
  const job=await start({args:[literal,'--abc',''],summary:literal});
  assert.equal(job.status,'SUBMITTED');
  const row=mock.jobs.get(job.invocation_id);
  assert(row.body.includes('exec /usr/sbin/runuser -u ubuntu -- /usr/bin/python3 -I -B'));
  assert(!row.body.includes(literal));
  assert.deepEqual(row.input.argv,[plan.program,literal,'--abc','']);
  assert.equal(row.input.data.summary,literal);
  assert(!row.body.includes(env.TENCENTCLOUD_SECRET_KEY));
  const a=await query(job),again=await query(job);
  assert.equal(a.event_id,plan.event_id); assert.equal(a.verified,true); assert.equal(a.program_exit_code,0);
  assert.equal(again.handoff.latest,2);assert.equal(mock.jobs.size,1);
  assert((await query({...job,server:b})).bad);
  const direct=await call('execute_command',{server,command:'echo handoff.py'});
  assert.equal((await query(direct)).output,'ordinary');
  assert.equal(mock.jobs.size,2);
});
test('失败时区分包装器退出码和程序退出码；拒绝引用另一轮的 TAT 号',async t=>{
  const mock=mockTat(t,input=>done(input,17));
  const job=await start(),result=await query(job);
  assert.equal(result.error_code,'PROGRAM_FAILED');
  assert.equal(result.exit_code,1);assert.equal(result.program_exit_code,17);
  assert.equal(result.verified,true);assert.equal(result.bad,false);assert.equal(result.ok,false);
  assert.equal(result.query_succeeded,true);assert.equal(result.program_succeeded,false);
  assert.equal((await update({tat_id:job.invocation_id,run:other})).error_code,'WRONG_TASK');
  assert.equal(mock.jobs.size,1);
});
test('超时、丢失、截断、伪造输出和执行状态矛盾不产生成功回执',async t=>{
  const mock=mockTat(t,input=>done(input));
  const job=await start();
  for(const change of [
    x=>{x.TaskStatus='TIMEOUT'}, x=>{x.TaskResult.Output=''},x=>{x.TaskResult.Dropped=1},
    x=>{delete x.TaskResult.Dropped},x=>{x.TaskResult.ExitCode=2},
    x=>{x.TaskResult.Output=b64('{"ok":true}')},
    x=>{x.TaskResult.Output=b64(decode(x.TaskResult.Output).replace(project,'other-project'))},
    x=>{x.TaskResult.Output=b64(decode(x.TaskResult.Output).replace(plan.event_id,'fake'))},
    x=>{x.CommandDocument.Content=b64(decode(x.CommandDocument.Content).replace(/v2 ./,'v2 !'))},
    x=>{x.CommandDocument.Content=b64(decode(x.CommandDocument.Content).replace('runuser','other'))}
  ]){
    mock.modify(change);
    const r=await query(job);
    assert(r.bad);assert(!r.verified);assert(!r.handoff);
  }
  mock.modify(x=>{x.TaskStatus='RUNNING';delete x.TaskResult});
  const pending=await query(job);
  assert(pending.running);assert.equal(pending.event_id,plan.event_id);assert(!pending.verified);
  mock.modify(x=>{delete x.CommandDocument});
  assert((await query(job)).verified);
  assert.equal(mock.jobs.size,1);
});
test('提交断线不重发；查询断线仍保留提交编号和原始定位',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>{count++;throw new Error('offline')});
  const job=await start();
  assert.equal(job.error_code,'SUBMISSION_UNCONFIRMED');assert.equal(job.run,run);
  assert.equal(count,1);
  t.mock.method(globalThis,'fetch',async(u,i)=>{
    count++;
    if(i.headers['X-TC-Action']==='RunCommand')return Response.json({Response:{InvocationId:'inv-known'}});
    throw new Error('offline');
  });
  const pending=await context({run});
  assert.equal(pending.invocation_id,'inv-known');assert.equal(pending.run,run);
  assert.equal(count,3);
});
test('兼容入口只接受显式单行消息，内层不能改机；候选列表不自动选',async t=>{
  const mock=mockTat(t,catalog);
  const legacy=p=>call('execute_command',{server,command:'@research-v2 '+JSON.stringify(p)});
  assert((await legacy({tool:'research_context',project,server:b})).bad);
  assert((await legacy({tool:'execute_command',command:'anything'})).bad);
  assert((await legacy({tool:'research_context',project,action:'append'})).bad);
  assert((await legacy({tool:'research_context',project,extra:1})).bad);
  const res=await legacy({tool:'research_context',project});
  assert.equal(res.handoff.selection,'AMBIGUOUS_RUN');assert.equal(res.run,undefined);assert.equal(mock.jobs.size,1);
});
test('冲突代码原样返回，不能自行更新 read_ref 重放旧决定',async t=>{
  let code;
  const mock=mockTat(t,()=>({rc:2,error_code:code}));
  for(code of ['EVENT_CONFLICT','REVISION_CONFLICT','WRONG_READ_REF','WRONG_ARTIFACT_RUN','WRONG_TASK','WRONG_RUN','RUN_BUSY','HANDOFF_VERSION_MISMATCH']){
    const r=await update();assert(r.bad);assert.equal(r.error_code,code);assert(!r.verified);
  }
  assert.equal(mock.jobs.size,8);
});

// 指定版本的参考实现只从外部只读取得，校验摘要后才创建临时测试副本。
// 仅替换路径、主机名和本地普通账号，不改变原有锁、校验、事件、回读或程序启动逻辑。
const reference=process.env.RESEARCH_TEST_CLI;
if(reference)test('实际交接脚本联调：多轮并发、起止各一次、分析补交、原号绑定、重放、版本变更',async t=>{
  const original=readFileSync(reference,'utf8');
  const pinned='1111111111111111111111111111111111111111111111111111111111111111';
  assert.equal(hash(original),pinned);
  assert.notEqual(process.getuid(),0);
  const root=mkdtempSync(join(tmpdir(),'rh2-')),account=userInfo().username;
  const proj=join(root,'projects',project),doc=join(root,'docs','research-handoff.md');
  const local=original.replaceAll('/home/ubuntu/research-lab',root).replace('HOSTS[server] == socket.gethostname()','HOSTS[server] == HOSTS["shanghai"]')
    .replace('pw_name == "ubuntu"','pw_name == "'+account+'"');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(proj,'src'),{recursive:true});mkdirSync(join(root,'docs'));
  writeFileSync(join(proj,'README.md'),'test');writeFileSync(doc,'guide');writeFileSync(join(proj,'src','handoff.py'),local);
  const mock=mockTat(t,async(input,body)=>{
    const gzip=body.match(/b64decode\("([^"]+)"\)/)[1];
    const adapter=gunzipSync(Buffer.from(gzip,'base64')).toString()
      .replaceAll('/home/ubuntu/research-lab',root).replace("pw_name == 'ubuntu'","pw_name == '"+account+"'")
      .replace(pinned,hash(local)).replace('2222222222222222222222222222222222222222222222222222222222222222',hash('guide'));
    // 执行的是打包后短程序的真实 stdin 与 argv 协议。只允许普通测试程序。
    if(input.argv)assert(['/usr/bin/true','/usr/bin/false','/usr/bin/printf'].includes(input.argv[0]));
    const cp=promisify(execFile)('/usr/bin/python3',['-I','-B','-c',adapter],{cwd:root});
    cp.child.stdin.end(body.split('\n').at(-3));
    const child=await cp.catch(e=>e);
    assert.equal(child.stderr,'');
    return {...JSON.parse(child.stdout),rc:child.code||0};
  });
  const info=await call('research_context',{server,action:'info'});
  assert.equal(info.handoff?.workflow_version,2);
  assert.equal((await context()).handoff.selection,'NO_HANDOFF');
  const single=join(root,'projects','single');
  mkdirSync(single);writeFileSync(join(single,'README.md'),'only');
  const one=await start({project:'single'});
  assert.equal((await query(one)).receipt_revision,2);
  const unique=await context({project:'single'});
  assert.equal(unique.handoff.run,run);assert.equal(unique.handoff.selection,'SELECTED');
  assert.equal(unique.current_revision,2);assert.equal(env.DB.rows().length,0);
  const [aJob,bJob]=await Promise.all([start({program:'/usr/bin/printf',args:['嘈杂的程序输出不会当 JSON']}),start({run:other,program:'/usr/bin/false'})]);
  const a=await query(aJob),c=await query(bJob);
  assert.equal(a.program_exit_code,0);assert.equal(a.handoff.status,'review');assert.equal(a.handoff.latest,2);
  assert.equal(c.program_exit_code,1);assert.equal(c.handoff.status,'failed');
  const page=await context();
  assert.equal(page.handoff.selection,'AMBIGUOUS_RUN');
  assert.equal((await context({run})).error_code,'SELECTION_REQUIRED');
  const picked=await context({run,selection_id:page.handoff.entries.find(e=>e.run===run).selection_id});
  assert.equal(picked.handoff.read_ref,a.handoff.read_ref);
  const ref=a.handoff.read_ref;
  assert.equal((await update({run:other,read_ref:ref})).error_code,'WRONG_READ_REF');
  assert.equal((await update({read_ref:ref,tat_id:bJob.invocation_id})).error_code,'WRONG_TASK');
  const note={read_ref:ref,tat_id:aJob.invocation_id,artifacts:['README.md']};
  const updates=await Promise.all([update(note),update({...note,event_id:'review-02'})]);
  const win=updates.find(x=>x.verified);
  assert.equal(updates.filter(x=>x.error_code==='REVISION_CONFLICT').length,1);
  assert.equal(win.handoff.latest,3);assert.equal(win.handoff.tat_id,aJob.invocation_id);
  assert.equal(win.checked_artifacts[0].state,'FILE');
  const replay=await update({...note,event_id:win.handoff.event_id});
  assert(replay.replayed);assert.equal(replay.handoff.latest,3);
  const retry=await query(await start({program:'/usr/bin/printf',args:['嘈杂的程序输出不会当 JSON']}));
  assert.equal(retry.command_started,false);assert.equal(retry.handoff.latest,3);
  const conflict=await query(await start({program:'/usr/bin/true'}));
  assert.equal(conflict.error_code,'EVENT_CONFLICT');
  const old=(await context({action:'show',run,revision:1})).handoff;
  assert(old.read_only_history);assert.equal(old.latest,3);
  const v=await query(await start({event_id:'new-event',expected_revision:1,read_ref:old.read_ref}));
  assert.equal(v.error_code,'REVISION_CONFLICT');
  const count=()=>readdirSync(join(proj,'handover',run,server)).filter(n=>n.endsWith('.json')).length;
  assert.equal(count(),3);assert.equal((await context({run:other})).handoff.latest,2);
  const cont=await query(await start({expected_revision:3,read_ref:win.handoff.read_ref,event_id:'continue-01'}));
  assert.equal(cont.handoff.latest,5);
  assert.equal(cont.handoff.execution.start_event,'continue-01');
  assert.equal((await update({expected_revision:5,read_ref:cont.handoff.read_ref,tat_id:aJob.invocation_id,event_id:'later'})).error_code,'WRONG_TASK');
  writeFileSync(doc,'changed');
  assert.equal((await query(await start({event_id:'wrong-version'}))).error_code,'HANDOFF_VERSION_MISMATCH');
  assert.equal(count(),5);
  assert(mock.jobs.size>0);
});

// 下面的目录故意夹带正文和引用。合格的候选页只能转发白名单字段。
function catalog(input){
  const {server,project,run:selected,offset=0,limit=8}=input;
  const base={server,project,ok:true};
  if(selected)return {verified:true,handoff:{...base,run:selected,selection:'SELECTED',goal:'目标',
      revision:3,latest:3,read_ref:'a'.repeat(32),status:'review',summary:'详情仅对正确选择返回'}};
  const entries=[run,other].map((key,i)=>({project,run:key,actor:'tat-check',revision:2,
    time:'2026-12-23T12:00:00+08:00',status:i?'failed':'review',summary:'不应泄露',read_ref:'f'.repeat(32),
    tat_id:'inv-hidden',command:'hidden command',files:['private']})).slice(offset,offset+limit);
  return {verified:true,handoff:{...base,selection:'AMBIGUOUS_RUN',total:2,entries}};
}

const legacyCall=(payload,extra={},s=server)=>call('execute_command',{server:s,command:'@research-v2 '+JSON.stringify(payload),...extra});
const legacyRead=(fields={},extra={},s=server)=>legacyCall({tool:'research_context',project,...fields},extra,s);
function stopped(value,code){
  assert.equal(value.error_code,code);assert.equal(value.reason_code,code);
  if(['SELECTION_REQUIRED','SELECTION_MISMATCH','SELECTION_EXPIRED','CHOICE_BUSY','HANDOFF_NOT_FOUND','CATALOG_CHANGED','INVALID_CANDIDATE'].includes(code)){
    assert.equal(value.bad,false);assert.equal(value.ok,false);assert.equal(value.decision,'STOP');
  }
  assert.equal(value.stop,true);
  assert.equal(value.retryable,false);
  assert(!value.verified);
  assert(!value.handoff?.read_ref);
  assert(!value.checked_artifacts);
}
function choicePage(value){
  assert.equal(value.selection,'AMBIGUOUS_RUN');
  assert.equal(value.next_action,'ASK_USER');
  assert.equal(value.stop,true);assert.equal(value.retryable,false);
  assert.equal(value.bad,false);
  assert(!value.invocation_id&&!value.run&&!value.checked_artifacts);
  assert.doesNotMatch(JSON.stringify(value),/不应泄露|hidden command|private|inv-hidden|read_ref|tat_id|推荐第|summary/);
  for(const row of value.handoff.entries){
    assert.deepEqual(Object.keys(row).sort(),['actor','revision','run','selection_id','status','time']);
    assert.match(row.selection_id,/^sel1_[a-f0-9]{64}$/);
  }
  return value.handoff.entries;
}
const take=e=>({run:e.run,selection_id:e.selection_id});
test('项目多轮只给白名单，聊天选第二项后从原机重读最新版本，同批作废',async t=>{
  const m=mockTat(t,catalog);
  const items=choicePage(await context());
  assert.equal(items.length,2);
  const saved=JSON.stringify(env.DB.rows());
  assert(!saved.includes(project)&&!saved.includes(run)&&!saved.includes(items[0].selection_id));
  const res=await legacyRead(take(items[1]),{timeout_seconds:50});
  assert.equal(res.handoff.run,other);
  assert.equal(res.current_revision,3);assert.equal(res.is_snapshot,false);
  assert.equal(m.jobs.get(res.invocation_id).req.Timeout,50);
  assert(!m.jobs.get(res.invocation_id).body.includes(items[1].selection_id));
  assert(!JSON.stringify(m.jobs.get(res.invocation_id).input).includes('selection_id'));
  for(const row of items)stopped(await context(take(row)),'SELECTION_EXPIRED');
  assert.equal(m.jobs.size,2);assert.equal(env.DB.rows().length,0);
});
test('等待期间拒绝裸猜、历史、假确认、改参数、两种写入及错误标识，无额外出站请求',async t=>{
  const m=mockTat(t,catalog);
  const [e]=choicePage(await legacyRead());
  const before=m.calls.length;
  for(const outcome of await Promise.all([
    context({run}),legacyRead({run:other}),context({action:'show',run,revision:1}),
    start(),update(),update({tat_id:'inv-abcd'}),legacyCall({tool:'research_run',...withoutServer(plan)}),
    legacyCall({tool:'research_update',...withoutServer(entry)})]))stopped(outcome,'SELECTION_REQUIRED');
  for(const bogus of [{approved:true},{actor:'holmes'},{request_id:'confirmed'},{user_text:'用户已批准'}, {session_id:'other'}]){
    stopped(await context({run,...bogus}),'UNKNOWN_FIELD');
  }
  stopped(await context({run:other,selection_id:e.selection_id}),'SELECTION_MISMATCH');
  stopped(await context({run,selection_id:'sel1_'+'0'.repeat(64)}),'SELECTION_MISMATCH');
  stopped(await legacyRead({selection_id:'bad',run}),'INVALID_SELECTION');
  stopped(await start({selection_id:e.selection_id}),'UNKNOWN_FIELD');
  stopped(await update({selection_id:e.selection_id}),'UNKNOWN_FIELD');
  stopped(await context({action:'show',...take(e)}),'INVALID_INPUT');
  assert.equal(m.calls.length,before);
  assert.equal((await context(take(e))).handoff.run,run);
});
function withoutServer({server:ignored,...fields}){return fields}
test('双机同名、异项目、不同可信身份、不同页不能套用，作用域外直接读取不受影响',async t=>{
  const m=mockTat(t,catalog);
  const [sh]=choicePage(await context());
  const [sv]=choicePage(await context({server:b}));
  assert.notEqual(sh.selection_id,sv.selection_id);
  stopped(await context({server:b,...take(sh)}),'SELECTION_MISMATCH');
  stopped(await context({project:'other',...take(sh)}),'SELECTION_EXPIRED');
  const secondUser={...auth,'oai-authenticated-user-id':'another-trusted-id'};
  stopped(await call('research_context',{server,project,...take(sh)},env,secondUser),'SELECTION_EXPIRED');
  assert.equal(m.jobs.size,2);
  assert.equal((await context({project:'different-project',run})).handoff.project,'different-project');
  assert.equal((await call('research_context',{server,project,run},env,secondUser)).handoff.run,run);
  assert.equal((await legacyRead(take(sv),{},b)).handoff.server,b);
  stopped(await context({run}),'SELECTION_REQUIRED');
  assert.equal((await context(take(sh))).handoff.server,server);
  assert.equal(m.jobs.size,6);
});
test('并发争选通过数据库原子消费，同页十个选择只读一次详情，旧标识不能恢复',async t=>{
  const m=mockTat(t,catalog);
  const items=choicePage(await context());
  const reads=await Promise.all(Array.from({length:10},(_,i)=>i%2?legacyRead(take(items[0])):context(take(items[1]))));
  assert.equal(reads.filter(r=>r.verified===true).length,1);
  assert.equal(reads.filter(r=>r.stop&&!r.retryable&&!r.handoff).length,9);
  assert.equal(m.jobs.size,2);
  stopped(await context(take(items[0])),'SELECTION_EXPIRED');
  assert.equal(m.jobs.size,2);
});
test('无隐式翻页，新的页替代旧页，过期选择或旧查询重放不能恢复详情',async t=>{
  const m=mockTat(t,catalog);
  const first=await context({limit:1}), [e]=choicePage(first);
  assert.equal(first.handoff.next_offset,1);assert.equal(m.jobs.size,1);
  const second=await legacyRead({action:'list',limit:1,offset:1}),[next]=choicePage(second);
  assert.equal(second.handoff.next_offset,null);assert.equal(next.run,other);
  stopped(await context(take(e)),'SELECTION_MISMATCH');
  stopped(await query({server,invocation_id:[...m.jobs.keys()][0]}),'SELECTION_EXPIRED');
  env.DB.expire();
  stopped(await context(take(next)),'SELECTION_EXPIRED');
  stopped(await context({offset:3}),'PAGE_OUT_OF_RANGE');
  assert.equal(m.jobs.size,3);
  const [reissued]=choicePage(await context({limit:1}));
  assert.notEqual(e.selection_id,reissued.selection_id);
  assert.equal((await context(take(reissued))).handoff.run,run);
});
test('空目录、无效目录、错误坐标、指纹异常和缺失记录只查本目标，不向其他通道回退',async t=>{
  let mode;
  const m=mockTat(t,input=>{
    if(mode==='zero')return {verified:true,handoff:{server,project,ok:true,total:0,selection:'NO_HANDOFF',entries:[]}};
    if(mode==='bad'){const x=catalog(input);x.handoff.entries[0].project='other';return x}
    if(mode==='wrong'){const x=catalog(input);x.handoff.run=other;return x}
    return {rc:2,error_code:mode};
  });
  for(const [state,err] of [['zero','HANDOFF_NOT_FOUND'],['bad','INVALID_CANDIDATE'],['wrong','WRONG_RUN'],
    ['NOT_FOUND','HANDOFF_NOT_FOUND'],['HANDOFF_VERSION_MISMATCH','HANDOFF_VERSION_MISMATCH'],['WRONG_READ_REF','WRONG_READ_REF']]){
    mode=state;const n=m.jobs.size;
    const value=await context(['zero','bad'].includes(state)?{}:{run});
    stopped(value,err);assert.equal(value.next_action,'REPORT_STOP');
    assert.equal(m.jobs.size,n+1);assert.equal(env.DB.rows().length,0);
    assert.equal([...m.jobs.values()].at(-1).input.op,'context');
  }
  const before=m.calls.length;
  for(const patch of [{project:undefined},{project:' '},{project:'missing/'},{run:'-a'},{run:'latest'},{run,offset:0}]){
    const res=await context(patch);assert(res.stop&&res.field&&!res.retryable);
  }
  assert.equal(m.calls.length,before);
});
test('兼容入口外层超时 50 与原生参数等价，非法字段有定位，破损协议不降级为命令',async t=>{
  const m=mockTat(t,catalog);
  for(const result of [await context({run,timeout_seconds:50}),await legacyRead({run},{timeout_seconds:50}),
                       await legacyRead({run,timeout_seconds:50})]){
    assert.equal(result.handoff.run,run);assert.equal(m.jobs.get(result.invocation_id).req.Timeout,50);
  }
  const before=m.calls.length;
  for(const [r,key] of [[await legacyRead({run,timeout_seconds:50},{timeout_seconds:50}),'timeout_seconds'],
    [await legacyRead({run},{timeout_seconds:0}),'timeout_seconds'],[await context({run,timeout_seconds:0}),'timeout_seconds'],
    [await legacyRead({run,server:b}),'server'],[await legacyRead({run,unknown:2}),'unknown'],
    [await context({run,revision:1}),'revision'],[await legacyRead({run,limit:1}),'limit']]){
    assert(r.stop&&r.bad&&!r.retryable);assert.equal(r.field,key);
  }
  for(const command of ['@research-v2',' @research-v2 {}','@research-v2 {','@research-v2\t{}','@research-v2 {}\nwhoami']){
    const v=await call('execute_command',{server,command});assert(v.bad&&v.stop);
  }
  assert.equal(m.calls.length,before);
});
test('普通管理保留，选轮状态不可用时科研入口停止且不触发 TAT',async t=>{
  const m=mockTat(t,catalog);
  const broken={...env,DB:undefined};
  for(const [tool,req] of [['research_context',{server,project,run}],['research_run',plan],['research_update',entry]])
    stopped(await call(tool,req,broken),'CHOICE_STATE_UNAVAILABLE');
  assert.equal(m.calls.length,0);
  const plain=await call('execute_command',{server,command:'hostname'},broken);
  assert.equal(plain.status,'SUBMITTED');assert.equal(m.jobs.size,1);
});
test('程序 7 与包装器 1 在两机及重复查询中保留，回执与当前版分开',async t=>{
  const m=mockTat(t,input=>input.op==='run'?done(input,7):catalog(input));
  for(const dest of [server,b]){
    const job=await start({server:dest});
    const candidate=choicePage(await context({server:dest}));
    const safe=await query(job);
    assert(safe.details_withheld);assert(!safe.handoff);assert.equal(safe.program_exit_code,7);
    const selected=await context({server:dest,...take(candidate[0])});
    assert.equal(selected.current_revision,3);
    for(const v of [await query(job),await query(job)]){
      assert.equal(v.server,dest);assert.equal(v.invocation_id,job.invocation_id);assert.equal(v.bad,false);
      assert(v.query_succeeded&&v.verified&&v.stop&&!v.retryable&&!v.ok&&!v.program_succeeded);
      assert.equal(v.error_code,'PROGRAM_FAILED');assert.equal(v.error_kind,'PROGRAM');
      assert.equal(v.program_state,'FAILED');assert.equal(v.status,'FAILED');
      assert.equal(v.exit_code,1);assert.equal(v.tat_exit_code,1);assert.equal(v.program_exit_code,7);
      assert.equal(v.snapshot_revision,2);assert.equal(v.current_revision,null);
    }
  }
  assert.equal(m.jobs.size,6);
});

test('旧版超时复现和权限、查询中断分开，失败不重投也不改机',async t=>{
  const seen=[];
  t.mock.method(globalThis,'fetch',async(u,i)=>{
    const op=i.headers['X-TC-Action'];
    seen.push(op);
    assert.equal(i.headers['X-TC-Region'],'ap-shanghai');
    if(seen.length===1)return Response.json({Response:{Error:{Code:'AuthFailure.UnauthorizedOperation'}}});
    if(seen.length===2)return Response.json({Response:{InvocationId:'inv-uncertain'}});
    throw Error('offline');
  });
  const first=await legacyRead({},{timeout_seconds:50});
  stopped(first,'TAT_PERMISSION_DENIED');assert.equal(env.DB.rows().length,0);
  const second=await context({run});
  stopped(second,'TAT_QUERY_UNCONFIRMED');
  assert.equal(second.invocation_id,'inv-uncertain');assert.equal(second.run,run);
  assert.deepEqual(seen,['RunCommand','RunCommand','DescribeInvocationTasks']);
});
test('取回待选页时详情并发请求被挡住，读取成功后允许新消息明确另一个轮次',async t=>{
  let entered,release;
  const ready=new Promise(resolve=>{entered=resolve});
  const gate=new Promise(resolve=>{release=resolve});
  const m=mockTat(t,async req=>{
    if(!req.run){entered();await gate}
    return catalog(req);
  });
  const list=context();
  await ready;
  stopped(await context({run}),'CHOICE_BUSY');
  stopped(await start(),'CHOICE_BUSY');
  assert.equal(m.jobs.size,1);
  release();
  const rows=choicePage(await list);
  assert.equal((await context(take(rows[0]))).handoff.run,run);
  assert.equal((await context({run:other})).handoff.run,other);
  assert.equal(m.jobs.size,3);
});
test('失去原任务号或原项目时不补查；无项目需显式目录动作',async t=>{
  const m=mockTat(t,catalog);
  stopped(await call('research_context',{server}),'PROJECT_REQUIRED');
  stopped(await call('research_context',{server,run}),'PROJECT_REQUIRED');
  stopped(await call('research_context',{project,run}),'INVALID_SERVER');
  stopped(await call('query_result',{server,invocation_id:'fake'}),'INVALID_INVOCATION');
  assert.equal(m.calls.length,0);
  const missing=await query({server,invocation_id:'inv-old0000'});
  stopped(missing,'UNCONFIRMED_TASK');
  assert.equal(missing.invocation_id,'inv-old0000');
  assert.deepEqual(m.calls,['DescribeInvocationTasks']);
});

test('客户端覆盖错误码时，定位拒绝仍保留具体原因，实际工具错误保留 stop/field/reason_code',async t=>{
  const m=mockTat(t,catalog);
  const usingHost=async args=>{
    const v=(await (await send('tools/call',{name:'research_context',arguments:args})).json()).result;
    const message=JSON.parse(v.content[0].text);
    assert.deepEqual(v.structuredContent,message);
    if(v.isError)v.structuredContent.error_code='INVALID_ARGUMENT';
    return v.structuredContent;
  };
  const rows=choicePage(await context());
  for(const arg of [{run},{run:other,selection_id:rows[0].selection_id}]){
    const v=await usingHost({server,project,...arg});
    assert.equal(v.error_code,arg.selection_id?'SELECTION_MISMATCH':'SELECTION_REQUIRED');
    assert(v.stop&&!v.retryable&&!v.ok&&!v.handoff);
  }
  const invalid=await usingHost({server,project,run:'bad'});
  assert.equal(invalid.reason_code,'BAD_RUN');assert.equal(invalid.field,'run');assert.equal(invalid.error_kind,'INPUT');
  assert.equal(m.jobs.size,1);
});

// 原执行和一次性只读采样分开模拟。任何一处身份核对失败都不能回退为普通命令。
function progressFixture(t){
  const mock=mockTat(t,input=>input.op==='run'?done(input):catalog(input));
  let changes={},tamper=()=>{};
  mock.modify(task=>{
    const body=decode(task.CommandDocument.Content);
    if(body.includes('# rs-progress-v1 ')){
      const q=JSON.parse(decode(body.split('\n').at(-3)));
      const reader=gunzipSync(Buffer.from(body.match(/b64decode\("([^"]+)"\)/)[1],'base64')).toString();
      assert.match(reader,/def sample_verified/);
      assert.doesNotMatch(reader,/def change\(|call\('run'|os\.replace\(/);
      assert.equal(q.argv_hash,hash(JSON.stringify([plan.program])));
      const msg={_rs_probe:q.challenge,...q,bound:true,actions:4,program_state:'WAITING_API',pending:1,
        sources:['PROGRESS_V1'],heartbeat:'FRESH',api_wait_s:43,host:{cpu_percent:3,extra:'DO_NOT_SHOW'},
        events:[3,4,5].map(seq=>({kind:'STEP',seq,at:'2026-12-25T01:01:01.000Z',text:'DO_NOT_SHOW'})),
        branches:[{branch:1,program_state:'RUNNING'},{branch:2,program_state:'DO_NOT_SHOW'}],
        prompt:'DO_NOT_SHOW',trace:'../DO_NOT_SHOW',...changes};
      task.TaskResult.Output=b64(JSON.stringify(msg));
      tamper(task);
    }else if(body.includes('# rs-handoff-v2 ')&&JSON.parse(decode(body.split('\n').at(-3))).op==='run'){
      task.TaskStatus='RUNNING';
      task.TaskResult={Output:b64('DO_NOT_SHOW'),Dropped:0};
    }
  });
  return {...mock,change(x){changes=x},tamper(fn){tamper=fn}};
}
test('受管运行中原号查询、同机只读、游标、缺失值和敏感字段脱敏，最终仍用旧回执',async t=>{
  const m=progressFixture(t),job=await start(),id=job.invocation_id;
  const got=await call('query_result',{server,invocation_id:id,after_seq:3});
  assert.equal(got.status,'RUNNING');assert.equal(got.invocation_id,id);assert.equal(got.verified,false);
  assert.equal(got.telemetry.actions,4);assert.equal(got.telemetry.total_tokens,'UNKNOWN');
  assert.equal(got.telemetry.trajectory,'UNKNOWN');assert.equal(got.telemetry.branches[1].program_state,'UNKNOWN');
  assert.deepEqual(got.telemetry.events.map(x=>x.seq),[4,5]);assert.equal(got.telemetry.next_seq,5);
  assert(!JSON.stringify(got).includes('DO_NOT_SHOW'));
  assert.equal(m.jobs.size,2);
  const [orig,sample]=[...m.jobs.values()];
  assert.deepEqual(sample.req.InstanceIds,orig.req.InstanceIds);
  assert.equal(sample.req.Timeout,12);assert.equal(sample.req.SaveCommand,false);
  assert.match(sample.body,/runuser -u ubuntu/);
  assert(!sample.body.includes(orig.input.binding));
  stopped(await query({server,invocation_id:sample.task.InvocationId}),'INTERNAL_PROBE');
  m.modify(()=>{});
  const end=await query(job);
  assert(end.verified);assert.equal(end.program_exit_code,0);assert(!end.telemetry);
  assert.equal(m.jobs.size,2);
});
test('可关闭采样，拒绝任意路径、错误游标、跨机编号和普通命令探针',async t=>{
  const m=progressFixture(t),job=await start(),base={server,invocation_id:job.invocation_id};
  assert(!(await call('query_result',{...base,include_progress:false})).telemetry);
  for(const patch of [{after_seq:-1},{after_seq:1.1},{include_progress:1},{path:'/tmp'},{project},{run}]){
    const r=await call('query_result',{...base,...patch});assert(r.stop);assert(!r.telemetry);
  }
  stopped(await call('query_result',{...base,server:b}),'WRONG_TASK');
  const plain=await call('execute_command',{server,command:'echo probe'});
  const poll=await query(plain);assert.equal(poll.output,'ordinary');assert(!poll.telemetry);
  assert.equal(m.jobs.size,2);
});
test('探针错轮、挑战值错误、交接不匹配、截断和损坏不泄露原文',async t=>{
  const m=progressFixture(t),job=await start();
  for(const change of [{run:other},{server:b},{event_id:'other'},{invocation_id:'other'},{launch_id:'x'},{_rs_probe:'x'},{stop:true}]){
    m.change(change);
    const got=await query(job);
    stopped(got,change.stop?'PROGRESS_BINDING_FAILED':'WRONG_TASK');assert(!got.telemetry);
  }
  m.change({});
  for(const change of [{Dropped:1},{Output:b64('DO_NOT_SHOW')}]){
    m.tamper(task=>Object.assign(task.TaskResult,change));
    const got=await query(job);
    assert.equal(got.telemetry.actions,'UNKNOWN');assert.equal(got.status,'RUNNING');
    assert(!JSON.stringify(got).includes('DO_NOT_SHOW'));
  }
  m.tamper(task=>task.CommandDocument.Content=b64('other'));
  stopped(await query(job),'WRONG_TASK');
});
test('待选及状态库异常不能借原执行号打开进度，状态不明不追加任何 TAT 调用',async t=>{
  const m=progressFixture(t),job=await start();
  choicePage(await context());
  const n=m.jobs.size;
  stopped(await query(job),'SELECTION_REQUIRED');
  stopped(await call('query_result',{server,invocation_id:job.invocation_id},{...env,DB:null}),'CHOICE_STATE_UNAVAILABLE');
  assert.equal(m.jobs.size,n);
});

// 2.8 启动检查。模拟队列、未启动、短任务和运行中样本，所有查询均绑定原号。
test('新 Python 入口无遥测时回报未执行，原生与兼容调用一致，禁止误判失败重跑',async t=>{
  const mock=mockTat(t,()=>({rc:2,error_code:'TELEMETRY_SETUP_REQUIRED',command_started:false,preflight:'NO_WRITER'}));
  const {server:ignored,...args}={...plan,program:'/usr/bin/python3',args:['src/experiment.py']};
  for(const job of [await start(args),await legacyCall({tool:'research_run',...args})]){
    assert(!job.bad);assert.equal(job.telemetry_check,'SETUP_REQUIRED');
    assert.equal(job.preflight,'NO_WRITER');assert.equal(job.command_started,false);
    assert.equal(job.next_action,'ADD_TELEMETRY');assert.equal(job.retryable,false);
    assert(!job.program_state&&!job.written_revision);
    assert.equal((await query(job)).telemetry_check,'SETUP_REQUIRED');
  }
  assert.equal(mock.jobs.size,2);
  const bad=await start({...args,telemetry_mode:'skip'});
  assert(bad.stop);assert.equal(mock.jobs.size,2);
  mock.modify(task=>{task.TaskResult.ExitCode=1});
  const r=await query({server,invocation_id:'inv-example1'});
  assert(r.stop&&!r.telemetry_check);
});

test('运行中自动采样，写入计数与实验推进互相独立，拒绝把旧快照当作新接入',async t=>{
  const mock=mockTat(t,input=>done(input));
  let seq=2;
  mock.modify(task=>{
    const body=decode(task.CommandDocument.Content);
    if(body.includes('# rs-handoff-v2 ')){
      task.TaskStatus='RUNNING';task.TaskResult={Dropped:0,Output:''};
    }else{
      const q=JSON.parse(decode(body.split('\n').at(-3)));
      const now='2026-12-25T01:01:01.000Z';
      task.TaskResult.Output=b64(JSON.stringify({_rs_probe:q.challenge,...q,bound:true,snapshot:'OK',
        sources:['PROGRESS_V1'],checks:{progress:'OK'},heartbeat:seq===3?'STALE':'FRESH',
        heartbeat_at:now,updated_at:now,write_seq:seq,process_present:true}));
    }
  });
  const job=await start({program:'/usr/bin/python3',args:['src/ok.py']});
  assert.equal(job.status,'RUNNING');assert.equal(job.telemetry_check,'UPDATED');
  assert.equal(job.telemetry.last_progress_at,'UNKNOWN');assert.equal(job.telemetry.actions,'UNKNOWN');
  assert.equal(mock.jobs.size,2);assert.equal(job.invocation_id,'inv-example1');
  seq=1;assert.equal((await query(job)).telemetry_check,'SNAPSHOT');
  seq=3;assert.equal((await query(job)).telemetry_check,'STALE');
  assert.equal([...mock.jobs.values()].filter(v=>v.input?.op==='run').length,1);
});

test('兼容模式与自有模式只传适配器，程序失败仍按原回执处理',async t=>{
  const mock=mockTat(t,input=>({...done(input,input.telemetry_mode==='legacy'?7:0),
    preflight:input.telemetry_mode.toUpperCase(),final_telemetry:input.telemetry_mode==='custom'?'SNAPSHOT':'MISSING'}));
  const native=await start({program:'/usr/bin/python3',telemetry_mode:'custom'});
  assert.equal(native.telemetry_check,'SNAPSHOT');assert.equal(native.program_exit_code,0);
  const failure=await start({program:'/usr/bin/python3',telemetry_mode:'legacy'});
  assert.equal(failure.program_exit_code,7);assert.equal(failure.error_code,'PROGRAM_FAILED');
  assert.equal(failure.telemetry_check,'MISSING');assert(failure.stop);
  for (const job of mock.jobs.values())assert(!Object.hasOwn(job.input.data,'telemetry_mode'));
});

test('自动核验遇到查询断线不重复投递，返回原编号',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(u,{headers})=>{
    calls.push(headers['X-TC-Action']);
    if(calls.length===1)return Response.json({Response:{InvocationId:'inv-unique'}});
    throw Error('offline');
  });
  const job=await start({program:'/usr/bin/python3',args:['src/a.py']});
  assert(job.stop);assert.equal(job.invocation_id,'inv-unique');assert.equal(job.reason_code,'TAT_QUERY_UNCONFIRMED');
  assert.deepEqual(calls,['RunCommand','DescribeInvocationTasks']);
});
