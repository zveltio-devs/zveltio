# @zveltio/ui

The UI kit of [Zveltio](https://github.com/zveltio-devs/zveltio): the components
the Console, the App and extensions are built from, for Svelte 5 with
Tailwind CSS 4 and daisyUI 5. Interactive components get their behaviour
(focus, keyboard, ARIA) from [bits-ui](https://bits-ui.com).

## Install

```sh
npm install @zveltio/ui
```

Peer: `svelte@^5`. Your app needs Tailwind 4 with the daisyUI 5 plugin, and must
let Tailwind see the kit's classes:

```css
@import 'tailwindcss';
@plugin 'daisyui';
@source '../node_modules/@zveltio/ui/dist';
```

## Words come from you

The kit has no message catalogue. Every component that shows text takes it as
props (`labels`, `title`, …), so your app translates it once, in its own
catalogue.

## Themes are data

A theme is a few daisyUI tokens (colours, radius, border, font, density), as the
engine stores it. Apply one to any element:

```svelte
<script lang="ts">
  import { themeName, themeStyle } from '@zveltio/ui/theme';
  let { theme } = $props();
</script>

<div data-theme={themeName(theme)} style={themeStyle(theme)}>…</div>
```

Every value is checked again before it reaches the style attribute; one that is
not a colour, a length or a known name is dropped. `importDaisyTheme(css)` turns
a daisyUI theme block into the same data.

## What is in it

- Base: `Button`, `Card`, `Dialog`, `Dropdown`, `EmptyState`, `Field`,
  `Filters`, `PageHeader`, `Pagination`, `Table`, `Tabs`, `Toaster` (with
  `@zveltio/ui/toast`), `StepUpDialog` (with `@zveltio/ui/step-up`).
- Data: `CollectionList` and `CollectionForm` draw any collection from the shape
  `GET /api/data` returns (`@zveltio/ui/collection`, `@zveltio/ui/fields`). Pass
  the collection through `localized(collection, locale)` first: it picks the
  translated names. A linked record shows its `_label`, so load the list with
  `?expand=` on the relation fields; the form offers the records passed as
  `relations`, and stores and opens files through `files` (`FileInput` draws them;
  `storedFiles` lets it offer the files stored before), and finds the records an
  `m2a` field may link through `links` (`LinksInput`). Dates follow the
  browser unless the list gets `dates` and the form
  `timezone`: `@zveltio/ui/dates` writes and reads them in an organization's zone
  and format. The list shows the first six fields; with `onshown` the reader
  chooses the columns, and the host keeps the choice and passes it as `shown`.
- `RecordComments` lists what people said about a record and adds to it;
  `recordComments(client, collection, id)` gives it the engine's routes.
- Page blocks: `@zveltio/ui/blocks/*.svelte` (`Hero`, `Heading`, `RichText`,
  `Figure`, `LinkButton`, `CallToAction`, `Stats`, `Gallery`, `Video`, `Icon`,
  `Divider`, `Spacer`, `Grid`). `RichText` draws HTML as given: sanitize it
  first. Links pass `safeHref` (`@zveltio/ui/blocks/href`). A colour prop takes a
  theme colour by name (`primary`) or a CSS colour (`cssColor`,
  `@zveltio/sdk/theme`). `PageBlock` draws
  one stored `content/pages` block (`@zveltio/sdk/page`) with them; the page
  editor's canvas mounts it (ADR 0077).

- Extension screens: `@zveltio/ui/view/ViewPage.svelte` draws a `view/2` page
  (`docs/extensions/ui-model.md`) and runs its actions. Call `setViewHost`
  (`@zveltio/ui/view/host`) once before it: your words, your client of the engine,
  notices and how a link opens. `@zveltio/ui/view/pages` finds the page an address
  names among those of `GET /api/extensions`.

Import each component by its path:

```ts
import Dialog from '@zveltio/ui/Dialog.svelte';
import Hero from '@zveltio/ui/blocks/Hero.svelte';
```
