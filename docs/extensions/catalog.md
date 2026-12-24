# Official Extension Catalog

The 56 first-party extensions, maintained in the sibling repository
`zveltio-extensions`. 55 ship engine code; `content/pdf-viewer` is Studio-only.
25 categories.

The rows are copied from the manifests by `bun run sync-catalog`, which also
refreshes the engine's bundled `catalog.json`; it runs when a release is cut.
Adding or removing a row is done by hand. To count the extensions, read
`manifest.json` under every directory in that repository — with
`find . -name manifest.json -not -path '*/node_modules/*'` and **no depth
limit**. The tree is uneven in both directions: five extensions sit at the top
level (`ai`, `billing`, `crm`, `forms`, `sms`), most at
`category/name/`, and five sit a level deeper under `compliance/ro/`. A
`*/*/manifest.json` glob misses the shallow five; `-maxdepth 3` misses the deep
five. Both mistakes have been made and written into documents as corrections to
accurate counts.

---

## intelligence

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `ai` | AI | 2.1.3 | AI chat on providers the operator allows: OpenAI, Anthropic, Ollama or any OpenAI-compatible server, with prompt templates and a usage log. The assistant acts as its caller and nothing more. |

## analytics

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `analytics/dashboard` | Dashboards | 3.0.0 | Per-user home dashboard layouts: one personal row per user, owner-only; the client home reads them through the data API |
| `analytics/quality` | Data Quality | 3.0.2 | Data quality scans over the data API, as the scanning user: duplicates, missing values, outliers and optional AI normalization hints |

## auth

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `auth/scim` | SCIM Provisioning | 3.0.1 | SCIM 2.0 user provisioning for Azure AD / Entra, Okta and other identity providers — engine API keys, Users CRUD, active-flag offboarding |

## billing

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `billing` | Billing & Usage | 3.0.4 | Usage metering and Stripe billing integration |

## business

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `crm` | CRM | 2.1.0 | Contacts, Organizations, and Transactions — owned by this extension, not the engine core |

## communications

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `communications/mail` | Mail Client | 2.3.4 | IMAP/SMTP mail client: accounts, folders, messages, drafts, identities, signatures, filters and contacts as collections; syncing and sending run as jobs that reach only the mail servers an operator binds to the "mail" slot. |

## compliance

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `compliance/gdpr` | GDPR Compliance | 4.0.0 | GDPR register: consents, data-subject requests, processing activities, breaches |

## compliance/ro — Romanian regulatory

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `compliance/ro/documents` | RO Documents | 2.1.1 | Romanian compliance document management — contracts, PVs, NIRs, dispozitii de plata |
| `compliance/ro/efactura` | e-Factura RO | 4.0.6 | Romanian e-Invoice (e-Factura): build the UBL XML (CIUS-RO), submit it to ANAF, follow its state and keep ANAF's signed answer |
| `compliance/ro/etransport` | e-Transport RO | 2.1.0 | Romanian e-Transport monitoring system — declare and track road transport of goods via ANAF |
| `compliance/ro/procurement` | Achizitii Publice RO | 2.4.1 | Romanian public procurement management — purchase orders, supplier registry, budget tracking |
| `compliance/ro/saft` | SAF-T RO | 2.1.0 | Romanian SAF-T (D406) — build the audit file XML from the finance/accounting ledger |

## content

| Extension | Name | Ver | What it does |
|---|---|---|---|
<<<<<<< HEAD
| `content/pages` | Pages | 2.14.2 | Pages built from blocks, grouped into sites. Authors edit drafts; publishing writes the sanitized snapshot a public website or a signed-in portal renders, read through the data API under the engine's rules. |
| `content/media` | Media Library | 2.1.1 | Tags, favorites, curated collections and AI metadata for the engine’s media files |
=======
| `content/pages` | Pages | 2.14.2 | Pages built from blocks, grouped into sites. Authors edit drafts; publishing writes the sanitized snapshot a public website or a signed-in portal renders, read through the data API under the engine's rules. |
| `content/media` | Media Library | 2.1.1 | Tags, favorites, curated collections and AI metadata for the engine’s media files |
>>>>>>> origin/slice/quote-form
| `content/documents` | Document Generator | 3.0.0 | Numbered documents generated from templates as the caller, with signatures by logged-in users |
| `content/document-templates` | Document Templates | 3.0.1 | HTML templates with {{variable}} interpolation, rendered to PDF as the caller |
| `content/drafts` | Content Drafts | 3.0.2 | Draft, review and publish workflow for content collections, through the data API as the publishing user |
| `content/pdf-viewer` | PDF Viewer | 1.0.1 | Inline PDF viewer components for client apps and integrator-built pages. Exports PdfViewer and PdfBlock; no page-builder block type is registered. |

## data

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `data/export` | Data Export | 3.0.0 | Export collection data as JSON, CSV or NDJSON through the data API, as the exporting user |
| `data/import` | Data Import | 3.0.0 | Import collection data from CSV, JSON or NDJSON files through the data API, as the importing user |

## developer

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `developer/api-docs` | API Documentation | 3.0.1 | OpenAPI and Postman documents of the data API: each caller gets the collections they may read |
| `developer/byod` | BYOD Import | 3.0.1 | The Studio side of `zveltio adopt`: key maps, sync bucket hashes and the run history (ADR 0054) |

