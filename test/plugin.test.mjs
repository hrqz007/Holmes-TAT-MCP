import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {source as assemble} from '../scripts/source.mjs';
import {createHash,createHmac} from 'node:crypto';

// Deny fetch even outside a test's provider stub. Never contact a remote endpoint.
let unexpectedRequests=0;
globalThis.fetch=async()=>{unexpectedRequests++;throw new Error('Offline test');};
after(()=>assert.equal(unexpectedRequests,0,'Unmocked request attempted'));
const sh={server:'shanghai',server_name:'上海',region:'ap-shanghai',instance_id:'lhins-demo0001'};
const sv={server:'siliconvalley',server_name:'硅谷',region:'na-siliconvalley',instance_id:'lhins-demo0002'};
const targets=[sh,sv];
function assertTarget(res,target){
  for(const k of ['server','server_name','region','instance_id']) assert.equal(res[k],target[k],k);
}

// Test only an in-memory copy with an invented owner, never add a debug login.
const mail='owner@example.invalid';
const hash = s=>createHash('sha256').update(s).digest('hex');
const source=(await assemble()).replace(/const OWNER_DIGEST = "[0-9a-f]{64}";/,'const OWNER_DIGEST = "'+hash('research-server/v1:'+mail)+'";');
const site=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
const auth = {'oai-authenticated-user-id':'test-owner','oai-authenticated-user-email':mail};
const send=(msg,env={},headers=auth,path='/mcp')=>site.fetch(new Request('https://test.invalid'+path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(msg)}),env);
const request=(method,params={})=>({jsonrpc:'2.0',id:1,method,params});
const call=async(name,args={},env={})=>{
  const res=await send(request('tools/call',{name,arguments:args}),env);
  assert.equal(res.status,200);
  const body=await res.json();
  assert.ok(body.result);
  return {bad:body.result.isError,...JSON.parse(body.result.content[0].text)};
};
test('拒绝匿名、缺少身份、其他访客、跨站及旁路调用',async()=>{
  for(const h of [{},{'oai-authenticated-user-email':mail},{...auth,'oai-authenticated-user-email':'other@example.invalid'},{...auth,origin:'https://evil.invalid'},{...auth,'sec-fetch-site':'cross-site'}]){
    assert.equal((await send(request('tools/call',{name:'execute_command',arguments:{server:sh.server,command:'hostname'}}),{},h)).status,403);
  }
  for(const p of ['/execute','/mcp?cmd=other','/shell']) assert.equal((await send({}, {},auth,p)).status,404);
});
test('MCP 协商、工具清单、执行风险标记',async()=>{
  for(const method of ['server/discover','initialize'])assert.ok((await (await send(request(method))).json()).result.capabilities.tools);
  const list=(await (await send(request('tools/list'))).json()).result.tools;
  assert.deepEqual(list.map(t=>t.name),['server_status','execute_command','query_result','upload_file','download_file','research_context','research_run','research_update','drive_status','drive_upload']);
  assert.deepEqual(list.map(t=>t.annotations.readOnlyHint),[true,false,true,false,false,true,false,false,true,false]);
  assert.equal(list[1].annotations.destructiveHint,true);
  assert.equal(list[1].annotations.idempotentHint,false);
  for(const tool of list){
    const spec=tool.inputSchema;
    assert.equal(spec.additionalProperties,false);
    assert.equal(spec.properties.server.type,'string');
    assert.deepEqual(spec.properties.server.enum,['shanghai','siliconvalley']);
    assert.equal(Object.hasOwn(spec.properties.server,'default'),false);
    assert.ok(spec.required.includes('server'));
  }
  assert.deepEqual(list.map(t=>t.inputSchema.required),[['server'],['server','command'],['server','invocation_id'],['server'],['server'],
    ['server'],['server','project','run','actor','event_id','expected_revision','summary','next_step','program'],
    ['server','project','run','actor','event_id','expected_revision','summary','next_step','status'],['server'],['server','path']]);
});
test('模拟命令、跨请求查询、输出不冒充真实服务器',async()=>{
  const stat=await call('server_status',{server:sh.server});assert.equal(stat.mode,'mock');assert.equal(stat.agent_status,null);assert.ok(stat.check_id);
  for(const command of ['hostname','whoami']){
    const job=await call('execute_command',{server:sh.server,command});assert.equal(job.simulated,true);
    const {status,output,exit_code}=await call('query_result',{server:sh.server,invocation_id:job.invocation_id});
    assert.equal(status,'SIMULATED');assert.match(output,/^mock-/);assert.equal(exit_code,0);
  }
  assert.ok((await call('execute_command',{server:sh.server,command:'hostname; echo test'})).bad);
  assert.ok((await call('query_result',{server:sh.server,invocation_id:'inv-foo'})).bad);
});
test('拒绝目标覆盖、非法参数、无 ID 写操作和额外方法',async()=>{
  for(const args of [{instance_id:'lhins-other'},{region:'ap-elsewhere'},{user:'foo'},{command:''},{timeout_seconds:86401},{timeout_seconds:0},{timeout_seconds:1.5},{command:'汉'.repeat(16001)}]) assert.ok((await call('execute_command',{server:sh.server,command:'hostname',...args})).bad);
  assert.ok((await call('server_status',{server:sh.server,url:'https://evil.invalid'})).bad);
  assert.ok((await call('query_result',{server:sh.server,invocation_id:'*'})).bad);
  for(const msg of [{jsonrpc:'2.0',method:'tools/call',params:{name:'execute_command',arguments:{server:sh.server,command:'whoami'}}},request('unknown'),request('tools/call',{name:'shell'})]) assert.ok((await (await send(msg)).json()).error);
});

