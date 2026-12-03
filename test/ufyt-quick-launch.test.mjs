import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {quickLaunchService,quickLaunchConfirmation} from '../ufyt-quick-launch.js';
import {database} from './d1-fixture.mjs';
import {enqueueUfytEmailSequence,handleUfytEmailSequenceRequest,processUfytEmailSequence} from '../ufyt-email-sequence.js';

test('approved recommendations preserve debt/referral, scope, urgent-notice and old-answer routing',()=>{
 const cases=[
  [{tax_problem:'I need help filing my tax returns',self_employed:'No'},'personal-prep'],
  [{tax_problem:'I have unfiled returns',self_employed:'Yes'},'self-employed-prep'],
  [{tax_problem:'I need help filing or organizing my taxes',filing_status:'Individual'},'personal-prep'],
  [{tax_problem:'I need help filing my tax returns'},'filing-help'],
  [{tax_problem:'I received an IRS notice'},'situation-review'],
  [{tax_problem:'I received an IRS notice',notice_type:'Audit'},'service-help'],
  [{tax_problem:'I owe taxes',debt_amount:'$0–$10,000'},'penalty-suitability'],
  [{tax_problem:'I need help filing my tax returns',self_employed:'No',debt_amount:'$10,001–$25,000'},null],
  [{tax_problem:'I owe taxes',debt_amount:'Not sure'},null],
  [{unsure_situation:'I need to contact the IRS'},null],
 ];
 for(const[answers,expected]of cases)assert.equal(quickLaunchService(answers),expected);
});
test('handoff is opt-in, server-only, idempotent, privacy-minimized and fails back to captured lead',async()=>{
 const original=globalThis.fetch,calls=[];const base={leadId:42,data:{name:'Fictional Lead',email:'fictional@example.invalid',phone:'2025550100',tax_problem:'I need help filing my tax returns',self_employed:'No',unfiled_years:'3 years'}};
 try{
  globalThis.fetch=async(url,options)=>{calls.push({url,options,body:JSON.parse(options.body)});return Response.json({url:'https://payments.ufyt.dev/confirmation/'+'a'.repeat(64)});};
  assert.equal(await quickLaunchConfirmation({},base),null);
  const env={UFYT_QUICK_LAUNCH_ENABLED:'true',UFYT_CHECKOUT_LINK_SECRET:'fictional-server-only-secret-at-least-32'};
  for(const option of [{isResolution:true},{isInternalTest:true},{source:'web'}])assert.equal(await quickLaunchConfirmation(env,{...base,...option}),null);
  assert.equal(calls.length,0);
  const first=await quickLaunchConfirmation(env,base),second=await quickLaunchConfirmation(env,base);assert.equal(first,second);assert.equal(calls[0].body.requestId,calls[1].body.requestId);
  assert.equal(calls[0].body.serviceId,'personal-prep');assert.deepEqual(calls[0].body.years,[],'a year count never fabricates exact tax years');assert.equal(calls[0].body.details,'');assert(!JSON.stringify(calls[0].body).includes('unfiled_years'));
  assert.match(calls[0].options.headers.Authorization,/^Bearer /);
  globalThis.fetch=async()=>Response.json({url:'https://evil.example/confirmation/'+'a'.repeat(64)});assert.equal(await quickLaunchConfirmation(env,base),null);
  globalThis.fetch=async()=>{throw Error('Fictional upstream failure');};assert.equal(await quickLaunchConfirmation(env,base),null);
 }finally{globalThis.fetch=original;}
});
test('browser accepts only the private payment-domain path; referral/repeat/analytics behavior remains separate',()=>{
 const context={window:{},URL};vm.runInNewContext(readFileSync(new URL('../../marketing/ufyt-confirmation-handoff-v1.js',import.meta.url),'utf8'),context);
 const destination=context.window.ufytConfirmationDestination,valid='https://payments.ufyt.dev/confirmation/'+'a'.repeat(64);
 assert.equal(destination({route:'ufyt',confirmation_url:valid},'/thank-you'),valid);
 for(const result of [{duplicate:true,confirmation_url:valid},{route:'resolution',confirmation_url:valid},{confirmation_url:'https://evil.example/'+valid},{confirmation_url:valid+'?email=private@example.invalid'},{confirmation_url:valid+'#private'}])assert.equal(destination(result,'/old'),'/old');
});
test('verified purchase stops pending acquisition emails and prevents re-enrollment without opting out the customer',async()=>{
 const{sql,db}=database();const oldFetch=globalThis.fetch;
 try{
  sql.prepare("INSERT INTO leads(id,source,name,email,phone,status,lead_route) VALUES(42,'taxes','Fictional Customer','fictional@example.invalid','2025550100','new','ufyt')").run();
  const env={DB:db,UFYT_EMAIL_SEQUENCE_ENABLED:'true',UFYT_PAYMENT_EVENTS_SECRET:'fictional-payment-secret',UFYT_INTEGRATION_SECRET:'fictional-integration-secret',UFYT_RESEND_API_KEY:'fictional-resend'};
  await enqueueUfytEmailSequence(env,{leadId:42,email:'fictional@example.invalid'});
  const request=new Request('https://go.unfuckyourtaxes.com/api/ufyt/meta/purchase',{method:'POST',headers:{Authorization:'Bearer fictional-payment-secret','Content-Type':'application/json'},body:JSON.stringify({eventId:'ufyt_purchase_fictional',orderId:'UFYT-FICTIONAL',email:'fictional@example.invalid',name:'Fictional Customer',amountCents:25000,currency:'usd',paidAt:new Date().toISOString()})});
  const response=await handleUfytEmailSequenceRequest(request,env,'/api/ufyt/meta/purchase');assert.equal(response.status,202);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM email_sequence WHERE status='pending'").get().count,0);
  assert.equal((await enqueueUfytEmailSequence(env,{leadId:42,email:'fictional@example.invalid'})).reason,'paid');
  assert.equal(sql.prepare('SELECT email_opt_out FROM leads WHERE id=42').get().email_opt_out,0);
  // Simulate a cron that had already selected the lead before cancellation.
  sql.prepare("UPDATE email_sequence SET status='pending',send_at='2000-01-01 00:00:00'").run();
  let sends=0;globalThis.fetch=async()=>{sends++;throw Error('Paid customer must not receive acquisition mail');};
  const outcome=await processUfytEmailSequence(env);assert.equal(outcome.sent,0);assert.equal(sends,0);
 }finally{globalThis.fetch=oldFetch;sql.close();}
});
