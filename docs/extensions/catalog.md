# Official Extension Catalog

The 59 first-party extensions, maintained in the sibling repository
`zveltio-extensions`. 52 ship engine code; the others are collections and views.
25 categories.

**Level** is the publisher's own word for how far an extension is (`maturity` in its manifest):

- `preview`: parts of the job are missing, or nobody has done the whole job with it yet. Try it, and look before you rely on it.
- `ready`: a person has done the whole job it describes, from start to end, in its screens; an update keeps your data.
- `proven`: ready, and at least one organization runs that work on it.

An extension that says nothing is `preview`. All of ours are today: the engine is made ready first, then each extension in turn.

The rows are copied from the manifests by `bun run sync-catalog`, which also
refreshes the engine's bundled `catalog.json`; it runs when a release is cut.
Adding or removing a row is done by hand. To count the extensions, read
`manifest.json` under every directory in that repository — with
`find . -name manifest.json -not -path '*/node_modules/*'` and **no depth
limit**. The tree is uneven in both directions: six extensions sit at the top
level (`ai`, `billing`, `crm`, `forms`, `masterdata`, `sms`), most at
`category/name/`, and five sit a level deeper under `compliance/ro/`. A
`*/*/manifest.json` glob misses the shallow six; `-maxdepth 3` misses the deep
five. Both mistakes have been made and written into documents as corrections to
accurate counts.

---

## intelligence

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `ai` | AI | 2.1.7 | preview | AI chat on providers the operator allows: OpenAI, Anthropic, Ollama or any OpenAI-compatible server, with prompt templates and a usage log. The assistant acts as its caller and nothing more. |

## analytics

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `analytics/dashboard` | Dashboards | 3.0.3 | preview | Per-user home dashboard layouts: one personal row per user, owner-only; the client home reads them through the data API |
| `analytics/quality` | Data Quality | 3.1.4 | preview | Data quality scans over the data API, as the scanning user: duplicates, missing values, outliers and optional AI normalization hints |

## auth

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `auth/scim` | SCIM Provisioning | 3.0.3 | preview | SCIM 2.0 user provisioning for Azure AD / Entra, Okta and other identity providers — engine API keys, Users CRUD, active-flag offboarding |

## billing

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `billing` | Billing & Usage | 3.0.12 | preview | Usage metering and Stripe billing integration |

## business

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `crm` | CRM | 4.0.1 | preview | Deals through their stages on a board, the calls, meetings and tasks around them, and the contacts of the shared partners |
| `masterdata` | Partners and products | 1.2.0 | preview | The one record of each customer and supplier, and of each product and service, that the other extensions point at |

## communications

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `communications/mail` | Mail Client | 5.1.2 | preview | IMAP/SMTP mail client: accounts, folders, messages, drafts, identities, signatures, filters and contacts as collections; syncing and sending run as jobs that reach only the mail servers an operator binds to the "mail" slot. |

## compliance

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `compliance/gdpr` | GDPR Compliance | 4.1.5 | preview | GDPR register: consents, data-subject requests, processing activities, breaches |

## compliance/ro — Romanian regulatory

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `compliance/ro/documents` | RO Documents | 3.1.4 | preview | Romanian compliance document management — contracts, PVs, NIRs, dispozitii de plata |
| `compliance/ro/efactura` | e-Factura RO | 5.5.5 | preview | Romanian e-Invoice (e-Factura): build the UBL XML (CIUS-RO), submit it to ANAF, follow its state and keep ANAF's signed answer |
| `compliance/ro/etransport` | e-Transport RO | 2.2.1 | preview | Romanian e-Transport monitoring system — declare and track road transport of goods via ANAF |
| `compliance/ro/procurement` | Achiziții publice RO | 5.1.1 | preview | Romanian public procurement management — purchase orders, supplier evaluations, budget tracking |
| `compliance/ro/handover` | Accountant hand-over RO | 1.0.3 | preview | The month for an outside accountant, as one file: registers of invoices, receipts and payments, files for SAGA C., and the e-Factura documents, with a list of what to check first |
| `compliance/ro/saft` | SAF-T RO | 3.7.1 | preview | Romanian SAF-T (D406), monthly or quarterly, from the ledger, invoices and payments, as the file ANAF takes, with a list of what to check before it is filed |

