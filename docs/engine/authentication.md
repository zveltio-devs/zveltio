# 🔑 Zveltio Authentication

Complete guide for configuring and using authentication in Zveltio.

---

## Table of Contents

- [Overview](#overview)
- [Email & Password](#email--password)
- [OAuth Providers](#oauth-providers)
- [Single sign-on (SAML and OIDC)](#single-sign-on-saml-and-oidc)
- [Password reset, address verification and sign-in links](#password-reset-address-verification-and-sign-in-links)
- [Sign-in with an e-mailed code](#sign-in-with-an-e-mailed-code)
- [Mails about an account](#mails-about-an-account)
- [Sign-in providers from extensions](#sign-in-providers-from-extensions)
- [Two-Factor Authentication (2FA)](#two-factor-authentication-2fa)
- [Sign-in audit](#sign-in-audit)
- [Session Management](#session-management)
- [God Mode / Emergency Access](#god-mode--emergency-access)
- [API Key Authentication](#api-key-authentication)
- [Auth Endpoints Reference](#auth-endpoints-reference)

---

## Overview

Zveltio uses **Better-Auth** (v1.x) for all authentication. It provides:

- Email/password with argon2id hashing
- OAuth 2.0 social login (Google, GitHub, Microsoft)
- TOTP-based two-factor authentication
- Session cookies with Valkey/Redis secondary storage (required in production)
- JWT-less — sessions stored server-side

> **Self-hosted vs Zveltio cloud:** this guide covers your **self-hosted** engine, where all three OAuth providers can be enabled. The Zveltio cloud login on [zveltio.com/login](https://zveltio.com/login) (used for marketplace + dev portal accounts) currently exposes only Google and GitHub — Microsoft will be added when there's enough demand from cloud users.

### Required configuration

```env
BETTER_AUTH_SECRET=<openssl rand -hex 32>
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
  "password": "plum-4821-orchard",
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
  "password": "plum-4821-orchard"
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

### Which passwords are accepted

12 to 128 characters, with no rule on which ones: length counts for more than symbols. The
same rule holds at sign-up, for a reset, for a change and for an invitation. A password
stored before keeps signing in. Refused with 400:

| Code | The password |
|------|--------------|
| `PASSWORD_TOO_SHORT` | is under 12 characters |
| `password_too_common` | is on the list of common passwords that comes with the engine |
| `password_too_personal` | is made of the account's name or address |
| `password_breached` | appears in known data breaches; only with the setting below |

The setting `breached_password_check` (Studio, Settings, Security; or
`PUT /api/settings/breached_password_check` with `{"value": true}`) also asks Have I Been
Pwned. It is off by default, because the engine then calls `api.pwnedpasswords.com`. Only the
first five characters of the password's SHA-1 are sent. When the service does not answer in
two seconds, the password is accepted and the engine's log says so.

Passwords are stored with Argon2id at 19 MiB and two passes (`ARGON_MEMORY_COST_KIB`,
`ARGON_TIME_COST`). One stored with less is stored again when its owner signs in.

### Wrong passwords and codes

Besides the limit for each address on the network, failed tries are counted for each account.
Five are free. After that the account waits 1 second, then 2, 4 and so on, up to a minute
between tries, and a try made too early answers 429 with the code `too_many_attempts` and
`Retry-After`. A success clears the count, and so does an hour without a try. No account is
locked: waiting is enough.

- An address without an account is counted the same way, so the answer does not say whether
  one exists.
- A browser that has signed in to the account before has a count of its own (the
  `browser_…` cookie, 400 days). Somebody guessing from elsewhere does not make it wait.
- The codes of the second factor count for each sign-in, and the current password asked for
  inside a session (changing it, deleting the account, a step-up) for each account.
- With Valkey the count is shared by every instance. Without it, each process keeps its own.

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

## Single sign-on (SAML and OIDC)

SAML 2.0 and OpenID Connect sign-in are engine providers (ADR 0064), off until
the operator sets `ZVELTIO_SSO_ENABLED=1` (read at boot). Each provider belongs
to one tenant: a person signing in through it is admitted to that tenant or
refused, whatever host or header the request carries.

### Managing providers

A tenant administrator (`admin` in the tenant) manages the tenant's providers
under `/api/admin/sso-providers`. Like every `/api/admin` route, a change asks a
step-up and is served on the console host only. While SSO is off the routes
answer 404.

Studio → **Single sign-on** does all of it: it adds a provider (a SAML metadata
file fills in the form), shows what to enter at the identity provider and the
DNS record to publish, checks the record, and gives the link people sign in
with.

```bash
# SAML: issuer is the IdP entity ID; certificates its signing certificate(s), PEM
POST /api/admin/sso-providers
{ "protocol": "saml", "name": "Corporate AD", "domain": "example.com",
  "issuer": "http://adfs.example.com/adfs/services/trust",
  "ssoUrl": "https://adfs.example.com/adfs/ls/",
  "certificates": ["-----BEGIN CERTIFICATE-----\n..."],
  "mapping": { "email": "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress" } }

# OIDC: issuer is the issuer URL; the endpoints are read from its discovery document
POST /api/admin/sso-providers
{ "protocol": "oidc", "name": "Okta", "domain": "example.com",
  "issuer": "https://example.okta.com", "clientId": "...", "clientSecret": "..." }
```

The answer is the provider with what to give the identity provider:
`serviceProvider.entityId`, `serviceProvider.acsUrl` and
`serviceProvider.metadataUrl` for SAML, `serviceProvider.redirectUri` for OIDC.

**Prove the domain.** The answer also carries `domainVerification`: publish
its `token` as a TXT record at its `record` (`_zveltio-sso.<domain>`), then:

```bash
POST /api/admin/sso-providers/<id>/verify-domain
# 200 with domainVerification.verifiedAt set, or 422 domain_not_verified
```

Until the domain is proven the provider links no existing account and creates
none: anybody administering a tenant could otherwise name another
organisation's domain and have an IdP of their own assert its people. Changing
the domain clears the proof and issues a new token. Links already made keep
signing in.
`GET /api/admin/sso-providers` lists the tenant's providers, `GET`, `PATCH` and
`DELETE /api/admin/sso-providers/:id` read, change and remove one. The protocol
and the issuer are a provider's identity and cannot change: a new identity
provider is a new provider. The OIDC client secret is stored encrypted and
never returned (`clientSecretSet`). Deleting a provider removes the links it
made to accounts. Each change is audited (`sso_provider.created`, `.updated`,
`.deleted`).

Optional fields: `nameIdFormat` (SAML), `authorizationUrl`, `tokenUrl`,
`jwksUrl`, `userinfoUrl` and `scopes` (OIDC; given, discovery is skipped), and
`mapping.email` / `mapping.name`, the assertion attribute or claim that carries
the address and the display name (by default `email`, then the NameID, for SAML;
the `email` claim for OIDC).

Every URL must be `https:` and, for what the engine fetches (the OIDC issuer
and endpoints, the ones discovery returns included), reach a public address:
`422 idp_url_refused` otherwise. An identity provider on a private address (a
Keycloak on the LAN) is accepted only when its origin is listed in
`CORS_ORIGINS`, then over `http:` too. The SAML `issuer` is the IdP's entity ID,
an identifier the engine never fetches (AD FS uses an `http:` one).

### Signing in

```bash
POST /api/auth/sign-in/sso
{ "providerId": "<id>", "callbackURL": "/app" }
# → { "url": "https://idp.example.com/...", "redirect": true }
```

The client app does this at `/auth/login?sso=<id>`: the page offers *Continue
with your organization's account* beside the password, and says in words why a
sign-in was refused. Opening the link signs nobody in; the button does.

Send the browser to `url`. The identity provider answers the engine — SAML at
`/api/auth/sso/saml2/sp/acs/<id>`, OIDC at `/api/auth/sso/callback/<id>` — and
the browser lands on `callbackURL` signed in, or with `?error=<code>`:
`not_a_member`, `account_disabled`, `account_exists`, or a protocol error
(`invalid_saml_response`, `saml_error`, `replay_detected`, …). These paths are
the engine's: identity providers are configured with them, and they stay.

Who may sign in is the engine's rule, the one every way of signing in follows:

- **A member of the provider's tenant.** Anyone else is refused
  `not_a_member`, and a refusal leaves no account behind. Only the default
  tenant admits a person with no membership, and creates an account for an
  unknown address only while self-registration is on and the provider's domain
  is proven (`provider_unverified` otherwise).
- **An existing account is linked by its address** only when the provider's
  domain is proven, the address is in that domain, the account's address is
  verified, and the tenant may
  claim it: never god, an instance administrator or another tenant's
  administrator (`account_exists`). After the first sign-in the account is
  linked to the provider's subject, which signs it in from then on.
- **A disabled account** is refused `account_disabled`.

Each sign-in and each refusal leaves `auth.login_success` or `auth.login_failed`
in the provider's tenant, with `provider: "sso:<id>"` and a keyed hash of the
identity provider's subject (`subject_hash`), never the subject or the address.
A session a provider opens counts as a recent sign-in for five minutes: an account
with no password and no passkey or TOTP confirms its first factor, or erases itself
(`DELETE /api/me`), within that window, as after an OAuth sign-in (`confirmed_by:
"sso"`). An extension's sign-in provider (`host.identity.signIn`) counts the same.

What is checked, always: a SAML response must be posted by the browser that
started the sign-in (a cookie names its RelayState; `403 sso_state_mismatch`
otherwise, against login CSRF); it must carry exactly one assertion, and
that assertion must be signed by a listed certificate; it must answer a request
this engine made for this provider in the last five minutes (no IdP-initiated
sign-in), once; its audience, recipient and validity window must match; SHA-1
signatures are refused. OIDC uses PKCE, and the ID token is verified against the
provider's keys.

### Active Directory

Active Directory signs people in through the federation service in front of it,
over SAML or OIDC; the engine has no LDAP client.

- **AD FS:** add a relying party trust with the provider's `metadataUrl`, or by
  hand with `entityId` as the identifier and `acsUrl` as the SAML assertion
  consumer endpoint (POST). Add a claim rule sending the E-Mail-Addresses LDAP
  attribute as E-Mail Address and as Name ID. In the provider: `issuer` is the
  AD FS identifier (`http://<host>/adfs/services/trust`), `ssoUrl`
  `https://<host>/adfs/ls/`, `certificates` the token-signing certificate,
  `mapping.email` the e-mail claim URI.
- **Entra ID:** create an enterprise application with SAML: Identifier
  `entityId`, Reply URL `acsUrl`; download the signing certificate (Base64). In
  the provider: `issuer` the Microsoft Entra Identifier, `ssoUrl` the Login URL.
  Or register an app for OIDC with `redirectUri`, and use
  `https://login.microsoftonline.com/<tenant>/v2.0` as `issuer`.
- **Keycloak** federating AD over LDAP: a SAML client (`entityId`, `acsUrl`,
  signed assertions on) or an OIDC client (`redirectUri`).

## Password reset, address verification and sign-in links

Three requests send a link by mail:

| Request | Body | Who gets the mail |
|---------|------|-------------------|
| `POST /api/auth/request-password-reset` | `{ email, redirectTo }` | An address with an account |
| `POST /api/auth/send-verification-email` | `{ email, callbackURL }` | An address with an account that is not verified yet |
| `POST /api/auth/sign-in/magic-link` | `{ email, callbackURL }` | Any address; the link signs in only one with an account, and never makes one. The account's [second factor](#after-a-sign-in-link-or-an-e-mailed-code) is still asked for |

```bash
POST /api/auth/request-password-reset
Content-Type: application/json

{ "email": "user@example.com", "redirectTo": "/auth/reset-password" }
```

Opening the reset link leads to `redirectTo` with `?token=…`; the page there sends
`POST /api/auth/reset-password` with `{ token, newPassword }`, which ends every session
and API key of the account and confirms its address. Opening a sign-in link signs in and leads to `callbackURL`.
Nothing is sent by itself: a sign-up sends no verification mail.

**They need a mail server**, in the environment or in Settings
([configuration](../platform/configuration.md#mail-server)). Each request looks at the one
in force, so setting or removing it needs no restart. Without one all three answer 503
`email_not_configured`, before the address is looked up. A link already sent still works.

**The answer does not say whether the address has an account.** Resets and verifications
answer `200` at once and send in the background: a mail that could not be delivered is
only in the engine's log (`[auth] mail "…" not sent`). A sign-in link goes to any address,
so its request waits for the mail server and answers 500 when that fails.

The links start with `BETTER_AUTH_URL`, the engine's own address. `site_url` is the App's,
used by invitations.

### An address somebody else registered first

With self-registration on, anybody can make an account with another person's address. Until the
address is confirmed (`"user"."emailVerified"`), nothing on the account is known to belong to the
owner of the mailbox, so what proves the mailbox does not keep it:

| What happens on an account not confirmed yet | Password, linked providers, sessions, API keys, push devices | Second factors | Address |
|---|---|---|---|
| The verification link, opened where the account is signed in | stay | stay | confirmed |
| The verification link, opened anywhere else | stay | stay | **not** confirmed |
| A password reset by mail | go; the new password is the only way in | **go** | confirmed |
| A sign-in link, an e-mailed code, or an extension's sign-in provider | go | stay, and are [asked for](#after-a-sign-in-link-or-an-e-mailed-code) | confirmed; with a factor, once it is proved |
| A social sign-in, SAML or OpenID Connect | refused, `error=account_not_linked` (`account not linked` from single sign-on) | | |

On a confirmed account a reset deletes no factor: it is still asked for. It ends the sessions, the API keys
and the push notifications.

**Push notifications stop on every device** of the account, browsers and phones, when its password is reset
by mail, when its factors are reset (by an administrator, or by recovery with `clear_factors`), when it is
banned or deactivated, and when the person signs out everywhere (`POST /api/auth/revoke-sessions`): a lost or
stolen device would go on showing them. After signing in, the person turns them on again on each device.
"Sign out everywhere else" (`POST /api/auth/revoke-other-sessions`) leaves them on: a device is not tied to a
session, so the browser in use would stop too. To stop one device, delete it
([push tokens](api-reference.md#push-notifications), [browsers](api-reference.md#web-push-browser-notifications)).

**Accounts from before 3.0.0-beta.157.** Accepting an invitation did not confirm the address then, so the
update confirms the accounts invitations made, unless their address was changed since, and the instance
owner's. Those that people registered themselves, that were imported without `email_verified`, or that
single sign-on made, stay as they were.

**The verification link counts only where its account is signed in**: the session cookie, or the
bearer token of a native client, of that account. A session that still owes a factor does not count.
Anywhere else it answers 403 `sign_in_to_verify`. A browser gets a page instead of the JSON, with or
without a `callbackURL`, in its own language: sign in and open the link again, or, for somebody who
did not make the account, reset its password.

**Whoever finds a stranger's account on their address** asks for a password reset. That leaves them the
only one in it. The audit log says what was removed: `user.recovered_by_mail`, with the
number of `passkeys`, `totp`, `api_keys`, `external_accounts` and `push_devices`. What the stranger wrote, and any membership somebody gave
them, stays; look at both.

**Accounts an administrator imported** are not confirmed unless the import says `email_verified: true`.
Their first sign-in through an extension's provider (LDAP, for example) works and confirms them, and ends the imported
password. Through SAML, OpenID Connect or a social provider they are refused until the address is
confirmed; import them with `email_verified: true` when the old system had confirmed it.

### The first factor waits for a confirmed address

Where a [mail server](../platform/configuration.md#mail-server) is set, an account whose address is not
confirmed cannot add its **first** passkey or authenticator app: `403 address_not_confirmed`. Otherwise
a stranger could put their own factor on another person's address. It holds for
`passkey/generate-register-options`, `passkey/verify-registration`, `two-factor/enable`,
`two-factor/verify-totp` and `step-up/check-password`.

1. Read `emailVerified` from `get-session` or `GET /api/me`. `POST /api/auth/step-up/options` says the
   same thing: `errors.first_factor` is `confirm_address`.
2. `POST /api/auth/send-verification-email` with `{ email, callbackURL }`. `email` is the signed-in
   account's own: any other is refused with 400, the same for all.
3. The person opens the link in the browser they are signed in with, then adds the factor.

Without a mail server nothing changes: the factor is added at once. An account that has a factor is not
concerned, and neither is the instance owner (`god`).

What confirms an address without that mail:

| How | Confirms |
|---|---|
| An invitation accepted through the link **in the mail**, by a new account or by one signed in | yes. With a factor on the account, only in a session that proved it |
| An invitation accepted through `invite_url`, the link the administrator was shown | no: whoever hands it over has not proved the mailbox |
| An account made by single sign-on | when the address is in the provider's proven domain, or in one under it; elsewhere no |
| An import | with `email_verified: true` |
| An account provisioned by an extension (SCIM) | yes |
| `zveltio create-god`, and recovery with `RECOVERY_TOKEN` | yes |
| An administrator, in Studio or with [`POST /api/users/:id/confirm-address`](api-reference.md#post-apiusersidconfirm-address) | yes |

An account an administrator imported unconfirmed signs in with its password and confirms its address by mail
before it adds a factor.

---

## Sign-in with an e-mailed code

Off by default. The setting `email_code_sign_in` (Studio, Settings, Security; or
`PUT /api/settings/email_code_sign_in` with `{"value": true}`) lets a person sign in to the App
with a six-digit code sent to their address, in place of the password. It needs a
[mail server](../platform/configuration.md#mail-server). `GET /api/settings/public` answers
`email_code_sign_in: true` when both are there, and the App then offers it on its sign-in page.
Studio's sign-in page does not.

```bash
POST /api/auth/email-otp/send-verification-otp
{ "email": "user@example.com", "type": "sign-in" }

POST /api/auth/sign-in/email-otp
{ "email": "user@example.com", "otp": "123456" }
→ sets session cookie
```

- A code is valid for five minutes, once, and for three tries. It is stored as a hash.
- An address may ask for five codes an hour; more answer 429 `too_many_attempts` with
  `Retry-After`.
- The first request answers the same for an address without an account. No account is created.
- An account with a second factor is [still asked for it](#after-a-sign-in-link-or-an-e-mailed-code).
- While the setting is off, both answer 403 `email_code_disabled`. Better Auth's other uses of
  such a code (password reset, change of address) are not served.

---

## Mails about an account

The engine writes these itself: password reset, address verification, sign-in link, sign-in
code, invitation, sign-in methods changed, account blocked and unblocked, sign-in from a new
browser.

**The language** is the account's own (`"user".language`), else the instance's `language`
setting, else English. The account gets it from the App at sign-up, from the language selector
of Studio, or from `POST /api/auth/update-user` with `{ "language": "ro" }`. An invitation is
written in the language chosen when inviting. There are nine: `de`, `en`, `es`, `fr`, `hu`,
`it`, `nl`, `pl`, `ro`. Any other value is refused.

**The texts** can be changed in Studio, under Settings, SMTP, for each mail and language. They
are plain text with placeholders such as `{link}`; the engine escapes the values and draws the
HTML. `GET /api/settings/account-mails` lists each mail with its original texts and the
placeholders it takes and needs. The replacements are the `account_mail_texts` setting:

```bash
PUT /api/settings/account_mail_texts
{ "value": { "invitation": { "en": { "subject": "Join {site}", "body": "Open {link}" } } } }
```

A text without a placeholder it needs, or with an unknown one, is refused with 400. `null`
puts every original text back.

**A sign-in from a new browser** is mailed to the account's owner, with the browser, the
network address and the time. A browser is known by a signed cookie (`browser_…`, 400 days)
that it gets at its first sign-in. No mail is sent for the first browser of an account, for a
program that signs in again from the same address without keeping cookies, or for single
sign-on and extensions' providers, which watch their own sign-ins.

---

## Sign-in providers from extensions

An extension can offer a way to sign in — an identity provider of its own
(ADR 0039; SAML and OIDC are the engine's, see [Single sign-on](#single-sign-on-saml-and-oidc)). The extension proves who the person is; the
engine finds or creates the account, refuses a disabled one, opens the session
and audits it (`auth.login_success`, `auth.login_failed`, with the provider in
the metadata).

A front end draws its sign-in page from the list, with no knowledge of the
extensions:

```bash
GET /api/sign-in/providers
# { "providers": [
#   { "id": "acme-sso", "label": "Acme single sign-on", "kind": "redirect",
#     "extension": "acme/sso", "url": "/ext/acme/sso/login" } ] }
```

Public, and per tenant: it lists the providers of the extensions turned on for
the tenant the request resolves to and approved for `auth:session`. An extension whose own settings are not
filled in yet is still listed; its route answers 503 until they are.

- **`credentials`**: `POST` `{ "username", "password" }` as JSON to `url`. The
  answer carries the session cookie, and `set-auth-token` for a client that
  sent no cookie (see [Bearer session tokens](#bearer-session-tokens-native-and-server-clients)).
- **`redirect`**: send the browser to `url` (optionally `?redirect=/path`, a
  relative path to land on). It comes back signed in.

### Active Directory

`auth/ldap` and `auth/saml` are retired (ADR 0064): the engine does not bind to a directory
itself. An organisation on Active Directory signs in through the identity
provider that fronts it — ADFS, Entra ID or Keycloak — over SAML or OIDC.
SAML and OIDC single sign-on are engine providers (see
[Single sign-on](#single-sign-on-saml-and-oidc)). Directory-to-account provisioning stays with `auth/scim`.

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

When 2FA is enabled, the password alone opens no session. Sign-in answers with a
`twoFactorRedirect` flag and a cookie that lasts ten minutes; send the code with it:

```bash
POST /api/auth/sign-in/email
→ { "twoFactorRedirect": true, ... }

POST /api/auth/two-factor/verify-totp      # or verify-backup-code
{ "code": "123456" }
→ sets session cookie
```

### Disable 2FA

```bash
POST /api/auth/two-factor/disable
{ "password": "current-password" }
```

### After a sign-in link or an e-mailed code

An account that has a second factor is asked for it after a sign-in link or an e-mailed code too,
whatever the instance demands: whoever can read its mail is not in yet. Such a sign-in opens
a session that answers 403 `second_factor_required` until its owner confirms, exactly as under the setting
below. An account without a factor signs in by the mail alone. If the factor is not yours, somebody else
[registered your address first](#an-address-somebody-else-registered-first): reset the password.

A password set by a reset link counts the same way: on an account that had a second factor and a confirmed address, each sign-in with that
password is asked for the factor, until its owner changes the password from inside the account.

### Make a second factor mandatory

The setting `two_factor_enabled` (Studio, Settings; or `PUT /api/settings/two_factor_enabled`
with `{"value": true}`) makes every signed-in session prove two factors. It is off by
default, takes effect at once, open sessions included, and reaches the other instances
within 30 seconds. The administrator who turns it on must have proven a second factor on
their own session (403 `second_factor_required` or `second_factor_enrollment_required`).

The session carries the proof, not the account. The proof is recorded whether the setting is on or
off, so those who already sign in with two factors notice nothing:

| How the session was opened | Two factors |
|---|---|
| Password, then an authenticator or backup code; or password on a device they chose to trust | yes |
| Passkey that checked its user (PIN, fingerprint, face) | yes |
| Single sign-on (SAML, OpenID Connect), or an extension's sign-in provider | yes, the provider answers for it |
| The CLI, approved in the browser | yes, approving takes a [step-up](api-reference.md) |
| Password alone, sign-in link, e-mailed code, social sign-in, sign-up | no |

A step-up, a backup code and adding a first factor confirm the session that does them. When
an account's last factor is removed, by its owner or an administrator, its sessions lose the
proof.

While the setting is on, `/api/*`, `/ext/*` and private files under `/files` answer a session
without the proof with 403, and its live connections are closed:

- `second_factor_enrollment_required`: the account has no factor. Add an authenticator app
  (`/api/auth/two-factor/enable`, then `verify-totp`) or a passkey, with the password. A
  passkey must check its user (PIN, fingerprint or face): one that only feels a touch is
  refused with 403 `step_up_user_verification_required`. With `errors.first_factor`
  `confirm_address`, [the address comes first](#the-first-factor-waits-for-a-confirmed-address).
- `second_factor_required`: confirm the one it has, with `/api/auth/step-up/options` and
  `verify` (any action) or `/api/auth/two-factor/verify-backup-code`.

Such a session can also read itself (`get-session`), sign out, sign in again, ask for the mail that
confirms its address and open its link, and read `GET /api/settings/public`. Studio and the App take the person to the page for it. An account
without a password that has no factor adds its first one within five minutes of signing in.
[API keys](#api-key-authentication) are not asked: a key is its own credential.

If the mail does not arrive, an administrator confirms the person's address by hand
([the mail server is down](../platform/troubleshooting.md#the-mail-server-is-down-and-a-second-factor-is-mandatory)).
The first administrator never waits for a mail.

Someone who lost their only factor needs an administrator's reset, and enrolls again. For the
last administrator, see
[troubleshooting](../platform/troubleshooting.md#nobody-can-give-the-second-factor).

### TOTP configuration

```typescript
twoFactor({
  issuer: 'Zveltio',   // shown in authenticator app
  totpWindow: 1,        // accept 1 period before/after (30s window each)
})
```

---

## Sign-in audit

Every sign-in and every failed attempt leaves one row in the audit log:
`auth.login_success` or `auth.login_failed`, in the tenant the request ran in
(the provider's tenant for single sign-on), with the client's address and user
agent. `metadata.provider` names the method:

| Method | `provider` |
|--------|------------|
| Email and password | `password` |
| A sign-up's automatic sign-in | `password`, with `sign_up: true` |
| The CLI, approved in the Console (instance-level) | `cli` |
| Passkey | `passkey` |
| Second factor after the password | `two_factor:totp`, `two_factor:backup_code`, `two_factor:otp` |
| Magic link | `magic_link` |
| E-mailed code | `email_code` |
| OAuth (Google, GitHub, ...) | `oauth:<provider>` |
| Single sign-on | `sso:<id>` |
| An extension's provider | the provider's id, with `actor: "ext:<name>"` |

A failed attempt carries `reason`, the refusal's code (`INVALID_EMAIL_OR_PASSWORD`,
`account_disabled`, `INVALID_TOKEN`, ...), and the account's id when the attempt
names an existing one. A typed address is stored only as a keyed hash
(`identifier_hash`), whether or not an account has it, never in the clear. A
password accepted for an account with two-factor authentication is not a
sign-in yet: the row is written when the second factor passes or fails.
Verifying a factor while a session is signed in is that session's
enrollment, whatever challenge cookie the browser still holds, and writes no
sign-in row. Linking a provider to the signed-in account (`/link-social`) is
not a sign-in either, and a refused sign-up is not a failed one. A step-up
(`/api/auth/step-up/*`) re-proves a factor inside a session and has its own
trail; it is not a sign-in. An audit write that fails is logged and does not
refuse the sign-in.

A sign-out (`/api/auth/sign-out`) writes `auth.logout` with the account's id
and the ended session's id in `resource_id`; one that carries no live session
writes nothing. Changing, setting or resetting a password writes no sign-in row.

---

## Session Management

Sessions are stored server-side. By default they're in the database; with Valkey configured they are kept in Valkey instead.

| Property | Value |
|----------|-------|
| Session duration | 7 days without use; the `session_expiry_hours` setting, 1 to 168 |
| Refresh | Rolling: use renews it once a seventh of the duration has passed (a day, at 7 days) |
| Cookie name | `better-auth.session_token` |
| Cookie flags | `HttpOnly`, `Secure` (production), `SameSite=Lax` |

### Session length

An instance administrator sets `session_expiry_hours` in Studio, under Settings, or with
`PUT /api/settings/session_expiry_hours` and `{"value": 12}`: whole hours from 1 to 168,
168 (7 days) where nobody set it. Anything else answers 400. It holds for every way to
sign in (password, passkey, magic link, OAuth, single sign-on, the CLI), for bearer
sessions, and within 30 seconds on every instance.

- A session ends when it has gone that long without use. Use renews it, and the answer to
  that request carries the session cookie again with its new `Max-Age`.
- **It applies to sessions already open.** Shortened, a session last renewed longer ago
  than the new length ends at once, and its open sockets and streams close at their next
  check. Lengthened, a session gets the new length when it is next renewed.
- A sign-in with `rememberMe: false` ends after 24 hours, or after the setting where that is
  shorter, and use does not renew it.
- An open WebSocket or stream is not use: with a short setting, a page that only listens is
  signed out.

### Sessions with Valkey

Sessions are stored in Valkey, not in the database: losing Valkey's data signs everyone out. `VALKEY_URL` is **required in production** — the engine refuses to start without it (see `CONFIGURATION.md`).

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
| `POST` | `/api/auth/sign-in/sso` | Start a SAML or OIDC sign-in (`{ providerId, callbackURL }`), with `ZVELTIO_SSO_ENABLED=1` |
| `POST` | `/api/auth/sso/saml2/sp/acs/:id` | SAML assertion consumer service of provider `:id` |
| `GET` | `/api/auth/sso/saml2/sp/metadata?providerId=:id` | SAML service-provider metadata of provider `:id` |
| `GET` | `/api/auth/sso/callback/:id` | OIDC redirect URI of provider `:id` |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api/admin/sso-providers[/:id]` | A tenant's SSO providers (engine route, tenant administrator) |
| `POST` | `/api/auth/request-password-reset` | Mail a password-reset link |
| `POST` | `/api/auth/reset-password` | Set a new password with the link's token |
| `POST` | `/api/auth/send-verification-email` | Mail an address-verification link |
| `POST` | `/api/auth/sign-in/magic-link` | Mail a sign-in link |
| `POST` | `/api/auth/email-otp/send-verification-otp` | Mail a sign-in code, with `email_code_sign_in` on |
| `POST` | `/api/auth/sign-in/email-otp` | Sign in with that code |
| `POST` | `/api/auth/two-factor/enable` | Enable 2FA — returns TOTP URI |
| `POST` | `/api/auth/two-factor/verify-totp` | Verify TOTP code |
| `POST` | `/api/auth/two-factor/disable` | Disable 2FA |
| `GET` | `/api/sign-in/providers` | The extensions' sign-in providers for this tenant (engine route, not Better-Auth) |

The SSO paths are the engine's whatever library answers them; better-auth's own SSO provider-management endpoints (`/api/auth/sso/register` and the rest) are not served. Otherwise, endpoints follow the Better-Auth API contract. See [better-auth.com/docs](https://www.better-auth.com/docs) for the full reference.