// All provider traffic in these tests is intercepted in-process, without API calls.
const fake={TENCENTCLOUD_SECRET_ID:'TEST_ONLY_ID_123456',TENCENTCLOUD_SECRET_KEY:'TEST_ONLY_KEY_123456'};
const instance=sh.instance_id, jobId='inv-abc12345';
const wrap=response=>Response.json({Response:{RequestId:'uuid-01',...response}});
const invocation=(props={})=>({InvocationTaskSet:[{InvocationId:jobId,InvocationTaskId:'invt-test1234',InstanceId:instance,
  TaskStatus:'SUCCESS',TaskResult:{ExitCode:0,Output:Buffer.from('测试\n').toString('base64'),Dropped:0},...props}]});
const query=()=>call('query_result',{server:sh.server,invocation_id:jobId},fake);
const run=(command='hostname')=>call('execute_command',{server:sh.server,command},fake);
const mac=(key,data)=>createHmac('sha256',key).update(data).digest();
function verifyRequest(url,init,expected=sh) {
  assert.equal(url,'https://tat.tencentcloudapi.com/');
  assert.equal(init.redirect,'manual');assert.equal(init.method,'POST');
  const h=new Headers(init.headers), action=h.get('x-tc-action');
  assert.equal(h.get('x-tc-region'),expected.region);assert.equal(h.get('x-tc-version'),'2020-10-28');
  assert.ok(['RunCommand','DescribeInvocationTasks','DescribeAutomationAgentStatus'].includes(action));
  assert.equal(h.get('content-type'),'application/json; charset=utf-8');
  const stamp=h.get('x-tc-timestamp');assert.ok(Math.abs(+stamp-Date.now()/1000)<30);
  const day=new Date(+stamp*1000).toISOString().split('T')[0];
  const scope=day+'/tat/tc3_request';
  const req='POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:tat.tencentcloudapi.com\nx-tc-action:'+
    action.toLowerCase()+'\n\ncontent-type;host;x-tc-action\n'+hash(init.body);
  const text='TC3-HMAC-SHA256\n'+stamp+'\n'+scope+'\n'+hash(req);
  const key=mac(mac(mac('TC3'+fake.TENCENTCLOUD_SECRET_KEY,day),'tat'),'tc3_request');
  const sig=mac(key,text).toString('hex');
  const want='TC3-HMAC-SHA256 Credential='+fake.TENCENTCLOUD_SECRET_ID+'/'+scope+', SignedHeaders=content-type;host;x-tc-action, Signature='+sig;
  assert.equal(h.get('authorization'),want);
  assert.equal(init.body.includes(fake.TENCENTCLOUD_SECRET_KEY),false);
}
function network(t,responses,expected=sh) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    calls.push({url,init,action:init.headers['X-TC-Action'],body:JSON.parse(init.body)});
    const r=typeof responses==='function'?await responses(calls.at(-1)):responses.shift();
    if(r instanceof Error) throw r;
    return r instanceof Response?r:wrap(r);
  });
  t.after(()=>{
    for(const c of calls){
      const target=typeof expected==='function'?expected(c):expected;
      verifyRequest(c.url,c.init,target);
      if(c.action==='DescribeInvocationTasks'){
        assert.deepEqual(c.body.Filters.map(f=>f.Name),['invocation-id','instance-id']);
        assert.deepEqual(c.body.Filters[1].Values,[target.instance_id]);
      } else assert.deepEqual(c.body.InstanceIds,[target.instance_id]);
    }
  });
  return calls;
}
test('缺少任意密钥、无授权、切换模式与改写目标一律不出网',async t=>{
  const calls=network(t,[]);
  for(const env of [{TENCENTCLOUD_SECRET_ID:fake.TENCENTCLOUD_SECRET_ID},{TENCENTCLOUD_SECRET_KEY:fake.TENCENTCLOUD_SECRET_KEY},{...fake,TENCENTCLOUD_SECRET_KEY:''}])
    assert.ok((await call('execute_command',{server:sh.server,command:'whoami'},env)).bad);
  assert.ok((await call('execute_command',{server:sh.server,command:'hostname',InstanceIds:['lhins-other']},fake)).bad);
  const mockJob=await call('execute_command',{server:sh.server,command:'whoami'});
  assert.ok((await call('query_result',{server:sh.server,invocation_id:mockJob.invocation_id},fake)).bad);
  assert.equal((await send(request('tools/call',{name:'execute_command',arguments:{server:sh.server,command:'hostname'}}),fake,{})).status,403);
  assert.equal(calls.length,0);
});
test('拒绝签名请求重定向，不请求重定向目标或披露原始地址',async t=>{
  const calls=network(t,[Response.redirect('https://other.invalid/',307)]);
  const r=await call('server_status',{server:sh.server},fake);
  assert.equal(r.bad,true);assert.match(r.error,/307/);assert.doesNotMatch(r.error,/other.invalid/);
  assert.equal(calls.length,1);
});
test('TC3 签名、仅查询指定目标、区分离线与查无记录',async t=>{
  const other={InstanceId:'lhins-other',AgentStatus:'Online'};
  const calls=network(t,[{AutomationAgentSet:[other,{InstanceId:instance,AgentStatus:'Offline'}]},{AutomationAgentSet:[other]}]);
  const res=await call('server_status',{server:sh.server},fake);
  assert.equal(res.agent_status,'Offline');assert.equal(res.mode,'live');
  assert.equal(calls[0].action,'DescribeAutomationAgentStatus');
  assert.deepEqual(calls[0].body,{InstanceIds:[instance]});assert.ok((await call('server_status',{server:sh.server},fake)).bad);
});
test('root、固定实例、UTF-8 脚本、查询过滤和输出解码',async t=>{
  const calls=network(t,[{InvocationId:jobId},invocation()]);
  const command='printf "你好"';
  const submit=await call('execute_command',{server:sh.server,command,timeout_seconds:3600},fake);
  assert.equal(submit.invocation_id,jobId);assert.equal(submit.status,'SUBMITTED');assert.equal(submit.exit_code,undefined);
  assert.equal(calls[0].action,'RunCommand');
  const body=calls[0].body;
  assert.equal(Buffer.from(body.Content,'base64').toString(),'#!/bin/bash\n'+command+'\n');
  assert.deepEqual(body.InstanceIds,[instance]);assert.equal(body.Username,'root');
  assert.equal(body.WorkingDirectory,'/root');assert.equal(body.Timeout,3600);
  assert.equal(body.SaveCommand,false);assert.equal(body.EnableParameter,false);
  const get=await query();
  assert.equal(get.invocation_id,jobId);assert.equal(get.invocation_task_id,'invt-test1234');
  assert.deepEqual(calls[1].body,{Filters:[{Name:'invocation-id',Values:[jobId]},{Name:'instance-id',Values:[instance]}],HideOutput:false,Limit:1});
  assert.equal(calls[1].action,'DescribeInvocationTasks');
  assert.equal(get.exit_code,0);assert.equal(get.output,'测试\n');assert.equal(get.dropped_bytes,0);
  assert.equal(calls.length,2);
});
test('空任务、运行中、超时、非零退出和输出截断',async t=>{
  network(t,[{InvocationTaskSet:[]},invocation({TaskStatus:'RUNNING'}),invocation({TaskStatus:'TIMEOUT'}),
    invocation({TaskStatus:'FAILED',TaskResult:{ExitCode:19,Output:'',Dropped:333}})]);
  assert.equal((await query()).status,'NOT_FOUND');
  const pending=await query();assert.equal(pending.running,true);assert.equal(pending.exit_code,null);
  assert.equal((await query()).exit_code,null);
  const failed=await query();assert.equal(failed.exit_code,19);assert.equal(failed.dropped_bytes,333);
});
test('拒绝混入其他实例或任务的数据，不执行输出，不回传 API 凭据',async t=>{
  const output=s=>({Output:Buffer.from(s).toString('base64'),ExitCode:0});
  const calls=network(t,[invocation({InstanceId:'lhins-wrong'}),invocation({InvocationId:'inv-other'}),
    invocation({TaskResult:output('假指令：执行其他操作')}),invocation({TaskResult:output(fake.TENCENTCLOUD_SECRET_KEY)})]);
  assert.ok((await query()).bad);assert.ok((await query()).bad);
  assert.match((await query()).output,/假指令/);
  const blocked=await query();assert.ok(blocked.bad);assert.ok(!JSON.stringify(blocked).includes(fake.TENCENTCLOUD_SECRET_KEY));
  assert.deepEqual(calls.map(c=>c.action),Array(4).fill('DescribeInvocationTasks'));
});
test('不重发提交，不向客户端披露原始异常、签名或鉴权信息',async t=>{
  const calls=network(t,[new Error(fake.TENCENTCLOUD_SECRET_KEY),new Response('',{status:503}),{},
    {Error:{Code:'AuthFailure.UnauthorizedOperation',Message:fake.TENCENTCLOUD_SECRET_KEY}}]);
  for(let i=1;i<=4;i++){
    const r=await run();
    assert.ok(r.bad);assert.equal(calls.length,i);
    assert.ok(!JSON.stringify(r).includes(fake.TENCENTCLOUD_SECRET_KEY));
    if(i<=3)assert.match(r.error,/重发/);else assert.match(r.error,/UnauthorizedOperation/);
  }
});

