// todo.starstucklab.com — one project-wise todo list shared by Anish and Claude.
//
// Cloudflare Worker + D1. Cloudflare Access sits in front of the whole hostname;
// this Worker also verifies the Access JWT itself and fails closed, so the app is
// never readable without Access, even if a route or policy is misconfigured.
//
// Identity (who wrote a comment, who closed an item) comes from the JWT:
//   browser login (email claim)  -> "anish" (OWNER_NAME) when it matches OWNER_EMAIL
//   Access service token         -> "claude"

import UI from './ui.html';

const PRIORITY_RE = /^[Pp]?([0-3])$/;
// The lab's names for 0..3. Numbers stay the storage and sort key; names are what people see.
const PRIORITY_NAMES = ['Smoking', 'Iron hot', 'On the bench', 'Heat death'];
const PRIORITY_BY_NAME = new Map(PRIORITY_NAMES.map((n, i) => [n.toLowerCase().replace(/[^a-z]/g, ''), i]));
const WAITING = new Set(['', 'anish', 'claude']);
const API_INDEX = {
  app: 'todo.starstucklab.com',
  auth: 'Cloudflare Access: browser login, or service-token headers CF-Access-Client-Id / CF-Access-Client-Secret',
  priorities: { 0: 'Smoking', 1: 'Iron hot', 2: 'On the bench', 3: 'Heat death' },
  endpoints: [
    'GET    /api/summary                      projects with counts, items waiting on claude/anish, P0-P1, recent activity',
    'GET    /api/whoami',
    'GET    /api/projects[?archived=1]',
    'POST   /api/projects                     {slug, name, description?, sort?}',
    'PATCH  /api/projects/:slug               {name?, description?, sort?, archived?, slug?}',
    'GET    /api/items?status=open|done|all&project=a,b&priority=0,1&waiting_on=claude&q=text&source=text&updated_since=ISO&limit=N',
    'POST   /api/items                        {project, title, notes?, priority?, waiting_on?, source?, estimate_pct?, comment?} or an array of them',
    'GET    /api/items/:id                    item with its comment thread',
    'PATCH  /api/items/:id                    {title?, notes?, priority?, status?, waiting_on?, project?, source?, estimate_pct?, spent_pct?, comment?}',
    '                                         estimate_pct / spent_pct: % of one 5-hour Claude window (null clears)',
    'POST   /api/items/:id/close              {comment?}',
    'POST   /api/items/:id/reopen             {comment?}',
    'DELETE /api/items/:id                    browser login only',
    'GET    /api/items/:id/comments',
    'POST   /api/items/:id/comments           {body, author?, waiting_on?}  author may be "claude:<label>" for service tokens',
    'GET    /api/usage[?limit=N]                 latest Claude plan reading + history (5-hour, weekly, extra usage)',
    'POST   /api/usage                        a get_usage result: {plan:{plan, windows:[{label, percentUsed, resetsAt}], extraUsage}}',
    'GET    /api/export',
  ],
};
const LIMITS = { title: 300, notes: 20000, body: 20000, source: 500, name: 120, description: 2000 };

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...err.extra }, err.status);
      console.error(err && err.stack || err);
      return json({ error: 'internal error' }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

// ---------------------------------------------------------------- routing

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  const me = await identify(request, env);
  if (!me) {
    if (path.startsWith('/api')) return json({ error: 'not signed in (Cloudflare Access)' }, 401);
    return new Response('Sign-in required. This app sits behind Cloudflare Access.', { status: 401 });
  }

  if (path === '/' && method === 'GET') {
    return new Response(UI, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS } });
  }
  if (!path.startsWith('/api')) return json({ error: 'not found' }, 404);

  if (method !== 'GET' && method !== 'HEAD') guardMutation(request, url);

  const db = env.DB;
  const seg = path.split('/').slice(2); // after /api

  if (seg.length === 0 || seg[0] === '') return json(API_INDEX);

  // /api/whoami
  if (seg[0] === 'whoami') return json(me);

  // /api/summary — the "check back" view for Claude
  if (seg[0] === 'summary' && method === 'GET') return json(await summary(db));

  // /api/usage — readings of the Claude plan's limits, posted by Claude sessions
  if (seg[0] === 'usage' && seg.length === 1) {
    if (method === 'GET') {
      const limit = Math.min(Math.max(int(url.searchParams.get('limit') || 1, 'limit'), 1), 500);
      const r = await db.prepare('SELECT * FROM usage_snapshots ORDER BY id DESC LIMIT ?').bind(limit).all();
      const rows = r.results.map((x) => ({ ...x, data: JSON.parse(x.data) }));
      return json({ latest: rows[0] || null, history: rows });
    }
    if (method === 'POST') {
      const b = await body(request);
      const data = normaliseUsage(b);
      const source = str(b.source || me.who, 'source', LIMITS.source);
      const row = await db.prepare('INSERT INTO usage_snapshots (source, data) VALUES (?, ?) RETURNING *')
        .bind(source, JSON.stringify(data)).first();
      return json({ ...row, data }, 201);
    }
  }

  // /api/export — everything, for backups
  if (seg[0] === 'export' && method === 'GET') {
    const [p, i, c] = await db.batch([
      db.prepare('SELECT * FROM projects ORDER BY sort, slug'),
      db.prepare('SELECT * FROM items ORDER BY id'),
      db.prepare('SELECT * FROM comments ORDER BY id'),
    ]);
    return json({ exported_at: now(), projects: p.results, items: i.results, comments: c.results });
  }

  // /api/projects[/:slug]
  if (seg[0] === 'projects') {
    if (seg.length === 1 && method === 'GET') return json(await listProjects(db, url));
    if (seg.length === 1 && method === 'POST') return json(await createProject(db, await body(request)), 201);
    if (seg.length === 2 && method === 'GET') return json(await getProject(db, seg[1]));
    if (seg.length === 2 && method === 'PATCH') return json(await updateProject(db, seg[1], await body(request)));
  }

  // /api/items[/:id[/close|/reopen|/comments]]
  if (seg[0] === 'items') {
    if (seg.length === 1 && method === 'GET') return json(await listItems(db, url));
    if (seg.length === 1 && method === 'POST') {
      const b = await body(request);
      if (Array.isArray(b)) {
        const out = [];
        for (const one of b) out.push(await createItem(db, one, me));
        return json(out, 201);
      }
      return json(await createItem(db, b, me), 201);
    }
    const id = intId(seg[1]);
    if (seg.length === 2 && method === 'GET') return json(await getItem(db, id, true));
    if (seg.length === 2 && method === 'PATCH') return json(await updateItem(db, id, await body(request), me));
    if (seg.length === 2 && method === 'DELETE') return json(await deleteItem(db, id, me));
    if (seg.length === 3 && method === 'POST' && (seg[2] === 'close' || seg[2] === 'reopen')) {
      const b = await body(request, true);
      return json(await updateItem(db, id, { status: seg[2] === 'close' ? 'done' : 'open', comment: b.comment }, me));
    }
    if (seg.length === 3 && seg[2] === 'comments' && method === 'GET') {
      await getItem(db, id, false);
      const r = await db.prepare('SELECT * FROM comments WHERE item_id = ? ORDER BY id').bind(id).all();
      return json(r.results);
    }
    if (seg.length === 3 && seg[2] === 'comments' && method === 'POST') {
      const b = await body(request);
      await getItem(db, id, false);
      const text = str(b.body, 'body', LIMITS.body, true);
      const author = authorFor(me, b.author);
      const c = await db.prepare('INSERT INTO comments (item_id, author, kind, body) VALUES (?, ?, \'comment\', ?) RETURNING *')
        .bind(id, author, text).first();
      const patch = ['updated_at = ?']; const vals = [now()];
      if (b.waiting_on !== undefined) { patch.push('waiting_on = ?'); vals.push(waiting(b.waiting_on)); }
      await db.prepare(`UPDATE items SET ${patch.join(', ')} WHERE id = ?`).bind(...vals, id).run();
      return json(c, 201);
    }
  }

  return json({ error: 'not found', hint: 'see GET /api for the endpoint list' }, 404);
}

