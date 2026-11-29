import { encodeServerFnBody, decodeServerFnResponse } from './serverfn.js';
import { withRetry, fetchWithTimeout, isTransientStatus, TransientHttpError } from './retry.js';

// Public Supabase anon key, same one meraki-education.app ships client-side;
// row-level security, not key secrecy, is what scopes data per user.
export const SUPABASE_URL = 'https://qjzryyxpbofeesmtdpvi.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_A46q6yNO7bKHJO4WqrqCkQ_4K8nO2TY';
export const AUTH_API_VERSION = '2024-01-01';

/** Reads the `aal` claim from a Supabase JWT, or returns null for non-JWTs. */
export function jwtAal(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload?.aal ?? null;
  } catch {
    return null;
  }
}

// Meraki's own app, for the few things it serves through server functions
// instead of Supabase (see serverfn.js). Each id is a hash from the app's
// current build, so these break whenever Meraki ships a change to that
// function; callers treat a failure as "feature unavailable", never fatal.
export const APP_URL = 'https://meraki-education.app';
const SERVER_FNS = {
  assessmentWithQuestions: '7cb06537c536f77255905af66a89d7c4dfa691e83a9096078709110c3a571da9',
  submitAssessment: '7d62ba3d6bcbca16b644ea201e5915ef5652106aac524f5331494e48dd9657cf',
  notifyMessage: 'b6d92294f634873df182796b77a7b3ee247ce7573b4b9c02e05d0ef5f5b82216',
  activityFeed: '5be8a2da4b23158c74ac7dace718c1a9991a24c1596ce3152d5fc329da82d0f1',
};

const SESSION_KEY = 'meraki-web.session';

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

let session = loadSession();

function persist() {
  try {
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // localStorage unavailable (private mode, quota) — session just won't
    // survive a reload; nothing else to do about it here.
  }
}

export function getSession() {
  return session;
}

export function logout() {
  session = null;
  persist();
}

/** Signs out the way the official site does (a global sign-out, which revokes
 * the refresh token on every device) and wipes everything this origin keeps in
 * localStorage. The local half happens immediately; the server call is best
 * effort and its promise resolves either way. */
export function signOut() {
  const token = session?.access_token;
  session = null;
  try {
    localStorage.clear();
  } catch {
    // localStorage unavailable — there is nothing stored to wipe.
  }
  if (!token) return Promise.resolve();
  return fetchWithTimeout(`${SUPABASE_URL}/auth/v1/logout?scope=global`, {
    method: 'POST',
    headers: { apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION, Authorization: `Bearer ${token}` },
  }).then(() => {}, () => {});
}

// Most accounts (especially students) are provisioned as bare usernames on
// the school's own domain — nobody types "@meraki.local" from muscle memory,
// so a plain "something" is assumed to mean "something@meraki.local".
function normalizeEmail(input) {
  const trimmed = input.trim();
  return trimmed.includes('@') ? trimmed : `${trimmed}@meraki.local`;
}

async function fetchUserFactors(accessToken) {
  try {
    const resp = await fetchWithTimeout(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        'X-Supabase-Api-Version': AUTH_API_VERSION,
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (!resp.ok) return null;
    const user = await resp.json().catch(() => null);
    return Array.isArray(user?.factors) ? user.factors : null;
  } catch {
    return null;
  }
}

export async function login(email, password, { invisible = false } = {}) {
  const normalizedEmail = normalizeEmail(email);
  const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION },
    body: JSON.stringify({ email: normalizedEmail, password, gotrue_meta_security: {} }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`login failed (${resp.status}): ${body}`);
  }
  const v = await resp.json();
  if (!v.access_token || !v.refresh_token) throw new Error('no tokens in login response');
  const factors = Array.isArray(v.user?.factors) ? v.user.factors : await fetchUserFactors(v.access_token);
  const factor = (factors ?? []).find((f) => f.factor_type === 'totp' && f.status === 'verified');
  // A password grant is always aal1. With a verified authenticator on the
  // account that session is only half signed in, so it's handed back
  // un-stored for the code step (see mfa.js) instead of becoming the session.
  if (factor && jwtAal(v.access_token) !== 'aal2') {
    return { mfaRequired: true, pending: { factorId: factor.id, tokens: v, email: normalizedEmail, invisible } };
  }
  return startSession(v, normalizedEmail, invisible);
}

