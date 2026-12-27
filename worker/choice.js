// 选轮是消歧，不是授权。Sites 只提供已验证的站点用户，没有可信的聊天窗口编号。
// 因此同一用户在同一服务器、同一项目的窗口共享待选状态。账号、机器或项目不同互不影响。
// D1 仅保存范围摘要、随机批次、阶段和过期时间。实验事实仍只在目标机 handover 目录。
const choiceRule='用户本条消息已给完整服务器、项目、轮次就精确读；已有待选清单时须匹配清单。只给项目且唯一则接手。多轮只列当前页编号、轮次、状态、版本、时间、作者，停止并等用户在聊天中选择。只应用户要求翻页。禁止默认最新、推荐、按记忆推断、并行逐轮查看。用户说“选第二个”或指定完整轮次后，按该页对应项把 selection_id 与原 server、project、run 一起传给 research_context。不要展示或要求抄写内部编号，不新增审批。';
const locateRule='定位失败立即停止，子任务只向分派者回报，等用户在聊天里纠正。不得换机、猜项目、查本地或凭据、申请目录权限、重派，或用命令、日志、文件或其他通道补查。';
const choiceTTL=15*60*1000;
const choiceField={type:'string',pattern:'^sel1_[0-9a-f]{64}$',maxLength:69,
  description:'待选择时由助手按聊天选择回传当前页对应项，仅用于 context 加完整项目及轮次。一次消费，不是授权。'};
const choiceOrigin=Symbol('signed research metadata');
const choiceScope=(uid,s,p)=>sha(JSON.stringify(['tat-choice/v1',uid,s,p]));
const choiceTag=async(env,scope,batch,run)=>'sel1_'+await mac(env,'run-choice/v1',JSON.stringify([scope,batch,run]));

// 每个状态转换都是单条带条件的 SQL。即使两个请求由不同 Worker 处理，也只会有一个选项成功。
async function choiceSQL(env,sql,...args){
  try{
    const db=env.DB?.withSession?.('first-primary')??env.DB;
    return await db.prepare(sql).bind(...args).first();
  }catch{ throw new HandoffFailure('CHOICE_STATE_UNAVAILABLE') }
}
const activeChoice=(env,scope)=>choiceSQL(env,
  'SELECT batch, phase, expires FROM research_choices WHERE scope=? AND expires>?',scope,Date.now());

async function beginChoice(env,uid,req,selection){
  if(!req.project)return {};
  const scope=await choiceScope(uid,req.server,req.project);
  const nonce=crypto.randomUUID();
  const now=Date.now();
  if(!req.run&&(req.op==='context'||req.op==='list')){
    // 先占用本范围，防止列候选时并行发起 show/run。新一页将替代前页，不复用旧批次。
    const row=await choiceSQL(env,`INSERT INTO research_choices (scope,batch,phase,expires)
      VALUES (?,?,'listing',?) ON CONFLICT(scope) DO UPDATE SET batch=excluded.batch,
      phase='listing',expires=excluded.expires WHERE phase='waiting' OR expires<=?
      RETURNING batch`,scope,nonce,now+choiceTTL,now);
    requireRH(row?.batch===nonce,'CHOICE_BUSY','project');
    // 回收其他过期范围，单次有界。同步条件保证不会清除刚刚刷新的页面。
    await choiceSQL(env,'DELETE FROM research_choices WHERE scope IN (SELECT scope FROM research_choices WHERE expires<=? LIMIT 32) RETURNING scope',now);
    return {choice:'listing',nonce};
  }
  const current=await activeChoice(env,scope);
  if(selection!==undefined){
    requireRH(current?.phase==='waiting','SELECTION_EXPIRED','selection_id');
    requireRH(selection===await choiceTag(env,scope,current.batch,req.run),'SELECTION_MISMATCH','selection_id');
    // 消费时换掉整个批次。旧页包含的所有标识即刻失效。不会把 selection_id 发给 TAT。
    const won=await choiceSQL(env,`UPDATE research_choices SET phase='reading',batch=?,expires=?
      WHERE scope=? AND batch=? AND phase='waiting' AND expires>? RETURNING batch`,
      nonce,now+choiceTTL,scope,current.batch,Date.now());
    requireRH(won?.batch===nonce,'SELECTION_EXPIRED','selection_id');
    return {choice:'reading',nonce};
  }
  requireRH(!current,current?.phase==='waiting'?'SELECTION_REQUIRED':'CHOICE_BUSY','selection_id');
  return {};
}

// 绝不把云端返回的候选整条转发。即使旧适配器在一行中混入正文和引用也不允许透出。
function briefEntry(e,project){
  requireRH(obj(e)&&!e.error&&(!project||e.project===project)&&
    typeof e.project==='string'&&e.project.length<=80&&new RegExp(projectPattern).test(e.project)&&
    validRun(e.run)&&rhStates.includes(e.status)&&Number.isSafeInteger(e.revision)&&e.revision>=1&&
    typeof e.time==='string'&&/^[0-9T:.+Z-]{20,40}$/.test(e.time)&&
    typeof e.actor==='string'&&rhFields.assignee.enum.includes(e.actor),'INVALID_CANDIDATE','run');
  const {run,status,revision,time,actor}=e;
  return {...(!project?{project:e.project}:{}),run,status,revision,time,actor};
}
const clearChoice=(env,scope,meta)=>choiceSQL(env,
  'DELETE FROM research_choices WHERE scope=? AND batch=? RETURNING phase',scope,meta.nonce);

