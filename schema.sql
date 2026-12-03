-- Green & Umin Web - Cloudflare D1 Schema
CREATE TABLE IF NOT EXISTS green_umin_drafts (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
