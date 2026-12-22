-- valuechain worker — D1 schema
-- Apply once:  wrangler d1 execute valuechain-db --remote --file=schema.sql

-- Current index members per sector, replaced whole on each daily sync.
CREATE TABLE IF NOT EXISTS vc_members(
  sector TEXT NOT NULL,
  symbol TEXT NOT NULL,
  weight REAL,
  rank INTEGER,
  seen_at TEXT,
  PRIMARY KEY(sector, symbol)
);

-- One annual-report reading per company, year and depth.
-- tier:   deep (top constituents) | short (the rest)
-- status: ok | unusable (report says nothing useful) | no_ar (no report for
--         this year yet) | retry (transient failure) | failed (gave up for now)
-- Only ok/unusable are real findings. no_ar, retry and failed come back
-- when next_try passes, so an upstream outage is never stored as a fact.
CREATE TABLE IF NOT EXISTS vc_reads(
  sector TEXT NOT NULL,
  symbol TEXT NOT NULL,
  fy TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL,
  body TEXT,
  note TEXT,
  tries INTEGER DEFAULT 0,
  next_try TEXT,
  chain_ver INTEGER,
  updated_at TEXT,
  PRIMARY KEY(sector, symbol, fy, tier)
);

-- The merged chain built from the deep reads (stages, nodes, edges).
CREATE TABLE IF NOT EXISTS vc_chains(
  sector TEXT NOT NULL,
  fy TEXT NOT NULL,
  base TEXT NOT NULL,
  base_members TEXT NOT NULL,
  ver INTEGER NOT NULL,
  built_at TEXT,
  PRIMARY KEY(sector, fy)
);

-- What the site reads: base chain + short-read placements, current members only.
CREATE TABLE IF NOT EXISTS vc_out(
  sector TEXT PRIMARY KEY,
  fy TEXT,
  json TEXT NOT NULL,
  updated_at TEXT
);

-- Manual annual-report PDF link, for when the NSE lane can't serve a file.
CREATE TABLE IF NOT EXISTS vc_ar_override(
  symbol TEXT NOT NULL,
  fy TEXT NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY(symbol, fy)
);

-- Small key/value state (round-robin cursor, last member sync per sector).
CREATE TABLE IF NOT EXISTS vc_state(
  k TEXT PRIMARY KEY,
  v TEXT
);
