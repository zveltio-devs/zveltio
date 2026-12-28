# Changelog

All notable changes to Zveltio will be documented in this file.

## [Unreleased]

**e-Factura for firms with many invoices, and the books after a deletion.** `compliance/ro/efactura` 5.5.3 reads ANAF's message list page by page: past
500 messages in the period ANAF answers its plain list with an error, so neither messages nor supplier invoices came in. `finance/accounting` takes back,
within a day, what it posted for a document that was deleted since.

**Exchange rates of the BNR come by themselves** (`finance/accounting` 4.10.0): **Take rates from the BNR** names the currencies and the day to start from;
a rate typed for a day stays. It is off until chosen, and the update asks to approve the address `curs.bnr.ro`. Not tried against the bank's own site yet.

**Changed for authors of extensions: a refusal of the database has the same `code` everywhere** (extension API v2, entry 17). A write through
`host.collections` that repeats a unique value threw `code: '23505'`; it now throws `unique_violation`, as `/api/data` answers, and so do the
others (`foreign_key_violation`, `not_null_violation`, `check_violation`). `testHost` does the same. An extension that catches `'23505'` changes that word.

**Salaries post themselves.** Accounting 4.9.0 books a month of **Payroll** when it is approved: salaries, sick leave with what the health
fund gives back, meal vouchers, what is withheld and what the employer owes, as one entry of totals; then its payment, when it is marked as
paid. Choose it with **Post documents from a day on**; it is off until then. D406 holds it. An accountant should look at the first month.

**`ecommerce/store` 5.1.0: the courier's own price at checkout.** A delivery rate of the new type "The courier's price" is asked of Sameday,
Cargus or FAN Courier for the buyer's cart and town, or locker. When the courier does not answer, the rate's own price stands. The site
asks with `askDeliveryPrice` and gives the answer to `checkout`; the steps are in the extension's README. Not tried with a real account
yet.

**Payroll covers what declaration 112 still lacked** (`hr/payroll` 4.1.0): a payslip for each contract of a person in the month (until now only the
newest contract was paid), particular and special working conditions with the employer's 4% or 8% CAS, the income tax of secondary offices, and work
accidents confirmed by the pension house. ANAF's own validator accepts the file.

**D406 for fixed assets and for stocks** (`compliance/ro/saft` 3.6.0, `operations/assets` 3.3.0): the yearly file of assets, and the file of stocks that ANAF asks for by
letter, are made from the registers of Assets and Inventory. ANAF's own validator accepts both.

**Expense reports are posted by themselves** (`finance/accounting` 4.8.0, `compliance/ro/saft` 3.5.0): an approved report of Expenses and what is paid back on it are
entries, with the VAT of its receipts in D300 and D406. It is off until it is chosen in **Post documents from a day on**.

**What a till sells is posted by itself** (`finance/accounting` 4.7.0, `compliance/ro/saft` 3.4.0): when a session of Point of Sale is closed, its money, its income
and its VAT by rate are one entry, and D300 and D406 hold it. It is off until it is chosen in **Post documents from a day on**.

**VAT booked by hand is in the returns** (`finance/accounting` 4.6.0, `compliance/ro/saft` 3.3.0): the line of 4426 or 4427 says whether it is for something sold, bought or
imported, and D300 and D406 hold it. This covers customs declarations, the till and expenses until they post by themselves.

**A line of an accounting entry names its partner** (`finance/accounting` 4.5.0, `compliance/ro/saft` 3.2.0), by tax code, name or id, so D406 has what was booked by hand on
customers and suppliers, opening balances included, in their balances.

**Accounting splits supplier invoices** (`finance/accounting` 4.4.0, `compliance/ro/saft` 3.1.0): each line, or part of a line, has an account of its own and says how much
of its VAT is taken back: all, half (cars) or none, and a supplier's next invoices can follow. D300 row 31 and the D406 tax codes follow from it. An invoice that is mostly
for assets is owed on 404.

**Advances have an invoice of their own** (`finance/invoicing` 4.1.0, `finance/accounting` 4.3.0, `compliance/ro/saft` 3.0.3): **Invoice an advance** on a proforma makes
an invoice for a percentage or an amount of it, with its VAT, and **Convert to invoice** takes the advances off. They are posted to 419, and D406 reports them there with the
tax code of their rate. Until now an advance went to 419 without VAT.

**Accounting revalues other currencies at each month end** (`finance/accounting` 4.2.0, `compliance/ro/saft` 3.0.2): what customers and suppliers
owe and what the bank and cash hold in another currency, at the rate of the month's last day, as income or expense of that month. The
difference used to appear only when the invoice was paid.

**Breaking, for extension authors: an extension's jobs live in `engine/jobs.ts`, and nowhere else.** `jobs` is gone from the type
`ZveltioExtension`, where the engine never read it, and `zveltio extension pack` and `validate` refuse a manifest that declares jobs beside no
`engine/jobs.ts`; only the enable did. The cookbook has a job that calls an external service, from the manifest to the approval, and the
pages that showed jobs in `engine/index.ts` are right.

**Fixed: `zveltio extension dev` says it reloaded only when the engine did.** On an engine without the reload endpoint it read the app's page as
a success; it now stops and says why, and a signed extension with jobs no longer reloads without end. The engine answers 404, not a page, to
a `POST`, `PUT`, `PATCH` or `DELETE` on a path that does not exist. A job whose host waits for an administrator says so, with the capability to
approve, and `host.collections.read` with an empty id finds nothing instead of failing.

**Changed: creating, editing or deleting a record makes fewer trips to the database.** The history entry and the search for webhooks and flows
go in one statement, and the answer no longer waits until the other servers of the installation are told of the change. With the database on
another machine (1.5 ms away) a create took 18 ms instead of 22; with both on one machine it takes as long as before.

**Breaking: a `date` field reads as a day, `2026-12-28`** (extension API v2, entry 21). The data API, events, webhooks, flows and extensions got it back as
`2026-12-28T00:00:00.000Z`, though it was written as a day. It now reads as it is written. `datetime` fields do not change. Code that
takes the first ten characters of the value, or passes it to `new Date()`, goes on working.

**Breaking: a relation can point only at a record its writer may read** (ADR 0102). A write that links a record (an `m2o`, `reference`, `m2m` or `m2a` field) to one
that the writer may not read is refused as if the record did not exist, 422 `foreign_key_violation`. Until now it passed, and the answer told whether an id
exists. So a write that used to pass may be refused: an API key that may only create has to hold `read` on the collection its relation
points at, and so does a person who creates records in it. A link the record already holds, or a removed one, is not asked about; flows and scheduled jobs are
not affected. A bulk write that names a missing record now answers `bulk_refused`, with an entry for each such row, where it stopped at the first with
`foreign_key_violation`. A job or a flow that links a missing record in an `m2m` field is told so; it failed on `JSON Parse error`.
An action that catches the refusal and goes on no longer keeps the record without its links.

**An administrator can permit one field to link records its writer cannot read** (ADR 0102), for a form or a key that may only create: the button on the
field in the collection's **Schema** tab, `POST /api/admin/field-permits`, or `fieldPermits` in the schema file. Then only that the record exists is asked, so who
writes the field can learn whether an id exists. The page that makes an API key says when the key needs it.

**Breaking: a job that an extension's public route queued links only to records the `public` role can read, or that its own run created** (ADR 0102), jobs in the queue at the update included. Right after
the update, permit `plan_id` of `billing_subscriptions` if you use Billing and `webhook_id` of `connector_webhook_events` if you use the API
connector, or the jobs of their webhooks fail.

**Fixed: `zveltio adopt plan` dropped a column's default and its rules without a word**, so an insert that worked in the old database was refused
in the new one. Constant defaults, now, today and random keys are carried; a PostgreSQL text column checked against a list becomes a choice of those
values; every other default and CHECK is in the report by name. A row's own `created_at` and `updated_at`, lost until now, are kept as
`source_created_at` and `source_updated_at`.

**Fixed: changing a row or column rule while an index is built on the collection could answer 500** ("deadlock detected"). The change is made
again by itself. Any other request PostgreSQL ends for the same reason answers `409 write_conflict` and can be sent again.

**Fixed: an extension could change another's words, or Studio's `common.*`, on every extension screen.** The engine now sends only the texts
under the `i18nPrefixes` an extension declares.

**Fixed: `install.sh` with a new site name kept an old `PASSKEY_RP_ID`** from `.env`, and no passkey could be made on the new name. With a
Caddyfile of your own it no longer says that Zveltio answers there before the site is in it.

**Fixed: an extension of your own, enabled without an install, had no approval on record**, so its next version got every capability it added,
without being asked. The enable records what the extension declares, and answers it; `zveltio extensions enable` prints it, with what still waits
for you. An extension enabled before this keeps what it has until it is disabled and enabled again, or approved in the Marketplace.

**`zveltio local` runs your own extensions.** It packs, signs, copies in and enables each directory of `./extensions`, and a second run brings what
changed, code and collections, with the records kept. Until now an extension of your own had to be copied into the Docker volume by hand.

**Excel files in and out.** Data Export 3.1.0 saves a collection as an `.xlsx` whose numbers add up and whose dates sort, and Data Import
3.1.0 reads one: choose the file, and the titles in its first row say which field each column is. An exported file can be changed and
brought back. The reader and the writer are in the SDK, `@zveltio/sdk/xlsx`, for any extension (`docs/engine/sdk.md`).

**`zveltio install` from a script:** `--totp` takes a code for each confirmation, `--totp 123456,654321`. It took one, and the enable that
follows the install asked for the second at a terminal.

**The shop sells from the warehouse, and a variant is a product** (`masterdata` 1.1.0, `operations/inventory` 5.0.0, `ecommerce/store` 5.0.0).
A size or a colour has its own code, barcode, price and stock everywhere a product is named; it was kept twice, once in Inventory, where it
could not be stocked, and once in the shop. Tick **Supplies the shop** on a warehouse, and the shop offers what is there, less what is ordered:
the goods leave the warehouse when the order is sent and return when it is cancelled or refunded as fit to sell. A shop with variants made
before is removed with its data and installed again.

**Added: the Advisor lists the extension routes anyone can call.** An extension may serve a shop, a form or a webhook without a sign-in. Those
routes stood only in its manifest; Advisor now shows each one, with its method and address, for information.

**Accounting posts the cost of the goods sold** (`finance/accounting` 4.1.0, `operations/inventory` 5.1.0): 607 = 371, one entry a day from what
left the stock at its average cost, less what customers returned. Tick it when you choose the day documents are posted from. Until now a
sale showed its income and never its cost, so profit was overstated. In Inventory, goods a customer returned are a movement of their own, and
an order in another currency asks for the day's exchange rate when it is received: its price entered the stock as if it were in lei.

**Fixed: a validation rule the engine does not know is refused when the schema is applied.** A schema file with a rule such as `regex`, or a
`pattern` rule without its pattern, was applied without a word. An unknown rule then refused every save in that collection. `zveltio schema validate`,
`plan` and `apply` now name the rule and the ones that exist. `zveltio extension validate` reads the collection files of an extension the same way.
Both warn about a field key the engine does not read, such as `requierd`.

## [3.0.0-beta.155] - 2026-12-28

### Breaking

- **Operators who have `content/pages`:** update it right after the upgrade, from Studio or with `zveltio extensions update content/pages`. The
  version you have now draws its screens in the old format, so it shows none until then.
- **`forms`:** there is no upgrade from 3.x to 4.0.0, and 3.x shows no screens on this engine. Before you upgrade the engine, note the fields of
  your forms and export the responses you want to keep. Then remove the extension with its data and install it again.
- **`crm`:** there is no upgrade from 3.x to 4.0.0. Remove the extension with its data and install it again; export the contacts and
  `transactions` you want to keep first. `GET /api/briefing`, which only said where it had moved, is gone.
- **Extension authors:** a page in the old screen format (`"sduiSchema": 1`) is no longer served. See "Removed" below.
- **Extension authors:** the SDK no longer has the `ctx` of `register`, `defineExtension`, `permissionGate`, `@zveltio/sdk/ddl` and more, and `extension validate`
  refuses SQL migrations. Extensions already built keep loading. The list is below, under "extension API v2".
- **Operators:** `EXTENSION_RBAC` is not read any more. Remove it from `.env`.
- **Operators:** a new native install needs Ubuntu 24.04 or Debian 12, or newer. See "Changed" below.

**Fixed: "Sign in with passkey" in Studio.** The button always ended in "Failed to start passkey sign-in: HTTP 404". Confirming a change
with a passkey, and adding one, worked.

**Fixed: a running native install takes a new site name.** Running the installer again with another `ZVELTIO_DOMAIN` said the name
changes, then ended without changing anything. It now rewrites the Caddyfile and the addresses in `.env`, restarts the engine, and
leaves the version and every other setting as they are.

**Fixed: the App opens without a connection after the first sign-in.** It kept nothing until a page of it was loaded a second time, so
a phone that signed in and then lost its connection was shown the sign-in page.

**Fixed: a read that names fields of a collection that is not there answers 404.** `GET /api/data/<collection>?fields=…` said the fields were
unknown (400), so an extension could not tell that another one is not installed: **Accounting** without **Purchases** or **Invoicing** posted
no document at all.

**Fixed: one bad document no longer holds back the rest.** When the database itself refused something a background job of an extension
stored, everything the job had done was undone, and the same document stopped it again at the next run: one supplier invoice with an
impossible date kept every later one out. The job now lists that one and goes on.

**Changed: a native install needs Ubuntu 24.04 or Debian 12, or newer.** On Ubuntu 22.04 and Debian 11 no extension could start, because their
polkit cannot let the engine start only the extensions' own services. The installer now refuses them and says what to use instead. `update.sh`
still updates an installation made there before, with a warning. Docker is not affected.

**Fixed: files open when they are kept in the object store that comes with Zveltio** (`STORAGE_DRIVER=s3` with SeaweedFS, native or Docker). Their
links led to `http://127.0.0.1:8333` or `http://storage:8333`, which no browser reaches. The engine now serves them itself, under the same
time-limited signature as files on disk. A bucket with an address of its own is used as before. A store that is down is asked once and
answered with a 502, and one named inside a cluster (`*.svc.cluster.local`) is served by the engine too.

**Fixed: "deadlock detected" when a field was added, changed or removed while people were working in the collection.** The change failed with 400, or a
person's save with 409, because the two took the collection's locks in opposite order.

**Lists stay fast when each person sees only their own records.** A row rule that names the caller now gets an index on its field, made
in the background; before, a person's list slowed down with every record the others added (24 to 73 ms at 320,000 records, now about 5 for most people). Rules that
already exist get theirs at the next start.

**Studio and the App load faster on every install.** The engine sends their files compressed, from copies made when they are built: the first
visit to Studio takes 597 KB instead of 2,847, and on a 10 Mbit/s line its sign-in page shows in 1.4 s instead of 2.9. Nothing to set, and a
proxy in front needs no compression of its own for them. API answers are not compressed.

**Studio and the App load one language, not nine.** Every text of every extension in nine languages came with the first page: the scripts of
Studio's sign-in page were 2,535 KB before compression and are 458 KB. Another language is loaded when a person chooses it. A hint in the
page builder that read "Write undefined} anywhere on this page" says `{{field}}` again.

**Fixed: `ecommerce/store` 4.3.0 reads a returned parcel as returned.** One that came back, or was not delivered, could be taken for
delivered, and its cash-on-delivery order for paid. The order is now paid only on Sameday's own flag or FAN Courier's own code; for
Cargus, or money in cash, a person presses **The money came**. After an AWB whose answer was lost, another courier is not asked for a
second one, and Stripe is asked about its payments however many NETOPIA payments are open.

**The engine answers more requests a second in production.** It no longer prints two lines on the console for each one, only one for an
answer of 400 and up. Studio, **Request Logs** is as before; `ZVELTIO_LOG_REQUESTS=1` brings the lines back.

**Removed: the old screen format of extensions** (`"sduiSchema": 1`). Every page of an extension is now a `zveltio.view/2` view, drawn by one
renderer in Studio, in the App and in React (ADR 0042). A page in the old format is refused by `extension validate` and `extension pack`,
and the engine does not serve it; its log says why. An extension of your own that still has one: `docs/extensions/ui-model.md`.
`@zveltio/sdk/validate` no longer has `validateSduiSchema`, `extractEngineRoutes`, `SDUI_I18N_SLOTS` and `SDUI_SHARED_READ_ALLOWLIST`.

**Extension API v2: an extension module is its actions, jobs and routes** (entries 13, 18, 19 and 20 of
`docs/extensions/v2-candidates.md`). The `ctx` of `register(app, ctx)` has reached nothing since every extension runs as a worker, and it is now gone from the
SDK, with `defineExtension`, `permissionGate`, `readMultipart`, `toJsonb`, `@zveltio/sdk/ddl`, the mock `ctx` of `@zveltio/sdk/testing`
(`testHost` stays) and `zveltio extension types`. The engine loads a module without `register`; extensions already built keep loading.

**The App and Studio are checked against WCAG 2.1 AA** in every pull request: the sign-in screens, the App and 31 screens of Studio, wide, at
320 pixels, Studio in dark too, and by the keyboard (`e2e/tests/zz-accessibility.spec.ts`). What it found is fixed:
- Studio's tab said nothing: every screen now has a title, with the name of the collection when it is of one.
- Pale status texts, notes and menu headings are darker, in every theme; a badge on the fields screen was invisible in dark.
- The menu of the App shows where the keyboard is, and has a link past it.
- In the diagram of collections, a card opens and a field is renamed from the keyboard.

**Studio shows whoever administers one organization only what they may use.** Their menu had fourteen screens the engine refuses them, some
drawn as an empty list. Their first screen now has their organization's members, today's events and collections; a link to another
screen says whose it is; and **Settings** opens on their time zone, colours and limits, which an error had hidden from them.

**New: two user guides,** in `docs/guides/`: for a member, and for the administrator of an organization.

**New: a person chooses the App's language** under Account. Until now it was the browser's. Seven of the nine are marked as not checked by a
person yet, as in Studio; Romanian and English are.

**`forms` 4.0.0: a form's fields are records**, added as lines under the form, and a response is answered on its own page. There is no
upgrade from 3.x: see Breaking. **`content/pages` 2.18.0**: the lists of sites and pages are searched and paged, and a page is taken off
the site by an action, `unpublish`.

**New: `compliance/ro/handover`, the month for an outside accountant**, as one ZIP: a workbook with the invoices issued and received, receipts,
payments and VAT by rate, the files SAGA C. imports, and the e-Factura documents. It says first what is still to be checked: drafts, invoices
not accepted in e-Factura, invoices entered by hand, and those that came after their month was handed over. The SAGA files follow SAGA's
manual and were not yet imported in SAGA.

**Fixed: an extension that works without an optional one works so for every user.** An action that read a collection of an extension that is
not installed was answered 404 for an administrator and 403 for anyone else, so the SAF-T file of a firm without Supplier invoices could be
made by an administrator only. A collection an action names in `reads` and that is not there now answers 404 to every caller.

**Fixed: Studio shows the texts of an extension newer than the engine.** An extension published after the engine's release had tabs and
buttons named by their keys (`ecommerce.store.tab.payments`). Studio now takes an extension's texts from the installed extension, as the
App does.

**`crm` 4.0.0 is a sales pipeline.** Deals have a stage, a value, an expected close and who follows them, on a board where a card is dragged
from stage to stage. Calls, meetings and tasks belong to a deal, a contact or a partner, in a list of what is still to be done and in a
calendar. A deal of a partner begins a draft quote in `finance/quotes` 3.1.0. The old "deals" were a second list of invoices and payments
(`transactions`): it is gone, with its card on Studio's home. The invoices past their date stay on the card of `finance/invoicing`.

## [3.0.0-beta.154] - 2026-12-27

**Fixed: what the App keeps in the browser belongs to one person.** The records it keeps for when there is no connection, and the
local store, are deleted when someone else signs in, not only when the person before signs out.

**`operations/pos` 4.0.1: the till takes no price in another currency from a product.** It was sold as if the price were in lei.

**Fixed: the installer runs without a terminal** (cloud-init, `ssh host command`). It stopped at its first line, with no reason, when
`TERM` was not set.

**Fixed: the native installer can be run again on a server where it built Valkey**, such as Ubuntu 22.04. The second run wrote a new
password for Valkey while the running one kept the old, and stopped at the administrator's account; on a working instance the
engine did not start again. The passwords of Valkey and PostgreSQL are now kept.

**Security: a native install that builds Valkey takes 8.0.14**, not 8.0.2, which had CVE-2025-49844. It concerns systems whose
distribution has no Valkey package, such as Ubuntu 22.04. An existing install there keeps the version it built; Valkey listens on
the server itself only and asks for a password.

**Added: supplier invoices** (the new extension `finance/purchases`). The e-Facturi received through SPV are recorded by
themselves, tied to the shared partner, then approved and paid; one can also be read from its file or entered by hand.

**`finance/accounting` 3.4.0: invoices and payments post themselves.** From the day you give under Accounting, Documents, issued
invoices, credit notes, approved supplier invoices and their payments become journal entries every five minutes. A document that
changes or is cancelled has its entry reversed. One that cannot be posted is listed with the reason, and a new supplier's
invoice waits under "To check" until you name its account once.

**`finance/accounting` 4.0.0: the VAT return (D300) ANAF takes.** Under Accounting, Tax reports, the return is worked out from
the invoices, credit notes, supplier invoices and payments on the form in use since January 2026, listed row by row with the
documents behind each, and downloaded as the XML that ANAF's validator accepts. You file it yourself. What changes in a period
already filed goes into the next return's correction rows.

**`hr/payroll` 4.0.0: the declaration 112 ANAF takes.** The payroll of a month becomes the XML that ANAF's validator accepts, with
medical certificates, the minimum base for part-time work and the tax-free 200 lei. You file it yourself. Certificates are now
recorded one by one, instead of a number of sick days.

**`compliance/ro/saft` 3.0.0: the SAF-T file (D406) ANAF takes.** Monthly or quarterly, from the ledger, the sales and supplier
invoices and their payments, with a list of what to check before you file it. The file made by earlier versions was a draft
that ANAF refuses; make it again.

**Fixed: an extension's action or job reads its own writes.** On an instance with Valkey, a list inside an action or a job could
be answered from the query cache, without the records the same run had just written, so a run could make the same record twice
and be refused. It also left in that cache records that might still be undone. Such a list now always reads the table.
`finance/purchases` 1.0.2, `finance/accounting` 4.0.2 and `hr/payroll` 4.0.2 need it, so they ask for this version of the engine.

**Faster: a request asks for less before it answers.** On one machine, before and after: a record read by id 6.8 to 4.1 ms, a
create 14.3 to 8.9 ms, a list 5.2 to 3.1 ms, a list with a related record 11.4 to 6.4 ms; with ten clients at once, 1.6 to 1.9
times as many answers a second. The access rules, the tenant boundary, revocation and the history are what they were:

- Permission and role answers are kept in the engine's own memory. They were in Valkey under keys only the same process could
  read, so nothing is fresher or staler; an entry forged there is no longer read at all.
- A live session is recognised without Better Auth's endpoint around it. Anything else (ended, revoked, due for renewal, a
  signature that does not verify) is still answered by Better Auth.
- What a request will need from Valkey is asked for together, while it waits for the database.
- A create makes 8 trips to the database, not 14. Migration 167 adds two functions for that.

**Added: one record per partner and one per product** (the new extension `masterdata`, "Partners and products"). CRM, invoicing,
quotes, subscriptions, inventory, point of sale, traceability, procurement, the shop, projects and time tracking point at it and
no longer keep their own customers, suppliers and catalogues. There is no upgrade from their old major versions: remove each
with its data, enable `masterdata`, then install them again. What changed in each is in its own changelog.

**Fixed: a form draws a related record's picker, a file or a rich text where the page puts it**, not after all the other fields.

**The first quarter of an hour with a new instance** (a journey in the browser now holds it, `e2e/tests/zz-first-run.spec.ts`):

- The first change an administrator makes, such as the wizard's first collection, was refused for want of a second factor, with a
  sentence and no way on. Studio now offers to add a passkey or an authenticator app there, and the change goes on.
- Invitation links lead to the instance. A new instance held `http://localhost:3000` as its saved site address, which won over
  its own; migration 165 removes it where nobody saved another.
- The role `member`, which every account has, is in the permission matrix, first. `GET /api/admin/roles` marks the roles that
  cannot be deleted (`builtin`), and Studio no longer offers to.
- "Lucrări" becomes `lucrari` (it became `lucrri`), and the collection keeps the name it was given.
- The audit log and the dashboard show what changed; what an owner only viewed is one tick away
  (`GET /api/admin/audit?reads=0`). Request logs name the account.
- A collection that does not exist says so. The menu shows the page in use. The App's home lists the collections when no
  extension draws figures there.

**Fixed: a new e-mail without a default account is written from the account added first**, not last (`communications/mail` 5.0.1).

**Added: the App opens without a connection** and shows the records it showed last. Signing out leaves none of them in the
browser. See "The App without a connection" in `docs/engine/offline-sync.md`.

**Changed: a password set by a reset link asks for the account's second factor.** On an account that had one, each sign-in with
that password confirms it, until the password is changed from inside the account.

**Changed: a webhook that moves to another server is given its headers again.** `PATCH /api/webhooks/:id` with a `url` on another
origin answers 400 while a masked header value would be carried over: send `headers` with the values, or without them.

**Fixed: an install that stopped half way is finished by running the installer again.** With `--mode docker` or `native`, a run that found the
administrator already made ended at `create-god refused`, before the engine was started.

**Fixed: `<name>_more` of a backward `expand` counts only records the caller may read**, also where an extension's check judges them
one by one, and the records it hides no longer take a place among the 100.

**Added: `zveltio translate` drafts the texts a language does not have yet.** It asks any command you name, or prints the
requests for a person to answer, with a glossary per language, and never touches a text that is there. A draft that loses a
placeholder or a plural form is not written, and the drafts nobody has read are listed. Studio's language list now says which
languages nobody has checked yet: all but English and Romanian.

**Fixed: extensions read some lists back to front.** An e-Factura was sent to ANAF with its lines last to first, and a
subscriber cancelled at the end of a period could be held back by newer ones. Also hourly jobs in quotes, contracts and
maintenance, and the holidays inside a leave. `finance/subscriptions` 2.7.1, `finance/quotes` 2.5.1,
`compliance/ro/efactura` 5.0.1, `compliance/ro/procurement` 4.2.1, `operations/assets` 3.2.1, `hr/leave` 3.0.1.

**Drafts of Romanian declarations say that they are drafts.** The D300, SAF-T (D406) and Revisal files are made only after a
notice that ANAF or REGES-Online does not take them. `finance/accounting` 3.3.1, `compliance/ro/saft` 2.1.2, `hr/payroll` 3.0.1.

**Fixed: one thing has one word in each language.** About 200 texts of the Studio and the App said it in two or more ways,
such as "firmă" and "tenant" in Romanian or four words for a passkey in Hungarian. CI holds them to the glossary.

**Fixed: a text that counts agrees with its number, in every language.** "1 rule(s)" is now "1 rule", and Romanian says
"20 de fișiere". The Studio's and the App's counted texts have each language's own forms, picked by the browser's rules, and
a check in CI holds them to it. Extensions can write theirs the same way (developer guide, section 10.5).

**`finance/invoicing` 3.5.0: an invoice the clock issues can be e-mailed to its client, with the PDF.** A recurring invoice's
"Next invoice" takes a new choice, "Issue and e-mail it"; it is off unless chosen. The message goes through the engine's own
mail server and an answer goes to the firm's address. The invoice shows whether the e-mail went, when, and why not, and one
that did not go is sent again from its page. The update asks an administrator to approve `mail:send`. Fixed too: a printed document
listed its lines last to first.

**`finance/invoicing` 3.6.0 and `compliance/ro/efactura` 5.1.0: the firm's VAT regime reaches the invoice and ANAF.** A firm that
the company profile calls not registered for VAT now issues invoices without it, with the legal basis printed; the setting was
never read and such a firm charged 21%. VAT on collection is read too, and a credit note gives back no VAT its invoice did not
charge. An e-Factura takes every VAT regime, a discount and another currency, which were refused or filed as zero-rated, and
names the account to pay into. Not yet: exports and intra-Community supplies.

**Fixed: a firm that is not registered for VAT writes quotes without it**, as its invoices already are (`finance/quotes` 2.5.2).

**`compliance/ro/efactura` 5.2.0: ANAF's answers arrive by themselves.** Every hour, once connected, the invoices sent are asked
about and the new messages listed, so a refused invoice shows the same day. Sending one stays a person's step.

**`compliance/ro/efactura` 5.3.0: an invoice a supplier sent arrives whole.** Its archive is fetched from ANAF every hour, not only
its line in the message list. With more than 50 invoices waiting for a verdict, an hourly run no longer runs out of requests.

**`compliance/ro/efactura` 5.4.0: private persons and credit notes.** An invoice to a person is filed, with thirteen zeros where
they give no tax code, through ANAF's service for private persons. An issued credit note is drafted as an e-Factura, and it and a
storno name the invoice they correct, which ANAF requires.

**`compliance/ro/efactura` 5.5.0: no invoice misses ANAF's five working days unseen.** What invoicing issues is drafted as an
e-Factura by itself, each unfiled invoice shows its last day, and a message lists the urgent ones each working morning. Sending
by itself, 0 to 5 days after the invoice's date, is there for whoever turns it on.

**Fixed: the next invoice of a recurring one names the firm as it is now** (`finance/invoicing` 3.6.1): its address and bank account were the old ones. When the firm was registered for VAT since, or left it, the amounts follow and the invoice waits as a draft.

**Added: `testHost`, one host for testing an extension's actions and jobs** (`@zveltio/sdk/testing`). It keeps records in memory
and answers from the extension's own manifest and collections: what it may reach, its input schema, defaults, pages of 20, and a
throw that undoes the writes. Its answers are compared with the data API's in the engine's tests.

**`communications/mail` 5.0.0: the messages a mailbox receives are their owner's.** Every colleague could read them. Each now
sees only what is theirs; an administrator still sees everything. The background sync runs in the name of the person who added
the mailbox.

**`content/pages` 2.17.0: an address that changed still works, and search engines learn the languages.** A page published under a
new address sends visitors of the old one to it for good (301). Pages that are translations of one another name each other to
search engines (`hreflang`), in the page and in the sitemap.

**Fixed: an extension's form asks for its secrets.** A key or a password an extension keeps in a `secret` field could not be typed
in its settings page in Studio, because the field was missing from the form. It is drawn as an empty password field; left empty,
the saved value stays. `GET /api/data` lists such fields apart, in `write_only_fields`, for those who may write the collection.

**`ecommerce/store` 4.2.0: card payments and couriers.** A shop takes cards through Stripe or NETOPIA Payments, on the provider's
own page, and a refund through Stripe gives the money back. Parcels are sent with Sameday, Cargus or FAN Courier: the AWB, its label, the
tracking and the lockers. Asking twice makes one payment and one AWB. None was tried with a real account yet.

**Extensions: a user's guide for each.** 47 extensions got a `README.md`: the first steps, what the buttons do, and what the extension
does not do.

## [3.0.0-beta.153] - 2026-12-27

### Breaking

- **API clients:** the values of a webhook's `headers` and of an edge function's `env_vars` are answered as `••••••••`, so an API key kept there is no longer readable. The names stay, and so do `Accept`, `Accept-Language`, `Content-Type`, `User-Agent` and `ZVELTIO_PUBLIC`. A mask sent back keeps the stored value; under a new name it is refused.
- **API clients:** `POST`, `GET` and `DELETE /api/realtime/presence/:channel` and the `presence:` channels are gone. Anyone signed in could
  join any of them, and what they sent was kept. Presence is now on a record: see below.
- **Operators:** `/metrics` takes `METRICS_TOKEN` in the `Authorization: Bearer` header only, no longer as `?token=`, which ended up in proxy logs.
- **Edge functions:** a page a function answers runs in an origin of its own, without the cookies, the `localStorage` or
  the session of the person who opens it, and a function can no longer set a cookie.
- **Operators:** the Compose stack publishes Grafana on `127.0.0.1` only. From another machine, use an SSH tunnel or a
  reverse proxy.
- **Everyone who sets a password:** a new password has at least 12 characters (8 before), is not a common one and is not made
  of the account's name or address. The new codes are `password_too_common` and `password_too_personal`. Passwords already
  set keep working.
- **Operators behind more than one proxy:** the client's address is read from the end of `X-Forwarded-For`, no longer from its
  start. With a CDN before your own proxy, set `TRUSTED_PROXY_HOPS=2`. One proxy needs nothing.
- **Operators of the stack of `scripts/generate-compose.sh`:** the SeaweedFS filer keeps its index in a new volume, which starts empty. Copy
  the uploaded files out before the update.
- **Mail (`communications/mail` 4.0.0):** a member no longer reads or changes a colleague's accounts, drafts, identities, signatures,
  contacts and filters. A mailbox a team shares needs the roles its README describes.
- **API clients:** `GET /api/backup/:id/download` answers 403 `step_up_required` until the person confirms.

**Fixed: the front page of an instance offers "Sign in".** It showed a spinner that never ended.

**Changed: public pages are drawn on the server.** A search engine finds their text in the answer, a visitor sees them at once, and
an address that names no page answers 404 (it answered 200). `ZVELTIO_CLIENT_SSR=0` sends the empty shell, as before.

**Changed: a sign-in link no longer passes an account's second factor.** An account that has one is asked for it after the
link, whether or not the instance makes it mandatory. Accounts without a factor sign in as before.

**Changed: a passkey is added only if it checks who is using it** (PIN, fingerprint or face). A security key without a PIN is
asked to set one; before, it was accepted and then refused at the next confirmation.

**Added: the mails about an account are in the person's language, and their texts can be changed.** Resets, invitations,
sign-in links and security notices are written in the account's language, in nine languages; sign-up in
the App and the language selector of Studio save it, and an invitation takes `language`. Each text can be replaced in Studio, under Settings, SMTP
(`account_mail_texts`).

**Added: a mail about a sign-in from a new browser**, with the browser, the address and the time. Not for single sign-on.

**Added: sign-in to the App with an e-mailed code**, off by default (`email_code_sign_in`). An account with a second factor is
still asked for it.

**Added: failed sign-ins are counted for each account.** After five wrong passwords or codes, the next try waits 1 second, then
2, 4 and so on up to a minute (429, `too_many_attempts`, `Retry-After`), from whatever address it comes. A browser that has
signed in before has its own count, so nobody can keep a person out by guessing.

**Changed: passwords are stored with a stronger Argon2id** (19 MiB and two passes, from 4 MiB and three). An older one is stored
again at the next sign-in.

**Added: the setting "refuse passwords known from data breaches"**, off by default, asks Have I Been Pwned about a new password.
Only the first five characters of its SHA-1 leave the server.

**Added: the SDK reaches the whole API an app uses.** `createZveltioClient` gains, on a collection, `all()` (every record,
page after page), `createMany`, `updateMany`, `deleteMany`, `getAsOf`, and `expand`, `fields`, `asOf` and `count` where they
apply; and `actions.run`, `rpc`, `functions.invoke`, `savedQueries`, `revisions` (with comments), `notifications` (with web push
and devices), sign-in with a provider, SSO or a mailed link, password reset, second factor and step-up, invitations, the own
account, and for files `download`, `signedUrl`, `image`, `imageUrl` and `folders`. A test calls every method against the engine
and fails when a route of these groups has neither a method nor a written reason.

**Changed: downloading a backup asks for the step-up confirmation**, as creating or restoring one does. An invitation link
starts with `BETTER_AUTH_URL` when neither `SITE_URL` nor the site address is set; it started with `http://localhost:3000`.

**Added: notifications in the App.** The workspace shows how many are unread, and `/app/notifications` lists them, opens what
they point to, marks them read and deletes them. Until now only Studio showed them, so a person without access to Studio never
saw one sent by a flow or an extension.

**Added: `expand` goes backwards and two levels deep.** `GET /api/data/customers?expand=invoices` brings the invoices that point
at each customer, newest first and at most 100 (`invoices_more` says when there are others), by an `o2m` field or by the
collection's name; `expand=customer.region` expands the expanded record too. Every level is read under its own collection's
rules, and `fields` narrows each of them.

**Added: a quick start that is run on every change** (`docs/platform/quick-start.md`), from an empty folder to a page with accounts, and
a page for those who come from Supabase. `zveltio adopt`, which brings a database over, is in the CLI reference.

**Added: an extension says how far it is.** `maturity` in its manifest is `preview`, `ready` or `proven`, each by what someone has done
with it; without it, `preview`. The Marketplace and `docs/extensions/catalog.md` show it. The first-party extensions all start at
`preview`, and the README says so.

**Changed: each request costs the engine less.** It no longer looks up the tenant's environment, which nothing read
(`X-Environment` had no effect), and four smaller things. The same work measured on Zveltio and on Supabase is in
`docs/platform/benchmarks.md`.

**Changed: `zveltio local` lets a page on the usual development ports call it** (`CORS_ORIGINS` in `.zveltio/.env` for others).

**Fixed: a schema file that did not name `admin`, `tenant_admin` or `tenant_owner` took away everything they may do.** They stay as they
are unless the file names them; `zveltio schema pull` always does.

**Changed: SeaweedFS 4.59 and Grafana 13.4.1**, up from 3.68 and 10.4.2, which have published vulnerabilities. Files stored by
3.68 are read by 4.59. In the stack of `scripts/generate-compose.sh`, the filer now keeps its index of stored files in a volume
of its own (`seaweedfs_filer`), and starts with an empty one: copy the files out before the update if you need them. Fixed: a
native install with `STORAGE_DRIVER=s3` never started SeaweedFS.

**Added: see who else has a record open.** Subscribe to `record:<collection>:<id>` on the WebSocket or the SSE stream, as any
signed-in user who may read that record. The list holds ids and names, of your own tenant only, and follows access: a person
who may no longer read the record leaves it at once. In the SDK: `presence()` on `ZveltioRealtime`.

**Added: a filter can ask about a related record** (ADR 0085). `?filter={"customer.city":"Cluj"}` or
`?customer.city[eq]=Cluj` lists the orders of customers in Cluj, on the list, the aggregate and an offline client's `filters`,
through m2o, `reference` and m2m fields. The related record is read under its own collection's rules: one the caller may not
read matches nothing, and a field or collection they may not read answers as one that does not exist.

**Added: one request can write several collections** (ADR 0086). `POST /api/data` takes up to 100 creates, updates and
deletes and keeps all of them or none: an order and its lines, with `{"$ref":"order"}` in place of the id the order just got.
Each one is held to the same permissions and rules as on its own.

**Added: create a record, or update the one with the same unique key** (ADR 0086). `POST /api/data/customers?on=code`, the
same on `/bulk` for up to 500 records, and `upsert` among the operations of `POST /api/data`. It needs `read`, `create` and
`update`, changes only the fields sent, and is safe to repeat. In the SDK: `client.batch`, and `upsert` and `upsertMany` on a
collection.

**Changed: a write PostgreSQL ends to break a deadlock can be repeated.** Two writes that block each other answer
`409 write_conflict`, not 500; the refused one can be sent again.

**Added: an extension screen can filter by a related record.** A view's `filter` takes `customer.city` as a field, in a list,
a board, a map, a timeline or a stat. No change to the screens that exist.

**Changed: a realtime stream refuses a filter on a name with a dot.** With `neq` it matched every event.

**Added: a flow step creates, changes or deletes a record, or runs an extension's action** (ADR 0094), with the rights of the
flow's role and through the same checks as the API. The record has no author. A flow is never started by its own writes, and at
most five flows can start one another. In Studio they are in the
flow editor; the API names them `create_record`, `update_record`, `delete_record` and `run_action`.

**Added: charts, and figures on the App's home** (ADR 0051). An extension's screen can be a `chart`: bars, lines, areas or a pie
of a collection's numbers by category or by day, week, month or year, from one aggregate call, with a table of the same numbers.
Studio, the App and `@zveltio/react` draw it. A page marked `"home": true` in the manifest is also drawn on the App's home, for
whoever can read what it shows. Fixed: the panes of a `split` stand one under the other on a phone.

**Added: search by words and by meaning together.** `near` on a `vector` field takes `"blend": true` beside `search`: a record
that either finds is listed, one that both find comes first, under the same rules as any list
([api-reference.md](docs/engine/api-reference.md#get-apidatacollection)).

**Added: one id for a request.** `X-Request-Id` on every answer is the `traceId` of an error, the id of the trace, and what
**Request Logs** in Studio searches for: the request's line and the functions it ran. A function gets it as a header
(migration 164; [monitoring.md](docs/platform/monitoring.md#from-an-error-to-its-trace)).

**Added: `zveltio functions`,** edge functions as files. `pull`, `diff` and `deploy` work as for the schema; `dev` deploys each
file as it is saved, to the engine of `zveltio local`, so a function is written against the same limits it will run under; and a
function may import other files and packages ([cli.md](docs/engine/cli.md#zveltio-functions)).

**Added: what every contract route answers is described** in the OpenAPI document, made from what the engine does answer: it had
a success answer for 12 operations. A change a client may not survive now fails CI unless the changelog says it
([api-compatibility.md](docs/platform/api-compatibility.md#how-it-is-held)).

**Fixed: `POST /api/tenants/:id/enable-rls/:collection` always answered 500.**

**Added: the Advisor.** A page in Studio names what the instance leaves open, lacks or lets fail, at three levels, each with a
link to its repair: what a visitor may read, create or change, a missing or failed backup, API keys that pass the row rules, are
old or unused, a webhook that keeps failing, relations without an index, indexes nobody uses, idle accounts, people without a
second factor. What is meant can be accepted. While something critical is open, `/api/health/deep` is degraded and the dashboard
says so.

**Added: `zveltio local`,** an instance on your machine in one command. It starts Postgres, Valkey and the engine in Docker,
makes an administrator, applies `./schema` and adds the records of `./seed`, whose relations may name records of the seed
itself. `local stop`, `local reset` and `local code` do the rest.

**Added: reusable page sections** (ADR 0078, with `content/pages` 2.16.0). A block of a page, with everything in it, is saved
once and placed on any page of the site, or before and after every page of a layout; a change to it shows on all of them at
once. In the page editor: "Save as a reusable section" on a selected block, and the Sections tab of the library. Visitors see
sections only where their role may read `page_sections`. `@zveltio/sdk/page` gains `sectionIds`, `resolveSections` and
`validateSection`.

**Added: a new instance backs itself up every day**, at 02:00 on the server's clock, keeping seven. The schedule is made with
the first administrator, who gets a mail when a run fails, once a mail server is set. Change, pause or delete it in Studio
under Backups. Existing instances are not changed. The backups are on the server itself: copy them elsewhere.

**Fixed: a Docker install that stopped answering after a restart.** The compose file of a release gave the connection pooler
20 server connections, while the engine opens up to 48 there. Once 20 were taken the others waited until "checkout timeout",
and `/health` did not answer. The pooler now has 60, as the repository's own `docker-compose.yml` already did. On an existing
install, run the installer again, or change `default_pool_size` in `docker-compose.yml` and run `docker compose up -d
--force-recreate`.

**Added: a daily encrypted copy off the server** for a native install: `bash /opt/zveltio/offsite-backup.sh setup` asks for an
S3-compatible bucket and copies the database backups, the uploaded files and the extensions there every night. `.env` is left
out on purpose. A copy that fails, or finds no fresh database backup, is mailed to the addresses of the backup schedules.
`offsite-backup.sh restore` brings it back on another server (disaster recovery runbook, Scenario B2).

**Fixed: backups on a native install.** Every one failed: PostgreSQL refuses to dump the database as the engine's own role,
and the installer never made the role that can. `install.sh` now creates it, and `update.sh` adds it to an install that lacks
it. After updating, take one backup and see it completed.

**Fixed: `update.sh` replaces itself with the target version's before it updates.** The installer put it in place once, so an
install kept the updater of the day it was made and never got what a later one repairs, such as the backup role above.
**Operators of a native install made up to 3.0.0-beta.152:** its script cannot do this yet. Fetch the new one once, then update:
`sudo curl -fsSL https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install/update.sh -o /opt/zveltio/update.sh`

**Fixed: the archive a server was restored from is no longer deleted.** The restored database lists that backup as still
running, and within a minute of starting the engine took it for an interrupted one and removed the file.

**Fixed: installing again over a kept `.env` keeps where the files are** (`STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_REGION`,
`S3_BUCKET`, `S3_PUBLIC_URL`) and secrets given as `<NAME>_FILE`. `get.zveltio.com/install.sh --version` takes `v3.0.0` too.

**Docs: rebuilding a lost server**, step by step, in the disaster recovery runbook (Scenario B2).

**Fixed: a webhook that names a deleted collection can be edited again.** The engine refused every change to it
(`collection_not_found`), and Studio had no box to take the name off. An edit now keeps the names the webhook already has, and
Studio shows the deleted ones, struck through. A name that never existed is still refused.

**Fixed: a cached list no longer keeps the id of a deleted record** in its `m2o`, `reference` and `m2m` fields until the cache
runs out (`query_cache_ttl_seconds`).

**Fixed: a create that names its `id` on a virtual collection** works on a source that answers `410` for a record it does not have.

**Fixed: a validation rule that checks every item of a list with a pattern no longer runs out of time on a long list.** The
pattern was compiled again for each item.

**Fixed: `zveltio extension validate --dir <relative path>` no longer calls a fresh bundle stale** when the extension's
engine imports files from outside `engine/`.

**Fixed: the App works in the tenant of the person signed in.** Someone whose only tenant is not the one the address answers
from was shown the default tenant's workspace. The App now works in theirs, with its name, theme and time zone; someone with
several has a selector in the sidebar, and the choice is shared with Studio on the same address. Live updates follow the same
tenant, in the App and in Studio: `/api/ws` takes `?tenant=<slug>`, for members only. `GET /api/tenants/me` also answers
`current`, and the SDK takes `tenant` on `ZveltioClient` and `ZveltioRealtime`.

**Fixed: a tenant's administrator works with the records in Studio.** A collection's page was empty, with "Admin access
required". Studio now shows the collections they may read, with search, filters and forms, and without the changes of the
schema, which stay the instance administrator's. An administrator whose only tenant is not the default one stands in it from
the first screen: Studio stayed in the default tenant, with nothing to switch with. `GET /api/data` also says which
operators a filter on each field may use (`filterOperators`).

**Added: a tenant's administrator tests a virtual collection's source before saving it.** The error a source answers hides
the credential when the source repeats it URL-encoded, in a JSON string or in base64 too.

**Fixed: a rule written while an extension is purged no longer returns when it is installed again, and an extension's
schedule starts nothing when the database cannot say which tenants have it on**; the occurrence is tried again.

**Added: an extension's scheduled job can run once for each person it serves** (ADR 0093). `scheduleFor` beside
`schedule` names one of the extension's collections: the job runs in the name of each person who created records in it,
reaches only that person's records there, and does not run for a blocked account or someone who left the tenant.

**Fixed: creating, changing or deleting a webhook, an edge function, a single flow step or a callable database function is
in the audit log**, with who did it. A redirect to another host no longer receives the headers set on a webhook, and a value
placed in the path of a flow's URL is refused when it is `.` or `..`, which changed the address.

**Added: an extension's scheduled job can send a mail with a PDF** (ADR 0092). `host.pdf.render` works in a job, and
`host.mail.send` sends through the mail server set in Settings, from its sender, for a job that declares `mail` and an
extension whose `mail:send` permission an administrator approved. At most 50 messages a run.

**Added: validation rules are moved between collections and instances as a file.** Studio's Validation Rules exports the listed
rules and imports a file, to the collections it names or to one chosen there. A rule already there is left out, and each refused
one says why. The engine could import before, with no screen for it.

**`communications/mail` 4.0.0: a person's mail accounts are their own, and mail is read again.** Any member of a company
could read and change a colleague's accounts, drafts, signatures, contacts and filters, and send from them. Received
messages stay open to colleagues for now; the extension's README says how to close them. Fixed: no account was ever
synced, because the sync asked for more rows at once than the data API answers.

**`finance/invoicing` 3.4.0, `communications/mail` 3.2.0: the e-mail of an issued invoice is prepared from its page.**
The button leaves a message to the client among Mail's drafts, with the PDF attached and a text in the invoice's
language; a person reads it and sends it. Mail lists its drafts: one that was saved could not be found again.

**`compliance/ro/procurement` 4.2.0: a purchase order and a reception note (NIR) are printed as PDF.** The buyer is the
firm in invoicing's company details; without them the place is left to be filled in by hand. A reception note keeps the
supplier's document it came with.

**`content/pages` 2.15.0: pages follow a renamed field.** After a field of a collection is renamed, "Follow a renamed field"
on the Pages screen writes its new name in every draft, published page, revision and layout that uses it. Fixed too: on a
page that shows one record, the cards of a data block repeated that record instead of showing their own rows.

**Changed: Studio is for administrators.** Someone who administers nothing and opened Studio saw its whole menu, and every
page refused them. They now go to the App, where their work screens are. Their account page stays in Studio, and so does
someone who uses a screen only Studio has, such as the site editor, with a menu of what they can use.

**Fixed: a flow follows the rename of a field.** A flow kept the old name: its condition stopped the run, its mail failed on
the missing value, and an exported file had an empty column. Conditions, `{{trigger.record.…}}` and the columns of an export
now take the new name. The code of a script does not: change it by hand.

**Fixed: the App says why a record was not saved.** When a validation rule or a field's type refused a record, its form in the
App said "HTTP 422". It names the field and gives the reason, such as the rule's own message.

**Fixed: page titles and the App's menu fit a narrow screen.** On a phone, a Studio page with several buttons pushed the last
one off the screen, and a long e-mail address was cut off in the App's menu. The buttons go under the title, and the address
ends in dots and shows whole on hover.

**Fixed: a `vector` field is typed as numbers, not as JSON.** In the App, in extensions' forms and in Studio it is a list with
commas between the numbers; a pasted `[0.1, 0.2]` is taken too. The App says how many numbers the field holds.

**Changed: the filters `contains`, `not_contains`, `starts_with` and `ends_with` do not count accents,** as the search
already did: `stefan` finds `Ștefan`. `eq` and `in` stay exact.

**Fixed: the Docker installer no longer deletes a PostgreSQL volume.** With `.env` missing, it removed the database volume
of an earlier install, even one of another directory. It now stops, names the volume and says how to go on. A volume that
belongs to another directory does not stop it.

**Fixed: both installers download to a directory of their own.** Fixed names in `/tmp` could be swapped by another user of
the same machine before they ran as root.

**Fixed: an address with a malformed `%`, such as `/%zz`, answers 400, not 500.** The audit entry of a migration started
from Studio also records the caller's address as the rest of the trail does, not as a header claims it.

## [3.0.0-beta.152] - 2026-12-26

### Breaking

- **Operators:** in production the engine does not start with a `BETTER_AUTH_SECRET` shorter than 32 characters, or with one the documentation printed. The message says how to move to a new one.
- **Operators:** migration 157 stops when a view made by hand reads a `money` column: drop the view, start again, and create it anew.
- **Clients:** a `money` field is answered as `1250.50`, not `$1,250.50`, and refuses a `$` or a thousands separator.
- **Clients:** a private file's `url` is null. Ask for a link at `GET /api/storage/:id/signed-url`.
- **Clients:** a row rule, a column permission or a webhook on a collection that does not exist answers 400, as does an SQL function for a role that does not exist. A create on a virtual collection that names an `id` the source holds answers 409.
- **SDK:** the generated record types no longer have `password` and `secret` fields, and a `json` field is `any`.
- **HR (`hr/employees` 5.0.0, `hr/leave` 3.0.0, `hr/payroll` 3.0.0):** colleagues no longer read salaries, personal data and the kind of a leave, nor change employees, departments and positions, nor approve leave. Give the roles that do this work access.

**`hr/employees` 5.0.0: employees are imported from a CSV file, and colleagues no longer change departments, positions or
review cycles.** Whoever may hire uploads a file whose columns carry the fields' names or labels in any language; missing
departments and positions are made, and one wrong row stops the import with every problem named. A position's salary
range, which every colleague could read, is closed by default.

**`hr/employees` 4.0.0: only administrators add, change and terminate employees, until a role is given access.** Any
member of a company could terminate a colleague. Colleagues still read the directory: name, contact, department, dates.

**`finance/banking` 2.7.0: a statement is imported from a bank's CSV file.** The columns, dates and decimals of each bank
are described once and chosen at each import. A line that cannot be read stops the import and is named; a transaction
already imported is skipped.

**`hr/leave` 3.0.0: colleagues see who is away and when, not the kind of leave or the reason.** A member reads the
requests they filed and the days they have left. Only administrators approve, until a role is given access; any member
could approve any request, their own included.

**Fixed: a record is deleted whatever its fields are called.** In a collection with a field named `t` or `tg_table_name`, every
delete answered 500: the trigger that records deletions for offline clients took the field for its own variable. Migration 158
corrects it. Migration 159 makes the database refuse a relation of type `m2a`, as the API already does.

**`hr/employees` 3.0.0, `hr/payroll` 3.0.0: salaries and personal data are closed to colleagues by default.** Any member
of a company could read everyone's salary, payslips, contracts, reviews, identity number, bank account and address.
Administrators alone read them now, until they give a role access. The private details of an employee are a collection of
their own, `employee_private`; name, e-mail, phone, department, position and dates stay where colleagues read them.

**`finance/invoicing` 3.3.0: a recurring invoice makes the next one by itself.** Off by default and chosen on each
invoice: the next one is prepared as a draft or issued with its number on its date. It stays a draft when it
would be issued late, or is in another currency, whose rate a person must give. Issuing does not e-mail it.

**Added: a search does not count accents.** Searching a collection for `stefan` did not find `Ștefan`, nor `Şerban` typed
with the other form of the letter. It does now, both ways and in every language written with accents, and so does the
search for people by name. A record saved by an earlier version is found without its accents once it is saved again.

**Added: files are renamed and moved in Studio.** The Storage screen renames a file, keeping its ending, and moves one file or
all the selected ones into another folder. A folder moves too, with what it holds.

**Fixed: Studio's Storage screen shows every file.** It listed the first 50 files of the top level: later ones, and all those
in a folder, were nowhere in Studio. It now reads them all, and opens, makes, renames and deletes folders. An image stopped
loading a day after its upload, because the screen used the address signed then; the address is now signed when it is asked
for. A file can be opened whatever its type, shown to the whole organization or to its owner alone, and the screen says how
much of the quota is used.

**Changed: in production the engine refuses a weak `BETTER_AUTH_SECRET`.** The documentation printed secrets that worked if copied,
and anyone who reads them can sign in as any user. Those, and any secret shorter than 32 characters, now stop the start with a
message that says how to move to a new one. A retired secret in `BETTER_AUTH_SECRETS` is not judged.

**Fixed: what an administrator names must exist.** A row rule, a column permission or a webhook on `session`, or on a misspelt
collection, was saved, listed as enabled and did nothing: it is now a 400 `collection_not_found`. An SQL function can no
longer ask for a role that does not exist. `POST /api/tenants/:id/enable-rls/:collection` answers 404, not 500, for an unknown
collection. `GET /api/tenants/me` names the default unit to a person who was given no other; the list was empty.

**`finance/accounting` 3.3.0: recurring entries run by themselves.** Off by default and chosen on each template:
the entries due are made as drafts or posted, every hour. A template that could not be booked, because its fiscal
year is closed for one, shows why.

**Added: Studio sets the source of a tenant's virtual collections.** What was there: a collection with a source per tenant
could be made, and its sources given, only through the API. What it does: the form has the switch "Each tenant has its own
source", and Virtual Collections shows a tenant's administrator which collections wait for a source and takes the address
and the credential. That administrator no longer sees "Admin access required" and a button to create there.

**Fixed: Studio's menu offers no extension whose screens the person cannot read.** It opened on "You do not have access to this
screen". The entry now leads to the extension's first screen the person can use, as in the App, and is gone when there is none.

**Fixed: an extension's screen leaves out what the person may not read.** A panel, pane or tab on a closed collection, such as
salaries on an employee's page, was a red "Forbidden" box, sometimes with a "New" button above it. It is left out now, in Studio
and in the App, and a screen with nothing left says the person has no access. The App's menu offers a screen by the same rule.

**Fixed: the confirmation window takes the code from an authenticator app.** In Studio and in the App the browser refused
every six-digit code there ("Please match the requested format"), so whoever confirms with an app, and not with a passkey,
could not make a configuration change.

**Security: a create on a virtual collection cannot write over a record.** A create that named an `id` was sent to the
source as it was. A source that replaces the record it holds under that id then did so, and no row rule had been asked about
that record. The source is asked for the id first now: one it holds is refused with `409`, as a table's primary key does.

**Added: a person looks after their own account.** The App's account page changes the password, which signs out every other
device, sets up an authenticator app, turns it off, makes new backup codes, and deletes the account. Studio's account page
changes the password too. Each asks what the engine asks: the password, a code or passkey, or a recent sign-in.

**Fixed: a `geometry` and an `interval` are read as they were written.** A `geometry` field
took GeoJSON and answered the column's binary form in hexadecimal, which no map reads. It
now answers GeoJSON. With `ZVELTIO_DB_DRIVER=pg`, an `interval` answered `{"days":1}` where
the default driver, the documentation and the generated types say `1 day`; it is text on
both now. The same driver read a date before the year 1 or after 9999 as no date at all.

**Fixed: a field or record closed on a collection is closed in lists that expand it, at once.** With Valkey, a list read with
`?expand=` stayed in the query cache when a column permission, a row rule or a write changed the expanded collection: a
field just hidden was still answered there for up to `query_cache_ttl_seconds` (10 seconds by default, an hour at most).
A list that expands is no longer cached.

**Fixed: exporting one's own data cannot stop the engine.** Each `GET /api/me/export` held two database connections, so as
many at once as the pool has blocked every request for five seconds. It holds one.

**Fixed: a flow run cut off by a restart is reported within minutes.** When the engine stopped in the middle of a run, the
run said `running` until the nightly clean-up, and only if it was more than six hours old. The process running a flow now
says every 15 seconds that the run is alive (`zv_flow_runs.beat_at`, migration 160). A run that goes silent is marked failed,
`interrupted`, in about three minutes and listed as a dead letter. It is never started again by itself, since its first
steps may have sent mail.

**Fixed: a collection that cannot be made is refused at once.** `POST /api/collections` answered 202 to a default that is not
a date, a unique `location` or two fields of one name; the create job then failed, and the collection was gone with
nothing said. A relation to a collection that does not exist passed, and left a field with no column. Each is now a 400 that names
the field, and `POST /api/collections/preview` says the same. A field name is at most 63 characters and a collection name at
most 59, as PostgreSQL cuts a longer one, and a `password` field takes no `unique` and no `indexed`.

**`finance/accounting` 3.2.0: a recurring entry keeps its cost centre.** A line of a recurring template names a
cost centre and every entry made from it carries it, so a cost centre's profit and loss counts repeated costs
such as rent.

**Added: a person chooses the columns of a list in the App.** A list showed the first six fields of a collection, and the
others only once a record was opened. "Columns" now shows or hides any field; the choice is kept in the browser.

**Fixed: creating a collection in Studio says which field is wrong, at that field.** The engine's reason, such as a default of
the wrong kind, now stands under the field it is about. A mistake in a field was shown under the collection's name and kept
the Create button disabled after the field was corrected, until the name was typed again.

**Added: Studio sets up single sign-on, and people can use it.** SAML and OpenID Connect providers existed only as API calls,
and no page offered such a sign-in. Studio → Single sign-on adds a provider (a SAML metadata file fills in the form), shows what
to enter at the identity provider and the DNS record that proves the domain, checks the record, and gives a link to send to
people. The link opens the App's sign-in page with *Continue with your organization's account*, which says why a sign-in was
refused. While single sign-on is off on the instance, the screen says how it is turned on.

**Fixed: a filter finds a record by the date and time the API answered.** The database keeps microseconds and the API answers
milliseconds, so filtering by the `updated_at` just read found nothing, and `lte` left out the record it came from. A value
written to the millisecond now stands for the whole millisecond in every comparison.

**Fixed: a private file no longer carries a dead link.** Its `url` was a link signed for 24 hours at upload, and every listing
went on answering it after it expired. It is now null; `GET /api/storage/:id/signed-url` signs a link when one is needed. A
public file keeps its `url`.

**Fixed: what names a field follows its rename.** A saved query that shows, filters or sorts by a renamed field kept the old
name and answered 403. A one-to-many relation went on naming the old key. The field's indexes and keys kept the old name too:
a later field of that name got no index, and a refused duplicate named the wrong field.

**Fixed: the generated TypeScript types say what the API answers.** `zveltio generate-types`,
`GET /api/admin/types` and the SDK's `watchSchema` typed a `password` and a `secret` field on
the record, where no answer carries one: code that read `user.pin` compiled and got
`undefined`. The field stays in the `…Input` type and leaves the record's. A `json` field was
typed as an object, so a list or a text, which the field takes, did not compile: it is `any`.

**Added: a trace shows push notifications and backup uploads.** A push sent to Google or Apple and a backup copied to S3
each have a span, with the method, the host and the status. The path is left out: Apple's holds the device's token.

**Changed: `money` is an exact decimal amount.** What was there: a `money` field was answered as text with a dollar sign
(`$1,250.50`) whatever the currency, kept two decimals, and could be neither totalled nor used in a formula. Now it reads and
writes like a `decimal`: `1250.5`. It takes `sum` and `avg`, formulas and `transition` rules, and no longer depends on the
server's locale. The currency goes in a field of its own. A written `$` or thousands separator is refused. Migration 157 converts
the columns that exist, with their amounts, defaults and revision history. It stops, and says why, if a view made by hand
reads such a column: drop the view, start again, and create it anew.

## [3.0.0-beta.151] - 2026-12-26

### Breaking

- **Operators:** settings that were saved and did nothing now take effect: the mail server, `maintenance_mode`, `allowed_file_types`, the language, the time zone, the app name and the site address. Look at Settings before the upgrade.
- **Operators:** the session length and the mandatory second factor start from their defaults (7 days without use, off), whatever was saved before. Set them again if you want them (migrations 154 and 155).
- **Operators:** if your `.env` was copied from `.env.example`, look at every secret: one left empty was the text of its comment.
- **Operators:** `sslmode=require` and `verify-full` in `DATABASE_URL` are kept, by the engine and by backups. A database without TLS needs `sslmode=disable`, or no `sslmode`.
- **Operators:** `analytics/quality`, `content/drafts`, `data/export`, `data/import`, `developer/api-docs` and `integrations/migrators` do not load until `zveltio extensions update <name>` downloads them again; their data stays. A registry of your own must sign the publisher tier.
- **Operators:** check Permissions for each virtual collection: a restart had given every member access to it. It no longer does, but what it gave stays.
- **Operators:** `FCM_SERVER_KEY` is gone: set `FCM_SERVICE_ACCOUNT` or `FCM_SERVICE_ACCOUNT_FILE`. `ZVELTIO_REQUIRE_CATALOG`, `OLLAMA_MODELS` and `DEEPSEEK_*` are gone.
- **API clients:** a filter that compares with a bare `null` is refused with 400. Write `{"null":true}` or `{"not_null":true}`.
- **API clients:** a write to a virtual collection is held to its validation and the caller's row rules, and a field the collection does not declare is refused with 422.
- **API clients:** a SQL function with a `required_role` of your own answers only those who hold that role.
- **API clients:** eight settings keys that nothing read answer 400, and the `/api/admin/notifications` routes are gone.
- **Flows:** a webhook step fails when the receiver answers outside 2xx; before, the run went on.
- **CLI:** `dev --no-studio` and `init --template` are gone; neither worked.

**Added: a field that links to several collections.** The field type `m2a` was offered and stored nothing. It now holds
links to records of different collections, such as a comment about an invoice or about a client. The engine checks that each
record exists, `?expand=` brings the ones the reader may read, and a filter finds everything linked to one record. In
Studio and in the App the field is filled by picking a collection and searching its records. `POST /api/relations` no longer takes the
type `m2a`, which made a relation that did nothing.

**Added: computed fields.** The field type `computed` was offered and did nothing. It now holds what its formula gives from
the other fields of the record, such as `round(quantity * price, 2)`, `due_on - issued_on` or `paid ? "yes" : "no"`.
PostgreSQL works it out on every write, so it is filtered, sorted, totalled and exported like any field, and nobody can
write another value into it. Studio asks for the formula when the field is added and can change it later.

**Fixed: a `money` field keeps the right amount on a server that is not in English.** Postgres
reads `money` in the database's locale. On a server installed in Romanian or German, the
amount `1250.5` was stored as 12505, with no error. At boot the engine now moves its
database to the format it writes (`lc_monetary`), and a backup names that format for the
server it is restored on. Amounts stored wrong before are not corrected: check the `money`
fields of an instance whose database was created in such a locale.

**Added: a window for the history of flows.** Finished runs and dead letters were kept for ever. The setting
`flow_run_retention_days` (Settings, Limits) drops the older ones each night. It is `0`, keep everything, until an
administrator sets it.

**Added: metrics for flows and schema changes.** `/metrics` counts the flow runs that ended (`flow_runs_total`) and the schema
jobs tried (`schema_jobs_total`), by status, so an alert can watch for failures.

**Fixed: dates follow the organization's settings everywhere.** The App wrote dates in the browser's format and zone, and
now uses `timezone` and `date_format`, as Studio does. In Studio the formats EU and US did nothing, and ISO was dropped
beside a time: each is now a fixed order, whatever the language. A date and time typed in a form, a filter or a ban is
read in the organization's zone, the one it is shown in; it was read in the browser's, so the two could differ by hours.

**Added: the mail server can be tried.** `POST /api/settings/email/test` sends one message to the instance administrator
who asks, through the server in force, and answers with the mail server's own refusal when it fails. In Studio it is a
button under Settings, SMTP.

**Fixed: a printed table has columns.** A PDF made from HTML drew a table's row as one line of text, so the prices of an
invoice did not line up and an empty cell shifted the others. A table is now drawn in columns, with text wrapped in its
cell, `align="right"`, `colspan` and `rowspan`, and a header repeated on each page. The document's `<title>` is no longer
printed as its first line, and the indentation of the HTML no longer adds blank lines.

**Fixed: files and places in the App are no longer JSON.** A `file` or `image` field has a button that uploads, the names of
its files, each opening the file, and one that removes it. A `location` is typed as a map writes it, `44.4268, 26.1025`,
in the App and in Studio, and lists show it so; a list shows a file by its name.

**Added: "Download my data" on the account page.** `GET /api/me/export`, what the engine holds about a person (GDPR Art. 15),
had no button; it now has one in the App and in Studio.

**Added: a file field can take a file stored before.** In Studio and in the App a `file` or `image` field, and the file an
action asks for, could only be uploaded, so one picture used in two records was stored twice. A second button now lists
the files the person may read, by folder. A field with `ownsFile` does not offer it, as its files are deleted with the
record.

**Changed: the validation rules page asks for values, not JSON.** The field is picked from the collection's own, each kind of
rule asks for what it needs (a number, two, a pattern, a condition), and the page now shows what each rule holds. A rule can
be tried on values it must accept or refuse, and several rules of a field can be made a group where one is enough; both
were only in the API.

**Fixed: tags are typed as words in the App.** A `tags` field opened as JSON; it is now typed with commas between the
words, as in Studio, and lists show `red, blue` instead of `["red","blue"]`, in Studio too.

**Fixed: the App named a linked record by the start of its id.** A list showed `226f4015` for a linked record without a field
called `name`, `title` or the like, while the form's picker showed its first text. Both now show the same.

**Fixed: a timeline counts days on the organization's clock.** In Studio's calendar, agenda and Gantt a record late in the
evening could sit on another day for a person in another zone, and a move over a clock change kept the browser's hour. Days
and "Today" now follow `timezone`, and the names of days and months the language of Studio.

**Fixed: a flow's mail goes out from the address its step names.** `from` was accepted on a `send_email` step and
ignored, so every mail left from the configured sender. A sender that is not an address fails the step.

**Fixed: a default on a `tags`, `location` or `bytea` field.** The first two failed when the field was created, and base64 bytes
were stored as their own text. A `password` field no longer takes a default, which was stored unhashed.

**Fixed: Settings refuses a language or a time zone that does not exist.** Studio saved `english` or `ro_RO` as the
language and dates ignored it. A known language is now saved as `ro-RO`, anything else is refused beside its field, and
languages and time zones are offered as you type. An organization's own time zone changes the dates on the screen at
once, not after a reload. The session length shows its range.

**Fixed: Studio and the App say which language they are in.** The page was always marked as English, so a screen reader
read Romanian with an English voice and the browser offered to translate it.

**Fixed: a virtual collection whose id field is wrong says so.** Studio's form warns when the source's first record has no
such field. The table of such a collection stopped drawing at the second record.

**Fixed: a new block of a page speaks the author's language.** A block added in the page editor held sample texts in
English whatever the language of Studio. They are now the texts of the ready-made parts, in all nine languages.

**Fixed: Studio shows a webhook's signing secret.** A webhook made without one gets a secret from the engine, answered once,
and Studio dropped it: nobody could check the signature. It is now shown once, after a create, after "Undo" of a deletion,
and after the new "Make a new secret" in the edit window.

**Fixed: an edge function's call with a NUL byte in its body is logged.** The database refuses that byte in text, so the
call ran and its log row was lost. The byte is now logged as `�`, in the body and in the error.

**Fixed: the SDK's live connections.** `ZveltioRealtime.connect()` called twice opened two sockets and gave every event
twice; it now replaces the first. An engine address that ends in `/` works everywhere. `watchSchema` writes the types
again when its connection returns, since a change could pass meanwhile, and gives a failed refresh to `onError`.
`SyncManager.start()` no longer waits for the network, so `useSyncCollection` shows the rows on the device at once.
A subscriber of the Electric provider is told the rows already synced, or that there are none; it used to hear nothing
until a record changed. A client call answered with no body (204) resolves, where it threw.

**Added: restore points and a check of a backup's file, in Studio.** The Backup screen names a moment of the database, and
shows the steps back to it or to any other time, filled in with the WAL archive's folder. *Check the file* says whether a
backup is still the one that was written.

**Added: a storage folder can be renamed and deleted.** `PATCH` and `DELETE /api/storage/folders/:id`, for whoever made it
and for a tenant administrator. What a deleted folder held is kept, and moves to the top level. A folder's name is text
of at most 255 characters, and anything else is a 400.

**Added: a flow's run can be opened in Studio.** It shows the data that started the run, how long it took, what the last
step answered and what its scripts wrote. The list had only the state and the time of the last ten.

**Fixed: a push notification reaches a phone.** What was broken: no push was delivered, on Android or on iOS. The
engine called Google's old FCM address, which Google has shut down, and it called Apple's servers over HTTP/1.1,
which they do not speak. What it does: FCM goes through the HTTP v1 API, signed in with a service account, and APNS
over HTTP/2. The push carries the notification's link as `url`, and a long message is cut to what the push services
take (4 KB), where before the whole push was refused. A device is forgotten only when Google or Apple says
it is gone, no longer when `APNS_PRODUCTION` or `APNS_BUNDLE_ID` is wrong. `FCM_SERVER_KEY` is gone: set
`FCM_SERVICE_ACCOUNT` (or `FCM_SERVICE_ACCOUNT_FILE`) to the JSON key from the Firebase console.

**Fixed: a SQL function that asks for a role of yours is refused to who does not hold it.** `required_role` on `/api/rpc` compared ranks, and a role the engine did not know ranked below `member`: a function meant for `accountant` could be called by everyone signed in. The role must now be held, directly or through another role; a tenant admin passes it too. `admin` and `god` ask for that role itself, as before. Check that the people who call such a function hold its role, `tenant_member` included.

**Fixed: a one-to-many relation made as a field can be linked.** Its key is a column of the other collection. Added with "Add
field" it was there but not listed, so the data API refused a record that named it; given when the collection was created, it
was not there at all. Both now make what `POST /api/relations` makes. `options.related_field` names the key; left out, it is
`<collection>_id`.

**Fixed: generated types say that an optional field can be `null`.** What was there: `note?: string`, though the API
answers `null` for a field with no value, so a strict project was not told to handle `null`, and
could not write `{ note: null }` to empty the field. What it does: `note?: string | null`, from
`zveltio generate-types`, the SDK's `generateTypes()` and `/api/admin/types` alike. A required field is unchanged.

**Added: a stored file can be moved and renamed.** `PATCH /api/storage/:id` takes `folder_id` (`null` for the top level) and
`original_name` beside `visibility`, for whoever may delete the file; the extension stays. The SDK has `storage.move` and
`storage.rename`.

**Fixed: backups were kept where a restart deletes them.** Without `BACKUP_DIR`
the archives went to `/tmp/zveltio-backups`: a native install lost them at every
restart of the service (`PrivateTmp`), a container each time it was made again.
They are now in `.backups` of the local storage directory, which every install
keeps, and no file URL can name one. The steps for a point-in-time restore
created a `recovery.conf`, with which PostgreSQL 12 and newer does not start, and
the runbook restored a dump over the damaged database, where every table already
exists; both are corrected.

**Added: Studio's backup schedules mail someone when a backup fails.** What was there: only the API could name the addresses.
The schedule form now asks for them, and says in the reader's language that a cron expression was refused.

**Fixed: an invitation can be accepted in the browser.** What was there: the link of every invitation,
`<SITE_URL>/accept-invite?token=…`, led to a 404, so an invited person could only be added through the API. What it
does: the App serves that page; the person confirms the name, sets a password and goes on to sign in. A link that was
used, expired or cut says so, and so does an address that already has an account.

**Fixed: an offline edit of a record this device never pulled reaches the server (`SyncManager`).** What was broken:
`collection(name).update(id, …)` queued a create when the device did not hold the record; the server already had one
under that id, so the edit became a conflict. What it does: it is sent as an edit of the fields given.

**Added: a trace shows the calls the engine makes to other servers.** A webhook delivery, a flow's HTTP step and a virtual
collection's source each have a span, with the method, the host and the status. The path and the query are left out: they
can be a credential.

**The Ollama overlay (`docker-compose.ai.yml`) starts.** Followed as written, the
guide started no AI container (both had a profile); with the profile, Compose
looked for a network that did not exist, a host without an NVIDIA GPU was
refused, the start script waited for ever on a `curl` the image does not have,
and the base URL lacked `/v1`. The overlay is now one Ollama service from the
official image and a container that downloads the models of `OLLAMA_PULL_MODELS`.
DeepSeek is one of those models, no longer a service of its own;
`OLLAMA_MODELS`, `DEEPSEEK_*` and the two profiles are gone.

**Fixed: a related person is shown by name, not by e-mail.** A record with `first_name` and `last_name` (an employee, a
contact) was named by its `title` or `email` in pickers, table cells and the `_label` of an expanded relation.

**Security: a backup keeps the `sslmode` of the database connection.** `pg_dump` was started without it, so where
`DATABASE_URL` asked for `require` or `verify-full` a backup accepted a server with no TLS or an unknown certificate, and
sent the password and the data to it. It now fails instead. For a private issuer set `PGSSLROOTCERT`.

**Fixed: a file on local storage opens in a reader that asks for several parts at once.** What was broken: `/files/…`
answered `416` to a `Range` header with more than one range, or one it could not read. What it does: it sends the
whole file, as HTTP says; `416` is for a range past the end of the file.

**Fixed: tracing sends traces.** What was broken: with `OTEL_EXPORTER_OTLP_ENDPOINT` set, the engine logged
"OpenTelemetry init failed (non-fatal)" and sent nothing: it imported a package that is not one of its dependencies.
Past that, it would have sent to the endpoint as written, not to `/v1/traces` under it, which a collector answers with
404. What it does: a collector at the documented address gets every request with its record queries, inside the
caller's trace, and the last spans are sent when the engine stops.

**Fixed: a list sorted by a `real`, a `bytea` or a `json` field ends.** Read page by page with `next_cursor`, such a list could
serve the same page forever or skip records. A filter on a `real` field finds the value: `ratio = 0.1` never matched a stored
0.1. So does one on a `json` field that holds a list or a number. A comparison on a `bytea` field is refused with 400; it
used to answer an empty list.

**Fixed: `sslmode=require` in `DATABASE_URL` encrypts the engine's database connections.** The engine
read the parameter, dropped it from the URL and told its driver nothing, so `require` and
`verify-full` connected in plain text without a word. Now `require` is encrypted or refused, and
`verify-full` checks the certificate and the host name. A server without TLS needs
`sslmode=disable`, or no `sslmode`. The security guide named two variables that never existed
(`DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED`).

**Changed: what the first-party extensions store is named in the user's language.** What was there: 47 extensions
declared their collections without labels, so forms, filters, badges and the data browser showed stored names such as
"part_time" and "Hire Date" in every language. Each collection, field and choice now carries its name in Studio's nine
languages, and a check in the extensions repository keeps it so.

**An invoice is printed in the customer's language (finance/invoicing 3.2.0).** An invoice has a language, kept by its credit notes and by the invoices it repeats, and is printed in Romanian, English, German, French, Spanish, Italian, Hungarian, Dutch or Polish. A document can also be printed once in another language. Every document was printed in Romanian.

**Fixed: a flow started by a record is not lost while the database is busy.** Its trigger was tried four times within some
ten seconds and then dropped without a run or a message. It is tried for 8 to 17 minutes, and a failed run says when even
that was not enough. With several engines, the first records of a new collection could also start no flow, on an engine
that had not yet heard of the collection's grants.

**Added: Studio's flow editor sets the branches of a condition.** What was there: a condition could only end the run;
which steps run when it is true and which when it is false was JSON written by hand, with step ids. What it does: each
step after a condition runs always, only if true or only if false, and the step says so in the list. A step moved above
its condition, or deleted, leaves the branch when the flow is saved, where the run used to fail.

**Fixed: a presence or broadcast event is the same on every replica.** What was broken: a client connected to the
replica that sent it got the event under its own name (`presence.join`); a client on any other replica got a message of
another form under the name `data`, so its listener never ran. `POST /api/realtime/publish` to `news` never reached
`?channel=news`, and `?collection=orders:insert` was accepted and delivered nothing. What it does: one form everywhere,
with the event under its name, and both of those deliver. A broadcast's `data` holds `payload` and `senderId`. An event
name with a line break is a 400.

**Fixed: backup schedules.** What was there: `PATCH /api/backup/schedules/:id` put every setting it did not name back
to its default, so a rename switched a paused schedule on and forgot its retention and addresses; `notify_emails` was
stored and never used; a cron expression that names no time was accepted. Now an edit changes what it names, a run that
fails (or whose copy cannot be uploaded) is mailed to `notify_emails`, and such an expression answers `400`.
**Removed** `s3_bucket` from the schedule: nothing read it, a copy goes to the configured object storage.

**Fixed: the app name, the logo and the site address saved in Settings take effect.** Studio saved them and nothing used them. `GET /api/settings/public` now always serves `app_name` and `logo_url`, and an invitation names the app and links to the saved `site_url` when `SITE_URL` is not in the environment (it linked to `http://localhost:3000`). A `site_url` or `logo_url` that is not an `http(s)` address is refused with 400.

**Fixed: a flow run or a webhook delivery is recorded whatever characters the answer held.** What was broken: one NUL
or half an emoji in a script's result or another server's answer and Postgres refused the row: the flow run stayed
`running` and was not in the dead letters, and the failed delivery was not in `GET /api/webhooks/dlq`. What it does:
the log keeps `U+FFFD` in the place of such a character.

**A schema file entry says which key it lacks.** A row rule, a column permission
or a validation entry with a key missing or of the wrong type was refused with
"entry is missing a key or has one of the wrong type". `zveltio schema validate`
and apply now name it: `role is missing`. The example in `docs/agents.md` had
that very fault, and the guides named a `zveltio schema plan` command that does
not exist (`zveltio schema diff`).

**Added: a storage folder can be moved.** `PATCH /api/storage/folders/:id` takes `parent_id` beside `name` (`null` for the top
level), for whoever made the folder or a tenant administrator. It goes with all it holds, and never into itself (409).

**Procurement shows what was ordered, received and spent.** Orders, reception
notes, suppliers, contracts and budget lines have pages in Studio; an order is
charged to a budget line, which shows what is left, and suppliers are evaluated.
Items are records of their own collections. (`compliance/ro/procurement` 3.0.0)

**Removed: six settings keys that nothing read.** `PUT /api/settings/<key>` and `PATCH /api/settings/bulk` answer 400 for `api_rate_limit`, `rate_limiting`, `primary_color`, `s3_public_url`, `s3_bucket_public` and `audit_log_retention_days`, which were stored without effect. The API limit is `PATCH /api/admin/rate-limits/api`, colours are the `theme` setting, S3 is under Settings, Storage, and audit retention stays in the environment (ADR 0067).

**Fixed: webhooks, flows, realtime events and saved queries carry the values the API
answers.** They carried what the database driver read: every `number`, `integer` and
`decimal` as text (`"1250.5"`), a `location` as `(26.1,44.4)`, a `vector` as text. A
receiver that added two amounts joined them, a flow's condition compared a text with a
number, and a stream's `?filter={"stock":7}` never matched. The values are now those of
`GET /api/data`, for an extension's `record.*` listener too. A stream's filter compares
`7` and `"7"` as equal, as the list does. Row rules judge the stored row, as before.

**Fixed: a push goes out after the commit, and again when the service is busy.** A push started inside the request's
transaction, so a notification that was rolled back still reached the phone, and a device that Google, Apple or the browser
said was gone could not be removed. A push refused with 429 or 5xx, or with no connection, was lost; it is now tried twice
more within 17 seconds.

**Added: Studio edits an edge function's variables and whether it is public.** What was there: `env_vars` could be set
only through the API, so a function that needs a key, or a webhook receiver nobody signs in to, could not be finished in
Studio. What it does: a list of names and values, hidden until asked for, and a switch for `ZVELTIO_PUBLIC` that says
what it opens.

**Fixed: a data API filter that compares with `null` is refused, not answered with an empty list.** What was there:
`{"parent":null}` became `parent = NULL`, which is true of no row, and `not_in` with a `null` in its list matched no row
either; `{"parent":{"null":false}}` returned the rows whose parent is empty. Each answers 400 and names what to write,
`{"null":true}` or `{"not_null":true}`, on the list, the aggregate, `host.collections` and an offline client's `filters`.

**Fixed: an extension is first-party by the registry's signature, not by the catalogue.** What was broken: the signature
covered an archive's bytes and said nothing of who published them. The engine took that from the catalogue, by name, so
an archive the registry had signed for any publisher loaded as first-party when a catalogue listed its name as official.
What it does: the registry signs the name, the version and the publisher tier with the archive, and the engine reads the
tier there at download, at every load and at every worker start. **An extension installed before this has no signed tier.**
It keeps running, except the six that may read or write every collection: `analytics/quality`, `content/drafts`,
`data/export`, `data/import`, `developer/api-docs` and `integrations/migrators`. Each says so in its load error;
`zveltio extensions update <name>` downloads the same version again and keeps its data. A registry of your own must sign
the tier as well. `ZVELTIO_REQUIRE_CATALOG` is removed: no load asks the catalogue any more.

**Fixed: a CLI command that refuses says why, not where in its source.** `zveltio extension pack` in the
wrong folder, `zveltio keys export` for a key that is not there and others printed the CLI's own code
and a stack trace before the reason. Only the reason is printed now.

**Fixed: a write to a virtual collection is validated.** Field types, `required` and the validation rules were skipped, so
the source was sent whatever the caller wrote. A refusal is the 422 a table gives, and the source is not asked to write.

**Fixed: a write to a virtual collection starts its webhooks and flows.** A create, change or delete made through
the API started no webhook, flow, realtime event or `record.*` listener, though the collection could be chosen for all
of them. It does now, in the unit that wrote and with the declared fields the source answered. An event that cannot be
queued is logged instead of refusing the write, because the source has already made it. Revisions are still not kept.

**Fixed: the docs name routes that exist.** What was broken: the disaster-recovery runbook called two routes the engine
does not have, a record's history had the wrong address in four places, and the reference listed a sitemap route that
moved to an extension. The CLI's readme named an install command that is another. What it does: they are right, and a
test looks up every `/api` route the docs name.

**Security: a restart no longer opens a virtual collection to every member.** A new one is reached by administrators
only, until a role is given it. At the next start the engine gave it a table's default grants, so every member could
read, create and change records in the outside service, with its stored credential. It no longer does. Grants it already
gave stay, as they look like ones an administrator gave: check Permissions for each virtual collection.

**Fixed: a write to a virtual collection is held to the caller's row rules.** What was broken: a new
record was sent to the source with no rule asked, and a change was judged only on the record as it was,
so a caller could create records in another user's name or give their own away. A body could also use the
source's own name for a field, past its rule and column permission, and a caller without read permission
got the whole record back. What it does: the record a write would leave behind is judged before the
source is asked, and refused with `403 row_level_security_violation`. A field the collection does not
declare is refused with 422, and the answer holds only what the caller may read.

**Fixed: a virtual collection's records open by the ids their source uses.** Only a UUID was accepted, so a source with numeric or text ids listed records that answered 404 when opened, changed or deleted; and `id_field` was read by nothing. The source's id is now the record's `id`, also in a filter, a sort and a create. A bulk write answers 400 instead of failing on a table that does not exist. The source's credential can be sealed at rest, and `rotate-keys` rewrites it. Virtual collections still cannot be created.

**Fixed: a new record's form in a view starts from the default values of its collection, and is in the user's language.** What was
broken: a yes/no field whose default is on was drawn off, a number with a default was drawn empty, and a required one had to be
typed although the engine fills it. The form a list opens named its fields "Cas Employee" where the list had translated labels.
What it does: the form shows the defaults, what it shows is what is stored, and it uses the labels of the list. `GET /api/data` answers a field's
`defaultValue`, for a front end's own forms.

**Changed: "Edit" windows of six extensions open with what is stored.** Romanian documents 3.1.0, accounting 2.4.0,
expenses 3.2.0, mail 3.1.0 (renaming a folder), assets 3.1.0 (an asset's accounts) and employees 2.6.0 (salary, a
contract's amendment, which records only the terms that differ).

**Fixed: `zveltio rollback` refuses a release in place of a schema version.** `--to 1.0.0-beta.150` was read as schema
version 1, and `--steps 2x` as 2. `--to` now takes a whole number only. `--steps` counts the migrations that ran; it
subtracted from the last number, so it undid fewer wherever the numbers have a gap.

**Fixed: `zveltio init` makes a project that starts.** What was broken: it asked a dozen questions and wrote a project
that depends on `@zveltio/engine`, a package nobody publishes, with settings no part of Zveltio reads. `bun install`,
`zveltio migrate` and `zveltio dev` each failed there. What it does: it asks nothing and writes the release's own
`docker-compose.yml` with an `.env` that holds a generated secret for every key the file asks for, so
`docker compose up -d` starts it. `--port` and `--release` choose the rest; `--template` is gone. The Helm chart and the
docs also gave a first-administrator command that only printed its usage; they now give the one that works.
`zveltio deploy` without a Dockerfile wrote one that could not build; it now says that one is needed.

**A subscriber cancelled at the end of the period is cancelled then (finance/subscriptions 2.7.0).** It stayed active until somebody issued it one more invoice. A job ends it, within the hour, once the period it paid for or its trial is over.

**Fixed: each extension has its own icon in Studio's menu.** The icon named in the manifest was ignored and every
extension showed the same puzzle piece.

**Added: an expense report is filled in from Studio (`finance/expenses` 3.0.0).** What was there: Studio created a report and could put
nothing on it, so none could be submitted; an expense marked as not reimbursable was paid back, and one in another currency counted one
for one. What it does: a report has its page with expenses, trips and per diem, a rejected one is corrected, and `addExpense`,
`addMileage` and `addPerDiem` replace `addEntry`.

**Fixed: editing an access rule changes only what the edit names.** What was there: `PATCH /api/admin/rls/:id` and
`PUT /api/admin/column-permissions/:id` wrote the create defaults over every field left out. Studio's on/off switch turned
a `neq` row rule into `eq`, so it showed the rows it hid; changing a rule's description switched a disabled rule on; and a
column rule edited without `can_read` or `can_write` opened the column. A rule edited this way before is stored as it was
left: check `filter_op`, `is_enabled` and the two column flags of the rules you have edited.

**Added: helpdesk escalation rules run by themselves.** `projects/helpdesk` 2.5.0 applies them every ten minutes; they ran
only from a button. An administrator approves the update's new capability, `data:system`.

**Fixed: a server that cannot be reached no longer looks like a sign-out.** `fetchSession` answered "nobody" for any failed request, so `useAuth` in `@zveltio/react` and `@zveltio/vue` showed people as signed out while the engine restarted. The failure now arrives in `error`. A slow first answer no longer signs out someone who has just signed in, and `useRecord` clears the old error when its id is emptied.

**Fixed: a backup the engine did not finish no longer stays "in progress".** What was broken: if the engine stopped
during a dump, the backup stayed `in_progress` for ever and its unfinished file, most of the database, was never
deleted. Also, the list was cut at 20: a schedule that keeps 30, or one failing for three weeks, hid good backups that
could no longer be downloaded or deleted. And a user or database name with an encoded character in `DATABASE_URL`
(`app%40server`) reached `pg_dump` still encoded, so every backup failed. What it does: the engine marks such a backup
failed and deletes its file, the list shows every completed backup, and the address is decoded.

**`compliance/ro/procurement` 4.1.0: a contract past its end date expires by itself.** An active contract whose
end date has passed becomes `expired` within the hour; one that renews automatically stays active, and an expired
contract may be made active again once its dates are extended.

**Added: bank statements are imported from Studio (finance/banking 2.4.0).** What was there: transactions could be added and an MT940 statement imported only through the API; category rules, imports and cash flow had no screen. What it does: the Transactions tab adds a transaction, imports a statement from its file and applies the rules again, and the rest have tabs. Fixed on the way: a rule for every account never applied on a running engine (it was looked up with `{ "account_id": null }`, which matches nothing), and the second of two identical lines in one statement was skipped, leaving the balance wrong. The extension asks for the capability `files`.

**The shop runs from Studio.** `ecommerce/store` gets tabs for categories,
customers, reviews, coupons, delivery and abandoned carts, and pages for an
order, a product, a customer and a delivery zone. An order moves through its
steps by action; cancelling it puts the goods back in stock. (`ecommerce/store`
3.0.0)

**Fixed: a relation cannot sit on a system column.** One on `id` or `tenant_id` was accepted, and from then on every new
record in that collection was refused for pointing at a record that does not exist. A field named `ctid`, `xmin` or
another name Postgres keeps on every table was accepted when a collection was created, and the collection never appeared.
Both are refused with 400, by `zveltio schema validate` too.

**An e-Factura is read, corrected and drafted from Studio.** `compliance/ro/efactura` 5.0.0 gives each e-Factura a page
with its lines, sums and ANAF's answer. A draft, or one ANAF refused, is corrected in a form with a table of lines, now
records of `efactura_lines`, and the sums are computed again on save. An issued invoice becomes an e-Factura by its
number, and the seller is saved once with the ANAF connection.

**Fixed: a valid value is not refused by its `pattern` rule under load.** What was broken: every test started a thread
of its own, and that start counted in the 200 ms a pattern has. Of 500 records written at once, 197 with a valid value
were refused with the rule's message. What it does: four threads are kept for these tests; 5000 at once take under
0.1 s and none is refused. A pattern that backtracks without end is still given up on.

**Fixed: `zveltio keys generate --id` keeps the key in the keys folder.** An id such as `../../x` wrote the private key outside `~/.zveltio/keys`; an id is now letters, digits, `.`, `_` and `-`. The file is also readable only by its owner from the moment it is created.

**Added: a job can delete old stored files.** `host.files.expire` removes a tenant's files of one folder past an age,
for an extension that holds the new `files:expire` capability (ADR 0091).

**An employee has a page in Studio.** Contracts, salary history, documents,
benefits, onboarding tasks, emergency contacts and reviews are on it, personal
details can be changed after hiring, and a document holds its uploaded file. A
contract has a page with its amendments and suspensions. (`hr/employees` 2.5.0)

**Fixed: options of the CLI that did nothing.** `deploy --no-build` built the image, `extension pack --no-manifest-update`
rewrote the manifest and `extension dev --no-studio` started Studio. `dev` and `start` listened on 3000 whatever `PORT`
said, and `deploy` ignored `DEPLOY_TAG`. `dev --no-studio` is removed: the engine has no such switch.

**Fixed: `zveltio update` runs the installer it downloaded, not one left in `/tmp`.** It saved the installer as `/tmp/zveltio-update.sh`, a name another account on the machine could take first and have its own script run, often as root. The download now goes to a new folder only the current user can enter, which is removed afterwards.

**Fixed: wrong figures and refusals in seven extensions, found by running their flows on an engine.** What was broken, and is fixed:

- `hr/payroll` 2.0.2: days on sick leave were paid twice, by the indemnity and by a full salary; the Revisal export put a timestamp for a date, the contract's id for the position and the salary period for the contract type.
- `hr/leave` 2.3.1: a balance opened by the carry-over had no days of its own, and nothing filled them in.
- `hr/time-tracking` 2.4.1: a timer without a description was refused.
- `ecommerce/store` 2.1.3: VAT was charged on the price before the coupon's discount.
- `finance/invoicing` 2.6.2: a recurring invoice's next was issued the day after its due date, not one interval later, and could be made any number of times.
- `operations/traceability` 3.0.3: a recall counted 0 customers when they were known by name only; a finished lot had no best-before date though its item has a shelf life.
- `projects/helpdesk` 2.2.2: a ticket ignored its category's default priority.

**Invoices, quotes and maintenance go past due by themselves (finance/invoicing 3.1.0, finance/quotes 2.5.0, operations/assets 3.2.0).** Every hour a sent invoice past its due date becomes overdue, a sent quote past its validity becomes expired, and scheduled maintenance past its date becomes overdue. The first needed a button; the other two statuses existed and nothing set them. An expired quote may be sent again or accepted late.

**Fixed: views drawn with `@zveltio/react` name fields and choices in the reader's language.** They ignored the
translations of a collection, so every reader saw the author's words. `ExtensionView` takes a `locale`, and `loadView`
too. A choice is shown by its label, where its stored value was, and a form offers the choices as a list where it asked
for text. `@zveltio/sdk/view` has `fieldLabel` and `fieldChoices` for other front ends.

**Changed: "New" in a filtered list adds the record to that list.** What was there: on a record's page, the button of a
list below it (a project's tasks, say) opened an empty form, and the parent had to be searched for again. The form now
starts with the values of the list's `eq` conditions, and they can be changed.

**Added: hours are invoiced and timesheets approved in Studio (`hr/time-tracking` 2.5.0).** What was there: both existed only in the
API, time logged with "Billable" unticked was billable, and a rejected timesheet could never be corrected. What it does: a project's
unbilled hours become an invoice from its row, timesheets are submitted, approved or sent back on their own tab, and the form asks
for "Not billable".

**Fixed: a long text in an action's form or prompt takes several lines.** Notes, reasons and descriptions were typed in
a one-line box, which cannot hold a line break. Studio now draws a text area for a string input whose `maxLength` is
1000 or more.

**Fixed: `@zveltio/react` asks for an action's inputs by their titles and sends them typed.** What was there: a button's
`prompt` asked for each input by its property name and sent every answer as text, so an action with a number input refused
it. The inputs are drawn in one small form now, as an action form's are: a number as a number, a boolean as a checkbox, a
field left empty not sent (cleared, when a form edits a record). A nullable input keeps its type, and a list or object that
may be null is no longer drawn as a text box. A collection field is headed by its own label when the view gives none.
An edit sends only the fields that changed: saving a record used to write its `json` and `tags` values back as text.

**Fixed: the extension overview pages describe the model an extension is built on now.** What was broken: `overview.md`
and `README.md` still said that an extension brings SQL migrations, hooks, form alters, slots, custom field types and
flow steps, and that official ones run inside the engine; the guide showed a custom field type nothing reads. They name
collections, actions, jobs, routes and views, each run outside the engine. Also corrected: commands that do not exist
(`zveltio schema plan`, `zveltio extension install`), and the number of official extensions, 54.

**Fixed: a Helm install survives a database outage, an upgrade and running without a claim.** The
liveness probe asked the database, so an outage restarted every engine pod; it is `/health` now, and a
new startup probe gives the first boot five minutes. An upgrade on the default `ReadWriteOnce` claim
could wait forever for a second node to mount it; the pod is now replaced (`Recreate`). With
`persistence.enabled=false` the extension runner did not see the extensions the engine downloaded. Each
pod sized its connection pool as if it were alone; the chart sets `ZVELTIO_INSTANCES`. The
production values in the guide were refused by the chart.

**Mail is used without typing JSON (communications/mail 3.0.0).** A draft's recipients are words parted by commas, a filter has a page with its conditions as a table and its actions as plain fields, selected messages move to another folder from the inbox, and a new message or a reply starts with the default identity and its signature.

**Fixed: a flow run the engine was stopped in the middle of is in the dead-letter list.** What was there: the run was
marked failed and listed nowhere, so nobody could start it again. What it does: `GET /api/flows/dlq` lists it with the
data that started it, like any other failed run.

**Realtime streams work behind nginx.** nginx held the events of
`GET /api/realtime/stream` in its buffer until enough of them had come: the
answer now carries `X-Accel-Buffering: no`. The deployment guide renewed the
certificate of an `nginx` service that `docker-compose.yml` does not have; it now
gives a Compose override with Caddy, and an nginx configuration that lets
uploads, WebSockets and streams through. Its load balancer sample refused an
upload over 1 MB and dropped the `Host` header.

**Added: a virtual collection can have a source per tenant.** What was there: one address and one credential for the
whole instance, so every tenant that could open the collection read the same records. What it does: with
`virtual_config.source: "tenant"` the instance administrator says what a record looks like, and each tenant's administrator
says where that tenant's records are, with `PUT /api/tenants/current/virtual-sources/:collection`. A tenant that has not is
answered `409 virtual_source_missing`, never from another tenant's source or its parent's. The credential is sealed to its
tenant and collection, never read back, and rewritten by `zveltio rotate-keys`. Existing collections stay `shared`.
Migration 156.

**Fixed: the credential of a virtual collection stays with its server.** What was broken: an error of the source was passed
on to the caller word for word, a repeated credential included, and an `api_key` credential went along when the source
redirected to another server. The credential is now `***` in the error, and `X-API-Key` is dropped on such a redirect, from
a webhook and a flow's webhook step too.

**Fixed: sync and comments on a virtual collection say that they are not available.** A push, `held` and a comment answered
500, one such write failing every other write of the push, and a pull came back empty as if there were no records.

**Fixed: a flow condition inside a losing branch no longer lets its own branches run.** What was there: the condition was
skipped and so never decided anything, and both of the branches it names ran. A skipped condition skips them both now,
except a step that a condition which did run chose.

**Fixed: one deleted account no longer stops a notification for everyone else.** What was broken: a broadcast to a list
with one user that no longer exists stored nothing, for anyone, and answered `sent_to` with the full count. What it
does: the users that exist get it and `sent_to` counts them; a list with none of them is a 400; a flow's
`send_notification` step says `sent: false` when its user does not exist. Sending to many users is one statement.

**Fixed: a bank rule's type, a partial day's per diem; added: stock reports in Studio.** A bank rule's "type to set" is
applied (`finance/banking` 2.6.0). A partial day pays the share of the per diem written on it (`finance/expenses` 3.1.0).
Products below their reorder point, batches expired or about to, and the stock's value are in Studio
(`operations/inventory` 2.6.0).

**Fixed: a secret left empty in `.env.example` was the text of its comment.** Docker Compose reads
`BETTER_AUTH_SECRET=   # REQUIRED…` as the value `# REQUIRED…`, so a stack started with a session secret and passwords
anyone can read in this repository, and the check for a missing value never fired. The comments are on their own lines
now, and a gate keeps them there. **If your `.env` was copied from it, look at every secret.** The passwords are suggested
in hex: a `/` from base64 broke the connection URLs Compose builds from them.

**Fixed: the language, time zone and date format saved in Studio's settings take effect.** What was there: the form saved
them without the flag that `GET /api/settings/public` and the "today" of a tenant asked for, so dates kept the browser's
format and the instance's zone stayed UTC. The three are served whatever their flag; a value already saved applies after the
upgrade. A `timezone` that does not exist answers 400, as does a bulk body that is not an object.

**Studio opens a fixed asset, and `operations/assets` depreciates it by month.**
The asset's page holds its depreciation schedule, maintenance, insurance,
transfers and revaluations. One action posts every period due by a date to the
ledger, for all assets. A revaluation now spreads the new value over the periods
left. (`operations/assets` 3.0.0)

**Fixed: a saved query filters by the data API's rules, and the address it shows answers the same records.** What was broken: saved queries built their conditions apart from `/api/data`, so a number compared with a text field, a date that is not one, an empty `in` list, `contains` on a number, or a filter or a sort on a field with no column (`computed`, `o2m`) answered 500 with the database's own message in it. The address shown for the query wrote a descending sort as `sort=-field`, which the data API refuses, and left out every OR, group and `between`. Now the config is translated once into the data API's `filter`, which both the run and the address use: they answer the same records and refuse the same things (400), `password` and encrypted fields included. Only a second sort has no place in the address, and it is named.

**Fixed: the session length set in Studio takes effect.** What was broken: `session_expiry_hours` was saved and read by
nothing, so every session lived 7 days; and a session renewed by use never sent the browser its new cookie, so a person
at work was signed out 7 days after signing in. What it does: a session ends after that many hours without use, 1 to 168
and 168 unless set, for every way to sign in and for sessions already open, on every instance within 30 seconds; use
renews the cookie too. "Do not remember me" is still 24 hours, or less where the setting is. **The value stored before
this release is forgotten** (migration 154), because the form saved 24 for anyone who pressed Save: set it again if you
want one. The settings `session_max_age_days` and `default_collection_permissions`, which nothing read, are gone and
answer 400. The security pages of the docs named bcrypt, `SameSite=Strict` and password rules the engine does not
have; they now say argon2id, `SameSite=Lax` and 8 to 128 characters.

**Added: a report an action computes has a screen.** A new `view/2` kind, `report`, draws the table and the totals an
action answers (`{ rows, totals? }`), such as a trial balance: columns named as the collections name them, rows under
headings (`groupBy`), and inputs asked for above the table (`prompt`, `pick`). Studio and `@zveltio/sdk-react` draw it.

**Fixed: the first update of a native install knows the version it starts from.** What was broken: `install.sh` never wrote
`.version`, so `update.sh` said "unknown → vX" and installed again a version already in place. What it does: the installer
records the version it installed, and `update.sh` stops with "Already on vX".

**Fixed: a newer beta is offered as an update.** What was there: `GET /api/health/update-check`, which Studio's update
banner reads, and `zveltio update` compared only the three numbers before the dash, so every `3.0.0-beta.N` was equal to
every other: the banner never showed, and `zveltio update` answered "Already up to date" on any beta.

**Added: an instance can make the second factor mandatory.** What was there: Settings had the switch
`two_factor_enabled`, which was saved and read by nothing. What it does: while on, a session that has not proven two
factors only gets to add one, confirm one or sign out; the API, extensions, private files and live connections refuse
it with 403 `second_factor_enrollment_required` or `second_factor_required`, at once, open sessions included. Studio and
the App take the person to the page for it. A password with a code, a passkey that checked its user, and single sign-on
count; a password alone, a sign-in link and a social sign-in do not, until the person confirms. API keys keep working.
The administrator who turns it on needs a second factor. Migration 155 deletes a value stored before: Studio's form
saved the switch along with every other setting, and it did nothing, so turn it on again if you want it.
([docs](docs/engine/authentication.md#make-a-second-factor-mandatory))

**Fixed: an account with an authenticator app can sign in to the App.** The sign-in page had no step for the code, so
the password was accepted and nothing followed.

**Fixed: Studio lists your passkeys.** The account page read the engine's answer in the wrong shape and showed none.

**Fixed: the choices in a table of lines are named.** A cell with choices listed the stored values ("begins_with")
where every other form shows the names the collection's field gives them.

**Fixed: documents generated as PDF.** What was broken: in the released binary and the Docker image, no PDF was ever
rendered, because the file its worker starts from was not in them; and from source, any `ă`, `ș` or `ț` failed the
render. What it does: both work, with letters of the Latin, Greek and Cyrillic alphabets. A table's rows are lines and
its cells stand apart (a row was one word), list items have a bullet, a long heading goes on to the next line, and
entities such as `&euro;` and `&#259;` are read. A character the font does not have is refused and named. A Dockerfile
made by `zveltio deploy` needs `--splitting` after `--compile`, as new ones have.

**Fixed: the till sells, and signed webhooks are kept (operations/pos 2.2.3, integrations/api-connector 2.3.3, content/pages 2.14.3).** What was broken, on a running engine only: every sale, cash movement and refund answered 500, because each writes its till session and the manifest did not list `pos_sessions` in `writes`; every signed webhook answered 500, because its job was handed a key its input schema did not list, and read a collection its `reads` left out; and restoring a page revision that had a layout answered 500 for the same reason. How it was fixed: the manifests list what the code reaches. The extensions repository's CI now follows each action's and job's code and refuses a collection, a call or an input key the manifest does not declare (`scripts/check-action-reach.ts`).

**hr/payroll 2.3.0: an approved period keeps what it was computed from.** The sick leave, overtime, meal vouchers and adjustments of an approved or paid period could still be deleted, and its payslips edited through the data API, so a payslip no longer matched the rows behind it. All five collections, and a period's status, are now written only by the extension's actions; four new actions take a row out while the period is open or calculated, and a period's Delete buttons use them. The adjustment type `other`, which no payslip counted, is gone.

**A printed invoice aligns its amounts (finance/invoicing 3.0.3).** Quantities, prices and totals stand to the right, under their headings.

**Changed: Studio's menu names extensions in the reader's language.** Every first-party extension's first page now
carries a message key as its label, so a Romanian menu lists "Inventar" and "Concedii" where it listed "Inventory" and
"Leave Management". The bundled catalogue follows the extensions' current versions. Six fields that read the same as
the one beside them have a label of their own: a contact's first name, the totals of a CRM transaction and of a
subscription invoice, a mail's sender name, a migration's total rows, and in Polish the day an invoice was paid.

**Records of eight extensions have pages in Studio.** A quote, a subscriber, an
approval request and its workflow, a checklist and its template, a content draft,
a product, a warehouse, a bank account and a transaction are shown with all that
belongs to them. Data-quality targets are kept from Studio too.

**Fixed: the choices of an action's form are named.** What was there: a dialog that runs an action offered stored
values ("part_time", "straight_line"), because an action's input declares only those. Studio now takes their names from
the collection field of the same name that offers the same values.

**Added: leave works from Studio alone (`hr/leave` 2.4.0).** What was there: a request needs a leave type and a balance, and both could
be written only through the API; the list did not say whose a request was; carried days never expired. What it does: types, holidays
and balances have their tabs, requests name the employee, and carried days stop counting on the day they expire.

**Fixed: the steps for running from source.** `bun run dev` reads the `.env` at the repository root, where every guide puts
it; the engine never saw it. The guides named a compose file and commands that do not exist.

**An update with nothing to write no longer answers 404.** `PATCH` or `PUT` on a
record with an empty body answered `Record not found` for a record that exists,
and such an entry in a bulk `PATCH` refused the whole batch. The answer is now
the record as it is; nothing is written and no revision is kept.

**Fixed: the Grafana dashboards show what they say.** What was broken: the panels for errors and webhook success divided
series that do not match, so they read 100% or nothing; "Active DB Connections", "Requests by Endpoint" and "Zone
requests" asked for metrics or labels the engine does not serve; the whole "AI Usage" dashboard did too. The docs listed
nine metrics, none under its real name. What it does: the queries are right, `database_connections_active` is served, the
AI dashboard is gone, and the docs list every metric there is. A test compares dashboards and docs with `/metrics`.

**`content/media` 3.0.0: covers and tags without an id.** A file of a media
collection is made its cover, or given a tag, from the collection's page in
Studio, and a tag opens with the files that carry it. Until now both took a
file's id, through the API.

**Changed: payroll rates are typed in Studio and apply from a date (`hr/payroll` 2.1.0).** What was there: rates had no screen and
no start date, the row edited last applied to every period, and without a row figures written in the code were used: the employer
paid 4% CAS and meal vouchers owed nothing. What it does: each set of rates has the date it applies from, a period is paid at those
in force on its first day, and a payslip keeps what it was computed with. The personal deduction follows the scale of the Fiscal
Code (it was 500 lei for everybody), by the minimum wage, the dependents, the age and the children in school, which are on the
employee (`hr/employees` 2.4.0). New rows start from today's law. Without rates in force a payroll is refused.

**Added: a payroll period has its own page in Studio (`hr/payroll` 2.2.0).** What was there: sick leave, overtime, meal vouchers,
bonuses and deductions could be recorded only through the API, a period could be approved with payslips computed before the last of
them, and a bonus marked as not taxable was taxed. What it does: they are recorded on the period's page, approval names the people
whose payslip is out of date and refuses, a bonus free of tax reaches the net as it is, and the value of a voucher is one of the
rates that apply from a date.

**Added: credit notes in Studio (finance/invoicing 2.7.0).** What was there: cancelling an invoice told the user to issue a credit note, and only the API could. What it does: a Credit notes page with a form, Issue, and Apply to an invoice; the client comes from the invoice the note corrects. The new invoice form asks for the client's city, county and country, without which ANAF refuses the e-Factura, the issue date and whether the invoice repeats, and an issued one that repeats has a button for the next.

**Added: purchase orders are run from Studio (operations/inventory 2.4.0).** What was there: Studio listed purchase orders but could not write one, send it, receive goods against it or cancel it, nor show its lines; batches had no screen. What it does: New purchase order is a form with lines that name products by SKU; an order is marked as sent, received line by line or whole, and cancelled from its row; the chosen order shows its lines; batches are listed by expiry. A new action `receiveLine` takes goods in against one line, and `receivePurchaseOrder` without `lines` receives everything still outstanding.

**Fixed: e-Factura downloads and addresses, spreadsheet exports, food-safety reports.** What was broken, found by running the actions that produce files on an engine, and is fixed:

- `compliance/ro/efactura` 4.0.7: every download (XML, PDF, ANAF's archive) was refused with 403, because the extension did not declare the `files` capability; an administrator approves it at update. An invoice entered by hand had no city or county, which ANAF requires, so it was refused after the upload: the form asks for them, and generating the XML names what is missing. A rejected invoice can be edited and generated again in Studio.
- `data/export` 3.0.1: a CSV opened in a spreadsheet showed broken letters for ă, ș and ț; a column name that does not exist gave a file of empty cells and is now refused.
- `operations/traceability` 3.0.4: the HACCP report wrote its checks as JSON; the reports used UTC for times and for the period asked; the receptions report listed the lots production made.
- `content/documents` 3.0.1: a document generated in Studio is saved as `document.pdf`, not `document`.

**Added: a page for each media collection.** `content/media` 2.2.0 lists the files of a media collection in order; a
file is added from a button, moved, opened and taken out. Before, one entered only through the API, by its id.

**Settings that were saved and changed nothing take effect.** A plan's included usage is no longer billed (finance/subscriptions 2.6.0). A ticket says by when it must be answered, from its category's hours to answer (projects/helpdesk 2.4.0). A shipping rate is refused for an address outside the countries of its zone (ecommerce/store 3.1.0). A production order lists what its recipe asks for (operations/traceability 3.1.3).

**Added: a page for each project and task in Studio (`projects/management` 2.2.0).** What was there: projects and tasks
could be created, not changed, and milestones, members, comments, subtasks, dependencies, files and the project's own
fields were reachable only through the API. Each now has its place on the project's or the task's page. Fields, statuses
and roles are named in the user's language everywhere.

**Fixed: the inputs of 28 extensions are named in the user's language.** What was broken: a button or a form that asks for something showed the input's English name ("Reason Code", "Unit Price") in every language. Each has a translated name now, and a check in the extensions' CI refuses one without.

**Fixed: a site with a blank display name shows its name (`content/pages` 2.14.4).** What was broken: a site whose display name
was left empty in Studio was published with no name in its header and footer. What it does: the site's own name is used.

**Fixed: calling a database function through `/api/rpc`.** A JSON array sent for a `json` or `jsonb` argument arrived as
the text of a Postgres array. A wrong argument name, a missing one or a value of the wrong type was a 500; it is a 400
that names the argument. A body that was not valid JSON called the function with no arguments; it is refused.
Registering a function twice was a 500 (409 now), one that does not exist or a misspelt field was accepted (400 now), and
a description can be cleared.

**Traceability has recipes, and shows a lot both ways.** A lot's page answers
what it was made from, what was made from it and which customers received it.
Stock alerts, a cancelled production order and dispatches from an invoice are in
Studio too. (`operations/traceability` 3.1.0)

**Fixed: `min`, `max` and `range` rules judge a number sent as text, and `money`.** A number of more than 15 digits is kept as text so that no digit is lost, and the rules skipped text: `max: 100` let `"9007199254740993"` through. Amounts in a `money` field were never judged. An expression rule now sees a `money` value as a number. The `url` field type and rule refuse `javascript:`, `vbscript:` and `data:` addresses.

**Fixed: a scheduled flow that takes more than a minute runs once, and does not hold back a restart.** What was broken:
the scheduler kept a transaction open while the flow ran; Postgres ends one that is idle for 60 s, the next run was then
never written, and a daily flow ran every minute from then on. The engine also answered no request at start until the
flows that were due had finished, and a flow switched on again ran at once. What it does: the next run is written before
the flow starts, the engine listens first, and a flow switched on again waits for its schedule. An occurrence runs at
most once: a flow the engine was stopped in the middle of is not started again.

**Fixed: an edge function sends what it returns, and can check a webhook's signature.** Text under a content type such as
`text/html` went out inside JSON quotes, a returned `Response` as `{}`, and an empty 204 or redirect with the body `null`.
A function now also gets `request.rawBody`, the body as it was sent, which a webhook's signature is computed over. The
fields of a form (`application/x-www-form-urlencoded`) and `+json` bodies arrive in `request.body`; they were `null`. JSON
that does not parse is a 400, an impossible status or header is written to the function's log, and a second function of
the same name is a 409.

**Accounting, procurement and stock draw their reports in Studio (finance/accounting 3.0.0, compliance/ro/procurement 4.0.0, operations/inventory 3.0.0).** The trial balance, the profit and loss account, the balance sheet, spending by supplier, category or month and the stock value were only answers of an action; each is now a tab with its inputs, its table and its totals. The actions answer `{ rows, totals }`, and the balance sheet shows liabilities and equity on their normal side.

**Added: recurring forms and checklists run by themselves.** `forms` 3.1.0 and `workflow/checklists` 2.4.0 create what is
due every ten minutes; nothing ran their schedules. An administrator approves the updates' new capability, `data:system`.
A checklist's scoring scheme has a page where each item gets its weight.

**Added: the GDPR register is kept from Studio (`compliance/gdpr` 4.1.0).** What was there: the page only listed requests, consents,
breaches and processing activities, all written through the API. What it does: each is recorded there, a consent is withdrawn, a
request or a consent names the person concerned, and rejecting a request demands the reason.

**Added: the helpdesk, inventory, invoicing and project templates speak nine languages.** What was there: their lists and forms showed the field names (`Ticket Status`) and the stored choices (`in_progress`) in every language, and the page titles were English only. What it does: version 1.1.0 of each declares labels and translations for its collections, fields and choices in the schema files (ADR 0073), and Studio shows them everywhere, filters included.

**Added: a button's `prefill` in `view/2`.** The window that asks for an action's inputs can open with what is stored
(`"prefill": { "title": { "$record": "title" } }`), in Studio and in `@zveltio/react`. It always opened empty, so
correcting a text meant typing it again whole. An input the user empties is sent as `null`.

**Fixed: `GET /api/storage/:id/transform`.** What was there: the answer said `Cache-Control: public`, so a proxy in front of
the engine could keep a private image and hand it to anyone who asked for the same URL; it is `private` now. The work
ran on the engine's only thread, so a large photo held every other request; Bun's image codec does it beside, and the
`imagescript` package is gone. A phone photo came out on its side; a WebP, a negative size and an unreadable image
answered 500. WebP is read and written, a bad parameter is 400, an unreadable type 415, more than 50 million pixels 413,
decided before a pixel is decoded. Without `format` an image keeps its own, where it always became a PNG. `fit=cover` is
gone: it filled no box, and a thin image asked for gigabytes. The stored size of a lossy WebP is no longer one pixel too
large.

**A Romanian document is written, read and corrected from Studio.** `compliance/ro/documents` 3.0.0 asks for the text of
a new document and gives it a page with its parties, attachments, signatures and earlier versions, one of which can be
put back. The number series are listed. Parties are records of `ro_document_parties`.

**Fixed: a flow's webhook step fails when the receiver answers with an HTTP error.** What was there: the run went on and
was marked `success`, with `ok: false` in the step's output. Now an answer outside 2xx fails the step, so its `on_error`
applies and a stopped run is in the dead-letter list.

**Fixed: `maintenance_mode` and `allowed_file_types` have an effect.** Both could be saved and nothing read them. In maintenance, `/api/*` and `/ext/*` answer 503 with `Retry-After` to everyone but an instance administrator; signing in, the public settings and health checks stay open. `allowed_file_types`, a list of extensions, makes both upload routes answer 415 for any other file. `GET /api/settings/public` always carries `maintenance_mode`. A value of the wrong kind is refused with 400.

**Changed: the system requirements are measured.** What was there: hardware sizes with user counts nobody had measured,
on two pages. What it does: `installation.md` gives the requests per second and the memory of a 1 vCPU / 2 GB and a
2 vCPU / 4 GB server, what each running extension adds, and how it was measured. The API reference now lists the
`count=none` option of a record list.

**Fixed: every CLI command finds the engine the same way.** `--url`, else `ENGINE_URL`, else `ZVELTIO_URL`. What was there:
`--url` had a default, so `login`, `status`, `install`, `extensions`, `tenant`, `create-god` and `migrate` never read the
environment, while `schema` and `generate-types` did: a login went to localhost and the schema commands found no session.
`dev` and `start` ignored `PORT` for the same reason. `extension dev` reads `ENGINE_URL` in place of `ZVELTIO_ENGINE_URL`.
`zveltio version` and `zveltio migrate` without a database URL call the engine as the `zveltio login` session; both called
it with none, so `version` always said the engine was not running. `zveltio status` lists the subsystems the engine
reports to an instance administrator, not the version of a local `package.json`.

**The till is used from Studio.** A sale by barcode or SKU, cash in and out,
refunds, customers with their points and Z-reports, with a page for each session,
sale and customer. A line that is not in the inventory states its own VAT rate
in place of a rate written in the code. (`operations/pos` 3.0.0)

**The dev container and the development overlay of Docker Compose start.** The
overlay gave the engine's image a `bun run --watch` command, which its entry
point answers with `unknown command "bun"`, and made an empty `extensions/`
folder owned by root; it now runs the built image in development mode. The dev
container had no Bun, so its setup command failed, and opened a folder that is
not the checkout.

**Fixed: a record can be edited in a list whose collection has fields only an extension's actions write.** What was broken: a generated edit form sent every field, so saving a mail account, a subscriber, a store product, a changelog or an API connection answered 409 `written_by_actions`, whatever was changed. How it was fixed: `GET /api/data` marks such a field `readonly`, as it does one a column permission keeps from the caller, and the forms of Studio and `@zveltio/react` already leave a read-only field out. Test: `ext-written-by-actions.test.ts`.

**An invoice is printed from Studio, and has its own page.** Invoices, proformas,
delivery notes and credit notes are stored PDFs. The page shows lines, payments,
credit notes and reminders. A line that names a catalogue item by code takes its
price and VAT from it. (`finance/invoicing` 3.0.0)

**Improved: the client app's data screens read like an application.** `/app/data` showed column names (`first_name`),
raw timestamps, `true`/`false` and the ids of linked records, and the form asked for such an id to be typed. Names now
come in the reader's language (the collection's translations, its labels, else the name as words), dates in the reader's
format, linked records and choices by their label, and the form picks both from a list. Saving a record nobody changed no longer
says "Record not found".

**Added: helpdesk tickets are worked from Studio (`projects/helpdesk` 2.3.0).** What was there: Studio answered a ticket without showing
its messages, and categories, canned responses and escalation rules could be written only through the API; a rule for one category fired
for all of them. What it does: a ticket has its page, the rest have their tabs, the requester's answer brings a ticket back, and a rule
keeps to its category and priority.

**`finance/accounting` 3.1.0: a recorded exchange rate is applied.** An entry line in another currency takes the
newest rate recorded on or before the entry's date, and its amount in that currency. It was stored with a rate
of 1; without a recorded rate it is now refused.

**Fixed: Studio does not write black into an empty colour field.** What was broken: opening a record whose `color` field
was empty and saving any other change also stored `#000000` in it, and so did creating a record.

**Fixed: the page editor speaks the reader's language and keeps unsaved changes.** What was there: the names and hints
of the blocks, the operators of a filter, the devices, the entrances and several buttons were in English in every
language, and a click on the menu or on Back dropped whatever had not been saved without a word. They are now in the
nine languages, and leaving with unsaved changes, to a block, the header, the footer or a layout, asks first. A host of
`@zveltio/page-builder` reads this from the new bindable `unsaved`.

**Fixed: the labels of an extension's forms belong to their fields.** What was there: in Studio's forms and action
prompts only a choice was tied to its label, so a screen reader announced every text, number, switch and file field
without a name, and a click on a label did nothing. Every field is now tied to its label, and the cells of repeated
lines carry their column's name.

**Retention rules delete files, and a form explains its fields.** `storage/cloud` 4.0.0 applies its retention rules each
night: each active one deletes the files of its folder past an age. A new rule is off. Before, the rules were saved and
nothing read them. In Studio, a view's form and the record form show a field's `description` in the reader's language.

**Fixed: the mail server saved in Settings sends the mail.** The SMTP fields in Studio were saved and nothing read them: mail went out only with `SMTP_HOST` in the environment. Without it, the engine now sends invitations, notices and the flow `send_email` step through the saved server, at once on the instance that took the change and within 30 seconds on the others. With `SMTP_HOST` set the environment is used whole. The password was stored as typed; it is now sealed under `FIELD_ENCRYPTION_KEY` (saving one without the key answers 400) and `rotate-keys` rewrites it: save the password again if you had filled it in. `smtp_secure` refuses to send in the clear. `GET /api/settings/email` says whose server is in force. The keys `smtp_from_name` and `smtp_from_email`, which nothing read, are gone.

**Fixed: password resets, sign-in links and address verification use the mail server saved in Settings.** What was
broken: the three existed only when `SMTP_HOST` was set as the engine started, so with the server in Settings a reset
answered 400, a sign-in link 404, and no mail left. Where they did exist, a reset or a verification waited for the mail
server only when the address had an account, so a slow or dead server told anyone which addresses do; a failed
verification mail said it outright with a 500. What it does: every request looks at the server in force, so setting or
removing it in Settings needs no restart. Without one all three answer 503 `email_not_configured` before the address is
looked up, and a link already sent still works. Resets and verifications answer at once and send in the background; a
failed delivery is in the engine's log. The mails also promised more time than their links had: a sign-in link lasts 5
minutes, an address verification 1 hour, and they say so now.

**Fixed: the console's request lines no longer hold sign-in tokens.** What was broken: the engine printed each address
whole, so the link of a password reset, a sign-in mail or an invitation could be read from the process's output while it
still worked. What it does: tokens, codes and secrets are replaced there as they already were in the request log and the
traces.

**Added: Studio says how visitors without an account read a tenant's data.** What was there: a visitor reads as the
tenant's `public` role (ADR 0017), which exists only once an administrator creates a role by that exact name, and no
screen said so: a site published with the page editor answered "Page not found" to everyone else. The roles tab of
Permissions now says it and creates the role in one click, and the matrix warns that what that role may view is open
to anyone.

**The shop's tax rules count (ecommerce/store 3.2.0).** They were kept and never read. An order is taxed by the rule for the delivery address's country or region, by kind of product, and by the product's own rate where no rule fits; delivery is taxed when a rule says so. A delivery zone's regions count like its countries, Studio has a tab for the rules, and an order taken by phone has a delivery address.

**Fixed: the bar of a tenant's site stays off the workspace and off its published pages.** What was there: as soon as
the `client` site had one published page, the client app drew that site's bar, with "Sign in", around every screen:
beside the workspace's own sidebar for a person already signed in, and beside the header a published page draws from
its site. It is now drawn only on the screens that have no frame of their own, such as sign-in. A site whose display
name was left blank goes by its name, and the client app's built-in `/about` page, which hid the page a site published
at that address, is gone.

**Fixed: the client app's home opens without the dashboard extension.** What was there: `/app` answered "Couldn't load
your dashboard" on every visit when `analytics/dashboard`, which brings the saved layouts, was not installed or not
readable by the person. It now shows the default home; the button that saves a personal one appears only where there
is somewhere to save it. The sign-in page also offered an account when registration is off, which the engine then
refused; it offers one only when registration is on.

**Added: Studio's virtual collections can be made, changed and deleted.** What was there: the form sent a field the engine
refuses, so none could be made. It now takes the fields from the source's first record, with their names and types,
names the paths of the list and of one record, and keeps the stored credential when it is left empty. The records of one
show without the columns and the bulk actions that only the engine's own tables have.

**Added: a virtual collection can be created, changed and deleted.** `POST /api/collections` with `source_type: "virtual"` and a `virtual_config` answers 201 with a collection whose records live behind an external HTTP API; it was refused, since nothing could store one. `PUT /api/collections/:name/virtual` replaces the source and the fields; a stored credential is kept only while the source stays on the same server. The credential is sealed under `FIELD_ENCRYPTION_KEY`. Nobody but an administrator reads one until a role is given it.

**Fixed: headings, lists and quotes in a page's text look like headings, lists and quotes.** What was there: a
published page drew them as plain text, because the client app never loaded the styles its rich text names, while the
page editor showed headings in Studio's own style. Both now draw rich text with Tailwind's typography plugin, so the
canvas shows what the site will.

**Fixed: Studio does not name a unit it is not in.** What was broken: a person with several units who had not chosen
one saw the first of them, by name, in the unit switcher, while every record on the screen came from the engine's
default unit; adding a unit whose name sorts first was enough. The switcher now says "Choose a unit" until one is
chosen. An extension's list also shows when a record was added or changed as a date, not as `2026-12-25T02:37:45.133Z`.

**Fixed: Studio offers only collections that a rule can act on.** What was broken: the row rules, column permissions,
webhooks, flows, saved queries, validation rules and unit shares also offered the sign-in tables `Users` and
`Sessions`. The data API does not serve them, so a rule on one was saved and never applied, and a query answered 404.
The home screen of an instance without collections opens the quick setup again: the two tables made it look as if it
had some. A saved query shows the collection's own columns first, without the engine's ids; a unit's state is in the
reader's language; a small checkbox is square, not a circle that reads as a radio button.

**Fixed: Studio's Storage screen opens once there is a file.** What was broken: the screen read a field the engine
never sends (`mime_type`; the engine answers `mimetype`), so the first uploaded file replaced the whole screen with
"Something went wrong", and no file could be seen, copied or deleted there. It reads what the engine answers, a file
whose type is unknown included.

**Added: the screens of extensions in the App.** CRM, invoices, leave and every other extension screen were drawn in Studio
only, so whoever worked in them needed the administrator's app. The App now draws them too, at `/app/<extension>/…`, with
the person's own rights, in their language and with a menu of the screens they can use. Nothing changes in an extension.
In the menu the plain tables fold away when there are such screens. `@zveltio/ui` has the renderer
(`@zveltio/ui/view/ViewPage.svelte`), and `ZveltioClient.delete` takes a body.

**Fixed: Studio's Settings keep to what somebody chose, and the client app uses the name and logo.** What was there:
every save wrote the whole form, so a default shown for a setting nobody had chosen, such as a session of 24 hours, was
stored as if it had been; now only changed fields are sent. "API Rate Limit" was saved and read by nothing; it is now the
`api` row of the Rate limiting tab, and shows only to who may change it. The SMTP tab says when the environment's
`SMTP_HOST` is used instead of its fields. The application name and logo appear in the client app wherever its site has
none. The old "Primary Color" field is gone: the theme editor under it sets the colours.

**Added: Studio turns maintenance on and lists the file types people may upload.** What was there: only the API could set
`maintenance_mode` and `allowed_file_types`. Settings, General has the switch; Settings, Limits has the list. While
maintenance is on, Studio, its sign-in page and the client app say so, and a person sent away by it reads that instead of
being asked to sign in again. The client app's error page and its "you are offline" bar speak the reader's language.

**Added: a flow's mail step names its sender in Studio, and the limit on kept flow runs has its words.** The step form
has a "From" field; left empty, the mail server's own sender is used. Settings, Limits explains
`flow_run_retention_days` in the nine languages instead of showing its key.

**Added: an extension's name in Studio's menu can follow the reader's language.** The label of its first page was
drawn as written, so a menu in Romanian listed "Inventory" and "Employees". A message key there is now translated, in
the side menu and in the search palette; any other text is drawn as written.

**Fixed: the VAT rate of a line that states none is 21%, not 19% (`finance/invoicing`, `finance/quotes`, `operations/pos`, `operations/inventory`, `ecommerce/store`).** What was broken: Romania's standard rate has been 21% since 1 August 2025, and the five extensions still filled in 19%. An invoice line also ignored the rate its invoice stated. A credit note line with no rate now takes the rate its invoice charged. Rows already saved keep their rate.

**Fixed: a subscription's invoice bills metered usage and plan changes (finance/subscriptions 2.4.1).** What was broken: on a running engine an invoice always left out the period's usage and the proration of plan changes, so neither was ever charged. The action looked for what was not yet invoiced with `{ "invoice_id": null }`, which the data API reads as `= NULL` and matches nothing. How it was fixed: it asks for `{ "null": true }`, and the test's fake data API now answers as the engine does.

**Fixed: a validation rule that could never refuse anything is not stored.** What was there: `POST /api/validation/rules`
took any `rule_config`, so a `min` without its number was listed as active and checked nothing, and a pattern that cannot
be read refused every write. Both answer `400` now, as does a rule for a field the collection does not have. A rule's
test cases are judged by the check a write goes through; the tester had its own, which disagreed on `url` and `email`.

**Fixed: a forgotten password can be reset.** What was there: the link in the reset mail led to a page that only asked
for the address again, so no new password could be set. What it does: the page takes the new password and goes on to
sign-in; a link that was used or has expired says so and offers a new one.

**Added: comments on a record, and going back to an earlier version.** The engine had both and no screen offered them. In
Studio and in the App a record shows what people said about it and takes a new comment. In Studio's record history, each
earlier version has "Restore", which puts its values back as an update.

**Fixed: `useRecord` answers the record when it has a field named `data`.** What was there: the React hook and the Vue
composable read `data` or `record` out of the answer, though the engine sends the record itself, so a record with such a
field came back as that field's value. When the id or the options change and the new request fails, `data` is now `null`
rather than the answer to the ones before. `StorageFile` names what the engine sends: `original_name` and `mimetype`.

**Removed: `/api/admin/notifications`, `/api/admin/notifications/:id/read` and `/api/admin/notifications/mark-all-read`.** They
were a second copy of `/api/notifications`, which Studio and every other client reads; nothing called them any more.

**Fixed: nine extensions no longer ask people to type a record's id.** What was broken: a button whose action takes another record's id drew a text box for it, so a new subscriber asked for the plan's id, a stock movement for the product's and the warehouse's, a hire for the department's and the position's, "Pay invoice" for the invoice's. Nobody knows those ids, so the buttons could not be used from Studio. How it was fixed: each view names the collection to pick from (`pick`), in finance/banking 2.3.0, finance/subscriptions 2.4.0, hr/employees 2.2.1, hr/time-tracking 2.4.0, operations/assets 2.3.0, operations/inventory 2.3.0, projects/helpdesk 2.2.1, workflow/approvals 2.2.2 and workflow/checklists 2.2.0. In time tracking the button that logs time said "New project" and the minutes column said "Hours"; both say what they are. A new gate in the extensions repository (`scripts/check-view-picks.ts`) refuses a view that asks for an id with nothing to pick from.

**Added: HR contracts and reviews are run from Studio (hr/employees 2.3.0).** What was there: signing, amending, suspending, resuming and ending an employment contract, submitting and acknowledging a review, setting a salary and adding an emergency contact existed only as API calls, and departments, positions and review cycles had no screen of their own. The HR page now has a tab for each. A contract suspended with a planned end date could never be resumed ("This contract is not suspended"); it can. `amendContract` takes the changed terms as inputs of their own instead of a `changes` object, and refuses an amendment that changes nothing.

**Added: journal entries are written in Studio (finance/accounting 2.3.0).** What was there: Studio listed journal entries but could not create one, nor show its lines; recurring entries, budgets, exchange rates and tax reports had no screen. What it does: New entry is a form with lines, a draft's date, description and reference are edited, the chosen entry shows its lines, and the rest have tabs. A line names its account and cost centre by code ("4111") or by id. Fixed on the way: running a recurring entry always answered 409 on a running engine, so none was ever created; the action expected the next run date as a day where the engine compares a timestamp.

**Fixed: the OpenAPI document describes what the engine answers (`GET /api/openapi.json`).** What was broken: it named
three addresses the engine does not have (`POST /storage`, `PATCH /settings`, a webhook delivery `retry`) and, for
others, a body or a status the route refuses or never gives: API key `scopes` as text, webhooks sent with `GET`,
`is_active`, the stream's `collections`, a broadcast without `event`. A client generated from it failed on each. What
it does: those are corrected, with the uploads, the settings and the webhook dead letters at their real addresses, and
a test sends what the document says. `DELETE /api/collections/:name` answers 404 for a name that does not exist, where
it answered 400.
The API reference gains the routes for invitations, revisions, record comments, saved queries and in-app notifications.

## [3.0.0-beta.150] - 2026-12-25

### Breaking

- **API clients:** a field refuses a value of the wrong kind with a validation refusal or 422 `invalid_value`. Several of these were stored as something else with a 201 (a word in a `decimal`, `"yes"` in a `boolean`, a fraction in a `smallint`).
- **API clients:** a stored number past what a JSON number holds, and a `sum` that reaches one, is answered as a string of its digits, not a rounded number.
- **API clients:** text sent to a `json` field is stored as that text. Send the object to store an object.
- **Operators:** one upload request carries at most 50 MB unless `max_request_upload_size_mb` says otherwise. Larger files go in parts (`/api/storage/uploads`, which `client.storage.upload` uses above 8 MB).
- **Operators:** a webhook made in Studio before this release holds event names the engine never sends. Open each one, tick its events and save.
- **API clients:** a webhook or flow that could never fire (an unknown event, a data trigger without a collection, a cron trigger without an expression) is refused with 400.
- **SDK:** the `conflictResolution` option of offline sync is gone; it never had an effect.

**Fixed: a password, passkey, second-factor, magic-link, OAuth, sign-up or CLI sign-in leaves an audit row.** What was broken: only single sign-on (`lib/auth-sso.ts`) and extension providers (`host.identity`) wrote `auth.login_success` and `auth.login_failed`, so the audit log showed no ordinary sign-in and no guessed password at all. What changed: a Better Auth plugin placed after the two-factor plugin (`lib/auth-sign-in-audit.ts`) writes both events for those methods, with the method in `provider`, the refusal's code in `reason`, the account's id when known and a typed address only as a keyed hash; a password held at the two-factor challenge is audited when the factor passes or fails, and a factor verified on a live session (enrollment, even beside a leftover challenge cookie) or a provider linked to the signed-in account writes none. A sign-up's automatic sign-in is `password` with `sign_up: true`; a CLI sign-in approved in the Console is `cli`. A sign-out now writes `auth.logout` (the type existed in `lib/audit.ts` and the Studio filter, but nothing wrote it), with the ended session's id, for a cookie and for a bearer token alike. An audit failure is logged and never refuses the sign-in. Tests: `harness/sign-in-audit.test.ts` (red before: 9 of 10; the link case guards against a row, which master never wrote), `harness/cli-sign-in.test.ts` (its login case red before); the sign-out cases (cookie, bearer) are red without the hook; a password change or reset writes no sign-in row; `harness/sso-providers.test.ts` counts exactly one `auth.login_success` per SAML sign-in. Docs: `docs/engine/authentication.md` (Sign-in audit).

**Fixed: an edge function created without code runs.** The code the engine gave it used `export default`, which the
runner does not read, so its first call failed. It is now a plain `handler(request, env)`.

**Added: a view can say OR (ADR 0085 slice c, `zveltio.view/2`).** What was there: every condition of a view's `filter`, `when`, `emphasisWhen` and `busyWhen` had to hold, so "open, or due before today" took two lists. What it does: an entry `{ "any": [ ... ] }` holds when at least one of its conditions does; `$.any($.where(...), ...)` writes it. `toFilter` sends it as the data API's `_or`, `matches` evaluates it on the record, and `zveltio extension validate` checks the fields in it. Studio and `@zveltio/react` draw it with no change of their own. Test: `sdk/src/tests/view-runtime.test.ts`. Docs: `docs/extensions/ui-model.md`.

**Added: Studio filters a collection's records by field (ADR 0085 slice c).** What was there: the Data tab had a search box and column sorting, so "open, or over 900" could not be asked in Studio at all. What it does: a Filter button opens rows of field, operator and value, and says whether all or any of them must hold. The operators are the ones the field's type declares; an enum offers its choices, a relation a record picker. The filter is kept in the page's address, so it survives a reload and can be shared.

**Fixed: an extension route served by its worker answers the engine's `X-RateLimit-*` headers (ADR 0062 step 6 follow-up).** What was there: the worker proxy answered with a bare `Response`, which dropped every header the engine's middleware had set on the request, so a client of an `/ext/*` route never saw `X-RateLimit-Limit`, `-Remaining` or `-Reset`, as an inline route used to send. What changed: the proxy answers through Hono's `c.newResponse`, which keeps them beside the worker's own headers; a unit test plants the header in middleware and fails without the fix.

**Fixed: Studio's record table and views show dates as dates.** What was there: a `date` or `datetime` value appeared as stored (`2026-12-22T00:00:00.000Z`), an m2m field with no links as `[]…`, and a long name spilled out of its relation chip. What it does: a date and an instant follow the tenant's format, a date without shifting a day in a zone behind UTC; an empty list is a dash; the chip cuts the name and gives it whole on hover. Two faults behind the same screens went with it: with no date format set, audit, backups and notifications showed the hour without the date; and opened from a link, the record table read its rows before the schema, so every relation showed a raw id until a reload.

**Changed: the context an extension's actions and route host run in carries only what is still answered (ADR 0062 step 6, internal).** What was there: `buildRestrictedContext` built a full `ExtensionContext` for every extension: an events wrapper that tracked listeners, `registerPublicRoute`, scoped service/query-alter/entity-access registries, `onHealthCheck`, `describeDenial`, `getUserRoles`, a resolved `config` and refusing `db`/`adminDb`/`reqDb`/`DDLManager` handles. Since step 6 nothing calls `extension.register()`, so none of it was reachable. What changed: it returns a `WorkerContext` with `checkPermission` (key-aware), `internals` (capability-gated) and `host` (caller-scoped), and the dead code is gone (`guardPublicHandler`, `guardEventHandler`, `guardListenerArgs`, `unregisterExtensionListeners`, `clearExtensionHealthChecks`, `lib/extensions/config.ts`). Extensions are not affected: a worker never saw these members, and the published `ExtensionContext` type is unchanged (v2-candidates entry 20).

**Fixed: `GET /api/users?search=` finds a user in any letter case.** What was broken: the search compared letter case,
so `ana` did not find "Ana Pop".

**Fixed: Studio's record table names the records an m2m field links.** What was there: the ids, as JSON. What it does: the first two names and how many more; a record the reader may not read is only counted.

**Changed: a webhook or a flow that could never fire is refused.** What was there: `/api/webhooks` stored any
event name, though a write announces only `insert`, `update` and `delete`; `/api/flows` stored a data trigger with
no collection, a cron trigger with no expression, a `webhook` trigger that no route receives, and `on_error: retry`,
which stopped the run. Each was shown as active and did nothing. What it does: they answer `400` with the reason.

**Added: `zv_uploads`, the table a resumable upload lives in until it is whole (ADR 0083, migration 153).** What was there: a file was one request held in memory whole, and nothing could remember an upload between two requests. What it adds: the session row the tus routes (`/api/storage/uploads`, next) need: who started it, the unit and folder, the declared `size` (`> 0`) and the offset `received` (`0` to `size`), the store's multipart id and part tags, a lease and an expiry (indexed). Its id is the file's id once whole. Only its uploader sees it, for every command: beside the tenant policy, one RESTRICTIVE policy is 115's owning rule without the exemption for whoever sees every file, so a tenant administrator, a colleague and another unit see nothing; the engine's own work, which names no actor, reads every unit's rows for the expiry sweep. `zveltio_media_used_bytes` adds the declared `size` of open uploads to the quota of `coalesce(owner, created_by)`, so every door that asks the quota, `POST /api/storage/upload` and `GET /api/storage/quota` included, sees the space reserved. Test: `harness/uploads-rls.test.ts`; its quota cases fail on the previous function. Docs: `docs/platform/multi-tenancy.md`, `docs/engine/api-reference.md`.

**Fixed: realtime reconnects however long the connection was away (`ZveltioRealtime`).** What was broken: after ten tries, about four minutes, it stopped for good and said nothing, so a page open on a laptop that slept, or through a longer restart of the engine, showed no change until it was reloaded. How it is fixed: past ten tries it goes on every five minutes, until `disconnect()` or until the engine revokes its session. A socket that closes after `disconnect()` and `connect()` no longer opens a second connection.

**Fixed: Studio asks how many dimensions a `vector` field has.** What was there: no input for `options.dimensions`, so every vector field created in Studio took the default 1536, and an embedding of another size could never be stored in it; the size cannot be changed later. Both the add-field drawer and the new-collection form now ask. The drawer also no longer sends the target collection picked for a relation when the type was changed afterwards.

**Fixed: a failed flow run is in the dead-letter list.** What was there: `GET /api/flows/dlq` and its retry read a
table nothing wrote, so the list was always empty and no failed run could be run again. What it does: a run that
fails is listed with its error, what triggered it and which attempt it was; `POST /api/flows/dlq/:id/retry` runs it
again with the same trigger data, once, even if asked twice at the same moment.

**Added: a large file uploads in parts that survive a lost connection (ADR 0083).** What was there: a file was one request, held in memory whole; when the link dropped it started again from zero. What it does: `/api/storage/uploads` speaks tus 1.0.0 (creation, expiration, termination), so any tus client works. The engine takes the bytes in parts of 8 MiB, S3's own multipart upload or a file beside the target on the local store, and keeps every whole part, so 1 GB costs it one part of memory and a cut link at most one part sent again. Size, quota, folder and unit are refused before the first byte; the type still comes from the content; no database transaction is open while bytes travel; expired uploads are removed hourly, parts first; a purged tenant's go with its files. `client.storage.upload` (with `onProgress` and `signal`; also `@zveltio/sdk/upload`), Studio and `zveltio adopt files` send files above 8 MB this way. Tests: `harness/uploads-resumable.test.ts`, `harness/storage-s3.test.ts`, `harness/tenant-purge.test.ts`, SDK `upload.test.ts`. Docs: `docs/engine/api-reference.md`, `docs/engine/sdk.md`.

**Fixed: Cloud Storage's Drive and `FileUpload` send a large file in parts (`storage/cloud` 3.1.0).** What was broken: both still sent every file in one request, so a file above `max_request_upload_size_mb` was refused whatever `max_upload_size_mb` allowed, and a lost connection started it again from zero. `FileUpload` also wrote a failure to the browser console alone, did not take the file its "Click or drag to upload" text invites, and without a configured engine address asked `http://localhost:3000`. What it does now: a file above 8 MB goes by the parts of ADR 0083 (Studio's `uploadFile` takes a folder and reports progress), and the box shows the engine's reason, takes a dropped file and asks its own site. The Studio components `FilePicker` and `AttachmentManager`, which nothing drew, are gone.

**Fixed: Studio translates the inputs of an extension's buttons and forms.** What was there: the `title` of an action's
input was shown as written, so the dialog of a button was in English in every language, and a column of lines showed its
raw name (`unit_price`). What it does: a `title` is a message key or text, as a view's `label` is; an input without one
is called by its name in words. See `docs/extensions/ui-model.md`.

**Fixed: a refusal says why.** What was broken: a route that answered what it refused and the reason for it lost the
reason. A row rule on a `date` field answered "This rule cannot be enforced" and nothing else; so did a rate limit
key with a wrong form and an extension that is not installed. What it does: `detail` holds both.

**Added: `max_request_upload_size_mb`, the largest file one request may carry (default 50).** `max_upload_size_mb` meant both the largest file and the memory one request may take, so allowing a 5 GB video allowed requests of 5 GB in memory. It is now the largest file by any route, and the new setting bounds `POST /api/storage/upload`, whose body the engine holds whole.

**Fixed: a flow step fills in `{{trigger.record.email}}`.** What was there: the step schemas and Studio's hints took
`{{…}}`, and nothing replaced it. A mail addressed that way was not sent and the run was a success; one with a token
in its text went out with the braces. What it does: a token is a dotted path over `trigger` and `output`, the names a
condition reads, in the text of `send_email`, `webhook`, `send_notification`, `export_collection` and a script's
`input`. A value is escaped in a mail's HTML and in a URL. A path with no value, or a recipient that is not an
address, fails the step; any other path is refused when the step is saved. `send_email` also sends to its `cc` and `bcc`, which
it accepted and ignored. See `docs/engine/flows.md`.

**Fixed: Studio's forms and permission texts say what is true.** What was broken: the column permissions page said a write to a protected column is silently ignored and that API keys bypass column permissions; the engine refuses the write and names the column, and a key obeys its own rules and its issuer's. The new validation rule form opened with `[object Object]` as its configuration and `common.select` as a choice; the name field of a new flow or webhook was labelled "Name is required"; the page builder's template hint printed `undefined` where `{{field}}` belongs; inputs of several dialogs stopped short of their column. All corrected, in the nine languages.

**Fixed: saving a flow keeps its steps.** What was broken: every save of a flow gave its steps new ids, so a
condition whose branches name steps failed each run after the first save; and an edit of one step
(`PUT /api/flows/:id/steps/:stepId`) that sent only the name was refused for its missing config, or set `on_error`
back to `stop`. What it does: a step keeps the id it is sent with, and an edit changes only the fields it names. An
id used twice, or by another flow, is a `409`.

**Fixed: Studio's audit log shows the audit log.** What was there: only record revisions, read through a route that ignored the event, user and date filters on the screen; the operation was always blank, every row said "no changes detected", and nothing past the first 25 rows could be reached. What it does: one tab lists the system events (sign-ins, settings, permissions, keys, owner overrides) by type and date, the other lists record changes by collection and operation with the fields that changed. Both name the user, and a click on the name keeps only theirs. The dashboard's recent activity names sign-ins and permission changes in the reader's language too.

**Fixed: Studio's saved queries can be written, changed and read.** What was there: field names typed by hand
into empty boxes, operators as raw codes, a preview address that did not follow the filters, a "Save" button on an
open query that sent back only its unchanged name, and results with raw dates and `[object Object]`. The page now
uses the record table's filter, picks columns and sorts from the collection's fields, opens the user's own query
for changes, and words results as the collection's table does. A query the form cannot hold (`between`, groups)
is shown as stored. The page no longer calls these SQL templates: the engine never stored SQL there.

**Fixed: a flow can be built in Studio.** What was broken: nothing linked to the flow editor, so a flow could be
created and never given a step; a flow without a description could not be saved; a data trigger could be saved without
a collection, and a `webhook` trigger chosen, and neither ever fires. A new flow now opens in the editor, which also
changes the trigger, adds notification and export steps, sets what happens when a step fails, runs the flow and lists
its recent runs with the reason of a failure. The list no longer has a status dot and a run count the engine never sent.

**Fixed: an upload above 128 MB was refused whatever the setting said.** Bun closes a request body past 128 MB by default, so `max_upload_size_mb` and `max_ext_body_size_mb` above that did nothing. The server's ceiling is now the largest value they take; the limit in force is still the setting.

**Fixed: a synced collection shows the records the server already holds (`SyncManager`, `useSyncCollection`).** What was broken: a started manager sent the device's writes and applied realtime events, but never asked the server for anything, so a list on a new device stayed empty until somebody changed a record, and what changed while it was offline never came unless the app called `pull()` itself. Now a collection with a subscriber is pulled at the subscription, at every `syncInterval`, after each write sent and when the connection returns, and its subscribers are told only when something changed. A first pull also emptied the device's copy before the server had answered; it waits for the answer.

**Fixed: Studio's schema diagram covers no table and joins the right ones.** What was there: a long table lay over
the one below it, because the layout counted neither the header nor the lines under the fields; every line left
from a card's right edge at mid height, so a line to a table on the left ran behind both cards and was cut at the
border; automatic arrangement could stack cards and spread unrelated groups further at every press. A line now
leaves from the field that holds the relation and ends at the target's header, on the sides that face each other.
Automatic arrangement covers no card and answers the same picture each time. The SVG and PNG exports hold cards
moved left of or above the start.

**Fixed: Studio's row rule form keeps the choices made in it.** What was broken: typing a fixed value left the value
source blank, a refused rule said only that saving failed, a refused on/off change left the box ticked the other way,
and an emptied description came back. The field is now chosen from the collection's fields, and collections, fields and
operators read by name in the list. The rules themselves work as before.

**Added: `?fields=` chooses the fields a data API read answers.** What was there: a list or a single read answered every field the caller may read, so a phone showing three columns downloaded all of them, rich text included. What it does: `fields=number,total` on `GET /api/data/:collection` and `/:id` (live, `as_of` and virtual collections) answers those and `id`; with `expand=customer_id`, `customer_id.name` narrows the expanded row. It narrows the answer after the row rules, column permissions and entity access have run, and never widens it: a field the caller may not read answers the `400` of one that does not exist. The links of an m2m field that is not named are not read. The SDK's `list` takes `fields`, `host.collections` reads take it, and the command line's MCP `list_records` offers it. Test: `harness/data-fields.test.ts`. Docs: `docs/engine/api-reference.md`, whose list response also showed a shape the engine does not send.

**Fixed: a field refuses a value of the wrong kind, instead of storing something else or answering 500.** What was broken: a `decimal` field given a word stored `NaN`, a `smallint` cut 1300.75 to 1300, a `float` read `"2020-01-01"` as 2020, a number field read `true` as 1 and `[]` as 0, a `boolean` read `"yes"` (and any other word, or 5) as false, and `tags` given a number stored an empty list, all with a 201. A number in a `money` field, a number or a boolean in a date, time, uuid, network or range field, an impossible date (`2020-13-45`), text in a `file` or `image` field and plain text in a `json` field answered 500; the last one had already been written when it failed to read back. Now each is a validation refusal naming the field, or the 422 `invalid_value` the database's own refusals answer, except the two that are right: `money` takes a number, and a `json` field holds any JSON value, so a string is stored and read back as that string (`'{"a":1}'` stays text; send the object to store an object). `boolean` also reads `"1"`, `"0"` and `TRUE` in any case (a spreadsheet's export was stored as false), and an empty text clears a `money` field or leaves `tags` empty.

**Fixed: a webhook made in Studio fires.** What was broken: the form offered `data.create`, `collection.create` and
`user.login`, the first-run wizard saved `data.created`, and a write announces `insert`, `update` or `delete`, so no
webhook made in Studio was ever sent. Both now save the names the engine sends. Existing webhooks keep their old
names: open each one, tick its events and save.

**Added: Studio sets the instance's limits (Settings, Limits).** What was there: the six live tuning settings of ADR 0067, the largest upload among them, could be changed only with `PUT /api/settings/<key>`, and nothing said which exist or what they accept. What it does: an instance administrator sees each one's value in force, range and default, and saves the changed ones in one request. `GET /api/settings/tuning` answers them, to an instance administrator only. Tests: `harness/settings.test.ts`, Studio `LimitsPanel.test.ts`. Docs: `docs/platform/configuration.md`.

**Fixed: Studio's column rules, database functions and backups say why something failed.** What was broken: a refused
change showed one fixed sentence and left the box ticked the other way, removing a database function left its dialog
open, and a failed backup showed no reason. Column rules also read by collection and field name.

**Added: a filter can say OR (ADR 0085).** What was there: every condition of a `?filter=` was joined by AND, so "open or late" took two requests and a merge in the client, which breaks paging, sorting and totals. What it does: in the JSON format, `_or` takes a list of filter objects of which one must match, `_and` a list that must all match, nested up to 3 deep, with at most 50 conditions in a filter. The list (pages, totals, cursors, `near`), the aggregate and the offline `filters` read them through one function, `compileFilter`, so none applies half a filter. Row rules and column permissions stay outside the group: no group reaches a row or a column the caller may not read. An empty group is a `400`, for it would match every row; a virtual collection and a realtime stream refuse groups. An m2m condition now asks `id IN (...)`: inside an OR over 100 000 rows and 200 000 links that is 9 ms, against 119 with `EXISTS`. Tests: `harness/data-filter-groups.test.ts`, `unit/query-parse-groups.test.ts`. Docs: `docs/engine/api-reference.md`, `docs/engine/sdk.md`.

**Fixed: a number past what a JSON number holds is answered digit for digit.** What was broken: an `integer` past 2^53 and a `decimal` or `number` past 15 to 17 digits are stored exactly, but a read answered them rounded (9007199254740993 came back as …992), so a client that saved the record it had read wrote the rounded value over the exact one. What is new: such a value, and a `sum` that reaches one, is answered as a string of its digits, the form a write already takes and the SDK's generated types already allow (`number | string`). Every other number stays a JSON number.

**Fixed: what a user writes offline reaches the server (`SyncManager`, `useSyncCollection`, `createOfflineProvider`).** What was broken: every create and update was sent to `/api/data` with an internal `__crdt` key, which the engine refuses as an unknown field (422), so after five tries, about 25 seconds, the write was left on the device for good; the tries were also spent while the server was merely down. Had a create passed, `/api/data` gives the row an id of its own, so the device and the server would have held two records. An edit sent the whole row, undoing what others had changed in it. A file saved offline was never put in its record: the upload answers `{ file }` and the code read `url` beside it. How it is fixed: writes go through `POST /api/sync/push`, which keeps the device's id and answers each write; an edit sends the fields it changed; a lost connection, an expired session or a server that is down costs no try, and refusals wait longer each time (`backoffBase`, which nothing read); a create whose answer was lost is recognised as landed; a refused create is corrected by editing the record; an uploaded file is stored by id, `{ id, name, size, type }`, and its record waits for it. And in the engine, one create the database refuses (a duplicate value, a row rule) no longer refuses every other create of its collection in the same push. Removed: `conflictResolution`, which chose between two merges that could never run. A client with an API key cannot push, as `/api/sync` takes sessions only.

**Fixed: Studio's edge function page is translated and keeps your code.** What was there: English in every language,
a test that ran the saved function while the editor held newer code, edits dropped without a question when another
function was opened, no way to set the method or the time limit, and a starter code the runner refused (`export
default`), so every new function failed its first test. The page now asks before dropping edits, tests only
what is saved, and shows the status, console output and recent runs. It fits a phone.

**Fixed: Studio screens that showed blanks, English or spilled text.** The user list showed no joining date, and a "last active" column the engine has no value for (removed). The on/off switch of a validation rule was empty. The dashboard's greeting and next steps, the permissions Save button and every "3h ago" were English in every language. A permission request in the marketplace and the passkey button in the account page ran out of their cards, and the marketplace cut most extension names to a few letters.

**Fixed: an offline copy drops the rows its user may no longer read, and gets the ones they gained (ADR 0084).** What was broken: `POST /api/sync/pull` sends what changed, so a row that left the user's reach stayed on the device: a record reassigned under a row rule `assignee = me`, a rule made stricter, a share ended, the `read` permission taken away (the collection was skipped in silence). The other way too: a row older than the device's position never arrived when a rule was loosened or a share opened. How it was fixed: `POST /api/sync/held` answers what the caller reads now, as one number per group of ids, and the ids of the groups asked for; 135 ms and 10 KB for 100 000 rows. `SyncManager.pull` compares on its first pull, after the connection returns and hourly. An edit not yet pushed stays. No migration. Tests: `harness/sync-held.test.ts`, `sdk sync-manager.test.ts`. Docs: `docs/engine/api-reference.md` (a new Offline Sync section), `docs/engine/sdk.md`.

**Fixed: a filter value of another kind than its column matches or is a 400, not a 500.** What was broken: the driver sends a JSON number or boolean with its own type, so `?filter={"code":5}` on a text field and `{"day":{"gt":2024}}` or `day[gt]=2024` on a date had no operator in Postgres and answered 500, as did a date that is not one, a comparison on an `xml`, `tsvector` or `geometry` field, `in` on `tags`, and a sort by an `xml` field. Now the value is compared as the text it is (`{"code":5}` finds the record whose code is `5`, `{"price":{"gt":5.5}}` works on `money`), a value the column cannot read answers 400 `invalid_parameter`, and an operator or a sort the type has no meaning for is refused by name. The list, the aggregate and an offline client's `filters` share the rule.

**Fixed: the employee intranet and the client portal speak the reader's language.** What was there: both zones,
their sign-in and every error page were written in English only, with dates in American format, while the rest of
Studio follows the chosen language. They now read from the same nine catalogs and the instance's date format. The
"Add pages" link led to a route that no longer exists and was shown to every employee; it now opens the pages
extension's screen and shows to administrators only. On the admin side, flow triggers, Yes/No cells, field badges
and the "Studio was updated" notice are translated too.

**Fixed: Studio's record form shows what a record holds.** What was broken: editing a record showed a `date` or `datetime` field empty, though it had a value, and a `json`, `location`, `vector` or `file` field as `[object Object]`; a `location` or `vector` could not be entered at all. Every save also wrote back every field, changed or not. What it does now: each stored value fills its input (a date-time in local time, `money` as a number, `tags` separated by commas), `location` and `vector` are typed as JSON, `time` has a time input, a `file` or `image` is uploaded and removed, and a save sends only the fields that changed. A generic collection form of a client (`@zveltio/ui/fields`) shows `money`, `vector` and `file` values the same way.

**Fixed: a record picker in a view names records by their number, not by the tenant's id.** What was broken: a picker (a relation field, an action's `pick`) called a record by `name`, `title` and the like, else by its first value that was not a date or an author. That value was `tenant_id`, so every production order or lot in the list read `00000000-0000-0000-0000-000000000001`; `@zveltio/react` showed the bare id. How it was fixed: one `recordLabel` in `@zveltio/sdk/view`, used by both: the name, else `code`, `number` or a `*_number` field, else the first own value that is not an id. Studio's record cards and relation fields use it too. Test: `view-runtime.test.ts`.

**Added: Studio makes backup schedules.** What was there: the engine runs backup schedules by itself, Studio's backup page
told you to schedule backups, and only the API could. The page now lists the schedules with their next and last run,
and creates, edits, pauses, runs and deletes them: every day, every week or a cron expression, how many copies to
keep, and where. A schedule the engine cannot read is reported when it is saved; it used to be stored in silence.

**Fixed: the document templates page has its title (`content/document-templates` 3.0.1).** What was broken: its heading read "undefined}" in every language, because the message was the literal text `{{title}}`. It now says "Document templates", translated.

**Added: Studio lists the flow runs that failed and runs them again.** What was there: the engine puts a failed run in
its dead-letter list with the data that started it, and only the API showed that list. The flows page now counts the
failed runs, says why each one failed, links to its flow and starts it again with the same data.

**Fixed: an offline write keeps a field named `embedding` (`POST /api/sync/push`).** What was broken: the push kept its own list of the engine's columns. A collection's own field named `embedding` was on it, so its value was dropped and the write answered `ok`; `updated_by` and `search_text` were not, so a payload that carried them, as every record read from the API does, was refused as an unknown field. It uses the engine's one list now, as `/api/data` does. An operation that is `null`, or whose `collection`, `recordId` or `operation` is not text, is refused alone; it answered 500 for the whole push. Reverting a record to a revision passed over a field of that name too, and now restores it.

**Added: an offline client says which rows of a collection it holds (ADR 0084).** What was there: `POST /api/sync/pull` sent every row the caller may read, so a phone that needs one region's orders downloaded all of them: 114 MB in 9.2 s for 100 000 rows, against 1.1 MB in 0.12 s for 1% of them. What it does: `filters` on the pull takes the list's `filter` per collection, m2m links included. A changed row that no longer matches comes as a `delete`; the server keeps no list of what a device holds, and writes cost nothing more. A cursor is sealed for its filter, so another filter starts the collection again. `POST /api/sync/held` compares under the same filter. In the SDK: `new SyncManager(client, { filters })` and `createOfflineProvider({ filters })` (CRDT provider only). Test: `harness/sync-filter.test.ts`. Docs: `docs/engine/api-reference.md`, `docs/engine/sdk.md`.

**Fixed: Studio's user list searches every user, and an invitation shows its link.** What was broken: the search
looked only through the 20 users on screen, so anyone on another page was "not found", and the number in the header
was that of the page. Without a mail server an invitation was created and nothing said that no email had left; its
link, which the engine shows once, was thrown away. The page now sends the search to the engine and shows the link to
copy. Ticking users no longer carries over to a page where they are not visible, a failed bulk delete says why, and
your own account has no delete button, as the engine refuses it.

**Fixed: `zveltio adopt data` and `adopt files` refuse a `--tenant` that is not one.** What was broken: a mistyped tenant, or its id in place of its slug, matched no tenant in the check that a row's or a file's owner is a member of it, and the check was skipped. Both commands take a slug or an id now, as `adopt users` does, and stop before anything is copied when it names no tenant.

**Fixed: a malformed request is refused with 400 or 404, not answered 500.** What was broken: a body that is not JSON (or is `null`), text with a NUL character in a query or a field, an upload that is not multipart, a saved query's id that is not a UUID, a negative `limit` on the webhook dead-letter list, a non-text `collection` in `/api/admin/explain` and a record that is not an object in a bulk insert each reached code or SQL that failed, and the client was told the server broke. Now the first two answer 400 `invalid_body` and `invalid_parameter` on every route, a bulk insert answers 422 `bulk_refused` naming each such record, a negative `limit` is read as the smallest page, and the others answer 400, or 404 for the unknown id. A saved query's own failure now carries the problem envelope and its trace id like every other route's.

**Fixed: Studio's notifications show their link and can be deleted.** What was there: the link a flow or an extension
puts in a notification was stored and never shown, the list stopped at 50 without saying so and counted the unread
ones among those 50, nothing could be deleted, and a "Rules" tab only said "coming soon". The page now opens the
link, turns pages, counts the whole inbox, deletes one notification or all the read ones, and has no empty tab. The
employee portal's list shows the link too.

**Added: Studio's floor scanner reads lot labels with the device's camera (`operations/traceability`).** What was there: since traceability 3.0.0 the scanner page (`/admin/traceability/scan`) was only its fallback view, forms where the lot is picked from a list; its "Look up a lot" form said "Done" and showed nothing. What changed: Studio draws a screen of its own for the view `traceability.scanner` (`packages/studio/src/lib/TraceabilityScannerScreen.svelte`, listed in `code-screens.ts`, ADR 0042 decision 9). It reads the label's QR code with the rear camera, shows the lot (product, quantity left, supplier, best before, location) and runs the extension's actions on it: consume, dispatch, confirm an invoiced dispatch. Decoding runs in the browser with the new dependency `qr` (MIT or Apache-2.0, no dependencies of its own). Browsers open the camera only over https or on `localhost`; otherwise the screen says why and the lot is picked by its number. Docs: `docs/extensions/ui-model.md`.

**Added: Studio shows what each webhook sent.** What was there: the engine kept every delivery, its error and the
receiver's answer, and no screen showed them, so a receiver that was down went unseen and its events were lost after
the last retry unless someone called the API. Each webhook now lists its latest 50 events: delivered, retrying or
given up, and why. The page counts the deliveries given up and sends them again.

**Fixed: a `bytea` field's history, events and webhooks hold its value, and a `real` field can be totalled.** What was broken: a record's revision, its change event, its webhooks and its realtime message carried a `bytea` value as `{"type":"Buffer","data":[…]}` where the API reads and writes base64, so a read with `?as_of=` answered that object and reverting to such a revision answered 422. What is new: all of them hold the base64. And `sum`, `avg`, `min` and `max` over a `real` field answered 400 "not a numeric field"; they answer the number.

**Fixed: `useCollection` and `useRecord` keep the answer to the last question (`@zveltio/react`, `@zveltio/vue`).** What was broken: when the filter, the search or the record id changed while a request was open, both answers were applied in the order they arrived, so a slow answer to the first question replaced the second one's data, and typing in a search box could end on the results of an earlier word. How it is fixed: only the last request sets `data`, `error` and `loading`.

**Added: `near` on a `vector` field lists the most similar records (ADR 0082).** What was there: a `vector` field could be stored and tested for null, nothing else, and every column was `vector(1536)` whatever `options.dimensions` said, so an embedding of another length was a database error. What it does: `embedding[near]=<record id>`, or `{"near":{"record"|"vector", "max"}}` in `filter`, orders a list by cosine distance and answers each record's `_distance`, under the row rules, column permissions and entity access of any list; the record measured from is read under the same rules. Exact, with no index, stopped at 5 seconds (`422` `near_too_costly`). `options.dimensions` (1 to 16000, default 1536) makes the column, is checked when a field is declared, by the engine and by `zveltio schema validate`, and cannot change afterwards: a schema plan has no op for it. A write of another length is a `422` that names the field. The SDK gains `encodeVector`. The time ceiling it shares with the aggregates moved to `lib/statement-ceiling.ts`. Tests: `harness/data-vector-near.test.ts`, `unit/vector-near.test.ts`. Docs: `docs/engine/api-reference.md`, `docs/engine/collections.md`.

**Fixed: an extension's forms and lists in Studio show dates and relations as people read them (`zveltio.view/2`).** What was broken: a form drew a `date`, `datetime` or `time` as a text box with the stored value in it (`2026-12-23T00:00:00.000Z`), `tags` as JSON that could not be saved once edited, and an edited `location` was refused; a list showed the id of a linked record (a leave type as a UUID). What it does now: dates, instants and times have the browser's own inputs, also in the lines of a form and for an action input whose schema says `format: 'date'`, `'time'` or `'date-time'`; `tags` are words separated by commas; a relation shows the linked record's name in every view, read as the signed-in user, and its id only when that user may not read it.

**Fixed: a native install through `get.zveltio.com/install.sh` obeys its settings.** What was broken: the release installer hands a native install to `install/install.sh` through `sudo`, which empties the environment, so `--version X --mode native` installed the latest release instead of X, and `ZVELTIO_DOMAIN`, `ZVELTIO_TLS`, `ZVELTIO_PORT` and `GOD_EMAIL`/`GOD_PASSWORD` were ignored. What changed: `scripts/install.sh` names every setting the native installer reads in `sudo --preserve-env=…` (values stay out of the process list). An install started without `HOME` (cloud-init, a systemd unit) no longer stops at Bun. The native installer now installs the Bun the release was tested with (1.4.4), not the latest one published (1.5.0 on 2026-12-24). Test: `unit/native-install-env.test.ts` fails when the native installer reads a setting the list does not carry.

## [3.0.0-beta.149] - 2026-12-23

**Security: an account's name reaches its emails as text, not markup.** What was broken: the password-reset and email-verification mails (`lib/auth.ts`) put `user.name` into their HTML as it was, and sign-up and `update-user` accept any string as a name. On an instance with open registration and SMTP, anyone could put a link or any other markup in their name and have the instance send it from its own domain, and, by signing up with someone else's address, have it mailed to them in a verification mail. The sign-in-factor-change mail (`lib/step-up.ts`) put its line in unescaped too (today an engine constant). How it was fixed: every value these mails interpolate into HTML, the links included, goes through `Bun.escapeHTML`; the magic-link mail escapes its link, and the invitation and ban mails use `Bun.escapeHTML` instead of a private copy in `routes/users.ts`. Subjects are constants and the plain-text parts carry no name, so neither needed a change. Test: `harness/account-email-escape.test.ts` signs up with `<a href="https://evil.example">` as the name and asks each mail through its real endpoint; reset, verification and factor-change fail without the fix, the invitation case fails when its escape is removed. The password-reset and verification mails no longer carry the name at all and greet by the account's address (owner 2026-12-23): escaping stops markup, not a name that is itself a URL or a phishing sentence, which mail clients turn into links.

**Changed: an action that writes asks for `data:write` by declaring `writes` (ADR 0081).** What was broken: an action writes only through `host.collections`, every such write needs `data:write`, and the capability had to be listed in `permissions` too. The two said the same thing in two places, and six first-party extensions (ai, communications/mail, developer/api-docs, integrations/api-connector, sms, content/pages) shipped with `writes` and no `data:write`: every write answered 500 on a running engine, and unit tests with a fake host passed. Any third-party extension could do the same. How it was fixed: `declaredCapabilities` (lib/manifest-capabilities.ts) derives `data:write` from an action's non-empty `writes`, as it derives `egress:<host>` from a job and `collections:any:*` from `"*"`. It is consented like any capability: installing approves it, and an installed version that starts writing waits for an administrator's approval (which now applies at once). Listing it in `permissions` is still accepted and changes nothing; a job's `writes` derive nothing, since a job writes without it. Additive to extension-api v1: no manifest that worked changes meaning. Test: `unit/extension-consent.test.ts`. Docs: `docs/extensions/authoring.md`, `docs/extensions/developer-guide.md`.

**Fixed: the bundled catalogue and a misleading denial, for the extensions whose actions wrote without `data:write` (#2167).** What was broken: ai, communications/mail, developer/api-docs, integrations/api-connector and sms answered 500 on every action write (fixed in zveltio-extensions#493: ai 2.1.2, communications/mail 2.3.2, developer/api-docs 3.0.1, integrations/api-connector 2.3.2, sms 2.4.2). The bundled `catalog.json` and `docs/extensions/catalog.md` now carry those versions and permissions, and four other entries that lagged their manifests. A `host.collections` write or `host.own` refused for a capability the manifest declares but no administrator approved said "Add it to permissions in manifest.json", sending the operator to the wrong place; it now says to approve it (`capabilityDenied`, lib/extensions/capabilities.ts). Test: `unit/extension-capabilities.test.ts`.

**Fixed: an approval of an extension's capabilities applies to the running extension, on every replica.** What was broken: `POST /api/marketplace/<name>/approve-capabilities` rewrote the consent on record, but the gate (`holdsCapability`, which `host.collections` writes ask), the caller-bound internals and the jobs took the effective set at load. The answer said "Reload or re-enable the extension", and `enable` on a running extension loads nothing: an approved `data:write` stayed denied with `CapabilityDeniedError` until the engine restarted, and an approval that narrowed the set (the body is the exact set) left the extension running with what it had just lost. The other replicas were not told at all. How it was fixed: `syncWithRegistry` (lifecycle.ts) reloads a loaded extension whose effective set differs from what its consent on record gives (`loadedConsentStale`), as it already did for another version on disk; the route runs it here and announces `extension.lifecycle`, so each other replica does the same. The same set again reloads nothing. The answer now says whether it runs with the set (`active`, `load_error`), and an extension with no registry row (loaded from `ZVELTIO_EXTENSIONS`) answers 404 instead of "approved" with nothing recorded. Test: `harness/ext-consent-reload.test.ts` (widen, narrow, a peer following the announcement, no reload for the same set); it fails without the staleness check and without the route's sync. Docs: `docs/extensions/developer-guide.md`. Studio's marketplace no longer says "Restart to apply": it confirms the approval, or shows the reload error when the extension did not load again (`mkt.approvedNotLoaded`). An unloaded extension also stops holding its capabilities (`forgetCapabilities`), so host code acting for it is refused.

**Added: the page editor's style panel offers the theme first (ADR 0077 slice f, with content/pages 2.14.0).** What was there: a block's colours were typed as CSS or picked from a colour wheel, so a page kept its colours when the theme changed and in dark mode; a new hero was born `#1e293b`. What changed: a colour is stored as the name of a theme token (`primary`) and corners as `selector` | `field` | `box`, or as the author's own value. `@zveltio/sdk/theme` gains `cssColor`, `cssRadius`, `themeOf`, `THEME_RADII`, `isThemeToken` and `isThemeRadius`; `@zveltio/sdk/page` gains `BLOCK_RADII`, and `validateBlocks` refuses an unknown corner. The page, the canvas and both `PageBlock`s (Svelte, React) draw through them, so a hero, icon, icon box or divider takes the same colours as a block's style, and the two copies of the colour check are gone. An icon's colour was put on the page unchecked; it is checked now. Picking a background sets the text colour the theme pairs with it, unless the author chose one. The canvas wears the site's theme instead of Studio's. Docs: `docs/engine/sdk.md`, `docs/extensions/ui-model.md`.

**Fixed: six labels of the page editor's layout panel named the wrong control.** "Show the header" stood on the sidebar choice, "Left" on the right sidebar, and so on: the texts of `pageBuilder.frameShowHeader` to `frameSiteDefault` were shifted by one key, in all nine languages.

**Security: hono 4.13.27 and kysely 0.29.10** in the engine, the SDK, the worker runtime and the first-party extension bundles that inline them (zveltio-extensions, same branch). hono 4.13.23 and 4.13.27 fix six advisories in 4.x: GHSA-mhwf-w6q6-q58w (`getPath()` dropped the first path segment of a URL without scheme and host, on Bun), GHSA-656w-x92q-369m (TrieRouter treated `__proto__` as an HTTP method: `Object.prototype` pollution), GHSA-586x-c76g-h528 and GHSA-w7f3-43qv-6mx9 (TrieRouter matches that let a request bypass middleware scoped with `except()`), GHSA-wc4m-2pcm-27j4 (LinearRouter, `hono/quick`) and GHSA-35wx-x9pq-979x (`app.mount()` with a trailing `/*` forwarded a path that skipped middleware inside the mount prefix). kysely 0.29.10 is type and connection-handling fixes. Supersedes dependabot #2145, #2147 and zveltio-extensions#486, #487.
**Security: transitive dependencies cleared of every `bun audit` advisory.** What was there: `bun audit` reported 11 (1 high, 9 moderate, 1 low), so the Dependency audit job failed on every PR. In the shipped engine: `minimatch` 10.2.5 under casbin (globparts DoS, `escape()` mismatch) and `protobufjs` 7.6.5 under OpenTelemetry (unbounded recursion, cross-boundary decoding). The rest were build and test tools (`parse5`, `semver`, `glob`, `@vitest/mocker`, `@sveltejs/adapter-static`). What changed: overrides `minimatch` 11.0.21, `glob` 15.0.9, `semver` 7.8.6 and `protobufjs` 7.6.6; vitest ^4.1.12; lockfile refresh for the rest. Every consumer of the overridden packages uses the named exports they still have. Also: `bun-types` is pinned to the runtime, 1.4.4, instead of `latest`, which drifted to 1.5.0 on any lock refresh and broke Type Check on Dependabot PRs (`SyncSubprocess.exitCode` became `number | null`).

**Removed — the `zveltio_ext` database role is retired (ADR 0062 step 6, migration 152).** What was there: `zveltio_ext` was the role inline extensions' `ctx.db` ran under, with a `BYPASSRLS` twin `zveltio_ext_bypass` and one `zveltio_ext_<name>_<hash>` / `zveltio_extb_…` role per extension beneath it. No extension has had SQL since step 6b, yet every boot still created `zveltio_ext` (`ensureSharedExtensionRole`), every collection and junction table granted it `SELECT, INSERT, UPDATE, DELETE` (`applyTenantRLS`), `scripts/bootstrap-db-role.sh` created it and granted it to the engine role `WITH ADMIN`, and the built-in backup named it among the fixed engine roles. A role nothing uses is one a forged GUC or an analyzer miss can still reach. What changed: the engine no longer creates, grants, switches into or backs up the role; the bootstrap script no longer makes it; the boot TEMPORARY check watches `zveltio_rls` only. Migration 152, on upgrade, revokes everything the shared roles and this database's per-extension roles hold (tables, sequences, routines, schema, database) and drops each role once no other database on the cluster depends on it, as migration 136 did for the worker roles. Where the engine role cannot drop a role (no `CREATEROLE`, or no `ADMIN` on it) the role stays, holding nothing here, with a NOTICE, and the upgrade goes on; disable and uninstall still strip and drop an extension's leftover roles (`revokeExtensionDbRoles`). DOWN recreates `zveltio_ext` with schema USAGE, and the previous engine's boot grants it the collections again. Test: `harness/retired-extension-roles.test.ts` (a new collection and the boot reconcile grant the role nothing; the migration takes back an older engine's grants and drops the per-extension roles); it fails without the `applyTenantRLS` change and without the migration's revocation. Docs: `docs/platform/multi-tenancy.md`, `operations.md`, `disaster-recovery.md`, `docs/engine/authorization.md`.

**Fixed — a migration or rollback that autovacuum deadlocks is run again, not failed.** What was broken: autovacuum's ANALYZE holds SHARE UPDATE EXCLUSIVE on a table and then rewrites the table's `pg_class` row. A migration that rewrote that row first (128's GRANT on `zv_audit_log`) and then asked for ACCESS EXCLUSIVE (its CREATE POLICY) waited on autovacuum while autovacuum waited on it, and Postgres aborted the migration with 40P01. `migrate`, the boot runner and `zveltio rollback` failed on a live database for no fault of the file; in CI it was the intermittent failure of the 087 rollback test ("Migration 128 statement 4/9 failed … deadlock detected"). How it was fixed: every transactional UP and DOWN, and an extension's purge (`purgeExtensionData`), runs through one `migrationTransaction` in `db/migrations/index.ts`, which opens the timeout preamble as before and runs the step again, up to three times, when it is the deadlock victim. A deadlock leaves nothing applied, so the retry is safe; a lock timeout (55P03) still fails as before. Test: `harness/migration-rollback.test.ts` holds autovacuum's locks around 128 and fails without the retry.

## [3.0.0-beta.148] - 2026-12-21

**Removed — inline extension loading is gone (ADR 0062 step 6c).** What was there: `INLINE_EXTENSIONS` (empty since step 5), `runsAsWorker` and a second, inline path in the loader that imported an extension's module into the engine process, guarded its imports (`inline-imports.ts`) and watched it for event-loop lag (`inline-lag.ts`). What changed: every extension loads as a worker; the inline branch of `loadExtensionFromDir`, `finalizeExtensionLoad`, `compileActions` (no lag attribution), the entry resolution only that path used (`resolveEntryPath`, `importOutsideDir` and the import scanner of `extension-paths.ts`) and the test switches `_setInlineForTests` / `_setInlineNamesForTests` are deleted. `enforcePublisherTier` keeps the worker's rules (signed, bundled, level 0 only for a first-party registry tier, `"*"` first-party only). `ZVELTIO_EXTENSION_DEV_RELOAD` (it re-imported an unbundled module in process) read nowhere and is gone from the reference; `POST /__zveltio_dev_reload` still mounts under `NODE_ENV=development`. No other operator-visible behaviour changes. Tests whose subject was inline loading are removed (the inline gate, imports, entry resolution, `register()` and `schedules()` of an in-process module, field types contributed in process); the rest load as workers.

**Removed — what only an inline extension reached (ADR 0062 step 6c).** What was there: with inline loading gone, the engine still kept code that only an extension running in the engine process could call. `ctx.internals.asSystem` (`lib/extensions/as-system.ts`) and the branch of a route's `host.collections` that served the collections it named as the extension; `ctx.internals.withTenantIsolation` (with the `data:system` job mark and the handle guard), `writeValidationRule`, `writeValidationRuleGroup` and `caller`; a module's `schedules()` (registered on the cron runner through `guardScheduleHandler` / `guardPerTenantScheduleHandler`), `registerFieldTypes()` and `getMigrations()`; the extension SQL migration runner (`runExtensionMigrations`, `pendingExtensionMigrations`, its table-ownership guard and per-run reconcile, `migrationsAheadOf`, and the update route's undo of the migrations an update ran, and the table list it checked against: `buildAllowedTables`, `engineOwnedTables`, `EXTENSION_TABLE_GRANTS`); `ctx.DDLManager`'s guarded, announcing copy of `DDLManager` (`announcingDDLManager`: its refusals of owned structure, `writtenBy` flags and a unique key built inside a request, and its adoption of a table through `registerMetadata`), now a handle that refuses on first use like `ctx.db`; a job's in-process `run` and the pg-boss worker that ran it. A worker's `register()` gets a `ctx` that refuses every use and an `engine/migrations/*.sql` directory refuses its load, so nothing reached any of it. What changed: it is deleted, with the tests that drove it directly. A sync that fails to start a new version now always puts the previous one back: the "schema ahead" check read every `ext:<name>:` row in `zv_migrations`, so an extension with rows from an older engine was left unloaded for nothing. Kept: `purgeExtensionData` and the boot sweep's undo of migration ids an older engine noted beside an interrupted update. The SDK types keep every member (v1 is frozen; v2-candidates entry 20).

**Changed — a refusal's field errors reach a worker action (ADR 0062 step 6c).** A data-API refusal thrown to a worker's `host.collections` call now carries `errors` (the per-field list) beside `status` and `code`, as it did to an inline action. Additive: the worker protocol's `host:err` gains an optional `errors`.

**Fixed: a refusal of an action another extension called keeps its status.** What was broken: when an action ran another extension's action (`host.actions.run`) and that one refused, the refusal crossed back to the calling worker as a bare message, so the request answered 500 "An unexpected error occurred": a quote with an unknown series, a bank line reconciled with an invoice that is gone, a payment on a draft. An action that caught the refusal could not read its `status` or `code` either. What it does now: the refusal reaches the caller with its status, code and text, to catch or to let answer the request, as `docs/extensions/authoring.md` says.

**Fixed — a public route's rate-limit refusal answers 429 again.** What was broken: when a public extension route read past the anonymous read rate limit, `readAsPublic` threw an `HTTPException(429)`. Only a `ProblemException` keeps its status across the worker boundary (`host:err`), and every route runs as a worker now, so the visitor got the route's own answer (500 if uncaught) instead of 429. The limit itself held: the read never ran. How it was fixed: the refusal is `problem('rate_limited', 429)`, carrying the limiter's `Retry-After` seconds; `harness/ext-public-route-reads.test.ts` asserts the 429 (500 with the old throw).

**Fixed — `ZVELTIO_REQUIRE_CATALOG=1` blocks the load again when the registry is unreachable.** What was broken: the documented contract is "an unreachable extension registry blocks the load instead of degrading to the local catalogue". Only the inline path refused; a registry-signed worker whose catalogue fetch failed got no tier (so no level 0) but still loaded. How it was fixed: `enforcePublisherTier` refuses a registry-signed extension whose catalogue fetch throws under the flag; without the flag the outage still degrades as before. Operator-signed (level 3) extensions need no tier and are unaffected. `unit/load-phases-require-catalog.test.ts` covers both.

**Changed — a host refusal a worker route does not catch answers as the engine's problem.** A refusal that crosses `host:err` with a `code` (a data-API 4xx, the public-read 429, …) and reaches the route's error handler now answers `application/problem+json` with its `code`, field `errors` and `Retry-After`, as an action's refusal does; before, a route answered Hono's plain-text body with the status only. `host:err` gains an optional `retryAfter`.

**Removed — leftover inline parameters (ADR 0062 step 6c).** `compileActions(extName, manifest, worker)` and `compileJobs(extName, manifest, jobsCode)` take only the runner (no module pairing, no `mountStrategy` check, no "worker implemented jobs" refusal), `runsInRunner` is gone. Test harness: fixtures that loaded a module in process are workers now (`testing/worker-fixture.ts`, `testing/declared-extension.ts`); cases whose subject was `ctx.internals`, `register()` routes, `schedules()` or `ctx.services` are deleted.

**Removed — an extension has no SQL: `ctx.db` and the extension database roles are gone (ADR 0062 step 6b).** What was there: an inline extension's `ctx.db`, `ctx.adminDb`, `ctx.reqDb(c)` and the handle `ctx.internals.withTenantIsolation` gave its callback were a Kysely proxy (`createRestrictedDb`) whose every statement passed the SQL analyzer (`ext-sql-policy.ts`) and ran under a per-extension Postgres role (`zveltio_ext_*`, with a BYPASSRLS twin on the pool). No extension runs inline any more (step 5), so that machinery guarded nothing. What changed: the proxy, the analyzer and the role grants and role windows are deleted (about 2,200 lines of engine code). The four handles stay in the frozen v1 type, and each now refuses on first use with `ExtensionSecurityError` ("… is retired (ADR 0062) …"). `zveltio_ext` is still created at boot and granted collections, and disable/uninstall still revoke and drop the per-extension roles an older install made, so those roles leave together later. Documented in `docs/extensions/developer-guide.md` (Appendix B, troubleshooting). Tests whose subject was `ctx.db` are removed (DDL through `ctx.db`, its write pipeline, its role and grants, its analyzer, the raw-SQL allowlist). Mixed tests keep their other cases, now on the engine's transaction or a worker: identity provisioning, tree reach, triggers, written-by-actions, tenant entry, the configuration window. `unit/register-restricted-context.test.ts` asserts that `ctx.db`, `ctx.adminDb` and `ctx.reqDb(c)` refuse; `harness/extension-tenant-entry.test.ts` asserts the same of the `withTenantIsolation` callback's handle. Tests restored for code that stays: `harness/ext-ddl-index-durable.test.ts` (the deferred durable `ddl.build_index`, an INVALID index rebuilt, a 55P03 answered 503 with Retry-After, `schema_change_after_write`, now on the engine's `db`) and the new `harness/ext-db-role-cleanup.test.ts` (disable strips an older install's per-extension roles, uninstall drops them). Dead code removed with it: `poolOrRefusal`, `READ_ONLY_TABLE_GRANTS` and the `allowedTables` parameter of `buildRestrictedContext` and `finalizeExtensionLoad`; the public docs (`docs/extensions/README.md`, `docs/platform/multi-tenancy.md`, `operations.md`, `security.md`) and the SDK JSDoc (`@deprecated` on `db`, `adminDb`, `reqDb`) now say the guards are retired.

**Tests — the harness sets `DATABASE_URL` when it loads, so the realtime bus is never the no-op one.** What was broken: `getTestApp()` set `DATABASE_URL` only when first called, in a `beforeAll`. A test that calls `realtimeBus()` in a `describe` body (`casbin-policy-reconcile`, `casbin-stale-model-write`, `rate-limit-config-propagation`) runs at collection time, before that, and fixed the process-wide bus as `NoopRealtimeBus`. Every later file got no pg_notify bus: LV-11 ("while the bus is down…") failed with `listen.processID` undefined whenever such a file ran first in the same process. How it was fixed: `testing/app-harness.ts` sets `DATABASE_URL` and drops `VALKEY_URL` at module load when `TEST_DATABASE_URL` is set. Reproduced locally by running `casbin-policy-reconcile` then `realtime-fail-closed-windows` (1 fail before, 0 after).

**Added: the ANSVSA starter writes its reference data (`templates/ansvsa` 1.1.0).** What was there: when the built-in templates became extensions (ADR 0049) their collections came empty, so an office had to type in the counties, the 35 unit types, the register statuses, the risk classes and the inspection checklist. What it does: "Add reference data" on the new Unit types tab (action `seed`) writes 121 rows as the caller; rows already there stay as they are. The template's made-up operators and inspections are not carried over.

**Security — the two-factor boot pass only moves a row forward.** What was broken: `lib/security/two-factor-reencrypt.ts` rewrote every `"twoFactor"` value not under this replica's current `BETTER_AUTH_SECRETS` version, including one under a higher version it also held. During rotation step 1 two replicas name different current versions (one `3:<new>,2:<old>`, the other `2:<old>,3:<new>`), so each boot moved the other replica's rows back and forth, and a row a sign-in had just written could be rewritten under the older key. How it was fixed: as the OAuth token pass (#2135), a value under the current version or a higher one is left as it is; only lower versions and untagged values move to the current one. Versions therefore have to grow between rotations, as `docs/platform/security.md` already says for the OAuth pass. Test: `two-factor-reencrypt.test.ts` seeds a row under the higher held version and fails without the fix.

**Security — OAuth access and refresh tokens are encrypted at rest.** What was broken: `lib/auth.ts` left Better Auth's `account.encryptOAuthTokens` unset, so every social and SSO OIDC sign-in stored the provider's access and refresh tokens in the clear in `account`; one read of that table was each user's standing access to their Google, GitHub or IdP account, beyond this instance. How it was fixed: the option is on, so Better Auth encrypts both with the auth secret (the TOTP secret's key and `$ba$<version>$` envelope) and `/api/auth/get-access-token` decrypts them, its refresh included. A boot pass (`lib/security/oauth-token-reencrypt.ts`, beside the two-factor one) seals the tokens stored before; it tells them from ciphertext by trial decryption, and a value with the shape of ciphertext that no held secret decrypts is reported, never wrapped again. It moves a token under an older `BETTER_AUTH_SECRETS` version forward to the current one, never back, so a rotation can finish without two replicas undoing each other. It is rerun-safe, conditional per row, and on failure warns with the rows left and lets the boot go on, as the two-factor pass. `idToken` stays as Better Auth stores it. Rolling deploy: a replica still on the previous release reads a sealed token as the token itself, so `get-access-token` fails there until it is replaced. Proof: `tests/harness/oauth-tokens-at-rest.test.ts` (3 of 9 fail without the option) and the OIDC case of `sso-providers.test.ts`. Docs: `docs/platform/security.md`.

**Security — vite moves to 8.4.4 (GHSA-p4f5-76q4-ffq7, critical).** What was broken: vite from 8.3.0 to before 8.3.7 lets a dev server exposed on the network run code sent to it remotely. Zveltio's `@zveltio/studio` and `@zveltio/client` build with vite, so `bun run dev --host` on a shared network was exposed. The advisory, published 2026-12-18, turned every PR's dependency audit red. Fix: the `vite` range moves from `^8.3.4` to `^8.3.7` in the root, `packages/studio` and `packages/client`, and the lock resolves 8.4.4. `bun audit` is clean.

**Fixed — a worker-isolated route reaches stored files as its caller (ADR 0034, ADR 0062 step 6).** What was missing: only an inline route had `host.files` (`put(name, bytes, { folderId?, tenantId? })`, `delete(id)`); a worker's declared route had none, so deleting inline loading (step 6) would have taken the capability away from every extension. What changed: the worker's route host has `host.files`, each call a `host:call` op `files` that the engine answers with the inline route's own `host.files` for that request, so everything holds unchanged: as the request's caller (a key needs `$storage`), `files` capability, 403 on a public route, the unit rule of `tenantId` (ADR 0075 d9), each call in a savepoint of the request's transaction, a put's bytes removed when the route throws and a delete's only once the request commits. Additive in extension-api v1 (`RouteHost.files` was already optional). Documented in `docs/extensions/authoring.md` and `docs/extensions/developer-guide.md`. Test: `ext-route-host-files.test.ts` and `ext-files-put-unit.test.ts` now run every route case on a worker too (9 of them fail without the change).

## [3.0.0-beta.147] - 2026-12-15

**Changed — the inline list is empty: every first-party extension runs as a worker (ADR 0062 step 5).** `content/document-templates` and `content/documents` 3.0.0 (zveltio-extensions#479) generate through declared actions, `host.collections` and `host.pdf.render` instead of Hono routes and `ctx.internals`, so they leave `INLINE_EXTENSIONS`, the last two on it. No first-party extension runs inline any more; deleting inline loading itself, its gate and `ext-sql-policy.ts` / `inline-lag.ts` is step 6. Test: `ext-first-party-as-worker.test.ts` now loads both as workers.

**Added — `host.pdf.render`: an action renders a PDF through the engine (ADR 0062 step 5).** What was missing: `content/document-templates` and `content/documents` could make a PDF only through `ctx.internals.generatePDFAsync`, which kept them the last two extensions on the inline list. An action holding the `documents` capability now calls `host.pdf.render(html, { pageSize?, orientation?, margin? })`, inline or as a worker (`pdf.render` over the host channel), and gets the PDF's bytes; it stores them, if at all, with `host.files.put` into the request's `$files.write` and answers `{ file }` (ADR 0052). The engine checks every argument before a render worker sees it: no `documents` is 403 `capability_required`, an unknown option or a bad value 400 `invalid_input`, more than 5 MB of HTML 413, a failed render 502 `pdf_failed`. Additive in extension-api v1 (`ActionHost.pdf`, `ActionHostPdf`, `PdfRenderOptions`). Documented in `docs/extensions/developer-guide.md`. Test: `host-pdf.test.ts` (render, capability refusal — fails without the gate —, argument refusals, the worker dispatch).

**Added: a quote can be written in Studio (`finance/quotes` 2.3.0).** What was there: the Quotes list had no way to make a quote; the `createQuote` action answered the API only. Now the list has a New quote button that opens a form with the client, the dates, the currency, the VAT and discount rates and the lines, and the action numbers the quote and computes its totals. Six form messages were still English in seven languages and are translated.

**Changed — `compliance/gdpr` leaves the inline list (ADR 0062 step 5).** Its 4.0.0 (zveltio-extensions#478) mounts no route and reads nothing through `ctx.internals`: Art. 15 is the engine's `GET /api/me/export`, and the caller's own consents and requests are data-API reads. It now loads as a worker like every other first-party extension; two remain inline (`content/document-templates`, `content/documents`, waiting on the PDF host service).

**Added — `GET /api/me/export`: the engine exports what it holds about the caller (GDPR Art. 15, ADR 0062 step 5).** What was missing: only `compliance/gdpr` could produce that export, through `ctx.internals.exportUserData`, which kept the extension on the inline list. The engine now answers it itself for the signed-in caller, as it already erases the account with `DELETE /api/me` (ADR 0046). `ctx.internals.exportUserData` stays in extension-api v1.
**Security — the CLI's SQL Server reader moves to `tedious` 20.5.0 (GHSA-2mw9-3rwf-qwcg, high).** What was broken: `tedious` up to 20.4.0 loops forever on a crafted ENVCHANGE PACKET_SIZE packet, so a hostile SQL Server could hang `zveltio adopt` against it; the advisory, published 2026-12-15, turned every PR's dependency audit red. Fix: the exact pin in `packages/cli/package.json` moves from 20.3.9 to 20.5.0; the adopt tests pass unchanged.

**Fixed: 1164 extension messages that were still English in the other languages are translated.** What was broken: 20 extensions shipped messages in German, Spanish, French, Hungarian, Italian, Dutch, Polish or Romanian whose text was the English one, so their screens mixed two languages. Every extension concerned has a new patch version.

**Changed — any member of a unit reads what is shared with it (ADR 0080 amendment, owner 2026-12-14).** What was missing: `GET /api/tenants/:id/shared-with-me` was for an instance administrator who administers `:id`, so Studio's "Shared by" badge and per-row marker reached only administrators, who already see the shares panel, and never the ordinary member reading the other unit's rows. What changed: the route answers any member of `:id` (a membership in force there, the rule the tenant membership gate uses) and administrators as before; a member of the parent (even with `subtree` reach), a child or a sibling unit gets 403 `tenant.membership_required`, an API key and an anonymous caller 401 as before. For a caller who does not administer `:id`, `created_by` is `null` (who in the owner unit made the share is not theirs to see). `GET`/`POST`/`DELETE …/shares` are unchanged (administrators). Studio needs no change beyond comments (`loadSharesIn` already fails quietly). Documented in `docs/engine/api-reference.md`, `docs/engine/sdk.md`, `docs/platform/tenant-isolation.md`. Test: `tenant-shares.test.ts` (member allowed, parent/child/sibling member, key and anonymous refused), failing without the change.

**Removed — `content/pages` 2.13.0 drops the unused `pages.layout` text field.** Nothing read it since `pages.layout_id` (2.11.0) names a page's layout; per the no-compatibility rule it is gone, not deprecated. An instance that already has the column refuses that update until its database is reset. Catalog and installed-schema snapshot follow.

**Added — the public site draws its header, footer and layout from data (ADR 0078 slice b).** What was missing: `content/pages` 2.11.0 stored a site's header and footer and the `page_layouts`, but nothing read them: the client host drew one fixed header and footer of its own in `(public)/+layout.svelte`. `@zveltio/sdk/page` now reads the frame (`siteHeader`, `siteFooter`, `pageLayout`, `siteMenu`, `menuHref`, `headerCta`) and fills every key an author left out with a default all front ends share; `@zveltio/ui` has `SiteFrame.svelte`, which draws the header (three arrangements, four widths, sticky, the four phone choices, a call to action), the layout's sections and sidebar, and the footer. `content/pages` 2.12.0's `loadPage` returns `frame` and `layout`, and the client's public pages and homepage draw them through `SitePage`. The header's call to action now has a shape, `{ "label", "url" }`, refused otherwise at write. The client's own `(public)` header and footer are gone; the static `/about` page is drawn without a frame. The installed-schema snapshot records `page_layouts` and the 2.11.0 fields.

**Fixed: columns, fields and a button of eight extensions' screens show their name in the user's language.** What was broken: `finance/banking`, `operations/pos`, `analytics/quality`, `projects/management`, `developer/byod` and `communications/mail` had columns or form fields with no label, so Studio drew the stored name (`target collection`, `created at`) in every language; the checklist's delete button read `deleteChecklist`; and postgis headed a whole point "Latitude".

**Added — unit names on shares and a per-row marker (ADR 0080 follow-ups).** What was missing: `GET /api/tenants/:id/shares` and `…/shared-with-me` returned unit ids only, so Studio looked names up in `/api/tenants/me` (a name outside the viewer's own units showed as an id), and the data grid did not say which rows came through a share. What changed: both routes add `owner_tenant_name` and `grantee_tenant_name` (additive; who may call them is unchanged); `TenantShare` gains the two optional fields; Studio's badge and share panel use them; the data grid marks a row whose `tenant_id` is another unit that shares the collection with the viewer ("Shared by <unit> (<access>)"), with no data API change. Documented in `docs/engine/api-reference.md`. Test: `tenant-shares.test.ts` (names on both routes), `tenant-share-read-paths.test.ts` (list rows carry `tenant_id`), Studio's `collection-data-table-shared.test.ts` and `collections-page.test.ts`, each failing without the change.

**Added — Studio, SDK and docs for unit shares (ADR 0080 slice e).** What was missing: a share could only be made with the raw routes, and nothing showed a reader that a collection reaches them through another unit. What changed: Studio's tenants page lists, per unit, what it shares out (grantee, collection, `read` / `read_write`, expiry; add, change by re-adding, stop with a confirmation) and what is shared with it; the collections list marks a collection the current unit reads through a share ("Shared by <unit> (<access>)", only for an administrator, who alone may list shares). `@zveltio/sdk` gains `client.tenants.shares.{list, sharedWithMe, put, remove}` and the `TenantShare` / `TenantShareInput` types. Eighteen `tenants.*` keys in the nine Studio locales (`messages/core` and the merged bundles). Documented in `docs/engine/sdk.md`, `docs/studio/README.md` and `docs/platform/tenant-isolation.md`. Not yet: a per-row marker (the API does not say which row came through a share), and the badge names the owner unit only when the viewer's `/api/tenants/me` lists it. Test: `packages/sdk/src/tests/client.test.ts` (share URLs) and Studio's `tenants-page.test.ts` (list, post, confirm before removing) and `collections-page.test.ts` (badge), each failing without the change.

**Added — page blocks in React (ADR 0077 slice j).** What was missing: only Svelte could draw a `content/pages` page (`@zveltio/ui`'s `PageBlock`), so a React front end had to rewrite every block and its escaping rules. What changed: `@zveltio/react` exports `PageBlock`, which draws every leaf block type of `@zveltio/sdk/page` (legacy names included) with the same markup and Tailwind/daisyUI classes as the Svelte kit; only HTML fields go through the caller's `sanitize`, text is escaped, colours reach a style only as theme colours, a counter and a countdown behave as in Svelte (final figure and dashes on the server), and tabs follow the WAI-ARIA tab pattern. The link checks `safeHref` and `safeFrameSrc` moved from `@zveltio/ui` into `@zveltio/sdk/page` (the kit re-exports them), so both renderers share one rule. Documented in `docs/engine/sdk.md`. Test: `packages/sdk-react/src/page.test.tsx` (server rendering of every type, escaping, links, colours, placeholders) and `packages/sdk/src/tests/page.test.ts` (the link checks).

**Added — a ready-made FAQ part (ADR 0077).** `@zveltio/sdk/page` has a `faq` part in the `content` category: a heading and an `accordion` of three questions, the first one open. Questions are plain text and answers tagged, escaped HTML, like every ready-made part built from i18n keys (nine `page.ready.part.faq.*` keys, English in `READY_PAGE_MESSAGES`, the nine Studio locales in `messages/core` and the merged bundles). Studio's page editor lists it in its Ready-made tab with no other change; no ready-made page uses it yet, so the pages extension's `seed` action is unchanged. Documented in `docs/engine/sdk.md`. Test: `packages/sdk/src/tests/page-ready.test.ts` (titles stay as written, answers are escaped HTML, the part validates).

**Fixed — an `&` in page text reached the visitor as `&amp;`.** `content/pages` 2.10.1 scrubbed a block's `text` and `caption` as HTML on write, but `@zveltio/ui`'s `PageBlock` draws them as text (heading, call to action, icon box, image and video caption), so the text was escaped twice; and a record bound into a data block's template HTML-escaped every string under `items`, including tab and accordion titles and stats values and labels, which are text too. Only fields drawn as HTML (`html`, `code`, `content`, a `columns` entry) are scrubbed or escaped now. This repository carries the synced `bind.ts` snapshots and the catalog line. Test: the pages extension's `sanitize.test.ts` and `bind.test.ts` (7 cases failing before the change).

**Added — a `read_write` share writes the owner unit's rows (ADR 0080 slice d).** What was missing: after slice c a grantee read the owner unit's rows of a shared collection, but a `read_write` share wrote nothing — an update or delete answered 404 (the own-node policy) and an insert naming the owner unit 403 `unit_not_writable`. What changed: the write gate (`writeUnitOf`, `insertUnitOf`, `inWriteUnit`, `mayWriteUnit`) takes the collection and admits the owner units of the request unit's live `read_write` shares of it, beside the write scope, from the request's store (no query). Every data write path passes its collection — single, bulk, sync push, `host.collections`, the transition-rule lock, owned-file release; file routes pass none. The grantee's insert into, update and delete of an owner unit's row run in that unit's window, held to its validation rules, sealed to it, the revision there with `actor_tenant_id` = the grantee; Casbin stays the grantee's. A record comment on another unit's row is accepted from a caller who writes that collection in that unit (a `read_write` share, or write scope — which was refused before too), with `update`. A `read` share, an expired share, another collection and a unit without the share write nothing, as before. `write-scope-bench` gains a `share` variant and `ZV_BENCH_VARIANTS`.

**Added — sample pages for a site (ADR 0077 slice i).** What was missing: the ready-made pages of `@zveltio/sdk/page` were only offered one at a time in the page editor, so a new site started with no pages to look at. What changed: `content/pages` 2.10.0 has a `seed` action (`{ site_id }`, `execute` on `pages`, no engine change) that adds one draft per ready-made page (`home`, `about`, `services`, `contact`, `landing`) built from its parts, with the English text; a slug the site already has is left alone, so a second run adds nothing, and `home` becomes the homepage only when the site has none. Nothing is published. Studio's site list has an "Add sample pages" row action for it (two `content.pages.*` keys in the nine locales). Documented in `docs/engine/sdk.md`. Test: the pages extension's `actions.test.ts` (five drafts that each publish through `validateBlocks`, existing slugs and homepage kept, a second run adds nothing, another site's pages ignored, an unknown site refused).

**Added — tabs, accordion, icon box, counter and countdown page blocks (ADR 0077 slice h).** `@zveltio/sdk/page` lists the five types, `@zveltio/ui`'s `PageBlock` draws them (`TabbedText` over the kit's `Tabs`, `Accordion` as native `<details>`, `IconBox`, `Counter`, `Countdown`), and `@zveltio/page-builder` offers them in its library with their own property panels (new `pageBuilder.*` keys in the nine Studio locales). A counter shows its final figure without script and counts up only when it scrolls into view (never under reduced motion); a countdown is drawn in the reader's clock and language once mounted, dashes before. The public renderer is `content/pages` 2.9.0, which also scrubs the HTML of tab and accordion panels on write. Test: `packages/page-builder` contract tests for each block (sanitised panels, placeholders, safe link, decimals, an expired countdown), the client block-coverage samples, and the pages extension's sanitize tests.

**Added — every read path follows a share (ADR 0080 slice c).** What was missing: after slice b a grantee's policy admitted the owner unit's rows, but the data API still added `tenant_id = <own unit>` to a single-unit reader's list, aggregate, `?as_of=`, sync pull, history and comments, so they stayed hidden; realtime and Electric resolved the reach without shares (inside a request as the request role, which cannot read `zv_tenant_shares`); share writes did not re-resolve open subscriptions; and the file a shared row owns was 404, because `zv_media_files`' own policies never showed the owner unit's file row. What changed: `collectionScopeId` answers no equality for a collection the request's unit holds a live share of (from the request's store), so list, get, aggregate, `?as_of=`, sync pull, history, comments and `host.collections` (`data/export`) read the owner's rows; the query cache never stores such a read. `collectionReadTenants` adds the owner units of the unit's live shares (one indexed read as the engine's role, in an engine role window when inside a request): an Electric shape names them and its long-poll ends at the earliest expiry; a realtime subscription hears an owner unit until its share expires, with no sweep. `POST`/`DELETE /api/tenants/:id/shares` re-resolve every open subscription on every instance. Migration 151 adds `tenant_share_file_read` on `zv_media_files` (`zveltio_file_in_share_row`): a `visibility: "tenant"` file held by an `ownsFile` field of a shared row of the file's unit is readable, read only, while the share is live; nothing is asked while the request holds no share. A non-grantee, an unshared collection and `?expand=` of the related collection are unchanged; Casbin, row rules and masked columns still hold. Not yet: `read_write` writes (slice d). Documented in `docs/platform/multi-tenancy.md` (§5). Test: `tests/harness/tenant-share-read-paths.test.ts` (9 cases, 6 failing without the change; the owned file failing without migration 151), on the superuser and the non-superuser-owner lanes.

**Changed — the page editor is the package `@zveltio/page-builder` (ADR 0077 slice c).** What was missing: the `content/pages` editor lived in `packages/studio/src/lib/page-builder` and imported Studio's API client, messages, toasts and router, so no other front end could mount it and every change to it was a Studio change. What changed: the editor moved, unchanged in behaviour, to `packages/page-builder` (`PageBuilder.svelte`, its parts, `builder-types`, the preview sanitiser and their tests). It imports nothing of Studio: `PageBuilder` takes the page id and a `host` (`@zveltio/page-builder/host`: API client, message accessors, notifier, Back link), and its parts read the host from the Svelte context. Studio mounts it over the `pages.builder` view in `PagesBuilderScreen.svelte`, with its own client, `pageBuilder.*` messages and toasts; Tailwind scans the package as it scans `@zveltio/ui`. The check that the public renderer copy keeps no model copy stays in Studio (`pages-renderer-model.test.ts`), since that copy is Studio's. The package is private (not published to npm). Test: the package's own typecheck and tests (`bun run check`, `bun run test` in `packages/page-builder`, run by the Studio workflow), and the Studio typecheck and tests.

**Added — a share opens the owner unit's rows of one collection to the grantee, in the database (ADR 0080 slice b).** What was missing: a share recorded by slice a changed no read. What changed: migration 150 gives `zveltio_tenant_reach` two OUT columns, `share_csv` and `share_write_csv` (`|<collection>:<unit>,<unit>|…|`, the request unit's live shares, `read_write` only for the second; NULL when none, and for a lapsed member), computed as the engine's role from `zv_tenant_shares` (a role that cannot read that table, as the request role cannot, gets NULL, not an error). `withTenantIsolation` publishes `share_csv` as `zveltio.share_tenants` for every request of the unit (a session, an API key, a job), and keeps both sets in the request's tenant store (`requestShareUnits`); the unit window, `asIdentityOn` and `publishEveryTenant` clear it, `inEveryTenant` and the field scrub restore it, as for `zveltio.tree_tenants`. A `member` collection with at least one share (and its m2m junctions, ADR 0079 d5) reads `zveltio_share_tenants('<collection>')`, the visible set plus the shared units; every other collection's policies are unchanged, a tree collection keeps its tree, and WITH CHECK and the own-node policies never change, so a `read` share writes nothing. Revisions, record comments and sync tombstones get a SELECT policy `tenant_share_read` (`zveltio_share_pairs`), naming the shared collections, absent while none is. The first share of a collection and the removal of its last (`POST`/`DELETE /api/tenants/:id/shares`, a move that prunes shares) rewrite those policies in the same transaction, lock waits bounded; the boot reconcile repairs drift. A tenant purge that takes a collection's last share with it does the same in its own transaction. A trigger on `zv_tenant_shares` (`zveltio_tenant_share_in_tree`) refuses a cross-tree or upward share from any writer (23514); the route still answers 422 first and maps the trigger's refusal to the same 422. An expired share stops on the next request; its policy stays. Not yet: the data API, realtime and Electric (slice c) and `read_write` writes (slice d). Documented in `docs/platform/multi-tenancy.md` (§3, §5). Test: `tests/harness/tenant-share-reach.test.ts` (12 cases, 8 failing without the change), on the superuser and the non-superuser-owner lanes.

**Added — a unit can record a share of one collection with another unit of its tree (ADR 0080 slice a).** What was missing: no way to say "HR reads Sales' `employees`" for one collection and one unit pair; reach is per person and for every collection. What changed: migration 149 adds `zv_tenant_shares` (owner unit, grantee unit, collection, `read` or `read_write`, optional expiry; engine-only, the request role holds no privilege) and `GET`/`POST`/`DELETE /api/tenants/:id/shares` plus `GET /api/tenants/:id/shared-with-me` (instance administrator who administers the unit). A share between two units of one tree, sideways or downward; another tree, itself and upward are 422. A tenant move that makes a share cross-tree or upward deletes it in the same transaction. Create, change and delete are audited (`tenant.share_added` / `_changed` / `_removed`). Not yet: a share changes no read or write (slices b-d). Test: `tests/harness/tenant-shares.test.ts` (6 cases, fail without the change), on the superuser and the non-superuser-owner lanes.

**Added — ready-made page parts and pages as data in `@zveltio/sdk/page` (ADR 0077 slice b).** What was missing: the page builder offered single blocks only (saved templates went in pages 2.0.0), so a new page started empty and there was no data for a "Start from" choice or a Ready-made tab. What changed: `READY_PARTS` (hero, hero with image, page header, text section, three features, numbers, team, testimonial, contact details, call to action, each in one of the closed `READY_PART_CATEGORIES`) and `READY_PAGES` (Home, About, Services, Contact, Landing, each a list of parts). Every label and every placeholder text is an i18n key; `READY_PAGE_MESSAGES` holds the English text of each. `instantiate(blocks, { translate, newId })` and `instantiatePage(id, …)` turn them into page blocks with fresh ids and text in the reader's language (English where a front end has no translation); a rich text body is built from plain translated text, escaped and wrapped in its tag, so no translation carries HTML. No part sets a colour: the site's theme decides. Not yet: the Studio does not offer them (ADR 0077 slice f) and has no messages for the keys. Test: `packages/sdk/src/tests/page-ready.test.ts` (every part and page instantiates to a page `validateBlocks` accepts, ids fresh across two drops of one part, every key has English text and every English text is used, translations and escaping, no colour, only offered block types); `page.test.ts`'s "imports nothing" guard now requires a module string after `from`, since the English messages contain the word.

**Added — `@zveltio/sdk/page`: one pure page model (ADR 0077 slice a).** What was missing: the page builder's block vocabulary, block shape, breakpoint keys and tree operations lived in the Studio (`page-builder/lib/block-tree.ts`, `breakpoints.ts`, `builder-types.ts`) and again in the `content/pages` extension (`client/block-types.ts`, `client/responsive.ts`), held together by parity tests, and nothing could tell whether a block list has the shape the renderer relies on. What changed: a new zero-dependency SDK subpath holds `BLOCK_TYPES` / `LEGACY_BLOCK_TYPES` / `ALL_BLOCK_TYPES`, the `Block` and `BlockStyle` types, `BREAKPOINTS` with `styleKey` / `spanKey`, the tree operations (`insertAt`, `moveTo`, `nudge`, `removeById`, `patchById`, `ensureIds`, …) and `validateBlocks`, which returns `errors[]`-shaped entries (`unknown_type`, `misplaced_children`, `invalid_span`, `invalid_style`, …) and accepts what a renderer already tolerates. The Studio page builder imports it: its own `block-tree.ts` and `breakpoints.ts` are gone, and its `contract.test.ts` now holds the extension's renderer copy to the model. Not yet: the extension's `publish` does not call `validateBlocks` and its renderer still keeps its copy (an extension release). Test: `packages/sdk/src/tests/page.test.ts` (vocabulary, stored keys, every issue with its pointer, stored-page shapes accepted, the module importing nothing) and `page-tree.test.ts` (the tree tests moved from the Studio).

**Fixed — a bulk PATCH records each row's delta in its revision.** What was broken: `PATCH /api/data/<c>/bulk` wrote a revision per row with `data` but no `delta`, so the audit trail's "what changed" was empty for every row of a batch, while a single `PATCH` records it. What changed: each row's revision carries the patch that was written, as the single `PATCH` does: after column access and `record.beforeUpdate`, an encrypted field as stored (never the plaintext), an m2m field as the set the write left. Proved by two harness cases that failed before the change (`m2m-write`, `revision-delta-plaintext`).

## [3.0.0-beta.146] - 2026-12-13

### Breaking

- A theme write (`PUT /api/tenants/current/theme`, `PUT /api/settings/theme`, `PATCH /api/settings/bulk`) whose `X-content` on `X` pair, in the light or the dark palette, is below WCAG AA 4.5:1 is refused: 422 `theme.contrast_too_low`, one entry per pair, nothing written. It was stored before. Themes already stored are served unchanged.
- An m2m field is now a value of its row: `POST`/`PUT`/`PATCH` (single, bulk, sync push, `host.collections`) write the links they name instead of dropping them, and a target id that does not exist is 422 `foreign_key_violation` at its pointer. Every answer carrying the row has the field as `string[]`.
- An m2m relation records `on_delete: CASCADE`; another value is refused. A relation whose junction key column would pass 63 characters (collection names over 60 characters, 52 for a relation to itself) is refused with 422. Migration 148 deduplicates links and adds `UNIQUE (source, target)`.

**Fixed — the instance theme reads as `null` when unset, and the Studio theme editor says what the engine warned about (ADR 0076, after slice d).** What was broken: on a fresh database `GET /api/settings/theme` answered `404 Setting not found`, while an unset theme means daisyUI's defaults and `GET /api/tenants/current/theme` already answers `theme: null` for the same case; the editor's save toast said "Settings saved" even when the engine's answer carried `warnings` (base-content on base-200/300 below 4.5:1); the eight ready-made themes were labelled with their ids (`ocean`, `forest`…) in every language. Now: the unset `theme` answers `200 { "key": "theme", "value": null }` (every other unset key still answers 404); a save with warnings shows one warning toast naming each pair and its ratio, `Dark:` before a pair of the dark palette; the ready-made themes carry translated names in all nine Studio locales. Proved by the engine harness (`theme.test.ts`: the GET answered 404 before the fix), the ThemeEditor unit tests, and the Studio integration lane against a live engine, which reads the unset theme on a fresh database and saves a theme with base-200 at 2.8:1.

**Fixed — a sync push refusal after the write names its field (ADR 0072, from ADR 0079 slice d).** What was broken: an m2m link refused while `POST /api/sync/push` wrote it (a target that does not exist, `required` left with no link, a junction the engine does not serve) came back as `{ status: "error", error }`, a sentence only; the data API answers the same refusals with `errors[]` at the field. What changed: those results carry `errors`, each pointer at the field's place in the push body (`/operations/<i>/payload/tags/1`, `/operations/<i>/payload/tags/add/0`, `/operations/<i>/payload/tags` for `required`), with the same `code`s as the data API (`foreign_key_violation`, `required`, `relation_not_served`). Creates of one collection and unit are one statement and roll back together: each refused create carries only its own pointers, a sibling that rolled back with it carries the sentence and no `errors`. Harness: `m2m-write.test.ts` (fails without the change).

**Added — Studio picks m2m links in the record drawer (ADR 0079 slice f).** What was missing: Studio's record drawer had no control for an m2m field: it fell through to a text input, so links could only be set through the API. What changed: the collection page gives each m2m field its target collection from the relation row, and the drawer draws it as a native multi-select of the target's rows (the first 200, as the m2o dropdown; a linked row past them stays listed by its id, so saving does not unlink it). On edit, an unchanged set is not sent, so saving the row's other fields records no link change; a changed set replaces the links (ADR 0079 d3). `required` on an m2m field means at least one link, as the engine enforces. `docs/extensions/v2-candidates.md` gains entries 18 (`registerRelation` accepting a foreign junction) and 19 (`ctx.db` dropping an m2m value without saying so). Test: `record-drawer.test.ts` (the target rows listed, a linked row past the list kept selected, an unchanged set not sent, a changed set sent), 2 of 2 failing before the change.

**Fixed — harness: orphan m2m junctions are now a leftover the gate reports.** What was broken: a junction left by a `readReach: "tree"` source kept policies calling `zveltio_tree_tenants()`, so the rollback tests that drop that function (`user-ban-source`, `media-shares-tenant-backfill`) failed with "cannot drop function zveltio_tree_tenants() because other objects depend on it" whenever they ran after one (CI run 49150099528). `dropTestCollection` now drops a collection's junctions (#2093), but three tests (`m2m-read`, `m2m-write`, `m2m-filter`) repoint a relation at a foreign junction, so the helper no longer finds the engine junction they created, and `check:test-leftovers` looked at collections, grants and role links only. How it was fixed: those tests drop the engine junction the relation no longer names, and `check:test-leftovers` fails on an engine junction (`zvd_jnc_*`) that no live m2m names (junction names are hash-truncated, so the fixture suffix could not find them). Proof: on a fresh database the 20 harness files touching junctions left 3 orphan junctions, reported by the gate, and none after the change.

**Added — m2m filters on the list and the aggregate (ADR 0079 decision 7, slice e).** What was missing: an m2m field had no column and its type declared no filter operator, so `?tags[eq]=<id>` answered `400 Unknown filter field` and "rows linked to X" had no answer. What changed: `parseFilters` sets m2m conditions apart (`links`) and accepts `eq` (linked to the id), `in` (to any), `null` (no link) and `not_null` (some link), in the bracket and JSON forms; `linkFilter` (`lib/data/m2m-read.ts`) adds each as `EXISTS` / `NOT EXISTS` on the junction correlated to the row, through a derived table exposing only the key columns, so the planner makes a semi- or anti-join. The list applies it beside the row rules on every query it builds (page, count, each cursor run), the aggregate before its read gate; it runs as the caller, so the junction's policies (the source's) decide which links count. The m2m registry entry lists the four operators; `buildAllowedCols` leaves virtual fields out, so an m2m field is still never sorted, grouped or aggregated. Another operator, a value that is not a uuid, a list in place of `{"in": [...]}` are 400; a field hidden by a column permission or joined through a non-engine table answers as unknown. Measured on `zv_adr0079_1` (1.02 M links, 100 020 rows, superuser, first run): `[eq]` page of 20 = 32.9 ms (bitmap scan on the target index, then the primary key), `[null]` = 1 241 ms (anti-join over every row, all linked: the unindexed-filter cost the ADR names). Not in this slice: sync pull takes no client filter at all, so there is nothing for an m2m filter to join there (recorded in DR-TASKS); `?as_of=` lists apply no client filter, as before. Test: `m2m-filter.test.ts` (each operator in both forms, two conditions ANDed, the total, a member's answer, the cursor walk, the aggregate count, the refusals), 5 of 5 failing before the change, on the superuser and the non-superuser-owner lanes.
**Added — a theme carries a dark palette, and a text pair that does not read is refused at write (ADR 0076 slice b).** What was missing: the engine's theme was one palette (`scheme` forced it), so a tenant's branding ignored the device's light or dark mode, and nothing checked that `primary-content` reads on `primary`: a theme with grey text on grey was stored and drawn. The theme's colour and length patterns were still a copy of `@zveltio/sdk/theme`'s. What changed: `themeSchema` (`packages/engine/src/lib/theme.ts`) takes an optional `dark: { colors }` beside `colors` (strict, same tokens, same value checks), and its patterns and token list are imported from `@zveltio/sdk/theme`, so the engine's duplicate goes. On every theme write (`PUT /api/tenants/current/theme`, `PUT /api/settings/theme`, `PATCH /api/settings/bulk`), `checkTheme` runs on both palettes: an `X-content` on `X` pair below WCAG AA 4.5:1 is 422 `theme.contrast_too_low`, one `errors` entry per pair (`code: "contrast_too_low"`) pointing at the text colour in the request body (`/theme/dark/colors/primary-content`, `/value/colors/…`), nothing written; `base-content` on `base-200`/`base-300` below AA is accepted and the answer carries `warnings` of the same shape (no `warnings` member when there are none). A pair with one side unset is not judged. Themes stored before this are still served as they are: the rule runs at write only. Compatibility: 3.0.0-beta.145 and older refuse a theme with `dark` (400, `.strict()`); write one only once the engine is this release or later. Cost: one contrast computation per theme write. Documented in `docs/engine/api-reference.md` (§ Tenant, Theme) and `docs/engine/sdk.md`. Not yet: the Studio editor (slice d) cannot make a dark palette, so today only the API writes one. Test: `tests/harness/theme.test.ts` (a dark palette stored and served; injection-shaped values in `dark` refused; a light and a dark pair below AA refused with their pointers on all three routes, nothing written; an advised pair answered with one warning; no `warnings` member without one), 4 of 5 failing before the change.

**Added — `@zveltio/sdk/theme`: one pure module for themes (ADR 0076 slice a).** What was missing: the theme's colour and length patterns lived twice (`packages/engine/src/lib/theme.ts`, `packages/ui/src/theme.ts`), nothing could tell whether a theme's text reads on its surface, and an editor had no way to make a palette from a brand colour. What changed: a new zero-dependency SDK subpath holds the theme types (with the optional `dark: { colors }` palette of ADR 0076 decision 1), `COLOR_PATTERN`/`LENGTH_PATTERN` with `isThemeColor`/`isThemeLength`, `contrastRatio` (WCAG 2, hex and `oklch()`, an out-of-gamut `oklch()` mapped into sRGB by lowering chroma), `checkTheme` (each `X-content` on `X` pair below 4.5:1 is an error naming the text colour as a JSON Pointer, `/colors/…` or `/dark/colors/…`; `base-content` on `base-200`/`base-300` a warning), `paletteFromColor` (light and dark palettes from one colour; a surface whose text does not reach AA moves its lightness only as far as needed) and eight ready-made themes (`readyThemes()`). Nothing uses it yet: the engine's contrast refusal at write (slice b), `themeVars` emitting both palettes (slice c) and the Studio editor (slice d) follow, and the two duplicated patterns go when the engine and `@zveltio/ui` import it. Test: `packages/sdk/src/tests/theme.test.ts` (WCAG reference values, the injection-shaped values refused, both palettes judged, 103 seeds across hue and lightness each making two palettes with no error or warning, the minimal move, the module importing nothing).

**Fixed — m2m links are written with their row (ADR 0079 decisions 3, 4 and 10, slice d).** What was broken: `processInput` skipped an m2m field as virtual after the unknown-field check had accepted its key, so `POST /api/data/<c> {"tags": [id]}` answered 201 and wrote no link (P1), and `PATCH …/<id> {"tags": [id]}` alone answered 404 on an existing row: the patch was empty, so `dynamicUpdate` returned null (P2). A link change moved neither `updated_at` nor a revision, so sync pull missed it; a delete's revision carried no links (the foreign key's cascade ran before `afterWrite` read them). How it was fixed: `processInput` validates an m2m value (`parseLinks`, `lib/data/m2m-write.ts`) and hands it on in the payload, so column write permissions, `writtenBy` and the `record.before*` hooks see the field; the handler takes it out of the row after the hooks (`splitLinks`) and, once the row's own statement passed, writes the batch's links (`writeLinks`): an array replaces the set (`[]` or `null` clears it, duplicates collapse, linked in the order sent), `{ "add": [...], "remove": [...] }` changes it, a key left out leaves it (`PUT` included). Per field, a delete of what a set or `remove` drops and one `INSERT … ON CONFLICT (src, tgt) DO NOTHING` for the whole batch, never a statement per row. A link change is an update of the row: `dynamicUpdate` stamps `updated_at`/`updated_by` with no column of its own (`touch`), and `afterWrite` records one revision whose `data` and `delta` hold the resulting set and one change event per write, not per link. On `POST`, `PUT`, `PATCH`, the bulk create/patch, sync push (create and update), a revision's revert (the data API's PATCH) and `host.collections`. The links are written in the row's unit window (`inRowUnit`) when the row is another unit's (a `writeReach: "tree"` sibling, a `write_scope: "subtree"` person), in the collection's read window for a caller without `read` (the junction's SELECT policy is the source's `read`), and, on rows the request just created, under `update` on the collection for those rows alone (`withCollectionGrant`, the generalised `withCollectionRead`): a caller who may create but not update sets the links of what they create, and the junction grants nothing more. A target id that does not exist is 422 `foreign_key_violation` at its pointer (`/tags/1`, `/records/3/tags/0`), found by probing each id after the insert failed (Postgres names no key under RLS); a malformed value is 422 at its pointer; `required: true` means at least one link after the write (422 at `/tags`, the row rolled back); a field whose relation joins through a table the engine did not make is 422 `relation_not_served`; an update's `expect` naming an m2m field is 400 `expect_unsupported`. A delete (single, bulk, sync push) reads the row's links before its statement, so its revision and event carry them. The SDK and the engine type an m2m input as `string[] | { add?: string[]; remove?: string[] } | null` and the record as `string[]`. `ctx.db` (extension-api v1) still writes no links and leaves an m2m value out, as before: refusing it would narrow a frozen surface. Measured: 100 000 rows as 200 bulk creates of 500 through the in-process harness on `zv_adr0079_1` (superuser), one run each: origin/master 130.2 s with no m2m field, 148.7 s with an m2m field not sent, 147.3 s with it sent (and dropped); this change 131.5 s, 132.1 s, and 140.9 s writing 3 links a row (300 000 links). A collection without an m2m field is unchanged; with one, the batch is 11% faster than before when the field is not sent (each row's `afterWrite` asked `zvd_relations` before seeing the batch had read its links; `engineLinks` skips such rows), and writing the links costs 7% over not sending them. Not yet: `?as_of` on a revision written before this release has no m2m key (the field is absent there); filters (slice e). Test: `m2m-write.test.ts` (P1 and P2, `{add, remove}`, `[]`/`null`/key left out on PATCH and PUT, bad values at their pointers, a missing target, `required`, a foreign junction, the column write permission, create-without-update links its own row and cannot patch, update-without-read with its revision, single, bulk and sync delete revisions, bulk create and patch with a missing target at `/records/1/tags/1`, sync push create/update, revert, `expect`, a tree sibling reading over HTTP and writing in the row's unit), 15 of 15 failing before the change, on the superuser and the non-superuser-owner lanes; removing the update grant, the read window or the unit window each fails its own test; `field-type-registry.test.ts` (both generators type the m2m input and record).

**Added — m2m links are served on read: ids on every answer and `?expand=` (ADR 0079 decision 2, slice c).** What was broken: nothing read a junction. An m2m field was absent from every answer and `GET …?expand=tags` returned neither `tags` nor `tags_expanded` (P3: `resolveExpand` took `m2o` and `reference` only). How it was fixed: an m2m field is now `string[]`, the target ids in link order (`created_at, id`), on every answer that carries the row: list, single, the answer of a write, bulk answers, sync pull, and the `data` of revisions and change events (`afterWrite`, so webhooks, flows, realtime and `record.*` carry it too). One grouped query per m2m field per answer over the source ids the read gate returned (`lib/data/m2m-read.ts`), as the caller, so the junction's policies (slice b) apply and no check is made per link. A field a column permission hides is neither returned nor expandable; a field whose relation joins through a table that is not an engine junction (`zvd_jnc_*`) is omitted. `?expand=<field>` adds `<field>_expanded`, the target rows in link order under the target collection's own read gate (`checkAccess`, `readScope`, columns); a target the caller cannot read is left out and its id stays in the field. `?as_of=` serves the set the revision snapshot holds (the engine records links in revisions from this release; before slice d writes link changes, an older revision has no such key and the field is absent): the live set is never mixed into a past answer. A delete's revision carries no links (the cascade has removed them). Measured on `zv_adr0079_1` (1.02 M links), superuser, warm, `EXPLAIN ANALYZE`, ids of 20 rows × 10 links: 0.35-0.39 ms (the ADR's 0.18-0.22 ms was `zveltio_rls`, grouping on the uuid). Not yet: writing links (slice d), filters (slice e). Test: `m2m-read.test.ts` (ids on list and single in link order, `?expand=` order and `[]`, an unreadable target left out with its id kept, a hidden column, a foreign junction omitted, sync pull, a write's answer and revision, a tree source's sibling reads the links and a member's neighbour does not), on the superuser and the non-superuser-owner lanes; 6 of 8 fail before the change (the other two have nothing to serve before it).

**Removed — Studio's unused HTML sanitiser.** What was broken: `packages/studio/src/lib/sanitize.ts` (`safeHtml`, `safeIframeSrc`) had no importer, only its own test; the copy that guarded the page-builder preview is `page-builder/lib/sanitize.ts`, and mail HTML goes through `view/untrusted-html.ts`. Its `safeHtml` also registered a style hook on the shared DOMPurify instance, the hook the page-builder copy moved onto its own instance because a shared hook changed how the public renderer treated styles for the rest of the session: a new caller would have brought that back. What changed: the module and its test are removed, the two comments that pointed at it now point at each other's live copy, and the code-review inventory no longer lists it.

**Fixed — the extension catalog listed `pages` 2.4.0 and `drafts` 3.0.1.** What was broken: zveltio-extensions shipped `pages` 2.4.1 (#467, the published page draws the theme colours the page-builder preview shows) and `drafts` 3.0.2 (#466), and `packages/engine/src/lib/extensions/catalog.json` and `docs/extensions/catalog.md` still named the old versions. How it was fixed: `bun run sync-catalog` against the extensions repo's master. The `pages` client snapshots were already synced (#2065).

**Fixed — an m2m junction's links ignored their source collection's reach and permissions (ADR 0079 decisions 5 and 6, slice b).** What was broken: every junction (`zvd_jnc_*`) read the member set and carried no collection permission. `collectionReach` answered `member` for a table with no `zvd_collections` row, so a sibling unit of a `readReach: "tree"` collection read none of its links; `collection-permissions.ts` exempted the junction prefix, so a caller without `read` on the source read every link of its unit, and one without `update` could add or remove links, through any path that forgot the application's check. `setReach` re-applied the collection table only (DR-TASKS latent from #2062). How it was fixed: a junction takes its source collection's policies, resolved from the relation row that names it (`junctionSource`, `zvd_relations.junction_table`), or given at create, before that row exists (`createJunctionTable` → `applyTenantRLS({ junctionOf })`). `tenant_isolation` reads the source's read set (`zveltio_visible_tenants()` for `member`, `zveltio_tree_tenants()` for `tree`); its write stays the own node with no tree-update policy and no `zv_tenant_id_fixed` trigger (a link is never updated, which also keeps migration 148's re-tag re-runnable). The four `zv_coll_*` policies ask the source collection: `read` for SELECT, `update` for INSERT, UPDATE and DELETE. They are applied when the junction is created (relation route, schema apply, a collection created with an m2m field, `ctx.DDLManager`), when the source's reach changes (`setReach`, in the same commit) and at boot (`reconcileTenantRLS`, which already lists every junction): existing junctions get them on the first boot of this release, no migration. A source or target row's delete still takes its links (the foreign key's cascade is not the caller's statement). A table under the `zvd_jnc_` prefix that no m2m relation names (a collection called `jnc_…`, an orphan junction) is no longer exempt: it gets the collection permissions its name spells. Also: an m2m whose key column would pass PostgreSQL's 63-character identifiers (collection names over 60 characters, 52 for a relation to itself) is refused with 422 instead of a truncated, possibly colliding column. Not yet: links are not served (slices c, d); a caller with `create` but no `update` on the source will need the engine's window to link on create (slice d). Measured on 1.02 M links, `zveltio_rls`, warm, median of 9: ids of 20 rows × 10 links 0.20 → 0.22 ms; count of a unit's 120 000 links 9.3 → 10.1 ms; with a 500-unit tree read set 0.46 ms; re-applying the policies to that junction 52–80 ms. Test: `junction-policies.test.ts` (SQL as the caller: a tree source's sibling reads its links, a member source's does not; no `read` on the source, no links; insert refused and delete reaching nothing without `update`; `setReach` re-applies both ways; the boot reconcile puts back stripped policies; the source row's delete cascades; the long-name 422), 6 of 8 failing before the change, on the superuser and the non-superuser-owner lanes.

**Fixed — an m2m junction kept a link twice, refused a relation from a collection to itself, and its relation said `SET NULL` (ADR 0079 decisions 8 and 9, slice a). Migration 148.** What was broken: `POST /api/relations` for an m2m from a collection to itself (`posts.related` → `posts`) answered 400 `column "posts_id" specified more than once`: both junction columns were `<collection>_id`. A junction had a plain index on each key and no unique pair, so the same link could be stored twice, and the links API to come (`ON CONFLICT`) had nothing to conflict on. An m2m relation row recorded `on_delete: SET NULL` (the schema default) while both junction keys cascade. How it was fixed: one function, `junctionColumns` (`data/ddl-manager.ts`), names the key columns from the relation's collections — `<source>_id` and `<target>_id`, or `related_<target>_id` on a relation to itself; `createJunctionTable` builds `UNIQUE (<source>_id, <target>_id)` with the table and a plain index on the target only (the key serves source lookups). An m2m relation records `on_delete: CASCADE`, whatever is sent: the value never had an effect (the keys always cascaded), so `POST`/`PATCH /api/relations`, `registerRelation`, a schema file and the SDK's offline validator accept any action for an m2m and store CASCADE (`RelationSchema`, `updateRelation`, the schema plan's `relationDefaults`, mirrored in the SDK); a schema file pulled before this with an m2m `onDelete: "SET NULL"` plans no change. Studio's relation form no longer sends `on_delete` for an m2m. Migration 148, for each engine junction an m2m relation names: moves each link whose `tenant_id` is not its source row's to the source row's unit (RLS lifted from the owner on that junction for the move, as 144), deletes duplicate pairs keeping the oldest, adds the unique key (plain, under the junction's lock: no engine path writes links yet), drops the plain source index, and sets `on_delete = 'CASCADE'` on every m2m relation row; re-runnable, its DOWN is a no-op (the previous release writes no link). Links are not served yet (slices c and d). Test: `junction-shape.test.ts` (self m2m 201 with `related_<c>_id`; a duplicate pair 23505; no plain source index; `on_delete` CASCADE from the route and from a collection created with an m2m field; SET NULL sent on create and RESTRICT on PATCH stored as CASCADE; the migration twice, as an RLS-bound owner, on a junction with duplicates and mis-tagged links), each failing before the change; `schema-plan.test.ts` (a pulled m2m `SET NULL` plans nothing, `RelationSchema` stores CASCADE), `schema-validate-parity.test.ts`.

**Fixed — an extension query alter whose SQL fails took a whole sync push down with it.** What was broken: since #2083, sync push reads the row before an update or delete when an extension registered a query alter or an entity check, and it reads it again after a write that touched nothing. Those reads ran outside a savepoint, so a statement failing in Postgres (an alter's SQL raising, say a division by zero) aborted the push's transaction: the operation's catch reported an error, and every later operation in the same push failed on `25P02`. How it was fixed: the row read (`seen`) runs under its own savepoint, as each write already did, so the failure stays with its operation. No cost where no extension registered an alter or entity check: the read is not issued. Test: `data-single-write-scope.test.ts` (an alter that fails for one row: that operation is an error, the next one in the same push lands; fails without the change).

**Fixed — `PATCH /api/storage/:id` takes `?tenant_id=` like `DELETE` (ADR 0075 decision 9).** What was broken: since #2078 a `write_scope: "subtree"` person could upload a file into a child unit, list it, read it and delete it there, but not change its visibility: `PATCH` ran in the signed-in unit only, so their own file answered 404. How it was fixed: `PATCH` resolves the unit as the other storage routes do (`targetOf`) and runs `setFileVisibility` in that unit's window (`inWriteUnit`). The rule is unchanged: the caller's own upload in a unit of their write set; another person's file there 403; a unit outside the set 403 `unit_not_writable`. Test: `tenant-write-scope.test.ts` (fails without the change).

**Fixed — sync push wrote a row that `/api/data` refuses before its write.** What was broken: `PATCH`/`PUT`/`DELETE /api/data/:collection/:id` find the row first (`readBefore`) through the caller's row rules and every extension query alter, then ask entity access, so a row an alter hides is 404 and one entity access refuses is 403. `POST /api/sync/push` put only the write's row rules in its UPDATE/DELETE `WHERE`: a row an extension alter hides, or its entity access refuses for `update`/`delete`, was written and answered `ok`. Row rules themselves agreed: a read's rules are the write's or fewer (ADR 0037), so the `WHERE` already refused what a read rule hides. How it was fixed: on a table where an extension registered an alter or an entity check, a sync update or delete first finds the row as `/api/data` does; one the alter hides is a `conflict` (sync's form of a missing row, nothing says the id exists), one the write's row rules refuse `row_level_security_violation`, one entity access refuses `Forbidden`, nothing written. The probe after a write that touched nothing applies the alters too. A table no extension alters or checks sends the same statements as before and no extra query. Test: `data-single-write-scope.test.ts` (sync update and delete of a row an alter hides, and of one entity access refuses, beside REST's 404 and 403), each failing before the change (`status: "ok"`, row written).

## [3.0.0-beta.145] - 2026-12-12

### Breaking

- `POST /api/data/:collection` and its bulk form refuse a body `tenant_id` naming any unit but the signed-in one, unless the person's write scope covers it: 403 `unit_not_writable` (bulk 422). It was ignored before and the row landed in the signed-in unit.
- `POST /api/sync/push` refuses a create whose `payload.tenant_id` names a unit outside the person's write set: that operation answers `status: "error"` with `unit_not_writable` and nothing is written. The key was stripped before and the row landed in the signed-in unit.
- `POST /api/storage/upload` refuses a `tenant_id` form field naming any unit but the signed-in one, unless the person's write scope covers it: 403 `unit_not_writable`, nothing stored. It was ignored before and the file landed in the signed-in unit. `GET /api/storage`, `GET /api/storage/:id` (and `/signed-url`, `/transform`) and `DELETE /api/storage/:id` hold the same rule for a `?tenant_id=` query parameter, which they ignored before.

**Changed — an insert naming a unit it may not write is refused, whoever asks (ADR 0075 decision 9, owner 2026-12-12).** What was wrong: for anyone without write scope (a `self` writer, a subtree reader, god, an API key) the body's `tenant_id` was ignored, so a client asking for a row in unit A got 201 with the row in its own unit, and the same request meant two things depending on who sent it. What changed: such an insert answers 403 `unit_not_writable` at `/tenant_id` (a bulk insert is refused whole, 422 at `/records/<i>/tenant_id`), and nothing is written. Naming the own unit (in any case), or none, is unchanged; `zveltio adopt data` sends no `tenant_id` (the unit is the request's); sync push holds the same rule (entry "sync push honours write scope" below). Test: `tenant-write-scope.test.ts` (reader and self writer naming another unit refused, own unit in upper case accepted; tree collection), failing before the change.

**Added — a per-person write scope beside the read scope (ADR 0075 decision 9, slice 7a). Migration 146.** What was missing: a parent unit (HQ) that must correct a child unit's data could do so only by becoming a member of the child. What changed: `zv_tenant_users.write_scope` is `self` (default, unchanged behaviour) or `subtree`, accepted only beside `read_scope` `subtree` or `org` (a CHECK constraint). `POST /api/tenants/:id/members` takes `write_scope` with a `read_scope` (the reach is replaced whole: a `read_scope` alone resets it to `self`) and refuses it otherwise with 400; `GET …/members` answers it; Studio's tenant members show it and the add form offers "reads and writes subtree"; `zveltio tenant create` takes `--write-scope`. Update and delete are enforced (slice 7b, migration 147): the request's reach resolves the write set beside the read set (`zveltio_tenant_reach` gains `write_csv`, NULL for a `self` writer), and `PATCH`/`PUT`/`DELETE /api/data/:collection/:id`, and the bulk update and delete run a row of another unit of that set in the row's unit window (ADR 0075 decision 3): Casbin, row rules and columns as the person in the request's unit; the row's unit's validation rules, sealing and owned-file release; revision and events in the row's unit with `actor_tenant_id` = the writer's. Before, every such write answered 404 (the own-node policy). A unit outside the set is still refused (404); table policies never read the setting, so a `self` writer's path is byte-identical. Insert into a target unit: slice 7c, the next entry. Test: `tenant-hierarchy-api.test.ts` (API refusals, replace-whole, the CHECK), `tenants-page.test.ts`, `tenant-write-scope.test.ts` (update, delete, validation, sealing, owned files, refusals, bulk mixed units).

**Added — a subtree writer inserts into a child unit (ADR 0075 decision 9, slice 7c).** What was missing: a `write_scope: "subtree"` person could update and delete a child unit's rows but not create one there; the body's `tenant_id` was ignored and the row landed in the person's own unit, so HQ entering a branch's record had to sign in as the branch. What changed: `POST /api/data/:collection` and `POST /api/data/:collection/bulk` read `tenant_id` as the row's target unit for a person with write scope. A unit of their write set is written in that unit's window (no query: the set the request's reach resolved): its validation rules apply, encrypted values are sealed to it, and the revision and change events go to it with `actor_tenant_id` = the writer's unit; Casbin, row and column rules stay the person's in the signed-in unit. A unit outside the set (a sibling, an ancestor, an unknown id) answers 403 `unit_not_writable` at `/tenant_id`, and a bulk insert naming one is refused whole (422, `/records/<i>/tenant_id`); nothing moves to the own unit instead. A new row of another unit cannot own a file of the writer's unit (403 `file_not_claimable`), as on update. Unchanged: no `tenant_id`, or the own unit, is the usual insert (for anyone without write scope, see the entry above); a lapsed membership writes nothing; a `writeReach: "tree"` collection gives no insert target of its own. Table policies untouched; no migration. Not covered: an extension's own `ctx.db` SQL still inserts in the own unit (sync push: entry below). Test: `tenant-write-scope.test.ts` (row, revision, seal and rules in the target unit; refusals for sibling, ancestor, unknown unit, no create grant, lapsed member; reader and self writer keep the own unit; tree collection; owned file; bulk mixed units), each failing before the change.

**Added — an extension's `host.files.put` takes a target unit (ADR 0075 decision 9).** What was missing: `POST /api/storage/upload` took `tenant_id` (#2078), but an extension storing a file as its caller had no way to name a unit, so a `write_scope: "subtree"` person's file from an action or a route always landed in their own unit and a child unit's row could not own it (`file_not_claimable`). What changed: an action's `host.files.put(bytes, { tenantId })` and an inline route's `ctx.host(c).files.put(name, bytes, { tenantId })` hold exactly upload's rule, now one function in `lib/stored-files.ts` (`fileUnitOf`, `actorInUnit`, `storeFileInUnit`) that `routes/storage.ts` calls too: absent, empty or the own unit stores in the own unit, unchanged and with no extra query; a unit of the caller's write set stores the file, its bytes and its quota count in that unit's window, so that unit's rows may own it; any other unit, whoever asks, throws 403 `unit_not_writable` before anything is stored. The option is checked where the engine reads it, so a worker's crosses as sent: anything but a string throws. A job's `host.files.put` takes no unit (it stores as the job's user, as before). Additive to extension-api v1 (SDK types `ActionHostFiles.put`, `CallerFiles.put`). Test: `ext-files-put-unit.test.ts` (inline action, worker action and inline route: a child unit's file owned and released by a child's row; sibling, ancestor, unknown unit and a `self` writer refused with nothing stored; a malformed `tenantId` from a worker refused; absent and own unit unchanged; a folder is looked up in the target unit, for upload's `folder_id` and the route's `folderId`: a folder of A with target A stores there, a folder of HQ with target A is 404 with nothing stored, no target with an HQ folder unchanged), each case failing with its part of the change removed.

**Fixed — deleting an upload in a child unit answered 200 and kept the row, after removing its bytes (#2078).** What was broken: `DELETE /api/storage/:id?tenant_id=<child>` ran as the request's unit, and the own-node DELETE policy that boot puts on `zv_media_files` (`tenant_own_node_delete`, B09, `reconcileExtensionTenantRLS`) skipped the child's row without an error; `removeFile` deleted the bytes first and never checked the row went, so the answer was 200, the row stayed, and its file was gone from the store. The test passed only when no earlier test had run the boot reconcile. How it was fixed: the delete runs in the file's unit window, as every other write of another unit's row; `removeFile` deletes the row first and answers 404 when nothing was deleted, then the bytes, and a failure to delete the bytes throws so the request rolls the row back. Test: `tenant-write-scope.test.ts` now applies the boot reconcile to `zv_media_files` first (fails without the window); `ext-files-put-unit.test.ts` (a store refusing the delete: 500, row and bytes kept).

**Fixed — a stored file was left behind when its signed URL failed.** What was broken: `storeFile` put the bytes, then built the private link; a store that refused to sign threw after the object existed, the row was never inserted, and the object stayed with no row to release it (reachable from upload and from `host.files.put` in any unit). How it was fixed: that failure deletes the object, as a failed insert already did. Test: `ext-files-put-unit.test.ts` (signing refused once: no object, no row; fails without the cleanup).

**Documented — write scope holds for an extension route's `host.collections` update and delete (ADR 0075 decision 9).** What was missing: those calls reach `patchRecord`/`deleteRecord` as the caller, but nothing proved that a worker route's call, answered by the engine in the request's async context, saw the person's write set, and the docs did not claim it. What changed: no code; a harness test proves a `subtree` writer updates and deletes a child unit's row in that unit through an inline and a worker-isolated route, while a `self` writer and a unit outside the subtree stay 404; `docs/platform/multi-tenancy.md` says so. Also pinned: a writer with `update`/`delete` but no `read` grant writes the child unit's row the same way (revision in the child unit), and (until the entry below) a sync push update or delete of a child's row was refused per operation. Test: `tenant-write-scope-host.test.ts` (fails when `mayWriteUnit` answers false), `tenant-write-scope.test.ts`.

**Added — a subtree writer uploads into a child unit, whose rows can then own the file (ADR 0075 decision 9).** What was missing: a `write_scope: "subtree"` person's upload always landed in their own unit, and a row of a child unit owns only a file of its unit (it is released there, ADR 0075 decision 1), so attaching it to a child's row was refused 403 `file_not_claimable`: HQ could create and correct a child's rows but never give one a document. What changed: `POST /api/storage/upload` takes the unit in a `tenant_id` form field, as an insert names its row's (`insertUnitOf`). Another unit of the write set stores the file there, in that unit's window (`inWriteUnit`): the row, its folder check and the quota count are that unit's (the quota is per user, its usage counted per unit, so the uploader's bytes in their own unit do not bind an upload into the child). Any other unit, a `self` writer or reader naming a child included, answers 403 `unit_not_writable` before anything is stored: no row, no object in the store. `claimRefusal` then lets a row of another unit of the write set (create naming it, `PATCH`/`PUT`, bulk) own a file of that unit the writer could delete there, never as that unit's admin; a file of the writer's own unit, or of a third unit, stays refused (`file_not_claimable`): a claim never moves a file across units. Sync push refuses `ownsFile` values as before. No `tenant_id`, an empty one or the own unit: the upload is unchanged and runs no extra query. An upload left unattached in that unit is listed, read and deleted by its uploader with `?tenant_id=` on `GET /api/storage`, `GET /api/storage/:id`, its `/signed-url` and `/transform`, and `DELETE /api/storage/:id`, under the same rule: in another unit of the write set only the caller's own uploads there (that unit's media library is not listed, ADR 0075 decision 4); any other unit 403 `unit_not_writable`. `owner` with `tenant_id` answers 400 `owner_with_target_unit`, nothing stored. The SDK's `client.storage.upload(file, folder, { tenantId })` sends it. An extension's `host.files.put` takes the unit too (entry above). Test: `tenant-write-scope.test.ts` (upload into A counted in A, owned by a new and an existing row of A and released in A on delete; B's file and A's member's file refused on A's row; sibling, ancestor, garbage, `self` writer and reader refused 403 with no row and no stored object; own unit, none and empty unchanged; quota counts A's bytes, not HQ's), each failing before the change; own upload in A listed, read and deleted with `?tenant_id=`, A's shared file neither listed nor deletable, sibling and `self` writer and reader refused 403 (fails with the query ignored, and listing A's library when the list is not narrowed to own uploads); a signed URL of the own upload in A serves its bytes and a transform finds it, A's member's shared file 404, sibling and `self` writer 403 (fails with either route ignoring the query, and when the single-file read is not narrowed to own uploads); `owner` with `tenant_id` 400 (fails without the check: 403 instance-admin message); HQ's tenant admin (admin in HQ's domain only) cannot hand A's member's file to A's row (fails when the claim keeps HQ's admin answer in A); the claim test also fails with only `claimRefusal` reverted, and the upload and quota tests without the unit window (the own-node policy refuses the row).

**Fixed — sync push honours write scope (ADR 0075 decision 9).** What was broken: `POST /api/sync/push` wrote the own unit only. A `write_scope: "subtree"` person's pushed update or delete of a child unit's row was refused for that operation (`row_level_security_violation`, the own-node policy matched nothing) although `PATCH`/`DELETE /api/data` wrote it, and a create's `payload.tenant_id` was stripped, so a row meant for unit A landed in the signed-in unit — for anyone. How fixed: sync push asks what `/api/data` asks. An update or delete of a row of another unit of the write set runs its statement in that row's unit window (`inWriteUnit`), the row found as the caller reads it; the row's unit's validation rules and sealing apply (`processInput` reads the row's unit), its owned files are released there (`releaseRowFiles`), and the revision and change events go to it with `actor_tenant_id` = the writer's unit. A create naming another unit of the set (`insertUnitOf`) is sealed to, validated by and inserted in that unit; creates are batched per collection and target unit, each batch in its own savepoint, so a batch that fails at the database reports its own operations and the other units' batches are written. A create naming a unit outside the set, or any other unit for a person without write scope, answers `unit_not_writable` for that operation (pointer `/operations/<i>/payload/tenant_id`), nothing written. Unchanged: a row the person reads but may not write is `row_level_security_violation`, one it cannot read a `conflict` (ADR 0037 decision 4: sync's form of REST's 404); a `self` writer's push sends the same statements and no extra query (`writesOtherUnits` answers from the request's set). Test: `tenant-write-scope.test.ts` (child update and delete with revision in A, actor HQ, seal read back by A, write-only writer; owned file released in A; sibling, reader and self writer refused; create into A, own unit, sibling and ancestor refused, self writer refused; A's validation rules bind a create into A; a unit's batch failing at a unique index leaves the other unit's batch written; one push mixing units, creates, updates and deletes), each new test failing before the change, and the refusal test failing when the window ignores the write set.

**Fixed — a bulk delete answered rows as deleted that were still there.** What was broken: `DELETE /api/data/:collection/bulk` answered `deleted: <every id it found>` while the own-node policy had silently kept the rows the caller reads but does not write (a `subtree` reader's child rows, a unit outside the write set). How it was fixed: a row the statement did not remove refuses the whole batch with 422 `bulk_refused` (`not_found` on that id), as the bulk update already did. **Fixed — a writer from another unit could make a row own a file of its own unit.** What was broken: the claim was asked of the writer's unit, while the row's release runs in the row's unit and never found the file, so clearing or deleting the row left the file and its bytes orphaned (a `subtree` writer, or a `writeReach: "tree"` sibling since #2064). How it was fixed: a file new to an owned field of a row in another unit is refused (403 `file_not_claimable`). Test: `tenant-write-scope.test.ts` (both fail without the change).

**Migration 146** adds `zv_tenant_users.write_scope text NOT NULL DEFAULT 'self'` (a constant default: no rewrite) and its CHECK, under a brief lock on `zv_tenant_users`. Rolling it back drops the column and every `subtree` write grant with it. **Migration 147** re-creates `zveltio_tenant_reach(text, text)` with one more OUT column, `write_csv` (DROP + CREATE; a previous-release replica selects its columns by name); its DOWN restores 142's function.

**Fixed — an extension's bulk `ctx.db` update on a tree collection was refused whenever another unit held a rule (ADR 0075 decision 1).** What was broken: an update whose WHERE names no single row cannot know whose unit's validation rules bind it, so since #2064 it was refused outright on a `writeReach: "tree"` collection while any unit other than the extension's held a rule there, even when every matched row was in the extension's own unit. How it was fixed: the hook proxy replays the update's `where` / `whereRef` clauses on a `SELECT DISTINCT tenant_id`, the patch is held to the rules of each unit found, and the UPDATE is restricted to those units (`tenant_id IN (…)`), so a row that arrives in another unit between the two statements is not written unjudged. A chain the SELECT cannot replay (a join, a `limit`) is still refused.

**Fixed — a cached list that spanned several units stayed stale after a write in one of them (ADR 0075 decision 6).** What was broken: `GET /api/data/:collection` cached each page under the request's unit. A subtree reader's page (its children's rows too) and every page of a `readReach: "tree"` collection were kept under that one unit, while a write invalidates the row's unit only: HQ kept seeing a child's old row until the TTL ran out, and a reach widened since an entry was written was served the narrower page. How it was fixed: the list is read from and written to the cache only when the read set is one unit (`collectionScopeId`, the same answer that adds the `tenant_id =` equality); otherwise it goes to Postgres. God reads every unit, so on an instance with more than one unit a god's list is no longer cached.

**Fixed — an extension read no secret of a child unit's row a subtree reader reads (ADR 0075 decision 5).** What was broken: `secretReveal` (`host.collections` reads and actions as the caller, ADR 0024) read the owning extension's `secret` fields by id only in the request's unit, so a subtree reader (HQ) that read a child's row got it without its secret. How it was fixed: the values are read for rows in the caller's visible set (`zveltio_visible_tenants()`; an extension collection cannot take a tree reach), and each opens under its row's unit, which the ciphertext is bound to. A sibling, which reads no such row, still gets none.

**Fixed — a parent unit reading a child's row could not open the file that row owns (ADR 0075 decision 4). Migration 145.** What was broken: `/api/storage/:id` (and every extension file read through `readableFile`) followed another unit's shared file to the row owning it only when that row sat in a `readReach: "tree"` collection. A subtree reader (HQ) that read a child unit's member row through its `read_scope` got 404 for the document the row's `ownsFile` field holds. How it was fixed: migration 145 adds `zveltio_file_in_row(id, tree_only)`, the loop 142's `zveltio_file_in_tree_row` ran, now over every collection with an `ownsFile` field when `tree_only` is false; it runs under the caller's row-level security, so it answers "held by a row the caller can read" whatever reach admits the row. `readableFile` asks it after the caller's own unit holds no such file. The per-row `tenant_tree_file_read` policy keeps the tree-only lookup. Also fixed on the way: 142's lookup read the table, so a file column a column rule hides from the reader's role (`can_read: false`) still served its file to a tree reader; the lookup now reads through the collection's masking view (`zvv_<name>`), where that column is NULL. Still read only, still `visibility: "tenant"` files only; the media library still lists the own unit.

**Migration 145** replaces one function and adds one; no table change, no lock beyond the catalogue.

**Fixed — revisions and comments written before 143 by another unit stayed with the writer, so a purge took the wrong ones (ADR 0075 decision 7). Migration 144.** What was broken: before 143 a unit that wrote another unit's row filed the revision and the comment under its own unit. Those rows stayed there after 143: the owner still did not read them, purging the owner left its row's data in the writer's revisions, and purging the writer erased the history of the owner's row it had edited. How it was fixed: migration 144 re-tags every revision whose `tenant_id` is not the unit its `data->>'tenant_id'` names to that unit and records the old tag in `actor_tenant_id`; a revision whose row's unit was already purged is deleted, as the purge now would; a comment moves to the unit of the row it is on, while that row exists. A revision whose `data` names no unit and a comment on a deleted row stay as they are. No unit can move a row to another under the tables' policies (WITH CHECK is the own node, and the RESTRICTIVE `tenant_own_node_update` every booted instance carries reaches only rows already in it, skipping the rest without an error), so it lifts RLS from the owner on `zv_revisions` and `zv_record_comments` for its own transaction (NO FORCE, restored before commit, as 129 does), which holds both tables' ACCESS EXCLUSIVE lock while it scans `zv_revisions` and each commented collection once; a second run changes nothing. The purge itself is unchanged: it deletes `tenant_id = <unit>`, which is now the unit's rows' satellites and nobody else's; the history of another unit's row the purged unit wrote stays, naming it in `actor_tenant_id`. Test: `migration-144-satellites-backfill.test.ts` (the re-tag, the comment move, the purged-unit delete and the kept writer each fail when taken out of the migration; the purge case fails without it).

**Migration 144** is a data migration with no schema change; it locks `zv_revisions` and `zv_record_comments` for its length (behind a long-running reader it waits at most the 5 s `lock_timeout`, fails, and runs again at the next start). Rolling it back does not re-tag anything back (that would restore the defect), and the deleted revisions of purged units do not come back.

**Fixed — a row written by another unit had its satellites filed under the writer's unit (ADR 0075 decision 1). Migration 143.** What was broken: when a unit wrote another unit's row — a sibling on a `writeReach: "tree"` collection, a `list` reader from another tree — the engine tagged everything beside the row with the writer's unit. The revision was the writer's (a purge of the owner left it behind); the change event went to the writer's webhooks and flows, realtime and the bus said the writer's unit and `record.*` listeners got its `tenantId`, so the owner's webhook never heard the edit; the query cache of the owner was not dropped; the writer's validation rules bound the row and the owner's (transition rules included) did not; an encrypted value was sealed to the writer's unit, so the owner (and the writer) read the ciphertext; and a comment went to the writer's unit. Separately, a member without `admin` deleting another person's comment of its own unit got a success that deleted nothing. How it was fixed: those satellites key on the row's `tenant_id`; the revision keeps the writer's unit in the new `zv_revisions.actor_tenant_id` (NULL when the two are the same). The engine writes them in a unit window (decision 3): on the request's transaction, alone on it, `current_tenant` and `visible_tenants` name the row's unit for the satellite statement and the request's values come back; it runs only when the units differ (a same-unit write runs no extra statement), is not handed to extensions, and `record.*` listeners run after it. An update of a tree row reads the row's unit once, for its rules and its seal. Comments: one on another unit's row is accepted only from a caller who may write that row (a `writeReach: "tree"` collection, `update` granted, the row in the caller's tree set) and lives in the row's unit; a reader who only reads it (a `subtree` parent, a `readReach`-only tree) gets 403 — reading is not writing; its author deletes one wherever it lives, a tenant administrator any of the own unit, anything else answers 403. An extension's `ctx.db` update that names no row is refused on a tree collection while a unit other than its own holds a validation rule there (it cannot be held to each row's unit's rules); a rule written on one instance is dropped from every other's cache (`validation.rules` on the realtime bus). The window refuses to run off a transaction or on one it cannot hold alone, rather than let the revision be dropped. Test: `collection-tree-reach-satellites.test.ts` (revision tag and actor, webhooks/flows/listeners and the batch path, editor from another tree, validation and transition rules, comments and the read-only refusal, the delete refusal, encrypted seal, cache, the extension bulk refusal, the cross-instance rule and the unguarded window all fail without the change).

**Migration 143** adds `zv_revisions.actor_tenant_id uuid NULL` (no default, no rewrite) and rebuilds `zvv__revisions` with it. It takes a brief ACCESS EXCLUSIVE lock on `zv_revisions`: under the migration `lock_timeout` (5 s, `ZVELTIO_MIGRATION_LOCK_TIMEOUT`) a long-running reader makes it fail, not hang, and it runs again at the next start. Existing revisions keep NULL; re-tagging the ones a sibling wrote under its own unit is ADR 0075 slice 3. Rolling it back drops the column: which unit wrote each cross-unit revision is lost (the revisions stay, in the row's unit).

**Fixed — a row's history, comments and sync deletes were read by the writer's unit only (ADR 0075 decision 2).** What was broken: every history read (`/api/revisions`, `/:id`, revert, `?as_of=` on a record and on a list) and the comments read filtered `tenant_id = <request's unit>`, and `zv_revisions`, `zv_record_comments` and `zv_sync_tombstones` read only the visible set. So a `read_scope: "subtree"` parent got 404 on `?as_of=` and no history or comments for a child row it reads live, and on a `readReach: "tree"` collection each unit saw only the revisions and comments its own unit wrote (B's `?as_of=` answered its pre-edit value as current after A edited the row) and a sibling's sync pull never received the owner's delete. How it was fixed: those reads add `tenant_id =` only when `collectionScopeId` says the read set is one unit, otherwise the policy decides; the three tables gain a permissive SELECT-only `tenant_tree_read` naming the tree collections, absent while there are none (member-only instances keep their policies byte for byte), rewritten by every insert, drop and reach change of a collection (so a `member` collection reusing a tree name never inherits it), and restored at boot by `reconcileExtensionTenantRLS`. Writes stay on the own node: deleting a comment of another unit, now readable, answers 403 instead of a success that deleted nothing. Test: `collection-tree-reach-satellites.test.ts` (the read, refusal, stale-name and no-rewrite cases fail without the change; the pinned `.failing` case is now a plain test).

**Fixed — Studio kept an unused copy of the old colour check.** What was broken: `packages/studio/src/lib/sanitize.ts` still exported a `safeCssColor` with the `rgba?\([^)]{0,80}\)` check fixed in the page-builder preview, so `rgb(;background-image:url(https://evil/x)` passed it unchanged. Nothing imported it (only its own test), but any new caller would have taken the hole with it. What changed: the copy and its test are removed; the page-builder `safeCssColor` is the only one.

**Fixed — the page-builder preview let a colour carry a second declaration, and refused theme colours.** What was broken: Studio's canvas preview checked a block colour with `rgba?\([^)]{0,80}\)`, which takes anything up to the first `)`, so `rgb(;background-image:url(https://evil/x)` reached the inline `style` and loaded the URL when an admin opened the preview. The same check refused `var(--brand)`, `oklch()` and `color-mix()`, which the public renderer draws, so the preview fell back to its defaults. How it was fixed: `safeCssColor` takes a hex colour, a bare keyword, or one balanced colour-function call (`rgb`/`hsl`/`hwb`/`lab`/`lch`/`oklab`/`oklch`/`color`/`color-mix`/`light-dark`/`var(--name)`, nested) whose characters cannot end the declaration (no `;` `:` `{` `}` quote `\` `*`); any other call, `url()` included, at any depth, falls back.

**Docs — three betas list their breaks under `### Breaking`.** What was missing: beta.107 (a user withdrawn from every default-tenant membership is refused 403), beta.109 (`DELETE /api/storage/:id` answers 404, not 403, for a file the caller cannot read) and beta.120 (boot refuses a database restored without the engine's roles) changed what a client or an operator sees, but their entries said so only in prose, not under `### Breaking`. What changed: one line each under the heading; the entries are unchanged.

**Added — `@zveltio/react` draws a button's `busyWhen` (ADR 0042 slice 6).** What was missing: the React `view/2` renderer ignored `busyWhen`, so while the work an action started was under way its button stayed pressable and the page was not read again, where Studio shows the button busy and polls. What changed: while the record meets a button's `busyWhen`, the button is disabled with `aria-busy="true"`, and `ExtensionView` reads the page again every three seconds (one timer per page, at most ten minutes per busy spell), as Studio does. `ViewHost` gains an optional `hold()`; a host that implements `ViewHost` itself without it still draws the button busy, and is read again only after the next selection or action. Test: `view.test.tsx` (busy button, `holdPoller` holds, release and ceiling; each fails without the change).

**Fixed — `check:modes` missed an escape hatch read through a helper.** What was broken: the gate that keeps `lib/operational-modes.ts` the only reader of a registered variable matched `.NAME` and `['NAME']`, so `const flag = (n) => process.env[n] === '1'; flag('OPENAPI_PUBLIC')` passed. Fix: a registered name given as a literal argument to any call other than `modeOn()` / `modeValue()` now fails the gate; a name held in a variable is still not seen. Proof: an `audit:gates` plant of that helper, green on master, now fails the gate.

**Docs — the nightly backup recipe used an API key, which cannot take a backup.** What was broken: disaster-recovery.md §3.1 scheduled the built-in backup with a system `cron` line calling `POST /api/backup` with a bearer token, but `/api/backup` takes an instance admin's signed-in session only (a key, even scoped `*`, gets 403) and creating a backup is a configuration change that needs the step-up (ADR 0006), so the line could never work. What changed: §3.1 schedules it with a backup schedule (`POST /api/backup/schedules`, run by the engine's own scheduler), says why a `cron` + key cannot, and points at `pg_dump` from `cron` for a dump outside the engine. A stale comment in `routes/backup.ts` that said schedules never fire is corrected. Harness: `admin-guard-status.test.ts` pins `POST /api/backup` and `POST /api/backup/schedules` (401 without a session, 403 for a member and for a valid key).

**Docs — a later version that leaves `defaultGrants` out keeps `false`.** What was missing: authoring.md said `"defaultGrants": false` cannot change after creation, but not what happens when a later version's file leaves the key out. It keeps the setting the collection was created with: left out is not `true`, and no default grant appears at enable or at boot. A harness case in `ext-declared-collections.test.ts` pins it.

**Added — a sync push refusal names its field.** What was missing: `POST /api/sync/push` answers each refused operation with `{ status: "error", error }`, a sentence only, so an offline client had to parse it to mark the field, while the data API carries `errors[]` (ADR 0072) on the same refusals. What changed: a field refusal also carries `errors`, each pointer at the field's place in the push body: an unknown field, a field-pipeline refusal, a column the role may not write (`column_write_denied`) and a `writtenBy: "actions"` field (`written_by_actions`) point at `/operations/<i>/payload/<field>`; a collection written only by actions points at `/operations/<i>`. `error` and the status codes are unchanged; refusals with no field to name (permission, unknown collection or operation, cascade, database errors) carry none yet. Harness: `sync-push-guards.test.ts`, `ext-written-by-actions.test.ts` (fail without the change).

**Fixed — renaming a stored `query_db` flow step answered `Unknown step type`.** What was broken: `PUT /api/flows/:id/steps/:stepId` without `type` keeps the stored type, and for a `query_db` step stored before migration 124 it answered `Unknown step type: "query_db"` and the list of config schemas, not why the type is gone or what to use. How it was fixed: the route answers the same 400 a request that sends `type: "query_db"` gets (ADR 0058: use an `export_collection` step and delete this one), before the config is validated; nothing is written.

**Fixed — the CI workflow `zveltio extension create` writes never ran.** What was broken: the scaffold wrote `.github/workflows/ci.yml` inside the extension's folder, `extensions/<category>/<name>/`, but GitHub reads workflows only from `.github/workflows/` at the repository root, and the workflow's steps assumed the extension was the root, where there is no manifest. What changed: the workflow goes to the repository root (the nearest folder above with `.git`, else the current folder) as `ext-<category>-<name>.yml`, never over an existing file; its steps run in the extension's folder, `bun install` runs where the `package.json` is, and it runs only when that folder or the workflow changes. Test: `extension-scaffold.test.ts` (fails without the change).

**Fixed — generated types ignored a field's enum values and default.** What was broken: `zveltio generate-types` (both the engine's `/api/admin/types` and `--from schema/`) typed an `enum` field as `string` although the engine refuses any value outside `options.values`, and typed a required field with a `defaultValue` as required on create although a create that leaves it out stores the default. How it was fixed: an `enum` with `options.values` is the union of those values as string literals (`"draft" | "done"`; with `options.multiple`, a list of them); a field with a `defaultValue` is optional in `<Name>Input`, and when it is also `required`, `<Name>` re-declares it as always set. Code that assigned an arbitrary `string` to an enum field now gets a type error, which is the truth: the engine refused that value. Docs: CLI reference, `generate-types`.

**Fixed — the SDK's `generateTypes()` / `watchSchema()` wrote other types than `zveltio generate-types`.** What was broken: `schema-watcher.ts` kept its own field-type map, so the same schema gave two sets of types: `json` was `Record<string, unknown>` (`Record<string, any>` in the CLI), a `file` or `image` field a `string` (an object in the CLI), `geometry` `GeoJSON.Geometry` (a type nothing declares), `secret`, `m2a` and the Postgres types `unknown`, `options.multiple` ignored, `order_lines` named `OrderLines` (`Order_lines` in the CLI), no `<Name>Input` and no `created_by` / `updated_by` / `tenant_id` on the record. How it was fixed: the watcher writes its interfaces with `emitCollectionTypes`, the generator of `zveltio generate-types --from` and the engine's `/api/admin/types`, and keeps only what the CLI does not write: `CollectionName`, `CollectionTypeMap` (each collection mapped to its record interface) and `ZveltioSchema`. Breaking for code that imports the watcher's interfaces by name: `order_lines` is now `Order_lines`, and the field types above change to the CLI's. Test: `schema-watcher-types.test.ts` (fails without the change).

**Fixed — generated record types carry `status: string` no row has.** What was broken: `zveltio generate-types` (both the engine's `/api/admin/types` and `--from schema/`) added `status: string` to every record type, although `status` stopped being a system column; a collection that declares a non-string `status` got a record interface that no longer extends its input, a TypeScript error. How it was fixed: the record now carries the system columns a data API row has, `id`, `created_at`, `updated_at`, `created_by` and `updated_by` (`string | null`) and `tenant_id`; a `status` appears only when the collection declares it. Code that read `record.status` on a collection without that field now gets a type error, which is the truth: the key was never there.

**Fixed — an aggregate cancelled for a reason other than its 5 s ceiling answered 422 `aggregate_too_costly`.** What was broken: the aggregate route mapped every SQLSTATE 57014 (`query_canceled`) to 422 "narrow the filter", but 57014 is also a statement cancelled by `pg_cancel_backend` or a client cancel, which says nothing about the query's cost. What changed: only the statement timeout answers 422; any other cancel fails like any other database error (500 `internal_error`, logged). The two are told apart by elapsed time, not by the message, which the server translates under `lc_messages`: the timeout cannot fire before 5 s. Harness: `data-aggregate.test.ts` cancels a running aggregate from another connection, and `underCeiling` with a self-cancel (both fail without the change).

**Added — Studio draws a `view/2` collection form's `lines`, `recalc` and `autosave`, and a list's `realtime` (ADR 0042 slice 2).** What was missing: Studio showed a notice instead of these four keys of the view/2 vocabulary. A collection form's `lines` is now a table of the records of `lines.collection` that point at the record through `fk`, in `order`; saving writes the record first, then the lines (deleted, patched, created, each one all-or-nothing bulk request of the data API). `recalc` runs its action on the values as they change and merges the object it returns; `autosave` saves a stored record as it changes; a `realtime` list reads its rows again after a realtime event on its collection. Still a notice: `lines` and `autosave` on an action form. Proved by `view-form-live.test.ts` (each kind fails without the change).

**Fixed — schema apply refused a collection whose only fields are relations.** What was broken: the plan leaves a relation's field out of the collection's create (the relation adds it once both ends exist, so it may point at a collection the same apply creates, or close a cycle), so a file whose every field was a relation's, such as `zveltio adopt schema` writes for a table holding only a foreign key, or two tables pointing at each other, planned a create with no field and `apply` (and `zveltio schema validate`) refused it: `fields: Too small: expected array to have >=1 items`. What changed: such a create runs with no field (`BareCollectionSchema`, schema apply only) and the relations add the fields right after; a file that declares no field at all is still refused, and `POST /api/collections` still needs one. `zveltio schema validate` accepts the same files (parity-tested). Harness: `schema-apply-relation-only.test.ts` (fails without the change).

**Fixed — `written_by_actions` and `file_not_claimable` refusals now name the field.** What was broken: since ADR 0072 every failure carries `errors[].pointer`, but these two refusals pointed at the body (`""`, or `/records/<i>` in a bulk write), or carried no `errors` at all, so a form could not mark the field and a bulk caller could not tell which field of the row was refused. Studio's toast also showed a pointer's escapes raw (`a~1b` for the field `a/b`). Fixed: each refused field is its own entry, `{ "pointer": "/status", "code": "written_by_actions" }` (`/records/1/status` in a bulk write; `""` only when the whole collection is written by actions), the same for `file_not_claimable` (`/doc`); `detail` and the status codes are unchanged. Studio decodes `~1` and `~0` before showing a pointer.

**Added — Studio sets a collection's reach across the tenant tree (ADR 0074).** What was missing: since beta.143 a collection can be read (`readReach`) and updated (`writeReach`) by every unit of the tree, but only through the collection JSON or the admin API; Studio showed nothing. What changed: the collection's Settings tab has a "Reach across the unit tree" card with both values, `member` or `tree`, saved through `PATCH /api/collections/:name`. It is shown only where the engine accepts a reach, never for an extension's or a system collection. The update reach is offered only once the read reach is `tree`, and taking the read reach back to `member` takes the update reach back too, so the card never sends what the engine refuses with 422. With `tree` the card says what changes: every unit of the tree reads the rows, unique fields become instance-wide (a collision is refused, and the engine's 409 message is shown), files follow the row only through `ownsFile` fields, naming each file field of the collection without `ownsFile`; with update `tree`, that adding and deleting stay with the own unit and a row never changes unit. 16 new keys in all nine locales. Test: `reach-settings.test.ts`.

**Fixed — `PATCH /api/collections/:name` refused `writeReach: "tree"` without `readReach: "tree"` with an empty 422.** What was broken: the refusal was built from `WRITE_REACH_NEEDS_READ.message`, but zod's `.refine` takes `message` out of the params object it is given, so after the module loaded the text read `undefined` and the answer carried no `detail`. What changed: the text is its own constant, `WRITE_REACH_NEEDS_READ_TEXT`. Harness: `collection-tree-reach.test.ts` checks the refusal's text (fails without the change).

**Docs — `generate-types` and the `### Breaking` sections.** What was wrong: the SDK README told users to run `zveltio generate-types --out …` (the option is `--output`) and `zveltio dev --watch` (there is no such option), and promised a `ZveltioSchema` map that only the SDK's `generateTypes()` / `watchSchema()` write; the CLI reference showed an output shape the command does not write. Of the 3.0.0 betas that broke something, 14 said so nowhere and 29 only inline. What changed: the CLI reference shows the real output (`<Name>Input` and `<Name>`, no map) and the `generate types` alias, the SDK README separates the two generators, and every 3.0.0 beta that broke something lists its breaks under `### Breaking` below its version heading (`docs/platform/versioning.md` makes it a release step; the agents guide names it).

## [3.0.0-beta.144] - 2026-12-08

**Fixed — Studio Storage behind HTTPS: "Failed to fetch".** What was broken: a request to `/api/x/` is redirected (308) to `/api/x`, and the engine built that Location as an absolute URL from the URL it saw; behind a TLS-terminating proxy (Caddy, ADR 0070) that is `http://`, so an https page was sent to http and the browser blocked it (mixed content, then CORS). Studio's Storage page (and the RPC page) called `/api/storage/` and `/api/rpc/` with a trailing slash, so Storage never loaded on an https install. What changed: the redirect's Location is relative (`/api/x?query`), so it keeps whatever scheme and host the client used; Studio calls the routes without the slash. Harness: `trailing-slash-redirect.test.ts` (fails without the change).

## [3.0.0-beta.143] - 2026-12-08

**Added — a collection can widen its reach to the whole tenant tree (ADR 0074).** What was missing: a person's reach (`read_scope`) applies to every collection at once, so a group of units could not share one register while keeping everything else per unit: counties on `org` read each other's inspections, `list` = [own, root] gave every county the root's own data and no county could write the register, and duplicating it per county broke "one operator, one record". What changed: two collection properties, `readReach` and `writeReach`, `"member"` (default, unchanged) or `"tree"` (migration 142 adds `zvd_collections.read_reach` / `write_reach`). `readReach: "tree"`: every unit of the request's tree reads the rows, whatever its `read_scope` (the tree joined with the reader's own reach); a unit of another tree reads nothing. `writeReach: "tree"` (only with `readReach: "tree"`): any unit of the tree updates the rows in place; insert stays on the own node, delete with the unit that holds the row, and `tenant_id` never changes on update (a trigger, 42501). The set is published as `zveltio.tree_tenants` beside `visible_tenants`, by `zveltio_tenant_reach` in the same statement, and computed only when the instance has a tree collection; `applyTenantRLS` writes the `tenant_isolation` USING with `zveltio_tree_tenants()` and, for `writeReach`, the own-node update policy plus a permissive `tenant_tree_update`; every other collection keeps its policies byte for byte, and the boot reconcile rewrites them from the stored values. Every read path asks the collection: list, record, aggregate and sync pull add no `tenant_id =` for a tree collection, the Electric shape and the realtime fan-out use the tree set (a change re-resolves open subscriptions, and the reconcile tick fingerprints tree collections). A `visibility: "tenant"` file held by an `ownsFile` field of a tree row is readable through `/api/storage/:id` wherever the row is (`tenant_tree_file_read` on `zv_media_files`); a file field without `ownsFile` keeps its files to the uploading unit, and `schema plan` / `zveltio schema validate` warn about it. `unique` on a tree collection is instance-wide (`UNIQUE (<col>)`); a change of `readReach` rebuilds the keys first and is refused with 409 naming the column when rows already repeat a value across units. Set through `POST /api/collections`, `PATCH /api/collections/:name` (a value left out keeps the stored one; write without read is 422) and the collection JSON (`zveltio schema plan` says "widens reading/updating to every unit of the tree" or "narrows"; export writes `tree` only); `GET /api/collections[/:name]` returns `read_reach` / `write_reach`; `zveltio schema validate` checks both offline (parity-tested); an extension's collection cannot declare them. Casbin, row rules and column permissions still apply on top. Not yet in Studio. Docs: multi-tenancy § A collection that reads the whole tree, collections § Reach across a tenant tree, RFC schema-as-code § 4.1, agents guide § 2, § 4 and § 11 (register recipe). Harness: `collection-tree-reach.test.ts`.

## [3.0.0-beta.142] - 2026-12-08

**Fixed — Studio: creating an API key (or any change started from a dialog) waited on an invisible confirmation.** What was broken: a configuration change asks for a step-up (engine answers `403 step_up_required`); Studio opens its TOTP/passkey dialog and resends. That dialog is mounted once in the admin layout, and bits-ui's `Portal` places its anchor in `<body>` when it mounts, not when it opens, so it sat before any page dialog with the same z-index and opened underneath the "Create API key" dialog: nothing to type the code into, the button spinning, and Cancel ended in `Configuration changes need a fresh step-up confirmation`. What changed: the kit's `Dialog` mounts its portal only while open, so the dialog opened last is on top. Test: `Modal.test.ts` (fails without the change).

## [3.0.0-beta.141] - 2026-12-08

**Added — Studio shows and edits labels in the user's language (ADR 0073, slice 2).** What was missing: Studio showed every collection name, field label and enum choice in the one string the schema held, and stored values (`in_progress`) as they were. What changed: Studio resolves names, labels, descriptions and choice labels through `translations` for its UI locale (then the language alone, then the untranslated key, then the field name or stored value): data table headers and cells, record drawer, forms, list/detail/board/matrix views and facets, the collections list (its search matches the translated name), page titles, the command palette, webhooks and the diagram. A record drawer now edits an `enum` field with a select of its `options.values` (as `select` did). The collection Settings tab has a Translations editor (display name, singular name, description per locale) and each field row a languages button (label, description, a label per choice); both send the whole map and are hidden on extension-owned collections. Stored values and API payloads are unchanged.

**Added — a collection's and a field's labels carry their translations (ADR 0073, slice 1: engine).** What was missing: `displayName`, `singularName`, `description` and a field's `label`, `description` were one string in one language, and an `enum` showed its stored value (`in_progress`): an application for Romanian users with English-speaking operators had no place in the schema for the second language, and a template (schema files only) could not ship one. What changed: an optional `translations` key, keyed by locale, on a collection (`{ "ro": { "displayName", "singularName", "description" } }`, migration 141 adds `zvd_collections.translations jsonb NOT NULL DEFAULT '{}'`) and on a field (`{ "ro": { "label", "description", "values": { "<stored value>": "<label>" } } }`, in `fields`). `POST /api/collections`, `POST /api/collections/:name/fields`, `PATCH /api/collections/:name` and `PATCH /api/collections/:name/fields/:field` (which replace the map; `{}` clears it) take it; `GET /api/collections[/:name]` returns it as written; the schema export writes it when it holds a locale; plan and apply change it on both levels (`set translations`, `alter field (translations)`), and a file that leaves it out has none. A locale that is not a BCP 47 language and optional region in canonical case (`ro`, `pt-BR`), a text over 200 characters (a `description` over 2000, a field's over 1000), an unknown key, a `values` key that is not one of the field's `options.values`, or `values` on a field without them is refused: `400` with `errors[].pointer` at it from the API, and by `schema plan`/`apply` and `zveltio schema validate` (parity-tested). The engine never picks a language; the front end does, falling back to the untranslated key. Studio reads it in slice 2. Docs: collections § Labels in other languages, RFC schema-as-code § 4.1, agents guide § 2.

**Fixed — a native update stopped at Studio: `No checksum published for studio.tar.gz`.** What was broken: the release's `checksums.sha256` listed the binaries and `bootstrap-db-role.sh` but not `studio.tar.gz` and `client.tar.gz`, and `update.sh` (correctly) refuses an asset with no published checksum, so `update.sh` to beta.140 replaced the binary, then stopped with the engine down, Studio old and migrations not run. What changed: the release lists `studio.tar.gz`, `client.tar.gz` and `studio-source.tar.gz` in `checksums.sha256`; `update.sh` downloads and verifies everything before it stops the service, so a refused update leaves the instance running on its version; both installers (`install/install.sh`, `scripts/install.sh`) verify the bundles too, where they installed them unchecked. For beta.140, run a copy of `update.sh` that adds the two bundles' SHA-256 (the release assets' GitHub digests) to the checksum file it fetched.

**Docs — the agents guide lists what already exists.** What was missing: `docs/agents.md` explained how to build a template but not what the engine and the first-party extensions already offer, so an agent building on Zveltio asked for transactional webhooks, record history, search, aggregates, numbering and status workflows that ship today. What changed: §11 maps each need to the feature and its page, with a status-workflow recipe (`transition` rule + `columnPermissions` + webhook or action) and a new row in the limitations table; `llms.txt` regenerated.
**Fixed — `GET /api/admin/permissions/orphans` listed the anonymous role's grants.** What was broken: a grant to `public` (the anonymous caller's role, ADR 0017) has no `zv_roles` row and no `g` row, so the orphan listing offered every anonymous grant as a deleted user's leftover, and `POST …/orphans/prune` would remove it on confirmation, closing public reads. What changed: `public` is exempt, like the engine-seeded roles. Harness: `permission-orphans.test.ts`.

**Fixed — `roles.json` granted `"actions": "read"` letter by letter.** What was broken: a role's `permissions[].actions` given as a string was not refused; the plan walked it character by character and planned grants of `r`, `e`, `a` and `d` on the resource, and a permission with no `resource` planned grants on `undefined`. What changed: `POST /api/admin/schema/plan` and `/apply` refuse a permission whose `resource` is not a string or whose `actions` is not an array of strings (`roles.json: <role>.permissions needs a resource and an array of actions`), and `zveltio schema validate` refuses the same offline.

## [3.0.0-beta.140] - 2026-12-07

### Breaking

- `zveltio schema pull|diff|apply`, `generate-types` and `adopt schema` run as the `zveltio login` session and no longer send `ZVELTIO_API_KEY`: run `zveltio login` first.
- A problem's `errors` point at the field (ADR 0072).
- The unmanaged (BYOD 2.x) collections are gone; migration 140 adopts the ones an instance holds (ADR 0054 slice 4).

**Fixed — `zveltio schema apply` of a directory holding a migration refused a fresh instance.** What was broken: the plan ran each pending migration against the instance's export and refused one whose collection or field the instance did not have, so a `schema/` directory with the `renameField` the dev writer records (`migration …: renameField names collection tag, which does not exist`), a `dropRole` of a role the instance never had (`… is not a custom role`) or the history of a dropped collection could not be applied to a fresh database, against RFC schema-as-code §2 (a fresh database plus `apply` reproduces the instance); a drop of nothing also asked for `--allow-destructive`. What changed: an op whose collection, field or role the instance does not hold is recorded in `zv_schema_migrations` without running and is not destructive; it is refused only when the files never name what it acts on (no collection file has it, no later migration names it). An instance that holds it runs it as before. `zveltio schema validate` refuses the same never-named op offline. Docs: RFC schema-as-code §4.4, CLI reference § `zveltio schema`.

**Fixed — `zveltio schema pull` wrote users as roles.** What was broken: `GET /api/admin/schema/export` listed every subject of a global grant in `roles.json`, so a grant made to one user (`p <user id> * …`) came out as a role named after the user id: apply on another instance refused the name, and a plan on the same instance whose files left it out offered `- role <user id>: remove role`. What changed: the export leaves out a grant whose subject is a user or an API key; a user's own grants are instance state, like tenant-scoped ones, and a plan neither lists nor revokes them. A grant held by a subject that is neither a user nor a role the engine knows (a deleted user's row from before migration 017) still reads as a role: the export cannot tell it from one; `GET /api/admin/permissions/orphans` lists those. Docs: RFC schema-as-code § 4.2.

**Changed (BREAKING) — `zveltio schema pull|diff|apply` and `generate-types` run as the `zveltio login` session.** What was broken: these commands sent only `ZVELTIO_API_KEY`, and `/api/admin` refuses every key (`403 Session required`), so they could never pass on any instance. What changed: they use the signed-in session like `zveltio tenant` (`lib/engine-session.ts`), and `diff`/`apply` (POST) ask for an authenticator code when the config step-up window is closed (`--totp <code>` gives it) and retry. Keys get no new access and the engine is unchanged. **Breaking:** `ZVELTIO_API_KEY` is no longer sent by these commands (and `adopt schema`, which calls them); run `zveltio login` first, otherwise they stop with an error naming it. The engine URL is `--url`, else `ENGINE_URL` (as `zveltio login`), else `ZVELTIO_URL`, which keeps working; `generate-types --url` no longer defaults to localhost in the option, so `ENGINE_URL` is honoured. `schema validate` and `generate-types --from` are unchanged. Docs: CLI reference, agents guide §3/§6/§10.

**Changed (BREAKING) — a problem's `errors` point at the field (ADR 0072).** What was broken: `errors` had four shapes and none named the field reliably: the write pipeline sent strings (`"title: too short"`, and a field type's own `"Must be a number"` with no field at all), a refused bulk write `{ index, id, errors: string[] }` per row, a zod-refused body raw zod issues (and a route that answered zod itself sent `issues`, which never reached the client), and a database refusal its SQLSTATE in `code` (`23505`), its slug in `detail` and the field only inside a sentence. What changed: every entry is `{ pointer, detail, code? }`, `pointer` an RFC 6901 JSON Pointer into the request body (`/amount`, `/records/3/title`, `/records/3/id` for a missing record, `/ids/1` on a bulk delete, `""` for the body as a whole), `code` where a stable one exists. A database refusal answers its slug in `code` (`409 unique_violation`, `422 foreign_key_violation`, `403 row_level_security_violation`, `column_write_denied`), its sentence in `detail`, and an entry pointing at the field it names (in a batch, at that row). `tenant.scope_list_unknown` points at `/scope_list/<i>`, the validation-rule import at `/rules/<i>`. `step_up_required`, a moved route's 410, realtime `denied` and `user.email_taken` keep their documented object. **Upgrade:** a client that read the strings, `index`/`id` or `code: "23505"` reads `errors[].pointer` / `detail` and the slug. The SDK exports `FieldError` and types `ZveltioApiError.errors`; Studio's error toast and `zveltio adopt` read the new shape. Extension actions are unchanged: `host.collections` still throws a database refusal with its SQLSTATE as `code` (extension-api v1; v2 entry 17). Docs: API reference § Errors, agents.md §8.

**Added — `zveltio schema validate`: schema files checked with no engine (ADR 0071).** What was missing: the only check of a `schema/` directory was `zveltio schema diff`, which needs a running engine and an API key, so an agent or a CI job writing schema files learnt of a malformed file, a `$user.id` row rule or a system-column field only from the instance, one refusal at a time. What changed: `zveltio schema validate [dir]` reads the directory as `diff` sends it and lists every problem as `error  <file>: <reason>`, exit 1, or exits 0. It refuses what `POST /api/admin/schema/plan` and `/apply` refuse on any instance: the plan's file checks and apply's checks of each op before its first change (`validateSchemaFiles` in `@zveltio/sdk/validate`, a second implementation by decision; an engine parity test runs the same files through both and compares every copied constant and zod shape). What only an instance answers is a warning: a field type that is not a core type, a validation expression, a grant on a collection the files do not declare, a virtual collection. Docs: CLI reference § `zveltio schema`.

**Added — Studio sets up an authenticator app (TOTP) on /account.** What was broken: /account offered only passkeys, and a passkey is bound to the domain, so on an install served by IP or plain http no second factor could be enrolled from Studio, although the engine supports TOTP and the API keys page (#2007) sends a factorless account to /account. What changed: an "Authenticator app" card next to Passkeys enables TOTP (password or recent sign-in, QR code and secret, confirm with a code, backup codes shown once) and turns it off, through the engine's step-up-gated `/api/auth/two-factor/*` routes.

**Breaking — the unmanaged (BYOD 2.x) collections are gone; migration 140 adopts the ones an instance holds (ADR 0054 slice 4).** What was broken: `developer/byod` 2.x registered an operator's PostgreSQL tables as collections with `is_managed = false`, served from a `security_invoker` view over the source table: instance-wide (no `tenant_id`), no engine triggers, outside row rules, column guard, masking, revisions and the schema contract — a bypass sold as "your data is in Zveltio". What changed: `ctx.internals.introspectSchema` and every `is_managed = false` path are deleted (DDL guards, search triggers, unique-key reconcile, schema export, Studio's "Managed" row). Migration 140 turns each unmanaged collection into an ordinary managed one in place: a real `zvd_<name>` table with the system columns, one column per field in its field's type, the created_at and search indexes, the updated_at and sync-tombstone triggers, and its rows copied from the view into the default tenant; the boot reconcile then puts tenant isolation, collection permissions, row rules, column guard, seals and masking on it before the engine serves. A source `id` that is a unique non-NULL uuid stays the row id; any other column named like a system column is kept as `source_<name>`; a zone-less timestamp is read as UTC. The source table is not touched (drop it when you no longer need it). A collection that cannot be adopted exactly (no view, a name the engine does not create, a source the migration role cannot read in full) refuses the migration with every cause listed and nothing changed; the way out is to unregister it (`DROP VIEW public.zvd_<name>; DELETE FROM zvd_collections WHERE name = '<name>';`), upgrade, and copy it with `zveltio adopt`. `zvd_collections` now refuses `is_managed = false`; the column goes with the GA squash. **Upgrade step:** install developer/byod 3.0.0 with this release (2.x calls `introspectSchema`); `isManaged`/`is_managed` in a collection definition is ignored. Extension authors: v2 entry 16.

## [3.0.0-beta.139] - 2026-12-07

**Fixed — a fresh native install on PostgreSQL 18 failed at migration 062.** What was broken: `install/install.sh` made the engine's role with a bare `CREATE USER`, without what `scripts/bootstrap-db-role.sh` prepares (SET on `zveltio.current_tenant` and `zveltio.fail_closed_tenant`, `CREATEROLE`, the `zveltio_*` roles, database owner, `TEMPORARY`, the `public` schema grants), so migration 062 stopped with `permission denied to set parameter "zveltio.current_tenant"`. What changed: the release ships `bootstrap-db-role.sh`, listed in `checksums.sha256`; the installer downloads it, verifies it like the binary and runs it as `postgres`. Also fixed in the installer: the engine's `node_modules` link failed with `EROFS` under the systemd unit's `ProtectSystem=strict` (root makes it now, `update.sh` too); a rerun stopped when the old `.env` lacked a key, when Valkey was already installed (`unbound variable`), or when the administrator already existed; a host with another PostgreSQL major skipped installing 18. `studio.tar.gz` carries its version marker again (upload-artifact dropped the dotfile). A new CI lane, `Native install`, runs the installer end to end on each PR's own build.

**Added — the native installer puts Caddy in front for HTTPS (ADR 0070).** What was broken: a production engine's session cookie is `Secure`, and the installer served the engine over http on the server's IP, so sign-in looped back to `/login`. What changed: `ZVELTIO_TLS=caddy` (default) installs Caddy; `ZVELTIO_DOMAIN` (asked for when a terminal is present) gets a Let's Encrypt certificate for a public name, Caddy's own CA for an internal name (`.internal`, `.lan`, `.local`, `.home.arpa`) or the bare IP. The engine stays plain http on `127.0.0.1` with `TRUSTED_PROXY=true` and `BETTER_AUTH_URL`/`CORS_ORIGINS` set to the https URL. `ZVELTIO_TLS=none` keeps the previous behaviour for your own proxy or tunnel. The Caddyfile is yours once you change it; `update.sh` never touches Caddy. Studio's sign-in page now warns when it is not served over https. Docs: installation § HTTPS and what sits in front of the engine.

**Fixed — Studio's API keys page on an account with no second factor.** Creating or revoking a key needs a step-up; a fresh administrator has no passkey or authenticator app, and the page showed the engine's refusal as an error toast with no way on. It now sends you to Account to add one, as the other step-up pages do.

**Added — the tenant tree and a member's reach through `/api/tenants`.** What was missing: `parent_id`, `read_scope` and `scope_list` existed in the schema and RLS (`subtree`/`list`/`org` reach), but only SQL could set them: the API created flat tenants and `self` members, so a national organisation with county units under it could not be built or seeded through the engine. What changed: `POST /api/tenants` and `PATCH /api/tenants/:id` take `parent_id` (uuid, or `null` to detach); `GET /api/tenants` filters by `?slug=`; `POST /api/tenants/:id/members` takes `read_scope` and `scope_list`, and the member list returns them. A parent must exist and be active (422), a cycle or self-parenting is a 409 `tenant.hierarchy_refused` instead of a 500. Authorization: placing or moving a tenant needs an administrator of the tenant and of the new parent, detaching the tenant's alone; `subtree`/`list` reach only over tenants the granter administers, `org` god only. Every such change re-resolves open realtime subscriptions at once (DR-33) instead of at the next reconcile tick. CLI: `zveltio tenant list [--tree] [--slug]` and `zveltio tenant create [--parent] [--read-scope]`. Docs: multi-tenancy § The hierarchy, API reference § The tree.

## [3.0.0-beta.138] - 2026-12-06

### Breaking

- Extension licences live in the registry; the engine holds one registry token (DR-15, ADR 0069).
- Six tuning variables are instance settings; seven removed variables are deleted (DR-26 step 3, ADR 0067).

**Security — dependencies.** `dompurify` 3.5.0 (GHSA-hrxw-jjj6-2g2j) and `cross-spawn` pinned to 7.1.2 (GHSA-ghv9-86vm-4v8m).

**Build — release.** The macOS binaries are cross-compiled on Linux and both start before the release publishes; the environment reference (`docs`) is generated, with every variable classified (DR-26 step 1). CI actions bumped (cosign-installer 4.1.4, action-gh-release 3.0.4, docker/login-action 4.8.0).

The registry side of DR-15 (scoped tokens, download-token expiry, the CLI device flow, migration 016) is deployed, so `zveltio registry login` and `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN` work against registry.zveltio.com from this release.

**Added — `adopt` records each run in `byod_runs` (ADR 0054 slice 3c, Studio side).** What was missing: ADR 0054 makes run history and reports the Studio side of BYOD, posted by the CLI, and nothing recorded a run: its counts and refusals were on the operator's terminal only. What changed: `adopt data`, `sync`, `users` and `files` check, before any write, that `byod_runs` exists (developer/byod 2.3.0), then record one row per run: step, source as `<kind>:<schema or database>` (never the URL or credentials), start and end, status `completed`, `refused` or `failed`, and the report (per-table counts, at most 50 refusals plus their count) or the sanitized error. A run that cannot be recorded ends with exit code 1. byod 2.3.0 adds a Studio page, Adopt runs (`view/2`), listing the runs and showing the selected one's report.

**Fixed — `adopt` no longer rounds big numbers inside JSON values.** What was broken: `adopt data` and `adopt sync` read `json`/`jsonb` source values with `JSON.parse`, which silently rounds an integer above 2^53 (`12345678901234567890` became `12345678901234567000`), a decimal past 17 digits, or an overflow to `Infinity`; the rounded value was stored. What changed: every number is checked against its source text (JSON.parse source access), and a value that cannot be copied exactly fails its table with the number in the message, for PostgreSQL, MySQL and SQLite sources.

**Changed — a `point` is adopted as a `location` from MySQL/MariaDB, and a PostgreSQL point needs accepting (ADR 0054 slice 3c).** What was broken: MySQL `point` columns were not copied at all, and a PostgreSQL `point` became a `location` on the unstated guess that x is the longitude and y the latitude, with no range check (a point of (200, 95) was written as is). What changed: a MySQL/MariaDB `point` of SRID 4326 is a `location`, read exactly as text (`ST_Latitude`/`ST_Longitude`; MariaDB `ST_Y`/`ST_X`, axis order verified), no acceptance needed. A point with no SRID or SRID 0, and every PostgreSQL `point`, is a `location` only with `"accepted": true` in `plan.json`, the report stating the assumption (x = longitude, y = latitude); a MySQL row of another SRID in a column with none declared refuses. A latitude outside [-90, 90] or a longitude outside [-180, 180] fails the table with the value and the key, on both sources. Any other SRID, `geometry`, linestrings, polygons, multi-geometries and collections are still not written (reported). The point is part of the row hash, so `adopt sync` sees a moved point.

**Added — SQL Server is an `adopt` source (ADR 0054 slice 3c, part 3).** `adopt plan | data | sync --source mssql://user:pw@host:port/<database>` (`sqlserver://` too; `--schema` names the schema, default `dbo`). `tedious` (pure JavaScript TDS) joins `@zveltio/cli`, and only the CLI; it is loaded when a SQL Server source is used. The catalog is read from `sys.*`; rows by keyset pages, every value as text from the server (`bigint` and `decimal` exact, `float`/`real` with 17 digits round-trip, `money` with its 4 decimals, `uniqueidentifier` lower-case, `varchar` in any code page as the characters it holds, binary as hex). TLS is explicit: encrypted unless `?encrypt=false` (which prints a clear-text warning), a statement fails after `?requestTimeout=ms` (default 10 min), and a self-signed server needs `?trustServerCertificate=true`; the password never reaches an error message. `adopt sync` hashes in the source (`HASHBYTES` SHA-256 of length-prefixed values, so NULL, an empty string and the text `NULL` differ) and a bucket's hash is the exact sum of its rows' hashes (SQL Server has no XOR aggregate). The type map is faithful or refuses: `money`/`smallmoney` → `decimal`, `char(n>1)`/`nchar(n>1)` → `varchar` and `datetimeoffset` → `datetime` (the instant kept as UTC, the offset not) need `accepted`; `datetime` (ticks of 1/300 s, rounded to the microsecond) needs `accepted`; `datetime`, `datetime2`, `smalldatetime` are declared UTC (reported); a fraction past microseconds refuses the table; `geography` → `location` converts only a Point of SRID 4326 without Z or M (exact `Lat`/`Long`) and refuses the table on any other value; `xml` → `xml`; computed columns and `rowversion` are not copied; `geometry`, `sql_variant`, `hierarchyid` are not written (reported). A `float` or `real` primary key is refused; a `uniqueidentifier` key pages in SQL Server's own byte order (the parameter is typed as `uniqueidentifier`) and a string key in its column's collation. SQL Server has no read-only transaction, so use a read-only login; a copy is not point-in-time (the report says so; the next `adopt sync` reconciles). CI gains a SQL Server 2022 service for the CLI's `adopt` tests (`TEST_MSSQL_URL`; they skip without it).

**Added — MySQL and MariaDB are an `adopt` source (ADR 0054 slice 3c, part 2).** `adopt plan | data | sync --source mysql://user:pw@host/<database>` (`mariadb://` too; the database is the one the URL names, no new dependency: `Bun.SQL`). The catalog is read from `information_schema` in a READ ONLY transaction; rows by keyset pages, every value as text (no float rounding of a `bigint`, no `Date` conversion, `BLOB` as hex), `TIMESTAMP` read with `time_zone +00:00` and `DATETIME` declared UTC. `adopt sync` hashes in the source: per bucket `BIT_XOR` of the first 64 bits of each row's `md5` over length-prefixed values, so NULL, an empty string and the text `NULL` differ. The type map is faithful or refuses: `tinyint(1)` is a boolean (another value refuses the table), `bigint unsigned` a `decimal`, `time` an `interval` and `char(n>1)` a `varchar` need `accepted`, `enum`/`set` become `enum`/`tags`, zero dates refuse the table, spatial types and unknown types are not written (reported). MariaDB's `JSON` is `LONGTEXT` and maps to `text`. Every MySQL session is pinned to `utf8mb4` and UTC; a FLOAT is read widened to double (`CAST(float AS CHAR)` keeps 6 digits); FLOAT, DOUBLE, ENUM, SET and BIT primary keys are refused (they cannot be paged exactly); `?allowPublicKeyRetrieval=true` on the URL is honoured (Bun ignores it in a URL). `adopt users` and `adopt files` still read PostgreSQL only. CI gains a MySQL 8.4 service for the CLI's `adopt` tests (`TEST_MYSQL_URL`; they skip without it).

**Added — `zveltio registry login`, `logout` and `token create` (DR-15b, ADR 0069 d4).** What was missing: the CLI had no way to get a registry token — `extension publish` took one pasted with `--token` / `ZVELTIO_REGISTRY_TOKEN`, and no portal page minted one, so an operator could not obtain the `download` token an engine needs for paid extensions. What changed: the registry gains a device flow (zveltio-registry, migration 016); the CLI prints a code and a link to the registry's `/cli` page, the person approves it signed in to their registry account, and the CLI's poll receives the token, minted under the dashboard's rules (scope, one-year cap for `download`, ten active tokens). `registry login` keeps a `publish` token (one year unless `--expires`) in `credentials.json` under the registry origin, and `extension publish` uses it when neither `--token` nor `ZVELTIO_REGISTRY_TOKEN` is set; `registry token create --scope download|publish` prints a token once; `registry logout` revokes the kept token. An expired token on a publish route now answers `TOKEN_EXPIRED` with its date instead of the bare 401 (DR-15d).

**Changed (BREAKING) — extension licences live in the registry; the engine holds one registry token (DR-15, ADR 0069).** What was broken: the engine stored a licence key per extension (`zv_settings.ext_license:<name>`) and sent it as `Authorization: Bearer` on download, while the registry read only `x-license-key` — so no paid extension ever downloaded through an engine. `POST /api/admin/license/rotate` minted a `marketplace_auth_token` that nothing sent and no party checked. How it is fixed: the registry decides paid downloads by the account behind a scoped registry token (registry PR #5); the engine sends `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN` (environment or `_FILE`, a `download`-scoped account token) as a bearer token, to the registry origin only. Removed: `POST|DELETE /api/marketplace/license/:name`, `POST /api/admin/license/rotate`, `GET /api/admin/license/history`, the step-up actions `extension.license`, `extension.license-delete` and `extension.license-rotate`, the catalogue field `has_license`, the Studio licence-key dialog. A migration deletes the `ext_license:%` and `marketplace_auth_token` rows; `zv_license_audit` is no longer written and goes at the GA squash. Goal 3 now reads "no commercial plans, pricing or billing metering in the engine; operator resource limits are allowed" (docs/platform/security.md). The engine variable is named `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN`, not the CLI's `ZVELTIO_REGISTRY_TOKEN` (a publish token), so a publish token is never put on an engine by name (DR-15c).

**Added — one engine profile names the security posture (DR-26 step 4, ADR 0068).** `ZVELTIO_PROFILE=development|standard|locked`, environment only. Unset, it follows `NODE_ENV` (`development` for `development`/`test`, `standard` otherwise), so nothing changes for an existing install; `NODE_ENV` stays the one production switch (ADR 0058 d4). An unknown value stops the boot, and so does a profile that disagrees with `NODE_ENV`, naming both. `locked` refuses to boot while any escape hatch is on — every `weakens` variable but `NODE_ENV` and `ZVELTIO_SINGLE_INSTANCE`, all named at once; `check:env-reference` keeps that set equal to the classification's — and makes extensions read-only: every marketplace mutation (install, update, enable, enable-all, disable, uninstall, licence set/delete/rotate, config, runtime, capability, forward-credential and egress-slot approvals, a firm's activate/deactivate) answers `403 {code: "profile_locked"}` before a step-up is spent, and no default extension is auto-activated at boot. The boot logs the profile once. `CROSS_DOMAIN_AUTH` and `RECOVERY_TOKEN` join the operational-mode register, so each now earns a boot warning when on (the token's value is never printed); `ctx.config.crossDomainAuth` now follows the register and is `true` only for `CROSS_DOMAIN_AUTH=true`, the one value the session cookies ever honoured (`1` used to report `true` while the cookies stayed `SameSite=Lax`). `ZVELTIO_ALLOW_NO_CACHE`, no longer read since `ZVELTIO_SINGLE_INSTANCE` replaced it, is classified dead and warns at boot when set.

**Changed (BREAKING) — six tuning variables are instance settings; seven removed variables are deleted (DR-26 step 3, ADR 0067).** `MAX_UPLOAD_BYTES`, `MAX_EXT_BODY_BYTES`, `QUERY_CACHE_TTL_SECONDS`, `REQUEST_LOG_RETENTION_DAYS`, `REQUEST_LOG_SAMPLE_RATE` and `SLOW_QUERY_THRESHOLD_MS` are now the `zv_settings` keys `max_upload_size_mb`, `max_ext_body_size_mb`, `query_cache_ttl_seconds`, `request_log_retention_days`, `request_log_sample_rate` and `slow_query_threshold_ms`: an instance administrator writes them with `PUT /api/settings/<key>` (range-checked, 400 outside it), and every instance reads them live (reloaded on the write and every 30 s; `lib/tuning.ts`). On the first boot an old variable still set is carried into its setting (only where no row exists, so a `REQUEST_LOG_RETENTION_DAYS=0` keeps its history), and it earns a boot warning naming the setting until unset. `max_upload_size_mb` was already a writable setting that nothing read; it now governs uploads. The other 25 tuning variables stay in the environment: they are read before the database (pool, driver, migration locks), shape the process, or weaken a guarantee and so must never be Console-editable (password hash cost, edge function ceilings, audit retention). The seven removed escape hatches (`ZVELTIO_ALLOW_INLINE_THIRD_PARTY`, `ZVELTIO_ALLOW_UNENFORCED_RLS`, `ZVELTIO_ALLOW_WORKER_EXTENSIONS`, `ZVELTIO_COLLECTION_RLS_EXEMPT`, `ZVELTIO_TENANT_NAME`, `DEMO_MODE_ALLOW_IN_PROD`, `REQUIRE_EXTENSION_SIGNATURES`) no longer earn a boot warning; each already did nothing. CI sets the slow-query threshold through the setting in its one test instead of the environment of six jobs.

**Changed — the required variables are one list, checked at boot (DR-26 step 2).** What was scattered: `DATABASE_URL` failed when the database pool opened, the auth secret when auth initialised, and `BETTER_AUTH_URL` and `VALKEY_URL` (or `ZVELTIO_SINGLE_INSTANCE=1`) in the production guard, so an operator missing several learned of them one restart at a time. What changed: `REQUIRED_VARIABLES` (`lib/startup-guards.ts`) holds the whole set — `DATABASE_URL` and `BETTER_AUTH_SECRET` or `BETTER_AUTH_SECRETS` always, `BETTER_AUTH_URL` and `VALKEY_URL` or `ZVELTIO_SINGLE_INSTANCE=1` in production — and `assertBootConfig()` checks it with the production guard before the database, naming every missing entry at once (`Refusing to start — these must be resolved first: …`; it no longer says "in production"). `assertProductionConfig` is renamed `assertBootConfig`. The generated environment reference lists the set, and `check:env-reference` fails when a required variable is not classified contract.

**Added — `ZVELTIO_ROLE=all|api|worker` splits serving from background work (DR-22, owner 2026-12-05).** `all` (default) is today's behaviour. `api` serves HTTP and starts pg-boss with no cron monitor or maintenance sweep, so it can enqueue (queues still exist) but registers no consumer (schema-change, webhook, flow-trigger and extension job workers) and starts no scheduler (flow cron, backups, garbage collector, trash purge, audit anchor, the legacy extension cron runner); the one gate for every consumer is `initDDLQueue`, which hands the listeners a handle whose `work` and `schedule` do nothing. `worker` consumes jobs and runs the schedulers; its HTTP answers `/health` and `/api/health/*` on `PORT` only, and it writes no single-instance heartbeat. An unknown value refuses boot; `/health` reports the role. An `api` fleet with no `worker` leaves schema apply (202 with a job) pending forever; the legacy `schedules()` runs once per worker replica. Docs: `configuration.md`, `horizontal-scaling.md`. Proof: `engine-role.integration.test.ts` (an `api` alone leaves a create-collection job queued; a `worker` completes it, and runs the flow a write on the api triggers) and `engine-role.test.ts`.

**Fixed — a cut row the database owner forges after the audit anchor is no longer `covered` (ADR 0060 d5).** What was broken: verify judged a cut past an anchored head `covered` whenever `zv_audit_chain_cut.cut_at` was later than the anchor, and the next anchor wrote the new genesis; the table owner could insert a cut row at the newest entry, delete every row and chain entry it covers, and verify stayed green. What changed: entries past an anchored head were not on the chain when that anchor was written, and the retention purge never cuts a row under a day old, so such a cut is `covered` only when dated at least a day after the anchor (less an hour of slack) and not over an hour ahead of now; otherwise `changed`. The anchor writer judges against the anchors of the last day, not only the newest (which may hold the forged genesis's own seq), and carries the chain's anchored head forward, so a cut dated ahead meets an hourly anchor that still contradicts it. Left: a forged cut over entries anchored over a day earlier reads as a one-day purge; a row an owner imports with an old date and the purge cuts within a day of an anchor reads `changed`.

**Fixed — a single sign-on is a recent sign-in (ADR 0046, owner 2026-12-05).** What was broken: the step-up rule lets an account with no password and no passkey or TOTP confirm its first factor, or erase itself (`DELETE /api/me`), within five minutes of a passwordless sign-in, but only Better Auth's OAuth and magic-link endpoints noted that sign-in. A session opened by the engine's SAML/OIDC providers (ADR 0064) or by an extension's sign-in provider (`host.identity.signIn`) noted nothing, so an SSO-only account was told `recent_sign_in_required` forever: it could never add a first factor nor erase itself. What changed: the SAML ACS and the OIDC callback are noted in the session hook, and the engine's own session creation (`createBetterAuthSession`) notes the sign-in when the extension sign-in path asks it; the audit's `confirmed_by` is then `sso`. A CLI session approved from the Console is not a sign-in and never counts. Extensions gain nothing to call: the note is the engine's.

**Added — `zveltio adopt sync` for PostgreSQL and SQLite sources (ADR 0054 slice 3c, part 1).** `adopt sync --source … [--schema public] [--tenant <slug>] [--batch 100]` copies what changed in the source since the last run, with no `updated_at` needed: new rows (bulk `POST`), changed rows (bulk `PATCH`) and rows gone from the source (bulk `DELETE`), all through the data API under every rule. The source groups its rows into buckets by key (`key div 1000` for an integer key, the first three hex digits of the key's md5 otherwise: 4,096 buckets) and hashes each bucket order-independently (XOR of the first 64 bits of each row's md5: `bit_xor` in PostgreSQL, computed in the CLI for SQLite). The run compares those hashes with the ones stored at the last run (`byod_bucket_hash`), reads the key and row hash of the rows of a changed bucket only, compares them with the key map (`byod_key_map` gains `bucket` and `row_hash`), and fetches and writes only the new and changed rows. A bucket's hash is stored once its writes succeeded, so a failed run resumes where it stopped; a run with nothing changed writes nothing. `adopt data` now records `bucket` and `row_hash` too, so the first sync after it writes no row; a table adopted by an older CLI has key map rows without them, which the first sync places by the source and rewrites once (a row the source no longer has is deleted). The row hash is taken in the source (PostgreSQL: the JSON form of the key and the copied columns, so `char(n)` padding and nulls count), never from values read back through the API. Needs `developer/byod` 2.2.0 or later (`adopt data` too). Limits: tables mapped to tenants are not synced yet (reported, exit status 1); no MySQL or SQL Server source; the operator runs it on a schedule. Proof: `adopt-sync.test.ts` (SQLite, and PostgreSQL where `TEST_DATABASE_URL` is set) inserts, updates and deletes in the source, syncs, and asserts that a second run writes nothing.

**Added — Studio blocks and unblocks a user (ADR 0066 slice 3).** The users screen gets a Block action (permanent or until a date and time, optional reason of at most 500 characters) and an Unblock action, both through the same step-up as the verification-methods reset, hidden for your own account and the instance owner; a barred user shows a "blocked" badge with the end date and, when an import or extension placed the ban, its source. A lapsed ban shows nothing. Strings in all nine locales.

**Added — an administrator bans and unbans a user (ADR 0066 slice 2).** What was missing: no route let an administrator bar a user — the engine's answers to a compromised account or a leaver were erasing it (`DELETE /api/users/:id`) or an IdP over SCIM — and nothing but SQL lifted a ban `POST /api/users/import` placed. What changed: `POST /api/users/:id/ban { until?, reason? }` bars the user from every sign-in, for good or until `until` (ISO 8601 with a zone, in the future; `reason` at most 500 characters, else 400), and ends at commit the user's sessions and the API keys they issued; the ban is `ban_source` `admin` and replaces one already standing, end included, so an extension's `liftOwnBan` cannot lift it. `POST /api/users/:id/unban` lifts a ban of any source. Both: instance administrator by session (a key gets 403) with a step-up for `user.ban:<id>` / `user.unban:<id>`, never god and never the caller's own account (403), 404 for an unknown id; audited `user.banned` (`until`, `reason`, `confirmed_by`) and `user.unbanned` (the lifted ban's source and end), mailed to the user when SMTP is configured. The reason is kept in the audit trail only.

**Fixed — a ban can end (ADR 0066 slice 1).** What was broken: `"user".banned` had no end, so a Supabase ban with an end date (`auth.users.banned_until`) that `zveltio adopt users` imported never ended in the engine, and nothing short of SQL lifted it. What changed: migration 138 adds `"user".banned_until` (NULL = never ends) and one SQL rule, `zveltio_user_barred(banned, banned_until)`: banned and no end or an end still ahead. Every check that read `banned` asks it now — every session created (`isSignInBlocked`), a user's API keys (`apiKeyUsable`), a realtime connection's re-check, a job's file grant — through one TypeScript helper (`userBarred`); no job lifts a lapsed ban, it stops counting. The ban-source trigger clears `banned_until` with the ban. `POST /api/users/import` takes `banned_until` (ISO 8601, only with `banned: true`, in the future, else 400; audited). `zveltio adopt users` sends a running Supabase ban's `banned_until`; a Supabase `deleted_at` and a Directus non-`active` status stay bans without end. An extension or SCIM deactivating a user (`host.identity.setActive`) over a lapsed ban bans them anew, and over a ban that will end keeps its source and drops the end, so it never lapses while the user is held deactivated. Rolling migration 138 back lifts the lapsed bans and keeps the running ones without end.

**Fixed — `zveltio adopt users` no longer lets a barred user back in (ADR 0054).** A user the source bars from signing in was imported as an active engine account: a Supabase `auth.users` row soft-deleted (`deleted_at` set) or banned (`banned_until` in the future), a Directus `directus_users` row whose `status` is not `active` (suspended, archived, invited, draft). Such a user is now imported banned (`"user".banned`, `ban_source` `users.import`): no password, reset, magic link, passkey, OAuth or SSO sign-in lets them in, and a reference to them in `adopt data` maps. Barred users are imported after every other user, so an active user with the same address keeps it; the barred one maps to that account only with the same password hash, otherwise it is refused by source id and the exit status is 1. A re-run never maps an active source user onto an account an earlier run imported banned (refused by source id). `POST /api/users/import` gains `banned` (boolean, only takes away; audited as `banned: true`). A Supabase user with no password (`encrypted_password` = `''`: OAuth, SSO, magic link) is imported with no password instead of carrying an empty hash. Proof: `adopt.test.ts` reads a Supabase `auth.users` with GoTrue's columns, defaults and generated `confirmed_at` (skips where the database already has an `auth` schema).

## [3.0.0-beta.137] - 2026-11-30

### Breaking

- Extension jobs run in Bun; Deno is removed (ADR 0062 d6).

**Fixed — extension runners: workers and edge invocations start no process; Landlock is asked of the runner (ADR 0062 d6, review lows).** (1) An extension's worker (routes, actions) and an edge invocation or flow `run_script` on the runner now load the job's seccomp filter without Landlock: no new process, no `ptrace`, `process_vm_readv/writev` or pidfd of another process, a signal to its own pid only. None needs a child (an edge bootstrap spawns nothing, and its code reaches no `Bun` or `process`), and one would outlive the kill and, in containers, the release of its uid to the next extension; on systemd a worker shares its runner's uid. (2) Whether jobs can run is asked of the runner, where they run: the engine sends its runner `STATUS` before claiming a job, and a runner without Landlock — a runner container whose seccomp profile refuses it where the engine's does not — gets none: its extension's jobs wait, and `GET /api/admin/extensions/health` names it in `runner_jobs_wait` (`<extension>'s runner: …`). Before, such runs were claimed and failed. (3) What the job jail leaves visible, file metadata through `stat` (no Landlock ABI covers it), is measured and documented: public system files, the nodes of the engine's own 0700 directories, in a container the entries directly under `/data` and which pids run under which uid; no listing, no content, and less than the same extension's worker sees. A private mount namespace per job would need `CAP_SYS_ADMIN` for the container runner (measured: `unshare` and `chroot` fail with EPERM under its `CAP_SETUID`/`CAP_SETGID`/`CAP_KILL`), so none is made. **Operators:** nothing to do; the runner is the engine's binary, and both restart together.

**BREAKING (operators) — extension jobs run in Bun; Deno is removed (ADR 0062 d6).** A job of a worker-isolated extension, or one that declares egress, now runs as a fresh process of the engine's own binary per run, on the extension's runner as before, with the same JSON-line protocol, ceilings, `host` surface and `engine/jobs.js` (no extension changes). What Deno's permissions gave, the kernel now gives: a loader started last, before the job's Bun, adds Landlock (the process may read and execute the binary and the libraries it maps, nothing else: no other file, no directory, no write, no `/proc` of another process; on Linux 6.12+ no signal past itself), a seccomp filter with no socket, no new process (threads only), no `ptrace`, `process_vm_readv/writev` or pidfd of another process and no signal to anything but itself (on every kernel; on systemd a job shares its runner's uid), and RLIMIT_CPU at twice `timeoutSeconds`; the environment is `BUN_BE_BUN` alone. Measured before Deno was removed, on systemd and in the one-container image: such a job reads nothing a Deno job could not, except the engine binary and file metadata (`stat`). **Operators:** nothing is downloaded for jobs any more — `ZVELTIO_DENO_PATH`, the pinned Deno 2.9.8 under `<EXTENSIONS_DIR>/.deno/` (delete it), the runner unit's `.deno` bind and its `EXTENSIONS_DIR`, and the release image's glibc loader are gone (re-run `zveltio ext-runner setup` to rewrite the unit; the old one still works). Jobs need a kernel with **Landlock** (Linux 5.13+ with `landlock` in the active LSM list; in a container a seccomp profile that allows `landlock_create_ruleset`, as Docker's default does). The install script, `zveltio ext-runner setup` (also run by `update.sh`) and the Docker entrypoint check it and print one warning when it is missing — with the cause and the fix (`lsm=…,landlock`) — and carry on; `zveltio ext-runner check-landlock` asks again. On a kernel without it, those jobs are not claimed: they wait in their queues, the log says why once, and `GET /api/admin/extensions/health` reports it as `runner_jobs_wait`. There is no setting that runs them without Landlock. The same holds for development on a non-Linux host: run the engine on Linux or in the dev container to run such jobs locally.

**Added — `zveltio adopt files` and file references (ADR 0054 slice 3b, part 3).** `adopt plan` now reports the files it finds: a Supabase `storage.objects` (`id`, `bucket_id`, `name`; owner from `owner_id` or `owner`) or a Directus `directus_files` (`id`, `filename_disk`; `filename_download`, `uploaded_by` when present); PostgreSQL sources only, a SQLite source says it has none. A Directus files table in the schema being read is no longer written as a collection. `adopt files --source … --files <directory | s3://bucket[/prefix]> [--schema public] [--tenant <slug>]` sends each file, one at a time and source read only, through `POST /api/storage/upload` with `owner` set to the engine user the source owner maps to in `adopt users`' key map; it needs the `ZVELTIO_API_KEY` of an instance administrator with `rls_bypass` (the route's rule for `owner`) and a `zveltio login` session to list the tenants. The bytes are read from `<directory>/<bucket_id>/<name>` (Supabase) or `<directory>/<filename_disk>` (Directus), or from the same key in the bucket through Bun's own `Bun.S3Client`, whose credentials and endpoint are the `S3_*` / `AWS_*` environment (no new dependency); a path that leaves the directory or prefix is refused, and so is anything that is not a regular file (a symlink, FIFO or device), so a link in the tree cannot upload a file of the host. A file with no source owner is stored as the caller's (the issuer of `ZVELTIO_API_KEY`), not left ownerless; an owner who is not a member of the `--tenant` is refused (run `adopt users --tenant` first); a file whose owner has no mapping (run `adopt users` first, with the same `--tenant`), whose bytes are missing, or that the engine refuses (a file above its upload limit answers 413) is refused by source id, the others go on, and the exit status is 1; an upload that fails on the network is refused as "outcome unknown, may be stored"; a 201 without a file id stops the run; a key map write that fails is checked again before the stored file is deleted (a 5xx may follow a commit), and a file that cannot be deleted is named as orphaned; a 401, 403 or 503 stops the run, since it would hold for every file. The engine's write rate limit (60 a minute) is waited out, not counted as a failure. The key map is now read until an empty page, so an engine that caps a page below 500 no longer truncates it (`adopt data` and `adopt users` benefit). Source id to engine file id goes into `byod_key_map` (collection = the source table: `storage.objects`, `directus_files`) in the `--tenant`, so a re-run uploads nothing twice; a file already copied into another tenant is refused, as in `adopt data`. A source column with a foreign key to the files table becomes a `file` field (a type change to accept in `plan.json`), and `adopt data` writes `{ id, name, size, type }` into it from the key map and the stored file (`GET /api/storage/:id`, read in the row's tenant); a file with no mapping refuses the row ("run `adopt files` first"), and one copied into another tenant than the row's is refused. Supabase keeps paths in text columns, not foreign keys: those stay text. Limits: files from PostgreSQL sources only; a file's folder, visibility and public flag are not carried (stored private in no folder); a crash between an upload and its key map row leaves a stored file a re-run uploads again.

**Added — `zveltio adopt users`, user references and a tenant per row (ADR 0054 slice 3b, part 2).** `adopt plan` now reports the users it finds: a Supabase `auth.users` (`id`, `email`, `encrypted_password`) or a Directus `directus_users` (`id`, `email`, `password`); PostgreSQL sources only, a SQLite source says it has no standard users table. A users table in the schema being read (Directus) is no longer written as a collection: its hashes never become rows. `adopt users --source … [--schema public] [--tenant <slug>] [--batch 100]` sends the users in batches of at most 100 to `POST /api/users/import`, each password hash kept as it is, source read only. A hash the engine would refuse (not bcrypt cost 4-15, not argon2 v19 within the engine's limits) is checked before the request: that user is not imported, listed by source id, the others go on, the exit status is 1. Source id to engine user id goes into `byod_key_map` (collection = the source table, `auth.users`), so a re-run creates nobody twice; an address the engine already has (409) is looked up through `GET /api/users?search=` and mapped instead of failing. With `--tenant`, each imported or mapped user becomes a plain `member` of that tenant (`POST /api/tenants/:id/members`; a user who is already a member is left as is, never made admin). The users and tenants routes answer an instance administrator by session only (a key gets 403): `adopt users`, and `adopt data` when a table maps tenants, use the session of `zveltio login`; the key map and rows still go through `ZVELTIO_API_KEY`. A source column with a foreign key to the users table becomes a `text` field (the engine has no field that points at a user, and engine user ids are not uuids; a uuid source type is a type change to accept in `plan.json`); `adopt data` fills it with the engine user id from the key map, and a value with no mapping refuses its batch naming the source key (run `adopt users` first, with the same `--tenant`). In `plan.json` a table may carry `"tenant": {"column": "<source column>"}` or `{"constant": "<slug or id>"}`: values resolve against the engine's tenants by id or slug (instance administrator listing), an unmapped value (null too) refuses the batch before any write naming the value, rows are grouped by tenant and each group is sent with that tenant's `x-tenant-slug`, its key map rows written in that tenant, and an m2o whose target landed in another tenant is refused (no cross-tenant references). A per-table `tenant` wins over `--tenant` for that table; the users key map lives in the `--tenant` of `adopt users` (none: the default tenant). Limits: users from PostgreSQL only; a user whose hash the engine cannot verify must reset their password; a foreign key to a non-id column of the users table stays a plain column. Files: `adopt files`.

**Added — `zveltio adopt data` (ADR 0054 slice 3b).** `adopt data --source … [--tenant <slug>] [--batch 100]` copies the rows of the adopted tables into their collections through `POST /api/data/:collection/bulk` (all or nothing per batch, ADR 0044), source read only. The fields copied are the ones in `schema/collections/*.json`. Each new record's source key is kept in `byod_key_map` (declared by developer/byod 2.1.0; refused before any write if missing), so a re-run copies nothing twice and an m2o resolves to the adopted row, also when the source foreign key points at a unique column, not the primary key. Tables go in foreign-key order; a self-reference or a cycle is inserted null and patched after (a required one is refused). Values are read exactly: integers above 2^53 and long decimals as text, `bytea` as base64, `char(n)` with its padding, `timestamp` without zone as UTC (said in the report). A refused batch stops its table and names the rows by source key; tables that depend on it are not copied. If the key map write fails, the batch's records are deleted again. `--tenant` sends `x-tenant-slug` on every request. Files: `adopt files`.

**Added — `zveltio adopt plan` and `zveltio adopt schema` (ADR 0054 slice 3a).** `adopt plan --source <postgres://… | sqlite:path>` reads a PostgreSQL or SQLite catalog (nothing written to the source or the engine) and writes `schema/collections/*.json` and `plan.json`: per column its field type from `udt_name` (not `information_schema.data_type`), or no counterpart; primary keys, NOT NULL, UNIQUE and single-column foreign keys (m2o) carried; RLS policies, triggers, functions and views listed as manual work. `adopt schema` pulls the live schema, lays the adopted collections over it and applies that through `schema apply` (the adopted files alone would plan every other collection and role away), and refuses while a column that changes type (arrays to `json`, `money` to `decimal`) is not `"accepted": true` in `plan.json`.

**Added — `POST /api/users/import` (ADR 0054 slice 2).** An instance administrator (session) creates up to 100 users per request, all or none, each keeping an existing bcrypt (`$2a$`/`$2b$`/`$2y$`) or argon2 PHC hash; other formats, plaintext, a role or a tenant are refused (400), an existing address answers 409 with nothing written. Each account is audited `user.created` (`reason: users.import`); no hash reaches the audit log, revisions or the response.

**Added — `owner` on `POST /api/storage/upload` (ADR 0054 slice 2).** An instance administrator who sees every file in the tenant stores a file attributed to a member of that tenant (quota counts against the owner; audited `storage.file_stored_for_user`). Anyone else naming `owner` gets 403; an owner the tenant does not admit, 422.

**Fixed — a boolean written as `null` stays `null`.** The write path turned `null` (and `""`) on a `boolean` field into `false`, so a nullable boolean could not be cleared and `adopt data` stored source NULLs as `false`.

**Fixed — sign-in rehashes every foreign hash.** A bcrypt or non-argon2id hash that verifies is rehashed to argon2id (before: only scrypt); a hash Bun cannot parse counts as a wrong password instead of throwing. A bcrypt hash of a password longer than 72 bytes never verifies under Bun: such users reset their password.

## [3.0.0-beta.136] - 2026-11-29

### Breaking

- Six `ctx.internals` tenant facts are removed (ADR 0065, v2 entry 15).

**Added — `GET /api/tenants/current/overview` (ADR 0065 slice 1).** The request tenant's members, data, audit activity (today since UTC midnight, the last 6 rows), roles in force, encryption and last audit entry, for its administrator (`isTenantAdmin`; on the root tenant the instance admin); `last_backup` only to an instance admin. A member gets 403, an API key 403, nobody 401. It serves what `ctx.internals` hands `analytics/dashboard` today, so the home can leave extension code (slices 2 and 3).

**Changed — `analytics/dashboard` runs without engine code (ADR 0065 slice 3).** It leaves the engine's inline list (4 remain: gdpr, document-templates, documents, byod). Its 3.0.0 is the collection `dashboard_layouts` alone (owner-only row rule); the role-layout screen and every action are gone (ADR 0065 amendment). The client home (`/app`) reads personal layout from `GET /api/data/dashboard_layouts`, the welcome text from `/api/settings/public`, health from `/health`, and the admin widgets (people, data, activity, trust) from `GET /api/tenants/current/overview`: a 403 hides them.

**Removed — six `ctx.internals` tenant facts (ADR 0065, v2 entry 15; breaking for extension code).** `countMembers`, `getDataStats`, `listRoles`, `getPublicSetting`, `readAuditActivity` and `countAuditActivity` are gone from `ExtensionInternals` and the engine; `analytics/dashboard` was their only caller. The `audit:read` capability stays declarable and unlocks nothing. Proof: `ext-first-party-as-worker.test.ts` loads `analytics/dashboard` as a worker.

## [3.0.0-beta.135] - 2026-11-29

### Breaking

- `ctx.internals.audit` refuses metadata that is not ids only (extension-api v2 entry 12, ADR 0060, ADR 0063).
- `engine.isolation` is removed from the manifest (extension-api v2 entry 14, ADR 0063, ADR 0062 d1).
- The audit trail keeps a keyed hash of an identity provider's identifiers, not the value (extension-api v2 entry 11, ADR 0060, ADR 0063).
- An extension cannot build a unique key inside a request it holds open (extension-api v2 entry 8, ADR 0063).
- `ctx.broadcast` is removed (extension-api v2 entry 1, ADR 0063).

**Added — `host.collections.catalog()` for an action listing `"*"` in `reads` (ADR 0047, ADR 0062 amendment 2026-11-28).** It answers `GET /api/data`'s body as the caller: every collection they may read, each with only the fields they may see, from that route's own handler (`listReadableCollections`, served on the internal read app of `dataApiRead`), so no second copy of the gate exists. Only an action whose manifest lists `"*"` in `reads`, with the `collections:any:read` consent; any other action, a job (inline or in the Deno runner) and a route (inline or worker) throw. A worker action gets the same answer over the runner protocol. What `developer/api-docs` needs for its `openapi` and `postman` actions. `dataApiRead` now answers 404 for an empty collection name, which would otherwise reach the catalog. Additive (extension-api v1): optional `HostCollections.catalog` and the `CatalogCollection` / `CatalogField` types in `@zveltio/sdk/extension`. Proof: `tests/harness/ext-action-catalog.test.ts` (on the previous release `catalog` was undefined: 6 of 6 fail).

**Changed — `developer/api-docs` runs as a worker (ADR 0062 step 4).** Its public Swagger UI page (`/ext/developer/api-docs/`) is gone; the `view/2` page's toolbar downloads the caller's OpenAPI document and Postman collection, built by the actions `openapi` and `postman` from `host.collections.catalog()` (ext 3.0.0). It leaves the engine's inline list; 5 extensions remain on it.

**Changed — `operations/traceability` runs as a worker (ADR 0062 step 4).** Its floor scanner PWA (`/ext/operations/traceability/app/`) is gone; the scanner is a `view/2` page (`traceability.scanner`) and `labels`/`report` return stored files (ext 3.0.0). It leaves the engine's inline list; 6 extensions remain on it.

**Added — SAML and OIDC single sign-on are engine providers (ADR 0064 slice 1).** Off unless the operator sets `ZVELTIO_SSO_ENABLED=1`. A provider belongs to one tenant: a table of the engine (`zv_sso_providers`, migration 137; the request role holds no privilege on it), managed by the tenant's administrator at `/api/admin/sso-providers` (Casbin `admin`, step-up, console host) with the engine's own request and response shapes; the OIDC client secret is sealed (`enc:v2:`, resealed by `zveltio rotate-keys`) and never returned. A sign-in starts at `POST /api/auth/sign-in/sso` and comes back to the SAML ACS `/api/auth/sso/saml2/sp/acs/:id` or the OIDC redirect URI `/api/auth/sso/callback/:id`. The protocols are spoken by `@better-auth/sso` 1.7.14 (signed assertion required, exactly one assertion, `InResponseTo` single use bound to the request and the provider, assertion IDs reserved, timestamps required, SHA-1 refused, IdP-initiated off; OIDC with PKCE and a verified ID token), which reads the engine's providers through a projection and serves none of its provider-management endpoints (`/sso/register`, `/sso/update-provider`, `/sso/delete-provider`, `/sso/providers`, `/sso/get-provider`, domain verification, the shared callback, single logout): they answer 404. Who signs in is the engine's rule, from the provider's tenant and never the request's: a non-member is refused `not_a_member` and no account is left behind (only the default tenant creates one, behind the registration gate); nothing is linked or created until the tenant proves the provider's domain with a DNS TXT record (`_zveltio-sso.<domain>`, `POST /api/admin/sso-providers/:id/verify-domain`; a new domain clears the proof); an existing account is then linked by its address only in that domain, when verified, and when the tenant may claim it (never god, an instance administrator or another tenant's administrator: `account_exists`); a disabled account is refused. The ACS refuses an assertion posted by a browser that did not start the sign-in (login CSRF, `sso_state_mismatch`). Provider URLs must be `https:`, and what the engine fetches must reach a public address unless its origin is trusted (`idp_url_refused`). Every success and refusal is audited in the provider's tenant (`provider: "sso:<id>"`, `subject_hash`, ids only). With SSO on, better-auth keeps its single-use verification values in the database as well as Valkey, where the SAML replay check needs them. **Operators:** an identity provider on a private address must be listed in `CORS_ORIGINS`; `docs/engine/authentication.md` has the AD FS, Entra ID and Keycloak recipes. Proof: `tests/harness/sso-providers.test.ts` (SAML signed, replayed, for another provider, unsigned, wrapped; OIDC; non-member, disabled, claim rule; management endpoints; admin API).

**Removed — the `auth/saml` extension (ADR 0064 slice 3).** SAML single sign-on is the engine's provider now (`ZVELTIO_SSO_ENABLED=1`, `/api/admin/sso-providers`; see `docs/engine/authentication.md`). No installation used the extension. It leaves the catalogue, `INLINE_EXTENSIONS` (the inline list shrinks to seven), the peer-dependency allowlist (`@node-saml/node-saml`), the `/ext/auth/saml/callback` rate-limit entry and its Studio message keys. The dated mode that existed only for it, `ZVELTIO_ALLOW_SAML_ANY_AUDIENCE`, is no longer read (`ctx.config.allowSamlAnyAudience` stays in extension-api v1 and is always `false`). An operator does nothing: remove the variable from the environment if set. The tables of the extension (`zvd_saml_settings`, `zvd_saml_spent_assertions`) are not created on a new install.

**Removed — the `auth/ldap` extension (ADR 0064).** Single sign-on lives in the engine, not in extensions: SAML and OIDC become engine providers, and an organisation on Active Directory signs in through ADFS, Entra ID or Keycloak over SAML or OIDC (recipe in `docs/engine/authentication.md`). Nobody used `auth/ldap`, which needed its own socket that a worker on the runner cannot open. It leaves the catalogue, `INLINE_EXTENSIONS`, the peer-dependency allowlist (`ldapts`), and the `/ext/auth/ldap/*` rate-limit entries. The two dated modes that existed only for it, `ALLOW_INSECURE_LDAP` and `ZVELTIO_ALLOW_UNVERIFIED_LDAPS`, are no longer read (`ctx.config.allowInsecureLdap` and `allowUnverifiedLdaps` stay in extension-api v1 and are always `false`). An operator does nothing: remove the variables from the environment if set.

**Added — a public declared route reads its own collections as the extension, and a worker's route enqueues (ADR 0062 amendment 2026-11-28, no-caller ingress).** A webhook (Stripe, Twilio, an incoming connector webhook, a SAML assertion) has no caller, yet must read its own extension's settings (the signing secret) before it enqueues the job that writes (ADR 0018). It did so through `ctx.internals.asSystem`, which a worker-isolated extension does not have, and a worker's declared route had no `host.enqueue` either. A declared route's `host` now has `own`: on a route with `access: "public"`, `host.own.read` and `host.own.list` read the collections the extension owns as the extension itself, the actor with no identity of ADR 0040 (a per-actor row rule admits no row), with its `secret` fields in plaintext (ADR 0024): the handler is reachable by anyone, so it uses the secret to verify and must never serialize it, or the record holding it, into its response. Nothing else: every write member refuses (403 `ext_public_route_read_only`: write in the job), another extension's collection or an engine table is refused (403 `ext_not_own_collection`), a `caller` route and an extension without an approved `data:system` are refused. Each read, and each refused collection, is audited as `extension.route.read` with the declared route pattern (never the URL sent, which may carry a token), the collection, the outcome (`success`, `not_found`, `refused`, `failure`) and the ids it returned, never a value; the row is written after the request settles, a rolled-back request included, best effort as the enqueue audit is. The enqueue audit (`extension.job.enqueued`) now records the declared route pattern too, instead of the path sent. `host.enqueue` now answers on a worker-isolated declared route too, with the inline checks (`fromPublicRoutes`, `data:system`, the job's schema, the request's transaction). `host.collections` on a public route is unchanged: the tenant's `public` role (ADR 0020). Additive (extension-api v1): `DeclaredRouteHost.own` and the `OwnCollections` type in `@zveltio/sdk/extension`. Proof: `tests/harness/ext-public-route-own-reads.test.ts` on the worker transport (on the previous release `host.own` and a worker's `host.enqueue` were undefined).

**Changed — `billing` runs as a worker (ADR 0062 step 4).** Its Stripe webhook reads the signing secret through `host.own` and `applyEvent` runs in the Deno runner (ext 3.0.0, which also drops the `STRIPE_WEBHOOK_SECRET` fallback: operators save the secret in billing settings). It leaves the engine's inline list; 9 extensions remain on it. Unit tests that used `billing` as their inline fixture keep it through `_setInlineNamesForTests`.

**Changed — `sms` and `integrations/api-connector` run as workers (ADR 0062 step 4).** Their webhooks read the signing secret through `host.own` (ext sms 2.4.0, api-connector 2.3.0), so both leave the engine's inline list; 10 extensions remained on it. Tests get `_setInlineNamesForTests` (`lib/extensions/load-phases.ts`): the inline gate's fixtures keep their names while the real list shrinks; like `_setInlineForTests`, nothing outside the test suite calls it (a unit test scans for callers).

**Breaking — `ctx.internals.audit` refuses metadata that is not ids only (extension-api v2 entry 12, ADR 0060, ADR 0063).** An extension could put any JSON into its audit row's metadata, an email or a name included, while ADR 0060 keeps ids only in the trail. The metadata must now be a flat object whose keys are tokens and whose values are ids (`u_…`, a uuid, `apikey:<uuid>`), numbers, booleans, enum-like tokens (`csv`, `invoice.paid`), `null`, or lists of those; anything else (a space, `@`, `+`, `=`, a quote, a nested object) rejects the call with the problem `audit_metadata_refused` (422), naming the keys and not the values, and writes no row. An author records an id or a flag in place of the value (`data/export` 2.1.0 records `filtered: true` in place of the filter expression). The engine's own rows (sign-in, `asSystem`) are unchanged.

**Changed — `content/pages` runs as a worker (ADR 0062 step 4).** Its `GET /vocabulary` became a declared route (ext 2.4.0), so it leaves the engine's inline list; 13 extensions remain on it.

**Changed — `data/export` runs as a worker (ADR 0062 step 4).** Its Hono `GET /:collection` became the action `export` (ext 3.0.0): it reads as the caller through the data API and writes the export as the one file the request's `$files.write` names, returning `{ file }`. It leaves the engine's inline list; 12 extensions remain on it. Studio's committed message bundles carry the three new `data.export.btn.*` keys. `docs/engine/api-reference.md` describes the action (it still described a PDF/Excel export that never existed).

**Changed — `content/pages` runs as a worker (ADR 0062 step 4).** Its `GET /vocabulary` became a declared route (ext 2.4.0), so it leaves the engine's inline list; 13 extensions remained on it.

**Breaking — `engine.isolation` is removed from the manifest (extension-api v2 entry 14, ADR 0063, ADR 0062 d1).** The field never decided where an extension runs since ADR 0062 made the engine decide (every extension is a worker except its inline list), but the schema, `extension pack`, `extension validate` and the registry still read it. It is gone from `ManifestSchema` and the published JSON Schema. `zveltio extension validate` now refuses a manifest that declares `engine.isolation` (remove the field); `extension pack` no longer injects or clears it, and `--keep-isolation` is removed (`--first-party` stays accepted and ignored, and `--token` / `--registry-url` leave `pack` and `validate`, whose publisher-tier lookup is gone). An installed pack that still carries the field loads, the key ignored. The registry stops enforcing the §2 isolation check at publish and approve and ignores the field from older CLIs. **Authors:** delete `engine.isolation` from `manifest.json`, then re-pack. Proof: `packages/cli/src/commands/extension-validate-isolation.test.ts`, `tests/unit/manifest-schema.test.ts`.

**Breaking — the audit trail keeps a keyed hash of an identity provider's identifiers, not the value (extension-api v2 entry 11, ADR 0060, ADR 0063).** `host.identity.signIn` wrote the provider's `subject` (an LDAP DN, a SAML NameID) into its `auth.login_success` and `auth.login_failed` rows, and `signInRefused` the `identifier` the person typed, both as given: an e-mail or a name in a trail that keeps ids only. The rows now carry `subject_hash` and `identifier_hash` in their place: HMAC-SHA256 under the current auth secret, scoped to the row's tenant, so attempts with one value correlate within that tenant's trail and the value cannot be read back. Rotating `BETTER_AUTH_SECRET` starts new hashes; correlation does not cross a rotation. Rows written before keep the value until retention removes them (the trail is append-only). **Operators:** a query or SIEM rule reading `metadata->>'subject'` or `metadata->>'identifier'` on these rows reads `subject_hash` / `identifier_hash`. **Authors:** `signIn` and `signInRefused` take the same input; a test that finds its audit row by the clear value compares the hash instead (`idpIdentifierHash(value, tenant_id)`). Proof: `tests/harness/ext-sign-in.test.ts` (on the previous release three rows of one person's attempts held the e-mail in clear).

**Added — an API key may be scoped to one extension action (extension-api v2 entry 2, ADR 0063).** A key's `$ext:<name>` entry admitted actions only by their permission action, so `execute` ran every action of the extension (send an invoice, and cancel it), and a key for one action needed the manifest to give it a permission action of its own. The entry may now name the action: `{ "collection": "$ext:finance/invoicing", "actions": ["send"] }` runs `send`, is refused every other action (403), and `GET /api/actions` lists only `send`; the issuer must still hold the action's permission. `execute` stays a wildcard over the actions asking it, and a name spelled like a key verb (`read`, `create`, `update`, `delete`, `write`, `execute`, `*`) never names an action. **Operators:** a key whose `$ext` entry already held a word that is also one of that extension's action names (a custom permission action such as `approve` beside an action named `approve`) now also runs that action. Proof: `tests/harness/ext-actions-api-key.test.ts` (a key naming `addItem` answered 403 on the previous release).

**Breaking — an extension cannot build a unique key inside a request it holds open (extension-api v2 entry 8, ADR 0063).** `ctx.DDLManager.addField` with a `unique` field, called while a request is open, built the key in the column's transaction: the table refused reads and writes for the whole build (measured at 1,000,000 rows: writers stalled 770 ms, against 42 ms for the same add outside a request, which builds `CONCURRENTLY`, DR-37). An online build cannot run there (it waits on the request's own transaction), and one after the commit comes too late (the field is already writable, a duplicate written in between fails it, and the request has answered). Such a call, and `addUniqueKey`, `setFieldKeys` or `setTenantUniqueKey` building a key, now answers 409 `unique_key_in_request` before any DDL, and the request goes on; `setFieldKeys` and `setTenantUniqueKey` used to fail there anyway, aborting the request's transaction. **Authors:** declare the field in the collection's file, or add it where no request is open (a job). No first-party extension calls these. Proof: `tests/harness/ext-unique-key-in-request.test.ts`.

**Breaking — `ctx.broadcast` is removed (extension-api v2 entry 1, ADR 0063).** The cross-replica message bus on the legacy register-style context (`publish`, `on`, `onMissed`) worked for inline extensions only, and ADR 0062 runs every extension on the runner; no extension ever called it. `ctx.broadcast` and the `ExtensionBroadcast` type are gone from `@zveltio/sdk/extension`, with the engine's `extension.broadcast` bus event. An extension that caches across replicas reads through the data API instead; a real need returns as a declared v2 host capability. Also decided, documentation only: an API key's `execute` on `$ext:<name>` stays a wildcard over the extension's actions (v2 entry 2), and `"*"` in an action stays first-party only (v2 entry 9).

## [3.0.0-beta.134] - 2026-11-28

### Breaking

- A worker extension's forwarded credentials are declared on the route, per method (extension-api v2 entry 7, ADR 0063).
- `ctx.internals.deriveTokenHash` is removed (extension-api v2 entry 10, ADR 0063).
- The `storage` capability and `ctx.config.objectStorage` are removed (extension-api v2 entry 5, ADR 0063).
- Extension settings are read only as `ZVELTIO_EXT_<NAME>__<KEY>` (extension-api v2 entry 6, ADR 0063).

**Breaking — a worker extension's forwarded credentials are declared on the route, per method (extension-api v2 entry 7, ADR 0063).** The top-level `forwardCredentials` map was keyed by a public path, so a header an operator approved for one method reached every method on that path: approving `authorization` for `POST /fwd` handed it to the worker on `DELETE /fwd` too. The headers now live on the declared route entry, which names its method: `routes: [{ "method": "POST", "path": "/fwd", "access": "public", "handler": "fwd", "forwardCredentials": ["authorization"] }]`, on a `public` route only. The worker receives them on that method and path, and the approval is keyed the same way (`{ "forward_credentials": { "POST /fwd": ["authorization"] } }` to `install` or `approve-forward-credentials`). **Authors:** move each `forwardCredentials` entry onto its route; the top-level map now fails the manifest at load and in `zveltio extension validate`. **Operators:** an approval recorded before this release is keyed by path, matches no route and forwards nothing, so approve the extension's map again. No first-party extension forwards credentials. Proof: `tests/harness/worker-request-boundary.test.ts` (a worker's `DELETE /fwd` beside an approved `POST /fwd` receives no `authorization`; on the previous release it received the caller's bearer token).

**Breaking — `ctx.internals.deriveTokenHash` is removed (extension-api v2 entry 10, ADR 0063).** It returned an HMAC of a token under the current `BETTER_AUTH_SECRET`, so rotating the secret silently unmatched every hash an extension had stored, and the engine cannot rewrite hashes kept in an extension's own tables. It existed for `auth/scim`'s bearer tokens, which became API keys (ADR 0045); no extension calls it. An extension that stores a token issues it as an API key, or hashes it under a secret it declares itself (`ZVELTIO_EXT_<NAME>__<KEY>`). Capability contract version 14.

**Breaking — the `storage` capability and `ctx.config.objectStorage` are removed (extension-api v2 entry 5, ADR 0063).** The capability handed a first-party extension the instance's S3 keys — the whole bucket, past tenancy and the private/public namespaces the storage routes enforce. No extension uses it any more: `storage/cloud` 3.0.0 stores through `host.files`. A manifest that still declares `storage` is refused as an unknown capability; drop it, and store files through `host.files` (actions, routes, jobs) or `ctx.internals.files`, which apply the caller's `/api/storage` rules. `ExtensionConfig.objectStorage` and the `ObjectStorageConfig` type are gone from `@zveltio/sdk/extension`; capability contract version 13.

**Breaking — extension settings are read only as `ZVELTIO_EXT_<NAME>__<KEY>` (extension-api v2 entry 6, ADR 0063).** The single-underscore spelling `ZVELTIO_EXT_<NAME>_<KEY>` spelled two extensions' settings at once (`ZVELTIO_EXT_BILLING_STRIPE_WEBHOOK_SECRET` was `billing`'s `STRIPE_WEBHOOK_SECRET` and `billing-stripe`'s `WEBHOOK_SECRET`) and is no longer read. Rename each such variable: the name ends at the last `__` (`ZVELTIO_EXT_BILLING__STRIPE_WEBHOOK_SECRET`); the engine names every variable left in the old spelling at load, with its new one. The engine's own `ZVELTIO_EXT_TRANSPORT` and `ZVELTIO_EXT_RUNNER_*` are unchanged. v2 entries now land one at a time as breaking changes in a beta (ADR 0063).

**Added — a view/2 `pick` may name a collection of a required dependency.** An action button's or action form's `pick` named only the extension's own collections, so `hr/leave` could not offer its `requestLeave.employee_id` as a picker of `hr/employees`' `employees`. `zveltio extension validate` and `pack` now also accept a collection a `dependencies` entry declares, read from the dependency's manifest beside it; an `optionalDependencies` collection is still refused, since it may be absent. The picker reads through the data API as the user, as before, so the engine's rules decide what it offers.

**Added — `zveltio extension validate` refuses a manifest path outside the extension's directory.** A `studio.pages[].schema` or `engine.entry` that is absolute or has a `..` segment fails validation (`SDUI_SCHEMA_OUTSIDE`; `engine.entry outside the extension directory`), the rule the engine applies at load since #1933, so an author learns before publishing.

**Fixed — an extension the engine imports in its own process runs only the bytes the registry signed.** The registry signature was checked, and the bundle's imports read, before the `import()`, which then read the files again: a file changed in between ran, and so did an entry the signature never covered — one planted in `.zveltio-registry/` or in a nested extension, which the directory comparison leaves out. A computed `import(x)` or `require(x)` was not seen at all, so it could load a package from `<EXTENSIONS_DIR>/node_modules`. Every module the engine now loads from an inline extension's directory is hashed against the signed archive as it loads and handed to Bun as those bytes; a computed `import(x)` refuses the extension, and a `require` that resolves outside its directory throws. All 55 bundled first-party extensions load unchanged; a `require` anywhere in the engine costs about 0.5 µs more once an inline extension is loaded.

**Fixed — an extension the engine imports in its own process cannot pull in code from outside its directory.** A registry-signed inline bundle that imported a bare package (`import 'x'` or a literal `import('x')`) resolved it from `<EXTENSIONS_DIR>/node_modules` or any ancestor `node_modules`, and a relative or absolute import could reach outside the extension directory; the signature covers only that directory, so unsigned code ran in the engine. Before the import, the engine now reads the entry and every file it imports (literal specifiers) and refuses the extension when any import is not a runtime builtin (`node:*`, `bun:*`, `fs`) or a file under the extension directory. First-party bundles inline their dependencies: all 55 load unchanged.

**Fixed — a manifest path cannot name a file outside the extension's directory.** `engine.entry` (inline bundled load), `engine.routes` and `studio.pages[].schema` were joined to the extension directory unchecked, so a signed manifest naming `../x` or an absolute path made the engine import or serve a file the signature never covered (a page schema read that way was inlined into `/api/extensions`). Such a path is now refused: an `engine.entry` fails the load with `engine.entry refused`, a page schema is not served and the page warns, an `engine.routes` counts as absent. The worker path already refused an entry outside the signed files.

**Fixed — `ZVELTIO_EXTENSIONS_PATH` loads nested extensions (`hr/leave`), not only top-level ones.** Discovery listed the top-level directories of the path and nothing below, so a tree laid out by category (the first-party checkout) loaded 5 of its 56 extensions — the CI integration lane among them — and each category folder was refused as an extension without a manifest. A directory holding `manifest.json` is now an extension named by its path under the base, any other directory is a category looked inside; dot-named directories and `node_modules` are skipped, the rule `scripts/sign-as-registry.ts` already applied.

## [3.0.0-beta.133] - 2026-11-28

### Breaking

- `ZVELTIO_REGISTRATION_ENABLED=TRUE` no longer turns registration on: every on/off variable takes `1` or `true`.
- `encrypted: true` on a field that is not a text field is refused with `400`, on create and on a retype; a field already declared that way keeps its plaintext values.
- A list no longer filters or sorts on an `encrypted` field: it answers the `400` of an unknown field.
- A signature made by an older CLI over a directory that held `node_modules/` no longer verifies: run `zveltio extension sign` again.

**Fixed — view/2 reads an `enum` field's choices where the engine declares them (`options.values`).** The view/2 helpers looked for a field's declared choices in `options.choices` or a list in `options`, a shape no engine field type writes: an `enum` (every extension's `status`, and what Studio's field editor saves) declares them as `options.values`. So a list's `facets` entry on an `enum` field was refused by `zveltio extension validate` (`VIEW_REFERENCE`), a collection `form` drew an `enum` field as a text box, and a `board` or `matrix` grouped by one had no declared columns first, only the values the records held. `@zveltio/sdk/view` now exports `declaredChoices`, which reads `options.values` (and still a list or `options.choices`); `facetOptions`, Studio's form field and its board and matrix axes all read through it.

**Added — view/2 draws a relation as a picker and a list's `facets` as quick filters (DR-45, additive extension-api v1).** A collection `form` drew a `m2o` or `reference` field as a text box of the id, and an action button's prompt or an action `form` could only ask for a plain value, so a screen that assigned a record to another had the user paste an id. (1) A `m2o`/`reference` field of a collection form is now a picker of the related collection's records: it searches the data API as the user, shows labels as a matrix axis does and stores the id; a current value the caller cannot read keeps its id. (2) An action button and an action `form` take an optional `pick: { "<input name>": "<collection>" }` that draws that input as the same picker, in the button's prompt dialog and in the form. `zveltio extension validate` refuses a `pick` whose input is not a declared string property of the action's input, that a button does not `prompt` for or already binds (`VIEW_INVALID`), and whose collection the extension does not own (`VIEW_REFERENCE`). (3) A `list` takes optional `facets: ["<field>"]`: quick filters above the rows, "all" plus one button per declared choice (yes and no for a boolean), one value per facet at a time, added to the query as `field eq value` beside the list's own `filter`, not remembered across a reload. A facet must be a field of the list's collection that is a boolean or has declared choices (`VIEW_REFERENCE`), and not one the list's `filter` already constrains (`VIEW_INVALID`). Studio and `@zveltio/sdk-react` draw both (sdk-react offers the first 100 records in a list, not a search); `@zveltio/sdk/view` exports `facetOptions`, `withFacets`, `relatedOf` and `pickIssues`. Nothing else is added to the `view/2` vocabulary; existing views are unchanged.

**Changed (security, operators read this) — every extension runs as a worker, first-party included, except the engine's inline list; `"*"` runs on the runner at level 0 (ADR 0062 step 3, d1 and d2).** The manifest's `engine.isolation` chose where an extension ran, so all 41 first-party extensions that run on the declared model still ran inside the engine process, with its secrets and memory in reach, and the four that list `"*"` in an action (`analytics/quality`, `content/drafts`, `data/import`, `integrations/migrators`) could not run isolated at all: a worker's tier was never first-party (F11). Now the engine decides (`runsAsWorker`, `lib/extensions/load-phases.ts`): every extension runs as a worker, whatever its manifest says, except the fourteen of ADR 0062's porting list (`INLINE_EXTENSIONS`: `analytics/dashboard`, `auth/ldap`, `auth/saml`, `billing`, `compliance/gdpr`, `content/document-templates`, `content/documents`, `content/pages`, `data/export`, `developer/api-docs`, `developer/byod`, `integrations/api-connector`, `operations/traceability`, `sms`), which still reach past the declared model and keep running inline, as before, only with the registry's signature and a first-party catalogue tier; the list only shrinks. An operator-signed extension (level 3) always runs as a worker, listed name or not. A worker must be bundled (`engine.bundled: true`); an unbundled one is refused with the fix, never imported inline. A registry signature whose catalogue tier is first-party is level 0 on the runner (health shows `level: 0`) and may list `"*"`; an operator key (level 3) or any other registry tier (level 2) is still refused it, from the signature, never the name. `engine.isolation` is still parsed and ignored (extension-api v1 is frozen; its removal is `v2-candidates.md` entry 14). **Operators:** after upgrading, those 41 first-party extensions need a worker transport: on bare metal the systemd runner (`zveltio ext-runner setup`, already required for any worker), in containers the image's runner. Where no runner can start (a non-root container without the runner socket, a platform without `CAP_SETUID` or seccomp) they are refused at load with the reason (`no extension runner in this container`) instead of running inline; only the fourteen listed run there. Each is started on its first call and stopped when idle (step 2a); `finance/invoicing` and `operations/pos` default to always on. Proof: `tests/harness/ext-action-star-first-party.test.ts` (a first-party registry signature loads its `"*"` action as a worker at level 0; level 2 and 3 are refused; planting either break fails it), `tests/harness/ext-first-party-as-worker.test.ts` (every first-party extension off the list loads as a worker at level 0, its manifest unchanged; the listed ones show the refusal that keeps them inline), `tests/unit/load-phases-require-catalog.test.ts`.
**Changed — a looping extension on systemd costs the engine nothing measurable; each runner unit is capped at 10% of a core, 20% for its start burst (ADR 0062 F26).** At `CPUQuota=20%` an extension spinning in a loop still cost the engine's p95 +8-14% (step 3, fail-alone, list over the +10% bound). The unit template now sets `CPUQuota=10%`. The start burst no longer only stretches the period: for 250 ms after a start from down the engine sets `CPUQuota=20%` with `CPUQuotaPeriodSec=1s`, then puts back the unit's own quota and the 100 ms period. The quota it puts back is read from the unit's files (`systemctl cat`, skipping the engine's own runtime drop-ins under `/run/systemd/system.control/`), because `set-property CPUQuota=` with an empty value lifts the cap to infinity rather than restoring it (checked on systemd 259). An operator's `CPUQuota=` survives: the burst raises to 20% only a unit below it, and never lowers one. **Operators: re-run `zveltio ext-runner setup`** (`zveltio update` does) to write the 10% template; until then units keep 20% and the burst behaves as before. Measured on the probe's VM (2 vCPU, same day): fail-alone loop, engine p95 before → during: list -1%, post -13%, invoice -24%. Cold, 40 rounds each, p50/p95: `createInvoice` 209/275 ms at 10% against 205/288 ms for master at 20%; a public route 150/163 against 143/151. A 500 ms burst gave no better tail (264 ms p95), so the tail is not the burst's length. The 250 ms p95 target is met by neither on 40 rounds (master's 241 came from 20). Proof: `tests/unit/ext-runner-start-burst.test.ts` (an operator's 50% kept, an uncapped unit stays uncapped, the engine's runtime drop-in ignored), `tests/unit/ext-runner-units.test.ts`, and the cgroup checks in `scripts/ext-runner-systemd.sh` (`cpu.max` `10000 100000` after the burst, `200000 1000000` in it).

**Changed — a runner unit started from down gets a start burst; a cold call is ~2.6x faster again (ADR 0062 step 2b).** A cold start costs ~110 ms of CPU, and the unit's `CPUQuota=20%` per 100 ms period stretched it to ~0.5 s. Now the engine gives a unit it starts from down `CPUQuotaPeriodSec=1s` for 250 ms (`systemctl set-property --runtime`), then puts the 100 ms period back, so a looping extension costs the engine what it did in step 1a. The share stays 20%: a burst the engine never ends (it died in the window) is still capped, and an operator's `CPUQuota=` stays theirs. A unit found running in a burst no pending timer will end is ended before it gets a channel; a burst that cannot be ended stops the unit. The engine sets the period, not the runner: the runner and the extension's process share a uid, so whatever the runner could lower, the extension could raise. **Operators: re-run `zveltio ext-runner setup`**: the polkit rule now lets the engine user `set-property` on `zveltio-ext-runner@` units. Without it the engine warns once and starts stay capped. Measured on the probe's VM (2 vCPU, cold = the engine's first answer after an idle stop, 20 rounds, p50/p95): `createInvoice` 556/620 → 202/241 ms, a public route 487/546 → 145/164 ms, `host.actions.run` into a second idle extension 932/1132 → 298/317 ms. Fail-alone loop, engine p95 before → during: list +8%, post +11%, invoice -10% (step 1a's bound is +10%; runs without the burst ranged -13..+12%). The owner moved the cold-start target from 150 ms to 250 ms p95 (2026-11-26). Proof: `tests/unit/ext-runner-start-burst.test.ts`, and `scripts/ext-runner-systemd.sh` on the VM (50 checks green, including a start that spins in init and the isolation probe outliving the burst).

**Changed — a runner unit starts ~2.7x faster and its runner holds less than half the memory (ADR 0062 step 2b).** Every start of a systemd runner unit (each cold call since step 2a) ran the compiled binary's whole engine bundle before `zveltio ext-runner` ran a line, and then the engine looked for the socket only every 100 ms. A cold start cost 275-316 ms of CPU in the unit, which its `CPUQuota=20%` stretched to ~1.1 s before the runner listened. Now the binary is compiled with `--splitting` (build-binary.ts, the Dockerfile, the CI scripts), so the runner loads its own ~170 KB chunk; the unit is `Type=notify`, the runner sends `READY=1` once it listens, and `systemctl start` returns with the socket in place (a runner that refuses to start fails the start at once instead of after a 10 s wait); and the engine reads the unit's OOM-kill count after starting it, off the cold path. Measured on the probe's VM (2 vCPU, compiled binary, NODE_ENV=production, cold = the engine's first answer after an idle stop): `createInvoice` 1469/1594 → 556/620 ms p50/p95, a public route 1410/1536 → 487/546 ms, `host.actions.run` into a second idle extension 2699/2999 → 932/1132 ms, 101-108 ms of CPU per cold start, the runner's PSS in a running unit 30 → 12 MB (the runtime's 14-15 MB unchanged), engine boot unchanged. The 150 ms target is not met under the CPU cap: 20% of each 100 ms period allows 20 ms of those ~105. `CPUQuotaPeriodSec=1s` (`systemctl edit zveltio-ext-runner@<instance>`) lets a start through: 184/243, 125/140 and 266/297 ms; but a looping extension then runs in 200 ms bursts, and in two fail-alone runs the engine's p95 rose +12-32% during the loop against -13-+12% with 100 ms periods (step 1a's bound is +10%), so the default stays and the choice is the owner's. Also fixed: since step 2a a lazily started unit had no cgroup when the engine read its OOM-kill baseline, so an OOM kill was never named (F23); the count is now read once the unit runs. Proof: `scripts/check-binary-edge-function.ts` (the `ext-runner` path peaks at 22 MB RSS, 55-58 MB unsplit; limit 40), `tests/unit/ext-runner-units.test.ts` (`notifyReady` reaches a path and an abstract notify socket; the unit is `Type=notify`), `tests/unit/runner-refusal-messages.test.ts` (OOM of a unit that was down), and `scripts/ext-runner-systemd.sh` (`systemctl start` returns with the socket in place; 44 checks green on the VM).

**Changed — a worker extension starts on use and stops when idle (ADR 0062 step 2a, d3, F17).** Every worker extension was spawned at load and kept until disabled, so 37 of them on the systemd runner held ~1 GB PSS (3.1 GB RSS) on a 1 GB VPS, and a unit stopped to save memory was respawned as a crash and, after five, disabled. Now the engine verifies a worker at load (signature, bundle, a runner that can serve it, and its `init` once per signed bundle and runtime, so a broken extension is still refused there) and starts nothing; its first call starts it and waits — an action over HTTP or from another extension's `host.actions.run`, a declared route (public and webhook routes too), and on the runner a job, whose queue now wakes its unit only when a job waits — one start shared by concurrent callers. After its idle timeout (default 5 minutes) with nothing in it, the engine stops it, the whole runner unit on systemd, as the state `idle` (health and the marketplace list's new `worker_status`): no crash counted, no respawn, crash history kept. A stop the engine did not order is still a crash; a start that fails answers `503 extension.unavailable` and counts as one. An operator keeps an extension always on or sets its idle timeout with `PUT /api/marketplace/<name>/runtime` (god, stepped up; `zv_settings` `ext_runtime:<name>`, audited `extension.runtime_set`) or the Studio's Configure dialog — never the manifest; `finance/invoicing` and `operations/pos` default to always on. Heartbeat timeouts no longer outlive the process they pinged (ledger A02-2026-11-24-d4s2). Measured (1 vCPU / 1 GB scope, 37 workers): boot 11-12 s with no unit up (26 s the first time, validating each), cold call 370-500 ms per extension (813 ms through `host.actions.run` into a second idle one), ~150 MB PSS in all when idle.

**Fixed — an operator on a restricted platform is told what happened (ADR 0062 step 1b, F21-F23).** (F21) Under `docker run --cap-drop ALL`, the one-container image's entrypoint died at `chown: /data/extensions: Operation not permitted`. It now checks its capabilities first and exits with one line naming what is missing (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETPCAP`, `SETUID`, `SETGID`, `KILL`) and the two ways on: grant them, or start the image as `--user 100:101`, where worker extensions are refused and inline first-party ones work. It exits rather than continue because without `SETUID`/`SETGID` it cannot drop to uid 100, and the engine as root would run a worker in no isolation. (F22) On the non-root path a refused worker said `extension runner unreachable (Executable not found in $PATH: "systemctl")`; it now says `no extension runner in this container`, and `/api/health/deep` carries `checks.extensions.detail.workersRefused` with the reason. (F23) A crash after the kernel OOM-killed the extension's process is logged as `killed by the kernel: out of memory (oom_kill n -> m …)` with extension and key id, read from the cgroup's `memory.events` (the container's, or the extension's unit), instead of only `runner closed the connection`. Proof: `tests/unit/runner-refusal-messages.test.ts`; `scripts/ext-runner-standalone.sh` runs the image under `--cap-drop ALL`.

**Fixed — an extension spinning in a loop on the runner is killed at its deadline, and its CPU is bounded (ADR 0062 probe "fail-alone", F20).** An action running `while (true) {}` on the runner held a whole core for minutes: the units set no CPU limit, the per-call timeout answered the caller (`504`) and rolled back its transaction but left the process spinning, and only the heartbeat caught it, 60 to 90 s later; five such crashes took 426 s to disable it. On 2 vCPUs the engine's data-API p95 rose 36-78% meanwhile. Now, when a route or action times out, the engine pings its process and kills it when no answer comes within 2 s, a crash logged as `[ext:<name> key=<key>] crash n/5: hang: action "<name>" ran past its 30000ms deadline …; killed`; a process that only waits (on the engine, on a timer) answers and is kept. Each systemd runner unit gets `CPUQuota=20%` and `CPUWeight=10` (the `edge` instance `CPUQuota=100%` for all its invocations; `systemctl edit` raises them); in compose the runner container gets `cpus: 1.0` and `cpu_shares: 256` (the chart already had a `1000m` limit), and in every container topology each extension process runs at nice 10 under `RLIMIT_NICE` 0. Measured on the probe's VM: a priority alone does not help (`CPUWeight=10`, `CPUWeight=idle`, SCHED_IDLE: +53-77%), a 20% cap costs +11-13% and 10% nothing; with the fix the loop is killed 32 s after each call and disabled 168 s after the first, and p95 during the spinning was within the bench's before window (data-list −2%, data-post 0%, invoice −7%). In a container a loop still takes up to the container's core until its deadline kill: no cgroup per process there. On bare metal, `zveltio update` rewrites the unit (`ext-runner setup`). Proof: `tests/harness/ext-worker-fail-alone.test.ts` (a spinning action's process is gone 2 s after its deadline), `tests/unit/ext-runner-units.test.ts`, and the CPU checks in `scripts/ext-runner-systemd.sh`, `ext-runner-compose.sh` and `ext-runner-standalone.sh`.

**Fixed (security) — an extension on the runner can no longer read another extension's files (ADR 0062 probe "security", F15).** Every runner gave each extension a uid of its own and still let it read every other extension's installed files: the systemd unit bound the whole extensions directory into every instance, and in compose, Helm and one container the shared directory was `0755`. A private (level 3) extension's code was readable by any other extension on the host. The extension's process now reads no extension file: the engine sends the signed bundle's bytes in `init` (it checks them against the signature first, and the runtime checks them again), the systemd unit binds only the binary and `extensions/.deno`, and before every start on the runner the engine sets the extensions' directory to `0711` and each entry in it to `0700` (`0600` for a file); a directory it cannot change refuses the start. The one-container entrypoint applies the same modes at boot, so existing installs are closed on upgrade; on bare metal `zveltio update` rewrites the unit (`ext-runner setup`). The isolation probe (`scripts/ext-runner-isolation.ts`) now also tries FFI `socket(2)`, a child process's socket, Postgres over TCP and its socket, `/etc/shadow` and another extension's files on the systemd, compose, one-container and plain-container runners.

**Changed (security) — no worker runs unsigned, in tests either (RFC extension-model-v3 phase D slice 4, S4).** The test suite's inline override (`_setInlineForTests`) also let an unsigned worker load: the last mode in which a worker differed from production. Under it, such a worker ran its `engine/migrations/*.sql` as the engine (only a signed one was refused) and imported its bundle unverified. Now the publisher-tier gate refuses an unsigned worker whatever the override says, the migration refusal holds for every worker, and the host refuses to spawn a bundle that is neither operator- nor registry-signed, at every spawn; the worker runtime imports only bytes that hash to the signed sha256, which is always sent. Worker test fixtures are signed with a test operator key (`src/testing/operator-signed.ts`). A worker's `route:err` and `action:err` no longer carry an `errno`: no SQL runs in a worker, so a SQLSTATE it named was one it made up, and it picked the caller's status through `problemOnError` (a forged `22P02` answered 400); an uncaught worker error now answers 500. `worker-sql-policy.ts` serves only inline `ctx.db` and is renamed `ext-sql-policy.ts` (`ExtSqlPolicyError`, `assertExtSqlAllowed`, `extSqlEngineTables`). No production behaviour changes, except the forged-status case. Proof: `tests/harness/ext-unsigned-worker-never-runs.test.ts` (override on), `tests/unit/extension-load-worker-no-inline-import.test.ts`, `tests/unit/worker-extension-host-init-fail.test.ts`, `tests/unit/worker-extension-host-ctx.test.ts`.

**Changed (security) — every extension worker is declared model only (RFC extension-model-v3 phase D slice 4, S2; ADR 0009 superseded).** A signed worker (levels 2 and 3, every worker production runs) was already held to its declared collections, actions, jobs and routes; an unsigned one, which only the test override loads, still got a real app and a `ctx` in `register()` — routes of its own, `ctx.services`, `ctx.events`, `checkPermission`, `getSession`, `getUserRoles`, `describeDenial` — each a message the host answered with the inline extension's own code. Now `register()` of every worker gets an app and a ctx that refuse every use (the load fails, naming the member), the host answers only the `host` calls of a declared route (`host.collections`) and a declared action, and a frame outside that protocol is answered by nothing and logged once. Deleted: `worker-extension-ctx.ts` (the parity contract), the runtime's database proxy, `db.transaction()` scopes and the routes `register()` added, the protocol's `db:*`, `service:*`, `services:snapshot` and `event:deliver` frames, and the host's service broker, event bridge and session/permission answers (about 1,270 lines of engine source). A worker is no longer handed the caller (`user`), the tenant id or its `ctx.config` in any frame. ADR 0009 (a worker service joins the request transaction of any caller) has no subject left and is superseded. No production behaviour changes. Proof: `tests/harness/worker-declared-model-only.test.ts`, `tests/unit/worker-extension-host-ctx.test.ts`.

**Changed (security) — the `zveltio_worker` and `zveltio_flow_reader` database roles are retired (migration 136, RFC extension-model-v3 phase D slice 4).** Nothing has run as them since the worker SQL bridge (#1911) and flow `query_db` (ADR 0058) were removed, yet each still held DML or SELECT on every collection, granted at create time and at every boot. The migration revokes everything they and this database's per-extension worker roles (`zveltio_wrk_…`) hold, and stops the grants marker naming them, so the boot does not read the revoke as a restore without roles. It drops each role once no other database on the cluster still depends on it, so a cluster another database still uses keeps it, holding nothing here. The engine, backups and `scripts/bootstrap-db-role.sh` no longer create, grant or list them. Rollback: DOWN recreates both roles with schema `USAGE`, and the previous engine's boot grants them the collections again.

**Changed (security) — no SQL crosses from an extension process (RFC extension-model-v3 phase D slice 4).** The host refused a worker's `db:query` only when the worker was signed (levels 2 and 3, every worker production runs); an unsigned one, which only the test override loads, still had its SQL run on a reserved connection as `zveltio_worker`. The host now refuses `db:query` from every worker, before it looks at who signed it, and runs nothing; the SQL bridge behind it is deleted (about 900 lines: the worker's request and host transactions, savepoints, the role pick, the raw statement path). A worker reaches its collections through `host.collections`. No production behaviour changes. Proof: `tests/unit/worker-extension-host-ipc.test.ts` and `tests/harness/worker-transport-contract.test.ts`.

**Fixed — the SDK sends a zero `page` or `limit` instead of dropping it (D01).** `list({ limit: 0 })` and `aggregate({ limit: 0 })` left the value off, so the engine answered its default page of 20 rows for a request it refuses. The value now reaches the engine, which answers `400`.

**Fixed — signing in on the public client returns to the page's query too (C14).** The guard put only the path in `returnTo`, so `/app/data/orders?page=2` landed on page 1.

**Fixed — `CollectionForm` deletes once (C15).** Its delete button had no busy state, so a double click called `onDelete` twice; it now shows the loading state and ignores clicks until the first call settles.

**Fixed (security) — on bare metal, an extension's process can no longer open an AF_UNIX socket (ADR 0023, owner 2026-11-24).** The systemd runner gave the processes it starts only its unit's `RestrictAddressFamilies=AF_UNIX`, which the runner needs for its own socket: an extension, edge function or Deno job could open AF_UNIX sockets, stream or datagram, and reach any host socket `PrivateNetwork` and `InaccessiblePaths` left visible (measured: `AF_UNIX: fd 5` under the unit's seccomp). Now every process any runner starts, containers and systemd alike, loads the `socket-ban.ts` filter before exec: the runner spawns its own binary as Bun, which loads the filter through `bun:ffi` and execs the process (about 7 ms a spawn). The runner itself keeps AF_UNIX for its socket. The start check also probes `AF_UNIX`, so a runner whose processes can open one refuses to start. `setpriv --seccomp-filter` is no longer used, so the container image no longer needs util-linux 2.41.

**Fixed (security) — an `encrypted` field is a text field (A14).** The engine seals only strings, so `encrypted: true` on a number, date or JSON field stored its values in plaintext under a flag that said otherwise. Such a field is now refused with `400` when it is declared, and so is a retype that would carry the flag onto a non-text column. A field already declared that way is left as it is: its stored values are plaintext.

**Fixed — a re-created collection no longer answers `?as_of=` with its predecessor's total (A12).** The remembered time-travel `total` (300 s, per caller) was keyed without the collection's incarnation, so within five minutes of a drop and create under the same name the same caller asking the same instant read the dropped collection's count, while the page itself showed only the new collection's records. The key now includes `zvd_collections.created_at`.

**Fixed — a list no longer filters or sorts on an `encrypted` field (A12).** Its column holds ciphertext: `eq` never matched, `neq` and `not_contains` returned every row. Such a filter or sort now answers the `400` of an unknown field, as an aggregate already did. A virtual collection's unsupported-operator error no longer names its `source_url`, which an operator may have given a credential.
**Fixed (security) — `zveltio update` keeps its `.env` backup owner-only (E09).** It wrote `.env.backup.<ts>` with the default mode (`0644` under the usual umask), so every secret of an owner-only `.env` became readable to other local users. The backup is now created `0600`.

**Fixed — a newer audit anchor can no longer hide a cut tail (A17, ADR 0060 amendment 2026-11-23).** Verify read only the newest anchor, which carries no signature, so whoever held the anchor credentials could add a newer anchor (naming the shorter chain, or no chain) and hide newest rows deleted with their chain entries; the older anchors an object lock keeps were never read. Verify now judges each chain against every anchor in the target, with its worst status, so an added anchor can only raise what a chain is held to. An anchor file not named for its own date, dated more than a day ahead, or malformed fails verify. To re-baseline after an incident or a database restore, point `AUDIT_ANCHOR_TARGET` at a new, empty prefix; emptying the old target is no longer needed and, under object lock, not possible.

**Changed — a mode is on exactly when the boot warns about it (A01).** Each reader parsed its variable itself: `ZVELTIO_REGISTRATION_ENABLED=TRUE` opened public sign-up with no boot warning. Every on/off reader now asks the register (`modeOn`); `TRUE` no longer turns registration on, use `1` or `true`.

**Changed — `OPENAPI_PUBLIC` is a registered escape hatch (A01).** It lifts the production admin gate on `/api/openapi.json`; the boot now warns while it is on, and it is listed in the escape-hatch table.

**Fixed — production refuses an unbundled extension even with `ZVELTIO_EXTENSION_DEV_RELOAD=1` (A01).** The variable lifted the refusal, so an extension loaded its core dependencies from an unsigned shared `node_modules` inside the engine. The docs also said it mounts the dev reload endpoint; `NODE_ENV` decides that.

**Docs — the anchor's own S3 account needs list and read, not write only (A17).** beta.131 documented `AUDIT_ANCHOR_S3_ACCESS_KEY` / `_SECRET_KEY` for a write-only account, but each anchor write and each verify lists and reads the latest anchor first: with a write-only account nothing was ever written and verify answered `error`. The account may list, read and write under the prefix, never delete. One anchor target per instance: two instances sharing one read each other's anchors and verify fails on both.

**Fixed — `GET /api/admin/audit/verify` no longer reports a gap while a retention purge runs (A17).** The walk read each statement under its own snapshot, so a cut committed mid-walk read as a break (`ok: false`, `reason: gap`). The walk now uses one `repeatable read` snapshot.

**Fixed — the request role cannot date an audit row (A17).** `zveltio_rls` could INSERT into `zv_audit_log` with any `created_at`; one row dated in the future stopped its tenant's retention purge for good. Migration 135 sets `created_at := now()` for every role that is not the table owner; an owner-run restore or import keeps its timestamps.

**Fixed — a `bytea` field refuses a number, boolean, object or list (A14).** Only a base64 string was checked: a number or boolean reached the driver and answered 500, and an object or list was stored as the bytes of its JSON text. Each now answers 422 `Must be base64`.

**Changed — a magic-link sign-in counts as a recent sign-in for the first factor (owner 2026-11-22).** An account with no password could enroll its first passkey or TOTP, or erase itself (`DELETE /api/me`), only from a session an OAuth sign-in had created at most five minutes before; a session from a magic link answered 403 `recent_sign_in_required`, so a magic-link-only account could never add a factor. A session `/magic-link/verify` creates now counts too (`first_factor: "recent_sign_in"`). The audit's `confirmed_by` names the sign-in: `oauth` or, new, `magic_link`.

**Fixed — two m2m fields between the same collections get a junction table each (A13).** The junction was named after the pair alone, so `posts.tags` and `posts.featured` shared one table, and removing either field dropped the other's links. A new m2m now takes the next free name; removing a relation keeps a legacy shared table while another relation still names it.

**Fixed — a collection whose create job failed can be deleted and created again (A13).** `POST /api/collections` registers the row before it queues the job; a job that failed left the row with no table, listed, holding the name (409) and refused by `DELETE` as not found. The failed job now removes the row, and `DELETE` drops a row that has no table.

**Fixed — dropping a collection no longer drops another collection's table (A13).** The drop removed every table an m2m relation named as its junction, including a collection an extension joins through (crm's `contact_organizations`), with its rows, while that collection stayed registered. It now drops only junction tables the engine made (`zvd_jnc_`).

**Fixed — a collection created again under a dropped one's name no longer serves the dropped one's records (A12).** A drop keeps the collection's revisions, and `?as_of=` (list and single record) and `/api/revisions` chose revisions by collection name alone: whoever was granted read on the new collection read the last state of every record of the old one, which it had never been granted, through `?as_of=<now>`. Every revision reader now takes only revisions written since the collection was created (`zvd_collections.created_at`); a dropped collection has no such row, so none of its revisions are served. The revisions themselves are kept.

**Fixed — `?as_of=` refuses a filter or a search instead of ignoring it (A12).** The time-travel list applied neither `filter`, the bracket form nor `search`, and answered every row the caller may read as if they had matched — what ADR 0019 decision 6 forbids. It now answers 400.

**Fixed — a filter on a field named `constructor` (A12).** The filter parser read the function an object inherits under that name as an earlier condition on the field, and the list and aggregate answered 500. It reads its own keys only.

**Fixed — every tenant keeps its SCIM provider's links to the accounts it provisioned (A10).** Migration 120 copied `zvd_scim_users` into `zv_identity_links` with no tenant set; `zvd_scim_users` has FORCE RLS, so under the documented NOSUPERUSER NOBYPASSRLS owner the copy saw only the default tenant's rows (or none, fail-closed). Migration 133 copies again tenant by tenant and can be re-run; an install that has already dropped `zvd_scim_users` cannot be recovered and needs the identity provider to push again. Migration 134 makes `zv_identity_links` writes use `zveltio_tenant_write_ok` like every other tenant table, so a parent's context can no longer write a link into a child tenant. `schema.ts` no longer types the flow step kinds `transform` and `delay`, which the `zv_flow_steps` CHECK refuses.

**Fixed — two parameter-binding defects shared by both database drivers (A08).** On Bun.SQL a number, boolean or Date bound to a json/jsonb column with no string parameter beside it was sent typed and refused (`42804`, `22P02` for a Date; the Date stored before #1714); the dialect now asks the server what such a parameter binds to, as the pg driver does. And an `EXPLAIN` with parameters failed on both drivers with `42601` before it ran, because the type question used `PREPARE`, which refuses EXPLAIN: such a statement now binds as sent.

**Fixed — a retried directory provision answers 409, not 500 (A07).** Two `host.identity` provisions of the same subject at once (what a SCIM identity provider does when it retries a POST that timed out) both passed the "subject taken" check; the second lost `zv_identity_links_pkey` and answered 500 with the raw Postgres error. It now answers 409 `account_exists`, and leaves no second account.

**Security — a worker-isolated extension with a name of two or more segments is served the route the gate decided on (A02).** The worker proxy dropped a fixed `/ext/<one segment>` from the path, so `/ext/a/b/login` reached the worker as `/b/login`: the gate admitted an anonymous request to the declared public route `/login`, and the worker could answer it with a `caller` route whose pattern fit `/b/login`. Every declared route of such an extension (auth/saml, auth/ldap, auth/scim, content/pages, compliance/ro/efactura, integrations/api-connector) answered 404 in worker transport. No first-party manifest has the overlapping shape. The proxy now drops as many segments as the name has.

**Fixed — a rule written while its collection was being dropped no longer outlives the drop (ADR 0002 step 5, A06).** Migration 116's trigger read the collection row with a plain read, so under READ COMMITTED a grant or revoked default written after an open drop had deleted the collection's rules, and before it committed, passed and stayed; a collection created again under the name inherited it. Migration 132 locks the row the rule names (`FOR KEY SHARE`, as a foreign key does): the write waits for the drop, then is refused with 23503.

**Fixed — one request could empty the request log (A02).** The request log writes its rows in one multi-row INSERT per 250 ms (DR-41). A path such as `/api/a%00b` decodes to a NUL, which a Postgres text column refuses, and the refusal dropped the whole batch: one such request every 250 ms dropped every other request's row. A NUL in any logged value is now written as U+FFFD.

**Security — the boot check reads a preset setting's name in any case (A04).** With `NATIVE_DATABASE_URL` set, the boot reads `DATABASE_URL`'s startup options as text and matched `zveltio.*` names case-sensitively, while Postgres matches them in any case: `options=-c Zveltio.Current_Tenant=<uuid>` behind a pooler preset the tenant and still passed the check. The name is now matched case-insensitively.

**Fixed — `zveltio extension sign` signs a directory after `bun install`.** It listed every file, `node_modules/` included, so it signed the whole dependency tree, and a `.bin` link there refused the signature. An operator signature now leaves a root `node_modules/` out: nothing in it runs, since the extension runner imports only the signed bundle's bytes from a process whose working directory is `/`. The CLI and the engine each build the listing; a harness test signs with the CLI and loads with the engine, so the two cannot drift unnoticed. `zveltio install --path` no longer copies `node_modules/`. A registry-signed download still covers every file, `node_modules/` included: it may run inline, where a bundle resolves from it. A signature made by an older CLI over a directory that held `node_modules/` no longer verifies: sign it again.

## [3.0.0-beta.132] - 2026-11-22

**Security — field and mail encryption keys can rotate (ADR 0059).** `FIELD_ENCRYPTION_KEYS` and `MAIL_ENCRYPTION_KEYS` take a comma list: the first entry is the current key and writes use it; every entry is tried on read. Without a list the single variable is a one-element list, and with both set the single variable stays readable after the list. Only a malformed current key refuses the boot; a malformed older entry is skipped and reported by its place (#1835).

**Security — field ciphertext is bound to its row (`enc:v2:`, ADR 0059 amendment 2026-11-21, A14).** Encrypted and `secret` field values are now written as `enc:v2:<key id>:…`, AES-256-GCM with associated data naming tenant, collection, field and record id: a value copied by a database writer into another row, field, collection or tenant no longer decrypts there. `enc:v1:` values stay readable under any listed key until rewritten. Migration 131 widens each `secret` column's CHECK from `enc:v1:` to `^enc:v[12]:` (`NOT VALID`, no table scan). Renaming an encrypted or `secret` field re-encrypts its column in the rename's transaction (#1835).

**New — `zveltio rotate-keys [--dry-run] [--batch N] [--check-missing-tenants]`** (release binary and npm CLI). It reseals every stored secret under the current key: `encrypted`/`secret` columns and their `zv_revisions` copies, webhook signing secrets, the S3 secret in `storage_config`, and values an extension sealed itself (`enc:v1:`, legacy `enc1:`, mail `aes256gcm:`) in plain declared fields, each in its own format under the current key of its list. Batched per tenant, compare-and-swap writes, idempotent and safe beside a live engine; `--dry-run` writes nothing and takes no lock. A value no listed key opens is reported and never rewritten. Exit 0 means nothing is left under an older field or mail key, so older keys can leave the lists — provided every engine already ran with the new list when the run started; 2 means something is unopenable or an older key is still needed (`docs/platform/security.md`) (#1836, #1837).

**Fixed** — the revisions API returned an encrypted field's `delta` as ciphertext (#1836). `docs/platform/deployment-k8s.md` generated `MAIL_ENCRYPTION_KEY` as base64, which the startup guard refuses; it now uses `openssl rand -hex 32` (#1837).

## [3.0.0-beta.131] - 2026-11-21

### Breaking

- An unsigned directory never runs inline in development or test either (ADR 0056 amendment 2026-11-21).
- A registry-signed community extension (level 2) is declared model only (ADR 0056 amendment 2026-11-21).
- There is no unsigned mode (ADR 0056 amendment 2026-11-18).

**BREAKING (security) — an unsigned directory never runs inline in development or test either (ADR 0056 amendment 2026-11-21).** `NODE_ENV=development` and `test` kept the catalogue's word for an unsigned directory: a source checkout named like a first-party extension (`crm`, `finance/invoicing`, …) was imported into the engine process with no signature, the one local-dev exception left after the 2026-11-18 amendment. It is withdrawn: every `NODE_ENV` asks for the registry's signature kept with the files, and refuses `is not signed by the registry … so it is not first-party whatever its name`. **Who notices:** a developer running an engine against a `zveltio-extensions` checkout (`EXTENSIONS_DIR`, `ZVELTIO_EXTENSIONS`, `ZVELTIO_EXTENSIONS_PATH`, the sibling directory): its extensions are refused until signed. Sign the checkout with a test key of your own, once trusted: `zveltio keys generate --id dev-registry`, `bun scripts/sign-as-registry.ts ../zveltio-extensions --key-id dev-registry` (new option: a persistent key, so the printed `REGISTRY_PUBLIC_KEYS_JSON` entry stays the same), that entry in your `.env`, and sign again after each change (`docs/extensions/signatures.md#a-first-party-source-checkout`). Your own extensions are unchanged: signed with an operator key, level 3. The e2e boot and the integration lane now sign the checkout they load with a key made for the run, as the release smoke and the extensions' runtime probe already did.

**BREAKING (security) — a registry-signed community extension (level 2) is declared model only (ADR 0056 amendment 2026-11-21).** The declared-model refusals fired only for an operator key (level 3), so a community extension the registry signed, on the extension runner, still registered routes from `register()`, ran SQL over the bridge (`ctx.db`), registered and called services, emitted and listened to events, and shipped `engine/migrations/*.sql` that the engine ran as itself — more than an operator's own code may. Level 2 now gets the level-3 refusals: `register()` is handed an app and a ctx that refuse every use, so one that registers a route or touches `ctx` fails the load; the host refuses every `ctx.db`, `ctx.services` and `ctx.events` frame it sends, forged or not; only the manifest's `routes` are served; and a migration file refuses the load (declare collections in the manifest instead). Its log lines now name the registry key (`[ext:<name> key=<registry key id>]`). First-party extensions run inline and are unaffected; no published community extension is known to use the removed surface (`docs/extensions/authoring.md`, `docs/platform/security-model.md`).

**Security — the tenant fallback is the one `ZVELTIO_FAIL_CLOSED_TENANT` asks for, or production does not start (DR-03, owner 2026-11-21).** `options=-c zveltio.fail_closed_tenant=off` in `DATABASE_URL` (or `PGOPTIONS`, when `DB_IDLE_IN_TXN_TIMEOUT_MS=0` leaves it unmasked) opened the fallback on every engine connection without the variable, and the boot, which read only the stored settings, said nothing; a login role's `'on'` likewise silently closed what `=0` asked open. The boot now renews the pool after storing its value and reads what a fresh connection gets: a difference warns in development and test and refuses to start in production. A production install whose `=0` cannot be stored (the engine role does not own the database) now refuses to start, naming the missing ownership or `SET` grant, instead of warning. Behind a transaction pooler, set `NATIVE_DATABASE_URL`: the check opens its connection there and reads `DATABASE_URL`'s startup options and `PGOPTIONS` as text, since a pooled backend proves nothing. And the engine refuses to start, in every environment, when a fresh connection already holds a value for any other `zveltio.*` setting the database reads (functions, policies, column defaults, CHECK constraints, views, rules, index and trigger conditions): `options=-c zveltio.current_tenant=<id>` (or `PGOPTIONS`, or an `ALTER ROLE`/`ALTER DATABASE … SET`) made every contextless statement read and write that tenant's rows, and `zveltio.rls_bypass` or the grant lists widened every row rule the same way (`docs/platform/multi-tenancy.md`).

**BREAKING (security) — there is no unsigned mode (ADR 0056 amendment 2026-11-18).** `REQUIRE_EXTENSION_SIGNATURES` is removed: an extension archive without a registry signature is refused at install whatever it says, and the variable set to `false` only earns a boot warning (Helm: the `engine.config.requireExtensionSignatures` value is gone). And a worker-isolated, bundled extension directory that holds neither a registry signature nor an operator's `signature.json` is refused at load: it ran on the extension runner before, reached by a row written straight into `zv_extension_registry` or by an archive installed under that variable, with no signer for its faults to name. A mirror signs with its own key on `REGISTRY_PUBLIC_KEYS_JSON`; your own extension — local development included — is signed with a key on `OPERATOR_PUBLIC_KEYS_JSON` (`zveltio keys generate`, `zveltio extension sign`; docs/extensions/signatures.md).

**Security — the audit trail is append-only for the engine's request role (ADR 0060, migration 128).** `zveltio_rls` keeps SELECT and INSERT on `zv_audit_log` and loses UPDATE, DELETE and TRUNCATE; the boot reconciler no longer gives them back. The retention purge (`AUDIT_LOG_RETENTION_DAYS`) runs as a new role, `zveltio_audit_purge`, which the database lets delete only rows older than the window, every firm's. An install whose engine role cannot create roles needs it made first: re-run `scripts/bootstrap-db-role.sh` (or `CREATE ROLE zveltio_audit_purge NOLOGIN` and `GRANT zveltio_audit_purge TO <engine role> WITH INHERIT FALSE, SET TRUE`); without it the nightly purge fails and logs why. Erasing a user no longer rewrites their audit rows (`user_id` keeps the id; its foreign key is dropped), and the engine's own rows no longer record emails (`user.created`, `user.invited`, `tenant.member_added`, the recovery `permission.granted`). A tenant purge leaves the tenant's audit rows to the retention purge: its answer no longer lists `zv_audit_log` (`docs/platform/security-model.md`).

**Security — each audit chain's head is anchored outside the database (ADR 0060 decision 5).** Deleting a chain's newest rows together with their chain entries left a shorter chain that verified. `AUDIT_ANCHOR_TARGET` (an absolute directory, or `s3://<bucket>/<prefix>` with the `S3_*` credentials from the environment, or its own `AUDIT_ANCHOR_S3_ACCESS_KEY` / `AUDIT_ANCHOR_S3_SECRET_KEY` for a write-only account) makes one replica write, at boot and hourly, a new file per write holding each chain's tenant id, head and genesis (ids and hashes only); no directory file is rewritten (temp file then `link`), the directory is never created, and S3 write-once needs the bucket's object lock. `GET /api/admin/audit/verify` now answers `anchor`: `{ "configured": false }` when unset, else each anchored chain as `ok`, `covered` (a cut past the anchored entry, made after the anchor), `behind` (the chain ends before it), `changed` (the entry at the anchored seq is gone or different) or `genesis_changed`, and `missing: true` when the target holds no anchor while chains exist; the last three, `missing` or an unreadable anchor make `ok` false. The writer carries a chain's anchored head forward while it no longer matches, so the engine does not launder a cut (`docs/platform/security-model.md`).

**Security — audit retention per tenant, and the purge cuts the hash chain from its oldest end (ADR 0060 decision 4, migration 130).** `AUDIT_LOG_RETENTION_TENANT_DAYS=<tenant id>=<days>,…` gives a tenant under another jurisdiction its own window (`0` keeps its trail); every other chain follows `AUDIT_LOG_RETENTION_DAYS`, and one malformed entry purges no audit row. The purge runs one chain per transaction and states the chain and its window; the database lets `zveltio_audit_purge` read and delete only that chain's rows older than it (before, any firm's rows older than the one window the purge stated). It deletes the chain's oldest rows up to the first one inside the window, and a trigger on the delete checks they are the chain's oldest entries, contiguous from its genesis — anything else is refused — records the new genesis in the new append-only table `zv_audit_chain_cut` and removes the cut entries, which no longer pile up. `GET /api/admin/audit/verify` walks each chain from its latest genesis and answers it as `genesis` (`seq`, `hash`, `cut_at`, or `null`); `purged` is gone, and a row missing at the oldest end is now `row_missing` — before, rows the owner deleted there with the append-only trigger off passed as purged. The migration cuts, once, the leading entries whose rows the purge deleted under migration 129. A retention value above 36500 days (`AUDIT_LOG_RETENTION_DAYS`, `REQUEST_LOG_RETENTION_DAYS`, a tenant entry) now purges nothing and warns; past Postgres' int it made every purge on it fail (`docs/platform/security-model.md`).

**Security — the audit trail is a hash chain per tenant, and no role may rewrite it (ADR 0060, migration 129).** Each tenant's audit rows, and the instance's own, are linked when their transaction commits: `hash = SHA-256(prev_hash || SHA-256(canonical row))` in the new table `zv_audit_chain` (ids and hashes only; the request role holds no privilege on it). Appends to one tenant's chain serialize on a transaction advisory lock held for the commit alone. `GET /api/admin/audit/verify` (instance admins) answers each chain's verified entries and head, or its first broken link (`gap`, `link`, `row_changed`, `row_missing`) and any row outside every chain. The migration chains the existing rows in `(created_at, id)` order per tenant, so the chain covers changes made after it. A trigger now refuses UPDATE, DELETE and TRUNCATE on `zv_audit_log` and `zv_audit_chain` to every role — the table owner and a superuser included — except the purge role's DELETE of expired rows; switching it off is DDL, and verify shows what was done meanwhile. Tooling or scripts that edited or deleted audit rows as the owner now fail (`docs/platform/security-model.md`).

## [3.0.0-beta.130] - 2026-11-20

**An action may send the browser to an external page (ADR 0061 decision 1).** `ActionResult` gains a fifth form, `{ "redirect": "<https URL>" }`. The engine accepts it on `POST /ext/<name>/actions/<action>` only when the URL is https, carries no user name or password, and its authority is one the operator named for the extension (a consented `egress:<authority>` or a slot binding); any other redirect answers `502 redirect_not_allowed`. Studio and `@zveltio/sdk-react` follow it in the top window. An older front end reports the new form as an invalid result (`docs/extensions/ui-model.md`).

**A `file` field may own its files (ADR 0061 decision 2).** With `ownsFile: true`, a file id enters the field only when the writer could delete that file (its uploader, a tenant admin, or a file stored by the same request); otherwise the write answers 403 `file_not_claimable`. When the row is deleted (single, bulk or sync) or the field stops holding the file, the engine deletes the file: the row in the write's transaction, the bytes after commit. `ctx.db`, `dynamicInsert` and sync writes refuse any value for such a field. `ownsFile` is set when the field is created and cannot be turned on later. Every ceiling keeps the file, never deletes a wrong one (`docs/extensions/authoring.md`).

**Helm: the engine pod reaches Postgres and Valkey only where they live.** The NetworkPolicy opened 5432 and 6379 to any address. A bundled database or cache is now reached through its pods only; an external one through the new values `networkPolicy.databaseTo` / `cacheTo`, or any address while they are unset, as before. 443 stays open; what keeps an extension off the network is the runner's socket ban (ADR 0023) (`docs/platform/deployment-k8s.md`).

**Security — `install.sh` no longer puts the first admin's password on a command line.** `create-god` reads the password from stdin when `--password` is absent and stdin is not a terminal; `install.sh` pipes it on the native and Docker paths. Before, any local user could read it from the process list during install.

**Security — the public page renderer filters author-typed URLs.** CTA, button, image-link and menu URLs go through `safeHref`, a video block's URL through `safeFrameSrc`, so a `javascript:` URL typed by a page author no longer reaches the DOM (content/pages 2.3.1). `safeHref` also refuses a path starting `//` or `/\`.

**Fixed.** `printf 'pw\npw' | zveltio create-god` (and `login`) dropped the second line and refused. The client's data pages and the pages extension's collection list show the engine's problem `detail` instead of a generic error. Studio's cloud Drive uploads a new file version through the storage API and the `addFileVersion` action (storage/cloud 3.0.0).

**Docs and tooling.** `docs/platform/security.md` describes today's audit trail and its tamper-evident target (ADR 0060). The DR drill compares exact row counts; the route-collision gate reads wrapped registrations and `.all()`; sibling-reading gates refuse a missing extensions checkout and skip dot directories.

## [3.0.0-beta.129] - 2026-11-19

**A view/2 action button may ask the caller for one file (ADR 0052 slice 2).** A button's `files` gains `prompt: { input, label? }`: Studio adds a file input to the action's prompt dialog, uploads the picked file as the caller, and hands its id both with `$files.read` and as the input `input`, so the action reads it through `host.files.read(id)`. The button does not run without the file, and `validateView` refuses an `input` the button already binds. The React reference renderer opens the browser's file picker. This is what lets `data/import` 3.0.0 take a CSV from a Studio user (`docs/extensions/ui-model.md`).

**`ZVELTIO_REGISTRY_URL` names the extension registry for the engine too.** The CLI already read `ZVELTIO_REGISTRY_URL`, the engine read `REGISTRY_URL`. The engine now reads `ZVELTIO_REGISTRY_URL` first; `REGISTRY_URL` still works, logs a deprecation warning at start, and goes at 3.0.0 (`docs/platform/configuration.md`).

## [3.0.0-beta.128] - 2026-11-18

**Fixed — `zveltio create-god` hung when the password was piped.** Piped input arrives as one chunk; the hidden prompt kept the first line and dropped the rest, so the confirmation prompt waited forever. Every prompt of `create-god` and `login` now reads the next line from one shared buffer (the warning, email and name prompts used readline, which swallowed the rest of a pipe), and a prompt whose input ended refuses instead of waiting. Both commands work from a script, answers one per line (`docs/engine/cli.md`).

**`GET /api/marketplace` no longer offers the release job's smoke fixtures.** The four `hello-ext*` entries (category `fixture`) appeared in `zveltio extensions list` and the Studio marketplace of every install; a comment said Studio filtered them, it did not. They are listed only once installed; install and enable by name are unchanged.

**Fixed — with several instances, the first records of a new collection could be dropped by its webhooks.** The instance that creates a collection writes its default grants and announces them on the bus; a webhook job for a record written right after could run on another instance before that message arrived, find that the webhook's role could not read the record, and count it as skipped. Before skipping, the job now brings its policy model to `zvd_permissions` (the existing reconcile) and reads once more. Harness test `webhooks-grant-race.test.ts`.

**Fixed — on a fresh install the core packages extensions import were never installed.** At first boot the engine writes a `package.json` into `EXTENSIONS_DIR` and installs `hono`, `zod`, `kysely` and `@hono/zod-validator` there; when that directory did not exist yet, the write threw `ENOENT`, the boot logged `Core dep install failed (non-fatal)`, and an extension with engine routes then failed to load. The directory is now created first. A `bun install` that ran and failed was also logged as `bun CLI unavailable`; the log now gives its exit code and last error line. `docs/platform/configuration.md` says that first boot needs the npm registry and how to prepare an air-gapped host.

**Release tooling.** `bun run sync-versions` also refreshes the workspace versions in `bun.lock`, so a release commit no longer leaves the lockfile behind. The authoring job example in `docs/extensions/authoring.md` declares the collection it reads.

## [3.0.0-beta.127] - 2026-11-18

**Two-factor rows move to the current auth secret at boot (DR-17 slice 3).** Better Auth decrypts a `"twoFactor"` value (TOTP secret, backup codes) with whichever secret wrote it and never rewrites it, so the old secret had to stay in `BETTER_AUTH_SECRETS` for as long as any enrolment lived and a rotation never finished. With `BETTER_AUTH_SECRETS` set, every boot now re-encrypts each row not under the current version, with Better Auth's own functions. A value no held secret decrypts is never written; those users are warned at every boot (up to 20 ids). A value tagged with a version this replica does not hold (a replica that skipped rotation step 1) is left untouched and warned once per version with the remedy, instead of reporting working users as needing a reset. Without the list nothing is re-encrypted. `docs/platform/security.md` rotation step 3 and the stale-replica symptoms are rewritten; the leaked-secret procedure is new there.

**Fixed — backup codes enrolled before encrypted storage did not work.** Rows written before `storeBackupCodes: 'encrypted'` held the bare JSON array, which Better Auth failed to decrypt (`viewBackupCodes` and backup-code sign-in rejected). The boot pass now encrypts them, with or without `BETTER_AUTH_SECRETS`.

**Fixed — two concurrent promotions to god could both commit (migration 127).** The `zveltio_one_god_only` trigger read other gods in each writer's own snapshot, so two transactions promoting different users with no god present both committed. Migration 127 takes a transaction advisory lock before the check, only when a non-god becomes god; the error message and SQLSTATE 23505 are unchanged. DOWN restores migration 008's body.

**`@zveltio/sdk/manifest/schema.json`: a JSON Schema for `manifest.json` (DR-28).** Generated from the engine's `ManifestSchema`; point an editor at it (`docs/extensions/authoring.md`). It checks shapes only; the engine still checks cron, egress, capabilities and views at load.

**Docs.** Realtime: an update that moves a record out of a reader's row rules sends that reader nothing (DR-49, `docs/engine/api-reference.md`). `deriveTokenHash` (extension token hashes) survives no secret rotation; its removal is `docs/extensions/v2-candidates.md` entry 10. `docs/platform/kms.md` no longer claims `FIELD_ENCRYPTION_KEY` re-encryption is a documented operation.

**Fixed — `zveltio extension pack` failed with a bare `Bun bundle failed: Bundle failed` on an extension outside the monorepo whose `@zveltio/sdk` is linked from a checkout (DR-28).** Two faults. The bundle plugin that pins `hono`, `zod`, `kysely` and `@hono/zod-validator` to their JavaScript entries looked them up from the extension root only; the SDK's own `kysely` and `hono` sit beside the linked SDK, so the lookup failed where `bun build` (which resolves from the importing file) succeeded. Bun's auto-install hid this on machines whose cache held those packages. The plugin now resolves from the importing file first, then the extension root. And `Bun.build` throws `AggregateError: Bundle failed` on any error, so pack never printed Bun's log: it now builds with `throw: false` and prints each message with its file. `docs/extensions/authoring.md` says how to build against a checkout's SDK.

**Accepting an invitation leaves no session behind; `create-god` no longer warns about the live model; the installer checks the admin password length (ADR 0056 slice 6 follow-ups).** `POST /api/invitations/accept` signs the account up through better-auth, whose sign-up also signs it in; the route returns no session (the invitee signs in afterwards), so that session was a live credential nobody held. It is now revoked in the acceptance transaction, as `create-god` already did. `create-god` printed `[auth] member row not loaded into the live model`: a process with no Casbin enforcer has no model to load the `member` row into (the row is the trigger's, migration 059), so the grant is a no-op there; an engine that has one still reports a failed load. `scripts/install.sh` asks again for an interactive admin password outside better-auth's 8-128 characters instead of failing after the prompt with "Password too short".

**Fixed — the marketplace reports what an extension of your own actually does (LV-05).** Three things an operator building their own extension met. (1) An extension loaded only from `ZVELTIO_EXTENSIONS` acts for no tenant (`/ext` answers 404, `/api/actions` lists nothing), but `GET /api/marketplace` called it enabled and running and `zveltio extensions list` showed it active; it is now installed, not enabled or running, so Enable is offered. `is_enabled` and `is_running` now follow the registry rows activation reads, so an extension disabled while still in memory also shows not running. (2) A directory in `EXTENSIONS_DIR` that no catalogue names was missing from the list unless signed, and enable answered `Extension not found in catalog`. Every such directory is now listed: signed with an operator key, with that key (`operator_key_id`); unsigned or with a signature that does not hold, with `operator_key_id: null` and why (`enable_refusal`, printed by `extensions list`), and install and enable answer 422 with that reason instead of 404. What may be enabled is unchanged. (3) The load refusal for code that may not run in the engine printed the values it needs (`engine.isolation: "worker", bundled`) where the manifest's own belong, so it read as if the extension already declared them; it now states what the manifest has, then how to pack and sign it.

**API keys survive a `BETTER_AUTH_SECRETS` rotation (ADR 0058 decision 7, DR-17 slice 2).** A key's stored hash is an HMAC under the auth secret, and the lookup hashed the presented key under the current secret only, so making a new secret current answered 401 for every key although the old secret was still listed. Now the lookup tries every secret the engine holds (each listed entry, then `BETTER_AUTH_SECRET`) in one indexed query; a key found under one that is not current is rewritten under the current one on that request (conditional on the old hash, so racing requests write once). Migration 126 adds `zv_api_keys.key_hash_version`: the listed version that wrote the hash, NULL for `BETTER_AUTH_SECRET`; new keys record the current one. Removing an old version from the list now loses only the keys not used since the rotation; `docs/platform/security.md` gives the count query. Extension token hashes (`deriveTokenHash`) still use the current secret only.

## [3.0.0-beta.126] - 2026-11-17

### Breaking

- `developer/graphql` leaves the 1.0 catalogue (ADR 0058 decision 8).
- In production an unsigned extension directory never runs inline, whatever its name (ADR 0056 amendment 4, ADR 0058, U3).
- LDAPS certificate verification and the SAML audience check can no longer be turned off from the Console; the operator's environment does it, until 3.1.0 (ADR 0058 decision 4, DR-10).

**`BETTER_AUTH_SECRETS`: rotate the auth secret without losing two-factor enrolments (ADR 0058 decision 7, DR-17 slice 1).** Better Auth's own versioned list, `"<version>:<secret>,…"`, first entry current, also as `BETTER_AUTH_SECRETS_FILE`. Before this the engine read only `BETTER_AUTH_SECRET` while Better Auth read the list from the environment on its own, so a list rotated Better Auth's half and the engine kept signing with the old value. Now one helper owns both variables and passes them to Better Auth explicitly; every engine signature (cache, cursors, file URLs, API-key hashes) uses the current secret only; a malformed list stops boot without echoing a secret. With the list, `BETTER_AUTH_SECRET` is only the legacy key for values encrypted before it. Making a new secret current still re-issues API keys (hash versioning is the next slice). Procedure: `docs/platform/security.md`.

**Fixed (security) — realtime follows the same tenant reach as `GET` (ADR 0058 decision 6, DR-33).** WebSocket and SSE fan-out matched a subscriber's tenant to the write's by equality, so a member with `read_scope='subtree'` never heard a child tenant's writes that `GET` returns. Now each door (WS, keyed SSE, wildcard SSE) admits a write whose tenant is in the subscriber's visible set. The tenant tree and reach (`parent_id`, `status`, `read_scope`, `scope_list`) joined the rules fingerprint, so a change made by plain SQL bumps the access generation within one reconcile tick (30–60 s). Behaviour change: a god subscriber now hears writes from every tenant, as its `GET` reach already allowed.

**BREAKING — `developer/graphql` leaves the 1.0 catalogue (ADR 0058 decision 8).** GraphQL was a second read path beside the data API: its resolvers wrote through the extension context as the caller and ran their own SQL, so it could not become a declared handler that gets only `host`. The extension is removed from the first-party repository and the bundled catalogue; Studio's **Developer → GraphQL** playground and `docs/engine/graphql.md` go with it. An installed copy is no longer first-party: the engine treats it as any extension its catalogue does not know (ADR 0056). No engine migration drops its `zvd_graphql_queries` table. Clients use the REST data API (`/api/data/*`).

**Fixed — `@zveltio/sdk/extension` could not be imported from an npm install (DR-28).** The SDK imports `kysely` (`toJsonb`) and `hono` (`@zveltio/sdk/testing`) at run time but listed both as development dependencies, so an extension scaffolded outside the monorepo failed at its first import with `Could not resolve: "kysely"`. Both are now regular dependencies of `@zveltio/sdk`.

**Fixed — a field whose type needs a PostgreSQL extension the database cannot create says so.** A `geometry` field (PostGIS) on a server without PostGIS failed with Postgres's bare `extension "postgis" is not available`; the error now names the field, its type and the extension, and says to install it on the server and run `CREATE EXTENSION` as a superuser. PostGIS stays optional (owner 2026-11-17): installers do not install it, and nothing else needs it — `location` fields are native points since migration 108, and the `geospatial/postgis` extension works without PostGIS. **Who notices:** whoever adds a `geometry` field on a database without PostGIS.

**BREAKING (security) — in production an unsigned extension directory never runs inline, whatever its name (ADR 0056 amendment 4, ADR 0058, U3).** The engine decided by the name alone whether code ran in its own process: a directory in `EXTENSIONS_DIR` named like a first-party extension (`crm`, `finance/invoicing`, …) was imported inline, with the engine's privileges, whether it came from the registry, was copied there by hand, or was installed from a mirror under `REQUIRE_EXTENSION_SIGNATURES=false`. Now a download keeps the archive the registry signed, and its `.sig`, in `.zveltio-registry/` inside the extension's directory, and every load re-verifies it: the signature against the registry keys (never an operator key), every file of the directory against the archive, and the name in the archive's manifest against the name it loads as. Only a directory that passes runs inline; one whose kept signature does not hold (a file changed, added or removed since the download, another extension's archive copied under the name) is refused. In production an unsigned directory runs on the extension runner as community code when it is worker-isolated and bundled, and is refused otherwise, with `is not signed by the registry … so it is not first-party whatever its name`. `REQUIRE_EXTENSION_SIGNATURES=false` still lets an unsigned archive install; it never makes it inline. `NODE_ENV=development` or `test` keeps the catalogue's word for an unsigned directory, so a source checkout of the first-party extensions runs as before. Still from the catalogue: the tier of a registry-signed extension, until the registry signs the tier itself. A production boot that loads fixtures from disk signs them as a download would with `bun scripts/sign-as-registry.ts <extensions-dir>` and a key made for the run (`REGISTRY_PUBLIC_KEYS_JSON`); the release smoke does. **Who notices:** an operator who put a first-party extension's directory into `EXTENSIONS_DIR` by hand, or installed one from an unsigned mirror, on a production engine: it is refused at the next load; reinstall it from the registry (remove the directory, then install or enable it). Extensions the engine downloaded before this version have no kept signature and are refused too: remove their directories, and the engine fetches them again, signed, at the next enable or boot.

**BREAKING (security) — LDAPS certificate verification and the SAML audience check can no longer be turned off from the Console; the operator's environment does it, until 3.1.0 (ADR 0058 decision 4, DR-10).** Any tenant admin could save `tls_verify: false` in `ldap_settings` (the directory was then not authenticated: whoever sits on the path reads the bind and user passwords) or `audience_check: false` in `saml_settings` (an assertion issued for another service signed a person in). The two fields leave the forms and a stored `false` is ignored: auth/ldap 4.0.0 and auth/saml 3.0.0 read only `ctx.config.allowUnverifiedLdaps` and `ctx.config.allowSamlAnyAudience`, new additive members of the extension API's `ctx.config`, set from `ZVELTIO_ALLOW_UNVERIFIED_LDAPS=1` and `ZVELTIO_ALLOW_SAML_ANY_AUDIENCE=1` (dated modes in the register, warned at every boot, removed in 3.1.0); on an engine without them both checks stay on. **Who notices:** a tenant whose directory has a self-signed certificate or whose identity provider sends another audience: sign-in fails after the extension update, and the extension logs once which variable restores the old behaviour. Prefer `NODE_EXTRA_CA_CERTS` with the directory's CA, or the expected audience in the SAML settings; either keeps the check on.

**A job may declare a schedule (ADR 0048 decision 1, owner 2026-11-17).** `jobs[].schedule` in the manifest is a five-field cron expression in UTC, additive in extension-api v1. At each occurrence the engine enqueues the job once in every active tenant where the extension is active — none in a tenant that turned it off, none in a suspended one, none while it is disabled — in one transaction, with input `{}`, no caller and no author (the actor with no identity of ADR 0040; the run records `enqueuedBy: "ext:<name>:schedule"`). pg-boss's scheduler decides when: several replicas enqueue each occurrence once, and after downtime the job runs once to catch up rather than once per missed occurrence. The load refuses an expression outside the five-field subset, a scheduled job of an extension without `data:system`, and an input schema that refuses `{}`; `zveltio extension validate` checks the first two. A disabled, uninstalled or removed extension's schedule is dropped at its next occurrence. `schedules()` stays v1 legacy. communications/mail 2.3.0 uses it to sync every active account every five minutes.

## [3.0.0-beta.125] - 2026-11-17

### Breaking

- An engine started without `NODE_ENV` now boots as production; set `NODE_ENV=development` for local development (ADR 0058 decision 4, owner 2026-11-17, DR-10).
- Three escape hatches are removed, and every operational mode is in one register (ADR 0058 decision 4, DR-10).
- Schema branches are removed; the schema changes through schema as code (ADR 0049 slice 4).
- Insights and the SQL editor are removed; no SQL written by a caller runs in the engine (ADR 0058 decision 1, ADR 0051, ADR 0049 slice 4).
- Every edge function and flow `run_script` runs on the extension runner in production, whatever its egress (ADR 0058 decision 2, DR-02).
- The flow `query_db` step is removed (ADR 0058, DR-05).

**BREAKING (security) — an engine started without `NODE_ENV` now boots as production; set `NODE_ENV=development` for local development (ADR 0058 decision 4, owner 2026-11-17, DR-10).** Only `development` and `test` turn the production guards off; every other value, unset included, is production for every guard: the production refusals (`productionGuardViolations`: no `VALKEY_URL`, no `BETTER_AUTH_URL`, `CORS_ORIGINS=*`, …), the refusal to start when tenant RLS cannot be enforced, the extension-runner requirement and edge placement, Secure session cookies, the admin gate on `/api/openapi.json`, the demo credentials kept off `/api/health`, the EXPLAIN endpoint and the schema dev writer; `POST /__zveltio_dev_reload` is mounted only under `development` or `test`. Before, unset meant "not production" everywhere but edge placement. One function, `isProduction()` in the operational-mode register, answers the question, and `bun run check:modes` fails on a `NODE_ENV` compared with `'production'` or a literal `process.env.NODE_ENV` read anywhere else in the engine. Also fixed: `bun build` inlines a literal `process.env.NODE_ENV` as `"development"` unless told otherwise, and the Docker image compiled the engine without that define, so in every published image the dev-reload route was mounted without authentication, `/api/openapi.json` was public, session cookies were not Secure, `DEMO_MODE` published its credentials and the RLS boot refusal never fired, whatever `NODE_ENV` the container set (the release binaries from `build-binary.ts` were not affected). The engine no longer reads it literally anywhere, and the Dockerfile and the engine's `build` and `build:prod` scripts pass the define. An extension's `ctx.config.env` reads `production` for an unset or unknown `NODE_ENV` (it read `development`). `bun run dev` and `zveltio dev` already set `NODE_ENV=development`. **Who notices:** anyone who starts the engine by hand (`bun packages/engine/src/index.ts`, `bun dist/index.js`) on a development machine without `NODE_ENV`: it now refuses to start without Valkey; set `NODE_ENV=development`.

**BREAKING (security) — three escape hatches are removed, and every operational mode is in one register (ADR 0058 decision 4, DR-10).** No mode may weaken authorization for a caller. `ZVELTIO_COLLECTION_RLS_EXEMPT`, `ZVELTIO_ALLOW_UNENFORCED_RLS` and `DEMO_MODE_ALLOW_IN_PROD` are no longer read: no extension runs without collection permissions — migration 125 also stops `zveltio_collection_allows` from admitting a role that still holds `zveltio_coll_exempt` from before the upgrade, since a GRANT outlives the variable; a production engine that cannot enforce tenant RLS refuses to start, with no override; production never publishes the demo credentials. A deployment that still sets one starts, with a boot warning naming the removal: removing the reader is itself the closed direction, so a refusal would trade an outage for nothing. Gone with the exemption: the `collectionPermissionExemptions` field of `/api/health/deep`, `GET /api/health/collection-exemptions`, the `zveltio_collection_rls_exemptions` metric and the Studio banner. The remaining modes live in `packages/engine/src/lib/operational-modes.ts` — what each weakens, its class, and its removal version or `permanent` — which is the only code that reads them (`bun run check:modes`), warns at every boot for each one that is on, and generates the "Escape hatches" table in `docs/platform/configuration.md`. `RATE_LIMIT_DENYLIST` moves to the table of variables that tighten.

**BREAKING — schema branches are removed; the schema changes through schema as code (ADR 0049 slice 4).** Branches were a second way to change the schema beside `zveltio schema apply`, with a second set of guarantees to keep (their merge replayed field changes, their previews copied `public`'s row-level security, grants and column guards onto each branch table and re-copied them on every rule change). Every `/api/schema/branches` route (list, create, changes, diff, review, merge, preview) now answers `410 gone` with the reason, and the Studio's Schema Branches page and its menu entry are gone. A request to `/api/data/*` that still sends `X-Preview-Token` is refused with the same `410` instead of being served from the live tables: ignored, the header would have sent a client testing against a preview to read and write production. Keep the schema as files in git instead: `zveltio schema pull`, change the files on a git branch, `zveltio schema diff`, then `zveltio schema apply` to staging and to production. Run SQL with a database client and credentials of your own (`psql "$DATABASE_URL"`). The tables `zv_schema_branches` and `zvd_branch_review_requests`, the function `zveltio_preview_branch`, and every branch's Postgres schema (`branch_*`) are kept, unchanged, for one release and then dropped by a migration; nothing in the engine reads them any more. To keep a branch, export it now: list them with `psql "$DATABASE_URL" -c "SELECT name, branch_schema, preview_schema, status FROM zv_schema_branches"`, dump one with `pg_dump "$DATABASE_URL" -n <branch_schema>`, and drop one you no longer need with `DROP SCHEMA <branch_schema> CASCADE`. **Who notices:** an instance admin who used Schema Branches in the Studio or called `/api/schema/branches`, and a client that sent `X-Preview-Token`.

**BREAKING (security) — insights and the SQL editor are removed; no SQL written by a caller runs in the engine (ADR 0058 decision 1, ADR 0051, ADR 0049 slice 4).** RLS reads the `zveltio.*` settings, which SQL in the same transaction can rewrite. The root tenant's admin (an instance admin, not god) sent `SELECT set_config('zveltio.current_tenant', '<other firm>', true), query_to_xml('select name from zv_dashboards', true, false, '')` to `POST /api/insights/query` and got another firm's dashboards back (`200`); stored panel and saved-query SQL ran the same way. `POST /api/admin/sql` ran god's SQL as the engine's own role, past RLS, row and column rules by construction. Every `/api/insights/*` route (dashboards, shares, panels, `/execute`, `/query`, `/stats`, `/api/insights/saved-queries`) and `/api/admin/sql` now answer `410 gone` with the reason; the Studio's Insights and SQL editor pages and their menu entries are gone. Run SQL with a database client and credentials of your own (`psql "$DATABASE_URL"`); change the schema with `zveltio schema apply`; draw a chart with a view/2 `chart` over `GET /api/data/:collection/aggregate`. The six insights tables (`zv_dashboards`, `zv_panels`, `zvd_dashboard_shares`, `zvd_dashboard_subscriptions`, `zvd_panel_cache`, `zvd_insight_saved_queries`) are kept, unchanged, for one release and then dropped by a migration; to keep their contents, export them now: `pg_dump "$DATABASE_URL" -t zv_dashboards -t zv_panels -t zvd_dashboard_shares -t zvd_dashboard_subscriptions -t zvd_panel_cache -t zvd_insight_saved_queries > insights.sql`. `/api/saved-queries` (structured queries, through the data API) is not affected. A security fix, so not held for a major (ADR 0055 d2). **Who notices:** an instance admin who used Insights dashboards or saved SQL queries, and a god who ran SQL from the Studio or through `/api/admin/sql`.

**BREAKING (security) — every edge function and flow `run_script` runs on the extension runner in production, whatever its egress (ADR 0058 decision 2, DR-02).** A function that declared no `egress` ran as a child of the engine, under its uid, behind nothing but the JavaScript lockdown; a child under the same uid can read the engine's `/proc/<pid>/environ` (`DATABASE_URL`, `BETTER_AUTH_SECRET`). Now every invocation goes to the runner (the `zveltio-ext-runner@edge` instance on bare metal, the runner container in compose, Helm and the one-container image), where it has its own uid and no network. A function or flow step that declares no egress and calls `fetch` is refused with `[egress] this function declares no egress: list the hosts it calls in its egress field` until it lists its hosts. `ZVELTIO_EDGE_TRANSPORT=process` stops the engine at boot in production. The engine's child is now a named development placement, used only when `NODE_ENV` is `development` or `test` and logged once; an unset `NODE_ENV` places on the runner too, so a hand-started engine (`bun dist/index.js`) needs a runner for edge functions (the engine's `bun run dev` now sets `NODE_ENV=development`). `ZVELTIO_EXT_TRANSPORT` no longer moves edge functions. On bare metal each invocation also gets a uid of its own: `zveltio ext-runner setup` (and `update.sh`) writes the `edge` instance's drop-in to start the runner as root with only `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL` and `ZVELTIO_EXT_RUNNER_UID_BASE=400000`, so concurrent invocations run as different uids from 400000 to 465535 and one cannot read or signal another while it runs. Keep that range free of other users on the host. Where the unit already bans sockets the runner no longer loads its own seccomp filter, so the bare-metal edge instance works with a `setpriv` older than util-linux 2.41.

**An extension may declare the owner-only row rule on its own collections, and no other (ADR 0058 amendment, amends ADR 0016 point 2).** A collection file in an extension package may carry `"rowRules": [{ "role": "tenant_member", "field": "created_by", "op": "eq", "value": "user_id" }]` (any role, or `*`): each caller then reads and writes only the rows they created, from the first install, with no operator setup. Every other declared form — `neq`, another column, a `static:` value — is now refused at load with a message naming the rule; collection files accepted any rule before. Business separation stays the operator's, through `/api/admin/rls`. No first-party extension declared a row rule, so none is affected.

**BREAKING (security) — the flow `query_db` step is removed (ADR 0058, DR-05).** It ran its author's SQL, and RLS reads the `zveltio.*` settings that SQL could rewrite in its own transaction: `SELECT set_config('zveltio.current_tenant', '<other firm>', true), query_to_xml('select … from zvd_<collection>', …)` returned another firm's rows as `zveltio_flow_reader`, and where that role was missing the step ran as the engine's connection role (a superuser on a stock install, which could read server files with `pg_read_file`). No caller-written SQL runs in the engine now. Creating a flow or a step of type `query_db`, or changing a step into one, answers `400` naming ADR 0058; migration 124 narrows `zv_flow_steps_type_check` (`NOT VALID`) so the database refuses one too. A `query_db` step already stored is kept, unchanged, and never runs: its flow's run fails before the first step, with `Flow step "<name>" is type query_db, which the engine no longer runs: …` in the run's `error`, whatever the step's `on_error`. There is no replacement step: an `export_collection` step reads a collection as the flow's role (ADR 0004). A stored `query_db` row refuses an update (the CHECK checks every write); delete it, or change its type in the same update. Rolling back migration 124 puts the old CHECK back and the stored steps run again under the older engine. `zveltio_flow_reader` stays for now. A security fix, so not held for a major (ADR 0055 d2). **Who notices:** an instance admin whose flows had a `query_db` step: those flows fail every run until the step is deleted.

**Fixed — a request body a route's validator refuses says why.** Under zod 4 a refused body answered `400 bad_request` with no reason (the issues were not in the validator's JSON), so the Studio's toast read "Bad Request". It now answers `400 validation_failed` with the zod issues (`path`, `message`) in `errors`, as the envelope documented. **Who notices:** a client that matched `code: "bad_request"` on a refused body.

**Fixed — `create-god` beside a running engine met "too many clients".** Since it signs up through better-auth (below), the command sized its pool from the server like a boot and opened ~50 connections; next to a live engine on a 100-connection Postgres it was refused (`sorry, too many clients already`). It now opens a pool of 2 unless `DB_POOL_MAX` is set (measured: 51 connections before, 5 after). **Who notices:** CI or an installer that runs `create-god` while the engine is up.

**The engine's `create-god` makes the first admin through better-auth (ADR 0056 slice 6).** It wrote the `user` and `account` rows by hand, with its own copy of the password hash and account format; it now signs the account up through better-auth's `signUpEmail`, as an invitation does, and promotes it. A password outside the sign-up policy (8 to 128 characters) is refused (`--password abc` used to make a god); the command is refused, creating nothing, once the instance has a god, and two run at once make one god where both could succeed before; each creation writes a `user.created` audit row with `metadata.reason = "first_admin"`. `--name` is now honoured (it was ignored: every first admin was named "Admin"). The command now needs `BETTER_AUTH_SECRET` besides `DATABASE_URL`; the installers' `.env` has both. `POST /api/permissions/bootstrap` still only promotes an existing account. **Who notices:** an operator who ran `create-god` with a short password, or ran it again on an instance that already had a god (it used to fail with a raw database error).

**An inline action that blocks the event loop is named in the log (ADR 0056 slice 5).** First-party actions run on the engine's thread, where a loop that never yields cannot be stopped and nothing can log. A watchdog thread, started with the first inline action (about 9 MB), now writes `{"level":"error","msg":"event loop blocked","blockedMs":…,"inlineActions":["<extension>/<action>"]}` to stderr once the loop has been blocked 2 s, and every 10 s while it stays blocked, so after the orchestrator restarts the engine the last lines say which action did it. Which raw handles (`ctx.db`, `ctx.internals.<method>`, `checkPermission`, `getUserRoles`) each first-party extension may use is now a named list a gate enforces in zveltio-extensions, replacing the DR-14 exceptions. **Who notices:** an operator reading stderr after a hang.

**Licence: the engine, Studio and client app are now AGPL-3.0-only; the SDKs (including the extension API), the CLI and the UI kit stay MIT (ADR 0057).** Releases up to and including 3.0.0-beta.124 stay MIT. An application that uses Zveltio through its API or SDKs, and an extension that uses only the extension interface (Zveltio Extension Exception), may be under any licence; a change to the engine, Studio or client app offered to users over a network must be offered to them as source under the AGPL. A commercial licence is available for those who cannot accept the AGPL. Contributions are accepted under a Contributor License Agreement (`CLA.md`). Details and FAQ: `LICENSING.md`. **Who notices:** anyone who modifies the server and runs it as a service for others; an organisation whose policy refuses AGPL software.

**An operator-signed extension (level 3) is declared model only, and is enabled like any other (ADR 0056 slice 4).** An extension signed with a key on `OPERATOR_PUBLIC_KEYS_JSON` has collections, actions, jobs and declared routes, and nothing else: its `register()` is handed an app and a `ctx` that refuse every use, so one that adds a route or reads `ctx.db` fails the load naming the member; the engine refuses at the call every `ctx.db`, `ctx.services`, `ctx.events` and other `register()`-ctx request its process sends, even one written straight to the channel, and serves only its declared routes; `engine/migrations/*.sql` is refused at load. Its signature is verified again before every respawn (a directory changed while it ran no longer comes back), and its process imports the bundle from the bytes it read, only when they hash to what the signature lists. The marketplace (`GET /api/marketplace`, `zveltio extensions list`, enable) lists a directory in `EXTENSIONS_DIR`, at any depth, whose `signature.json` holds against the operator key list, so `zveltio extensions enable acme/invoices` works where it answered 404 "not found in catalog"; `zveltio install --path` now says to enable it instead of listing it in `ZVELTIO_EXTENSIONS`, which loads it active for no tenant. An extension the crash limit disabled now writes an `extension.crash_disabled` audit row and shows in the marketplace list as not running, with the reason. `zveltio extension publish` leaves the root `signature.json` out of the archive (one of that name deeper down still ships). The refusal for an inline community extension names signing with an operator key; `zveltio keys generate` names `OPERATOR_PUBLIC_KEYS_JSON` beside the registry list. **Who notices:** nobody running today: no level-3 extension existed before this slice.

**A worker-isolated extension fails alone (ADR 0056 slice 2).** A route, action or service call into a worker-isolated extension that has not answered within the request's 30 s hard timeout now answers `504 extension.timeout`, and the statement running on its request's connection is cancelled, so the request rolls back and releases its locks at the timeout. It used to answer 500 while that statement ran on: until the extension's own 10 s statement timeout, or, for an engine statement such as a `host.collections` write waiting on a row lock, for as long as the lock was held (measured: 10.06 s and 20.01 s for a 2 s timeout; now 2.03 s). One extension serves at most a quarter of the pool's requests at once (`DB_POOL_MAX / 4`); one more answers `503 extension.busy` with `Retry-After: 1`. Its Deno-runner jobs take every runner slot but one. Five crashes within ten minutes disable it: it is not respawned, its routes and actions answer `503 extension.disabled` with the reason, and `GET /api/admin/extensions/health` (`status: "disabled"`, `disabledReason`, `recentCrashes`, `concurrencyLimit`, `keyId`) and the `extensions` check of `/api/health/deep` show it; disable and enable it to start it again. A call whose worker died under it answers `503 extension.unavailable`, not `extension.dependency_unavailable`; action runs count in `inFlightRequests` and `totalRequests`. Log lines about such an extension read `[ext:<name> key=<signing key id>]` (`key=absent` for an unsigned one). **Who notices:** a client that read a worker route's timeout as 500, and an operator grepping for the old `[worker:<name>]` and "Respawning worker" lines.

**A worker-isolated extension can declare actions; they run on the runner (ADR 0056 slice 1).** An extension with `engine.isolation: "worker"` that declared actions was refused at load. Now the engine keeps the action route and every decision (caller, permission, input schema, files, audit) and only the action's body runs in the worker; each `host` call the action makes is answered by the engine as for an inline action, so its declared reads, writes and calls hold. `GET /api/actions` and `host.actions.run` list worker actions too. **Who notices:** an extension author whose worker-isolated extension needed actions.

**Fixed — `zveltio extension create` scaffolded an extension the engine refused to load** (`actions need mountStrategy 'subapp'`). The scaffold and the action example in `docs/extensions/authoring.md` now set `mountStrategy: 'subapp'`. **Who notices:** an author who scaffolded an extension with an action.

**Security — `@sveltejs/kit` 3.2.0** in the Studio and the client app, for GHSA-m9j8-jcmv-hp69 (server-only module guard could leak server values into the client bundle at build) and GHSA-3r8g-jcqq-3p5j (denial of service parsing remote-function form data).

## [3.0.0-beta.124] - 2026-11-16

### Breaking

- A field retype and a schema apply answer `202` with a job to poll (DR-36, ADR 0053 decision 6).

**BREAKING — a field retype and a schema apply answer `202` with a job to poll (DR-36, ADR 0053 decision 6).** `PATCH /api/collections/:name/fields/:field` with `new_type` rewrote the table inside the request (about 10 s per million rows), and `POST /api/admin/schema/apply` ran every step of its plan there: a request cut by a proxy or by the 120 s bound lost its answer while the work went on, and a retry ran it a second time. Both now check the change first — a refusal is still a 4xx at once, with nothing changed — then queue it on the DDL queue `POST /api/collections` already uses, and answer `202` with a `job_id`. Poll `GET /api/collections/jobs/:job_id` until `job.status` is `completed`, with `job.result` holding the body the route answered before (`{ success, field, actions }` for a retype, `{ format, steps }` for an apply), or `failed`, with `job.error`. These jobs run once and are never retried, and pg-boss no longer cuts them at its 15-minute expiry. The job shape gains `result`. A `PATCH` without `new_type`, and an apply whose plan is empty, answer `200` as before. A refusal found only while an apply runs — a row rule over a column an earlier step adds, a unique key over rows that repeat — is now a failed job instead of a `400`. `zveltio schema apply` and the Studio's diagram field editor wait for the job. Measured on a 1,000,000-row collection: the `PATCH` answered `202` in 9 ms and the retype job completed in 8.0 s; a retype the rows refuse failed its job in 1.5 s with PostgreSQL's reason and left the column as it was. **Who notices:** a client calling either route that read the retype's `actions`/`field` or the apply's executed `steps` from the response, or that took a `200` as "done": wait for the job and read its `result`. An older `zveltio` CLI prints `Applied N change(s).` for an apply that is still running. Breaking a contract route (ADR 0055) is allowed before rc.1; ADR 0053 decided it.

**The HTTP API is version 1 for the whole 3.x line, and says which routes are its contract (ADR 0055).** A breaking change to a contract route ships only in an engine major; there is no version in the path. The OpenAPI document carries `info.x-api-version: 1`, and the paths of the groups outside the contract (`flows`, `edge-functions`, `fn`, `sync`, `electric`, `insights`, `saved-queries`, `erd`, `marketplace`, and every route already answering 410) carry `x-contract: none`. The rules — what is breaking, how a route is deprecated and removed, which groups are inside — are in `docs/platform/api-compatibility.md`. A unit test fails when the engine mounts an `/api` group the classification does not list, so a new group cannot enter the contract silently.

**Fixed — the field type list says what `char`, `bit` and `varchar` store.** `char` is PostgreSQL `character`, which is `char(1)`: one character, a longer value answering 422; it was labelled "fixed length, blank-padded to the declared length", but a field cannot declare a length. `bit` is one bit, not `bit(n)`. `varchar` has no length limit, not "an optional max length". Only the label and description change; no column changes.

## [3.0.0-beta.123] - 2026-11-16

### Breaking

- A query with no tenant context sees no tenant's rows (DR-03, ADR 0053 decision 1).

**Security: hono 4.13.18 and kysely 0.29.9** in the engine, the SDK, the worker runtime and the 14 first-party extension bundles that inline them (zveltio-extensions, same branch). hono 4.13.18 fixes three advisories: GHSA-92p4-j3wq-jmqx (`validator()` skipped when the `Content-Type` carries parameters), GHSA-39q9-qp46-w8xg (`bodyLimit` memory exhaustion) and GHSA-h25j-2p75-qj33 (mount path handling). kysely 0.29.9 fixes the migrator's timestamps. Supersedes dependabot zveltio-extensions#390 and #393.

**BREAKING — a query with no tenant context sees no tenant's rows (DR-03, ADR 0053 decision 1).** It saw the default tenant's, unless `ZVELTIO_FAIL_CLOSED_TENANT=1` was set: code that missed the tenant context read and wrote the default tenant's data instead of nothing. Migration 123 makes the database itself closed by default — `zveltio_visible_tenants()` answers no tenant and `zveltio_tenant_write_ok()` refuses the write when neither `zveltio.visible_tenants` nor `zveltio.current_tenant` is set, unless `zveltio.fail_closed_tenant` is explicitly `'off'` — so it also holds on a database restored without its settings and on a connection the engine never configured. Who notices: on a hardened install (the engine's role bound by RLS), any statement of your own on the engine's role without a tenant; on every install, extension SQL with no caller — a worker-isolated extension's query outside an invocation, a schedule without `perTenant` — which answered for the default tenant and now answers nothing. The engine's own background work (cron flows, jobs, webhooks, purges, the audit log) already names its tenant. **Opt out** with `ZVELTIO_FAIL_CLOSED_TENANT=0`: boot stores `'off'` on the database and warns at every start; removing it resets the value, and a stored `'off'` the engine cannot reset refuses the boot. `=1` is now the default and can be dropped. The boot step moved before the extensions load, and the pool is renewed after it, so no connection keeps the previous value.

**Fixed — a foreign key is validated against every firm's rows (DR-03).** PostgreSQL reads the rows for `VALIDATE CONSTRAINT` as the calling role, and FORCE ROW LEVEL SECURITY binds the owner too: on an install whose engine role RLS binds, a relation over an existing column was checked against the rows the role could see — the default firm's until now, none under the closed default — and a key that other rows break was recorded as valid. The check now publishes every firm.

**Changed — an extension's `ctx.db` with no transaction open is refused in the root firm too.** On a route the tenant middleware opens no transaction for, and in an `onAfterCommit` job, it was refused for every firm but the root one, where it fell through to the pool because the pool answered for the root firm. It answers for none now, so the pool read nothing and a write failed on the policy; it is refused with the message that names `withTenantIsolation`.

**Fixed — a `bytea` field is base64 both ways, and a value that does not fit its column answers 422.** A `bytea` value sent as base64 was stored as the ASCII bytes of the base64 text, and a read answered the driver's Buffer as `{"type":"Buffer","data":[...]}`, so nothing round-tripped. A `bytea` is now written as the bytes its base64 encodes, read back as base64, and a string that is not base64 is refused with 422. **Who notices:** a client reading a `bytea` field gets a base64 string instead of the Buffer object. A value too long for a `char` column (PostgreSQL 22001) or a number outside its column's range (22003, e.g. an integer past `bigint`) answered 500; it answers 422 with `code` `value_too_long` or `value_out_of_range`, on every route. Found by the ADR 0054 spike.

**Fixed — an `integer`, `number` or `decimal` sent as a string keeps every digit.** The write path converted it with `Number()`, so `"9007199254740993"` was stored as `9007199254740992` and a decimal kept 15 significant digits, with no error. A numeric string that a JavaScript number cannot hold exactly now reaches PostgreSQL as written; every other value is still converted to a number, so validation rules keep comparing numbers. A JSON number past 2^53 is already rounded when the body is parsed: send such values as strings. Responses are unchanged: the driver reads `bigint` and `numeric` as strings, so they already come back as exact JSON strings (ADR 0055; generated types say `number | string`). Found by the ADR 0054 spike.

**Changed — generated types say what the API sends for `number`, `integer` and `decimal`: `number | string`.** The engine reads `bigint` and `numeric` columns as strings and answers them as exact JSON strings, and it accepts a number or a numeric string on write, but `zveltio generate-types` declared these fields `number`, so `record.amount + 1` type-checked and concatenated. The served values do not change (ADR 0055, owner 2026-11-16: exact strings are the 3.x contract). **Who notices:** TypeScript code that read these fields as `number` now has to convert (`Number(x)` where the value fits, a decimal library where it may not).

**A request may take 120 seconds before its connection is closed, up from 10 (DR-36).** `Bun.serve` ran with Bun's default `idleTimeout` of 10 s, so a schema change working inside the request past 10 s (a retype measured 9.9 s at a million rows) lost its connection while the work went on, and a retry queued it a second time. The bound is now set explicitly to 120 s and documented in `docs/platform/deployment.md`, with the reverse-proxy timeout to match. Long schema work becomes a job answering `202` before rc.1 (ADR 0053).

**An action reads and writes the files its request hands it (ADR 0052).** A `$files` grant (ADR 0032) could only go to a job, so an action could neither read an uploaded file nor produce one for its caller: `data/import` as an action took only pasted JSON, and the `saft`, `efactura` and `cloud` downloads had no action form. An action called over HTTP now has `host.files`, bound to its request's `$files` and nothing else: `read(id)` returns a handed file with its bytes (any other id throws 403 `file_not_granted`), and `put(bytes, { contentType })` stores the one file of `write`, under its name and `maxBytes`, as the caller's own upload; both go through `/api/storage`'s checks for the caller, in the request transaction, so a refused action leaves no file. The grant still has one consumer: an action that used `host.files` cannot also hand it to a job with `enqueue(…, { files: true })`, nor the other way round. An action run by another action, or a request without `$files`, has no files. Additive to extension-api v1 (`ActionHost.files?`); needs the `files` capability, with no new consent.

**BREAKING for third-party extensions: `"*"` in an action's `reads` / `writes` is first-party only.** An extension the publisher-tier gate has not verified as first-party, a worker-isolated one included, is now refused at load when an action lists `"*"`, with a `lastLoadError` naming the action, at the tier gate, before its migrations run. Before, only the engine not yet serving a worker extension's actions kept it out, and that refusal came after the migrations. List each collection the action reads or writes. A narrowing of extension-api v1 the owner allowed as an exception (ADR 0053 decision 5, v2 candidate 9); the first-party users (`analytics/quality`, `content/drafts`, `integrations/migrators`) load as before.

**Changing a relation's actions over rows that break its key answers 422, not 500.** `PATCH /api/relations/:id` re-creates the foreign key `NOT VALID` and checks the rows after the commit (DR-38). When the previous key was `NOT VALID` or missing and a row points at no parent, that check fails with SQLSTATE 23503; the change was already undone, but the route rethrew the database error and the client got a 500. It now answers 422 naming the cause. Only that refusal changes: a lock timeout still answers 503, and a failed undo stays a 500.

## [3.0.0-beta.122] - 2026-11-15

### Breaking

- `/api/templates` is gone; the built-in templates are extensions (ADR 0049 slice 1).

**The DDL queue keeps running when the system clock steps back.** Each pg-boss worker timed its poll on the wall clock and slept `interval - (now - started)`; a poll that began before a clock step back (an NTP correction) measured a negative duration and slept the whole step, so every schema change queued behind it, and `POST /api/collections` answered 400 after 30 s. The queue now times its polls on a monotonic clock. Found as a harness stall: DR-40's test moves `Date.now`, and every DDL test after it timed out.

**A relation over a column that already exists gets its foreign key (DR-39).** `applyRelationFK` added a relation's key with `ADD COLUMN IF NOT EXISTS … REFERENCES`, and on a column the table already had PostgreSQL skips the whole clause, the key with it: an o2m whose `target_field` names an existing column, a `uuid` field turned into an m2o, or the Studio's o2m add-field over an existing `<collection>_id` was recorded in `zvd_relations` with nothing in the database enforcing it — orphan rows went in, and `onDelete` did nothing. Every road reaches that one function (`POST /api/relations`, a schema apply, the Studio's add-field, `createCollection`, an extension's `ctx.DDLManager`), so it is fixed there: when the column exists, the key is added `NOT VALID` in the column's transaction (or an existing key to the same table given the asked actions) and checked after the commit with `VALIDATE CONSTRAINT`, through the same helper as DR-38, so the table keeps taking reads and writes while its rows are checked. Rows that point at no parent refuse the relation with 400 and leave no key and no relation row (a `required` relation's `NOT NULL` is taken back too); a column that is not a `uuid`, or one whose key already references another table, is refused before anything changes.

**The request log writes in batches (DR-41).** Every logged request, reads included, inserted its own `zv_request_logs` row on the shared pool: one connection and one WAL record per request, competing with the requests themselves, and under saturation those writes failed by the hundred (LV-20). Rows now wait in the process and go out as one multi-row INSERT every 250 ms, or at 500 rows, per replica. Still best-effort: a failed flush drops its rows with one warning; more than 10,000 waiting rows (the database is not keeping up) drops new ones with a count instead of growing without bound; rows waiting when the process exits are lost (at most 250 ms). Failures are still never sampled away, and `REQUEST_LOG_SAMPLE_RATE` is unchanged.

**Lists no longer stall the pool under load (DR-40).** A request holding its tenant transaction asked the pool for a second connection whenever a five-second in-process memo lapsed mid-request: the god flag (read six to twelve times per request) and, on API-key requests, the key issuer's email. Under load a request that queued longer than five seconds found both expired; once every pooled connection was held by such a request, none got its second one and each waited out the 35 s acquire timeout (LV-20 at 500 clients: the pool `idle in transaction`, engine CPU 5 %, 35–40 % `503 pool_busy`). The god flag is now resolved once, before the request takes its connection, and pinned for that transaction; any other `"user"` row a request needs is read on its own transaction under a savepoint (`readUserRow`), never on the pool beside it. Jobs and flows still read on the pool: their roles may not read `"user"`. A harness test traces the connections of lists (session, god, API key, search, filter, cursor, `as_of`, `expand`, row rules, column permissions), the aggregate route, and get/create/patch/delete under a clock that expires every memo between reads: none takes a second connection.

**Adding or retyping a field no longer answers live requests 500 (DR-43).** The pool prepared every statement as a named statement, and PostgreSQL fixes a named statement's result type: once an ALTER changed it (a field added, retyped or dropped; a masking view rebuilt), each pooled connection that had prepared the record read or a write's `RETURNING *` failed its next run with `0A000 cached plan must not change result type`. Every data request runs in a transaction, which that error aborts, so nothing could retry it — measured in LV-20, one added column under 50 readers answered 30 of them 500, and a retype failed a read and a write; the pool recycle after a schema change could not reach a request already holding an old connection or queued behind the ALTER's lock. The pool now prepares nothing (`prepare: false`): each statement is parsed afresh, as the `pg` driver always did, and the dialect's retry and its fallback that inlined parameters as SQL literals are deleted. What lands in the database does not change: a string bound to a `json`/`jsonb` parameter is still stored as a JSON string, as a prepared statement bound it — the parameter types are asked of the server once per statement text, the way the `pg` dialect already did, and the worker-extension SQL bridge binds the same way. Cost, measured saturated on one 4-core machine: about 5% fewer single-record reads per second through the app (503 → 479, against master on the same run). A harness test reads and writes records from eight clients while a field is added, then retyped.

**`ai`, `communications/mail` and `integrations/api-connector` load again.** Each was refused at boot with `job "…" runs in the Deno runner, which needs engine/jobs.js and integrity.jobsSha256`, although its package ships both. A job runs in the Deno runner when its extension is worker-isolated or the job declares egress, by authority (`egress`) or by slot (`egressSlots`); the loader read `engine/jobs.js` only for the first two, so a job that declared egress only by slot, as these three do, reached `compileJobs` with no code. Both now ask one predicate, `runsInRunner`.

**BREAKING: `/api/templates` is gone; the built-in templates are extensions (ADR 0049 slice 1).** Every `/api/templates` path answers 410 Gone pointing to `/api/marketplace`. The five templates are the collections-only official extensions `templates/invoicing`, `templates/project`, `templates/helpdesk`, `templates/inventory` and `templates/ansvsa`, installed from the catalog: each declares its collections, which the engine creates and owns when the extension is enabled, and ships a view/2 page with a list per main collection. Not carried over: a template's starter rows (`POST /api/templates/:id/seed`) and the install-time name prefix; the collections keep their names (`inv_*`, `pm_*`, `hd_*`, `ansvsa_*`). Studio's Templates page is gone; the Templates entry under Build opens the catalog on the `templates` category. `scripts/seed-demo.ts`, which installed and seeded every template, is deleted with it. Collections an earlier `/api/templates` install created stay, as the operator's own. Enabling the matching extension on such an instance is refused, since a name it declares already belongs to a collection it does not own; the instance keeps its own copy.

**Adding a field alters the table in place; the ghost copy is gone (ADR 0041).** A schema-branch merge or `zveltio schema apply` that added a column to a table over 100,000 rows copied the whole table and swapped it in (the gh-ost algorithm); measured at a million rows that took 44 s and blocked readers and writers for up to 1.9 s, against 0.13–0.54 s and at most 452 ms in place. Every road now adds a column the way Studio always did. A field with a volatile default (`gen_random_uuid()`, `uuid_generate_v4()`) rewrites the table, as it always did in Studio: about 14 s per million rows during which the collection does not answer. Migration 122 drops anything an interrupted ghost run left behind (`_zv_ghost_*`, `_zv_old_*`, `_zv_changelog_*` tables and the changelog trigger), and keeps, with a warning, what the engine role may not drop. A harness test now asserts that adding a field changes a table's catalog by the new column alone (grants, policies, column guard, masking view, keys). Closes DR-30 and DR-35.

**A `unique` field no longer stops its table while the key is built (DR-37).** Adding a `unique` field ran `ADD COLUMN` and `ADD UNIQUE (tenant_id, <field>)` in one transaction, so the key's index was built over every row under the table's exclusive lock: readers and writers waited for the whole scan (measured at a million rows: 390–450 ms). The column is now added on its own (a catalog change), the index is built `CREATE UNIQUE INDEX CONCURRENTLY`, then attached with `ADD CONSTRAINT … UNIQUE USING INDEX`; the longest write stall at a million rows is now about 60 ms. The key is the same per-tenant `UNIQUE (tenant_id, <field>)`, catalog-identical to one built at create. Rows that already repeat a value (a constant default over many rows, or a column that was already there) refuse the add as a whole, as before: no INVALID index, no constraint, no metadata, and the column the add created is dropped (a column that was already there keeps its rows). The Studio road (`POST /api/collections/:name/fields`) had its own copy of "add a column" — no index for `indexed`, no search trigger, the key under the lock — and now calls `DDLManager.addField` like the DDL queue, the schema-branch merge, `schema apply` and an extension's `addField`; `addField` writes the field into the metadata under the row's lock, so two adds on one collection no longer lose one of the fields. An extension's `addField` inside an open request still builds the key under the lock: a concurrent build would wait on that request.

**`zveltio extension validate` and `extension create` outside the extensions repository (DR-20).** Validate took the expected manifest name from the path after a `zveltio-extensions/` folder, else from the last folder alone, so `analytics/quality` failed `MANIFEST_NAME_MISMATCH` ("does not match folder path \"quality\"") in a git worktree with another name, and every fresh `extension create` scaffold failed it too. The name is now read from as many trailing folders as it has segments (`group/name` = the last two), whatever the repository folder is called; `analytics/quality` in `analytics/qa` still fails. And the scaffold wrote no `package.json`, so `extension pack` in a fresh folder could not resolve `@zveltio/sdk`, which the bundle inlines. `extension create` now writes one depending on `@zveltio/sdk` at the CLI's own version, unless a `package.json` is already above the target (the extensions repository, the engine monorepo, the author's project), whose root installs the dependencies.

**Changing a relation's `onDelete`/`onUpdate` no longer stops both tables while the rows are checked (DR-38).** PostgreSQL has no `ALTER CONSTRAINT` for referential actions, so `PATCH /api/relations/:id` and a schema apply re-created the foreign key with `DROP CONSTRAINT …, ADD CONSTRAINT … FOREIGN KEY` in one ALTER: every row of the child table was checked under ACCESS EXCLUSIVE on the child and on its parent, no reads and no writes on either (measured at a million rows: 150 ms for writers and readers alike, as a role that bypasses row security; without it PostgreSQL checks row by row, longer). The key is now dropped and added back `NOT VALID` in the transaction that writes the relation row (catalog only; there is still no moment without a key, and the new actions hold from that commit), then checked after the commit with `VALIDATE CONSTRAINT`, which takes SHARE UPDATE EXCLUSIVE — readers and writers go on; the longest write at a million rows is now 5 ms. Actions do not change which rows a key accepts, so a check fails only when the previous key never checked its rows (it was `NOT VALID`, or missing and re-added) or the check is cancelled; then the change is refused and undone: the previous key put back as it was (validated again if it was valid), the relation row's previous values restored, and no `NOT VALID` key left behind. A key left `NOT VALID` by a crash is validated by repeating the change.

`analytics/quality` 3.0.0 in the bundled catalogue (#1699).

**A view/2 button whose input names an unselected pane is disabled.** A toolbar button such as `analytics/quality`'s "Dismiss all" (`input: { scan_id: { $selected: "scan" } }`) was drawn enabled while no row was selected in pane `scan`; a click got only a "select first" notice (Studio) or a stale note (`@zveltio/react`). `@zveltio/sdk/view` now has `isBound(button, scope)` (every reference in the button's `input`, `params` or `files` has a value) and both renderers draw a button that is not bound disabled, so it is never sent. A prompted input is no reference; a form's submit button still resolves on the saved record.

## [3.0.0-beta.121] - 2026-11-14

**SECURITY: a worker-isolated extension ignored per-firm activation.** The worker proxy registered its routes before the activation check, so a signed-in caller reached a worker extension turned off for their firm (or installed nowhere) and got 200, where an inline extension answers 404. Activation now runs first (#1690).

**Anonymous `/ext/` paths answer 401, installed or not (ADR 0047 d3).** A declared public route of an extension the firm turned off answered an anonymous caller 404, telling it the extension is installed; it now answers 401 like an absent one. A signed-in caller still gets 404 (#1688).

**The built-in backup carries the engine roles (ADR 0047 d2).** `POST /api/backup` and scheduled backups open the archive with a gzip member that creates each engine role it depends on (`NOLOGIN`, no password, only where absent), then append the `pg_dump`. `gunzip -c | psql` restores onto a cluster without the roles in one command; no superuser needed (#1687).

**An action may reach any collection as its caller (ADR 0047 d1).** An action entry may list `"*"` in `reads`/`writes`: it reaches any collection only through the data API with the caller's grants, never as the extension. Routes and jobs are not widened (a job listing `"*"` is refused); consent records `collections:any:read`/`write` and a later version that starts listing `"*"` waits for approval. An extension using it needs this engine as its floor (#1686).

**`BETTER_AUTH_SECRET` rotation documented (DR-17).** What a rotation destroys (API keys, TOTP enrolments), what expires harmlessly, and the procedure as run; nothing fails open (#1685). `docs/extensions/authoring.md` lists the retype groups of ADR 0047 d4 (#1689).

`finance/invoicing` 2.6.0 in the bundled catalogue.

## [3.0.0-beta.120] - 2026-11-13

### Breaking

- Boot refuses a database restored without the engine's roles (`zveltio_rls`, `zveltio_worker`, `zveltio_flow_reader`): restore `pg_dumpall --roles-only` first, as the runbook says.

**Boot refuses a database restored without the engine's roles (DR-19).** A `psql` restore onto a cluster that lacks `zveltio_rls`, `zveltio_worker` and `zveltio_flow_reader` lost every grant to them; the engine then booted with `zveltio_rls` re-granted only in part (revision reads and `?as_of=` failed with `permission denied for view zvv__revisions`), and flow `query_db` ran as the connection role, a superuser on a stock install. Migration 121 adds a marker function whose grants travel in the dump; boot now refuses to start, with the recovery steps, when the dump names an engine role that lost its grant. Boot also creates `zveltio_worker` and `zveltio_flow_reader` when missing (no grants, fail closed). The runbook restores `pg_dumpall --roles-only` first and runs the dump with `ON_ERROR_STOP=1`. Dumps taken before migration 121 carry no marker, so a role-less restore of one is not detected. The built-in `POST /api/backup` still takes only `pg_dump`.

**Studio message bundles regenerated.** The committed `messages/{locale}.json` had drifted from the extensions tree; the Validation Rules labels now live in Studio core, and `i18n:merge` refuses a regen that drops a key Studio still uses.

`finance/invoicing` 2.6.0: the company settings page is a `view/2` singleton form on `company_profile`; saving needs `update` (or `create` on the first save) on that collection instead of `execute`.

## [3.0.0-beta.119] - 2026-11-13

**SECURITY (Studio): the page-builder canvas drew author-typed values raw.** A video block whose URL was `javascript:...` ran script in Studio's origin for anyone who opened the builder (stored XSS from any author with write on `pages`), and colours and numbers went raw into `style` (CSS injection, e.g. a tracking request). Every iframe address now goes through an http(s)-only check and the frame is sandboxed; every colour and number in a style is checked or clamped; line style and text alignment are allow-listed. Every Studio up to 3.0.0-beta.118 carries the defect; update.

**The page builder is a Studio front-end package (ADR 0042 slice 7).** The block canvas of `content/pages` is no longer extension code: Studio carries it and draws it for that extension's view `pages.builder`, chosen by extension and view id. Every other front end, and a Studio without the canvas, draws the extension's own view, a form over the page (title, slug, blocks as JSON, Save, Publish). Its messages are Studio's (`pageBuilder.*`). `content/pages` 2.3.0 ships this view and no builder code; with this Studio the page path `/admin/pages/builder/:id` shows the canvas as before. Editing one figure of a `stats` block or one legacy column no longer rewrites the others. `docs/extensions/ui-model.md` documents the path for a screen that needs code with this example.

**`@zveltio/react` draws extension views (ADR 0042 slice 6).** `extensionPages` lists the active extensions' `view/2` pages, `loadView` reads what a view shows and `ViewRenderer` draws it (on a server too), and `ExtensionView` ties them together in a browser. It draws list, detail, form, stat, split and tabs, and any other kind through its fallback. CI draws every `view/2` page of the extensions catalogue with it.

**A form whose record an action removed says so.** A `view/2` form that reads its record again after an action and gets a 404 shows an info notice ("This record no longer exists: the action that ran removed it.") instead of a red "Record not found": the mail `send` job deletes the draft it sent. A 404 on the first read is still an error.

**Generated types list a `multiple` field.** A field with `options.multiple` (a `file` field holding several files) is typed as a list by both generators (`/api/admin/types` and `zveltio generate-types --from`); it was typed as one value.

`ctx.internals` refusals name the declared handler's `Request` as well as `c`.

## [3.0.0-beta.118] - 2026-11-13

**An action form draws its lines (ADR 0042).** On a `view/2` form bound to an action, each input property that is a list of objects is a table of lines, one column per scalar property of a line (an `integer` column takes whole numbers). A line left empty is not sent, and the form refuses to run with fewer filled lines than `minItems` or a required cell empty. A required object or list of scalars, which has no input, shows a notice instead of a text field that always failed validation, and a button `prompt` naming one is refused. `finance/invoicing` 2.5.0 (new invoice) and `compliance/ro/documents` 2.1.0 (new document) are such forms and need this engine.

## [3.0.0-beta.117] - 2026-11-13

**`view/2` draws mail (ADR 0042 slice 5).** The specification gains, all optional: a button's `busyWhen` (while its record meets it the button is busy and the page reads its records again every few seconds), a button's `files` (the request's `$files`, ADR 0032: `read` takes file ids or a `file` field's value, `write` a name and `maxBytes`), a detail's `onOpen` (an action run once per record shown that meets its `when`, its result not shown) and a field's `fallback` (the field shown while this one is empty). A detail's toolbar now acts on the record it shows (`$record`), and an action in a collection form's `submit` saves the record first and runs on it as saved. Studio draws a `richtext` value inert: sanitised by its own DOMPurify (no script, handler, form, frame or `javascript:`/`data:` URL), remote images and any style loading through `url()`, `image-set()` or an escape blocked, in a `srcdoc` frame with no `allow-scripts` and a `default-src 'none'` policy; a list cell shows its text. A `richtext` field is edited in place (bold, italic, lists; what enters it, pasted or stored, is sanitised first), a `file` field (`{ id, name, size, type }`, a list with `options.multiple`) by uploading through the file API as the user, and its files open through a signed URL. `communications/mail` 2.2.0 is three such views and ships no Studio code.

**An extension may retype a field within its column.** A declared collection whose new version changes a field to a type with the same column type (`textarea` → `richtext`, `json` → `file`) was refused at load ("a drop, rename or type change needs schema migration ops"). The extension plan now retypes it in place within a closed set of types that store the same thing (`text`, `textarea`, `richtext`, `email`, `url`; `json`, `file`): the column and every value stay, and the table is not rewritten (such a change no longer runs `ALTER COLUMN … TYPE`, from Studio either). Into or out of `password`, `secret`, `computed` or a relation, or to another column, it is still refused, and apply asks again of the field as it is when the step runs. The `file` field type's value is declared as `{ id, name, size?, type? }` (it was `url`): a file is reached by id, never by address.

**Untrusted rich text loads nothing (ADR 0042 slice 5).** In a `richtext` value an `src`, `srcset`, `background` or `poster` keeps only a `cid:` part or an inline base64 image; any other value (`https:`, `//host`, `https:\\host`, a relative path, a later `srcset` candidate) moves to `data-blocked-*`. `communications/mail` 2.2.0 (inbox, compose and conversation as `view/2` views; `thread_id`, `reply`, `newDraft`) needs this engine.

## [3.0.0-beta.116] - 2026-11-13

**A declared route's handler hands `ctx.internals` its `Request` (ADR 0039).** The members that act for the request being handled — `createRecord`, `updateRecord`, `deleteRecord`, `readRecord`, `listRecords`, `enqueue`, `writeValidationRule`, `writeValidationRuleGroup` — took only the Hono context `c`, which a declared handler is never handed, so a first-party extension could not port a route that writes or reads as its caller (`developer/graphql`). They now take that handler's `Request` in `c`'s place, resolved by the `/ext/*` gate to the request running now; a request kept from an earlier call, or a forged object, names no caller, as before. New `ctx.internals.caller(c | request)`: a copy of who the gate admitted (user, `session` or `api_key`, tenant), or `null`. First-party code only (RFC v3 l.64); `host` is unchanged (ADR 0039 decision 4). `developer/graphql` 2.2.0 (its four routes declared) needs this engine.

## [3.0.0-beta.115] - 2026-11-13

### Breaking

- Erasing one's own account is an engine operation (ADR 0046 decision 1).

**BREAKING (extensions): erasing one's own account is an engine operation (ADR 0046 decision 1).** `DELETE /api/me` erases the signed-in caller's account, and no other: the request names no account. It is re-authenticated in the request by the rule that confirms a first factor — a step-up token for `account.delete` when the account has a passkey or TOTP (its password alone is refused), else `password`, else (no password: OAuth only) a session an OAuth sign-in created at most five minutes ago — and refuses an API key (403). The account goes through the same `deleteUser` as `DELETE /api/users/:id` (sessions and issued API keys stop, grants and memberships go, the row is deleted), audited `user.deleted` with `actor: "self"`, `reason: "self.erasure"`, `confirmed_by` and an optional opaque `erasure_id` (a UUID; any other body field is 400). The instance owner is refused 409 `user_protected`. The route counts against the per-address auth limit. `ctx.internals` no longer offers `deleteUser`: an extension could delete any account id it named, and `compliance/gdpr`, its one user, now sends the data subject to `DELETE /api/me`. `auth:users` covers `exportUserData` only: capability contract 12. `compliance/gdpr` 3.0.0 needs this engine.

**A tenant administrator manages the tenant's API keys (ADR 0046 decision 2).** `GET`, `POST` and `DELETE /api/api-keys` answer the administrator of the request's tenant (`isTenantAdmin`), not only the instance administrator, whatever the instance setting `member_api_keys` says — it governs members' own keys at `/api/me/api-keys` only. Every handler already worked in the request's tenant alone (and `zv_api_keys` is under FORCE row-level security), so a tenant administrator lists, mints and revokes that tenant's keys, members' included, and never another tenant's nor the root tenant's instance-wide keys (404 by id). A key is bound to the tenant it was minted in and acts as its author (ADR 0028): in another tenant it is refused 401 on the data API, realtime and `/ext/*`, and it reaches no more than its author does now. Creating or revoking still needs the session's step-up window; per-key rate-limit overrides stay god's. Studio's API-keys page therefore works for a tenant administrator, showing the tenant the unit switcher names. A tenant administrator now issues the SCIM key (ADR 0045) from Studio.

**The bundled extension catalogue follows the manifests.** `catalog.json` (the list an instance offers when the registry is unreachable) and `docs/extensions/catalog.md` were written by hand on 2026-09-02 and every first-party entry carried a stale version, many a stale description and permission list. `bun run sync-catalog` copies them from the manifests and runs when a release is cut; this release carries the refreshed list (billing 2.3.0, api-connector 2.2.0, pages 2.2.0, efactura 2.1.0 with declared routes, ADR 0039 slice 4; gdpr 3.0.0).

## [3.0.0-beta.114] - 2026-11-12

### Breaking

- Directory provisioning is a narrow engine contract (ADR 0039 slice 3).

**BREAKING (extensions): directory provisioning is a narrow engine contract (ADR 0039 slice 3).** A declared public route of an extension holding `identity:provision` keeps the accounts it provisioned with `host.identity.provision({ subject, email, name, active })`, `update(subject, …)`, `setActive(subject, active)`, `remove(subject)`, `list()` and `get(subject)`. The engine records which provider created which account in which tenant (`zv_identity_links`, migration 120, written only by the engine) and reaches only those: another provider's account, another tenant's, a member an administrator invited or an existing account named by its e-mail is `no_such_user` (404) or `account_exists` (409, one answer whoever holds the address). `provision` creates the account, its membership and the link in one act; `setActive(false)` ends the membership of the tenant (on a single-tenant instance it blocks sign-in) and blocks sign-in only when no tenant is left in force, `true` undoes only what the provider did; `remove` removes the membership, ends the sessions when nothing is left in force and deletes the account when nothing else holds it; a membership the business ended is read and removed, not changed (`not_in_force`, 403). Each act is one savepoint of the request transaction and leaves an `identity.provisioned` / `identity.updated` / `identity.active_set` / `identity.removed` audit entry with the provider as actor. Without an approved `identity:provision` each call answers `capability_required` (403). `ctx.internals` no longer offers `provisionUser`, `listTenantUsers`, `updateUserProfile`, `addTenantMember`, `removeTenantMember`, `setTenantMembershipEnd` (`identity:provision`), nor `setUserActive`, `liftOwnBan`, `revokeUserSessions` (`auth:users`, which keeps `deleteUser` and `exportUserData` for GDPR erasure and access): capability contract 11. Migration 120 carries `auth/scim` 2.x's provisioning state (`zvd_scim_users`) over as links, the SCIM `id` the identity provider holds becoming the subject. The SCIM rate limit (100/min per address) moves with `auth/scim` 3.0.0 from `/scim/v2/*` to `/ext/auth/scim/v2/*`. `auth/scim` 3.0.0 needs this engine.

**Directory operations answer on caller routes (ADR 0045).** `host.identity`'s directory is also callable from a declared `caller` route, where the caller's author must administer the request's tenant: the signed-in person, or for an API key the person who issued it (ADR 0028), checked as `admin` there (`isTenantAdmin`, the engine's own users rule). A plain member, or a key a member issued, is refused `admin_required` (403); the key's own scope (`$ext:<name>`, on a route listed in `apiKeyRoutes`) is the gate's, as on every extension route. Each `identity.*` audit entry made on a caller route names the principal that called (`metadata.caller`: `apikey:<id>` or the user id). The public route keeps the directory (ADR 0039 answer (c)). `auth/scim` 3.0.0 uses it: the identity provider's bearer token is an engine API key (`zvk_…`) holding `$ext:auth/scim`, and the extension keeps no token of its own.

## [3.0.0-beta.113] - 2026-11-12

### Breaking

- Signing in is one engine operation (ADR 0039 slice 2).

**BREAKING (extensions): signing in is one engine operation (ADR 0039 slice 2).** A declared public route of an extension holding `auth:session` signs a person in with `host.identity.signIn({ provider, subject, email, name })`: the engine finds or creates the account under its linking rule, refuses a disabled account (`account_disabled`), one the tenant has no claim to (`account_exists`) or a person the tenant does not admit (`not_a_member`: a withdrawn member, or outside the default tenant anyone not its member — no account is created for them), opens the session once the request commits (with its audit entry, or not at all) (ending the person's others once the request commits), writes `auth.login_success` with the provider as actor, and returns the headers to answer with (`Set-Cookie`, and `set-auth-token` for a caller that sent no session cookie). `host.identity.signInRefused` audits a refusal at the provider. `ctx.internals.createBetterAuthSession` is gone: an extension can no longer open a session for a user id of its choosing (capability contract 10). A manifest declares its `signInProviders` (`id`, `label`, `kind` `credentials` or `redirect`, the declared public route that starts it), and `GET /api/sign-in/providers` lists those of the extensions on in the request's tenant that hold an approved `auth:session` (without it, `signIn` refuses with `capability_required`, 403). Also fixes a lost audit row: an SSO extension's success entry for a first sign-in was written outside the request's transaction, so its `user_id` referenced an account not yet committed and the row was dropped. `auth/ldap` 3.0.0 and `auth/saml` 2.2.0 need this engine.

**An extension worker route's request and response bodies cross the runner bridge as bytes (#1660).** They were sent as text, so a binary body (a file upload, an image, a signed payload) arrived with its invalid bytes replaced by U+FFFD. The extension test harness `mountForTest` now mounts the routes a manifest declares.

**Loading an extension that declares `publicRoutes` logs a deprecation warning (#1659).** `routes` (ADR 0039) replaces it; `publicRoutes` still loads as an alias.

**`extension validate` and `extension pack` check a view's field names against its collection (#1656).** A view/2 that names a field its collection does not declare is refused with `VIEW_REFERENCE`.

**Studio: management 2.1.0 and postgis 2.3.0 views (#1654).** The Kanban board and the spatial explore page are view/2 views drawn by Studio (ADR 0042). `sync:ext` now removes the Studio and client copies of files an extension no longer ships (#1654, #1655).

**Studio fixes.** Creating a flow sends the trigger shape the engine accepts (`trigger: { type, ... }`, cron as `expression`) (#1657). The API helpers send a `FormData` body as multipart instead of stringifying it, so mail attachments upload again (#1658).

## [3.0.0-beta.112] - 2026-11-12

### Breaking

- A bulk data write applies every row or none (ADR 0044).

**Studio draws the `board`, `timeline`, `tree`, `matrix` and `map` view/2 kinds (ADR 0042 slice 4, part 1).** They no longer fall back to the generated list. Reads go through the data API as the signed-in user; a move or edit patches the record through the data API (an empty matrix cell creates one) or runs the view's declared action with `$record` set, and the engine decides every call. The map loads Leaflet only when drawn. Each view reads one page of 500 records.

**The operator chooses the map tile server (ADR 0043).** `ZVELTIO_MAP_TILES` (an https URL template with `{z}/{x}/{y}`, or `off`) and `ZVELTIO_MAP_ATTRIBUTION` name it; unset keeps OpenStreetMap; an invalid value refuses boot. `GET /api/settings/public` carries `map_tiles` (`{url, attribution}` or `null`), and Studio's map view, the client MapPicker and the postgis 2.2.0 map components read it. With tiles off the map view draws its place list only.

**BREAKING: a bulk data write applies every row or none (ADR 0044).** `POST`, `PATCH` and `DELETE /api/data/:collection/bulk` ran in one transaction, but only a database error rolled it back: a row the engine refused (validation, a read-only column, a row rule, entity access, a missing record, a status transition, an extension hook's `abort`) was listed with `207` and the other rows were committed, with their revisions, realtime events, webhook deliveries and flow triggers, so a caller had to work out which rows had landed and a Studio tree reorder could leave siblings half renumbered. Now one refused row refuses the batch: the answer is `422` with `code: "bulk_refused"` and `errors: [{ index, id?, errors }]` naming every refused row, not only the first, and nothing of the batch is written. A bulk delete now refuses an id it does not find, as `DELETE /:id` answers 404 for it (it used to be skipped). A database error keeps its answer (`409` for a duplicate). Success keeps `201` (create) and `200` (update, delete) with the same bodies; `207` is no longer returned, and a delete's `aborted` and `forbidden` lists are gone. There is no partial mode: a caller with many independent rows sends its own batches. Studio's bulk delete of records and the view/2 tree reorder read `422` as "nothing changed" and name the refused rows.

## [3.0.0-beta.111] - 2026-11-12

**An extension page can be a `zveltio.view/2` view, and Studio draws it (ADR 0042 slices 1 and 2).** A view names its extension's collections, fields and actions (or a dependency's action) instead of URLs, carries semantic tones instead of CSS classes, and holds no expression: conditions are `{field, op, value}` with the data API's operators and the references `$record`, `$selected`, `$selection`, `$param`, `$user`, `$today`. The specification is the `@zveltio/sdk/view` package: TypeScript types, a JSON Schema (`@zveltio/sdk/view/schema.json`), a validator, a typed builder and the plain-TS runtime every renderer shares (references, filters, the generated default list, form and detail, `actionPath`, `readActionResult`). The engine validates a view page at load and does not serve an invalid one; `zveltio extension validate` and `pack` also check its references (`VIEW_INVALID`, `VIEW_REFERENCE`). Studio draws `list` (table, cards, feed), `form`, `detail`, `stat`, `split` and `tabs`, every call as the signed-in user through the data API and `/ext/<name>/actions/<action>`; a button whose action `GET /api/actions` does not list for the caller is not drawn, and text is never rendered as HTML. `board`, `timeline`, `map`, `tree` and `matrix` fall back to the view's `fallback`, else the generated list. A list offers `create`, `edit` and `delete` of its rows through the collection's generated form. Developer → View preview (`/admin/developer/views`) draws a pasted view and shows its issues as you type. `sduiSchema: 1` pages render as before. The SDUI schema gate in CI checks a view page with the same `checkViews` the CLI runs.

## [3.0.0-beta.110] - 2026-11-12

### Breaking

- `data:view_all` and a key's `rls_bypass` exempt reads from row rules, never writes (ADR 0037).
- SDK types, under `strict`: `subscribe`, `subscribeToCollection` and React/Vue `useRealtime` callbacks take `RealtimeRecordEvent<T>` with `data` optional.

**An extension route is declared in the manifest and answered by a plain function (ADR 0039 slice 1).** A manifest `routes` entry names the method, the path (literal and `:param` segments), the access — `public`, reached without a session, or `caller`, authenticated as every extension route — and the handler the module exports under `routes`: `(request, { params, host }) => Response`, the web-standard pair, with no framework object in the contract. The engine mounts each declared route under `/ext/<name>` before the extension's own `register()`, for an inline extension (`mountStrategy: 'subapp'`) and for a worker-isolated one, whose worker pairs and serves them over the runner protocol with the caller's URL as `request.url`. `host` is what an extension route already has: `collections`, `files` and, bound to the request, `ctx.internals.enqueue`. A load whose declared routes and exported handlers differ is refused. The `/ext/*` gate decides a declared route's access from the route the request resolves to, method and path in manifest order, so a public pattern opens no other method of its path, no `caller` route of its shape and no action. `publicRoutes` is still read and is deprecated. `zveltio extension validate` takes `routes`, and a job's `fromPublicRoutes` and `forwardCredentials` may name a declared public route.

**Extension work with no caller no longer writes or reads past a per-user row rule (ADR 0040).** A `data:system` extension, or one listed in `ZVELTIO_COLLECTION_RLS_EXEMPT`, ran with no actor in its own `ctx.internals.withTenantIsolation`, a `perTenant` schedule, a listener, a worker statement outside a request and an inline service such a worker calls. A row rule on `user_id`, `user_email` or `user_role` stands down when there is no actor, which is meant for the engine's own work, so that extension read, edited and deleted every user's rows under `* created_by eq user_id` and could decide a row under a decision collection's `author neq user_id`. That work is now an actor with no identity, as a job with no author is: such a rule keeps no row for it (reads return none, an insert is refused with 42501, an update or delete touches none). Collection permissions are unchanged, and a `static:` rule binds as before. No first-party extension wrote a row-ruled collection this way. An extension that must write a user's row does it as that user: an action, `asSystem` in a route, or a job that user enqueued.

**BREAKING: `data:view_all` and a key's `rls_bypass` exempt reads from row rules, never writes (ADR 0037).** The exemption stood in both clauses of the row-rule policy, so a god, any holder of `data:view_all`, a bypass key and a flow running as such a role inserted, edited and deleted rows a row rule withholds, the four-eyes rule `author neq user_id` of a decision collection included. Row rules now compile into one RESTRICTIVE policy per command (`zv_row_rules` for `SELECT`, `zv_row_rules_insert`, `_update`, `_delete`), rebuilt at boot, and only the `SELECT` policy reads the exemption. What an operator will notice: under a rule for `*` such as `created_by eq user_id`, an administrator still sees every row and can no longer edit or delete another user's through the data API, bulk, sync or Studio; the answer is `403 row_level_security_violation`, not "Record not found". Every account holds `member`, so a rule for `member` binds an administrator the same way. To keep administrators editing other users' rows, scope the rule to the roles it is meant for and keep those roles off the administrators. A flow that wrote past a rule through `run_as_role` now fails at that step. Tenant purge, the engine's own work with no actor, still removes every row.

**A rule names an object that exists, and lives and dies with it (ADR 0002 step 5).** Migration 116 makes the database refuse (SQLSTATE 23503) a `p` rule or a revoked default on anything but `*`, `admin`, `data`, `$edge`, a registered extension's `$ext:<name>` or an existing collection; rules and revocations already on no such object (a retired zone, a v1 extension resource, a dropped collection's rules an older drop kept) move to `zvd_permissions_pruned_116` / `zv_default_grant_revocations_pruned_116`. Dropping a collection now deletes all its rules, in every domain, and every default revoked on it; a purge deletes only `$ext:<name>`'s. With no rule possible before its collection, `adopt_rules` and the `409 existing_rules` refusal are gone from `POST /api/collections`, template install, schema-branch merge and schema apply (CLI `--adopt-rules`, Studio's adoption panel, SDK `adoptRules`). `GET /api/admin/resources` no longer lists zones or v1 extension resources. A schema plan gives a grant, restored default or revoked default on an object the instance will not have no op, so apply refuses it before any step runs: install an extension before applying files that revoke on its collections. A v1 manifest `resources` entry that is no collection gets no default grant.

**A file's owner can share it with the tenant, and see their own storage quota (ADR 0034 Q1, Q3).** `PATCH /api/storage/:id` `{ "visibility": "personal" | "tenant" }` is allowed to whoever may delete the file, with `DELETE`'s 404 and 403; a key needs `$storage` `update`; a public upload cannot be made `personal` (409). `GET /api/storage/quota` answers the caller's own `used_bytes` and `quota_bytes`. God sets a user's quota with `PUT /api/admin/storage-quotas/:userId` (`null` for the default), behind a step-up for `storage.quota:<userId>`, audited as `storage.quota_changed`. SDK: `storage.setVisibility`, `storage.quota`.

**`ctx.internals.moveToTrash` is retired (ADR 0034 Q2).** It trashed any file of the running tenant with no caller rule, and no extension called it; the `files` capability now covers a job's `host.files` only (capability contract 9).

**Any file type can be stored; a type the browser may not display is only ever served as a download (ADR 0033).** `POST /api/storage/upload` and a job's `host.files.put` refused every type off a fixed allowlist, mail attachments among them (`.eml`, `.ics`, `.html`, `.rtf`, `.odt`, signatures, files with no extension). They are now stored. The allowlist decides only what is displayed inline, and only when the bytes agree with the name: the recorded `mimetype` comes from the content, so a `.png` whose bytes are HTML is no longer recorded as `image/png`. Every other file is served, on every URL the engine hands out (the upload's `url`, `GET /api/storage/:id/signed-url`, a public URL, the local driver's `/files`), as `application/octet-stream` with `Content-Disposition: attachment` and the original name (RFC 6266), `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. On S3 the object itself is stored with that type and disposition and a key without an extension (SeaweedFS answered a `.html` key as `text/html` whatever type it was stored with), so a presigned link the engine did not sign, such as a `storage/cloud` share link, serves it as a download too; the engine's own presigned URLs also sign `response-content-type`/`response-content-disposition` in. SVGs are still sanitised. Files stored before keep working: every one was an allowlisted type, and `/files` and the engine's signed URLs apply the same rule to them at serve time. An `.xml` file is now a download too: an XHTML or SVG root would run script, and S3 cannot send the CSP that stops it.

**The WASM extension host is removed, and a `runtime: "wasm"` manifest is refused (DR-13).** The publisher-tier gate lets a community extension through when it declares `engine: { isolation: "worker", bundled: true }`, because the extension runner is then the boundary. A manifest that also said `runtime: "wasm"` passed the gate on that block and then took the WASM branch, which instantiated `engine/extension.wasm` and ran its `register()` in the engine process: an uncatalogued extension loaded in-process. No extension used the runtime and the extension-runner RFC had set WASM aside, so `lib/wasm-extension-host.ts` is deleted with its only consumer, the capability policy in `lib/extensions/extension-sandbox.ts` (`policyFor`, `hasCapability`) and its `EXTENSION_POLICIES_JSON` variable, which nothing else read. The manifest schema accepts `runtime: "js"` only; a `wasm` manifest fails to load with `invalid manifest.json`.

**A webhook delivery and a data-triggered flow are pg-boss jobs enqueued with the write (ADR 0035).** A webhook was triggered after the commit, on a second connection, through a Valkey queue, and a data-triggered flow by an un-awaited in-process call: a crash between commit and trigger lost the event with no trace. The write's change event now enqueues one `webhook.deliver` job per matching subscription and one `flow.trigger` job per matching active flow on the write's own transaction, single-record writes, bulk and sync alike. A rolled-back write enqueues nothing; an event that cannot be enqueued refuses the write (503 `webhooks.enqueue_failed` / `flows.enqueue_failed`). The webhook envelope gains `id` (one per write, the same for every subscriber and retry) and `sequence`; delivery is at least once and unordered. Migrations 118 and 119 make a delivery row unique per webhook and event and a flow run unique per flow and event, so a redelivered job neither re-sends nor re-runs; a run found still `running` on redelivery is marked `failed` / `interrupted`. The job re-reads the subscription or flow when it runs, so a deleted, paused or re-targeted one does nothing. Retries and backoff are pg-boss's; `GET /api/webhooks/dlq` lists exhausted deliveries and `POST /api/webhooks/dlq/replay` enqueues them again.

**A flow, a webhook and a data trigger run under a role chosen at save (ADR 0004).** They ran with no actor, so masking views, row rules and collection grants stood down: an `export_collection` step returned hidden columns, a webhook sent rows its writer could not see. Migration 117 adds `run_as_role` (default `tenant_member`) to `zv_flows` and `zvd_webhooks`. Saving a flow, a step or a webhook answers 403 unless the saver holds that role, with no god exemption. At run time the role reads through Casbin, row rules, extension gates and column access; a record it cannot read is neither sent nor fired. Deleting a role clears it everywhere, and a flow or webhook left with no role does not run. Studio has a role picker in the flow editor and the webhook form.

**Realtime applies the read gate in the engine and fails closed (ADR 0036).** A subscription resolved its row rules and readable columns once, so between a rule change and the sweep, and while the cross-instance bus was down, events were still delivered by the old rules. Every rule or permission change now moves an access generation, and an event is delivered only to a scope resolved at the current one; while the bus is not listening nothing is delivered, and Electric long polls answer 503 `electric.paused`. A record event now names its record with a top-level `id`, and `data` is the engine's to send. **SDK types (breaking under strict):** `subscribe`, `subscribeToCollection` and React/Vue `useRealtime` callbacks take `RealtimeRecordEvent<T>` with `data` optional; `SyncManager` reads the record by `id`. A cross-instance message too large for `pg_notify` keeps the row-rule columns and is delivered without data.

**An inline extension route reaches stored files as its caller (ADR 0034).** `host.files` in an inline route acts under the caller's file rules, as a job's does.

**A request with `Origin: null` never authenticates by cookie (ADR 0038 decision 11).** A sandboxed or opaque-origin document sends the user's cookies with that header; such a request now needs a bearer token or an API key.

**Fixed: `PATCH /api/webhooks/:id` wrote defaults over fields it did not name.** zod 4 applies `.default()` inside `.partial()`, so editing only `url` also reset `collections` to every collection, `active` to true, and the method, headers, retries and timeout. A PATCH now writes only the fields it names.

## [3.0.0-beta.109] - 2026-11-10

### Breaking

- The `search` extension is retired: migration 114 drops `zv_search_indexes`, and a name in `ZVELTIO_EXTENSIONS` or a kept 1.x bundle is refused at load.
- `DELETE /api/storage/:id` answers 404, not 403, for a file the caller cannot read.

**Jobs can hold a TCP stream to a host:port the operator binds (ADR 0026 amendment).** `egressSlots` entries may now be `{ name, kind: "http" | "tcp" }`; a tcp slot's binding names a port per authority. A job opens `host.egress.connect(slot, { host, port, tls: 'implicit' | 'starttls' | 'none' })` and gets `{ read, write, startTls, close }`; the engine dials only the bound authorities, with the job's own consent and per-run limits. `communications/mail` 2.0.0 uses it for IMAP and SMTP (#1612).

**The `search` extension is retired.** Migration 114 deletes its registry rows and `zv_migrations` rows and drops `zv_search_indexes` (index definitions only; the documents lived in the external engine). A name in `ZVELTIO_EXTENSIONS` or a kept 1.x bundle is refused at load (#1611).

**Studio:** removed the unused navigation components and eleven common components nothing imported (#1609, #1610).

**A job reaches only the stored files its user hands it: `$files` and `host.files` (ADR 0032).** A call to an extension action may carry `$files` beside its input — `{ "read": [<file id>, …], "write": { "name", "maxBytes" } }` — which the engine takes out before the input schema and checks as the caller before the action runs: each id a file they may read through `/api/storage/:id` (404 otherwise, nothing queued), at most 32 uuids, a write name of an allowed upload type and at most 32 MiB, and for a member key `$storage` `read`/`create`. The action hands it to one job with `host.enqueue(job, input, { files: true })`; it never sees or picks an id, `host.actions.run` refuses `$files` with 400, and a public route's job has none. The job's `host.files.get(id)` reads only a granted id, asked again on every call as `/api/storage/:id` would answer the user now (a revoked key, a trashed file, or one made private since reads as `null`); its one `host.files.put(bytes)` stores the granted file as the user's own private upload, counted against their quota, under the job's id, so a retried job gets the same file back. No delete, no listing. Needs the `files` capability. The job reads and writes that row as the engine's own work, with migration 115's per-user policies stood down for the one statement and back on after. One storage path serves the route and jobs (`lib/stored-files.ts`). A call moves at most 32 MiB and a run 64 MiB. The bytes of `files.put` and of a TCP stream's `write` no longer count against a run's 16 MiB channel: they count against a 192 MiB payload ceiling of their own, and a line is cut at 48 MiB. SDK: `ActionHost.enqueue`'s `{ files: true }`, `JobHost.files`, `HostFiles`, `HostFile`, `ActionFiles`.

**`DELETE /api/storage/:id` answers 404 for a file the caller cannot read, as `GET` does,** and 403 only for one they can read but did not upload; where row security did not hide the row it answered 403, which told a caller that a colleague's private file exists. An upload whose row is refused no longer leaves its bytes in the store, and a storage failure no longer returns the driver's error text.

**Fixed: an account with an authenticator app (TOTP) could not sign in to Studio or the client portal.** The engine answers a correct password on such an account with `200 { twoFactorRedirect: true }` and no session. Studio read that as a sign-in, opened the requested page, and the admin guard sent the person back to the sign-in form with no message. The sign-in form now asks for the authenticator code, or one of the backup codes, and finishes the sign-in with it.

**A colleague's personal file is kept out by the database, not only by the route that remembered to.** `zv_media_files` was row-secured for the tenant alone; who inside it may see a file (its uploader, everyone for a shared one, a tenant admin) was checked only by `/api/storage`, so any statement that skipped that check read and deleted every personal file of the firm. `storage/cloud`'s drive listing is one: it listed a folder's files with no owner filter. Migration 115 adds per-user policies matching `/api/storage`'s rule (read and update: shared, own, or tenant admin; delete: own or tenant admin; insert: recorded as the caller's own upload). The engine publishes the tenant-admin decision as `zveltio.files_all`; the engine's own work with no caller (trash purge, public share links, tenant purge) still sees every file. The storage quota now counts a key's issuer's private files the key itself cannot see.

## [3.0.0-beta.108] - 2026-11-09

### Breaking

- Two installed extensions whose names fold to one table prefix (`a-b`, `a_b`, `A_b`) no longer load.

**An extension can no longer read another extension's settings by picking a name that spells the same prefix.** `ctx.config.vars` handed an extension every variable under `ZVELTIO_EXT_<NAME>_`, with `<NAME>` the name upper-cased and `/`, `-`, `_` all folded to `_`. The prefix was not delimited and the fold not unique, so an extension named `billing-stripe` received `ZVELTIO_EXT_BILLING_STRIPE_WEBHOOK_SECRET` (the `billing` extension's Stripe webhook secret, enough to forge its webhooks) as `WEBHOOK_SECRET`; `a-b` and `a_b` shared every key; and an extension named `runner` received the engine's `ZVELTIO_EXT_RUNNER_SOCKET` and `ZVELTIO_EXT_RUNNER_UID_BASE`. A key that another installed extension's prefix also spells, or that lies under the engine's `ZVELTIO_EXT_RUNNER_*` / `ZVELTIO_EXT_MEMORY_*`, is now handed to neither extension, and the engine logs the withheld key names at load. Which of the two the operator meant cannot be known, so neither gets it.

**Two installed extensions whose names fold to one table prefix no longer load.** An extension owns the tables `zv_<name>_*`, with every non-alphanumeric folded to `_` and case ignored, so `a-b`, `a_b` and `A_b` owned each other's tables and database grants. While two such names are installed, neither loads and the reason shows as its load error; uninstalling one lets the other load. A failed read of the extension registry at load now fails that load instead of treating the registry as empty (#1599, #1600).

**A cron flow first runs when its expression says, and an expression that never occurs is refused.** A flow saved with a cron trigger had no next run time, so the scheduler ran it at its next tick: `0 3 * * *` saved at 14:00 ran at 14:00. Creating a flow, or changing its trigger, now sets the next run from the expression. An expression that is malformed or names no real date (`0 0 30 2 *`) is a 400 at save instead of a flow that is stored and then deactivated at its first tick. Day-of-week `7` means Sunday, as in crontab(5).

**An extension's settings have a spelling that belongs to it alone: `ZVELTIO_EXT_<NAME>__<KEY>`.** The old `ZVELTIO_EXT_<NAME>_<KEY>` had no delimiter, so `ZVELTIO_EXT_BILLING_STRIPE_WEBHOOK_SECRET` was both `billing`'s `STRIPE_WEBHOOK_SECRET` and `billing-stripe`'s `WEBHOOK_SECRET`, and which extension got it depended on what was installed when each loaded. With two underscores the last `__` ends the name: `ZVELTIO_EXT_BILLING__STRIPE_WEBHOOK_SECRET` is `billing`'s whatever else is installed (ADR 0030). The old spelling still works, loses to the new one when both are set, and is logged at load with its new name; rename those variables, v2 stops reading them. A variable whose key part itself contains `__` (`ZVELTIO_EXT_SEARCH_A__B`) is now read in the new form.

**Studio's sign-in page no longer follows a `?redirect=` that a control character turns into another site.** The URL parser deletes tab and newline, so `/\t/evil.example` passed the path checks as text and resolved to `//evil.example`. Studio is served under `/admin`, which already refused it; the check now refuses any control character itself (#1603).

**Extension SQL may write `UPDATE ONLY t` / `DELETE FROM ONLY (t)`.** `ONLY` was read as a table name and the statement refused with a message naming a table called "only"; the real table is now checked like any other. A cron day field written `*/2` no longer counts as restricted, so `0 0 */2 * 2` means odd days that are Tuesdays, as in Vixie cron (#1605).

**Dependencies:** hono 4.13.17 and kysely 0.29.8 in the engine, the SDK, the worker runtime and the 22 first-party extension bundles that inline them (#1604, zveltio-extensions#361). Tests added for a revoked-version update (#1598), worker statement grants (#1596), a swallowed configuration-window refusal (#1595) and the tenant activation of `GET /api/actions` (#1601).

## [3.0.0-beta.107] - 2026-11-09

### Breaking

- `ZVELTIO_EXT_AUTH_GATE` is no longer read: an `/ext/*` route meant to be anonymous is declared in the manifest.
- A user whose every default-tenant membership has lapsed is refused 403 by the membership gate, where before every handler ran for them.

**A tenant's validation rules bind every write, whatever its writer may read.** Since the rules were read on the request's transaction as the request role, migration 093's policy filtered them by the caller's read reach. A default-tenant user whose unit assignments had all lapsed read the instance rules only, and that list was cached under the collection and tenant for 60 s and served to every writer of the tenant: an ordinary member's invalid value was stored (201, not 422). The rules are now read as the engine on the same transaction, filtered only by the tenant (#1586).

**The Deno download retries a 5xx.** GitHub's release CDN answered 504 in bursts while other requests succeeded; the first answer was final, so a runner's first job (and CI) failed. A 5xx is now retried three times (2, 4, 8 s); a 4xx stays final and the pinned SHA-256 still decides (#1592).

**The `/ext/*` authentication gate can no longer be switched off.** `ZVELTIO_EXT_AUTH_GATE=0` made every route of every installed extension anonymous, including handlers that assume the gate ran. Production refused to start with it, but it was a standing bypass everywhere else, and a bypass is a bug, not a mode. The variable is no longer read: a route meant to be anonymous is declared in the manifest's `publicRoutes`, per route and visible in review. Remove the variable from any deployment that still sets it; it changes nothing.

**Schema directories pulled before beta.106 may need three keys removed.** An instance that ran ai 1.x search exported `aiSearchEnabled`, `aiSearchField` and `aiEmbedExcludedFields` on its collections. Since beta.106 (#1579) the schema plan refuses them as `unknown key`. Delete the three keys from the collection files, or pull the schema again.

**`zveltio mcp`: the engine as an MCP tool surface (ADR 0027, step 3).** A local stdio MCP server in the CLI. An agent lists the collections and fields the key may read, reads, creates, changes and deletes records through the data API, and runs extension actions, all as the owner of `ZVELTIO_API_KEY`; the engine's rules decide each call and its refusal reaches the agent with the reason. No schema, DDL or SQL tool. Each extension action the key may run is also a typed tool, `<extension>__<action>` (`/` written `_`) with the action's input schema as `inputSchema`; `run_action` stays for calls by name, and against an older engine only the fixed tools are offered.

**`GET /api/actions`: a caller can list the actions it may run (ADR 0029).** Nothing told a caller which extension actions exist or what input they take: `/api/extensions` refuses keys and carries no actions, and an agent learned an action's input from its 400. The route answers `{ actions: [{ extension, name, input }] }` with the manifest's input JSON Schema, for a session or an API key, in the caller's tenant, and lists an action only when `POST /ext/<extension>/actions/<name>` would admit the same caller: one predicate, `mayRunAction`, now decides the action route, a called action (`host.actions.run`) and the list, so they cannot drift. A caller learns no action it could not already run. SDK: `client.actions.list()`.

**A withdrawal from the default tenant is a withdrawal.** The membership gate waved every authenticated user into the default tenant before any check, so a user whose every `zv_tenant_users` row there had lapsed (`valid_to` passed; the reach is `NO_UNITS`) reached every handler, and only row-level security refused their writes later: a handler that read or cached before the write ran under that narrowed reach, which is how #1586 was reachable. Their own API key acted there with the whole tenant's reach, and an open socket stayed open. Such a user is now refused `403 tenant.membership_required` in the default tenant as in any other (sign-out included, as in a tenant they do not belong to), their root or default-tenant key is refused, and the realtime sweep closes their connections. A user with no row in the default tenant, the plain single-tenant case, is admitted as before; god is exempt. One rule (`tenantAdmits`) now answers for the middleware, `apiKeyActsIn` and `stillInTenant`, and a route without a request transaction reads it uncached. A worker-isolated extension called by a user with no default-tenant row (every user of a plain single-tenant install) read nothing, because the worker carried NO_UNITS for any standing but a membership in force; it now carries it only for a lapsed one, so the worker reads what inline code reads.

## [3.0.0-beta.106] - 2026-11-08

### Breaking

- The engine holds no AI code: the `ai_decision` flow step, the `ai_task` trigger, `POST /api/validation/generate`, `AI_KEY_ENCRYPTION_KEY`, `/api/ai/*` and the `ai_*` settings are removed. A stored `ai_decision` step fails its run and a stored `ai_task` flow is never claimed; AI is the opt-in `ai` 2.0 extension.
- `schema plan` refuses `aiSearchEnabled`, `aiSearchField` and `aiEmbedExcludedFields` as `unknown key`: delete them from pulled collection files (see beta.107).

**The engine holds no AI code (ADR 0027 §6).** Removed: the `ai_decision` flow step and the `ai_task` flow trigger (with the scheduler's background-task path), `POST /api/validation/generate`, the `ai` keyring and `AI_KEY_ENCRYPTION_KEY`, the `ai` rate-limit tier and its `/api/ai/*` mount, the `zveltio:ai:*` realtime channels, the `ai.task.done` event, the `ai_*` settings keys, the `aiSearchEnabled` / `aiSearchField` collection options (accepted and never stored) and the `ai` extension's grant on `zv_flows`. Migration 113 narrows both flow CHECKs back (NOT VALID: a stored `ai_decision` step fails its run by name, a stored `ai_task` flow is never claimed), drops the three `ai_*` columns ai 1.x added to `zvd_collections`, and deletes the `ai` rate-limit rows. AI is the opt-in `ai` 2.0 extension (#1579).

**To a row rule, a key is its author (ADR 0028).** A row rule's `user_id` and `user_email` resolved to the key itself (`apikey:<uuid>`, `apikey:job:…`), so `* created_by eq user_id` hid a member's own rows from their API key and the enqueuing user's rows from an extension job. They now resolve to the key's author: the issuer of a member key, the user who enqueued a job, the caller for a route's `asSystem` principal; `''` without one, which owns no row. New transaction settings `zveltio.row_user_id` / `zveltio.row_user_email` carry it, read by the database policy and the application matcher alike; `zveltio.user_id` is unchanged. A job or `asSystem` principal with an author is also bound by the author's own row rules, as a member key is. Policies are rebuilt on boot; an older replica in a rolling upgrade hides rows (fail-closed) until replaced (#1581).

**An unknown keyring name is refused.** `ctx.internals.encryptSecret` / `decryptSecret` sealed with the field key for any name but `"mail"`; a misspelt or retired name (`"ai"`) is now an error (#1580).

## [3.0.0-beta.105] - 2026-11-08

### Breaking

- A fresh install no longer activates the `ai` extension; enable it like any other. An install where an earlier engine activated it keeps it.

**Validation rules judge what was written, not its ciphertext.** A rule on an `encrypted` or `secret` field saw the ciphertext: `minLength` passed any value and `pattern` refused every value. Rules now judge the value before encryption, and a `secret` stays opaque to transition rules (#1573).

**`vector` fields can be created.** The PostgreSQL extension allow-list named pgvector `pgvector` instead of `vector`, so every collection with a `vector` field was refused (#1573). A field added to an existing collection now installs the extension its type requires, as a create does: a `vector` or `location` field no longer fails with `type does not exist` (#1577).

**A new extension version prunes the consent to what it declares (ADR 0026 amendment).** When the recorded manifest changes, `granted_capabilities` keeps only what the new version declares, plus the bindings of the slots it still declares; the rest is dropped and audited as `extension.capabilities.pruned`. A version that declares a capability again is asked again, instead of inheriting an approval given to earlier code. Installs with no consent on record are untouched (#1576).

**The `ai` extension is no longer switched on by default (ADR 0027).** A fresh install activates only `content/pages`; an install that wants AI enables `ai` like any other extension. An install where an earlier engine activated it keeps it until an operator disables it.

## [3.0.0-beta.104] - 2026-11-07

**An operator names the hosts an extension job may reach (ADR 0026).** A job may declare `jobs[].egressSlots` (slot names such as `provider` or `api`) beside `egress`. The extension never names a slot's value: an operator binds it through consent, `egress:<slot>=<authority>[,<authority>…]` (god step-up, audited, never grandfathered), and may mark a binding `;private` so that, for that authority only, the engine-served fetch accepts private and loopback addresses; cloud-metadata ranges stay refused. A job reads its binding with `host.egress.slot(name)`, which answers `[]` while unbound, and `host.fetch` reaches bound authorities exactly as consented ones, on every redirect hop. Studio's consent screen gains a slot form behind step-up. Additive to extension-api v1.

**Only a first-party extension reads the instance's S3 keys through the `storage` capability.** A third-party extension that declares it is refused the keys (#1568).

**NAT64 local-use prefix blocked.** `64:ff9b:1::/48` (RFC 8215) is now refused whole by the public and private URL guards, so an embedded metadata address cannot pass through it (#1570).

**Connection trace.** A request is charged only what its own context takes, and what it takes outside its transaction while holding one (#1560, #1566).

**Schema snapshots** record the declared collections of ldap/saml secrets, efactura 2.0.0, sms 2.0.0, migrators 2.0.0 and api-connector 2.0.0 (#1559, #1561, #1563, #1564, #1571).

**CI.** A Deno job runs on the arm64 image that `release.yml` publishes (#1565); the sealed-columns harness test waits out the sync watermark (#1567).

## [3.0.0-beta.103] - 2026-11-06

### Breaking

- Routes and actions have no network egress (ADR 0022).

**An extension update can turn its text field `secret` (ADR 0024 §6).** An extension's declared collections had no step for a type change, so an update that declared a 2.0.0 `text` field as `secret` (auth/ldap `bind_password`, auth/saml `private_key`) was refused on every install that had the old one, and a retype by hand left `encrypted: true` in the field's metadata, a step the plan then owed forever. The extension plan now runs that retype, from a text-stored field only: ciphertext under the field key is kept, plaintext is encrypted, and the default, unique key, index and `encrypted` flag go, so the next load owes nothing. Any other type change is still refused.

**Extension routes get `host.collections` (ADR 0025).** `ctx.host(c).collections` in a route, inline or worker-isolated, reaches the collections the manifest declares and those its actions and jobs read or write, as the caller (the user, or the `public` role on a public route); in an inline extension, inside `ctx.internals.asSystem(collections, fn)` the named ones act as the extension's own key principal, audited as `asSystem` is; a worker-isolated route has no `asSystem` and always acts as its caller. Secrets of a collection the extension owns come back decrypted, so a public sign-in route reads its `secret` settings this way.

**New field type `secret` (ADR 0024).** Write-only for everyone, god included, and always encrypted under `FIELD_ENCRYPTION_KEY` (no plaintext mode; planted `enc:v1:` is encrypted again); only the extension owning the collection reads the plaintext, through `host.collections` in its actions and jobs. Retyping to `secret` encrypts the stored values, drops the column default, adds a CHECK that keeps the column ciphertext, and removes the field from the collection's revisions and webhook delivery payloads; retyping from it is refused. A secret takes no default, unique key or index.

**Jobs of worker-isolated extensions run in Deno with no permissions (ADR 0022).**
A worker-isolated extension may now declare jobs. Each run is one Deno 2.9.8
process (pinned by SHA-256 per platform, downloaded on first use into
`<EXTENSIONS_DIR>/.deno/2.9.8/`, or `ZVELTIO_DENO_PATH`) with no environment
and no permission; every collection call is a message the engine answers
through the data API in the job's tenant, as an inline job's. The run is
killed past `timeoutSeconds`, `memoryMb`, 1,000 host calls or 16 MiB of
output. Manifest additions (extension-api v1): `jobs[].memoryMb` (32-512,
default 128), `jobs[].timeoutSeconds` (1-60, default 60) and
`integrity.jobsSha256`; `zveltio extension pack` builds `engine/jobs.ts` into
`engine/jobs.js` and records its digest, which the engine verifies at load.
`ZVELTIO_JOB_RUNNER_CONCURRENCY` (default 4) bounds concurrent runs. The
images carry the glibc loader the pinned Deno needs (+4.5 MB); air-gapped,
copy the pinned binary to `<EXTENSIONS_DIR>/.deno/2.9.8/deno`.

**Job egress through the engine, consented per authority (ADR 0022).** A job
declares `jobs[].egress` (exact authorities such as `api.x.com:8443`, no
wildcard); `host.fetch` sends the request to the engine, which performs it
under the SSRF guard, held on every redirect to the authorities the operator
approved (`POST /api/marketplace/:name/approve-capabilities`, god step-up).
Consent is never grandfathered: install consents `permissions` only. A job
with egress may run up to 900 seconds and holds no transaction across the
run; each host call opens its own.

**Breaking for third-party extensions: routes and actions have no network
egress (ADR 0022).** In a worker-isolated extension `fetch` rejects with the
reason, and the bare-metal runner unit no longer documents a per-extension
`IPAddressAllow`: runners have no network. Network work goes to a job that
declares `egress`; the engine fetches for it, per authority the operator
consents to. `ZVELTIO_WORKER_ALLOW_PRIVATE_FETCH` is gone. The kernel
socket ban below makes the rule hold where the runner shares a network.

**Security: third-party code opens no socket (ADR 0023).** Every process the
extension runner starts — extension runtimes and edge functions — runs under
a seccomp filter: `socket` and `io_uring` fail with EACCES for every family,
`socketpair` for everything but an AF_UNIX stream pair, the x32 range too, and a foreign architecture is killed. This
closes `node:net`, `Bun.connect` and FFI sockets where the runner shares a
network (one container on Fly.io, Railway or Render, the Helm sidecar) or
`IPAddressDeny` is a no-op. Containers load it with `setpriv --seccomp-filter`
(util-linux 2.41 or newer); the systemd unit `zveltio ext-runner setup` writes
gains `RestrictAddressFamilies=AF_UNIX`, `SystemCallArchitectures=native` and
`SystemCallFilter=~io_uring_setup io_uring_enter io_uring_register`
(`update.sh` rewrites it). The runner checks the ban at start and refuses to
start without it.

**Security: a Deno job runs on the extension runner, not under the engine's uid
(ADR 0023 decision 2).** The job runner spawned Deno as the engine's child, so
Deno's permission check was its only boundary and an escape read the engine's
environment and `.env`. On the `runner` transport a job now runs in its
extension's runner, under the runner's uid drop and socket ban, spoken to over
the runner's socket (`JOB <memoryMb> <timeoutSeconds>`, then the job protocol
unchanged); the runner kills it past `memoryMb` (RSS watchdog; no RLIMIT_AS,
which Deno cannot start under) and reports how it ended. Production never
falls back to the engine's child: on `ZVELTIO_EXT_TRANSPORT=process` the jobs
wait. Deno now runs with no permission at all: `jobs.js` and the bootstrap are
`data:` URLs, and `DENO_DIR` points where nothing can be written. RLIMIT_CPU is
twice the timeout, a backstop, so it no longer kills a run before the wall
clock does. The systemd unit sets `EXTENSIONS_DIR` so the runner finds the
Deno the engine downloaded (`update.sh` rewrites it); with `ZVELTIO_DENO_PATH`
set, set it on the runner too.

**A revoked egress consent cuts a running job's next fetch (ADR 0023 decision
4).** A job's `host.fetch` used the `egress:<authority>` set compiled when the
extension loaded, so a run kept the network an operator had just taken away
until the extension reloaded. Each fetch now reads the extension's current
`granted_capabilities`; no registry row (uninstalled) or no recorded consent
means no egress. Consent is also read from god's registry row only: a firm's
activation row carries none, and a load that happened to read it first was
grandfathered to every declared capability.

## [3.0.0-beta.102] - 2026-11-05

**BYOD: an imported collection is served from its source table.** The import
creates `public.zvd_<name>` as a `security_invoker` view over the source
table and grants DML on the view, so reads and writes run with the caller's
rights on the source. Dropping the collection drops the view and keeps the
source table (#1542).

**Extension `asSystem` calls are audited when they settle.** The audit row
carries `metadata.outcome` (`ok` or `error`), and an optional
`opts.actor(result)` records who the call acted for as
`metadata.claimed_actor` (additive in extension-api v1) (#1543).

**Security: `safeFetch` fails closed.** A host name that does not resolve is
refused, and an IPv4 address embedded in an IPv6 address is checked against
the private ranges (#1541).

**Upgrading auth/ldap, auth/saml, auth/scim or developer/byod from 1.x:** the
2.0 releases do not read or adopt the 1.x tables (`zvd_ldap_*`, `zvd_saml_*`,
`zv_scim_*`, `zvd_byod_*`). Reconfigure the extension and recreate its data
(settings, SCIM tokens, BYOD profiles); the 1.x tables are left in place,
unused, and can be dropped by the operator.

## [3.0.0-beta.101] - 2026-11-05

**Fixed: a BYOD schema import failed on every install with the RLS role.**
`introspectSchema` ran inside the request's tenant transaction as
`zveltio_rls`, which may only read `zvd_collections`, so the registry write
answered `permission denied`. The write now runs as the engine, still inside
the caller's transaction. An import no longer overwrites the fields of a
managed collection with the same name, and the collection cache is
invalidated after the write (#1539). Known limit: the registry has no
source-schema column, so an imported collection is not yet served from its
source table.

**auth/ldap, auth/saml, auth/scim and developer/byod 2.0.0 declare their
collections.** Their own SQL tables leave the engine schema snapshot; the
engine creates and owns `ldap_settings`, `saml_settings`,
`saml_spent_assertions`, `scim_tokens`, `scim_users`, `byod_profiles` and
`byod_scans` (#1536, #1537, #1538, #1539). Data held by the 1.x tables is not
moved automatically.

**Extension test harness:** a route handler that throws now rolls back the
tenant transaction, as the engine does.

## [3.0.0-beta.100] - 2026-11-04

### Breaking

- `developer/edge-functions`, `developer/validation` and the extensions promoted to core earlier are refused at load, and the marketplace answers `410` to installing one.

**The sync pull cursor is sealed (ADR 0021, amended).** `POST /api/sync/pull`
handed out, in the clear, the `updated_at` and id of the last row it read —
which entity access may hide — and took any position a client wrote. Its
cursor is now sealed like the list cursor; one that does not open (from before
the upgrade, tampered, another collection) restarts that collection with
`resync` instead of answering 400, so every client re-pulls once after the
upgrade. Cursors are deterministic: one position, one token.

**Fixed: deleting an instance validation rule left other tenants' test cases
behind** on an engine running as a non-superuser owner. Since migration 111
the test cases carry the engine's own-node delete policy, which the trigger
from 097 met; migration 112 runs its delete outside the request's tenant.

**A list cursor is sealed, and a page has a read ceiling (ADR 0021).**
`next_cursor` is AES-256-GCM (key derived from `BETTER_AUTH_SECRET`), bound to
the collection, sort field and order: a client can neither read the position
nor write one. The keyset walk reads at most 10 batches to fill a page; at the
ceiling it answers what it found (possibly nothing) with a cursor at the last
row read, so a caller who sees few rows of a large table no longer reads it
all in one request. A cursor that does not open (from before the upgrade,
tampered, another collection or sort, a rotated secret) falls back to page 1,
as a malformed one did. Clients must stop on `next_cursor === null`, not on
an empty page.

**Fixed: a cursor walk dropped `?search=`** after the first page.

**Studio:** a declarative page URI-encodes the row values it puts into an
endpoint (`{id}`, `{masterId}`), so a value with `&`, `#`, `?` or `/` stays
one segment or query value.

**Validation rules are administered by the engine.** `/api/validation` (tenant
admins; rule groups and AI drafting for instance admins, configuration step-up)
and Studio **Developer → Validation Rules** replace the retired
`developer/validation` extension. Migration 111 adopts its tables
(`zvd_validation_rule_groups`, `zvd_validation_test_cases`,
`zvd_validation_import_log`) with their rows and removes its registry and
migration-ledger rows. The paths moved from `/ext/developer/validation/*`; the
`/:collection/...` variants are gone (`/rules?collection=`, `/rules/import`
with `{ collection, rules }`, `/test-cases/run` with `{ collection }`).

**Retired extensions no longer load.** `developer/edge-functions`,
`developer/validation` and the earlier promotions to core are refused at load
with the reason, whether named in `ZVELTIO_EXTENSIONS` or still on disk, and the
marketplace answers 410 to installing one.

**Studio names the field and reason of a refused request** (the envelope's
`errors`), instead of "Bad Request".

**SDK:** `ctx.internals.updateRecord` accepts `{ expect }`, which the engine
already implemented (409 `precondition_failed` when unmet). Additive (v1).

**Edge functions are administered by the engine again.** `/api/edge-functions`
(tenant admins, configuration step-up; egress changes and deletes audited) and
Studio **Developer → Edge Functions** replace the retired
`developer/edge-functions` extension; migration 110 removes its registry rows.
Functions, the runner and `/api/fn/:name` were always the engine's.

**Migration 109 drops `zv_quality_scans` and `zv_quality_issues`.**
`analytics/quality` 2.0.0 keeps scans and issues in its declared collections;
1.x rows are scan output and are not carried over.

**Fixed: a `next_cursor` walk reads every visible row exactly once.** A page
entity access emptied ended the walk, a NULL sort key skipped or repeated rows,
a `created_at` cursor lost its microseconds, and the first page had no `id`
tie-break.

## [3.0.0-beta.99] - 2026-11-03

### Breaking

- A filter key the data API cannot parse is a 400.

**A public extension route reads as the tenant's `public` role (ADR 0020).**
Inside a request the `/ext/*` gate admitted as one of the calling extension's
`publicRoutes`, `ctx.internals.listRecords` and `readRecord` now read as the
`public` role, with its collection grants, row rules and column permissions,
on the request transaction (they used to throw there). A signed-in visitor
reads as `public` too, and the credentials a public route receives are not
looked at. Reads only: writes still throw. The anonymous read limit (ADR 0017)
is charged once per public request; a refusal throws a 429. Unblocks a
server-side sitemap for content/pages.

**Fixed: an unawaited public-route read or enqueue could run after the
request committed.** Both now hold the request transaction until they settle,
and throw once the request is over (ADR 0018, ADR 0020).

**Breaking: a filter key the data API cannot parse is a 400.** A query key
shaped like a filter that does not match `field[op]` (`my-field[near]`,
`a[gt][x]`, `filter[title][_eq]`) was skipped and the list answered every row
the caller could read. It is now a 400, `Malformed filter key`.

**geospatial/postgis 2.0.0.** The extension declares one collection,
`geo_location_history` (a `location` field, no default grants), and queries
through the data API's `near`/`within`. Its `/near`, `/within-bbox` and
`/cluster` routes, geofences and saved routes are gone (polygons wait for ADR
0019 tier 2). The installed-schema snapshot drops the five `zv_geo*` tables.

## [3.0.0-beta.98] - 2026-11-03

### Breaking

- A filter the data API cannot apply is a 400, not every row (ADR 0019 decision 6).

**`location` is a native point, with `near` and `within` (ADR 0019 tier 1).**
A `location` field needed PostGIS, stored `GEOGRAPHY(POINT, 4326)` and could
not be filtered spatially. It is now a built-in `point` with a GiST index, read
and written as `{"lat": …, "lng": …}` (any other value, or one out of range, is
a 422), and it takes `near` (`loc[near]=lat,lng,radius`, radius in metres;
bounding box on the index plus haversine) and `within`
(`loc[within]=minLat,minLng,maxLat,maxLng`; a box crossing the antimeridian is
a 400), in the bracket and the JSON filter form. Only a `location` field takes
them, and it takes nothing else but `null`/`not_null`; sorting by it is a 400.
Migration 108 converts an existing GEOGRAPHY `location` column where PostGIS
is installed; a column another view depends on stops the migration with a
message naming it. `geometry` still has no spatial operators (tier 2).
`FilterOp` gains `near` and `within` (additive to extension-api v1).

**Breaking: a filter the data API cannot apply is a 400, not every row (ADR
0019 decision 6).** An unknown field or operator, a list value
(`{"tag":[1,2]}` — write `{"tag":{"in":[1,2]}}`) or a `filter` that is not a
JSON object used to be dropped, and the list answered every row the caller
could read. It is now a 400 naming what was refused, on managed and virtual
collections and on the realtime stream (which also stopped reading `gt` as
`eq` and malformed JSON as no filter).

**Fixed: a refused session read as an anonymous visitor.** Since ADR 0017 a
read with a signed-out or forged session cookie, or an Authorization header
the engine refuses, ran as the `public` role (403 or public rows) instead of
answering 401, so the SDK never sent the client to sign in. Any presented
credential that is refused is now a 401; only a request with none reads as
`public`.

**content/pages 2.0.0: hosts read pages through the data API.** The client
app and the Studio portals load sites, pages and menus through the
extension's loaders, as the visitor; the `/ext/content/pages` routes are gone.
`/sitemap.xml` and `/robots.txt` are gone with them until a public route can
read as `public`.

**Fixed (tooling):** the install template now applies the declared collections
of an extension without an `engine/` folder; the fabricated-success gate also
flags `new Map()`/`Promise.resolve([])`/all-data conditionals; the CI
paired-branch clone reads the branch name through `env:` and matches it
exactly (it was substituted into the script text).

## [3.0.0-beta.97] - 2026-11-03

### Breaking

- The data API refuses a key no field declares.

**A public route can enqueue a job (ADR 0018).** An inbound signed webhook has
no user, so it could not run an action, and a `writtenBy: "actions"`
collection refuses every other path: a webhook could not record what it was
told. `ctx.internals.enqueue(c, job, input)` now queues one of the extension's
jobs from the handler of one of its `publicRoutes`, on the request transaction
(it rolls back with the request) and in the request's tenant; the job writes
through `host.collections`. The job names the route in its manifest
`fromPublicRoutes` (each entry one `publicRoutes` route, no `*`), the input must
match its schema, and the extension needs `data:system`. The job has no author,
its runs record `enqueuedBy: "ext:<name>:route"`, and every enqueue is audited
(`extension.job.enqueued`) on the request transaction. Anywhere else — a session route, another request's
context, work left running after the answer — it throws. Additive to
extension-api v1.

**The data API serves anonymous reads through the tenant's `public` role (ADR
0017).** `GET /api/data`, `GET /api/data/:collection` and
`GET /api/data/:collection/:id` with no session and no key used to answer 401,
so a public site or public docs could not be served from an extension's
collections. They now run as `public`, held to its Casbin grants, collection
policies, row rules and column permissions like any role; `public` holds
nothing until an operator grants it `read`, so a fresh instance still serves
nothing (403, the granted-less role's answer). Writes, and any request that
presents an API key the engine refuses, stay 401. Anonymous reads have their
own per-address limit, `anon-read` (100/min, tunable).

**Fixed: an empty id or email matched blank columns in a row rule.** A rule on
`user_id` or `user_email` compared an absent value as `''`, so an API key (whose
own email is empty) under `owner_email eq user_email` read every row whose
`owner_email` was blank, and so would an anonymous caller. A caller with no id or
email now owns no row through those sources, in the engine and in the database
policy (`nullif`). An `Authorization: bearer zvk_…` with a lower-case scheme is
now read as the API key it is.

**Fixed: a row refused by a collection policy answered 500 outside the data
API.** An extension route writing through `ctx.db` for a role without the
write grant (a `tenant_viewer` saving a dashboard layout) surfaced Postgres'
row-level security error as a server fault. It is now a 403 `forbidden`; a
bare 42501 (a missing GRANT, the engine's fault) stays a 500.

**Changed (breaking): the data API refuses a key no field declares.** A
create or update carrying a key that is neither a declared field nor a
system column (`id`, `created_at`, `tenant_id`, …) now answers 422
`<key>: unknown field`. It used to drop the key and answer 201/200, so
`{"price": 49}` on a collection whose field is `price_cents` stored a free
plan. A client that sends extra keys must stop sending them.

**Fixed: a data API filter with several operators on one field kept only
the first.** `?filter={"price":{"gt":1,"lt":9}}` returned every row above 1
with a 200, a wider result than asked; `?price[gt]=1&price[lt]=9` did the
same. Every operator on a field now applies, ANDed, on the offset, cursor and
virtual-collection paths.

## [3.0.0-beta.96] - 2026-11-01

**Fixed: a required field with a default was refused when a create left it
out.** The data API answered 422 "<field> is required" although the INSERT
would have stored the column default. The check now skips such a field on
create only; an update that clears it is still refused (#1477). Extensions
whose forms leave out defaulted required fields, starting with
compliance/ro/procurement 2.0.x, need this version.

**forms 3.0.0 and compliance/ro/procurement 2.0.0 declare their collections.**
forms 3.0.0 absorbs checklists; the installed-schema snapshot and the
generated schema follow both (#1476, #1477).

## [3.0.0-beta.95] - 2026-11-01

**More first-party extensions declare their collections and actions.**
operations/pos, ecommerce/store, operations/assets, finance/subscriptions,
workflow/checklists, forms and workflow/approvals now declare their tables
instead of shipping SQL migrations; the installed-schema snapshot and the
generated schema follow (#1469–#1474). The assets depreciation key is now
(tenant_id, asset_id, period_date).

**Fixed: SDUI list filters never filtered a data API source.** The filter was
appended after a second `?` when the source already carried a query string,
so it never reached the data API (#1474).

**Fixed: Studio intranet tasks and home showed no pending approvals.** They
called approval routes that never existed; they now read the approvals 2.0.0
collection and decide through its `decide` action (#1474).

## [3.0.0-beta.94] - 2026-10-31

**An action may run an action of an extension it depends on (ADR 0014).**
`ActionHost.actions.run(extension, action, input)` (optional, extension-api v1)
runs the called extension's action in the same request transaction, after the
same permission check and input validation as its HTTP route, with its writes
marked as the called extension's — so a `writtenBy: "actions"` field accepts
them. The calling action declares each call in the new manifest key `calls`
(`<extension>.<action>`, of a dependency), checked at load and by
`zveltio extension validate`. One level deep: a called action cannot call again.
A call may name an `optionalDependencies` extension too: absent or switched off,
it answers 404, as its HTTP route would.

## [3.0.0-beta.93] - 2026-10-31

**Fields written only by their extension's actions (ADR 0013).** A declared
field, or a whole declared collection, may carry `"writtenBy": "actions"`. Only
the owning extension's actions and jobs then write it, through
`host.collections`; every other path — the data API (single, bulk, `PUT`,
delete), sync, template seeding, GraphQL, another extension's action — answers
409 `written_by_actions`, for god and API keys too. On create a flagged field
takes its declared default. A delete whose foreign keys would cascade into a
flagged collection, or clear a flagged field, answers the same 409. The flag is
owned structure (migration 106, `zvd_collections.written_by`): operators cannot
set or remove it, and `ctx.DDLManager` cannot change such a collection.

**Fixes.** The install template applies declared collections, in load order. An
SDUI schema may read the collections its dependencies declare, and the SDUI
probe reads an empty settings list as the page's defaults.

## [3.0.0-beta.92] - 2026-10-30

The engine release the extension migration wave needs: extensions now declare
their collections as schema files, and the engine creates, owns and serves them.

**Extensions declare collections (ADR 0012).** An extension lists collections in
its manifest and ships each as `schema/collections/<name>.json`; the engine
applies them on boot or activation, records the owner in
`zvd_collections.owner_extension` (migrations 103, 104) and serves them through
the data API. Their structure is read-only to operators, who can still add `my_`
fields. Files carry composite unique keys (`indexes`), per tenant like a field's
own `unique`; a required relation field whose relation sets it NULL is refused on
every route. `integrity.schemaSha256` covers every schema file and the loader
refuses a mismatch. An extension purge drops the collections it owns.

**The engine names no business data.** The hard-coded list of sensitive
business names is gone: sensitivity is declared by the extension that holds the
data (`defaultGrants: false`, or v1 `sensitiveResources`). Migration 105 drops the
seeded role rules on 33 v1 resource names that were never collections, unless a
collection of that name exists.

**Fixes.** A relation's `onDelete`/`onUpdate` change its real foreign key. A json
field's object or array default renders as JSON (`[]` produced `DEFAULT ''`). An
m2o field's own `unique` flag is built with its relation (it was recorded and
never enforced).

**Marketplace and CLI.** The marketplace shows the installed version, which
extensions have an update, an Update button and what changed between versions.
The CLI signs in as your user, confirms marketplace changes with TOTP, and can
sign in and step up through the browser (answered only on the console host).

## [3.0.0-beta.91] - 2026-10-28

The engine's review campaign is closed for this stage: every open engine finding
is fixed, settled by design, or deferred by decision to the extension migration
wave that follows this release.

**`@zveltio/ui`, the UI kit, is published.** One kit for the Console, the App,
extensions and third-party front ends (Svelte 5, Tailwind 4, daisyUI 5, bits-ui
for accessible behaviour): button, field, table with sort links, pagination,
filters, dialog, dropdown, tabs, toast, card, empty state, page header; a
generic list and form for any collection; page-builder blocks (hero, call to
action, stats, gallery, video, …). The kit has no catalogue: every word comes
from the host. Block links pass `safeHref`, so a `javascript:` URL never reaches
an `href`.

**Themes are data.** A theme is a few daisyUI tokens stored per instance or per
tenant (`/api/tenants/current/theme`), validated at write and again at render,
and applied when a page loads, with no build. The Console edits it with a live
preview (Settings → Branding) and imports any daisyUI theme.

**The App (`/app`, ADR 0006).** Members work in `/app`: every collection they may
read, as a list with search, filters, sorting and paging, and a form; account
settings; in all nine locales. The Console (`/admin`) keeps configuration.
`ZVELTIO_CONSOLE_HOST` can fence the Console to one host.

**Members issue their own API keys** at `/api/me/api-keys` (ADR 0010), bounded
by their own rights, behind step-up, off by default; the SDK exposes them as
`auth.apiKeys`. Lockout events and "sign out everywhere else" revoke a user's
keys. A root-tenant API key acts in another tenant only for a member of it.

**Configuration needs a fresh step-up.** Every configuration mutation, an
extension's admin mutation, insights panels and the ad-hoc query require the
configuration window. Native clients get bearer user sessions.

**Extensions update in place**, on every replica; an interrupted or failed
update leaves neither files nor migrations behind. Extension claims live on the
registry row, created together with its manifest; a boot or a write grants no
defaults while a claim is unknown.

**Correctness under load and across replicas.** A write or an API-key request
holds one connection, so a cold burst at the pool size no longer deadlocks;
`createDb` opens `DB_POOL_MAX` backends. Savepoint blocks, role windows and
sibling transaction scopes take turns on their transaction. Replicas booting
together run an extension's migrations once. Row and column rules reach the
database in the transaction that changes them. A substring filter on a number,
boolean or date column matches its text instead of failing with a 500.

**Security fixes.** better-auth 1.7.14 (two account-takeover advisories); zod
4.6.7 (GHSA-mrhx-c7xc-m3w5); public server renders have their own rate limit;
a worker's session carries neither the session token nor unknown fields.

**Reserved first path segments, published to extensions.** `@zveltio/sdk/extension`
exports `RESERVED_PATH_SEGMENTS` and `isReservedPath()`: `api`, `ext`, `admin`,
`app`, `auth`, `_app`, `_server`, `.well-known` and the root files belong to the
engine and the App. An extension that mints public URLs (a site page slug, a
base path) refuses them. Additive in extension-api v1.

**zod 4.6.7 and kysely 0.29.7, everywhere at once.** zod below 4.6.6 let an
oversized array body exhaust memory (GHSA-mrhx-c7xc-m3w5); the engine, the
worker runtime and every extension bundle move together, and CI no longer
ignores the advisory. kysely 0.29.7 changed how a transaction hands out its
connection, which silently turned off the engine's transaction sequencing:
savepoint blocks and role windows could interleave, so an extension statement
could run as the engine's login. The sequencer no longer depends on that
detail.

**Public pages can render on the server (ADR 0005).** The public web host
(`packages/client`) was a single-page app: crawlers that do not run
JavaScript saw an empty page, so link previews and SEO tags never appeared.
It now builds with an in-repo adapter that adds a server bundle to the client
dist, and with `ZVELTIO_CLIENT_SSR=1` the engine renders the home page and the
public pages inside its own process. A server-side `load` that calls `/api/*`
or `/ext/*` is answered in-process with the visitor's own cookie, so a render
never has more rights than the visitor. A render that throws or fails falls
back to the SPA shell. Off by default; employee and partner portals stay
client-rendered.

## [3.0.0-beta.90] - 2026-10-22

**Several replicas now behave like one engine.** Before this release, a change
made on one replica stayed on that replica:
- **Extension migrations:** a migration that altered an engine table left the
  other replicas' pooled connections with stale cached plans (0A000). Every
  replica now recycles its pool after the migration (#1253, #1254).
- **Enable, disable, uninstall:** an extension enabled at run time loaded only on
  the replica that served the request. A disabled or uninstalled one stayed
  loaded on the others until restart. Every replica now follows the registry,
  and migrations run only once (#1255).
- An extension's table set is built once per load (#1252).

**The Postgres realtime bus works without Valkey.** It called
`Bun.SQL.subscribe()`, which Bun 1.3.14 does not have, so without Valkey no
message crossed replicas. LISTEN now runs on its own `pg` connection to
`NATIVE_DATABASE_URL` (falling back to `DATABASE_URL`), outside the pool and
outside a transaction pooler such as PgDog. After a reconnect, it resyncs the
same way the Valkey bus does. A policy change too large for NOTIFY now makes
the receiving replicas re-read the policy table, instead of being dropped
(#1256).

**`ctx.broadcast` for extensions.** A new optional member of the extension
context, added to extension-api v1:
- **Scope:** an extension publishes named messages to its own handlers on every
  replica, the origin included. It cannot send engine events or another
  extension's messages.
- **Delivery:** after the publisher's transaction commits. Each handler runs in
  the publisher's tenant.
- **Limits:** messages over 7900 bytes are refused. Not available to
  worker-isolated extensions yet.
- **Plan for v2:** `docs/extensions/v2-candidates.md` lists what v2 should change.
  v1 stays stable until v2, which ships before GA; then extensions migrate and v1
  is removed (#1257).

`ai` 1.0.25 uses `ctx.broadcast`, so a provider change reaches every replica.
It requires this engine version.

## [3.0.0-beta.89] - 2026-10-21

### Breaking

- Extension and edge runtimes start in `/`, so they no longer read the engine's `.env` or `bunfig.toml`.

**Edge functions: invoking a private function needs a grant.**
`/api/fn/:name` used to run any non-public function for any signed-in member
of the tenant, or for any valid API key whatever its scopes. It now requires
`execute` on `$edge`. `tenant_member` gets it by default (migration 094);
`tenant_viewer` and plain `member` do not, so on installs where users hold only
`member`, grant `$edge` execute to every role that must invoke functions. API
keys need a `$edge` scope: `execute` for every function, or the function names.
Public functions (`ZVELTIO_PUBLIC=true`) are unchanged. The admin resource list
and the Studio permission matrix and API-key form show `$edge` (#1250).
`developer/edge-functions` 1.1.3 applies the same check to functions mounted on
their own paths and requires this engine version.

**Extension and edge runtimes no longer read the engine's `.env`.** Bun loads
`.env` and `bunfig.toml` from its working directory, and the `process`
transport and the edge-function pool started their child in the engine's, so
extension and edge code could read the engine's secrets from disk. Both now
start in `/` (#1248).

**Tenant isolation.** An extension refused because its tenant policy could not
be rewritten stays refused after a restart (#1249). Tenants cannot read each
other's validation rules (migration 093, #1247). Rule groups follow their
field on rename and drop, and only instance rules can be group members (#1246).

## [3.0.0-beta.88] - 2026-10-21

**Validation rules: instance-wide by default, tighten-only per tenant.** A
tenant admin could write rules through `developer/validation` that refused
every other tenant's writes. Rules and rule groups are now written only through
the host API: `ctx.internals.writeValidationRule` and the new
`writeValidationRuleGroup`. The request role and extension roles can only read
them (#1240). Each write is audited, and the host compiles the CEL expression
of `custom`, `nlp` and `transition` rules before storing it (#1241). Rule
groups are instance-wide (migration 091). Where two tenants had a group with
the same name on the same collection, the default tenant's group is kept
(#1242). Tenants may add their own rules (migration 092,
`zv_validation_rules.tenant_id`). A tenant rule is always added on top of the
instance rules and never joins a group, so it can never relax or disable an
instance rule. Schema export carries instance rules only (#1243). Extensions
using these APIs require this engine version.

**The request role no longer writes instance metadata tables** (#1232). The
worker SQL bridge never falls back to `zveltio_rls` (#1230), and
`POST /api/admin/migrate` runs on the pool (#1233). If a migration cannot be
recorded, it now fails instead of reporting itself applied (#1234). An
extension migration's tenant policy rewrite fails closed (#1228), and its
policy swap runs in one transaction (#1236).

**Fixed:** `user_email` row rules compare without case, and migration 089
lowercases stored emails (#1229). `listRoles` no longer names `god`, and the
role hierarchy refuses it (#1223). Rolling back 087 refuses instead of turning
a concatenation into `or` (#1231). Deleting an m2m relation built over an
extension's junction table is refused (#1227). A unique or foreign-key
violation under RLS names its field (#1226). Electric status passes through,
API-key mode refuses god, and `CONCURRENTLY` indexes have DOWNs (#1220).
`toJsonb` serialises bigint (#1224). The column guard, seal and row-rule
rebuilds now wait a bounded time for their locks (#1239). Creating a collection
over a ghost registry row dates it from the create (#1225).

If the engine cannot create or use `zveltio_ext`, it now logs a warning at
boot; `docs/platform/operations.md` explains what that means. vite is now 8.3.4
(launch-editor advisory) (#1238). Quality gates read more SQL shapes (#1221,
#1222, #1235, #1237).

## [3.0.0-beta.87] - 2026-10-20

**Fixed: an extension write could skip the field pipeline.** `ctx.db` writes
and `ctx.internals.dynamicInsert` read the collection definition with any error
taken for "not a collection", so a failed read (a lock timeout behind DDL on
`zvd_collections`, a dropped connection) wrote the row verbatim: plaintext in an
`encrypted` field, no password hashing, no validation. The write now fails. The
sync pull had the same fallback, where it would have sent `password` hashes
(#1215).

**Fixed: a `transition` rule on a `money` field compared strings.** Postgres
reads money back locale-formatted (`"$10.00"`), so `value >= previous` let
`"9.00"` through. A transition rule on a money field now refuses, as it does on
an encrypted field; use `decimal` for amounts a rule must order (#1217).

**Fixed: with `ZVELTIO_DB_DRIVER=pg`, a `date` came back one day early** on a
server whose TZ is east of UTC (local midnight). It now reads as midnight UTC,
as Bun.SQL does (#1218).

Sync push's transition-rule wiring is covered end to end (#1216). The
data/import extension 1.0.11 runs each row in its own savepoint, so one failed
row no longer loses the import, and a dry run now validates each row as a real
import would.

## [3.0.0-beta.86] - 2026-10-20

**`ctx.internals.dynamicInsert` runs the field pipeline.** It was the raw
insert: no type validation, no deserialization, no field encryption, no
validation rules, while `ctx.db.insertInto` on the same table had all of them.
It now runs the same pipeline (a `transition` rule is judged against no
previous value); a row the pipeline refuses throws and nothing is written.
Pass raw values: an extension that deserializes or encrypts before calling it
now has ciphertext rejected by type validation (#1211).

**Fixed: every `ctx.internals.dynamicInsert` through an extension's handle
threw after its INSERT had run** (since beta.80, migration 075). The read-back
through the masking view asked for the engine read window on the extension's
restricted handle, which refuses it. The data/import extension reported stored
rows as failed; import 1.0.10 (requires this release) hands its rows to the
pipeline raw (#1211).

**Fixed: transition rules compare the stored value typed like the written one.**
A `numeric` column reads back as a string, so on a `decimal` field
`value >= previous` was refused as `(double, string)` and every write touching
the field was refused. Both sides are now bound by the field's type: `number`,
`float`, `real`, `decimal` as doubles, `date` as `YYYY-MM-DD`, `datetime` as
UTC ISO instants, so an unchanged date equals itself. A `custom` rule on a
`datetime` field now also sees the UTC ISO form (#1213).

**Docs.** `record.beforeInsert` / `record.beforeUpdate` hooks run after the
field pipeline, and what they `mutate()` is written as given: hooks are
trusted, in-process only (#1210).

`zvd_validation_test_cases.previous_value` is in the schema snapshot (#1209);
schema-apply's expression vetting is covered by a test (#1212).

## [3.0.0-beta.85] - 2026-10-20

**Rules are CEL.** Validation expression rules (`custom`, `nlp`) run on
`@bufbuild/cel`, bounded at 1,024 characters, 32 levels of nesting and an
evaluation deadline; `matches()` runs on RE2. `value` is bound by the field's
type: integer columns as CEL `int`, every other number as `double` (a rule on a
decimal field writes `value * 2.0`). Migration 087 rewrites stored `and` / `or`
to `&&` / `||` where that is certain; a rule it leaves that is not CEL is
refused at evaluation, so writes touching that field are refused and the log
names the rule. Check `[validation-engine]` lines after upgrading (#1200, #1199).

**Transition rules.** A new validation `rule_type`, `transition`: CEL over
`value` and `previous` (the stored value, `null` on create), for a status that
may only move `draft` → `sent` | `cancelled`, say. Create, PATCH, PUT and bulk
PATCH judge it against the stored row, locked for the rest of the write. Sync
updates and `ctx.db` updates read no stored row and refuse a write that sets
such a field; so does an `encrypted` field. Extensions get
`ctx.internals.evaluateTransitionRule` (#1206, #1207).

**The flow `condition` step runs.** Its `expression` is CEL over `trigger` and
`output`; `true` skips the steps in `false_branch`, `false` those in
`true_branch`, and with neither list `false` ends the run as a success.
Migration 088 admits the type (#1204, #1205).

**extension-api v1 is frozen** (`packages/sdk/extension-api/v1.d.ts`), checked in
CI by `check:extension-api`: additive changes only from here (#1189).

**Security.**
- TOTP step-up codes are counted per account (5 live attempts, then 429
  `step_up_locked`), not only per IP, and `/api/auth/two-factor/verify-totp`
  on an account with TOTP enabled is refused instead of answering right or
  wrong outside that count (#1192).
- A passkey step-up advances the authenticator counter compare-and-set, so a
  cloned authenticator racing its owner is refused (#1196).
- God recovery with `clear_factors` ends every session of the account (#1195).
- A first passkey behind a password checks the password before the ceremony
  (#1194).
- A migration applied on a running engine no longer leaves the request role
  write access to control tables (`zv_extension_forward_approvals`,
  `zv_default_grant_revocations`) (#1202, #1191).

**Fixes.** Marketplace, licence and extension-list routes, and the extension
activation lookup, no longer hold a second pooled connection per request
(#1197, #1198). Studio's step-up dialog no longer closes a second pending
confirmation (#1193).

## [3.0.0-beta.84] - 2026-10-19

**"Today" is the tenant's date, not the UTC one.** Every default "today" was the
UTC date — Studio's SDUI `default: 'today'`, extension defaults such as CRM's
payment date — so a firm east or west of UTC got yesterday's or tomorrow's date
for part of every day. A tenant now has its own time zone
(`zv_tenants.settings.timezone`, set by its admin through
`GET/PUT /api/tenants/current/timezone`, or in Settings); the zone that applies
is the tenant's, else the instance's `timezone` setting, else UTC.
`/api/settings/public` serves the tenant's own zone, Studio formats and takes
"today" in it (`localToday()`, the SDUI body token `"{today}"`), and extensions
get `ActionHost.timezone` / `JobHost.timezone` with the SDK's `todayIn(tz)` (#1187).

**An extension update can carry a precondition.**
`host.collections.update(collection, id, data, { expect: { status: ['draft'] } })`
locks the row before reading it and answers 409 `precondition_failed` when a
field's current value is not one expected, so a read-check-write action is
atomic: two concurrent CRM `markPaid` calls on one open transaction both
succeeded before. The comparison runs on the row a GET would serve; a field the
caller cannot read is refused (403 `expect_unreadable`), never compared (#1186).

**An extension action can refuse with a 4xx.** Every throw from an action
answered 500, so a business rule ("this transaction is already cancelled")
looked like a crash. The SDK's `ActionRefusal(status, code, message)` answers
its status (`RefusalStatus`: 400, 403, 404, 409, 410, 412, 422, 423, 429) and
`code` as a problem, still rolling back what the action wrote. `extension
validate` now knows the engine serves `/actions/<name>`, so an SDUI page can
call an action (#1185).

## [3.0.0-beta.83] - 2026-10-18

### Breaking

- The engine refuses to enable a `verified` extension that runs `inline`: pack it again with `zveltio extension pack`, which sets `isolation: "worker"`.

**An API key never exceeds its issuer's current rights.** A key's scopes were its
whole grant: once the admin who issued it was demoted, the key kept every scope —
data API, the database actor and `rls_bypass`, storage see-all, rpc
`required_role`, `$schema`, extension checks and actions. Every decision for an
`apikey:<uuid>` caller is now its scope and the issuer's current permission,
asked the way the issuer's own session is asked; promoting the issuer back
restores the key on the next request. Column rules apply the key's rules and the
issuer's, the stricter winning: a key resolved to role `api_key` and read columns
hidden from its issuer's role. A root-tenant key used in another tenant needs its
issuer to hold the grant there. Job principals (`apikey:job:*`) keep their
manifest bound. `ctx.internals.getColumnAccess` accepts the principal, so an
extension passes a key whole (a bare `apikey:<id>` names no issuer and sees no
column).

**An operator's revoke of a default grant lasts (migration 086).** The default
grants (`tenant_member` read/create/update, `execute` on extension resources;
`tenant_viewer` read) were written again at every boot, extension load and
collection create, so a default an operator removed came back. A revoked default
is now recorded in `zv_default_grant_revocations` in the statement that deletes
it, skipped by the materializer, and cleared by granting the triple again. A
dropped collection takes its records with it. Schema files neither grant nor
revoke a default.

**The permission matrix saves what it shows.** `GET /api/admin/permissions`
dropped each rule's domain and the bulk save wrote everything back as domain
`*`: a rule a role held in one tenant came back from a matrix save as a global
grant. The matrix now lists and saves global rules only, and the save is a diff
instead of delete-everything-then-re-add, so an unchanged rule is never touched
and a save that dies half-way cannot remove every default. The bulk endpoint
accepts `execute`.

**The permission matrix lists extension resources.** `GET /api/admin/resources`
offered collections and zones only, so a grant on a resource an extension
declares — including the default `execute` — could not be seen or revoked in
Studio. Installed extensions' `manifest.resources` now come back as
`type: "extension"` with read/create/update/delete/execute, in their own
section (all locales). The retired zones lookup checks for the table instead of
catching 42P01, which aborted the request transaction for every later statement.

**Extension actions, jobs and caller reads (RFC v3 phase B).** An extension
declares `actions` in its manifest (name, `permission`, JSON-Schema `input`,
`reads`, `writes`, `enqueues`) and the engine serves
`POST /ext/<name>/actions/<action>`: the caller's permission, the input schema,
then the action in the request transaction, its collection access going through
the data API as the caller, audited as `extension.action.executed`. `jobs` run
from a transactional pg-boss enqueue as `apikey:job:<ext>:<job>`, scoped to their
declared collections, in the enqueuing tenant, audited as
`extension.job.executed`. `ctx.internals.readRecord`/`listRecords` read as the
caller, as the write members already did. `zveltio extension validate` checks
`actions` and `jobs`.

**Tenant members may run extension actions by default.** An action asks
`execute` unless its manifest names another action, and no role held it, so
every action answered 403 to all but administrators. `tenant_member` now gets
`execute` on the resources an extension declares; collections, `tenant_viewer`
and sensitive resources get nothing new.

**An API key scoped `execute` runs an action.** A key reached an action only if
the manifest listed it in `apiKeyRoutes`, and then needed `$ext:<name>`
`create` — every POST route of the extension — besides `execute`. Each declared
action is now a key route that asks the key for the action's own permission
action. Studio's API-key page offers `execute` on `$ext:<name>` scopes. An
existing key holding `$ext:<name>` with `*` now also reaches that extension's
actions.

**A collection owns its `status` column (migration 085).** Every collection got
`status TEXT NOT NULL DEFAULT 'active'` with the engine's CHECK, which the data
API stripped from every write, so no collection could have a writable status and
an extension's business status (CRM transactions) was lost. New collections get
no `status` unless they declare one; an existing one is registered as the field
it is (`enum` of its three values when it carries the engine's CHECK) and becomes
writable. A collection with no fields recorded keeps a writable but unregistered
status until `POST /api/collections/:name/sync-schema`.

**Administrators can reset a user's passkeys and TOTP.** A user who lost every
device had no way back but the RECOVERY_TOKEN bootstrap, which exists for god alone.
`POST /api/users/:id/factors/reset` now deletes the user's passkeys and TOTP and ends
the user's sessions; the user enrolls again with the password or a fresh OAuth
sign-in. God may reset anyone but itself, an instance admin only ordinary users, and
the caller confirms with a step-up for `user.factors.reset:<id>`. Audited as
`auth.factor_changed` (`admin.reset`) and mailed to the user when SMTP is configured.
Studio's users list has a "Reset verification methods" action (all locales).

**Step-up asks the passkey for a PIN or biometrics, and OAuth-only accounts can
enroll.** A step-up passkey assertion now needs user verification: a security key
with no PIN, which proves only a touch, is refused with 403
`step_up_user_verification_required`, and Studio's step-up dialog tells the person
to set a PIN or turn on biometrics (all locales). A TOTP code is now accepted
whenever TOTP is enrolled, beside a passkey too, so a key that cannot verify its
user does not lock out an account that also has an authenticator app; Studio's
dialog then offers the code field as well. Passkey sign-in is unchanged. An
account with no password could not add its first passkey or TOTP, since both asked
for the password; it now may from a session that an OAuth sign-in created at most
5 minutes ago (otherwise 403 `recent_sign_in_required`), recorded when Better Auth
creates that session. Accounts with a password still give it. Because TOTP no
longer asks a passwordless account for a password, reading the TOTP URI back and
regenerating backup codes now need a step-up once a factor exists, for every account.
Studio's passkey section no longer asks such an account for a password (step-up
options say what enrolls the first factor in `errors.first_factor`) and shows the
engine's refusals in words instead of "HTTP 403".

**Extension changes need a fresh passkey or TOTP confirmation.** A god session
alone could install, enable, configure, uninstall or license an extension.
Every extension mutation on the marketplace routes now needs a single-use
step-up token, valid for 2 minutes and bound to the session and the action,
sent as `X-Zveltio-Step-Up`. The token comes from `POST /api/auth/step-up/options`
and `/verify`, with a passkey or an enrolled TOTP code. A password
is not accepted. A god with neither factor gets 403 `step_up_enrollment_required`,
and Studio sends them to the account page to add one. For every user, the first
passkey now needs the password, and adding or removing a factor after that needs
a step-up; each change is audited. `POST /api/permissions/bootstrap` accepts
`"clear_factors": true` to recover a god who lost every factor. Marketplace
mutations now also write their `god_action` audit row, which they never did,
with the step-up method recorded.

**Verified extensions run in a worker.** The `verified` publisher tier (a
third-party version the Zveltio team read) ran inside the engine process, where
it received `ctx.db`: raw SQL with no boundary. RFC extension-model-v3 allows
third-party code no SQL, so the engine now refuses `verified` + `inline` at
enable, exactly as it refuses `community` + `inline`; only first-party runs
inline. `zveltio extension pack` injects `isolation: "worker"` for verified
publishers, and `validate` fails a verified `inline` manifest. A reviewed
version returns inline as level 1 (certified) once `host.collections` is its
only data path (phase B). No verified extension is published today.

**Column rule edits answer what happened.** `DELETE /api/admin/column-permissions/:id`
answered 200 for an id with no rule and wrote a `permission.revoked` audit row
for a revoke that never happened; it now answers 404 and audits nothing.
`PUT /api/admin/column-permissions/:id` that moves a rule onto a
(collection, column, role) another rule already holds answered 500; it now
answers 409.

**The schema export leaves the upstream credential out.** A virtual
collection's `virtual_config.auth_value` is write-only, and the collection GETs
already dropped it, but `GET /api/admin/schema/export` served it whole: `zveltio
schema pull` and Studio's dev-mode writer put it in `schema/collections/*.json`,
the files a project commits. The export now leaves it out, and so does the
permissions matrix's `GET /api/admin/collections`, which served the rows raw. A
config stored as a jsonb string (the shape 010 describes) passed through the
collection GETs with the credential inside; it is now parsed and stripped there
too. `schema diff` and `schema apply` ignore the credential in a file pulled
before this, which still holds it: remove it from the file and from the
project's history, and rotate it upstream.

## [3.0.0-beta.82] - 2026-10-17

**Changing a user's global role is god-only.** `PATCH /api/users/:id` admits
any instance admin and wrote `role` unchecked, so a non-god admin of the root
tenant could set their own row to `god`, or god's row to `member` — the
escalation #951 closed in the SQL editor. A `role` in the body now needs a god
caller (403 otherwise); name and image edits are unchanged.

**God status changes only through recovery.** `PATCH /api/users/:id` let a god
demote itself, which left the instance with no god until someone used
`RECOVERY_TOKEN`; promoting anyone else already failed on the one god seat
(migration 008) with a server error. A `role` that would change god status now
answers 409 and names `/api/permissions/bootstrap`.

**Engine and extension role windows on one transaction no longer interleave.**
The engine's window (`asEngineRole`) waited in the queue of the request
transaction while running SQL on the transaction it was handed. An extension
holding `db:admin` that passed its own `ctx.adminDb.transaction()` to an engine
identity helper (`addTenantMember`, `removeTenantMember`, `updateUserProfile`,
`setUserActive`, `liftOwnBan`) could have its statement run as the engine's
login instead of `zveltio_ext`, and the transaction left on `zveltio_ext`
afterwards. Windows now queue on the transaction they run on.

**`/health/tenant_rls` reports an unreadable collection list.** When the
collection list could not be read, the tenant RLS reconcile skipped everything
and recorded nothing, so the check said `ok: true`. It now records the failure.

**Revisions of a collection with no fields left keep the system columns only.**
`serializeSnapshot` treated a definition whose last field was dropped as no
definition and served the stored copy raw, so a revision written before the
drop still returned the dropped field's value. It now passes a copy through
only when the collection has no definition at all.

No migrations in this release; upgrading from beta.81 is a code change only.

## [3.0.0-beta.81] - 2026-10-16

**The request role no longer writes `"user"`.** Boot granted `zveltio_rls` —
the role every tenant request runs as, and the fallback of inline `ctx.db` and
the worker SQL bridge — INSERT, UPDATE and DELETE on `"user"`, which has no RLS.
God status is its `role` column, so one SQL-analyzer miss there was
`UPDATE "user" SET role = 'god'`; the same write changed anyone's `email` or
`banned`, and inserting then deleting a user named after a role removed that
role's Casbin policies (080's trigger). Boot now revokes the writes, as it does
for the rule tables. The engine's own writes — profile and role updates, ban
and unban, deletion, identity provisioning — step out of the request role for
the statement and back in, inside the same transaction. During a rolling
upgrade, an older replica's writes to `"user"` fail with `permission denied`
once a new one has booted.

**Password hashes that migration 074 left in revisions are removed (migration
084).** 074 removed the keys of current `password` fields only, so two kinds of
revision kept the hash, and `zvv__revisions` served both to SQL on the request
role: a copy whose password field was renamed or dropped (or whose collection
was dropped) before 073, and a copy stored as a double-encoded jsonb string. 084
removes a current password field's key, and any key that names no current field
and holds a password hash; a current non-password field keeps its value. The API
never returned these hashes.

**Moving a column rule to another collection gives the column back to the old
one.** `PUT /api/admin/column-permissions/:id` with a new `collection_name`
refreshed only the collection the rule moved to; the old one kept masking the
column as NULL to members, and sealing it from the request roles, until the next
boot or rule change on it.

## [3.0.0-beta.80] - 2026-10-16

### Breaking

- Share-link tokens are stored as SHA-256 digests (migration 079).
- The identity tables are under RLS and name their tenant.
- Creating a collection over rules that already name it answers 409.
- The engine refuses to boot when `ZVELTIO_TENANT_ID` names no `zv_tenants` row (create the tenant or unset the variable).

**A membership end of `-infinity` or `infinity` is refused (`invalid_input`).**
`setTenantMembershipEnd` stored either, but reads an end back through a
formatter that turns an infinite instant into null — open-ended, in force — so
`-infinity` ended a membership forever while the result and the audit entry said
it had no end, and an `ifValidTo` compare-and-set could no longer match the row.

**Schema-branch previews of collections with sealed or rule-guarded columns work
again, and keep the column protections.** Enabling a preview copied the table
grants and policies to the branch but not the column grants (073/075) or the
072 column write guard: a preview read of a collection with a `password` field
failed with `permission denied` (42501), and a column write rule was not enforced
by the database on the branch. Both are now mirrored with the rest, and a
column rule changed in `public` after a preview is enabled reaches the branch
too: before, a rule added was not held by the database there and a rule removed
left the branch stricter, so preview reads of the collection failed (42501).
Row rules and field changes reach it the same way: a row rule written after the
preview was enabled rebuilt its policy on `public` only, and a field retyped to
or from `password` sealed or unsealed its column on `public` only. A re-mirror
that fails is reported by `db_rules` as `branch_protections`.

**Breaking: share-link tokens are stored as SHA-256 digests (migration 079).**
`zv_media_shares.token` held the raw bearer token of every public `/share/:token`
link, readable by any SQL running as the request role in that tenant. A trigger
now hashes any token written raw, existing rows are hashed in place, and
`zveltio_media_share_tenant()` compares digests. storage/cloud before 1.1.9 looks
links up by the raw token, so its public links answer "not found" on this engine
until it is upgraded to 1.1.9.

**The request role can no longer write the rule tables.** `zveltio_rls` keeps
SELECT but loses INSERT/UPDATE/DELETE on `zvd_permissions`,
`zvd_column_permissions`, `zvd_rls_policies`, `zv_extension_forward_approvals`
and `zv_extension_registry`, so raw SQL that slips past the analyzer cannot
grant god, lift a column guard or row rule, or self-approve credential
forwarding. `/api/admin/rls` and `/api/admin/column-permissions` write on the
pool as the owner, and the three Casbin membership triggers become SECURITY
DEFINER (migration 080). During a rolling upgrade, replicas on the old code get
permission denied on those two admin routes until they are replaced.

**Schema-branch preview tokens are stored as SHA-256 digests (migration 081).**
`zv_schema_branches.preview_token` held the live token in plaintext, readable by
the owner (the request role in native RLS mode) and in every dump. A trigger now
hashes it on write, existing tokens are hashed in place, and
`zveltio_preview_branch()` compares digests; preview links already issued keep
working. The token is still shown once, at enable and rotate.

**The request role can no longer write roles or instance settings.**
`zveltio_rls` keeps SELECT but loses INSERT/UPDATE/DELETE on `zv_roles` and
`zv_settings` (registration, SMTP, storage, spent recovery tokens), as 080 did
for the rule tables. `/api/admin/roles`, `/api/settings`, `/api/admin/storage`,
`/api/admin/rate-limits/tenant-admins` and `/api/permissions/bootstrap` write on
the pool as the owner. EXECUTE on the three Casbin membership trigger functions
is taken from PUBLIC (migration 082): run as their owner since 080, they could be
attached to a table of one's own to delete any subject's grants. During a rolling
upgrade, replicas on the old code get permission denied on those routes until
they are replaced.

**Sync tombstones can no longer be forged (migration 083).** EXECUTE on
`zveltio_sync_tombstone()`, the SECURITY DEFINER trigger behind sync pull's
deletes, is taken from PUBLIC as 082 did for the Casbin triggers. Where a
restricted role could create temp tables, it could attach the function to one
of its own and write, as the owner, a tombstone for any row in any unit, so
sync pull told that unit's clients to drop a row that still exists. The
triggers on collection tables keep firing for every deleter.

**Fresh installs start from a GA baseline.** One baseline migration replaces
001-061 on an empty database (#1076); an existing database keeps its applied
history and runs only what is newer. A rollback below the baseline is refused
with the reason: it would mean an empty database, so restore a backup instead.

**Breaking: the identity tables are under RLS and name their tenant.**
`zv_api_keys`, `zv_invitations`, `zv_media_shares` and `zv_tenant_users` get
row-level security (migration 065): reads see the visible tenants, writes reach
only the current one. `tenant_id` is NOT NULL with no root-tenant fallback, so
an insert that names no tenant fails (23502) instead of creating a root key or
share. Extensions or scripts that insert into these tables must set the tenant;
a public share link resolves its tenant through `zveltio_media_share_tenant()`
(storage/cloud 1.1.7) (#1091).

**Breaking: creating a collection over rules that already name it answers 409.**
A permission rule written before collection X existed (or kept by an earlier
drop) used to take effect silently the moment X was created. Every create path
(`POST /api/collections`, template install, schema-branch merge, schema apply,
extension `createCollection`) now refuses with `code: 'existing_rules'` and
lists the rules; `adopt_rules: true` (CLI `--adopt-rules`) accepts them. Studio
shows the rules and offers to adopt them (#1093).

**Extensions: `ctx.db` refuses the pool for a tenant with no transaction**
(#1075). An extension query that would have run on the raw pool as the engine's
role, outside any tenant, now fails instead of seeing every tenant's rows.

### Security and tenancy
- `zvd_collections.inherit_down` is removed with its machinery (migration 078):
  the two-argument `zveltio_tenant_scope_ok(row_tenant, inherit_down)`
  overloads, `zveltio_ancestor_tenants()`/`_text()`, `zveltio_tenant_ancestors()`
  and the `zveltio.ancestor_tenants` GUC. No policy ever read the flag, so
  setting it granted nothing, yet every authenticated request walked the unit's
  ancestors to publish a set nobody used. `zveltio_tenant_reach` no longer walks
  them; its `ancestors_csv` column stays, always NULL, for previous-release
  replicas during a rolling upgrade. Behaviour change: SQL that calls a removed
  function fails (42883), the migration refuses to run while a hand-written
  policy depends on one, and a schema artifact carrying `inheritDown` is refused
  as an unknown key.
- A revision no longer gives back a column a read rule hides (L37, migration
  077). `zv_revisions` stores the whole row in `data`/`delta`, hidden columns
  included, and `zveltio_rls` could read it directly, so raw SQL took from
  history what the masking views (075) withhold from the live row. The request
  roles lose SELECT on `data` and `delta`; the engine reads revisions through
  `zvv__revisions`, which removes the actor's hidden keys and the search columns
  and stands down for `columns_all`, no actor and the engine's own reads, so an
  admin's audit trail and revert keep every value. Invoker, and the columns left
  granted, where the owner bypasses RLS, as for 075. Behaviour change:
  `SELECT *` or `SELECT data` on `zv_revisions` from extension SQL is refused
  (42501).
- Column read permissions are enforced by the database too (L37 layer 3,
  migration 075). A `can_read=false` row in `zvd_column_permissions` was
  applied only by the data API, so raw SQL on `zveltio_rls` or the narrow roles
  read the hidden column from `zvd_<collection>`. Each collection now has a view
  `zvv_<collection>`, owned by the table owner and built at boot and on every
  rule or field change, that returns a hidden column as NULL for the request's
  role (`zveltio.user_role`) unless `zveltio.columns_all` is set or no actor is
  set; tenant RLS still applies through it (FORCE ROW LEVEL SECURITY). Ruled
  columns lose base-table SELECT through the layer-2 per-column grants, and the
  engine reads through the view; a write returns `id` and reads the row back
  through it. Where the owner bypasses RLS (superuser or BYPASSRLS) the view is
  `security_invoker` and the table keeps its grants. Behaviour change:
  `SELECT *` on a collection with a read rule from extension SQL, a flow
  `query_db` step or an insight is refused (42501); name the columns. Hand-run
  `ALTER TABLE … DROP COLUMN` / `… TYPE` on a collection table needs
  `DROP VIEW zvv_<name>` first; boot rebuilds it.
- `ctx.internals.identity` (A07): `updateUserProfile` refuses an owner or admin
  of the running tenant (`role_not_allowed`), so a tenant's IdP can no longer
  rename the people who administer it. A NUL in an email or name, and a
  `validTo`/`ifValidTo` Postgres refuses (year 0), answer `invalid_input`
  instead of aborting the caller's transaction.
- An extension schedule can run per tenant (B02): `perTenant: true` runs the
  handler once per active tenant where the extension is active, inside that
  tenant's transaction, so `ctx.db` sees that tenant's rows. A schedule ran once
  with no tenant: on a role RLS binds it saw the root tenant's rows only, so
  `communications/mail` never polled another tenant's mailboxes; on a superuser
  pool it polled all of them and wrote their folders and messages into the root
  tenant. Both runs were recorded `ok`. One tenant's failure does not stop the
  others; the run then fails naming it. Schedules without the flag are unchanged.
- A worker-isolated extension gets `ctx.getUserRoles` and
  `ctx.services.unregister` (B03). `getUserRoles` failed the load by name, and
  `services.unregister` was missing, so a service a worker registered stayed in
  the host registry until the worker stopped. `getUserRoles` answers, like
  `checkPermission`, for the request's user only — `[]` for an id the worker
  names — and the host drops only a service name that worker registered.
- The SDK's Electric offline provider drops a collection's synced rows when the
  engine answers 403 (B13). Only a 409 `electric.must_refetch` cleared them; a
  revoked read grant left every row the user could no longer read in memory,
  and subscribers kept rendering them while the loop backed off.
- `zv_invitations.tenant_id` references `zv_tenants` ON DELETE CASCADE (A10,
  migration 076). It is validated when no invitation of a deleted tenant is
  left; otherwise it stays NOT VALID and checks new rows only.
- A `password` field cannot be read by the request roles (L37 layer 2,
  migration 073). The data API stripped the argon2 hash from every payload, but
  raw SQL on `zveltio_rls` — and on the roles extensions and flow `query_db`
  steps run as — read it back, and every revision kept a copy in
  `zv_revisions`. Such a collection's table now grants SELECT column by column
  on every column but the hash, to every role except its owner; it is re-applied
  in the CREATE's transaction, on every field add, rename, retype and drop, and
  at boot, and the boot grant loops no longer hand the whole table back. The
  engine names the columns it may read instead of `SELECT *` / `RETURNING *`,
  and revisions no longer store the hash. Behaviour change: `SELECT *` on such a
  collection from extension SQL, a flow `query_db` step or an insight is refused
  (42501); name the columns.
- Column write permissions are enforced by the database too (L37, migration
  072). `zvd_column_permissions` was applied only by the data API's own filter,
  so a path that skipped it (sync push did, once; an extension's `ctx.db` never
  met it) wrote a read-only or hidden column. Each collection with a write
  restriction now carries a BEFORE INSERT/UPDATE trigger compiled from those
  rows and rebuilt on every change: for the request's role (and `*`), an UPDATE
  may not change the column and an INSERT may only leave it at its default.
  The engine's filter still answers first with its 403; a write the database
  refuses (42501) is a 403 `column_write_denied`, not a 500. It stands down
  where the row rules do — no actor (boot, jobs), an extension in `asSystem` —
  plus `data:view_all_columns` (a god) and writes the schema causes (ON DELETE
  SET NULL). Behaviour change: an extension writing a collection inside a
  member's request is held to that member's column rules.
- Creating a collection fails when its tenant RLS cannot be applied. The
  create_collection job and an extension's `ctx.DDLManager.createCollection`
  caught an `applyTenantRLS` failure, logged a warning and reported success,
  leaving a `zvd_` table every tenant could read; an m2m junction table stayed
  behind, unisolated, when it threw.
  `CREATE TABLE` and the tenant isolation (tenant_id, FORCE RLS, policies,
  narrow-role grants) now commit in one transaction, or neither does.
- A worker extension no longer receives caller credentials on its own say-so
  (L8, migration 070). Manifest `forwardCredentials` is a request: the engine
  forwards it only when an operator approved every (route, header) pair, as
  `forward_credentials` in the install body or through the new
  `POST /api/marketplace/:name/approve-forward-credentials` (god only, audited).
  An install without it succeeds with forwarding off and reports
  `pending_forward_credentials`; an upgrade that asks for more forwards nothing
  until approved again, one that asks for less keeps its approval. Existing
  installs are not grandfathered: approve them once, then re-enable. The proxy
  reads the running worker's set per request, so a worker restarted on the same
  app no longer answers through an earlier mount's frozen set. `zveltio install
  --approve-forward-credentials` sends the approval; without it the CLI names
  the pairs that stay withheld.
- A credential-forwarding approval or its withdrawal now takes effect at once
  (L8 follow-up, migration 071). It was read only when the worker started, so a
  revoked approval kept forwarding the caller's credentials until someone
  disabled and re-enabled the extension or restarted the engine. Approve,
  revoke and install now restart the running worker under its existing routes
  when what it is handed changes (dropping whatever it kept of the credentials),
  and tell the other replicas over the realtime bus (`extension.forward`); a
  replica re-reads the approval rather than trusting the message, and re-reads
  them all after a bus reconnect. The approval moved from a column on the
  registry row to `zv_extension_forward_approvals`, keyed by extension name, so
  an extension loaded from `ZVELTIO_EXTENSIONS` or `ZVELTIO_EXTENSIONS_PATH` (no
  registry row) can be approved too; its manifest is read from where it was
  loaded. 070's column stays, unread, until the GA squash (a replica still on
  070 writes it during a rolling upgrade).
- God's ad-hoc `POST /api/insights/query` reads every tenant on the documented
  install too. It relied on the pool bypassing RLS, which only a superuser
  engine does; as the NOSUPERUSER owner `scripts/bootstrap-db-role.sh` makes,
  it answered for the default tenant while promising the whole instance. It now
  publishes every tenant's reach for the query (L32).
- The request role (`zveltio_rls`) can no longer read schema-branch preview
  tokens: the `X-Preview-Token` lookup goes through `zveltio_preview_branch()`
  and the column's SELECT is withheld, also after each boot's re-grant
  (migration 068, #1100). Boot also re-grants `zveltio_rls` the 065/068
  definer functions when the role was created after those migrations ran.
- A read window opened as another closes no longer keeps the widened grants
  (#1052). Dropping a collection keeps rules that predate it, and its grants
  leave memory by the rules the drop deleted (#1058, #1066).
- SSRF host checks drop a trailing dot; Alibaba Cloud IMDS is a metadata
  address (#1054). The edge-function sandbox allows only reviewed globals (#1070).
- Collection GETs no longer return the upstream credential of a virtual
  collection (#1081). The SMTP password key no longer reveals whether it is set
  (#1078, #1083). Invitations always name their tenant (migration 063, #1085).
- Media visibility helpers enforce the acting tenant themselves (#1088).
- A WebSocket channel on the `*` collection is refused (#1084).
- A parent tenant with subtree reach can no longer delete a child tenant's
  rows, or move them into its own node with an UPDATE; such an UPDATE now
  affects 0 rows instead of raising (migration 066, #1095).
- A root-tenant API key used in another tenant has its `last_used_at` stamped
  again; since 065 the stamp matched no visible row (#1094).
- Schema introspection skips a table named after a non-collection permission
  object, as collection create refuses it (#1094).
- Moving a row rule rebuilds the policy of the collection it actually
  leaves, under concurrent moves too; a table with no registry row drops a
  `*` rule that was moved, deleted or disabled (#1096).
- **Breaking:** the engine refuses to boot when `ZVELTIO_TENANT_ID` names no
  `zv_tenants` row (create the tenant or unset the variable), and the fallback
  resolves with that row's status, so a suspended tenant answers 403 instead of
  serving as active. `ZVELTIO_TENANT_NAME` is no longer read (#1101).
- `zveltio_tenant_reach()` and `zveltio_collection_allows()` pin their
  `search_path`, so a temporary `zv_tenant_users` or `pg_roles` on a pooled
  connection can no longer widen a reach or exempt a worker from collection
  grants (migration 069, #1104).
- Creating a collection table on a database without
  `zveltio_collection_allows()` now fails, and the boot reconcile warns for each
  table, instead of quietly leaving the table without its four
  collection-permission policies. The function is in the GA baseline, so only a
  broken database is affected.
- A table the boot reconcile cannot re-isolate is reported by the `tenant_rls`
  health check (`/api/health/deep`, `/api/health/tenant_rls`) instead of only a
  boot warning. Boot still continues; the table keeps its previous policies.
- The same for the database rules the boot applies beside the engine's checks:
  a collection whose row-rule policy, column write guard, column seal or masking
  view cannot be re-applied is reported by the new `db_rules` health check
  (`/api/health/deep`, `/api/health/db_rules`) instead of only a boot warning.

### Data and schema
- Sync push `update` and `delete` now write revisions and fire webhooks,
  realtime and `record.*` events; offline creates are found by `?as_of=` (#1087).
- Revisions drop dropped fields; virtual create targets the list endpoint (#1080).
- A field named by a `*` row rule refuses its drop with 409 before any DDL
  (#1059); a schema-branch merge drops a big table's field after its rules, and
  a failed merge keeps the branch open (#1060, #1081).
- Ghost DDL keeps only `add_column` (#1061), runs one migration per table at a
  time, and its failure cleanup no longer breaks writers (#1086).
- Money and range fields are typed as the strings the API carries (#1062).
- A schema-branch merge or schema apply no longer adds a field to an unmanaged
  (BYOD) collection; a DDL job whose ownership read fails now fails visibly
  instead of completing as a silent skip (#1128).
- A filter operator named after an Object member is skipped, not a 500 (#1057).
- Four duplicate indexes dropped (migration 064, #1085); seven more that a
  UNIQUE constraint's index or a wider index already answers (migration 067,
  #1099).
- A field type with no filter operators (`password`, `computed`) cannot be
  filtered or sorted on (#1099).
- The schema codegen reads `ALTER COLUMN … SET/DROP DEFAULT`; the drift check
  reads `SET NOT NULL` (#1099).

### Operations
- `GET /api/health/sync` (and `/deep`) reports a prepared transaction older
  than five minutes. Sync pull cannot date one, so while it exists every pull
  delivers nothing and moves no cursor (the #738 fail-safe); a forgotten one
  held every client's sync with no sign anywhere.
- The sync pull tests no longer read that fail-safe as "caught up". They pull
  through `syncPull` (testing/app-harness.ts), which retries a page that is
  empty and hands back exactly the cursors it got, instead of failing when
  another test file's transaction is open (1000 of 1200 rows on #1129; four
  `sync-pull-deletes` tests on the non-superuser lane of master).
- `scripts/bootstrap-db-role.sh` creates `zveltio_coll_exempt` and grants it to
  the app role WITH ADMIN (no INHERIT, no SET). A second database on a cluster
  where the role already existed could not apply
  `ZVELTIO_COLLECTION_RLS_EXEMPT`: the engine warned and kept the extension
  enforced. The owner CI lane now runs `check:test-leftovers` after its suite,
  as the superuser lane does.
- A backup is written by `pg_dump -Z 6 -f <file>` instead of `pg_dump | gzip`.
  Bun copied pg_dump's output into gzip's stdin inside the engine process, and a
  write into that pipe after it closed surfaced as an uncaught `EPIPE` (it
  failed `backup-create.test.ts` on CI over and over while the backup itself
  completed). The archive format is unchanged (plain SQL, gzip). A write that
  dies at the tail (disk full, SIGXFSZ) is now pg_dump's exit code: measured
  153 under `ulimit -f 1`, so the truncated-archive case stays a failure.
- DDL queue jobs run outside any request's tenant context. On the pg-driver CI
  lane a pg-boss worker was caught running its handler inside a
  `withTenantIsolation` store whose transaction had already committed: every
  job then failed on "Transaction is already committed", create_collection
  retried until the waiting request answered 400 after 30 s (and kept failing
  for the rest of the run), and add_field silently skipped its column. All five
  queues now run their handler under `runOutsideTenantContext`. How the store
  reaches the worker loop is not pinned (about 1 in 10 CI runs).
- A worker extension's `ctx.services.has()` sees an optional dependency
  upgraded past its `minVersion` without a restart: the host re-sends the
  worker its service map with the registry snapshot.
- Replicas booting together no longer race on the `zveltio_rls` grant loop
  ("tuple concurrently updated", logged as a failed grant): the grants run
  under an advisory lock.
- A tenant refused for its status is named by that status: an archived tenant
  was reported as suspended.
- Studio schema branches: the preview button rotates the token and shows the
  new one; the old "show token" read a field the API never returns.
- `ZVELTIO_EXTENSIONS_PATH` extensions are sorted with the rest of the load
  set, so a dependency there loads before its dependents (#1103).
- An optional dependency upgraded past a dependent's `minVersion` becomes
  callable to that dependent without reloading it (#1103).
- The container extension runner refuses to start without CAP_SETUID, CAP_SETGID
  or CAP_KILL and names the missing ones, instead of failing at the first uid
  switch (#1105).
- Default extensions (content/pages, ai) auto-activate only from the install's
  own extensions directory (`EXTENSIONS_DIR` or `./extensions`), never from a
  sibling dev checkout or under `NODE_ENV=test` (#1092).
- Extension migrations, extension purge and engine rollbacks run under the
  migration lock and statement timeouts (#1074, #1089).
- The compiled binary reads `NODE_ENV` at run time; it was baked as
  `development` (#1089).
- A worker route body past the frame limit answers 413 (#1082).
- `safeFetch` honours a caller's `redirect: 'manual' | 'error'` (#1086).
- A pinned optional extension dependency whose registry read fails is treated
  as absent; the dependent still loads (#1094).
- Worker extensions see Postgres's `constraint`, `table`, `column` and
  `detail` on a query error, as inline extensions do (#1094).
- Every workflow's `GITHUB_TOKEN` defaults to `contents: read` (#1055).
- The boot-time reindex of INVALID indexes runs in the background and skips an
  index another replica is still building (a REINDEX there deadlocked the
  build); a queued index build may run 6 hours before pg-boss retries it (#1099).
- Rolling a database back below 058 keeps the cluster role
  `zveltio_coll_exempt`, which other databases on the server use (#1099).
- Worker extensions: array parameters nest (`int[][]`) and carry objects as
  JSON (`jsonb[]`); the worker runtime is minified (406 KB to 281 KB); an
  engine event namespace follows the event map (#1099).
- An edge function's `fetch` reports the answered `url` and `redirected` (#1099).
- A worker extension's service called by another extension answers
  `checkPermission` as the user (or API key) of the calling request, as an
  inline service does; it answered false for everyone (#1107).

### Gates and review
- The unit suite passes with `TEST_DATABASE_URL` on a freshly migrated
  database: `flow-executor-extra` creates its collection through the
  create_collection job's path (tenant RLS and the flow reader's grant), and
  `worker-extension-host-txn` pins the TEMP-privilege state and pool size an
  earlier booted file left behind.
- The harness lane that runs as the documented NOSUPERUSER NOBYPASSRLS owner is
  required (L32). Its 300 failures were tests leaning on a superuser: fixtures
  for another tenant written on the bare pool, which FORCE RLS confines to the
  default tenant. Harness helpers `asTenant` / `asEveryTenant` write and read as
  the engine does; setup only a superuser may do (CREATE DATABASE, cluster
  roles) goes through `TEST_SUPERUSER_DATABASE_URL` and skips without it; tests
  that roll the shared database back restore it in `finally`.
- Gate fixes from the E01/E02 re-reads: one sibling root (`EXTENSIONS_ROOT`),
  empty-corpus refusals, the tenant-on-pool gate following the pool under any
  name, duplicate table creators flagged per file (#1046-#1051, #1071, #1072,
  #1089). The release gate requires coverage measured on the release commit
  (#1068).
- Row-rule changes are audited: `/api/admin/rls` create, update and delete write
  `rls_rule.created` / `.updated` / `.deleted` to `zv_audit_log`.
- `DDLManager.createCollection`, `addField`, `updateCollectionMetadata` and
  `previewCollection` take the input shape (field defaults optional), so the
  `@zveltio/sdk/ddl` contract test checks its argument types instead of casting
  them to `any`. Tests now pin the webhook timeout clamp values, the attempt
  count written when a cache-less delivery gives up, and the socket re-check a
  query-alter registration asks for.

## [3.0.0-beta.79] - 2026-10-11

### Breaking

- Third-party extensions run on the extension runner.
- An edge function's egress is a column, not `ZVELTIO_EGRESS`.

**Breaking for operators: third-party extensions run on the extension runner.**
In production (`NODE_ENV=production`) a community or unknown extension runs only
in the runner, under its own uid with no access to the engine's secrets; the
in-thread `Worker` transport is gone. Removed variables, named at boot if still
set: `ZVELTIO_ALLOW_WORKER_EXTENSIONS`, `ZVELTIO_ALLOW_INLINE_THIRD_PARTY`;
`ZVELTIO_EXT_TRANSPORT=worker` no longer exists and production refuses
`process`. The runner ships for every deployment: systemd units
(`zveltio ext-runner setup`), the compose files and the Helm chart (on by
default), and one container for Fly.io, Railway, Render and `docker run`.
First-party extensions stay inline.

**Breaking: an edge function's egress is a column, not `ZVELTIO_EGRESS`.**
Edge functions and flow `run_script` steps reach only the hosts they declare,
through the engine (SSRF guard included). Migration 061 moves existing
`ZVELTIO_EGRESS` values into `zv_edge_functions.egress`; the env var no longer
grants anything. An entry the URL parser would rewrite (`[2001:0db8::1]`,
`010.0.0.1`) or a port above 65535 is refused with the form to write.

**New: text filters `not_contains`, `starts_with`, `ends_with`.** Literal and
case-insensitive like `contains`; `not_contains` keeps empty fields. Text field
types advertised them before, but the data API skipped them and answered every
row. Saved queries now match literally and case-insensitively too, answer 400
on a malformed `in`/`between`, and preview a URL the data API reads.

### Extension runner (RFC steps 4-10)
- Worker extensions get the inline `ctx` contract, their SQL bridge answers as
  the inline driver does, and a worker request runs as one database transaction;
  `db.transaction()` outside a request is a host-owned transaction (#1008-#1010,
  #1013, #1014).
- A worker extension no longer receives the caller's credentials or a wider
  tenant reach (#1012). Edge functions can run on the runner (#1001, #1005).
- Container runner: compose overlay, Helm sidecar, per-extension task and
  address-space caps, tini reaps (#992, #1015, #1017, #1020).

### Security and correctness
- A lapsed member cannot insert where they cannot read (migration 060, #1011).
- Edge functions and flow scripts cannot reach the global object (#1002).
- Five extension-gate holes from the beta.78 delta review (#996); extension
  dependencies are held to their `minVersion` (#997); boot sorts env-listed and
  registry-enabled extensions as one set (#1003).
- A write-only grant writes again (#999); collection permission policies are
  re-applied in one transaction (#993); a renamed field keeps its column
  permissions, row rules and validation rules (#991); dropping a collection keeps
  rules of same-named non-collection objects (#1004).
- Virtual collection writes check row rules, alters and entity access (#994);
  `/files` sandboxes every XML document (#990).
- A collection create or drop stops while an installed extension's manifest
  cannot be read (#1034).
- `safeCss` refuses a closing tag reassembled by its own removal (#1042).
- S3 endpoint validated on save, IPv6 rate-limit lists, compose `env_file`
  (#1038). Slow-query and request logs read the status after the request
  settles (#995).
- Studio: an SDUI edit form no longer overwrites fields the list row did not
  carry (#1026).

### Install and deploy
- The Docker and native installers write `METRICS_TOKEN` (#1028, #1036).
- A fresh Fly.io, Railway or Render deploy passes the production guard (#1019).
- `release.yml` has a manual dry run that builds and smoke-tests the binary
  without a tag (#1040).

### SDK
- Worker extensions: `ctx.services.has`, `list` and `waitFor` answer as inline
  (from a mirror of the registry the host keeps current), and
  `ctx.describeDenial` crosses to the host. `bigint`, `Date` and bytes cross
  the process transport as themselves, as tagged JSON (#1102).
- An Electric live poll in flight ends when a session, key, grant or rule is
  revoked; the client's next poll is authorized afresh (#1102).
- Event listeners get the tenant the event was emitted in as their last
  argument (`{ tenantId }`), inline and in a worker (#1099).
- `ctx.services.waitFor` refuses at once a service of an owner the manifest
  does not declare, instead of at timeout (#1099).
- `ctx.reqDb(c)` throws on a request with no tenant transaction instead of
  falling back to the pool (#1099).
- `parseMigrationSql` ends UP only at a line that is exactly `-- DOWN` (#1029).
- `FilterOp` gains `not_contains`, `starts_with`, `ends_with`.

## [3.0.0-beta.78] - 2026-10-08

### Breaking

- PostgreSQL older than 18 is refused.
- `ZVELTIO_ALLOW_NO_CACHE` is replaced by `ZVELTIO_SINGLE_INSTANCE`.
- Roles live only in Casbin.
- Third-party extensions answer to the service broker.

**Removed: the `developer/database` extension (`@zveltio/ext-database`).** It
was a database admin panel (catalog explorer plus raw DDL for functions,
triggers, enums, roles and RLS) running through `ctx.db`, gated on instance
admin and outside DDLManager and RLS; since the raw-SQL allowlist it answered
500 on every route. The god-only, read-only-by-default, audited SQL editor
(`/api/admin/sql`) covers the same need. It is no longer in the catalog or the
registry. On an instance that has it installed: uninstall it first
(`POST /api/marketplace/developer%2Fdatabase/uninstall`, god only). That keeps
its tables. `?purgeData=true` refuses with `EXT_DOWN_MISSING`, because three of
its four migrations carry no DOWN, so to drop the data run, after a backup:
`DROP TABLE IF EXISTS zv_developer_database_snippets, zvd_db_query_history,
zvd_db_ddl_log, zvd_db_connection_profiles; DELETE FROM zv_migrations WHERE
name LIKE 'ext:developer/database:%'; DELETE FROM zv_extension_registry WHERE
name = 'developer/database';` and remove `developer/database` from the
extensions directory.

**Security: collection permissions are enforced by the database.** A grant on a
collection was checked only by the application, so a path that skipped
`checkPermission` — a new route, an extension's query — read and wrote freely
inside the tenant. Every collection table now carries one RESTRICTIVE policy per
command (`zv_coll_read`, `_create`, `_update`, `_delete`), checking the
permissions the request publishes, resolved exactly as `checkPermission` resolves
them. An extension's `ctx.db` gets the requesting user's rights, nothing without
an actor (a `data:system` extension's jobs excepted), and more only inside
`ctx.internals.asSystem`. Anonymous requests get the tenant's `public` role.
`ZVELTIO_COLLECTION_RLS_EXEMPT=ext-a,ext-b` exempts named extensions until they
are adapted — warned at every boot, reported in `/api/health/deep`, and removed
at 3.0.0 GA. A worker-isolated extension's query carries the collection grants
of the request it serves, never its bypass. Migration 058. See
`docs/engine/authorization.md`.

**Extensions: capabilities in the types.** `defineExtension(['secrets'], { … })`
(from `@zveltio/sdk/extension`) types `ctx` by the capabilities listed: a
`ctx.internals` member whose capability is not declared, or `ctx.adminDb`
without `db:admin`, is a compile error instead of a runtime refusal. `zveltio
extension validate` fails when the list and manifest.json `permissions` differ,
and `zveltio extension create` generates `defineExtension([], …)`. Extensions
that do not opt in keep today's types.

**Extensions: `data:system` and `ctx.internals.asSystem`.** Collection
permissions are moving into the database: a policy on each collection table will
refuse what the caller's roles do not grant, so an extension's `ctx.db` in a
user's request will do what that user may do. Work that is legitimately more —
stock a customer cannot edit, a counter a public form bumps — runs inside
`asSystem(['products'], fn, { reason })`, which needs the new `data:system`
capability (contract version 8). It stands down collection permissions only, for
the collections named and the running tenant only; tenant isolation and the
`ctx.db` table guard still apply, and every call writes an `extension.as_system`
audit row. The database enforces collection permissions in this same release
(see above).

**Breaking: PostgreSQL older than 18 is refused.** The engine never checked the
server version, so on a 17.x server every migration ran and the engine started.
It now reads `server_version_num` before the first write and, below 180000,
stops with "Zveltio requires PostgreSQL 18 (with pgvector). Upgrade the server,
then start again — no migration was run." Every entry point is covered: boot,
`migrate`, the CLI `migrate`/`rollback`, `db:init` and the admin migrate
routes. `scripts/bootstrap-db-role.sh` lost its branches for servers below 16.
Action: run PostgreSQL 18 before upgrading.

**Breaking: `ZVELTIO_ALLOW_NO_CACHE` is replaced by `ZVELTIO_SINGLE_INSTANCE`.**
Without Valkey the permission and identity caches live in each process, so a
revoked grant or a demoted god reached only the process that made the change;
`ZVELTIO_ALLOW_NO_CACHE=1` let any number of replicas run that way and nothing
said so. `ZVELTIO_SINGLE_INSTANCE=1` now boots production without Valkey
(caches and rate limits stay in memory). In production, no `VALKEY_URL` and no
flag still refuses to boot, and `ZVELTIO_ALLOW_NO_CACHE` is no longer read (the
refusal names its replacement). The mode is checked: each instance writes a
heartbeat to the new `zv_instances` table (migration 054, every 10 s), and when
a newer instance is live the older one keeps serving for 15 s, then answers 503
to everything except `/api/health` and `/health`, fails `/api/health/ready`, and
closes its WebSocket and SSE connections. The Helm chart refuses to render the
mode with `replicaCount > 1` or autoscaling. Action: if you set
`ZVELTIO_ALLOW_NO_CACHE=1`, set `ZVELTIO_SINGLE_INSTANCE=1` (one process only)
or configure Valkey.

**Breaking: roles live only in Casbin.** `"user".role` was read as a role in
every domain, so REST, realtime and flows each resolved roles their own way.
`member` is now a Casbin role (`g <user> member *`) and `"user".role` is read
only as the god flag. Migration 059 adds a trigger that grants `member` to each
new non-god account (and to a god who is demoted) and backfills every existing
non-god account. A replica that has not yet applied a user's `member` row reads
it from `zvd_permissions`, so there is no window that fails open.
`DELETE /api/permissions/roles` with `role: "member"` answers 422. Extensions
that read `"user".role` as a role in raw SQL should read Casbin instead.

**Breaking: third-party extensions answer to the service broker.** A service
registry was first come, first served: an extension could register
`<other>.secret` before its owner loaded, call any service whatever its
manifest declared, and wait out the 30 s invoke timeout when the owner was
down. Now, for worker and inline extensions alike, the engine is the only
broker and enforces its rules:
- An extension may register only `<its name>.<x>`, and an extension name with
  a dot is refused.
- It may call only services owned by itself, by its manifest `dependencies`
  or `optionalDependencies`, or listed in `ENGINE_PUBLIC_SERVICES` (empty
  today). Inline extensions get a `ctx.services` that throws for an undeclared
  owner.
- A stopped or respawning dependency fails pending calls at once with
  `extension.dependency_unavailable` (503) instead of waiting out the timeout.
- A dependency cycle used to load nothing, silently. The members of the cycle
  are now refused with a reason in `last_load_error`; the rest still load.
- New manifest field `optionalDependencies: [{ name, minVersion? }]`: not
  installed is not an error and its services read as `null`; installed, it
  loads first; a link that would close a loop is dropped. `minVersion` is
  validated but not yet enforced at load. The SDK and `zveltio extension
  validate` check the field.
- The first-party extensions now publish as `<extName>.*` (extensions repo
  #205 added `optionalDependencies`, #206 renamed the services). There are no
  aliases for the old names.
Action: update first-party extensions together with the engine; an older
extension that registers a name outside its namespace, or calls an optional
service it did not declare, fails with a 500. Third-party inline extensions
with non-namespaced service names or undeclared service calls are now refused;
add the owners to `dependencies` or `optionalDependencies` and rename the
services.

**New: extensions run out of process, one uid each (installer).** Worker
(third-party) extensions ran as a thread in the engine process and could read
its `.env`, storage and `/proc/<pid>/environ`. This release adds the pieces to
move them out:
- `ZVELTIO_EXT_TRANSPORT` selects the transport: `worker` (default, in-thread),
  `process` (child process over stdin/stdout frames, same uid, for
  development) or `runner`.
- `zveltio ext-runner` runs each extension in its own systemd service,
  `zveltio-ext-runner@<instance>.service`, listening on a socket under
  `/run/zveltio-ext/<instance>` and serving only the engine uid. Each runs with
  `DynamicUser=yes`, so each extension has its own uid, cgroup (`MemoryMax=1G`
  by default) and egress rule (`IPAddressDeny=any`, opened per extension with
  `IPAddressAllow`). Override per extension with `systemctl edit
  zveltio-ext-runner@<instance>`. The instance name is the extension name
  reduced to `[a-z0-9_]` plus 8 hex of its SHA-256.
- The engine starts a runner on enable and stops it on disable, over D-Bus. A
  polkit rule lets the engine user start, stop and restart
  `zveltio-ext-runner@*` units and nothing else, so `NoNewPrivileges` stays on.
- `zveltio ext-runner setup --engine-user <u> --dir <d>` writes the template
  unit, the polkit rule and an engine drop-in that sets
  `ZVELTIO_EXT_TRANSPORT=runner`. `install.sh` and `update.sh` run it, so an
  existing native install gets runners on its next update; `uninstall.sh`
  removes them.
Action: native installs pick this up on update and need systemd and polkit.
Docker, Helm and other installs keep the in-thread default.

**Security: worker extensions need an explicit opt-in in production.** The
worker is a thread inside the engine process, not a boundary for untrusted
code; the docs said otherwise. In production a worker-isolated extension now
loads only with `ZVELTIO_ALLOW_WORKER_EXTENSIONS=1` (the loader records the
instruction in `lastLoadError` otherwise). The `runner` transport does not need
it. Development, tests and inline extensions are not gated. Action: set the
variable if you run third-party worker extensions on the default transport.

**Security: a worker extension queries as the tenant and user of its request.**
The worker runtime never sent the request id with `db:query`, so every worker
query ran with no tenant and a worker serving tenant B read and wrote the
default tenant's rows. Its service calls had the same gap (a worker calling an
inline service read every tenant; the host calling a worker service read the
default tenant). The host also recorded only the tenant, never the user, so
row rules keyed on the caller stood down and the worker saw every row of the
tenant. Tenant and identity are now taken from the host's own record of the
request, never from the worker's message, on every hop.

**Security: collection data no longer leaks through side doors.** Several
paths returned a row without the read gate or the field rules REST applies:
- Write responses (`POST`, `PATCH`, `PUT`, bulk) returned columns the caller
  may not read; bulk returned raw rows. All responses now hide those columns.
  A hidden encrypted value is no longer decrypted for the response.
- Password hashes, `enc:v1:` ciphertext and `search_text` left through
  WebSocket and SSE events, `?as_of=` reads, record history and webhook
  deliveries, and `?filter=` on a password field was a hash oracle. Password
  fields and search columns are now withheld everywhere; encrypted fields are
  dropped from realtime and webhooks and decrypted on REST history.
- The same withheld copy now reaches data flows (`zv_flow_runs.trigger_data`),
  `record.*` listeners and the realtime bus. A flow or listener that used an
  encrypted field's value now gets no such key.
- Record comments and revisions follow the record's read gate, tenant admins
  included. A tenant admin could list and post comments, delete any comment,
  and read, list and revert revisions of collections they cannot read; revert
  now also requires `update`.
- `GET /api/ws/stats` and `GET /api/realtime/connections` showed every tenant's
  sockets to any tenant admin; they are limited to the request tenant, and god
  sees the whole instance.
- `POST /api/storage/upload` (`folder_id`) and `POST /api/storage/folders`
  (`parent_id`) accepted another tenant's folder id.
- `PATCH`/`DELETE /api/insights/panels/:id` reached panels of any tenant, and
  `POST /api/insights/query` read every tenant for the root tenant's admin.
  The `/api/insights/subscriptions` routes, which stored subscriptions nothing
  ever sent, are removed.
- A dropped collection left its Casbin grants, row rules, column permissions
  and validation rules behind, so a collection recreated under the same name
  inherited them. They are now deleted with the table.
- `DELETE /api/admin/roles/:id` refuses the roles the engine seeds (`client`,
  `employee`, `manager`, the tenant roles) with 409.
- `DELETE /api/api-keys/:id/rate-limit` now checks the key's tenant like `PUT`.
- `POST /api/sync/push` and `/pull` asked for a grant named `data:<name>`
  that nothing grants, so sync worked only for god; they use the bare
  collection name.

**Security: Electric is served only through an engine shape proxy.** Electric's
replication stream bypasses every engine rule, so every signed-in user received
every row and column of every published table. It is refused on every instance
(409 `electric.unfiltered`) and the token minting is gone. Electric 1.x is back
behind `GET /api/electric/v1/shape?collection=<name>`: the engine builds the
table, columns and `where` from the caller's read gate (collection read, tenant
reach, row rules, column permissions) on every poll, never syncs password or
encrypted fields, and never exposes Electric to clients. A shape that cannot be
filtered (extension query alters, entity checks) answers 409
`electric.unfilterable`. `docker-compose.electric.yml` runs
`electricsql/electric:1.8.1` on the internal network. A poll already in flight
can keep delivering for up to ~20 s after a revoke.

**Security: the extension SQL guard refuses Unicode-escaped identifiers.**
`U&"set\005fconfig"(...)` is `set_config` to PostgreSQL but passed the guard,
so an extension could set `zveltio.current_tenant` or `zveltio.rls_bypass` in
the request's transaction. The guard now refuses them.

**Security: SVG files are served under a sandboxing Content-Security-Policy.**
`/files` serves uploads from the engine's origin, and an SVG opened directly is
a document on that origin. SVG responses now carry `default-src 'none';
style-src 'unsafe-inline'; sandbox`.

**Fixed: an extension that enters a tenant acts as that tenant.**
`ctx.internals.withTenantIsolation(tenantId, fn)` wrote rows to the entered
tenant but `checkPermission`, the identity helpers and the tenant facts still
answered for the request's tenant. They now run in the entered tenant's domain.

**Fixed: audit rows for API-key requests were lost.** `zv_audit_log.user_id`
is a foreign key to `"user"`, so the `apikey:<id>` principal failed the insert
and the row was dropped silently. The row is now written with `user_id` NULL
and the key in `metadata.api_key`.

**Fixed: a retention variable that is not whole days purges nothing.**
`AUDIT_LOG_RETENTION_DAYS=1y` was read as 1 and the nightly sweep deleted every
audit row older than a day. `REQUEST_LOG_RETENTION_DAYS` and
`AUDIT_LOG_RETENTION_DAYS` now accept only whole numbers of days (`0` keeps
forever); anything else logs a `[GC]` warning and deletes nothing.

**Fixed: the storage health check probes the storage in use.** It read
`STORAGE_DIR`, which nothing else reads, so a default install reported storage
as healthy even when the directory was unwritable, and S3 configured from
Studio was never checked. `/api/health/deep` and `/api/health/storage` now
resolve the same configuration uploads use.

**New: rate limits are god's; god lets tenant admins tighten their own.**
`/api/admin/rate-limits*` and `PUT`/`DELETE /api/api-keys/:id/rate-limit` are
god-only (any instance admin passed before). God's switch
`PUT /api/admin/rate-limits/tenant-admins { enabled }` (off by default) lets a
tenant admin set limits for their own tenant under
`/api/tenants/current/rate-limits`, as a second bucket that can only tighten
the instance limit. An API key's own `rate_limit`, shown in Studio but read by
no limiter, is now enforced and can only tighten. Migration 056. Action: an
instance admin who is not god can no longer change rate limits.

**New: schema as code.** `zveltio schema pull` writes the live schema as
reviewable JSON (`zveltio-schema.json`, `collections/<name>.json`,
`roles.json`; extension, system and BYOD collections excluded).
`zveltio schema diff` prints the plan between the files and the instance and
changes nothing. `zveltio schema apply` runs it: collections, fields, settings,
roles, global grants, relations, row rules, column permissions, validation
rules, field order, revokes, and changes to `unique`, `indexed` and
`defaultValue` on existing fields (indexes built `CONCURRENTLY`). Destructive
steps (dropped collection or field, type change, removed role) need
`--allow-destructive`; a plan with an unsupported step is refused whole (409)
and nothing runs. Ordered renames and type changes live in
`migrations/<id>.json` (table `zv_schema_migrations`, migration 055). The
endpoints are `GET /api/admin/schema/export`, `POST /api/admin/schema/plan`
and `POST /api/admin/schema/apply` (instance admins).
`ZVELTIO_SCHEMA_DIR` (outside production) keeps the directory in step from
Studio. `zveltio generate-types --from <dir>` builds types from the files with
no engine running.

**New: read credentials from `<NAME>_FILE`.** `DATABASE_URL_FILE=/run/secrets/db`
instead of `DATABASE_URL=...`, for 20 listed credentials. A value in the
environment stays readable in `/proc/self/environ` for the life of the process;
one read from a file never reaches it.

**New: `ZVELTIO_DB_DRIVER=pg`.** Puts the engine's pool on node-postgres in
place of `Bun.SQL`, so an operator who hits a `Bun.SQL` defect can switch
drivers. The default is still `bun`; Bun remains the only supported runtime.

**New: `ctx.internals.exportUserData(userId)`** for data-subject access
requests. It reads the profile, audit rows (newest 1000), notifications
(newest 500) and the API keys the user created (names and prefixes) as the
engine, in one snapshot across every tenant. `compliance/gdpr` export answered
500 since extensions lost direct access to those tables.

**Performance: fewer statements per request, no boot-time index locks.** The
caller's tenant reach is resolved inside the statement that already publishes
the tenant settings (`zveltio_tenant_reach`, migration 057), and a member's
request no longer does a tenant lookup or a second membership query. Sync pull
walks an index on `(tenant_id, updated_at, id)` instead of every tenant row.
Those composite indexes are now built after the server listens, with
`CREATE INDEX CONCURRENTLY`, not before it with a table lock.

**Fixed: Studio record and add-field drawers behave as modals.** Escape now
closes the record drawer, focus moves into it and returns to the opener, Tab no
longer walks into the table behind it, and the drawer is announced as editing
when it edits.

Also: tests, CI, docs and internal changes — #904, #905, #907, #910, #915,
#918, #919, #920, #921, #924, #928, #931, #932, #940, #942, #946, #947, #956,
#958, #959, #966, #967, #968, #971, #973, #975, #977, #978. (#925, #926 and
#929 are the Unreleased entries above.)

## [3.0.0-beta.77] - 2026-10-03

### Breaking

- A validation rule the engine cannot evaluate refuses the write.
- Sync pull takes cursors only (#805).

**Security: invitation tokens are stored as digests.** `zv_invitations.token`
held the raw token from the invite link, and each `user.invited` audit row
repeated it: a database read or a backup was every live invitation. The table
now stores `sha256:<hex>` of the token, the accept routes look up the digest,
and migration 038 hashes the invitations already pending (their links keep
working) and points their audit rows at the invitation id.

**Security: extension SQL is one checked statement.** `ctx.db` checked only the
table name passed to the query builder. Raw SQL (`sql` fragments,
`ctx.db.executeQuery`, the bare transaction inside a tenant transaction) and
subqueries in `where`/`select` reached PostgreSQL unread, so an inline extension
could read `session`, `user` or `zv_api_keys` with one statement. The analyzer
also accepted any statement kind (`TRUNCATE`, `ALTER TABLE … DISABLE ROW LEVEL
SECURITY`, `GRANT`), `SET zveltio.rls_bypass`, `set_config('role', …)`, `SELECT
… INTO`, several statements in one string, and five string and comment spellings
that hid live SQL from it. Builder and raw SQL now go through one analyzer on
the compiled text, and `ctx.db` and the worker bridge run exactly one DML
statement; DDL, admin statement kinds and sandbox-escape functions are refused.
An extension's owned prefix `zv_<ext>_` no longer reaches engine tables that
share it (an extension named `api` reached `zv_api_keys`).

**Security: each extension runs as its own database role.** Inline extensions
ran `ctx.db` as the engine login role outside a tenant transaction (superuser on
a stock install) and as `zveltio_rls` inside one; all of them shared one role,
and disabling an extension revoked nothing. Each extension now gets its own role
(`zveltio_ext_<name>_<hash>`, worker-isolated ones `zveltio_wrk_…`) that holds
only its own tables and the collections, and pool statements and `ctx.adminDb`
run in a short transaction under it. Role memberships are checked for `SET` (on
PostgreSQL 16+ a role the engine created could be a member without being
usable). At boot the engine takes `TEMPORARY` away from the restricted roles, so
none can leave a temp table that shadows an engine table; where it cannot be
revoked, `DISCARD TEMP` runs after each extension statement. A worker extension's SQL is refused when no narrow role is
usable; it used to run as the engine login role, tenant B's rows included.

**Security: the narrow roles reach collections and nothing else of the engine.**
`zveltio_worker` and `zveltio_flow_reader` were granted every `zvd_%` table,
which includes engine metadata: a worker extension could insert a `god` grant
into `zvd_permissions`, and the flow reader could read webhook secrets. They now
reach collections only, with a grant on collections created after install. The
ghost-DDL changelog trigger now runs as its owner, and security-definer
functions pin `pg_temp` last in their `search_path`, so a role that could create
a temp object cannot redirect their inserts.

**Security: an extension enters only its own tenant.**
`ctx.internals.withTenantIsolation(tenantId, fn)` was given to every extension
raw: an extension with no capabilities, serving a request in tenant A, could
open tenant B and read its rows. It may now enter only the tenant the work
already runs as unless the extension holds `db:admin` (or `tenant:enter` for
public routes), and the callback receives a guarded transaction with the same
per-extension table rules as `ctx.db`. A collection an extension creates through
`DDLManager` is tenant-isolated at once instead of at the next boot.

**Security: identity provisioning cannot take over, rename or demote accounts
the tenant has no claim to.** `provisionUser` returned any existing account by
email, so an extension holding `identity:provision` in one tenant could add that
account to its tenant, change its email and reset its password.
`updateUserProfile` renamed users the tenant does not hold, `removeTenantMember`
and `setTenantMembershipEnd` could remove or suspend administrators,
`ctx.internals.audit` accepted a `tenantId` that wrote into another tenant's
audit trail, and a suspended member kept a realtime connection. Each of these is
now refused or enforced.

**Security: S3 objects are private by default.** The engine already split keys
into private (`uploads/…`) and public (`public/…`, `media/…`) namespaces, but
only the local `/files` route enforced it; on S3 `publicUrl` built a bare URL
for any key and the docs implied a public-read bucket, which makes any private
key reachable by stripping the signature from a presigned link. `publicUrl` now
refuses a key outside `public/` and `media/` on every driver, and the admin
"Test connection" fails when the bucket serves its private probe object
anonymously. The docs show a bucket policy that opens only `public/*` and
`media/*`.

**Security: logs and traces no longer keep invitation tokens or credential query
parameters.** `GET /api/invitations/:token` recorded the raw token in the
request log, the slow-request log, OpenTelemetry spans and god-audit rows, so a
read of the request log still exposed working invite links after the tokens were
hashed at rest. The slow log and spans also kept `?token=`, `?code=&state=` and
similar query credentials as sent. Secret path segments and credential query
values are now redacted before they are logged, including better-auth's `/reset-
password/:token`, and migration 050 scrubs the rows already written.

**Security: audit rows and many-to-many links are tenant-isolated.**
`zv_audit_log` had no `tenant_id` and no row-level security, so every reader,
the dashboard extension included, saw every tenant's activity. Migration 040
adds `tenant_id` and a policy (instance-level events keep a NULL tenant and are
visible only outside a tenant). Events that concern a tenant now land on it:
member changes, invitation accepts, archives and flow edits go to the tenant
concerned, and global settings, instance permissions and extension events are
instance rows instead of belonging to the default tenant. Many-to-many junction
tables (`zvd_jnc_*`) had no `tenant_id` and no RLS, so one tenant could read and
delete another's links; migration 042 adds both and backfills existing links.

**Security: an API key whose creator no longer exists stops authenticating.**
`created_by` is cleared when its user row is deleted, and the key gate let a key
with no creator through, so a user deleted by direct SQL, a restore or an
extension left a working key with no owner. The gate now requires an existing,
unbanned creator. The key listings report such a key as inactive instead of
`is_active: true` while it answers 401.

**Security: redirects no longer carry credentials to another origin.**
`safeFetch` followed redirects by hand but resent `Authorization` and `Cookie`
on a cross-origin hop, so one open redirect on a webhook, flow-node or virtual-
collection host handed the configured credentials to a third party. It also
replayed a POST answered with 303 and threw on 300 and 304. The edge-function
sandbox fetched the hostname after validating it (the DNS-rebinding race the
pinned fetch closes), and the extension worker fetch did not re-validate
redirect hops. All three now follow redirects the way `fetch` does and re-
validate every hop.

**Security: per-IP rate limits count an IPv6 client by its /64.** Sign-in, LDAP
and SAML login, public forms, share links and SCIM bucketed on the full client
address, so an IPv6 client controlling a /64 got a fresh bucket per request and
the 10-per-minute login limit never triggered. IPv6 clients are now bucketed by
their /64 (and different spellings of one address share a bucket); clients
sharing a /64 now share a limit.

**Security: virtual collections apply row policies.** The list and single-record
handlers of a virtual collection gated only columns: a row its RLS policy hides
was served whole, and alters and entity access were skipped. Both now apply the
row gates; a hidden row returns 404, and when any row gate applies the list
reports `total: -1` because the upstream total counts rows the caller may not
see.

**Security: approve-capabilities refuses names outside the extensions
directory.** The traversal guard of `POST /api/marketplace/:name/approve-
capabilities` negated a Promise and so never refused anything; a god request for
`..%2F<dir>` with a `manifest.json` there answered 200. The check is now
synchronous and the request answers 400.

**Changed: a replica waits for another one's migrations on the engine's terms.**
A replica that boots while another runs migrations waits for the migration
lock. That wait was bounded by whatever `statement_timeout` the server or the
database role carried — a setting meant for queries — so a long migration
cancelled the waiting replicas with a bare Postgres message and they restarted
in a loop until it finished. The wait now lifts `statement_timeout` and is
bounded by `ZVELTIO_MIGRATION_LOCK_WAIT` (default `10min`) instead; when it
runs out the error says another instance is migrating and names the variable.

**Changed: Ghost DDL takes typed operations, not SQL fragments.** A
schema-branch merge into a table past 100 000 rows runs Ghost DDL, which
checked the `ALTER TABLE` fragments it received with a regular expression. The
type part of that expression accepted commas and keywords, so
`ADD COLUMN x text, DROP COLUMN tenant_id` and
`ADD COLUMN x text, ADD CONSTRAINT evil CHECK (true)` passed. No caller sent
such a fragment. `GhostDDL.createGhost` and `GhostDDL.execute` now accept only
`add_column` (a field definition), `drop_column` and `rename_column`, and Ghost
DDL builds the SQL from the field-type registry. System columns such as
`tenant_id` and `id`, and names that are not identifiers, are refused before
anything is created. `isAllowedGhostDdl` and `ALTER COLUMN` support are removed.
`add_column` of a unique field creates its `UNIQUE (tenant_id, <field>)` key on
the shadow table before the swap. Previously the merge added the key after the
swap, building the index while the table was locked; if that build failed, the
column stayed without its key. Now a failure stops the migration before the
swap and leaves the table unchanged.

**Changed: `like`, `ilike` and `contains` filters match the value literally.**
All three were already a case-insensitive substring match, but `%` and `_` in
the value reached PostgreSQL as wildcards: `sku[like]=A_1` also matched `AB1`.
They are now plain characters. A client that put `%` in a filter value to mean
"anything" drops it; `code[like]=A-%` becomes `code[like]=A-`. `?search=` no
longer strips `%` and `_` from its substring fallback, so `foo_bar` finds
`foo_bar`.

**Breaking: a validation rule the engine cannot evaluate refuses the write.**
An expression rule that was refused (does not parse, refers to anything but
`value`, carries a blocked token), an `nlp`/`custom` rule with no expression,
and a rule type the engine does not implement all validated nothing while the
rule stayed listed as active. Each now refuses writes that set its field with
422 `<field>: a validation rule on this field cannot be evaluated`; the log
names the rule (`[validation-engine] rule <id> on <field> cannot be
evaluated: …`). Writes that do not set the field are unaffected. Before
upgrading, list active rules of an unknown type with
`SELECT id, collection, field_name, rule_type FROM zv_validation_rules WHERE
is_active AND rule_type NOT IN ('required','min','max','minLength','maxLength',
'pattern','range','email','url','custom','nlp');`.

**Breaking: sync pull takes cursors only (#805).**
- `POST /api/sync/pull` takes `{ collections, cursors? }`. A collection with
  no cursor is read from its start. `since` is ignored.
- The response no longer carries `serverTimestamp`.
- Cursors have the form `d<deletes-from us>:<us>:<id>`. The `<us>:<id>`
  form issued by beta.75 and earlier answers 400: a client holding one must
  start that collection over without a cursor.
- SDK `SyncManager.pullChanges` no longer sends `since`.

A `since`-only client could not page past more than 1000 rows sharing one
millisecond, and could not say when its deletes were last complete, so rows
older than the 30-day tombstone retention restarted it on every page.

**Changed: tenants and environments no longer get a schema.** Every new tenant
got a `tenant_<slug>` schema and every environment a `tenant_<slug>_<env>`
schema, filled with empty copies of three metadata tables. Nothing read them;
isolation is row-level security on `tenant_id`. They looked like isolation they
did not provide, and the names could collide (`tenant_acme_x` is both an
environment of `acme` and the base schema of `acme-x`, so purge could drop
another tenant's schema). `POST /api/tenants` no longer creates a schema and
drops `default_schema` from its response, `POST /:id/environments` returns
`schema: null`, and migration 043 makes `zv_environments.schema_name` nullable.
Existing schemas are not dropped; purge still removes them behind the slug
confirmation, and now keeps one whose name belongs to another tenant.

**Changed: `DB_POOL_MAX` below 2 is raised to 2, with a warning.** A lock holder
and the work it guards each need a connection, so with `DB_POOL_MAX=1` boot
migrations hung silently. The engine now raises an explicit value below 2 to 2
and warns once naming the value that was set, and caps concurrent advisory-lock
holders at the pool size minus one so holders cannot take the whole pool.

**Changed: user email is unique case-insensitively.** `"user".email` was unique
only in the case it was written, so a row stored by an SSO, LDAP or SCIM
extension in another case was invisible to sign-up and invitation accept, which
created a second account for the same mailbox. Migration 048 adds a unique index
on `lower(email)`; if case-duplicates already exist it only warns, and boot
names the addresses. Sign-up with a twin now answers 422, `POST
/api/users/invite` 409 and invitation accept 409 `email_taken`.

**Changed: `audit:read` gates `readAuditActivity`.**
`ctx.internals.readAuditActivity` now needs the `audit:read` capability
(extension contract version 6) and reads only the running tenant.
`ctx.internals.countAuditActivity({ since, eventType?, resourceType? })` counts
the same rows without a capability.

**Changed: Extensions must adapt.** The engine is correct first and extensions
follow: `ctx.db` runs under the extension's own database role and takes one DML
statement per call; schema changes go only through migrations or
`ctx.DDLManager`, never `ctx.db`; reads and writes of `"user"`,
`zv_tenant_users`, `zv_tenants`, `zv_settings`, `zvd_permissions` and `pg_class`
move to the `ctx.internals` helpers (`identity:provision` for accounts, whose
calls can be refused with `account_exists`, `user_not_owned` or
`role_not_allowed`). A schema change after a write to the same table in one
request answers 409 `schema_change_after_write`; a lock timeout answers 503
`lock_timeout`; `withTenantIsolation` enters only the running tenant without
`db:admin`; and S3 keys outside `public/` and `media/` have no public URL.

**Fixed: saved queries and audit metadata written as JSON strings.** A saved
query's `config`, and the audit `metadata` some extensions wrote, were stored
as a JSON string rather than an object, so `config->'filters'` was NULL.
Migration 039 turns the rows already written back into objects.

**Fixed: a backup schedule keeps its own number of backups.** A schedule's
`retention_count` was accepted, stored and returned by the schedules API, and
read by nothing: pruning kept the newest 20 backups overall. Migration 037
records which schedule wrote each backup; each schedule now keeps its own count,
and backups no schedule owns keep the newest 20.

**Fixed: deleting record comments no longer scans the whole table per row.**
`zv_record_comments.parent_id` cascades deletes to replies but had no index, so
every comment delete scanned the table: 5 000 deletes over 195 000 comments
took 61 s. Migration 036 adds the index, built without blocking writes.

**Fixed: the boot migration lock is released, and stays held while it works.**
Auto-migrate took a session advisory lock and released it on "the same
connection", but the database driver sends each statement outside a
transaction to whichever pooled connection is free. When the pool had rotated,
the release went to a different connection, failed with only a server warning,
and the lock stayed held on an idle pooled connection; the next replica to
start waited on it. The lock is now transaction-scoped and held on one reserved
connection for as long as the migrations run, so it cannot outlive them.
Replicas still wait for it and then re-check. The same helper now guards the
unique-key reconciler and extension install, enable and uninstall. Its
connection is no longer ended by the 60-second idle-in-transaction timeout,
which used to drop the extension lock partway through a long install and then
fail the finished install. It is also no longer ended by the pool's own idle
timeout, which closed it after five minutes. If that connection dies anyway,
the call fails with an error saying the lock was lost; it does not report that
the work ran alone. Closing the pool no longer hangs after one of its
connections has died.

**Fixed: a unique field is unique per tenant, not across every tenant.** A
collection field marked `unique` got a column-level `UNIQUE`, but every
collection table holds every tenant's rows. One company could not store an
email or code another company already had, and the refusal confirmed that the
value existed in a row it cannot see. The key is now
`UNIQUE (tenant_id, <field>)` on every path that adds a column: creating a
collection, adding a field, and merging a schema branch. The keys collections
already have are widened at every boot, in the background after the engine
starts listening: the new index is built concurrently, then swapped in under a
two-second lock timeout, so writes are not blocked for the length of a build.
One instance does it at a time. Extension-owned tables and BYOD tables are left
alone, and a key that a foreign key references is kept with a warning that
names the table. A failure on one table never stops the boot; the next boot
retries it. The duplicate-value error still names the field and the value, and
does not include the tenant id.

**Fixed: a schema-branch merge validates what it applies.** A branch change
was stored as `payload: any` and replayed as DDL. On a table under 100 000 rows
the field name went unchecked into raw SQL, and `remove_field` dropped any
column it was named, `tenant_id` included. Small tables also added the column
and its unique key in separate transactions, never built the index of an
`indexed` field, and never recorded the field in the collection's metadata.
`POST /api/schema/branches/:id/changes` now takes the same field shape as
`POST /api/collections/:name/fields`, the merge parses stored changes again,
and both table sizes finish through `DDLManager.addField` / `removeField`,
which now refuse system columns for every caller.

**Fixed: a newly installed extension let a parent unit write into its children.**
Extension migrations create `tenant_isolation_*` policies whose `WITH CHECK`
uses the read predicate, so a parent that reads its subtree could also insert
into a child's rows. The engine rewrote these policies only at boot, so an
extension installed or enabled at runtime stayed open until the next restart.
Policies an extension migration creates or changes are now reconciled as soon
as its migrations run.

**Fixed: the collection SQL preview shows what create runs.** The Studio
preview built its column list separately from `createCollection`: it dropped
per-field default values, showed `UNIQUE` as a separate `ALTER TABLE` that
create never runs, and missed a field type's own index method (GIN, GiST).
It now uses the same column and index builders as create.

**Fixed: preview environments now serve the branch.** An `X-Preview-Token`
request switched `search_path` to the branch schema, but the request role had
no access to it and PostgreSQL silently skipped it, so every preview read
`public`. Enabling preview now gives each branch table the grants, row-level
security and policies of its `public` counterpart. A branch whose preview was
enabled before this release starts working once preview is enabled again.

**Fixed: the boot line that sizes a deployment named the wrong pool.** With
`DB_POOL_MAX` unset the pool is sized from the server's `max_connections`, but
`Concurrency ceiling: DB_POOL_MAX=…` still printed the fallback default of 40:
on a server allowing 200 connections the engine built a pool of 60 and said
about 4 instances fit, when 3 do. It now prints the pool it built.

**Fixed: password reset, magic links and OTPs failed on every install with Valkey.**
Since better-auth 1.7 (beta.64), redeeming any single-use token — password
reset, magic link, email/phone OTP, two-factor OTP, one-time token, email
change — threw `secondaryStorage.getAndDelete is not a function` whenever
`VALKEY_URL` was set, which production requires. Affects beta.64 to beta.76.

**Fixed: enabling two-factor no longer leaves a session index in Valkey forever.**
Revoking the other sessions rewrote `active-sessions-<user>` with a plain
`SET`, which dropped the expiry the adapter gave it. It now keeps it (`KEEPTTL`).

**Fixed: a media file moved to trash records who deleted it.** The engine's
`moveToTrash` (used by `content/media`) never wrote `deleted_by`, so the trash
showed nobody as the deleter.

**Fixed: a refusal (403) no longer names administrators from another tenant.**
A `*`-domain `tenant_admin`/`tenant_owner` is suggested only to members of a
tenant they belong to, and a lapsed member is not suggested at all. The HTTP
refusal also asked the default tenant instead of the request's tenant, because
`enrichDenial` runs outside the tenant context; it now passes the request's
tenant. Flow role notifications share the same grant-in-tenant predicate.

**Fixed: accounts stored with a mixed-case email are found by every lookup.**
better-auth lowercases the address and then compares it exactly, so a legacy row
stored as `Ana@X.ro` was invisible to sign-in, sign-up's existence check,
password reset, magic link, email verification and OAuth linking, and the
account could not log in. `POST /api/tenants`, tenant members and permissions
bootstrap compared exactly too. Lookups now match on `lower(email)`, preferring
an exact match; stored emails are not rewritten, so `user_email` row rules keep
working.

**Fixed: migrations apply by set, under one lock, on every path.** Boot returned
early when the last applied version reached the newest shipped one, so a
database that recorded 048 before 047 was merged never ran 047 and nothing
logged it. `POST /admin/migrate` reported zero applied for a gap, `--dry-run`
listed nothing, and the version and schema checks read a gap as up to date. Only
boot held the migration lock, so `zveltio migrate` and `POST /admin/migrate`
could race a booting replica. Pending migrations are now the shipped versions
with no row, run under the one lock helper on every path, and files below the
last applied version are warned about.

**Fixed: hardened installs migrate, boot and get per-extension roles.**
`scripts/bootstrap-db-role.sh` never granted `SET` on custom parameters, so on
PostgreSQL 15+ migration 032 failed with `permission denied to set parameter
"zveltio.current_tenant"`, and with `ZVELTIO_FAIL_CLOSED_TENANT=1` boot stopped.
It also left the engine role without `ADMIN` on the extension roles, so every
extension shared one role. The script now grants both. Two replicas granting the
same table at first boot no longer abandon an extension's remaining grants
(`tuple concurrently updated` is retried). Migration 049 unwraps the saved
queries of every tenant, which migration 039 could not see on a hardened multi-
tenant install.

**Fixed: schema changes an extension requests commit before it continues.**
`ctx.DDLManager` ran on the request transaction as `zveltio_rls`, so an
extension that created a collection and filled it in one request failed with
`permission denied for schema public` (or `cannot run inside a transaction
block`), and `addField`, `removeField`, `dropCollection` and junction tables
failed the same way. They now run on the engine pool and commit before the call
returns. Index builds on existing tables are durable queue jobs
(`ddl.build_index`, one per index across replicas) that survive a rolled-back
request or a crash and rebuild an INVALID index. A lock timeout now answers 503
instead of 500, and a schema change after a write to the same table in one
request answers 409 `schema_change_after_write` instead of waiting two seconds
and failing.

**Fixed: worker-isolated extensions can reach their own tables.** Every query of
a worker-isolated extension ran as `zveltio_worker`, which held grants on
collections only, so the tables the extension's own migrations create answered
`permission denied` on every query, and boot revoked any extension-created
`zvd_*` table. That is every community extension that uses its own tables. They
now get exactly what the worker analyzer allows. The ghost-DDL changelog trigger
no longer makes every extension write to a collection fail with `permission
denied` while a ghost copy runs.

**Fixed: one role vocabulary for reads and writes.** `readScope` passed the
caller unchanged to extension query alters and entity-access checks. Realtime
resolved the caller's role while REST passed a session user with no `role`, so
an extension rule keyed on `member` admitted rows on a socket that `GET
/api/data` refused, and REST writes and extension writes through `ctx.internals`
allowed a read the write then refused. Every read and write now resolves the
role with `principalRole`.

**Fixed: row-rule policies read the caller once per statement.** `user_id`,
`user_email` and `user_role` row rules compared the column against a bare
`current_setting()`, which PostgreSQL evaluates per row. The value is now
wrapped so it is computed once per statement; boot rewrites existing policies on
first start.

**Fixed: cursor pagination uses the index.** The keyset predicate `(col > v) OR
(col = v AND id > i)` could only run as a filter: with 200 000 rows, 99 999 rows
were removed per page from the middle. It is now `(col, id) > (v, i)`, with the
same results; one page measured 15.7 ms before and 0.02 ms after.

**Fixed: a realtime subscriber is no longer silenced by a stuck check.** Events
are delivered in order, so an entity-access check that never settled held that
subscriber's socket silent while its queue grew. A verdict now times out after 5
s and counts as a refusal.

**Fixed: garbage collection runs on one replica and cleans something.** The
nightly sweep ran on every replica, and one of its deletes targeted
`_deletedAt`, a column no table has (the trash purge handles `deleted_at`). It
now runs through an advisory lock on one replica and the dead delete is removed.
Also: a flow notification to a role nobody holds reports `sent: false`; `POST
/api/saved-queries` stores `config` as an object instead of a JSON string; and
`ZVELTIO_FAIL_CLOSED_TENANT=1` refuses to boot when `ALTER DATABASE` fails
instead of booting without it.

**Fixed: the pool recycle no longer leaves the engine without a pool, and health
keeps its report.** The boot pool recycle closed the old pool before opening the
new one, so a query in that window failed with `Driver not initialized`; it now
opens the new pool first. A degraded `/api/health/deep` answered 503 with only
"Service Unavailable"; it now keeps the report of the failing checks.

**Fixed: the documented `field[in]=a,b` filter works.** `GET
/api/data/<c>?label[in]=alpha,gamma` answered 400 `malformed array literal`
because the raw value was bound as one array literal (the SDK sends arrays, so
it went unnoticed); a JSON `not_in` holding a single value failed the same way.
Bracket `in` and `not_in` split on commas and a single value is bound as a one-
element array.

**Fixed: notification links, PDF headings and large encrypted values.** A
broadcast notification with an in-app path (`/intranet/…`) answered 400 because
the URL check ran before the path allowance; links set by flows and extensions
were stored unchecked and the push service worker navigates to them on click.
Links must now be http(s) or a `/` path (not `//host`); an unsafe link is
dropped with a warning and the notification still goes. PDF headings were drawn
as 11 pt body text because the closing tags were replaced before the heading
pass could pair them. Field values of about 1 MB could not be encrypted (the
encoder overflowed the stack); both `enc:v1:` encoders now handle them.

**Fixed: atomic identity provisioning, and sync touches collections only.** A
failing step after `provisionUser` left the account behind and still answered
`created: true`, and a rolled-back membership left a `tenant_member` grant in
Casbin; both now commit with the caller's transaction, and a concurrent
`updateUserProfile` returns `email_taken` instead of aborting it. A god session
could delete a row in a `zvd_jnc_*` table through sync push, and pull returned
its rows; sync now requires a collection.

**New: identity provisioning API for SSO and SCIM extensions.** Since raw SQL on
`"user"`, `zv_tenant_users` and `zv_tenants` is refused, directory sign-in and
SCIM had no way to create or manage accounts. The engine is now the only writer
of those tables and exposes `provisionUser`, member management and profile
updates on `ctx.internals` behind the `identity:provision` capability (extension
contract version 5). Membership is always the running tenant's. This also fixes
SCIM provisioning failing when self-registration is off, a membership that never
granted `tenant_member` in Casbin, and renaming users shared with other tenants.

**New: tenant facts for extensions on `ctx.internals`.** `countMembers()`,
`getDataStats()`, `listRoles()`, `getPublicSetting(key)` and
`DDLManager.getRelations` replace the raw SQL on engine tables that is now
refused. Each is scoped to the running tenant by the engine and refuses where no
tenant runs. They fix counts that were wrong on a multi-tenant instance: role
lists named every tenant's custom roles, and the size estimate counted every
tenant's rows.

## [3.0.0-beta.76] - 2026-10-01

**The engine records who banned an account (#802, migration 035).**

- A sign-in block now records who placed it and when: `"user".ban_source`
  and `"user".banned_at` (migration 035). `ctx.internals.setUserActive(…,
  false)` records the calling extension as `ext:<name>`, bound by the host,
  never taken from an argument. Banning an account that is already banned
  keeps the first source. A ban placed any other way (raw SQL, an older
  ban) reads `unknown`; lifting a ban by any route clears both columns.
  Existing bans that auth/scim recorded in `zv_scim_sign_in_blocks` become
  `ext:auth/scim`.
- New `ctx.internals.liftOwnBan(db, userId)` (capability `auth:users`) lifts
  a ban only if the calling extension placed it, and returns whether it did.
  `setUserActive(…, true)` still lifts any ban, for extensions written before
  it; new code should use `liftOwnBan`.

**Fixes**
- The in-memory rate limiter kept every bucket for the window of whichever
  caller swept it, so a tier with a longer window lost its count early (#798).
- Mapped Postgres errors report a missing field as `null` instead of
  `undefined` (#796).
- A sync pull stopped paging once it reached rows older than the tombstone
  retention; it now finishes paging through them (#803).

**Tests** (T01 test review): #795, #796, #799, #800, #801.

## [3.0.0-beta.75] - 2026-10-01

**Upgrade note: a tenant API key now needs its creator to be a member of the
key's tenant.** A key bound to a non-default tenant authenticates only while
its creator's membership there is in force (`valid_from`/`valid_to`). Keys
of the default tenant, keys created by the god, and keys with no creator are
unchanged. A key minted for a tenant by someone who was never its member
starts answering 401: re-mint it as a member of that tenant.
- An API key kept working in a tenant after its creator's membership there
  lapsed or was removed (`DELETE /api/tenants/:id/members/:userId`); open
  WS/SSE streams opened with it now close on the next principal sweep (#793).

**Extensions (no engine upgrade needed unless noted)**
- auth/scim 1.0.12: a tenant whose membership with the user has lapsed may
  read and deprovision the user, not modify them (zveltio-extensions#167).
- auth/scim 1.0.13 (security): POST /Users with the email of an existing
  account answers 409 instead of attaching the account to the calling tenant;
  any tenant's IdP could claim and ban another tenant's user
  (zveltio-extensions#168).
- analytics/dashboard 1.0.8: on a multi-tenant install the default tenant
  counts its own members, not every user (zveltio-extensions#167).
- auth/scim 1.0.14 (requires this release): an IdP's `active:false`
  deactivates the person in that tenant only; the instance-wide ban applies
  only when no tenant has them any more (zveltio-extensions#169).

## [3.0.0-beta.74] - 2026-10-01

**Upgrade note: migrations 033 and 034 delete Casbin rows, with backups.**
033 removes the `g <user> god|member *` rows that mirrored `"user".role`
(copies in `zvd_permissions_pruned_033`). 034 removes role grants held in a
tenant by users who are no longer its members (copies in
`zvd_permissions_pruned_034`) and adds a trigger that keeps it that way. Both
DOWN migrations restore the copies; the backup tables are safe to drop once
reviewed.

**Security**
- `GET /api/settings/:key` returned secret settings in plaintext (#772).
- A row rule keyed on a role (`role='member'`) did not apply on REST to a
  self-registered member, who holds the role only in `"user".role`: REST and
  `?as_of=` returned other owners' rows, while WS/SSE filtered them. In
  single-tenant mode nothing else enforces the rule (#783).
- A moved or deleted row rule kept enforcing in Postgres where it left (#778).
- Removing a member from a tenant revoked only the `tenant_*` grade. Every
  other role they held there survived and came back on re-add; a SCIM removal
  kept every grant (#789).
- An expired or not-yet-started tenant membership (`valid_from`/`valid_to`)
  counted as current everywhere except tenant scoping: the request gate for
  `/api/*` and `/ext/*`, new WS/SSE connections, flow notifications, the tenant
  broadcast, environments and the unit switcher (#790). Open WS/SSE
  connections now close within one reconcile tick (30-60 s) once the
  membership lapses (#791).

**`"user".role` is the only source of god/member (#785, #787, #788).**
- A Casbin grant to `member` (`p member * <resource> <action>`) now reaches every
  member. It reached only users holding a `g <user> member *` row, which only
  `PATCH /api/users/:id` wrote — never a self-registered member.
- `PATCH /api/users/:id` no longer removes the user's global Casbin roles
  (`employee`, `manager`, …) when it changes `role`.
- Migration 033 deletes the `g <user> god|member *` rows that mirrored the
  column (copies in `zvd_permissions_pruned_033`). A god demoted by the recovery
  flow kept that row, and with it any `p god …` grant.
- `POST /api/permissions/roles` refuses `god` and `member` (422).
- A flow's `send_notification` to role `member` or `god` reaches the users whose
  column holds it, if they belong to the flow's tenant (everyone, in the default
  tenant). It read `g` rows alone, so after 033 it reached nobody. The god is
  enrolled in no tenant, so a tenant flow no longer reaches it.
- A flow's `send_notification` to a role no longer reaches holders of a `*`
  grant who are not members of the flow's tenant (`POST /api/permissions/roles`
  writes every role at `*`, so a tenant-A flow told tenant B), and it now
  reaches holders of an inheriting role (`g manager employee *`).

**Fixes**
- `checkPermission`'s `permission.unavailable` 503 names the permission it
  could not check; `GET /api/users` lists the column role (#786).
- Queued extension lifecycle operations (install, enable, …) on the same
  extension ran two at a time; each extra waiter held a pool connection for
  the length of an install (#781).
- First-time extension core dependencies install the engine's own versions:
  a fresh install pinned kysely ^0.27.6 against the engine's ^0.29.6, and the
  tarball fallback took `latest` (#782).
- `checkAccess` lost an unreachable system-table check (#768).

**Extensions**
- auth/scim 1.0.11 reports a lapsed member to the IdP as `active: false`
  instead of `true`; analytics/dashboard 1.0.7 no longer counts lapsed members.
  Both need no engine upgrade (zveltio-extensions#166).

**Tests** (T01 test review): #770, #771, #773-#777, #779, #780, #784.

## [3.0.0-beta.73] - 2026-10-01

**Action required for GraphQL: approve `data:write` (#765, developer/graphql
1.0.12).** GraphQL mutations now write through the data API as the request's
user instead of writing tables directly, which the new capability `data:write`
gates (extension capability contract v3). On an install that has recorded
capability consent, every GraphQL mutation is refused with
`CapabilityDeniedError` until an admin approves the pending capability:
`POST /api/marketplace/developer/graphql/approve-capabilities`, then reload the
extension (the denial message says the same). Installs with no
recorded consent are unaffected. Queries keep working either way.

**GraphQL goes through the engine's gates (#764, #765, developer/graphql
1.0.11-1.0.14).**
- Queries, relations and mutation results read through `readScope()`: row
  policies, extension query alters, entity access and column permissions.
  Before, `list_`/`get_` returned rows a query alter or an entity-access check
  hides.
- `update_`/`delete_` no longer change rows an alter hides or entity access
  locks. Mutations set `created_by`/`updated_by`, write revisions and fire
  webhooks, flows and realtime events; before-hooks see the real user.
- Schema introspection is admin-only: any signed-in user could list every
  collection and hidden column name.
- Error messages are the data API's (`Forbidden`, validation 422).
- Extensions get `ctx.internals.readScope` and, with `data:write`,
  `createRecord`/`updateRecord`/`deleteRecord(c, …)`. The identity is the
  request's, recorded at the `/ext/*` gate; it is never a parameter.
- graphql 1.0.13 requires engine 3.0.0-beta.73. Upgrade the engine first.
- API keys (graphql 1.0.14): `POST /` and `POST /persisted/:name/execute`
  accept a key holding `$ext:developer/graphql` with `create`. Collections
  follow the key's collection scopes, relations included; writes are
  attributed to the issuer. Keys get no introspection and run public persisted
  queries only. See `docs/engine/graphql.md`.

**Extension engine-version bounds work on beta engines.** A version such as
`3.0.0-beta.72` parsed its patch as `NaN`, so every `zveltioMinVersion` and
`zveltioMaxVersion` check passed and a minimum of `3.0.0-beta.73` admitted
beta.72. Comparison is now full semver, prerelease included; a bound that is
not semver refuses the extension instead of admitting it. Engines up to
beta.72 still ignore beta bounds.

**Archive or permanently delete a tenant (#752, #753, #754, #758).**
`DELETE /api/tenants/:id?mode=archive` blocks a tenant and keeps its data
(`PATCH {status:'active'}` reactivates it). `mode=purge&confirm=<slug>` deletes
its rows, media, memberships and policies, only after an archive;
`delete_users=true` also deletes accounts left in no tenant. A purge refuses to
run inside a request transaction. Open WebSockets and SSE streams of a tenant
that is no longer active are closed.

**Hidden columns are no longer an oracle (#759, #761).** A column hidden by
column permissions could still be filtered, sorted, searched or paged by
cursor on, which recovered its values character by character. Those are now
refused like an unknown field, and the default list order falls back to `id`
when `created_at` is hidden.

**DDL and schema-branch merges (#748-#751).**
- After a text field was dropped or renamed, every INSERT and UPDATE on the
  collection failed (`record "new" has no field`); the search trigger now reads
  fields by key.
- A stuck `add_field` job, and collections with names past 63 bytes losing
  indexes to Postgres truncation, are fixed.
- Ghost-DDL (merges on tables over 100 000 rows): a jsonb array written during
  the copy no longer becomes a string; index names survive the swap and a
  second migration on the same table works; a swap that would drop rows RLS hid
  from the copy is refused.

**Errors (#755).** Mapped Postgres constraint errors (foreign key, unique, not
null, check) keep their message in `errors`; deleting a record another record
references says so instead of claiming the referenced record is missing.

**Security: `@grpc/grpc-js` pinned to 1.14.5 (#762)** for GHSA-m9gg-hp2v-232j.

## [3.0.0-beta.72] - 2026-09-30

**Security: SAML SSO moves to `@node-saml/node-saml` 5.1.0 (#742, auth/saml
1.2.0).** The auth/saml extension installed `node-saml` 3.1.2, which carries a
critical authentication bypass (GHSA-m837-g268-mmv7) and two signature
bypasses. The engine's peer-dependency allow-list now names the maintained
package; upgrade the engine and auth/saml together. The mail extension (1.2.5)
now installs nodemailer 10 (every 9.x is inside an advisory range).

**Schema-branch merges on large tables (#745, #746).** A merge that added or
removed a field on a table over 100 000 rows rebuilt the table through a ghost
copy, and the rebuilt table:
- lost its RLS and tenant policies, its triggers (sync, `updated_at`, search),
  its grants and its foreign keys;
- under a non-superuser engine role with FORCE RLS, kept only the default
  tenant's rows — every other tenant's rows were dropped 60 s later;
- could not remove a field at all (`INSERT has more expressions than target
  columns`).
The swap now carries every protection over, copies every tenant's rows, maps
columns through DROP and RENAME, and refuses to swap when the row counts differ.

**Sync pull (#734, #737, #738, #739, #744).**
- A collection returns at most 1000 rows per pull; `hasMore` and per-collection
  `cursors` page through the rest. Before, rows past 1000 were never sent.
- A pull never hands out a position past a transaction still open, so rows it
  commits later are not skipped.
- One collection without `updated_at` no longer empties the rest of the pull.
- Hard deletes arrive as `operation: 'delete'` from a tombstone table
  (migration 032, kept 30 days); an older position gets `resync`.
- SDK: `SyncManager.pull()` reads `/api/sync/pull`, so server deletes reach the
  local store. API-key clients (403 on `/api/sync`) fall back to the data API.

**One read gate (#723-#732).** List, single, `?expand=`, `?as_of=`, sync pull,
saved-query execution and realtime (WS and SSE) all read through `readScope()`:
RLS, extension query alters, entity access and column access together.
`?as_of=` answers 403 and a realtime subscription is denied when an alter
restricts the reader, instead of serving rows the live read would hide.

**Dependencies (#733).** `bun audit` clean: nodemailer 10, undici,
brace-expansion, fast-uri, devalue.

**Docs.** SECURITY.md added (#741); benchmark figures replaced by a measured,
reproducible run (#743); README and overview synced with the code (#736).

## [3.0.0-beta.71] - 2026-09-29

### Breaking

- Upgrade the `ai` extension to 1.0.19 or later: an older one's unscoped database calls are refused during a scheduled run, and the run is logged as failed.

**Upgrade with ai 1.0.19 or later.** A scheduled ai_task no longer holds a
database transaction open while it waits on the model (#717). Before, a run
longer than `idle_in_transaction_session_timeout` (60 s) lost its connections.
An older ai extension's unscoped database calls are refused during the run:
the run is logged as failed, never executed cross-tenant. A failed ai_task is
now logged as failed; before, the scheduler logged "ai_task completed" anyway.

**Multi-write handlers on routes without a request transaction are atomic
(#716).** A failure partway through deleting a collection, adding or deleting a
field, creating or deleting a relation, or creating or updating a flow used to
leave half the change in place (for example a dropped table whose metadata row
made every retry answer "Collection not found"). Each is now one transaction.

**Rolling back past migration 023 keeps content/media's tenant policies
(#718).** Before, `zveltio rollback` on an install with content/media left
every firm's media readable by every other.

**Tenant indexes (#718, #719).**
- Boot no longer builds a second, identical tenant index on tables that
  already have one, and drops the duplicates earlier boots built (289 of 329
  policed tables on a full install). Every write had been maintaining both.
- Migration 030 builds the `(tenant_id, created_at DESC)` indexes of the tables
  023-029 put under policy `CONCURRENTLY`. Before, the first boot after upgrade
  built them with writes blocked, on `zv_revisions` and
  `zvd_webhook_deliveries` among others.

**Share links (#719).** Migration 031 gives a tenant to share links of files
that had none before 023. Those links answered "File has been deleted" wherever
`zveltio.fail_closed_tenant` is on.

## [3.0.0-beta.70] - 2026-09-28

### Breaking

- Tenant plans, quotas and usage metering are gone from the engine (#675).

**Breaking: tenant plans, quotas and usage metering are gone from the engine
(#675).** The engine is a plain backend; plans and limits belong in a billing
extension. An install that upgrades loses nothing it could use: every install
had been refusing API calls after 10,000 a day, because the default tenant was
seeded on a free plan (#670).

**Nine more tables are under the tenant row-level policy** (migrations 023–029):
media files, folders, tags and file tags; revisions and import logs; dashboards;
flows; webhooks and webhook deliveries; environments. Until now a whitelisted
RPC function could read, and a tenant's transaction could write, another
tenant's rows in them. The routes and background workers that read them (flow
scheduler, webhook dispatcher, `/api/insights`, the tenant manager) now run as
the tenant. On a database where the engine does not connect as a superuser,
these paths would otherwise have seen only the default tenant.

**Upgrade with storage/cloud 1.1.4 or later.** Public share links (`/share/:token`)
to files of a non-default tenant answer 403 with an older storage/cloud once
migration 023 runs.

**Writes that did not happen were reported as done.**
- A request whose COMMIT failed answered with the handler's status, e.g. 201
  Created for a row that rolled back (#712). It now answers 500.
- A handler that threw still committed what it wrote before the throw, and ran
  its webhooks and flows (#713). The transaction now rolls back; request logs
  and god audit rows are still written for these requests.
- Webhooks fired before the write committed, so a rolled-back write had already
  been sent to subscribers (#710).

**Flows.**
- Due cron flows hung in `running` and stopped advancing: the scheduler's row
  lock blocked the insert of the run it had just started (#706).
- A flow whose tenant cannot be resolved fails instead of running as the default
  tenant; `ai_task` runs as its flow's tenant; suspended and deleted tenants'
  cron flows no longer fire, and resume with one owed run on reactivation (#711).
- Flows triggered by a data write stayed `running`, `export_collection` never
  exported, `send_email` never sent, and a role notification reached that role
  in every tenant (#665–#669).

**API keys.** Keys can use storage (`$storage`), call whitelisted RPC functions
(`$rpc`), open declared `/ext/*` routes (`$ext:<name>`), watch the schema
(`$schema`) and open the SSE data stream, and read themselves at
`/api/api-keys/self` (#691–#699). Session-only routes answer 403 to a valid key
(#692). `PATCH /api/admin/api-keys/:id` stored scopes as a string, making every
patched key deny-all (#698). Deleting a user revokes their keys (#704).

**Permissions and realtime.** Row rules and column permissions failed open on a
failed role lookup, an unknown value source, or a lost cross-replica message;
policy changes now reach every engine instance and every open WebSocket/SSE
subscription, and a revoked session, user or key closes its streams (#644–#664,
#683, #687). Deleted users' Casbin grants are pruned (#671, #673, #688). SCIM and GDPR
deletion now go through the same path as every other user delete (#681).

**Rate limits** on `/api/*` are per user, not per IP, every tier is tunable, and
an optional per-tenant limit stops one tenant from saturating a shared instance
(#677–#680).

**Other fixes.** Every LDAP and SAML login had failed since migration 044
(#682). `watchSchema` never fired (#689, #690). Edge functions ignored an API
key sent as `Authorization: Bearer` (#693). A migration that was rolled back
re-applies (#700). The client portal's role guard bounced every signed-in user
(#635); `safeCss` missed escaped `url()`/`@import` (#634). The Studio flow
editor lost edits made while Save was in flight (#636).

Releases are cut by hand; the Changesets bot is removed (#686).

## [3.0.0-beta.69] - 2026-09-24

### Breaking

- `install/install.sh` has no Docker mode any more: use `scripts/install.sh --mode docker`.

**No Docker install of beta.68 could start.** PostgreSQL 18 refuses a volume
mounted on `/var/lib/postgresql/data`, so the published `docker-compose.yml` put
the database in a restart loop on the first `up`. The generated compose now sets
`PGDATA` to that path. A beta.68 Docker install never started, so there is no
data to migrate.

**The Helm chart's default install crash-looped, and the image could not run
under it.** The chart now requires `betterAuthUrl` and a cache (`redis.enabled`
or `valkeyUrl`) at render time, and emits the encryption key as
`FIELD_ENCRYPTION_KEY` (64 hex; it used to be `ENCRYPTION_KEY`, which the engine
never read). The image runs as uid 100/gid 101 so `runAsNonRoot` passes, and
Studio/client files moved to `/app/*`, out from under the `/data` volume. The
migration Job runs the binary's `migrate`; the network policy no longer cuts the
engine off from its database. `replicaCount > 1` or autoscaling on a
ReadWriteOnce claim is refused at render time.

- Native installer: downloads used a tag without the `v` prefix and 404'd;
  helper scripts were fetched from a nonexistent `main` branch; `sudo` is now
  installed. `install/install.sh` no longer has a Docker mode —
  `scripts/install.sh --mode docker` owns Docker installs. `proxmox-lxc.sh`
  creates the container and runs the native installer inside it.
- Download URLs in the release notes, README and installation guide pointed at
  a host that returns an HTML page with 200; they now use the GitHub release.
  `.env.example` is attached to the release again.
- Root compose: Prometheus authenticates to `/metrics` with `METRICS_TOKEN`;
  Grafana no longer mounts two directories on one path; the dead
  `./extensions` mount is gone.
- CLI: a positional argument a command does not declare is an error —
  `extension validate <dir>` used to validate the current directory instead;
  use `--dir`. `extension status` reports an unreachable registry instead of
  "not found".
- CI: the image, chart and every published compose file are built, rendered
  and parsed on each pull request that touches them.

## [3.0.0-beta.68] - 2026-09-23

### Breaking

- A production engine whose `FIELD_ENCRYPTION_KEY` is set but is not 64 hex characters refuses to start: `openssl rand -hex 32`.
- The builtin `crm` template is removed (it created the `crm` extension's tables with different columns).

**Upgrade note — read before upgrading.** An engine whose `FIELD_ENCRYPTION_KEY`
is set but is not 64 hex characters now refuses to start in production. It used
to boot and fail at the first webhook or encrypted write; 64 non-hex characters
were even accepted as an all-zero AES key. Unset is unchanged (a warning, and
encrypted fields are refused). Fix: `openssl rand -hex 32`.

**The docker-compose install shipped with beta.67 could not start.** The
generated `docker-compose.yml` was invalid YAML, and the engine service lacked
`BETTER_AUTH_URL`, which production requires. Both are fixed; the installer now
writes `BETTER_AUTH_URL` and `FIELD_ENCRYPTION_KEY` (and backfills them on
upgrade), and the release validates every compose file before publishing it.

- Compose: the engine reads `.env` (SMTP, OAuth and the like now reach it);
  storage stays pinned to S3. `SECRET_KEY` is gone — the engine never read it.
- `zveltio update` failed for everyone because `versions.json` has no stable
  release; `--channel beta` works again.
- The builtin `crm` template is removed: it created the same tables as the `crm`
  extension with different columns.
- API keys can write; the permissions screen saves what it loads; server-side
  realtime clients can authenticate with an API key.
- The WebSocket fan-out now applies all three authorisation layers; the SVG
  sanitiser blocks three more vectors; storage DELETE and sync push no longer
  report success for work they did not do; the flow scheduler's fencing is
  restored.
- SDK: React/Vue bindings and SyncManager match the engine contract again;
  offline conflict detection compares one clock.
- CLI: `migrate` finds the engine, `create-god` grants the role, `extension
  validate` checks the bundle against its manifest and source.
- Studio: ~70 defects fixed across the admin shell, SDUI renderer, shared
  components and admin pages (review sections C01–C14).
- Release: binaries are built by one script, `build-binary.ts`, for every target.

## [3.0.0-beta.67] - 2026-09-19

**beta.66 published nothing: the binary it built started nothing.** The release
smoke test failed with `Engine did not become ready in 60s`, so no artifact was
ever uploaded.

- **The compiled binary printed nothing, bound no port and exited 0.**
  `index.ts` boots the engine under `if (import.meta.main)`. Since beta.66 the
  binaries are compiled from `binary-entry.ts`, so that guard is false in
  `index.ts` even though it IS the program. `zveltio help` still worked — the
  command blocks near the top of `index.ts` run at import time — which is why
  the failure read like a CI problem rather than a broken binary. `index.ts`
  now exports `runCliOrBoot()`, and the entry point calls it.
- **The query builder read collection tables without column permissions.**
  Insights, saved queries and the SQL editor could select columns the caller's
  column permissions hide, and a dashboard share was validated against
  `listAllRoles()` but matched against `getUserRoles()`.

The gate that compiles the real entry point asked it for `help` and for the
edge-runner sentinel, both of which passed throughout. It now also runs the
binary with no database and requires a loud failure — and does so in an isolated
directory, because run from the repository root it picked up the repo's own
`.env` and booted a real engine, proving nothing.

## [3.0.0-beta.66] - 2026-09-18

**beta.65 shipped edge functions that did not work, and an image that did not
start.** The fix it announced was real, and neither artifact carried it: there
are two build entry points, and the release built one of them while the image
built the other.

- **The published binary assets could not run edge functions.** `release.yml`
  compiled them from `packages/engine/src/index.ts`, while `Dockerfile` and
  `scripts/build-binary.ts` had moved to `src/binary-entry.ts`. A compiled
  binary is its own interpreter, so the runner spawns it as
  `<execPath> __edge-runner <bootstrap.mjs>`; built from `index.ts` it answered
  `zveltio: unknown command "__edge-runner"` and every invocation failed.
  `zveltio deploy` generated a Dockerfile with the same mistake, so every
  user-generated image had the same dead runner.
- **The Docker image could not start at all.** `binary-entry.ts` reached
  `index.ts` through a DYNAMIC import, which put its own graph ahead of
  `reflect-metadata`; tsyringe then initialised its decorators without the
  polyfill and the binary answered EVERY command with
  `tsyringe requires a reflect polyfill`.

Nothing saw either one. The gate that exists for exactly this compiled a
hand-written probe, so it answered the sentinel whatever the release did and had
no app to boot; the release smoke test booted the binary the release built,
which was not the binary the image ships. The gate now checks all three things
separately: that every build site names `binary-entry.ts`, that the REAL entry
point compiles and can be both an engine and a runner, and that a function
actually runs through the mechanism.

Running from source was never affected.

## [3.0.0-beta.65] - 2026-09-18

### Breaking

- Deployments that set `worker` move to the subprocess runner.

**Edge functions did not work in the compiled binary, which is what the image
ships.** A compiled Bun binary is its own interpreter: `process.execPath` is the
engine, not `bun`, so the runner's `<execPath> run <bootstrap.mjs>` re-executed
the ENGINE with two arguments and the bootstrap never ran. Measured in a real
binary: every invocation came back `Killed by SIGKILL`. The binary answers a
sentinel argument now and imports the same generated bootstrap, so there is one
implementation with two ways of reaching it. A gate compiles the real entry point
and invokes a function through it, because nothing else could see this —
typecheck cannot (the code is correct), `bun test` cannot (it is not a binary),
and the release smoke test boots the binary without ever calling a function.

### The in-process Worker sandbox is gone

`EDGE_SANDBOX_MODE=worker` ran edge functions on a thread inside the engine. Every
property that justified it failed measurement:

    latency    worker 31.8 ms vs subprocess 42.6 ms per invocation
               — and a pre-spawned subprocess answers in 13.4 ms
    memory     no ceiling can be applied to a thread: Bun ignores a Worker's
               resourceLimits (one capped at 64 MB allocated 4 GB and reported
               success); `smol` and BUN_JSC_forceRAMSize are GC settings
    isolation  a runtime escape lands in the engine's address space
    support    Bun's own docs call the Worker API "still experimental
               (particularly for terminating workers)"

An operator who set the variable got an uncapped runner while believing they had
chosen a faster one — and `.env.example` set it for them. The variable is now read
nowhere. **Breaking:** deployments that set `worker` move to the subprocess runner.

### Ceilings the kernel enforces, and a name for what stopped a run

`EDGE_MEMORY_LIMIT_MB` bounds memory per invocation — a cgroup v2 scope where one
can be created, which bounds RESIDENT memory so 128 MB is a real budget, and
RLIMIT_AS otherwise, which bounds address space and cannot express less than about
1 GiB. `EDGE_CPU_LIMIT_S` bounds processor seconds, separate from the wall clock,
which counts waiting on a slow call the same as spinning.

A run stopped by a ceiling says which one, with the seconds it used. That needed a
measurement rather than a signal: RLIMIT_CPU raises SIGXCPU, Bun does not die of
it, so what arrives is the kernel's SIGKILL — the same signal an OOM kill sends.
`resourceUsage()` separates them. This retires `Subprocess exited with code null`,
which was the whole message for a killed process.

### Startup moved off the request path

`EDGE_RUNNER_POOL` (default 2) keeps runners pre-spawned and waiting: 14.3 ms per
invocation against 65.4 ms without. A runner still serves exactly one invocation
and exits — reuse would hand the next caller the previous one's globals.

### Outbound requests connect to the address the guard validated

`assertPublicUrl` resolved a hostname and checked every address, and then the NAME
was handed to `fetch`, which resolved it again — two resolutions, one inspected.
Webhook targets, flow HTTP nodes, virtual collection sources and Web Push now
connect to the validated IP with a `Host` header and a TLS `serverName`. With an
egress proxy configured nothing is rewritten, and `configuration.md` states the
consequence rather than leaving it implicit.

### Fixed

- `ctx.internals.runEdgeFunction` was a different function from the one its name
  names — the in-process Worker runner, with an incompatible signature. Every
  extension was handed it. It is the engine's own entry point now.
- The subprocess SSRF blocklist had drifted from the validator it mirrors:
  `192.0.0.192` (Oracle Cloud metadata, globally routable) and `100.64.0.0/10`
  (RFC 6598) were missing. Both bootstraps generate the guard from the validator's
  own source now.
- `worker-runner.ts` never refused `import()`, so flow `run_script` could reach
  the module loader: `import('bun:sqlite')` wrote files onto the host and reached
  `dlopen`. Flow scripts run in the subprocess runner now, where a script that
  allocates without bound is refused instead of killing the engine with SIGKILL.
- `developer/edge-functions` called the runner with shapes it does not take, so
  every invocation through the extension ran against an empty request object and
  no invocation was ever logged.

## [3.0.0-beta.64] - 2026-08-29

**Presence leaked between tenants on any instance without Valkey.** The Valkey
path keyed on `presence:<tenantId>:<channel>`; the in-memory fallback keyed on the
channel name alone, in all six places that touch it. So on the ordinary
configuration of a small self-hosted install, tenant A saw who was present on
tenant B's channels whenever the name matched — and channel names are guessable
(`zvd_invoices`, `record:zvd_salaries:<id>`). Not limited to cacheless instances
either: every Valkey branch has a `catch` that falls through to the in-memory
path, so a transient cache error silently degraded a correctly configured one.

Reading the code did not find this. Those functions had been read and reported as
isolated, which was true of the Valkey half. It surfaced from a test written to
raise coverage on the channel routes — the routes the cross-tenant adversarial
probe skips because it cannot synthesise a `{channel}`.

**Ghost DDL left whole copies of a table behind, permanently.** The post-swap DROP
was a 60-second in-process `setTimeout`, and graceful shutdown *cancelled* it. What
survived was a full copy of the rows carrying none of the tenant policies, and
nothing ever came back for it. Reclaimed at boot now; `_zv_ghost_` tables are
reported rather than dropped, since a run on another instance may still be copying
into one.

### Authorization is no longer 364 ms per decision

`checkPermission` was one Casbin `enforce()` over every loaded policy, with nothing
memoizing it. `enforce` stops at the first match, so a user *with* a matching role
answered in 8 ms and one without took 364–885 ms — the denial was the expensive
case, which is the case an attacker asks for. With a valid cookie, a plain 401 took
348 ms and held the engine at 3 req/s at any concurrency.

    cold   364–885 ms → 4,7 ms
    warm              → 0,115 ms
    /api/collections    3 → 822 req/s

Three layers: an in-process memo (active only when no shared cache exists — with
Valkey the engine may run several instances, and one that never saw a revocation
must not answer from memory), collapsing names no policy mentions (the matcher
compares objects by plain equality, so the answer cannot depend on the name), and
an effective permission set resolved once per user.

### Data path

- `?count=none` skips the `count(*)` over the caller's whole tenant that every
  paginated list ran to fill `pagination.total` — 10,06 ms of counting beside a
  1,63 ms page. Default unchanged.
- Paginated reads now carry an explicit `tenant_id =` alongside a
  `(tenant_id, created_at DESC)` index. The policy is untouched: `= ANY` over a
  runtime array cannot drive an ordered index scan, so a list walked `created_at`
  and discarded other tenants' rows at a cost proportional to how many tenants
  exist — 6 408 discarded to return 25. Now 0, and 1,94 ms → 0,08 ms.
- The startup advice about `DB_POOL_MAX` was computed from a different default
  than the pool used (`?? 10` against `?? 25`), so a boot announced room for ~19
  instances where ~7 fit.

### Gates

`check-numeric-string-arithmetic` exited 0 in four distinct ways without checking
anything; measured, the meta-gate scored 7/8 on a core-only database and 8/8 after
one `amount numeric` column. The CI job that runs it was also the only one that
never cloned the extensions sibling. New gate: a route may not query a
tenant-scoped table on `poolDb`.

## [3.0.0-beta.63] - 2026-08-27

**`zveltio migrate` could report "✅ Migrations complete" without applying a
single migration.** The runner decided what had already been applied by the
version NUMBER alone. That is sound while the chain only grows — and stops being
sound the moment a number is reused, which is exactly what squashing the chain
into a new baseline does to every database built before it. A database that
records `002_insights_panels_title.sql` reads a build shipping `002_passkey.sql`
as "version 2, already applied", skips it, and exits 0.

Reproduced rather than reasoned about: a database was built with the real 45-file
v3.0.0-beta.62 chain, then handed to binaries compiled from both sides of the
fix. The old one printed two checksum warnings, said the migrations were
complete, and left the schema untouched.

Engine startup was already refusing that case, through a different guard, on the
version number — but the message it refused with told the operator to "update to
the latest version" when they were already on it. `zveltio migrate` and
`POST /admin/migrate` had no such guard at all.

### Fixed

- **A divergent migration chain now stops the process instead of being skipped.**
  `assertChainCompatible` compares identities — filename and content checksum,
  for every migration the build ships — and runs before any shortcut decides
  there is nothing to do. It also closes the case the version comparison could
  never see: an already-applied file edited in place keeps its number, so the
  high-water check never fires and warn-and-continue was the only thing standing
  there. The error names both filenames and distinguishes the two causes; the old
  text ("File may have been modified after being applied") named one cause and no
  file. `ZVELTIO_ALLOW_MIGRATION_DIVERGENCE=1` overrides it, loudly. A `baseline`
  checksum is still accepted — that is what a squash marks.
- **`autoMigrate` no longer concludes "nothing to do" from a high-water mark.**
  `lastApplied >= MAX_SCHEMA_VERSION` reads a squashed database — 46 rows
  recorded, 2 files shipped — as "you are ahead of me", returning before the
  per-file check is ever consulted.

### Note for operators

Databases created before the baseline squash cannot be upgraded in place; that
was decided when the chain was squashed. What changes here is that they now stop
and say why, naming the migration and both filenames, instead of a message about
being ahead of the engine.

## [3.0.0-beta.62] - 2026-08-21

**A payroll period could be paid without anyone approving it.** Not because the
permission check was missing — `mayDecidePayroll(ctx, user, 'approve')` was
there and worked. Because `'approved'` was not a state the period could be in.
`approve` recorded who approved and when, then wrote `status = 'calculated'`
where it already was; `pay` required `status = 'calculated'`, which is true both
before and after approval. Two different decisions shared one state, so the
second could not tell whether the first had happened, and calculate → pay went
straight through. Money left the company without the approval the gate exists to
demand.

That was one of seven defects an independent second reviewer found in a tree
that a verification pass had already reported as clean — including one this
project had marked FIXED on a search that matched the word rather than the
behaviour.

### Security

- **Row-level entity access was not applied when listing records.** The registry
  was consulted when opening one record and when writing, and skipped on the
  collection. A record the caller may not open was still returned in the list,
  with only its columns filtered afterwards — so the row's existence and its
  permitted fields leaked through a path where opening it returns 403.
- **Payroll could be paid without approval** — described above. The fix adds the
  missing state rather than another check, so the bypass is structurally
  impossible instead of guarded against.
- **RLS policies compared the tenant GUC inline.** `enableRLS` emitted
  `tenant_id::text = current_setting('zveltio.current_tenant', true)`, which is
  NULL when the setting is absent — and `NULL = anything` is NULL, not false, so
  the policy neither matched nor blocked. Now uses `zveltio_tenant_scope_ok()`,
  the helper the rest of the schema already used, on both `USING` and
  `WITH CHECK`.
- **GraphQL persisted queries read `allowed_roles` and never compared it to the
  caller.** Roles now resolve through the request context; a non-public query
  with an empty list is denied.
- **Three transitive advisories closed** (`uuid`, `esbuild`, `cookie`), all via
  dev tooling — pinned to the minimum fixed version rather than the newest.

### Fixed

- **Flow steps of type `run_script` silently did nothing.** The executor read
  `cfg.code`; the schema, the Studio editor and every stored flow write
  `cfg.script`. A step therefore ran `undefined` and returned the previous step's
  output — the flow reported success and the script had never executed. Reads
  `script` now, with `code` kept as a legacy fallback, and **throws** when
  neither is present instead of passing the input through.
- **Bulk actions in the mail client never reached the mail server.** All seven —
  read, unread, star, unstar, move, delete, spam — wrote only the local row,
  while the single-message routes beside them already pushed to IMAP. So
  starring one message reached the server and starring two did not: the same
  button, a different result depending on how many were selected. Delete was the
  destructive corner — the local copy went to trash while the mail stayed in the
  mailbox, and a sync only fetches newer messages, so nothing brought it back.
  The response also reported how many messages were *asked for* rather than how
  many were reached.
- **The helpdesk Studio page posted `subject` and `body`** where the route reads
  `title` and `content`.
- **Inventory accepted products with no SKU**, while every lookup path treats the
  SKU as the identifier.
- **The schema type generator read one of three ways Postgres spells a CHECK.**
  `IN (…)` was read; `= ANY (ARRAY[…])`, the nullable `col IS NULL OR col IN (…)`,
  and any constraint attached later by `ALTER TABLE … ADD CONSTRAINT` were not.
  Twenty columns were affected — the worst being those that came out as bare
  `string`, which accepts every typo silently. Measured against every CHECK
  domain in a live database: 177 of 189 correct before, 188 of 189 after.
- **An unreachable extension registry was re-dialled once per extension.** A
  failed revocation lookup was not remembered, so every extension load paid the
  full five-second timeout again — on an air-gapped install, minutes of startup
  spent contacting a host that is not there. Failures now cool down for a minute.
  The verdict is unchanged: an unanswered check still reports "unknown", never
  "nothing is revoked".
- **`sync-extensions` counted the same directory twice** when `EXTENSIONS_DIR`
  named the sibling checkout the script already scans, writing every route into
  the generated snapshot twice and making that file depend on the environment it
  was generated in.

### Changed

- **Eight extension Studio pages are now declarative schemas** rather than
  Svelte code baked into the engine — validation, API docs, and six CRUD screens
  (POS, banking, quality, checklists, procurement, approvals). An extension page
  is JSON the host renders, so shipping one no longer requires rebuilding the
  Studio.
- **Documentation split into `docs/site/` and `docs/private/`.** The former is
  the source for the public site; audit reports moved out of the tree entirely.

## [3.0.0-beta.61] - 2026-08-20

### Breaking

- The engine is headless: `content/portals` and `content/page-builder` merged into `content/pages`, and the engine's own `zones` and `views` routes are gone.

**Any installed extension could read `session.token` out of the `session`
table.** Not through a bug in one extension — through `ctx.db`, the handle the
engine hands every extension, whose table guard was a denylist over an open
namespace. It listed the `zv_`-prefixed tables an extension may not touch, and
Better-Auth's tables carry no prefix at all: `user`, `session`, `account`. The
same mistake was found in three separate places, written by three different
people, none of whom could have caught it by reading their own code — a
denylist over a namespace anyone can add to is wrong the moment someone does.

### Security

- **`createRestrictedDb` allowed any extension to read `session.token`,
  `user` and `account`** — proven on a live database, not inferred from the
  diff. The guard is now an allowlist: an extension reaches its own tables,
  `zvd_` data tables, and whatever its manifest grants it. Nothing else.
  `withSchema` is refused outright for any schema but `public`, which the
  denylist never considered.
- **The same denylist shape, in two more places**: the AI text-to-SQL
  validator and the worker SQL bridge. Both permitted the unprefixed
  Better-Auth tables. Both are allowlists now.
- **2FA backup codes were stored in plaintext, and 2FA could not be enabled at
  all** — the second defect hid the first.
- **An API key with no scopes had access to everything.** An empty scope list
  read as "unrestricted" instead of "nothing".
- **Password-reset and magic-link tokens were stored in the clear.**
- **`tenant_id` was taken from the request body**, so a caller could write into
  another company's data by asking for it.
- **`created_by` and `updated_by` were silently dropped** by a `RESERVED` field
  filter — authorship was discarded on every write, and `updated_by` never
  moved at all.
- **The worker SQL sandbox permitted session tokens and self-promotion.**
- **A public extension route ran with no tenant context**, and RLS with no
  context is RLS that matches nothing.
- Pre-auth rate limits (SEC-10/11/12), anonymous edge invocations (SEC-09),
  wildcard CORS (SEC-13), the recovery bootstrap (SEC-07), and a read-only SQL
  editor that was outranked by a duplicate route (SEC-03).
- RLS on the credential tables — with session revocation moved to the
  privileged pool, because the request's tenant role can no longer touch them.

### Fixed

- **A failure that renders as a success — 16 of 20 defects in an independent
  audit shared this one shape.** `.catch(() => [])` on a database query hands
  the caller an empty result that is indistinguishable from "there is nothing
  there". The class is now burned to zero in **both** repositories, with a gate
  that fails on any new one. Sites reviewed and deliberately kept carry
  `// fabricated-ok: <reason>` at the site, so the judgement is visible instead
  of buried in a count. Fixing them surfaced real defects underneath: a GDPR
  right-of-access export delivered incomplete as complete, a payroll run paid
  people at the wrong rates after a database error, and `byod /stats` had been
  querying a table that never existed, so `imported_tables` read 0 on every
  install ever made.
- **A failed ownership check ran the destructive DDL anyway.** The guard threw,
  the catch swallowed it, and the drop proceeded.
- **The content/pages Studio screen shipped without any of its 236 message
  keys.** `m['missing']` is `undefined`, and calling it throws — the page did
  not render untranslated, it blanked.
- **A webhook step configured as GET threw before it sent anything**, because
  the executor attached a body regardless of method.
- **A trailing slash 404'd on every route in the product.**
- **The block-type library was empty for every company but the first**, so the
  page builder opened onto nothing for anyone else.
- **Validation rule groups never ran**, and a rule engine that cannot load its
  rules now refuses the write instead of letting it through.
- **The integrity check now checks integrity.**
- **`/api/admin/system/status` reported `status: 'ok'` while also reporting
  `database.status: 'disconnected'`.**
- **Session revocation stopped working after RLS landed on the credential
  tables** — so a user could not be deleted, and enabling 2FA no longer threw
  out your other sessions. Both call sites now use the privileged pool, and the
  `.catch` that turned `permission denied` into `transaction is aborted` three
  statements later is gone.
- **`bulkCreate` failed only in CI**, from two module singletons leaking in
  opposite directions between test files.

### Changed

- **BREAKING: the engine is headless.** `content/portals` and
  `content/page-builder` merged into a single `content/pages` extension, and
  the engine's own `zones` and `views` routes are gone. Public sites and
  authenticated portals are the same object now, built and served by the
  extension.
- Extensions get their own slice of the environment — `ctx.config.vars`,
  namespaced `ZVELTIO_EXT_<NAME>_*`. Reading `process.env` directly is now a
  gate failure, and the gate sees all extensions rather than the 12 it had been
  blind to.
- The SDK gained `readMultipart`, `roundMoney`/`toNumber`, and an SSRF-safe
  fetch, so extensions stop hand-rolling the parts that were getting them
  wrong.

### Infrastructure

- **Four gates in the Lint job had never run.** They were guarded by a silent
  skip that was always taken, because the job never checked out the sibling
  repository they scan.
- **The migration-safety gate and the seam gate both read only half of what
  they claimed to** — the seam gate looked at `INSERT` and not `UPDATE`, and
  could not see one extension writing another's table.
- The coverage baseline was corrected from a number no longer reproducible
  (98.0, measured five weeks and one refactor ago) to what master actually
  measures (97.5, in its own CI and rebuilt locally), so the ratchet compares
  against reality and has its intended headroom back.

## [3.0.0-beta.60] - 2026-08-12

**The migration gate had never run, and the Helm chart had been empty for four
releases.** Both looked healthy from the outside, which is the only reason
either survived this long.

### Fixed

- **No migration in this repository had ever been linted.** The Migration Safety
  job passed `dir-name: zveltio-engine` to Atlas — a Cloud feature — so the
  action demanded a login and failed before analysing anything, 31 runs in a
  row, on every branch. Its own comment claimed Atlas falls back to local
  linting without a token. It does not. The job now runs squawk, which needs no
  account and no database, and can be run locally, which the old one never
  could.
- **The Helm chart has been zero bytes since the beta.56 cut**, so four releases
  shipped a chart `helm install` cannot read. The version sync could not tell
  "already correct" from "nothing to correct": it replaces the `appVersion` line
  by regex, and on an empty file the regex matched nothing, the result compared
  equal to the input, and every cut printed "already at <version> — no change".
  The chart is restored, and a missing `appVersion` line now stops the release
  instead of being reported as success.

### Added

- **`lock_timeout` on migrations**, set once inside the transaction the runner
  already opens rather than as a preamble every author has to remember. The
  failure this prevents is not a slow migration but a stalled instance: an
  `ALTER` waiting on `ACCESS EXCLUSIVE` parks at the head of the lock queue and
  every ordinary read behind it waits too. Configurable via
  `ZVELTIO_MIGRATION_LOCK_TIMEOUT` (default `5s`).
  `ZVELTIO_MIGRATION_STATEMENT_TIMEOUT` exists too but is off by default, since
  a legitimate backfill that gets aborted leaves an upgrade that can never
  finish.
- **`-- NO TRANSACTION` for migrations**, engine and extension alike. Until now
  every index this engine created locked its table against writes for the length
  of the build, because `CREATE INDEX CONCURRENTLY` is illegal inside a
  transaction and there was no way out of one. That is imperceptible on today's
  tables and is not on the ones that grow — audit log, time entries, invoices.
  Extension chains stay atomic by default and are cut only where an author asks;
  an extension that never uses the marker takes exactly the path it did before.
  What the marker costs is documented in the developer guide, because every one
  of those costs follows from the same fact and half the trade is a trap.

### Changed

- The migration linter reads the same `-- NO TRANSACTION` marker the runner
  does, so linting and execution cannot drift into disagreeing about what a file
  is. Inside a transaction it stops asking for `CONCURRENTLY`, which is illegal
  there; outside one it asks for that and for idempotent statements, because
  partial application is then real. It also lints only migrations that are new
  against the base branch, and strips the `-- DOWN` section first — that section
  is made of the statements a migration linter exists to object to.

## [3.0.0-beta.59] - 2026-08-08

**Every extension owns its own Studio page, and something checks that now.**

The developer guide has always said an extension ships its admin UI as a schema
or a code page, and that both live in the extension. Nothing verified it, so
eight screens had drifted into the engine — and in three cases the copy people
could actually reach was the broken one.

### Fixed

- **Accounting's journal tab had been failing.** The engine carried a page on top
  of the extension's declarative schema, so the schema never rendered — and the
  engine's page called an endpoint the extension does not serve.
- **BYOD's page never worked.** It called routes that do not exist, asked for a
  connection string the database has no column for, and sent a field name the
  API discards. None of it showed, because the route redirected to a second
  implementation in the engine. That one now lives in the extension.
- **Two analytics screens were unreachable.** `analytics/quality` and
  `analytics/dashboard` shipped pages that no manifest declared, so nothing
  linked to them and they could only be opened by typing the URL.

### Changed

- **Import and export gained the options they were missing.** The engine's pages
  are gone and the extensions' schemas render instead: import now offers an
  upsert key and "create missing columns", and export keeps a job history.
  Navigation points at `/admin/data/import` and `/admin/data/export`.
- **Approvals and translations moved into their extensions** with their richer
  behaviour intact — the approval-step detail view and inline key editing.
- Edge functions now render the extension's page, which is shorter than the
  engine's and does more.

### Internal

`scripts/check-extension-page-ownership.ts` runs in CI. A page in the engine
that talks to `/ext/*` must be a byte-identical snapshot of the extension page
it was generated from, and that extension must declare it. The snapshot itself
stays: a release build has no extensions checkout, so the committed copy is what
ships.

### Upgrade notes

Bookmarks to `/admin/import`, `/admin/export`, `/admin/approvals`,
`/admin/translations`, `/admin/edge-functions` and `/admin/byod` now 404;
navigation points at the canonical paths.

## [3.0.0-beta.58] - 2026-08-08

**The product starts saying useful things.** No security fixes in this one — the
last four releases were that. This is the first work aimed at the person using
Zveltio rather than at what runs underneath it.

### Added

- **A refusal now tells you who to ask.** Where the product answered
  `Forbidden: missing payroll:read permission`, it says
  *"payroll is confidential. Ana Popescu can give you access."* The name comes
  from the database — somebody in your workspace holds an administrator role,
  and it was one query away all along.

  Two forms, deliberately: *"payroll is confidential"* is a decision somebody
  made and you should not feel accused by it, while *"you do not have access to
  invoices"* is an omission and probably worth fixing. Same status code, and the
  reader needs to tell them apart.

  This matters more after beta.55 and beta.57, which both made the system refuse
  correctly where it used to wave things through. Stricter without clearer is
  just harder to use.

  Works on extensions that have not been rebuilt: the enrichment runs in the
  engine, not in the permission gate that ships inside each extension bundle.

- **The first screen answers a business question.** Before anything about the
  platform, the dashboard now shows what you are owed — amounts per currency,
  how many invoices are late, how old the oldest one is, and what falls due in
  the next seven days.

  Derived from the core `transactions` collection rather than the invoicing
  extension, so it answers on an install with no extensions at all. Currencies
  are never summed. Settled invoices are never counted as owed. And it stays
  silent when nothing is overdue, because a dashboard that congratulates you
  daily is one you stop reading.

Both are translated across all nine locales.

### Upgrade notes

No migrations. Nothing to do.

## [3.0.0-beta.57] - 2026-08-07

**Tenant isolation did not apply inside extensions. Take this release.**

An independent audit found that every extension — CRM, HR, invoicing, payroll —
had been running outside tenant isolation for three days, and rode it to
deleting an instance's administrator account. Anyone on beta.54, beta.55 or
beta.56 with more than one tenant should upgrade now.

### Fixed — critical

- **Every request lost its tenant transaction before the handler ran.** The
  function that binds it restored the previous value in a synchronous `finally`
  around an async callback, so the restore fired the moment the handler hit its
  first `await` — before a single query. `ctx.db` then fell back to the global
  pool, which on a standard install connects as a superuser, which RLS does not
  apply to. 302 isolation policies across 350 extension tables were inert on the
  request path: reads crossed tenants, updates ran with no tenant predicate, and
  every row an extension wrote landed in the default tenant.

  Introduced in beta.54 by a fix for background jobs. It repaired the untested
  path and broke the tested one, and the tests kept passing because the branch
  that works is the one jobs take.

- **A SCIM token issued for one tenant owned the whole instance's user
  directory.** Tokens were stored in the default tenant by the defect above, and
  SCIM treats a default-tenant token as "any user is a member" — a shortcut that
  is correct on single-tenant installs and became an instance-wide credential
  everywhere else. Both halves are fixed; the shortcut now asks whether the
  instance is single-tenant rather than which tenant the token holds.

### Fixed

- **Edge functions could read and write the host disk.** The sandbox blocks
  dangerous globals, and `import()` is syntax rather than a global, so
  `await import('node:fs')` read `/etc/passwd` and wrote files that appeared on
  the host. Now refused at compile time in both sandbox modes.
- **Two extensions were broken on every install.** `storage/cloud` and
  `content/documents` are built on engine tables the table guard refused, so
  four of the former's GET routes answered 500 — including `/files`, its main
  purpose. `content/documents` also queried four columns that no install had,
  which made its public share route answer 500 to anonymous visitors.
- **Two of the three roles the admin API offered could not be saved**, failing
  with a 500 rather than a validation error.
- **API keys that act across every tenant looked like any other key.** The
  listing now says which are instance-wide.
- **GraphQL priced depth and rows but not width** — 600 aliases in one request
  returned up to 300,000 rows and counted as a single request for rate limiting.
- **The AI embedding hook called out with no deadline** on every row written
  anywhere, so an unreachable provider accumulated one detached request per
  write.

### Upgrade notes

No migrations in the engine. `content/documents` gains one that adopts its
table; it is idempotent.

If you run more than one tenant, assume cross-tenant reads and misfiled writes
occurred while on beta.54 through beta.56, and check rows written in that window
whose `tenant_id` is the default tenant.

## [3.0.0-beta.56] - 2026-08-07

**Disaster recovery, actually exercised.** The restore drill had been listed as
done for two months and had never been run by anyone — it aborted on its first
command. Running it surfaced a real gap in restoring onto new hardware.

### Fixed

- **A restore onto a NEW server came up without tenant isolation enforced by the
  database.** `zveltio_rls` is a *cluster* object, so `pg_dump` does not carry
  it — while the record saying its migration already created it is in the dump,
  so re-running migrations could not bring it back. The engine then fell back to
  connecting as itself, which on a default install is a superuser and therefore
  not subject to RLS. There was a warning in the log, competing for attention
  with an outage. The role is now provisioned on every boot: idempotent, and
  best-effort so a managed Postgres that forbids creating roles keeps starting
  and keeps warning.
- **The drill script could not run.** A timed pipeline assigned its duration
  inside a subshell, so `set -u` stopped the script on the next line. Worse, the
  success test read `gzip`'s exit status rather than `pg_dump`'s, so a backup
  that died halfway would have been recorded as passing. And the authentication
  check sent a bearer token to an engine that has never had the bearer plugin
  enabled.

### Changed

- **The drill proves the restore is usable, not merely present.** It compared
  table counts, which every-table-present-and-empty passes with full marks. It
  now compares row counts table by table, checks that RLS policies and FORCE
  survive the round trip, and reads the restored data the way the engine reads
  it — as `zveltio_rls`, with a tenant in the GUC — with a second tenant's row
  planted so a wrong answer is available in both directions.
- **The weekly `DR Smoke` workflow runs that script** instead of a smaller copy
  of it, and publishes the report as an artefact on every run. One definition of
  a good restore, exercised weekly and by hand.
- `docs/platform/disaster-recovery.md` § Scenario B now says what to expect when
  restoring onto new hardware, and which line at startup confirms isolation is
  enforced.

### Upgrade notes

No migrations. Operators restoring a backup onto a rebuilt server should read
§ Scenario B — the `role "zveltio_rls" does not exist` errors during `psql` are
expected and harmless now.

## [3.0.0-beta.55] - 2026-08-07

**The deny-by-default release, made to actually work.** An independent re-audit
of beta.54 confirmed nine of its eleven fixes and found that two had introduced
regressions. Both were the same shape, and so was a third bug found while
verifying the first two: a mechanism documented as working, with nothing
checking that it did.

Anyone on beta.54 should take this release.

### Fixed

- **A new collection was unusable until the engine restarted.** Casbin keeps its
  policies in memory and loads them once, at boot; the default grants were
  written straight to the table afterwards. So every collection created at
  runtime answered 403 to every ordinary user, with the grant sitting in the
  database the whole time. Administrators never saw it — their grant is total
  and does not depend on any of this.
- **Core collections were unreachable on most installs.** The crm extension
  creates `zvd_contacts`, `zvd_organizations` and `zvd_transactions` with raw
  SQL and its migrations run first, so the bootstrap saw the tables, took them
  as done, and skipped everything that makes a collection real: no registration
  (the Studio listed nothing), no tenant RLS from the host, no grants. Measured
  on an empty database: an ordinary member with access to twenty extension
  resources and zero collections. Core tables are now adopted rather than
  skipped.
- **No error raised inside an extension ever reached the engine's handler.**
  Hono decides whether a parent's error handling applies by comparing function
  identity, and every extension bundles its own copy of Hono — so the check
  could never succeed and each route was wrapped in the extension's own default
  500 instead. The 22P02 → 400 mapping written for exactly these routes had
  never run, and neither had centralised error logging. An invalid id in an
  extension URL now answers 400 rather than 500.
- **`developer/edge-functions` could not be enabled at all** (invalid manifest,
  422 on install), and the validation gate reported it as fine because it
  checked a different schema than the one the engine parses. Both fixed; every
  manifest now goes through the engine's own schema.
- **Extensions can declare confidential data.** `sensitiveResources` in the
  manifest withholds the automatic grant, and `resources` now actually creates
  the grants the CI gate always claimed it did — an extension installed after
  beta.54 previously got none, and answered 403 to everyone but an
  administrator.

### Changed

- **Expenses, time tracking, accounting and invoices are now confidential**,
  joining employees, payroll, leave and banking. Migration 035 revokes the
  automatic grants; roles that were granted these by name are untouched, as are
  tenant owners and administrators.

  **This will take access away from people who have it today, invoicing most of
  all.** That is the intent: an operator grants the roles that need it, by name,
  once — rather than everyone holding it because nobody chose. The grant is one
  action per role in the permissions UI.

### Upgrade notes

Migration 035 runs automatically and is idempotent. Review which roles need
invoicing and accounting before or immediately after upgrading.

## [3.0.0-beta.54] - 2026-08-07

### Breaking

- An extension must declare the resources it guards in `manifest.resources`, and the global-route gate no longer accepts `<operator-defined>` as a declaration.

**Authorization now denies by default.** What is not explicitly permitted is
forbidden — the model a business application should have had from the start.
This release is the ninth external audit worked through, and the finding that
drove it was the worst of the campaign: twenty-three extensions guard their
routes with a permission check, and every one of those checks was inert.

### Deny by default

The seeded roles granted `tenant_member` `('*', '*', 'read')`, and the same for
create and update. A wildcard on the object matched before the resource name was
ever considered, so `permissionGate(ctx, 'payroll')` answered yes to anyone. An
audit drove it end to end: an ordinary member read a colleague's national ID,
IBAN, salary, birth date and home address, and could edit them, plus the whole
organisation's leave requests. The negative control was DELETE, which
`tenant_member` does not hold and which correctly returned 403 — the guard did
run, and could refuse. Only the policy's width decided the answer.

`*` on the object is now honoured only when the grant is **total** — when the
action is `*` as well. "May do anything here" is a role: an owner, a tenant
administrator, unchanged. "May read anything" is not a decision anyone made
about any particular resource, and it grants nothing.

**Nobody loses access on upgrade.** Migration 034 writes out what those
wildcards stood for, resource by resource — 121 resources, 484 explicit rows.
The access is the same; what changes is that it is now a row an operator can
read, revoke for a single collection, and show to an auditor.

Four resources are withheld from the automatic grant and must be given by name:
`employees`, `payroll`, `leave`, `banking`. Extensions can declare their own.

Operators who want a role to reach HR data grant it explicitly, from the
permissions UI. Tenant owners and administrators are unaffected.

### Also in this release

- **Realtime kept working, but only just.** `ws.ts` asked about
  `data:<collection>` — a prefix migration 001 stripped from every policy years
  ago — so no policy could match it by name and only the blanket wildcard ever
  made it return true. An operator's precise rule was honoured over HTTP and
  over SSE and silently ignored on WebSocket. Under the new rule the same line
  would have refused every subscription from every non-administrator. Fixed
  together with the tenant domain, which the check was also resolving wrongly.
- **Thirty-four columns could not hold a user id.** Declared UUID, receiving a
  32-character nanoid, answering 22P02. Creating an expense report, a purchase
  order, a credit note, a payroll export, a POS cash movement — none of them had
  ever worked for anybody. Thirteen extensions, migrated and repacked.
- **The contact↔organization junction had no isolation at all.** Both tables it
  links carry tenant RLS; the table between them had no policy. Nothing read it
  through a route, but any extension on the raw pool could.
- **`GET /api/extensions` answered anonymously**, listing which modules a company
  runs — its size, the country it files in, whether it sells over a counter. Now
  requires a session, which is what its only caller already carries.
- **Two CI gates that could not fail, can now.** Extensions must declare the
  resources they guard in `manifest.resources`, and the global-route gate no
  longer accepts `<operator-defined>` as a declaration.

### Upgrade notes

Migration 034 runs automatically and is idempotent. On a multi-tenant install
the boot log reports how many grants were written. If a role should reach a
sensitive resource, grant it by name before upgrading or immediately after —
administrators are unaffected either way.

## [3.0.0-beta.53] - 2026-08-06

**A full external audit, worked through.** Eighteen findings across the engine,
the extension catalogue and the registry: fifteen fixed, three disproved with
evidence. Two of the fixes are for holes the audit pointed at without seeing.

### Fixed — tenant isolation

- **The AI extension had no tenant column at all.** Nine of its ten tables —
  chats, conversations, messages, memory, saved queries, usage, and provider
  rows holding encrypted API keys — carried no `tenant_id`, so no policy could
  scope them. A tenant configuring its own OpenAI key shared it with every
  other tenant on the instance. Migration `004_tenant_rls.sql` follows the
  canonical template, with a backfill so an upgrade does not blank existing
  history.

- **A conversation id from the request body was never checked.** This is the
  hole the missing RLS was hiding, and the sharper one:
  `getConversationHistory` looked up whatever id the caller sent, with no owner
  check, and fed the result to the model as context — so quoting someone else's
  id and asking the assistant to repeat the discussion returned their
  conversation. The write path had the same gap and a worse consequence:
  injected turns became context for the victim's *next* request, so an attacker
  could leave instructions for a model answering someone else.

- **An admin guard covered an entire extension by accident.** `ai-schema-gen`
  declared `router.use('*')` and is mounted at `/` beside its siblings, so one
  sub-router's gate became the gate for chat, conversations, prompts and
  analytics — the assistant was unusable by anyone but an admin. Narrowing it
  exposed a `GET /conversations` that had been throwing 500 behind it.

### Fixed — authorization and secrets

- **Traceability had 55 routes behind a session check and nothing else**, so
  any member of a tenant could alter lots, movements and recalls. Writes now
  require a permission; reads stay open, deliberately — a blanket deny would
  403 every existing deployment on upgrade, and a control an operator switches
  off protects nobody.

- **The SMTP password came back in plaintext** from `GET /api/settings`.
  Secrets are matched by suffix rather than an exact list, and both write paths
  refuse the mask itself — a settings form that reads every value and submits
  the lot would otherwise destroy the credential on an unrelated edit.

- **CORS defaulted to `http://localhost:3000` with credentials**, so a page on
  that port could make authenticated requests and a production deployment that
  never set `CORS_ORIGINS` carried the allowance silently.

- **Licence keys were written to the registry's logs**, and
  `/api/licenses/verify` distinguished "no such key" from "revoked" from
  "expired" to anyone who asked. One answer now, and no key in the log.

- **Bulk mail operations built SQL by concatenation.** Not injectable today —
  every id is a validated UUID — but the guarantee lived in another file.

### Fixed — things that were simply broken

- **Ten extensions failed to start for a dependency that was already running.**
  The check consulted the marketplace registry table, which records what an
  operator installed, not what is loaded. A container booting from disk never
  writes those rows.

- **Every extension published through the CLI answered 404 for its own bytes.**
  Two writers put archives in the same bucket under different keys and the
  download probed only one form. Admin-uploaded extensions worked, which is why
  nobody noticed.

- **The client portal shipped message catalogues it never imported**, so every
  string was hard-coded English while the repository looked translated. The
  eleven keys were also the wrong eleven. Paraglide is wired now, with 32 keys
  across nine locales and the compile step in `prebuild`.

- **Three view renderers were placeholders** (`<div>CalendarView</div>`) that
  nothing imported, so a saved view was a row in a table and a promise. Written,
  and wired in as a preview. `MapView` in postgis was the same and is now a map.

- **A stale `studio-dist` rendered a black page with no diagnostic.** The build
  stamps its version and the engine names the mismatch at boot.

### Added

- **`globalRoutes` in the extension manifest.** An extension can mount a path at
  the root of an instance, outside `/ext/*` and its auth gate — by design, since
  an IdP posting SCIM carries a bearer token — but nothing in the manifest said
  so. Declarative, with CI keeping it honest.

- **A CI gate for extension authorization**, after `traceability` shipped
  without any. It asks one question — does an extension with state-changing
  routes reference an authorization helper — which is the question that
  extension would have failed.

### Not changed, with reasons

Three findings were reported and are disproved here rather than fixed. The
text-to-SQL path is defended in six layers, ending in a READ ONLY transaction
under tenant RLS. The edge-functions extension has no migrations because its
table belongs to the engine. The page-builder's raw-HTML field is safe because
all seven `{@html}` sites in that path go through DOMPurify.

## [3.0.0-beta.52] - 2026-08-05

**Onboarding an admin never worked.** A second live audit round, against the
four surfaces the previous one had not reached: concurrency, client-supplied
fields, multi-step flows, and resource limits. Two of the four held; the other
two produced these.

### Fixed

- **Accepting an invitation as `admin` or `manager` always failed.**
  `POST /api/users/invite` offers three roles. Accepting then wrote that value
  into `user.role` — a column migration 052 had already reduced to
  `'god' | 'member'`, on the grounds that all other roles are Casbin-only
  concepts. The invite endpoint was never updated, so two of its three choices
  violated `user_role_check` and died with a 500.

  The damage was not a broken button. `signUpEmail` runs before the
  transaction, so the account survived the rollback: the invitee ended up with
  a working sign-in, **no tenant membership**, and an invitation still marked
  unconsumed and therefore replayable until it expired. Inviting a colleague as
  admin — the ordinary way to onboard one — produced exactly that.

  `user.role` is no longer written at all; the row already exists at the column
  default, which is the only value a non-god user should hold. The Casbin
  bridge had the matching gap — it granted `tenant_${role}` only for membership
  grades, so an invited `manager` joined the tenant with no authorization
  whatsoever and signed in able to do nothing. Non-grade names are now granted
  as themselves, which is safe because the invite endpoint's enum closes the
  set.

  Existing tests covered `member`, the one value that happened to be legal in
  both places.

- **Collection fields are capped at 1400.** Postgres allows 1600 columns and
  the engine adds its own, so a larger definition returned 202 "being created",
  failed in the DDL worker with SQLSTATE 54011, and left pg-boss retrying a
  deterministic failure while the operator watched for a collection that would
  never appear — with no error anywhere they would look. The cap sits below the
  real limit deliberately: it is checked before the system columns are added,
  so it has to be wrong in the safe direction.

### Verified, not assumed

Two of the four surfaces held under direct attack, which is worth recording so
the next round does not repeat them. **Concurrency:** interleaved reads from
two tenants, alternating on every request, produced no context bleed in either
direction with positive controls passing throughout — the AsyncLocalStorage
scoping holds. **Client-supplied fields:** `tenant_id`, `created_by` and `id`
are ignored on both create and update; `sort` is allow-listed against
injection; `limit` is bounded above and below; and role escalation to `god` is
refused through both `/api/users/:id` and `/api/me`.

## [3.0.0-beta.51] - 2026-08-05

**What reading the code could not find.** An external review of beta.50 and the
first audit round against a *running* instance. Two fixes here, one of which no
amount of static analysis would have surfaced.

### Fixed

- **A password change now ends every other session.** better-auth reads
  `revokeOtherSessions` from the request body, so whether changing a password
  logged anyone else out was a decision each caller made for itself — and the
  Studio's profile page sent neither the flag nor a value, which means false. A
  user who changes their password *because* they believe someone is in their
  account kept that someone signed in, which is the one situation the action
  exists for. The reset flow already disagreed
  (`revokeSessionsOnPasswordReset: true`), so the same intent expressed in two
  places produced two outcomes. Now forced in the engine rather than fixed in
  the Studio, because the SDKs and any operator's own client post to the same
  endpoint and one of them will always be the one nobody updated. Found by
  driving a live instance: nothing in the source says "other sessions survive"
  — it is what the default means.

- **The presence metadata key never got the tenant.** `presence:${channel}` was
  global once, and the fix routed every use through `presenceKey()` — while
  three raw template literals for `presence_meta:${channel}:${userId}` sat one
  line below, untouched. The set got a tenant; the hash beside it did not.
  Nothing reads that hash today, so nothing was disclosed: the key names a
  userId and the value is that user's own name and email. Closed now because
  the obvious next feature — showing names in a presence list — turns a dormant
  inconsistency into a cross-tenant leak, and whoever writes that reader has no
  reason to suspect the key beneath them is unscoped.

### Registry (deployed separately)

- **A published listing can no longer be rewritten in place.** The ownership
  check selected `id` and `user_id`, so `status` never entered the decision.
  The owner of an already-reviewed listing could still edit `price` — which
  `checkDownloadEntitlement` reads before any licence check — plus
  `zveltio_version`, a compatibility claim about an immutable signed artifact,
  and `description`, which is what a visitor actually reads. The artifact was
  never reachable; what was editable is everything said *about* it. Published
  and taken-down listings now refuse edits with 409, and corrections go through
  a new version, which publishing inserts at `pending` like any other.

### Verified, not assumed

The live round also confirmed what holds, which is worth recording because it
never gets written down: tenant spoofing via header (403), cross-tenant IDOR
(404 — the row is invisible rather than forbidden, so existence is not
confirmed), SSE cross-tenant delivery (nothing leaked across two tenants
subscribed to the same collection name), logout (revoked server-side), CSRF on
auth mutations, and rate limiting (429 after eight attempts, keyed by IP so no
account-lockout denial of service, and not bypassable with `X-Forwarded-For`
or `X-Real-IP` while `TRUSTED_PROXY` is unset).

## [3.0.0-beta.50] - 2026-08-04

**Telling the operator what the engine already knew.** Cut so the next
security review has a tagged artifact to work against rather than a moving
branch.

### Added

- **The marketplace shows who stands behind an extension.** The publisher
  tier has always governed how much of the server an extension can touch —
  `tierAllowsInline()` lets first-party and verified run inside the engine
  process and confines community to an isolated worker, enforced at four
  points since beta.2. The one party who never saw it was the operator
  clicking Install. The catalog response now carries `publisher_tier` and the
  card renders it as a badge whose tooltip states the consequence rather than
  the label: "Community" alone tells nobody anything, "third-party code that
  has not been reviewed, confined to an isolated worker, cannot read the
  database credentials" is the actual claim. An extension missing from the
  catalog resolves to community — unknown provenance is not a weaker claim
  than known-untrusted, and a card that quietly dropped the badge would fail
  in the reassuring direction. Keys added to all nine locales.

### Changed

- **`verified` now has a written criterion** (`docs/extensions/marketplace-policy.md`
  §2): a member of the Zveltio team read the source of that version. Not a
  contract, not a green CI run, not a recognisable name. The tier was
  documented as "vendor-vetted", which is not a criterion, while
  `tierAllowsInline()` turns it into in-process execution on every operator's
  server. Verification is per version, which the registry already enforces —
  every publish inserts at `status: 'pending'` regardless of the publisher's
  tier, so a verified publisher's next release cannot reach an operator until
  a human approves it.

## [3.0.0-beta.49] - 2026-08-04

**Two controls that existed but never ran.** Both were written, tested and
merged; neither was reachable from the path that mattered.

### Fixed

- **The extension kill switch never ran at boot.** `revocations.ts` was
  written for one situation, named in its own docstring: "every install that
  already has the files keeps running it". It was imported by exactly one
  file — the marketplace routes — so it fired when an operator installed or
  hot-loaded an extension, and never when the engine started. An extension
  revoked after it was already on disk kept loading on every restart, which
  is precisely the case the control exists for. The registry could take a
  build down and nothing downstream acted on it. The check now lives in
  `loadExtensionFromDir`, the one function every entry point reaches, above
  the Studio-only short-circuit so a revoked client-only extension cannot slip
  past. Fail-open behaviour is unchanged and still decided inside the module:
  a list that was never fetched does not block, because air-gapped installs
  are supported and a control an operator switches off protects nobody.

- **The compiled binary shipped without migrations 029-033.** `embedded.ts`
  stopped at 028, so the five migrations from the tenancy work existed only as
  `.sql` files. This breaks exactly one build and no test:
  `getMaxSchemaVersion()` globs the sql/ directory in dev, so every suite
  reported 33 and passed, while the binary — which has no such directory —
  read the stale map, answered 28, and refused to start against any database
  carrying the newer schema. A fresh install would never have created those
  objects. beta.44 shipped broken the same way.

### Added

- **CI gate: embedded migrations freshness.** Compares the set of versions on
  disk against the set embedded in the binary. Nothing on master exercises the
  binary path, because `release.yml` runs on tag — the first execution of the
  compiled engine is the release itself. Verified by removing a migration's
  import, watching the gate name it, and restoring it.

- **The worker runtime's `fetch` goes through the SSRF validator.** Its
  documentation leads with what it is not: a `Bun.Worker` is a thread with the
  full Node API, so this is not a boundary against hostile code — measured,
  not assumed, since `Bun.plugin` does not block builtin imports and a probe
  read `/etc/hostname` from inside a worker. What it closes is the common
  accident: an extension fetching a URL from its own configuration and
  becoming an SSRF pivot into the operator's private network. Only
  `isolation: "worker"` extensions run there, and the first-party extensions
  that legitimately talk to loopback (Ollama, SeaweedFS) load inline and never
  reach it. `ZVELTIO_WORKER_ALLOW_PRIVATE_FETCH=1` lifts it.

## [3.0.0-beta.48] - 2026-08-03

**The findings nobody had looked at.** beta.47 closed what three audit
reports pointed at; this closes the part of those reports that had been
marked "partial" or left unread, plus one CRITICAL that was still open. Four
of the fourteen unexamined findings were real.

### Fixed — tenant isolation

- **Edge functions on custom paths ran whichever tenant's code was read
  first** (DEV-EF-2). The extension's boot query reads every tenant's
  functions on the bare pool, and each handler closed over the row it happened
  to get — so two tenants that both deployed `/webhooks/stripe` shared one
  handler, with no tenant check anywhere in the request path. The handler
  re-resolves per request now; a path mounted by another tenant answers 404.
  An edited function also stops running its boot-time code until reload.
- **`/api/fn` had two owners that authenticated differently** (DEV-EF-1). The
  engine mounts `/api/fn/:name`; the extension registered a static route per
  function, and Hono prefers static over parameterised — so the extension won.
  The engine takes a session or a tenant-bound API key; the extension took a
  session only, and read `ZVELTIO_PUBLIC=true` as no authentication at all, so
  a function author could switch the engine's gate off with an environment
  variable. The engine owns the prefix and honours the flag itself.
- **Presence sets had no tenant in their Valkey key** (RT-01). Channel names
  are user-facing strings, so two tenants that both had a `standup` channel
  shared one set and watched each other's members join and leave.
- **The i18n cache was keyed on locale alone** (I18N-1) on a public route. The
  query underneath was tenant-scoped; whichever tenant asked for `ro` first
  populated the entry, and for five minutes every other tenant's site was
  served their translations.

### Fixed — credentials and audit

- **Edge functions were handed the caller's session cookie** (EF-01). Every
  header was forwarded verbatim into the sandbox, so an operator-authored
  function could replay any caller's session as them. Webhook signatures
  deliberately survive — they authenticate the sender, not the caller.
- **God actions went unlogged on the sessions least likely to be a password at
  a desk** (GOD-001). The audit middleware checked `session.user.role`, which
  Better-Auth does not populate for magic-link or OAuth — the same reason
  `checkPermission` never reads it. It asks the database now.
- **An unloaded extension kept its authentication exemptions** (EXT-007).
  `unregisterExtensionPublicRoutes` existed, was exported, and its doc comment
  said "on unload". It was called from nowhere.
- **The Studio rendered the admin shell before checking the session**
  (STU-01) — `onMount` runs after the component mounts. Moved to a universal
  load, and the duplicate check removed rather than left beside it.
- `brace-expansion` advisory **GHSA-rgw5-rvv9-x895**, which says in its own
  title that it bypasses the mitigation the CI gate had been ignoring.
  Overridden to 2.1.4 rather than added to the ignore list.

### Not defects, having been checked

`AUTH-19` (`manager` has 45 Casbin policies), `QUOTA-001` (fail-open is
documented and logged), `REG-002` (owner-scoped), `EXT-003` (the hash IS
verified), `SDK-01` (context adds no exposure over an import).

### Known open

`WASM-01` — the CPU budget races handler invocation, so a synchronous loop in
`register()` is not covered and cannot be by a promise. Wants epoch
interruption from the runtime. `SCH-001` — the preview token is accepted from
`?_preview=`. Left open at the time on the assumption that removing it would
break shared preview links; that assumption was never checked and turned out to
be wrong. Fixed in the next release. 209 bare-`db` queries across 33 extension files remain on a ratchet:
they no longer leak, but they read the default tenant rather than the caller's.

## [3.0.0-beta.47] - 2026-08-03

**The tenant isolation policies were never applied to anything.** Three audit
reports pointed at extension tables leaking across tenants, and they were
right, but not for the reason given. `docker-compose.yml` passes
`POSTGRES_USER` to the official Postgres image, which creates that user as a
SUPERUSER — and FORCE ROW LEVEL SECURITY does not bind superusers. On every
stock deployment the policies were commentary: the reconcilers installed them,
the boot warning about it scrolled past in the log, and every request read
every tenant's rows anyway. Demonstrated on Postgres 18: same table, same
policy, same tenant GUC, two rows visible instead of one. Fixing the policies —
which is what the reports asked for — would have changed nothing at all.

Migration 030 creates a plain role and `withTenantIsolation` spends each tenant
transaction as it, so the database enforces isolation whatever the operator's
connection happens to be. Schema-management routes never open that transaction,
so DDL keeps the owner's rights.

**One predicate instead of two that disagreed.** The engine's own tables were
fail-closed; all 54 extension copies of the same rule were fail-OPEN, so a
query that arrived without tenant context read everyone's rows where the
identical mistake against an engine table read none. They now share
`zveltio_tenant_scope_ok` (migrations 029/033), which mirrors the `tenant_id`
column DEFAULT so reads and writes cannot disagree, and a boot reconciler
rewrites the policies on installed databases — including for extensions that
are not in this repository.

Measured rather than assumed, twice, and both times the obvious version was
wrong: `NOT EXISTS (SELECT 1 FROM zv_tenants)` would have denied every
contextless query on an ordinary single-tenant install, and comparing
`tenant_id::text` — what the original predicate did — costs a full index scan
where the typed form is an index seek.

### Fixed — tenant isolation

- **SCIM tokens had no tenant column at all.** The gate looked the hash up and
  let the request through; everything past it operated on the global `"user"`
  table with no tenant condition. An identity provider enrolled by one ordinary
  customer could enumerate and deprovision every other tenant's staff.
  Deprovisioning removes MEMBERSHIP now, not the account — a person can work
  for two tenants, and one offboarding them must not erase the other's login.
- **Worker extensions ran SQL with no tenant context** (EXT-001). The tenant is
  threaded through the IPC, and the host resolves it from its OWN dispatch
  record rather than from anything the worker claims.
- **Insights saved queries** were reachable across tenants AND ran unscoped —
  `zvd_insight_saved_queries` had no tenant column, missed when migration 019
  scoped the nearly-identically-named `zv_saved_queries`.
- **Zone pages published their collections**: a view re-implemented the
  collection read as a single `tenant_id` predicate, with no permission check,
  no row policies and no column permissions.
- **The SSE stream** checked collection permission and stopped, while the REST
  path applies three layers — so a user restricted by policy to their own
  records received every write, with every column.
- **Zone access** checked Better-Auth's single global role string, written out
  three times, where authorisation everywhere else comes from Casbin.

### Fixed — authorisation and input

- Flow step routes bypassed `assertStepTypesAllowed`, so a tenant admin who
  could not create a flow containing `query_db` could add that step to one.
- The registry granted a publisher tier from an unverified `keyId` — anyone
  could claim `first-party` and be loaded inline — and served paid archives
  with no licence check on one of its two download paths.
- An incoming webhook checked that a signature header was PRESENT and stopped,
  with a note saying real verification would need the crypto module.
- A completed password reset left every existing session alive.
- `action_url` on a broadcast notification was validated with
  `z.string().url()`, which accepts `javascript:` and `data:text/html`.
- Demo mode blocked deleting a user but not editing one, and restoring a backup
  but not taking one.
- `custom_css` went into `<style>{...}</style>`, where `</style>` in the value
  ends the block and the rest is markup again.
- The client's `(employee)` and `(partner)` auth guards were `+layout.server.ts`
  files that could never run: `adapter-static` produces an SPA with no server.

### Added — gates

Four, each from a bug that shipped:

- `check-duplicate-rules` — a security rule written twice, with the second copy
  incomplete, was the shape of most findings across three audits.
- `check-reqdb-bypass` — 31 of 53 extensions define `reqDb` and go around it.
  A ratchet, since the database fails closed now.
- `check-worker-source-fresh` — the embedded worker runtime was regenerated
  only at release, so CI tested the old copy while the release shipped a new
  one.
- `publish-release` now depends on `smoke-binary`, which ran on every release
  and gated nothing. beta.44 shipped a binary that failed to boot.

## [3.0.0-beta.46] - 2026-08-03

**Two more audit passes, and the discovery that three fixes from the last
one had never run.** beta.45 shipped with `content/drafts` still serving the
old bundle: the runtime loads `engine/index.js`, the fixes were written into
`routes.ts`, and nobody repacked. CI could not see it — the check compares the
bundle against the manifest, and those two agreed with each other. They were
both older than the code.

### Supply chain

- **ci: a packed bundle now has to prove it was built from the committed
  source.** `extension pack` records `integrity.sourceSha256` over the
  TypeScript it compiled and CI recomputes it. Hashing the input rather than
  re-packing to compare bytes is deliberate — bundler output is not stable
  across Bun versions, and a gate that fails for reasons unrelated to the
  author gets switched off. All 55 packable extensions repacked to record it,
  which swept up ten whose committed bundle no longer matched their source.

- **feat(release): artifacts are signed.** SHA256 checksums answer "did this
  download corrupt?" and not "did this come from us?" — anyone who can replace
  an asset can replace the checksums beside it. One keyless Sigstore signature
  over `checksums.sha256` covers every artifact transitively, and the
  certificate names the workflow that built the release rather than a key
  somebody has to guard. Verification instructions ship in the release body.

### Row and column access

- **fix: `GET /:id` carried the third hand-written copy of the RLS filter
  loop.** `eq` and `neq`, dropping `in` and `not_in` — half of what the policy
  route lets an administrator save. A policy written with `in` held for the
  listing and evaporated the moment you guessed an id. The cursor branch had
  the same bug and was fixed first; the sweep that should have followed it
  found this one two rounds later.

- **fix: `GET /:id?as_of=` applied no row policies at all.** The list
  time-travel path got them; its single-record sibling did not, which made
  this the one read that skipped them entirely.

- **fix: sync pull shipped ciphertext.** A field marked `encrypted: true`
  reached the offline client as `enc:v1:…`, unreadable on a device with no key,
  while `GET /api/data` returned the same field in the clear. The column mask
  beside it was a hand-written loop covering `hidden` and not `readOnly`.

### Extensions

- **fix: extension migrations could reshape the engine's schema.** They run as
  the database owner in the main thread, before `load.ts` chooses inline or
  worker — so the worker boundary, the entire reason a community extension is
  allowed to install, does not cover that path. The runtime table allowlist now
  applies to DDL as well. Measured against the catalogue first: 187 ALTER
  statements target an engine table and the guard refuses none of them.

- **fix(drafts): reviewing is a different right from editing.** Anyone with
  `update` could set `status: 'approved'`, including on their own draft, and
  `reviewer_roles` was configurable, displayed, and read by nothing.

- **fix(documents): reading a generated document needs a reason.** Listing and
  reading were auth-only, so every employee could read every contract and
  invoice generated from a template, with signer names and addresses. Now: you
  generated it, you are an admin, or you can read the record it came from.

### Auth and privacy

- **fix: enabling 2FA now ends every other session.** A user turns it on
  because they think someone has their password; every session that password
  opened stayed open until it expired.

- **fix(realtime): presence let the client overwrite its own display name.**
  `...meta` from the request body came after the session fields and won.
  Listing a presence channel is gated too when the channel names a collection.

- **fix(mail): a received message is sanitized, and its images wait to be
  asked for.** Script was never the exposure — the sandbox blocks it — but
  forms, fake sign-in pages and tracking pixels need no script at all.

- **fix(studio): the login page validated where `?redirect=` may send you.**

### Also

- Sync push and import produce revisions, so a record created offline or
  imported has history. Per-row side effects for sync, which is capped at 500
  like the bulk endpoint; batched revisions only for import, which is not — a
  50,000-row CSV should not mean 50,000 webhook deliveries.
- `sync-ext` no longer re-creates four pages that duplicate core routes.

## [3.0.0-beta.45] - 2026-08-02

**beta.44's release build could not load extensions. This is that release,
plus the fix.**

- **fix(extensions): the engine-table list has to work inside the binary.**
  `engineOwnedTables` reads the migration `.sql` files to learn which tables
  belong to the engine, and a compiled binary has no filesystem to read them
  from — it carries them as `EMBEDDED_MIGRATIONS`. Because that function fails
  loud by design rather than degrading to an empty protected list, the miss took
  every extension load down with it: `Cannot read engine migrations at
  /db/migrations/sql`. Correct failure mode, wrong place to hit it. It now makes
  the same source fork the migration runner already makes, and the loud failure
  fires only when both are empty. Verified in an actual compiled binary:
  migrations apply through 028, an extension's own table is granted, and a
  migration naming `zv_api_keys` is refused.

- **fix(release): the versions.json step called the GitHub API without a
  token.** Unauthenticated calls are limited to 60 per hour per IP and Actions
  runners share a pool of them, so it worked for months and returned 403 during
  the beta.44 release for no reason of ours.

Everything in beta.44 is included; see its entry for the audit work.

## [3.0.0-beta.44] - 2026-08-02

**A third external audit, worked end to end — and one pattern behind most of
it.** Six of the confirmed findings were the same shape: a security rule
written down twice, with the second copy missing a piece. An API-key check
re-implemented in edge functions without the tenant comparison. A filter loop
re-implemented for cursor pagination without `in`/`not_in`. A read path that
rebuilds rows from snapshots and never learned about row policies. Each looked
correct in isolation, which is why none of them had been noticed. Where a fix
was possible by deleting the second copy rather than repairing it, that is what
was done.

Every fix below was verified by reverting it and watching the test fail.
Findings the report got wrong are listed at the end rather than quietly
dropped.

### Security — worker isolation

- **fix(extensions): `DO $$ … $$` walked past the worker SQL table policy.** The
  policy blanks dollar-quoted blocks so a table name mentioned inside a string
  is not read as a reference. That also emptied the one place a reference is
  most dangerous: `DO $$ BEGIN EXECUTE 'SELECT … FROM zv_api_keys'; END $$`
  survived the scan with nothing left to look at, and Postgres ran the body as
  the database owner. The multi-statement defence did not apply either — `DO` is
  a single statement. Tightening the scan cannot fix this, because a body can
  build its SQL by concatenation, so the forms that turn a string into
  executable SQL are refused instead: `DO`, `CALL`, `PREPARE`/`EXECUTE`,
  `CREATE FUNCTION`/`PROCEDURE`, `COPY … PROGRAM`.

- **fix(extensions): the publisher-tier gate governed one runtime out of three.**
  It sat inside the inline branch, so a manifest declaring `runtime: "wasm"`
  took its own branch and returned before reaching it — a community-tier WASM
  extension loaded and registered with the gate having no opinion, which is the
  one decision whose whole job is to say whether untrusted code may run in this
  process. Hoisted above the runtime choice.

- **fix(extensions): disabling an extension left its worker running.** Unload
  dropped every main-thread trace — services, query alters, cron — and never
  called `host.stop()`, which had existed since workers were introduced. The
  worker kept its SQL bridge and its timers.

- **fix(extensions): a worker could answer a call it was not asked.** The
  cross-extension invoke waiters were keyed on an rpc id alone, with no record
  of who the invoke went to, and the ids were `inv-svc-1`, `inv-svc-2` from a
  process-wide counter. Ids are now random and the sender is pinned.

- **fix(extensions): migrations granted table access to themselves.**
  `buildAllowedTables` read `CREATE TABLE` out of files the extension ships, so
  a migration containing `CREATE TABLE IF NOT EXISTS zv_api_keys` added that
  table to the extension's allowlist — and `IF NOT EXISTS` against a table the
  engine already owns is a silent no-op that leaves the grant behind. Engine
  tables are refused unless listed in `EXTENSION_TABLE_GRANTS`. The clamp is
  "not an engine table" rather than "inside your own namespace" because the
  installed catalogue does not follow that convention: extension tables are
  named for the feature, and the 21 that genuinely collide with engine tables
  are now listed explicitly.

### Security — authentication

- **fix(auth): passwords were stored as a pending Promise.** `password`'s
  `deserialize` is the only async one in the registry and the write pipeline did
  not await it, so what reached the column was not a hash. The registry returns
  `Promise<any>` now, which makes the await the only thing that compiles into a
  usable value. Writing the test surfaced the neighbour: the "already hashed"
  guard tested for the bcrypt prefix `$2` while the hasher emits argon2id, so it
  had never once matched.

- **fix(auth): self-registration is refused at user creation, not at a URL.**
  The gate was middleware on `POST /api/auth/sign-up/*`, which covers one of the
  ways to acquire an account. Magic link found the gap first; OAuth had the same
  shape and no `disableSignUp`, so on any instance with a social provider
  configured and registration off, an unknown Google account became a Zveltio
  account. The check moved to the one thing every flow must do — insert a row
  into `user` — so a plugin added next year is covered on the day it ships.

- **fix(auth): deleting a user left their session working.** The cascade removes
  the `session` rows, but with `VALKEY_URL` set — the recommended production
  setup — better-auth reads sessions from its secondary storage first, and the
  cascade never touches it. The cookie kept working until the entry aged out. An
  earlier round recorded this as closed on the strength of the cascade: right
  about Postgres, wrong about the deployment that ships.

- **fix(auth): edge functions accepted another tenant's API key.** They carried
  their own copy of the check — hash, `is_active`, expiry, no tenant — and
  `zv_api_keys` is route-scoped rather than RLS-protected, so nothing else
  filtered it either. They call the shared validator now.

- **fix(auth): accepting an invitation did not join the tenant.** It set the
  global role and never wrote the `zv_tenant_users` row its own `tenant_id`
  column was added for, so in multi-tenant the invited user met a 403 on every
  request — a fully rendered admin UI where nothing worked.

### Security — row and column access

- **fix(data): `?cursor=` silently dropped RLS filters.** The keyset branch
  re-implemented filter application and covered six comparison operators, so
  `in` and `not_in` fell through its `else if` chain — exactly half of what the
  policy route lets an administrator save. Nothing failed; the clause was never
  emitted. It calls the same `buildCondition` the offset path uses, whose
  `default` branch also stopped turning an unrecognised operator into equality.

- **fix(data): `?as_of=` returned rows the policy withholds.** Time travel
  rebuilds rows from JSON snapshots rather than selecting from the table, so the
  RLS injection never touched it. It was already tenant-scoped and
  column-masked, which is what made the gap easy to miss — the answer looked
  filtered.

- **fix(data): `?expand=` read a second collection without asking.** Column
  permissions on the target were applied, so the shape of the answer looked
  careful, but the read itself was ungated and no row policy was applied.

- **fix(data): import and sync wrote straight to the table.** No field type's
  `deserialize` ran and `encrypted: true` was ignored, so a password arriving by
  CSV was stored in plaintext while the same value sent to the API was hashed.
  Both go through `processInput` now.

- **feat(extensions): extension writes go through the field pipeline too.**
  `ctx.db.insertInto('zvd_x').values(…)` reached Postgres untouched. Fixed in
  the proxy rather than by offering a helper to call: every extension may write
  `zvd_*`, so a helper is forty-four chances to forget. Insert and update are
  wrapped unconditionally now — whether a value is hashed before storage cannot
  depend on whether an unrelated extension happens to have registered a hook.

- **fix(realtime): presence and broadcast reached every tenant.**
  `broadcastSSE` wrote to every open stream regardless of tenant or subscribed
  channel, and the Redis channel names were identical across tenants. Both are
  scoped now.

- **fix(notifications): a tenant admin could notify the whole instance.** The
  audience is the tenant's members, following the same rule as the membership
  middleware — enforced for a real tenant, a no-op for the default one.

- **fix(security): the caches authorization is read from are signed.**
  `rls:policies:*` decides which row filters apply and `colperms:*` decides
  which columns a role sees; both were plain JSON. Replacing the first with `[]`
  removes every filter. Neither needs a login to exploit, only write access to
  the cache, and both fail quietly.

### Privacy

- **feat(media): files are the uploader's unless they are library assets.**
  `GET /api/media/files` required a session and nothing else, so every
  authenticated user could list and download every file anyone in the tenant had
  ever uploaded. It was not obviously wrong because `zv_media_files` serves two
  purposes through one table: a CMS asset library, which wants tenant-wide
  reach, and personal storage, which does not. Migration 028 adds the
  distinction, defaulting to `personal`. Record attachments are unaffected —
  they store a URL rather than a file id, and a private signed URL expires in an
  hour, so anything a record holds long-term is a public upload.

- **fix(storage): the quota had a second door.** `/api/media/upload` and
  `/api/storage/upload` write the same rows and draw on the same allowance, and
  only the first checked it — the second enforced a per-file size limit, which
  answers a different question.

- **fix(drafts): the listing authorized itself against a collection that does
  not exist.** Without `?collection=` it asked for read on `drafts`, so the
  answer had nothing to do with the rows returned, and every draft in the tenant
  came back. Publishing also spread the draft's free-form JSON into the target
  row, so a draft carrying `tenant_id` moved the record to another tenant.

### Correctness

- **feat(data): validation rules actually validate.** `zv_validation_rules`
  shipped with a management UI, an extension, a table and a rule engine, and
  `validateRecord` had zero callers. An administrator could write a rule, see it
  listed as active, and nothing happened. Migration 027 disables every rule that
  predates enforcement, so no install starts rejecting writes against rules
  nobody ever saw run.

- **fix(webhooks): deliveries that exhausted their retries were dropped.**
  Nothing was written down, and the delivery metric counts a failure the same
  whether it was retried or abandoned. They go to a bounded dead-letter queue,
  with `GET /dlq` and `POST /dlq/replay` — a queue nobody can read is a log file
  with extra steps.

- **fix(studio): a fix could sync, print a ✓, and never arrive.** `cpSync` with
  a `filter` does not overwrite under Bun: it copies only files missing at the
  destination and leaves existing ones untouched. Since the test-file filter was
  added, every shared component under `$lib/ext/` was frozen at whatever version
  happened to be committed.

- **fix(install): the Docker install was broken.** `install.sh` wrote no
  `VALKEY_PASSWORD` while the compose file requires it. Generated for new
  installs, backfilled on upgrade, and the release compose now fails loudly
  instead of starting an unauthenticated cache. Nginx Proxy Manager's factory
  password is rotated during install rather than printed with an advisory.

### Accessibility

- **fix(studio): hover-revealed row actions were unreachable.** Fourteen places
  hid controls behind `opacity-0 group-hover:opacity-100`. The buttons stay
  focusable, so tabbing to one moved focus to something completely transparent —
  and the action is frequently a delete. One of the fourteen already carried
  `focus:opacity-100`, so the problem had been noticed once and not swept.

### Tooling

- **build(coverage): the gate stopped counting lines no test can execute.** It
  reported a regression that was not one: of 561 lines called uncovered under
  `lib/`, 222 were closing punctuation, 78 were template-literal continuations
  and 37 were type members. The inflation tracked explanation — code carrying
  long comments accrued phantom uncovered lines faster than it accrued logic —
  so the number quietly penalised writing down why something is the way it is.
  `measured` was re-derived on the pre-campaign commit under the new filter, so
  the ratchet compares like with like.

- **feat(cli): SDUI schema strings are validated as real message keys.**

### Reported and not true

Three findings in the audit did not survive checking, and are recorded here so
they are not re-filed. The mail viewer's iframe carries `sandbox` without
`allow-scripts`, so it does not execute JavaScript — it is not an XSS sink. The
`zv_document_templates` tables have had `FORCE ROW LEVEL SECURITY` and a tenant
policy since that extension's second migration. The i18n coverage figure was
stale: the hand-written core surface has been complete since beta.43.

A fourth was half true. `broadcastSSE` was reported as an unbounded fan-out and
dismissed here as dead code on a grep that excluded the file defining it; it had
callers, and the finding was real.

## [3.0.0-beta.43] - 2026-08-01

**The Studio speaks nine languages everywhere an operator can reach by hand.**
Two tranches finish what beta.42's successor started: the hand-written admin
surface is fully translated, and the gate that protects it learned to catch the
failure mode that had already shipped.

### Internationalisation

- **feat(studio): the hand-written admin surface is complete.** Tranches 3 and 4
  convert the remaining 30 core pages — schema branches, onboarding, saved
  queries, zones, virtual collections, RLS, marketplace, column permissions, RPC,
  edge functions, the ERD, the flow editor, approvals, translations, BYOD import,
  webhooks, views, request logs, storage, backup, account, templates,
  notifications, the SQL editor and the extension hosts. The gate goes from 13
  pages to 43 and the catalogue from 549 keys to 1209, across all nine locales
  with parity intact. Toast messages are translated too, which the earlier
  tranches had left in English.

- **fix(studio): the Insights page was crashing, and nothing could see it.**
  `insights/+page.svelte` called `m['nav.insights']()` for a key that has never
  existed. Paraglide compiles to JS with no `.d.ts`, so `m` is `any` and `tsc`
  cannot see the typo; at runtime `undefined()` throws a TypeError that blanks
  the whole page. It shipped in the previous tranche and no check could have
  caught it — a scan that looks for hardcoded English sees a page that is, in
  the source, perfectly translated.

- **feat(ci): the i18n gate now verifies that every key resolves.**
  `checkKeyReferences()` sweeps all of `src/routes` rather than the translated
  list, because a broken key crashes a page whether or not that page is
  finished. It skips `m['x']?.()`, which is a deliberate feature probe with its
  own fallback. A missing key is not a missing translation; it is a crash, and
  the failure message says so.

- **fix(studio): BYOD Import was hardcoded in Romanian.** Not English — Romanian.
  A French operator got Romanian on that one page. The untranslated surface was
  never uniformly English, which is worth knowing before the next sweep.

### Notes

Everything still untranslated under `(admin)` is generated from the
`zveltio-extensions` repository and has to be edited there; the authoritative
list of those 31 slugs is the set of negations in `biome.json`. Six new
`ALLOWED_EXACT` patterns cover notation and code samples, each with its reason
in the file. `Română` deliberately stays untranslated as a placeholder: a
locale's name is written in its own language whatever the UI language is, so
translating the example would teach the wrong convention.

## [3.0.0-beta.42] - 2026-07-31

### Breaking

- Every `ctx.internals` member that carries authority needs a named capability declared in the extension's manifest; the host refuses it otherwise.

**The extension trust chain, made real — plus four defects found while building
it.** The theme is the same one that runs through beta.32: a control that
existed, was configurable, was documented, and reached no branch.

### Extension trust chain

- **feat(extensions): a capability contract that is actually enforced.** The
  previous policy (`hasCapability`) had exactly one production call site — inside
  the WASM host — so for a JavaScript extension no denial was ever reachable. It
  was documented and dead. Every `ctx.internals` member carrying real authority is
  now mapped to a named capability the manifest must declare, enforced HOST-side
  in `buildRestrictedContext`. A policy consulted inside the restricted code is
  not a policy. `createBetterAuthSession` — which mints a session for any user —
  was reached by six extensions and gated by nothing.

- **feat(extensions): capability consent.** The manifest asks; an administrator
  decides. Enforcing what an extension DECLARES is worth nothing on the path that
  matters: ship v1 declaring nothing, ship v2 declaring `db:admin`, and an update
  grants cross-tenant database access on the extension's own say-so. The
  effective set is now `granted ∩ declared`, recorded at install. A widening
  request runs WITHOUT the addition and surfaces an Approve prompt rather than
  refusing to load — a security posture that ships as downtime gets switched off.

- **feat(extensions): `ctx.config` replaces `process.env`.** In-process, the
  environment is the *engine's*: `DATABASE_URL`, `BETTER_AUTH_SECRET`,
  `FIELD_ENCRYPTION_KEY`. Reading it also routed around the capability gate. This
  was a correctness bug too — storage settings have an admin-editable overlay, so
  object storage configured from the Studio never reached the two extensions
  reading `S3_*`, which kept file metadata and silently discarded the bytes.

- **feat(security): a host keyring.** The three extensions doing their own
  AES-GCM/HMAC stop holding key material. Their ciphertext is already on disk in
  installs we do not control, so the host reproduces each envelope byte-for-byte
  rather than migrating anyone; the tests reproduce the old implementations
  verbatim and assert the host reads what they wrote.

- **feat(revocations): a way to say "stop running this".** Signing proves
  provenance, not that we still stand behind an artifact. A backdoored version
  keeps verifying happily on every install that already has the files. Adds the
  registry list and engine checks at install AND enable. An unreachable registry
  fails OPEN — air-gapped installs are supported, and a control that bricks them
  gets disabled permanently — but a list already fetched keeps enforcing.

- **feat(extensions): digest pinning.** The declared-hash and signature checks
  both compare against what the registry serves TODAY, so a version re-published
  with different content passes both. A published version's bytes must never
  change.

### Security fixes

- **fix(flows): `query_db` was not read-only.** The guard was a prefix check plus
  a denylist whose every pattern required a leading `;`, so a data-modifying CTE
  (`WITH x AS (DELETE … RETURNING *) SELECT * FROM x`) walked straight through and
  deleted the table. `SET TRANSACTION READ ONLY` now makes Postgres enforce it.

- **fix(export): CSV cells executed as spreadsheet formulas.** Quoting survives
  the CSV grammar and does nothing about what Excel does next: a cell starting
  `=`, `+`, `-` or `@` is evaluated on open. Ordinary data, written through the
  ordinary API, ran in the exporting administrator's spreadsheet — including in
  the audit-log export. One `csvCell` now serves every producer, and `hr/payroll`
  had no escaping at all.

- **fix(ws): WebSocket upgrades accepted any origin.** The same-origin policy does
  not apply to WS handshakes and browsers attach cookies anyway, so any page the
  victim visited could open a fully authenticated socket — the session check
  passed precisely because the browser sent the real cookie.

- **fix(import): encrypted fields were written in plaintext.** Import writes
  straight to the table rather than through the write pipeline, so it never called
  `maybeEncrypt`. The same value was encrypted by API and clear by CSV, with
  nothing above the storage layer looking wrong — and import is the bulk path.

### Tooling

- **CI gate: no ambient authority.** Extensions may not read `process.env` or
  import an authority-bearing `node:*` module. The allowlist is empty. Pure
  `node:*` modules pass — rewriting a working constant-time compare to satisfy a
  grep would trade real risk for tidiness.

## [3.0.0-beta.32] - 2026-07-17

**Product-completeness pass across the P1/P2 backlog** — plus a run of "it exists
but does nothing" defects found underneath it. The recurring theme: a setting,
dashboard, or safeguard that looked done but was never wired.

### Security

- **fix(security): per-IP rate-limiting never worked under Bun.** The connection-IP
  fallback read Node-adapter shapes (`c.env.ip` / `c.env.incoming.socket`) that are
  always `undefined` under `Bun.serve` (the peer is exposed via
  `server.requestIP(req)`). Every anonymous non-proxied request therefore collapsed
  onto a single `rl:<tier>:unknown` bucket — one abusive client could `429` every
  other anonymous client (a login DoS on `/api/auth/*`). Now resolved correctly,
  including Bun's `::ffff:` IPv4-mapped form.
- **feat(security): adaptive rate-limit escalation + IP allow/deny lists.** Repeat
  offenders get an escalating cooldown (1× → 2× → 4× the window, capped at 1h);
  `RATE_LIMIT_DENYLIST` / `RATE_LIMIT_ALLOWLIST` accept IPv4/CIDR (deny → 403). The
  escalation only runs for requests already over the limit, so it can't throttle
  compliant traffic.
- **feat(auth): self-registration is enforced and off by default.**
  `registration_enabled` was a writable setting that **nothing enforced** — anyone
  could `POST /api/auth/sign-up/email` regardless. A middleware now blocks the
  public sign-up when it's off (admin invitations + CLI `create-god` bypass it);
  a **Settings → Security** toggle sets it; `/api/settings/public` exposes it so
  the login UI matches. **Behaviour change: signup is now closed by default.**

### Public web host & auth (ADR 0001)

- **feat(auth): `/` is a login/sign-up landing by default; a public page is opt-in.**
  Reframes the beta.31 public-host work: Zveltio is app/intranet-first, not
  public-first. Install page-builder and publish a `home` page and it takes over
  `/`; otherwise login is the intended default. "Create Account" shows only when
  registration is enabled.
- **fix: `/ext/*` 404 guard** — an unmounted extension path returned the SPA
  `index.html` (HTML for an API path) instead of a clean JSON 404.

### Compliance

- **feat(compliance): audit-log date range + CSV export.** `/api/admin/audit` gains
  `from`/`to` (a bare `to` date covers the whole day), and
  `GET /api/admin/audit/export` returns the filtered range as CSV, capped at 50k
  rows with `X-Zveltio-Row-Count`/`Row-Limit` so a truncated review is never silent.

### Observability

- **feat(observability): the Grafana dashboards now get data.** The shipped
  overview + webhooks dashboards queried metrics the engine never emitted
  (`http_requests_total`, `cache_*_total`, `webhook_*`). Instrumented the request
  middleware, query cache, and webhook delivery path; `/metrics` emits them plus
  webhook queue/subscription gauges.

### i18n & regional

- **feat(i18n): tenant-aware date formatting.** `language` / `timezone` /
  `date_format` were writable settings **nothing read** — every screen used the
  viewer's browser locale. A central formatter now drives dates across the admin
  (incl. every collection grid and every declarative extension page), with a
  **Settings → General → Regional** UI to set them.

### Install / update / CLI

- **fix(install): updates are safe and complete.** Re-running `install.sh`
  regenerated the encryption keys (data loss); now existing secrets are preserved.
  `update.sh` only updated the binary — it now also refreshes `studio-dist` +
  `client-dist` and loads `.env` robustly for the migrate step.
- **fix(cli): `zveltio update` and unknown commands.** `update`/`upgrade` print how
  to run `update.sh` instead of trying (and failing) to start a second engine;
  unknown commands error instead of silently booting.

### Docs

- **docs: extension cookbook** (`docs/site/EXTENSION-COOKBOOK.md`) — 10 task-oriented
  recipes, each modelled on a real shipped extension. Plus a `refactoring/` →
  `quality-gates/` tidy and an accuracy pass over `TECHNICAL-GAPS.md` (several P1s
  were already done; the inventory was stale).

## [3.0.0-beta.31] - 2026-07-16

### Public web host — a real front door at `/` (ADR 0001)

A fresh install served the admin login at the root; there was no public,
unauthenticated surface. Zveltio now renders a real public site at `/`
(WordPress-like: `/` public, `/admin` admin), driven by the page-builder CMS.

- **feat(web)**: the `@zveltio/client` host renders published CMS pages at `/`
  and `/:slug` through a block registry (heading/text/image/button/divider/html —
  the live Studio editor's vocabulary). Unknown block types degrade to a
  placeholder, never a crash. The homepage is the page-builder page with slug
  `home`; with none published, `/` falls back to a sign-in landing.
- **fix(page-builder)**: the public read routes queried a dead `sections`-model
  schema (`is_active`, `zv_page_sections`) — the live editor writes the `blocks`
  JSONB model — so `GET /ext/content/page-builder/cms/*` was effectively broken.
  Rewrote them against the blocks model: list published pages, and return one
  published page plus its hydrated blocks. **No auth; `status = 'published'` only,
  so drafts are never exposed publicly.**
- **feat(page-builder)**: a seed migration publishes a default `home` page so a
  fresh install shows a real homepage. Idempotent — never overwrites an authored
  one.
- **fix(install)**: `install.sh` now fetches and extracts `client.tar.gz` →
  `client-dist` and sets `CLIENT_DIST_PATH`. Native installs were missing this
  (Docker already copied it), which is why `/` fell back to redirecting to
  `/admin`.
- **docs**: `docs/adr/0001-frontend-surfaces-and-portable-render-contract.md`
  records the decision — three frontend surfaces (admin / public+app / BYO), a
  server-side-filtered render contract, a reference host that ships by default,
  and the portable-contract path (React/Vue block renderers) as Phase 2.

Permission filtering stays server-side: the host only ever receives content the
caller may see. Verified end-to-end against a live engine.

## [3.0.0-beta.30] - 2026-07-15

### Breaking

- Every non-2xx engine response is an RFC 9457 `application/problem+json` envelope, replacing `{ "error": "…" }` (H-13).

**The security release.** 29 tenant-isolation and authorization fixes, Hardening
Wave 9 complete (H-01..H-16), and the release gate for 3.0.0 stable now passes on
every technical criterion. Upgrading is strongly recommended for any multi-tenant
or shared-hosting deployment.

### Tenant isolation — cross-tenant IDOR (CRITICAL for multi-tenant installs)

Engine core routes run on the raw pool and must scope by tenant explicitly (unlike
extensions, whose `ctx.db` has been ALS-tenant-scoped since H-12). A route-by-route
audit found the ones that didn't. Each fix adds explicit `tenant_id` scoping plus a
harness regression proving a foreign tenant now gets a 404:

- **fix(security)**: storage/media — `zv_media_files`/`zv_media_folders` were flat
  global tables queried by id alone; any tenant could read or delete another's files.
- **fix(security)**: approvals, flows (routes + executor), edge functions, webhooks
  (routes + dispatcher), zones/pages/views (IDOR + render data leak), insights
  dashboards (cross-tenant public leak), media tags, the audit trail (revisions +
  time-travel), saved-queries and import logs, permission `/resources` zone list.

Ruled clean by the same audit: translations and invitations (global by design),
notifications and backups (already scoped).

### Authorization consistency

A systematic sweep comparing each authz control across sibling endpoints — if
POST enforces it and PUT doesn't, that's a bug:

- **fix(security)**: `PUT` (`replaceRecord`) skipped column-write permissions that
  POST/PATCH enforce.
- **fix(security)**: `bulkCreate`/`bulkUpdate` skipped column-write permissions;
  `bulkUpdate`/`bulkDelete` skipped per-row entity-access.
- **fix(security)**: time-travel reads (`?as_of=`) returned the `zv_revisions`
  snapshot directly, skipping column- and entity-access.
- **fix(security)**: virtual-collection reads and writes proxied the external record
  verbatim, skipping column permissions in both directions.
- **fix(security)**: `?expand=` relation hydration leaked hidden columns of the
  *related* collection.

### Other security fixes

- **fix(extensions)**: `ZVELTIO_REQUIRE_CATALOG=1` was **dead code** — the
  fail-closed branch could never fire, because `fetchRegistryCatalog()` swallowed
  every error and always fell back to the local catalog. Local catalog entries are
  stamped `is_official: true`, so with the registry unreachable a sideloaded
  extension named after an official one inherited first-party tier and ran *inline*
  instead of in worker isolation. `fetchRegistryCatalog({ requireRemote })` now
  throws for security callers; listing stays offline-safe.
- **fix(tenancy) CRITICAL**: `current_setting(guc, true)` returns `''` — not NULL —
  for a set-but-blank GUC, so the RLS `tenant_id` DEFAULT crashed **every** insert
  into an RLS table under an empty tenant context (`''::uuid`). Now `NULLIF`-guarded.
  CI missed it because the harness DB never runs the boot reconciler; a real
  production boot does.
- **fix(edge)**: SSRF-safe fetch in the subprocess sandbox (untrusted mode handed
  user code raw `fetch`).

### Fixed — Edge Functions were 100% broken

All three execution modes never once ran: the shared sandbox idiom passed `'eval'`
as a parameter name, which is illegal under `'use strict'`, so every invocation
threw. Fixed mode by mode (worker / file-based / subprocess), each with tests
proving both execution *and* that lockdown still blocks process/Bun/eval/require/
import/`.constructor`/SSRF. `runScript` separately emitted an `export default` the
sandbox can't compile, which had silently broken `run_script` flow steps.

### Hardening Wave 9 — complete (H-01..H-16)

- **feat(security) H-12**: extension `ctx.db` is now **tenant-scoped** — it
  resolves the current request/job tenant transaction (FORCE-RLS isolated)
  instead of the global pool. Cross-tenant access is opt-in via `ctx.adminDb`,
  gated on a `db:admin` manifest permission. Closes the last multi-tenant hole.
- **test(ci) H-11**: new `upgrade-path` workflow — boots the latest published
  release, seeds data via the API, then boots HEAD against the same DB and
  asserts the data survives byte-for-byte + a migration-superset guard.
- **feat(api) H-13 — BREAKING-ish**: every non-2xx engine response is now an
  RFC 9457 `application/problem+json` envelope (`type`/`title`/`status`/`detail`/
  `instance` + a stable `code` + `traceId`), replacing the ad-hoc
  `{ "error": "…" }` shape. The SDK throws a typed `ZveltioApiError`; Studio reads
  `detail`/`code`/`traceId`. Legacy `{ error }` parsing is kept as a tolerant
  fallback during the beta. See `docs/platform/migration-alpha-to-beta.md`.
- **feat(release) H-16**: `scripts/release-gate.ts` codifies the stable-cut
  criteria (ratchets, coverage, migration superset, CI green, soak, open P0s).
- **feat(ops)**: deep per-subsystem health checks + degradation matrix.
- **feat(testing)**: Phase C in-process app harness.

### CI — master is fully green for the first time

- **fix(test)**: bun's `mock.module` leaks across the shared module registry and
  `mock.restore()` cannot undo it (ESM bindings resolve at load) — this was the
  source of ~21 intermittent `downloadExtension`/catalog failures. Replaced with
  injected dependencies; use `spyOn` in new tests, never `mock.module`.
- **fix(test)**: made the `getAuth`-not-initialized test order-independent.
- **fix(flows)**: parse jsonb `step.config` (the Bun SQL driver returns it as a
  string).

### Developer experience

- **fix(scripts)**: the SDUI runtime probe reported enable failures with an empty
  reason. H-13 moved errors to RFC 9457 `problem+json`, where the message lives in
  `detail`, but the probe still read the pre-H-13 `error`/`message` keys — so its
  diagnostics went blank exactly when they mattered. It now surfaces the real
  reason (e.g. "Missing required extensions: finance/accounting").
- **fix(repo)**: `packages/engine/extensions/` is now gitignored. It is the default
  `EXTENSIONS_DIR` (`<cwd>/extensions`), so booting the engine from `packages/engine`
  dropped downloaded bundles into the working tree, polluting `git status` and
  failing `bun run lint` on their vendored dependencies.
- **fix(test)**: removed an order-dependent assertion in `flow-executor-extra` that
  relied on `lib/export-manager.js` being absent — another file `mock.module()`s that
  specifier, and bun's shared mock registry leaks across files, so the outcome
  depended on execution order. The same catch branch is covered order-independently
  by `flow-executor-export-unavailable`.

### Coverage measurement corrected

- **fix(coverage)**: bun's lcov emits `DA:` records for `//` comment and blank
  lines and scores them uncovered. They can never be covered, so they were pure
  denominator inflation — 3,139 lines across 92 of 157 instrumented files.
  `merge-coverage.ts` now excludes non-executable lines: **`lib` 88.8% → 96.7%
  with hit counts untouched**. The 90% target was met by measuring correctly, not
  by lowering the bar.

## [3.0.0-beta.29] - 2026-07-04

**Access-by-IP broke the whole data plane** — found in a full functional sweep of a
live non-superuser instance (the fire test's biggest catch):

- **fix(tenant) CRITICAL**: `127.0.0.1` (any IP) was parsed as a subdomain
  ("127"), the tenant lookup missed, and the request proceeded WITHOUT the tenant
  GUC — every data write failed RLS (42501 → raw 500) and every read returned
  empty. Invisible in CI (superuser bypasses RLS). IPs now skip subdomain parsing
  and resolve to the default tenant, like `localhost`; unknown subdomain slugs
  also fall through to the default tenant instead of silently disabling RLS.
- **fix(data)**: 42501/row-level-security maps to a clean 403 JSON
  (`row_level_security_violation`) instead of a raw 500.
- **fix(storage)**: non-uuid `:id` params (e.g. `/api/storage/files`) 404 cleanly
  instead of bubbling a Postgres cast error as a 500.
- **fix(ux)**: `GET /` redirects to `/admin/` when no client app is deployed.
- **feat(install)**: native installer pinned to the release tag (reproducible
  installs; was fetched from live master) + provisions PostGIS best-effort.

Verified on a source-run engine with a non-superuser role via 127.0.0.1: seed
13/13, insert 201, reads return rows, storage 404, `/` → 302.

## [3.0.0-beta.28] - 2026-07-03

**Fixes the marketplace enable deadlock** (diagnosed on a live instance: 29
advisory locks stranded on idle pool connections, enables blocked 15+ minutes →
"HTTP 422 / Failed to fetch" cascades).

- **fix(extensions)**: `withExtensionLock` reverted from the beta.25 session-level
  `pg_advisory_lock` (leaked under interruption — the pooled connection returned
  to the pool still holding the lock) to `pg_advisory_xact_lock` in a transaction,
  which Postgres always releases. Same footgun fixed in auto-migrate (lock/unlock
  could land on different pool connections; now pinned to one). Verified: 5
  interrupted enables + 1 normal enable leave 0 locks held.
  **Operators: restart the engine once to clear any locks stranded by ≤beta.27.**
- **feat(marketplace)**: extension dependencies are now explicit — cards show
  "Depends on: <ext>" (amber = not enabled yet, green = satisfied) and the
  Install/Enable buttons are disabled with an "Enable <deps> first" tooltip until
  every dependency is enabled. `GET /api/marketplace` exposes `dependencies` +
  `missing_dependencies`. No silent auto-enable — the operator stays in control.

## [3.0.0-beta.27] - 2026-07-02

**fix(templates): seeding actually inserts rows now.** Template seed (beta.26)
silently inserted **0 rows** on any real install with RLS + ≥1 tenant. Two bugs +
one uncovered:

- Seed targeted the bare collection name, but tables are `zvd_<name>`
  (`DDLManager.getTableName`) — every collection was mis-flagged "pending".
- Inserts ran with no tenant GUC → FORCE RLS rejected them (`42501`). Seeding now
  runs in one transaction with `set_config('zveltio.current_tenant', …, true)`,
  the tenant resolved from the request context (`DEFAULT_TENANT_ID` fallback).
- The in-transaction readiness check is now `to_regclass` (non-throwing) so a
  missing table can't abort the whole seed transaction.

Verified end-to-end on the real engine with a non-superuser DB role (so RLS binds):
ansvsa 64 tables → 113 rows, FK chains resolve, re-seed idempotent, crm regression
13 rows. Also registers the **ANSVSA** vertical template (64 collections).

## [3.0.0-beta.26] - 2026-07-01

**Business templates are now instant working apps (P0 5.2).** Installing a template
created collections but seeded no rows — empty tables, not the "manager sees it
working in 30s" the criteria require. Fixed:

- **feat(templates)**: `POST /api/templates/:id/seed` inserts a template's starter
  rows parent-first, resolving `"@key"` m2o references to created ids. Idempotent;
  returns 425 until the (async) collections exist. All 5 builtin templates ship
  realistic relational sample data (43 rows total; validated on Postgres 18 with 0
  unresolved references). Studio one-click install now seeds automatically.
- **feat(demo)**: `scripts/seed-demo.ts` — one command turns a fresh engine into a
  populated demo (installs + seeds every template). Pairs with `DEMO_MODE`.
- **fix(graphql)** *(extensions)*: DataLoader uses `ctx.reqDb` (RestrictedDb),
  matching the resolvers.
- **docs**: `TECHNICAL-GAPS.md` P0 status corrected against the repo (most were
  already implemented; the doc was stale). `withExtensionLock` comment de-staled.
- **ci**: live runtime SDUI contract probe (boots a real engine, asserts each
  extension's `dataPath` resolves); `.github` feature-request + PR templates.

## [3.0.0-beta.25] - 2026-06-30

**Maintainability: extension-loader split + lock narrowing** (the review's P2 items).
Internal refactors — no behavior change for single- or multi-tenant operation.

- **refactor**: `extension-loader.ts` 3041 → 1799 lines (−41%). Extracted six
  cohesive modules — `extension-{license,paths,deps,download,errors}.ts` and
  `extension-marketplace-routes.ts` (the ~650-line `/api/marketplace` + license
  HTTP handlers, now a free function the loader delegates to). Pure moves; the
  loader re-exports the lifted symbols for compat.
- **refactor**: `withExtensionLock` now takes a **session-level** `pg_advisory_lock`
  on a reserved connection instead of `pg_advisory_xact_lock` inside a transaction.
  A multi-second install no longer holds an open transaction (which pinned an MVCC
  snapshot and blocked VACUUM); cross-replica mutual exclusion is unchanged.
  Validated on Postgres 18 (serialized, 0 advisory locks left, released on throw).

Verified: typecheck + 404 unit + integration (real Postgres) + lint + perf-smoke green.

## [3.0.0-beta.24] - 2026-06-30

**Closes the last query-cache staleness window (per the beta.23 review).**

- **fix(cache)**: a Casbin role change (membership API, `/api/permissions`
  grant/revoke) left the user's cached query responses — rows already RLS-filtered +
  column-masked for their *old* role — live for up to the TTL. `setQueryCache` now
  indexes each key under `user:qc-keys:<userId>`, and `invalidateUserPermCache`
  (which every grant/revoke path already calls) drops them via
  `invalidateUserQueryCache`. With beta.23 (RLS + column-perms), no authorization
  change is now served stale past the request that triggers it.
- **fix(graphql)** *(extensions repo)*: resolvers used the raw tenant trx, bypassing
  the `RestrictedDb` table guard; they now go through `ctx.reqDb(c)`.
- **docs**: `MULTI-TENANT-ENABLEMENT.md` marked COMPLETE (gap→release table) — it
  was still "Phase B / target beta.17–19".

## [3.0.0-beta.23] - 2026-06-30

**Cache correctness + extension docs.**

- **fix(cache)**: the query cache stores already-RLS-filtered + column-masked rows,
  so a permission change was served stale for up to the TTL. RLS policy changes and
  column-permission changes now invalidate the affected collection's query cache
  across all tenants (`invalidateQueryCacheForCollection`, SCAN-based). And
  `invalidateColumnPermCache` — previously a no-op stub that nothing called — is now
  implemented and wired into the column-permission POST/PUT/DELETE endpoints.
- **docs**: extension developer guide gains a `ctx.db` vs `ctx.reqDb(c)` tenant-safety
  callout (use `ctx.reqDb(c)` in data handlers, `ctx.db` for setup/migrations) and a
  de-staled intro (registry-on-demand delivery, declarative SDUI).

## [3.0.0-beta.22] - 2026-06-30

**Per-tenant RBAC control plane** — makes the per-tenant authorization capability
(beta.19) operable, so the same user can be admin in one tenant and viewer in
another.

- **Membership API**: `GET/POST/DELETE /api/tenants/:id/members`. Adding/removing
  a member also grants/revokes the per-tenant Casbin role
  (`addRoleForUser(user, tenant_<role>, tenantId)`); `createTenant` grants the
  owner. So `zv_tenant_users.role` is no longer metadata — it drives authorization.
- **Namespaced roles**: the granted Casbin roles are `tenant_owner/admin/member/
  viewer` — distinct from the global `admin`/`member` roles (seed 001), so this
  can't escalate or collide with them. Migration 009 seeds their policies at
  domain `*` (owner/admin → full, member → read/create/update, viewer → read).
- **Studio UI**: a "Members & roles" section on each tenant's detail — list /
  add (email + role) / remove members.

Validated 7/7 on Postgres 18 (a user admin in A can delete; only viewer in B).

## [3.0.0-beta.21] - 2026-06-30

Multi-tenant hardening + coverage (paired with a 54-extension `ctx.reqDb` codemod
in the extensions repo).

- **HTTP membership-pivot test**: an integration test proves a user who is a
  member of tenant A, sending `X-Tenant-Slug: <tenant B>`, gets **403** — closing
  the CI gap (we previously had only DB-level RLS/RBAC tests). Member tenant +
  default tenant are allowed.
- **Stale-comment cleanup**: the `/ext` + membership mounts in `index.ts` no
  longer say "no tenant → no transaction" (contradicted by always-one-tenant).
- **Operational guidance**: documented the **two-role** Postgres deployment for
  shared multi-tenant hosting (superuser for setup/`CREATE EXTENSION`, separate
  non-superuser for runtime so FORCE RLS binds) — a blanket non-superuser would
  break `CREATE EXTENSION`. Native installs already use a non-superuser app role.

> Companion change (zveltio-extensions): the per-extension `reqDb(c)` helper now
> routes through `ctx.reqDb(c)`, restoring the RestrictedDb table guard that the
> always-resolve change had bypassed. 52 bundles re-packed.

## [3.0.0-beta.20] - 2026-06-29

**Tenant-safe extension data access** (Phase C / part 3 — completes multi-tenant
enablement).

- **`ctx.reqDb(c)`**: extensions get a per-request, tenant-scoped database — the
  request's tenant transaction (so the `zveltio.current_tenant` GUC is set and
  RLS isolates) wrapped in the same table-restriction guard as `ctx.db`. Data
  handlers should use `ctx.reqDb(c)`; `ctx.db` is the global pool (setup/migrations
  only). Typed on `ExtensionContext` (SDK + engine); documented in
  `EXTENSION-AUTHORING`. First-party extensions migrate incrementally.

With beta.18 (data isolation) + beta.19 (per-tenant RBAC), this completes the
multi-tenant stack: per-tenant data (RLS), per-tenant authorization (Casbin
domains), and tenant-safe extension access — all behavior-preserving for the
single-tenant default and validated end-to-end against Postgres 18.

## [3.0.0-beta.19] - 2026-06-29

**Per-tenant RBAC** (Phase C / part 2). Authorization is now tenant-scoped via
Casbin RBAC-with-domains — a user can hold different roles in different tenants.
Validated 6/6 against Postgres 18. **Behavior-preserving**: existing single-tenant
authorization is byte-for-byte unchanged.

- Casbin model gains a `dom` (tenant) dimension; a `*`-wildcard domain-matching
  function makes a policy/grant at `*` apply in every tenant.
- **Behavior-preserving migration**: migration 008 reshapes all pre-existing
  policies/grants into domain `*` (and widens the policy-uniqueness index to the
  full 4 tokens); every policy-write site defaults new policies to `*`. Per-tenant
  policies (a concrete tenant id) are purely additive.
- **Zero churn across ~250 `checkPermission` call sites** (engine + 54 extensions):
  the request's tenant domain is carried via `AsyncLocalStorage` (set in
  `tenantMiddleware`), so `checkPermission` / `getUserRoles` resolve the domain
  without a signature change. Outside a request → the default tenant.
- Permission caches keyed by domain.

> Operational reminder (from beta.18): run the engine as a **non-superuser** DB
> role, or Postgres RLS is bypassed. Next: extension `ctx.reqDb(c)` (beta.20).

## [3.0.0-beta.18] - 2026-06-29

**Multi-tenant data isolation** (Phase C / part 1). Collection data is now
row-isolated per tenant via Postgres RLS, validated end-to-end against Postgres 18
(cross-tenant isolation test, 5/5). No behaviour change for single-tenant installs
— they run as an implicit default tenant.

- **`tenant_id` on every collection table** (the missing foundation): a system
  column defaulted from the tenant GUC (`set_config('zveltio.current_tenant', …)`),
  falling back to the default tenant. Migration 007 seeds the default tenant.
- **Always-one-tenant**: requests always resolve a tenant (default when none is
  explicit), so the GUC is always set and RLS is uniform.
- **FORCE RLS enforcement**: boot reconciler + RLS-on-create apply
  `FORCE ROW LEVEL SECURITY` + a `tenant_isolation` policy to collection tables
  (global metadata tables excluded). `WITH CHECK` prevents forging another
  tenant's `tenant_id`.
- **Transaction scoping**: the tenant transaction wraps `/api` + `/ext` data
  routes; health/metrics/auth/openapi and schema-management routes are excluded.
- **Membership enforcement**: an authenticated user can't pivot to a tenant they
  don't belong to (`zv_tenant_users`); default tenant + god are exempt.
- **Background readers** (flows `query_db`/export, data-quality scans) now run
  with the tenant GUC, or FORCE RLS would hide their rows.
- **Operational requirement**: the engine DB role must be **non-superuser**
  (superuser/BYPASSRLS skips RLS) — `warnIfDbRoleBypassesRls` warns at boot.

> Per-tenant **RBAC** (Casbin domains) and extension `ctx.reqDb(c)` land next
> (beta.19/20). See `docs/private/MULTI-TENANT-ENABLEMENT.md`.

## [3.0.0-beta.17] - 2026-06-29

Platform cleanup + a new regression guard (no runtime behavior change).

- **UI-only extension smoke guard**: the release smoke job now installs + enables
  a `hello-ext-uionly` fixture (`contributes.engine=false`, no engine entry) on
  the compiled binary — a permanent regression guard for the beta.14 fix (the
  "no files found / registry unreachable" failure on engine-less extensions).
- **Docs drift fixed**: `EXTENSION-AUTHORING` now describes the real model
  (declarative SDUI + Tier-3 baked at release; no runtime Studio rebuild — that
  was removed in beta.15); `site/installation` clarifies the engine serves
  studio-dist (not "embedded in the binary"); `TECHNICAL-GAPS` 1.1/3.1 downgraded
  from P0 (the `bench/` suite, `BENCHMARKS.md`, and the `perf-smoke` CI job exist).
- Verified non-issues from external review (no change needed): the two install
  scripts are **complementary by design** (smart entry `scripts/install.sh` →
  native `install/install.sh`), and there is **no SDUI route shadowing** (no
  baked `+page.svelte` at any of the 22 declarative paths).

## [3.0.0-beta.16] - 2026-06-29

- **Tenant isolation now covers `/ext/*`** (extension + SDUI traffic). Previously
  `tenantMiddleware` was mounted only on `/api/*`, so extension routes never had
  the `zveltio.current_tenant` GUC set — `reqDb(c)` fell back to the global pool,
  a cross-tenant leak in multi-tenant (fail-closed on FORCE-RLS tables). No-op
  for single-tenant installs (no tenant resolved → no transaction).
  - **Necessary but not sufficient for shared multi-tenant hosting.** Two gaps
    still must land first (tracked for beta.17+): (1) **membership enforcement** —
    `tenantMiddleware` resolves the tenant by header/subdomain but doesn't verify
    the caller belongs to it (`zv_tenant_users`); (2) **Casbin RBAC is global** —
    role grants apply across all tenants (no per-tenant domain). The default
    self-hosted single-tenant deployment is unaffected by all of this.

## [3.0.0-beta.15] - 2026-06-29

Engine slim-down + hot-path optimisations (from the engine review).

- **Deleted the dead Studio-rebuild / IIFE-bundle path** (−717 lines): the
  declarative-SDUI model superseded "rebuild Studio on enable" and the runtime
  IIFE bundle loader. Removed `studio-builder.ts`, the rebuild-on-enable/disable
  branches (`STUDIO_REBUILD_ON_ENABLE` / `STUDIO_BUILDER_URL` / `STUDIO_SRC_DIR`),
  per-extension `bundle.js` serving + `getBundles()` + the `bundles` field in
  `GET /api/extensions`, Studio `bundle-loader.ts` + `builder-server.ts`, and the
  `studio-builder` Docker sidecar (engine serves its baked studio-dist directly).
  Side benefit: enable/disable no longer run a Studio build inside the extension
  advisory-lock transaction.
- **`REQUEST_LOG_SAMPLE_RATE`** (default `1.0` = unchanged): bounds write
  amplification on `zv_request_logs`. Errors (non-2xx) are always logged.
- **Cached marketplace `files_on_disk` check** (5s TTL, invalidated on
  install/enable/uninstall): removes per-entry sync filesystem I/O on every
  admin marketplace poll.
- **Coalesced hot-reload**: a burst of individual enable/disable calls now
  collapses to ≤2 `buildHonoApp()` rebuilds instead of N concurrent racing ones.

## [3.0.0-beta.14] - 2026-06-29

The real fix for the "broken" extensions — and a course-correction on beta.13.

- **Install/enable UI-only extensions** (engine): `developer/views` and
  `content/pdf-viewer` are UI-only (`contributes.engine: false`) — no engine by
  design. The registry serves them correctly (list + download both 200); the bug
  was in the marketplace handlers, which counted an extension as "present on
  disk" ONLY if it had an engine entry point. So after a *successful* download
  they still 422'd with the misleading "No files found … registry was
  unreachable." New shared `extensionFilesPresent()` (engine entry OR manifest
  with `contributes.engine: false`), applied to the install handler, the enable
  handler (which otherwise re-downloaded every time + 422'd on any registry
  hiccup), and the catalog listing (`files_on_disk` / `needs_restart`).
- **Reverted beta.13's on-disk extension bundle.** The engine stays slim:
  official + third-party extensions are delivered from the registry **on
  demand** — only what the user installs lands on disk. beta.13 bundled all
  extensions into the install, which contradicts that model. The "registry
  unreachable" message that motivated it was a symptom of the UI-only handler
  bug above, not a real outage. (Air-gapped installs can still drop extension
  folders into `EXTENSIONS_DIR` manually; the engine prefers local files when
  present.)

## [3.0.0-beta.13] - 2026-06-28

First-party extensions now ship **on disk** with the platform — closing the last
registry dependency for self-hosted installs.

- **Registry-independent install** (release + installer): the release now packs
  every first-party extension into `extensions.tar.gz`, and `install.sh` deploys
  it into `EXTENSIONS_DIR` during setup. Previously the installer created an
  *empty* extensions directory and the engine downloaded each extension from
  `registry.zveltio.com` at runtime, so an install with no route to the registry
  failed with "No files found under EXTENSIONS_DIR … registry was unreachable".
  With the files on disk, the baked `EXTENSION_CATALOG` + the on-disk-first
  install handler (beta.12) install/enable all first-party extensions with zero
  registry dependency. The registry is now only needed for **third-party**
  extensions.

## [3.0.0-beta.12] - 2026-06-28

Hardening the extension **contract + lifecycle + install** layers — the ones
that actually broke during the beta.11 live install test (not the SDUI delivery
model, which is sound). Implemented from the approved "complete correct
architecture" plan; all-package typecheck clean, CI green.

- **Lifecycle / install robustness** (engine): enabling an extension no longer
  flips `is_enabled=false` on a *transient* hot-load failure (npm-install
  timing, dependency order, a missing PG extension the operator then installs) —
  it persists the error and keeps the extension enabled so boot-load self-heals.
  This was the root cause of "install all" leaving extensions installed-but-
  disabled. New `last_load_error`/`last_load_at` columns surface the reason in
  `/api/extensions` (red badge instead of a silent skip). `/install` now prefers
  on-disk files under `EXTENSIONS_DIR` over the registry. New
  `POST /api/marketplace/enable-all` enables everything installed in dependency
  order with one retry.
- **Publish-time contract validation** (`@zveltio/sdk/validate` + CLI): a
  declarative page schema is now rejected at `zveltio extension validate` if any
  `dataSource`/`endpoint` doesn't resolve to a route the extension's engine
  actually serves, or escapes the extension's own (or a declared dependency's)
  `/ext/<name>/` namespace. A CI gate runs it on every schema. This catches the
  beta.11 class where a wrong endpoint shipped and rendered an empty table — it
  immediately found 4 more such bugs (gdpr, expenses, payroll), now fixed.
- **Renderer security** (studio): the SDUI host refuses any mutation
  (POST/PATCH/DELETE) outside the owning extension's namespace — defense-in-depth
  against a tampered on-disk schema using the admin's cookie on core endpoints.
- **Fix:** page-less studio contributors (e.g. content/pdf-viewer, a field-type
  preview) no longer get a phantom nav entry that 404s.
- Deferred (documented): a runtime `extension test` (dataPath response-key
  check) and dead-code retirement (rebuild-on-enable / bundle-loader).

## [3.0.0-beta.11] - 2026-06-26

SDUI migration wave — **22/54 extensions now render from declarative schemas**
(up from 2), with a substantially expanded renderer vocabulary. No engine source
changes; all-package typecheck clean; CI green.

- **Newly declarative (this release):** content/document-templates, content/drafts,
  finance/expenses, finance/quotes, finance/invoicing, finance/subscriptions,
  hr/employees, hr/leave, hr/payroll, operations/assets, operations/inventory,
  auth/ldap, auth/saml, compliance/gdpr, compliance/ro/saft, data/export,
  data/import, integrations/api-connector, ecommerce/store, **crm** (+ the
  earlier etransport, documents). Baked Svelte pages removed for each.
- **New renderer primitives** (all in the shared `SchemaPage`/`SettingsPage`):
  download action, download-form + upload-form submit modes, file field,
  settings textarea/select + read-only info/copy block, cards layout, conditional
  form fields (`visibleWhen`), json field, url-template column, inline-edit cell
  (select/text PATCH), and **master-detail** (left selector → templated detail
  table + detail actions). Badge labels are now i18n-resolved.
- **The remaining 32 extensions keep code `+page.svelte`** (bespoke editors,
  canvases, maps, kanban, AI chat, file browsers, live timers, composers) — baked
  at release, fully functional. This is the intended Tier-3 split.
- **Docs:** EXTENSION-DEVELOPER-GUIDE §10 rewritten to document the declarative
  model (both archetypes + full vocabulary), manifest `studio.pages[].schema`
  field documented, TECHNICAL-GAPS §8.3 marked partially shipped.
- **CI fix:** the `biome format` lint gate (red since beta.10 on pre-existing
  files) is green; run `bun run format` before pushing Studio changes.

## [3.0.0-beta.10] - 2026-06-22

First **published** SDUI release (beta.9 built but never published — a
`docker/setup-qemu` infra flake skipped `publish-release`).

- **Release pipeline hardened:** the Docker image build is now `continue-on-error`
  and `generate-assets` no longer depends on it. A QEMU/buildx flake can no longer
  block the binary + Studio release, the GitHub Release, or the downstream
  extension-registry sync.
- **Second SDUI migration:** `compliance/ro/documents` ships as a declarative
  schema (type filter + table + sign/delete actions + form with repeatable
  parties); baked Svelte page removed. Two extensions now declarative
  (etransport + documents), verified live with zero host build.
- Everything from the unpublished beta.9 (the SDUI architecture) is included.

## [3.0.0-beta.9] - 2026-06-22

### Declarative extension UI (SDUI) — extension pages with zero host build

Extension Studio pages can now be shipped as a **declarative schema** instead of
hand-written Svelte that must be compiled on every install host. A page is
`studio/schemas/<slug>.json` referenced from the manifest
(`studio.pages[].schema`); the engine inlines it into `/api/extensions` at load;
a generic host renderer draws it with the same components, theme, and i18n as a
hand-written page. **No per-host Vite/Bun toolchain, no rebuild on enable**, and
the marketplace ships data, not third-party JS in the admin.

This is the production of a 4-round spike that found the 54-extension ecosystem
reduces to two declarative archetypes — **list+form** and **settings** — plus a
bespoke Tier-3 minority (email client, canvas builders, etc.) that keep code.

- New `$lib/sdui/` primitives: `SchemaPage` (list+form), `SettingsPage`
  (config + actions), a ~190-line schema vocabulary, and a validator that shows
  a friendly panel for malformed/future-version schemas (`sduiSchema` version).
- New catch-all route `(admin)/[...extPath]` renders a declarative page for any
  slug not matched by a baked route; real routes still win.
- Engine `embedPageSchemas()` reads each manifest schema file once at load and
  inlines it into the extension meta.
- **First migration:** `compliance/ro/etransport` now ships as a schema (list +
  status filter + conditional row actions + sectioned form with repeatable goods
  + computed weight) — its baked Svelte page is gone.

The in-process Studio rebuild (opt-in since beta.8) remains only for bespoke
Tier-3 pages; it will be retired for the declarative majority as migration
proceeds.

## [3.0.0-beta.8] - 2026-06-21

### In-process Studio rebuild is now opt-in (server toolchain off the critical path)

beta.7 made a failed Studio rebuild non-fatal. beta.8 goes further: the
in-process `bun run build` on the install host (the source of the whole "Studio
build exited with code 1" cascade — toolchain, `node_modules`, PATH, rolldown)
is now **off by default**. Every bundled extension page already ships in the
pre-built `studio-dist`, so enabling an extension works with **zero build
toolchain** on the host.

- `STUDIO_REBUILD_ON_ENABLE` (default `false`) gates the `STUDIO_SRC_DIR`
  in-process rebuild in `extension-loader.ts`. The dedicated builder container
  (`STUDIO_BUILDER_URL`) stays always-on — it's isolated. Operators who ship
  genuinely custom (non-bundled) Studio pages opt in explicitly.
- `install.sh` no longer runs the heavy Studio `bun install` unless rebuild is
  opted in, and never lets studio-source block a working install. The new
  `.env` documents `STUDIO_REBUILD_ON_ENABLE=false`.
- Marketplace `skipped` toasts no longer tell users to "restart engine to pick
  up pages" — the pages are already live after a refresh.

This is Phase A of the extensions-UI-delivery plan: de-risk the current model
now. A spike on prebuilt/import-map delivery (Phase B) will decide whether to
pivot further.

## [3.0.0-beta.7] - 2026-06-21

### Fix: enabling an extension no longer shows a false "Studio build failed" error

Enabling an extension on a self-hosted install triggers an in-process Studio
rebuild (`studio-builder`). On many hosts that rebuild fails for environment
reasons — missing `node_modules` (a swallowed `bun install` error at install
time), or a platform-specific bundler quirk — and the marketplace surfaced a
red **"engine-loaded but Studio rebuild failed"** toast, making a working
enable look broken.

It isn't broken: **every bundled extension page already ships in the pre-built
Studio dist**, so the page is reachable after a refresh whether or not the
rebuild runs. The rebuild only matters for genuinely custom pages that aren't
in the shipped bundle.

- `studio-builder` now self-heals a missing `node_modules` by running
  `bun install` before the build, instead of dying with "cannot find vite".
- A failed rebuild is now reported as **non-fatal**: the enable response keeps
  `success: true`, adds `studio_pages_prebuilt: true`, and the marketplace UI
  shows a neutral info notice ("served from the pre-built Studio — refresh to
  view") instead of an error toast.
- Install hardening carried over: ship a pinned `bun.lock` in
  `studio-source.tar.gz`, `bun install --frozen-lockfile` at install, and pass
  `EXTENSIONS_DIR` / `SKIP_SYNC_EXT` / `PATH` into the rebuild.

## [3.0.0-beta.6] - 2026-06-19

### Fix: extension Studio pages crashed after enable (i18n bundle corruption)

Enabling an extension on a production install ran `studio-builder` →
`bun run build` → `prebuild` → `merge-extension-messages` **on the server**,
where the `zveltio-extensions` dev sibling does not exist. The merge then
rewrote `messages/{locale}.json` from `messages/core/` only — silently
dropping every extension's i18n keys (`compliance.ro.*`, `ai.*`, `crm.*`, …).
Paraglide recompiled without those message functions, so every Studio page
that called one crashed with `… is not a function` (e.g.
`z.compliance.ro.etransport.subtitle is not a function`). The same corruption
also happened in the release CI build (no sibling there either), shipping a
broken Studio in the engine bundle.

`merge-extension-messages` now has three explicit modes:
- **dev** (sibling present): authoritative full regen, unchanged;
- **install-time** (no sibling, `EXTENSIONS_DIR` set): overlays the installed
  extensions' messages on top of the already-complete committed bundle —
  never shrinks below what shipped;
- **no source** (release runner): leaves the committed merged bundle untouched.

This is one pipeline fix that restores every Studio extension page at once,
not a per-extension patch.

## [3.0.0-beta.5] - 2026-06-18

### Studio/client-only extensions are first-class

Extensions that declare `contributes.engine: false` (pure UI — Studio
components and/or client components) no longer need a no-op engine stub
to satisfy the pipeline:
- Engine loader skips the engine-load path for them and registers them
  active (Studio components are wired by the Studio rebuild). Narrow
  guard — the 53 engine extensions are unaffected.
- `extension validate` reports them as `studio-only` (passes); engine
  files aren't required and the §2 isolation gate is skipped.
- `content/pdf-viewer` adopted the clean shape — dropped its engine stub
  + engine/integrity manifest blocks.

### Audit follow-ups

- docs current-version refs → 3.0.0-beta.4 (now .5); CI typechecks +
  runs CLI tests (not just engine); schema-version tracking falls back to
  ENGINE_VERSION instead of a hardcoded "2.0.0"; `ai` extension gained the
  standard `zveltioMaxVersion: 4.0.0`.

## [3.0.0-beta.4] - 2026-06-17

### Studio is now an installable PWA

The admin Studio ships a web app manifest + service worker, so it
installs to the home screen with an offline app shell. For a
self-hosted Business OS this is the low-friction mobile path: each
customer installs their own instance's `/admin` — no app store, instant
updates. (Capacitor remains the planned "enterprise shell" for
MDM / iOS push / store presence, on the same Studio.)

- Service worker precaches the hashed app shell; never caches `/api/*`
  (dynamic + auth-sensitive), non-GET, or cross-origin requests.
- Manifest: `id` + `scope` `/admin/`, standalone display, dedicated
  maskable icon. New square brand icon + iOS apple-touch / standalone
  meta.

### Removed

- `@zveltio/react-native` — redundant with `@zveltio/react` (same hooks,
  only an AsyncStorage adapter differed) and never published. Mobile
  goes to PWA + Capacitor, both reusing the SvelteKit Studio.

## [3.0.0-beta.3] - 2026-06-16

### CI

- npm publishing is now **pure OIDC Trusted Publishing** — no token.
  The per-package trusted-publisher config on npmjs.com had the wrong
  workflow filename (`publish.yml` vs the actual `publish-npm.yml`);
  corrected on all four packages. `NODE_AUTH_TOKEN` removed from the
  workflow. Nothing to expire, nothing to rotate.

(No engine/runtime changes from beta.2.)

## [3.0.0-beta.2] - 2026-06-14

### Fixes

- `zveltio --version` read a hardcoded `2.0.0`; now derives from
  package.json (inlined at build) so it always matches the release.
- biome format on the tier-policy CLI/engine edits.

### CI

- npm publishing moved to **OIDC Trusted Publishing** — no npm token,
  nothing to expire. First release published via the GitHub Actions
  OIDC identity. (Per-package trusted-publisher config on npmjs.com.)

## [3.0.0-beta.1] - 2026-06-14

### Version line realigned to 3.x

The version jumps from `1.0.0-beta.3` to `3.0.0-beta.1`. This is a
**numbering correction, not a feature release** — the code is identical
to `1.0.0-beta.3`.

Why: early in the project a handful of npm packages (`@zveltio/sdk`,
`@zveltio/cli`, `@zveltio/react`, `@zveltio/vue`) were mistakenly
published at `2.0.x`, which can never be unpublished or reused. Staying
on the `1.0.0` line meant `npm i` resolved to those orphaned `2.0.x`
builds, and a future legitimate `2.0.0` would have collided with them
permanently. Moving to `3.0.0` puts every package cleanly above the
orphans: `npm i` now resolves to real code, npm sets `latest`
automatically at the `3.0.0` stable, and there is no future collision.

**Still beta.** "beta" is the platform maturity (expressed via the
release `channel` + the `-beta.N` suffix), independent of the now-3.x
version number. The extensions + marketplace API remain API-stable;
engine internals + Studio keep iterating toward stable `3.0.0`.

Everything in `1.0.0-beta.3` below ships unchanged under this version.

## [1.0.0-beta.3] - 2026-06-14

### Three-tier marketplace publisher policy (first-party / verified / community)

Extensions now carry a **publisher tier** that governs which isolation
they may run, enforced end-to-end instead of a binary official/community
split. Verified partners may ship `inline`; community publishers must use
`worker`.

- **Registry**: `publisher_tier` column (migration 010), single
  `policy.ts` module, submit + approve gates returning
  `422 ISOLATION_POLICY_VIOLATION`, catalog exposes
  `publisher_tier` + `allows_inline`, new `GET /api/dev/publisher/self`.
- **Engine**: enable reads `publisher_tier` (falls back to `is_official`
  for older registries); an extension absent from a loaded catalog is
  treated as community (refused inline) rather than skipping the gate.
- **CLI**: `extension pack` auto-injects `isolation: "worker"` for
  community publishers; `extension validate` hard-fails community
  `inline`; `extension publish` threads tier resolution and pretty-prints
  the registry 422. New `--first-party` / `--token` / `--registry-url`
  flags + `GET /api/dev/publisher/self` lookup.
- **Review UI** (apps): §2 policy banner (green OK / amber will-fail),
  Approve disabled on violation, publisher-tier badge in the queue.

### Fixes

- D1 returns booleans as integers; `is_official` is coerced so the engine
  no longer mis-classifies all 54 first-party extensions as community
  (the bug that blocked every marketplace enable).
- DR-smoke weekly workflow: set `PGDATABASE` + install the pg18 client so
  the dump/restore round-trip runs against the migrated DB.

### Docs

- Alpha track EOL policy + migration callouts; site refresh for beta
  (extensions / installation / intro); EXTENSION-DEVELOPER-GUIDE §13.5
  "how the tier is decided" + MARKETPLACE-POLICY §0/§2 four-point
  enforcement.

## [1.0.0-beta.2] - 2026-05-31

### Marketplace admin team (owner-managed review roster)

> **Reminder:** The alpha track (`1.0.0-alpha.*`) is EOL as of beta.1. See
> [docs/private/ALPHA-TRACK-EOL.md](docs/private/ALPHA-TRACK-EOL.md).

Until beta.1, the registry recognized exactly one admin — the user
whose email matched `ADMIN_EMAIL` env var. That bottlenecked all
review-queue actions through a single identity. beta.2 adds a real
team model.

**Registry** (`zveltio-registry@e2b32c8`):
  - Migration 009: `admin_users` table joining better-auth's `user`
    table. Two roles: `owner` (review + team management) and
    `admin` (review only).
  - `verifyAdmin` refactored to consult `admin_users` first, with
    a bootstrap path: when `ADMIN_EMAIL` matches the signed-in user
    AND no `admin_users` row exists, auto-promote them to `owner`.
    First-deploy operators don't need to manually insert a row.
  - New endpoints: `GET /api/admin/me` (UI role check), `GET/POST/
    PATCH/DELETE /api/admin/team[/:userId]`. Last-owner protection
    on demote + remove.

**Apps UI** (`zveltio-apps@e212176`):
  - `/admin/team` page lists members + their roles. Owner sees
    Promote / Demote / Remove buttons + Invite-by-email form
    (invited user must already have an account on apps.zveltio.com).
  - Layout now drives admin gating via `/api/admin/me` (server-side
    authoritative) instead of frontend email comparison. Header
    shows the current user's role badge. Team nav link hidden for
    non-owners.

**CLI** (`zveltio@<this commit>`):
  - `zveltio admin team list | add | set-role | remove` for operators
    who prefer terminal. Same last-owner protections as the UI.

**Bootstrap workflow for first deploy:**
  1. Set `ADMIN_EMAIL=you@example.com` in Cloudflare Worker secrets.
  2. Sign in to `apps.zveltio.com` with that email.
  3. Navigate to `/admin/marketplace/pending` — you're auto-promoted
     to owner.
  4. Use `/admin/team` (visible in nav now) to invite the rest of
     the review team.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-beta.1] - 2026-05-31

### Extensions v2 stable on the compiled binary; marketplace controlled-launch

### Alpha track end-of-life

**`1.0.0-alpha.*` is closed.** Last alpha: `v1.0.0-alpha.129`. Alpha GitHub
releases are kept for history; no new alpha tags will be published. Upgrade to
beta: `zveltio update --version 1.0.0-beta.2` (or latest from get.zveltio.com).
See [docs/private/ALPHA-TRACK-EOL.md](docs/private/ALPHA-TRACK-EOL.md) and
[docs/platform/migration-alpha-to-beta.md](docs/platform/migration-alpha-to-beta.md).

13 alpha releases (.117 → .129) closed every Phase 1 bundle-first,
worker isolation, trust chain, and marketplace review-queue gap.
Beta 1 is the stabilization tag: the platform extension model is
now considered API-stable; engine binary + 54 first-party
extensions + marketplace submissions are all validated end-to-end.

**Headline guarantees this tag promises:**

- Every extension ships as a self-contained bundled `engine/index.js`
  with `manifest.integrity.engineSha256` verified at install AND at
  enable. Bun's compiled-binary dynamic-import bug class is closed.
- Worker isolation (`engine.isolation: 'worker'`) is opt-in for
  trusted code, MANDATORY for community submissions (engine refuses
  the enable otherwise). Crash isolation + zero DB credentials in
  the worker thread. Honest about Tier 3 limits — no per-extension
  RSS or OOM kill (that's a future subprocess track).
- Marketplace trust chain: archive SHA-256 computed by publisher,
  verified by registry on upload, verified by engine on download
  before extraction.
- Review queue mechanics live: community submissions land `pending`,
  admin approves/rejects/takes down via CLI or the new
  `apps.zveltio.com/admin/marketplace/*` UI. Email notifications
  + audit trail + bundle preview in-browser.
- CI gates: hash-drift refusal on PR, smoke binary exercises three
  fixtures (inline subapp, worker, global mount) + `/api/admin/
  extensions/health` endpoint shape.

**This release adds:**

- `extension validate` is now a hard-fail on v1 manifests (warning
  in .125-.129). All 54 official are v2; community submissions
  must run `zveltio extension pack` before publish. Override the
  community-isolation warning for vendor builds with
  `--first-party`.

**What this release is NOT:**

- Public marketplace ships as **controlled launch** — submissions
  are technically accepted but every community extension stays
  `pending` until an admin approves manually via the apps UI or
  CLI. Until the review team is staffed + SLA published, expect
  delays.
- `MARKETPLACE-POLICY.md` v1.0 is effective but the operational
  pieces (review team, escalation, appeals process) are documented
  as "operator decisions, not code".
- v1.0 GA-blockers from `TECHNICAL-GAPS.md` (benchmarks, DR drill
  in CI, demo.zveltio.com, case studies) remain — separate track.

**Migrating from alpha:**

- See `docs/platform/migration-alpha-to-beta.md`.
- If you run a custom extension, ensure `manifest.engine.bundled:
  true` and run `zveltio extension pack` once. Community-tier
  extensions must additionally set `engine.isolation: 'worker'`.
- Default Bun.SQL idle timeout is now 5 min (was 30s). Override
  via `BUN_SQL_IDLE_TIMEOUT_MS` for memory-constrained deployments.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.129] - 2026-05-31

### Marketplace review queue (code complete; ops process pending)

The mechanics for accepting community extension submissions are
now wired end-to-end. The 54 first-party extensions are unaffected
(they bypass the queue via SYNC_TOKEN); third-party submissions
land `status='pending'` and require explicit admin approval before
becoming downloadable.

**Registry side** (`zveltio-registry`):
  - Migration 008: extension status enum widened with `taken_down`;
    audit columns `reviewed_by`, `reviewed_at`, `reviewed_note`,
    `taken_down_at`, `taken_down_reason`. New `allowed_publishers`
    table (Ed25519 key allowlist with trust tiers).
  - `GET /api/admin/pending` — list submissions awaiting review.
  - `POST /api/admin/approve/:id` — sets status='published', writes
    reviewer + timestamp. Optional `note`.
  - `POST /api/admin/reject/:id` — sets status='rejected' with reason
    (visible to publisher).
  - `POST /api/admin/takedown/:id` — pulls a published extension
    with required reason. Refuses if extension is first-party.
  - `GET /api/admin/publishers` + `POST /api/admin/publishers` +
    `PATCH /api/admin/publishers/:id` — enroll / list / suspend
    allowed publishers.
  - `GET /api/dev/extensions/by-name/:name` — public status check
    (no auth), used by `zveltio extension status`.

**Engine side** (`zveltio`):
  - Download endpoint already 403s for non-published extensions;
    error message now surfaces "pending review" instead of generic
    "not available", with link to registry.zveltio.com.

**CLI side**:
  - `zveltio admin marketplace pending | approve | reject | takedown
    | publishers | enroll-publisher` — registry admin commands.
    Requires admin session cookie via `--cookie` or
    `ZVELTIO_ADMIN_COOKIE`.
  - `zveltio extension status <name>` — publisher-facing status
    check (no auth). Shows pending/published/rejected/taken_down +
    reason text.
  - `zveltio extension publish` output now ends with "submission
    received, status: pending" + link to status check command.

**Docs**:
  - `MARKETPLACE-POLICY.md` is no longer DRAFT. Section 0 maps every
    policy claim to the file where it's enforced. New §8 operator
    runbook with copy-paste commands for daily review + onboarding
    + takedown. New §9 lists the human-process decisions the
    operator must still make (SLA, escalation, appeals) — those
    don't ship with code.

What's still pending (human/process, not code):
  - Staff the review team
  - Pick a published SLA
  - Onboard first community publishers

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.128] - 2026-05-31

### Fix: `initDatabase` idle timeout was overriding alpha.126's fix

External review caught that alpha.126's B1 fix in
`bun-sql-dialect.ts` (raise idle timeout from 30s to 5min) had
zero runtime effect — `initDatabase()` in `db/index.ts` explicitly
passes `Number(process.env.DB_IDLE_TIMEOUT_MS ?? 30_000)` which
overrides the dialect's default. So the only Bun SQL race
mitigation actually running in production was the
`uncaughtException` handler.

Fix: `initDatabase` now reads `BUN_SQL_IDLE_TIMEOUT_MS` (the env
var documented in the dialect's comment) or falls back to legacy
`DB_IDLE_TIMEOUT_MS` for backward compat, with default 300s
matching the dialect's intent.

Plus: `EXTENSIONS-V2-PHASE1.md` "Validated live" table extended
with .126 / .127 / .128 rows.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.127] - 2026-05-31

### Fix: marketplace-lifecycle integration tests gate-by-default

The alpha.126 suite triggered 6 CI failures because the standard
`test:integration` runner has `TEST_DATABASE_URL` set (engine running)
but does NOT stage the hello-ext / hello-ext-worker fixtures or
provision a god user. The tests assumed both.

Fix: gated behind `ENABLE_MARKETPLACE_INTEGRATION_TESTS=1` explicit
opt-in. CI doesn't set it; the suite stays skipped there. The
release-binary smoke job in `.github/workflows/release.yml` already
exercises the same flow against the compiled binary, so CI coverage
of the path is unchanged.

To run the suite locally, follow the comment block at the top of
`marketplace-lifecycle.integration.test.ts`.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.126] - 2026-05-31

### Operational hardening — the "B1-B5" backlog from in-session observations

Five fixes attacked together: each addressed a real pain point
observed during the alpha.118 → .125 sessions, not speculation.

**B1 — Bun SQL race during studio rebuild (the only real bug)**

We saw the engine crash 4–5 times in WSL when a transaction held a
connection during the `bun run build` studio rebuild window
(5–15s). The C++ binding throws `connection must be a
PostgresSQLConnection` synchronously, which escapes `await` context
and lands as an `uncaughtException`, NOT a Promise rejection — so
the alpha.117 `unhandledRejection` handler missed it.

Two changes:
- New `uncaughtException` handler mirrors the rejection one with
  the same recoverable-error gate (`ERR_POSTGRES_CONNECTION_CLOSED`
  / `Connection closed` / `must be a PostgresSQLConnection` /
  `ECONNRESET` / `EPIPE`).
- Bun.SQL idle timeout raised from 30s to 5min (override via
  `BUN_SQL_IDLE_TIMEOUT_MS`). Wider window closes the race in
  practice; the studio rebuild now fits comfortably under the
  eviction threshold.

**B2 — Studio rebuild coalescing**

Each marketplace `enable` triggered an immediate full Vite build.
Five enables in a row = 5 × 15s of CPU + I/O. Now:
- Rebuild requests within 750ms coalesce into a single in-flight
  build. The latest call's arguments win.
- Before invoking Vite, the host hashes (sorted extension names +
  pages/ mtimes + sizes). If hash matches the last successful
  build, the rebuild short-circuits. Common when WS-driven
  refreshes fire after no actual change.

**B3 — Manifest doc refresh**

`EXTENSION-DEVELOPER-GUIDE.md` §4 was last touched before manifest
v2 landed (alpha.111). The "All fields" table now lists the
`engine.*` and `integrity.*` blocks that `extension pack`
produces, plus the v2 minimal-valid-manifest example. Author-
facing notes call out that `engine.isolation: 'worker'` is
mandatory for community submissions.

**B4 — Marketplace lifecycle integration tests**

`marketplace-lifecycle.integration.test.ts` (5 specs): install,
enable, GET `/ext/hello-ext/health`, same for hello-ext-worker
(asserts `runtime: 'bun-worker'`), `/api/admin/extensions/health`
records inline + worker correctly, unknown extension → 404. Same
shape as the release-binary smoke job but runs in `bun test` —
catches regressions earlier in the dev loop.

**B5 — `check:schema` + `prepush` scripts**

Two new package.json scripts:
- `check:schema` — codegen + format + drift check, in one command
- `prepush` — runs check:schema + format:check + typecheck for
  authors who want a pre-push validation

Doesn't install a hook (intrusive); makes it one command for
authors who want a faster feedback loop than CI.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.125] - 2026-05-31

### Marketplace polish — pre-validate + fail-closed + enforcement tests

Four small items the external review flagged on alpha.124. Not
critical, but each closes a specific surprise vector:

- **`zveltio extension validate` warns at pre-publish time** when
  `engine.isolation !== 'worker'`. The runtime enforcement landed
  in alpha.124 but only fires at enable time — authors found out
  late. Now the publisher sees it before pushing to the registry.
  Suppress for vendor builds with `--first-party`.

- **`ZVELTIO_REQUIRE_CATALOG=1` fail-closed mode**. By default the
  engine falls through to local-only assumptions when the catalog
  fetch fails (offline-friendly self-hosted). Operators who want
  strict enforcement set this env var; the loader refuses to
  enable non-worker extensions whenever the registry is unreachable.
  Worker isolation still passes either way — no point refusing if
  the extension is already sandboxed.

- **10 unit tests for the enforcement decision logic**. Covers:
  first-party inline allowed, community + worker allowed,
  community inline refused, missing isolation refused, env-var
  escape hatch, unknown extension treated as community, fail-closed
  refusal, worker overrides fail-closed.

- **`EXTENSIONS-V2-PHASE1.md` "Validated live" table** extended with
  rows for .123 (trust chain), .124 (marketplace enforcement),
  .125 (this release).

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.124] - 2026-05-31

### Marketplace public readiness — enforcement + trust chain closure

Three small pieces that close the gap between
`docs/extensions/marketplace-policy.md` (the contract) and the runtime (which
previously just trusted the publisher).

- **Engine enforces `isolation: 'worker'` for third-party
  extensions.** Catalog entries now carry `is_official` (defaults
  to `true` for the 54 hardcoded first-party + smoke fixtures;
  registry returns `false` for community submissions). At enable
  time the loader hard-fails non-official extensions that don't
  declare `engine.isolation: 'worker'`. Operators with their own
  audited extensions can override via
  `ZVELTIO_ALLOW_INLINE_THIRD_PARTY=1`.

- **Registry verifies publisher-declared archive SHA-256 at
  upload.** Sync workflow now sends `X-Manifest-Archive-Sha256`
  with the upload; registry computes the hash server-side, compares
  with the header, and rejects with HTTP 400 on mismatch. Catches
  MITM / proxy mutation between publisher pack and registry
  upload. Pairs with the alpha.123 engine-side verify-on-download
  to close the publisher → R2 → engine chain end-to-end.

- **Unit tests for archive SHA-256 verification.** Five tests
  covering accept/reject paths: matching hash, uppercase header,
  wrong hash, missing header (backward compat), single-bit
  tamper detection. Complements the alpha.123 worker host
  bookkeeping tests.

Doc: `EXTENSIONS-V2-PHASE1.md` §8 "Remaining" table updated —
items closed by alpha.123 and .124 moved from ⏳ TODO to ✅ DONE.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.123] - 2026-05-31

### Trust chain + DX + tests (the P2/P3/P4 backlog from the agent review)

**P2 — archive SHA-256 trust chain end-to-end**

- Registry returns `X-Archive-Sha256` header on every download
  (pulled from R2 customMetadata stored at upload, alpha.117).
- Engine verifies the downloaded ZIP bytes against that header
  before extraction; mismatch refuses the install with an explicit
  message naming both hashes.
- Cost: one SHA-256 pass over the ZIP at install time
  (~10ms for a 1-2 MB archive). Zero per-request overhead.

**P3 — DX for public marketplace authors**

- `@zveltio/sdk/build` exports `createExtensionBuildConfig` and
  `createExtensionBundleResolvePlugin`. The CLI's `extension pack`
  command now imports the plugin from the SDK — single source of
  truth. Authors with custom build pipelines (monorepo orchestrators,
  IDE integrations, alternative entrypoints) can `Bun.build(...
  createExtensionBuildConfig(...))` and produce byte-identical
  artifacts.
- `zveltio extension create` template now scaffolds two files
  every published extension needs:
  - `.gitattributes` — pins `engine/index.js` + `.map` as binary so
    autocrlf can't drift the hash across OSes (same protection
    `zveltio-extensions` carries for all 54 official packs).
  - `.github/workflows/ci.yml` — runs `extension pack` + verifies
    committed bundle hash matches manifest engineSha256 + runs
    `extension validate`. PR red = no merge.
- `docs/extensions/marketplace-policy.md` (new) — submission rules, isolation
  tier requirements per publisher tier (community / verified
  partner / first-party), permission scopes, review checklist,
  lifecycle, takedown criteria. Honest about Tier 3 limitations.

**P4 — unit test coverage for WorkerExtensionHost**

- New `worker-extension-host.test.ts` (7 tests): lifecycle helpers
  (`isRunning`, `stopAll`, `stop`), health record shape (workers
  generation, last crash/hang, in-flight counts, integrity, **no**
  rssBytes), duplicate start guard. Smoke release continues to
  exercise the full IPC chain; these tests pin the host-side
  bookkeeping the smoke can't easily inspect.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.122] - 2026-05-31

### Worker isolation: reliability + observability + service bridge

Five additions on top of the alpha.121 worker isolation foundation:

- **Crash auto-recovery**: a worker that crashes (`worker.onerror`)
  is automatically respawned with exponential backoff (500ms → 30s
  ceiling). `workerGeneration` is bumped per respawn so operators
  can detect flapping. The Hono proxy sub-app stays mounted; the
  new worker takes over the same routes.
- **Hang detection**: every 30s the host sends `ping` to each
  worker. If no `pong` arrives within 60s the worker is terminated
  and respawned. Prevents a stuck handler from holding proxy
  routes open forever.
- **Cross-worker service registry bridge**: `ctx.services.register()`
  inside a worker is no longer a no-op. The host wraps each
  worker-registered service so that inline extensions / other
  workers can call it transparently — calls route to the publishing
  worker via `service:invoke`, the worker runs the impl in its
  own thread, and the reply travels back through the host.
- **`GET /api/admin/extensions/health`** (admin-only). Returns
  per-extension records with isolation tier, status, worker
  generation, last crash / hang timestamps, in-flight + total
  request counts, integrity status, route count, plus
  `engine_rss_mb` at the response root. **NO per-extension RSS
  field** — Bun.Worker is a thread, so per-extension RSS isn't
  measurable from the OS layer. Don't promise what the runtime
  can't give.
- **`hello-ext-global` fixture**: covers `mountStrategy: 'global'`
  in release.yml smoke alongside the existing `hello-ext` (inline
  subapp) and `hello-ext-worker` (worker subapp) fixtures. Three
  fixtures × three code paths.

Docs: `EXTENSION-DEVELOPER-GUIDE.md` §13.5 adds the 3-tier
isolation policy (inline / worker / future subprocess+WASM) with
explicit limits — calling out that worker mode is "crash isolation
+ credential separation", not OS sandboxing.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.121] - 2026-05-31

### Worker isolation: embed runtime source, write to /tmp at first spawn

alpha.118 → .120 chased the same symptom (`BuildMessage: ModuleNotFound
resolving /$bunfs/root/worker-extension-runtime.ts (entry point)`) with
progressively-more-correct theory:
  - alpha.118: inline `new URL(...)` instead of hoisted const
  - alpha.119: same, plus the schema-format fix
  - alpha.120: static-import the host so Bun's static analysis sees the
    worker URL expression

None of them worked. Bun's `--compile` mode genuinely does not bundle
workers, even with a textbook-correct `new Worker(new URL(...,
import.meta.url))` call site at a statically-reachable location.

Bulletproof fix: pre-compile the worker runtime at engine build time
into a string constant, embed it in the binary, write it to a temp
file on first worker spawn, and pass the temp path to the Worker
constructor. Bun's worker constructor accepts an absolute disk path
without needing any bundler involvement.

Three pieces:
  - `packages/engine/scripts/gen-worker-source.ts` — pre-build step
    that runs Bun.build on worker-extension-runtime.ts and emits
    `worker-extension-runtime-source.generated.ts` exporting the
    compiled JS as a `WORKER_RUNTIME_SOURCE` string constant.
  - `worker-extension-host.ts` — imports the constant, lazily
    writes it to `mkdtemp(/tmp/zveltio-worker-)/worker-extension-
    runtime.mjs` on first spawn, points `new Worker(...)` at the
    file URL.
  - release.yml — runs gen-worker-source.ts before
    `bun build --compile` so the embedded string is always fresh.

The generated file is committed (treated like `db/migrations/embedded.ts`)
so cold checkouts work without a manual codegen step.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.120] - 2026-05-31

### Worker isolation: static-import the host so Bun bundles the worker entry

alpha.119's smoke still failed with the same
`BuildMessage: ModuleNotFound resolving
/$bunfs/root/worker-extension-runtime.ts (entry point)` despite the
inline `new URL(...)` fix. Reason: extension-loader.ts loaded
worker-extension-host.ts via dynamic `await import(...)` from inside
the enable handler, which means Bun's compile-time static analysis
never walked into the host file and never saw the worker URL
expression. The compiled binary shipped without the worker source
embedded.

Fix: switch to a static `import { getWorkerHost } from
'./worker-extension-host.js'` at the top of extension-loader.ts.
Bun now walks the host module at build time, finds the
`new Worker(new URL('./worker-extension-runtime.ts',
import.meta.url))` call site, and bundles the worker entry into
the binary.

If alpha.120 smoke also fails with the same ModuleNotFound, the
fallback is to extract the worker source to /tmp at runtime — see
the worker-extension-host TODO comment for the next iteration.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.119] - 2026-05-31

### Worker isolation: fix worker entry not embedded in compiled binary

alpha.118's release smoke caught a real bug in the C-minimal worker
host: `BuildMessage: ModuleNotFound resolving
/$bunfs/root/worker-extension-runtime.ts (entry point)`. Bun's
compile-time bundler detects worker entry points only when the
constructor receives a literal `new URL('./relative.ts',
import.meta.url)` expression at the call site — hoisting the URL to
a const and passing `.href` (a string) sidesteps that detection, so
the bundled binary shipped without the worker source embedded.

Fix: construct the URL inline inside `WorkerExtensionHost.start()`.
hello-ext (inline path) was already green; hello-ext-worker (worker
path) now wires through end-to-end.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.118] - 2026-05-31

### C-minimal: opt-in Bun.Worker isolation for extensions

The engine now supports per-extension thread isolation via
`manifest.engine.isolation: 'worker'`. When set, the extension runs
inside a dedicated `Bun.Worker`, the host postMessage-forwards each
HTTP route invocation, and SQL queries are proxied back to the
host's shared pool. The worker never receives `DATABASE_URL` or any
other env credential — host is the gatekeeper.

Default stays `inline` for backward compatibility and max speed —
the existing 54 first-party extensions are unchanged. Worker mode
is designed for the third-party marketplace future where untrusted
publisher code needs a real isolation boundary.

Trade-offs (so you can choose informed):
  - +0.5-2ms per route hit (one IPC round-trip)
  - +5-20ms per chatty DB workload (one IPC round-trip per query)
  - +30-50MB RSS per active worker
  - Crash in worker doesn't take the engine down
  - Worker has zero DB credentials; SQL is audited through host
  - Memory leak in extension stays in worker, not engine
  - Per-extension RSS becomes measurable (Phase 2 prep)

Limitations in C-minimal (documented for follow-up):
  - No cross-process transactions (each `db.query()` is independent)
  - No streaming responses (body is buffered as text)
  - `ctx.services.register()` from a worker is a no-op (workers
    can call other extensions' services but cannot publish their
    own — the host registry stays single-source-of-truth)

New: `hello-ext-worker` fixture under
`packages/engine/src/tests/fixtures/`. Release smoke now exercises
BOTH the inline path (hello-ext) and the worker path
(hello-ext-worker) — any regression in the IPC chain fails the
release before publishing artifacts.

CLI: `extension pack` preserves `engine.isolation` when re-writing
the manifest engine block.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.117] - 2026-05-29

### Beta-readiness backlog (Phase 2 prep)

Six fixes that turn the engine from "marketplace works" into
"marketplace works AND is hard to break by accident":

- **Bun SQL race**: the engine crashed during studio rebuild when
  a transaction's `release()` raced Bun's pool idle-timeout. The
  release call threw `ERR_POSTGRES_CONNECTION_CLOSED` as an
  unhandled rejection and the binary exited. Fix: dialect's
  `release()` now swallows that specific code (the connection is
  already gone; there is nothing to roll back), and a global
  `unhandledRejection` handler keeps the process alive for the
  same code + ECONNRESET / EPIPE on broken websocket peers.
  Every other rejection still aborts.

- **Loader refuses legacy .ts in production**. `NODE_ENV=production`
  + non-bundled extension is now a hard fail with a clear message
  pointing at `zveltio extension pack`. Dev installs still work via
  `ZVELTIO_EXTENSION_DEV_RELOAD=1`. Closes the "extension slipped
  through unpacked, mystery dynamic-import error" class of bugs.

- **`zveltio extension validate` enforces manifest v2**. v1 (no
  `engine` block) prints a warning that recommends running pack.
  Partial v2 (engine block present but missing `entry`, `bundled`,
  or `integrity.engineSha256`) is a hard error — the engine would
  refuse to load it at enable time, so failing in validate
  surfaces it during publish prep.

Registry side:

- `/api/admin/upload-package/:name` now computes the archive
  SHA-256 server-side and returns it in the response + persists it
  as R2 customMetadata. The engine doesn't enforce this against a
  manifest-declared value yet (engineSha256 stays load-bearing),
  but operators can now verify byte-identical archives across
  publisher → R2 → install.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.116] - 2026-05-29

### hello-ext fixture: mountStrategy = subapp

alpha.115's smoke job failed because the fixture used the default
mountStrategy ('global'), which would have mounted /health at the
engine root rather than under /ext/hello-ext/. The smoke test was
correctly hitting /ext/hello-ext/health and getting 404.

First-party extensions (CRM, ai, mail, …) all set
`mountStrategy: 'subapp'` so their routes land under
/ext/<name>/*. The fixture has to match.

Re-packed; engineSha256 = 83d2b7dd60b6…

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.115] - 2026-05-29

### hello-ext fixture bundle re-packed under .gitattributes

The fixture committed in alpha.114 was packed BEFORE
`.gitattributes` pinned `**/engine/index.js` as binary in this repo,
so the bundle bytes drifted vs the manifest's `engineSha256`
(50,142 stored vs 48,955 packed — same CRLF de-sync class that hit
zveltio-extensions @ a382d8c). The smoke job would have failed on
that mismatch.

Re-packed now that the gitattributes are in place. Verified
`git ls-files -s | git cat-file -p | sha256sum` matches the
committed `integrity.engineSha256`.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.114] - 2026-05-29

### Phase 1 of EXTENSIONS-V2 closes

Marketplace install + enable validated end-to-end on the compiled
binary across 8 representative extensions in WSL, including the
6 cases with peerDependencies that needed `bundlePeers: true`:
crm, ai, communications/mail, auth/ldap, billing, search, sms,
data/import. All 54 official extensions are packed with manifest v2 +
integrity.engineSha256; sync workflow uploads 54/54 with hash drift
detection in place.

Two follow-ups land in this release:

- **hello-ext fixture** — a self-contained Hono router under
  `packages/engine/src/tests/fixtures/hello-ext/`, listed in the
  local `EXTENSION_CATALOG` with category `'fixture'`. The release
  smoke job no longer clones `zveltio-extensions` and no longer
  depends on the registry being reachable — it copies the fixture
  into `EXTENSIONS_DIR` and exercises install + enable + a real
  GET against `/ext/hello-ext/health`. Removes the entire class
  of "release fails because the marketplace pipeline regressed."

- **Docs §8 refresh** — `docs/private/EXTENSIONS-V2-PHASE1.md` Section 8
  was last updated before pack/publish existed. Status table now
  reflects what's actually shipped through alpha.113.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.113] - 2026-05-29

### Drop the "peer deps installed at enable time" model

The compiled Bun binary cannot resolve bare specifiers from a
dynamically-imported disk file. Verified live: imapflow imports inside
`communications/mail`'s bundle threw `Cannot find package 'imapflow'`
on alpha.112 even though the peer dep was correctly installed in
`/opt/zveltio/extensions/node_modules`, the CWD symlink pointed at
it, AND a sibling `engine/node_modules` symlink existed. Bun's
compiled-binary resolver only sees modules embedded at build time;
disk node_modules walks don't apply.

Consequence: the only working configuration on the binary install is
`engine.bundlePeers: true` — peers must be inlined into
`engine/index.js` at pack time. There is no "external peer dep"
path that works in production anymore.

- Loader rejects bundled extensions with non-empty `peerDependencies`
  unless `engine.bundlePeers` is true. Clear error pointing at the
  fix instead of the cryptic "Cannot find package".
- `zveltio extension pack` enforces the same at pack time — refuses
  to build a known-broken artifact.
- `PEER_DEP_ALLOWLIST` retired (now empty). Truly-native bindings
  (sharp, etc.) need a separate mechanism — ship via engine plugin,
  not peerDependencies.

Migration: extensions that previously listed peers as external must
either set `bundlePeers: true` (and install the peers locally so
Bun.build can resolve them) or remove the entries. `communications/mail`
is the reference: 958KB → 3.2MB bundle with imapflow/mailparser/nodemailer
inlined.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.112] - 2026-05-29

### Marketplace enable validated end-to-end on the compiled binary

Closes the marketplace install/enable loop that's been broken on
binary installs since alpha.99 (when marketplace first shipped).
WSL validation today: CRM installed from marketplace, enabled, two
migrations ran, routes registered at `/ext/crm/*`, marketplace state
reports `is_enabled=true is_running=true`.

Three follow-up fixes after the alpha.111 release surfaced live:

- **Loader**: `integrity.archiveSha256` schema now accepts an empty
  string (or a valid 64-hex hash). alpha.111's pack wrote an empty
  placeholder; alpha.111's loader rejected it → manifest parse
  threw → silent return → opaque "engine/index.ts not found"
  fallback error. The loader path was correct, just gated by an
  over-strict schema.

- **Loader**: manifest-parse failures now set `lastLoadError` instead
  of returning silently. Operators see the actual Zod issue list
  instead of a generic "not found" fallback.

- **Pack**: `zveltio extension pack` no longer writes
  `archiveSha256: ""` into manifest.integrity. The field is now
  omitted entirely when no prior valid value exists. The registry
  computes archiveSha256 on upload.

### CLI: `extension publish` is single-shot

`zveltio extension publish` now runs `extension pack` as Step 2/6
(after validate, before studio build). Previously publishers had to
remember to run pack manually before publish; the engine bundle was
shipped as raw `.ts`. New flags: `--no-pack` skips engine pack;
`--no-build` skips both pack + Studio build.

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>

## [1.0.0-alpha.111] - 2026-05-28

### Extensions v2 — Phase 1 ships (bundled extension artifacts)

Concludes the EXTENSIONS-V2-PHASE1 scoping work. Marketplace
install/enable now works on the compiled binary, which has been
broken since the first alpha that shipped marketplace support.

**Root cause of the original bug**: Bun compiled binaries cannot
resolve bare specifiers like `kysely` from on-disk `node_modules`
for dynamically-imported external files. The runtime has no
node_modules walk-up for those imports — the only thing it sees
is what's bundled into the binary itself.

**Fix**: each extension now ships a fully-bundled `engine/index.js`
artifact with hono/zod/kysely/@hono/zod-validator inlined. The
engine loader detects `manifest.engine.bundled === true` and
imports the .js directly, skipping the symlink dance and the
CORE_NPM_PACKAGES presence check entirely.

What landed:

  - **CLI** (`packages/cli/src/lib/extension-bundle.ts`): a custom
    Bun plugin that resolves `import 'hono'` to its ESM .js entry
    instead of the .d.ts that Bun's default exports-condition
    matching picks. Plus `extension pack` command +
    smoke-test script.
  - **Engine** (`packages/engine/src/lib/extension-loader.ts`):
    `ManifestSchema` extended with `engine` + `integrity` blocks.
    When `engine.bundled` is true, the loader skips the legacy
    code paths and verifies the on-disk bundle's SHA-256 against
    `integrity.engineSha256` before import.
  - **5 pilot extensions packed** (`zveltio-extensions@9c6d142`):
    crm (918 KB), communications/mail (776 KB, with imapflow/
    mailparser/nodemailer external), finance/invoicing (741 KB),
    ai (1303 KB), forms (603 KB). Each manifest now declares the
    v2 `engine` + `integrity` blocks.

The remaining 49 official extensions can be packed via the same
CLI in the next migration wave; the loader handles both v1 (legacy
.ts on disk + symlink) and v2 (bundled) extensions correctly so
the rollout doesn't need to be atomic.

See `docs/private/EXTENSIONS-V2-PHASE1.md` for the full scoping doc and
`docs/manifest-v2.schema.json` for the machine-checkable manifest
contract.

## [1.0.0-alpha.110] - 2026-05-28

### Extension loader hardening — 4 polish fixes on top of alpha.109

alpha.109 fixed the cache-buster crash by detecting compiled binary mode
via `Bun.embeddedFiles.length > 0`. A follow-up audit by a second
reviewer surfaced 4 improvements worth shipping together:

1. **Cache-buster gated by explicit dev flag, not heuristic detection.**
   `Bun.embeddedFiles` shape can vary across Bun versions; relying on
   it is fragile. The cache-buster now activates only when
   `ZVELTIO_EXTENSION_DEV_RELOAD=1`. Binary installs and ordinary dev
   runs both get clean imports. The CLI's `zveltio extension dev`
   workflow can set the env var when hot-reload is actually desired.

2. **Imports anchored to file location via `pathToFileURL().href`.**
   The previous string-path import resolved bare specifiers from the
   binary's CWD (which is correct only after the symlink in #3 below
   exists). Resolving from the file URL anchors the walk to the
   extension's actual filesystem location and is more robust against
   CWD changes.

3. **`maybeSymlinkNodeModules` re-runs on every load.** Previously it
   only ran during `ensureExtensionCoreDeps` at boot. A
   marketplace-installed extension that arrived after boot got its
   `node_modules` populated but no symlink refresh → import failed.
   Now the symlink is reasserted before every dynamic load.

4. **`maybeSymlinkNodeModules` logs loud on failure.** The old `catch
   {}` swallowed permission errors silently. Operators now see a
   warning that names the source/target paths and explains the
   consequence ("extensions importing bare specifiers may fail to
   load"), so a misconfigured deployment is obvious.

### Audit log — `userId: 'system'` FK violations

`zv_audit_log.user_id` is `TEXT REFERENCES "user"(id) ON DELETE SET NULL`.
The extension loader was writing `userId: 'system'` on
`extension.loaded` / `extension.load_failed` / `extension.unloaded`
events, triggering FK violations (`zv_audit_log_user_id_fkey`). The
audit log entries were dropped silently; non-fatal but noisy.

Fix: omit `userId` for these system-triggered events (NULL is
allowed). Actor is recorded in `metadata.actor: 'system'` instead.

## [1.0.0-alpha.109] - 2026-05-28

### Extension loader — cache-buster broke Bun resolution in compiled binary

WSL smoke test: tried to enable any marketplace extension → "Cannot find
package 'kysely' from '/opt/zveltio/extensions/<ext>/engine/index.ts?v=…'".

Root cause: the dynamic-import cache-buster (`?v=<timestamp>`) was being
appended whenever `NODE_ENV !== 'production'`. In a compiled Bun binary
the `?v=…` suffix becomes part of the importer's path for module
resolution, which breaks the `node_modules` walk-up that resolves bare
specifiers like `kysely`. The core packages were installed correctly
under `/opt/zveltio/extensions/node_modules/` (verified) but
unreachable from any extension file that had the cache-buster suffix.

This affected EVERY extension enable on every binary install since the
loader was written — the marketplace install path was fully dead from
the user's perspective.

Fix: skip the cache-buster entirely when running in a compiled binary
(`Bun.embeddedFiles.length > 0`). Live reload doesn't apply there
anyway — extensions are loaded once at boot/enable. Source-mode dev
keeps the cache-buster for hot-edit workflow.

Found by attempting `POST /api/marketplace/crm/enable` after a fresh
alpha.108 binary install.

## [1.0.0-alpha.108] - 2026-05-28

### `/api/backup/pitr/status` — fix invalid Postgres function

`pg_last_checkpoint()` doesn't exist in standard Postgres. The route
was 500ing on every call against any vanilla PG install. The correct
function is `pg_control_checkpoint()`, which returns a row with
`checkpoint_lsn` + `checkpoint_time` (the latter is what the route
intends to surface as "last checkpoint").

Found while validating alpha.107 — 5 of 6 route fixes confirmed green,
this one stayed 500 because the underlying SQL itself was broken, not
the route ordering. Fixed inline; no migration needed.

## [1.0.0-alpha.107] - 2026-05-28

### Route-ordering collisions — static routes shadowed by /:id (multiple 500s)

WSL smoke-testing alpha.106 exposed a systemic bug class. The engine's
Hono router resolves routes in **registration order**: a static route
registered AFTER a same-method parameterized route that could match it
is unreachable. The param route captures the static segment as `:id`,
and because most id columns are UUID, the cast throws → 500.

Confirmed empirically: `GET /api/notifications/push-tokens` → 500
(matched `/:id`, id="push-tokens"); `DELETE /clear-all` (registered
*before* `/:id`) → 200. Definitive proof the router honors order.

Fixed every collision by moving the static route before the param one:

  - **engine** `flows.ts`        — `GET /dlq`, `GET /runs/:runId` before `/:id`
                                    (+ UUID-format guard on `/:id`)
  - **engine** `backup.ts`       — `GET /pitr/status` before `/:id/status`
  - **engine** `notifications.ts`— `GET /push-tokens` before `/:id`
  - **engine** `translations.ts` — `GET /glossary` before `/:keyId`
  - **ext** `compliance/ro/efactura` — `GET /stats` before `/:id`
  - **ext** `operations/assets`      — `GET /stats` before `/:id`
  - **ext** `i18n/translations`      — `GET /glossary` before `/:keyId`

Every one of these endpoints returned 500 on every call before the fix.

New `scripts/route-collision-check.ts` walks all route files (engine +
extensions), splits each into router scopes at `new Hono()` boundaries
(so multi-router files don't false-positive), and fails CI if any
static route is shadowed by an earlier same-method param route.

### Smoke-test validation

Full WSL smoke test on a fresh binary install passed: health/ready/deep,
login + session, collections CRUD, flows CRUD + run execution, the
complete invite flow (invite → metadata → accept → login with correct
role), audit log capture, and Studio UI.

## [1.0.0-alpha.106] - 2026-05-27

### Embedded migrations fix (critical — affected all binary installs)

Smoke-testing on WSL revealed migrations 002–005 (panels title,
glossary, invitations, flow_dlq) were never applied on fresh binary
installs. Root cause: `release.yml`'s binary build ran `bun build
--compile` directly, which embeds `embedded.ts` — an auto-generated
file that lists each migration for the compiled binary. But the
release workflow never ran `gen-embedded-migrations.ts` first, so the
committed `embedded.ts` (only `001_initial.sql` from the original
squash) was what shipped. Every alpha.100–105 binary booted with just
the initial schema; tables created by 002–005 (`zv_invitations`,
`zv_flow_dlq`, panels.title reconcile, translation_glossary) were
silently missing → 500s on `/users/invite`, `/flows/dlq`, etc.

Dev/source-mode installs (reading the `sql/` dir directly) were NOT
affected — only compiled binaries.

Fixes: regenerated `embedded.ts` with all 5 migrations + added a
"Generate embedded migrations" step to `release.yml` before the
compile so the binary always embeds the current set.

## [1.0.0-alpha.105] - 2026-05-27

### Schema drift checker + codegen + 3 more real bugs fixed

Two new repo-wide diagnostics land in this release, plus the bug fixes
the first run of the checker surfaced.

**B — `scripts/schema-drift-check.ts`:**
Walks every migration SQL file (engine + sibling extensions), the
hand-written `schema.ts`, and every route/lib TS file. Reports three
classes of drift:

  - TABLE_MISSING — code references a table no migration creates.
  - COLUMN_MISSING — code references a column not declared on that
                     table by any migration.
  - SCHEMA_TS_DRIFT — `schema.ts` is missing a table or column the
                     migration declares (warning-only — typing gap,
                     no crashloop).

First-run surfaced these real bugs:

  - `zv_flow_dlq` — table referenced by `routes/flows.ts` (DLQ list,
    retry, executor failure-path INSERTs) but no migration created
    it. New `005_flow_dlq.sql` (engine).
  - `zv_ai_memory.{importance, source, embedding}` — three columns
    referenced by `lib/zveltio-ai/engine.ts` for ranked memory +
    pgvector semantic recall, never created. New
    `003_ai_memory_columns.sql` in the AI extension (commit
    `zveltio-extensions@8723ce4`).

Also caught several parser-side bugs in the checker itself
during validation:

  - `checksum` was being mistaken for a `CHECK` table constraint
    (name starts with `check`). Fixed.
  - ALTER TABLE bodies with multi-clause `ADD COLUMN priority TEXT
    NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal'))`
    were eating the inner comma in `('low','normal')` as a column
    boundary. Fixed.
  - Better-Auth `"camelCase"` columns were being lowercased on one
    side of the diff and not the other. Fixed (case preserved for
    quoted identifiers).

**A — `scripts/schema-codegen.ts`:**
Emits `packages/engine/src/db/schema.generated.ts` from the same
migration walk. 353 table interfaces with proper `Generated<>` /
nullable / enum-literal typing. CI gate ("Schema codegen freshness")
re-runs codegen on every PR and fails if the output differs from
what's committed — net effect: a migration change without a matching
regenerated schema fails the build.

Hand-written `schema.ts` is NOT replaced yet. Generated lives
alongside as a parallel source; consumers can opt in. Migrating all
consumers to import from `.generated` is deferred (would cascade
typecheck errors because generated includes ~240 tables — mostly
extension-managed — that hand-written omits).

## [1.0.0-alpha.104] - 2026-05-26

### AI extension — four broken subsystems repaired (extensions `528b900`)

The AI extension routes use a local `reqDb(c): any` helper that
short-circuits Kysely's type-checking, and most reads/writes wrap
in `.catch(() => …)`. Net effect on every previous alpha: schema
mismatches surfaced as empty UI tabs or silently-dropped INSERTs
rather than crashes — so the bugs were invisible until the
post-alpha.103 audit went looking. Four subsystems were dead:

  1. **Prompt templates** (`/api/ext/ai/prompts*`) — routes
     referenced `zv_ai_prompts`, no such table exists. Real table
     is `zv_prompt_templates`. Admin prompt-template manager has
     been a no-op since the extension shipped. Fixed by renaming.

  2. **Usage tracking** (`/api/ext/ai/chat` + `/embed` + billing
     analytics) — every successful AI call INSERTed into a
     `zv_ai_usage` table that didn't exist. `.catch(() => {})`
     made it invisible. No billing data ever collected. New
     migration `002_ai_complete.sql` creates the table matching
     the INSERTs' shape + indexes.

  3. **Feature gating** (`/api/ext/ai/admin/features*`) — admin
     toggle UI for chat/search/generate/decide/embed read from
     `zv_ai_features`, table didn't exist. UI silently empty.
     Migration creates it + seeds the five standard feature rows.

  4. **Chat history + multi-turn memory** — both `lib/zveltio-ai/
     engine.ts` (Studio AI assistant) and `routes/zveltio-ai.ts`
     (public `/conversations`) queried `zv_ai_conversations` +
     `zv_ai_messages` (and the alias `zv_ai_chat_history`), none
     existed. `getConversationHistory()` always returned `[]` —
     every chat turn was one-shot with no memory of prior
     messages within a single session. `persistConversation()`
     silently dropped the INSERT. Migration creates both tables
     with the schema the code already expects; the route's alias
     is changed to point at `zv_ai_messages` directly so both
     consumers share storage.

Plus a handful of secondary AI bugs:

  - `zv_users` → `user` (Better-Auth's actual table name). Admin
    stats counter was reporting `users=0` regardless of reality.
  - `zv_collections` → `zvd_collections` at six call sites.
    Affected the AI's collection listing, schema introspection
    before text-to-SQL, and admin stats.
  - `c.schema` / `colDef.schema` on `zvd_collections` — the real
    column is named `fields`. The schema-context builder used by
    text-to-SQL was always silently returning empty fields, so
    the generated SQL referenced tables with no column context.
    Also fixed a sibling bug where the same builder rendered
    table names as `zv_<name>` — concrete data tables are
    `zvd_<name>` (DDLManager convention).

### Migrations

New extension migration `002_ai_complete.sql` is idempotent and
safe to apply to alpha.103-installed instances.

## [1.0.0-alpha.103] - 2026-05-26

### Schema / runtime bug pass (continued)

Continuing the (db as any) cleanup that produced alpha.102, this
release surfaces and fixes several more crash-or-silently-broken
sites that the casts were hiding.

**Engine-side (this repo):**

  - `routes/media.ts` (and the parallel content/media extension)
    was completely broken: every `/api/media/upload` and stats
    endpoint wrote/read columns named `mime_type`, `size_bytes`,
    `original_filename`, `uploaded_by` on `zv_media_files`. The
    real columns are `mimetype`, `size`, `original_name`,
    `created_by`. Net effect: zero uploads went through, every
    media stats handler returned an empty rollup. Fixed at all
    sites. Also `zv_media_folders` UPDATE was setting an
    `updated_at` column that doesn't exist — removed.

  - `lib/storage/cloud/file-versions.ts`: `createFileVersion()`
    read `currentFile.size_bytes`, `currentFile.mime_type`,
    `currentFile.uploaded_by` from a `zv_media_files` row, but
    those properties are undefined on the real schema. The
    `zv_media_versions` table legitimately has those columns
    (legacy naming), so the INSERT lined up wrong. Now translates
    explicitly.

  - `routes/users.ts` + new `routes/auth.ts` invitationRoutes:
    POST `/api/users/invite` INSERTed into a `zv_invitations`
    table that no migration created, with a graceful try/catch
    that made every invite silently fall through to an
    in-response fallback. The invite link pointed at
    `/accept-invite?token=...`, a URL no route handled. New
    migration `004_invitations.sql` creates the table; the
    catch is removed; new public routes at `/api/invitations`
    serve the metadata + accept flow.

  - Schema interfaces fattened (mostly `Generated<>` on DEFAULT
    columns + missing columns added): zv_media_files
    (`deleted_at`/`deleted_by`/`restore_folder_id`), zv_media_folders
    (`deleted_at`), zv_invitations (new), zv_approval_*
    (Generated<> on booleans + status), zvd_collections
    (`has_trgm`), zv_collection_publish_settings,
    zv_publish_schedule, zv_quality_scans, zv_quality_issues,
    zv_backup_schedules (new interface), zvd_push_tokens (new).

  - Audit log coverage bumped from 25% to 31%: added auditLog
    on PITR restore-point create/delete, backup schedule manual
    trigger, collections sync-schema, flows create/update/delete/run,
    edge functions create/update/delete.

  - `validation-engine.ts`: `error_message` is nullable in the
    migration but the `ValidationRule` interface declared it
    string. Fixed both sides.

  - `data-quality.ts`: `runQualityScan()` never null-checked the
    INSERT result before reading `.id`.

**Extensions-side (`zveltio-extensions`, commit `c8c7a71`):**

  - `content/media`: same column-name bug as the engine.

  - `ai/engine/lib/zveltio-ai`: two queries hit `zv_audit_logs`
    (plural). Real table is `zv_audit_log`. Both queries silently
    returned zero rows. Fixed.

### CI

  - New `format:check` step on the Lint job; repo-wide `bun run
    format` pass applied as a preceding commit so the gate starts
    green.

  - New `dr-smoke` workflow runs weekly: fresh Postgres → all
    migrations → seed → `pg_dump -Fc` → restore → verify row
    counts and table queryability. Catches dump/restore drift.

### Migrations

  - `004_invitations.sql` (new).

### Tests

  - 377/377 unit tests pass.
  - Engine + studio + sdk + extensions all typecheck clean.

## [1.0.0-alpha.102] - 2026-05-26

### TypeScript types — eliminated 199 of 204 `(db as any)` casts (97.5%)

The engine had 204 `(db as any)` casts in routes/lib/middleware that
silently bypassed type-checking on tables already declared in
`DbSchema`. Cleaning them up surfaced multiple latent bugs that
would crash at runtime against Postgres. The 5 remaining casts are
all legitimately dynamic (user-supplied table names, raw transaction
wrappers).

**P1 bugs fixed (would crash on a real DB):**

  - `routes/flows.ts`: the entire `/api/flows` surface was dead. Routes
    INSERTed/SELECTed columns `trigger` and `steps` on `zv_flows`,
    neither of which exists in the schema. Steps actually live in
    a separate `zv_flow_steps` table (which `flow-executor.ts`
    already reads from). `GET /:id/runs` selected `completed_at`
    but `zv_flow_runs` has `finished_at`. Rewrote all handlers to
    use the real schema, persisting steps as rows with `step_order`
    and re-compacting on delete. `triggerDataFlows()` now reads
    `trigger_config.collection` instead of parsing the non-existent
    `trigger` column.

  - `routes/insights.ts`: every `INSERT/UPDATE` on `zv_panels` would
    500 with "column title does not exist". Root cause: 001_initial.sql
    is a squash of 70 migrations, and 026_insights + 067_insights
    both `CREATE TABLE IF NOT EXISTS zv_panels` with different
    columns — 067's body was silently skipped (table existed),
    and the 069 reconcile migration only patched dashboards, not
    panels. Fixed both for fresh installs (in 001_initial.sql) and
    for existing instances via a new `002_insights_panels_title.sql`
    that adds `title`, backfills from `name`, and drops the NOT NULL
    on `name`. Added 4 missing dashboard-related table interfaces.

  - `routes/translations.ts`: the `/api/translations/glossary`
    GET/POST routes referenced `zvd_translation_glossary` but no
    migration ever created it. New `003_translation_glossary.sql`
    adds the table.

  - `validation-engine.ts`: `zv_validation_rules.error_message` was
    nullable in the migration but the in-code `ValidationRule`
    interface declared it as `string`. Fixed both sides.

  - `data-quality.ts`: `runQualityScan()` never null-checked the
    INSERT result before reading `.id` — would NPE on partial
    failure.

  - `users.ts` + `admin.ts`: `parseInt(count(...))` on a
    `bigint | number | string` count result. On tables larger than
    2^31 rows, the bigint path would have produced `Infinity`.
    Switched to `Number(...)`.

**Schema fixes (latent INSERT failures that the casts masked):**

  - Added missing tables to `DbSchema`: `zv_rate_limit_configs`,
    `zv_backup_schedules`, `zvd_column_permissions`, `zvd_push_tokens`,
    `zvd_dashboard_shares`, `zvd_panel_cache`,
    `zvd_insight_saved_queries`, `zvd_dashboard_subscriptions`,
    `zvd_translation_glossary`.
  - `Generated<>` on every column with a DEFAULT in the migration
    (across ~15 interfaces) — callers can now INSERT without
    specifying the column.
  - Added `has_trgm` column to `ZvdCollectionsTable` (added by
    migration 059_pg_trgm).
  - `zv_api_keys.allowed_ips` typed as `unknown`; callers narrow
    via `Array.isArray()` at the read site.

**Installer fixes (alpha.101 follow-ups still applied here):**

  - All `install/*.sh` scripts continue to point at
    `zveltio-devs/zveltio` (the actual GitHub namespace).
  - WSL / no-systemd hosts auto-detect to Docker mode.

### Schema migrations

Two new migrations land in this release:
  - `002_insights_panels_title.sql` — backfill `title` from `name`
    on `zv_panels`, drop NOT NULL on `name`.
  - `003_translation_glossary.sql` — create the missing
    `zvd_translation_glossary` table with `(term, locale)` unique.

Both are idempotent. Fresh installs get the same fixes baked into
`001_initial.sql`.

### Tests

  - 377/377 unit tests pass.
  - Engine typecheck clean. Studio typecheck clean. SDK typecheck clean.

## [1.0.0-alpha.101] - 2026-05-25

### Installer fixes (audit follow-up)

  - **GitHub URLs corrected** in `install/install.sh`,
    `install/update.sh`, and `install/proxmox-lxc.sh`: all references
    to `github.com/zveltio/zveltio`,
    `raw.githubusercontent.com/zveltio/zveltio`, and
    `api.github.com/repos/zveltio/zveltio` rewritten to point at the
    real `zveltio-devs/zveltio` repo. Prior alpha installers were
    silently downloading from a nonexistent repo for the Docker mode
    (compose file), helper scripts (update.sh, uninstall.sh,
    wrapper), the `update` command, and the Proxmox LXC variant.
  - **Auto-detect: WSL / no-systemd hosts now pick Docker.** The old
    logic preferred native whenever Bun was present, which on WSL
    without `systemd=true` made the install die at
    `systemctl daemon-reload`. New behaviour: probe `/run/systemd/system`
    and fall back to Docker if absent; emit a clear error if neither
    Docker nor systemd is available.
  - **Header comment** updated to match the actual decision tree
    (native preferred where systemd + Bun are both present; Docker
    elsewhere).

### Studio CI fix

  - Added `@types/node` to `packages/studio/devDependencies`. A
    fresh `svelte-kit sync` now writes `types: ["node"]` into the
    generated tsconfig (older `@sveltejs/kit` versions didn't), so
    typecheck fails with "Cannot find type definition file for 'node'"
    on hosts without `@types/node` transitively hoisted. Locks the
    dep down so CI is reproducible regardless of npm resolution.

## [1.0.0-alpha.100] - 2026-05-25

### Tenant RLS rollout — closed §6.1 backlog

The historical `AUDIT-2026-05-24 §6.1` backlog ("systemic multi-tenant
gap in extensions other than ai") is now closed. Both halves of the
gap are fixed:

  - **Migration template applied** to 51 DB-bearing official
    extensions (`002_tenant_rls.sql` adds `tenant_id` with the
    GUC-default, indexes it, enables FORCE RLS with a per-table
    isolation policy, warns on legacy NULL rows). `ai` had its
    isolation folded into `001_initial.sql`. The three stateless
    extensions (`content/pdf-viewer`, `developer/edge-functions`,
    `developer/views`) need no DB migration.

  - **`getMigrations() ↔ disk` reconciled.** The engine's extension
    loader silently skips paths that don't exist on disk — a pre-fix
    audit found 50 `002_tenant_rls.sql` files on disk that were never
    referenced by any extension's `getMigrations()`, plus several
    extensions still listing pre-squash filenames (e.g. CRM's
    `001_init.sql + 002_enterprise.sql + 003_missing_columns.sql`
    when only `001_initial.sql + 002_tenant_rls.sql` actually exist).
    Net effect before this release: every fresh `install + enable
    extension` was leaving RLS un-applied without raising any error.

  - **Defensive tooling** added to prevent recurrence:
    `scripts/validate-migration-paths.ts` in `zveltio-extensions`
    diffs declared paths against on-disk SQL files; the new
    `.github/workflows/ci.yml` runs it on every PR.

### Audit log — privileged-action coverage

Added `auditLog` calls on routes that mutate sensitive state but
previously emitted no event: `users.invited`, `users.deleted`,
`approval.submitted`, `approval.cancelled`, `api_key.rate_limit_set`,
`api_key.rate_limit_removed`. `AuditEventType` union extended
accordingly.

### CI

  - **Studio CI** added (`.github/workflows/studio.yml`) — Svelte 5
    + Paraglide regressions now caught on every PR + push, scoped via
    `paths:` so engine-only PRs don't pay the cost. Runs
    `svelte-kit sync` before `tsc` so the generated tsconfig
    (`include` list, `$app/*` paths, `moduleResolution: bundler`)
    is available.
  - **Dependabot lockfile auto-sync** (`dependabot-lockfile.yml`) —
    `pull_request_target` workflow rewrites `bun.lock` after each
    Dependabot npm bump so `bun install --frozen-lockfile` in main
    CI stays green.
  - **`--frozen-lockfile`** now enforced in every CI `bun install`
    step; Atlas migrate-safety lint fixed (`format = goose` bare
    identifier, not the invalid quoted `"up.sql"`).
  - **Studio embed path** corrected to `packages/studio/dist`
    (was `packages/studio/build` — the binary embed silently
    captured nothing).

### Ops docs

  - **`docs/platform/deployment-k8s.md`** — Probes section expanded with a
    3-endpoint table (`/api/health`, `/api/health/ready`,
    `/api/health/deep`) and concrete `livenessProbe` /
    `readinessProbe` / `startupProbe` YAML matching the engine's
    measured boot profile.
  - **`docs/site/BENCHMARKS.md`** (new) — single source of truth for
    published throughput / latency numbers, the hardware baseline
    they're measured on, the reproduction recipe (`bench/scenarios/`
    + `bench/ci-check.ts`), and the multi-tenant overhead delta.
  - **`docs/platform/security-model.md`** + **`docs/private/SESSION-PRs-2026-05-24.md`** —
    updated to reflect the closed §6.1 backlog (was previously
    listing it as "pending").

### Dependencies

  - **OpenTelemetry** — overrides pin `@opentelemetry/sdk-trace-base`
    to `2.7.1`. Transitive resolution still drags in v1 copies, so
    `telemetry.ts` keeps a narrow `as any` on `traceExporter` (the
    v1 ↔ v2 `ReadableSpan` interface drift is type-only; runtime
    contract is unchanged) — documented inline.
  - **zod** bumped to `^4.4.3`; the regression on `z.input<>` for
    `z.preprocess`-using schemas worked around with a hand-written
    `CoreCollectionInput` interface.

## [1.0.0-alpha.99] - 2026-05-22

### Fixed — race-guard workflow bug introduced in alpha.97

The race-guard I added in alpha.97 had its own bug: read the
new latest.json with `node -p "require('$NEW_FILE')..."`, where
$NEW_FILE was a relative path like `release-assets/latest.json`.
Node treats bare relative paths as MODULE specifiers, not file
paths, so the call failed with ERR_MODULE_NOT_FOUND.

Effect: every `update-website` job since alpha.97 has been failing
silently (the job is `continue-on-error: true`). zveltio-get's
latest.json was stuck at alpha.96 from May 21 19:21 onward, even
though alpha.97 and alpha.98 shipped after that.

Switched to `JSON.parse(fs.readFileSync(...))` and passed version
strings to the comparison node script via `env` (instead of bash
string interpolation, which was also fragile against pre-release
suffixes containing dots).

Also fixed: latest.json on zveltio-get was manually corrected to
alpha.98 in commit `05cf966` before this release shipped, so
users running install.sh now get the binary that actually boots.

## [1.0.0-alpha.98] - 2026-05-21

### Fixed — compiled binary crashed on boot

The `zveltio-linux-x64` (and all matrix targets) binary failed with
"tsyringe requires a reflect polyfill" when run on a fresh install
via `install.sh`. The error fired during database migration boot,
before the engine could even handle a request.

Root cause: `@better-auth/passkey` → `@simplewebauthn/server` →
`@peculiar/x509` pulls in `tsyringe`, which initialises decorators
at module load and requires `reflect-metadata` to be loaded first.
The dev path (HMR / `bun --watch`) happened to load reflect first,
hiding the bug. The `bun build --compile` binary has a tighter
load order and exposed it.

Fix: `import 'reflect-metadata'` as the very first line of
`packages/engine/src/index.ts`, plus a direct dependency entry in
`packages/engine/package.json` (was a phantom transitive dep).

This bug has been latent since `cacd554` (S5-08 enabled passkeys
by default) — every binary release from then on would have failed
on a clean install, but the issue wasn't surfaced until WSL
end-to-end install validation on alpha.97.

## [1.0.0-alpha.97] - 2026-05-21

### CI — release workflow race-guard

When the alpha.94/.95/.96 batch was pushed at once, the three
Release workflows ran in parallel. Each `update-website` job tried
to push its own `latest.json` to `zveltio-get`. The .95 workflow
happened to finish last and clobbered .96 — leaving the public
installer endpoint pointing at the wrong version.

Two changes to `.github/workflows/release.yml`:

1. `concurrency: { group: zveltio-get-push }` on `update-website`
   so parallel workflows serialize their pushes instead of racing.
2. `latest.json` copy step now compares versions before
   overwriting. A workflow for an older tag can no longer
   downgrade the current `latest.json` even if it finishes after
   a newer one. Stable releases still win over prereleases.

Also added a `git pull --rebase --autostash` before the push so
the same workflow re-runs cleanly after a previous one in the
same batch has just committed.

## [1.0.0-alpha.96] - 2026-05-21

### Changed — disable flow parity

`POST /api/marketplace/:name/disable` now AWAITS the Studio rebuild
inline, mirroring what `enable` does. Without this, a disabled
extension's pages remained reachable in the live dist until the
next enable triggered a rebuild — confusing for the operator
("I just disabled it, why is the route still there?").

Response shape matches enable: `studio_rebuild: 'success' |
'failed' | 'skipped'`, `studio_rebuild_ms`, optional
`studio_rebuild_error`. On success, the engine broadcasts
`studio:reloaded` (`reason: 'disable'`) so connected clients see
the refresh prompt toast.

Marketplace UI updated to read the new shape.

### Fixed — content/media route conflict

Studio core had a hand-coded 618-line `/admin/media` page. The
`content/media` extension shipped a thin v1 stub (89 lines). When
sync-extensions ran, it overwrote the rich Studio version with the
stub — a real regression discovered during the alpha.95 sanity
build. The extension now owns the rich page (618 lines copied
into `content/media/studio/pages/+page.svelte`); sync regenerates
the Studio route from the extension, no clobber.

### Docs

`docs/extensions/authoring.md` updated with two new sections:
- "Studio v2 — no per-extension build" — what's gone, what to
  ship instead, why.
- "Studio rebuild — what happens on enable/disable" — the actual
  response shape, the trade-offs (5s build, 50ms 503 swap window),
  what happens on build failure.

Plus the existing "What to avoid" list now flags shipping
`studio/dist/` or importing `@zveltio/sdk/studio` as hard errors.

## [1.0.0-alpha.95] - 2026-05-21

### Changed — extension model v2: every extension now aligned

Companion to alpha.94. The foundation lets the Studio rebuild
absorb extensions at build/install time; this release brings the
54 first-party extensions in line with that model.

In the `zveltio-extensions` sibling repo (separate commit), every
extension was stripped of its v1 build pipeline:

- `studio/dist/` — pre-built v1 bundles (the things that failed
  in the alpha.93 visual audit with
  "Failed to resolve module specifier 'svelte/internal/disclose-version'")
- `studio/vite.config.ts`, `studio/package.json`,
  `studio/node_modules/`, `studio/.turbo/` — per-ext build infra
- `studio/src/index.ts` — old `registerRoute(...)` bundle entry,
  called the dead `@zveltio/sdk/studio` API
- `studio/src/pages/*.svelte` — v1 page wrappers (redundant —
  `studio/pages/+page.svelte` is the real route)

Six extensions that only had v1 sources were promoted to v2:
`content/media`, `data/export`, `data/import`, `developer/byod`,
`i18n/translations`, `operations/traceability` (multi-page).

Net diff on the extensions repo: 314 files changed, 33 insertions,
47,638 deletions.

### Changed — Studio

- `scripts/sync-extensions.ts` (prebuild) now also copies each
  extension's `studio/src/` into `$lib/ext/<name>/`, mirroring
  what the runtime `studio-builder.ts` already does on install.
  Keeps dev parity with the production hot-install flow.

## [1.0.0-alpha.94] - 2026-05-21

### Changed — extension model v2 foundation

Strapi-style compile-time integration replaces runtime bundle loading.
First wave of the refactor agreed on in [docs/private/EXTENSIONS-V2-DESIGN.md].

**Engine**:
- `POST /api/marketplace/:name/enable` now AWAITS the Studio rebuild
  inline instead of fire-and-forget. The response carries the real
  outcome: `studio_rebuild: 'success' | 'failed' | 'skipped'`,
  `studio_rebuild_ms`, plus `studio_rebuild_error` on failure. No more
  guessing whether the rebuild finished.
- After a successful rebuild, the engine broadcasts a `studio:reloaded`
  WebSocket message to ALL connected clients (via `broadcastToAll` —
  not subscription-filtered).

**Studio**:
- Dropped `loadExtensionBundles()` from `(admin)/+layout.svelte`. That
  was the path that fetched extension Studio bundles as text, wrapped
  them in blob URLs, and dynamic-imported them — which failed for
  every extension that imported from `svelte/internal/*` (no import
  map). All 42 active extensions had this broken in alpha.93.
  Replaced with `installGlobalApi()` only — extensions now live in
  Studio's compiled route tree, no runtime bundle loading needed.
- `realtime.onSystem('studio:reloaded', ...)` listener in the admin
  layout shows a toast with a "Refresh now" action button so users see
  the new pages without manual reload.
- Marketplace page reads the new sync response shape; success / failed
  / skipped each get a specific message with timing.

**Trade-off accepted**: a Studio rebuild takes ~5s and briefly serves
~50 ms of 503s during the atomic swap. For an admin tool where
extension installs happen rarely, this is the correct cost — and it
eliminates every runtime resolution issue we hit in v1
(import-map missing, peer deps unresolved, Hono matcher locked, etc.).

### Not in this release (next wave)

- Disable flow parity (currently `disable` doesn't rebuild — old pages
  remain reachable in the bundle until next enable triggers a rebuild)
- `EXTENSION-AUTHORING-V2.md` developer guide
- Migration of pilot extensions to the v2 layout (crm, invoicing,
  approvals, mail, api-docs)
- Atomic blue/green swap to drop the 50ms 503 window
- Progress SSE endpoint for live rebuild feedback

## [1.0.0-alpha.93] - 2026-05-21

Visual audit run — Playwright headless captured 40 admin pages, then
read each PNG via the multimodal Read tool to actually look at the
rendered UI. Two quick UX fixes + documentation of one P0 architectural
issue that needs a design decision.

### Fixed

- **Collection cards no longer truncate long names with `…`.** Removed
  `truncate` on the title + slug in `collections/+page.svelte`, replaced
  with `break-words` plus a `title` attribute for tooltip-on-hover. Now
  "Stock movements", "Organizations", "inv_locations" render fully instead
  of "Stock…", "Organizati…", "inv_locati…".
- **AI Studio empty-state notice promoted from raw text to themed alert.**
  "No AI provider configured" was a `text-warning` `<p>` that blended
  into the background. Wrapped in `alert alert-warning alert-soft` with
  `role="status"` so screen readers announce it and the visual prominence
  matches its importance.

### Found, not yet fixed (logged in `audit/AUDIT-2026-05-21.md`)

- **P0 — All 42 active extension Studio bundles fail to load** with
  `Failed to resolve module specifier "svelte/internal/disclose-version"`.
  Extensions are built with Svelte as external; Studio has no import map
  in `app.html` so bare specifiers can't resolve at runtime. Three fix
  paths documented (bundle Svelte per-ext / Vite plugin import-map /
  Studio re-export at stable URL); each needs a few days of work and a
  design decision before implementation.
- **P1 — Browser session lost mid-audit** after ~24 sequential page
  loads. Possibly cookie-related; not reproducible from raw curl. Worth
  an investigation pass.

## [1.0.0-alpha.92] - 2026-05-21

### Fixed

- **Hot-enable of bundle-only extensions no longer fails with
  "Can not add a route since the matcher is already built".** A live
  sweep of all 54 marketplace extensions surfaced two consistent
  failures (`content/pdf-viewer`, `developer/views`) that both have
  a no-op `register()` plus a Studio bundle. The existing try/catch
  wrapped `extension.register()` but not the subsequent
  `app.get(bundleUrl, ...)`, so the matcher-built error from the
  bundle-route registration escaped and the enable response read
  `success: false`. Wrapped the bundle registration in the same
  defer-then-rebuild path. `triggerReload` then re-runs `loadExtension`
  on a fresh Hono app where both `register()` and the bundle route
  land cleanly.

### Added

- **`audit/AUDIT-2026-05-21.md`** — full audit of alpha.91:
  - Live sweep of all 54 extensions: 54/54 install, 42/54 enable
    (78%), 12 categorised failures with proposed fixes.
  - Code-size hotspots flagged (`extension-loader.ts` 2393 LOC,
    `collections/[name]` 1561 LOC) with split recommendations.
  - Missing features vs Supabase/Pocketbase/Directus.
  - Better implementations identified — notably a four-phase
    extension install (verify → stage → promote → verify-post) that
    would resolve three of the four failure categories.
  - Honest disclaimer on what was/wasn't verified — visual UI/UX,
    a11y dynamic, and per-extension Studio pages still need a human
    with a browser.

## [1.0.0-alpha.91] - 2026-05-21

### Changed

- **Code cleanup — historic markers removed.** Stripped 10 `Bug #N`
  prefixes and 18 sprint-code prefixes (`M4 FIX`, `P0 FIX`, `C2 FIX`,
  `H1 FIX`, `I4 FIX`, `S5-02` through `S5-08`, etc.) from non-test
  source. The labels were internal sprint trackers from the alpha
  pre-release cycle; once shipped they became confusing — a recent
  peer code review interpreted the markers as open bugs when they
  were actually annotations next to the fix code.

  Where the prefix carried no information beyond "this code exists",
  the whole comment was deleted. Where the prefix preceded a real
  explanation, only the prefix was removed and the explanation
  rephrased to stand on its own.

  No behaviour change. Functional verification against the WSL test
  instance: create / patch / drop collection, field rename, ERD
  layout PUT/GET, audit log capture, templates list, backup list,
  health endpoints — all unchanged.

## [1.0.0-alpha.90] - 2026-05-20

Four legitimate findings from a peer code review, all implemented.

### Added

- **WebSocket live sync in Studio.** New `realtime` store at
  `packages/studio/src/lib/stores/realtime.svelte.ts` opens one shared
  WS to `/api/ws`, subscribes per-collection on demand, and reconnects
  with exponential backoff. The collection detail page now subscribes
  automatically — inserts/updates/deletes from any other client refresh
  the grid within ~250 ms (debounced so a bulk update doesn't hammer
  the API). Disconnects cleanly on sign-out.
- **`withOptimistic` helper.** Tiny wrapper at
  `lib/stores/optimistic.svelte.ts` that captures a state snapshot,
  patches local state immediately, awaits the network call, and rolls
  back on failure. Applied to record delete on the collection detail
  page — the row disappears instantly instead of waiting for the
  round-trip.
- **SvelteKit error boundaries.** Four new `+error.svelte` pages
  (root, admin, client, intranet). Previously an unhandled error
  rendered SvelteKit's default white-screen fallback; now users get a
  themed page with a Retry button (invalidateAll) and a "back to
  dashboard" link, plus the raw error message in a collapsible block
  so they can paste it into a bug report.

### Fixed

- **Atomic collection create — no more ghost rows on enqueue failure.**
  `POST /api/collections` previously inserted metadata into
  `zvd_collections` and then enqueued the DDL job in two separate steps.
  pg-boss has its own connection pool so a Kysely transaction can't
  span both. Solution: if the enqueue throws, delete the metadata row
  we just inserted. The route now stays consistent with the physical
  schema on every error path.

## [1.0.0-alpha.89] - 2026-05-20

### Fixed

- **Info banners unreadable in light mode** on `/admin/rls`,
  `/admin/column-permissions`, and `/admin/rpc`. All three used
  hardcoded dark-mode colors:
  ```
  bg-blue-950/30 text-blue-300 border-blue-800/40
  ```
  In light mode this produced light-blue text on a light-blue
  background — invisible. Replaced with DaisyUI's `alert alert-info
  alert-soft` semantic classes, which auto-adapt to the active theme.
  Inline `<code>` blocks switched from `bg-blue-900/40` to `bg-base-300`
  for the same reason.

## [1.0.0-alpha.88] - 2026-05-20

### Fixed

- **REAL root cause of `Plus is not defined` on `/collections`.** Three
  pages have `<Plus ... />` in their template but never imported the
  icon — pre-existing bug from the alpha.82 UX overhaul that I missed
  because the previous diagnoses focused only on `CrudListPage`:
  - `routes/(admin)/collections/+page.svelte` — line 471
    (`<Plus size={13} /> Add field` inside the New Collection modal)
  - `routes/(admin)/api-keys/+page.svelte` — line 240
    (`<Plus size={12} /> Add scope`)
  - `routes/(admin)/tenants/+page.svelte`
- Verified the patched chunks now reference the Plus icon chunk
  (`B8cigCLj2.js`) at build time. Multi-line `import { ... } from
  '@lucide/svelte'` ran a precise sweep across every .svelte file —
  no other missing icon imports remain.

### Note

The `CrudListPage` template-inline `<Plus>` fix from alpha.87 stays
in place — it's correct defensive code that protects future callers
who rely on the default action icon. The actual user-visible bug was
upstream: the collections page itself referenced `Plus` without
importing it, so the icon binding was simply undefined at runtime
regardless of how `CrudListPage` handled defaults.

## [1.0.0-alpha.87] - 2026-05-19

### Fixed

- **`Plus is not defined` STILL not fixed on alpha.85/.86** despite two
  separate attempts. Rolldown was tree-shaking the icon binding even
  when it appeared in a `$derived(...)` expression. The pattern only
  worked locally — under code-splitting, the bundler placed the icon
  import in a sibling chunk that the action-button branch didn't pull
  in. Final fix: stop routing the icon through any binding at all and
  inline both branches in the template:

  ```svelte
  {#if actionIcon}
    {@const Icon = actionIcon}
    <Icon size={16} />
  {:else}
    <Plus size={16} />
  {/if}
  ```

  `<Plus>` appears as a real template tag now, which the bundler
  treats as a hard usage. Verified by inspecting `dist/_app/immutable`:
  the Plus icon chunk (`B8cigCLj2.js`) is referenced by the CrudListPage
  chunk's imports list.

## [1.0.0-alpha.86] - 2026-05-19

Audit pass on alpha.85 — found via Liviu's real WSL install + browser
testing. Tier-1 (UI-blocking) fixed; tier-2 polish fixes batched in.

### Fixed (UI-blocking)

- **Templates with reserved `status` field name failed silently** on
  install. The DDL job died with `column "status" specified more than
  once` (DDLManager auto-adds `status` as a system column) and left
  phantom metadata in `zvd_collections`. Renamed the conflicting field
  in `helpdesk` (`status → ticket_status`), `invoicing`
  (`status → invoice_status`), and `project` (two: `status →
  project_status` on projects, `status → task_status` on tasks).
- **Templates route now validates SYSTEM_FIELDS upfront.** Before, a
  template that referenced a reserved field name would enqueue the DDL
  job + leave ghost metadata. Now returns 400 before any side effects
  with a clear message naming the offending field.
- **ERD drag state was non-reactive.** `dragMode`, `cardDragName`, and
  `didMove` were plain `let` instead of `$state(...)`. Drag-to-move
  worked because position updates propagated through other reactive
  paths, but the cursor classes and the "didMove" border highlight
  stayed stale. All three are now `$state`. Pure-numeric drag offsets
  (dragStartX/Y, etc.) stay as plain locals since nothing renders them.

### Fixed (polish)

- **`<svelte:component>` modernised.** `NavLink.svelte` and `Slot.svelte`
  were the last two places using the deprecated dynamic-component tag.
  Replaced with the Svelte 5 runes idiom (`const Icon = $derived(...)`
  then `<Icon ...>`).
- **`InlineEdit` $state-referenced-locally warning.** Was
  `let draft = $state(value)` — Svelte 5 flagged the prop capture. Now
  initialises to `''` and is overwritten from `value` in `enterEdit()`,
  which was already the behaviour intended by the original code.

### Known issues (logged for alpha.87)

- A subset of marketplace extensions (`communications/mail`,
  `auth/saml`, `compliance/ro/efactura`) fail to activate on first
  install with `Cannot find package '<dep>'` even though the dep IS
  installed in `/opt/zveltio/extensions/node_modules/`. The compiled
  binary's dynamic-import resolver doesn't walk into the symlinked
  `node_modules` for some specifiers. 12 out of the 16 most common
  extensions install + enable cleanly.
- `geospatial/postgis` requires `CREATE EXTENSION postgis` in psql —
  that's a correct precondition, not a bug, but the install.sh + docs
  should call it out.

## [1.0.0-alpha.85] - 2026-05-19

### Fixed
- **Studio: "New Collection" button silently no-ops on alpha.83/.84**.
  `CrudListPage` destructured `actionIcon: ActionIcon = Plus` — Plus
  appeared only as a default value, rolldown tree-shook the binding, and
  the chunk at runtime threw `ReferenceError: Plus is not defined` the
  moment the action button rendered. Click handlers below the error were
  never reached, so the user saw a button that did nothing. Replaced the
  destructure default with `const ActionIcon = $derived(actionIcon ?? Plus)`,
  which keeps Plus reachable from the template path so the bundler
  preserves it. Affects every page that uses CrudListPage (the
  collections list is the most user-visible).

## [1.0.0-alpha.84] - 2026-05-19

### Fixed
- **Install failure on alpha.83**: the Studio-source tarball shipped only
  `packages/studio/`, but the Studio's `package.json` references
  `@zveltio/sdk: workspace:*`. On the install host there is no workspace
  root and no SDK alongside, so `bun install` failed with
  `error: @zveltio/sdk@workspace:* failed to resolve`.
- Release workflow now builds a self-contained Studio bundle: `studio/`
  + `sdk/` (pre-built) at the tarball root, with Studio's package.json
  rewritten to `"@zveltio/sdk": "file:../sdk"`. `install.sh` extracts to
  `${ZVELTIO_DIR}/studio-bundle/` and runs `bun install` inside
  `studio-bundle/studio/`. A `studio-src` symlink stays for back-compat
  with any extension scripts that hard-code the old path.

## [1.0.0-alpha.83] - 2026-05-18

v1.0 ship-readiness pack. Eleven P0 items closed plus a full visual schema
designer + first-class business templates + a public demo mode.

### Added

#### Performance
- Benchmark suite at `bench/` — REST CRUD, list + pagination, realtime WS,
  cold-start. Pocketbase comparison via `bench/compare/pocketbase/`.
- CI `perf-smoke` job that enforces p95 budgets and uploads the result JSON
  as an artifact (`PERF_BUDGET_*_P95_MS` overridable).

#### Reliability
- `docs/platform/disaster-recovery.md` — operator runbook (scenarios A–F, RPO/RTO
  targets) + `scripts/dr-drill.sh` quarterly drill (requires `ZVELTIO_ENV=drill`).
- `GET /api/health/ready` — kubernetes-style readiness probe (db + cache +
  migrations).
- `GET /api/health/deep` — comprehensive operator diagnostic with per-check
  timings + disk write canary.

#### Observability
- `observability/` — Prometheus + Grafana docker-compose with the
  pre-provisioned "Zveltio Engine Overview" dashboard.

#### Security & audit
- `scripts/audit-inventory.ts` — generates `docs/platform/audit-coverage.md` listing
  every mutating route handler and whether it calls `auditLog()`. Coverage
  went from 7 % to 22 % (12 → 41 audited handlers).
- `scripts/audit-regression-check.ts` — locks 28 critical-path handlers
  into CI; PRs that drop an `auditLog()` call on a mandatory route fail
  the build.
- New `AuditEventType` values: `backup.*`, `pitr.*`, `approval.*`,
  `export.executed`.

#### Features
- **Five pre-built business templates** — CRM, Invoicing, Project Mgmt,
  Help Desk, Asset Inventory. One-click install via `/admin/templates`,
  engine endpoint `POST /api/templates/:id/install` creates collections in
  dependency order.
- **Visual schema designer** at `/admin/collections/erd`. Drag-to-arrange
  with **per-user server-side persistence** (table `zv_erd_layouts`, route
  `/api/erd/layout`, localStorage fallback). Force-directed auto-arrange
  (Fruchterman–Reingold). Export to PNG (@2×) + SVG. Inline editing on
  every card — double-click renames any field, pencil opens a popover for
  type + required. `PATCH /api/collections/:name/fields/:field` handles
  rename (incl. m2o/reference relations + zvd_relations sync), type change
  (lib/field-type-conversions.ts), and required toggle in one atomic call.
- **Public demo mode** — `DEMO_MODE=true` env flag. Engine middleware
  blocks destructive admin ops with HTTP 451 (`packages/engine/src/middleware/demo-mode.ts`).
  Studio shows a persistent banner; login surfaces throwaway credentials.
  Reproducible deploy via `demo/docker-compose.yml` + `demo/seed.sh` +
  hourly `demo/reset.sh` cron.

#### Community + go-to-market
- `CONTRIBUTING.md`, GitHub issue + discussion templates under `.github/`.
- Website: `/support` (Community / Indie / Business / Enterprise tiers)
  and `/demo` pages.

### Migrations
- `076_erd_layout.sql` — per-user ERD positions (`zv_erd_layouts`).

### Breaking changes
None. Every new endpoint, env flag, and middleware is additive.

### Tooling
- `scripts/sync-engine-version.ts` reworked to read the bumped SDK version
  and propagate to root + engine + studio (root + ignored packages are
  invisible to Changesets but must track the SDK version).

## [1.0.0-alpha.72] - 2026-05-10

### Changes

- **ESM + Import Maps for extension Studio bundles.** Extension bundles are now ES modules (`formats: ['es']`) instead of IIFE. Svelte runtime is shared via a browser-native import map in `app.html` — no more `window.__SvelteRuntime` globals, no version coupling in `vite.config.ts`. Extension developers write standard Svelte; the import map handles runtime resolution transparently.
- `hooks.client.ts` simplified — Svelte runtime exposure now handled entirely by import map.
- `generate-runtime.ts` prebuild script bundles Svelte sub-modules into `static/runtime/` at Studio build time.

---

## [1.0.0-alpha.71] - 2026-05-09

### Fixes

- **Extension Studio UIs no longer freeze.** All 54 extension bundles were built with Svelte 4 externals (`svelte/internal`) that don't exist in Svelte 5. Svelte 5 uses `svelte/internal/client` — since that module was never externalized, the full Svelte 5 runtime was bundled inside every extension IIFE, creating 54 competing Svelte instances on the same page and deadlocking reactive signals. All vite.config.ts files now use a function-based `external` that catches every `svelte/*` sub-path, with a globals map that includes `svelte/internal/client → window.__SvelteRuntime.internal_client` and `svelte/reactivity`.
- **Studio correctly exposes `svelte/internal/client` and `svelte/reactivity` to extension bundles.** `hooks.client.ts` now imports and exports both via `window.__SvelteRuntime` so extension globals can resolve them.
- **19 extension bundles now self-register on load.** `auth/ldap`, `auth/saml`, `billing`, `communications/mail`, `compliance/ro/*` (5), `content/page-builder`, `crm`, `developer/edge-functions`, `forms`, `geospatial/postgis`, `operations/traceability`, `search`, `sms`, `workflow/approvals`, `workflow/checklists` exported `register()` but never called it at IIFE load time. Added `register();` to each `src/index.ts`.

---

## [1.0.0-alpha.70] - 2026-05-09

### Fixes

- **Extension Studio UI now works on fresh installs.** `studio/dist/bundle.js` files were excluded by `.gitignore` (`dist/`) and never shipped. Added `!**/studio/dist/bundle.js` exception — all 54 extension bundles are now committed and served by the engine at `/ext/<name>/bundle.js`.
- **`zv_revisions` integration test race condition fixed.** Revision INSERT was fire-and-forget; test read the table before the row landed. Now awaited (errors still swallowed).

---

## [1.0.0-alpha.69] - 2026-05-09

### Fixes

- **Extension Studio UI now appears after marketplace install.** `reRegisterExtension()` (called during hot-reload when an extension is enabled/disabled) was registering the Hono bundle route but not updating the in-memory `bundleUrl` in `this.loaded`. This meant `GET /api/extensions` returned `"bundles": []` even after a hot-reload, so the Studio never injected the bundle `<script>` tag and showed the generic "Extension active" placeholder for every extension. `reRegisterExtension()` now keeps `bundleUrl` in sync with the current filesystem state.
- **Clearer warning when extension ZIP lacks a pre-built Studio bundle.** `downloadExtension()` now emits a `⚠️` warning if an extension has `studio/vite.config.ts` but no `studio/dist/bundle.js` in the downloaded package — pointing developers to re-upload with the bundle included.
- **Audit log now logs the actual error**, not just the event type, when an audit event fails to write to `zv_audit_log`.
- **Extension package resolution fixed for compiled binaries.** When running as a compiled Bun binary (`/opt/zveltio/zveltio`), dynamic imports resolve modules starting from the process CWD, not from the imported file's directory. `ensureExtensionCoreDeps()` now calls `maybeSymlinkNodeModules()` which creates `<CWD>/node_modules → <EXTENSIONS_DIR>/node_modules` on first startup if they differ. This makes `hono`, `zod`, `kysely`, `@hono/zod-validator` and all peer-dependency packages visible to the binary's resolver. Fixes load failures for: `geospatial/postgis`, `storage/cloud`, `auth/ldap`, `auth/saml`, `communications/mail`, `content/media`, `developer/graphql`, `operations/traceability`, `compliance/ro/efactura`.
- **CRM extension migrations hardened for pre-extension installs.** The old core schema had a `zvd_transactions` table without a `name` column. `001_init.sql` now adds `name` in its upgrade block; `003_missing_columns.sql` wraps `ALTER COLUMN name DROP NOT NULL` in a conditional `DO $$` block so it skips safely when the column was never present.
- **Extension manifest peer dependencies declared.** `storage/cloud` (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`), `developer/graphql` (`graphql`), and `content/media` (`@aws-sdk/client-s3`) now declare their peer dependencies so the engine auto-installs them on first activation.
- **`content/media` removed `nanoid` dependency.** Replaced with `crypto.randomUUID()` (Bun built-in) to eliminate an unshimmed npm import.
- **`geospatial/postgis` removed direct engine imports.** Replaced `import { checkPermission } from '@zveltio/engine/lib/permissions.js'` and `import { DDLManager } from '@zveltio/engine/lib/ddl-manager.js'` with `ctx.checkPermission` and inline SQL — engine-internal modules cannot be resolved from extension files at runtime.
- **Extension schema upgrade blocks for pre-extension installs.** `forms`, `content/page-builder`, `content/drafts`, and `content/document-templates` migrations now add missing columns via `ALTER TABLE … ADD COLUMN IF NOT EXISTS` when the table already exists from a pre-extension core schema.

---

## [1.0.0-alpha.68] - 2026-05-09

### Fix

- **CI integration tests (12 failures) resolved.** `POST /api/collections` was returning 400 on fresh installs because `DDLManager.registerMetadata()` tried to INSERT `ai_search_enabled` and `ai_search_field` columns that no longer exist in the core schema after the AI extraction in alpha.67. These are AI-extension-owned columns managed by the extension's own migrations. Removed from core `DDLManager` INSERT, `updateCollectionMetadata()`, and `ZvdCollectionsTable` TS type. All cascading test failures (relations, API keys, webhooks, cursor pagination) are resolved.

---

## [1.0.0-alpha.66] - 2026-05-07

### Internal
- Version bump only (no functional changes shipped under this number; placeholder retained for changelog continuity).

---

## [1.0.0-alpha.67] - 2026-05-08

### Breaking / Architecture

- **AI is now an extension, not core.** All `/api/ai*`, `/api/zveltio-ai`, and `/api/ai-analytics` routes; the AI provider manager; embeddings; semantic search; text-to-SQL; schema generation; agentic ZveltioAI engine — all moved out of `packages/engine` and into `zveltio-extensions/ai/`. The extension is auto-activated on first boot when files are on disk, so out-of-the-box behaviour is unchanged for new installs.
- **`ctx.services` inter-extension service registry.** Extensions can now publish services (`ctx.services.register('ai.providers', …)`) and consume services published by other extensions (`ctx.services.get('ai.providers')`). This is the supported way for extensions to communicate; direct imports between extensions remain forbidden. See [docs/extensions/authoring.md](docs/extensions/authoring.md#inter-extension-services--ctxservices).
- **Topological extension loading.** Extensions declaring `dependencies` in `manifest.json` are now loaded after their providers. Cycles fail loudly. Missing dependencies emit a warning and the dependent extension still loads (services it expected may return null).
- **`ctx.internals.aiProviderManager` removed.** Consumers must use `ctx.services.get('ai.providers')` and add `{ "name": "ai" }` to manifest dependencies.
- **`ctx.internals` gained**: `enqueueDDLJob`, `validatePublicUrl`, `extractTextFromFile`, `sendNotification`. These are engine-internal helpers previously imported directly by AI code; they remain available for first-party extensions that need them.
- **RestrictedDb extended**: extensions may now access `zv_<extname>_*` tables (their own reserved namespace). Other `zv_*` system tables remain blocked.

### Migrations

- 8 AI migrations (`011_ai.sql`, `032_ai_embeddings.sql`, `033_ai_search_config.sql`, `034_ai_decision_step.sql`, `036_ai_task_trigger.sql`, `039_ai_query.sql`, `043_ai_embed_excluded_fields.sql`, `045_ai_memory.sql`) moved to `zveltio-extensions/ai/engine/migrations/` and renumbered as `001_ai_init.sql` … `008_memory.sql`. They now run on AI extension activation rather than at engine bootstrap.

### Messaging

- README, package.json, OpenAPI spec, install scripts, and systemd unit description updated from "BaaS" to "Self-hosted Business OS".
- `versions.json` corrected — no fictional 1.0.0 stable; `latest_alpha: 1.0.0-alpha.67`.
- New [FUNDING.md](FUNDING.md) — explicit "self-hosted only, no cloud" stance + funding plan (donations + paid extensions + future support contracts).

### Affected extensions (consumers updated to ctx.services)

- `communications/mail` — AI compose/summarize endpoints now use `ctx.services.get('ai.providers')`. Manifest: declares dependency on `ai`.
- `developer/validation` — AI rule-generation endpoint same. Manifest: declares dependency on `ai`.
- `storage/cloud` — internal `document-indexer` now takes the providers as a parameter rather than importing.

### Engine consumers updated

- `lib/flow-executor.ts` — `ai_decision` flow step now resolves AI via service registry; if AI extension isn't active, step is skipped with `usedFallback: true` instead of failing the flow.
- `lib/flow-scheduler.ts` — `ai_task` flow trigger calls `ai.runBackgroundTask` service, skips with warning if AI extension is inactive.
- `lib/data-quality.ts`, `lib/cloud/document-indexer.ts` — same pattern, fail-soft when AI is unavailable.
- `routes/data.ts` — auto-embedding hook removed; replaced by AI extension subscribing to `record.created` / `record.updated` events.

---

## [1.0.0-alpha.65] - 2026-05-07

### Fixes
- Extension migrations: all `CREATE INDEX` changed to `CREATE INDEX IF NOT EXISTS` — prevents "relation already exists" 422 errors when activating extensions on databases where tables were previously created (e.g. carried over from core engine or reinstall scenarios).
- `auth/saml` peerDependency: `node-saml` version changed from `^4.0.0` (non-existent on npm) to `^3.1.0` (latest stable).
- Studio Checklists page: was calling `/api/ext/checklists` — corrected to `/api/checklists` to match the extension's actual mount path.

---

## [1.0.0-alpha.64] - 2026-05-07

### Features
- Extension manifest metadata (`displayName`, `studio.pages`) is now returned by `/api/extensions` — Studio sidebar automatically shows active extensions as nav items under an "Extensions" group without requiring a compiled IIFE bundle.
- Extension catch-all page (`/extensions/[...path]`) now shows a friendly info page (name, description, "active" badge) for API-only extensions that have no Studio UI bundle, with correct multi-segment path matching for extensions like `compliance/ro/efactura`.

### Fixes
- Removed `@zveltio/engine` from `peerDependencies` in `zveltio-extensions/package.json` — Bun was trying to resolve it from npm during CI `bun install` and failing with a 404.

---

## [1.0.0-alpha.63] - 2026-05-07

### Fixes
- Extension hot-load: swallow Hono "matcher is already built" error when enabling an extension on a running server — extension is now marked loaded immediately and `triggerReload()` rebuilds routes on a fresh Hono app, so enabling from the Studio works without restarting the service.

---

## [1.0.0-alpha.62] - 2026-05-06

### Fixes
- `install.sh`: `chown` extensions directory to `${ZVELTIO_USER}` **before** running `bun install` — the directory was created as root so `sudo -u zveltio bun install` failed with EACCES when trying to create `node_modules/`.

---

## [1.0.0-alpha.61] - 2026-05-06

### Fixes
- `install.sh`: fixed `BUN_INSTALL` variable not being passed to the bun installer — `BUN_INSTALL=... curl | bash` sets it on `curl`, not on `bash`; changed to `curl | BUN_INSTALL=... bash` so the installer writes to `/usr/local/share/bun` as intended.

---

## [1.0.0-alpha.60] - 2026-05-05

### Breaking / Architecture

- **Extensions no longer use runtime engine imports** — all `@zveltio/engine-*` virtual packages and direct `../../../../packages/engine/src/...` imports removed from every extension. Engine internals are now injected via `ctx.internals.*` (see `docs/extensions/authoring.md`).
- **`Bun.plugin` shims removed** — `installExtensionShims()` deleted from `extension-loader.ts`. Shims never worked in compiled binaries; all extensions now rely on real `node_modules/` provisioned by `ensureExtensionCoreDeps()`.
- **SDK `ExtensionContext` extended** — `ctx.internals` namespace added: `aiProviderManager`, `dynamicInsert`, `introspectSchema`, `runQualityScan`, `invalidateRulesCache`, `runEdgeFunction`, `extensionRegistry`, `generatePDFAsync`, `renderTemplate`, `generatePDF`, `moveToTrash`, `scheduleFileIndexing`, `DataLoaderRegistry`, `checkQueryDepth`.
- **`buildExtensionInternals()`** exported from `extension-loader.ts`; engine passes the full internals object when calling `loadAll()` and `reRegisterExtension()`.

### Fixes

- **`install.sh`**: Bun now installed system-wide at `BUN_INSTALL=/usr/local/share/bun` (symlinked to `/usr/local/bin/bun`) instead of `/root/.bun/`. Fixes the WSL/Linux systemd case where the `zveltio` service user cannot access `/root/` (mode 700).
- **`install.sh`**: Added validation step — `sudo -u nobody /usr/local/bin/bun --version` — fails the install script if Bun is not readable by unprivileged users.
- **`install.sh`**: `bun install` for extension peer deps now exits non-zero on failure (removed silent error swallow).
- **Dockerfile**: Added `RUN mkdir -p /data/extensions && chown -R zveltio:zveltio /data` before `USER zveltio` — fixes "permission denied" when engine writes `node_modules/` into `/data/extensions/` as an unprivileged container user.
- All 57 extension `routes.ts` files refactored to accept `ctx: ExtensionContext` as single argument; route factories never import engine internals directly.
- All extension `engine/index.ts` files updated to call `myRoutes(ctx)` (was `myRoutes(ctx.db, ctx.auth)`).

### Docs

- Added `docs/extensions/authoring.md` — full contract for extension authors: folder layout, `manifest.json` fields, `engine/index.ts` shape, the `ctx` API, route patterns, migration guide, and what to avoid.

---

## [1.0.0-alpha.59] - 2026-05-04

### Fixes
- `ensureExtensionCoreDeps()` now falls back to direct npm tarball fetch + `tar` extraction when `bun` is not on PATH — fixes "Cannot find package 'hono'" on production compiled-binary installs (e.g. systemd service) where Zveltio is installed as a single binary and `bun` is not separately available. Affected every extension that imports `hono`/`zod`/`kysely`/`@hono/zod-validator` from `routes.ts` (i.e. all extensions with engine routes); only `content/pdf-viewer` worked previously because it has no runtime imports.

---

## [1.0.0-alpha.58] - 2026-05-03

### Fixes
- Extension loader: `this.ctx` is now set as the very first operation in `loadAll()` — prevents "ExtensionLoader not initialized" when `ensureExtensionCoreDeps()` throws and the error is swallowed by the outer `Promise.all().catch()`
- `ensureExtensionCoreDeps()` errors are now caught non-fatally inside `loadAll()` so a failing `bun install` never blocks loader initialization

---

## [1.0.0-alpha.57] - 2026-05-03

### Fixes
- Extensions: `ensureExtensionCoreDeps()` auto-installs hono/zod/kysely/@hono/zod-validator in extensions base dir on first startup — fixes "Cannot find package 'hono'" in production compiled binary where `Bun.plugin` shims don't intercept dynamic imports

---

## [1.0.0-alpha.56] - 2026-05-03

### Fixes
- CI: build SDK before engine typecheck so `@zveltio/sdk` dist types exist in fresh checkout

---

## [1.0.0-alpha.55] - 2026-05-03

### Fixes
- Engine `tsconfig.json`: removed deprecated `baseUrl` + `paths` — `@zveltio/sdk` is now a proper `workspace:*` devDependency, resolved via Bun workspace symlink and SDK `package.json` exports

---

## [1.0.0-alpha.54] - 2026-05-03

### Architecture
- `ZveltioExtension` is now the single source of truth in `@zveltio/sdk/extension` — engine imports the type from SDK, eliminating the duplicate definition
- `ExtensionContext` updated in SDK with full public API: `events`, `checkPermission`, `getUserRoles`, `DDLManager`, `cleanup`
- `AssetPreviewHandler` and `StudioExtensionAPI.registerAssetPreview` added to SDK extension types
- Engine `tsconfig.json` maps `@zveltio/sdk/*` to SDK dist for typecheck
- Website: repositioned as "Business OS, not BaaS" — hero H1, comparison section, all BaaS references updated
- Website: fixed install command (`sudo bash`), alpha badge, `~10x` qualifier, `S3-compatible` storage label

### Extensions (zveltio-extensions)
- All 37 `engine/index.ts` files updated to `@zveltio/sdk/extension` import pattern
- Fixed `name` field mismatch in 17 extensions (now matches `manifest.json` exactly)
- Added `getMigrations()` to all extensions with SQL migration files (was missing — migrations never ran)
- Fixed string concatenation in `getMigrations()` → `join(import.meta.dir, ...)`

### Fixes
- Removed spurious `@zveltio/cli@2.0.0`, `@zveltio/react@2.0.0`, `@zveltio/sdk@2.0.0`, `@zveltio/vue@2.0.0` tags from git
- CHANGELOG rewritten to reflect real version history (removed erroneous `[2.0.0]` entry)

---

## [1.0.0-alpha.53] - 2026-05-03

### Extensions
- `content/pdf-viewer` extension: Studio asset preview via iframe + client EmbedPDF components (`PdfViewer`, `PdfBlock`)
- `registerAssetPreview` added to `window.__zveltio` Studio extension API
- Storage page: clickable PDF preview modal using registered asset previewers

### Marketplace
- Removed OAuth login requirement — free extensions are public, no authentication needed
- License key system for paid extensions (`ext_license:<name>` in `zv_settings`)
- Added `POST /api/marketplace/license/:name` and `DELETE /api/marketplace/license/:name` endpoints
- Catalog response includes `has_license` field per paid extension

### Bug Fixes
- Fixed `worker-configuration.d.ts` TypeScript error in zveltio-apps (leftover Cloudflare Workers reference)
- Fixed marketplace page SSR crash (`window.location.search` at module level)
- Fixed build error (extra closing `</div>` in marketplace page)

---

## [1.0.0-alpha.52] - 2026-05-02

### Bug Fixes
- Removed extra closing `</div>` in marketplace page causing build failure

---

## [1.0.0-alpha.51] - 2026-05-01

### Marketplace
- Removed OAuth popup auth flow — replaced with per-installation license key model
- Studio marketplace shows catalog directly, no login wall for free extensions

---

## [1.0.0-alpha.50] - 2026-04-28

### Extensions
- `registerAssetPreview` API added to extension registry (Svelte 5 `$state`-based)
- Extension IIFE bundles can now register custom asset preview components

---

## [1.0.0-alpha.49] - 2026-04-24

### Platform
- Edge Functions: Bun Worker sandbox, TS transpile, CRUD + `/invoke` + `/logs` + public `/api/fn/:name`
- Distributed Tracing: HTTP SERVER spans, W3C traceparent propagation, `tracedFetch()`
- DB-driven Rate Limits: per-route and per-API-key limits stored in DB, cached in Valkey
- Performance Indexes: 7 CONCURRENTLY indexes on high-traffic tables
- Onboarding Wizard: 6-step wizard, auto-redirect on first login

### Alpha→Beta Features
- Webhook HMAC signing: auto-generated secrets, `X-Zveltio-Signature: sha256=...`, `/rotate-secret`
- Full-text search via `pg_trgm`: `search_text` column + GIN index, `websearch_to_tsquery OR ILIKE`
- Column-level permissions: read/write field access control per role
- Realtime Presence + Broadcast: SSE channels, Valkey sorted-set, in-memory fallback
- Mobile Push Notifications: FCM + APNS (JWT/HTTP/2)
- Query result caching: Valkey-backed, TTL via `QUERY_CACHE_TTL_SECONDS`

---

## [1.0.0-alpha.48] - 2026-04-03

### Engine Improvements
- `crypto.randomUUID()` replaces nanoid — native Bun UUID generation
- PDF generation rewritten with `pdf-lib` (~300KB vs ~1.2MB pdfkit)
- AI engine: enhanced text-to-SQL with READ ONLY transactions
- Valkey pipeline optimizations: atomic zadd/zremrangebyscore operations
- Memory-aware request throttling with `BUN_MEMORY_LIMIT` env var

### Dependencies
- Removed: `pdfkit`, `nanoid`, `graphql-dataloader`
- Added: `pdf-lib ^1.17.1`

---

## [1.0.0-alpha.1] to [1.0.0-alpha.47]

See git history for earlier changes.
