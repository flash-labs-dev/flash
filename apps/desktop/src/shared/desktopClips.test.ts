import assert from 'node:assert/strict'
import { DESKTOP, clipGroup, gameTabs, isDesktopGame } from './desktopClips.ts'

assert.equal(DESKTOP, 'Desktop')
assert.equal(isDesktopGame(''), true)
assert.equal(isDesktopGame(undefined), true)
assert.equal(isDesktopGame('Unknown'), true)
assert.equal(isDesktopGame(' unknown '), true)
assert.equal(isDesktopGame('Desktop'), true)
assert.equal(isDesktopGame('Rocket League'), false)

// The sidecar wins over the folder, and no-game names become Desktop.
assert.equal(clipGroup('Rocket League', 'Unknown'), 'Rocket League')
assert.equal(clipGroup('Unknown', 'Unknown'), DESKTOP)
assert.equal(clipGroup(undefined, 'Unknown'), DESKTOP)
assert.equal(clipGroup(undefined, 'Desktop'), DESKTOP)
assert.equal(clipGroup(undefined, ''), DESKTOP)
assert.equal(clipGroup(undefined, undefined), DESKTOP)
assert.equal(clipGroup('', 'Valorant'), 'Valorant')
assert.equal(clipGroup(undefined, 'Rainbow Six Siege'), 'Rainbow Six Siege')

const tabs = gameTabs([
  { game: 'Rocket League' }, { game: DESKTOP }, { game: 'Rocket League' }, { game: 'Valorant' }, { game: DESKTOP }, { game: DESKTOP },
])
assert.deepEqual(tabs.games, [{ name: 'Rocket League', count: 2 }, { name: 'Valorant', count: 1 }])
assert.equal(tabs.desktop, 3)
assert.deepEqual(gameTabs([]), { games: [], desktop: 0 })

console.log('desktopClips: ok')
