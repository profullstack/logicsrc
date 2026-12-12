/* The member identity key, in the browser. One copy of the vault-grant crypto
   for vault.js, vault-bulk.js and app-grant.js, mirroring
   plugins/credential-sharing/src/crypto.ts exactly.

   An identity is an X25519 secret key and, since 2026-12, a post-quantum one:
   an ML-KEM-1024 seed (64 bytes; FIPS 203), or on an identity made 2026-12-04..06
   that has not upgraded yet an X-Wing (X25519 + ML-KEM-768) seed (32 bytes).
   Its portable form is "<x25519>", "<x25519>.<post-quantum>" or, while an
   upgraded identity keeps its X-Wing seed for older grants,
   "<x25519>.<ml-kem-1024>.<x-wing>", all base64 (ORIGINAL variant).

   A grant is the plain sealed box, or a hybrid wrap:
     "pq2." + base64(kemCiphertext || nonce || secretbox(sealedBox, nonce, key))
     key = BLAKE2b-256("logicsrc/wrap/pq2" || shared || kemCiphertext || pqPublic || identityPublic)
   with ML-KEM-1024 as the KEM, or the legacy "pq1." form with X-Wing and the
   context "logicsrc/wrap/pq1". Both need both secret keys to open.

   ML-KEM-1024 comes from /mlkem1024.js (window.logicsrcMlKem1024, a bundle of
   @noble/post-quantum); X-Wing and everything else from libsodium. */
