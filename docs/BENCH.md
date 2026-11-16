# Measuring the cache: what `app-harness bench` does, and what it cannot

The harness's central claim is economic: a byte-stable prefix is cheaper than a prompt that
changes on every request, because the provider charges a fraction of the price for the part
it has already seen. That claim is testable, and this is how to test it on your own account
instead of trusting a number from us.

## What the bench compares

Two layouts, the same content, the same model, the same number of requests:

| layout | what it looks like |
| --- | --- |
| `harness` | the packager's order — system prompt, hot tool schemas, catalogue, policy, examples, then the volatile tail |
| `naive` | what a hand-rolled `fetch` usually produces — a timestamp or a per-request instruction first, so nothing before it can ever be cached |

The naive row is not a straw man invented for the demo: putting `Current time: …` at the top
of a system prompt is the single most common way to make a cacheable prompt uncacheable, and
it looks harmless in code review.

```bash
app-harness bench --iterations 20            # mock provider: simulated usage, exact arithmetic
OPENAI_API_KEY=… app-harness bench --live --iterations 20
```

`--live` costs real money: 2 layouts × iterations × the price of the prefix. Twenty
iterations of a 6k-token prefix on a cheap model is a few cents; on an expensive one it is
not. Start with `--iterations 5`.

## Reading the report

```
  layout     ttft p50   ttft p95   hit rate   tokens in   cache read   cost/req      per 1M req
  harness   0ms        0ms        95%        129         2499         $0.000015   $15
  naive     0ms        0ms        0%         2832        0            $0.000026   $26
```

- **hit rate** is `cache read tokens ÷ prefix tokens`, per layout. It is the number that
  proves the prefix is being reused; if it is 0 on `--live`, read the next section.
- **cache read** is what the provider says it read from cache — `usage.prompt_tokens_details.cached_tokens`
  on OpenAI-compatible APIs, `cache_read_input_tokens` on Anthropic. Never computed by us.
- **cost/req** is the sum of the per-step estimates from the price table you supplied. When the
  provider returns its own receipt, `metrics.providerCostUsd` is that number instead, and the
  two can disagree.
- with the mock provider the header says `simulated usage (mock provider)`. Those rows are
  arithmetic on the price table, not a measurement of anybody's cache.

## When a live run reports zero cache hits

Three causes, in the order they happen:

1. **The prefix is under the provider's minimum.** OpenAI will not cache a prefix shorter
   than ~1024 tokens; Anthropic's minimum is 1024 as well, and its breakpoints are explicit.
   Under the minimum the hit rate is 0 and the layout is irrelevant. Grow the prefix (more
   tool schemas, a real policy block) or stop expecting the discount.
2. **Something in the prefix changed between requests.** A timestamp, a user id, a request
   id, a randomised greeting, the order of a JSON object's keys, or a trailing space. The
   packager hashes the prefix, so the fix is to compare `metrics.appPrefixHash` across two
   runs of the same app: a differing hash with identical inputs is a bug in your prompt, not
   in the provider.
3. **Too few requests.** The first request in a sequence is a cache *write* (`cacheWriteTokens`),
   which some providers charge more for than fresh input. A one-request bench always shows a
   loss. Measure at least 5.

## The honest limits of the number

- The discount is the provider's, not ours. 50% off cached input at a 300-token prefix is
  about −40% per request; 90% at 6k tokens is where −62% comes from. Both are arithmetic on
  a price table, and neither transfers to a different provider.
- Media is not cached by anyone. An attachment changes the tail, so it never affects the
  prefix — by design, not by luck.
- TTFT is measured on the wire, so it includes your network. Compare the two rows in the same
  report; do not compare two reports from different days.
- A cache hit is not a correctness feature. It is a price. If a prompt change makes runs
  20% cheaper and 5% worse, the benchmark cannot see the 5%.

## Reproducing our README numbers

The `-42.1%` in the README is a mock-provider run of this exact bench on the `wander`
fixture, printed there so the shape of the output is visible. It is not a claim about your
provider. Run `--live` on your own prefix before you put a number in a deck.

## In production

Every run journals `cacheReadTokens`, `cacheWriteTokens`, `tokensIn`, `prefixTokensEst` and
`appPrefixHash`. Two queries are usually enough:

```sql
-- is the prefix stable? one hash per app, or the cache is dead
select app_id, count(distinct app_prefix_hash) from runs group by app_id;

-- what share of input tokens came from cache?
select sum(cache_read_tokens)::float / nullif(sum(tokens_in + cache_read_tokens), 0) from runs;
```

A second hash per app means a deploy changed the prompt; that is expected once per release
and a bug per request.