// 查询原执行号也必须走同一条回读路径。旧清单的查询不能重新激活已经用过的标识。
async function finishChoice(env,uid,p){
  const meta=p[choiceOrigin];
  if(!meta||p.running||p.status==='NOT_FOUND')return p;
  const row=p.handoff, project=meta.project;
  const scope=project&&await choiceScope(uid,meta.server,project);
  const listing=meta.op==='list'||(meta.op==='context'&&!meta.run);
  if(!p.verified||!row){
    if(meta.choice&&scope)await clearChoice(env,scope,meta);
    return p;
  }
  if(listing&&row.selection!=='SELECTED'){
    const offset=meta.offset??0,limit=meta.limit??8;
    const total=row.total;
    const stop=(code,field)=>{throw new HandoffFailure(code,field)};
    let entries;
    try{
      if(!Number.isSafeInteger(total)||total<0||!Array.isArray(row.entries)||
        (total===0&&offset!==0)||(total>0&&offset>=total))stop('PAGE_OUT_OF_RANGE','offset');
      if(row.entries.length!==Math.min(limit,total-offset))stop('INVALID_CANDIDATE','run');
      entries=row.entries.map(e=>briefEntry(e,project));
      if(new Set(entries.map(e=>JSON.stringify([e.project,e.run]))).size!==entries.length)stop('INVALID_CANDIDATE','run');
    }catch(e){
      if(meta.choice&&scope)await clearChoice(env,scope,meta);
      throw e;
    }
    const next=offset+entries.length<total?offset+entries.length:null;
    const page={entries,total,offset,limit,next_offset:next};
    const base={server:meta.server,project,operation:meta.op,workflow_version:2,format:1};
    if(project&&total>1){
      if(!meta.choice)stop('SELECTION_EXPIRED','selection_id');
      const pending=await choiceSQL(env,`UPDATE research_choices SET phase='waiting' WHERE
        scope=? AND batch=? AND phase IN ('listing','waiting') AND expires>? RETURNING expires`,
        scope,meta.nonce,Date.now());
      if(!pending)stop('SELECTION_EXPIRED','selection_id');
      for(const e of entries)e.selection_id=await choiceTag(env,scope,meta.nonce,e.run);
      // 不带 invocation、原文、推荐、任务号、证据、路径及 read_ref。按页序号由聊天端对应。
      return {...base,selection:'AMBIGUOUS_RUN',stop:true,retryable:false,next_action:'ASK_USER',
        handoff:{selection:'AMBIGUOUS_RUN',...page},notice:choiceRule};
    }
    if(meta.choice&&scope)await clearChoice(env,scope,meta);
    if(project&&total===0)return {...base,verified:false,selection:'NO_HANDOFF',handoff:{selection:'NO_HANDOFF',...page},
      error_code:'HANDOFF_NOT_FOUND',error_kind:'LOCATION',stop:true,retryable:false,next_action:'REPORT_STOP',notice:locateRule};
    if(meta.op!=='list')stop('INVALID_CANDIDATE','run');
    return {...base,handoff:page,notice:'目录仅供定位。不要用目录顺序推测实验。'};
  }
  if(scope&&['context','show'].includes(meta.op)){
    if(meta.choice)await clearChoice(env,scope,meta);
    const current=await activeChoice(env,scope);
    requireRH(!current,'SELECTION_REQUIRED','selection_id');
  }
  // 待选时照常给出已知原号的任务状态和退出码，不通过旧快照补查实验内容。
  if(scope&&['run','append'].includes(meta.op)&&await activeChoice(env,scope)){
    const {handoff,checked_artifacts,...brief}=p;
    return {...brief,details_withheld:true,snapshot_revision:handoff.revision,is_snapshot:true,current_revision:null};
  }
  return p;
}

