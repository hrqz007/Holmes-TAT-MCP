// 此脚本只在所有者的浏览器中运行。页面不从外部加载脚本，不向第三方发送文件。
// 一次只请求一批数据。到达顺序、字节位置和校验值都通过后，才移动下次读取的起点。
const byId=id=>document.getElementById(id);
const button=byId('start'), progress=byId('progress'), note=byId('note'), save=byId('save');
const config=JSON.parse(byId('config').textContent);
const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),
  value=>value.toString(16).padStart(2,'0')).join('');
const result=new Uint8Array(config.bytes);
let pos=0, paused=false, running=false;
const count=bytes=>bytes.toLocaleString('zh-CN')+' 字节';
function update(){
  progress.value=pos;
  byId('percent').textContent=Math.floor(pos*100/config.bytes)+'%';
  byId('bytes').textContent=count(pos)+' / '+count(config.bytes);
}
update();
button.onclick=async()=>{
  if(running){
    paused=true;
    button.disabled=true;
    note.textContent='本段核对完毕后暂停。';
    return;
  }
  running=true;
  paused=false;
  button.textContent='暂停';
  note.textContent='正在接收并核对文件，请保留本页。';
  try{
    while(pos<config.bytes&&!paused){
      const end=Math.min(pos+config.batch,config.bytes);
      const range=pos+'-'+(end-1);
      const r=await fetch(config.path,{credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',
        headers:{Range:'bytes='+range,'If-Range':'"'+config.sha+'"'}});
      if(r.status!==206||r.headers.get('Content-Range')!=='bytes '+range+'/'+config.bytes||
        r.headers.get('X-Content-SHA256')!==config.sha)throw Error('range');
      const part=new Uint8Array(await r.arrayBuffer());
      if(part.length!==end-pos||await hash(part)!==r.headers.get('X-Block-SHA256'))throw Error('checksum');
      result.set(part,pos);
      pos=end;
      update();
    }
    if(pos<config.bytes){
      note.textContent='已暂停。本页保留已核对的部分，继续时从这里开始。';
      return;
    }
    if(await hash(result)!==config.sha){
      pos=0;
      update();
      note.textContent='整件校验失败，未保存文件。请重新核对服务器上的原件。';
      return;
    }
    // Blob 始终按附件保存，绝不把服务器上的内容当作 HTML 或脚本执行。
    save.href=URL.createObjectURL(new Blob([result],{type:'application/octet-stream'}));
    save.download=config.name;
    save.hidden=false;
    button.hidden=true;
    note.textContent='文件大小和 SHA-256 均已核对。若浏览器没有自动保存，请点击下方按钮。';
    save.click();
  }catch{
    note.textContent='本段未能核对，已保留之前的进度。请继续下载。若编号已过期，请重新申请。';
  }finally{
    running=false;
    button.disabled=false;
    button.textContent=pos?'继续下载':'重新下载';
  }
};
