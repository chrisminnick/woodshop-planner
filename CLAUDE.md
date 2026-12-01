# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Woodshop Planner is a single-page, client-only web app for planning woodworking projects: cut lists, cutting diagrams, cost estimates, build steps, and tools/skills checklists. It is plain HTML/CSS/JS with **no build step, no dependencies, no package.json, and no tests**. It must keep working when opened directly from `file://`, so don't introduce ES modules, `fetch()` of local files, or anything that needs a server or bundler.

## Running

Open `index.html` in a browser. For a local server, `python3 -m http.server`. There is no lint or test tooling.

## Architecture

Four files, loaded in order by `index.html`:

- **`data.js`** sets `window.WOOD_DATA`, an IIFE that returns static reference data: `PRESETS` (stock lumber/sheets with *actual* dimensions and rough US prices), `SUPPLIES`, `TOOL_CATS`, `TOOLS`, `SKILLS`, `SAFETY` (tool ids auto-added to every project), `STANDARD_STEPS`, and `TEMPLATES` (starter projects). Templates reference presets by key (`mat: '1x6-8'`) and tools/skills by id. `createProject()` maps those keys to fresh material ids.
- **`app.js`** is a single IIFE with all app logic (read as `D = window.WOOD_DATA`).
- **`styles.css`** holds all styles, including the `@media print` rules that show `#print-area` and hide the app.
- **`index.html`** is the static shell (sidebar, `#main`, `#print-area`, `#toast`, and a hidden SVG `<pattern id="waste-hatch">` that the diagrams use).

### State and persistence
- One `state` object (`{ version, projects, activeId, ownedTools, settings: { kerf } }`) is persisted to `localStorage` under key `woodshop-planner-v1`. `ownedTools` and `settings.kerf` are global, not per project.
- Transient UI state (current view/tab, filters, pending focus) lives in the separate `ui` object and is not persisted.
- Export/Import writes and reads the same JSON shape. Import merges projects (reassigning colliding ids) and fills in missing project fields with defaults. If you add a new project field, add its default there **and** in `createProject()`. `load()` also merges with `defaultState()`.

### Rendering model
- Rendering re-generates the whole UI with template-string `innerHTML`: `render()` → `renderSidebar()` + `renderMain()` → `renderPanel()` dispatches on `ui.tab` to `renderOverview/CutList/Layout/Cost/Steps/Tools`. All user text must go through `esc()`.
- Derived data is recomputed on every render, never stored: `computeLayout(p)` (bin packing), `computeCost(p, layout)` (lumber cost = number of stock pieces used × price, plus hardware and tax), and `partStats(p)`.
- After edits, `touch(p)` saves and calls `scheduleRender()`, which re-renders on the next tick and restores focus and scroll using `focusKey()`. Focus restoration depends on stable `data-coll`/`data-field`/`data-id` attributes, so keep them on inputs.

### Events (delegated on `document`)
- Buttons use `data-act="…"`, handled in one big `switch` in the click listener. Global actions come first, then project-scoped ones (after the `if (!p) return`).
- Editable fields use `data-coll` (`project`, `settings`, or a project array like `parts`/`materials`/`hardware`/`steps`), `data-field`, `data-id`, and an optional `data-type` (`len`, `len0`, `int`, `num`, `money`). `commitField()` parses and validates on `change` generically, so a new editable field usually needs only the right data attributes and no new handler.
- Checkboxes for tools and skills use `data-toggle` (`tool-owned`, `tool-needed`, `skill`).

### Units and the cutting layout
- All dimensions are stored as **decimal inches**. `parseLen()` accepts input like `36`, `11 1/4`, `3/4`, `2' 6"`, `4ft`. `fmtLen()` displays to the nearest 1/16″ as a fraction.
- `packMaterial()`/`placeInBin()` implement guillotine bin packing per material: parts are sorted longest first, placed by best-short-side fit, and the free rectangle is split crosscut-first, then rip, with kerf (`state.settings.kerf`, default 1/8″) between cuts. Only materials with `rotate: true` (sheets by default, tied to `kind === 'sheet'`) may rotate parts. Boards keep grain along the length. Each bin is one purchased piece of stock.
- `boardSVG()` draws diagrams for both the screen and print. Print output is built separately by `buildPrint()` into `#print-area`, followed by `window.print()`.

## Conventions
- UI copy is written for beginner woodworkers: plain language, typographic quotes/primes (`’`, `″`, `×`), and safety notes in tool data.
- Prices and sizes in `data.js` are rough US estimates that users can edit in the app.
