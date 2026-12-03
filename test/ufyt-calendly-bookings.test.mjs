import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {readFileSync} from 'node:fs';
import {database} from './d1-fixture.mjs';
import {importCalendlyBooking,handleCalendlyBooking} from '../ufyt-calendly-bookings.js';
import worker from '../worker.js';
import {processBookingMessages} from '../ufyt-email-sequence.js';

const originalFetch=globalThis.fetch;after(()=>globalThis.fetch=originalFetch);
const now=()=>new Date('2026-12-03T22:30:00.000Z');
const input=(extra={})=>({eventKey:'a'.repeat(64),revision:0,status:'confirmed',name:'Alonzo Bass',emails:['alonzo@example.test'],phone:'+17635550100',timeZone:'America/Los_Angeles',start:'2026-12-07T23:30:00.000Z',end:'2026-12-08T00:00:00.000Z',bookingUrl:'https://calendly.com/reschedulings/11111111-2222-3333-4444-555555555555',...extra});
function setup(){
 const {sql,db}=database();sql.exec(readFileSync(new URL('../migrations/0010_calendly_booking_imports.sql',import.meta.url),'utf8'));
 const env={DB:db,UFYT_INTEGRATION_SECRET:'test-secret',UFYT_RESEND_API_KEY:'test-key',UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED:'true'};
 globalThis.fetch=async()=>assert.fail('CRM import must never send a confirmation, alert, calendar invitation, or customer mail');
 const add=(email='alonzo@example.test',name='Alonzo Bass')=>Number(sql.prepare("INSERT INTO leads(source,name,email,phone,status,dedupe_key) VALUES('taxes',?,?,'7635550100','new',?)").run(name,email,`email:${email.toLowerCase()}`).lastInsertRowid);
 const apply=body=>importCalendlyBooking(env,body,{now:now()});
 return {sql,env,add,apply};
}
test('existing lead receives one CRM meeting and normal jobs without any confirmation or repeated Trevon invitation',async()=>{
 const {sql,add,apply}=setup(),id=add();sql.prepare("INSERT INTO email_sequence(lead_id,step,send_at) VALUES(?,1,'2026-12-10 00:00:00')").run(id);
 const first=await apply(input());const second=await apply(input());
 assert.equal(first.leadId,id);assert.equal(first.clientConfirmationSent,false);assert.equal(first.staffInviteSent,false);assert.equal(second.duplicate,true);
 assert.equal(sql.prepare('SELECT count(*) n FROM leads').get().n,1);assert.equal(sql.prepare('SELECT count(*) n FROM lead_bookings').get().n,1);
 const lead=sql.prepare('SELECT * FROM leads').get();assert.equal(lead.status,'booked');assert.equal(lead.next_action_date,'2026-12-07T23:30:00.000Z');assert.match(lead.next_action,/3:30 PM PST/);
 assert.equal(sql.prepare('SELECT status FROM email_sequence').get().status,'cancelled');
 const jobs=sql.prepare('SELECT kind FROM booking_messages ORDER BY kind').all().map(r=>r.kind);
 assert.deepEqual(jobs,['assume_showed','lead_1h','lead_24h','sales_15m','sales_outcome']);
 assert.equal(sql.prepare("SELECT count(*) n FROM activity_log WHERE activity_type='call_booked'").get().n,1);
 assert.equal(sql.prepare("SELECT count(*) n FROM activity_log WHERE activity_type='email_sent'").get().n,0);
 assert.equal(sql.prepare("SELECT count(*) n FROM meta_conversion_events WHERE event_name='Schedule'").get().n,1);
});
test('new Calendly contact enters canonical CRM without form acknowledgement or acquisition emails',async()=>{
 const {sql,apply}=setup();const result=await apply(input());assert.ok(result.leadId);
 assert.equal(sql.prepare('SELECT surface FROM leads').get().surface,'calendly');
 assert.equal(sql.prepare('SELECT count(*) n FROM email_sequence').get().n,0);assert.equal(sql.prepare('SELECT status FROM leads').get().status,'booked');
 await apply(input({eventKey:'b'.repeat(64),emails:['ALONZO@example.test']}));assert.equal(sql.prepare('SELECT count(*) n FROM leads').get().n,1);
});
test('identity matches exact email, never fuzzy name, and ambiguous guest matches are held',async()=>{
 const {sql,add,apply}=setup();add();const other=add('other@example.test','Different Person');
 const r=await apply(input({emails:['other@example.test'],name:'Alonzo Bass'}));assert.equal(r.leadId,other);
 await assert.rejects(apply(input({eventKey:'b'.repeat(64),emails:['alonzo@example.test','other@example.test']})),/identity/);
 assert.equal(sql.prepare('SELECT count(*) n FROM lead_bookings').get().n,1);
});
test('cancellation retires only its own jobs; unrelated 9:30 appointment is byte-for-byte unchanged',async()=>{
 const {sql,add,apply}=setup();const id=add();const other=add('untouched@example.test','Unchanged 9:30');
 sql.prepare("INSERT INTO lead_bookings(booking_id,lead_id,name,email,start_at,end_at,status) VALUES('existing-930',?,'Unchanged 9:30','untouched@example.test','2026-12-04 17:30:00','2026-12-04 18:00:00','confirmed')").run(other);
 sql.exec("INSERT INTO booking_messages(booking_id,kind,send_at) VALUES('existing-930','lead_1h','2026-12-04 16:30:00')");
 const before=JSON.stringify(sql.prepare("SELECT * FROM lead_bookings WHERE booking_id='existing-930'").get());
 await apply(input());await apply(input({revision:1,status:'cancelled'}));
 assert.equal(sql.prepare('SELECT status FROM leads WHERE id=?').get(id).status,'contacted');
 assert.equal(sql.prepare("SELECT count(*) n FROM booking_messages WHERE booking_id!='existing-930' AND status='pending'").get().n,0);
 assert.equal(JSON.stringify(sql.prepare("SELECT * FROM lead_bookings WHERE booking_id='existing-930'").get()),before);
 assert.equal(sql.prepare("SELECT status FROM booking_messages WHERE booking_id='existing-930'").get().status,'pending');
});
test('Calendly replacement reschedule and late old cancellation retain the new CRM meeting',async()=>{
 const {sql,add,apply}=setup(),id=add();await apply(input());
 const moved=input({eventKey:'b'.repeat(64),start:'2026-12-08T00:30:00.000Z',end:'2026-12-08T01:00:00.000Z'});
 await apply(moved);await apply(input({revision:1,status:'cancelled'}));
 const lead=sql.prepare('SELECT * FROM leads WHERE id=?').get(id);assert.equal(lead.status,'booked');assert.equal(lead.next_action_date,moved.start);
 assert.equal(sql.prepare("SELECT status FROM lead_bookings WHERE booking_id=?").get('calendly-'+'b'.repeat(64)).status,'confirmed');
});
test('in-place reschedule moves pending reminders but never resets a sent reminder',async()=>{
 const {sql,add,apply}=setup();add();await apply(input());
 sql.exec("UPDATE booking_messages SET status='sent',email_id='already-sent' WHERE kind='lead_24h'");
 const moved=input({revision:1,start:'2026-12-09T23:30:00.000Z',end:'2026-12-10T00:00:00.000Z'});await apply(moved);await apply(moved);
 assert.equal(sql.prepare("SELECT count(*) n FROM booking_messages WHERE kind='lead_24h' AND status='sent' AND email_id='already-sent'").get().n,1);
 assert.equal(sql.prepare("SELECT send_at FROM booking_messages WHERE kind='lead_1h'").get().send_at,'2026-12-09 22:30:00');
 assert.equal(sql.prepare('SELECT count(*) n FROM booking_messages').get().n,5);
});
test('stale source revisions cannot resurrect cancelled calls; conflicting same revision is rejected',async()=>{
 const {sql,add,apply}=setup();add();await apply(input());await apply(input({revision:1,status:'cancelled'}));await apply(input());
 assert.equal(sql.prepare('SELECT status FROM lead_bookings').get().status,'cancelled');
 await assert.rejects(apply(input({revision:1,status:'confirmed'})),/Revision mismatch/);
});
test('Calendly-owned client reminders can be excluded while preserving staff and outcome jobs',async()=>{
 const {sql,env,add,apply}=setup();env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED='false';add();await apply(input());
 assert.deepEqual(sql.prepare('SELECT kind FROM booking_messages ORDER BY kind').all().map(x=>x.kind),['assume_showed','sales_15m','sales_outcome']);
});
test('API uses existing auth, bounds JSON and rejects any caller-supplied email behavior flags',async()=>{
 const {env}=setup();
 const request=(body=input(),auth='Bearer test-secret')=>new Request('https://go.unfuckyourtaxes.com/api/ufyt/calendly-booking',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 for(const auth of ['', 'Bearer wrong'])assert.equal((await worker.fetch(request(input(),auth),env,{})).status,401);
 assert.equal((await worker.fetch(request({...input(),sendConfirmation:true}),env,{})).status,400);
 assert.equal((await handleCalendlyBooking(request({...input(),name:'x'.repeat(17000)}),env)).status,413);
 const response=await worker.fetch(request(),env,{});assert.equal(response.status,200);const value=await response.json();assert.equal(value.clientConfirmationSent,false);assert.equal(value.staffInviteSent,false);
});
test('source lease rejects a concurrent import and releases after errors',async()=>{
 const {sql,add,apply}=setup();add();await apply(input());
 sql.prepare('UPDATE calendly_booking_imports SET lease_until=?,lease_token=?').run(now().getTime()+10000,'other-worker');
 await assert.rejects(apply(input({revision:1})),/in progress/);
 sql.exec('UPDATE calendly_booking_imports SET lease_until=0');
 await assert.rejects(apply(input({revision:0,status:'cancelled'})),/Revision mismatch/);
 assert.equal(sql.prepare('SELECT lease_until FROM calendly_booking_imports').get().lease_until,0);
});
test('enabling UFYT reminders later adds only missing future reminders without any immediate email',async()=>{
 const {sql,env,add,apply}=setup();env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED='false';add();await apply(input());
 assert.equal(sql.prepare("SELECT count(*) n FROM booking_messages WHERE kind LIKE 'lead_%'").get().n,0);
 env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED='true';await apply(input());await apply(input());
 assert.equal(sql.prepare("SELECT count(*) n FROM booking_messages WHERE kind LIKE 'lead_%'").get().n,2);
});
test('send-time policy also blocks Calendly client reminders if notification ownership changes',async()=>{
 const {sql,env,add,apply}=setup();add();await apply(input());env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED='false';
 sql.exec("UPDATE booking_messages SET status='sent' WHERE kind NOT LIKE 'lead_%'");
 await processBookingMessages(env,{now:new Date('2026-12-10T00:00:00.000Z')});
 assert.equal(sql.prepare("SELECT count(*) n FROM booking_messages WHERE kind LIKE 'lead_%' AND status='skipped' AND last_error='calendly-client-reminders-disabled'").get().n,2);
});
test('explicit duplicate contacts resolve to their canonical lead while reminders use the Calendly email',async()=>{
 const {sql,add,apply}=setup();const canonical=add('current@example.test');const duplicate=add('older@example.test');
 sql.prepare('UPDATE leads SET duplicate_of_id=? WHERE id=?').run(canonical,duplicate);
 const result=await apply(input({emails:['older@example.test']}));assert.equal(result.leadId,canonical);
 assert.equal(sql.prepare('SELECT email FROM lead_bookings').get().email,'older@example.test');
 assert.equal(sql.prepare('SELECT count(*) n FROM leads').get().n,2);
 await assert.rejects(apply(input({eventKey:'b'.repeat(64),emails:['current@example.test','unknown@example.test']})),/identity/);
});
