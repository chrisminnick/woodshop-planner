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
| `TRUST_PROXY` | — | Set to `1` (or `true`) behind a reverse proxy or a PaaS load balancer |

## Deploy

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
