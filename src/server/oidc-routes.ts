// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OidcError, PENDING_TTL_MS, type Oidc } from '../auth/oidc.ts';
import { securityHeaders, type Auth } from './auth.ts';
import type { Store } from './store.ts';

/**
 * The two public routes of OpenID Connect sign-in, and the rules that decide who an identity is to the hub (docs/AUTH.md stage 3).
 *
 *   GET  /api/auth/oidc/start                  sends the browser to the provider (state, nonce, PKCE; the state also goes in a cookie)
 *   GET  /api/auth/oidc/start?invite=<code>    a page that names the account the invite is for, with a Continue button (nothing is bound yet)
 *   POST /api/auth/oidc/start  invite=<code>    that button: on to the provider with the invite
 *   GET /api/auth/oidc/callback                 checks the answer, finds or binds the account, opens a session, and goes to `/`
 *
 * Who may sign in:
 *  - an identity (issuer + subject) already bound to a user signs in as that user, if the user is not disabled;
 *  - an invite (one use, 72 hours; the owner's and admins' accounts only by the owner; never for an account that already has a linked
 *    login) binds the identity that completes it to that account, after a page that names the account; the owner binds their own provider
 *    login to the existing admin account this way;
 *  - an unknown identity without an invite is refused in "invite" mode (the default), or becomes a new member that stays disabled until
 *    an admin enables it in "approval" mode. A member has no agents until an admin grants them.
 * An e-mail address never matches anyone: it only fills in the profile. After the sign-in the browser always goes to `/` (no return URL, so
 * no open redirect); the page reads `?signin=<outcome>` to explain a refusal.
 */
export const STATE_COOKIE = 'tropilla_oidc';
export const INVITE_TTL_MS = 72 * 3_600_000;
export type SignupMode = 'invite' | 'approval';
export const SIGNIN_OUTCOMES = ['failed', 'invite-invalid', 'not-invited', 'already-linked', 'pending', 'pending-full', 'disabled', 'unavailable'] as const;
type Outcome = (typeof SIGNIN_OUTCOMES)[number];
export const DEFAULT_MAX_PENDING_SIGNUPS = 20;

export const inviteHash = (code: string) => createHash('sha256').update(`invite:${code}`).digest('hex');
export const newInviteCode = () => 'tpi_' + randomBytes(24).toString('base64url');
const INVITE_RE = /^tpi_[\w-]{20,64}$/;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Deps = {
  oidc: Oidc;
  auth: Auth;
  store: Store;
  signup: () => SignupMode;
  overLimit: (cls: 'login', req: IncomingMessage, res: ServerResponse) => boolean;
  /** A state-changing browser request must come from this origin (the stage 1 check). */
  originOk: (req: IncomingMessage) => boolean;
  maxBody: number;
};