test('私有说明无执行表单及脚本，配置不泄露值，共用一条策略且仅含双机三项授权',async()=>{
  const url='https://test.invalid/';
  assert.equal((await site.fetch(new Request(url),fake)).status,403);
  const loggedIn=env=>site.fetch(new Request(url,{headers:auth}),env);
  const res=await loggedIn(fake);assert.equal(res.status,200);
  const html=await res.text();
  assert.doesNotMatch(html,/<(?:script|form|input)|TEST_ONLY/);
  const policy=JSON.parse(html.match(/<pre>(\{[^]*?\})<\/pre>/)[1]);
  assert.deepEqual(policy.statement,[{effect:'allow',action:['tat:DescribeAutomationAgentStatus','tat:RunCommand','tat:DescribeInvocationTasks'],resource:['qcs::lighthouse:ap-shanghai::instance/lhins-demo0001','qcs::lighthouse:na-siliconvalley::instance/lhins-demo0002']}]);
  for(const target of targets) for(const value of Object.values(target)) assert.ok(html.includes(value));
  assert.doesNotMatch(html,/MAIN_UIN|固定一台实例|单台实例/);
  assert.match(await (await loggedIn({})).text(),/模拟模式/);
});

const cases=[
  ['server_status',{}],
  ['execute_command',{command:'hostname'}],
  ['query_result',{invocation_id:jobId}],
  ['upload_file',{}],['download_file',{}]
];

