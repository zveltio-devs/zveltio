# Guide: organization administrator

You administer one organization (Studio also calls it a unit or a tenant). Others may
live on the same installation, and none sees another's records.

You do daily work in the **App** (`/app`) like everybody else, and set things up in
**Studio** (`/admin`). Studio shows you only what you may change. A screen that
belongs to the installation says so if you reach it by a link.

## Who does what

| You, for your organization | Whoever administers the installation |
|---|---|
| Time zone, colours and look, request limits | Name of the site, e-mail server, sign-in rules |
| API keys, flows, webhooks | Extensions, backups, audit log |
| Validation rules, edge functions | Which role sees which collection, row and column |
| Your members, their roles and invitations | Accounts and what each role may do |
| Files and folders | Collections and their fields |
| The source of each virtual collection that asks for yours | |

To change what a role may do, write to them.

## Your colleagues

**Members** lists the people of your organization.

- **Invite a colleague**: their e-mail address and a role. They get a link, valid for
  48 hours, and join when they accept. Someone who already has an account signs in and
  accepts; the others choose a password. Studio does not tell you which it is.
- **Invitations waiting for an answer** are listed below. **Withdraw** stops the link.
  A new invitation to the same address replaces the one before.
- Pick another **role** next to a name to change it. Only an owner gives or changes the
  owner's role.
- **Remove** ends a person's access at once. Their account stays, with the other
  organizations they belong to. The last administrator cannot be removed.

An invitation stops working when the person who sent it is no longer an administrator.
If Studio says that no mail server is set, whoever administers the installation has to
set one, or invite the person themselves.

**Organizations below this one** is there when whoever administers the installation lets
you have some. **New organization** takes a name, a slug and the e-mail address of its
first administrator, who gets a link like any colleague. You do not see its records. While
nobody has joined, **Invite again** sends a new link, also to another address.

## The first day

1. Sign in at `/admin`. If you belong to several organizations, choose yours at the
   top of the screen. "You do not administer this organization" means that you are in
   another one.
2. **Settings**, **General**: your **time zone**. It decides what "today" means for
   due dates and reports.
3. **Settings**, **Branding**: the colours of your organization's pages. The preview
   warns about text that is hard to read.
4. **Account**: add a **passkey** or an **authenticator app**. Studio asks for it
   before it saves a change in the configuration.

## Every day

- **Dashboard**: how many members you have, what happened today, your collections.
- **Collections**: open one to search, filter, add, change and delete records, and to
  save a view of it. A record's history shows who changed what, and takes you back to
  an earlier version.
- **Storage**: the files. **Show it only to its owner** or **Show it to everyone in
  the organization** decides who sees one. The top of the screen says how much of
  your space is used.
- **Saved queries**: a question you ask often. **Shared** gives it to your colleagues.

## Work that does itself

- **Flows**: when a record is created, changed or deleted, or at set hours, do
  something: send an e-mail, notify, write another record. A flow runs as a role, and
  can do only what that role may. **Failed runs** can be run again.
- **Validation rules**: what a field must hold. They are checked on every write, from
  a screen, a file or a program.
- **Webhooks**: tell another program when a record changes. **Deliveries** shows what
  was sent and what the other side answered.

## Give access to a program

**API Keys**, **Create key**: a name, an expiry date, and only the collections and
actions the program needs. Copy the key at once, because it is not shown again. When
a program is retired, **Revoke** its key.

## When somebody leaves

1. Ask whoever administers the installation to remove the person from your
   organization, or to block the account.
2. Look in **API Keys** for keys made for that person's programs, and revoke them.
3. Look in **Flows** for those that notify that person.
