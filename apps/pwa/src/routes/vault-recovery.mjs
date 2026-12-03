// Vault email recovery (opt-in, $5 lifetime): lib/vault-recovery.mjs holds the logic.
//
//   GET    /api/opencreds/recovery            status: {enrolled, enrolledAt, email (masked), purchased, priceUsd}
//   POST   /api/opencreds/recovery/checkout   a CoinPay checkout: {url, sessionId, priceUsd}
//   POST   /api/opencreds/recovery/enroll     {escrowBlob, escrowIv, serverShare, userShare, vaultCreatedAt}
//   POST   /api/opencreds/recovery/start      mail a one-time code
//   POST   /api/opencreds/recovery/claim      {code, stepup?} -> {escrowBlob, escrowIv, serverShare, vaultCreatedAt, userShare?}
//   POST   /api/opencreds/recovery/stepup     assisted recovery: open a confirmation {id, url, expiresIn, methods}
//   GET    /api/opencreds/recovery/stepup/:id its status: pending | approved | used | expired
//   GET    /recover/confirm/:id               the page a person opens to confirm with a passkey or CoinPay
//   POST   /recover/confirm/:id/passkey/*     the passkey assertion for that page
//   DELETE /api/opencreds/recovery            disable: delete the escrow material
//   POST   /settings/vault-recovery/checkout  the Settings page's Buy button (303 to CoinPay)
//   POST   /settings/vault-recovery/disable   the Settings page's switch-off
//
// Auth as /api/opencreds: a browser session or a person's `Bearer lsk_…`; a
// machine key never reaches the personal vault. The webhook that settles a
// purchase is the shared /api/coinpay/webhook (routes/auto-rotation.mjs), which
// dispatches purpose "vault_recovery" here.
import { Router } from "express";
import { generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import { all, get, run } from "../db.mjs";
import { config } from "../config.mjs";
import { bearer, keyForBearer } from "../lib/apikey.mjs";
import { esc, page } from "../lib/html.mjs";
import { clearCeremony, csrfInput, getCeremony, requireAuth, setCeremony } from "../lib/session.mjs";
import {
  RecoveryError,
  approveStepup,
  claimRecovery,
  createRecoveryCheckout,
  createStepup,
  liveStepup,
  stepupMethods,
  stepupStatus,
  disable,
  enroll,
  isEntitled,
  maskEmail,
  parseEnrollment,
  priceUsd,
  reconcileRecoveryReturn,
  recoveryConfigured,
  recoveryStatus,
  startRecovery,
} from "../lib/vault-recovery.mjs";

export const vaultRecoveryRouter = Router();

const userRow = (userId) => get(`SELECT id, email FROM users WHERE id = ?`, [userId]);

function context(req) {
  return {
    ip: (req.ip || "").replace(/^::ffff:/, "") || null,
    userAgent: String(req.get("user-agent") || "").slice(0, 300) || null,
  };
}

function api(handler) {
  return async (req, res) => {
    let userId = req.user?.id;
    if (!userId) {
      const found = await keyForBearer(bearer(req));
      if (!found) return res.status(401).json({ error: "Not authenticated. Run: logicsrc login" });
      if (found.key.kind === "machine") {
        return res.status(403).json({ error: "A machine API key cannot reach the personal vault.", code: "machine_key_forbidden" });
      }
      userId = found.user.id;
    }
    res.set("Cache-Control", "no-store");
    try {
      const user = await userRow(userId);
      if (!user) return res.status(401).json({ error: "Not authenticated. Run: logicsrc login" });
      await handler(req, res, user);
    } catch (e) {
      if (e instanceof RecoveryError) {
        if (e.extra?.retryAfter) res.set("Retry-After", String(e.extra.retryAfter));
        return res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
      }
      // Never the body: it can carry key shares.
      console.error("vault-recovery:", e?.message || e);
      res.status(500).json({ error: "Email recovery failed on the server." });
    }
  };
}

const notConfigured = (res) =>
  res.status(503).json({ error: "Email recovery is not configured on this server.", code: "not_configured" });

/** A checkout link to put in a 402, when CoinPay is reachable; else the Settings page. */
async function checkoutHint(user) {
  try {
    return (await createRecoveryCheckout({ user })).url;
  } catch {
    return `${config.origin}/settings#vault-recovery`;
  }
}

vaultRecoveryRouter.get("/api/opencreds/recovery", api(async (_req, res, user) => {
  res.json(await recoveryStatus(user));
}));

vaultRecoveryRouter.post("/api/opencreds/recovery/checkout", api(async (req, res, user) => {
  if (!user.email) return res.status(422).json({ error: "Add an email to your account first: recovery codes are sent there." });
  if (await isEntitled(user.id)) return res.status(409).json({ error: "Email recovery is already purchased.", code: "already_purchased" });
  try {
    const session = await createRecoveryCheckout({ user });
    res.status(201).json({ sessionId: session.id, url: session.url, priceUsd: priceUsd() });
  } catch (e) {
    console.error("vault-recovery checkout failed:", e.message);
    res.status(502).json({ error: "Could not open the CoinPay checkout. Try again in a minute." });
  }
}));

vaultRecoveryRouter.post("/api/opencreds/recovery/enroll", api(async (req, res, user) => {
  if (!recoveryConfigured()) return notConfigured(res);
  if (!user.email) return res.status(422).json({ error: "This account has no email address to send the recovery code to." });
  if (!(await isEntitled(user.id))) {
    return res.status(402).json({
      error: `Email recovery is a $${priceUsd()} lifetime add-on and is not purchased yet.`,
      code: "payment_required",
      priceUsd: priceUsd(),
      checkoutUrl: await checkoutHint(user),
    });
  }
  const parsed = parseEnrollment(req.body);
  // Drop the request's copy of U as soon as it is parsed (a string cannot be zeroed; this is what is possible).
  if (req.body && typeof req.body === "object") delete req.body.userShare;
  if (parsed.error) return res.status(422).json({ error: parsed.error });
  const result = await enroll(user, parsed, context(req));
  if (!result.ok) {
    return res.status(502).json({ error: "Could not send the enrollment email, so nothing was enrolled. Try again.", code: "email_failed" });
  }
  res.status(201).json({ enrolled: true, email: maskEmail(user.email), ...(result.assisted ? { assisted: true } : {}) });
}));

vaultRecoveryRouter.post("/api/opencreds/recovery/start", api(async (req, res, user) => {
  if (!recoveryConfigured()) return notConfigured(res);
  res.json(await startRecovery(user, context(req)));
}));

vaultRecoveryRouter.post("/api/opencreds/recovery/claim", api(async (req, res, user) => {
  if (!recoveryConfigured()) return notConfigured(res);
  res.json(await claimRecovery(user, req.body?.code, context(req), Date.now(), req.body?.stepup || null));
}));

vaultRecoveryRouter.post("/api/opencreds/recovery/stepup", api(async (req, res, user) => {
  if (!recoveryConfigured()) return notConfigured(res);
  res.status(201).json(await createStepup(user, context(req)));
}));

vaultRecoveryRouter.get("/api/opencreds/recovery/stepup/:id", api(async (req, res, user) => {
  res.json(await stepupStatus(user, String(req.params.id)));
}));

// ---- the confirmation page (no session needed: the passkey or CoinPay proof is the sign-in) ----

const confirmPage = (title, inner, head = "") =>
  page({ title: `LogicSRC ▸ ${title}`, head, body: `<main class="wrap" style="max-width:560px;margin:48px auto;padding:0 16px"><div class="card"><div class="card-head"><span class="h">${esc(title)}</span></div><div class="card-body">${inner}</div></div></main>` });

vaultRecoveryRouter.get("/recover/confirm/:id", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const stepup = await liveStepup(String(req.params.id));
  if (!stepup) {
    return res.status(410).send(confirmPage("Vault recovery", `<p>This confirmation link has expired or was already used. Run the recovery again in your terminal to get a new one.</p>`));
  }
  if (stepup.status !== "pending") {
    return res.send(confirmPage("Vault recovery confirmed", `<div class="notice ok">Confirmed. Go back to your terminal and enter the one-time code we emailed you.</div>`));
  }
  const methods = await stepupMethods(stepup.user_id);
  const err = typeof req.query.err === "string" ? `<div class="notice err">${esc(req.query.err)}</div>` : "";
  const id = esc(stepup.id);
  res.send(confirmPage(
    "Confirm vault recovery",
    `${err}<p>Someone, hopefully you, is recovering a LogicSRC personal vault from a terminal. Confirm it is you. If you did not start this, close this page: nothing happens without your confirmation.</p>
     <div class="row" style="gap:10px;flex-wrap:wrap;margin-top:14px">
       ${methods.passkey ? `<button class="btn acid" id="stepup-passkey" data-stepup="${id}">Confirm with passkey</button>` : ""}
       ${methods.coinpay && config.coinpayLoginEnabled ? `<a class="btn" href="/recover/confirm/${id}/coinpay">Confirm with CoinPay</a>` : ""}
     </div>
     <p class="dim" id="stepup-msg" style="font-size:.85rem;margin-top:12px"></p>`,
    `<script src="/vendor/simplewebauthn-browser.umd.js" defer></script><script src="/recover-confirm.js" defer></script>`,
  ));
});