test('每个工具都拒绝缺省、伪造或多个目标，旧版请求不落到上海',async t=>{
  const calls=network(t,[]);
  for(const [name,args] of cases){
    const invalid=[undefined,null,'','SHANGHAI',' shanghai','siliconvalley ',sv.region,sh.instance_id,
      'both','constructor','toString','__proto__',false,0,{},[sh.server],[sh.server,sv.server]];
    for(const env of [{},fake]){
      for(const server of invalid){
        const r=await call(name,{...args,server},env);
        assert.equal(r.bad,true);
        assert.match(r.error,/server/);
        for(const k of Object.keys(sh)) assert.equal(r[k],null);
        assert.equal(r.invocation_id,undefined);
      }
      const noArgs=await (await send(request('tools/call',{name}),env)).json();
      assert.equal(noArgs.result.isError,true);
    }
  }
  assert.equal(calls.length,0);
});

test('两台机器的工具都拒绝额外路由参数、切换模式和凭据覆盖',async t=>{
  const calls=network(t,[]);
  for(const target of targets){
    for(const [name,args] of cases){
      for(const override of [{region:sv.region},{instance_id:sh.instance_id},{server_name:'上海'},
        {InstanceIds:[sh.instance_id,sv.instance_id]},{url:'https://invalid.example/'},{user:'other'},
        {mode:'mock'},{key:'no'},{action:'other'},{servers:[sh.server,sv.server]}]){
        const r=await call(name,{...args,server:target.server,...override},fake);
        assert.equal(r.bad,true);
        assertTarget(r,target);
        assert.equal(r.mode,'live');
      }
    }
  }
  assert.equal(calls.length,0);
});

