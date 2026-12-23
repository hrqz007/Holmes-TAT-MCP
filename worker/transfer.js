// 这一段与 index.js 合并为同一个站点入口。没有新增后台 Worker 或数据库。
// 程序通过 TAT 派发给选定实例，原始文件不进入命令行。构建脚本在此嵌入压缩的 Python 源码。
const AGENT = "__AGENT_GZIP__";
const LIMIT = 64*1024**3, STEP = 4*1024**2;
const fileSchema = {
  type:'object',additionalProperties:false,
  properties:{download_url:{type:'string'},file_id:{type:'string'},mime_type:{type:'string'},file_name:{type:'string'}},
  required:['download_url','file_id']
};
const fileSpec = {
  path:{type:'string',description:'所选服务器的普通文件。支持绝对路径 /data/result.csv、~/notes/1.md 或相对 /home/ubuntu/research-lab/ 的 runs/test.csv。自动按需以 root 访问指定文件，回执见 file_user。禁止传凭据或链接。'},
  size_bytes:{type:'integer',minimum:1,maximum:LIMIT,description:'开始时提供真实原件字节数。'},
  sha256:{type:'string',pattern:'^[a-f0-9]{64}$',description:'开始时提供完整原件的小写 SHA-256。'},
  transfer_id:{type:'string',description:'后续操作传入上一次返回的完整编号，不跨机使用。'}
};
const fileRules='分步上传时 start 先带 path、size_bytes、sha256。后续操作要用原 server 和最新 transfer_id。连接中断时先查原任务，禁止盲目重提。'+targetRule+originRule;
const changes = {readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true};
const fileTools = [
  {name:'upload_file',title:'上传科研文件',description:'两地相同。AI 优先一次传 server、path 和 file（真实附件）、text（纯文本）或 data_base64（二进制）三选一。小附件自动核对，超过 8 MiB 的附件另带 size_bytes 与 sha256。内联文本或二进制限 16 KiB，禁止传密钥。VERIFIED 表示落盘核验成功，不覆盖。PREPARING 先查 status，PREPARED 用 continue 加原件，RUNNING 只查 status。兼容原有流程。'+fileRules,
   inputSchema:schema({...fileSpec,action:{type:'string',enum:['start','continue','status','progress','close']},
     text:{type:'string',description:'AI 生成的 UTF-8 文本。只传用户明确授权的内容，禁止传凭据。',minLength:1,maxLength:16384},
     data_base64:{type:'string',description:'无附件引用时传入小文件的标准 Base64，最多 16384 个原始字节。',minLength:4,maxLength:21848},
     file:fileSchema,transport:{type:'string',enum:['pull','direct']}}),
   _meta:{'openai/fileParams':['file']},annotations:changes},
  {name:'download_file',title:'下载科研文件',description:'AI 直接取文件优先用 action=read、server 和 path，自动核对，默认从 0 开始。明确为 UTF-8 文本可加 format=text。二进制把 data_base64 解码写临时文件，核对 block_sha256；若 eof=false 则按 next_call 续传。整件大小与 sha256 核对后才算完成，再 close。只要本人下载链接就用 start 和 path，交付链接先别 close。STARTING 只查 status，READY 后可 read。inspect 兼容旧流程。两地都可用，无须 SSH 或新端口。'+targetRule+originRule,
   inputSchema:schema({...fileSpec,action:{type:'string',enum:['inspect','start','status','read','close']},
     transport:{type:'string',enum:['relay','direct'],description:'relay 为内置加密下载，direct 仅用于已配置的专用 HTTPS 主机。'},
     format:{type:'string',enum:['base64','text'],description:'默认 base64。text 用于 AI 阅读纯 UTF-8 文本。'},
     length:{type:'integer',minimum:1,maximum:65536,description:'加密 read 默认 6144 字节。可编程客户端可用 65536 批量读取，输出受限时调小。'},
     offset:{type:'integer',minimum:0,maximum:LIMIT-1,description:'read 从这个字节位置继续。'}}),annotations:changes}
];

