// 仅供 test/restore.py 在临时目录运行。不得连接真实站点或注入真实身份。
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
globalThis.fetch=async()=>{ throw new Error('Network disabled') };
const app=(await import(pathToFileURL(resolve('dist/server/index.js')))).default;
async function invoke(method,params={},email='owner@example.invalid'){
  const headers={'content-type':'application/json','oai-authenticated-user-id':'fixture','oai-authenticated-user-email':email};
  return app.fetch(new Request('https://test.invalid/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',method,params,id:1})}),{});
}
assert.equal((await invoke('initialize',{},'other@example.invalid')).status,403);
const rpc=async(method,params)=>(await (await invoke(method,params)).json()).result;
assert.equal((await rpc('initialize')).serverInfo.version,'2.9.1');
const tools=(await rpc('tools/list')).tools;
assert.deepEqual(tools.map(t=>t.name).sort(),['download_file','drive_status','drive_upload','execute_command','query_result','research_context','research_run','research_update','server_status','upload_file']);
const call=(name,args)=>rpc('tools/call',{name,arguments:args});
const payload=r=>r.structuredContent??JSON.parse(r.content[0].text);
for(const [n,server] of ['shanghai','siliconvalley'].entries()){
  const info=payload(await call('server_status',{server}));
  assert.equal(info.simulated,true);
  assert.equal(info.mode,'mock');
  assert.equal(info.instance_id,'lhins-'+'test000'+(n+1));
  const ticket=payload(await call('execute_command',{server,command:'hostname'}));
  const result=await call('query_result',{server,invocation_id:ticket.invocation_id});
  assert.equal(payload(result).exit_code,0);
  const other=await call('query_result',{server:n?'shanghai':'siliconvalley',invocation_id:ticket.invocation_id});
  assert.equal(other.isError,true);
}
console.log('PASS offline mock / 10 tools / owner / two targets / wrong-target refusal');