/** Makes a token response the signed-in session. */
export function startSession(v, email, invisible) {
  session = {
    access_token: v.access_token,
    refresh_token: v.refresh_token,
    expires_at: expiryOf(v),
    user_id: v.user?.id ?? '',
    email,
  };
  persist();
  // The official site records every password sign-in in login_events, which
  // staff can see; doing the same keeps a student who uses this client from
  // looking like they never log in. Best-effort: it mustn't block signing in.
  if (session.user_id && !invisible) insertRow('login_events', { user_id: session.user_id }).catch(() => {});
  return session;
}

/** Swaps in the tokens from a verify or refresh response for the current
 * session, which keeps its user and email. */
export function updateTokens(v) {
  if (!session) throw new Error('not logged in');
  session = { ...session, access_token: v.access_token, refresh_token: v.refresh_token, expires_at: expiryOf(v) };
  persist();
}

// Unix seconds, from the token response's own `expires_at` or its lifetime.
function expiryOf(v) {
  if (typeof v.expires_at === 'number') return v.expires_at;
  return typeof v.expires_in === 'number' ? Math.floor(Date.now() / 1000) + v.expires_in : null;
}

// Single-flight: concurrent 401s from a tab-switch's parallel fetches must
// not each spend the (rotating) refresh token independently.
let refreshPromise = null;

async function ensureFreshToken(staleToken) {
  if (!session) throw new Error('not logged in');
  if (session.access_token !== staleToken) return session.access_token;
  if (!refreshPromise) {
    refreshPromise = withRefreshLock(() => doRefresh(staleToken)).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

// Tabs share one stored session and each refresh rotates its token, so two
// tabs refreshing at once would have the second one spend a dead token and
// lose the session. The lock makes them take turns; doRefresh then sees what
// the first one stored.
function withRefreshLock(task) {
  return globalThis.navigator?.locks ? navigator.locks.request('meraki-web.refresh', task) : task();
}

export function refreshSession() {
  return ensureFreshToken(session?.access_token);
}

/** Refreshes the session now if its access token runs out within `marginSec`.
 * Run on a timer and on coming back to the tab, it keeps the session alive
 * for as long as the refresh token is, instead of waiting for a 401. */
export async function refreshSessionIfDue(marginSec = 300, nowMs = Date.now()) {
  if (!session?.expires_at || session.expires_at * 1000 - nowMs > marginSec * 1000) return false;
  await ensureFreshToken(session.access_token);
  return true;
}

async function doRefresh(staleToken) {
  const stored = loadSession();
  if (stored && stored.refresh_token !== session.refresh_token && stored.access_token !== staleToken) {
    session = stored;
    return session.access_token;
  }
  const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
  });
  if (!resp.ok) {
    // A busy or down auth server says nothing about the refresh token, so it
    // must not read as an expired session (which signs the user out).
    if (resp.status === 429 || resp.status >= 500) throw new TransientHttpError(`token refresh unavailable (${resp.status})`, resp.status);
    const body = await resp.text().catch(() => '');
    throw new Error(`token refresh failed (${resp.status}): ${body}`);
  }
  updateTokens(await resp.json());
  return session.access_token;
}

async function authedRequest(url, init = {}, extraHeaders = {}) {
  if (!session) throw new Error('not logged in');
  const attempt = (token) =>
    fetchWithTimeout(url, {
      ...init,
      headers: { ...(init.headers || {}), ...extraHeaders, Authorization: `Bearer ${token}` },
    });

  let resp = await attempt(session.access_token);
  if (resp.status === 401) {
    const fresh = await ensureFreshToken(session.access_token);
    resp = await attempt(fresh);
  }
  return resp;
}

export function authedFetch(path, init = {}) {
  const extraHeaders = path.startsWith('/auth/v1/')
    ? { apikey: SUPABASE_ANON_KEY, 'X-Supabase-Api-Version': AUTH_API_VERSION }
    : { apikey: SUPABASE_ANON_KEY };
  return authedRequest(`${SUPABASE_URL}${path}`, init, extraHeaders);
}

export class StatementTimeoutError extends Error {}

async function readRows(table, resp) {
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    const message = `GET ${table} failed (${resp.status}): ${body}`;
    if (resp.status === 500 && body.includes('57014')) throw new StatementTimeoutError(message);
    throw isTransientStatus(resp.status) ? new TransientHttpError(message, resp.status) : new Error(message);
  }
  return resp;
}

