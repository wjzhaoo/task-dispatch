// [AI-added] 2026-09-17 14:23
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const registry = require('./core/service-registry.cjs');
const { completionEstimates } = require('./core/completion-estimate.cjs');
const wizard = require('./wizard.cjs');
// [AI-added] 2026-09-17 19:20
const { alive, atomic, read } = require('./core/storage.cjs');

const json = (res, code, value, headers = {}) => { res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...headers }); res.end(JSON.stringify(value)); };
const { readJson } = require('./core/request.cjs');
const body = req => readJson(req, 32768, '{}');
function cookie(req) { return (req.headers.cookie||'').split(';').map(value=>value.trim()).find(value=>value.startsWith('td_catalog='))?.slice(11); }
// [AI-added] 2026-09-21: Stopping a service affects every project sharing that data root, so the
// home page guard reads the whole state file instead of the single card's workspace.
function serviceFacts(dataRoot) {
  const facts = { inFlight: 0, unclaimed: 0 };
  let state; try { state = registry.stateAt(dataRoot); } catch { return facts; }
  return stateFacts(state);
}
function stateFacts(state) {
  const facts = { inFlight: 0, unclaimed: 0 };
  for (const project of Object.values(state?.projects || {})) for (const task of Object.values(project?.tasks || {})) {
    if (['running', 'reviewing'].includes(task.state)) facts.inFlight++;
    const attempt = task.attempts?.at(-1);
    if (attempt?.claimedBy && !attempt.settled) facts.unclaimed++;
  }
  for(const project of Object.values(state?.projects||{}))for(const round of Object.values(project.reviewStages||{}))if(round.attempt&&!round.attempt.settled){facts.inFlight++;if(round.attempt.claimedBy)facts.unclaimed++;}
  return facts;
}
function serviceVersion(dataRoot) {
  try { return JSON.parse(fs.readFileSync(path.join(dataRoot, 'endpoint.json'), 'utf8')).version || null; } catch { return null; }
}
function projectView(options = {}) {
  // Keep a single validated view per service for this response only.
  const services = new Map();
  return registry.catalog(options).map(entry => {
    const key=registry.pathKey(entry.dataRoot), online=entry.online;
    if (!services.has(key)) {
      let state;
      try { state=registry.stateAt(entry.dataRoot); }
      catch { /* Report availability without exposing unreadable state. */ }
      services.set(key,{
        projects:new Map(Object.values(state?.projects||{}).filter(p=>typeof p?.workspace==='string').map(p=>[registry.pathKey(p.workspace),p])),
        facts:stateFacts(state),
        ...(online?{version:serviceVersion(entry.dataRoot)}:{})
      });
    }
    const service=services.get(key),project=service.projects.get(registry.pathKey(entry.workspace));
    const tasks=Object.values(project?.tasks||{}),taskCount=tasks.length;
    const activeTaskCount=tasks.filter(task=>!require('./core/task-state.cjs').terminal(task)).length;
    return { key:entry.key, projectId:project?.id||entry.projectId, title:project?.title, workspace:entry.workspace, dataRoot:entry.dataRoot, workspaceExists:entry.workspaceExists,
      dataExists:entry.dataExists, online, taskCount, activeTaskCount, completed:!!project?.completedAt, paused:!!project?.paused,
      estimate:project && taskCount ? completionEstimates(project, { tasks, online, includeGoal:false }).overall : undefined,
      ...service.facts, ...(online ? {serviceVersion:service.version} : {}) };
  });
}
// [AI-added] 2026-09-19 00:35
// [AI-added] 2026-09-19 00:35
function catalogEntry(key, options = {}) {
  const entry = registry.catalog(options).find(item => item.key === key);
  if (!entry) throw Error('项目不在系统目录清单中，请返回主页刷新');
  if (!entry.workspaceExists) throw Error('项目工作目录已不存在，请核对项目位置');
  if (!entry.dataExists) throw Error('项目服务目录不可用，请核对目录位置或重新接入项目');
  return entry;
}
// [AI-added] 2026-09-19 00:35
// The gateway holds one server-side admin session per project service in memory.
// The admin token never leaves this process; browsers only hold the catalog session.
async function requestTicket(root) {
  const endpoint = read(path.join(root,'endpoint.json'));
  if (!Number.isInteger(endpoint.port) || endpoint.port<1 || endpoint.port>65535) throw Error('项目服务端口无效，请核实该服务');
  const base = `http://127.0.0.1:${endpoint.port}`;
  const token = fs.readFileSync(path.join(root,'admin-token'),'utf8').trim();
  const ticketResponse = await fetch(base + '/admin/ticket', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
  return {base,ticketResponse};
}
async function gatewayLogin(entry) {
  // The authenticated ticket request is also the online check. A full
  // /status includes every task, receipt summary and binding in the service.
  const {base,ticketResponse}=await requestTicket(entry.dataRoot).catch(async error=>{
    if(error.code!=='ENOENT' && error.cause?.code!=='ECONNREFUSED')throw error;
    await wizard.start(entry.dataRoot);
    return requestTicket(entry.dataRoot);
  });
  let ticketResult; try { ticketResult = JSON.parse(await ticketResponse.text()); } catch { throw Error('目标项目服务尚未支持 Web 管理台，请在安全边界重启该项目服务'); }
  if (!ticketResponse.ok || typeof ticketResult.ticket !== 'string') throw Error(ticketResult.error || '目标项目服务尚未支持 Web 管理台，请在安全边界重启该项目服务');
  const ticket = ticketResult.ticket;
  const loginResponse = await fetch(base + '/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(5000) });
  const loginResult = await loginResponse.json().catch(() => ({}));
  if (!loginResponse.ok || !loginResult.csrf) throw Error(loginResult.error || '目标项目登录失败');
  const cookie = (loginResponse.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie.startsWith('td_admin=')) throw Error('目标项目登录失败：未返回会话');
  return { base, cookie, csrf: loginResult.csrf, expiresAt: Date.now() + 7.5 * 3600000 };
}
function consoleFile(home) { return path.join(registry.systemIndexRoot(home), 'console.json'); }
async function reuse({ stateFile, home } = {}) {
  let state; try { state = read(stateFile || consoleFile(home)); } catch { return null; }
  if (!state || !Number.isInteger(state.port) || typeof state.token !== 'string' || !alive(state.pid)) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/catalog/ticket`, { method: 'POST', headers: { Authorization: 'Bearer ' + state.token }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const { url } = await response.json(); if (typeof url === 'string') return url;
  } catch { /* A stale or unavailable console record cannot be reused. */ }
  return null;
}
async function serve({port=0,registryOptions={},stateFile}={}) {
  const record=stateFile||(process.env.NODE_TEST_CONTEXT?null:consoleFile()),token=crypto.randomBytes(32).toString('hex');
  // [AI-added] 2026-09-19 00:35
  const gatewaySessions=new Map(),activeStreams=new Set(),gatewayLogins=new Map(),projectCreations=new Map();
  async function gatewaySession(key,refresh=false){
    const cached=gatewaySessions.get(key);
    if(!refresh&&cached&&cached.expiresAt>Date.now())return cached;
    if(gatewayLogins.has(key))return gatewayLogins.get(key);
    const pending=gatewayLogin(catalogEntry(key,registryOptions)).then(session=>{gatewaySessions.set(key,session);return session;}).finally(()=>gatewayLogins.delete(key));
    gatewayLogins.set(key,pending);return pending;
  }
  async function gatewayFetch(key,apiPath,{method='GET',payload}={}){
    let lastError;
    for(let attempt=0;attempt<2;attempt++){
      const session=await gatewaySession(key,attempt>0);
      let response;
      try{
        response=await fetch(session.base+'/admin/api/'+apiPath,{method,headers:{Cookie:session.cookie,...(method==='POST'?{'Content-Type':'application/json','X-CSRF-Token':session.csrf,Origin:session.base}:{})},...(payload!==undefined?{body:JSON.stringify(payload)}:{}),signal:AbortSignal.timeout(30000)});
      }catch(error){lastError=error;gatewaySessions.delete(key);continue;}
      if(response.status===401&&attempt===0){gatewaySessions.delete(key);continue;}
      return response;
    }
    throw Error('无法连接项目服务：'+(lastError?.message||'未知错误'));
  }
  async function forwardJson(res,key,apiPath,{method='GET',payload}={}){
    const upstream=await gatewayFetch(key,apiPath,{method,payload});
    const headers={'Content-Type':upstream.headers.get('content-type')||'application/json; charset=utf-8','Cache-Control':'no-store'};
    const disposition=upstream.headers.get('content-disposition');if(disposition)headers['Content-Disposition']=disposition;
    res.writeHead(upstream.status,headers);res.end(await upstream.text());
  }
  // [AI-added] 2026-09-21
  async function gatewayJson(key,apiPath,{method='GET',payload}={}){
    const upstream=await gatewayFetch(key,apiPath,{method,payload}),value=JSON.parse(await upstream.text()||'{}');
    if(!upstream.ok||value.ok===false)throw Error(value.error||`项目服务拒绝了该操作（HTTP ${upstream.status}）`);
    return value;
  }
  // [AI-added] 2026-09-21
  async function waitOffline(root,deadlineMs=15000){
    const deadline=Date.now()+deadlineMs;
    while(Date.now()<deadline){if(!await wizard.online(root))return true;await new Promise(resolve=>setTimeout(resolve,200));}
    return !await wizard.online(root);
  }
  async function forwardStream(req,res,key,session){
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    const cursor=req.headers['last-event-id'];
    const validCursor=/^\d{1,16}$/.test(cursor) && Number.isSafeInteger(Number(cursor));
    const search=new URL(req.url,'http://127.0.0.1').search;
    const timer=setTimeout(cancel,Math.max(1000,session.expires-Date.now()));
    timer.unref();
    activeStreams.add(controller);
    res.once('close',cancel);
    try {
      let upstream;
      for(let attempt=0;attempt<2;attempt++){
        const gateway=await gatewaySession(key,attempt>0);
        if(controller.signal.aborted)return;
        // Pass only the validated browser cursor and the gateway's own cookie.
        const headers={Cookie:gateway.cookie,...(validCursor?{'Last-Event-ID':cursor}:{})};
        try{upstream=await fetch(gateway.base+'/admin/api/stream'+search,{headers,signal:controller.signal});}
        catch{if(controller.signal.aborted)return;gatewaySessions.delete(key);continue;}
        if(upstream.status===401&&attempt===0){
          await upstream.body?.cancel();gatewaySessions.delete(key);upstream=null;continue;
        }
        break;
      }
      if(!upstream)return json(res,502,{error:'无法连接项目服务事件流'});
      if(!upstream.ok||!upstream.body){
        const text=await upstream.text().catch(()=>'');
        res.writeHead(upstream.status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
        res.end(text);return;
      }
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store',Connection:'keep-alive'});
      for await(const chunk of upstream.body){
        if(res.destroyed||res.writableEnded)break;
        if(!res.write(chunk))await require('node:events').once(res,'drain',{signal:controller.signal});
      }
    } catch(error) {
      if(!res.headersSent && !controller.signal.aborted)throw error;
    } finally {
      clearTimeout(timer);
      activeStreams.delete(controller);
      res.off('close',cancel);
      if((res.headersSent || controller.signal.aborted) && !res.writableEnded && !res.destroyed)res.end();
      controller.abort();
    }
  }
  const tickets=new Map(),sessions=new Map(),assets={'/catalog/':'index.html','/catalog/app.js':'app.js','/catalog/style.css':'style.css','/catalog/task-board.mjs':'task-board.mjs','/catalog/project-setup.mjs':'project-setup.mjs','/catalog/command-policy.mjs':'command-policy.mjs'};
  const cleanup=setInterval(()=>{const now=Date.now();for(const[key,expires]of tickets)if(expires<now)tickets.delete(key);for(const[key,value]of sessions)if(value.expires<now)sessions.delete(key);},60000);cleanup.unref();
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1'),host=`127.0.0.1:${req.socket.localPort}`,origin=`http://${host}`;
    if(req.headers.host!==host||(req.headers.origin&&req.headers.origin!==origin))return json(res,403,{error:'仅允许本机同源访问'});
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if(req.method==='GET'&&url.pathname==='/'){res.writeHead(302,{Location:'/catalog/'});res.end();return;}
      // The catalog and project gateway share console-web/.
      if(req.method==='GET'&&assets[url.pathname]){const file=assets[url.pathname];res.writeHead(200,{'Content-Type':/\.m?js$/.test(file)?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(fs.readFileSync(path.join(__dirname,'console-web',file)));return;}
      // [AI-added] 2026-09-21 10:20: The header version badge renders before login, so a stale
      // launcher is recognizable without a session. Read-only, loopback same-origin only.
      if(req.method==='GET'&&url.pathname==='/catalog/api/version')return json(res,200,{runtimeVersion:require('../package.json').version});
      if(req.method==='POST'&&url.pathname==='/catalog/login'){
        if(req.headers.origin!==origin)throw Error('需要同源登录');const input=await body(req),expires=tickets.get(input.ticket);tickets.delete(input.ticket);
        if(!expires||expires<Date.now())return json(res,401,{error:'登录票据已失效，请重新运行 web-console.bat'});
        const id=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(24).toString('hex');sessions.set(id,{csrf,expires:Date.now()+8*3600000});
        return json(res,200,{csrf},{'Set-Cookie':`td_catalog=${id}; HttpOnly; SameSite=Strict; Path=/catalog; Max-Age=28800`});
      }
      // [AI-added] 2026-09-17 19:20
      if(req.method==='POST'&&url.pathname==='/catalog/ticket'){
        if(req.headers.origin||req.headers.authorization!=='Bearer '+token)return json(res,401,{error:'需要本地启动器'});
        if(tickets.size>=100)tickets.clear();
        return json(res,200,{url:createTicket()});
      }
      const session=sessions.get(cookie(req));if(!session||session.expires<Date.now())return json(res,401,{error:'请重新运行 web-console.bat'});
      if(req.method==='GET'&&url.pathname==='/catalog/api/session')return json(res,200,{csrf:session.csrf});
      if(req.method==='GET'&&url.pathname==='/catalog/api/projects')return json(res,200,{projects:projectView(registryOptions),observedAt:new Date().toISOString()});
      if(req.method==='POST'&&url.pathname==='/catalog/api/projects'){
        if(req.headers.origin!==origin||req.headers['x-csrf-token']!==session.csrf)return json(res,403,{error:'同源控制校验失败'});
        const setup=require('./core/project-setup.cjs').validate(await body(req)),key=registry.keyOf(setup.workspace);
        // Serialize setup for the same workspace only. Members connect independently afterwards.
        const previous=projectCreations.get(key)||Promise.resolve();
        const pending=previous.catch(()=>{}).then(async()=>{
          const entry=registry.catalog(registryOptions).find(item=>registry.pathKey(item.workspace)===registry.pathKey(setup.workspace));
          const roots=require('./core/data-root.cjs'),root=entry?.dataRoot||roots.projectDataRoot(setup.workspace);
          roots.ensureProjectLayout(setup.workspace,root);wizard.initialize(root);
          await wizard.start(root);
          const result=await wizard.request(root,{action:'create-web-project',setup});
          registry.register(root,[setup.workspace],registryOptions);
          return {...result,key,workspace:setup.workspace};
        });
        projectCreations.set(key,pending);
        try{return json(res,200,await pending);}finally{if(projectCreations.get(key)===pending)projectCreations.delete(key);}
      }
      // [AI-added] 2026-09-21: per-project service lifecycle from the home page.
      if(req.method==='POST'&&url.pathname==='/catalog/api/service'){
        if(req.headers.origin!==origin||req.headers['x-csrf-token']!==session.csrf)return json(res,403,{error:'同源控制校验失败'});
        const input=await body(req);
        if(!['start','stop','restart'].includes(input.action))throw Error('服务操作只支持 start、stop、restart');
        const entry=catalogEntry(input.key,registryOptions);
        if(input.action==='start'){
          if(!await wizard.online(entry.dataRoot))await wizard.start(entry.dataRoot);
          return json(res,200,{ok:true,action:'start',online:true,serviceVersion:serviceVersion(entry.dataRoot)});
        }
        if(input.confirmed!==true)return json(res,400,{error:'停止或重启服务需要确认'});
        const facts=serviceFacts(entry.dataRoot);
        if(await wizard.online(entry.dataRoot)){
          const overview=await gatewayJson(input.key,'overview');
          await gatewayJson(input.key,'commands',{method:'POST',payload:{commandId:crypto.randomUUID(),instanceId:overview.instanceId,revision:overview.revision,action:'stop',confirmed:true,reason:`统一控制台主页${input.action==='restart'?'重启':'停止'}服务`}});
          gatewaySessions.delete(input.key);
          if(!await waitOffline(entry.dataRoot))throw Error('服务未在 15 秒内退出，请在项目服务窗口核实后再操作');
        }
        if(input.action==='restart')await wizard.start(entry.dataRoot);
        const online=Boolean(await wizard.online(entry.dataRoot));
        return json(res,200,{ok:true,action:input.action,online,...facts,serviceVersion:online?serviceVersion(entry.dataRoot):null});
      }
      // [AI-added] 2026-09-19: operator cleanup of catalog entries whose workspace vanished; index-only.
      if(req.method==='POST'&&url.pathname==='/catalog/api/cleanup-invalid'){
        if(req.headers.origin!==origin||req.headers['x-csrf-token']!==session.csrf)return json(res,403,{error:'同源控制校验失败'});
        return json(res,200,registry.pruneInvalid(registryOptions));
      }
      // [AI-added] 2026-09-19 00:35
      // [AI-added] 2026-09-19 00:35: same-origin gateway to the selected project service.
      const gatewayMatch=url.pathname.match(/^\/catalog\/api\/p\/([^/]+)\/(ensure|overview|events|diagnostics|commands|stream|join-invite)$/);
      if(gatewayMatch){
        const[,key,action]=gatewayMatch;
        if(action==='ensure'){
          if(req.method!=='POST')return json(res,405,{error:'ensure 需要 POST'});
          if(req.headers.origin!==origin||req.headers['x-csrf-token']!==session.csrf)return json(res,403,{error:'同源控制校验失败'});
          await gatewaySession(key);return json(res,200,{online:true});
        }
        if(action==='commands'){
          if(req.method!=='POST')return json(res,405,{error:'commands 需要 POST'});
          if(req.headers.origin!==origin||req.headers['x-csrf-token']!==session.csrf)return json(res,403,{error:'同源控制校验失败'});
          return await forwardJson(res,key,'commands',{method:'POST',payload:await body(req)});
        }
        if(action==='stream'){
          if(req.method!=='GET')return json(res,405,{error:'stream 需要 GET'});
          return await forwardStream(req,res,key,session);
        }
        if(req.method!=='GET')return json(res,405,{error:'该接口仅支持 GET'});
        return await forwardJson(res,key,action+url.search);
      }
      return json(res,404,{error:'目录接口不存在'});
    } catch(error){return json(res,400,{error:error.message});}
  });
  // [AI-added] 2026-09-17 19:20
  let bound=null;
  for(let attempt=0;attempt<20;attempt++)try{
    await new Promise((resolve,reject)=>{const onError=error=>{server.off('listening',onListening);reject(error);},onListening=()=>{server.off('error',onError);resolve();};server.once('error',onError);server.once('listening',onListening);server.listen(port+attempt,'127.0.0.1');});
    bound=server.address().port;break;
  }catch(error){if(error.code!=='EADDRINUSE'||attempt===19)throw error;}
  if(record)atomic(record,{version:1,pid:process.pid,port:bound,token,startedAt:new Date().toISOString()});
  const createTicket=()=>{const ticket=crypto.randomBytes(32).toString('hex');tickets.set(ticket,Date.now()+60000);return `http://127.0.0.1:${server.address().port}/catalog/#ticket=${ticket}`;};
  // [AI-added] 2026-09-19 00:35: also drop forwarded project streams and gateway sessions on shutdown.
  const close=()=>new Promise(resolve=>{clearInterval(cleanup);for(const controller of activeStreams)controller.abort();activeStreams.clear();gatewaySessions.clear();server.close(resolve);server.closeAllConnections();
    if(record)try{const current=read(record);if(current.pid===process.pid&&current.port===bound)fs.rmSync(record,{force:true});}catch{}});
  return {server,createTicket,close,port:bound,projectView:()=>projectView(registryOptions)};
}
module.exports={serve,reuse,consoleFile,projectView,catalogEntry,gatewayLogin};