// ---------------------------------------------------------------- auth

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};

async function identify(request, env) {
  // Local `wrangler dev` only: DEV_USER lives in the gitignored .dev.vars and is never
  // uploaded; it also stops working the moment Access is configured. (wrangler dev
  // rewrites the request host to the route, so a hostname check can't tell dev apart.)
  if (env.DEV_USER && !env.ACCESS_AUD) {
    const as = request.headers.get('x-dev-user'); // lets local tests act as claude
    return { who: as || env.DEV_USER, via: as === 'claude' ? 'service-token' : 'dev' };
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null; // not configured: fail closed
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  const claims = await verifyAccessJwt(token, env);
  if (!claims) return null;
  if (claims.email) {
    const owner = (env.OWNER_EMAIL || '').toLowerCase();
    const who = owner && claims.email.toLowerCase() === owner ? (env.OWNER_NAME || 'anish') : claims.email;
    return { who, via: 'browser' };
  }
  if (claims.common_name) return { who: 'claude', via: 'service-token' };
  return null;
}

// A service-token caller may sign as "claude" or "claude:<session or repo>".
function authorFor(me, requested) {
  if (requested === undefined || requested === null || requested === '') return me.who;
  const r = String(requested).trim();
  if (me.who === 'claude' && /^claude([:/][\w.\- ]{1,60})?$/.test(r)) return r;
  if (r === me.who) return r;
  throw new HttpError(400, `you can only write as ${me.who}${me.who === 'claude' ? ' or claude:<label>' : ''}`);
}

let jwksCache = { at: 0, keys: new Map(), team: '' };

async function verifyAccessJwt(token, env) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, claims;
  try {
    header = JSON.parse(b64urlText(parts[0]));
    claims = JSON.parse(b64urlText(parts[1]));
  } catch { return null; }
  if (header.alg !== 'RS256' || !header.kid) return null;

  const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/$/, '');
  let key = await jwk(team, header.kid, false);
  if (!key) key = await jwk(team, header.kid, true); // key rotation
  if (!key) return null;

  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;

  const t = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp < t - 30) return null;
  if (typeof claims.nbf === 'number' && claims.nbf > t + 30) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (claims.iss !== `https://${team}`) return null;
  return claims;
}

