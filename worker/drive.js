// One TAT submission. The same root-owned CLI is callable by an independent HRM transport.
const driveTools=[
  {name:'drive_status',title:'查询 Google Drive 容量与通道',description:'按需检查指定服务器至 Google Drive 的链路及共享容量，单位字节。返回执行号，原机原号 query_result 查 READY。不会上传文件。'+targetRule+originRule,
   inputSchema:schema(),annotations:read},
  {name:'drive_upload',title:'将指定的服务器文件上传到 Google Drive',description:driveRule+targetRule+originRule+locateRule,
   inputSchema:schema({path:{type:'string',maxLength:4096,description:'服务器上单个普通文件的绝对路径。项目目录还须传 project、run、expected_revision、read_ref。'},
     project:rhProject,run:rhRun,expected_revision:{...rhFields.expected_revision,minimum:1,description:'同轮最新交接版本。'},read_ref:rhFields.read_ref,
     timeout_seconds:{type:'integer',minimum:1,maximum:21600,description:'TAT 执行上限，默认 3600 秒。含传输和回读。'}},['path']),
   annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true}}
];
const driveHelp={protocol:'holmes-drive-v1',status:'drive_status',upload:'drive_upload',result:'query_result',
  guide:researchHelp.guide.replace('research-handoff.md','GOOGLE_DRIVE.md'),scheduled:false,
  routes:{shanghai:'Shanghai via SiliconValley',siliconvalley:'SiliconValley direct'},notice:driveRule};
