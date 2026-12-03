// Retained UFYT leads only. No browser-provided price, contact URL or referral override.
const normalized=value=>String(value||'').trim().toLowerCase();
export function quickLaunchService(data,now=new Date()){
 const problem=normalized(data.tax_problem),unsure=normalized(data.unsure_situation),notice=normalized(data.notice_type);
 const debt=data.has_tax_debt===true||['yes','true','1','owe','not sure'].includes(normalized(data.has_tax_debt))||data.debt_amount||problem.includes('owe')||unsure.includes('owe')||normalized(data.refund_expectation)==='owe'||notice.includes('balance due')||/garnishment|levy|tax lien/.test(normalized(data.collection_actions));
 if(debt){const band=normalized(data.debt_amount).replace(/[,$\s]/g,'').replace(/[–—]/g,'-');return ['0-10000','0-10k'].includes(band)||(/^\d+(\.\d{1,2})?$/.test(band)&&Number(band)<=10000)?'penalty-suitability':null;}
 if(unsure.includes('contact the irs'))return null;
 const deadline=data.notice_deadline?Date.parse(`${data.notice_deadline}T23:59:59Z`):NaN;
 if(notice.includes('audit')||unsure.includes('audit')||(Number.isFinite(deadline)&&deadline<=now.getTime()+7*86400000))return 'service-help';
 if(data.service_interest==='penalty')return 'penalty-suitability';
 if(problem.includes('unfiled')||problem.includes('help filing my tax returns')||problem.includes('filing or organizing')||unsure.includes('help filing')){
  const profile=normalized(data.filing_status);
  if(normalized(data.self_employed)==='yes'||profile==='self-employed')return 'self-employed-prep';
  if(normalized(data.self_employed)==='no'||['individual','married filing jointly'].includes(profile))return 'personal-prep';
  return profile==='business owner'?'service-help':'filing-help';
 }
 if(problem.includes('notice')||unsure.includes('notice'))return 'situation-review';
 return 'service-help';
}
export async function quickLaunchConfirmation(env,{leadId,data,isResolution=false,isInternalTest=false,source='taxes'}){
 if(env.UFYT_QUICK_LAUNCH_ENABLED!=='true'||source!=='taxes'||isResolution||isInternalTest)return null;
 const serviceId=quickLaunchService(data);if(!serviceId)return null;
 const secret=env.UFYT_CHECKOUT_LINK_SECRET;
 if(!secret||secret.length<32)return null;
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`ufyt-quick-confirmation-v1:${leadId}:${serviceId}`)));
 bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
 const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join(''),requestId=`${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
 try{
  const response=await fetch('https://payments.ufyt.dev/api/quick-launch/offers',{method:'POST',headers:{Authorization:`Bearer ${secret}`,'Content-Type':'application/json'},body:JSON.stringify({requestId,serviceId,contact:{name:String(data.name||'').trim(),email:String(data.email||'').trim(),phone:String(data.phone||'').trim()},years:[],details:''}),signal:AbortSignal.timeout(6000),redirect:'error'});
  if(!response.ok)return null;
  const body=await response.json(),url=new URL(body.url);
  if(url.origin!=='https://payments.ufyt.dev'||!/^\/confirmation\/[a-f0-9]{64}$/.test(url.pathname)||url.search||url.hash)return null;
  return url.toString();
 }catch{return null;} // A failed offer must never lose an already captured lead.
}
