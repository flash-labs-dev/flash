import { strict as assert } from 'node:assert'
import { clipGame, decideRecordingGate, GAME_EXIT_GRACE_MS, recordingCandidate } from './recordingGate.ts'

const gate = (overrides: Partial<Parameters<typeof decideRecordingGate>[0]> = {}) => decideRecordingGate({
  alwaysRecord: false, game: null, recording: false, manualOverride: null, stopAt: null, now: 1000, ...overrides,
})
assert.deepEqual(gate(), { action: null, stopAt: null })
assert.deepEqual(gate({ game: 'CS2' }), { action: 'start', stopAt: null })
assert.deepEqual(gate({ alwaysRecord: true }), { action: 'start', stopAt: null })
assert.deepEqual(gate({ recording: true }), { action: null, stopAt: 1000 + GAME_EXIT_GRACE_MS })
assert.deepEqual(gate({ recording: true, stopAt: 61000, now: 60999 }), { action: null, stopAt: 61000 })
assert.deepEqual(gate({ recording: true, stopAt: 61000, now: 61000 }), { action: 'stop', stopAt: null })
assert.deepEqual(gate({ recording: true, immediateIdle: true }), { action: 'stop', stopAt: null })
assert.deepEqual(gate({ recording: true, game: 'CS2', stopAt: 61000 }), { action: null, stopAt: null })
assert.deepEqual(gate({ recording: false, manualOverride: false, game: 'CS2' }), { action: null, stopAt: null })
assert.deepEqual(gate({ recording: true, manualOverride: true }), { action: null, stopAt: null })

// A clip saved during the exit grace is filed under the game that just closed.
const closing = gate({ recording: true })
assert.equal(clipGame(null, 'Geometry Dash', closing.stopAt), 'Geometry Dash')
assert.equal(clipGame('CS2', 'Geometry Dash', null), 'CS2')
// Grace over, manual recording or Always record: no game running means Desktop.
assert.equal(clipGame(null, 'Geometry Dash', gate({ recording: true, stopAt: 61000, now: 61000 }).stopAt), null)
assert.equal(clipGame(null, 'Geometry Dash', gate({ recording: true, manualOverride: true }).stopAt), null)
assert.equal(clipGame(null, 'Geometry Dash', gate({ recording: true, alwaysRecord: true }).stopAt), null)

const process = { pid: 42, exe: 'NewGame.exe', path: 'C:\\SteamLibrary\\steamapps\\common\\NewGame\\NewGame.exe', workingSet: 300 * 1024 * 1024 }
const focus = { fullscreen: true, ownPid: 1, known: () => false, folder: () => ({ chromium: false, engine: false }) }
assert.equal(recordingCandidate(process, focus), true)
assert.equal(recordingCandidate(process, { ...focus, fullscreen: false }), false)
assert.equal(recordingCandidate(process, { ...focus, known: () => true }), false)
assert.equal(recordingCandidate({ ...process, exe: 'discord.exe' }, focus), false)
assert.equal(recordingCandidate(process, { ...focus, folder: () => ({ chromium: true, engine: true }) }), false)
console.log('recording gate self-check passed')
