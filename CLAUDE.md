# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Woodshop Planner is a web app for planning woodworking projects: cut lists, cutting diagrams, cost estimates, build steps, and tools/skills checklists. It has two halves:

- **`public/`**: the frontend, plain HTML/CSS/JS with **no build step**. It must keep working when opened directly from `file://` (it falls back to guest mode), so don't introduce ES modules, bundlers, or required server calls.
- **`server/`**: a Node (CommonJS) + Express 5 + SQLite (`better-sqlite3`) API that adds email/password accounts and stores projects per user. It also serves `public/` statically.

## Commands

- `npm install` installs dependencies (`argon2` and `better-sqlite3` are native modules).
- `npm run dev` starts the server with `--watch` on http://localhost:3000 and reads `.env` if present. See `.env.example` for `PORT`, `DATABASE_PATH`, `NODE_ENV`, and `TRUST_PROXY`.
- `npm start` runs without the file watcher.
- `npm test` runs the API tests (`node:test` + `supertest`, `test/*.test.js`). Each test makes its own in-memory database via `createApp()`.
- `node --test --test-name-pattern="409" ` runs a single test by name.
- `docker build -t woodshop . && docker run -p 3000:3000 -v $PWD/data:/app/data woodshop` builds and runs the container image.

Production runs as Netlify (static `public/`, config in `netlify.toml`) proxying `/api/*` to a Render Docker service (`render.yaml`, persistent disk at `/app/data`). The README has the deploy steps.

There is no frontend test suite or linter.

## Frontend architecture (`public/`)

Four files, loaded in order by `index.html`:

- **`data.js`** sets `window.WOOD_DATA`, an IIFE that returns static reference data: `PRESETS` (stock with *actual* dimensions and rough US prices), `SUPPLIES`, `TOOL_CATS`, `TOOLS`, `SKILLS`, `SAFETY` (tool ids auto-added to every project), `STANDARD_STEPS`, and `TEMPLATES`. Templates reference presets by key (`mat: '1x6-8'`) and tools/skills by id. `createProject()` maps those keys to fresh material ids.
- **`app.js`** is a single IIFE with all app logic (read as `D = window.WOOD_DATA`).
- **`styles.css`** holds all styles, including the `@media print` rules that show `#print-area`.
- **`index.html`** is the static shell (sidebar with `#account`, `#main`, `#print-area`, `#toast`, and a hidden SVG `<pattern id="waste-hatch">`). It has no inline scripts, because the server's CSP is `script-src 'self'`.

### State, persistence and sync
- One `state` object (`{ version, projects, activeId, ownedTools, settings: { kerf } }`). `ownedTools` and `settings` are global, not per project. Transient UI state lives in `ui` and is never persisted.
- **Every edit ends in `save()`, and call sites don't know where data goes.** In guest mode (`account.user` is null), `save()` writes `state` to `localStorage` key `woodshop-planner-v1`. In account mode, it schedules `runSync()`.
- `runSync()` diffs `state` against `sync.base` (project id → `updatedAt` last confirmed by the server). Changed projects are sent with `PUT`, missing ones with `DELETE`, and changed prefs with `PUT /api/prefs`. **Any change to a project must call `bump(p)`** (directly or via `touch(p)`) or it won't sync. `bump` keeps `updatedAt` strictly increasing.
- Conflicts: each `PUT` sends `baseUpdatedAt`. On a 409, the server copy replaces the local one. A 401 sets `sync.authLost`, which shows the login view and keeps unsynced edits in memory, then resumes the sync if the same user logs back in. Network failures retry with backoff.
- Boot is async: `init()` calls `GET /api/me`, then `enterAccount()` loads projects and prefs from the server, or the app stays in guest mode. On a login with leftover guest projects, a banner offers `POST /api/projects/bulk`, which moves them to the account and clears the guest store.
- `normalizeProject()` fills defaults for guest, imported and server data. When you add a project field, add its default there **and** in `createProject()`. The server schema in `server/validate.js` passes unknown fields through, so it usually needs no change.