## content

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `content/pages` | Pages | 2.20.1 | preview | Pages built from blocks, grouped into sites. Authors edit drafts; publishing writes the sanitized snapshot a public website or a signed-in portal renders, read through the data API under the engine's rules. |
| `content/media` | Media Library | 3.0.4 | preview | Tags, favorites, curated collections and AI metadata for the engine’s media files |
| `content/documents` | Document Generator | 3.0.8 | preview | Numbered documents generated from templates as the caller, with signatures by logged-in users |
| `content/document-templates` | Document Templates | 3.0.6 | preview | HTML templates with {{variable}} interpolation, rendered to PDF as the caller |
| `content/drafts` | Content Drafts | 3.1.5 | preview | Draft, review and publish workflow for content collections, through the data API as the publishing user |
| `content/pdf-viewer` | PDF Viewer | 1.0.3 | preview | Inline PDF viewer components for client apps and integrator-built pages. Exports PdfViewer and PdfBlock; no page-builder block type is registered. |

## data

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `data/export` | Data Export | 3.1.2 | preview | Export collection data as Excel, CSV, JSON or NDJSON through the data API, as the exporting user |
| `data/import` | Data Import | 3.1.3 | preview | Import collection data from Excel, CSV, JSON or NDJSON files through the data API, as the importing user |

## developer

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `developer/api-docs` | API Documentation | 3.0.6 | preview | OpenAPI and Postman documents of the data API: each caller gets the collections they may read |
| `developer/byod` | BYOD Import | 3.0.6 | preview | The Studio side of `zveltio adopt`: key maps, sync bucket hashes and the run history (ADR 0054) |

## ecommerce

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `ecommerce/store` | eCommerce | 5.1.3 | preview | Product catalog, orders, card payments, couriers, coupons, shipping, carts and reviews, with checkout and moderation as actions |

## finance

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `finance/invoicing` | Invoicing | 4.1.5 | preview | Recurring invoices, payment tracking and overdue management |
| `finance/purchases` | Supplier invoices | 1.1.1 | preview | Invoices from suppliers: recorded from the e-Facturi received through SPV, a file or by hand, tied to the shared partner, then approved and paid |
| `finance/accounting` | Accounting | 4.11.1 | preview | Double-entry bookkeeping: chart of accounts, journal entries, fiscal years, budgets, trial balance, P&L and balance sheet; issued and supplier invoices, credit notes and payments post themselves; the Romanian VAT return (D300) from them, as the file ANAF takes |
| `finance/banking` | Banking Sync | 2.7.2 | preview | Import bank statements, auto-reconcile transactions with invoices and track cash flow |
| `finance/subscriptions` | Subscriptions | 3.0.3 | preview | Recurring billing plans, subscribers, metered usage, invoices and dunning |
| `finance/expenses` | Expenses | 3.2.4 | preview | Employee expense reports with receipt management, categorization and approval flow |
| `finance/quotes` | Quotes & Proposals | 3.1.2 | preview | Quotes and proposals for the shared partners, converted into invoices |

## forms

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `forms` | Form Builder | 4.0.3 | preview | Forms, checklists and inspections: public one-shot forms and responses attached to records, filled field by field, with completion, scoring and recurrence |

## geospatial

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `geospatial/postgis` | PostGIS | 2.3.6 | preview | Location history and map components — proximity and bounding-box search through the data API |

## hr

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `hr/payroll` | Payroll RO | 4.1.3 | preview | Romanian payroll: CAS, CASS and income tax, medical certificates, meal vouchers and declaration 112 as an XML file |
| `hr/employees` | HR | 5.0.2 | preview | Employee records, departments, job positions, contracts and onboarding checklists |
| `hr/leave` | Leave Management | 3.0.3 | preview | Vacation and leave requests with balance tracking and an approval workflow |
| `hr/time-tracking` | Time Tracking | 3.0.3 | preview | Timesheets, project-based time logging and billable hours |

## i18n

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `i18n/translations` | Translations | 2.1.6 | preview | Internationalization: locales, translation keys, per-locale values, a glossary and approvals |

## integrations

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `integrations/api-connector` | API Connector | 2.3.10 | preview | No-code HTTP integrations: call external REST APIs on hosts the operator allows, with retries, OAuth2 and a call log; receive signed incoming webhooks |
| `integrations/migrators` | Data Migrators | 3.0.11 | preview | Import your data from HubSpot, Notion and Airtable into Zveltio collections, through the data API as the importing user |

