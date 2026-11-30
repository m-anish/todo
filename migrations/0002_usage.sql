-- Claude plan usage: estimates per item, actuals after the work, and readings of the plan's windows.
-- The unit is "% of one 5-hour window" because that is what a Pro plan actually rations.

ALTER TABLE items ADD COLUMN estimate_pct INTEGER;   -- Claude's guess before starting
ALTER TABLE items ADD COLUMN spent_pct INTEGER;      -- what it actually took (5-hour % before vs after)

-- One reading of the plan limits, as a Claude session's get_usage tool reports them.
-- `data` is the JSON {plan, windows:[{label, percentUsed, resetsAt}], extraUsage:{...}},
-- kept whole so new window kinds (per-model weekly, etc.) need no migration.
CREATE TABLE usage_snapshots (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  source    TEXT NOT NULL DEFAULT '',
  data      TEXT NOT NULL
);
CREATE INDEX usage_snapshots_taken ON usage_snapshots(taken_at);
