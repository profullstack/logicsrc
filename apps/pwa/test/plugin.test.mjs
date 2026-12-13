import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import express from 'express';
import {pluginRouter} from '../src/routes/plugin.mjs';
test('read-only connector consent, S256, replay, isolation and revocation',async t=>{
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'), ('b'); CREATE TABLE credshare_teams(id TEXT,slug TEXT); INSERT INTO credshare_teams VALUES ('1','mine'),('2','other'); CREATE TABLE credshare_members(team_id TEXT,user_id TEXT,status TEXT); INSERT INTO credshare_members VALUES ('1','a','active'),('2','b','active'),('2','a','inactive');");
 db.exec(readFileSync(new URL('../src/migrations/20261213_plugin_oauth.sql',import.meta.url),'utf8'));
 const app=express();
 const query=method=>(s,a)=>db.prepare(s)[method](...a);
 app.use(express.json(),pluginRouter({get:query('get'),run:query('run'),all:query('all'),requireAuth:(req,res,next)=>{req.user={id:'a'};next()},csrfInput:()=>'',esc:s=>s}));
 const server=app.listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();db.close()});
 const post=(path,data,key='')=>fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify(data)});
 const register=uri=>post('/api/oauth/register',{redirect_uris:[uri]});
 assert.equal((await register('https://untrusted.example/callback')).status,400);
 for(const uri of ['https://chatgpt.com/connector_platform_oauth_redirect','https://claude.ai/api/mcp/auth_callback','http://localhost:1782/callback']){
  const {client_id}=await (await register(uri)).json(), verifier='a'.repeat(64);
  const q={client_id,redirect_uri:uri,state:'abc',scope:'teams:read',response_type:'code',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const auth=opts=>post('/oauth/authorize',{...q,...opts});
  assert.equal((await auth({scope:'write'})).status,400);
  assert.match((await auth({allow:'no'})).headers.get('location'),/access_denied/);
  const code=new URL((await auth({allow:'yes'})).headers.get('location')).searchParams.get('code');
  const token=v=>post('/api/oauth/token',{client_id,code,redirect_uri:uri,grant_type:'authorization_code',code_verifier:v});
  assert.equal((await token('b'.repeat(64))).status,400);
  const key=(await (await token(verifier)).json()).access_token;
  assert.equal((await token(verifier)).status,400);
  const call=(name,k=key)=>post('/api/plugin/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name}},k);
  assert.equal((await call('list_teams','lsk_test')).status,401);
  assert.deepEqual(JSON.parse((await (await call('list_teams')).json()).result.content[0].text),{teams:['mine']});
  assert.ok((await (await call('read_vault')).json()).error);
  await post('/api/oauth/revoke',{token:key});
  assert.equal((await call('count_teams')).status,401);
 }
});
