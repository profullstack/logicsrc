// "Sign in with CoinPay" — OAuth 2.0 authorization-code + PKCE.
import { Router } from "express";
import crypto from "node:crypto";
import { config } from "../config.mjs";
import { COINPAY_UA } from "../lib/coinpay-ua.mjs";
import { token } from "../lib/crypto.mjs";
import { createSession, setCeremony, getCeremony, clearCeremony, takeNext } from "../lib/session.mjs";
import { userByCoinpay, createUserForCoinpay } from "../lib/users.mjs";
import { profiles } from "../lib/profile.mjs";
import { RecoveryError, approveStepup } from "../lib/vault-recovery.mjs";
import { saveOpenProfileContact } from "@profullstack/profile";

export const coinpayRouter = Router();

const b64url = (buf) => Buffer.from(buf).toString("base64url");

coinpayRouter.get("/auth/coinpay/start", (req, res) => {
  if (!config.coinpayLoginEnabled) return res.redirect("/?err=coinpay-not-configured");
  const state = token(16);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  // A vault-recovery confirmation rides the same round trip (the redirect URI
  // registered with CoinPay is this router's callback); it signs nobody in.
  const stepup = typeof req.query.stepup === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(req.query.stepup) ? req.query.stepup : null;
  setCeremony(res, "cp", { state, verifier, ...(stepup ? { stepup } : {}) }, 1000 * 60 * 10);

  const u = new URL(config.coinpay.oauth.authorizeUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", config.coinpay.oauth.clientId);
  u.searchParams.set("redirect_uri", config.coinpay.oauth.redirectUri);
  u.searchParams.set("scope", config.coinpay.oauth.scope);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  res.redirect(u.toString());
});

coinpayRouter.get("/auth/coinpay/callback", async (req, res) => {
  const ceremony = getCeremony(req, "cp");
  clearCeremony(res, "cp");
  const stepup = ceremony?.stepup || null;
  const back = (err) => (stepup ? `/recover/confirm/${encodeURIComponent(stepup)}${err ? `?err=${encodeURIComponent(err)}` : ""}` : null);
  if (!ceremony || req.query.state !== ceremony.state) return res.redirect("/?err=coinpay-state");
  if (!req.query.code) return res.redirect(back("CoinPay sign-in was cancelled.") || "/?err=coinpay-denied");

  try {
    const tokenRes = await fetch(config.coinpay.oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": COINPAY_UA },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(req.query.code),
        redirect_uri: config.coinpay.oauth.redirectUri,
        client_id: config.coinpay.oauth.clientId,
        code_verifier: ceremony.verifier,
      }),
    });
    if (!tokenRes.ok) throw new Error(`token exchange ${tokenRes.status}`);
    const tok = await tokenRes.json();

    const infoRes = await fetch(config.coinpay.oauth.userinfoUrl, {
      headers: { authorization: `Bearer ${tok.access_token}`, "user-agent": COINPAY_UA },
    });
    if (!infoRes.ok) throw new Error(`userinfo ${infoRes.status}`);
    const info = await infoRes.json();
    const sub = String(info.sub || info.id || info.user_id || "");
    if (!sub) throw new Error("no subject in userinfo");

    if (stepup) {
      // Confirming a vault recovery: bound by the CoinPay subject only (never by
      // email, never creating an account), and no session is made.
      const owner = await userByCoinpay(sub);
      try {
        await approveStepup(stepup, owner?.id || null, "coinpay", { ip: (req.ip || "").replace(/^::ffff:/, "") || null, userAgent: String(req.get("user-agent") || "").slice(0, 300) || null });
        return res.redirect(back(""));
      } catch (e) {
        return res.redirect(back(e instanceof RecoveryError ? e.message : "Could not confirm with CoinPay."));
      }
    }
    let user = await userByCoinpay(sub);
    if (!user) user = await createUserForCoinpay(sub, info.name || info.username);
    if (typeof info.openprofile_url === "string") {
      try {
        await saveOpenProfileContact(profiles, String(user.id), info.openprofile_url);
      } catch (e) {
        console.warn("[coinpay] OpenProfile import skipped:", e instanceof Error ? e.message : e);
      }
    }
    await createSession(res, user.id);
    res.redirect(takeNext(req, res) || "/");
  } catch (e) {
    console.error("coinpay login failed:", e.message);
    res.redirect(back("CoinPay sign-in failed. Try again.") || "/?err=coinpay-failed");
  }
});