vaultRecoveryRouter.post("/recover/confirm/:id/passkey/options", async (req, res) => {
  const stepup = await liveStepup(String(req.params.id));
  if (!stepup || stepup.status !== "pending") return res.status(410).json({ error: "This confirmation link has expired. Start the recovery again." });
  const creds = await all(`SELECT id, transports FROM webauthn_credentials WHERE user_id = ?`, [stepup.user_id]);
  if (!creds.length) return res.status(409).json({ error: "This account has no passkey." });
  const options = await generateAuthenticationOptions({
    rpID: config.rpID,
    allowCredentials: creds.map((c) => ({ id: c.id, transports: JSON.parse(c.transports || "[]") })),
    userVerification: "required",
  });
  setCeremony(res, "su", { challenge: options.challenge, stepup: stepup.id });
  res.json(options);
});

vaultRecoveryRouter.post("/recover/confirm/:id/passkey/verify", async (req, res) => {
  const ceremony = getCeremony(req, "su");
  clearCeremony(res, "su");
  if (!ceremony || ceremony.stepup !== String(req.params.id)) return res.status(400).json({ error: "Confirmation expired. Try again." });
  const cred = await get(`SELECT * FROM webauthn_credentials WHERE id = ?`, [req.body?.id]);
  if (!cred) return res.status(400).json({ error: "Unknown passkey." });
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: req.body,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpID,
      requireUserVerification: true,
      credential: {
        id: cred.id,
        publicKey: Buffer.from(cred.public_key, "base64url"),
        counter: Number(cred.counter),
        transports: JSON.parse(cred.transports || "[]"),
      },
    });
  } catch (e) {
    return res.status(400).json({ error: String(e.message || e) });
  }
  if (!verification.verified) return res.status(400).json({ error: "The passkey did not verify." });
  await run(`UPDATE webauthn_credentials SET counter = ? WHERE id = ?`, [verification.authenticationInfo.newCounter, cred.id]);
  try {
    // The account the passkey belongs to must be the account being recovered.
    await approveStepup(ceremony.stepup, cred.user_id, "passkey", context(req));
  } catch (e) {
    return res.status(e instanceof RecoveryError ? e.status : 500).json({ error: e instanceof RecoveryError ? e.message : "Could not confirm." });
  }
  res.json({ ok: true });
});