// 请求错误、云端传输故障、成功取得的程序失败回执不能相互替代。
// isError 表示 MCP 调用出错。拿到失败回执时查询已完成，程序仍 FAILED 且 ok=false。
function stopResearch(p){
  const code=p.error_code??'TAT_TRANSPORT_ERROR';
  if(code==='DRIVE_NOT_VERIFIED'){
    const local=/^(CONTEXT_|HANDOFF_|WRONG_|UNSAFE_PATH|BAD_PATH|NOT_SINGLE_FILE)/.test(p.drive_error);
    const message=local?locateRule:'本次网盘操作未核实。保留原执行号与现场。上传可能已写入，切勿重发。';
    return {...p,ok:false,reason_code:code,error_kind:local?'LOCATION':'TRANSPORT',decision:'STOP',
      stop:true,retryable:false,next_action:'REPORT_STOP',error:code+'。'+message,notice:message};
  }
  const program=code==='PROGRAM_FAILED'&&p.operation==='run'&&p.verified===true&&p.program_state==='FAILED';
  const choice=/^(SELECTION_|CHOICE_BUSY|INVALID_SELECTION)/.test(code);
  const cloud=['SUBMISSION_UNCONFIRMED','TAT_QUERY_UNCONFIRMED','TAT_TRANSPORT_ERROR','TAT_OUTCOME_UNKNOWN',
    'OUTPUT_INCOMPLETE','MISSING_RECEIPT','READBACK_REQUIRED','UNCONFIRMED_TASK','TAT_PERMISSION_DENIED'].includes(code);
  const category=program?'PROGRAM':choice?'CHOICE':cloud?'TRANSPORT':
    code==='CHOICE_STATE_UNAVAILABLE'?'STATE':/CONFLICT|RUN_BUSY/.test(code)?'CONFLICT':
    p.field||['INVALID_INPUT','INVALID_ARGUMENT','BAD_OPERATION'].includes(code)?'INPUT':'LOCATION';
  const message=code==='TAT_PERMISSION_DENIED'?'权限不足，停止并回报。不得申请目录权限、换机或换用其他通道。':
    code==='SENSITIVE_OUTPUT'?'敏感输出已拦截，停止。':
    code==='OUTPUT_DECODE_FAILED'?'无法解码输出，原机原号核对，禁止重发。':program?'已查到失败回执。程序确实失败，禁止重新启动。':
    choice?'停在当前选择，未打开详情。等待聊天中明确选择，失效时由用户决定是否重新列出。':
    cloud?'停止，记录已知的原服务器和编号。仅按原恢复流程核实已提交任务，禁止重发。':locateRule;
  // 客户端会在 isError=true 时用 INVALID_ARGUMENT 覆盖 structuredContent.error_code。
  // 已确认的待选、拒绝或查无目标属于定位结果。调用失败仍保持 isError，并另给稳定的 reason_code。
  const decision=['SELECTION_REQUIRED','SELECTION_EXPIRED','SELECTION_MISMATCH','CHOICE_BUSY',
    'HANDOFF_NOT_FOUND','CATALOG_CHANGED','INVALID_CANDIDATE'].includes(code);
  return {...p,ok:false,error_code:code,reason_code:code,error_kind:category,stop:true,retryable:false,
    ...(decision?{decision:'STOP',status:p.status??'STOPPED'}:{}),
    next_action:choice?'ASK_USER':program?'REPORT_FAILURE':'REPORT_STOP',
    error:code+(p.field?' ('+p.field+')':'')+'。'+message,notice:message};
}
function researchException(e){
  if(e instanceof HandoffFailure)return {error_code:e.message,field:e.field,verified:false};
  if(e instanceof Failure&&e.message.includes('无法解码'))return {error_code:'OUTPUT_DECODE_FAILED',verified:false};
  if(e instanceof Failure&&e.message.includes('已拒绝输出'))return {error_code:'WRONG_TASK',verified:false};
  const denied=e instanceof Failure&&/Unauthorized|denied|AuthFailure|Forbidden|HTTP 40[13]/i.test(e.message);
  return {error_code:denied?'TAT_PERMISSION_DENIED':'TAT_TRANSPORT_ERROR',verified:false};
}
async function formatResearch(env,uid,p,query){
  const meta=p[choiceOrigin];
  // 只给签名过的科研请求作版本说明。裸命令和旧文件传输仍各自使用原协议。
  if(meta){
    try{p=await finishChoice(env,uid,p)}
    catch(e){
      // 选择失败不能连带交接正文、路径和引用；已提交时保留确切执行号。
      p={...researchException(e),operation:meta.op,project:meta.project,run:meta.run,
        invocation_id:p.invocation_id,status:p.status,exit_code:p.exit_code};
    }
  }
  if(p.error_code==='NOT_FOUND'||p.error_code==='EMPTY_HISTORY'){
    p={...p,source_code:p.error_code,error_code:'HANDOFF_NOT_FOUND'};
  }
  if(p.handoff?.revision){
    p.is_snapshot=query||p.operation==='run'||!!p.handoff.read_only_history;
    if(p.is_snapshot){
      p.snapshot_revision=p.handoff.revision;
      p.current_revision=null;
      p.revision_note='原调用返回的历史快照。当前交接版本以新一次明确定位的 research_context 为准。';
    }else p.current_revision=p.handoff.latest;
  }
  if(p.verified&&p.operation==='run'&&p.program_state){
    p.tat_exit_code=p.exit_code;
    p.program_succeeded=p.program_state==='SUCCEEDED';
    p.query_succeeded=true;
    p.ok=p.program_succeeded;
  }
  if(p.error||p.error_code)return stopResearch(p);
  if(p.status==='NOT_FOUND')return stopResearch({...p,error_code:'UNCONFIRMED_TASK'});
  if((p.running||p.status==='SUBMITTED')&&p.operation){
    p.next_action='QUERY_ORIGINAL';p.retryable=false;
  }
  return p;
}
