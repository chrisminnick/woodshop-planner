'use strict';

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createProjectsRouter } = require('./projects');
const { requireNetlifyProxy } = require('./proxy');
const { consoleMailer, mailerFromEnv } = require('./mailer');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createApp({
  dbPath = ':memory:', secureCookies = false, trustProxy = false, proxySecret = '',
  mailer = consoleMailer, publicUrl = '',
} = {}) {
  const db = openDb(dbPath);
  const app = express();
  if (trustProxy) app.set('trust proxy', trustProxy);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        'default-src': ["'self'"],
        'img-src': ["'self'", 'data:'],
        // app.js sets inline style attributes (progress bars, textarea autosize).
        'style-src': ["'self'", "'unsafe-inline'"],
        'script-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': secureCookies ? [] : null,
      },
    },
  }));
  app.use(cookieParser());

  const api = express.Router();
  // For the host's health checks; it calls the server directly, not through the proxy.
  // `ip` is the caller's own address as the server sees it, to confirm TRUST_PROXY is right.
  api.get('/health', (req, res) => res.json({ ok: true, ip: req.ip }));
  if (proxySecret) api.use(requireNetlifyProxy(proxySecret));
  // CSRF: on top of SameSite=Lax cookies, every write must carry a custom
  // header. Cross-site pages can't send one without a CORS preflight, and this
  // server never approves preflights.
  api.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-Requested-With') !== 'fetch') {
      return res.status(403).json({ error: 'Missing X-Requested-With header.' });
    }
    next();
  });
  api.use(express.json({ limit: '1mb' }));

  const auth = createAuth(db, { secureCookies, mailer, publicUrl });
  api.use(auth.loadUser);
  api.use('/auth', auth.router);
  api.get('/me', (req, res) => (req.user ? res.json({ user: req.user }) : res.status(401).json({ error: 'Not logged in.' })));
  api.use(auth.requireUser, createProjectsRouter(db));
  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  // Express 5 forwards rejected promises from async handlers here.
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  app.use('/api', api);
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  app.locals.db = db;
  return app;
}

if (require.main === module) {
  const prod = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;
  const tp = process.env.TRUST_PROXY;
  const app = createApp({
    dbPath: process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'woodshop.db'),
    secureCookies: prod,
    trustProxy: !tp ? false : (/^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp),
    proxySecret: process.env.NETLIFY_PROXY_SECRET || '',
    mailer: mailerFromEnv(process.env),
    publicUrl: process.env.PUBLIC_URL || '',
  });
  if (prod && !mailerFromEnv(process.env).configured) {
    console.warn('Email is not configured (PUBLIC_URL, NETLIFY_EMAILS_SECRET, EMAIL_FROM): password reset emails cannot be sent.');
  }
  if (prod && !process.env.NETLIFY_PROXY_SECRET) {
    console.warn('NETLIFY_PROXY_SECRET is not set: the API accepts requests that did not come through Netlify.');
  }
  const server = app.listen(port, () => console.log(`Woodshop Planner listening on http://localhost:${port}`));
  const shutdown = () => server.close(() => { app.locals.db.close(); process.exit(0); });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createApp };