// CoinPay: the shared OAuth callback (routes/coinpay.mjs) finishes this, because the
// redirect URI registered with CoinPay is that one. It signs nobody in.
vaultRecoveryRouter.get("/recover/confirm/:id/coinpay", async (req, res) => {
  const stepup = await liveStepup(String(req.params.id));
  if (!stepup || stepup.status !== "pending") return res.redirect(`/recover/confirm/${encodeURIComponent(String(req.params.id))}`);
  res.redirect(`/auth/coinpay/start?stepup=${encodeURIComponent(stepup.id)}`);
});

vaultRecoveryRouter.delete("/api/opencreds/recovery", api(async (req, res, user) => {
  res.json(await disable(user.id, context(req)));
}));

// ---- the Settings page ----

vaultRecoveryRouter.post("/settings/vault-recovery/checkout", requireAuth, async (req, res) => {
  const back = "/settings";
  const user = await userRow(req.user.id);
  if (!user?.email) return res.redirect(`${back}?err=${encodeURIComponent("Add an email to your account first: recovery codes are sent there.")}`);
  if (await isEntitled(user.id)) return res.redirect(`${back}#vault-recovery`);
  try {
    const session = await createRecoveryCheckout({ user });
    res.redirect(303, session.url);
  } catch (e) {
    console.error("vault-recovery checkout failed:", e.message);
    res.redirect(`${back}?err=${encodeURIComponent("Could not open the CoinPay checkout. Try again in a minute.")}`);
  }
});

vaultRecoveryRouter.post("/settings/vault-recovery/disable", requireAuth, async (req, res) => {
  await disable(req.user.id, context(req));
  res.redirect("/settings?vault_recovery=disabled#vault-recovery");
});