export function getTable(table, query) {
  return withRetry(async () => (await readRows(table, await authedFetch(`/rest/v1/${table}?${query}`))).json());
}

async function callRpc(name, body = {}) {
  return withRetry(async () => {
    const resp = await authedFetch(`/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      const message = `POST rpc/${name} failed (${resp.status}): ${text}`;
      throw isTransientStatus(resp.status) ? new TransientHttpError(message, resp.status) : new Error(message);
    }
    return resp.json();
  });
}

/** Everyone you may message, as [{ id, full_name, label }]; the label is the
 * class or office they're reached through. */
export async function getMessageContacts() {
  const rows = await callRpc('message_contacts');
  return Array.isArray(rows) ? rows : [];
}

/** The names behind the sender and recipient ids in your inbox, as
 * [{ id, full_name }]. */
export async function getMessageParticipantNames() {
  const rows = await callRpc('message_participant_names');
  return Array.isArray(rows) ? rows : [];
}

/** The total row count PostgREST puts after the slash in a Content-Range
 * header ("0-68/245"), or null when it didn't count ("0-68/*") or sent none. */
export function parseContentRangeTotal(header) {
  const match = /\/(\d+)$/.exec(header ?? '');
  return match ? Number(match[1]) : null;
}

export const DEGRADED_PAGE_LIMIT = 20;

/** One page of a table query, plus how many rows the whole query matches
 * (null if the server didn't say) and the limit it finally ran with. When
 * the database cancels the query for taking too long (57014), it is asked
 * again the cheaper way: first without the exact row count, which makes
 * PostgREST scan everything the row-level policy lets through, then for a
 * smaller page. */
export async function getTablePage(table, query, { offset = 0, limit }) {
  const ladder = [
    { count: true, limit },
    { count: false, limit },
    { count: false, limit: Math.min(limit, DEGRADED_PAGE_LIMIT) },
  ];
  for (let i = 0; ; i++) {
    const step = ladder[i];
    try {
      return await withRetry(async () => {
        const init = step.count ? { headers: { Prefer: 'count=exact' } } : {};
        const resp = await readRows(table, await authedFetch(`/rest/v1/${table}?${query}&limit=${step.limit}&offset=${offset}`, init));
        return { rows: await resp.json(), total: parseContentRangeTotal(resp.headers?.get?.('content-range')), requested: step.limit };
      });
    } catch (err) {
      if (!(err instanceof StatementTimeoutError) || i === ladder.length - 1) throw err;
    }
  }
}

/** Inserts one row. With `returnId`, has PostgREST echo the new row back (as
 * the official site does before notifying a message's recipient) and
 * resolves to its id. */
export async function insertRow(table, body, { returnId = false } = {}) {
  const resp = await authedFetch(`/rest/v1/${table}${returnId ? '?select=id' : ''}`, {
    method: 'POST',
    headers: returnId
      ? { 'Content-Type': 'application/json', Prefer: 'return=representation', Accept: 'application/vnd.pgrst.object+json' }
      : { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`POST ${table} failed (${resp.status}): ${text}`);
  }
  if (returnId) return (await resp.json()).id;
  return undefined;
}

// Row-level security doesn't make a DELETE fail when it hides the row —
// PostgREST just reports success having deleted nothing. Asking for the
// deleted rows back is the only way to tell "gone" from "not yours to delete".
export async function deleteRow(table, id) {
  const resp = await authedFetch(`/rest/v1/${table}?id=eq.${encodeURIComponent(id)}&select=id`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`DELETE ${table} failed (${resp.status}): ${text}`);
  }
  const rows = await resp.json();
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`DELETE ${table} removed nothing`);
}

// Same for a PATCH: one that row-level security filters out succeeds having
// changed nothing, so the updated row is asked for back here too.
export async function updateRow(table, id, body) {
  const resp = await authedFetch(`/rest/v1/${table}?id=eq.${encodeURIComponent(id)}&select=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`PATCH ${table} failed (${resp.status}): ${text}`);
  }
  const rows = await resp.json();
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`PATCH ${table} changed nothing`);
}

