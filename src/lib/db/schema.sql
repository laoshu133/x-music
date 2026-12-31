CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  display_name TEXT,
  last_login_at TEXT,
  last_login_ip TEXT,
  last_active_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS qq_authorizations (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  music_active_at INTEGER,
  qq_uin TEXT NOT NULL UNIQUE,
  qq_nickname TEXT,
  encrypted_cookie TEXT NOT NULL,
  encrypted_uin TEXT,
  qqmusic_key TEXT,
  auth_state TEXT NOT NULL DEFAULT 'active' CHECK (auth_state IN ('active', 'expired')),
  auth_checked_at TEXT,
  auth_error TEXT,
  credential_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS qq_renewals (
  user_id TEXT PRIMARY KEY REFERENCES qq_authorizations(user_id) ON DELETE CASCADE,
  failed INTEGER NOT NULL DEFAULT 0,
  key_refresh_at INTEGER
);
DROP INDEX IF EXISTS idx_qq_renewals_due;
INSERT OR IGNORE INTO qq_renewals(user_id) SELECT user_id FROM qq_authorizations;
CREATE TRIGGER IF NOT EXISTS qq_renewal_added AFTER INSERT ON qq_authorizations BEGIN
  INSERT INTO qq_renewals(user_id) VALUES (NEW.user_id);
END;
CREATE TRIGGER IF NOT EXISTS qq_renewal_changed AFTER UPDATE OF encrypted_cookie,auth_state ON qq_authorizations BEGIN
  UPDATE qq_renewals SET failed=0, key_refresh_at=NULL WHERE user_id=NEW.user_id;
END;

CREATE TABLE IF NOT EXISTS qq_auth_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('qr', 'mobile')),
  payload_encrypted TEXT NOT NULL,
  verifier_hash TEXT NOT NULL,
  base_credential_version INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_qq_auth_attempts_user ON qq_auth_attempts(user_id, expires_at);

CREATE TABLE IF NOT EXISTS player_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  player_password_encrypted TEXT NOT NULL,
  source_webdav_dsn TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS player_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_player_tokens_user ON player_tokens(user_id, expires_at);

CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  songmid TEXT NOT NULL,
  name TEXT NOT NULL,
  singer TEXT NOT NULL,
  album_name TEXT,
  album_id TEXT,
  interval TEXT,
  image_url TEXT,
  raw_json TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source, songmid)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'user')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  dedupe_key TEXT,
  archive_source TEXT,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((scope = 'global' AND user_id IS NULL) OR (scope = 'user' AND user_id IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS clear_archive_source AFTER UPDATE OF status ON jobs
WHEN NEW.archive_source IS NOT NULL AND NEW.status NOT IN ('queued','running')
BEGIN
  UPDATE jobs SET archive_source=NULL WHERE id=NEW.id;
END;

CREATE TABLE IF NOT EXISTS job_reports (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  result_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_status_type ON jobs(status, type);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, status, updated_at);

CREATE TABLE IF NOT EXISTS play_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  quality TEXT NOT NULL,
  binding TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'local',
  reported_at TEXT,
  archive_requested INTEGER NOT NULL DEFAULT 0,
  played_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_play_events_user ON play_events(user_id, played_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS resource_cache (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cache_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  url TEXT NOT NULL,
  file_path TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_accessed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_resource_cache_source_type
  ON resource_cache(source, resource_type, updated_at);

CREATE UNIQUE INDEX IF NOT EXISTS jobs_pending ON jobs(type, IFNULL(user_id,''), dedupe_key)
  WHERE status IN ('queued','running') AND dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(type,status,next_run_at,attempts,created_at);
CREATE INDEX IF NOT EXISTS idx_play_binding ON play_events(user_id,binding,track_id,played_at);

CREATE TABLE IF NOT EXISTS playback_sessions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  binding TEXT NOT NULL,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  max_position_ms INTEGER NOT NULL DEFAULT 0,
  event_id INTEGER REFERENCES play_events(id) ON DELETE SET NULL,
  updated_ms INTEGER NOT NULL,
  ended INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id,binding,track_id,session_key)
);

CREATE TABLE IF NOT EXISTS music_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,scope,resource)
);
