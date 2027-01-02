# Extension Pages in the Studio

What an enabled extension shows in the admin UI, and how the host draws it.

> The authoring side is [../extensions/developer-guide.md](../extensions/developer-guide.md) §10.
> The views themselves are [../extensions/ui-model.md](../extensions/ui-model.md).

---

## 1. Views, and nothing else

An extension adds pages (`manifest.studio.pages[]`), each a `zveltio.view/2`
document. The engine serves them with the extension list (`GET /api/extensions`)
and the kit draws them (`packages/ui/src/view/`, ADR 0042). Nothing of an
extension is compiled into Studio, copied into its route tree or run in the
browser (ADR 0109): enabling one is enough, and disabling it removes its pages.

```json
"studio": {
  "pages": [
    { "path": "/admin/ai",      "label": "AI",      "icon": "Bot",
      "schema": "schemas/ai.json" },
    { "path": "/admin/ai/chat", "label": "AI Chat", "icon": "MessageSquare",
      "schema": "schemas/chat.json" }
  ],
  "navGroup": "developer"
}
```

The kinds, their fallbacks and the live preview at *Developer → View preview* are
in [../extensions/ui-model.md](../extensions/ui-model.md#in-studio-and-in-the-app).
A page without a `schema` has nothing to draw and is not in the menu.

`icon` is a Lucide icon name. `navGroup` places the item in the sidebar; group
ordering is `EXT_NAV_GROUP_ORDER` in `packages/ui/src/view/pages.ts`.

Where a page shows beside its own address:

| Place | Which pages |
|---|---|
| The `[...extPath]` catch-all route | each, at its `path` |
| The home | those marked `"home": true` that the person can use (`HomeViews.svelte`) |
| The command palette | each, by its label; and "Send to …" for a page with a `chat` the person can write in, which opens it with what was typed (`$param` `text`) |

---

## 2. The page belongs to the extension

`scripts/check-extension-page-ownership.ts` fails the build if a Studio page calls
`/ext/*` or stands at an address an extension declares. The host provides the
renderer and the generic components; it does not know what "an invoice" is.

A screen that cannot be data is a front-end package of Studio's, drawn instead of
the extension's view (`src/lib/code-screens.ts`; see
[A screen that needs code](../extensions/ui-model.md#a-screen-that-needs-code)).
The one thing Studio copies from the extensions' repository is the page renderer of
`content/pages` (`src/lib/ext/content/pages/client`, by `scripts/sync-extensions.ts`),
which the portal and the intranet draw a site with.

The same discipline applies to translations: every message key a page renders
must be owned by that extension, by a declared dependency, or by the host's
shared catalogue. See [i18n.md](i18n.md).

---

## 3. Data access

A view reads and writes through the data API, the file API and the extension's
actions, as the signed-in user, with the tenant header and the credentials of every
other call Studio makes. The engine's rules decide each one.

Routes live under `/ext/<name>/` and are **fail-closed** at the engine: a
session is required unless the manifest declares the route with `"access": "public"`.
A page that appears to work while logged out is a finding.

During development: the runtime loads `engine/index.js`, the built bundle. Editing
extension source and re-enabling changes nothing until you repack.
