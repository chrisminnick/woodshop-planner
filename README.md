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
| `PUBLIC_URL` | — | The site's public URL (your Netlify URL). Used in reset links and to reach the email function |
| `NETLIFY_EMAILS_SECRET` | — | Same secret as the Netlify Email Integration's `NETLIFY_EMAILS_SECRET` |
| `EMAIL_FROM` | — | Sender address on your Mailgun domain |

Without the three email variables, password reset and email confirmation links are printed to the server console in development. In production nothing is sent, and links are never written to the logs.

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

### Password reset and email confirmation

Reset and confirmation emails go through the [Netlify Email Integration](https://docs.netlify.com/extend/install-and-use/setup-guides/email-integration/) (Mailgun). The Render server calls your Netlify site's email function at `/.netlify/functions/emails/<template>`. The templates are:

- `emails/password-reset/index.html`, with the `{{resetUrl}}`, `{{email}}` and `{{expiresIn}}` parameters
- `emails/verify-email/index.html`, with the `{{verifyUrl}}`, `{{email}}` and `{{expiresIn}}` parameters

1. In Netlify, enable the Email Integration and set its variables (`NETLIFY_EMAILS_PROVIDER=mailgun`, `NETLIFY_EMAILS_PROVIDER_API_KEY`, `NETLIFY_EMAILS_SECRET`, `NETLIFY_EMAILS_MAILGUN_DOMAIN`, `NETLIFY_EMAILS_MAILGUN_HOST_REGION`). The template folder is the default `./emails`.
2. On Render, set `PUBLIC_URL` (your Netlify URL, no trailing slash), `NETLIFY_EMAILS_SECRET` (the same value as in Netlify), and `EMAIL_FROM` (an address on your Mailgun domain). If the Blueprint already exists, add them under the service's **Environment** tab, because Render only prompts for new `sync: false` variables when a Blueprint is first created.
3. Test it: on the site, choose **Log in → Forgot your password?** and enter your email. If nothing arrives, check Render's logs for `Password reset email failed` or `Verification email failed`, and Mailgun's logs. On a Mailgun sandbox domain, only authorized recipients get mail.

Reset links are single-use, expire after 1 hour, and only the newest link for an account works. Resetting logs the account out everywhere.

New accounts get a confirmation email. Unconfirmed users can still use everything. They see a banner asking them to confirm, with a **Resend email** button. Confirmation links expire after 24 hours. Completing a password reset also confirms the address, since the link came from that inbox. Accounts created before this feature start unconfirmed and see the banner too.

Each account gets at most one email of each kind per minute.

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

Sign-in with Google/GitHub, and sharing projects between users.
