import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, pbkdf2Sync, hkdfSync, createCipheriv } from "node:crypto";
import { unlock, openItem } from "../public/personal-vault.js";
const base64 = b => Buffer.from(b).toString("base64");
function seal(key, data, aad) {
  const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",key,iv);
  if(aad)cipher.setAAD(Buffer.from(aad));
  return {iv:base64(iv),ciphertext:base64(Buffer.concat([cipher.update(data),cipher.final(),cipher.getAuthTag()]))};
}
function fixture(namespace="opencreds") {
  const salt=randomBytes(16), key=randomBytes(32), password="test-only password";
  const wrap=Buffer.from(hkdfSync("sha256",pbkdf2Sync(password,salt,100000,32,"sha256"),Buffer.alloc(0),namespace+":vault:wrap:v1",32));
  const cipher=seal(wrap,key);
  const meta={profile:"user",namespace,kdf:"pbkdf2-sha256",kdfIterations:100000,kdfSalt:base64(salt),protectedUserKey:cipher.ciphertext,protectedUserKeyIv:cipher.iv};
  const item={id:"test-1",type:"login",name:"fixture",login:{username:"u",password:"fixture secret"}};
  const envelope={id:item.id,v:1,...seal(key,JSON.stringify(item),namespace+":vault:item:1:"+item.id)};
  return {meta,password,item,envelope};
}
test("opens legacy-compatible AES-GCM personal vault and item",async()=>{
 for(const ns of ["opencreds","marksyncr"]){
  const {meta,password,item,envelope}=fixture(ns);
  assert.deepEqual(await openItem(meta,await unlock(meta,password),envelope),item);
 }
});
test("rejects wrong password and weak KDF",async()=>{
 const {meta}=fixture();
 await assert.rejects(unlock(meta,"wrong"),/Wrong master password/);
 await assert.rejects(unlock({...meta,kdfIterations:1},"wrong"),/KDF/);
 await assert.rejects(unlock({...meta,profile:"team"},"wrong"),/Unsupported/);
});
test("rejects tampered envelope id or ciphertext",async()=>{
 const {meta,password,envelope}=fixture(), key=await unlock(meta,password);
 await assert.rejects(openItem(meta,key,{...envelope,id:"different"}));
 const bytes=Buffer.from(envelope.ciphertext,"base64");bytes[0]^=1;
 await assert.rejects(openItem(meta,key,{...envelope,ciphertext:base64(bytes)}));
});
