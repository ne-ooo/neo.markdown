# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Performance

- **Block tokenizer & built-in rules**: Skip regex passes in `normalizeMarkdown` when inputs contain no `\r` or `\0`; reuse a single `BlockRuleContext` per level in non-incremental tokenization; add single-line plain-paragraph and plain-start rule dispatch; add leading character-code guards across all built-in block rules (`code`, `definition`, `heading`, `hr`, `table`, `blockquote`, `list`, `html`, `indentedCode`, `setextHeading`, `paragraph`), lazy `LineSet`/`ParagraphState` and lookahead marker reuse in `list`, and zero-slice `indentationAt`/`isBlankRange` helpers in `whitespace.ts`.
- **Inline tokenizer, emphasis & GFM autolinks**: Replace per-character GFM negative-lookahead regex scanning with lookup-table plain-text and unrolled indexed-syntax scans when no custom inline rules are registered; inline zero-wrapper plain-text and emphasis-delimiter dispatch; share empty `LinkScan` structures for unused features; add ASCII lookup-table flanking checks and dead-slice elimination in `emphasis.ts`; replace regex scanning in GFM `tokenizeAutolink` with char-code scanning.
- **Parser pipeline, escaping & renderer**: Populate inline tokens in place on freshly created non-incremental block trees; lazily allocate reference maps and custom-token documents; skip redundant post-tokenization graph validation inside `parse()` for unmodified built-in parsers with no token transforms (retaining full validation on `render()`, custom rules, tampered rules, and transforms); add char-code fast paths for `escape()`, `isSafeUrl()`, `sanitizeUrl()`, `decodeEntities()`, `decodeMarkdown()`, and `normalizeDestination()`, and avoid per-token budget/array overhead in `HtmlRenderer` when `maxOutputLength` is unset.

## [3.1.0] - 2026-11-08

### Added

- `maxOutputLength` stops rendering with a `RangeError` once the HTML passes a length, before sanitizing and HTML transforms. Reference links repeat their destination at each use, so a short document can render to hundreds of times its length: 471 KB of references rendered to 250 million characters. Each block, list item, and table cell is counted as it finishes, nested blocks once, and the parser stays usable after it stops. HTML a custom renderer renders and then discards still counts.
- `maxTokens` stops parsing with a `RangeError` at the token that passes a count, the budget UGC mode applies at 50,000, now available outside UGC mode, as with raw HTML allowed. A short document of emphasis builds hundreds of thousands of tokens (1 MiB of `*a* ` builds about 790,000), and each short table row is padded to the header's width: each table cell counts, including the padding, before it is built.
- `LazyLineSet`: `BlockRuleContext.tokenize` takes any set of lazy-line offsets with `has`, `size` and iteration, which a Set still is. `BlockRuleContext.reserveNested` lets a custom container rule share the nested-content bound.

### Changed

