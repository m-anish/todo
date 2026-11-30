-- todo.starstucklab.com schema
-- Priorities: 0 = P0 (now) .. 3 = P3 (someday). Status: open | done.
-- `waiting_on` says whose move it is: 'anish', 'claude', or '' (nobody in particular).

CREATE TABLE projects (
  slug        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort        INTEGER NOT NULL DEFAULT 100,
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project     TEXT NOT NULL REFERENCES projects(slug) ON UPDATE CASCADE,
  title       TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  priority    INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  waiting_on  TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  closed_at   TEXT
);
CREATE INDEX items_project_status ON items(project, status, priority);

CREATE TABLE comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  author      TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment','event')),
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX comments_item ON comments(item_id, id);
