// Shared bounded reader for server-to-server UFYT integration endpoints.
export async function readIntegrationJson(request,env) {
  const reply=(error,status)=>Response.json({success:false,error},{status,headers:{'Cache-Control':'no-store'}});
  if(request.method!=='POST')return reply('Method not allowed',405);
  if(!env.UFYT_INTEGRATION_SECRET)return reply('Not configured',503);
  const encoder=new TextEncoder();
  const hashes=await Promise.all([request.headers.get('Authorization')||'',`Bearer ${env.UFYT_INTEGRATION_SECRET}`].map(s=>crypto.subtle.digest('SHA-256',encoder.encode(s))));
  const a=new Uint8Array(hashes[0]),b=new Uint8Array(hashes[1]);let diff=0;
  for(let i=0;i<a.length;i++)diff|=a[i]^b[i];
  if(diff)return reply('Unauthorized',401);
  try {
    const reader=request.body?.getReader();if(!reader)throw new Error();
    let size=0;const chunks=[];
    for(;;){const item=await reader.read();if(item.done)break;size+=item.value.length;if(size>16_384){await reader.cancel();return reply('Too large',413);}chunks.push(item.value);}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return {body:JSON.parse(new TextDecoder().decode(bytes))};
  }catch{return reply('Invalid request',400);}
}