## ecommerce

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `ecommerce/store` | eCommerce | 2.1.2 | Product catalog, orders, coupons, shipping, carts and reviews, with checkout and moderation as actions |

## finance

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `finance/invoicing` | Invoicing | 2.6.1 | Recurring invoices, payment tracking and overdue management |
| `finance/accounting` | Accounting | 2.2.0 | Double-entry bookkeeping: chart of accounts, journal entries, fiscal years, budgets, trial balance, P&L and balance sheet |
| `finance/banking` | Banking Sync | 2.2.1 | Import bank statements, auto-reconcile transactions with invoices and track cash flow |
| `finance/subscriptions` | Subscriptions | 2.3.0 | Recurring billing plans, subscribers, metered usage, invoices and dunning |
| `finance/expenses` | Expenses | 2.4.0 | Employee expense reports with receipt management, categorization and approval flow |
| `finance/quotes` | Quotes & Proposals | 2.3.1 | Quotes and proposals linked to CRM contacts, converted into invoices |

## forms

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `forms` | Form Builder | 3.0.1 | Forms, checklists and inspections: public one-shot forms and responses attached to records, filled field by field, with completion, scoring and recurrence |

## geospatial

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `geospatial/postgis` | PostGIS | 2.3.1 | Location history and map components — proximity and bounding-box search through the data API |

## hr

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `hr/payroll` | Payroll RO | 2.0.1 | Romanian payroll: CAS, CASS, income tax calculations, meal vouchers and Revisal XML export |
| `hr/employees` | HR | 2.2.0 | Employee records, departments, job positions, contracts and onboarding checklists |
| `hr/leave` | Leave Management | 2.3.0 | Vacation and leave requests with balance tracking and an approval workflow |
| `hr/time-tracking` | Time Tracking | 2.3.1 | Timesheets, project-based time logging and billable hours |

## i18n

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `i18n/translations` | Translations | 2.1.1 | Internationalization: locales, translation keys, per-locale values, a glossary and approvals |

## integrations

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `integrations/api-connector` | API Connector | 2.3.2 | No-code HTTP integrations: call external REST APIs on hosts the operator allows, with retries, OAuth2 and a call log; receive signed incoming webhooks |
| `integrations/migrators` | Data Migrators | 3.0.3 | Import your data from HubSpot, Notion and Airtable into Zveltio collections, through the data API as the importing user |

## operations

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `operations/traceability` | Trasabilitate Alimentară | 3.0.2 | Trasabilitate alimentară conformă Reg. CE 178/2002 (Art. 18) și cerințelor ANSVSA România — recepție loturi, scanare QR, arbore bidirecțional, simulator recall. |
| `operations/inventory` | Inventory | 2.2.1 | Warehouses, SKUs, stock movements, reorder alerts and barcode support |
| `operations/pos` | Point of Sale | 2.2.2 | Till sessions, sales, receipts numbering, loyalty, cash movements and Z-reports, with stock moved through inventory |
| `operations/assets` | Fixed Assets | 2.2.0 | Fixed asset register, straight-line and declining balance depreciation posted to the ledger, maintenance, insurance, revaluations and transfers |

## projects

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `projects/helpdesk` | Helpdesk | 2.2.0 | Support ticket management with SLA timers, priorities, assignments and message threads |
| `projects/management` | Project Management | 2.1.2 | Projects, milestones, tasks, kanban board, team assignments and progress tracking |

## sms

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `sms` | SMS / Push Notifications | 2.4.2 | Send SMS through Twilio or Vonage, with templates and delivery reports |

## storage

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `storage/cloud` | Cloud Storage | 3.1.1 | Version history, favorites and retention policies over the engine's stored files |

## templates

Starter applications: collections and a page, no code. They were the engine's
built-in templates (`/api/templates`, removed by ADR 0049); install one from the
catalog and the engine creates its collections when it is enabled.

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `templates/invoicing` | Invoicing Starter | 1.0.0 | Starter app: customers, invoices, line items and payments as four collections. Was the built-in Invoicing template. |
| `templates/project` | Project Starter | 1.0.0 | Starter app: projects, tasks, comments and time logs as four collections. Was the built-in Project Management template. |
| `templates/helpdesk` | Help Desk Starter | 1.0.0 | Starter app: ticket categories, customers, tickets and replies as four collections. Was the built-in Help Desk template. |
| `templates/inventory` | Asset Inventory Starter | 1.0.0 | Starter app: suppliers, locations, products and stock movements as four collections. Was the built-in Asset Inventory template. |
| `templates/ansvsa` | ANSVSA Official Control | 1.0.0 | Starter app for the Romanian veterinary and food safety authority (ANSVSA): operators, units, requests, risk-based inspections, findings, samples, sanctions and alerts as 64 collections. Was the built-in ANSVSA template. |

## workflow

| Extension | Name | Ver | What it does |
|---|---|---|---|
| `workflow/approvals` | Approval Workflows | 2.2.1 | Multi-step approval workflows for any collection |
| `workflow/checklists` | Checklists | 2.1.2 | Deprecated: use forms 3.0.0, which attaches checklists to records. Attach reusable checklists to any collection record |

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
