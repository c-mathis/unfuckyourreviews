import {readIntegrationJson} from './ufyt-integration-auth.js';
import {scheduleBookingMessages,sqliteDate,formatInstant} from './ufyt-email-sequence.js';
import {enqueueUfytSchedule} from './ufyt-meta-events.js';

const reply=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const safeText=(v,max)=>typeof v==='string' && v.length<=max && !/[\x00-\x1f\x7f<>]/.test(v);
const validDate=v=>typeof v==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v));
const fields=['eventKey','revision','status','name','emails','phone','timeZone','start','end','bookingUrl'];

export function parseCalendlyBooking(body) {
  if(!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(k=>!fields.includes(k)))throw new Error('Invalid Calendly booking');
  if(typeof body.eventKey!=='string' || !/^[a-f0-9]{64}$/.test(body.eventKey) || !Number.isSafeInteger(body.revision) || body.revision<0 ||
    !['confirmed','cancelled'].includes(body.status) || !safeText(body.name,100) || !body.name || !safeText(body.phone,30) || !/^[\d+() .-]*$/.test(body.phone) ||
    !Array.isArray(body.emails) || body.emails.length<1 || body.emails.length>10 || body.emails.some(e=>typeof e!=='string' || e.length>254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(e)) ||
    !validDate(body.start) || !validDate(body.end) || Date.parse(body.end)<=Date.parse(body.start) || Date.parse(body.end)-Date.parse(body.start)>24*3_600_000 ||
    typeof body.timeZone!=='string' || body.timeZone.length>64 || typeof body.bookingUrl!=='string' || !/^https:\/\/(?:www\.)?calendly\.com\/reschedulings\/[a-f0-9-]+$/i.test(body.bookingUrl))throw new Error('Invalid Calendly booking');
  try{new Intl.DateTimeFormat('en-US',{timeZone:body.timeZone});}catch{throw new Error('Invalid Calendly time zone');}
  const parsed=Object.fromEntries(fields.map(k=>[k,body[k]]));
  parsed.emails=[...new Set(parsed.emails.map(e=>e.toLowerCase().trim()))].sort();
  return parsed;
}

async function fingerprint(body){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body)))),b=>b.toString(16).padStart(2,'0')).join('');}

async function resolveLead(env,body,prior) {
  if(body.status==='cancelled' && prior.lead_id)return env.DB.prepare('SELECT * FROM leads WHERE id=?').bind(prior.lead_id).first();
  if(body.emails.length!==1)throw new Error('Invitee identity needs review');
  const placeholders=body.emails.map(()=>'?').join(',');
  const {results}=await env.DB.prepare(`SELECT * FROM leads WHERE source='taxes' AND lower(email) IN (${placeholders})
    ORDER BY CASE WHEN dedupe_key IS NOT NULL THEN 0 ELSE 1 END,created_at DESC,id DESC`).bind(...body.emails).all();
  const matched=new Set(results.map(l=>l.email.trim().toLowerCase()));
  if(matched.size>1 || (!results.length && body.emails.length!==1))throw new Error('Invitee identity needs review');
  if(results.length){
    const candidate=results[0];
    if(!candidate.duplicate_of_id)return candidate;
    const canonical=await env.DB.prepare("SELECT * FROM leads WHERE id=? AND source='taxes' AND duplicate_of_id IS NULL").bind(candidate.duplicate_of_id).first();
    if(!canonical)throw new Error('Canonical invitee identity needs review');
    return canonical;
  }
  if(body.status==='cancelled')return null;
  // An explicitly booked new contact enters CRM without any intake acknowledgement or acquisition sequence.
  const email=body.emails[0];
  await env.DB.prepare(`INSERT OR IGNORE INTO leads(source,name,email,phone,brand,surface,dedupe_key,status,lead_route)
    VALUES('taxes',?,?,?,'Unfuck Your Taxes','calendly',?,'new','ufyt')`).bind(body.name,email,body.phone,`email:${email}`).run();
  return env.DB.prepare("SELECT * FROM leads WHERE source='taxes' AND dedupe_key=?").bind(`email:${email}`).first();
}