/** A draft sync must never change work turned in from another tab. */
export async function updateDraftSubmission(id, studentId, body) {
  const query = `id=eq.${encodeURIComponent(id)}&student_id=eq.${encodeURIComponent(studentId)}&status=eq.draft&select=id`;
  const resp = await authedFetch(`/rest/v1/assignment_submissions?${query}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`Draft sync failed (${resp.status})`);
  const rows = await resp.json();
  if (!rows?.length) throw new Error('This assignment is no longer a draft. Your local copy is still saved.');
}

// Classroom files live in a private storage bucket; a signed URL (short-lived
// download token) is the only way to fetch one, and it has to be requested
// fresh each time — Supabase won't hand out a durable public link for it.
export async function getSignedFileUrl(storagePath, { bucket = 'school-files', expiresIn = 3600 } = {}) {
  const resp = await authedFetch(`/storage/v1/object/sign/${bucket}/${storagePath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`sign file failed (${resp.status}): ${body}`);
  }
  const v = await resp.json();
  if (!v.signedURL) throw new Error('no signedURL in response');
  return `${SUPABASE_URL}/storage/v1${v.signedURL}`;
}

/** Uploads a file into a storage bucket at `storagePath` the way the official
 * site does: multipart, and never over an existing file. */
export async function uploadFile(storagePath, file, { bucket = 'school-files' } = {}) {
  const form = new FormData();
  form.append('cacheControl', '3600');
  form.append('', file);
  const resp = await authedFetch(`/storage/v1/object/${bucket}/${storagePath}`, {
    method: 'POST',
    headers: { 'x-upsert': 'false' },
    body: form,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`upload failed (${resp.status}): ${text}`);
  }
}

// The captured traffic had its auth headers stripped, so sending the Supabase
// access token as a bearer token (the usual TanStack Start + Supabase setup)
// is an assumption until a live call confirms it.
//
// `token` calls as that bearer instead of the stored session: the sign-in code
// step has only the half-signed-in tokens, which must never become the session.
export async function callServerFn(id, data, { token } = {}) {
  // A function that takes no argument is POSTed with no body at all, as the
  // official site does (content-length 0, no content-type).
  const init = data === undefined
    ? { method: 'POST', headers: { Accept: 'application/json', 'x-tsr-serverfn': 'true' } }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-tsr-serverfn': 'true' },
        body: JSON.stringify(encodeServerFnBody(data)),
      };
  const url = `${APP_URL}/_serverFn/${id}`;
  const resp = token
    ? await fetchWithTimeout(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } })
    : await authedRequest(url, init);
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`server function failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const { result, error } = decodeServerFnResponse(await resp.json());
  if (error != null) {
    const detail = typeof error === 'object' ? error.message ?? JSON.stringify(error) : String(error);
    throw new Error(`server function error: ${detail}`);
  }
  return result;
}

// The feed one takes no argument at all, so it's a GET with nothing but the
// marker header — no seroval body to encode, though the reply is still a
// seroval tree like every other server function's.
async function callServerFnGet(id) {
  const resp = await authedRequest(`${APP_URL}/_serverFn/${id}`, {
    method: 'GET',
    headers: { Accept: 'application/json', 'x-tsr-serverfn': 'true' },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`server function failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const { result, error } = decodeServerFnResponse(await resp.json());
  if (error != null) {
    const detail = typeof error === 'object' ? error.message ?? JSON.stringify(error) : String(error);
    throw new Error(`server function error: ${detail}`);
  }
  return result;
}

/** Meraki's own cross-cutting activity feed — the one its dashboard shows,
 * already joined across grades, submissions and announcements in a way no
 * single REST query reproduces. Items are
 * { id, kind, classId, className, title, subtitle, body, at, studentName }. */
export async function getActivityFeed() {
  const result = await callServerFnGet(SERVER_FNS.activityFeed);
  return Array.isArray(result) ? result : [];
}

/** Your own sign-in trail — the same login_events rows this client appends
 * to on every login (see login()), which nothing here read back until now. */
export async function getLoginHistory(userId, { limit = 100 } = {}) {
  return getTable('login_events', `select=id,signed_in_at&user_id=eq.${encodeURIComponent(userId)}&order=signed_in_at.desc&limit=${limit}`);
}

