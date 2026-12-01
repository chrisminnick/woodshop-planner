'use strict';

const crypto = require('node:crypto');
const express = require('express');
const schemas = require('./validate');

const newId = () => crypto.randomBytes(6).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 8);

function createProjectsRouter(db) {
  const q = {
    list: db.prepare('SELECT data FROM projects WHERE user_id = ? ORDER BY updated_at DESC'),
    get: db.prepare('SELECT data, updated_at FROM projects WHERE user_id = ? AND id = ?'),
    exists: db.prepare('SELECT 1 FROM projects WHERE user_id = ? AND id = ?'),
    upsert: db.prepare(`INSERT INTO projects (id, user_id, data, updated_at, created_at) VALUES (@id, @user_id, @data, @updated_at, @created_at)
                        ON CONFLICT (user_id, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    del: db.prepare('DELETE FROM projects WHERE user_id = ? AND id = ?'),
    getPrefs: db.prepare('SELECT owned_tools, settings FROM prefs WHERE user_id = ?'),
    putPrefs: db.prepare(`INSERT INTO prefs (user_id, owned_tools, settings) VALUES (?, ?, ?)
                          ON CONFLICT (user_id) DO UPDATE SET owned_tools = excluded.owned_tools, settings = excluded.settings`),
  };

  const store = (userId, p) => q.upsert.run({
    id: p.id, user_id: userId, data: JSON.stringify(p),
    updated_at: p.updatedAt, created_at: p.createdAt || p.updatedAt,
  });

  const bad = (res, err) => res.status(400).json({ error: 'Invalid data.', details: err.issues.slice(0, 5) });

  const router = express.Router();

  router.get('/projects', (req, res) => {
    res.json({ projects: q.list.all(req.user.id).map((r) => JSON.parse(r.data)) });
  });

  router.put('/projects/:id', (req, res) => {
    const parsed = schemas.putProject.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    const { project, baseUpdatedAt } = parsed.data;
    if (project.id !== req.params.id) return res.status(400).json({ error: 'Project id does not match URL.' });

    const result = db.transaction(() => {
      const cur = q.get.get(req.user.id, project.id);
      // Conflict when someone else saved after the version this client started from.
      if (cur && (baseUpdatedAt == null || cur.updated_at > baseUpdatedAt)) {
        return { conflict: JSON.parse(cur.data) };
      }
      store(req.user.id, project);
      return { ok: true };
    })();

    if (result.conflict) return res.status(409).json({ error: 'This project was changed somewhere else.', project: result.conflict });
    res.json({ updatedAt: project.updatedAt });
  });

  router.delete('/projects/:id', (req, res) => {
    const id = schemas.id.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid id.' });
    q.del.run(req.user.id, id.data);
    res.status(204).end();
  });

  // First-login upload of guest projects. Colliding ids get a fresh id, the
  // same rule importFile() in public/app.js applies.
  router.post('/projects/bulk', (req, res) => {
    const parsed = schemas.bulk.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    const now = Date.now();
    const valid = [];
    for (const raw of parsed.data.projects) {
      if (!raw || typeof raw !== 'object') continue;
      const candidate = Object.assign({}, raw);
      if (!schemas.id.safeParse(candidate.id).success) candidate.id = newId();
      if (!Number.isInteger(candidate.updatedAt)) candidate.updatedAt = now;
      const p = schemas.project.safeParse(candidate);
      if (p.success) valid.push(p.data);
    }
    const added = db.transaction(() => valid.map((p) => {
      while (q.exists.get(req.user.id, p.id)) p.id = newId();
      store(req.user.id, p);
      return p;
    }))();
    res.status(201).json({ projects: added, skipped: parsed.data.projects.length - added.length });
  });

  router.get('/prefs', (req, res) => {
    const row = q.getPrefs.get(req.user.id);
    res.json(row
      ? { ownedTools: JSON.parse(row.owned_tools), settings: JSON.parse(row.settings) }
      : { ownedTools: {}, settings: {} });
  });

  router.put('/prefs', (req, res) => {
    const parsed = schemas.prefs.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    q.putPrefs.run(req.user.id, JSON.stringify(parsed.data.ownedTools), JSON.stringify(parsed.data.settings));
    res.status(204).end();
  });

  return router;
}

module.exports = { createProjectsRouter };