const check = (ok,message) => {if(!ok)throw new Failure(message)};
const bytes64 = bytes => {
  let out='';
  for(let i=0;i<bytes.length;i+=8192)out+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(out);
};
const un64 = s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const text64 = s=>bytes64(encoder.encode(s));
const safe64 = s=>text64(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const hashBlock=async bytes=>hex(await crypto.subtle.digest('SHA-256',bytes));
const digestRE=/^[0-9a-f]{64}$/;
const validSize=n=>Number.isSafeInteger(n)&&n>0&&n<=LIMIT;
const capSeconds=n=>Math.min(21600,Math.max(900,600+Math.ceil(n/262144)));
// 相对路径沿用 v7 的起点。~ 指 ubuntu 的主目录，与命令执行账号无关。
// 不调用 shell、URL 解码或路径折叠函数。先拒绝歧义输入，再去掉完整工作区前缀，
// 因而 /home/ubuntu/research-lab//data/file 不会意外变成 /data/file。
const LAB_PREFIX='/home/ubuntu/research-lab/';
function normalizePath(raw){
  check(typeof raw==='string'&&raw.length>0&&raw.length<=4096&&!raw.includes('//')&&
    (!raw.startsWith('~')||raw.startsWith('~/')),'请指定一个有效的服务器文件路径。');
  const path=raw.startsWith('~/')?'/home/ubuntu/'+raw.slice(2):raw;
  const canonical=path.startsWith(LAB_PREFIX)?path.slice(LAB_PREFIX.length):path;
  checkPath(canonical);
  return canonical;
}
function checkPath(path){
  check(typeof path==='string'&&path.length>0&&encoder.encode(path).length<=1024&&!path.startsWith('~')&&
    !path.startsWith(LAB_PREFIX)&&!/^\/(?:proc|sys)(?:\/|$)|^\/dev\/(?!shm\/)/.test(path)&&
    !/^\/etc\/(?:shadow|gshadow|passwd|group|environment)(?:-|$)|^\/etc\/(?:research-transfer|ssl\/private|sudoers(?:\.d)?)(?:\/|$)/.test(path)&&
    (path.startsWith('/')?path.slice(1):path).split('/').every(s=>s&&s.trim()===s&&s!=='.'&&s!=='..'&&
      encoder.encode(s).length<=255&&!/[\x00-\x1f\x7f\\:]/.test(s)&&
      !/^(?:\.transfer-v6|\.ssh|\.gnupg|\.aws|\.kube|\.git|\.netrc|\.npmrc|\.pypirc|\.docker|\.bash_history|\.zsh_history|\.git-credentials|\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys|keys|ssh_host_.*_key)$/i.test(s)&&
      !/(^|[._-])(secrets?|credentials?|passwords?|tokens?|api[_-]?keys?)([._-]|$)|\.(?:key|pem|p12|pfx|env|kdbx)$/i.test(s)),
      '请使用普通文件的绝对或相对路径。拒绝路径跳转、凭据、插件私有状态和系统虚拟文件。');
}
function nativeUrl(f){
  check(obj(f)&&typeof f.file_id==='string'&&f.file_id.length>0&&typeof f.download_url==='string'&&
    f.download_url.length<=12000&&Object.keys(f).every(k=>Object.hasOwn(fileSchema.properties,k)&&typeof f[k]==='string'),
    '需要 ChatGPT 提供的文件引用。');
  let u;
  try{u=new URL(f.download_url)}catch{throw new Failure('文件引用无效。')}
  check(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!u.hash&&
    /^(?:[a-z0-9-]+\.oaiusercontent\.com|oaisd(?:mnt|sor)pr[a-z0-9]+\.blob\.core\.windows\.net|oaisdmntpr[a-z0-9-]+aws\.s3\.[a-z0-9-]+\.amazonaws\.com)$/.test(u.hostname),
    '只接受平台提供的 HTTPS 附件，拒绝任意来源或自定义端口。');
  return u.href;
}

// 只有管理员在原站点配置的两个独立主机名才可作为接收端，工具调用者无权指定地址。
function directOrigin(env,target){
  const sh=env.FILE_HOST_SHANGHAI,sv=env.FILE_HOST_SILICONVALLEY;
  const host=target.server==='shanghai'?sh:sv;
  check(typeof host==='string'&&host.length<=253&&/^(?:[a-z0-9][a-z0-9-]{0,61}[a-z0-9]?\.)+[a-z]{2,63}$/.test(host)
    &&sh!==sv&&!/\.(local|internal|localhost|invalid)$/.test(host),
    '本机直连暂未启用。需独立主机名、可信证书和已授权的 8443 通路。未开放端口，普通上传可用 pull。');
  return 'https://'+host+':8443';
}

// 同一密钥按用途派生互不相同的签名。编号可以给使用者，HTTPS 口令只在插件内部使用。
// TAT 只看到口令的哈希，实际口令不会出现在 URL、MCP 结果或服务器命令中。
const mac=async (env,label,s)=>hex(await hmac(encoder.encode(env.TENCENTCLOUD_SECRET_KEY),'research-transfer/v6/'+label+'/'+s));
const binding=async p=>(await sha(JSON.stringify([p.server,p.direction,p.path,p.size,p.sha])))+p.nonce;
const bearer=async (env,p)=>'Bearer '+await mac(env,'session',await binding(p));
async function handleFor(env,p,id){
  const body=safe64(JSON.stringify([p.server,p.direction,p.path,p.size,p.sha,p.nonce,p.op,id]));
  return body+'.'+await mac(env,'receipt',body);
}
async function parseHandle(env,raw,server,direction){
  check(typeof raw==='string'&&raw.length<=3500&&/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(raw),'传输编号无效。');
  const [body,sig]=raw.split('.');
  const expected=await mac(env,'receipt',body);
  let diff=0;
  for(let i=0;i<64;i++)diff|=sig.charCodeAt(i)^expected.charCodeAt(i);
  check(!diff,'传输编号校验失败。');
  const tuple=JSON.parse(new TextDecoder().decode(un64(body.replaceAll('-','+').replaceAll('_','/'))));
  const [s,d,path,size,hash,nonce,op,id]=tuple;
  check(s===server&&d===direction&&liveId.test(id),'传输编号与服务器或方向不匹配。');
  checkPath(path);
  return {server:s,direction:d,path,size,sha:hash,nonce,op,id};
}

async function envelope(url,p,pub,inline=false){
  // 对称密钥只用于这一次加密。公钥来自已经按实例和 invocation_id 双重核对的结果。
  const subtle=crypto.subtle;
  const key=await subtle.importKey('spki',un64(pub),{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']);
  const secret=crypto.getRandomValues(new Uint8Array(32)), iv=crypto.getRandomValues(new Uint8Array(12));
  const wrapped=await subtle.encrypt({name:'RSA-OAEP'},key,secret);
  const aes=await subtle.importKey('raw',secret,'AES-GCM',false,['encrypt']);
  const aad=await binding(p)+(inline?':inline':'');
  const enc=await subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(aad)},aes,inline?url:encoder.encode(url));
  return [bytes64(new Uint8Array(wrapped)),bytes64(iv),bytes64(new Uint8Array(enc))];
}

// 以下命令只有固定模板和 Base64 编码的结构化参数。文件原文和签名链接明文不会交给 TAT。
// 清理、密钥和断点始终由 ubuntu 管理。只有数据路径的专用退出码可以触发单文件协助。
function commandFor(p){
  const direct=p.op==='direct';
  const runner=" /usr/bin/python3 -I -B -c 'import base64,gzip;exec(gzip.decompress(base64.b64decode(\""+AGENT+"\")))' ";
  // 只有显式指定主机临时目录时才需要共享该命名空间。其他传输沿用隔离临时目录。
  const tmp=/^\/(?:var\/)?tmp\//.test(p.path)?'no':'yes';
  const common='systemd-run --quiet --collect --uid=ubuntu -p NoNewPrivileges=yes -p UMask=0077 -p PrivateTmp='+tmp+' ';
  const config=x=>{
    // 内联密文已经是 Base64。单独附在参数末尾，给长目录名留出脚本配额。
    if(x.op!=='inline')return text64(JSON.stringify(x));
    const [wrapped,iv,payload]=x.envelope;
    check(/^[A-Za-z0-9+/]+={0,2}$/.test(payload),'密文格式无效。');
    return text64(JSON.stringify({...x,envelope:[wrapped,iv]}))+'.'+payload;
  };
  const lines=['set -eu','umask 077'];
  if(direct)lines.push('test -f /etc/research-transfer/enabled');
  if(direct||p.op==='prepare'||p.op==='relay-open'){
    const {server,direction,path,size,sha,nonce}=p;
    const relay=p.op==='relay-open';
    lines.push(common+'--on-active='+(relay?'2h':'24h')+' --timer-property=AccuracySec=1s'+runner+config({server,direction,path,size,sha,nonce,op:relay?'relay-expire':'clean'}));
  }
  const tls=direct?' -p LoadCredential=cert:/etc/research-transfer/cert.pem -p LoadCredential=key:/etc/research-transfer/key.pem':'';
  const timer=p.op.startsWith('relay-')&&p.op!=='relay-open'?30:capSeconds(p.size);
  const active=common+'--pipe --wait -p RuntimeMaxSec='+timer+'s -p TimeoutStopSec=3s'+tls+runner+config(p);
  if(['inspect','relay-open','relay-read','relay-check','direct','pull','inline'].includes(p.op)){
    // 两次启动共用同一份不可变参数，不接受调用方提供的账号。其余退出码原样返回。
    lines.push('rs_one_file() {',active.replace('--uid=ubuntu','--uid="$1"'),'}',
      'rc=0','rs_one_file ubuntu || rc=$?',
      'if [ "$rc" -eq 77 ]; then rs_one_file root; else exit "$rc"; fi');
  }else lines.push(active);
  const command=lines.join('\n');
  check(encoder.encode(command).length<=48000,'文件引用过长，未派发。');
  return command;
}

async function submitFile(env,target,spec){
  const {id:ignored,...p}=spec;
  if(p.op==='direct')p.verifier=await sha(await bearer(env,p));
  const job=await live('execute_command',{command:commandFor(p),timeout_seconds:capSeconds(p.size)+15},env,target);
  return {...job,status:p.op==='prepare'?'PREPARING':p.op==='direct'?'STARTING':'RUNNING',
    transfer_id:await handleFor(env,p,job.invocation_id),path:p.path,transport:p.op==='direct'?'direct':p.op==='inline'?'inline':'pull',
    idle_seconds:300,max_seconds:capSeconds(p.size),
    notice:p.op==='prepare'?'按原服务器与本编号调用 continue 并传入真实 file。准备中只查询，不重新 start。':'已派发。请用本编号查 status，不要重新提交。'};
}
// 兼容更新前已经在运行的旧任务。旧回执没有该项时，不猜测执行者。
function fileIdentity(data){
  if(data.file_user===undefined)return {};
  check(['ubuntu','root'].includes(data.file_user),'未知的文件访问身份。');
  return {file_user:data.file_user};
}

async function taskState(env,target,p){
  const r=await live('query_result',{invocation_id:p.id},env,target);
  if(r.running||r.status==='NOT_FOUND')return {status:r.status==='NOT_FOUND'?'PENDING':'RUNNING'};
  if(!r.output||r.dropped_bytes!==0||r.exit_code===null)return {status:'FAILED',reason:'TASK_OR_CONFIG'};
  let data;
  try{data=JSON.parse(r.output)}catch{return {status:'FAILED',reason:'UNREADABLE_RECEIPT'}}
  check(data?.nonce===p.nonce,'回执与授权批次不匹配。');
  if(r.status!=='SUCCESS'||r.exit_code!==0)
    return {status:'FAILED',reason:/^[A-Z_]{2,45}$/.test(data.reason)?data.reason:'TASK_FAILED'};
  if(p.op==='prepare'&&data.status==='READY'&&data.binding===await binding(p)&&typeof data.key==='string')
    return {status:'PREPARED',key:data.key};
  if(p.direction==='up'&&data.status==='VERIFIED'&&data.sha256===p.sha&&data.bytes===p.size)
    return {status:'VERIFIED',sha256:p.sha,bytes:p.size,resumed_from:Number(data.resumed_from),...fileIdentity(data)};
  if(p.direction==='down'&&data.status==='SENT'&&data.sha256===p.sha&&data.size_bytes===p.size)
    return {status:'SENT',sha256:p.sha,size_bytes:p.size,client_verified:false,...fileIdentity(data)};
  throw new Failure('回执不完整，未确认交付。');
}

// 只读取确定长度的一块，拒绝超长、截断、压缩或重定向响应。绝不把整个大文件放进内存。
async function bounded(response,n){
  check(response.body && response.headers.get('Content-Length')===String(n) &&
        ['identity',null].includes(response.headers.get('Content-Encoding')), '分块长度或编码不匹配。');
  const reader=response.body.getReader(), out=new Uint8Array(n);
  let offset=0;
  try {
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      check(offset+value.byteLength<=n,'响应超过分块上限。');
      out.set(value,offset);
      offset+=value.byteLength;
    }
    check(offset===n,'分块被截断。');
    return out;
  }finally{await reader.cancel().catch(()=>{})}
}

