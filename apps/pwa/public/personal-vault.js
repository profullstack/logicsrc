// Read-only OpenCreds personal vault. All key derivation and decryption stays
// in the browser. The wire format matches the existing CLI, not team identity keys.
const enc = new TextEncoder();
const b64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function unlock(meta, password) {
  if (meta?.profile !== "user" || !["opencreds", "marksyncr"].includes(meta.namespace)) throw new Error("Unsupported personal vault format.");
  if (meta.kdf !== "pbkdf2-sha256" || !Number.isInteger(meta.kdfIterations) || meta.kdfIterations < 100000 || b64(meta.kdfSalt).length < 16) throw new Error("Invalid vault KDF parameters.");
  const pw = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const master = new Uint8Array(await crypto.subtle.deriveBits({name:"PBKDF2",salt:b64(meta.kdfSalt),iterations:meta.kdfIterations,hash:"SHA-256"},pw,256));
  try {
    const hk = await crypto.subtle.importKey("raw",master,"HKDF",false,["deriveKey"]);
    const wrap = await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:new Uint8Array(0),info:enc.encode(meta.namespace+":vault:wrap:v1")},hk,{name:"AES-GCM",length:256},false,["decrypt"]);
    let raw;
    try { raw = new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:b64(meta.protectedUserKeyIv)},wrap,b64(meta.protectedUserKey))); }
    catch { throw new Error("Wrong master password."); }
    try {
      if (raw.length !== 32) throw new Error("Invalid vault key.");
      return await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["decrypt"]);
    } finally { raw.fill(0); }
  } finally { master.fill(0); }
}
export async function openItem(meta, key, envelope) {
  const bytes = new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:b64(envelope.iv),additionalData:enc.encode(meta.namespace+":vault:item:"+(envelope.v ?? 1)+":"+envelope.id)},key,b64(envelope.ciphertext)));
  try {
    const item = JSON.parse(new TextDecoder().decode(bytes));
    if (item.id !== envelope.id) throw new Error("Item ID mismatch.");
    return item;
  } finally { bytes.fill(0); }
}
function mount(card) {
  const form = card.querySelector("form"), input = form.querySelector("[data-personal-password]"), search = card.querySelector("[data-personal-search]");
  const status = card.querySelector("[data-personal-status]"), list = card.querySelector("[data-personal-rows]"), results = card.querySelector("[data-personal-results]");
  let items = [], generation = 0, timer, abort;
  const say = message => { status.textContent = message; };
  const lock = (message = "Personal vault locked.") => {
    ++generation; abort?.abort(); clearTimeout(timer); items = []; list.replaceChildren(); input.value = ""; search.value = "";
    results.hidden = true; form.hidden = false; form.querySelector("button").disabled = false; say(message);
  };
  const el = (tag, value) => { const node = document.createElement(tag); node.textContent = value; return node; };
  const button = (caption, action) => { const b = el("button",caption); b.type = "button"; b.className = "btn compact"; b.addEventListener("click",action); return b; };
  function render() {
    list.replaceChildren();
    const q = search.value.toLowerCase().trim(), matches = items.filter(i => [i.name,i.type,i.login?.username,i.account?.email,i.account?.handle].filter(Boolean).join(" ").toLowerCase().includes(q));
    for (const item of matches.slice(0,100)) {
      const row = el("div",""); row.className = "card"; row.style.marginBottom = "8px";
      const h = el("h3",item.name || "Unnamed item"); h.style.fontSize="1rem"; row.append(h,el("p",item.type || "item"));
      const group = item[item.type];
      const fields = group && typeof group === "object" ? Object.entries(group) : [];
      if (item.notes) fields.push(["notes",item.notes]);
      for (const [name,value] of fields) {
        if (typeof value !== "string" || !value) continue;
        const line = el("div",""); line.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0";
        const label=el("span",name+":"); const masked=el("code","••••••••"); masked.style.overflowWrap="anywhere"; let showing=false;
        const reveal=button("Show",()=>{showing=!showing;masked.textContent=showing?value:"••••••••";reveal.textContent=showing?"Hide":"Show";});
        line.append(label,masked,reveal,button("Copy",async()=>{try{await navigator.clipboard.writeText(value);say("Copied.");}catch{say("Clipboard unavailable. Use Show and copy manually.");}}));
        row.append(line);
      }
      list.append(row);
    }
    if (!matches.length) list.append(el("p","No matching items."));
    if (matches.length > 100) list.append(el("p","Showing first 100 matches. Refine your search."));
  }
  async function get(url, signal) {
    const r = await fetch(url,{credentials:"same-origin",cache:"no-store",headers:{accept:"application/json"},signal});
    if (r.status === 404) throw new Error("No synced personal vault. Sync it from your existing CLI.");
    if (!r.ok) throw new Error("Could not read personal vault (HTTP "+r.status+").");
    return await r.json();
  }
  form.addEventListener("submit",async e=>{
    e.preventDefault(); const password=input.value; input.value=""; if(!password)return;
    const mine=++generation; abort?.abort(); abort=new AbortController(); const signal=abort.signal;
    form.querySelector("button").disabled=true; say("Unlocking personal vault…");
    try {
      const {vault}=await get("/api/opencreds/vault",signal);
      const key=await unlock(vault.meta,password);
      const data=await get("/api/opencreds/items",signal);
      const opened=[]; let failed=0;
      for(const row of data.items || []){
        if(signal.aborted || mine!==generation)return;
        if(!row.envelope)continue;
        try{opened.push(await openItem(vault.meta,key,row.envelope));}catch{failed++;}
      }
      if(mine!==generation)return;
      items=opened; form.hidden=true; results.hidden=false; render();
      say(items.length+" personal items unlocked"+(failed?"; "+failed+" could not decrypt":"")+". Automatically locks in 15 minutes.");
      timer=setTimeout(()=>lock(),15*60*1000);
    }catch(err){if(mine===generation)lock(err.message||"Could not unlock the vault.");}
    finally{if(mine===generation)form.querySelector("button").disabled=false;}
  });
  search.addEventListener("input", render);
  card.querySelector("[data-personal-lock]").addEventListener("click",()=>lock());
  window.addEventListener("pagehide",()=>lock());
}
if(typeof document!=="undefined"){const card=document.getElementById("personal-vault");if(card)mount(card);}