// assessment_questions itself is unreadable for students (RLS returns it
// empty), but Meraki's app hands a quiz's questions to whoever opens it —
// repeatedly, in captured traffic, with no new submission row appearing in
// between, so it's read-only and doesn't itself start anything server-side.
// The questions carry no answer key.
export async function getAssessmentQuestions(assessmentId) {
  const result = await callServerFn(SERVER_FNS.assessmentWithQuestions, { assessmentId });
  return Array.isArray(result?.questions) ? result.questions : [];
}

// Your own recorded answers, scoped to your own submissions the same way the
// rest of this app's tables are.
export async function getAssessmentAnswers(submissionId) {
  return getTable('assessment_answers', `select=id,question_id,response,is_correct,points_awarded,feedback,created_at&submission_id=eq.${submissionId}&order=created_at.asc`);
}

// Submits a quiz's answers the way the official site does: one call, graded
// server-side. `answers` is [{ questionId, choice }] — only multiple-choice
// responses have been observed in captured traffic, so that's all this
// sends; a question of some other kind is simply left unanswered rather than
// guessing at a response shape that's never been seen. Resolves to whatever
// the site hands back for the parts it could grade immediately.
export async function submitAssessmentAnswers(assessmentId, answers) {
  const result = await callServerFn(SERVER_FNS.submitAssessment, {
    assessmentId,
    answers: answers.map(({ questionId, choice }) => ({ questionId, response: { choice } })),
  });
  return {
    submissionId: result?.submissionId ?? null,
    autoScore: result?.autoScore ?? null,
    totalPoints: result?.totalPoints ?? null,
    needsReview: !!result?.needsReview,
  };
}

// What a teacher marked up on a turned-in submission, in reading order.
export async function getSubmissionAnnotations(submissionId) {
  return getTable('submission_annotations', `select=id,mark_code,mark_symbol,mark_label,excerpt,start_offset,end_offset,comment,created_at&submission_id=eq.${submissionId}&order=start_offset.asc.nullslast`);
}

// The rubric an assignment is graded against and how it scored you, which
// Meraki's own app reads the same way.
export async function getRubricScoring(rubricId, assignmentId) {
  const [rubrics, scores] = await Promise.all([
    getTable('rubrics', `select=id,title,description,criteria,total_points&id=eq.${encodeURIComponent(rubricId)}`),
    getTable('rubric_scores', `select=selections,comment,points_earned&assignment_id=eq.${encodeURIComponent(assignmentId)}&limit=1`),
  ]);
  return { rubric: rubrics[0] ?? null, score: scores[0] ?? null };
}

/** Asks Meraki's app to notify a message's recipient, as the official site
 * does right after every send. Resolves to whether it says one went out. */
export async function notifyMessageRecipient(messageId) {
  const result = await callServerFn(SERVER_FNS.notifyMessage, { message_id: messageId });
  return result?.sent === true;
}

const TECHNICAL_MAX = 300;

export function classifyLoadError(err) {
  const msg = String(err?.message ?? err ?? '');
  if (msg.includes('57014')) return { kind: 'timeout', status: 500 };
  if (msg.includes('token refresh failed') || msg.includes('not logged in')) return { kind: 'session', status: null };
  if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('Load failed') || /timed? ?out|aborted/i.test(msg)) return { kind: 'network', status: null };
  const status = Number(/\((\d{3})\)/.exec(msg)?.[1]) || null;
  if (status === 401 || status === 403) return { kind: 'denied', status };
  if (status === 404) return { kind: 'missing', status };
  if (status === 429) return { kind: 'throttled', status };
  if (status >= 500) return { kind: 'server', status };
  return { kind: status ? 'http' : 'unknown', status };
}

export function friendlyLoadError(label, err) {
  const { kind } = classifyLoadError(err);
  if (kind === 'session') return 'Your session expired. Please log in again.';
  if (kind === 'network') return "Couldn't reach Meraki. Check your connection, then retry.";
  if (kind === 'timeout') return `Meraki's server took too long to load ${label}. Try refreshing in a moment.`;
  return `Couldn't load ${label}. Try refreshing.`;
}

/** A failed load with enough left over for the error's info popover: the
 * friendly message the banner shows, what kind of failure it was, and the raw
 * error text behind it. */
export function loadFailure(label, err) {
  const technical = String(err?.message ?? err ?? '').replace(/\s+/g, ' ').trim().slice(0, TECHNICAL_MAX);
  return { label, message: friendlyLoadError(label, err), ...classifyLoadError(err), technical };
}
