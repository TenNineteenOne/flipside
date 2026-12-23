---
title: Auth & Session
updated: 2026-11-23
related: [[data-model]], [[api-routes]], [[infra-and-ops]]
---

# Auth & Session

flipside uses **NextAuth v5 (Auth.js) with a Credentials provider** — **username only**.
There is **no OAuth, no password, and Spotify is NOT the login** (a recurring
misconception — verify against `lib/auth.ts`). See [[spotify-dependency]].

## Login flow (`lib/auth.ts`, decisions in `lib/auth-sign-in.ts`)

The sign-in page (`app/(marketing)/sign-in/page.tsx`) has two explicit modes, sent as the
`mode` credential (#175 D3). Default is **Existing account**; a missing or unknown `mode`
is treated as existing, so nothing ever creates an account by accident. The landing CTA
opens `/sign-in?mode=new` (parsed with `parseSignInMode`). New mode shows the username
rule (`USERNAME_RULE`) before submit; the mode toggle is locked while a request is in
flight; a thrown `signIn()` resets the form with "Something went wrong. Please try again.";
success uses `router.replace` so Back doesn't return to the form.

1. **Rate-limit** via `lib/rate-limiter.ts` → `login_attempts` table, enforced atomically in
   DB (`rpc_register_login_attempt`, migration 0035) to avoid TOCTOU races across Vercel
   instances. Three fixed 60s buckets, checked in order, stopping at the first full one
   (so an IP already blocked is not charged to the global bucket):
   - per IP: 10 (`sha256(ip)`, same key as before D3);
   - per network: 20 per IPv6 /64 (`sha256("net:<prefix>::/64")`). IPv4 has no separate
     network bucket: the address is the network (a /24 would mostly hit shared NAT ranges);
   - global: 300 across all sign-ins (key `global`). A friend group never reaches it; a
     distributed guesser can, which blocks everyone until the window rolls over.
   Each bucket **fails open** on a DB error. Both modes count. Exceeded → code `rate_limited`.
2. Username accepted: 2–30 chars, `/^[a-z0-9._-]+$/` (`normalizeUsername`).
3. **HMAC the username**: `HMAC-SHA256(username, USERNAME_HMAC_SECRET)` → `username_hash`.
   The plaintext username is **never stored**; the hash is a one-way lookup key.
4. `resolveSignIn(mode, hash, store)`:
   - **existing** → sign in if the hash exists; otherwise a generic `credentials` failure
     ("Couldn't sign in with that username. New here? Choose New account."), identical for
     unknown and invalid names. Copy lives in `signInErrorMessage`.
   - **new** → insert the `users` row if the hash is free; a taken name (including a
     concurrent insert hitting `users_username_hash_key`) fails with code `username_taken`.
     This reveals that a name exists; accepted trade-off.
     A new account is also capped per network (#218): **5 per 24 hours** per IPv4 address
     or IPv6 /64 (`isNewAccountLimited`, key `sha256("new:<network>")` in `login_attempts`,
     same RPC with a 24h window). It is charged only when an account is about to be created
     (name free, New mode), so signing in to an existing account never counts. Over the cap →
     code `account_limit`, nothing inserted. Fails open on a DB error. Loopback and a missing
     address are not capped (local dev and the verify harness).
   Codes reach the client as `signIn(...).code` (custom `CredentialsSignin` subclasses).
5. **JWT callback** stores the UUID as `token.sub`; **session callback** copies it to
   `session.user.id`. Strategy is `"jwt"` (signed cookie, not DB sessions).
6. Cookie: `authjs.session-token` / `__Secure-authjs.session-token`. The JWT holds only
   the UUID — **no Spotify tokens**.

`safeAuth()` wraps `auth()` and catches stale-cookie decryption errors (deletes the bad
cookie instead of throwing).

## No Spotify user token

There is **no per-user Spotify token**. Login is Credentials-only, so nothing ever wrote an
`accessToken` into the JWT. The dead reader (`lib/get-access-token.ts`) and the routes that
depended on it (`/api/spotify/like`, `/api/spotify/resolve-track`, the save→playlist branch
of `/api/saves`) were deleted in #175 (restore tag `archive/spotify-user-token`). There are
no server-side Spotify calls since 2026-11-23 (#217). The
`users.flipside_playlist_id` / `spotify_id` columns remain but are unused. See
[[external-apis]] and [[music-providers]].

## Username encryption at rest (`lib/crypto/username.ts`)

`lastfm_username` and `statsfm_username` columns are encrypted with **AES-256-GCM**
(12-byte IV, 16-byte tag, base64, prefix `enc:v1:`), key from `USERNAME_ENCRYPTION_KEY`.
Idempotent (already-encrypted passes through). The one-time backfill of old rows has run (7 of 7, #231) and its script is gone.

## Route protection

- **Middleware** (`proxy.ts`): gates all pages + `/api/*` except `/api/auth/*` and
  `/api/cron/*`. See [[infra-and-ops]]. A signed-in user is bounced from `/` and
  `/sign-in` to `/feed` (so "New account" can't silently switch accounts). Exception:
  `/sign-in?reauth=1`, which Feed/Saved use when the JWT is valid but the `users`
  row is gone (otherwise `/feed` → `/sign-in` → `/feed` would loop).
- **Onboarding resume**: `/feed` (server) redirects to `/onboarding` while the user has no
  `onboarding_completed_at`, no Last.fm username and no seed artists (the
  rule lives only in `app/(app)/feed/page.tsx`). Onboarding stamps `onboarding_completed_at`
  (Skip too) with a final PATCH sent only after its seed artists saved, so finishing lands on the
  feed, and a failed seed save leaves onboarding reachable (its layout sends stamped users to `/feed`). Sign-in relies on this: a new account always navigates to `/feed`; an existing one goes to `safeFrom(?from=)` (a same-origin path, checked again after URL normalisation; default `/feed`).
- **API wrappers** (`lib/api/with-authed-route.ts`): three factories —
  `withAuthedRoute` (session only), `withAuthedCsrfRoute` (+CSRF), `withAuthedJsonRoute`
  (+CSRF +JSON parse), each passing `{ userId, request, supabase }`; plus `withCronRoute` for
  the `CRON_SECRET` gate on `/api/cron/*`. A few mutating routes keep their own body parse inside
  `withAuthedCsrfRoute`. `proxy.ts` only checks for a session on `/api/*`, so the CSRF check lives
  in the wrappers: `lib/api/routes-wrapped.test.ts` fails if a `POST`/`PATCH`/`PUT`/`DELETE`
  handler is not built from `withAuthedCsrfRoute` / `withAuthedJsonRoute` (next-auth's own route
  is the one exception). See [[api-routes]].
- **CSRF** (`lib/csrf.ts`): `enforceSameOrigin` checks Origin → Referer →
  `Sec-Fetch-Site` against known origins (`AUTH_URL`, `NEXTAUTH_URL`,
  `NEXT_PUBLIC_APP_URL`, `VERCEL_URL`, `VERCEL_PROJECT_PRODUCTION_URL`). **Fails closed**
  in production when no origins configured.
- **Request-scoped user cache** (`lib/user-cache.ts`): `getCachedUser(userId)` is
  `React.cache()`-wrapped so the `users` row is fetched once per render pass (layout and page
  render concurrently and share it). It selects only the columns its callers read
  (`USER_COLUMNS`); a new caller needing another column adds it there.

## Supabase clients (`lib/supabase/`)

- `server.ts` — `createServiceClient()` (plain `@supabase/supabase-js`, service-role key,
  no session, bypasses RLS) used for all server reads/writes (auth, pages, API, cron, scripts). See [[data-model]].
- `list-read.ts` — every list of values in a PostgREST `in` filter goes through it. `readIn(query, column, values)`
  quotes each value, cuts the list into requests by encoded URL length (hosted Supabase refuses a URL and headers
  over 16 KB; at most 200 values a request), reads them 4 at a time and answers the rows with the first failure;
  `inChunks(values)` gives the same lists for an `update … in`. `readAllRows(query)` reads every row in keyset pages
  of 1000 (PostgREST's row cap). Single `.in()` reads of a short bounded list (a Feed list, a history page) stay plain.

## Account deletion

`DELETE /api/account` deletes the `users` row (cascades to all child tables) then signs
out. Another device's JWT stays valid until it expires; pages redirect to
`/sign-in?reauth=1`, and API calls answer 401 instead of 500 (#222): when a handler answers
5xx or throws, the wrappers in `lib/api/with-authed-route.ts` look the `users` row up and
return 401 if it is gone (the write failed on the `user_id` foreign key). The lookup runs
only on that failure path. `PATCH /api/settings` (no row updated) and
`POST /api/recommendations/generate` (no row read) answer 401 themselves;
`POST /api/history/accumulate` still answers 404 "User not found".

## Sign-out

Client `signOut()` (`next-auth/react`) POSTs to NextAuth's own `/api/auth/signout`
(csrfToken-checked, returns JSON `{url}`). There is no custom signout or signin route:
a custom one returned a 307 the client couldn't parse, so sign-out never navigated. See [[api-routes]].