- UGC mode stops rendering HTML longer than 20,000,000 code units with a `RangeError`, even when a larger `maxOutputLength` is given.
- In UGC mode, a smaller `maxTokens` lowers the 50,000-token limit, and the error names the limit that applied: `maxTokens` or `UGC limit`.
- Inline tokens count against the token limit as they are built. Delimiter runs and pieces of text counted only once emphasis resolved and adjacent text merged, so 1,000,000 characters of emphasis built a million of them, about 300 MB, before the first was counted. Each piece now counts from when it is built, and returns to the budget as it merges or is used up, so a document's count when parsing ends is unchanged, but a paragraph whose pieces pass the limit before they resolve is refused. Plain text, such as an escape, joins the text before it as it is built, so text inside emphasis is one token rather than one per escape. Each line's text is its own piece until its paragraph resolves, so a single paragraph of more lines than the limit, 50,000 in UGC mode, is refused. Email autolinks are built and counted as each is used, instead of all at once while a paragraph is scanned. A custom rule's token counts with its children. Text inside emphasis and strong counts as the final token check already counted it, and alt text and rejected link text return to the budget. In UGC mode, 1,000,000 characters of nested emphasis past the nesting limit is now refused instead of parsed.
- The structural sanitizer refuses HTML nested deeper than 256 elements with a `RangeError`, stopping sanitize-html's parse as soon as it reaches that depth. Its parser, htmlparser2, moves every open element each time it opens one and searches them all at each end tag, so 1 MiB of nested tags took from 6 seconds to a minute, though nothing past depth 100 reaches the output. The depth is counted from the parser's own open and close events, which include implied end tags and void elements, so end tags it reads as text, as in SVG character data or a script, close nothing. Each parser sanitize-html runs is counted on its own: sanitize-html parses a discarded iframe's text again with a parser of its own, once for each piece of the text, and in SVG each CDATA section is a piece. A tag cut off at the end of a piece is closed without having been opened, so one count of every parser's events fell by one for each.
- The structural sanitizer refuses HTML with a `RangeError` when removing its inputs would copy more than 1,000,000,000 code units of output, about a tenth of a second. sanitize-html removes an element by cutting its output back to where the element began, a copy of everything before it, so 512 KiB of text followed by 75,000 inputs took 4 seconds. Disabled checkboxes, which task lists render, are kept and cost nothing.
- Nested blockquotes and lists stay within bounded memory. Each level tokenized its content again and held it, with a Set entry per lazy continuation line, while the levels inside it were tokenized, so a long body under deep containers took memory in proportion to depth times length: 256 KB under 99 blockquotes took 680 MB and two seconds, while building about 200 tokens. Containers now keep lazy lines in a compact sorted set and drop their lines before tokenizing their content, and a document tokenizes at most 8 times its length, or 4,000,000 code units, as nested content: a container whose content doesn't fit what is left is tokenized flat, as at `maxNestingDepth`, and later containers that fit still nest. That document now takes 170 MB and a third of a second, and parses within a 48 MB heap. Incremental sessions keep the bound as a fresh parse does: a reused block, list item or continued list spends the nested work it spent before, and is tokenized again when a fresh parse would leave it less.

### Fixed

- A custom inline rule's token counts with its children whatever the rule's priority. Rules ranked after text were charged for their token alone, and alt text the result discards released their children too, so a document could pass `maxTokens`.
- Under a token or output limit, custom inline rules' tokens whose children hold tokens are measured the first time a rule returns them in a document, in time proportional to the distinct tokens they hold: their descendants, the alt text they give, their depth, and whether they hold a link, counting each path to a shared token. Releasing, link checks, emphasis and alt text read the measure instead of walking the token, and alt text skips tokens that give none. A long array of children is measured once per document, however many tokens hold it. A token whose children are all text, or have no children, can't share a token or hold itself, so it counts and reads as a built-in one does, and without a limit nothing is measured, as without rules. A token sharing its children was walked once per path to each, which doubles with each level of sharing: 60 levels never finished, a custom token in alt text was read again for each image (10,000 images took four seconds), and with only an output limit, 26 levels of empty text ran out of memory building alt text. Under a limit, tokenizing refuses a token holding itself with the renderer's `TypeError`, and one deeper than 256 with its `RangeError`; children that aren't an array of tokens are refused with a `TypeError`. A rule's token must not change while a document is parsed.
- What a document keeps counts while it's kept and returns when it's discarded, so link text tokenized again costs nothing more: custom tokens' descendants, against the token limit or, without one, their descendants whose children the renderer walks (strong, emphasis, strikethrough and links), against `maxOutputLength`, and the custom text in images' alt text, against `maxOutputLength`. Past either, the document is refused with a `RangeError`. That length is known from the measures before any alt text is built, and a custom token's text copied into each image's alt text ran out of memory in UGC mode. Alt text from the Markdown itself is bounded by the Markdown and doesn't count. Alt text shares long pieces, such as a rule token's text, rather than copying them, so link text tokenized again doesn't copy them each time. Incremental sessions spend what a reused paragraph spent, so they refuse what a fresh parse refuses.
- Merging adjacent text, and trimming a line's trailing spaces at its break, copy the token before when it is a plain object, as tokens are, instead of changing it: it could be a token a custom rule returns every time, so a later parse rendered what an earlier one had merged into it or trimmed from it. A run of merges copies its first token once. A text token with children isn't merged, since merging dropped its children; in an image's alt text they now give their text. A token that isn't a plain object, such as a class instance a rule returns, is changed in place as before, since no copy keeps its private fields, so a rule returning one should return a new one each time.
- ATX headings and GFM autolinks trim their trailing runs by scanning from the end. The trailing-run patterns retried the run at every offset, so a heading ending in a long run of spaces or tabs before a final character, or an autolink ending in a long run of punctuation, took quadratic time: 64,000 characters took 12.6 seconds for a heading and 1.6 seconds for an autolink. Output is unchanged.
- Add both inputs, and a heading of only spaces and tabs, to the adversarial scaling tests.

