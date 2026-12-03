import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import worker from '../worker.js';
import {handleCalendlyHostInvite,renderHostInvite,validHostInvite,TREVON} from '../ufyt-calendly-host-invites.js';
const originalFetch=globalThis.fetch;after(()=>globalThis.fetch=originalFetch);
const body=()=>({eventKey:'a'.repeat(64),revision:0,status:'confirmed',summary:'UFYT call — Sample Person',location:'+1 213 555 0100',start:'2026-12-04T17:00:00.000Z',end:'2026-12-04T17:30:00.000Z',stamp:'2026-12-03T06:00:00.000Z'});
const env={UFYT_INTEGRATION_SECRET:'only-a-test-secret',UFYT_RESEND_API_KEY:'test-only-key'};
const request=(value=body(),auth='Bearer only-a-test-secret',method='POST')=>new Request('https://go.unfuckyourtaxes.com/api/ufyt/calendly-host-invite',{method,headers:{Authorization:auth,'Content-Type':'application/json'},...(method==='POST'?{body:JSON.stringify(value)}:{})});
test('only Trevon is addressed; ICS is private and contains no client attendee',()=>{
 const msg=renderHostInvite(body());assert.deepEqual(msg.to,[TREVON]);assert.ok(!msg.cc&&!msg.bcc);
 const ics=Buffer.from(msg.attachments[0].content,'base64').toString().replace(/\r\n /g,'');
 assert.match(ics,/METHOD:REQUEST/);assert.match(ics,/SEQUENCE:0/);assert.match(ics,/CLASS:PRIVATE/);
 assert.equal((ics.match(/ATTENDEE/g)||[]).length,1);assert.match(ics,/mailto:trevon@apextaxteam.com/);
 assert.match(ics,/ORGANIZER;CN="Unfuck Your Taxes":mailto:leads@unfuckyourtaxes.com/);
});
test('updates and cancellation keep UID, increase sequence and use CANCEL status',()=>{
 const original=body(),changed={...original,revision:1,start:'2026-12-04T18:00:00.000Z',end:'2026-12-04T18:30:00.000Z'};
 const cancel={...changed,revision:2,status:'cancelled'};
 const decode=v=>Buffer.from(renderHostInvite(v).attachments[0].content,'base64').toString().replace(/\r\n /g,'');
 const texts=[original,changed,cancel].map(decode);
 assert.equal(new Set(texts.map(s=>s.match(/UID:([^\r]+)/)[1])).size,1);
 assert.match(texts[1],/SEQUENCE:1/);assert.match(texts[1],/DTSTART:20261204T180000Z/);
 assert.match(texts[2],/METHOD:CANCEL/);assert.match(texts[2],/STATUS:CANCELLED/);assert.match(texts[2],/SEQUENCE:2/);
});
test('rejects supplied recipients, header/ICS injection, invalid interval and unbounded input',async()=>{
 for(const value of [{...body(),to:'client@example.test'},{...body(),summary:'Title\r\nATTENDEE:bad@example.test'},{...body(),end:body().start},{...body(),revision:-1}]){
  assert.equal(validHostInvite(value),false);assert.equal((await handleCalendlyHostInvite(request(value),env)).status,400);
 }
 assert.equal((await handleCalendlyHostInvite(request({...body(),summary:'x'.repeat(17000)}),env)).status,413);
});
test('real worker routing requires existing integration auth and never touches CRM',async()=>{
 let mail=[];globalThis.fetch=async(url,options)=>{assert.equal(url,'https://api.resend.com/emails');mail.push(options);return Response.json({id:'provider-test-id'});};
 const fakeEnv={...env,DB:{prepare(){assert.fail('No lead/CRM database reads or writes allowed');}}};
 for(const auth of ['', 'Bearer wrong'])assert.equal((await worker.fetch(request(body(),auth),fakeEnv,{})).status,401);
 const first=await worker.fetch(request(),fakeEnv,{});assert.equal(first.status,200);assert.equal((await first.json()).id,'provider-test-id');
 await worker.fetch(request(),fakeEnv,{});assert.equal(mail.length,2);
 assert.equal(mail[0].headers['Idempotency-Key'],mail[1].headers['Idempotency-Key']);
 assert.equal(mail[0].body,mail[1].body);assert.deepEqual(JSON.parse(mail[0].body).to,[TREVON]);
});
test('provider failures expose only generic errors without leaking keys or customer data',async()=>{
 globalThis.fetch=async()=>Response.json({message:'sensitive provider response'}, {status:500});
 const result=await handleCalendlyHostInvite(request(),env);assert.equal(result.status,502);
 assert.equal((await result.json()).error,'Internal invitation delivery failed');
});
