import { execFileSync } from 'node:child_process'
import { parseFocus } from '../shared/linuxFeatures'

export function linuxFocus() {
  if (!process.env.DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY) return parseFocus('')
  const query = (...args: string[]) => execFileSync('xprop', args, {
    timeout: 150, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  })
  try {
    const id = /\b0x[\da-f]+\b/i.exec(query('-root', '_NET_ACTIVE_WINDOW'))?.[0]
    if (id && Number(id)) return parseFocus(query('-id', id, '_NET_WM_PID', '_NET_WM_STATE'))
  } catch { /* Missing xprop or a window that closed during the poll. */ }
  return parseFocus('')
}
