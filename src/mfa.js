// Two-step verification against Supabase Auth's TOTP factors, plus the
// backup codes Meraki's app keeps beside them through server functions (the
// function ids are hashes from its current build, like the ones in api.js, so
// a Meraki deploy can break them). Recovering a lost authenticator, with a
// backup or emailed code, is deliberately left to the official site.
import { SUPABASE_URL, SUPABASE_ANON_KEY, AUTH_API_VERSION, authedFetch, callServerFn, startSession, updateTokens, refreshSession, getSession, jwtAal } from './api.js';

const SERVER_FNS = {
  newBackupCodes: '150abfdca47bba770803ae0bcb1f61aca8464c1e4743453d586fdb2b6e6571dc',
  backupCodesLeft: '35e495c29243781cb277b265b35ceebd34c15fac35cf13d0b52cafde85236890',
  clearBackupCodes: 'f91c892b3eaed6ce1c573baf261e553d9bafd69c4f9eb6e7ead9d9091635dd82',
};

export const ISSUER = 'Meraki Education';
export const BACKUP_CODES_PER_SET = 8;

/** The code was wrong or expired, as opposed to the request failing. */
export class WrongCodeError extends Error {}
export class TooManyAttemptsError extends Error {}

function normalizeCode(code) {
  return String(code ?? '').replace(/\D/g, '');
}

function verifiedTotpFactor(user) {
  return (user?.factors ?? []).find((f) => f.factor_type === 'totp' && f.status === 'verified') ?? null;
}

