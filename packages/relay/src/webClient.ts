export const PWA_MANIFEST = JSON.stringify({
  name: "AgentDeck",
  short_name: "AgentDeck",
  start_url: "/",
  display: "standalone",
  background_color: "#0F0F10",
  theme_color: "#0F0F10",
}, null, 2);

export const PWA_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
`;

export const WEB_CLIENT_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#0F0F10" />
<link rel="manifest" href="/manifest.webmanifest" />
<title>AgentDeck</title>
<style>
:root{color-scheme:dark;--bg:#0F0F10;--card:#18191E;--line:#262832;--text:#F3F4F6;--muted:#8C91A0;--accent:#91A9FF;--ok:#34D399;--warn:#FBBF24;--err:#F87171}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif}
button,input,select,textarea{font:inherit;color:inherit}
.app{display:flex;flex-direction:column;height:100dvh;max-width:860px;margin:0 auto}
.top{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line);background:#121317}
.top select,.btn{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 10px;cursor:pointer}
.btn.primary{background:var(--accent);color:#0D1326;border-color:transparent;font-weight:600}
.btn.ok{border-color:#235340;color:var(--ok)}
.btn.danger{border-color:#5E272A;color:var(--err)}
.grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.main{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px}
.chat-item{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;cursor:pointer}
.chat-item:hover{background:#21232B}
.msg{padding:10px 12px;border-radius:14px;max-width:92%;white-space:pre-wrap;word-break:break-word}
.msg.user{align-self:flex-end;background:#23283B;border:1px solid #323956}
.msg.assistant{align-self:flex-start;background:transparent;max-width:100%;padding:4px 2px}
.msg.thinking{font-size:13px;color:var(--muted);border-left:2px solid var(--line);padding-left:10px}
.tool{font-size:13px;background:#14151A;border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.tool pre,pre.code{background:#121318;border:1px solid var(--line);border-radius:8px;padding:8px;overflow:auto;font:12.5px/1.4 ui-monospace,monospace}
.composer{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-top:1px solid var(--line);background:#121317}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
textarea{width:100%;resize:none;min-height:44px;max-height:140px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
input[type=text],input[type=password],input[type=email]{width:100%;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:9px 12px}
.muted{color:var(--muted);font-size:12.5px}
.pill{font-size:12px;padding:3px 8px;border-radius:999px;background:#23252F;border:1px solid var(--line)}
.hidden{display:none!important}
</style>
</head>
<body>
<div class="app" id="app"></div>
<script>
if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js').catch(()=>{})}
const S={user:null,hosts:[],hostId:'',agentId:'',chats:[],room:null,items:[],options:[],approvals:[],attachments:[],ws:null,rpcId:0,pending:new Map(),busy:false,prompting:false,err:''};
const el=id=>document.getElementById(id);
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
async function api(path,method='GET',body){
  const r=await fetch(path,{method,credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  if(r.status===204)return {};
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(d?.error?.message||('HTTP '+r.status));
  return d;
}
function rpc(method,params={}){
  return new Promise((res,rej)=>{
    if(!S.ws||S.ws.readyState!==1)return rej(new Error('Нет соединения с агентом'));
    const id=++S.rpcId;
    const t=setTimeout(()=>{S.pending.delete(id);rej(new Error('Таймаут запроса'));},120000);
    S.pending.set(id,{res:(v)=>{clearTimeout(t);res(v)},rej:(e)=>{clearTimeout(t);rej(e)}});
    S.ws.send(JSON.stringify({jsonrpc:'2.0',id,method,params}));
  });
}
function connectWs(){
  if(S.ws){S.ws.close();S.ws=null;}
  if(!S.hostId||!S.agentId)return render();
  const proto=location.protocol==='https:'?'wss:':'ws:';
  const ws=new WebSocket(proto+'//'+location.host+'/v1/acp/'+encodeURIComponent(S.hostId)+'/'+encodeURIComponent(S.agentId));
  S.ws=ws;
  ws.onopen=async()=>{
    try{
      await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'agentdeck-pwa',version:'1.0'}});
      const [listRes,optRes,permRes]=await Promise.all([rpc('x/chats/list',{}),rpc('x/chats/options',{}).catch(()=>({})),rpc('x/permissions',{}).catch(()=>null)]);
      S.chats=listRes.chats||[];
      if(optRes.configOptions)S.options=optRes.configOptions;
      if(permRes&&Array.isArray(permRes.permissions)){
        S.approvals=permRes.permissions.map(p=>({id:p.id,method:'session/request_permission',params:p.params}));
      }
      S.err='';
    }catch(e){S.err=e.message;}
    render();
  };
  ws.onmessage=ev=>{
    let m;try{m=JSON.parse(ev.data)}catch{return}
    if(m.id!==undefined&&!m.method){
      const p=S.pending.get(m.id);S.pending.delete(m.id);
      if(p){m.error?p.rej(new Error(m.error.message||'ACP error')):p.res(m.result);}
      return;
    }
    if(m.method==='session/update'&&S.room&&m.params?.sessionId===S.room.sessionId){
      const u=m.params.update||{};
      if(u.sessionUpdate==='agent_message_chunk'||u.sessionUpdate==='agent_thought_chunk'){
        const role=u.sessionUpdate==='agent_thought_chunk'?'thinking':'assistant';
        const txt=u.content?.text||'';
        const last=S.items[S.items.length-1];
        if(last&&last.role===role)last.text+=txt;else S.items.push({role,text:txt});
        render();
      }else if(u.sessionUpdate==='tool_call'||u.sessionUpdate==='tool_call_update'){
        const idx=S.items.findIndex(x=>x.toolId===u.toolCallId);
        const cur=idx>=0?S.items[idx]:{role:'tool',toolId:u.toolCallId,title:u.title||'Tool',status:'',detail:''};
        if(u.title)cur.title=u.title;if(u.status)cur.status=u.status;
        if(idx<0)S.items.push(cur);
        render();
      }
    }else if(m.method==='session/request_permission'){
      if(!S.approvals.some(x=>x.id===m.id))S.approvals.push(m);render();
    }else if(m.method==='x/permission/resolved'){
      const rid=m.params?.id;
      if(rid){S.approvals=S.approvals.filter(x=>x.id!==rid);render();}
    }
  };
  ws.onclose=()=>{S.ws=null;render();};
}
async function boot(){
  try{
    const me=await api('/v1/me');S.user=me.user;
    const h=await api('/v1/hosts');S.hosts=h.hosts||[];
    const online=S.hosts.find(x=>x.online)||S.hosts[0];
    if(online){S.hostId=online.id;const a=online.agents.find(x=>x.capabilities?.chat);if(a)S.agentId=a.id;}
    connectWs();
  }catch{S.user=null;}
  render();
}
async function openChat(id){
  S.busy=true;S.err='';render();
  try{
    const r=await rpc('x/chats/open',{chatId:id});
    S.room=r;
    S.options=r.configOptions||S.options;
    S.items=(r.messages||[]).flatMap(m=>{
      const out=[];
      if(m.thinking)out.push({role:'thinking',text:m.thinking});
      (m.tools||[]).forEach(t=>out.push({role:'tool',toolId:t.id,title:t.title||t.name,status:t.status||'',detail:[t.input,t.output].filter(Boolean).join('\\n')}));
      if(m.text)out.push({role:m.role,text:m.text});
      return out;
    });
    const perms=await rpc('x/permissions').catch(()=>null);
    if(perms&&Array.isArray(perms.permissions)){
      const live=perms.permissions.map(p=>({id:p.id,method:'session/request_permission',params:p.params}));
      S.approvals=live;
    }
  }catch(e){S.err=e.message;}
  S.busy=false;render();
}
async function forkChat(){
  if(!S.room)return;
  S.busy=true;render();
  try{const r=await rpc('x/chats/fork',{chatId:S.room.sessionId});S.room=r;S.options=r.configOptions||S.options;}catch(e){S.err=e.message;}
  S.busy=false;render();
}
async function createChat(){
  const host=S.hosts.find(x=>x.id===S.hostId);
  const agent=host?.agents?.find(x=>x.id===S.agentId);
  const cwd=prompt('Папка проекта:',(S.chats[0]?.cwd)||agent?.allowedWorkspaces?.[0]||'');
  if(!cwd)return;
  S.busy=true;render();
  try{const r=await rpc('x/chats/new',{cwd});S.room={...r,title:'Новый чат'};S.options=r.configOptions||S.options;S.items=[];}catch(e){S.err=e.message;}
  S.busy=false;render();
}
async function sendPrompt(){
  const box=el('msgBox');const txt=(box?.value||'').trim();
  if((!txt&&!S.attachments.length)||!S.room||S.room.readOnly||S.prompting)return;
  const blocks=[];
  if(txt)blocks.push({type:'text',text:txt});
  for(const a of S.attachments){
    if(a.isImage)blocks.push({type:'image',data:a.base64,mimeType:a.mime});
    else blocks.push({type:'resource',resource:{uri:'file:///'+encodeURIComponent(a.name),name:a.name,mimeType:a.mime,blob:a.base64}});
  }
  S.items.push({role:'user',text:txt||S.attachments.map(a=>'[Файл: '+a.name+']').join(' ')});
  box.value='';S.attachments=[];S.prompting=true;render();
  try{await rpc('session/prompt',{sessionId:S.room.sessionId,prompt:blocks});}catch(e){S.err=e.message;}
  S.prompting=false;render();
}
async function toggleAuto(){
  if(!S.room)return;
  const next=!S.room.autoApprove;
  await rpc('x/session/auto_approve',{sessionId:S.room.sessionId,enabled:next,all:true});
  S.room.autoApprove=next;render();
}
function answerPerm(idx,optId){
  const req=S.approvals.splice(idx,1)[0];
  if(!req||!S.ws)return;
  S.ws.send(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{outcome:optId?{outcome:'selected',optionId:optId}:{outcome:'cancelled'}}}));
  render();
}
function attachFiles(files){
  for(const f of files){
    const r=new FileReader();
    r.onload=()=>{
      const res=String(r.result||'');
      const b64=res.slice(res.indexOf(',')+1);
      S.attachments.push({name:f.name,mime:f.type||'application/octet-stream',isImage:(f.type||'').startsWith('image/'),base64:b64});
      render();
    };
    r.readAsDataURL(f);
  }
}
function render(){
  const root=el('app');
  if(!S.user){
    root.innerHTML='<div class="main" style="justify-content:center;max-width:400px;margin:0 auto;width:100%"><div class="card"><h2>AgentDeck</h2><p class="muted">Войдите, чтобы управлять агентами на Mac и Windows</p>'+(S.err?'<p style="color:var(--err)">'+esc(S.err)+'</p>':'')+'<div style="display:flex;flex-direction:column;gap:8px"><input id="em" type="email" placeholder="Email" /><input id="pw" type="password" placeholder="Пароль" /><button class="btn primary" id="loginBtn">Войти</button></div></div></div>';
    el('loginBtn').onclick=async()=>{
      try{await api('/v1/auth/login','POST',{email:el('em').value,password:el('pw').value});S.err='';await boot();}
      catch(e){S.err=e.message;render();}
    };
    return;
  }
  const host=S.hosts.find(x=>x.id===S.hostId);
  const agents=(host?.agents||[]).filter(a=>a.capabilities?.chat);
  const hostOpts=S.hosts.map(h=>'<option value="'+esc(h.id)+'"'+(h.id===S.hostId?' selected':'')+'>'+esc((h.online?'🟢 ':'⚫ ')+h.name)+'</option>').join('');
  const agentOpts=agents.map(a=>'<option value="'+esc(a.id)+'"'+(a.id===S.agentId?' selected':'')+'>'+esc(a.name)+'</option>').join('');
  let body='';
  if(S.err)body+='<div class="card" style="border-color:#5E272A;color:var(--err)">'+esc(S.err)+'</div>';
  S.approvals.forEach((req,i)=>{
    const opts=(req.params?.options||[]).map(o=>'<button class="btn" onclick="answerPerm('+i+',\\''+esc(o.optionId)+'\\')">'+esc(o.name||o.optionId)+'</button>').join(' ');
    body+='<div class="card"><b>Запрос разрешения:</b> '+esc(req.params?.toolCall?.title||'')+'<div class="row" style="margin-top:8px">'+opts+'<button class="btn ok" onclick="(async()=>{await rpc(\\'x/session/auto_approve\\',{sessionId:S.room?.sessionId,enabled:true,all:true});if(S.room)S.room.autoApprove=true;const a=(S.approvals['+i+'].params?.options||[])[0];answerPerm('+i+',a?.optionId)})()">Разрешать полностью</button><button class="btn danger" onclick="answerPerm('+i+',null)">Отклонить</button></div></div>';
  });
  if(!S.room){
    body+='<div class="row"><button class="btn primary" onclick="createChat()">+ Новый чат</button><button class="btn" onclick="connectWs()">Обновить</button>'+(host?.agents?.some(a=>a.id===S.agentId&&a.capabilities?.webUi)?'<a class="btn" href="/ui/'+esc(S.hostId)+'/" target="_blank">Web UI</a>':'')+'</div>';
    if(!S.chats.length)body+='<div class="muted">Нет чатов или агент ещё подключается…</div>';
    S.chats.forEach(c=>{
      body+='<div class="card chat-item" onclick="openChat(\\''+esc(c.id)+'\\')"><div class="grow"><b>'+esc(c.title)+'</b><div class="muted">'+esc(c.project||c.cwd)+'</div></div><span class="pill">'+esc(c.model||c.source)+'</span></div>';
    });
  }else{
    if(S.room.readOnly){
      body+='<div class="card" style="border-color:#5E4B23"><div>'+esc(S.room.notice||'Только чтение')+'</div><div class="row" style="margin-top:8px">'+(S.room.canFork?'<button class="btn primary" onclick="forkChat()">Продолжить в копии</button>':'')+'</div></div>';
    }
    S.items.forEach(it=>{
      if(it.role==='tool')body+='<div class="tool"><b>'+esc(it.title)+'</b> <span class="muted">'+esc(it.status)+'</span>'+(it.detail?'<pre>'+esc(it.detail)+'</pre>':'')+'</div>';
      else body+='<div class="msg '+esc(it.role)+'">'+esc(it.text)+'</div>';
    });
  }
  const modelOpt=S.options.find(o=>o.category==='model'||o.id==='model');
  const modelChoices=modelOpt?(modelOpt.options||[]).flatMap(g=>g.options?g.options:[g]):[];
  root.innerHTML='<div class="top">'+(S.room?'<button class="btn" onclick="S.room=null;render()">‹</button>':'')+'<select onchange="S.hostId=this.value;S.room=null;const h=S.hosts.find(x=>x.id===S.hostId);S.agentId=h?.agents?.find(a=>a.capabilities?.chat)?.id||\\'\\';connectWs()">'+hostOpts+'</select><select onchange="S.agentId=this.value;S.room=null;connectWs()">'+agentOpts+'</select><div class="grow"></div>'+(S.room?'<button class="btn '+(S.room.autoApprove?'ok':'')+'" onclick="toggleAuto()">'+(S.room.autoApprove?'Авто ✓':'Права')+'</button>':'')+'<button class="btn" onclick="api(\\'/v1/auth/logout\\',\\'POST\\').then(()=>location.reload())">Выйти</button></div><div class="main" id="main">'+body+'</div>'+(S.room&&!S.room.readOnly?'<div class="composer"><div class="row">'+(modelOpt?'<select onchange="rpc(\\'session/set_config_option\\',{sessionId:S.room.sessionId,configId:\\''+esc(modelOpt.id)+'\\',value:this.value}).then(r=>{S.options=r.configOptions||S.options;render()})">'+modelChoices.map(m=>'<option value="'+esc(m.value)+'"'+(m.value===modelOpt.currentValue?' selected':'')+'>'+esc(m.name)+'</option>').join('')+'</select>':'')+'<label class="btn">+ Файл<input type="file" multiple hidden onchange="attachFiles(this.files)" /></label>'+(S.attachments.map((a,i)=>'<span class="pill">'+esc(a.name)+' <a href="#" onclick="S.attachments.splice('+i+',1);render();return false">×</a></span>').join(''))+'</div><div class="row"><textarea id="msgBox" placeholder="Сообщение…"></textarea>'+(S.prompting?'<button class="btn danger" onclick="rpc(\\'session/cancel\\',{sessionId:S.room.sessionId})">Стоп</button>':'<button class="btn primary" onclick="sendPrompt()">↑</button>')+'</div></div>':'');
  const main=el('main');if(main&&S.room)main.scrollTop=main.scrollHeight;
}
boot();
</script>
</body>
</html>`;
