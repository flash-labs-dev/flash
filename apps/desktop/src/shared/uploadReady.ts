import { posix, win32 } from 'node:path'

export function uploadReadyPath(source: string): string {
  const path = source.includes('\\') ? win32 : posix
  return path.join(path.dirname(source), `${path.basename(source, path.extname(source))} (Upload Ready).mp4`)
}
