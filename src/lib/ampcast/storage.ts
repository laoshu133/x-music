// Only remove credentials managed by XMusic. Leave manual third-party hosts alone.
export const ownerKey = 'ampcast/x-music/owner'
export const appliedKey = 'ampcast/x-music/autoconnect-applied'
export const serviceKeys = [
  'host', 'userName', 'credentials', 'token', 'userId', 'serverId',
  'connectedAt', 'useManualLogin', 'libraryId', 'libraries', 'isLocal',
]
export const recentKey = 'ampcast/recentPlaylists/all'

export function disconnectAmpcast() {
  try {
    if (!localStorage.getItem(appliedKey) && !localStorage.getItem(ownerKey)) return
    for (const service of ['subsonic', 'emby']) {
      const prefix = 'ampcast/' + service + '/'
      if (localStorage.getItem(prefix + 'host') !== location.origin) continue
      for (const key of serviceKeys) localStorage.removeItem(prefix + key)
    }
    localStorage.removeItem(recentKey)
    localStorage.removeItem(appliedKey)
    localStorage.removeItem(ownerKey)
  } catch {
    // Storage can be disabled by the browser. Do not prevent XMusic sign-out.
  }
}
