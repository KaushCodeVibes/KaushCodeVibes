/**
 * Centralized GitHub App Webhook Receiver (Cloudflare Worker)
 *
 * Architecture:
 *   GitHub Account (all existing & future repos)
 *     -> GitHub App webhook (HMAC-SHA256 signed)
 *     -> This Cloudflare Worker
 *     -> Short-lived installation token restricted to profile repo only
 *     -> POST /repos/KaushCodeVibes/KaushCodeVibes/dispatches (contribution_update)
 *     -> Profile Repo GitHub Actions (.github/workflows/snake.yml)
 *     -> Platane/snk eating SVGs published to `output` branch
 *
 * Required Cloudflare Worker secrets (configure via `wrangler secret put`):
 *   - GITHUB_APP_ID
 *   - GITHUB_APP_PRIVATE_KEY  (PKCS#1 `BEGIN RSA PRIVATE KEY` or PKCS#8 `BEGIN PRIVATE KEY`)
 *   - GITHUB_WEBHOOK_SECRET
 *
 * Zero external dependencies — uses standard Web Crypto API and fetch().
 */

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const DEFAULT_ALLOWED_OWNER = "KaushCodeVibes";
const DEFAULT_PROFILE_REPO = "KaushCodeVibes";
const DEFAULT_DISPATCH_EVENT_TYPE = "contribution_update";
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const ZERO_SHA = "0000000000000000000000000000000000000000";

// Best-effort per-isolate delivery deduplication cache ONLY.
// Cloudflare Workers do not share memory across isolates or restarts, so this
// is NOT guaranteed global deduplication. Real overlap/duplicate protection is
// enforced downstream by GitHub Actions concurrency controls.
const MAX_SEEN_DELIVERIES = 500;
const DELIVERY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const seenDeliveries = new Map();

// Strict contribution-related event and action allowlist.
const ALLOWED_EVENT_ACTIONS = {
  push: null, // validated separately (non-deleted ref, loop checks)
  pull_request: new Set(["opened", "reopened", "closed", "synchronize", "ready_for_review"]),
  pull_request_review: new Set(["submitted"]),
  issues: new Set(["opened", "reopened", "closed"]),
  discussion: new Set(["created", "reopened", "answered", "closed"]),
};

