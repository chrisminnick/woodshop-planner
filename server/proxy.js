'use strict';

const crypto = require('node:crypto');

// Verifies Netlify's signed proxy header (x-nf-sign): a compact JWS signed
// with HMAC-SHA256 using the secret named in netlify.toml's `signed` key.
// https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/
function verifyNetlifySignature(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [h, p, sig] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch (e) {
    return false;
  }
  if (!header || header.alg !== 'HS256') return false;
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
  if (!payload || payload.iss !== 'netlify') return false;
  if (typeof payload.exp === 'number' && payload.exp < nowSec) return false;
  return true;
}

// When a secret is configured, only requests that came through the Netlify
// proxy reach the API. This stops callers from hitting the backend URL
// directly with forged X-Forwarded-For headers to dodge the login rate limit.
function requireNetlifyProxy(secret) {
  return (req, res, next) => {
    if (verifyNetlifySignature(req.get('x-nf-sign'), secret)) return next();
    res.status(403).json({ error: 'This API is only available through the website.' });
  };
}

module.exports = { verifyNetlifySignature, requireNetlifyProxy };
