# 🔑 Zveltio Authentication

Complete guide for configuring and using authentication in Zveltio.

---

## Table of Contents

- [Overview](#overview)
- [Email & Password](#email--password)
- [OAuth Providers](#oauth-providers)
- [Sign-in providers from extensions](#sign-in-providers-from-extensions)
- [Two-Factor Authentication (2FA)](#two-factor-authentication-2fa)
- [Session Management](#session-management)
- [God Mode / Emergency Access](#god-mode--emergency-access)
- [API Key Authentication](#api-key-authentication)
- [Auth Endpoints Reference](#auth-endpoints-reference)

---

## Overview

Zveltio uses **Better-Auth** (v1.x) for all authentication. It provides:

- Email/password with bcrypt hashing
- OAuth 2.0 social login (Google, GitHub, Microsoft)
- TOTP-based two-factor authentication
- Session cookies with Valkey/Redis secondary storage (required in production)
- JWT-less — sessions stored server-side

> **Self-hosted vs Zveltio cloud:** this guide covers your **self-hosted** engine, where all three OAuth providers can be enabled. The Zveltio cloud login on [zveltio.com/login](https://zveltio.com/login) (used for marketplace + dev portal accounts) currently exposes only Google and GitHub — Microsoft will be added when there's enough demand from cloud users.

### Required configuration

```env
BETTER_AUTH_SECRET=your-32-char-secret-minimum
BETTER_AUTH_URL=https://api.yourapp.com
```

All auth routes are mounted at `/api/auth/*`.

### Better-Auth is an implementation detail

The engine's authentication contract is its own: the `/api/auth/*` paths it documents, the sign-in results and audit rows it describes, the admin API, and `host.identity` for extensions (ADR 0039). Better-Auth implements that contract today and can be replaced, by another library or by an engine of our own, without changing any of it (ADR 0064 decision 7). Build against what this guide documents, never against Better-Auth's own API, types or tables: an integration that reads Better-Auth's tables directly is not supported.

---

## Email & Password

Enabled by default. No additional configuration needed.

### Sign up

```bash
POST /api/auth/sign-up/email
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "securepassword",
  "name": "Full Name"
}
```

Response:
```json
{
  "user": { "id": "...", "email": "user@example.com", "name": "Full Name" },
  "session": { "id": "...", "expiresAt": "..." }
}
```

### Sign in

```bash
POST /api/auth/sign-in/email
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "securepassword"
}
```

Sets `better-auth.session_token` cookie on success.

### Sign out

```bash
POST /api/auth/sign-out
```

### Get current session

```bash
GET /api/auth/get-session
```

Returns `null` if not authenticated.

---

## OAuth Providers

OAuth providers are enabled by setting their environment variables. If the variables are absent, the provider is silently skipped.

### Google

```env
GOOGLE_CLIENT_ID=123456789-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...
```

1. Go to [Google Cloud Console](https://console.cloud.google.com) → APIs & Services → Credentials
2. Create OAuth 2.0 Client ID (Web application)
3. Add authorized redirect URI: `{BETTER_AUTH_URL}/api/auth/callback/google`

### GitHub

```env
GITHUB_CLIENT_ID=Iv1.abc123
GITHUB_CLIENT_SECRET=abc123def456...
```

1. Go to GitHub → Settings → Developer settings → OAuth Apps → New OAuth App
2. Authorization callback URL: `{BETTER_AUTH_URL}/api/auth/callback/github`

### Microsoft (Entra ID)

```env
MICROSOFT_CLIENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
MICROSOFT_CLIENT_SECRET=your-client-secret
MICROSOFT_TENANT_ID=common   # or your specific tenant ID
```

1. Go to [Azure Portal](https://portal.azure.com) → Microsoft Entra ID → App registrations
2. New registration → Web redirect URI: `{BETTER_AUTH_URL}/api/auth/callback/microsoft`
3. Certificates & secrets → New client secret

Use `MICROSOFT_TENANT_ID=common` for multi-tenant apps, or your specific tenant ID to restrict to one organization.

### OAuth sign-in flow

```bash
# Initiate (redirect user to)
GET /api/auth/sign-in/social?provider=google&callbackURL=https://app.yourapp.com/dashboard

# Callback handled automatically at:
GET /api/auth/callback/google
```

---

## Magic Link (Passwordless)

Magic link authentication allows users to sign in via an emailed one-time link — no password required.

**Requires:** `SMTP_HOST` environment variable. The feature is silently disabled when SMTP is not configured.

```env
SMTP_HOST=smtp.yourprovider.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=no-reply@yourapp.com
SMTP_PASS=yourpassword
SMTP_FROM=no-reply@yourapp.com
APP_DOMAIN=yourapp.com
```

### Request a magic link

```bash
POST /api/auth/magic-link/send
Content-Type: application/json

{ "email": "user@example.com" }
```

The user receives an email with a link valid for **10 minutes**. Clicking the link signs them in and sets a session cookie.

### Sign in via token (SDK)

```typescript
await authClient.signIn.magicLink({ email: 'user@example.com' });
// User receives email — no further action needed in app code
```

---

## Sign-in providers from extensions

An extension can offer a way to sign in — `auth/saml` an identity provider
(ADR 0039; ADR 0064 moves SAML and OIDC single sign-on into the engine). The extension proves who the person is; the
engine finds or creates the account, refuses a disabled one, opens the session
and audits it (`auth.login_success`, `auth.login_failed`, with the provider in
the metadata).

A front end draws its sign-in page from the list, with no knowledge of the
extensions:

```bash
GET /api/sign-in/providers
# { "providers": [
#   { "id": "saml", "label": "SAML single sign-on", "kind": "redirect",
#     "extension": "auth/saml", "url": "/ext/auth/saml/login" } ] }
```

Public, and per tenant: it lists the providers of the extensions turned on for
the tenant the request resolves to and approved for `auth:session`. An extension whose own settings are not
filled in yet is still listed; its route answers 503 until they are.

- **`credentials`**: `POST` `{ "username", "password" }` as JSON to `url`. The
  answer carries the session cookie, and `set-auth-token` for a client that
  sent no cookie (see [Bearer session tokens](#bearer-session-tokens-native-and-server-clients)).
- **`redirect`**: send the browser to `url` (optionally `?redirect=/path`, a
  relative path to land on). It comes back signed in.

The check that authenticates the provider itself is not a tenant setting
(ADR 0058 decision 4): `auth/saml` always checks the assertion audience, whatever
a tenant administrator saves. An identity provider that sends another audience
is matched with the `audience` setting. Only the operator turns the check off,
for every tenant, with `ZVELTIO_ALLOW_SAML_ANY_AUDIENCE=1` — a dated mode,
removed in 3.1.0 (see
[Escape hatches](../platform/configuration.md#escape-hatches)). The stored field
that used to turn it off (`audience_check`) is ignored since auth/saml 3.0.0,
which logs once when it meets one.

### Active Directory

`auth/ldap` is retired (ADR 0064): the engine does not bind to a directory
itself. An organisation on Active Directory signs in through the identity
provider that fronts it — ADFS, Entra ID or Keycloak — over SAML or OIDC.
SAML/OIDC single sign-on is planned as an engine provider (ADR 0064 slice 1);
until it ships, `auth/saml` serves SAML, and OIDC is not available as a
directory sign-in. Directory-to-account provisioning stays with `auth/scim`.

## Directory provisioning from extensions

An identity provider that manages people — Entra ID or Okta over SCIM
(`auth/scim`, at `/ext/auth/scim/v2`) — creates, renames, suspends and removes
accounts through the engine (ADR 0039 decision 9). The engine keeps which
provider created which account, per tenant: a provider reaches only the
accounts it provisioned in its tenant, never an existing account named by its
e-mail (`409`), a member an administrator invited, or another tenant's account.
Suspending ends the membership of that tenant (on a single-tenant instance it
blocks sign-in), and each act leaves an `identity.*` audit entry with the
provider as the actor. Signing in (`signIn`) does not enrol: a person the tenant
does not admit is refused `not_a_member`.

The provider authenticates with an engine API key (ADR 0045): a tenant
administrator issues a key holding `$ext:auth/scim` (read, create, update,
delete) and pastes it into the identity provider as its bearer token. The key
is checked like every key (tenant, expiry, revocation, issuer still allowed in)
and acts as the person who issued it, so a key a plain member issued is
refused (`403 admin_required`), and revoking the key or demoting its issuer
stops provisioning at once.

## Two-Factor Authentication (2FA)

TOTP-based 2FA is enabled by default via the `twoFactor` plugin.

### Enable 2FA for a user

```bash
POST /api/auth/two-factor/enable
# Returns: { totpURI, backupCodes }
```

The `totpURI` can be displayed as a QR code for authenticator apps (Google Authenticator, Authy, 1Password, etc.).

### Verify and activate

```bash
POST /api/auth/two-factor/verify-totp
{
  "code": "123456"
}
```

### Sign in with 2FA

When 2FA is enabled, sign-in returns a `twoFactorRequired` flag:

```bash
POST /api/auth/sign-in/email
→ { "twoFactorRequired": true, "tempToken": "..." }

POST /api/auth/two-factor/verify-totp
{ "code": "123456", "tempToken": "..." }
→ sets session cookie
```

### Disable 2FA

```bash
POST /api/auth/two-factor/disable
{ "password": "current-password" }
```

### TOTP configuration

```typescript
twoFactor({
  issuer: 'Zveltio',   // shown in authenticator app
  totpWindow: 1,        // accept 1 period before/after (30s window each)
})
```

---

## Session Management

Sessions are stored server-side. By default they're in the database; with Valkey configured they're cached in memory for faster lookups.

| Property | Value |
|----------|-------|
| Session duration | 7 days |
| Refresh | Rolling (resets on activity) |
| Cookie name | `better-auth.session_token` |
| Cookie flags | `HttpOnly`, `Secure` (production), `SameSite=Lax` |

### Session cookie with Valkey cache

Sessions are stored in Valkey (fast reads) and synced to the database. `VALKEY_URL` is **required in production** — the engine refuses to start without it (see `CONFIGURATION.md`).

```env
VALKEY_URL=redis://valkey:6379
```

### Bearer session tokens (native and server clients)

A client with no cookie jar presents the same session as `Authorization: Bearer <token>`.
Sign in without a session cookie and the response carries the token in the
`set-auth-token` header; send it back on every request, including `/api/auth/*`
(step-up, two-factor, sign-out). A response that replaces the session (confirming
TOTP) carries the new token the same way.

- The token is the **signed** value from that header; the raw `session.token`
  column is refused, so reading the table is not a sign-in.
- A request that sends the session cookie is never handed the token: page script
  can ride the httpOnly cookie but not carry it off.
- A bad or expired token is anonymous, exactly like a bad cookie.
- `Authorization: Bearer zvk_…` is still an API key.

### Verifying sessions in custom routes

```typescript
// Inside a Hono route handler
const session = await auth.api.getSession({ headers: c.req.raw.headers });
if (!session) return c.json({ error: 'Unauthorized' }, 401);

const user = session.user;
// user: { id, email, name, role, ... }
```

---

## God Mode / Emergency Access

God Mode provides an emergency bypass for locked-out administrators. A "god" user has unrestricted access to all resources regardless of Casbin policies.

### Create a god user

There is exactly one. On a fresh install the engine binary makes it, through
better-auth's sign-up with its password policy, and writes an audit row; it is
refused once a god exists:

```bash
printf '%s' "$PW" | zveltio-engine create-god --email admin@example.com [--name "Admin"]
```

The password is read from stdin, so it never appears in argv (`ps`). The older
`--password '<password>'` argument still works.

Handing the role to another existing account is recovery (`RECOVERY_TOKEN`,
`POST /api/permissions/bootstrap`), which never creates an account. The developer
CLI's `zveltio create-god` is that recovery path over HTTP, see
[cli.md](cli.md#zveltio-create-god).

### God user behavior

- Bypasses all Casbin permission checks
- Can access all collections, settings, and admin routes
- Identified by `role='god'` in the user table
- Should only be used for emergency recovery

> **Security note**: Limit god users to 1-2 break-glass accounts. Audit their usage via the Audit Log.

---

## API Key Authentication

API keys provide programmatic access without sessions. They're managed in Studio → API Keys,
by the instance administrator or by the administrator of a tenant, who manages that tenant's
keys only (ADR 0046) — whatever `member_api_keys` says. A key is bound to the tenant it was
minted in and reaches no more than the person who issued it.

### Create an API key

```bash
POST /api/api-keys            # also mounted at /api/admin/api-keys
Authorization: Bearer <session-token>
{
  "name": "CI/CD Pipeline",
  "scopes": [{ "collection": "products", "actions": ["read", "list"] }],
  "expires_at": "2027-01-01T00:00:00Z",  // optional
  "rate_limit": 1000  // the key's own limit, requests/hour, optional; null = none
}
→ { "key": "zvk_...", "id": "..." }  // key shown only once
```

Creating, changing or revoking a key is a configuration change: the session
needs its step-up window open (a passkey or TOTP confirmation in the last five
minutes), or the request answers 403 `step_up_required`. A key never creates
another key.

### A member's own keys

With the instance setting `member_api_keys` on (`PUT /api/settings/member_api_keys
{"value": true}`; off by default), any signed-in member manages their own keys at
`/api/me/api-keys` — `GET` lists them (never a secret), `POST` creates one, `DELETE
/:id` revokes one. A key is issued in the tenant the request acts in and never
exceeds the member. `POST` asks a fresh step-up token for `api_key.create` (header
`X-Zveltio-Step-Up`; no password fallback), explicit `scopes` (never `$schema`),
an `expires_at` in the future and at most a year out, and `rls_bypass` only from a
member who holds `data:view_all`. A member holds at most ten active keys per
tenant (409 `api_key_limit`). Their keys' requests count against the member's
rate-limit bucket, not one bucket per key. See
[`/api/me/api-keys`](api-reference.md#get-apimeapi-keys).

### Use an API key

```bash
# Option 1: X-API-Key header
GET /api/data/products
X-API-Key: zvk_abc123...

# Option 2: Authorization header
GET /api/data/products
Authorization: Bearer zvk_abc123...
```

### API key limitations

- Never exceeds the person who issued it: each grant of its scopes is also asked of the issuer, as they are now, in the request's tenant. Demote the issuer and their keys lose what they lost; ban them and the keys stop
- Cannot access system tables (only `zvd_*` user collections)
- Subject to the tier limits, god's per-key override (`PUT /api/api-keys/:id/rate-limit`) and the key's own `rate_limit` (requests/hour). The own limit is a separate bucket, so it can only make the key stricter
- Automatically revoked after `expires_at`
- Stored as SHA-256 hash — the raw key is shown only at creation

---

## Auth Endpoints Reference

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/auth/sign-up/email` | Register with email/password |
| `POST` | `/api/auth/sign-in/email` | Login with email/password |
| `POST` | `/api/auth/sign-out` | Invalidate current session |
| `GET` | `/api/auth/get-session` | Get current session |
| `GET` | `/api/auth/sign-in/social` | Initiate OAuth flow |
| `GET` | `/api/auth/callback/:provider` | OAuth callback (handled automatically) |
| `POST` | `/api/auth/two-factor/enable` | Enable 2FA — returns TOTP URI |
| `POST` | `/api/auth/two-factor/verify-totp` | Verify TOTP code |
| `POST` | `/api/auth/two-factor/disable` | Disable 2FA |
| `GET` | `/api/sign-in/providers` | The extensions' sign-in providers for this tenant (engine route, not Better-Auth) |

All endpoints follow the Better-Auth API contract. See [better-auth.com/docs](https://www.better-auth.com/docs) for the full reference.