### Rendering and events
- Rendering re-generates the UI with template-string `innerHTML`: `render()` → `renderSidebar()` + `renderMain()`. `renderMain()` switches on `ui.view` (`loading`, `auth`, `new`, `project`), and `renderPanel()` switches on `ui.tab`. All user text must go through `esc()`.
- Derived data (`computeLayout`, `computeCost`, `partStats`) is recomputed on every render, never stored.
- `touch(p)` bumps, saves, and calls `scheduleRender()`, which restores focus via `focusKey()`. Focus restoration depends on stable `data-coll`/`data-field`/`data-id` attributes.
- Delegated listeners on `document`: `data-act="…"` buttons go through one click `switch`. Global actions come first, then project-scoped ones after `if (!p) return`. Editable fields with `data-coll`/`data-field`/`data-id`/`data-type` (`len`, `len0`, `int`, `num`, `money`) are parsed generically by `commitField()`. The auth form uses a `submit` listener. Its inputs deliberately have no `data-field`.

### Units and the cutting layout
- All dimensions are stored as **decimal inches**. `parseLen()` accepts `36`, `11 1/4`, `3/4`, `2' 6"`, `4ft`. `fmtLen()` displays to the nearest 1/16″.
- `packMaterial()`/`placeInBin()` implement guillotine bin packing per material: parts go longest first with a best-short-side fit, the free rectangle is split crosscut-first then rip, and kerf is added between cuts. Only `rotate: true` materials (sheets) rotate parts. Each bin is one purchased piece of stock.
- `boardSVG()` draws diagrams for both screen and print. `buildPrint()` fills `#print-area`, followed by `window.print()`.

## Server architecture (`server/`)

- `index.js` exports `createApp({ dbPath, secureCookies, trustProxy, proxySecret })` and only listens when run directly. Middleware order: helmet (CSP) → cookies → `/api` router (`/health` → Netlify signature check if `proxySecret` → CSRF header check → JSON body (1 MB) → `loadUser` → `/auth` → `/me` → `requireUser` → project routes) → static `public/`.
- **CSRF:** every non-GET `/api` request must send `X-Requested-With: fetch`. The frontend's `api()` helper does this, and tests do it in `client()`.
- `proxy.js` verifies Netlify's signed-proxy header (`x-nf-sign`, an HS256 JWS) when `NETLIFY_PROXY_SECRET` is set, so the Render URL can't be called directly. `/api/health` stays open for Render's health check.
- The CSP exists twice: helmet in `index.js` (for pages Express serves) and `netlify.toml` (for pages Netlify serves). Keep them in sync.
- `mailer.js` sends email through the Netlify Email Integration function (`POST {PUBLIC_URL}/.netlify/functions/emails/<template>` with the `netlify-emails-secret` header). Templates live in `emails/<template>/index.html` (Handlebars `{{param}}`). Without config it logs messages in development and refuses to send in production, so reset links are never logged. Tests inject a fake mailer through `createApp({ mailer })`.
- Email verification (`/auth/verify`, `/auth/resend-verification`): signup emails a `/#verify=<token>` link valid for 24 hours, and only the newest link works. Verification is **soft**: unverified users have full access and see a banner (`renderVerifyBanner()`). `users.email_verified_at` is exposed as `emailVerified` on every user object (`publicUser()`). `/verify` works without a session. A completed password reset also marks the email verified, and resets are deliberately allowed for unverified addresses so the real owner can recover a squatted account.
- Password reset (`/auth/forgot`, `/auth/reset` in `auth.js`): tokens are stored as SHA-256 hashes in `password_resets`, valid for 1 hour, single-use, and only the newest one works. `/forgot` always answers the same way and sends the email after responding. A successful reset deletes all of the user's sessions. The link is `/#reset=<token>` (in the fragment, so it stays out of server logs), and the frontend picks up both `#reset=` and `#verify=` links in `takeLinkToken()`, on load and on `hashchange`.
- `db.js` holds schema migrations as an append-only `MIGRATIONS` array tracked by `PRAGMA user_version`. Never edit a shipped migration; add a new one.
- `auth.js`: argon2id password hashes. Sessions are random tokens stored **only as SHA-256 hashes** in `sessions`, with a 30-day sliding expiry and an httpOnly `SameSite=Lax` `sid` cookie (`Secure` in production). `/auth/*` is rate-limited.
- `projects.js`: projects are stored as **one JSON blob per project** (`projects.data`), keyed by `(user_id, id)`, so project ids only need to be unique per user. Every query is scoped by `req.user.id`.
- `validate.js`: zod schemas. The project schema checks top-level shape and limits and lets inner fields pass through.

## Conventions
- UI copy is written for beginner woodworkers: plain language, typographic quotes/primes (`’`, `″`, `×`), and safety notes in tool data.
- Prices and sizes in `data.js` are rough US estimates that users can edit in the app.