function projectMeeting(env,leadId,now) {
  const upcoming=`SELECT b.booking_id FROM lead_bookings b WHERE b.lead_id=${Number(leadId)} AND b.status='confirmed' AND b.start_at>=? ORDER BY b.start_at,b.booking_id LIMIT 1`;
  const value=column=>`(SELECT ${column} FROM lead_bookings b LEFT JOIN calendly_booking_imports i ON i.booking_id=b.booking_id WHERE b.booking_id=(${upcoming}))`;
  const stamp=sqliteDate(now);
  return [
    env.DB.prepare(`UPDATE leads SET status='booked',booked_at=COALESCE(booked_at,datetime('now')),
      booking_url=${value('b.booking_url')},next_action='Call booked: '||COALESCE(${value('i.call_label')},${value("b.start_at||' UTC'")}),
      next_action_date=${value("strftime('%Y-%m-%dT%H:%M:%fZ',b.start_at)")},updated_at=datetime('now')
      WHERE id=? AND EXISTS(${upcoming})`).bind(stamp,stamp,stamp,stamp,leadId,stamp),
    env.DB.prepare(`UPDATE leads SET status='contacted',booked_at=NULL,booking_url=NULL,next_action='Call cancelled in Calendly',
      next_action_date=NULL,updated_at=datetime('now') WHERE id=? AND status='booked' AND NOT EXISTS(${upcoming})`).bind(leadId,stamp),
  ];
}

