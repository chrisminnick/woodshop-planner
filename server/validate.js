'use strict';

const { z } = require('zod');

// Ids are generated client-side by uid() in public/app.js (8 base-36 chars),
// but older or imported data may differ, so allow any short safe token.
const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(8, 'Password must be at least 8 characters.').max(200);

const credentials = z.object({ email, password });

const token = z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/, 'This link is not valid.');

const reset = z.object({ token, password });

// Mirrors the project shape built by createProject() in public/app.js.
// Inner items are passthrough so new client fields don't need a server change,
// but the top-level collections must be arrays so the client can't be broken
// by malformed stored data.
const project = z.object({
  id,
  name: z.string().max(500).default(''),
  description: z.string().max(20000).default(''),
  template: z.string().max(100).nullable().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative(),
  materials: z.array(z.object({ id }).passthrough()).max(500).default([]),
  parts: z.array(z.object({ id }).passthrough()).max(2000).default([]),
  hardware: z.array(z.object({ id }).passthrough()).max(500).default([]),
  steps: z.array(z.object({ id }).passthrough()).max(1000).default([]),
  tools: z.array(z.string().max(100)).max(500).default([]),
  skills: z.array(z.string().max(100)).max(500).default([]),
  taxRate: z.number().nonnegative().max(100).default(0),
}).passthrough();

const putProject = z.object({
  project,
  // updatedAt of the copy the client last saw from the server; null for a new project.
  baseUpdatedAt: z.number().int().nonnegative().nullable(),
});

const bulk = z.object({ projects: z.array(z.unknown()).max(500) });

const prefs = z.object({
  ownedTools: z.record(z.string().max(100), z.boolean()).default({}),
  settings: z.object({ kerf: z.number().nonnegative().max(1).optional() }).passthrough().default({}),
});

module.exports = { id, email, token, credentials, reset, project, putProject, bulk, prefs };
