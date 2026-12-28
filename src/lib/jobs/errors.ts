// The upstream response can include entire HTML error pages, signed URLs and local filenames.
export function publicJobError(message: string) {
  if (message === 'Archive failed: check source, destination conflicts and WebDAV permissions') {
    return '转存失败 · 旧任务未记录失败阶段'
  }
  return message
    .replace(/<(?:!doctype|html|head|body|title|h1)\b[\s\S]*/i, '[上游返回网页]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/(?:^|\s)\/(?:app|data|Users|home|tmp|var|mnt|Volumes)\/[^\n]*/g, ' [本地路径]')
    .replace(/\b(token|password|api_key|cookie|authorization|ekey)\s*[:=]\s*[^\n]+/gi, '$1=***')
    .trim().slice(0, 360)
}