## [3.0.1] - 2026-11-02

This release includes the changes developed for 3.0.0, which was not published.
For upgrades from 2.0.0, see [migration to version 3](./docs/migration-v3.md).

### Security and tooling

- Update sanitize-html to 2.18.1 to correct HTML sanitization vulnerabilities.
- Update Vitest and its coverage provider to 4.1.12. Adversarial subprocess checks retain their two-second limit.
- Enforce the esbuild 0.28.2 override through LPM and retain registry signatures and publication timestamps in the lockfile.

### Inline parsing

- Skip syntax indexes for inline input that needs none, including emphasis and escaped punctuation.
- Share empty indexes while retaining independent output tokens and custom rule calls.

### Application adapter and stable document APIs

- Add framework-neutral document ownership through `application` and a React hook through `application/react`.
- Add `application/sync` for bounded synchronous fallbacks, including session rotation and cleanup.
- Coalesce pending source during asynchronous fallback setup and dispose abandoned sessions.
- Add stable `incremental`, `dom`, `worker`, and `worker-client` imports with identical legacy alias runtimes.
- Record public declarations in an ESM/CommonJS compatibility snapshot.
- Keep existing string and document APIs compatible.

See [application ownership](./docs/application-adapter.md) and [API stability](./docs/api-stability.md).

### Markdown workers

- Add optional worker handler and client entries for complete document updates.
- Keep parser configuration, plugins, highlighting, and sanitization inside one dedicated worker per document.
- Coalesce edits with one active request and one queued revision while retaining incremental parser state.
- Add cancellation, deadlines, stale-result rejection, finite transport limits, session rotation, and idle cleanup.
- Preserve structured results and plugin declarations across the worker boundary.
- Document application ownership and recovery without automatic callback retries.

See [worker sessions](./docs/worker-sessions.md) for configuration and limits.

### Incremental documents

- Added the optional `experimental` entry for repeated structured document updates.
- Resume built-in block parsing from checkpoints with dependency ranges and reuse unchanged prefixes and suffixes.
- Track lookahead for references, lists, tables, fences, and other built-in blocks.
- Invalidate inline cache entries by their resolved and unresolved reference dependencies.
- Bound block and inline caches while preserving structural and inline UGC token budgets.
- Continue open fences, tables, lists, and blockquotes from safe cursors, including nested child blocks.
- Track continuation work and include saved state in cache limits.
- Retain complete rendering on every update. Earlier dependency changes restart the affected block.
- Added `defineIncrementalPlugin()` and opt-in reuse for declared render plugins, including highlight, presentation, copy-code, and TOC.
- Check actual registrations and report bounded fallback reasons through `session.reuse`.
- Isolate cached tokens before callbacks and charge copy work to the session budget.
- Reject late registration and reentrant updates after declared setup succeeds.
- Keep complete parsing for undeclared plugins, custom blocks, caller renderer overrides, and registration mismatches.
- Keep `pluginReuse: "off"` as the default and run all render callbacks on every update.
- Enable pure inline declarations with static dependencies or bounded revision getters.
- Clear inline caches on revision changes while retaining built-in block checkpoints.
- Guard rendering and document services during inline tokenization and revision sampling.
- Snapshot rule metadata and custom token graphs without calling property getters. Unsupported graphs remain uncached.
- Track revision transitions through `pluginInvalidations` and bound snapshot metadata and copy work.
- Add `IncrementalMarkdownLimitError` for session limit classification, with existing `RangeError` compatibility and unchanged messages.
- Document application session ownership, cancellation, hydration, and recovery without automatic retries.

See [incremental documents](./docs/incremental.md) for API behavior and limits.

### DOM patches

