import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadAppContext } from "../src/context/appcontext.ts";
import { buildCachePlan } from "../src/context/packager.ts";

/**
 * The cross-implementation pin.
 *
 * The same app context is packed twice: here in TypeScript, and in the App Harness
 * by the App Harness's `crates/harness/src/prompt.rs`. The contract in that repo's
 * `SDK_HARNESS_CONTRACT.md` §6
 * says the bytes must be identical, because the prefix is what the provider caches:
 * a router that packs one byte differently pays full price for every request.
 *
 * A literal, not a computed value, on purpose — a test that recomputes the hash
 * accepts any change to the packer. This one fails when the packing moves, which is
 * the only way to notice that the other implementation now disagrees.
 */
const PREFIX_HASH = "9af73a0f14e6762af6647f4e7631b24544a330c4b6f0569e37aca705bd226931";
const PREFIX_TOKENS = 297;

test("the packed prefix matches the App Harness byte for byte", async () => {
  const context = await loadAppContext(fileURLToPath(new URL("./fixtures/wander/leftspin", import.meta.url)));
  // 4000 is the default the harness applies (`limits.maxUserBlockChars`).
  const plan = buildCachePlan(context, { input: "hello" }, { maxUserBlockChars: 4000 });

  assert.equal(
    plan.appPrefix.hash,
    PREFIX_HASH,
    "the packed prefix changed. That is a break with crates/harness/src/prompt.rs and a cold cache for every deployed app: update both implementations and the pin together.",
  );
  assert.equal(plan.appPrefix.tokensEst, PREFIX_TOKENS, "the token estimate changed with the packing");
});
