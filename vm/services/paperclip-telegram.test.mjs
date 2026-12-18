import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {telegramChat} from './paperclip-telegram.mjs';
import {chatAcceptance} from './paperclip-chat-accept.mjs';

test('Telegram validates the owner and original prompt before signing the exact request',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const owner='12345',companyId=randomUUID(),updatedAt=new Date().toISOString();
  const issue={id:randomUUID(),companyId,updatedAt,status:'backlog',identifier:'JOSA-234'};
  const a={id:randomUUID(),companyId,updatedAt,type:'request_board_approval',status:'pending',
    payload:{title:'Disposable board test',summary:'No downstream action'}};
  const read=async path=>path.endsWith('/approvals')?[a]:path.endsWith('/issues')?[issue]:a;
  let attempts=0,answer,prompt,override,edited=false;
  const stopped=()=>false;
  const accept=chatAcceptance({companyId,stopped,publicKey:publicKey.export({type:'spki',format:'pem'}),
    request:async(path,body)=>{
      if(!body)return read(path);
      attempts++;
      a.status='approved';
      a.decisionNote=body.decisionNote;
    }});
  const handler=telegramChat({owner,companyId,privateKey,stopped,read,safe:()=>true,
    async send(data){
      if(!data.reply_parameters){
        answer=data.reply_markup.keyboard[0][0].text;
        prompt={chat:{id:12345,type:'private'},message_id:2,date:Math.floor(Date.now()/1000),text:data.text};
        return prompt;
      }
      return {reply_to_message:data.reply_parameters.message_id===2?{...prompt,edit_date:edited?1:undefined}:
        {message_id:3,date:prompt.date,chat:prompt.chat,from:{id:12345,is_bot:false},text:answer,...override}};
    },
    async transport(url,init){
      const status=await accept(JSON.parse(init.body));
      return {status,json:async()=>({accepted:status===200})};
    }});
  assert.equal(await handler({issue:issue.identifier}),'asked');
  const hint={mid:3,answer};
  for(override of [{from:{id:12345,is_bot:true}},{from:{id:12346,is_bot:false}},
    {text:'yes'},{chat:{id:12345,type:'group'}},{date:0},{message_id:5},{edit_date:1},{forward_origin:{}},{via_bot:{}}]){
    assert.equal(await handler(hint),'unverified');
  }
  override={};edited=true;
  assert.equal(await handler(hint),'unverified');
  assert.equal(attempts,0);
  edited=false;
  assert.equal(await handler(hint),'recorded');
  assert.equal(await handler(hint),'unverified');
  assert.equal(attempts,1);
});
