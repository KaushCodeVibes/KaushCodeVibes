# Centralized GitHub App & Cloudflare Worker Setup Guide

This guide connects your GitHub account (`KaushCodeVibes`) to your profile repository (`KaushCodeVibes/KaushCodeVibes`) so **existing and future repositories** automatically regenerate your contribution snake SVGs without installing sender workflows or secrets in every repository.

```text
GitHub Account (All repositories: existing + future)
  -> GitHub App webhook (HMAC-SHA256 signed)
  -> Cloudflare Worker (worker/index.js)
  -> Short-lived installation token (scoped to KaushCodeVibes profile repo only)
  -> POST /repos/KaushCodeVibes/KaushCodeVibes/dispatches (contribution_update)
  -> GitHub Actions (.github/workflows/snake.yml)
  -> Platane/snk eating SVGs published to `output` branch
```

> [!IMPORTANT]
> Never commit `.pem`, `.key`, `.env`, or `.dev.vars` files, and never paste tokens, webhook secrets, or private keys into chat, issues, or logs.

---

## 1. Create the GitHub App

1. Sign in to GitHub as **KaushCodeVibes**.
2. Open **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**.
3. Fill in the basic fields:
   - **GitHub App name**: e.g., `kaushcodevibes-snake-sync` (must be globally unique on GitHub).
   - **Homepage URL**: `https://github.com/KaushCodeVibes/KaushCodeVibes`
   - **Webhook**:
     - Leave **Active** checked.
     - **Webhook URL**: temporarily enter `https://example.com/webhook` (you will replace this with your Cloudflare Worker URL in Step 8).
     - **Webhook secret**: generate a strong random secret locally (do not reuse a password and do not commit it):
       - **PowerShell**:
         ```powershell
         $bytes = New-Object byte[] 32
         [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
         [BitConverter]::ToString($bytes).Replace('-', '').ToLower()
         ```
       - **macOS / Linux**:
         ```bash
         openssl rand -hex 32
         ```
       Store the generated secret temporarily in your password manager so you can enter it in both GitHub (Step 1 / Step 8) and Cloudflare (Step 7).
   - **Where can this GitHub App be installed?**: select **Only on this account**.

Do **not** click **Create GitHub App** until you finish Steps 2 and 3 below.

---

## 2. Configure Repository Permissions (Least Privilege)

Under **Permissions** → **Repository permissions**, set only these permissions and leave all others as **No access**:

| Permission | Level | Why it is required |
| --- | --- | --- |
| **Contents** | **Read and write** | Required by GitHub both to subscribe to `push` events and to call `POST /repos/KaushCodeVibes/KaushCodeVibes/dispatches` (`repository_dispatch`). |
| **Metadata** | **Read-only** | Automatically enabled baseline permission for repository context. |
| **Pull requests** | **Read-only** | Required to subscribe to `pull_request` and `pull_request_review` webhook events. |
| **Issues** | **Read-only** | Required to subscribe to `issues` webhook events. |
| **Discussions** | **Read-only** | Required to subscribe to `discussion` webhook events. |

> [!NOTE]
> **How write access is restricted:** GitHub App definitions apply permissions uniformly across the installation, so **Contents: Read and write** appears on the App level because `repository_dispatch` requires it. However, `worker/index.js` **never** requests a broad token — every short-lived installation token it mints is strictly scoped to:
> ```json
> {
>   "repositories": ["KaushCodeVibes"],
>   "permissions": { "contents": "write" }
> }
> ```
> No token minted by the Worker can write to your source repositories.

Leave **Organization permissions** and **Account permissions** empty (**No access**).

---

## 3. Select Webhook Events

Under **Subscribe to events**, check **only** these five events:

- [x] **Push**
- [x] **Pull request**
- [x] **Pull request review**
- [x] **Issues**
- [x] **Discussion**

Click **Create GitHub App**.

On the new App's **General** page, record its **App ID** (numeric value near the top) for Step 7.

---

## 4. Install the App with All Repositories Access

