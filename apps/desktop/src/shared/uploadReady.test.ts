import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { uploadReadyPath } from './uploadReady.ts'
import { resolveClipFilename } from './rename.ts'

test('Upload Ready copy is a sibling MP4 and preserves the source name', () => {
  assert.equal(uploadReadyPath('C:\\Clips\\Rocket League\\Goal.mp4'),
    'C:\\Clips\\Rocket League\\Goal (Upload Ready).mp4')
  assert.equal(uploadReadyPath('/clips/a.b.mp4'), '/clips/a.b (Upload Ready).mp4')
})

test('an existing Upload Ready copy gets a new name instead of being overwritten', () => {
  assert.equal(resolveClipFilename('Goal (Upload Ready)', '.mp4',
    ['Goal.mp4', 'Goal (Upload Ready).mp4'], 'win32'),
  'Goal (Upload Ready) (2).mp4')
})
