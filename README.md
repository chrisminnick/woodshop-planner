# Woodshop Planner

Plan woodworking projects before you cut: cut lists, cutting diagrams that show how many boards to buy, cost estimates, build checklists, and the tools and skills each project needs.

Anyone can use it without an account (projects are saved in the browser). With an account, projects are saved on the server and available on every device.

## Run locally

Requires Node 22 or later.

```sh
npm install
npm run dev        # http://localhost:3000, restarts on server changes
npm test           # API tests
```

The frontend in `public/` also works opened straight from disk (`public/index.html`), in guest mode only.

## Configuration

Set these as environment variables or in a `.env` file (see `.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATABASE_PATH` | `./data/woodshop.db` | SQLite file. Keep it on persistent storage |
| `NODE_ENV` | — | `production` makes the session cookie `Secure` (HTTPS required) |
| `TRUST_PROXY` | — | Number of proxies in front of the server (e.g. `1` behind one load balancer) |
| `NETLIFY_PROXY_SECRET` | — | When set, the API only accepts requests signed by the Netlify proxy (see below) |

## Deploy: Netlify + Render

Netlify serves the frontend and proxies `/api/*` to the server running on Render, so users only ever see your Netlify domain. `netlify.toml` and `render.yaml` hold the config.

1. **Make a shared secret:** `openssl rand -base64 32`. Keep it somewhere safe; you'll paste it into both services.
2. **Render (API):** Dashboard → **New → Blueprint** → choose this repo. Render reads `render.yaml` and creates a Docker web service with a 1 GB disk at `/app/data`. When it asks for `NETLIFY_PROXY_SECRET`, paste the secret. Persistent disks need a paid instance type; the free plan won't keep your database. When it's live, note its URL (e.g. `https://woodshop-planner-api.onrender.com`).
3. **Point Netlify at it:** if your Render URL differs from the one in `netlify.toml`'s `[[redirects]] to = …`, change it there and push.
4. **Netlify (frontend):** **Add new site → Import an existing project** → this repo. `netlify.toml` sets the publish folder to `public` with no build command. Under **Site configuration → Environment variables**, add `NETLIFY_PROXY_SECRET` with the same secret, with a scope that includes **Runtime**, then redeploy.
5. **Check it:**
   - `https://<your-site>.netlify.app/api/health` returns `{"ok":true,"ip":"…"}`. The `ip` should be **your own** public IP. If it shows a different address, raise or lower `TRUST_PROXY` on Render until it does, otherwise the login rate limit groups users wrongly.
   - `https://<your-render-url>/api/me` returns 403. Direct API calls that skip Netlify are refused.
   - Sign up on the Netlify site, reload, and your projects are still there.

Render redeploys on every push to `main`. Its disk means each deploy has a short downtime (no zero-downtime deploys), and the service can't scale past one instance, which SQLite needs anyway.

## Deploy: any container host

The included `Dockerfile` runs on any container host (Fly.io, Render, Railway, a VPS):

```sh
docker build -t woodshop-planner .
docker run -p 3000:3000 -v "$PWD/data:/app/data" -e TRUST_PROXY=1 woodshop-planner
```

- Mount a **persistent volume at `/app/data`**, or the database is lost on every redeploy.
- The container runs as the non-root `node` user (uid 1000), so it must be able to write the mounted folder. On a Linux host with a bind mount, run `sudo chown 1000:1000 data` first. Managed volumes on hosting platforms usually handle this already.
- Serve it over **HTTPS**. The image sets `NODE_ENV=production`, and browsers won't send the `Secure` session cookie over plain HTTP.
- Run a single instance. SQLite is a local file, so the app doesn't scale horizontally as-is.
- Back up the database with `sqlite3 /app/data/woodshop.db ".backup backup.db"`.

## Not yet included

Password reset and email verification (these need an email provider), sign-in with Google/GitHub, and sharing projects between users.
