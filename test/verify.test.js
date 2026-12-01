'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../server');

function fakeMailer() {
  const sent = [];
  return { sent, configured: true, async send(template, msg) { sent.push({ template, ...msg }); } };
}

function client(app) {
  const agent = request.agent(app);
  const h = (r) => r.set('X-Requested-With', 'fetch');
  return {
    get: (u) => agent.get(u),
    post: (u, body) => h(agent.post(u)).send(body || {}),
  };
}

const tick = () => new Promise((r) => setImmediate(r));
const verifications = (m) => m.sent.filter((x) => x.template === 'verify-email');
const tokenFrom = (msg) => msg.parameters.verifyUrl.split('#verify=')[1];

async function signup(email = 'ann@example.com') {
  const mailer = fakeMailer();
  const app = createApp({ mailer, publicUrl: 'https://woodshop.example' });
  const c = client(app);
  const r = await c.post('/api/auth/signup', { email, password: 'a good password' });
  assert.equal(r.status, 201);
  await tick();
  return { app, mailer, c, signupRes: r };
}

describe('email verification', () => {
  test('signup returns an unverified user and emails a verification link', async () => {
    const { mailer, signupRes, c } = await signup();
    assert.equal(signupRes.body.user.emailVerified, false);
    assert.equal((await c.get('/api/me')).body.user.emailVerified, false);
    const v = verifications(mailer);
    assert.equal(v.length, 1);
    assert.equal(v[0].to, 'ann@example.com');
    assert.match(v[0].parameters.verifyUrl, /^https:\/\/woodshop\.example\/#verify=[A-Za-z0-9_-]{40,}$/);
  });

  test('verify link marks the account verified, even from a logged-out browser', async () => {
    const { app, mailer, c } = await signup();
    const r = await client(app).post('/api/auth/verify', { token: tokenFrom(verifications(mailer)[0]) });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.user, { email: 'ann@example.com', emailVerified: true });
    assert.equal((await c.get('/api/me')).body.user.emailVerified, true);
    const login = await client(app).post('/api/auth/login', { email: 'ann@example.com', password: 'a good password' });
    assert.equal(login.body.user.emailVerified, true);
  });

  test('a verify link works once', async () => {
    const { app, mailer } = await signup();
    const token = tokenFrom(verifications(mailer)[0]);
    assert.equal((await client(app).post('/api/auth/verify', { token })).status, 200);
    const again = await client(app).post('/api/auth/verify', { token });
    assert.equal(again.status, 400);
    assert.match(again.body.error, /expired or was already used/);
  });

  test('expired and bogus links are refused', async (t) => {
    const { app, mailer } = await signup();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(25 * 60 * 60 * 1000);
    assert.equal((await client(app).post('/api/auth/verify', { token: tokenFrom(verifications(mailer)[0]) })).status, 400);
    assert.equal((await client(app).post('/api/auth/verify', { token: 'x'.repeat(43) })).status, 400);
    assert.equal((await client(app).post('/api/auth/verify', { token: 'bad' })).status, 400);
  });

  test('resend: needs login, has a cooldown, voids the old link', async (t) => {
    const { app, mailer, c } = await signup();
    assert.equal((await client(app).post('/api/auth/resend-verification')).status, 401);
    // Signup just sent one, so an immediate resend is throttled.
    assert.equal((await c.post('/api/auth/resend-verification')).status, 429);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(61 * 1000);
    assert.equal((await c.post('/api/auth/resend-verification')).status, 200);
    await tick();
    const v = verifications(mailer);
    assert.equal(v.length, 2);
    assert.equal((await client(app).post('/api/auth/verify', { token: tokenFrom(v[0]) })).status, 400, 'old link voided');
    assert.equal((await client(app).post('/api/auth/verify', { token: tokenFrom(v[1]) })).status, 200);
  });

  test('resend when already verified is a no-op', async () => {
    const { app, mailer, c } = await signup();
    await client(app).post('/api/auth/verify', { token: tokenFrom(verifications(mailer)[0]) });
    const r = await c.post('/api/auth/resend-verification');
    assert.equal(r.status, 200);
    assert.equal(r.body.alreadyVerified, true);
    await tick();
    assert.equal(verifications(mailer).length, 1);
  });

  test('completing a password reset also verifies the email', async () => {
    const { app, mailer } = await signup();
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    const reset = mailer.sent.find((x) => x.template === 'password-reset');
    const token = reset.parameters.resetUrl.split('#reset=')[1];
    const r = await client(app).post('/api/auth/reset', { token, password: 'a new password' });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.emailVerified, true);
  });

  test('unverified accounts can still use the API', async () => {
    const { c } = await signup();
    const p = { id: 'abc', name: 'Box', updatedAt: 1, materials: [], parts: [], hardware: [], steps: [], tools: [], skills: [], taxRate: 0 };
    assert.equal((await c.post('/api/projects/bulk', { projects: [p] })).status, 201);
    assert.equal((await c.get('/api/projects')).body.projects.length, 1);
  });
});
