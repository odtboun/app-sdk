# Upgrading

Three things move independently, and only one of them is `npm install`:

| What | Who owns it | What an upgrade costs |
| --- | --- | --- |
| the package | you, per app | one dependency, zero transitive ones |
| the journal file on disk | you, on a volume | migrated in place when it is opened |
| the app context (`leftspin/`) | you, in your repo | nothing — it is your source, not ours |
| the App Harness (if you use it) | a separate deployment | must know about packing changes; see §4 |

## 1. The package

```bash
npm i leftspin-sdk@latest          # or a pin: leftspin-sdk@0.2.0
```

`dependencies` is `{}`, so there is nothing else to update, audit or pin. The published
artifact is `dist/` (compiled ESM + `.d.ts`), `src/` (what the source maps point at), `docs/`,
`README.md`, `LICENSE` and `package.json`.
Node `>=22.12` is required for `node:sqlite` and `require(esm)`; nothing else is.

Version policy, before 1.0:

- **patch** — fixes only, no behaviour change;
- **minor** — new options, or a behaviour that was wrong becoming right (this can break a
  caller who depended on the old shape);
- **major** — 1.0.0 and after, the normal rules.

Pin exactly in a deployed image, `^0.2.0` in an app: on `0.x` a caret already locks the minor,
so that is safe.

## 1a. The 0.4.0 rename: `app-harness` → `leftspin-sdk`

The embedded library was called `app-harness`; that name now belongs to the hosted service,
the App Harness. The library is `leftspin-sdk`, the product is the **App SDK**, and the
binary is `leftspin`.

Three lines change in an app, and nothing else does:

```diff
-import { createHarness, sqliteStore } from "app-harness";
+import { createHarness, sqliteStore } from "leftspin-sdk";
```

```diff
-  npm i app-harness
-  npx app-harness init
+  npm i leftspin-sdk
+  npx leftspin init
```

No export, option, type, error code, journal schema or prefix byte changed, so a rename is
not a re-pack: `appPrefixHash` for an unchanged context is the same and the provider cache
stays warm. Leave the old package installed for one deploy if you want a rollback path — the
two names can coexist, because they are different packages with the same API. `npm ls
app-harness` then tells you nothing imports it.

If you need to keep the old command in a script, `npx --package leftspin-sdk leftspin …` is
the same binary; there is no `app-harness` bin in this package any more.


## 2. The journal

The journal is the one thing that cannot be reinstalled. It is upgraded **in place, forward
only**, the first time a newer version opens it — inside a transaction, one schema version at
a time:

```
journal schema 1 → 2   steps gain provider_cost_micro_usd, reasoning_tokens, tool_calls;
                       runs gain harness_version
```

What that means for a journal written by an older version:

- **old rows still read**, and a field the old row never had comes back `undefined`, never `0`
  (a receipt of zero is a lie; absence is the truth);
- **new rows take the new fields** in the same file;
- **downgrading is refused**, with `journal at … was written by a newer version of this
  package`. That is deliberate: a reader that ignores a column it does not understand is how
  silent data loss starts.

So: **copy the file before upgrading a journal you care about.**

```bash
sqlite3 /data/journal.db ".backup /data/journal-0.1.bak"     # or: cp, with the app stopped
npm i leftspin-sdk@latest && restart
```

Rolling back the package afterwards means restoring that copy. There is no down-migration and
there will not be one; a down-migration is a schema for a code path nobody tests.

Every run also records `harness_version`, so after an upgrade the journal itself answers "was
this old run written by the old build?":

```sql
select harness_version, count(*) from runs group by 1;
```

## 3. Knowing what you are about to take

Read `CHANGELOG.md` before upgrading and look for two words: **journal schema** (see above) and
**packing** (see §4). Then, five minutes:

```bash
npm test                                        # 276 tests, ~6s, no network
node examples/crash-resume/demo.ts crash && node examples/crash-resume/demo.ts resume
node examples/crash-resume/demo.ts report       # must print: charges 1
```

The crash demo is the upgrade smoke test because it walks the journal end to end: write an
intent, kill the process, reopen the file, migrate it if needed, reconcile, replay. A schema
change that breaks anything breaks that.

## 4. If you also run the App Harness

The packager exists twice — `src/context/packager.ts` here and the App Harness's
`crates/harness/src/prompt.rs` there — and both must produce the same bytes for the same context.
That is pinned by the conformance fixtures in the App Harness repository's
`docs/SDK_HARNESS_CONTRACT.md` §6, and it is why "packing" is a release note you have to read:

- **an SDK release that changes packing** is a breaking change for the hashes. Upgrade the
  App Harness image in the same window, then re-upload the context:

  ```bash
  leftspin push --api https://… --app <id> --secret-key sk_…
  ```

  `push` prints the prefix it uploaded (`prefix 9af73a0f14e6762a · ~297 tokens`). A run against
  the App Harness should report the same `app_prefix_hash`; if it does not, the two implementations
  disagree and one of them is the older build.

- **drifting hashes are not a correctness bug, they are a cache bug.** Chat still answers; the
  provider just stops giving the prefix discount, and a dashboard shows two hashes for one app.
  That is the failure this whole package exists to avoid, so treat a hash mismatch as a bug,
  not a variance.

- **a release that only touches the loop** (the contract option, tool context, metrics fields)
  needs nothing from the App Harness. The App Harness packs and meters; it does not run this loop.

## 5. Upgrading a context, not the package

`leftspin/` is yours. Changing a prompt, a tool schema or the policy block changes the packed
prefix — `appPrefixHash` changes once, the cache is cold once, and that is it. Nothing here
needs a release: versions of a context belong in git (`configHash` is the commit), and the
App Harness keeps a versioned row per upload.

## 6. TL;DR for a support message

```bash
node -e "console.log(require('leftspin-sdk/package.json').version)"
sqlite3 <journal> "pragma user_version; select harness_version, count(*) from runs group by 1;"
```

Two numbers: the package version and the journal schema version. Every upgrade question starts
by comparing those two.