(function () {
  var PREFIX = "pq2.";
  var PREFIX_LEGACY = "pq1.";
  var CONTEXT = "logicsrc/wrap/pq2";
  var CONTEXT_LEGACY = "logicsrc/wrap/pq1";
  var MLKEM_SEED = 64, MLKEM_PUBLIC = 1568, MLKEM_CT = 1568;

  function mlkem() {
    var m = window.logicsrcMlKem1024;
    if (!m) throw new Error("The post-quantum (ML-KEM-1024) library did not load. Reload the page.");
    return m;
  }

  function concat(parts) {
    var n = 0, i;
    for (i = 0; i < parts.length; i++) n += parts[i].length;
    var out = new Uint8Array(n), at = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], at); at += parts[i].length; }
    return out;
  }

  function wrapKey(na, context, shared, ct, pqPublic, identityPublic) {
    return na.crypto_generichash(na.crypto_secretbox_KEYBYTES, concat([na.from_string(context), shared, ct, pqPublic, identityPublic]));
  }

  // Accept the bare key, the key in quotes, or the whole identity.json.
  function parse(raw) {
    var text = String(raw || "").trim();
    if (text.charAt(0) === "{") {
      var json;
      try { json = JSON.parse(text); } catch (_) { throw new Error("That looks like JSON but does not parse."); }
      var keys = json.keys || json;
      if (!keys.secretKey) throw new Error("No keys.secretKey in that JSON.");
      text = [keys.secretKey, keys.pqSecretKey, keys.pqSecretKey ? keys.legacyPqSecretKey : null].filter(Boolean).join(".");
    }
    return text.replace(/^["']|["']$/g, "").replace(/\s+/g, "");
  }

  /* -> { sk, pk, pq (ML-KEM-1024 seed or null), pqLegacy (X-Wing seed or null) } */
  function split(na, key) {
    var V = na.base64_variants.ORIGINAL;
    var parts = String(key || "").split(".");
    if (parts.length > 3) throw new Error("That is not an identity key.");
    var sk, pq = null, pqLegacy = null;
    try { sk = na.from_base64(parts[0], V); } catch (_) { throw new Error("That is not a base64 identity key."); }
    if (sk.length !== na.crypto_box_SECRETKEYBYTES) throw new Error("That key is " + sk.length + " bytes; an identity key is " + na.crypto_box_SECRETKEYBYTES + ".");
    for (var i = 1; i < parts.length; i++) {
      var b;
      try { b = na.from_base64(parts[i], V); } catch (_) { throw new Error("The post-quantum half of that key is not base64."); }
      if (b.length === MLKEM_SEED && !pq) pq = b;
      else if (b.length === na.crypto_kem_xwing_SECRETKEYBYTES && !pqLegacy) pqLegacy = b;
      else throw new Error("The post-quantum half of that key is malformed.");
    }
    return { sk: sk, pk: na.crypto_scalarmult_base(sk), pq: pq, pqLegacy: pqLegacy };
  }

  function isPq(wrapped) { return typeof wrapped === "string" && (wrapped.indexOf(PREFIX) === 0 || wrapped.indexOf(PREFIX_LEGACY) === 0); }

  function missing() {
    var e = new Error("This vault is sealed with post-quantum encryption and the key you pasted does not hold its post-quantum half (or holds an older one). Run `logicsrc teams key` again (CLI 0.20.0 or later) on the machine that holds your identity and paste the full key.");
    e.code = "pq_key_missing";
    return e;
  }

  /** Open a grant with a parsed identity ({ sk, pk, pq, pqLegacy }). Returns the vault key bytes. */
  function openGrant(na, wrapped, id) {
    var V = na.base64_variants.ORIGINAL;
    var nonceLen = na.crypto_secretbox_NONCEBYTES, raw, ct, nonce, inner;
    if (typeof wrapped === "string" && wrapped.indexOf(PREFIX) === 0) {
      if (!id.pq) throw missing();
      raw = na.from_base64(wrapped.slice(PREFIX.length), V);
      if (raw.length <= MLKEM_CT + nonceLen) throw new Error("Malformed post-quantum vault grant.");
      ct = raw.slice(0, MLKEM_CT); nonce = raw.slice(MLKEM_CT, MLKEM_CT + nonceLen);
      var kp = mlkem().keygen(id.pq);
      var shared = mlkem().decapsulate(ct, kp.secretKey);
      inner = na.crypto_secretbox_open_easy(raw.slice(MLKEM_CT + nonceLen), nonce, wrapKey(na, CONTEXT, shared, ct, kp.publicKey, id.pk));
      return na.crypto_box_seal_open(inner, id.pk, id.sk);
    }
    if (typeof wrapped === "string" && wrapped.indexOf(PREFIX_LEGACY) === 0) {
      if (!id.pqLegacy) throw missing();
      raw = na.from_base64(wrapped.slice(PREFIX_LEGACY.length), V);
      var ctLen = na.crypto_kem_xwing_CIPHERTEXTBYTES;
      if (raw.length <= ctLen + nonceLen) throw new Error("Malformed post-quantum vault grant.");
      ct = raw.slice(0, ctLen); nonce = raw.slice(ctLen, ctLen + nonceLen);
      var xPublic = na.crypto_kem_xwing_seed_keypair(id.pqLegacy).publicKey;
      var xShared = na.crypto_kem_xwing_dec(ct, id.pqLegacy);
      inner = na.crypto_secretbox_open_easy(raw.slice(ctLen + nonceLen), nonce, wrapKey(na, CONTEXT_LEGACY, xShared, ct, xPublic, id.pk));
      return na.crypto_box_seal_open(inner, id.pk, id.sk);
    }
    return na.crypto_box_seal_open(na.from_base64(wrapped, V), id.pk, id.sk);
  }

  /** Seal a vault key to a recipient: hybrid when they have a post-quantum public key (pq2 for ML-KEM-1024, pq1 for a legacy X-Wing key). */
  // Post-quantum pins (same rule as plugins/credential-sharing/src/pq-policy.ts):
  // once this browser has sealed to an identity with ML-KEM-1024 it never seals
  // to it with less, whatever key the server offers next. Pins only ratchet up.
  var PIN_KEY = "logicsrc.pqPins";
  function pins() {
    try { return (typeof localStorage !== "undefined" && JSON.parse(localStorage.getItem(PIN_KEY) || "{}")) || {}; } catch (e) { return {}; }
  }
  function pinFloor(publicKeyB64) { var v = pins()[publicKeyB64]; return v === 1 || v === 2 ? v : 0; }
  function raisePin(publicKeyB64, level) {
    if (typeof localStorage === "undefined" || level <= pinFloor(publicKeyB64)) return;
    var all = pins(); all[publicKeyB64] = level;
    try { localStorage.setItem(PIN_KEY, JSON.stringify(all)); } catch (e) { /* storage full or blocked: the server rule still applies */ }
  }

  function seal(na, dek, publicKeyB64, pqPublicKeyB64) {
    var V = na.base64_variants.ORIGINAL;
    var pqLen = pqPublicKeyB64 ? na.from_base64(pqPublicKeyB64, V).length : 0;
    var level = pqLen === MLKEM_PUBLIC ? 2 : pqLen === na.crypto_kem_xwing_PUBLICKEYBYTES ? 1 : 0;
    if (level < pinFloor(publicKeyB64)) {
      throw new Error("Refusing to seal with a weaker post-quantum key than this browser has already used for this member (a downgrade). Ask them to run `logicsrc teams pq-upgrade`.");
    }
    var out = sealUnpinned(na, dek, publicKeyB64, pqPublicKeyB64);
    raisePin(publicKeyB64, level);
    return out;
  }

  function sealUnpinned(na, dek, publicKeyB64, pqPublicKeyB64) {
    var V = na.base64_variants.ORIGINAL;
    var identityPublic = na.from_base64(publicKeyB64, V);
    var inner = na.crypto_box_seal(dek, identityPublic);
    if (!pqPublicKeyB64) return na.to_base64(inner, V);
    var pqPublic = na.from_base64(pqPublicKeyB64, V);
    var nonce = na.randombytes_buf(na.crypto_secretbox_NONCEBYTES);
    if (pqPublic.length === MLKEM_PUBLIC) {
      var enc = mlkem().encapsulate(pqPublic);
      var outer = na.crypto_secretbox_easy(inner, nonce, wrapKey(na, CONTEXT, enc.sharedSecret, enc.cipherText, pqPublic, identityPublic));
      return PREFIX + na.to_base64(concat([enc.cipherText, nonce, outer]), V);
    }
    if (pqPublic.length === na.crypto_kem_xwing_PUBLICKEYBYTES) {
      var xenc = na.crypto_kem_xwing_enc(pqPublic);
      var xouter = na.crypto_secretbox_easy(inner, nonce, wrapKey(na, CONTEXT_LEGACY, xenc.sharedSecret, xenc.ciphertext, pqPublic, identityPublic));
      return PREFIX_LEGACY + na.to_base64(concat([xenc.ciphertext, nonce, xouter]), V);
    }
    throw new Error("That key's post-quantum public key is malformed.");
  }

  /** A brand-new identity, both halves (ML-KEM-1024). `secret` is the portable form to show the member once. */
  function generate(na) {
    var V = na.base64_variants.ORIGINAL;
    var kp = na.crypto_box_keypair();
    var seed = na.randombytes_buf(MLKEM_SEED);
    var pq = mlkem().keygen(seed);
    return {
      publicKey: na.to_base64(kp.publicKey, V),
      pqPublicKey: na.to_base64(pq.publicKey, V),
      secret: na.to_base64(kp.privateKey, V) + "." + na.to_base64(seed, V)
    };
  }

  window.logicsrcIdentity = { parse: parse, split: split, isPq: isPq, openGrant: openGrant, seal: seal, generate: generate };
})();
