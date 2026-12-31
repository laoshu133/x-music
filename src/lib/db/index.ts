import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { decryptSecret } from '@/lib/security'
import { appConfig } from '@/lib/config'

const schemaVersion = 3
const databasePath = appConfig.databaseUrl.startsWith('file:')
  ? appConfig.databaseUrl.slice('file:'.length)
  : appConfig.databaseUrl

const resolvedDatabasePath = path.resolve(databasePath)
fs.mkdirSync(path.dirname(resolvedDatabasePath), { recursive: true })

const schemaPath = path.join(process.cwd(), 'src/lib/db/schema.sql')

export const db = withDatabaseInitLock(() => {
  const database = new Database(resolvedDatabasePath)
  database.pragma('busy_timeout = 5000')
  database.pragma('journal_mode = WAL')
  database.pragma('foreign_keys = ON')

  database.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)

  const currentVersion = Number((database.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value ?? 0)
  if (currentVersion > schemaVersion) throw new Error('Database schema is newer than this server')
  if (currentVersion < 2 && hasLegacyAccountSchema(database)) {
    backupBeforeBetaReset(database)
    resetLegacyUserData(database)
  }

  const upgrade = currentVersion < schemaVersion && Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_emby_profiles'"
  ).get())
  if (upgrade) backupBeforeBetaReset(database)
  database.transaction(() => {
    if (upgrade) database.exec(`
      ALTER TABLE user_emby_profiles RENAME TO player_profiles;
      ALTER TABLE qq_authorizations ADD COLUMN music_active_at INTEGER;
      ALTER TABLE jobs ADD COLUMN dedupe_key TEXT;
      ALTER TABLE play_events ADD COLUMN binding TEXT NOT NULL DEFAULT '';
      ALTER TABLE play_events ADD COLUMN origin TEXT NOT NULL DEFAULT 'local';
      ALTER TABLE play_events ADD COLUMN reported_at TEXT;
      ALTER TABLE play_events ADD COLUMN archive_requested INTEGER NOT NULL DEFAULT 0;
      UPDATE play_events SET binding=COALESCE((SELECT qq_uin FROM qq_authorizations q WHERE q.user_id=play_events.user_id),'');
      UPDATE jobs SET status='archived', payload_json='{}', error=NULL;
      DROP TABLE IF EXISTS user_track_sync_requests;
      DROP TABLE IF EXISTS sync_events;
      DROP TABLE IF EXISTS remote_mappings;
      DROP TABLE IF EXISTS track_files;
      DROP TABLE IF EXISTS user_favorites;
      DROP TABLE IF EXISTS subsonic_playlists;
      DROP TABLE IF EXISTS subsonic_stars;
      DELETE FROM app_settings WHERE key LIKE 'subsonic.comment.%'
        OR key IN ('qq.syncFavorites','qq.enabled','qq.syncPlaylists','qq.syncPlayHistory');
    `)
    const jobColumns = database.pragma('table_info(jobs)') as {name: string}[]
    if (jobColumns.some(c => c.name === 'archive_source')) {
      const rows = database.prepare('SELECT id, archive_source FROM jobs WHERE archive_source IS NOT NULL').all() as
        {id: number; archive_source: string}[]
      const migrate = database.prepare("UPDATE jobs SET payload_json=json_set(payload_json,'$.playback',json(?)) WHERE id=?")
      for (const row of rows) {
        const { resolved } = JSON.parse(decryptSecret(row.archive_source))
        migrate.run(JSON.stringify(resolved), row.id)
      }
      database.exec('DROP TRIGGER IF EXISTS clear_archive_source; ALTER TABLE jobs DROP COLUMN archive_source')
    }
    const renewalColumns = database.pragma('table_info(qq_renewals)') as {name: string}[]
    if (renewalColumns.length && !renewalColumns.some(c => c.name === 'key_refresh_at')) {
      database.exec('ALTER TABLE qq_renewals ADD COLUMN key_refresh_at INTEGER; DROP TRIGGER IF EXISTS qq_renewal_changed')
    }
    database.exec(fs.readFileSync(schemaPath, 'utf8'))
    // Retire legacy update jobs without losing their history or retrying them on restart.
    database.prepare(`UPDATE jobs SET status='archived', next_run_at=NULL
      WHERE type='system.dependencies.refresh' AND status IN ('queued','running','warning','failed','skipped')`).run()
    if (process.env.NODE_ENV === 'test') createLegacyTestView(database)
    if (currentVersion < schemaVersion) database.prepare(`
      INSERT INTO app_meta (key, value, updated_at)
      VALUES ('schema_version', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(String(schemaVersion))

  })()
  return database
})

function hasLegacyAccountSchema(database: Database.Database): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get())
}

function backupBeforeBetaReset(database: Database.Database): void {
  if (process.env.NODE_ENV === 'test' || databasePath === ':memory:') return
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupPath = `${resolvedDatabasePath}.pre-user-reset-${timestamp}.bak`
  database.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`)
  fs.chmodSync(backupPath, 0o600)
}

function resetLegacyUserData(database: Database.Database): void {
  database.pragma('foreign_keys = OFF')
  if (database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'").get()) {
    database.prepare("DELETE FROM app_settings WHERE key LIKE 'emby.%'").run()
  }
  database.exec(`
    DROP TABLE IF EXISTS track_files;
    DROP TABLE IF EXISTS account_favorites;
    DROP TABLE IF EXISTS favorite_sync;
    DROP TABLE IF EXISTS play_events;
    DROP TABLE IF EXISTS remote_mappings;
    DROP TABLE IF EXISTS sync_events;
    DROP TABLE IF EXISTS jobs;
    DROP TABLE IF EXISTS qq_session;
    DROP TABLE IF EXISTS accounts;
    DROP TABLE IF EXISTS user_track_sync_requests;
    DROP TABLE IF EXISTS player_tokens;
    DROP TABLE IF EXISTS player_profiles;
    DROP TABLE IF EXISTS qq_auth_attempts;
    DROP TABLE IF EXISTS qq_authorizations;
    DROP TABLE IF EXISTS user_sessions;
    DROP TABLE IF EXISTS users;
  `)
  database.pragma('foreign_keys = ON')
}

function createLegacyTestView(database: Database.Database): void {
  database.exec(`
    DROP VIEW IF EXISTS accounts;
    CREATE VIEW accounts AS
    SELECT
      q.qq_uin,
      q.qq_nickname,
      '' AS qq_cookie,
      q.encrypted_uin,
      q.qqmusic_key,
      q.auth_state AS qq_auth_state,
      q.auth_checked_at AS qq_auth_checked_at,
      q.auth_error AS qq_auth_error,
      u.username AS emby_username,
      '' AS emby_password,
      e.source_webdav_dsn AS emby_source_webdav_dsn,
      u.last_login_at,
      u.last_login_ip,
      u.last_active_at,
      u.created_at,
      u.updated_at
    FROM users u
    JOIN player_profiles e ON e.user_id = u.id
    JOIN qq_authorizations q ON q.user_id = u.id;

    CREATE TRIGGER IF NOT EXISTS test_accounts_delete INSTEAD OF DELETE ON accounts
    BEGIN
      DELETE FROM users WHERE id = (SELECT user_id FROM qq_authorizations WHERE qq_uin = OLD.qq_uin);
    END;

    CREATE TRIGGER IF NOT EXISTS test_accounts_update INSTEAD OF UPDATE ON accounts
    BEGIN
      UPDATE users SET
        username = NEW.emby_username,
        last_login_at = NEW.last_login_at,
        last_login_ip = NEW.last_login_ip,
        last_active_at = NEW.last_active_at,
        updated_at = NEW.updated_at
      WHERE id = (SELECT user_id FROM qq_authorizations WHERE qq_uin = OLD.qq_uin);
      UPDATE qq_authorizations SET
        qq_nickname = NEW.qq_nickname,
        encrypted_uin = NEW.encrypted_uin,
        qqmusic_key = NEW.qqmusic_key,
        auth_state = NEW.qq_auth_state,
        auth_checked_at = NEW.qq_auth_checked_at,
        auth_error = NEW.qq_auth_error,
        updated_at = NEW.updated_at
      WHERE qq_uin = OLD.qq_uin;
      UPDATE player_profiles SET
        source_webdav_dsn = NEW.emby_source_webdav_dsn
      WHERE user_id = (SELECT user_id FROM qq_authorizations WHERE qq_uin = OLD.qq_uin);
    END;

  `)
}

function withDatabaseInitLock<T>(callback: () => T): T {
  const lockPath = `${resolvedDatabasePath}.init.lock`
  let lockFd: number | undefined
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      lockFd = fs.openSync(lockPath, 'wx')
      break
    } catch (error) {
      if (!isFileExistsError(error) || Date.now() >= deadline) throw error
      sleepSync(50)
    }
  }

  try {
    return callback()
  } finally {
    if (lockFd !== undefined) fs.closeSync(lockFd)
    fs.rmSync(lockPath, { force: true })
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isFileExistsError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
}
