/* Settings: add a passkey to the signed-in account (a second proof for vault recovery).
   Uses the @simplewebauthn/browser UMD bundle (/vendor) and the same endpoints as sign-up. */
(function () {
  var btn = document.getElementById("passkey-add");
  var msg = document.getElementById("passkey-add-msg");
  if (!btn) return;

  function csrf() {
    var m = document.cookie.match(/(?:^|; )mc_csrf=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }
  function post(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf() },
      body: JSON.stringify(body || {}),
    });
  }
  function say(t) { if (msg) msg.textContent = t; }

  btn.addEventListener("click", async function () {
    btn.disabled = true;
    say("Waiting for your device…");
    try {
      var optsRes = await post("/auth/passkey/register/options");
      var opts = await optsRes.json();
      if (!optsRes.ok) throw new Error(opts.error || "Could not start.");
      var att = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: opts });
      var r = await post("/auth/passkey/register/verify", att);
      var out = await r.json();
      if (!r.ok || !out.ok) throw new Error(out.error || "Could not add the passkey.");
      location.href = "/settings?passkey=added#vault-recovery";
    } catch (e) {
      say(e && e.message ? e.message : "Could not add a passkey.");
      btn.disabled = false;
    }
  });
})();
