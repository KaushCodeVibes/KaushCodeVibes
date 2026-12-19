#!/usr/bin/env node
/**
 * Local unit & integration tests for the Cloudflare Worker GitHub App webhook receiver.
 *
 * Uses ephemeral RSA-2048 keys generated in memory via node:crypto and mocked
 * GitHub API responses — zero real credentials, zero network calls.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createAppJwt,
  createWebhookHandler,
  verifyWebhookSignature,
} from "../worker/index.js";

const TEST_APP_ID = "123456";
const TEST_INSTALLATION_ID = 987654;
const TEST_WEBHOOK_SECRET = "local-unit-test-webhook-secret-not-real";
const TEST_INSTALL_TOKEN = "ghs_mocked_installation_token_value";
const ZERO_SHA = "0000000000000000000000000000000000000000";

// Ephemeral RSA-2048 keypair generated strictly for local testing
const { publicKey: TEST_PUB_KEY, privateKey: TEST_PRIV_KEY } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const TEST_PKCS1_PEM = TEST_PRIV_KEY.export({ type: "pkcs1", format: "pem" }).toString();
const TEST_PKCS8_PEM = TEST_PRIV_KEY.export({ type: "pkcs8", format: "pem" }).toString();
const TEST_PKCS1_ESCAPED = TEST_PKCS1_PEM.replace(/\n/g, "\\n");

function baseEnv(overrides = {}) {
  return {
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_PRIVATE_KEY: TEST_PKCS1_PEM,
    GITHUB_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    ALLOWED_OWNER: "KaushCodeVibes",
    PROFILE_REPO: "KaushCodeVibes",
    DISPATCH_EVENT_TYPE: "contribution_update",
    ...overrides,
  };
}

function signBody(bodyStr, secret = TEST_WEBHOOK_SECRET) {
  const hmac = crypto.createHmac("sha256", secret).update(bodyStr, "utf8").digest("hex");
  return `sha256=${hmac}`;
}

function makeWebhookRequest({
  url = "https://snake-webhook.example.workers.dev/webhook",
  method = "POST",
  event = "push",
  delivery = `deliv-${Math.random().toString(36).slice(2)}`,
  body = {},
  rawBody,
  signature,
  secret = TEST_WEBHOOK_SECRET,
  headers = {},
} = {}) {
  const payloadStr = rawBody !== undefined ? rawBody : JSON.stringify(body);
  const reqHeaders = new Headers(headers);
  if (method === "POST") {
    if (!reqHeaders.has("Content-Type")) reqHeaders.set("Content-Type", "application/json");
    if (event !== null && !reqHeaders.has("X-GitHub-Event")) reqHeaders.set("X-GitHub-Event", event);
    if (delivery !== null && !reqHeaders.has("X-GitHub-Delivery")) reqHeaders.set("X-GitHub-Delivery", delivery);
    if (signature !== null && !reqHeaders.has("X-Hub-Signature-256")) {
      reqHeaders.set("X-Hub-Signature-256", signature !== undefined ? signature : signBody(payloadStr, secret));
    }
  }
  return new Request(url, {
    method,
    headers: reqHeaders,
    body: method === "POST" ? payloadStr : undefined,
  });
}

function pushPayload({
  owner = "KaushCodeVibes",
  repo = "KaushLeetCode",
  ref = "refs/heads/main",
  after = "abc123def4567890abc123def4567890abc123de",
  deleted = false,
  sender = { login: "KaushCodeVibes", type: "User" },
  installation = { id: TEST_INSTALLATION_ID },
} = {}) {
  return {
    ref,
    after,
    deleted,
    repository: { name: repo, owner: { login: owner } },
    sender,
    ...(installation === null ? {} : { installation }),
  };
}

function createMockFetch({
  tokenStatus = 201,
  tokenBody = { token: TEST_INSTALL_TOKEN },
  dispatchStatus = 204,
  dispatchBody = "",
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsedBody = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: parsedBody });
    if (url.includes("/access_tokens")) {
      return new Response(typeof tokenBody === "string" ? tokenBody : JSON.stringify(tokenBody), {
        status: tokenStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/dispatches")) {
      return new Response(dispatchStatus === 204 ? null : String(dispatchBody), { status: dispatchStatus });
    }
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  };
  return { calls, fetchImpl };
}

function decodeBase64UrlJson(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function assertValidAppJwt(jwt, expectedIss, expectedNowSec) {
  const parts = jwt.split(".");
  assert.equal(parts.length, 3, "JWT must have 3 dot-separated segments");
  const header = decodeBase64UrlJson(parts[0]);
  const payload = decodeBase64UrlJson(parts[1]);
  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(payload.iss, expectedIss);
  assert.equal(payload.iat, expectedNowSec - 60);
  assert.equal(payload.exp, expectedNowSec + 540);
  assert.equal(payload.exp - payload.iat, 600);

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  const signature = Buffer.from(parts[2], "base64url");
  const ok = crypto.verify("RSA-SHA256", signingInput, TEST_PUB_KEY, signature);
  assert.equal(ok, true, "JWT RS256 signature failed public-key verification");
}

// ---------------------------------------------------------------------------
// Test 1: JWT creation with PKCS#1, escaped PKCS#1, and PKCS#8 PEM keys
// ---------------------------------------------------------------------------
{
  const nowSec = 1_766_200_000;
  for (const [label, keyPem] of [
    ["PKCS#1 PEM", TEST_PKCS1_PEM],
    ["PKCS#1 escaped \\n", TEST_PKCS1_ESCAPED],
    ["PKCS#8 PEM", TEST_PKCS8_PEM],
  ]) {
    const jwt = await createAppJwt(TEST_APP_ID, keyPem, nowSec);
    assertValidAppJwt(jwt, TEST_APP_ID, nowSec);
    console.log(`[PASS] JWT RS256 creation & signature check (${label})`);
  }
}

// ---------------------------------------------------------------------------
// Test 2: Routing, methods, missing secrets, body limit, malformed JSON/headers
// ---------------------------------------------------------------------------
{
  const mock = createMockFetch();
  const handler = createWebhookHandler({ fetchImpl: mock.fetchImpl, deliveryCache: new Map() });
  const env = baseEnv();

  let res = await handler(new Request("https://snake-webhook.example.workers.dev/health"), env);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  res = await handler(makeWebhookRequest({ url: "https://snake-webhook.example.workers.dev/unknown", body: pushPayload() }), env);
  assert.equal(res.status, 404);

  res = await handler(new Request("https://snake-webhook.example.workers.dev/webhook", { method: "GET" }), env);
  assert.equal(res.status, 405);

  res = await handler(makeWebhookRequest({ body: pushPayload() }), {});
  assert.equal(res.status, 500);

  const oversized = "x".repeat(2 * 1024 * 1024 + 10);
  res = await handler(makeWebhookRequest({ rawBody: oversized }), env);
  assert.equal(res.status, 413);

  res = await handler(makeWebhookRequest({ rawBody: "{not-json", event: "push", delivery: "d-bad-json" }), env);
  assert.equal(res.status, 400);

  res = await handler(makeWebhookRequest({ body: pushPayload(), event: null }), env);
  assert.equal(res.status, 400);

  res = await handler(makeWebhookRequest({ body: pushPayload(), delivery: null }), env);
  assert.equal(res.status, 400);

  res = await handler(makeWebhookRequest({ rawBody: "null", event: "push", delivery: "d-null-json" }), env);
  assert.equal(res.status, 400);

  assert.equal(mock.calls.length, 0, "Invalid requests must never call GitHub API");
  console.log("[PASS] Routing, methods, missing secrets, body size limit, headers & JSON validation");
}

// ---------------------------------------------------------------------------
// Test 3: HMAC-SHA256 signature verification
// ---------------------------------------------------------------------------
{
  const bodyBytes = new TextEncoder().encode('{"hello":"world"}');
  assert.equal(await verifyWebhookSignature(bodyBytes, signBody('{"hello":"world"}'), TEST_WEBHOOK_SECRET), true);
  assert.equal(await verifyWebhookSignature(bodyBytes, "", TEST_WEBHOOK_SECRET), false);
  assert.equal(await verifyWebhookSignature(bodyBytes, "sha1=" + "a".repeat(40), TEST_WEBHOOK_SECRET), false);
  assert.equal(await verifyWebhookSignature(bodyBytes, "sha256=" + "z".repeat(64), TEST_WEBHOOK_SECRET), false);
  assert.equal(await verifyWebhookSignature(bodyBytes, "sha256=deadbeef", TEST_WEBHOOK_SECRET), false);
  assert.equal(await verifyWebhookSignature(bodyBytes, signBody('{"hello":"tampered"}'), TEST_WEBHOOK_SECRET), false);

  const mock = createMockFetch();
  const handler = createWebhookHandler({ fetchImpl: mock.fetchImpl, deliveryCache: new Map() });
  const env = baseEnv();

  const badRes = await handler(makeWebhookRequest({ body: pushPayload(), secret: "wrong-secret" }), env);
  assert.equal(badRes.status, 401);
  const missRes = await handler(makeWebhookRequest({ body: pushPayload(), signature: null }), env);
  assert.equal(missRes.status, 401);
  assert.equal(mock.calls.length, 0);
  console.log("[PASS] HMAC-SHA256 webhook signature enforcement (valid + missing/wrong/malformed rejected)");
}

// ---------------------------------------------------------------------------
// Test 4: Existing repo + brand-new future repo push, scoped token & dispatch payload
// ---------------------------------------------------------------------------
{
  const fixedNowMs = 1_766_200_000_000;
  const mock = createMockFetch();
  const handler = createWebhookHandler({
    fetchImpl: mock.fetchImpl,
    deliveryCache: new Map(),
    nowFn: () => fixedNowMs,
  });
  const env = baseEnv();

  // Existing repo via /webhook
  let res = await handler(
    makeWebhookRequest({
      url: "https://snake-webhook.example.workers.dev/webhook",
      delivery: "deliv-existing-1",
      body: pushPayload({ repo: "KaushLeetCode", after: "1111111111111111111111111111111111111111" }),
    }),
    env,
  );
  assert.equal(res.status, 202);
  let json = await res.json();
  assert.deepEqual(json, { ok: true, dispatched: true, delivery_id: "deliv-existing-1" });

  // Verify token mint call & strict least-privilege scope
  assert.equal(mock.calls.length, 2);
  const [tokenCall, dispatchCall] = mock.calls;
  assert.equal(tokenCall.url, `https://api.github.com/app/installations/${TEST_INSTALLATION_ID}/access_tokens`);
  assert.equal(tokenCall.method, "POST");
  assert.ok(tokenCall.headers.Authorization.startsWith("Bearer "));
  assertValidAppJwt(tokenCall.headers.Authorization.slice("Bearer ".length), TEST_APP_ID, Math.floor(fixedNowMs / 1000));
  assert.deepEqual(tokenCall.body, {
    repositories: ["KaushCodeVibes"],
    permissions: { contents: "write" },
  });

  // Verify repository_dispatch payload
  assert.equal(dispatchCall.url, "https://api.github.com/repos/KaushCodeVibes/KaushCodeVibes/dispatches");
  assert.equal(dispatchCall.method, "POST");
  assert.equal(dispatchCall.headers.Authorization, `Bearer ${TEST_INSTALL_TOKEN}`);
  assert.deepEqual(dispatchCall.body, {
    event_type: "contribution_update",
    client_payload: {
      repository: "KaushCodeVibes/KaushLeetCode",
      event: "push",
      action: null,
      ref: "refs/heads/main",
      sha: "1111111111111111111111111111111111111111",
      delivery_id: "deliv-existing-1",
    },
  });

  // Simulated brand-new future repository via `/` (no hardcoded allowlist required)
  res = await handler(
    makeWebhookRequest({
      url: "https://snake-webhook.example.workers.dev/",
      delivery: "deliv-future-repo-1",
      body: pushPayload({ repo: "BrandNewFutureRepo2027", after: "2222222222222222222222222222222222222222" }),
    }),
    env,
  );
  assert.equal(res.status, 202);
  assert.equal(mock.calls.length, 4);
  assert.equal(mock.calls[3].body.client_payload.repository, "KaushCodeVibes/BrandNewFutureRepo2027");
  // Token MUST still be scoped solely to the profile repository
  assert.deepEqual(mock.calls[2].body, {
    repositories: ["KaushCodeVibes"],
    permissions: { contents: "write" },
  });
  console.log("[PASS] Existing & future repo pushes dispatched with profile-scoped installation token");
}

// ---------------------------------------------------------------------------
// Test 5: Event/action allowlist, ownership validation, and loop prevention
// ---------------------------------------------------------------------------
{
  const mock = createMockFetch();
  const handler = createWebhookHandler({ fetchImpl: mock.fetchImpl, deliveryCache: new Map() });
  const env = baseEnv();

  // Contribution events that MUST dispatch
  const dispatchCases = [
    ["pull_request", { action: "opened", pull_request: { head: { sha: "pr1sha" } }, repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }],
    ["pull_request", { action: "closed", pull_request: { merge_commit_sha: "merge1sha", head: { sha: "pr1sha" } }, repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }],
    ["pull_request_review", { action: "submitted", review: { commit_id: "rev1sha" }, repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }],
    ["issues", { action: "opened", repository: { name: "RepoB", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }],
    ["discussion", { action: "created", repository: { name: "RepoC", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }],
    ["push", pushPayload({ repo: "KaushCodeVibes", ref: "refs/heads/feature-note" })],
  ];

  for (const [ev, body] of dispatchCases) {
    const before = mock.calls.length;
    const res = await handler(makeWebhookRequest({ event: ev, body }), env);
    assert.equal(res.status, 202, `Expected 202 for ${ev}/${body.action || body.ref}`);
    assert.equal(mock.calls.length, before + 2);
  }

  // Events that MUST be ignored (200, zero API calls)
  const ignoreCases = [
    ["ping", { zen: "Keep it logically awesome." }, "ping"],
    ["star", { action: "created", repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }, "unsupported_event"],
    ["pull_request", { action: "labeled", repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }, "irrelevant_action"],
    ["pull_request_review", { action: "dismissed", repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }, "irrelevant_action"],
    ["issues", { action: "labeled", repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }, "irrelevant_action"],
    ["discussion", { action: "edited", repository: { name: "RepoA", owner: { login: "KaushCodeVibes" } }, sender: { login: "KaushCodeVibes", type: "User" }, installation: { id: TEST_INSTALLATION_ID } }, "irrelevant_action"],
    ["push", pushPayload({ deleted: true }), "deleted_ref_push"],
    ["push", pushPayload({ after: ZERO_SHA }), "deleted_ref_push"],
    ["push", pushPayload({ repo: "KaushCodeVibes", ref: "refs/heads/output" }), "profile_output_branch"],
    ["push", pushPayload({ repo: "KaushCodeVibes", ref: "refs/heads/main" }), "profile_main_branch_direct_trigger"],
    ["push", pushPayload({ sender: { login: "github-actions[bot]", type: "Bot" } }), "bot_sender"],
    ["push", pushPayload({ sender: { login: "dependabot[bot]", type: "User" } }), "bot_sender"],
  ];

  for (const [ev, body, expectedReason] of ignoreCases) {
    const before = mock.calls.length;
    const res = await handler(makeWebhookRequest({ event: ev, body }), env);
    assert.equal(res.status, 200, `Expected 200 for ignored ${ev}/${expectedReason}`);
    const data = await res.json();
    assert.equal(data.ignored, true);
    assert.equal(data.reason, expectedReason);
    assert.equal(mock.calls.length, before, `Ignored ${expectedReason} must not trigger API calls`);
  }

  // Wrong owner (403) and missing repo/installation (400)
  const beforeErr = mock.calls.length;
  let res = await handler(makeWebhookRequest({ body: pushPayload({ owner: "someoneelse", repo: "evil" }) }), env);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).reason, "unauthorized_owner");

  res = await handler(makeWebhookRequest({ body: pushPayload({ owner: "" }) }), env);
  assert.equal(res.status, 400);

  for (const badInstall of [null, { id: 0 }, { id: -5 }, { id: "987654" }]) {
    res = await handler(makeWebhookRequest({ body: pushPayload({ installation: badInstall }) }), env);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, "missing_installation_id");
  }
  assert.equal(mock.calls.length, beforeErr);
  console.log("[PASS] Event/action allowlist, ownership (403), loop prevention (output/main/bots) verified");
}

// ---------------------------------------------------------------------------
// Test 6: Best-effort per-isolate delivery deduplication
// ---------------------------------------------------------------------------
{
  let nowMs = 1_766_200_000_000;
  const mock = createMockFetch();
  const sharedCache = new Map();
  const handlerA = createWebhookHandler({ fetchImpl: mock.fetchImpl, deliveryCache: sharedCache, nowFn: () => nowMs });
  const handlerB = createWebhookHandler({ fetchImpl: mock.fetchImpl, deliveryCache: new Map(), nowFn: () => nowMs });
  const env = baseEnv();

  let res = await handlerA(makeWebhookRequest({ delivery: "dup-1", body: pushPayload() }), env);
  assert.equal(res.status, 202);
  assert.equal(mock.calls.length, 2);

  // Duplicate in same isolate cache -> suppressed
  res = await handlerA(makeWebhookRequest({ delivery: "dup-1", body: pushPayload() }), env);
  assert.equal(res.status, 200);
  const dupJson = await res.json();
  assert.equal(dupJson.ignored, true);
  assert.equal(dupJson.reason, "duplicate_delivery");
  assert.equal(mock.calls.length, 2);

  // Different isolate cache -> still dispatches (best-effort only, not global)
  res = await handlerB(makeWebhookRequest({ delivery: "dup-1", body: pushPayload() }), env);
  assert.equal(res.status, 202);
  assert.equal(mock.calls.length, 4);

  // After TTL expires in isolate A -> accepted again
  nowMs += 11 * 60 * 1000;
  res = await handlerA(makeWebhookRequest({ delivery: "dup-1", body: pushPayload() }), env);
  assert.equal(res.status, 202);
  assert.equal(mock.calls.length, 6);
  console.log("[PASS] Best-effort per-isolate delivery deduplication & TTL expiry verified");
}

// ---------------------------------------------------------------------------
// Test 7: Upstream API failures, retry safety & zero secret leakage
// ---------------------------------------------------------------------------
{
  const originalConsoleError = console.error;
  const loggedLines = [];
  console.error = (...args) => loggedLines.push(args.join(" "));
  try {
    // 7a. Token endpoint fails with 403 and sensitive upstream body
    const failTokenMock = createMockFetch({
      tokenStatus: 403,
      tokenBody: { message: "SUPER_SECRET_UPSTREAM_LEAK" },
    });
    const cache = new Map();
    const tokenFailHandler = createWebhookHandler({ fetchImpl: failTokenMock.fetchImpl, deliveryCache: cache });
    let res = await tokenFailHandler(makeWebhookRequest({ delivery: "retry-tok-1", body: pushPayload() }), baseEnv());
    assert.equal(res.status, 502);
    let bodyText = await res.text();
    assert.ok(bodyText.includes("installation_token_http_403"));
    assert.ok(!bodyText.includes("SUPER_SECRET_UPSTREAM_LEAK"));
    assert.ok(!bodyText.includes(TEST_WEBHOOK_SECRET));
    assert.ok(!bodyText.includes("BEGIN RSA PRIVATE KEY"));
    assert.equal(cache.has("retry-tok-1"), false, "Failed delivery must NOT be cached");

    // 7b. Dispatch endpoint fails with 500
    const failDispatchMock = createMockFetch({
      dispatchStatus: 500,
      dispatchBody: "DISPATCH_INTERNAL_BODY_LEAK",
    });
    const dispatchFailHandler = createWebhookHandler({ fetchImpl: failDispatchMock.fetchImpl, deliveryCache: cache });
    res = await dispatchFailHandler(makeWebhookRequest({ delivery: "retry-disp-1", body: pushPayload() }), baseEnv());
    assert.equal(res.status, 502);
    bodyText = await res.text();
    assert.ok(bodyText.includes("dispatch_http_500"));
    assert.ok(!bodyText.includes(TEST_INSTALL_TOKEN));
    assert.ok(!bodyText.includes("DISPATCH_INTERNAL_BODY_LEAK"));
    assert.equal(cache.has("retry-disp-1"), false, "Failed dispatch must NOT be cached");

    // 7c. Retry of same delivery ID succeeds once upstream recovers
    const okMock = createMockFetch();
    const okHandler = createWebhookHandler({ fetchImpl: okMock.fetchImpl, deliveryCache: cache });
    res = await okHandler(makeWebhookRequest({ delivery: "retry-disp-1", body: pushPayload() }), baseEnv());
    assert.equal(res.status, 202);
    assert.equal(cache.has("retry-disp-1"), true);

    // 7d. Unsupported private key format returns safe 502 without leaking input
    const badKeyHandler = createWebhookHandler({ fetchImpl: okMock.fetchImpl, deliveryCache: new Map() });
    res = await badKeyHandler(
      makeWebhookRequest({ delivery: "bad-key-1", body: pushPayload() }),
      baseEnv({ GITHUB_APP_PRIVATE_KEY: "NOT_A_REAL_KEY_MATERIAL_MARKER" }),
    );
    assert.equal(res.status, 502);
    bodyText = await res.text();
    assert.ok(bodyText.includes("dispatch_failed"));
    assert.ok(!bodyText.includes("NOT_A_REAL_KEY_MATERIAL_MARKER"));

    // Confirm console.error never leaked secrets, tokens, or upstream bodies
    const allLogs = loggedLines.join("\n");
    for (const sensitive of [TEST_WEBHOOK_SECRET, TEST_INSTALL_TOKEN, "SUPER_SECRET_UPSTREAM_LEAK", "DISPATCH_INTERNAL_BODY_LEAK", "NOT_A_REAL_KEY_MATERIAL_MARKER", "BEGIN RSA PRIVATE KEY"]) {
      assert.ok(!allLogs.includes(sensitive), `Sensitive string leaked to logs: ${sensitive}`);
    }
    console.log("[PASS] Upstream failure handling (502), retry safety & zero secret/token leakage verified");
  } finally {
    console.error = originalConsoleError;
  }
}

console.log("\nALL WORKER WEBHOOK TESTS PASSED!");
