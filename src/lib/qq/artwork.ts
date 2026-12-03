export const qqArtworkHeaders = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36',
}

export function qqArtworkUrl(albumId?: string, singerId?: string): string | undefined {
  const albumMid = albumId?.trim()
  if (albumMid && !['空', 'null', 'undefined'].includes(albumMid.toLowerCase())) {
    return 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + encodeURIComponent(albumMid) + '.jpg'
  }
  if (singerId) {
    return 'https://y.gtimg.cn/music/photo_new/T001R500x500M000' + encodeURIComponent(singerId) + '.jpg'
  }
}