- Retain syntax indexes across container changes with the optional `maxCodeBlockHtmlLength` cache.
- Reuse code nodes across multiple blocks, reordering, and changed parent containers within complete-document limits.
- Stage changed syntax and surrounding markup separately, with validation before live mutation and recovery after external changes.
- Reuse canonical validation for unchanged regions while counting duplicates toward the node limit.
- Reduce DOM attribute allocations and repeated ownership walks during nested patches.
- Patch ordinary descendants inside changed code blocks, presentation figures, lists, tables, and containers.
- Add explicit lifecycle update hooks for initialized scopes and `patchChildren: false` to disable ordinary descendant patches.
- Add copy-controller refresh to reset stale feedback after edits and ignore late completions from previous scope revisions.
- Bound nested snapshots with existing limits and expose `cachedNodes` and optional `patchedRegions` counters.
- Add the separate `experimental/dom` entry with `createMarkdownView()` for bounded top-level region matching.
- Preserve unchanged DOM regions and their control state, with cleanup before changed regions are removed.
- Use complete replacement for unsupported HTML or exceeded patch limits, without retaining patch snapshots.
- Close the view after lifecycle errors without automatic retries.
- Support root embed scopes and remove their pending Twitter-load listeners during cleanup.

See [DOM patches](./docs/dom-patches.md) for ownership, limits, and application integration.

### Breaking changes

- Require Node.js 22.12 or later, including CommonJS consumers.
- Upgrade sanitize-html to 2.18.1, including fixes for GHSA-jxwj-j7wr-gfrw and GHSA-g8qq-57p8-ggw5.
- Keep the string-returning API and all existing package entry points.

See [migration to version 3](./docs/migration-v3.md) before upgrading.

### Structured document results

- Added `parseDocument()` and `renderDocument()` with immutable HTML, stylesheet, diagnostic, and TOC results.
- Added used stylesheet assets, metadata and highlighting diagnostics, and direct TOC data from built-in plugins.
- Added bounded collection services for custom plugins and isolated state for nested calls.
- Preserved string output, plugin callbacks, sanitization order, and strict errors.

See [document results](./docs/document-results.md) for entry points, asset handling, diagnostics, and limits.

### Code blocks

- Pass source-preserving line layout through highlight options and retain exact copy output for source-line spans.

- Added `mark` metadata for word selections with one-based lines and Unicode code-point columns.
- Added plain, highlighted, sanitized, and fallback selections that preserve focus, diff notation, and clean copy output.
- Added global and per-block UTF-16 ranges to the highlighting plugin.

See [word highlighting](./docs/word-highlighting.md) for syntax, range limits, and precedence.

- Added a reusable presentation plugin for captions, filenames, focus ranges, and explicit diff prefixes.
- Added plain and highlighted presentation, external styles, keyboard access, and copy output that excludes removed lines.
- Kept source tokens unchanged and bounded the complete presentation output.

See [code presentation](./docs/code-presentation.md) for syntax and integration.

- Added exact fence info, immutable render contexts, and bounded metadata parsing helpers.
- Added composable parser and plugin hooks around the final code renderer, before sanitization.
- Added per-block highlighting options, token/line/wrapper decorators, and displayed line offsets.
- Kept metadata parsing outside default and selective parser bundles.
- Added consumer, sanitizer, copy, and demo checks for these APIs.

See [code-block APIs](./docs/code-blocks.md) for syntax, hook order, and limits.

### Added

- The highlight plugin forwards `styleMode: "class"` for output with a shared stylesheet.
- `lpm run bench:efficiency` measures startup, heap, and output for representative Markdown fixtures.

- Per-example checks for all 652 CommonMark 0.31.2 fixtures in the main and CommonMark entries.
- Explicit expected output for the four autolinks that the URL policy blocks.
- Named character references from WHATWG and additional adversarial checks for the new parser paths.
- Typed highlighting limits, per-block diff options, and error diagnostics.
- Explicit `HighlightOptions` annotations now use grammar, token, and theme type parameters. Direct plugin calls infer these types.
- `errorPolicy: "plain"` preserves escaped source when highlighting fails. The default remains `"throw"`.
- `injectStyles: false` supports a separate theme stylesheet in Markdown integrations.
- Built-package integration tests cover ESM, CommonJS, strict TypeScript, sanitization, and browser initializers.
- Copy-code initialization accepts an `onError` callback for clipboard failures.

### Fixed

- GFM tables accept continuation rows without pipes and omit empty table bodies.
- GFM strikethrough supports one or two tildes and rejects longer delimiter runs.
- GFM email autolinks preserve explicit Markdown link destinations. The default renderer applies the GFM raw HTML tag filter.
- Added all 28 normative GFM extension examples, with explicit expectations for the three XMPP URL-policy differences.
- Preserved all 648 CommonMark matches and the four existing CommonMark URL restrictions.