async function requestData(url,init={},consume){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),25000);
  try{
    const r=await fetch(url,{...init,redirect:'manual',signal:controller.signal});
    if(!r.ok){
      if(r.body)await r.body.cancel().catch(()=>{});
      throw new Failure('HTTPS 请求未完成，HTTP '+r.status+'。先查原任务状态，不要盲目重传。');
    }
    return await consume(r);
  }catch(e){
    if(e instanceof Failure)throw e;
    throw new Failure('HTTPS 连接未就绪、已结束或发生中断。请先查原任务，禁止切换服务器。');
  }finally{clearTimeout(timer)}
}
async function directRequest(env,target,p,route,init,consume){
  const headers={...init.headers,Authorization:await bearer(env,p),'Accept-Encoding':'identity'};
  return requestData(directOrigin(env,target)+route,{...init,headers},consume);
}
async function meta(env,target,p,route='/meta',init={}){
  return directRequest(env,target,p,route,init,async r=>{
    const n=Number(r.headers.get('Content-Length'));
    check(n>0&&n<=1024,'无效状态回执。');
    const m=JSON.parse(new TextDecoder().decode(await bounded(r,n)));
    check(m.nonce===p.nonce&&m.size===p.size&&Number.isSafeInteger(m.offset)&&
      m.offset>=0&&m.offset<=p.size&&typeof m.complete==='boolean','状态与文件不匹配。');
    return m;
  });
}
function fileUrl(origin,target,handle){
  // 只包含公开任务编号。每一次下载仍须原站点的所有者身份。
  return origin+'/download/'+target.server+'/'+handle;
}
async function pushBlocks(env,target,p,url){
  // 每次调用至多传 4 块。客户端超时或丢失上次回执后，先向服务端读取真实断点。
  const started=Date.now();
  let current=await meta(env,target,p);
  const start=current.offset;
  for(let i=0;i<4 && current.offset<p.size && Date.now()-started<14000;i++){
    const pos=current.offset, end=Math.min(p.size,pos+STEP);
    check(pos%STEP===0,'断点未对齐。');
    const range='bytes='+pos+'-'+(end-1);
    const sourceHeaders={Range:range,'Accept-Encoding':'identity'};
    if(new URL(url).hostname.endsWith('.blob.core.windows.net'))sourceHeaders['x-ms-range']=range;
    const block=await requestData(url,{headers:sourceHeaders},async r=>{
      check((r.status===206&&r.headers.get('Content-Range')==='bytes '+pos+'-'+(end-1)+'/'+p.size)||
        (r.status===200&&pos===0&&end===p.size),'源文件不支持所需 Range，进度保留。');
      return bounded(r,end-pos);
    });
    const checksum=await hashBlock(block);
    current=await meta(env,target,p,'/block',{method:'PUT',body:block,headers:{
      'X-Block-SHA256':checksum,'X-Offset':String(pos),'Content-Type':'application/octet-stream'}});
    check(current.offset===end&&current.complete===(end===p.size),'服务器未确认本块，先核对进度。');
  }
  return {status:current.complete?'VERIFYING':'IN_PROGRESS',resumed_from:start,offset:current.offset,
    notice:current.complete?'用 status 读取最终整件核验回执。':'用原 transfer_id 和同一附件继续 continue。'};
}
async function readBlock(env,target,p,pos){
  check(Number.isSafeInteger(pos)&&pos>=0&&pos<p.size,'请指定合法的读取起点 offset。');
  const end=Math.min(pos+128*1024,p.size);
  return directRequest(env,target,p,'/block',{headers:{'X-Offset':String(pos),'X-End':String(end)}},async r=>{
    check(r.headers.get('X-Nonce')===p.nonce && r.headers.get('X-Offset')===String(pos),'不是当前文件的回执。');
    const data=await bounded(r,end-pos);
    const digest=await hashBlock(data);
    check(digest===r.headers.get('X-Block-SHA256'),'下载分块校验失败。');
    return {status:'BLOCK',offset:pos,next_offset:end,eof:end===p.size,block_sha256:digest,
      data_base64:bytes64(data),client_verified:false,
      notice:'仅作文件数据。接收端合并并校验整件后才能确认交付。'};
  });
}

