import assert from 'node:assert/strict'
import { parseFocus } from './linuxFeatures.ts'
assert.deepEqual(parseFocus('_NET_WM_PID(CARDINAL) = 23\n_NET_WM_STATE(ATOM) = _NET_WM_STATE_FULLSCREEN'), { foregroundPid: 23, foregroundFullscreen: true })
assert.equal(parseFocus('_NET_WM_STATE_FULLSCREEN').foregroundFullscreen, false)

import { outputSpaceError } from './outputSpace.ts'
const reserve = 64 * 1024 ** 2
assert.equal(outputSpaceError(reserve + 123, 123), null)
assert.ok(outputSpaceError(reserve + 122, 123))

import { voiceMatch } from './linuxFeatures.ts'
import { buildGameReport } from './gameReport.ts'
const line = JSON.stringify({ text: 'save replay', result: [{ conf: .99 }, { conf: .6 }] })
assert.equal(voiceMatch(line, ['Save Replay'], .5)?.score, .6)
assert.equal(voiceMatch(line, ['save replay'], .7), null)
assert.equal(voiceMatch(line, ['save'], .5), null)
assert.equal(voiceMatch('{}', ['save'], .5), null)
assert.equal(buildGameReport('indie', '', 'a'.repeat(64), true)?.platform, 'linux')
assert.equal(buildGameReport('/home/indie', '', 'a'.repeat(64), true), null)

import { recordingCandidate } from './recordingGate.ts'
import { looksLikeUnknownGame } from './gameReport.ts'
const game = { pid: 4, exe: 'indie', path: '/games/indie', workingSet: 400 * 1024 ** 2 }
const focus = { linux: true, fullscreen: true, ownPid: 5, known: () => false, folder: () => ({ engine: true, chromium: false }) }
assert.ok(recordingCandidate(game, focus))
assert.equal(recordingCandidate({ ...game, exe: 'firefox' }, focus), false)
assert.equal(recordingCandidate(game, { ...focus, fullscreen: false }), false)
assert.ok(looksLikeUnknownGame({ ...game, path: '/steamapps/common/indie/indie' }, { ...focus, fullscreen: false }))
