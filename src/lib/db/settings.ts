import { appConfig } from '@/lib/config'
export function getEffectiveSettings() {
  return {
    lx: {
      sourceScriptUrl: appConfig.lxMusicSourceScript,
    },
    gateway: {
      accountMode: 'per-account',
    },
    player: {
      ampcastUrl: appConfig.ampcastUrl,
    },
  }
}