async function fileCall(name,args,env,target,origin){
  const direction=name==='upload_file'?'up':'down';
  const action=Object.hasOwn(args,'action')?args.action:(Object.hasOwn(args,'transfer_id')?'status':'start');
  const def=fileTools.find(t=>t.name===name);
  check(def.inputSchema.properties.action.enum.includes(action),'文件操作无效。');
  const only=(...keys)=>check(Object.keys(args).every(k=>['action','server',...keys].includes(k)),'参数与所选操作不匹配。');
  if(Object.hasOwn(args,'path'))args.path=normalizePath(args.path);
  if(action==='read'&&Object.hasOwn(args,'path')){
    only('path','offset','length','format','size_bytes','sha256');
    checkPath(args.path);
    const pinned=Object.hasOwn(args,'size_bytes')||Object.hasOwn(args,'sha256');
    if(pinned)check(validSize(args.size_bytes)&&typeof args.sha256==='string'&&digestRE.test(args.sha256),
      '指定原件时请同时传入真实大小和 SHA-256。');
    const readArgs={...args,offset:Object.hasOwn(args,'offset')?args.offset:0};
    relayOptions(readArgs);
    return startRelay(env,target,args,pinned,origin,readArgs);
  }
  if(action==='inspect'){
    only('path');checkPath(args.path);
    const job=await live('execute_command',{command:commandFor({server:target.server,direction,path:args.path,
      op:'inspect',size:LIMIT,sha:'0'.repeat(64),nonce:hex(crypto.getRandomValues(new Uint8Array(16)))}),
      timeout_seconds:1800},env,target);
    return {...job,notice:'使用 query_result 读取 size_bytes 和 sha256，之后再 start。没有开端口。'};
  }
  if(action==='start'){
    only('path','size_bytes','sha256','transport','file','text','data_base64');
    checkPath(args.path);
    if(direction==='up'&&(['text','data_base64'].some(k=>Object.hasOwn(args,k))||
       (Object.hasOwn(args,'file')&&args.transport!=='direct'))){
      return aiUpload(env,target,args);
    }
    if(direction==='down'){
      const host=target.server==='shanghai'?env.FILE_HOST_SHANGHAI:env.FILE_HOST_SILICONVALLEY;
      const pinned=Object.hasOwn(args,'size_bytes')||Object.hasOwn(args,'sha256');
      // 保留旧客户端的显式大小+哈希直连调用。未配置主机名时，不再卡在直连配置检查。
      const transport=Object.hasOwn(args,'transport')?args.transport:host&&pinned?'direct':'relay';
      check(transport==='relay'||transport==='direct','请选择 relay 或 direct 下载。');
      if(pinned)check(validSize(args.size_bytes)&&typeof args.sha256==='string'&&digestRE.test(args.sha256),
        '下载可只传 path。指定原件时，请同时给出字节数和小写 SHA-256。');
      if(transport==='relay')return startRelay(env,target,args,pinned,origin);
    }
    check(validSize(args.size_bytes)&&typeof args.sha256==='string'&&digestRE.test(args.sha256),
      '开始时需要准确的 size_bytes 和整件 sha256。最大 64 GiB，实际还受剩余空间和客户端限制。');
    const transport=Object.hasOwn(args,'transport')?args.transport:(direction==='up'?'pull':'direct');
    check(['pull','direct'].includes(transport),'传输模式不合法。');
    if(Object.hasOwn(args,'file'))nativeUrl(args.file);
    if(transport==='direct')directOrigin(env,target);
    const p={server:target.server,direction,path:args.path,size:args.size_bytes,sha:args.sha256,
      nonce:hex(crypto.getRandomValues(new Uint8Array(16))),op:transport==='pull'?'prepare':'direct'};
    const job=await submitFile(env,target,p);
    if(transport==='direct')job.notice='临时 HTTPS 启动中。先查 status，等就绪后再传输。';
    return job;
  }
  if(direction==='down'&&typeof args.transfer_id==='string'&&args.transfer_id.startsWith('r7_')){
    only('transfer_id',...(action==='read'?['offset','length','format']:[]));
    return relayCall(env,target,args,action,origin);
  }
  only('transfer_id',...(action==='read'?['offset']:action==='continue'?['file','text','data_base64']:[]));
  const p=await parseHandle(env,args.transfer_id,target.server,direction);
  const ref={path:p.path,size_bytes:p.size,sha256:p.sha,invocation_id:p.id,transfer_id:args.transfer_id};
  if(action==='progress'){
    const job=await live('execute_command',{command:commandFor({...p,op:'progress'}),timeout_seconds:30},env,target);
    return {...ref,progress_invocation_id:job.invocation_id,status:'PROGRESS_REQUESTED',
      notice:'用 query_result 查询 progress_invocation_id，offset 是持久化字节数，实际续传还会复核。'};
  }
  if(action==='close'){
    check(p.op==='direct','只有临时 HTTPS 服务可以显式关闭。');
    const m=await meta(env,target,p,'/close',{method:'POST'});
    return {...ref,status:'CLOSING',offset:m.offset,notice:'已请求关闭，请查原任务确认终态。'};
  }
  if(action==='read'){
    check(p.op==='direct'&&direction==='down','不是下载任务。');
    return {...ref,...await readBlock(env,target,p,args.offset)};
  }
  if(action==='continue'&&p.op==='direct'){
    only('transfer_id','file');
    return {...ref,...await pushBlocks(env,target,p,nativeUrl(args.file))};
  }
  const task=await taskState(env,target,p);
  if(task.status==='PREPARED'){
    if(action==='continue'){
      return sendSource(env,target,p,task.key,await uploadSource(args,p),false);
    }
    return {...ref,status:'PREPARED',notice:'用原编号和真实附件调用 continue。一次性公钥有效期为 10 分钟。'};
  }
  if(p.op==='prepare'&&task.status==='RUNNING'){
    return {...ref,status:'PREPARING',notice:'一次性公钥仍在准备中，稍后用同一编号查询 status，不要重新 start。'};
  }
  if(p.op==='direct'&&task.status==='RUNNING'){
    let state;
    try{state=await meta(env,target,p)}catch{
      return {...ref,status:'STARTING',notice:'还未取得 HTTPS 回执。稍后只查 status，不重复 start。'};
    }
    return {...ref,status:'READY',offset:state.offset,...(direction==='down'?
      {download_url:fileUrl(origin,target,args.transfer_id),client_verified:false,notice:'仅本人登录后可下载，支持 Range。也可用 read 取回分块。'}:
      {notice:'使用相同的 transfer_id、file 和 continue 发送下一批。'})};
  }
  return {...ref,...task,...(task.status==='FAILED'?{error:'任务已结束，请检查 reason。源文件相同且问题排除后再 start，原进度会复核。'}:{})};
}