## operations

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `operations/traceability` | Trasabilitate Alimentară | 4.1.1 | preview | Trasabilitate alimentară conformă Reg. CE 178/2002 (Art. 18) și cerințelor ANSVSA România — recepție loturi, scanare QR, arbore bidirecțional, simulator recall. |
| `operations/inventory` | Inventory | 5.2.1 | preview | Warehouses, stock movements, average cost, purchase orders and reorder alerts for the shared products |
| `operations/pos` | Point of Sale | 4.1.2 | preview | Till sessions, sales, receipts numbering, loyalty, cash movements and Z-reports, with stock moved through inventory |
| `operations/appointments` | Appointments | 1.0.2 | preview | Services booked in a calendar by the staff, or by clients from a website, never twice at once, with working hours, days off and reminders by e-mail |
| `operations/assets` | Fixed Assets | 3.4.1 | preview | Fixed asset register, straight-line and declining balance depreciation posted to the ledger, maintenance, insurance, revaluations and transfers |
| `operations/fleet` | Fleet | 1.0.2 | preview | Company vehicles, their papers that expire (inspection, insurance, vignette) with a warning by e-mail before they do, and what each visit to the workshop cost |

## projects

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `projects/helpdesk` | Helpdesk | 2.6.1 | preview | Support ticket management with SLA timers, priorities, assignments and message threads |
| `projects/management` | Project Management | 3.0.2 | preview | Projects, milestones, tasks, kanban board, team assignments and progress tracking |

## sms

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `sms` | SMS / Push Notifications | 2.4.8 | preview | Send SMS through Twilio or Vonage, with templates and delivery reports |

## storage

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `storage/cloud` | Cloud Storage | 4.1.4 | preview | A document library with fixed addresses and versions, favorites and retention rules over the engine's stored files |

## templates

Starter applications: collections and a page, no code. They were the engine's
built-in templates (`/api/templates`, removed by ADR 0049); install one from the
catalog and the engine creates its collections when it is enabled. The collections
have fixed names, so an instance has each template once, and enabling one is
refused when a collection of yours already has one of its names.

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `templates/invoicing` | Invoicing Starter | 1.1.3 | preview | Starter app: customers, invoices, line items and payments as four collections. Was the built-in Invoicing template. |
| `templates/project` | Project Starter | 1.1.3 | preview | Starter app: projects, tasks, comments and time logs as four collections. Was the built-in Project Management template. |
| `templates/helpdesk` | Help Desk Starter | 1.1.3 | preview | Starter app: ticket categories, customers, tickets and replies as four collections. Was the built-in Help Desk template. |
| `templates/inventory` | Asset Inventory Starter | 1.1.3 | preview | Starter app: suppliers, locations, products and stock movements as four collections. Was the built-in Asset Inventory template. |
| `templates/ansvsa` | ANSVSA Official Control | 1.1.4 | preview | Starter app for the Romanian veterinary and food safety authority (ANSVSA): operators, units, requests, risk-based inspections, findings, samples, sanctions and alerts as 64 collections. Was the built-in ANSVSA template. |

## workflow

| Extension | Name | Ver | Level | What it does |
|---|---|---|---|---|
| `workflow/approvals` | Approval Workflows | 2.3.5 | preview | Multi-step approval workflows for any collection |
| `workflow/checklists` | Checklists | 2.4.3 | preview | Deprecated: use forms 3.0.0, which attaches checklists to records. Attach reusable checklists to any collection record |

---

## What is *not* an extension

These live in the engine core, and a document claiming otherwise is out of date:
**flows** (automation), **backup**, **saved queries**, **schema
branches**, **tenants**, **collections**, **storage**, **webhooks**,
**realtime**, **audit**, **notifications**.

Some capabilities moved the other way and their old core routes now return
**410 Gone** with a forwarding address: approvals → `workflow/approvals`,
export → `data/export`, import → `data/import`, media → `content/media`,
briefing → `crm`, templates → `templates/*`. Edge function administration went back to the engine
(`/api/edge-functions`, Studio **Developer → Edge Functions**) and the
`developer/edge-functions` extension was retired.

`developer/views` and `content/page-builder` were **merged into
`content/pages`** and no longer exist.
