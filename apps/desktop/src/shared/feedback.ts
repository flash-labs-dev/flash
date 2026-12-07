// Where feedback goes, and what counts as sendable. Shared by the renderer
// (which enables the Send button) and the main process (which refuses anything
// that does not match before it leaves the machine).

export const FEEDBACK_ENDPOINT = 'https://flashclipping.fyi/api/feedback'
export const FEEDBACK_MIN_LENGTH = 3
export const FEEDBACK_MAX_LENGTH = 2000
export const FEEDBACK_CONTACT_MAX_LENGTH = 254

export type FeedbackContactChannel = 'email' | 'discord' | 'telegram'
export type FeedbackReplyContact = { channel: FeedbackContactChannel; handle: string }

// Length is measured after trimming, so whitespace alone never passes.
export function validateFeedback(message: unknown): string | null {
  if (typeof message !== 'string') return 'Message must be text.'
  const length = message.trim().length
  if (length < FEEDBACK_MIN_LENGTH) return 'Message is too short.'
  if (length > FEEDBACK_MAX_LENGTH) return 'Message is too long.'
  return null
}

// undefined means omitted; null means supplied but invalid.
export function parseFeedbackContact(value: unknown): FeedbackReplyContact | undefined | null {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { channel, handle } = value as { channel?: unknown; handle?: unknown }
  if (channel !== 'email' && channel !== 'discord' && channel !== 'telegram') return null
  if (typeof handle !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]/u.test(handle)) return null
  const trimmed = handle.trim()
  if (!trimmed || [...trimmed].length > FEEDBACK_CONTACT_MAX_LENGTH) return null
  return { channel, handle: trimmed }
}

export const FEEDBACK_LOGS_MAX_LENGTH = 12_000

// Strips the home folder and account name before a log leaves the machine.
export function redactLog(text: string, home: string, user: string): string {
  // Windows paths ignore case, and the same folder shows up with \, \\, / or
  // URL-encoded separators.
  const sep = String.raw`(?:\\+|/+|%5C|%2F)`
  const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const forms = (value: string) => [...new Set([value, encodeURI(value), encodeURIComponent(value)])]
  let out = text
  if (home.length > 3) {
    for (const form of [home.split(/[\\/]/).map(literal).join(sep), ...forms(home).map(literal)]) {
      out = out.replace(new RegExp(form, 'gi'), '~')
    }
  }
  // Any profile folder, which also covers 8.3 short names like NAME~1.
  out = out.replace(new RegExp(`(?:[a-z](?::|%3A)${sep}Users|/home)${sep}(?:(?!${sep})[^"'\\r\\n])+`, 'gi'), '~')
  if (user.length > 2) {
    for (const form of forms(user)) out = out.replace(new RegExp(literal(form), 'gi'), '<user>')
  }
  return out
}

export function buildFeedbackPayload(message: unknown, contact: unknown, metadata: { version: string; os: string }) {
  if (typeof message !== 'string' || validateFeedback(message) !== null) return null
  const replyContact = parseFeedbackContact(contact)
  if (replyContact === null) return null
  const { version, os } = metadata
  return { message: message.trim(), version, os, ...(replyContact ? { replyContact } : {}) }
}