// 浏览器大文件下载沿用站点身份，按需代理数据流，避免把几十亿字节装进 MCP 文本。
async function privateDownload(request,env,url){
  const match=/^\/download\/(shanghai|siliconvalley)\/([A-Za-z0-9_-]+\.[0-9a-f]{64})$/.exec(url.pathname);
  if(!match||url.search||connectionMode(env)!=='live')return plain('Not found',404);
  if(!['GET','HEAD'].includes(request.method))return plain('Method not allowed',405);
  if(request.headers.get('Sec-Fetch-Site')==='cross-site'&&request.headers.get('Sec-Fetch-Mode')!=='navigate')return plain('Forbidden',403);
  try{
    const target=targets[match[1]],relay=match[2].startsWith('r7_');
    const p=relay?await relayManifest(env,target,match[2]):await parseHandle(env,match[2],target.server,'down');
    check(relay?p.status==='READY':p.op==='direct','无效的下载凭据。');
    const range=request.headers.get('Range');
    const r=range&&/^bytes=(\d+)-(\d*)$/.exec(range);
    const from=r?Number(r[1]):0, end=r&&r[2]?Number(r[2])+1:p.size;
    const etag='"'+p.sha+'"';
    if((range!==null&&!r)||from>=end||end>p.size||from<0||!Number.isSafeInteger(from)||!Number.isSafeInteger(end))
      return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+p.size}});
    if(request.headers.has('If-Range')&&request.headers.get('If-Range')!==etag)return plain('File changed',412);
    const h={...headers,'Accept-Ranges':'bytes','Content-Type':'application/octet-stream','Content-Length':String(end-from),
      'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(p.path.split('/').at(-1)).replaceAll("'","%27"),
      'X-Content-SHA256':p.sha,'Referrer-Policy':'no-referrer','ETag':etag,
      ...(range?{'Content-Range':'bytes '+from+'-'+(end-1)+'/'+p.size}:{})};
    if(request.method==='HEAD'){
      if(relay)check((await relayControl(env,target,p,'relay-check')).status==='READY','下载已关闭。');
      else await meta(env,target,p);
      return new Response(null,{headers:h,status:range?206:200});
    }
    if(relay){
      // 每个 HTTP 请求的 TAT 调用次数都有上界。大文件由私有接收页按 Range 接力。
      if(end-from>RELAY_BATCH)return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+p.size}});
      const bytes=await relayBytes(env,target,p,from,end);
      h['X-Block-SHA256']=await hashBlock(bytes);
      return new Response(bytes,{status:range?206:200,headers:h});
    }
    const body=await directRequest(env,target,p,'/stream',{headers:{'X-Offset':String(from),'X-End':String(end)}},async res=>{
      check(res.body&&res.status===200&&res.headers.get('X-Nonce')===p.nonce&&
        res.headers.get('X-Offset')===String(from)&&res.headers.get('Content-Length')===String(end-from)&&
        !res.headers.has('Content-Encoding'),'下载响应不匹配。');
      return res.body;
    });
    return new Response(body,{status:range?206:200,headers:h});
  }catch{return plain('Transfer unavailable. Check the original server and transfer status.',409)}
}

