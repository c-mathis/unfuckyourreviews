// Internal-only bridge. It does not call booking/lead/CRM handlers or address invitees.
export const TREVON = 'trevon@apextaxteam.com';
const FROM = 'Unfuck Your Taxes <leads@unfuckyourtaxes.com>';
const ORGANIZER = 'leads@unfuckyourtaxes.com';
const response = (body, status=200) => Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const clean = (s,max) => typeof s==='string' && s.length<=max && !/[\x00-\x1f\x7f<>]/.test(s);
const stamp = date => new Date(date).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const escape = text => text.replace(/\\/g,'\\\\').replace(/;/g,'\\;').replace(/,/g,'\\,').replace(/\r?\n/g,'\\n');

function fold(line) {
  const parts=[]; let current=''; const encoder=new TextEncoder();
  for(const char of line) {
    if(encoder.encode(current+char).length>(parts.length?74:75)) {parts.push(current);current='';}
    current+=char;
  }
  parts.push(current);return parts.map((part,index)=>(index?' ':'')+part).join('\r\n');
}

export function validHostInvite(body) {
  if(!body || typeof body!=='object' || Array.isArray(body)) return false;
  const fields=['eventKey','revision','status','summary','location','start','end','stamp'];
  if(Object.keys(body).some(key=>!fields.includes(key))) return false;
  return typeof body.eventKey==='string' && /^[a-f0-9]{64}$/.test(body.eventKey) && Number.isSafeInteger(body.revision) && body.revision>=0 &&
    ['confirmed','cancelled'].includes(body.status) && clean(body.summary,200) && body.summary.length>0 && clean(body.location,300) &&
    ['start','end','stamp'].every(key=>typeof body[key]==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body[key]) && Number.isFinite(Date.parse(body[key]))) &&
    Date.parse(body.end)>Date.parse(body.start) && Date.parse(body.end)-Date.parse(body.start)<=24*3_600_000;
}

export function renderHostInvite(body) {
  const cancelled=body.status==='cancelled';const method=cancelled?'CANCEL':'REQUEST';
  const when=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',dateStyle:'full',timeStyle:'short'}).format(new Date(body.start));
  const verb=cancelled?'Call cancelled':body.revision?'Call updated':'New call booked';
  const description=`Calendly booking for UFYT.\n${body.location?`Call: ${body.location}\n`:''}Manage this call in Calendly. This invitation is for Trevon only.`;
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Unfuck Your Taxes//Internal Calendly Calls//EN','CALSCALE:GREGORIAN',`METHOD:${method}`,'BEGIN:VEVENT',
    `UID:ufyt-calendly-${body.eventKey}@unfuckyourtaxes.com`,`SEQUENCE:${body.revision}`,`DTSTAMP:${stamp(body.stamp)}`,
    `DTSTART:${stamp(body.start)}`,`DTEND:${stamp(body.end)}`,`SUMMARY:${escape(body.summary)}`,
    `DESCRIPTION:${escape(description)}`,`LOCATION:${escape(body.location||'Phone call')}`,
    `ORGANIZER;CN="Unfuck Your Taxes":mailto:${ORGANIZER}`,
    `ATTENDEE;CN=Trevon;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:${TREVON}`,
    `STATUS:${cancelled?'CANCELLED':'CONFIRMED'}`,'TRANSP:OPAQUE','CLASS:PRIVATE','END:VEVENT','END:VCALENDAR'];
  const ics=lines.map(fold).join('\r\n')+'\r\n';
  const text=`${verb}: ${body.summary}\n\nWhen: ${when} Pacific\n${body.location?`Call: ${body.location}\n`:''}\n${description}`;
  const html='<div style="font-family:Arial,sans-serif;white-space:pre-wrap">'+text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</div>';
  const content=btoa(String.fromCharCode(...new TextEncoder().encode(ics)));
  return {from:FROM,to:[TREVON],subject:`${verb}: ${body.summary}, ${when} Pacific`,text,html,
    attachments:[{filename:'ufyt-calendly-call.ics',content,content_type:`text/calendar; method=${method}`}]};
}

/** Uses the existing integration secret and sender. Recipients and organizer cannot be supplied by callers. */
export async function handleCalendlyHostInvite(request,env) {
  if(new URL(request.url).pathname!=='/api/ufyt/calendly-host-invite') return null;
  if(request.method!=='POST') return response({success:false,error:'Method not allowed'},405);
  if(!env.UFYT_INTEGRATION_SECRET) return response({success:false,error:'Not configured'},503);
  const supplied=request.headers.get('Authorization')||'';
  const encoder=new TextEncoder();
  const [a,b]=await Promise.all([supplied,`Bearer ${env.UFYT_INTEGRATION_SECRET}`].map(s=>crypto.subtle.digest('SHA-256',encoder.encode(s))));
  const aa=new Uint8Array(a),bb=new Uint8Array(b);let diff=0;
  for(let i=0;i<aa.length;i++)diff|=aa[i]^bb[i];
  if(diff) return response({success:false,error:'Unauthorized'},401);
  let body;
  try {
    const reader=request.body?.getReader();if(!reader)throw new Error();
    let size=0;const chunks=[];
    for(;;){const item=await reader.read();if(item.done)break;size+=item.value.length;if(size>16_384){await reader.cancel();return response({success:false,error:'Too large'},413);}chunks.push(item.value);}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    body=JSON.parse(new TextDecoder().decode(bytes));
  } catch {return response({success:false,error:'Invalid invitation'},400);}
  if(!validHostInvite(body))return response({success:false,error:'Invalid invitation'},400);
  if(!env.UFYT_RESEND_API_KEY)return response({success:false,error:'Sender unavailable'},503);
  try {
    const sent=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(10_000),
      headers:{Authorization:`Bearer ${env.UFYT_RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':`ufyt-calendly-host-${body.eventKey}-${body.revision}`},
      body:JSON.stringify(renderHostInvite(body))});
    if(!sent.ok){await sent.body?.cancel();throw new Error();}
    const data=await sent.json();if(typeof data.id!=='string')throw new Error();
    return response({success:true,id:data.id});
  }catch{return response({success:false,error:'Internal invitation delivery failed'},502);}
}
