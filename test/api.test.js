'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../server');

// An agent keeps cookies between requests, like a browser tab.
function client(app) {
  const agent = request.agent(app);
  const h = (r) => r.set('X-Requested-With', 'fetch');
  return {
    get: (u) => agent.get(u),
    post: (u, body) => h(agent.post(u)).send(body),
    put: (u, body) => h(agent.put(u)).send(body),
    del: (u) => h(agent.delete(u)),
    raw: agent,
  };
}

const project = (id, updatedAt, extra) => Object.assign({
  id, name: 'Bookshelf', description: '', template: null, createdAt: updatedAt, updatedAt,
  materials: [{ id: 'm1', name: '1×6', kind: 'board', t: 0.75, w: 5.5, l: 96, price: 10 }],
  parts: [{ id: 'p1', name: 'Side', qty: 2, l: 36, w: 5.5, t: 0.75, materialId: 'm1', notes: '' }],
  hardware: [], steps: [], tools: ['tape'], skills: [], taxRate: 0,
}, extra);

async function signedUp(app, email = 'a@example.com') {
  const c = client(app);
  const r = await c.post('/api/auth/signup', { email, password: 'correct horse' });
  assert.equal(r.status, 201, r.text);
  return c;
}

describe('auth', () => {
  test('signup sets an httpOnly session cookie and /me returns the user', async () => {
    const app = createApp();
    const c = client(app);
    const r = await c.post('/api/auth/signup', { email: 'Ann@Example.com', password: 'correct horse' });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.email, 'ann@example.com');
    const cookie = r.headers['set-cookie'].join(';');
    assert.match(cookie, /sid=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    const me = await c.get('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, 'ann@example.com');
  });

  test('rejects short passwords and bad emails', async () => {
    const c = client(createApp());
    assert.equal((await c.post('/api/auth/signup', { email: 'a@example.com', password: 'short' })).status, 400);
    assert.equal((await c.post('/api/auth/signup', { email: 'nope', password: 'long enough' })).status, 400);
  });

  test('duplicate email is rejected case-insensitively', async () => {
    const app = createApp();
    await signedUp(app, 'dup@example.com');
    const r = await client(app).post('/api/auth/signup', { email: 'DUP@example.com', password: 'another one' });
    assert.equal(r.status, 409);
  });

  test('login: wrong password and unknown email give the same error', async () => {
    const app = createApp();
    await signedUp(app);
    const wrong = await client(app).post('/api/auth/login', { email: 'a@example.com', password: 'wrong password' });
    const unknown = await client(app).post('/api/auth/login', { email: 'b@example.com', password: 'wrong password' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error, unknown.body.error);
    const ok = await client(app).post('/api/auth/login', { email: 'A@example.com', password: 'correct horse' });
    assert.equal(ok.status, 200);
  });

  test('logout ends the session', async () => {
    const app = createApp();
    const c = await signedUp(app);
    assert.equal((await c.post('/api/auth/logout')).status, 204);
    assert.equal((await c.get('/api/me')).status, 401);
    assert.equal((await c.get('/api/projects')).status, 401);
  });

  test('writes without the X-Requested-With header are refused (CSRF)', async () => {
    const app = createApp();
    const c = await signedUp(app);
    const r = await c.raw.post('/api/auth/logout');
    assert.equal(r.status, 403);
    assert.equal((await c.get('/api/me')).status, 200);
  });
});

describe('projects', () => {
  test('requires a session', async () => {
    const c = client(createApp());
    assert.equal((await c.get('/api/projects')).status, 401);
    assert.equal((await c.put('/api/projects/abc', { project: project('abc', 1), baseUpdatedAt: null })).status, 401);
  });

  test('create, list, update and delete', async () => {
    const c = await signedUp(createApp());
    let r = await c.put('/api/projects/abc', { project: project('abc', 100), baseUpdatedAt: null });
    assert.equal(r.status, 200, r.text);
    r = await c.get('/api/projects');
    assert.equal(r.body.projects.length, 1);
    assert.equal(r.body.projects[0].parts[0].name, 'Side');

    r = await c.put('/api/projects/abc', { project: project('abc', 200, { name: 'Tall bookshelf' }), baseUpdatedAt: 100 });
    assert.equal(r.status, 200);
    r = await c.get('/api/projects');
    assert.equal(r.body.projects[0].name, 'Tall bookshelf');

    assert.equal((await c.del('/api/projects/abc')).status, 204);
    assert.equal((await c.get('/api/projects')).body.projects.length, 0);
  });

  test('stale base version gets 409 with the server copy', async () => {
    const c = await signedUp(createApp());
    await c.put('/api/projects/abc', { project: project('abc', 100), baseUpdatedAt: null });
    await c.put('/api/projects/abc', { project: project('abc', 200, { name: 'From tab 1' }), baseUpdatedAt: 100 });
    const r = await c.put('/api/projects/abc', { project: project('abc', 300, { name: 'From tab 2' }), baseUpdatedAt: 100 });
    assert.equal(r.status, 409);
    assert.equal(r.body.project.name, 'From tab 1');
    // Creating a project that already exists is also a conflict.
    const r2 = await c.put('/api/projects/abc', { project: project('abc', 400), baseUpdatedAt: null });
    assert.equal(r2.status, 409);
  });

  test('rejects malformed projects and mismatched ids', async () => {
    const c = await signedUp(createApp());
    assert.equal((await c.put('/api/projects/abc', { project: project('abc', 1, { parts: 'nope' }), baseUpdatedAt: null })).status, 400);
    assert.equal((await c.put('/api/projects/abc', { project: project('xyz', 1), baseUpdatedAt: null })).status, 400);
  });

  test('users cannot see or change each other\'s projects', async () => {
    const app = createApp();
    const a = await signedUp(app, 'a@example.com');
    const b = await signedUp(app, 'b@example.com');
    await a.put('/api/projects/abc', { project: project('abc', 100), baseUpdatedAt: null });

    assert.equal((await b.get('/api/projects')).body.projects.length, 0);
    assert.equal((await b.del('/api/projects/abc')).status, 204);
    // B writing the same id creates B's own project, not an overwrite of A's.
    assert.equal((await b.put('/api/projects/abc', { project: project('abc', 500, { name: 'B' }), baseUpdatedAt: null })).status, 200);
    const aList = (await a.get('/api/projects')).body.projects;
    assert.equal(aList.length, 1);
    assert.equal(aList[0].name, 'Bookshelf');
  });

  test('bulk upload reassigns colliding ids and skips junk', async () => {
    const c = await signedUp(createApp());
    await c.put('/api/projects/abc', { project: project('abc', 100), baseUpdatedAt: null });
    const r = await c.post('/api/projects/bulk', {
      projects: [project('abc', 50, { name: 'Local copy' }), project('new1', 60), 'junk', { id: 'bad', parts: 'x', updatedAt: 1 }],
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.projects.length, 2);
    assert.equal(r.body.skipped, 2);
    const local = r.body.projects.find((p) => p.name === 'Local copy');
    assert.notEqual(local.id, 'abc');
    assert.equal((await c.get('/api/projects')).body.projects.length, 3);
  });
});

describe('prefs', () => {
  test('default, save and reload', async () => {
    const c = await signedUp(createApp());
    assert.deepEqual((await c.get('/api/prefs')).body, { ownedTools: {}, settings: {} });
    assert.equal((await c.put('/api/prefs', { ownedTools: { drill: true }, settings: { kerf: 0.09375 } })).status, 204);
    assert.deepEqual((await c.get('/api/prefs')).body, { ownedTools: { drill: true }, settings: { kerf: 0.09375 } });
  });
});

describe('static', () => {
  test('serves the app with a CSP header', async () => {
    const r = await request(createApp()).get('/');
    assert.equal(r.status, 200);
    assert.match(r.text, /Woodshop Planner/);
    assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  });
});