// AI 上传可直接交附件或内存中的小文件。授权附件沿用白名单，仅接收平台的真实文件引用。
// 内联模式直接加密字节，绝不拼成 shell。无论用哪一种，都走原有的原子落盘与防覆盖逻辑。
async function uploadSource(args,pin){
  const kinds=['text','data_base64','file'].filter(k=>Object.hasOwn(args,k));
  check(kinds.length===1,'请选择一个来源。可用 text、data_base64 或真实 file。');
  let bytes,url;
  if(kinds[0]==='file'){
    url=nativeUrl(args.file);
    if(pin)return {inline:false,value:url,size:pin.size,sha:pin.sha};
    // 未传原件指纹时，只对小附件自动计算，避免将大文件整个读入插件内存。
    bytes=await requestData(url,{headers:{'Accept-Encoding':'identity'}},async r=>{
      const n=Number(r.headers.get('Content-Length'));
      check(r.status===200&&Number.isSafeInteger(n)&&n>0&&n<=8*1024**2,
        '大附件或长度未知时，请同时给出真实 size_bytes 与 sha256。');
      return bounded(r,n);
    });
  }else if(kinds[0]==='text'){
    check(typeof args.text==='string'&&args.text.length>0&&args.text.length<=RELAY_PART,'文本大小不符。');
    bytes=encoder.encode(args.text);
    check(new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes)===args.text,'文本编码无效。');
  }else{
    const s=args.data_base64;
    check(typeof s==='string'&&s.length>=4&&s.length<=21848&&/^[A-Za-z0-9+/]+={0,2}$/.test(s)&&s.length%4===0,
      'data_base64 格式错误或过长。');
    bytes=un64(s);
    check(bytes64(bytes)===s,'请传入标准 Base64 数据。');
  }
  const size=bytes.length,inline=size<=RELAY_PART;
  check(size>0&&(inline||url),'内联上传最多 16 KiB。较大文件请使用 file 参数。');
  const sha=await hashBlock(bytes);
  check(!pin||(pin.size===size&&pin.sha===sha),'待上传数据与指定的原件大小或 SHA-256 不符。');
  return {inline,value:inline?bytes:url,size,sha};
}