async function jwk(team, kid, refresh) {
  const stale = Date.now() - jwksCache.at > 3600_000 || jwksCache.team !== team;
  if (refresh || stale) {
    const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!r.ok) return null;
    const { keys = [] } = await r.json();
    const map = new Map();
    for (const k of keys) {
      map.set(k.kid, await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    jwksCache = { at: Date.now(), keys: map, team };
  }
  return jwksCache.keys.get(kid) || null;
}

function b64urlBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }

// Mutations must be JSON and, from a browser, same-origin. A cross-site form
// cannot send application/json without a CORS preflight, which we never grant.
function guardMutation(request, url) {
  const ct = request.headers.get('content-type') || '';
  const len = request.headers.get('content-length');
  const hasBody = len !== null ? len !== '0' : request.body !== null;
  if (hasBody && !ct.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'send JSON (content-type: application/json)');
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw new HttpError(403, 'cross-origin request refused');
}

// ---------------------------------------------------------------- projects

async function listProjects(db, url) {
  const all = url.searchParams.get('archived') === '1';
  const r = await db.prepare(`
    SELECT p.*,
      COALESCE(SUM(i.status = 'open'), 0) AS open,
      COALESCE(SUM(i.status = 'done'), 0) AS done,
      COALESCE(SUM(i.status = 'open' AND i.priority = 0), 0) AS p0,
      COALESCE(SUM(i.status = 'open' AND i.priority = 1), 0) AS p1,
      COALESCE(SUM(i.status = 'open' AND i.waiting_on = 'claude'), 0) AS waiting_on_claude,
      COALESCE(SUM(i.status = 'open' AND i.waiting_on = 'anish'), 0) AS waiting_on_anish
    FROM projects p LEFT JOIN items i ON i.project = p.slug
    ${all ? '' : 'WHERE p.archived = 0'}
    GROUP BY p.slug ORDER BY p.sort, p.slug`).all();
  return r.results;
}