// POSTs to Supabase Auth as `token` when given (the half-signed-in tokens of
// a login waiting on its code), otherwise as the stored session.
async function authPost(path, body, token, { wrongCodeOn4xx = false } = {}) {
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const resp = token
    ? await fetch(`${SUPABASE_URL}/auth/v1${path}`, {
        ...init,
        headers: { ...init.headers, apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION, Authorization: `Bearer ${token}` },
      })
    : await authedFetch(`/auth/v1${path}`, init);
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const message = `POST ${path} failed (${resp.status}): ${text.slice(0, 200)}`;
    if (resp.status === 429) throw new TooManyAttemptsError(message);
    if (wrongCodeOn4xx && (resp.status === 400 || resp.status === 422)) throw new WrongCodeError(message);
    const err = new Error(message);
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

// Issues a challenge and answers it straight away, as the official site does
// (supabase-js challengeAndVerify), so the challenge can't expire in between.
// Resolves to the aal2 token response.
async function challengeAndVerify(factorId, code, token) {
  const challenge = await authPost(`/factors/${factorId}/challenge`, { factorId }, token, { wrongCodeOn4xx: false });
  return authPost(`/factors/${factorId}/verify`, { challenge_id: challenge.id, code: normalizeCode(code) }, token, { wrongCodeOn4xx: true });
}

async function refreshPendingToken(pending) {
  const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION },
    body: JSON.stringify({ refresh_token: pending.tokens.refresh_token }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const err = new Error(`POST /token?grant_type=refresh_token failed (${resp.status}): ${text.slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  pending.tokens = await resp.json();
  return pending.tokens;
}

async function fetchPendingFactorId(pending) {
  const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION, Authorization: `Bearer ${pending.tokens.access_token}` },
  });
  if (!resp.ok) throw new Error(`GET /auth/v1/user failed (${resp.status})`);
  const factor = verifiedTotpFactor(await resp.json());
  if (!factor) throw new Error('No verified authenticator found');
  pending.factorId = factor.id;
  return factor.id;
}

/** Finishes a password login that stopped for a code (see api.login) with the
 * authenticator's 6-digit code, or upgrades an existing aal1 session. */
export async function verifyLoginCode(pending, code) {
  const factorId = pending.factorId || (await fetchPendingFactorId(pending));
  let v;
  try {
    v = await challengeAndVerify(factorId, code, pending.tokens.access_token);
  } catch (err) {
    if (err.status === 401 && pending.tokens?.refresh_token) {
      await refreshPendingToken(pending);
      v = await challengeAndVerify(factorId, code, pending.tokens.access_token);
    } else {
      throw err;
    }
  }
  if (pending.upgradeExisting) {
    updateTokens(v);
    return getSession();
  }
  return startSession(v, pending.email, pending.invisible);
}

/** Checks whether the current stored session is stuck at aal1 on an account
 * that requires a verified TOTP authenticator, returning a pending-MFA object
 * for verifyLoginCode() or null otherwise. */
export async function checkSessionMfa() {
  const s = getSession();
  if (!s || jwtAal(s.access_token) !== 'aal1') return null;
  const factor = await getAuthenticator();
  if (!factor) return null;
  return {
    factorId: factor.id,
    tokens: { access_token: s.access_token, refresh_token: s.refresh_token },
    email: s.email,
    invisible: true,
    upgradeExisting: true,
  };
}

/** Best-effort sign-out of a half-signed-in aal1 session when the user cancels
 * the 2FA prompt. */
export function cancelPendingLogin(pending) {
  const token = pending?.tokens?.access_token;
  if (!token) return Promise.resolve();
  return fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, {
    method: 'POST',
    headers: { apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION, Authorization: `Bearer ${token}` },
  }).then(() => {}, () => {});
}

async function currentUser() {
  const resp = await authedFetch('/auth/v1/user');
  if (!resp.ok) throw new Error(`GET /auth/v1/user failed (${resp.status})`);
  return resp.json();
}

/** This account's authenticator, as { id, createdAt } or null when two-step
 * verification is off. An enrolment that was never confirmed doesn't count. */
export async function getAuthenticator() {
  const user = await currentUser();
  const factor = verifiedTotpFactor(user);
  return factor ? { id: factor.id, createdAt: factor.created_at } : null;
}

export async function getBackupCodesLeft() {
  const result = await callServerFn(SERVER_FNS.backupCodesLeft, undefined);
  return typeof result?.remaining === 'number' ? result.remaining : null;
}

async function authedJson(path, init) {
  const resp = await authedFetch(path, { ...init, headers: { 'Content-Type': 'application/json' } });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`${init.method} ${path} failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  return resp.json();
}

/** Starts setting up an authenticator: drops any half-finished enrolment
 * (Supabase allows one at a time), then asks for a fresh factor. Resolves to
 * { id, qrSvg, secret } — the QR as the SVG markup Supabase renders. */
export async function startEnrollment(now = new Date()) {
  const user = await currentUser();
  for (const factor of user.factors ?? []) {
    if (factor.status !== 'verified') {
      const del = await authedFetch(`/auth/v1/factors/${factor.id}`, { method: 'DELETE' });
      if (!del.ok) {
        const text = await del.text().catch(() => '');
        throw new Error(`DELETE /auth/v1/factors/${factor.id} failed (${del.status}): ${text.slice(0, 200)}`);
      }
    }
  }
  const factor = await authedJson('/auth/v1/factors', {
    method: 'POST',
    body: JSON.stringify({ friendly_name: `Authenticator ${now.toISOString().slice(0, 10)}`, factor_type: 'totp', issuer: ISSUER }),
  });
  return { id: factor.id, qrSvg: factor.totp.qr_code, secret: factor.totp.secret };
}

/** Confirms the first code from the new authenticator, which turns it on and
 * upgrades this session to match. */
export async function confirmEnrollment(factorId, code) {
  updateTokens(await challengeAndVerify(factorId, code));
}

/** Eight new single-use codes; any earlier set stops working. */
export async function createBackupCodes() {
  const result = await callServerFn(SERVER_FNS.newBackupCodes, undefined);
  return Array.isArray(result?.codes) ? result.codes : [];
}

/** Turns two-step verification off. Needs a current code, as the official
 * site does, and leaves the session on plain password level. */
export async function disableAuthenticator(factorId, code) {
  updateTokens(await challengeAndVerify(factorId, code));
  const resp = await authedFetch(`/auth/v1/factors/${factorId}`, { method: 'DELETE' });
  if (!resp.ok) throw new Error(`DELETE /auth/v1/factors failed (${resp.status})`);
  await callServerFn(SERVER_FNS.clearBackupCodes, undefined).catch(() => {});
  await refreshSession();
}
