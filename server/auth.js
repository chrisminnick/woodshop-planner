'use strict';

const crypto = require('node:crypto');
const express = require('express');
const argon2 = require('argon2');
const rateLimit = require('express-rate-limit');
const schemas = require('./validate');

const COOKIE = 'sid';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_MS = 24 * 60 * 60 * 1000; // extend expiry at most once a day

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function cookieOpts(secure) {
  return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: SESSION_MS };
}

function createAuth(db, { secureCookies }) {
  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    insertUser: db.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)'),
    insertSession: db.prepare('INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    session: db.prepare(`SELECT s.id_hash, s.expires_at, u.id, u.email FROM sessions s
                         JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`),
    touchSession: db.prepare('UPDATE sessions SET expires_at = ? WHERE id_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id_hash = ?'),
    purge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  };

  // A real hash to compare against when the email is unknown, so login takes
  // the same time whether or not the account exists.
  const dummyHash = argon2.hash(crypto.randomBytes(16).toString('hex'));

  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    q.insertSession.run(hashToken(token), userId, now, now + SESSION_MS);
    res.cookie(COOKIE, token, cookieOpts(secureCookies));
  }

  // Attaches req.user if the cookie maps to a live session.
  function loadUser(req, res, next) {
    const token = req.cookies && req.cookies[COOKIE];
    if (!token) return next();
    const h = hashToken(token);
    const row = q.session.get(h);
    const now = Date.now();
    if (!row || row.expires_at < now) {
      if (row) q.deleteSession.run(h);
      res.clearCookie(COOKIE, { path: '/' });
      return next();
    }
    if (row.expires_at - now < SESSION_MS - REFRESH_MS) {
      q.touchSession.run(now + SESSION_MS, h);
      res.cookie(COOKIE, token, cookieOpts(secureCookies));
    }
    req.user = { id: row.id, email: row.email };
    req.sessionHash = h;
    next();
  }

  function requireUser(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Please log in.' });
    next();
  }

  const router = express.Router();
  router.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again in a few minutes.' },
  }));

  router.post('/signup', async (req, res) => {
    const parsed = schemas.credentials.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const { email, password } = parsed.data;
    if (q.userByEmail.get(email)) return res.status(409).json({ error: 'An account with that email already exists.' });
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const id = crypto.randomUUID();
    try {
      q.insertUser.run(id, email, hash, Date.now());
    } catch (e) {
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'An account with that email already exists.' });
      throw e;
    }
    startSession(res, id);
    res.status(201).json({ user: { id, email } });
  });

  router.post('/login', async (req, res) => {
    const parsed = schemas.credentials.safeParse(req.body);
    const fail = () => res.status(401).json({ error: 'Email or password is incorrect.' });
    if (!parsed.success) return fail();
    const { email, password } = parsed.data;
    const user = q.userByEmail.get(email);
    const ok = await argon2.verify(user ? user.password_hash : await dummyHash, password);
    if (!user || !ok) return fail();
    q.purge.run(Date.now());
    startSession(res, user.id);
    res.json({ user: { id: user.id, email: user.email } });
  });

  router.post('/logout', (req, res) => {
    if (req.sessionHash) q.deleteSession.run(req.sessionHash);
    res.clearCookie(COOKIE, { path: '/' });
    res.status(204).end();
  });

  return { router, loadUser, requireUser };
}

module.exports = { createAuth };
