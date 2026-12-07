import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir, userInfo } from 'os'
import { format } from 'util'
import { redactLog, FEEDBACK_LOGS_MAX_LENGTH } from '../shared/feedback'

const MAX_FILE = 256 * 1024
let dir = ''
const file = () => join(dir, 'flash.log')
const marker = () => join(dir, 'running.flag')

// Mirrors the console into flash.log, and reports whether the last run ended
// without quitting. ponytail: a Windows shutdown that skips will-quit also
// counts as unclean; handle session-end if those reports become noise.
export function startLog(userData: string, banner: string): boolean {
  dir = userData
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      original(...args)
      try {
        if (existsSync(file()) && statSync(file()).size > MAX_FILE) renameSync(file(), `${file()}.old`)
        appendFileSync(file(), `${new Date().toISOString()} ${level} ${format(...args)}\n`)
      } catch { /* logging must never break the app */ }
    }
  }
  const unclean = existsSync(marker())
  try { writeFileSync(marker(), '') } catch { /* ignore */ }
  console.log(banner, unclean ? '(previous run did not quit cleanly)' : '')
  return unclean
}

export function endLog() {
  console.log('Flash quit')
  try { unlinkSync(marker()) } catch { /* ignore */ }
}

export function readLogs(): string {
  const read = (path: string) => { try { return readFileSync(path, 'utf8') } catch { return '' } }
  const text = read(join(dir, 'crash.log')).slice(-3000) + read(`${file()}.old`).slice(-FEEDBACK_LOGS_MAX_LENGTH) + read(file())
  let user = ''
  try { user = userInfo().username } catch { /* ignore */ }
  return redactLog(text, homedir(), user).slice(-FEEDBACK_LOGS_MAX_LENGTH)
}
