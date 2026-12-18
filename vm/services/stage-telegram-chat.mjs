// Build a new staging tree, never write into a running package.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
const [,,source,out,company,user]=process.argv;
if(!/^[a-f0-9-]{36}$/.test(company)||!/^[a-zA-Z0-9_-]{10,64}$/.test(user))throw Error('Missing owner');
const profile='paperclip-chat-accept-v1';
const file='/var/lib/paperclip-chat/board';
const origin='https://paperclip.joshsimpson.me';
mkdirSync(out);
function stage(name, edits) {
  let body=readFileSync(join(source,name),'utf8');
  for(const [before,after] of edits){
    if(body.split(before).length!==2)throw Error('Unsupported '+name+' at '+before.slice(0,40));
    body=body.replace(before,()=>after);
  }
  writeFileSync(join(out,name),body,{flag:'wx'});
}
const start='router.post("/board-api-keys", validate(createBoardApiKeyBodySchema), async (req, res) => {';
const button=`<!doctype html><html lang="en"><meta charset="utf-8"><title>Hermes Local · Paperclip</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><main>
<h1>Hermes Local · Paperclip</h1>
<p>Enable verified Telegram decisions for Josh Agents for 30 days. Only the private Hermes Local chat can submit a reply.</p>
<p>The service can read linked approval requests and record one matching acceptance. It cannot approve hires, override budgets, deploy changes or send email.</p>
<button id="enable">Enable verified chat acceptance</button><p id="result" role="status"></p></main>
<script src="/api/chat-enrol/client.js"></script></html>`;
const js=`document.getElementById('enable').onclick=async function(){
  this.disabled=true;
  const result=document.getElementById('result');
  result.textContent='Enabling…';
  try {
    const response=await fetch('/api/board-api-keys',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({companyId:'${company}',name:'Hermes Local verified chat',lockedProfile:'${profile}'})});
    result.textContent=response.status===201&&(await response.json()).installed===true?'Verified chat credential installed.':'Not installed. Check board access and registration status.';
  }catch{result.textContent='Registration uncertain. Check before retrying.';}
};`;
stage('access.js',[
 [start,`
    function isChatOwner(req) {
        return req.actor.type === 'board' && req.actor.source === 'session' &&
            req.actor.userId === '${user}' && req.get('x-forwarded-host') === 'paperclip.joshsimpson.me';
    }
    router.get(['/chat-enrol', '/chat-enrol/client.js'], (req,res)=>{
        if(!isChatOwner(req)) return res.sendStatus(403);
        assertCompanyAccess(req,'${company}');
        res.set('Cache-Control','no-store').set('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
        if(req.path.endsWith('.js'))return res.type('js').send(${JSON.stringify(js)});
        return res.type('html').send(${JSON.stringify(button)});
    });
    ${start}
        const enrol=req.body.lockedProfile==='${profile}';
        if(enrol){
            if(!isChatOwner(req)||req.get('origin')!=='${origin}'||req.body.companyId!=='${company}'||
                req.body.scopes!==undefined||req.body.expiresAt!==undefined||req.body.name!=='Hermes Local verified chat') return res.sendStatus(403);
            if(fs.existsSync('${file}'))return res.sendStatus(409);
            req.body.expiresAt=new Date(Date.now()+30*86400000);
        }`],
 ['res.status(201).json(key);',`if(enrol){
            fs.writeFileSync('${file}',key.token,{flag:'wx',mode:0o600});
            return res.status(201).json({installed:true});
        }
        res.status(201).json(key);`]
]);
const auth='const access = await boardAuth.resolveBoardAccess(boardKey.userId);';
stage('auth.js',[[auth,`if (boardKey.lockedProfile === '${profile}') {
                const path = req.originalUrl;
                const read = req.method==='GET' && (/^\\/api\\/approvals\\/[0-9a-f-]{36}(?:\\/issues)?$/.test(path) ||
                    /^\\/api\\/issues\\/JOSA-[1-9][0-9]*\\/approvals$/.test(path));
                const accept = req.method==='POST' && /^\\/api\\/approvals\\/[0-9a-f-]{36}\\/chat-approve$/.test(path);
                if (boardKey.companyId!=='${company}' || boardKey.userId!=='${user}' ||
                    req.socket.remoteAddress!=='127.0.0.1' && req.socket.remoteAddress!=='::ffff:127.0.0.1' ||
                    (!read && !accept)) return _res.status(403).json({error:'chat_credential_restricted'});
            }
            ${auth}`]]);
stage('paperclip-guard-proxy.mjs',[
 ["import http from 'node:http';","import http from 'node:http';\nimport {readFileSync as readChatFile} from 'node:fs';"],
 ["if (!opts.boardKey) throw Error('Chat acceptance unavailable');",`const credential=userOptions.chatCredential ?? readChatFile('${file}','utf8').trim();
      if (!credential) throw Error('Chat acceptance unavailable');`],
 ["authorization: 'Bearer ' + opts.boardKey","authorization: 'Bearer ' + credential"],
 ["async request(path, data) {","async request(path, data, signature) {"],
 ["authorization: 'Bearer ' + credential,","...(signature ? {'x-chat-proof':signature} : {}), authorization: 'Bearer ' + credential,"],
 ["publicKey: userOptions.chatPublicKey ?? process.env.PAPERCLIP_CHAT_PUBLIC_KEY,","publicKey: userOptions.chatPublicKey ?? readChatFile('/etc/paperclip/chat-signing.pub','utf8'),"],
 ["companyId: userOptions.chatCompanyId ?? process.env.PAPERCLIP_CHAT_COMPANY_ID,","companyId: userOptions.chatCompanyId ?? '${company}',"]
]);
stage('approvals.js',[
 ['import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess }',`import { verify as verifyReply } from 'node:crypto';
import { readFileSync as chatFile } from 'node:fs';
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess }`],
 ['if (req.path.endsWith("/chat-approve") && !req.body.decisionNote?.startsWith("Chat decision "))',`if (req.path.endsWith("/chat-approve")) {
            try {
                const data=JSON.parse(req.body.decisionNote.slice("Chat decision ".length));
                if(req.actor.keyLockedProfile!=='${profile}' || req.actor.keyCompanyId!=='${company}' ||
                    data.approvalId!==req.params.id || data.expires<=Date.now() ||
                    !verifyReply(null,Buffer.from(JSON.stringify(['paperclip.chat.accept.v1',data])),
                      chatFile('/etc/paperclip/chat-signing.pub','utf8'),Buffer.from(req.get('x-chat-proof'),'base64')))
                    return res.sendStatus(403);
            } catch {return res.sendStatus(403);}
        }
        if (req.path.endsWith("/chat-approve") && !req.body.decisionNote?.startsWith("Chat decision "))`]
]);
