import type Database from 'better-sqlite3'

// Keep the original timestamps so migrating old records cannot trigger fresh alerts.
export function migrateTaskHistory(db: Database.Database, installed: boolean) {
  return db.transaction(() => {
    const key = 'task_history_v1'
    if (db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(key)) return
    const update = (sql: string) => db.prepare(sql).run().changes
    const redirected = update(`UPDATE track_files SET status='redirected', error=NULL
      WHERE status='failed' AND error='Redirected to non-encrypted upstream without local cache'`)
    const evicted = update(`UPDATE track_files SET status='evicted', error=NULL
      WHERE status='missing' AND (error LIKE 'Synced to Emby source and removed from local cach%'
        OR (error LIKE 'Local cache file removed by cleanup:%' AND error NOT LIKE '%missing_track_file_record'))`)
    const archived = update(`UPDATE jobs AS j SET status='archived',error='旧版同步已停用，已有 WebDAV 归档记录'
      WHERE type='sync_webdav_track' AND status='failed' AND error LIKE 'Cached file format is not syncable to Emby:%'
      AND EXISTS (SELECT 1 FROM sync_events e WHERE e.user_id=j.user_id AND e.type='webdav'
        AND e.status IN ('uploaded','skipped_existing')
        AND json_extract(e.payload_json,'$.source')=json_extract(j.payload_json,'$.source')
        AND json_extract(e.payload_json,'$.songmid')=json_extract(j.payload_json,'$.songmid'))`)
    const legacy = update(`UPDATE jobs SET error=CASE WHEN error LIKE 'No cached file%' THEN '旧版同步已停用，当时没有可归档的本地文件'
      ELSE '旧版同步已停用，当时的缓存格式不支持归档' END
      WHERE type='sync_webdav_track' AND (error LIKE 'Cached file format is not syncable to Emby:%'
        OR error='No cached file is ready for Emby sync yet')`)
    const compacted = update(`UPDATE jobs SET error='music-url API returned 403 (HTML)'
      WHERE type='archive_track' AND status='failed' AND error LIKE '%music-url API returned 403:%<!DOCTYPE%'`)
    const warnings = installed ? update(`UPDATE jobs SET status='warning'
      WHERE type='refresh_um_crypto' AND status='failed' AND error LIKE 'UM crypto package lookup failed with %'`) : 0
    const result = { redirected, evicted, archived, legacy, compacted, warnings }
    db.prepare('INSERT INTO app_meta(key,value) VALUES (?,?)').run(key, JSON.stringify(result))
    return result
  }).immediate()
}
