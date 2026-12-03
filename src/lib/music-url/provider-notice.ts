const ikunNoticePath = '/db/ee/d36b953eeef28a05c5086233ca7dbf7af1bfdf9bbbf1d9cc69789f79d619c9bd.mp3'

export function isKnownProviderNotice(url: URL): boolean {
  return url.hostname === 'cdn-img.gitcode.com' && url.pathname === ikunNoticePath
}
