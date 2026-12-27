# Studio UI messages (Paraglide)

## Source of truth (edit these)

| Location | Contents |
|----------|----------|
| `messages/core/{locale}.json` | Shared Studio UI: `common.*`, `nav.*`, `shell.*`, `auth.*`, … |
| `zveltio-extensions/<ext>/studio/messages/{locale}.json` | Strings for that extension only |

Locales: **en**, **ro**, **fr**, **de**, **es**, **it**, **nl**, **pl**, **hu**
(`baseLocale`: en). All nine, with identical key sets.

## Generated (do not edit by hand)

| File | Produced by |
|------|-------------|
| `messages/{locale}.json` (the merged bundle) | `bun run i18n:merge` |
| `src/lib/paraglide/` | `bun run i18n:compile` |
| `packages/sdk/src/validate/shared-message-keys.ts` | `bun run scripts/sync-shared-message-keys.ts` (repo root) |

Then: `bun run i18n:compile` (runs merge automatically).

**Editing `messages/{locale}.json` directly does nothing** — the next merge
overwrites it. The tell is the key count dropping after a compile. Edit
`messages/core/` or the extension's own catalogue instead.

## A text that counts

Write a form for each kind of number the language has, and `Intl.PluralRules` picks one:

```json
"storage.files": {
  "declarations": ["local countPlural = count: plural"],
  "match": {
    "countPlural=one": "{count} fișier",
    "countPlural=few": "{count} fișiere",
    "countPlural=*": "{count} de fișiere"
  }
}
```

The page calls it like any other: `m['storage.files']({ count: files.length })`, with the
number itself and not a formatted text. The forms: `one` and `*` in English, French, German,
Spanish, Italian, Dutch and Hungarian; `one`, `few` and `*` in Romanian and Polish. All nine
languages need them, also where two read the same.

Never write "file(s)", and never put a number next to a separate word in the markup. Where a
sentence counts two things, use two messages, or a wording in which no word agrees with the
number ("Records: {rows}, files: {files}").

## Words, drafts and who has read them

`packages/cli/src/glossary/{locale}.json` says which word a language uses for each term of the
product, and which words it does not ("never", as patterns). Change a word there and CI lists every
text that still says the old one.

A new text needs only English from you. From the repository root:

```bash
bun packages/cli/src/index.ts translate packages/studio/messages/core --with "<command>"
```

`<command>` is any program that reads a request and answers in JSON, such as an assistant's command
line. Without one, `--json` prints the requests and `--from <file>` takes the answers. A text that is
there is never touched. What a draft wrote is listed in `drafts/{locale}.json` until somebody changes
the text or runs `--read --locale ro` after reading.

English and Romanian were read by a person. The language list shows the others as not checked yet;
once somebody has read one through, add it to `CHECKED_LOCALES` in `src/lib/i18n.svelte.ts`.

## New extension

1. Add `studio/messages/en.json` plus the other eight locales.
2. Namespace keys by extension id, e.g. `finance.quotes.title` for `finance/quotes`.
3. Reuse `common.*` / `ext.*` rather than minting your own "Save" — see
   `shared-message-keys.ts` for the list.
4. Never use another extension's keys, and never leave your own text in
   `messages/core/`: an extension whose translations live in the host renders
   correctly only on a host that already knows about it.
5. Run `bun run i18n:compile` from `packages/studio`.

Full rules, including what `zveltio extension validate` enforces:
[EXTENSION-DEVELOPER-GUIDE §10.5](../../../docs/extensions/developer-guide.md#105-translating-your-extension).

## Gates

| Check | Runs | Catches |
|-------|------|---------|
| `scripts/check-i18n-core.ts` | CI (zveltio) | Hardcoded text on translated core pages, **and any `m['key']` that resolves nowhere** — an unknown key is `undefined`, so calling it throws and blanks the page. |
| `check:messages` | CI (zveltio) | A counted text without all the forms of its language, or with "(s)"; a word that the glossary rules out. |
| `zveltio extension validate` | CI (zveltio-extensions) | SDUI schema strings that are not real keys, plus hardcoded schema text (warning). |
| `check:shared-keys` | CI (zveltio) | The SDK's generated copy of `common.*` + `ext.*` drifting from this catalogue. |

Missing keys in a non-`en` locale fall back to English at merge time — so a
locale that is merely incomplete degrades gracefully. A key that exists in *no*
catalogue does not: it reaches the user as the raw key string, or crashes the
page. That is the difference the gates exist to police.