/** Imports only meeting/CRM facts and queued follow-up jobs. There is no email-sending call in this path. */
export async function importCalendlyBooking(env,input,{now=new Date()}={}) {
  const body=parseCalendlyBooking(input),bookingId=`calendly-${body.eventKey}`,digest=await fingerprint(body);
  await env.DB.prepare('INSERT OR IGNORE INTO calendly_booking_imports(event_key,booking_id) VALUES(?,?)').bind(body.eventKey,bookingId).run();
  const leaseToken=crypto.randomUUID(),lease=now.getTime()+300_000;
  const prior=await env.DB.prepare(`UPDATE calendly_booking_imports SET lease_token=?,lease_until=? WHERE event_key=? AND lease_until<? RETURNING *`)
    .bind(leaseToken,lease,body.eventKey,now.getTime()).first();
  if(!prior)throw new Error('Import in progress');
  try {
    if(prior.applied_revision===body.revision && prior.fingerprint!==digest)throw new Error('Revision mismatch');
    let lead;
    const duplicate=prior.applied_revision>=body.revision;
    if(duplicate){lead=prior.lead_id?await env.DB.prepare('SELECT * FROM leads WHERE id=?').bind(prior.lead_id).first():null;}
    else{
      lead=await resolveLead(env,body,prior);
      if(!lead && body.status!=='cancelled')throw new Error('Invitee identity needs review');
      const start=new Date(body.start),end=new Date(body.end),label=formatInstant(start,'America/Los_Angeles').long;
      const booking={id:bookingId,start,end,email:body.emails[0],name:lead?.name||body.name,phone:body.phone||lead?.phone||'',timeZone:body.timeZone,bookingUrl:body.bookingUrl,source:'calendly'};
      const statements=[];
      if(lead){
        statements.push(env.DB.prepare(`INSERT INTO lead_bookings(booking_id,lead_id,name,email,phone,time_zone,start_at,end_at,booking_url,source,status)
          VALUES(?,?,?,?,?,?,?,?,?,'calendly',?) ON CONFLICT(booking_id) DO UPDATE SET lead_id=excluded.lead_id,name=excluded.name,email=excluded.email,
          phone=excluded.phone,time_zone=excluded.time_zone,booking_url=excluded.booking_url,
          outcome=CASE WHEN start_at!=excluded.start_at OR end_at!=excluded.end_at THEN NULL ELSE outcome END,
          outcome_at=CASE WHEN start_at!=excluded.start_at OR end_at!=excluded.end_at THEN NULL ELSE outcome_at END,
          outcome_by=CASE WHEN start_at!=excluded.start_at OR end_at!=excluded.end_at THEN NULL ELSE outcome_by END,
          start_at=excluded.start_at,end_at=excluded.end_at,status=excluded.status,updated_at=datetime('now')`)
          .bind(bookingId,lead.id,booking.name,booking.email,booking.phone,booking.timeZone,sqliteDate(start),sqliteDate(end),body.bookingUrl,body.status));
        statements.push(env.DB.prepare(`UPDATE booking_messages SET status='cancelled',last_error=?,updated_at=datetime('now')
          WHERE booking_id=? AND status='pending'`).bind(body.status==='cancelled'?'calendly-cancelled':'calendly-updated',bookingId));
        if(body.status==='confirmed'){
          for(const {kind,sendAt} of scheduleBookingMessages(booking,now)){
            if(kind.startsWith('lead_') && env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED!=='true')continue;
            statements.push(env.DB.prepare(`INSERT INTO booking_messages(booking_id,kind,send_at) VALUES(?,?,?)
              ON CONFLICT(booking_id,kind) DO UPDATE SET send_at=excluded.send_at,status='pending',last_error=NULL,updated_at=datetime('now')
              WHERE booking_messages.status='pending' OR (booking_messages.status='cancelled' AND booking_messages.last_error IN ('calendly-cancelled','calendly-updated'))`)
              .bind(bookingId,kind,sqliteDate(sendAt)));
          }
          statements.push(env.DB.prepare("UPDATE email_sequence SET status='cancelled',last_error='booked',updated_at=datetime('now') WHERE lead_id=? AND status='pending'").bind(lead.id));
        }
        statements.push(env.DB.prepare(`INSERT INTO activity_log(lead_id,activity_type,description) VALUES(?,?,?)`)
          .bind(lead.id,body.status==='cancelled'?'call_cancelled':prior.applied_revision<0?'call_booked':'call_updated',
            `Calendly call ${body.status==='cancelled'?'cancelled':prior.applied_revision<0?'booked':'updated'}: ${label}. Calendly confirmation retained; no additional confirmation sent.`));
      }
      statements.push(env.DB.prepare(`UPDATE calendly_booking_imports SET applied_revision=?,fingerprint=?,lead_id=?,call_label=?,applied_at=?,lease_until=0,lease_token=NULL
        WHERE event_key=? AND lease_token=?`).bind(body.revision,digest,lead?.id??null,label,now.toISOString(),body.eventKey,leaseToken));
      if(lead)statements.push(...projectMeeting(env,lead.id,now));
      if(prior.lead_id && prior.lead_id!==lead?.id)statements.push(...projectMeeting(env,prior.lead_id,now));
      await env.DB.batch(statements);
    }
    // Same existing deterministic conversion outbox; replay is harmless and never sends mail.
    const current=await env.DB.prepare('SELECT * FROM lead_bookings WHERE booking_id=?').bind(bookingId).first();
    if(current?.status==='confirmed' && current.lead_id){
      // A notification-policy activation can safely add missing future reminders on replay.
      // INSERT OR IGNORE preserves already-sent/cancelled jobs and their provider idempotency keys.
      if(duplicate && env.UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED==='true'){
        const booking={start:new Date(current.start_at.replace(' ','T')+'Z'),end:new Date(current.end_at.replace(' ','T')+'Z')};
        const reminders=scheduleBookingMessages(booking,now).filter(item=>item.kind==='lead_24h'||item.kind==='lead_1h');
        if(reminders.length)await env.DB.batch(reminders.map(({kind,sendAt})=>env.DB.prepare('INSERT OR IGNORE INTO booking_messages(booking_id,kind,send_at) VALUES(?,?,?)').bind(bookingId,kind,sqliteDate(sendAt))));
      }
      const matched=await env.DB.prepare('SELECT * FROM leads WHERE id=?').bind(current.lead_id).first();
      if(matched)await enqueueUfytSchedule(env,{bookingId,leadId:matched.id,email:matched.email,name:matched.name,phone:current.phone});
    }
    return {success:true,leadId:lead?.id??null,bookingId,duplicate,clientConfirmationSent:false,staffInviteSent:false};
  }finally{
    await env.DB.prepare('UPDATE calendly_booking_imports SET lease_until=0,lease_token=NULL WHERE event_key=? AND lease_token=?').bind(body.eventKey,leaseToken).run();
  }
}

export async function handleCalendlyBooking(request,env) {
  const parsed=await readIntegrationJson(request,env);if(parsed instanceof Response)return parsed;
  try{parseCalendlyBooking(parsed.body);}catch{return reply({success:false,error:'Invalid Calendly booking'},400);}
  try{return reply(await importCalendlyBooking(env,parsed.body));}
  catch{return reply({success:false,error:'Calendly meeting import needs retry or identity review'},409);}
}
