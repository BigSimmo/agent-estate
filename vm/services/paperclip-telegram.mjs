// Gateway hints are untrusted. Telegram's own reply snapshot is the source of truth.
import { randomBytes, createHmac, timingSafeEqual, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { pathToFileURL } from 'node:url';
import { privateChat } from './paperclip-chat-accept.mjs';
import { checkPaperclipPhi, checkSecrets } from './paperclip-phi.mjs';

export function authentic(message, owner, mid, text, since) {
  return message?.message_id === mid && message.chat?.type === 'private' &&
    String(message.chat.id) === owner && String(message.from?.id) === owner &&
    message.from.is_bot === false && message.text === text && !message.edit_date &&
    !message.forward_origin && !message.sender_chat && !message.via_bot &&
    !message.sender_business_bot && !message.business_connection_id && !message.is_automatic_forward &&
    Number.isSafeInteger(message.date) && message.date >= since && message.date <= Math.floor(Date.now()/1000);
}

export function telegramChat({owner, companyId, privateKey, read, send, transport, safe, stopped}) {
  let active, busy = false;
  const host = privateChat({owner, companyId, privateKey, read, transport, chat:owner,
    async deliver(chat, text, issue) {
      if (text.length > 950 || !safe(text) || stopped()) throw Error('Unavailable');
      const expected = 'Accept ' + issue + ' ' + randomBytes(12).toString('hex');
      const sent = await send({text, reply_markup:{keyboard:[[{text:expected}]],one_time_keyboard:true,resize_keyboard:true}});
      if (sent.text !== text || !sent.message_id || String(sent.chat.id) !== owner) throw Error('Delivery uncertain');
      active = {expected, issue, text, at: Date.now(), mid:sent.message_id, date:sent.date};
      return {messageId:String(sent.message_id), expected};
    }
  });
  return async ({issue, mid, answer}) => {
    if (busy || stopped()) return 'unavailable';
    busy = true;
    try {
      if (active && Date.now()-active.at >= 600000) active = undefined;
      if (!answer) {
        if (active || !/^JOSA-[1-9]\d*$/.test(issue)) return 'not-ready';
        const list = await read('/api/issues/' + issue + '/approvals');
        const pending = list.filter(r=>r.status === 'pending');
        if (pending.length !== 1 || pending[0].type !== 'request_board_approval') return 'not-ready';
        const boundRead = await read('/api/approvals/' + pending[0].id + '/issues');
        if (boundRead.length !== 1 || boundRead[0].identifier !== issue) return 'not-ready';
        return await host.ask(pending[0].id) ? 'asked' : 'not-ready';
      }
      const p = active;
      if (!p || answer !== p.expected || !Number.isSafeInteger(mid) || mid <= p.mid) return 'unverified';
      // A quote must exist at the specified position. Never accept a forwarded,
      // synthetic or stale Telegram message, or an edited original question.
      const replyTo = (message_id,quote)=>({message_id,quote,quote_position:0,allow_sending_without_reply:false});
      const check = await send({text:'Checking your Paperclip reply for ' + p.issue + '.',
        reply_parameters:replyTo(mid,p.expected), reply_markup:{remove_keyboard:true}});
      const original = check.reply_to_message;
      if (!authentic(original, owner, mid, p.expected, p.date)) return 'unverified';
      const proof = await send({text:'Verifying this exact request before recording your answer.',
        reply_parameters:replyTo(p.mid,p.text)});
      const q = proof.reply_to_message;
      if (q?.message_id !== p.mid || q.text !== p.text || q.edit_date || String(q.chat.id) !== owner || stopped()) return 'unverified';
      active = undefined;
      const ok = await host.receive({kind:'human',userId:owner,chat:owner,messageId:String(mid),
        replyTo:String(p.mid),at:Math.max(p.at,original.date*1000),text:original.text});
      return ok ? 'recorded' : 'check-board';
    } finally { busy = false; }
  };
}

function sendTelegram(token, owner, payload) {
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('Telegram unavailable'));
    const req=request({hostname:'api.telegram.org',family:4,method:'POST',path:'/bot'+token+'/sendMessage',
      headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(9000)},res=>{
      let data='';
      res.setEncoding('utf8');
      res.on('error',fail);
      res.on('data',s=>{data+=s;if(data.length>65536)req.destroy();});
      res.on('end',()=>{try {
        const reply=JSON.parse(data);
        if (res.statusCode===200 && reply.ok) return resolve(reply.result);
      }catch{} fail();});
    });
    req.on('error',fail);
    req.end(JSON.stringify({...payload, chat_id:owner,protect_content:true,link_preview_options:{is_disabled:true}}));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {readEstop}=await import('./paperclip-ops-common.mjs');
  const {redactObjectPatientData}=await import('./vendor/patient-filter.mjs');
  const {token, owner, companyId, pem}=JSON.parse(readFileSync(process.env.CREDENTIALS_DIRECTORY+'/telegram','utf8'));
  const stopped=()=>readEstop(process.env.PAPERCLIP_ESTOP_FILE).active;
  const handler=telegramChat({owner,companyId,privateKey:createPrivateKey(pem),stopped,
    safe:text=>{
      const obj={text}, mask=redactObjectPatientData(obj);
      return !mask.blocked && !mask.changed && !checkSecrets(obj).blocked && !checkPaperclipPhi(obj).blocked;
    },
    send: payload=>sendTelegram(token,owner,payload),
    async read(path){
      const key=readFileSync(process.env.CREDENTIALS_DIRECTORY+'/board','utf8').trim();
      const r=await fetch('http://127.0.0.1:3101'+path,{redirect:'error',signal:AbortSignal.timeout(6000),
        headers:{authorization:'Bearer '+key}});
      if (!r.ok) throw Error('Read failed');
      return r.json();
    }
  });
  const seen=new Set();
  createServer(async(req,res)=>{
    const end=(status,result)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({result}));};
    try {
      if(req.method!=='POST'||req.url!=='/_paperclip_chat' || !/^[1-9]\d{0,2}$/.test(req.headers['content-length']||''))return end(400,'invalid');
      let body='';
      for await(const part of req){ body+=part; if(body.length>999)return end(400,'invalid'); }
      const mac=createHmac('sha256',token).update('paperclip-hint-v1\n'+body).digest();
      const sig=Buffer.from(req.headers['x-hint']||'','hex');
      if(mac.length!==sig.length||!timingSafeEqual(mac,sig))return end(403,'denied');
      const input=JSON.parse(body);
      if(!Number.isSafeInteger(input.at)||Math.abs(Date.now()-input.at)>45000||seen.has(input.mid))return end(409,'expired');
      seen.add(input.mid);setTimeout(()=>seen.delete(input.mid),100000).unref();
      return end(200,await handler(input));
    } catch { return end(503,'check-board'); }
  }).listen(43810,'127.0.0.1');
}