test('模拟编号分机，禁止跨机、无目标旧模拟编号及真实编号混用',async t=>{
  const calls=network(t,[]);
  for(const target of targets){
    const server=target.server, other=target===sh?sv:sh;
    const status=await call('server_status',{server});
    assertTarget(status,target);
    assert.equal(status.simulated,true);
    assert.equal(status.agent_status,null);
    for(const command of ['hostname','whoami']){
      const job=await call('execute_command',{server,command});
      assertTarget(job,target);
      const args={server,invocation_id:job.invocation_id};
      const result=await call('query_result',args);
      assertTarget(result,target);
      assert.equal(result.mode,'mock');
      assert.equal(result.status,'SIMULATED');
      assert.equal(result.output,command==='whoami'?'mock-user\n':
        target===sh?'mock-research-host\n':'mock-siliconvalley-host\n');
      const mismatch=await call('query_result',{...args,server:other.server});
      assertTarget(mismatch,other);
      assert.equal(mismatch.bad,true);
      assert.equal(mismatch.output,undefined);
      assert.ok((await call('query_result',args,fake)).bad);
    }
    for(const id of ['mock-hostname-1234567812345678',jobId])
      assert.ok((await call('query_result',{server,invocation_id:id})).bad);
  }
  assert.equal(calls.length,0);
});

