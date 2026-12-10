import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { tiktokReadyPath } from './tiktokReady.ts'
import { resolveClipFilename } from './rename.ts'

test('TikTok copy is a sibling MP4 and preserves the source name', () => {
  assert.equal(tiktokReadyPath('C:\\Clips\\Rocket League\\Goal.mp4'),
    'C:\\Clips\\Rocket League\\Goal (TikTok Ready).mp4')
  assert.equal(tiktokReadyPath('/clips/a.b.mp4'), '/clips/a.b (TikTok Ready).mp4')
})

test('an existing TikTok copy gets a new name instead of being overwritten', () => {
  assert.equal(resolveClipFilename('Goal (TikTok Ready)', '.mp4',
    ['Goal.mp4', 'Goal (TikTok Ready).mp4'], 'win32'),
  'Goal (TikTok Ready) (2).mp4')
})
