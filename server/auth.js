'use strict';

const crypto = require('node:crypto');
const express = require('express');
const argon2 = require('argon2');
const rateLimit = require('express-rate-limit');
const schemas = require('./validate');

const COOKIE = 'sid';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_MS = 24 * 60 * 60 * 1000; // extend expiry at most once a day

const RESET_MS = 60 * 60 * 1000;           // reset links work for 1 hour
const VERIFY_MS = 24 * 60 * 60 * 1000;     // verification links work for 24 hours
const EMAIL_COOLDOWN_MS = 60 * 1000;       // at most one email of each kind per account per minute

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

function cookieOpts(secure) {
  return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: SESSION_MS };
}

// The shape every endpoint returns for a user.
const publicUser = (row) => ({ id: row.id, email: row.email, emailVerified: row.email_verified_at != null });

const RESET_INVALID = 'This reset link has expired or was already used. Request a new one.';
const VERIFY_INVALID = 'This confirmation link has expired or was already used. Log in and choose “Resend email” for a new one.';

function createAuth(db, { secureCookies, mailer, publicUrl }) {
  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertUser: db.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)'),
    updatePassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
    markVerified: db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL'),
    deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),

    lastReset: db.prepare('SELECT MAX(created_at) AS t FROM password_resets WHERE user_id = ?'),
    // Only the newest link works: issuing one, or using one, voids the rest.
    clearResets: db.prepare('DELETE FROM password_resets WHERE user_id = ?'),
    insertReset: db.prepare('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    reset: db.prepare('SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?'),
    useReset: db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL'),

    lastVerify: db.prepare('SELECT MAX(created_at) AS t FROM email_verifications WHERE user_id = ?'),
    clearVerifies: db.prepare('DELETE FROM email_verifications WHERE user_id = ?'),
    insertVerify: db.prepare('INSERT INTO email_verifications (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    verify: db.prepare('SELECT user_id, expires_at FROM email_verifications WHERE token_hash = ?'),

    insertSession: db.prepare('INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    session: db.prepare(`SELECT s.id_hash, s.expires_at, u.id, u.email, u.email_verified_at FROM sessions s
                         JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`),
    touchSession: db.prepare('UPDATE sessions SET expires_at = ? WHERE id_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id_hash = ?'),
    purge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  };

  // A real hash to compare against when the email is unknown, so login takes
  // the same time whether or not the account exists.
  const dummyHash = argon2.hash(crypto.randomBytes(16).toString('hex'));

  function startSession(res, userId) {
    const token = newToken();
    const now = Date.now();
    q.insertSession.run(hashToken(token), userId, now, now + SESSION_MS);
    res.cookie(COOKIE, token, cookieOpts(secureCookies));
  }

  // Links put the token after # so it never reaches a server log or a Referer header.
  function link(req, kind, token) {
    const base = (publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    return `${base}/#${kind}=${token}`;
  }

  // Issues a fresh verification link and emails it (after the caller has responded).
  // Returns false when one was sent within the last minute.
  function sendVerification(req, user) {
    const now = Date.now();
    const last = q.lastVerify.get(user.id).t;
    if (last && now - last < EMAIL_COOLDOWN_MS) return false;
    const token = newToken();
    db.transaction(() => {
      q.clearVerifies.run(user.id);
      q.insertVerify.run(hashToken(token), user.id, now, now + VERIFY_MS);
    })();
    mailer.send('verify-email', {
      to: user.email,
      subject: 'Confirm your email for Woodshop Planner',
      parameters: { verifyUrl: link(req, 'verify', token), email: user.email, expiresIn: '24 hours' },
    }).catch((e) => console.error('Verification email failed:', e.message));
    return true;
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
    req.user = publicUser(row);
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
    const user = q.userById.get(id);
    res.status(201).json({ user: publicUser(user) });
    sendVerification(req, user);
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
    res.json({ user: publicUser(user) });
  });

  // Confirms an email address. Works without being logged in, since the link
  // may be opened on a different device from the one that signed up.
  router.post('/verify', (req, res) => {
    const parsed = schemas.token.safeParse(req.body && req.body.token);
    if (!parsed.success) return res.status(400).json({ error: VERIFY_INVALID });
    const h = hashToken(parsed.data);
    const row = q.verify.get(h);
    if (!row || row.expires_at < Date.now()) return res.status(400).json({ error: VERIFY_INVALID });
    db.transaction(() => {
      q.markVerified.run(Date.now(), row.user_id);
      q.clearVerifies.run(row.user_id);
    })();
    res.json({ user: { email: q.userById.get(row.user_id).email, emailVerified: true } });
  });

  router.post('/resend-verification', (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Please log in.' });
    if (req.user.emailVerified) return res.json({ ok: true, alreadyVerified: true });
    const sent = sendVerification(req, q.userById.get(req.user.id));
    if (!sent) return res.status(429).json({ error: 'We just sent one. Give it a minute, then check your spam folder.' });
    res.json({ ok: true });
  });

  // Always answers the same way so it can't be used to discover which emails
  // have accounts. The email itself is sent after responding. Unverified
  // addresses get resets too: that's how the real owner of an address recovers
  // an account someone else signed up with.
  router.post('/forgot', (req, res) => {
    const parsed = schemas.email.safeParse(req.body && req.body.email);
    if (!parsed.success) return res.status(400).json({ error: 'Please enter a valid email address.' });
    res.json({ ok: true });

    const user = q.userByEmail.get(parsed.data);
    if (!user) return;
    const now = Date.now();
    const last = q.lastReset.get(user.id).t;
    if (last && now - last < EMAIL_COOLDOWN_MS) return;
    const token = newToken();
    db.transaction(() => {
      q.clearResets.run(user.id);
      q.insertReset.run(hashToken(token), user.id, now, now + RESET_MS);
    })();
    mailer.send('password-reset', {
      to: user.email,
      subject: 'Reset your Woodshop Planner password',
      parameters: { resetUrl: link(req, 'reset', token), email: user.email, expiresIn: '1 hour' },
    }).catch((e) => console.error('Password reset email failed:', e.message));
  });

  router.post('/reset', async (req, res) => {
    const parsed = schemas.reset.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const { token, password } = parsed.data;
    const h = hashToken(token);
    const row = q.reset.get(h);
    if (!row || row.used_at || row.expires_at < Date.now()) return res.status(400).json({ error: RESET_INVALID });
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ok = db.transaction(() => {
      // Claim the token atomically so two submissions can't both succeed.
      if (q.useReset.run(Date.now(), h).changes !== 1) return false;
      q.updatePassword.run(hash, row.user_id);
      q.deleteUserSessions.run(row.user_id); // log out everywhere, in case someone else had access
      q.clearResets.run(row.user_id);
      // Using a link from the inbox proves they own the address.
      q.markVerified.run(Date.now(), row.user_id);
      q.clearVerifies.run(row.user_id);
      return true;
    })();
    if (!ok) return res.status(400).json({ error: RESET_INVALID });
    startSession(res, row.user_id);
    res.json({ user: publicUser(q.userById.get(row.user_id)) });
  });

  router.post('/logout', (req, res) => {
    if (req.sessionHash) q.deleteSession.run(req.sessionHash);
    res.clearCookie(COOKIE, { path: '/' });
    res.status(204).end();
  });

  return { router, loadUser, requireUser };
}

module.exports = { createAuth };
