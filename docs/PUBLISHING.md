# Publishing `app-harness`

The repo is private and every check below is already automated; publishing is a deliberate
act, not a release train. This is the whole checklist — about ten minutes.

## 1. The name is still free

```bash
npm view app-harness version    # expect: 404 Not Found
```

If it now exists, stop and pick a name — do not publish under a name you do not control.

## 2. Version

`package.json` version is what the registry keeps forever; a version cannot be unpublished
after 72 hours. For the first public release:

- `0.2.0` is the current version; the API is honest about being pre-1.0. Breaking changes are
  allowed in `0.x` and are listed in `CHANGELOG.md`.
- **A release that changes what the journal stores bumps `SCHEMA_VERSION` in
  `src/store/sqlite.ts`, adds an entry to `MIGRATIONS`, and says so in the changelog.** A release
  that changes the packed prefix says **packing** in the changelog, because the runtime has to
  move with it (`docs/UPGRADING.md` §4). These two lines are what a consumer reads before
  upgrading; a release note without them is incomplete.
- The version is read from `package.json` at runtime (`src/version.ts`), so `app-harness --version`
  and `runs.harness_version` cannot drift from the manifest. Never type a version literal.
- Never reuse a version number, even locally: `npm pack` twice with the same version and the
  second `publish` is a `403`.

## 3. What actually goes in the tarball

```bash
npm pack --dry-run
```

Expect ~69 files and under 200 kB. The `files` field in `package.json` decides this: `dist/`
(compiled ESM plus `.d.ts`), `README.md`, `LICENSE` and `package.json`. `src/` is **not** shipped —
consumers never run the TypeScript, they import the build — and neither are `test/`, `examples/`
or `docs/`. A source map pointing at a file the package does not ship is dead weight; that is the
only reason the size ever grew.

```bash
npm pack                 # writes app-harness-0.1.0.tgz
tar -tzf app-harness-0.1.0.tgz | head -20
```

## 4. The checks that must be green, in this order

```bash
npm run typecheck        # strict, noUncheckedIndexedAccess, erasableSyntaxOnly
npm test                 # 225 tests, ~5s, no network, no live provider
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
- `engines.node` is `>=22.6`, because the journal needs `node:sqlite`. (The `>=22.18` floor only
  applies to the repo's own `.ts` sources — a published install never runs them.) Do not relax it
  to make an install work on an older Node.

## 7. Publish, then verify from an empty directory

```bash
npm publish --access public
```

```bash
cd "$(mktemp -d)"
npm init -y >/dev/null
npm i app-harness
node -e "const h = require('app-harness'); console.log(typeof h.createHarness)"   # function
npx app-harness --help
```

`require()` working from CommonJS matters: the package is ESM, and a consumer on `require`
gets it through the `exports` map. That is why this is a step and not an assumption.

Then the real smoke test — the one from the README, in a fresh app:

```bash
npx app-harness init            # writes leftspin/app.md and a tools/ example
ANTHROPIC_API_KEY=… npx app-harness run "hello"
```

## 8. After it is public

- `npm view app-harness` should show the README you expect — npm renders it at publish time,
  so a broken link in the README is a broken link on the package page forever (until the next
  version).
- 2FA on the npm account before the first publish, not after.
- Keep `@leftspin/harness` unpublished: that name was used during development and nothing
  should point at it.