1. In the GitHub App settings sidebar, open **Install App**.
2. Click **Install** next to **KaushCodeVibes**.
3. Select **All repositories** (this is what automatically covers **both existing and future repositories** without per-repo workflows or secrets).
4. Click **Install**.

---

## 5. Generate and Store the Private Key

1. Return to the App's **General** settings page (**Settings** → **Developer settings** → **GitHub Apps** → your App).
2. Scroll to **Private keys** and click **Generate a private key**.
3. GitHub downloads a `.pem` file (PKCS#1 format, starting with `-----BEGIN RSA PRIVATE KEY-----`).
4. Move the `.pem` file **outside** this repository (for example, into a private user folder) — `.gitignore` already ignores `*.pem` and `*.key` as a safeguard, but keeping it outside the repo avoids accidental exposure.
5. `worker/index.js` natively supports both PKCS#1 (`BEGIN RSA PRIVATE KEY`) and PKCS#8 (`BEGIN PRIVATE KEY`) PEM formats as well as single-line escaped `\n` strings.

---

## 6. Deploy the Cloudflare Worker

> Prerequisite: push your approved profile repository changes to `main` first if you want the updated `.github/workflows/snake.yml` live when testing.

From `e:\KaushCodeVibes Repo`:

1. Authenticate with Cloudflare using Wrangler (opens a browser login):
   ```powershell
   npx wrangler login
   ```
2. Verify `wrangler.toml` contains your non-secret vars:
   ```toml
   name = "kaushcodevibes-snake-webhook"
   main = "worker/index.js"
   compatibility_date = "2026-01-01"
   workers_dev = true

   [vars]
   ALLOWED_OWNER = "KaushCodeVibes"
   PROFILE_REPO = "KaushCodeVibes"
   DISPATCH_EVENT_TYPE = "contribution_update"
   ```
3. Deploy the Worker:
   ```powershell
   npx wrangler deploy
   ```
4. Note the deployed URL printed by Wrangler, e.g.:
   `https://kaushcodevibes-snake-webhook.<your-subdomain>.workers.dev`
5. Smoke-test the health endpoint:
   ```powershell
   Invoke-RestMethod "https://kaushcodevibes-snake-webhook.<your-subdomain>.workers.dev/health"
   ```
   Expected response: `{ "ok": true, "service": "kaushcodevibes-snake-webhook" }`.

---

## 7. Configure Cloudflare Worker Secrets

Upload all three required secrets encrypted into Cloudflare (never put them in `wrangler.toml`):

1. **GitHub App ID** (numeric ID from Step 3):
   ```powershell
   npx wrangler secret put GITHUB_APP_ID
   ```
2. **GitHub App private key** (pipe directly from your external `.pem` file so you never paste it into terminal history):
   - **PowerShell**:
     ```powershell
     Get-Content -Raw "C:\path\outside\repo\your-app.private-key.pem" | npx wrangler secret put GITHUB_APP_PRIVATE_KEY
     ```
   - **macOS / Linux**:
     ```bash
     npx wrangler secret put GITHUB_APP_PRIVATE_KEY < /path/outside/repo/your-app.private-key.pem
     ```
3. **GitHub webhook secret** (the exact secret generated in Step 1):
   ```powershell
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   ```

Delete any temporary copies of the `.pem` file once stored safely in your password manager and Cloudflare secrets.

---

## 8. Configure the Webhook URL on the GitHub App

1. Open **Settings** → **Developer settings** → **GitHub Apps** → your App → **General**.
2. Under **Webhook**, replace **Webhook URL** with:
   ```text
   https://kaushcodevibes-snake-webhook.<your-subdomain>.workers.dev/webhook
   ```
   (Both `/` and `/webhook` are accepted by `worker/index.js`.)
3. Confirm **Webhook secret** matches `GITHUB_WEBHOOK_SECRET` from Step 7.
4. Confirm **Active** is checked, then click **Save changes**.
5. Open **Advanced** → **Recent Deliveries** and verify the automatic `ping` delivery returned HTTP `200` with `{"ok":true,"ignored":true,"reason":"ping"}`.

---

## 9. Test an Actual Push (End-to-End Verification)

1. Push a normal commit to any existing repository (e.g., `KaushLeetCode`) — or create a brand-new temporary repository under `KaushCodeVibes` and push a commit to verify **future repository support** with zero per-repo setup.
2. Check **GitHub App** → **Advanced** → **Recent Deliveries**:
   - The `push` delivery should return HTTP **`202`** with:
     `{"ok":true,"dispatched":true,"delivery_id":"..."}`
3. Open `https://github.com/KaushCodeVibes/KaushCodeVibes/actions`:
   - Confirm **Update Contribution Snake** started via `repository_dispatch` (`contribution_update`).
   - Wait for it to succeed (~30–60s, including the 5-second indexing pause).
4. Verify the `output` branch updated with fresh `github-contribution-grid-snake.svg` and `github-contribution-grid-snake-dark.svg` timestamps.
5. Refresh `https://github.com/KaushCodeVibes` (note: GitHub's `raw.githubusercontent.com` / `camo` image proxy caches SVGs for ~5 minutes, so allow up to 5 minutes for visual refresh on the profile README).

---

## 10. Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `401 invalid_signature` | `GITHUB_WEBHOOK_SECRET` mismatch or trailing whitespace | Regenerate/re-enter the exact same secret in both the GitHub App and `npx wrangler secret put GITHUB_WEBHOOK_SECRET`. |
| `500 server_misconfigured` | One or more required secrets missing on the Worker | Run `npx wrangler secret list` and confirm `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` are all present. |
| `502 dispatch_failed` | Malformed `GITHUB_APP_PRIVATE_KEY` (truncated paste or stripped headers) | Re-upload using `Get-Content -Raw` (PowerShell) or `< key.pem` (Unix), keeping `-----BEGIN ...-----` and `-----END ...-----`. |
| `502 installation_token_http_401` | Wrong `GITHUB_APP_ID`, revoked private key, or clock mismatch | Confirm `GITHUB_APP_ID` is the numeric App ID (not Client ID or Installation ID) and matches the active private key. |
| `502 installation_token_http_403` / `404` | App not installed on `KaushCodeVibes` or missing `Contents: Read and write` | Verify **All repositories** installation and repository permissions in Step 2 & Step 4. |
| `502 dispatch_http_403` / `404` | `PROFILE_REPO` typo or App lacks `Contents: Read and write` on profile repo | Check `[vars]` in `wrangler.toml` (`ALLOWED_OWNER = "KaushCodeVibes"`, `PROFILE_REPO = "KaushCodeVibes"`) and App permissions. |
| `403 unauthorized_owner` | Event originated from a repository not owned by `KaushCodeVibes` | Expected security rejection; ensure `ALLOWED_OWNER` matches your GitHub username. |
| `200 ignored: profile_main_branch_direct_trigger` | Push went to `KaushCodeVibes/KaushCodeVibes` `main` | Expected loop prevention: `.github/workflows/snake.yml` already triggers directly on `push: branches: [main]`. |
| `200 ignored: profile_output_branch` or `bot_sender` | Workflow published SVGs to `output`, or a bot opened/pushed an event | Expected loop prevention so publishing never re-triggers itself. |
| `200 ignored: duplicate_delivery` | GitHub retried the same `X-GitHub-Delivery` inside the same Worker isolate within 10 minutes | Expected best-effort optimization. *(Note: in-memory deduplication is per-isolate only and not guaranteed globally; if you ever want strict global deduplication, bind a Cloudflare KV namespace with a short TTL.)* |
| Action runs but latest commit missing from SVG | GitHub needed slightly longer than 5s to index the commit | Increase `sleep 5` in `.github/workflows/snake.yml` (e.g., to `sleep 10` or `sleep 15`). The 3-hour cron (`17 */3 * * *`) also serves as a backup. |
| `output` branch updated, README still shows old SVG | `raw.githubusercontent.com` / `camo` cache (~5 minutes) | Wait ~5 minutes and hard-refresh the profile page. |
