/* The member identity key, in the browser. One copy of the vault-grant crypto
   for vault.js, vault-bulk.js and app-grant.js, mirroring
   plugins/credential-sharing/src/crypto.ts exactly.

   An identity is an X25519 secret key and, since 2026-12, a post-quantum one
   (X-Wing: X25519 + ML-KEM-768). Its portable form is "<x25519>" or
   "<x25519>.<post-quantum>", both base64 (ORIGINAL variant).

   A grant is either the plain sealed box, or the hybrid wrap:
     "pq1." + base64(kemCiphertext || nonce || secretbox(sealedBox, nonce, key))
     key = BLAKE2b-256("logicsrc/wrap/pq1" || shared || kemCiphertext || pqPublic || identityPublic)
   which needs both secret keys to open. */
(function () {
  var PREFIX = "pq1.";
  var CONTEXT = "logicsrc/wrap/pq1";

  function concat(parts) {
    var n = 0, i;
    for (i = 0; i < parts.length; i++) n += parts[i].length;
    var out = new Uint8Array(n), at = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], at); at += parts[i].length; }
    return out;
  }

  function wrapKey(na, shared, ct, pqPublic, identityPublic) {
    return na.crypto_generichash(na.crypto_secretbox_KEYBYTES, concat([na.from_string(CONTEXT), shared, ct, pqPublic, identityPublic]));
  }

  // Accept the bare key, the key in quotes, or the whole identity.json.
  function parse(raw) {
    var text = String(raw || "").trim();
    if (text.charAt(0) === "{") {
      var json;
      try { json = JSON.parse(text); } catch (_) { throw new Error("That looks like JSON but does not parse."); }
      var keys = json.keys || json;
      if (!keys.secretKey) throw new Error("No keys.secretKey in that JSON.");
      text = keys.pqSecretKey ? keys.secretKey + "." + keys.pqSecretKey : keys.secretKey;
    }
    return text.replace(/^["']|["']$/g, "").replace(/\s+/g, "");
  }

  function split(na, key) {
    var V = na.base64_variants.ORIGINAL;
    var parts = String(key || "").split(".");
    if (parts.length > 2) throw new Error("That is not an identity key.");
    var sk, pq = null;
    try { sk = na.from_base64(parts[0], V); } catch (_) { throw new Error("That is not a base64 identity key."); }
    if (sk.length !== na.crypto_box_SECRETKEYBYTES) throw new Error("That key is " + sk.length + " bytes; an identity key is " + na.crypto_box_SECRETKEYBYTES + ".");
    if (parts.length === 2) {
      try { pq = na.from_base64(parts[1], V); } catch (_) { throw new Error("The post-quantum half of that key is not base64."); }
      if (pq.length !== na.crypto_kem_xwing_SECRETKEYBYTES) throw new Error("The post-quantum half of that key is malformed.");
    }
    return { sk: sk, pk: na.crypto_scalarmult_base(sk), pq: pq };
  }

  function isPq(wrapped) { return typeof wrapped === "string" && wrapped.indexOf(PREFIX) === 0; }

  /** Open a grant with a parsed identity ({ sk, pk, pq }). Returns the vault key bytes. */
  function openGrant(na, wrapped, id) {
    var V = na.base64_variants.ORIGINAL;
    if (!isPq(wrapped)) return na.crypto_box_seal_open(na.from_base64(wrapped, V), id.pk, id.sk);
    if (!id.pq) {
      var e = new Error("This vault is sealed with post-quantum encryption and the key you pasted is the older, shorter one. Run `logicsrc teams key` again (CLI 0.19.0 or later) on the machine that upgraded and paste the full key.");
      e.code = "pq_key_missing";
      throw e;
    }
    var raw = na.from_base64(wrapped.slice(PREFIX.length), V);
    var ctLen = na.crypto_kem_xwing_CIPHERTEXTBYTES, nonceLen = na.crypto_secretbox_NONCEBYTES;
    if (raw.length <= ctLen + nonceLen) throw new Error("Malformed post-quantum vault grant.");
    var ct = raw.slice(0, ctLen), nonce = raw.slice(ctLen, ctLen + nonceLen);
    var pqPublic = na.crypto_kem_xwing_seed_keypair(id.pq).publicKey;
    var shared = na.crypto_kem_xwing_dec(ct, id.pq);
    var inner = na.crypto_secretbox_open_easy(raw.slice(ctLen + nonceLen), nonce, wrapKey(na, shared, ct, pqPublic, id.pk));
    return na.crypto_box_seal_open(inner, id.pk, id.sk);
  }

  /** Seal a vault key to a recipient: hybrid when they have a post-quantum public key. */
  function seal(na, dek, publicKeyB64, pqPublicKeyB64) {
    var V = na.base64_variants.ORIGINAL;
    var identityPublic = na.from_base64(publicKeyB64, V);
    var inner = na.crypto_box_seal(dek, identityPublic);
    if (!pqPublicKeyB64) return na.to_base64(inner, V);
    var pqPublic = na.from_base64(pqPublicKeyB64, V);
    if (pqPublic.length !== na.crypto_kem_xwing_PUBLICKEYBYTES) throw new Error("That key's post-quantum public key is malformed.");
    var enc = na.crypto_kem_xwing_enc(pqPublic);
    var nonce = na.randombytes_buf(na.crypto_secretbox_NONCEBYTES);
    var outer = na.crypto_secretbox_easy(inner, nonce, wrapKey(na, enc.sharedSecret, enc.ciphertext, pqPublic, identityPublic));
    return PREFIX + na.to_base64(concat([enc.ciphertext, nonce, outer]), V);
  }

  /** A brand-new identity, both halves. `secret` is the portable form to show the member once. */
  function generate(na) {
    var V = na.base64_variants.ORIGINAL;
    var kp = na.crypto_box_keypair();
    var pq = na.crypto_kem_xwing_keypair();
    return {
      publicKey: na.to_base64(kp.publicKey, V),
      pqPublicKey: na.to_base64(pq.publicKey, V),
      secret: na.to_base64(kp.privateKey, V) + "." + na.to_base64(pq.privateKey, V)
    };
  }

  window.logicsrcIdentity = { parse: parse, split: split, isPq: isPq, openGrant: openGrant, seal: seal, generate: generate };
})();