- Plain inline text avoids link indexes, and inputs without emphasis avoid delimiter-list allocation.

- CommonMark compatibility increases from the corrected 314-example baseline to 648 matching examples, without baseline regressions.
- The fixture harness expands the specification's visible tab markers before parsing and comparison.
- Tabs use four-column indentation. Fenced and indented code retain content boundaries and final newlines.
- Lists preserve marker changes, continuation indentation, empty items, nesting, and tight versus loose rendering.
- Blockquotes support lazy paragraph continuation. Setext headings support multiple lines.
- Emphasis uses delimiter runs, Unicode flanking rules, and the rule of three.
- Links and references support nested labels, multiline definitions, decoded destinations, titles, and image descriptions.
- HTML blocks follow their distinct termination rules. Inline HTML requires valid tag syntax.
- Entity decoding preserves the HTML and URL security policies.
- Language names and aliases use the same normalization as neo.highlight.
- Tabs separate fenced-code language identifiers from metadata.
- Highlight metadata counts CRLF and bare CR lines in caller-provided tokens.
- Copy buttons preserve highlighted line breaks and omit line numbers and diff markers.
- Copy cleanup removes label timers and ignores pending clipboard results.
- The structural sanitizer always rejects `xmp`, including custom allowlists, to mitigate GHSA-jxwj-j7wr-gfrw.

### Compatibility notes

- `CodeToken.text` now includes the final newline for nonempty parsed code blocks. Renderer callbacks, diagnostics, highlighting, and copy controls receive it.
- Corrected emphasis nesting, list structure, URL encoding, and image descriptions can change rendered output and token trees.
- Raw fence metadata remains available in `CodeToken.meta`. The language identifier receives Markdown escape and entity decoding.
- See [compatibility and limits](./docs/compatibility.md) for intentional URL restrictions and coverage.

## [2.0.0] - 2026-08-25

### Security

- The `render()` method rejects raw HTML tokens when `allowHtml` is `false`.
- UGC mode limits Markdown input to 1,000,000 UTF-16 code units.
- The `maxInputLength` option sets a smaller limit for any parser.
- Embed consent output no longer contains inline event handlers.
- Consent payloads describe known providers and cannot inject arbitrary HTML.
- `allowStyle: true` permits only non-layout properties with restricted values.
- Inline formatting now has a hard nesting limit, which prevents stack exhaustion on small crafted inputs.
- `render()` rejects malformed, cyclic, and over-depth runtime token graphs before HTML generation.
- The sanitizer removes reserved embed activation markers from user HTML while preserving trusted plugin embeds.
- Sanitized links that open a new browsing context enforce `noopener noreferrer` and remove `opener`.
- Safe-link handling classifies browser-special slash and backslash authorities as external.
- CodeSandbox embeds use a reduced iframe capability policy by default.
- CodePen embeds use a least-privilege iframe sandbox.

### Performance

- Link parsing now scans brackets and destinations in linear time.
- Optionless `parse()` calls reuse one lazy parser in the main, sanitized, CommonMark, and GFM entries.
- Table detection avoids backtracking on long pipe-heavy lines.
- The main and `/core` entries no longer load `sanitize-html`.
- The bundle gate now includes all production dependencies in its measurements.
- Emphasis, deletion, code-span, and inline-HTML parsing now use linear delimiter and terminator indexes.
- TOC and copy-code transforms avoid whole-suffix regular-expression rescans.
- Repeated invalid inline syntax is coalesced into bounded text-token counts.
- Safe-link base URLs and structural sanitizer options are compiled once per parser.
- React Tweet embeds share one readiness poll, and eager Vimeo embeds skip intersection observers.
- Adversarial scaling tests cover every fixed denial-of-service input with hard process timeouts.

### Added

- The `/sanitized` entry provides the built-in structural HTML sanitizer.
- The `sanitizer` option accepts a custom sanitizer provider.
- CommonMark URI and email angle autolinks now parse before raw HTML.
- The `initializeEmbeds()` client initializer activates consent, Gist, and Twitter output.
- GitHub Actions tests Node.js 18 and 26 with a frozen LPM lockfile and a vulnerability gate.
- CommonMark tests lock the exact passing example numbers.
- React embed tests cover lazy loading, script reuse, and cleanup.
- Adversarial scaling tests run in child processes with hard execution limits.
- Exported `escapeHtml()` for safe custom renderer output.

