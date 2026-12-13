import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';

const origin='https://app.logicsrc.com', resource=origin+'/api/plugin/mcp';
const scope='teams:read', hash=s=>createHash('sha256').update(s).digest('base64url');
const nonce=()=>randomBytes(32).toString('base64url');
const callback=uri=>typeof uri==='string' && (
  ['https://chatgpt.com/connector_platform_oauth_redirect','https://claude.ai/api/mcp/auth_callback',
   'https://claude.com/api/mcp/auth_callback'].includes(uri) ||
  /^http:\/\/(localhost|127\.0\.0\.1):[1-9][0-9]{0,4}\/(callback|oauth\/callback)$/.test(uri));
const client=uri=>'ls_'+hash(uri);
const tools=['list_teams','count_teams'].map(name=>({
 name,description:name==='list_teams'?'List up to 100 active LogicSRC team slugs.':'Count active LogicSRC teams.',
 inputSchema:{type:'object',properties:{},additionalProperties:false},
 annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
}));

export function pluginRouter({get,run,all,requireAuth,csrfInput,esc}){
 const r=Router();
 const metadata=origin+'/.well-known/oauth-protected-resource/api/plugin/mcp';
 r.get(['/.well-known/oauth-protected-resource/api/plugin/mcp','/.well-known/oauth-protected-resource'],(_,res)=>
   res.json({resource,authorization_servers:[origin],scopes_supported:[scope]}));
 r.get('/.well-known/oauth-authorization-server',(_,res)=>res.json({
   issuer:origin,authorization_endpoint:origin+'/oauth/authorize',token_endpoint:origin+'/api/oauth/token',
   registration_endpoint:origin+'/api/oauth/register',revocation_endpoint:origin+'/api/oauth/revoke',
   code_challenge_methods_supported:['S256'],grant_types_supported:['authorization_code'],
   response_types_supported:['code'],token_endpoint_auth_methods_supported:['none'],scopes_supported:[scope]
 }));
 // Public clients only. Derive the ID from the exact allowlisted redirect URI.
 r.post('/api/oauth/register',(req,res)=>{
   const uris=req.body?.redirect_uris;
   if(!Array.isArray(uris)||uris.length!==1||!callback(uris[0]))return res.status(400).json({error:'invalid_redirect_uri'});
   res.status(201).json({client_id:client(uris[0]),redirect_uris:uris,token_endpoint_auth_method:'none',
    grant_types:['authorization_code'],response_types:['code'],scope});
 });
 r.all('/oauth/authorize',requireAuth,async(req,res)=>{
   if(!['GET','POST'].includes(req.method))return res.sendStatus(405);
   const q=req.method==='GET'?req.query:req.body;
   if(!q||!callback(q.redirect_uri)||q.client_id!==client(q.redirect_uri)||q.response_type!=='code'||
      q.code_challenge_method!=='S256'||typeof q.code_challenge!=='string'||!/^[\w-]{43}$/.test(q.code_challenge)||
      typeof q.state!=='string'||!q.state||q.state.length>1024||
      (q.scope!==undefined&&q.scope!==scope)||(q.resource!==undefined&&q.resource!==resource))return res.sendStatus(400);
   res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
   if(req.method==='GET'){
     const fields=['redirect_uri','state','client_id','code_challenge','code_challenge_method','response_type','scope','resource']
       .filter(k=>q[k]!==undefined).map(k=>'<input type="hidden" name="'+k+'" value="'+esc(q[k])+'">').join('');
     return res.type('html').send('<title>LogicSRC connection</title><h1>Share team names?</h1><p>Allow '+esc(new URL(q.redirect_uri).origin)+
       ' to read your active team slugs and count for one hour. No vault contents or credentials are shared.</p><form method="post" action="/oauth/authorize">'+
       csrfInput(req)+fields+'<button name="allow" value="no">Deny</button> <button name="allow" value="yes">Allow read access</button></form>');
   }
   const dest=new URL(q.redirect_uri);
   dest.searchParams.set('state',q.state);
   if(q.allow==='yes'){
     const code=nonce();
     await run('DELETE FROM plugin_grants WHERE expires_at <= ?',[Date.now()]);
     await run('INSERT INTO plugin_grants VALUES (?,?,?,?,?)',[hash(code),req.user.id,q.client_id,q.code_challenge,Date.now()+120000]);
     dest.searchParams.set('code',code);
   }else dest.searchParams.set('error','access_denied');
   res.redirect(303,dest.href);
 });
 r.post('/api/oauth/token',async(req,res)=>{
   res.set('Cache-Control','no-store');
   const q=req.body;
   if(!q||q.grant_type!=='authorization_code'||!callback(q.redirect_uri)||q.client_id!==client(q.redirect_uri)||
     typeof q.code_verifier!=='string'||!/^[-\w.~]{43,128}$/.test(q.code_verifier)||typeof q.code!=='string'||
     (q.resource!==undefined&&q.resource!==resource))return res.status(400).json({error:'invalid_request'});
   const grant=await get('DELETE FROM plugin_grants WHERE digest=? AND client_id=? AND challenge=? AND expires_at>? RETURNING owner_id',
    [hash(q.code),q.client_id,hash(q.code_verifier),Date.now()]);
   if(!grant)return res.status(400).json({error:'invalid_grant'});
   const key='lsp_'+nonce();
   await run('INSERT INTO plugin_grants VALUES (?,?,?,?,?)',[hash(key),grant.owner_id,q.client_id,'access',Date.now()+3600000]);
   res.json({access_token:key,token_type:'Bearer',scope,expires_in:3600});
 });
 r.post('/api/oauth/revoke',async(req,res)=>{
   if(typeof req.body?.token==='string')await run("DELETE FROM plugin_grants WHERE digest=? AND challenge='access'",[hash(req.body.token)]);
   res.sendStatus(200);
 });
 r.all('/api/plugin/mcp',async(req,res)=>{
   res.set('Cache-Control','no-store');
   if(req.method!=='POST')return res.set('Allow','POST').sendStatus(405);
   const key=/^Bearer (lsp_[\w-]{43})$/i.exec(req.get('authorization')||'')?.[1];
   const user=key&&await get("SELECT owner_id FROM plugin_grants WHERE digest=? AND challenge='access' AND expires_at>?",[hash(key),Date.now()]);
   if(!user)return res.set('WWW-Authenticate','Bearer resource_metadata="'+metadata+'", scope="'+scope+'"').sendStatus(401);
   const {method,id,params}=req.body||{};
   if(req.body?.jsonrpc!=='2.0'||typeof method!=='string')return res.sendStatus(400);
   if(id===undefined)return res.sendStatus(202);
   const ok=result=>res.json({jsonrpc:'2.0',id,result});
   if(method==='initialize')return ok({protocolVersion:['2025-11-25','2025-06-18','2025-03-26'].includes(params?.protocolVersion)?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'logicsrc',version:'0.1.0'}});
   if(method==='ping')return ok({});
   if(method==='tools/list')return ok({tools});
   if(method!=='tools/call'||!tools.some(t=>t.name===params?.name)||Object.keys(params.arguments||{}).length)
     return res.json({jsonrpc:'2.0',id,error:{code:-32601,message:'Unsupported operation'}});
   const args=[user.owner_id];
   const data=params.name==='count_teams'?
     {count:Number((await get("SELECT COUNT(*) AS n FROM credshare_members WHERE user_id=? AND status='active'",args)).n)}:
     {teams:(await all("SELECT t.slug FROM credshare_teams t JOIN credshare_members m ON t.id=m.team_id WHERE m.user_id=? AND m.status='active' ORDER BY t.slug LIMIT 100",args)).map(x=>x.slug)};
   return ok({content:[{type:'text',text:JSON.stringify(data)}]});
 });
 return r;
}