export function oidcRoutes(d: Deps) {
  const { oidc, auth, store } = d;
  const maxPending = oidc.cfg.maxPendingSignups ?? DEFAULT_MAX_PENDING_SIGNUPS;
  // Failed provider sign-ins have a back-off of their own: they never lock the access token out (behind a proxy without trustedProxies
  // everyone shares one address), and a successful provider sign-in never clears failed token attempts.
  const failKey = (req: IncomingMessage) => `oidc:${auth.clientKey(req)}`;
  const audit = (kind: Parameters<typeof store.audit.record>[0], req: IncomingMessage, detail: string, user = '') => store.audit.record(kind, { actor: 'oidc', user, ip: auth.clientKey(req), detail });
  const stateCookie = (req: IncomingMessage, value: string, maxAge: number) =>
    // Lax, not Strict: the callback is a top-level navigation that comes from the provider's site, and a Strict cookie would not be sent with it.
    `${STATE_COOKIE}=${value}; Path=/api/auth/oidc/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${auth.isHttps(req) || oidc.cfg.publicUrl.startsWith('https:') ? '; Secure' : ''}`;
  const readState = (req: IncomingMessage) => {
    const c = String(req.headers.cookie ?? '').split(/;\s*/).find((x) => x.startsWith(STATE_COOKIE + '='));
    return c ? c.slice(STATE_COOKIE.length + 1) : undefined;
  };
  const go = (res: ServerResponse, location: string, cookies: string[] = []) => {
    res.writeHead(303, { location, 'cache-control': 'no-store', ...(cookies.length ? { 'set-cookie': cookies } : {}) });
    res.end();
  };
  const back = (req: IncomingMessage, res: ServerResponse, outcome: Outcome) => go(res, `/?signin=${outcome}`, [stateCookie(req, '', 0)]);
  const openInvite = (code: string | undefined) => (code && INVITE_RE.test(code) ? store.openInvite(inviteHash(code), Date.now()) : undefined);
  const badInvite = (req: IncomingMessage, res: ServerResponse) => { audit('login_failed', req, 'oidc: invite not valid'); auth.recordFail(failKey(req)); return back(req, res, 'invite-invalid'); };

  /** The invite page: whose account this link is for, before anything is bound, so a forwarded link is not completed by mistake. */
  async function confirmPage(res: ServerResponse, code: string, userId: string, emailRequired: boolean) {
    const name = esc(store.getUser(userId)?.name ?? 'an account');
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Invite</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;text-align:center}button{font:inherit;padding:10px 22px;border-radius:8px;border:1px solid #888;cursor:pointer}p{color:#555}</style></head>
<body><h1>Sign-in invite</h1><p>This link links your login at ${esc(oidc.label)} to the account <strong>${name}</strong> on this hub. It works once.</p>
${emailRequired ? '<p>It completes only for the e-mail address it was made for.</p>' : ''}<p>If you are not ${name}, close this page and tell whoever sent you the link.</p>
<form method="post" action="/api/auth/oidc/start"><input type="hidden" name="invite" value="${esc(code)}"><button type="submit">Continue as ${name}</button></form></body></html>`;
    // The form posts to the hub, which answers with a redirect to the provider; browsers hold the redirect after a form submission to
    // form-action too, so this page's policy also allows the provider's authorization endpoint (and only it). No script on this page.
    const authOrigin = await oidc.authorizationOrigin();
    const csp = securityHeaders()['content-security-policy']!.replace("script-src 'self'", "script-src 'none'").replace("form-action 'self'", `form-action 'self'${authOrigin ? ` ${authOrigin}` : ''}`);
    // Referrer-Policy same-origin (instead of no-referrer) on this page only: with no-referrer the browser sends `Origin: null` on the
    // form post, which the same-origin check must refuse. The page links nowhere else.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': csp, 'referrer-policy': 'same-origin' });
    res.end(html);
  }

  async function toProvider(req: IncomingMessage, res: ServerResponse, invite?: string) {
    try {
      const s = await oidc.start({ invite });
      return go(res, s.url, [stateCookie(req, s.state, PENDING_TTL_MS / 1000)]);
    } catch (e) {
      console.warn(`[tropilla] oidc sign-in could not start: ${(e as Error).message}`);
      audit('login_failed', req, `oidc: ${e instanceof OidcError ? e.reason : 'start failed'}`);
      return back(req, res, 'unavailable');
    }
  }

  async function start(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method === 'POST') {
      if (!d.originOk(req)) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'cross-origin request refused' })); return; }
      let body = '', size = 0;
      for await (const c of req) { size += (c as Buffer).length; if (size > d.maxBody) { res.writeHead(413); res.end(); return; } body += c; }
      const code = new URLSearchParams(body).get('invite') ?? undefined;
      return openInvite(code) ? toProvider(req, res, code) : badInvite(req, res);
    }
    if (!url.searchParams.has('invite')) return toProvider(req, res);
    const code = url.searchParams.get('invite')!, inv = openInvite(code);
    if (!inv) return badInvite(req, res);
    return await confirmPage(res, code, inv.userId, !!inv.email);
  }

  async function callback(req: IncomingMessage, res: ServerResponse, url: URL) {
    const key = failKey(req);
    const fail = (outcome: Outcome, why: string) => { auth.recordFail(key); audit('login_failed', req, `oidc: ${why}`); return back(req, res, outcome); };
    let id;
    try { id = await oidc.finish(url.searchParams, readState(req)); } catch (e) {
      if (!(e instanceof OidcError)) throw e;
      if (e.message !== e.reason) console.warn(`[tropilla] oidc sign-in refused (${e.reason}): ${e.message}`);
      return fail('failed', e.reason);
    }
    const now = Date.now();
    // Only an address the provider vouches for is kept (it is shown to admins and checked against an invite, never used to match).
    const email = id.emailVerified ? id.email : undefined;
    let userId = store.identityUser(id.issuer, id.subject);
    if (id.invite) {
      const inv = store.openInvite(inviteHash(id.invite), now);
      if (!inv) return fail('invite-invalid', 'invite used or expired');
      // The owner-only rule again, against the account as it is now: an invite for the owner or an admin counts only when the owner made it.
      const target = store.getUser(inv.userId);
      if (!target || ((target.id === store.ownerId || target.role === 'admin') && inv.createdBy !== store.ownerId)) return fail('invite-invalid', 'invite for an admin account not made by the owner');
      // Checked before the invite is used up, so a refused attempt leaves it for the right person.
      if (userId && userId !== inv.userId) return fail('already-linked', 'identity already linked to another account');
      const others = store.userIdentities(inv.userId).filter((x) => !(x.issuer === id.issuer && x.subject === id.subject));
      if (others.length) return fail('already-linked', 'invited account already has a linked login');
      // An invite limited to an address only completes with that address, verified by the provider (a second check, never the match itself).
      if (inv.email && !(email && email.toLowerCase() === inv.email.toLowerCase())) return fail('invite-invalid', 'invite e-mail address does not match');
      const invited = store.consumeInvite(inviteHash(id.invite), now)?.userId;
      if (!invited) return fail('invite-invalid', 'invite used or expired');
      if (!userId) {
        if (!store.bindIdentity(id.issuer, id.subject, invited, email, now)) return fail('already-linked', 'identity already linked to another account');
        audit('identity_linked', req, `${invited} (invite)`, invited);
      }
      userId = invited;
    } else if (!userId) {
      if (d.signup() !== 'approval') return fail('not-invited', 'unknown identity, sign-up by invite only');
      const made = store.createPendingMember(id.name ?? email?.split('@')[0] ?? 'New member', id.issuer, id.subject, email, maxPending, now);
      if (made === 'full') return fail('pending-full', `sign-up refused: ${maxPending} accounts already wait for approval`);
      if (made === 'taken') { userId = store.identityUser(id.issuer, id.subject); if (!userId) return fail('failed', 'identity bind race'); }
      else {
        audit('user_created', req, `${made.userId} (member, awaiting approval)`, made.userId);
        audit('identity_linked', req, `${made.userId} (sign-up)`, made.userId);
        return back(req, res, 'pending');
      }
    }
    const user = store.getUser(userId);
    if (!user) return fail('failed', 'account missing');
    store.touchIdentity(id.issuer, id.subject, email, now);
    if (user.disabledAt) { audit('login_failed', req, 'oidc: account disabled', user.id); return back(req, res, 'disabled'); }
    auth.recordOk(key); // the provider back-off only: failed token attempts from this address stay counted
    audit('login_ok', req, 'oidc', user.id);
    return go(res, '/', [auth.openSession(req, user.id, id.idToken), stateCookie(req, '', 0)]);
  }

  /** Handles the route and returns true, or returns false when the path is not one of these. */
  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (path !== '/api/auth/oidc/start' && path !== '/api/auth/oidc/callback') return false;
    const allowed = path === '/api/auth/oidc/start' ? ['GET', 'POST'] : ['GET'];
    if (!allowed.includes(req.method ?? '')) { res.writeHead(405, { allow: allowed.join(', '), 'content-type': 'application/json' }); res.end(JSON.stringify({ error: `${allowed.join(' or ')} only` })); return true; }
    if (d.overLimit('login', req, res)) return true;
    const wait = auth.lockedFor(failKey(req));
    if (wait) { audit('login_locked', req, 'oidc'); res.setHeader('retry-after', String(wait)); back(req, res, 'failed'); return true; }
    await (path === '/api/auth/oidc/start' ? start(req, res, url) : callback(req, res, url));
    return true;
  };
}
