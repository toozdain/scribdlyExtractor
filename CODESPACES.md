# GitHub Codespaces Setup

This worker includes a `.devcontainer/` config that reuses the production `Dockerfile` (`google-chrome-stable`, Noto/Liberation/CJK fonts, and matching env vars) so PDF rendering matches Railway and local extraction.

## 1. Add Repository Secrets

In GitHub: **this repo → Settings → Secrets and variables → Codespaces → New repository secret**:

- `WORKER_SECRET` (required) — must match `WORKER_SECRET` in your main `scribdly` backend.
- `GH_TOKEN` (optional) — fine-grained/classic PAT with `codespace` scope if you want `.devcontainer/post-start.sh` to switch port `3000` to `public` automatically on every restart. (Do **not** override `GITHUB_TOKEN`.)

## 2. Create & Start the Codespace

1. Go to **Code → Codespaces → Create codespace on main**.
2. Choose the **2-core** machine type (GitHub Free gives 120 core-hours/month = **60 clock hours** on 2-core, vs 30 on 4-core).
3. Wait for `postCreateCommand` (`npm install --omit=dev`) and `postStartCommand` (`.devcontainer/post-start.sh`) to finish.
4. Start the worker:
   ```bash
   npm start
   ```

## 3. Make Port `3000` Public

GitHub Codespaces resets forwarded port visibility back to **Private** every time a Codespace stops or restarts (`devcontainer.json` does not support a `visibility` setting in `portsAttributes`).

If `post-start.sh` could not flip it automatically:
- **UI:** Open the **Ports** tab → right-click port `3000` → **Port Visibility → Public**.
- **CLI (from your laptop or authenticated `gh`):**
  ```bash
  gh codespace ports visibility 3000:public -c <CODESPACE_NAME>
  ```

Copy the forwarded address (no trailing slash or `/extract`):
```text
https://<CODESPACE_NAME>-3000.app.github.dev
```

## 4. Point the Main Backend at the Codespace

1. Update `extractionWorkers` (and `workerSecret` if changed) in your **Admin Panel** (or MongoDB `settings` collection) — the backend prefers MongoDB settings over `.env` once saved.
2. Also update `EXTRACTION_WORKERS` in `scribdly/backend/.env.development` / `.env.production` to keep fresh environments in sync.

## 5. Verify

```bash
curl -i https://<CODESPACE_NAME>-3000.app.github.dev/health
curl -H "x-admin-key: <ADMIN_SECRET_KEY>" https://<YOUR_BACKEND>/api/admin/workers
```

## Limits to Keep in Mind

- GitHub Free personal accounts get **120 core-hours/month** and **15 GB-months storage** (stopped Codespaces still consume storage).
- Idle timeout defaults to **30 minutes** and can be raised up to **240 minutes (4 hours)** in GitHub **Settings → Codespaces**.
- Delete unused Codespaces so stopped containers don't eat through your storage quota.
- When the Codespace is stopped, the main backend automatically falls back to local extraction.
