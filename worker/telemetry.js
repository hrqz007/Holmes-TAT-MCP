// query_result 的内部只读扩展。没有新的 MCP 工具、路径参数、定时任务或数据库表。
const progressRule='受管实验运行中只用原 server 和 invocation_id 调 query_result。默认加一次短时只读 TAT 采样，include_progress=false 可跳过。分开报告 TAT、进程、心跳和实际推进。UNKNOWN 不算零，过期不等于失败。after_seq 只续同执行号的 next_seq。stop=true 立即停，禁止用命令或文件补查、重跑、切机或换模型。';
const progressOrigin=Symbol('verified progress request');
const progressReader='__PROGRESS_GZIP__';
const probeHeader='# rs-progress-v1 ';
const noMetric='UNKNOWN';
const progressStates='PLANNED PENDING RUNNING WAITING WAITING_API PAUSED BLOCKED SUCCEEDED COMPLETED FAILED CANCELLED TIMEOUT'.split(' ');
const progressKinds='START STEP API_START API_OK API_ERROR RATE_LIMIT TIMEOUT CHECKPOINT BRANCH_DONE END ERROR'.split(' ');
const counters='requests succeeded failed pending input_tokens output_tokens cached_tokens cache_read_tokens cache_write_tokens reasoning_tokens total_tokens budget_tokens remaining_tokens actions rate_limited timeouts other_errors'.split(' ');
const validCount=x=>Number.isSafeInteger(x)&&x>=0;
const metricNumber=(n,negative=false)=>Number.isFinite(n)&&Math.abs(n)<=Number.MAX_SAFE_INTEGER&&(negative||n>=0)?n:noMetric;
const enumMetric=(v,allowed)=>allowed.includes(v)?v:noMetric;
const utcMetric=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)&&
  Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s?s:noMetric;