// 轮询只读原执行编号，不重新派发。若上传耗时较长就把进度交给调用 AI。
// PREPARED 的一次性公钥仅在服务端参与加密，绝不把解密私钥交给客户端。
async function uploadState(env,target,p){
  for(const ms of [200,500,1000,1600]){
    await delay(ms);
    const task=await taskState(env,target,p);
    if(task.status!=='RUNNING'&&task.status!=='PENDING')return task;
  }
  return null;
}
async function sendSource(env,target,p,key,source,waitForResult){
  const sealed=await envelope(source.value,p,key,source.inline);
  const spec={...p,op:source.inline?'inline':'pull',envelope:sealed};
  const submitted=await submitFile(env,target,spec);
  const job={...submitted,size_bytes:p.size,sha256:p.sha};
  if(!waitForResult)return job;
  // 必须带回实际发送任务的编号，不能沿用此前准备公钥的编号。
  const task=await uploadState(env,target,{...spec,id:job.invocation_id}).catch(()=>null);
  if(!task)return {...job,next_call:{server:target.server,action:'status',transfer_id:job.transfer_id}};
  if(task.status==='VERIFIED')return {...job,...task,notice:'服务器已核对整件 SHA-256 并保存，不会覆盖已有文件。'};
  return {...job,...task,error:'上传没有得到完整落盘确认，请先核对原任务。'};
}
async function aiUpload(env,target,args){
  check(!Object.hasOwn(args,'transport')||args.transport==='pull','内置上传不使用专用直连。');
  const pinned=Object.hasOwn(args,'size_bytes')||Object.hasOwn(args,'sha256');
  if(pinned)check(validSize(args.size_bytes)&&typeof args.sha256==='string'&&digestRE.test(args.sha256),
    '指定原件时，请同时给出真实大小和 SHA-256。');
  const src=await uploadSource(args,pinned?{size:args.size_bytes,sha:args.sha256}:null);
  const p={server:target.server,direction:'up',path:args.path,size:src.size,sha:src.sha,
    nonce:hex(crypto.getRandomValues(new Uint8Array(16))),op:'prepare'};
  const job=await submitFile(env,target,p);
  const state=await uploadState(env,target,{...p,id:job.invocation_id}).catch(()=>null);
  if(!state)return {...job,size_bytes:src.size,sha256:src.sha,
    next_call:{server:target.server,action:'status',transfer_id:job.transfer_id},
    notice:'请查 status。取得 PREPARED 后用 continue 和相同来源继续。'};
  if(state.status!=='PREPARED')return {...job,...state,error:'上传准备失败。'};
  return sendSource(env,target,p,state.key,src,true);
}