const encoder = new TextEncoder();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToBytes(b64) {
  const clean = b64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hexToBytes(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ASN.1 DER helper: wrap GitHub's PKCS#1 RSA private key into PKCS#8 for Web Crypto
// ---------------------------------------------------------------------------

function derLength(len) {
  if (len < 0x80) return Uint8Array.of(len);
  const parts = [];
  let n = len;
  while (n > 0) {
    parts.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | parts.length, ...parts);
}

function derWrap(tag, content) {
  const lenBytes = derLength(content.length);
  const out = new Uint8Array(1 + lenBytes.length + content.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(content, 1 + lenBytes.length);
  return out;
}

export function pkcs1ToPkcs8(pkcs1Der) {
  // RFC 5208 PrivateKeyInfo wrapping RSAPrivateKey with rsaEncryption OID (1.2.840.113549.1.1.1)
  const version = Uint8Array.of(0x02, 0x01, 0x00); // INTEGER 0
  const rsaAlgId = Uint8Array.of(
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  );
  const privateKeyOctet = derWrap(0x04, pkcs1Der);
  const inner = new Uint8Array(version.length + rsaAlgId.length + privateKeyOctet.length);
  inner.set(version, 0);
  inner.set(rsaAlgId, version.length);
  inner.set(privateKeyOctet, version.length + rsaAlgId.length);
  return derWrap(0x30, inner);
}

export function parsePrivateKeyToPkcs8(rawPem) {
  const normalized = String(rawPem || "").replace(/\\n/g, "\n").trim();
  const pkcs8Match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(normalized);
  if (pkcs8Match) {
    return base64ToBytes(pkcs8Match[1]);
  }
  const pkcs1Match = /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/.exec(normalized);
  if (pkcs1Match) {
    return pkcs1ToPkcs8(base64ToBytes(pkcs1Match[1]));
  }
  throw new Error("Unsupported private key format (expected PKCS#8 or PKCS#1 PEM).");
}

// ---------------------------------------------------------------------------
// GitHub Webhook Signature Verification (HMAC-SHA256 via Web Crypto)
// ---------------------------------------------------------------------------

export async function verifyWebhookSignature(rawBodyBytes, signatureHeader, secret) {
  if (!signatureHeader || !secret || typeof signatureHeader !== "string") {
    return false;
  }
  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) {
    return false;
  }
  const sigHex = signatureHeader.slice(prefix.length).trim();
  if (sigHex.length !== 64) {
    return false;
  }
  const sigBytes = hexToBytes(sigHex);
  if (!sigBytes) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  // crypto.subtle.verify performs a constant-time MAC check
  return crypto.subtle.verify("HMAC", key, sigBytes, rawBodyBytes);
}

// ---------------------------------------------------------------------------
// GitHub App JWT (RS256)
// ---------------------------------------------------------------------------

export async function createAppJwt(appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000)) {
  if (!appId || !privateKeyPem) {
    throw new Error("Missing GitHub App ID or private key.");
  }
  const headerB64 = bytesToBase64Url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  // Backdate iat by 60s for clock skew; exp = +9 min (strictly <= GitHub's 10-min cap)
  const payloadB64 = bytesToBase64Url(
    encoder.encode(
      JSON.stringify({
        iat: nowSec - 60,
        exp: nowSec + 540,
        iss: String(appId).trim(),
      }),
    ),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const pkcs8Der = parsePrivateKeyToPkcs8(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, encoder.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

// ---------------------------------------------------------------------------
// Best-effort per-isolate delivery deduplication cache
// ---------------------------------------------------------------------------

function pruneDeliveries(cache, nowMs) {
  for (const [id, ts] of cache.entries()) {
    if (nowMs - ts > DELIVERY_TTL_MS) {
      cache.delete(id);
    }
  }
  while (cache.size > MAX_SEEN_DELIVERIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

// ---------------------------------------------------------------------------
// Event Relevance, Ownership, and Loop-Prevention Evaluator
// ---------------------------------------------------------------------------

function extractCommitSha(event, payload) {
  if (event === "push") {
    return typeof payload.after === "string" ? payload.after : null;
  }
  if (event === "pull_request") {
    return payload.pull_request?.merge_commit_sha || payload.pull_request?.head?.sha || null;
  }
  if (event === "pull_request_review") {
    return payload.review?.commit_id || payload.pull_request?.head?.sha || null;
  }
  return null;
}

export function evaluateEvent(event, payload, config) {
  if (!payload || typeof payload !== "object") {
    return { status: 400, dispatch: false, reason: "invalid_payload" };
  }

  if (event === "ping") {
    return { status: 200, dispatch: false, reason: "ping" };
  }

  if (!Object.prototype.hasOwnProperty.call(ALLOWED_EVENT_ACTIONS, event)) {
    return { status: 200, dispatch: false, reason: "unsupported_event" };
  }

  // Filter bot-generated events (e.g., github-actions[bot], dependabot[bot])
  const senderType = payload.sender?.type;
  const senderLogin = String(payload.sender?.login || "").toLowerCase();
  if (senderType === "Bot" || senderLogin.endsWith("[bot]")) {
    return { status: 200, dispatch: false, reason: "bot_sender" };
  }

  // Validate repository ownership (automatically covers existing AND future repos under allowedOwner)
  const repo = payload.repository;
  const ownerLogin = String(repo?.owner?.login || "");
  const repoName = String(repo?.name || "");
  if (!ownerLogin || !repoName) {
    return { status: 400, dispatch: false, reason: "missing_repository" };
  }
  if (ownerLogin.toLowerCase() !== config.allowedOwner.toLowerCase()) {
    return { status: 403, dispatch: false, reason: "unauthorized_owner" };
  }

  // Validate event-specific rules
  if (event === "push") {
    const ref = String(payload.ref || "");
    if (payload.deleted === true || payload.after === ZERO_SHA) {
      return { status: 200, dispatch: false, reason: "deleted_ref_push" };
    }
    // Prevent infinite webhook loops on the profile repository
    if (repoName.toLowerCase() === config.profileRepo.toLowerCase()) {
      if (ref === "refs/heads/output") {
        return { status: 200, dispatch: false, reason: "profile_output_branch" };
      }
      if (ref === "refs/heads/main") {
        return { status: 200, dispatch: false, reason: "profile_main_branch_direct_trigger" };
      }
    }
  } else {
    const allowedActions = ALLOWED_EVENT_ACTIONS[event];
    const action = String(payload.action || "");
    if (!allowedActions.has(action)) {
      return { status: 200, dispatch: false, reason: "irrelevant_action" };
    }
  }

  const installationId = payload.installation?.id;
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return { status: 400, dispatch: false, reason: "missing_installation_id" };
  }

  return {
    status: 200,
    dispatch: true,
    installationId,
    metadata: {
      repository: `${ownerLogin}/${repoName}`,
      event,
      action: typeof payload.action === "string" ? payload.action : null,
      ref: typeof payload.ref === "string" ? payload.ref : null,
      sha: extractCommitSha(event, payload),
    },
  };
}

// ---------------------------------------------------------------------------
// GitHub App API Calls (Scoped Token + repository_dispatch)
// ---------------------------------------------------------------------------

async function createInstallationToken(fetchImpl, appJwt, installationId, profileRepo) {
  const url = `${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${appJwt}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "Content-Type": "application/json",
      "User-Agent": "KaushCodeVibes-Snake-Webhook/1.0",
    },
    // Restrict short-lived token strictly to the profile repository and minimal dispatch permission
    body: JSON.stringify({
      repositories: [profileRepo],
      permissions: {
        contents: "write",
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`installation_token_http_${res.status}`);
  }
  const data = await res.json();
  if (!data?.token || typeof data.token !== "string") {
    throw new Error("installation_token_missing");
  }
  return data.token;
}

async function sendRepositoryDispatch(fetchImpl, installationToken, config, clientPayload) {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(config.allowedOwner)}/${encodeURIComponent(config.profileRepo)}/dispatches`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${installationToken}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "Content-Type": "application/json",
      "User-Agent": "KaushCodeVibes-Snake-Webhook/1.0",
    },
    body: JSON.stringify({
      event_type: config.dispatchEventType,
      client_payload: clientPayload,
    }),
  });

  if (res.status !== 204) {
    throw new Error(`dispatch_http_${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// Worker Request Handler Factory (testable with injected fetch & cache)
// ---------------------------------------------------------------------------

export function createWebhookHandler({
  fetchImpl = fetch,
  deliveryCache = seenDeliveries,
  nowFn = () => Date.now(),
} = {}) {
  return async function handleRequest(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && pathname === "/health") {
      return jsonResponse({ ok: true, service: "kaushcodevibes-snake-webhook" }, 200);
    }

    if (pathname !== "/" && pathname !== "/webhook") {
      return jsonResponse({ ok: false, error: "not_found" }, 404);
    }

    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
    }

    const appId = env?.GITHUB_APP_ID;
    const privateKey = env?.GITHUB_APP_PRIVATE_KEY;
    const webhookSecret = env?.GITHUB_WEBHOOK_SECRET;
    if (!appId || !privateKey || !webhookSecret) {
      return jsonResponse({ ok: false, error: "server_misconfigured" }, 500);
    }

    const config = {
      allowedOwner: env?.ALLOWED_OWNER || DEFAULT_ALLOWED_OWNER,
      profileRepo: env?.PROFILE_REPO || DEFAULT_PROFILE_REPO,
      dispatchEventType: env?.DISPATCH_EVENT_TYPE || DEFAULT_DISPATCH_EVENT_TYPE,
    };

    const rawBuf = new Uint8Array(await request.arrayBuffer());
    if (rawBuf.byteLength > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
    }

    const sigHeader = request.headers.get("X-Hub-Signature-256") || "";
    const sigValid = await verifyWebhookSignature(rawBuf, sigHeader, webhookSecret);
    if (!sigValid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const event = (request.headers.get("X-GitHub-Event") || "").trim();
    const deliveryId = (request.headers.get("X-GitHub-Delivery") || "").trim();
    if (!event || !deliveryId) {
      return jsonResponse({ ok: false, error: "missing_github_headers" }, 400);
    }

    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBuf));
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    // Best-effort per-isolate duplicate delivery suppression
    const nowMs = nowFn();
    pruneDeliveries(deliveryCache, nowMs);
    if (deliveryCache.has(deliveryId)) {
      return jsonResponse({ ok: true, ignored: true, reason: "duplicate_delivery", delivery_id: deliveryId }, 200);
    }

    const decision = evaluateEvent(event, payload, config);
    if (!decision.dispatch) {
      return jsonResponse(
        { ok: decision.status < 400, ignored: decision.status < 400, reason: decision.reason },
        decision.status,
      );
    }

    const clientPayload = {
      ...decision.metadata,
      delivery_id: deliveryId,
    };

    try {
      const appJwt = await createAppJwt(appId, privateKey, Math.floor(nowMs / 1000));
      const installToken = await createInstallationToken(
        fetchImpl,
        appJwt,
        decision.installationId,
        config.profileRepo,
      );
      await sendRepositoryDispatch(fetchImpl, installToken, config, clientPayload);
      // Record delivery only after dispatch succeeds so transient upstream failures can retry
      deliveryCache.set(deliveryId, nowMs);
      pruneDeliveries(deliveryCache, nowMs);
      return jsonResponse({ ok: true, dispatched: true, delivery_id: deliveryId }, 202);
    } catch (err) {
      // Never log or expose secret material, JWTs, tokens, or raw upstream bodies
      const code = err instanceof Error && /^(installation_token_|dispatch_)/.test(err.message)
        ? err.message
        : "dispatch_failed";
      console.error("Webhook dispatch error:", code);
      return jsonResponse({ ok: false, error: "upstream_dispatch_failed", code }, 502);
    }
  };
}

export default {
  fetch: createWebhookHandler(),
};
