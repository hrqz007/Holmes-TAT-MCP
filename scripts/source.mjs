// 用同一个装配函数生成测试和发布入口。压缩只用于减小临时程序的体积，不用来传文件。
import {readFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';

export async function source(){
  const load = name=>readFile(new URL('../worker/'+name,import.meta.url),'utf8');
  const [main,js,py,relay,receiver]=await Promise.all([load('index.js'), load('transfer.js'), load('transfer.py'),load('relay.js'),load('receiver.js')]);
  // 科研入口同样只装配短时客户端。交接脚本由服务器现有版本提供，绝不随插件覆盖。
  const [rh,adapter]=await Promise.all([load('research.js'),load('research_bridge.py')]);
  // 复用交接适配器的账号、目录、版本指纹和只读 CLI 调用。不要把写入分支带给探针。
  const end=adapter.indexOf('def verify_record(');
  if(end<0)throw Error('无法装配只读遥测');
  const readSource=await load('telemetry_reader.py');
  const reader=adapter.slice(0,end)+readSource;
  // 只装入文件安全检查和时间解析，不在启动时扫描实验目录或收集资源信息。
  const sharedStart=readSource.indexOf('class Unsafe('), sharedEnd=readSource.indexOf('def utc(');
  if(sharedStart<0||sharedEnd<=sharedStart||!adapter.includes('# INSERT_TELEMETRY_LAUNCH'))throw Error('启动校验未装配');
  const shared='import contextlib, time, datetime as dt\n'+readSource.slice(sharedStart,sharedEnd);
  const sdk=await readFile(new URL('../sdk/holmes_progress.py',import.meta.url));
  const launch=(await load('telemetry_launch.py')).replace('__BUNDLED_SDK__',gzipSync(sdk,{level:9}).toString('base64'));
  const runtime=adapter.replace('# INSERT_TELEMETRY_LAUNCH',()=>shared+launch);
  const progress=(await load('telemetry.js')).replace('__PROGRESS_GZIP__',gzipSync(reader,{level:9}).toString('base64'));
  const research=progress+'\n'+(await load('choice.js'))+'\n'+rh.replace('__RESEARCH_GZIP__',gzipSync(runtime,{level:9}).toString('base64'));
  const drive=await load('drive.js');
  const compressed=gzipSync(py,{level:9}).toString('base64');
  const part=js.replace('__AGENT_GZIP__',compressed);
  if(!main.includes('/* INSERT_TRANSFER */')||!part.includes(compressed))throw Error('文件传输模块未装配');
  return main.replace('/* INSERT_RESEARCH */',()=>research+'\n'+drive).replace('/* INSERT_TRANSFER */',()=>part+'\n'+relay+'\nconst RECEIVER='+JSON.stringify(receiver)+';\n');
}
