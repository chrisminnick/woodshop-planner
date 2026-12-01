'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../server');
const { mailerFromEnv } = require('../server/mailer');

// Records what would have been emailed.
function fakeMailer() {
  const sent = [];
  return { sent, configured: true, async send(template, msg) { sent.push({ template, ...msg }); } };
}

function client(app) {
  const agent = request.agent(app);
  const h = (r) => r.set('X-Requested-With', 'fetch');
  return {
    get: (u) => agent.get(u),
    post: (u, body) => h(agent.post(u)).send(body),
  };
}

const tick = () => new Promise((r) => setImmediate(r));
const tokenFrom = (msg) => msg.parameters.resetUrl.split('#reset=')[1];

async function setup() {
  const mailer = fakeMailer();
  const app = createApp({ mailer, publicUrl: 'https://woodshop.example' });
  const owner = client(app);
  assert.equal((await owner.post('/api/auth/signup', { email: 'ann@example.com', password: 'old password' })).status, 201);
  await tick();
  mailer.sent.length = 0; // drop the signup verification email; these tests count reset emails
  return { app, mailer, owner };
}

describe('password reset', () => {
  test('forgot sends a reset link to the account email', async () => {
    const { app, mailer } = await setup();
    const r = await client(app).post('/api/auth/forgot', { email: 'ANN@example.com' });
    assert.equal(r.status, 200);
    await tick();
    assert.equal(mailer.sent.length, 1);
    const m = mailer.sent[0];
    assert.equal(m.template, 'password-reset');
    assert.equal(m.to, 'ann@example.com');
    assert.match(m.parameters.resetUrl, /^https:\/\/woodshop\.example\/#reset=[A-Za-z0-9_-]{40,}$/);
  });

  test('unknown email gets the same response and no email', async () => {
    const { app, mailer } = await setup();
    const known = await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    const unknown = await client(app).post('/api/auth/forgot', { email: 'nobody@example.com' });
    assert.equal(unknown.status, known.status);
    assert.deepEqual(unknown.body, known.body);
    await tick();
    assert.equal(mailer.sent.length, 1);
  });

  test('reset changes the password, logs in, and ends other sessions', async () => {
    const { app, mailer, owner } = await setup();
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    const resetter = client(app);
    const r = await resetter.post('/api/auth/reset', { token: tokenFrom(mailer.sent[0]), password: 'new password' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.user.email, 'ann@example.com');
    assert.equal((await resetter.get('/api/me')).status, 200);
    assert.equal((await owner.get('/api/me')).status, 401, 'old session should be ended');
    assert.equal((await client(app).post('/api/auth/login', { email: 'ann@example.com', password: 'old password' })).status, 401);
    assert.equal((await client(app).post('/api/auth/login', { email: 'ann@example.com', password: 'new password' })).status, 200);
  });

  test('a link works only once', async () => {
    const { app, mailer } = await setup();
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    const token = tokenFrom(mailer.sent[0]);
    assert.equal((await client(app).post('/api/auth/reset', { token, password: 'new password' })).status, 200);
    const again = await client(app).post('/api/auth/reset', { token, password: 'another password' });
    assert.equal(again.status, 400);
    assert.match(again.body.error, /expired or was already used/);
  });

  test('requesting again within a minute does not send a second email', async () => {
    const { app, mailer } = await setup();
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    assert.equal(mailer.sent.length, 1);
  });

  test('a newer link voids the older one', async (t) => {
    const { app, mailer } = await setup();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    t.mock.timers.tick(61 * 1000);
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    assert.equal(mailer.sent.length, 2);
    assert.equal((await client(app).post('/api/auth/reset', { token: tokenFrom(mailer.sent[0]), password: 'new password' })).status, 400);
    assert.equal((await client(app).post('/api/auth/reset', { token: tokenFrom(mailer.sent[1]), password: 'new password' })).status, 200);
  });

  test('expired links are refused', async (t) => {
    const { app, mailer } = await setup();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    t.mock.timers.tick(61 * 60 * 1000);
    const r = await client(app).post('/api/auth/reset', { token: tokenFrom(mailer.sent[0]), password: 'new password' });
    assert.equal(r.status, 400);
  });

  test('bad tokens and short passwords are refused', async () => {
    const { app, mailer } = await setup();
    assert.equal((await client(app).post('/api/auth/reset', { token: 'x'.repeat(43), password: 'new password' })).status, 400);
    await client(app).post('/api/auth/forgot', { email: 'ann@example.com' });
    await tick();
    const r = await client(app).post('/api/auth/reset', { token: tokenFrom(mailer.sent[0]), password: 'short' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /8 characters/);
  });

  test('invalid email on forgot is a 400', async () => {
    const { app } = await setup();
    assert.equal((await client(app).post('/api/auth/forgot', { email: 'not-an-email' })).status, 400);
  });
});

describe('mailerFromEnv', () => {
  const full = { PUBLIC_URL: 'https://x.netlify.app', NETLIFY_EMAILS_SECRET: 's', EMAIL_FROM: 'no-reply@mg.example.com' };

  test('uses Netlify when fully configured', () => assert.equal(mailerFromEnv(full).configured, true));

  test('production without config refuses to send (never logs links)', async () => {
    const m = mailerFromEnv({ NODE_ENV: 'production' });
    assert.equal(m.configured, false);
    await assert.rejects(m.send('password-reset', { to: 'a@b.c', subject: 's', parameters: { resetUrl: 'secret' } }));
  });

  test('posts to the Netlify email function with the secret header', async (t) => {
    const calls = [];
    t.mock.method(global, 'fetch', async (url, init) => { calls.push({ url, init }); return new Response('', { status: 200 }); });
    await mailerFromEnv(full).send('password-reset', { to: 'a@example.com', subject: 'Hi', parameters: { resetUrl: 'u' } });
    assert.equal(calls[0].url, 'https://x.netlify.app/.netlify/functions/emails/password-reset');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['netlify-emails-secret'], 's');
    assert.deepEqual(JSON.parse(calls[0].init.body), { from: 'no-reply@mg.example.com', to: 'a@example.com', subject: 'Hi', parameters: { resetUrl: 'u' } });
  });

  test('surfaces errors from the email function', async (t) => {
    t.mock.method(global, 'fetch', async () => new Response('nope', { status: 401 }));
    await assert.rejects(mailerFromEnv(full).send('password-reset', { to: 'a', subject: 's', parameters: {} }), /401/);
  });
});
