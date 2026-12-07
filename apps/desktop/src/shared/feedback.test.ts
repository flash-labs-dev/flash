// Self-check for feedback validation and the endpoint. Run with:
//   node --experimental-strip-types src/shared/feedback.test.ts
import { strict as assert } from 'node:assert'
import {
  buildFeedbackPayload, FEEDBACK_ENDPOINT, FEEDBACK_MAX_LENGTH, FEEDBACK_MIN_LENGTH, parseFeedbackContact, validateFeedback,
} from './feedback.ts'
import { redactLog } from './feedback.ts'

for (const line of [
  'C:\\Users\\Jo Doe\\Videos', 'c:\\users\\jo doe\\Videos', 'C:/Users/Jo Doe/Videos', 'C:\\\\Users\\\\Jo Doe\\\\x',
  'file:///C:/Users/Jo%20Doe/x', 'flash-clip://local/C%3A%5CUsers%5CJo%20Doe%5Cx', 'C:\\Users\\JODOE~1\\AppData',
  '/home/jo doe/clips', 'owner JO DOE',
]) {
  const out = redactLog(line, 'C:\\Users\\Jo Doe', 'Jo Doe')
  if (/jo( |%20)?doe/i.test(out)) throw new Error(`name left in: ${line} -> ${out}`)
}

assert.equal(FEEDBACK_ENDPOINT, 'https://flashclipping.fyi/api/feedback')
assert.equal(FEEDBACK_MIN_LENGTH, 3)
assert.equal(FEEDBACK_MAX_LENGTH, 2000)

// Anything that is not text is refused.
assert.equal(validateFeedback(null), 'Message must be text.')
assert.equal(validateFeedback(42), 'Message must be text.')

// The bounds are measured after trimming.
assert.equal(validateFeedback('hi'), 'Message is too short.')
assert.equal(validateFeedback('  hi  '), 'Message is too short.')
assert.equal(validateFeedback('abc'), null)
assert.equal(validateFeedback('  abc  '), null)
assert.equal(validateFeedback('a'.repeat(FEEDBACK_MAX_LENGTH)), null)
assert.equal(validateFeedback('a'.repeat(FEEDBACK_MAX_LENGTH + 1)), 'Message is too long.')
assert.equal(validateFeedback('a'.repeat(FEEDBACK_MAX_LENGTH - 2) + '   '), null)

const metadata = { version: '1', os: 'win32' }
for (const [channel, handle] of [['email', 'reply@example.test'], ['discord', 'reply.user'], ['telegram', '@reply_user']]) {
  const replyContact = { channel, handle }
  assert.deepEqual(parseFeedbackContact({ channel, handle: ` ${handle} ` }), replyContact)
  assert.deepEqual(buildFeedbackPayload(' hello ', { ...replyContact, ignored: 'extra' }, metadata), {
    message: 'hello', ...metadata, replyContact,
  })
}
assert.equal(parseFeedbackContact(undefined), undefined)
assert.deepEqual(buildFeedbackPayload(' hello ', undefined, metadata), { message: 'hello', ...metadata })
assert.equal(buildFeedbackPayload('hi', undefined, metadata), null)

for (const contact of [
  null, 'email', [], { channel: 'sms', handle: 'name' }, { channel: 'email' },
  { channel: 'discord', handle: 9 }, { channel: 'telegram', handle: '   ' },
  ...['ab\nc', 'ab\u0085c', 'ab\u2028c', '\u202Eabc', 'ab\ud800c', 'a'.repeat(255)]
    .map(handle => ({ channel: 'email', handle })),
]) {
  assert.equal(parseFeedbackContact(contact), null)
  assert.equal(buildFeedbackPayload('hello', contact, metadata), null)
}
const maxHandle = '😁'.repeat(254)
assert.deepEqual(parseFeedbackContact({ channel: 'discord', handle: maxHandle }), { channel: 'discord', handle: maxHandle })

console.log('feedback self-check passed')