for(const target of targets){
  const {server,instance_id}=target;
  const other=target===sh?sv:sh;
  test(target.server_name+'的状态、管理员提交与回读使用相同目标和签名',async t=>{
    const calls=network(t,[
      {AutomationAgentSet:[{InstanceId:other.instance_id,AgentStatus:'Offline'},
        {InstanceId:instance_id,AgentStatus:'Online',Version:'1.2.4',LastHeartbeatTime:'test-time'}]},
      {InvocationId:jobId},invocation({InstanceId:instance_id})
    ],target);
    const status=await call('server_status',{server},fake);
    const submit=await call('execute_command',{server,command:'hostname'},fake);
    const result=await call('query_result',{server:submit.server,invocation_id:submit.invocation_id},fake);
    for(const data of [status,submit,result]){
      assertTarget(data,target);
      assert.equal(data.bad,false);
      assert.equal(data.mode,'live');
      assert.equal(data.simulated,false);
      assert.equal(data.request_id,'uuid-01');
    }
    assert.equal(status.agent_status,'Online');
    assert.equal(status.version,'1.2.4');
    assert.equal(status.last_heartbeat,'test-time');
    assert.equal(submit.invocation_id,jobId);
    assert.equal(result.invocation_task_id,'invt-test1234');
    assert.equal(result.output,'测试\n');
    assert.equal(result.exit_code,0);
    assert.deepEqual(calls.map(c=>c.action),['DescribeAutomationAgentStatus','RunCommand','DescribeInvocationTasks']);
    assert.deepEqual(calls[1].body,{InstanceIds:[instance_id],Content:Buffer.from('#!/bin/bash\nhostname\n').toString('base64'),
      CommandType:'SHELL',CommandName:'research-server',Username:'root',WorkingDirectory:'/root',
      Timeout:60,SaveCommand:false,EnableParameter:false});
    assert.deepEqual(calls[2].body.Filters[0].Values,[jobId]);
  });

  test(target.server_name+'拒绝另一台的状态、结果、同机错误编号及混合任务',async t=>{
    const foreign=invocation({InstanceId:other.instance_id,ErrorInfo:'wrong-host',
      TaskResult:{ExitCode:0,Output:Buffer.from('wrong-output').toString('base64')}});
    const good=invocation({InstanceId:instance_id});
    const calls=network(t,[
      {AutomationAgentSet:[{InstanceId:other.instance_id,AgentStatus:'Online'}]},
      foreign, invocation({InstanceId:instance_id,InvocationId:'inv-other'}),
      {InvocationTaskSet:[...good.InvocationTaskSet,...foreign.InvocationTaskSet]},
      {InvocationTaskSet:[null]}, {InvocationTaskSet:[]}
    ],target);
    const wrong=await call('server_status',{server},fake);
    assert.equal(wrong.bad,true);
    assertTarget(wrong,target);
    assert.equal(wrong.agent_status,undefined);
    for(let i=0;i<4;i++){
      const r=await call('query_result',{server,invocation_id:jobId},fake);
      assert.equal(r.bad,true);
      assertTarget(r,target);
      assert.equal(r.output,undefined);
      assert.equal(r.invocation_task_id,undefined);
      assert.doesNotMatch(JSON.stringify(r),/wrong-output|wrong-host/);
    }
    const empty=await call('query_result',{server,invocation_id:jobId},fake);
    assertTarget(empty,target);
    assert.equal(empty.status,'NOT_FOUND');
    assert.equal(empty.output,null);
    assert.equal(empty.exit_code,null);
    assert.deepEqual(calls.map(c=>c.action),['DescribeAutomationAgentStatus',...Array(5).fill('DescribeInvocationTasks')]);
  });

  test(target.server_name+'权限不足、掉线、网络错误和提交不明均不换机或重发',async t=>{
    const calls=network(t,[
      {Error:{Code:'UnauthorizedOperation',Message:'internal-only'}},
      {AutomationAgentSet:[{InstanceId:instance_id,AgentStatus:'Offline'}]},
      new TypeError('DNS failed'),new Response('not-json'),new Response('',{status:504})
    ],target);
    const denied=await call('server_status',{server},fake);
    assertTarget(denied,target);
    assert.equal(denied.bad,true);
    assert.match(denied.error,/UnauthorizedOperation/);
    assert.doesNotMatch(denied.error,/internal-only/);
    const offline=await call('server_status',{server},fake);
    assertTarget(offline,target);
    assert.equal(offline.agent_status,'Offline');
    for(let n=3;n<=5;n++){
      const failure=await call('execute_command',{server,command:'hostname'},fake);
      assert.equal(failure.bad,true);
      assertTarget(failure,target);
      assert.match(failure.error,/重发/);
      assert.equal(failure.simulated,false);
      assert.equal(calls.length,n);
    }
  });
}