researchHelp.drive=driveHelp;
const drivePrefix='# holmes-drive-v1 ';
const driveRoot=driveHelp.guide.split('/docs/')[0]+'/projects/';
const driveSensitive=/(?:^|[._ -])(?:secrets?|credentials?|private|keys?|tokens?|passwords?|passwd|auth|oauth|cookies?|api[_-]?key|id_rsa|id_ed25519|id_ecdsa|rclone|shadow|gshadow|ssh|gnupg|holmes-relay|env)(?:[._ -]|$)|\.(?:pem|key|p12|pfx|kdbx|jks|ovpn)$|密钥|口令|密码|凭据/iu;
function drivePath(a){
  const p=a.path;
  requireRH(typeof p==='string'&&p.startsWith('/')&&encoder.encode(p).length<=4096,'BAD_PATH','path');
  const dirs=p.slice(1).split('/'),file=dirs.at(-1);
  requireRH(!/^(etc|sys|dev|proc|root|boot|run|var|usr|bin|sbin|lib|lib64)$/.test(dirs[0])&&
    dirs.every(s=>s&&!s.startsWith('.')&&!/[. ]$/.test(s)&&!/[^_\p{L}\p{N} .()@+-]/u.test(s)&&!driveSensitive.test(s))&&
    /^[_\p{L}\p{N}]/u.test(file)&&encoder.encode(file).length<=190,'UNSAFE_PATH','path');
  if(p.startsWith(driveRoot)){
    const parts=p.slice(driveRoot.length).split('/');
    requireRH(parts.length>=2&&parts[0]===a.project&&a.project.length<=80&&new RegExp(projectPattern).test(a.project),'BAD_PROJECT','project');
    requireRH(validRun(a.run)&&parts[1]!=='handover'&&(parts[1]!=='runs'||(parts.length>=4&&parts[2]===a.run)),'WRONG_RUN','run');
    requireRH(Number.isInteger(a.expected_revision)&&a.expected_revision>0&&a.expected_revision<=99999998,'CONTEXT_REQUIRED','expected_revision');
    requireRH(typeof a.read_ref==='string'&&/^[0-9a-f]{32}$/.test(a.read_ref),'CONTEXT_REQUIRED','read_ref');
  }else requireRH(!dirs.includes('projects')&&!['project','run','expected_revision','read_ref'].some(k=>Object.hasOwn(a,k)),'WRONG_PROJECT','project');
  return file;
}
async function driveCall(tool,args,env,target,uid){
  if(tool.name==='execute_command'){
    let data;
    try{data=JSON.parse(/^@drive-v1 ([^\r\n]+)$/.exec(args.command)?.[1])}catch{}
    requireRH(obj(data)&&!Object.hasOwn(data,'server')&&args.timeout_seconds===undefined,'INVALID_ARGUMENT','command');
    const {tool:name,...fields}=data;
    tool=driveTools.find(t=>t.name===name);
    requireRH(tool,'BAD_OPERATION','tool');
    args={...fields,server:target.server};
    validate(tool,args,target);
  }
  const {timeout_seconds,...request}=args;
  const op=tool.name,server=target.server;
  let file;
  if(op==='drive_upload'){
    file=drivePath(request);
    if(timeout_seconds!==undefined)requireRH(Number.isInteger(timeout_seconds)&&timeout_seconds>0&&timeout_seconds<=21600,'INVALID_TIMEOUT','timeout_seconds');
    if(request.project)await beginChoice(env,uid,{op,...request});
  }
  const token=safe64(JSON.stringify({op,server,file,nonce:crypto.randomUUID()}));
  const proof=token+'.'+await mac(env,'drive/v1',token);
  const command=drivePrefix+proof+'\nexec /usr/local/bin/holmes-drive --base64 <<\'DRIVE_INPUT\'\n'+
    text64(JSON.stringify({...request,op,proof}))+'\nDRIVE_INPUT';
  let sub;
  try{sub=await live('execute_command',{command,timeout_seconds:timeout_seconds??(file?3600:100)},env,target)}
  catch(e){return {operation:op,verified:false,error_code:researchException(e).error_code==='TAT_PERMISSION_DENIED'?'TAT_PERMISSION_DENIED':'SUBMISSION_UNCONFIRMED'}}
  return {...sub,operation:op,verified:false,notice:'仅已提交。原 server 和 invocation_id 调 query_result，检查 drive 回执。禁止重复提交。'};
}
async function readDrive(r,doc,env,target){
  let stamp,msg;
  if(typeof doc==='string'&&doc.length<=66000){
    try{const s=atob(doc),head='#!/bin/bash\n'+drivePrefix;if(s.startsWith(head))stamp=s.slice(head.length).split('\n')[0]}catch{}
  }
  if(r.output?.startsWith('{')&&r.output.includes('"holmes-drive-v1"')){
    try{msg=JSON.parse(r.output)}catch{}
  }
  if(!stamp&&(doc||!msg?.proof))return null;
  const {output,error_info,...base}=r;
  const refused=(code,detail)=>({...base,error_code:code,drive_error:detail,verified:false,operation:base.operation||'drive'});
  const proof=stamp||msg?.proof;
  const match=typeof proof==='string'&&/^([\w-]{1,1200})\.([0-9a-f]{64})$/.exec(proof);
  if(!match||await mac(env,'drive/v1',match[1])!==match[2])return stamp?refused('WRONG_TASK'):null;
  const meta=JSON.parse(new TextDecoder().decode(un64(match[1].replaceAll('-','+').replaceAll('_','/'))));
  if(meta.server!==target.server)return refused('WRONG_TASK');
  base.operation=meta.op;
  if(r.running)return {...base,verified:false};
  if(r.dropped_bytes!==0||msg?.protocol!=='holmes-drive-v1'||msg.proof!==proof||msg.server!==meta.server||msg.operation!==meta.op)
    return refused('OUTPUT_INCOMPLETE');
  if(r.status!=='SUCCESS'||r.exit_code!==0)
    return refused('DRIVE_NOT_VERIFIED',typeof msg.status==='string'&&/^[A-Z0-9_]{1,48}$/.test(msg.status)?msg.status:'UNKNOWN');
  let drive;
  if(meta.op==='drive_status'){
    const q=msg.quota_bytes;
    if(msg.status!=='READY'||!obj(q)||!['total','free','account_used'].every(k=>Number.isSafeInteger(q[k])&&q[k]>=0)||q.total-q.free!==q.account_used)
      return refused('READBACK_REQUIRED');
    drive={status:'READY',quota_bytes:Object.fromEntries(['total','free','account_used','used','other','trashed'].filter(k=>Number.isSafeInteger(q[k])&&q[k]>=0).map(k=>[k,q[k]]))};
  }else{
    const {status,path,bytes,readback_bytes,sha256,readback_sha256,relay_clean}=msg;
    const folder=meta.server==='shanghai'?'Shanghai':'SiliconValley';
    if(status!=='VERIFIED'||!Number.isSafeInteger(bytes)||bytes<0||bytes!==readback_bytes||typeof sha256!=='string'||
       !digestRE.test(sha256)||sha256!==readback_sha256||relay_clean!==true||path!=='Holmes-Research/'+folder+'/'+sha256.slice(0,16)+'-'+meta.file)
      return refused('READBACK_REQUIRED');
    drive={status,path,bytes,readback_bytes,sha256,readback_sha256,relay_clean};
  }
  return {...base,verified:true,drive,notice:meta.op==='drive_status'?'quota_bytes 是同一账户的共享空间。':'云端已回读校验。源文件保留，未设置同步或定时任务。'};
}
