# Publishing `leftspin-sdk`

Every check below is already automated; publishing is a deliberate act, not a release train.
This is the whole checklist — about ten minutes. The repository becomes public in the same
release window as the first npm publish.

## 1. The name is still free

```bash
npm view leftspin-sdk version    # expect: 404 Not Found
```

If it now exists, stop and pick a name — do not publish under a name you do not control.

## 2. Version

`package.json` version is what the registry keeps forever; a version cannot be unpublished
after 72 hours. For the first public release:

- `0.8.0` is the current version (0.6.0 was the first public release); the API is honest about being pre-1.0. Breaking changes are
  allowed in `0.x` and are listed in `CHANGELOG.md`.
- **A release that changes what the journal stores bumps `SCHEMA_VERSION` in
  `src/store/sqlite.ts`, adds an entry to `MIGRATIONS`, and says so in the changelog.** A release
  that changes the packed prefix says **packing** in the changelog, because the App Harness has to
  move with it (`docs/UPGRADING.md` §4). These two lines are what a consumer reads before
  upgrading; a release note without them is incomplete.
- The version is read from `package.json` at runtime (`src/version.ts`), so `leftspin --version`
  and `runs.harness_version` cannot drift from the manifest. Never type a version literal.
- Never reuse a version number, even locally: `npm pack` twice with the same version and the
  second `publish` is a `403`.

## 3. What actually goes in the tarball

```bash
npm pack --dry-run
```

Expect ~123 files and ~578 kB (the CI ceiling is 700 kB). The `files` field in `package.json`
decides this: `dist/` (compiled ESM plus `.d.ts`), `src/` (so source maps resolve and the TypeScript
is readable), `docs/` (including the README cover and loop diagram), `README.md`, `LICENSE` and
`package.json`. `test/` and `examples/` are not shipped.

```bash
npm pack                 # writes leftspin-sdk-<version>.tgz
tar -tzf leftspin-sdk-<version>.tgz | head -20
```

## 4. The checks that must be green, in this order

```bash
npm run typecheck        # strict, noUncheckedIndexedAccess, erasableSyntaxOnly
npm test                 # 292 tests, ~7s, no network, no live provider
npm run build            # dist/, for consumers who prefer compiled output
node examples/booking/run.ts "find flights from Istanbul to Lisbon"
node examples/crash-resume/demo.ts crash && node examples/crash-resume/demo.ts resume
node examples/crash-resume/demo.ts report    # must print: charges 1
```

CI runs the same list on Node 22 and 24. If CI is red, nothing else matters.

## 5. Dependencies stay empty

```bash
node -e "console.log(Object.keys(require('./package.json').dependencies ?? {}))"   # []
```

A dependency added for convenience is a supply-chain surface in every app that installs
this. The rule is in `AGENTS.md`; keep it.

## 6. Licence and metadata

- `LICENSE` is MIT, 2026, and `package.json` says `"license": "MIT"`.
- `repository`, `homepage`, `bugs` point at the public repo — update them in the same commit
  that flips the repo from private to public, or the registry links 404.
- `engines.node` is `>=22.12`, because the journal needs `node:sqlite` and CommonJS consumers need
  `require(esm)`. (The `>=22.18` floor only
  applies to the repo's own `.ts` sources — a published install never runs them.) Do not relax it
  to make an install work on an older Node.

## 7. Publish, then verify from an empty directory

```bash
npm publish --access public
```

```bash
cd "$(mktemp -d)"
npm init -y >/dev/null
npm i leftspin-sdk
node -e "const h = require('leftspin-sdk'); console.log(typeof h.createHarness)"   # function
npx leftspin --help
```

`require()` working from CommonJS matters: the package is ESM, and a consumer on `require`
gets it through the `exports` map. That is why this is a step and not an assumption.

Then the real smoke test — the one from the README, in a fresh app:

```bash
npx leftspin init               # writes leftspin/app.md and a tools/ example
ANTHROPIC_API_KEY=… npx leftspin run "hello"
```

## 8. After it is public

- `npm view leftspin-sdk` should show the README you expect — npm renders it at publish time,
  so a broken link in the README is a broken link on the package page forever (until the next
  version).
- 2FA on the npm account before the first publish, not after.
- Keep `@leftspin/harness` unpublished: that was a development name; the public package is
  `leftspin-sdk` and the hosted product is **Leftspin Cloud** (the App Harness is the engine).

## 0.6.0 — recorded pack output

```
$ npm run build && npm pack --dry-run --json
name:    leftspin-sdk
version: 0.6.0
tarball: leftspin-sdk-0.6.0.tgz
size:    559267 bytes
files:   122
top level: LICENSE, README.md, dist, docs, package.json, src
```
