import { posix, win32 } from 'node:path'

export function tiktokReadyPath(source: string): string {
  const path = source.includes('\\') ? win32 : posix
  return path.join(path.dirname(source), `${path.basename(source, path.extname(source))} (TikTok Ready).mp4`)
}