### Changed

- Import from `/sanitized` to use `allowHtml: true` with `sanitize: true`.
- The package version is now `2.0.0` because the current API changes require a major release.
- Gist output stays inert until `initializeEmbeds()` creates an isolated frame.
- Development builds use esbuild 0.28.2, including the version used by tsup.
- The sanitized entry pins `sanitize-html` 2.17.5 for Node.js 18 compatibility.

### Fixed

- Code spans now apply the CommonMark rules for spaces and line endings.
- Link destinations stop at their matching parenthesis instead of consuming later text.
- Auto-embed matching now parses complete URLs and checks exact provider hostnames and paths.

## [1.2.1] - 2026-03-22

### Fixed

- **Sanitizer runs before plugin HTML transforms** — Plugins like copy-code inject trusted HTML (`<script>`, `<button>`) that must not be stripped. Sanitization now processes user-provided HTML first, then plugins apply their transforms after

### Changed

- **Copy-code plugin rewritten** — Now includes inline `<script>` for click-to-copy (no external JS needed), default CSS styles with hover-to-reveal, `copiedText` option for feedback text, `injectStyles` option, and proper handling of `<pre>` tags with attributes (e.g., from highlight plugin)

## [1.2.0] - 2026-03-21

### Fixed

- **[CRITICAL] HTML sanitization now works** — `sanitize: true` with `allowHtml: true` now runs a server-side HTML sanitizer (no DOM dependency). Strips dangerous tags (`<script>`, `<iframe>`, `<style>`, etc.), event handlers (`onclick`, `onerror`), and dangerous URL protocols (`javascript:`, `data:`). Default allowlist is GitHub README-compatible
- **[CRITICAL] `renderer` option now works** — Custom renderer methods passed via `options.renderer` are applied to the `HtmlRenderer` instance. Plugin overrides take precedence over user overrides
- **[HIGH] `gfm` option now works** — Tables, strikethrough (`~~text~~`), and autolinks are now gated on `gfm: true`. When `gfm: false`, strict CommonMark parsing is used
- **[HIGH] `breaks` option now works** — When `breaks: true`, bare newlines produce `<br>` tags (GFM-style line breaks)

### Added

- **Built-in HTML sanitizer** (`src/core/sanitizer.ts`) — Server-side, regex-based, zero DOM dependencies. Works in Node.js, Deno, Bun, and edge runtimes
- **`allowedTags`** option — Extend default allowed tags when `sanitize: true` (always-blocked tags like `<script>` cannot be overridden)
- **`allowedAttributes`** option — Per-tag attribute allowlist (`Record<string, string[]>`) extending defaults
- **`allowStyle`** option — Opt-in for inline `style` attributes (default: `false`)
- **`safeLinks`** option — Add `rel="nofollow noopener noreferrer"` and `target="_blank"` to external links. Supports `baseUrl` for resolving relative links and images
- **`ugc`** shorthand — Enables `sanitize + safeLinks + allowHtml: false` in one option for safe rendering of user-generated content
- **`lazyImages`** option — Adds `loading="lazy"` to all rendered images (default: `true`)
- **`blocks`** option — Tree-shakeable block selection. Import individual rules from `@lpm.dev/neo.markdown/blocks` and pass only the ones you need
- **New embed providers** — CodeSandbox, CodePen, GitHub Gist, and Loom support in the embed plugin (directive syntax + auto-embed)
- **Production-quality embed output** — YouTube uses `youtube-nocookie.com` (privacy), Vimeo adds `?dnt=1`, Tweet adds `data-dnt="true"`. All embeds have responsive 16:9 containers, `loading="lazy"`, and accessible titles
- **GDPR consent mode** for embeds — `consent: true` renders a placeholder button instead of the iframe; clicking loads the embed
- **React embed components** (`@lpm.dev/neo.markdown/plugins/embeds/react`) — `<YouTube>`, `<Vimeo>`, `<Tweet>`, `<CodeSandbox>`, `<CodePen>`, `<Loom>` with IntersectionObserver lazy loading, script deduplication (Tweet), dark mode support
- **Highlight plugin contrast validation** — Pass `validateThemeContrast` from neo.highlight to get dev-mode warnings for WCAG AA failures
- **Unknown language warnings** — Dev-mode `console.warn` when a code block specifies an unregistered language
- **Exported sanitizer defaults** — `DEFAULT_ALLOWED_TAGS`, `DEFAULT_ALLOWED_ATTRIBUTES` available for inspection and extension
- Individual block rules exported from `@lpm.dev/neo.markdown/blocks`: `code`, `indentedCode`, `heading`, `setextHeading`, `hr`, `table`, `blockquote`, `list`, `html`, `paragraph`, `allBlockRules`
- Sub-path export: `/plugins/embeds/react`
- 471 tests (up from 306)