/** The Settings card. Never throws: a database without the tables shows the card as unavailable. */
export async function vaultRecoveryCard(req) {
  let status;
  try {
    if (req.query.vault_recovery === "paid" && req.query.session_id) {
      await reconcileRecoveryReturn(String(req.query.session_id), req.user).catch(() => null);
    }
    status = await recoveryStatus(req.user);
  } catch {
    return "";
  }
  const notice =
    req.query.vault_recovery === "paid"
      ? status.purchased
        ? `<div class="notice ok">Payment received. Turn email recovery on from the CLI: <code>logicsrc vault recovery enable</code>.</div>`
        : `<div class="notice ok">Thanks. CoinPay is confirming the payment; this page shows it as purchased once it lands.</div>`
      : req.query.vault_recovery === "cancelled"
      ? `<div class="notice err">Checkout cancelled. Nothing was charged.</div>`
      : req.query.vault_recovery === "disabled"
      ? `<div class="notice ok">Email recovery is off. The server deleted its share; the emailed code is useless now.</div>`
      : "";
  const pill = (on, yes, no) => `<span class="pill ${on ? "on" : ""}">${on ? yes : no}</span>`;
  const action = !status.purchased
    ? `<form method="post" action="/settings/vault-recovery/checkout" style="margin-top:12px">${csrfInput(req)}<button class="btn acid">Buy email recovery ($${esc(String(status.priceUsd))}, lifetime)</button></form>`
    : status.enrolled
    ? `<form method="post" action="/settings/vault-recovery/disable" style="margin-top:12px">${csrfInput(req)}<button class="btn danger">Turn email recovery off</button></form>`
    : `<p class="dim" style="font-size:.85rem">Turn it on from the CLI (it needs your unlocked vault): <code>logicsrc vault recovery enable</code></p>`;
  // What the account can confirm an assisted recovery with, and a way to add one.
  const m = status.stepupMethods || { passkey: false, coinpay: false };
  const linked =
    req.query.passkey === "added"
      ? `<div class="notice ok">Passkey added.</div>`
      : req.query.coinpay === "linked"
      ? `<div class="notice ok">CoinPay account connected.</div>`
      : typeof req.query.coinpay_err === "string"
      ? `<div class="notice err">${esc(req.query.coinpay_err)}</div>`
      : "";
  const secondProof = `
        ${linked}
        <div class="mono" style="font-size:.8rem;display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
          ${pill(m.passkey, "passkey on this account", "no passkey")}
          ${pill(m.coinpay, "CoinPay connected", "CoinPay not connected")}
        </div>
        <div class="row" style="gap:10px;flex-wrap:wrap;margin-top:10px">
          <button class="btn" type="button" id="passkey-add">${m.passkey ? "Add another passkey" : "Add a passkey"}</button>
          ${!m.coinpay && config.coinpayLoginEnabled ? `<a class="btn" href="/auth/coinpay/start?link=1">Connect CoinPay</a>` : ""}
        </div>
        <p class="dim" id="passkey-add-msg" style="font-size:.85rem;margin:6px 0 0"></p>
        <script src="/vendor/simplewebauthn-browser.umd.js" defer></script><script src="/passkey-add.js" defer></script>`;
  return `
    <div class="card" id="vault-recovery" style="margin-top:20px"><div class="card-head"><span class="h">Vault email recovery — $${esc(String(status.priceUsd))} lifetime</span></div>
      <div class="card-body">
        ${notice}
        <p class="dim" style="font-size:.85rem;margin-top:0">A second way into your personal vault if you lose the master password and the offline recovery key. We email you a recovery code once; on the day you need it, <code>logicsrc vault recover --email</code> asks for that code plus a fresh one-time code. We keep an encrypted half of the key and never the code, so our database alone cannot open your vault. Someone with your mailbox <b>and</b> a compromised LogicSRC server could, which is why it is opt-in. Without it, your vault stays zero-knowledge.</p>
        <div class="mono" style="font-size:.8rem;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${pill(status.purchased, "purchased", "not purchased")}
          ${pill(status.enrolled, `enrolled ${esc(status.enrolledAt ? status.enrolledAt.slice(0, 10) : "")}`, "not enrolled")}
          ${status.email ? `<span class="faint">codes go to ${esc(status.email)}</span>` : ""}
        </div>
        ${secondProof}
        <p class="dim" style="font-size:.85rem">${status.assisted
          ? `<b>Assisted recovery is on.</b> No old email is needed: recovery asks for the emailed one-time code and a passkey or CoinPay sign-in. To make that possible the server keeps both halves of your recovery key, sealed, so it is able to open your vault. Turn it off with <code>logicsrc vault recovery enable</code> (without <code>--assisted</code>).`
          : `Delete your email? <code>logicsrc vault recovery enable --assisted</code> makes recovery ask for a passkey or CoinPay sign-in instead of the code in the enrollment email. The trade: the server then holds everything needed to open your vault.`}</p>
        ${status.configured ? action : `<p class="faint mono" style="font-size:.78rem">Not available on this server yet.</p>`}
      </div></div>`;
}