async function getProject(db, slug) {
  const p = await db.prepare('SELECT * FROM projects WHERE slug = ?').bind(slug).first();
  if (!p) throw new HttpError(404, `no project "${slug}"`);
  return p;
}

async function createProject(db, b) {
  const slug = slugify(b.slug || b.name);
  if (!slug) throw new HttpError(400, 'slug or name required');
  const name = str(b.name || slug, 'name', LIMITS.name, true);
  const description = str(b.description || '', 'description', LIMITS.description);
  const sort = b.sort === undefined ? 100 : int(b.sort, 'sort');
  try {
    return await db.prepare('INSERT INTO projects (slug, name, description, sort) VALUES (?, ?, ?, ?) RETURNING *')
      .bind(slug, name, description, sort).first();
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, `project "${slug}" exists`);
    throw e;
  }
}

async function updateProject(db, slug, b) {
  await getProject(db, slug);
  const set = []; const vals = [];
  if (b.name !== undefined) { set.push('name = ?'); vals.push(str(b.name, 'name', LIMITS.name, true)); }
  if (b.description !== undefined) { set.push('description = ?'); vals.push(str(b.description, 'description', LIMITS.description)); }
  if (b.sort !== undefined) { set.push('sort = ?'); vals.push(int(b.sort, 'sort')); }
  if (b.archived !== undefined) { set.push('archived = ?'); vals.push(b.archived ? 1 : 0); }
  let newSlug = slug;
  if (b.slug !== undefined && slugify(b.slug) !== slug) {
    newSlug = slugify(b.slug);
    if (!newSlug) throw new HttpError(400, 'bad slug');
    set.push('slug = ?'); vals.push(newSlug);
  }
  if (!set.length) throw new HttpError(400, 'nothing to change');
  set.push('updated_at = ?'); vals.push(now());
  if (newSlug !== slug) {
    // D1 enforces foreign keys; move items in the same batch.
    await db.batch([
      db.prepare('PRAGMA defer_foreign_keys = on'),
      db.prepare(`UPDATE projects SET ${set.join(', ')} WHERE slug = ?`).bind(...vals, slug),
      db.prepare('UPDATE items SET project = ? WHERE project = ?').bind(newSlug, slug),
    ]);
  } else {
    await db.prepare(`UPDATE projects SET ${set.join(', ')} WHERE slug = ?`).bind(...vals, slug).run();
  }
  return getProject(db, newSlug);
}

// ---------------------------------------------------------------- items

async function listItems(db, url) {
  const q = url.searchParams;
  const where = []; const vals = []; // bound strictly left to right
  const status = q.get('status') || 'open';
  if (status !== 'all') { where.push('i.status = ?'); vals.push(status === 'done' ? 'done' : 'open'); }
  if (q.get('project')) {
    const ps = q.get('project').split(',').filter(Boolean);
    where.push(`i.project IN (${ps.map(() => '?').join(',')})`); vals.push(...ps);
  }
  if (q.get('priority')) {
    const ps = q.get('priority').split(',').map((p) => priority(p));
    where.push(`i.priority IN (${ps.map(() => '?').join(',')})`); vals.push(...ps);
  }
  if (q.has('waiting_on')) { where.push('i.waiting_on = ?'); vals.push(waiting(q.get('waiting_on'))); }
  if (q.get('source')) { where.push('i.source LIKE ?'); vals.push(`%${q.get('source')}%`); }
  if (q.get('q')) {
    const term = `%${q.get('q')}%`;
    where.push('(i.title LIKE ? OR i.notes LIKE ? OR i.source LIKE ? OR EXISTS (SELECT 1 FROM comments c WHERE c.item_id = i.id AND c.body LIKE ?))');
    vals.push(term, term, term, term);
  }
  if (q.get('updated_since')) { where.push('i.updated_at >= ?'); vals.push(q.get('updated_since')); }
  const limit = Math.min(Math.max(int(q.get('limit') || 500, 'limit'), 1), 2000);
  const r = await db.prepare(`
    SELECT i.*, (SELECT COUNT(*) FROM comments c WHERE c.item_id = i.id AND c.kind = 'comment') AS comment_count
    FROM items i ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY i.status = 'done', i.priority, i.updated_at DESC LIMIT ${limit}`).bind(...vals).all();
  return r.results;
}