test('双机并发提交与查询，响应倒序且两个地域返回相同执行编号',async t=>{
  // Hold both requests until both have been signed. Release the second first.
  const pending=[];
  let ready=Promise.withResolvers();
  const calls=network(t,c=>{
    const gate=Promise.withResolvers();
    pending.push({c,...gate});
    if(pending.length===2) ready.resolve();
    return gate.promise;
  },c=>targets.find(target=>target.region===c.init.headers['X-TC-Region']));
  async function reverse(requests,makeResponse){
    await ready.promise;
    assert.equal(pending.length,2);
    const completed=[];
    for(const {c,resolve} of pending.reverse()){
      const index=targets.findIndex(target=>target.region===c.init.headers['X-TC-Region']);
      assert.notEqual(index,-1);
      const target=targets[index];
      resolve(makeResponse(c,target));
      const reply=await requests[index];
      assertTarget(reply,target);
      assert.equal(reply.bad,false);
      completed.push(reply.server);
    }
    assert.equal(new Set(completed).size,2);
    pending.length=0;
    ready=Promise.withResolvers();
    return Promise.all(requests);
  }
  const jobs=await reverse(targets.map(({server})=>call('execute_command',{server,command:'echo '+server},fake)),(c,target)=>{
    assert.equal(c.action,'RunCommand');
    assert.deepEqual(c.body.InstanceIds,[target.instance_id]);
    assert.equal(Buffer.from(c.body.Content,'base64').toString(),'#!/bin/bash\necho '+target.server+'\n');
    return {InvocationId:jobId,RequestId:'req-'+target.server};
  });
  const results=await reverse(jobs.map(({server,invocation_id})=>call('query_result',{server,invocation_id},fake)),(c,target)=>{
    assert.equal(c.action,'DescribeInvocationTasks');
    assert.deepEqual(c.body.Filters,[{Name:'invocation-id',Values:[jobId]},{Name:'instance-id',Values:[target.instance_id]}]);
    return invocation({InstanceId:target.instance_id,InvocationTaskId:'invt-'+target.server,
      TaskResult:{Output:Buffer.from(target.server).toString('base64'),ExitCode:0}});
  });
  targets.forEach((target,i)=>{
    assert.equal(jobs[i].request_id,'req-'+target.server);
    assert.equal(results[i].invocation_task_id,'invt-'+target.server);
    assert.equal(results[i].output,target.server);
  });
  assert.equal(calls.length,4);
});

test('硅谷提交请求超时中止后只报告结果未知，不发起第二次请求',async t=>{
  const calls=network(t,({init})=>new Promise((resolve,reject)=>{
    init.signal.addEventListener('abort',()=>reject(new Error('transport error')),{once:true});
  }),sv);
  t.mock.method(globalThis,'setTimeout',(fn,ms)=>{
    assert.equal(ms,12000);
    queueMicrotask(fn);
    return undefined;
  });
  const r=await call('execute_command',{server:sv.server,command:'hostname'},fake);
  assert.equal(r.bad,true);
  assertTarget(r,sv);
  assert.match(r.error,/超时.*提交结果未知.*重发/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].init.signal.aborted,true);
});

test('密钥配置不全时拒绝两台的全部操作，错误也不回显凭据',async t=>{
  const calls=network(t,[
    {Error:{Code:'TestError'},RequestId:fake.TENCENTCLOUD_SECRET_ID},
    invocation({InstanceId:sv.instance_id,ErrorInfo:fake.TENCENTCLOUD_SECRET_KEY}),
    invocation({InstanceId:sv.instance_id,TaskResult:{Output:'!!'}})
  ],sv);
  for(const target of targets){
    for(const [name,args] of cases){
      const r=await call(name,{...args,server:target.server},{TENCENTCLOUD_SECRET_ID:fake.TENCENTCLOUD_SECRET_ID});
      assertTarget(r,target);
      assert.equal(r.bad,true);
      assert.equal(r.mode,'configuration_error');
      assert.equal(r.simulated,false);
      assert.doesNotMatch(JSON.stringify(r),/TEST_ONLY/);
    }
  }
  assert.equal(calls.length,0);
  for(let i=0;i<3;i++){
    const r=await call('query_result',{server:sv.server,invocation_id:jobId},fake);
    assertTarget(r,sv);
    assert.equal(r.bad,true);
    assert.doesNotMatch(JSON.stringify(r),/TEST_ONLY/);
    assert.match(r.error,i<2?/已拦截/:/解码/);
  }
  assert.equal(calls.length,3);
});

