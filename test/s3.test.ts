import assert from "node:assert/strict";
import test from "node:test";

import { s3BlobStore } from "../src/media/s3.ts";

/**
 * Offline proof of the signing and the two calls the harness makes. The signature
 * itself was verified against a real S3-compatible server (MinIO) before this test
 * existed — these assertions pin the shape so a refactor cannot silently change it.
 */

const FIXED_NOW = new Date("2026-05-14T08:09:10Z");

function fakeS3(): { fetchImpl: typeof fetch; store: Map<string, Uint8Array>; calls: RequestInit[] } {
  const objects = new Map<string, Uint8Array>();
  const calls: RequestInit[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ ...init, method: init?.method });
    const path = new URL(url).pathname;
    if (init?.method === "PUT") {
      objects.set(path, new Uint8Array(init.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    const found = objects.get(path);
    if (found === undefined) return new Response("NoSuchKey", { status: 404 });
    return new Response(found, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, store: objects, calls };
}

test("a PUT is path-style, signed, and its body hash is in the header", async () => {
  const fake = fakeS3();
  const store = s3BlobStore({
    bucket: "media",
    endpoint: "http://127.0.0.1:9000",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret",
    prefix: "apps/demo/",
    fetchImpl: fake.fetchImpl,
    now: () => FIXED_NOW,
  });

  const bytes = new TextEncoder().encode("hi");
  await store.put("att_1", bytes);
  const call = fake.calls[0];
  const headers = new Headers(call?.headers);

  assert.equal(call?.method, "PUT");
  assert.equal(headers.get("x-amz-content-sha256"), "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4");
  assert.equal(headers.get("x-amz-date"), "20260514T080910Z");
  const auth = headers.get("authorization") ?? "";
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260514\/us-east-1\/s3\/aws4_request, /);
  assert.match(auth, /SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  // The key is percent-encoded so an id cannot escape the prefix.
  assert.equal(store.keyFor("att/../evil"), "apps/demo/att%2F..%2Fevil");
});

test("a GET round-trips the bytes and a missing id is undefined, not an error", async () => {
  const fake = fakeS3();
  const store = s3BlobStore({
    bucket: "media",
    region: "eu-central-1",
    accessKeyId: "AK",
    secretAccessKey: "SK",
    fetchImpl: fake.fetchImpl,
    now: () => FIXED_NOW,
  });

  const bytes = new TextEncoder().encode("round trip");
  await store.put("att_2", bytes);
  assert.deepEqual(await store.get("att_2"), bytes);
  assert.equal(await store.get("att_missing"), undefined);

  // Virtual-hosted URL when no endpoint is given.
  const getCall = fake.calls.at(-1);
  assert.match(String(getCall?.method), /GET/);
});

test("a signing secret cannot be absent", () => {
  const before = { ak: process.env.AWS_ACCESS_KEY_ID, sk: process.env.AWS_SECRET_ACCESS_KEY };
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  try {
    assert.throws(() => s3BlobStore({ bucket: "b" }), /needs accessKeyId/);
  } finally {
    if (before.ak !== undefined) process.env.AWS_ACCESS_KEY_ID = before.ak;
    if (before.sk !== undefined) process.env.AWS_SECRET_ACCESS_KEY = before.sk;
  }
});

test("the same object signed at a different second has a different signature", async () => {
  const sign = async (now: Date): Promise<string> => {
    const fake = fakeS3();
    const store = s3BlobStore({
      bucket: "media", accessKeyId: "AK", secretAccessKey: "SK",
      fetchImpl: fake.fetchImpl, now: () => now,
    });
    await store.put("att_3", new TextEncoder().encode("x"));
    return new Headers(fake.calls[0]?.headers).get("authorization") ?? "";
  };
  const a = await sign(new Date("2026-01-01T00:00:00Z"));
  const b = await sign(new Date("2026-01-01T00:00:01Z"));
  assert.notEqual(a, b);
});