function isProgressProbe(doc,out){
  try{if(typeof doc==='string'&&atob(doc.slice(0,64)).startsWith('#!/bin/bash\n'+probeHeader))return true}catch{}
  return typeof out==='string'&&out.startsWith('{"_rs_probe":');
}
function probeScript(info){
  return probeHeader+info.challenge+'\n'+
    "exec /usr/sbin/runuser -u ubuntu -- /usr/bin/python3 -I -B -c 'import gzip,base64;exec(gzip.decompress(base64.b64decode(\""+
    progressReader+"\")))' <<'TP_INPUT'\n"+text64(JSON.stringify(info))+'\nTP_INPUT';
}
// 第二道白名单。禁止把探针返回的对象直接展开到用户回复里，路径只用已验坐标拼接。
function cleanMetrics(d){
  const m={};
  for(const key of counters)m[key]=validCount(d[key])?d[key]:noMetric;
  for(const key of ['api_wait_s','api_latency_ms'])m[key]=metricNumber(d[key]);
  m.score=metricNumber(d.score,true);
  m.completed=typeof d.completed==='boolean'?d.completed:noMetric;
  m.program_state=enumMetric(d.program_state,progressStates);
  m.last_error=enumMetric(d.last_error,['RATE_LIMIT','TIMEOUT','OTHER','NETWORK','AUTH','SERVER','INVALID_RESPONSE']);
  return m;
}
function cleanProgress(data,meta,cursor){
  const d=obj(data)?data:{},h=obj(d.host)?d.host:{};
  const host={scope:'HOST',cpu_percent:h.cpu_percent<=100?metricNumber(h.cpu_percent):noMetric};
  for(const k of ['memory','swap','disk'])for(const x of ['total','used','available']){
    const key=k+'_'+x+'_bytes';
    host[key]=validCount(h[key])?h[key]:noMetric;
  }
  const rows=Array.isArray(d.branches)?d.branches.slice(0,8).filter(b=>obj(b)&&validCount(b.branch)):null;
  const branches=rows?.length?rows.map(b=>({branch:b.branch,...cleanMetrics(b)})):noMetric;
  const tasks=Array.isArray(d.task_results)?d.task_results.slice(0,8).filter(b=>obj(b)&&validCount(b.branch)):null;
  const events=Array.isArray(d.events)?d.events.slice(-12):null;
  let previous=0;
  const logs=[];
  for(const item of events??[]){
    if(!obj(item)||!validCount(item.seq)||item.seq<=previous||!progressKinds.includes(item.kind)||utcMetric(item.at)===noMetric)
      return cleanProgress({},meta,cursor);
    previous=item.seq;
    if(item.seq>cursor)logs.push({seq:item.seq,at:item.at,kind:item.kind,branch:validCount(item.branch)?item.branch:noMetric});
  }
  const sources=['PROGRESS_V1','LEGACY_PROGRESS','RESULT','LEDGER','BRANCHES'];
  const known=Array.isArray(d.sources)?sources.filter(s=>d.sources.includes(s)):[];
  const trace=enumMetric(d.trace,['trace.jsonl','trajectory.jsonl','trajectories.jsonl']);
  const dir='runs/'+meta.run+'/'+(d.layout==='SERVER'?meta.server+'/':'');
  const source_checks={};
  for(const key of ['progress','result','ledger','tasks'])
    source_checks[key]=enumMetric(d.checks?.[key],['MISSING','OK','INVALID','TOO_LARGE','UNBOUND','UNSUPPORTED','STALE','UNRECOGNIZED','TAIL_SNAPSHOT']);
  return {schema_version:1,bound:d.bound===true,source:known.length?known:noMetric,source_checks,
    binding_mode:enumMetric(d.binding_mode,['SERVER_DIRECTORY','EXPLICIT_RUN','SIGNED_RUN']),
    snapshot:enumMetric(d.snapshot,['OK','MISSING','INVALID','STALE','UNSUPPORTED','PARTIAL']),
    sampled_at:utcMetric(d.sampled_at),started_at:utcMetric(d.started_at),elapsed_s:metricNumber(d.elapsed_s),
    ...cleanMetrics(d),process_present:typeof d.process_present==='boolean'?d.process_present:noMetric,
    heartbeat_at:utcMetric(d.heartbeat_at),heartbeat:enumMetric(d.heartbeat,['FRESH','STALE']),
    last_progress_at:utcMetric(d.last_progress_at),progress_age_s:metricNumber(d.progress_age_s),
    updated_at:utcMetric(d.updated_at),branches,branches_truncated:typeof d.branches_truncated==='boolean'?d.branches_truncated:noMetric,
    task_results:tasks?.length?tasks.map(b=>({branch:b.branch,...cleanMetrics(b)})):noMetric,
    task_results_truncated:typeof d.task_results_truncated==='boolean'?d.task_results_truncated:noMetric,
    host,trajectory:trace===noMetric||!['SERVER','RUN'].includes(d.layout)?noMetric:dir+trace,
    events:events?logs:noMetric,next_seq:events?Math.max(previous,cursor):noMetric,
    log_gap:events?(events.length>0&&events[0].seq>cursor+1):noMetric};
}
async function liveProgress(p,args,env,target,uid){
  const meta=p[choiceOrigin],cursor=args.after_seq??0;
  const unknown=reason=>({...p,telemetry:{...cleanProgress({},meta,cursor),reason}});
  const halt=error_code=>stopResearch({...p,error_code});
  if(p.dropped_bytes!==0)return p.dropped_bytes>0?halt('OUTPUT_INCOMPLETE'):unknown('INCOMPLETE_METADATA');
  try{
    const scope=await choiceScope(uid,meta.server,meta.project);
    if(await activeChoice(env,scope))return halt('SELECTION_REQUIRED');
    const {server,project,run,event_id,expected_revision}=meta;
    const input={server,project,run,event_id,expected_revision,...p[progressOrigin],
      invocation_id:p.invocation_id,challenge:crypto.randomUUID()};
    const command=probeScript(input);
    requireRH(encoder.encode(command).length<=48000,'TOO_LARGE');
    const started=Date.now();
    // 一次查询至多提交一次固定探针。超时只放弃本次样本，不重试原程序。
    const probe=await live('execute_command',{command,timeout_seconds:12},env,target);
    if(probe.invocation_id===p.invocation_id)return halt('WRONG_TASK');
    const expected={[progressOrigin]:encodeScript(command)};
    for(const delay of [250,450,750,1100,1600,2000,2600]){
      if(Date.now()-started>10500)break;
      await new Promise(resolve=>setTimeout(resolve,delay));
      const r=await live('query_result',probe,env,target,expected);
      if(r.running||r.status==='NOT_FOUND')continue;
      if(r.status!=='SUCCESS'||r.exit_code!==0||r.dropped_bytes!==0||r.output.length>16000)return unknown('PROBE_INCOMPLETE');
      let msg;
      try{msg=JSON.parse(r.output)}catch{return unknown('INVALID_PROBE')}
      if(msg?._rs_probe!==input.challenge||msg.invocation_id!==input.invocation_id||msg.launch_id!==input.launch_id||
        msg.server!==server||msg.project!==project||msg.run!==run||msg.event_id!==event_id)return halt('WRONG_TASK');
      if(await activeChoice(env,scope))return halt('SELECTION_REQUIRED');
      if(msg.stop===true)return halt('PROGRESS_BINDING_FAILED');
      if(msg.bound!==true)return unknown('NO_ACTIVE_SAMPLE');
      const telemetry=cleanProgress(msg,meta,cursor);
      return {...p,telemetry,notice:'只读采样。verified 仅指最终回执。进程、心跳、上次实际推进分开判断。继续只查原机原号。'};
    }
    return unknown('PROBE_TIMEOUT');
  }catch(e){
    const code=researchException(e).error_code;
    if(['WRONG_TASK','CHOICE_STATE_UNAVAILABLE','TAT_PERMISSION_DENIED','OUTPUT_DECODE_FAILED'].includes(code))return halt(code);
    return unknown('PROBE_UNAVAILABLE');
  }
}