### Changed

- **`allowedAttributes` type** changed from `string[]` to `Record<string, string[]>` for per-tag control
- **Embed plugin** — YouTube defaults to privacy-enhanced mode (`youtube-nocookie.com`), Vimeo adds DNT, Tweet adds `data-dnt="true"`, all use responsive containers
- **`EmbedOptions`** interface expanded — `vimeo` and `twitter` accept option objects, new `codesandbox`, `codepen`, `gist`, `loom`, `consent`, `consentMessage`, `responsive` options
- React added as optional peer dependency (for embed React components only)
- `tsconfig.json` updated with `"jsx": "react-jsx"` and DOM lib

## [1.1.0] - 2026-03-21

### Added

- **Plugin system** — Extend the parser with `plugins: [...]` option. Plugins are plain functions `(builder) => void` with a clean builder API
- **PluginBuilder API** — `addBlockRule()`, `addInlineRule()`, `setRenderer()`, `addTokenTransform()`, `addHtmlTransform()`, `renderInline()`, `renderBlock()`
- **Block rules** — Custom block-level tokenization with numeric priority or positional constraints (`before:paragraph`, `after:code`)
- **Inline rules** — Custom inline tokenization with `triggerChars` for char-code fast-path optimization
- **Highlight plugin** (`@lpm.dev/neo.markdown/plugins/highlight`) — Syntax highlighting via `@lpm.dev/neo.highlight`. Pass `tokenize`, `renderToHTML`, `getThemeStylesheet` directly
- **Embed plugin** (`@lpm.dev/neo.markdown/plugins/embeds`) — YouTube, Vimeo, Twitter/X embeds via directive syntax (`::youtube[id]`, `::vimeo[id]`, `::tweet[id]`)
- **TOC plugin** (`@lpm.dev/neo.markdown/plugins/toc`) — Heading anchors with slugified IDs, anchor links, duplicate heading support, `onToc` callback for TOC extraction
- **Copy-code plugin** (`@lpm.dev/neo.markdown/plugins/copy-code`) — Copy-to-clipboard button on `<pre>` code blocks
- **Directive token type** — New `DirectiveToken` for custom block-level content
- **`CodeToken.meta`** — Fence info strings now split into `lang` and `meta`
- Sub-path exports: `/plugins/highlight`, `/plugins/embeds`, `/plugins/toc`, `/plugins/copy-code`
- 306 tests (up from 202)

### Changed

- **Tokenizer refactored** — Hardcoded chain converted to ordered rule array with priorities
- **Inline tokenizer refactored** — Custom inline rules integrate into char-code fast-path
- **Renderer extended** — `directive()` method, `applyOverrides()` for plugin overrides
- **README rewritten** — Plugin docs, shipped plugins reference, PluginBuilder API, rehype migration guide

## [0.1.0] - 2026-03-09

### Added

- **`parse(markdown, options?)`** — Parse markdown string to HTML
- **`createParser(options?)`** — Create a reusable parser instance with `parser.parse()`
- **`HtmlRenderer`** — Customizable HTML renderer
- **Block elements** — headings, paragraphs, blockquotes, lists (ordered/unordered), code blocks, horizontal rules, tables (GFM), task lists (GFM)
- **Inline elements** — bold, italic, strikethrough, code spans, links, images, autolinks, hard line breaks
- **Presets** — CommonMark-compatible via `@lpm.dev/neo.markdown/commonmark`, GFM (GitHub Flavored Markdown) via `@lpm.dev/neo.markdown/gfm`
- **XSS protection** — HTML is escaped by default; `allowHtml: true` opt-in for trusted content
- Sub-path exports: `/core`, `/blocks`, `/inline`, `/commonmark`, `/gfm`
- Zero runtime dependencies
- ESM + CJS dual output with full TypeScript declaration files
- Source maps for debugging
- 178 tests across headings, paragraphs, emphasis, code, lists, links, tables, and more
