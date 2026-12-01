'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../server');
const { verifyNetlifySignature } = require('../server/proxy');

const SECRET = 'test-secret-value';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

// Builds a token shaped like the one Netlify sends in x-nf-sign.
function sign(payload, secret = SECRET, header = { alg: 'HS256', typ: 'JWT' }) {
  const h = b64(header);
  const p = b64(payload);
  const s = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = () => sign({ iss: 'netlify', exp: now() + 60, deploy_context: 'production', site_url: 'https://x.netlify.app' });

describe('verifyNetlifySignature', () => {
  test('accepts a valid token', () => assert.equal(verifyNetlifySignature(good(), SECRET), true));
  test('rejects wrong secret', () => assert.equal(verifyNetlifySignature(sign({ iss: 'netlify', exp: now() + 60 }, 'other'), SECRET), false));
  test('rejects expired token', () => assert.equal(verifyNetlifySignature(sign({ iss: 'netlify', exp: now() - 1 }), SECRET), false));
  test('rejects other issuers', () => assert.equal(verifyNetlifySignature(sign({ iss: 'someone', exp: now() + 60 }), SECRET), false));
  test('rejects alg other than HS256', () => assert.equal(verifyNetlifySignature(sign({ iss: 'netlify' }, SECRET, { alg: 'none' }), SECRET), false));
  test('rejects tampered payload', () => {
    const [h, , s] = good().split('.');
    assert.equal(verifyNetlifySignature(`${h}.${b64({ iss: 'netlify', exp: now() + 9999 })}.${s}`, SECRET), false);
  });
  test('rejects garbage', () => {
    for (const t of [undefined, '', 'a.b', 'a.b.c', '...']) assert.equal(verifyNetlifySignature(t, SECRET), false);
  });
});

describe('API behind the Netlify proxy', () => {
  test('without the signed header, the API refuses requests', async () => {
    const app = createApp({ proxySecret: SECRET });
    assert.equal((await request(app).get('/api/me')).status, 403);
    const r = await request(app).post('/api/auth/signup').set('X-Requested-With', 'fetch')
      .send({ email: 'a@example.com', password: 'long enough' });
    assert.equal(r.status, 403);
  });

  test('with a valid signed header, the API works', async () => {
    const app = createApp({ proxySecret: SECRET });
    const r = await request(app).post('/api/auth/signup').set('X-Requested-With', 'fetch').set('x-nf-sign', good())
      .send({ email: 'a@example.com', password: 'long enough' });
    assert.equal(r.status, 201);
  });

  test('health check and static files stay reachable directly', async () => {
    const app = createApp({ proxySecret: SECRET });
    const h = await request(app).get('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal((await request(app).get('/')).status, 200);
  });

  test('no secret configured: no signature required', async () => {
    assert.equal((await request(createApp()).get('/api/me')).status, 401);
  });
});