async function getItem(db, id, withComments) {
  const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
  if (!item) throw new HttpError(404, `no item ${id}`);
  if (withComments) {
    const r = await db.prepare('SELECT * FROM comments WHERE item_id = ? ORDER BY id').bind(id).all();
    item.comments = r.results;
  }
  return item;
}

async function createItem(db, b, me) {
  if (!b || typeof b !== 'object') throw new HttpError(400, 'item must be an object');
  const project = String(b.project || '').trim();
  const known = await db.prepare('SELECT slug FROM projects WHERE slug = ?').bind(project).first();
  if (!known) {
    const all = await db.prepare('SELECT slug FROM projects WHERE archived = 0 ORDER BY sort').all();
    throw new HttpError(400, `unknown project "${project}"`, { projects: all.results.map((r) => r.slug) });
  }
  const title = str(b.title, 'title', LIMITS.title, true);
  const notes = str(b.notes || '', 'notes', LIMITS.notes);
  const pr = b.priority === undefined ? 2 : priority(b.priority);
  const w = waiting(b.waiting_on || '');
  const source = str(b.source || '', 'source', LIMITS.source);
  const status = b.status === 'done' ? 'done' : 'open';
  const est = pct(b.estimate_pct, 'estimate_pct');
  const t = now();
  const item = await db.prepare(`INSERT INTO items (project, title, notes, priority, status, waiting_on, source, estimate_pct, created_by, created_at, updated_at, closed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .bind(project, title, notes, pr, status, w, source, est, me.who, t, t, status === 'done' ? t : null).first();
  if (b.comment) {
    await db.prepare('INSERT INTO comments (item_id, author, body) VALUES (?, ?, ?)')
      .bind(item.id, authorFor(me, b.author), str(b.comment, 'comment', LIMITS.body)).run();
  }
  return item;
}

async function updateItem(db, id, b, me) {
  const before = await getItem(db, id, false);
  const set = []; const vals = []; const events = [];
  const t = now();
  if (b.title !== undefined) {
    const v = str(b.title, 'title', LIMITS.title, true);
    if (v !== before.title) { set.push('title = ?'); vals.push(v); events.push(`renamed from "${before.title}"`); }
  }
  if (b.notes !== undefined) {
    const v = str(b.notes, 'notes', LIMITS.notes);
    if (v !== before.notes) { set.push('notes = ?'); vals.push(v); events.push('edited notes'); }
  }
  if (b.priority !== undefined) {
    const v = priority(b.priority);
    if (v !== before.priority) { set.push('priority = ?'); vals.push(v); events.push(`${PRIORITY_NAMES[before.priority]} → ${PRIORITY_NAMES[v]}`); }
  }
  if (b.waiting_on !== undefined) {
    const v = waiting(b.waiting_on);
    if (v !== before.waiting_on) { set.push('waiting_on = ?'); vals.push(v); events.push(v ? `waiting on ${v}` : 'no longer waiting on anyone'); }
  }
  if (b.estimate_pct !== undefined) {
    const v = pct(b.estimate_pct, 'estimate_pct');
    if (v !== before.estimate_pct) { set.push('estimate_pct = ?'); vals.push(v); events.push(v === null ? 'estimate cleared' : `estimate ~${v}% of a 5-hour window`); }
  }
  if (b.spent_pct !== undefined) {
    const v = pct(b.spent_pct, 'spent_pct');
    if (v !== before.spent_pct) { set.push('spent_pct = ?'); vals.push(v); events.push(v === null ? 'actual cleared' : `took ${v}% of a 5-hour window`); }
  }
  if (b.source !== undefined) {
    const v = str(b.source, 'source', LIMITS.source);
    if (v !== before.source) { set.push('source = ?'); vals.push(v); }
  }
  if (b.project !== undefined && b.project !== before.project) {
    const p = await db.prepare('SELECT slug FROM projects WHERE slug = ?').bind(b.project).first();
    if (!p) throw new HttpError(400, `unknown project "${b.project}"`);
    set.push('project = ?'); vals.push(b.project); events.push(`moved from ${before.project} to ${b.project}`);
  }
  if (b.status !== undefined) {
    if (b.status !== 'open' && b.status !== 'done') throw new HttpError(400, 'status is open or done');
    if (b.status !== before.status) {
      set.push('status = ?', 'closed_at = ?'); vals.push(b.status, b.status === 'done' ? t : null);
      events.push(b.status === 'done' ? 'closed' : 'reopened');
    }
  }
  const stmts = [];
  if (set.length) {
    set.push('updated_at = ?'); vals.push(t);
    stmts.push(db.prepare(`UPDATE items SET ${set.join(', ')} WHERE id = ?`).bind(...vals, id));
  }
  if (events.length) {
    stmts.push(db.prepare('INSERT INTO comments (item_id, author, kind, body, created_at) VALUES (?, ?, \'event\', ?, ?)')
      .bind(id, me.who, events.join('; '), t));
  }
  if (b.comment) {
    stmts.push(db.prepare('INSERT INTO comments (item_id, author, body, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, authorFor(me, b.author), str(b.comment, 'comment', LIMITS.body), t));
    if (!set.length) stmts.push(db.prepare('UPDATE items SET updated_at = ? WHERE id = ?').bind(t, id));
  }
  if (stmts.length) await db.batch(stmts);
  return getItem(db, id, true);
}

async function deleteItem(db, id, me) {
  if (me.via === 'service-token') throw new HttpError(403, 'Claude closes items; only Anish deletes them (from the web UI)');
  await getItem(db, id, false);
  await db.batch([
    db.prepare('DELETE FROM comments WHERE item_id = ?').bind(id),
    db.prepare('DELETE FROM items WHERE id = ?').bind(id),
  ]);
  return { deleted: id };
}

async function summary(db) {
  const [projects, waitingClaude, waitingAnish, top, recent, usage] = await Promise.all([
    listProjects(db, new URL('http://x/')),
    db.prepare("SELECT id, project, priority, title, estimate_pct FROM items WHERE status = 'open' AND waiting_on = 'claude' ORDER BY priority, updated_at DESC").all(),
    db.prepare("SELECT id, project, priority, title FROM items WHERE status = 'open' AND waiting_on = 'anish' ORDER BY priority, updated_at DESC").all(),
    db.prepare("SELECT id, project, priority, title, waiting_on FROM items WHERE status = 'open' AND priority <= 1 ORDER BY priority, updated_at DESC").all(),
    db.prepare(`SELECT c.item_id, i.title, i.project, c.author, c.kind, substr(c.body, 1, 200) AS body, c.created_at
      FROM comments c JOIN items i ON i.id = c.item_id ORDER BY c.id DESC LIMIT 20`).all(),
    db.prepare('SELECT * FROM usage_snapshots ORDER BY id DESC LIMIT 1').first(),
  ]);
  return {
    generated_at: now(),
    projects: projects.map(({ slug, name, open, p0, p1, waiting_on_claude, waiting_on_anish }) =>
      ({ slug, name, open, p0, p1, waiting_on_claude, waiting_on_anish })),
    waiting_on_claude: waitingClaude.results,
    waiting_on_anish: waitingAnish.results,
    p0_p1: top.results,
    recent_activity: recent.results,
    usage: usage ? { taken_at: usage.taken_at, source: usage.source, ...JSON.parse(usage.data) } : null,
    claude_queue_estimate_pct: waitingClaude.results.reduce((n, i) => n + (i.estimate_pct || 0), 0),
    claude_queue_unestimated: waitingClaude.results.filter((i) => i.estimate_pct === null).length,
  };
}

// Accepts the whole get_usage result ({plan: {...}, context: {...}}) or just its plan part,
// keeps only the limit windows and extra usage, and checks the shapes.
function normaliseUsage(b) {
  const p = b && typeof b === 'object' ? (b.plan && typeof b.plan === 'object' ? b.plan : b) : null;
  if (!p || !Array.isArray(p.windows)) throw new HttpError(400, 'expected {plan: {windows: [...]}} from get_usage');
  if (p.windows.length > 12) throw new HttpError(400, 'too many windows');
  const windows = p.windows.map((w) => {
    const used = Number(w.percentUsed);
    if (!Number.isFinite(used) || used < 0 || used > 1000) throw new HttpError(400, 'percentUsed must be a number');
    const resetsAt = w.resetsAt ? String(w.resetsAt) : null;
    if (resetsAt && Number.isNaN(Date.parse(resetsAt))) throw new HttpError(400, 'resetsAt must be a date');
    return { label: str(String(w.label || 'window'), 'label', 80), percentUsed: used, resetsAt };
  });
  const out = { plan: str(String(p.plan || ''), 'plan', 40), status: str(String(p.status || 'ok'), 'status', 40), windows };
  const x = p.extraUsage;
  if (x && typeof x === 'object') {
    out.extraUsage = {
      enabled: !!x.enabled,
      percentUsed: Number.isFinite(Number(x.percentUsed)) ? Number(x.percentUsed) : null,
      spent: x.spent != null ? str(String(x.spent), 'spent', 20) : null,
      monthlyLimit: x.monthlyLimit != null ? str(String(x.monthlyLimit), 'monthlyLimit', 20) : null,
      currency: str(String(x.currency || 'USD'), 'currency', 8),
    };
  }
  return out;
}

function pct(v, field) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new HttpError(400, `${field} is a percent of one 5-hour window (0-1000) or null`);
  return Math.round(n);
}

// ---------------------------------------------------------------- helpers

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS },
  });
}

async function body(request, optional = false) {
  const text = await request.text();
  if (!text) { if (optional) return {}; throw new HttpError(400, 'JSON body required'); }
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'body is not valid JSON'); }
}

function now() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }

function str(v, field, max, required = false) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be a string`);
  const s = field === 'notes' || field === 'body' || field === 'comment' || field === 'description' ? v.replace(/\s+$/, '') : v.trim();
  if (required && !s) throw new HttpError(400, `${field} required`);
  if (s.length > max) throw new HttpError(400, `${field} longer than ${max} characters`);
  return s;
}

function int(v, field) {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new HttpError(400, `${field} must be an integer`);
  return n;
}

function intId(v) {
  if (!/^\d+$/.test(v || '')) throw new HttpError(404, 'not found');
  return Number(v);
}

function priority(v) {
  const m = PRIORITY_RE.exec(String(v).trim());
  if (m) return Number(m[1]);
  const byName = PRIORITY_BY_NAME.get(String(v).toLowerCase().replace(/[^a-z]/g, ''));
  if (byName !== undefined) return byName;
  throw new HttpError(400, `priority is 0-3, "P0".."P3", or one of: ${PRIORITY_NAMES.join(', ')}`);
}

function waiting(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!WAITING.has(s)) throw new HttpError(400, 'waiting_on is "anish", "claude" or ""');
  return s;
}

function slugify(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}