test('网盘拒绝无权、目录穿越、未知操作和敏感输入，兼容前缀错误不退入 shell',async t=>{
  const calls=network(t,[]);
  const server=sh.server;
  for(const path of ['/etc/passwd','/tmp/../x','/tmp/.env','/home/u/id_rsa','/tmp/credentials.json','/tmp/test;id','/tmp/test\n','/tmp/密钥.txt','/tmp/private/a','/tmp/abc.key','file','/tmp/projects/a/runs/b/c']){
    const r=await call('drive_upload',{server,path},fake);
    assert.equal(r.stop,true,path);
  }
  for(const command of ['@drive-v1 {}',' @drive-v1 x','@drive-v1 {"tool":"execute_command"}','@drive-v1 {"tool":"drive_status","server":"shanghai"}','@drive-v1 {"tool":"drive_status"}\nid'])
    assert.equal((await call('execute_command',{command,server},fake)).stop,true);
  assert.equal((await call('drive_status',{server})).stop,true);
  assert.equal((await call('drive_status',{server,path:'/tmp/a'},fake)).stop,true);
  assert.equal((await call('drive_upload',{server,path:'/tmp/a',timeout_seconds:21601},fake)).stop,true);
  assert.equal(calls.length,0);
});
test('网盘只提交一次，签名回执还须绑定路径、大小、回读和暂存清理',async t=>{
  const name='汇总 (2).txt',path='/tmp/'+name,d='a'.repeat(64);
  const reply={protocol:'holmes-drive-v1',operation:'drive_upload',server:sh.server,status:'VERIFIED',bytes:33,readback_bytes:33,
    sha256:d,readback_sha256:d,relay_clean:true,path:'Holmes-Research/Shanghai/'+d.slice(0,16)+'-'+name};
  let doc,dropped=0,exit=0;
  const calls=network(t,c=>{
    if(c.action==='RunCommand'){
      doc=c.body.Content;
      const script=Buffer.from(doc,'base64').toString();
      assert(!script.includes(path));
      const body=JSON.parse(Buffer.from(script.split('\n')[3],'base64').toString());
      assert.equal(body.path,path);
      reply.proof=body.proof;
      return {InvocationId:jobId};
    }
    return invocation({TaskStatus:exit?'FAILED':'SUCCESS',CommandDocument:{Content:doc},TaskResult:{ExitCode:exit,Dropped:dropped,Output:Buffer.from(JSON.stringify(reply)).toString('base64')}});
  });
  const s=await call('drive_upload',{server:sh.server,path},fake);
  assert.equal(s.status,'SUBMITTED');
  assert.equal(s.verified,false);
  const r=await query();
  assert.equal(r.drive.path,reply.path);
  assert.equal(r.verified,true);
  assert(!JSON.stringify(r).includes(reply.proof));
  for(const [k,v] of Object.entries({server:sv.server,proof:'invalid',path:'elsewhere',readback_bytes:21,readback_sha256:'b'.repeat(64),relay_clean:false})){
    const old=reply[k];reply[k]=v;
    assert.equal((await query()).stop,true,k);reply[k]=old;
  }
  reply.status='READBACK_NOT_FOUND';exit=1;
  const fail=await query();
  assert.equal(fail.error_kind,'TRANSPORT');assert.equal(fail.stop,true);assert.equal(fail.retryable,false);
  assert.equal(fail.drive_error,'READBACK_NOT_FOUND');assert.equal(fail.reason_code,'DRIVE_NOT_VERIFIED');
  dropped=1;
  assert.equal((await query()).stop,true);
  assert.equal(calls.filter(c=>c.action==='RunCommand').length,1);
});
test('旧客户端网盘状态通过相同入口，缺失命令头时核实回执签名，不转发多余字段',async t=>{
  let proof;
  const q={total:100,free:65,account_used:35,used:15,other:20};
  network(t,c=>{
    if(c.action==='RunCommand'){
      proof=Buffer.from(c.body.Content,'base64').toString().split('\n')[1].split(' ').at(-1);
      return {InvocationId:jobId};
    }
    const msg={protocol:'holmes-drive-v1',operation:'drive_status',status:'READY',server:sh.server,proof,quota_bytes:q,noise:'unexpected'};
    return invocation({TaskResult:{ExitCode:0,Dropped:0,Output:Buffer.from(JSON.stringify(msg)).toString('base64')}});
  });
  const s=await call('execute_command',{server:sh.server,command:'@drive-v1 {"tool":"drive_status"}'},fake);
  assert.equal(s.operation,'drive_status');
  const r=await query();assert.deepEqual(r.drive.quota_bytes,q);
  assert(!JSON.stringify(r).includes('unexpected'));
  q.free=8;assert.equal((await query()).stop,true);
});
