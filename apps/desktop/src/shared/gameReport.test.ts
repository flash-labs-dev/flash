// Self-check for unknown-game reports. Run with:
//   node --experimental-strip-types src/shared/gameReport.test.ts
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import {
  buildGameReport, CANDIDATE_MIN_BYTES, CANDIDATE_SECONDS, CandidateTracker, cleanProductName, GAME_REPORT_DESCRIPTION,
  GAME_REPORT_ENDPOINT, inspectInstallFolder, inStoreFolder, looksLikeUnknownGame, reportableExe, voteInput,
} from './gameReport.ts'

assert.equal(GAME_REPORT_ENDPOINT, 'https://flashclipping.fyi/api/game-reports')

// Only a bare program name is ever sent.
assert.equal(reportableExe(' HollowKnight.exe '), 'HollowKnight.exe')
assert.equal(reportableExe('Game (x64).EXE'), 'Game (x64).EXE')
for (const exe of [
  null, 42, '', '   ', '.exe', 'game', 'game.dll', 'C:\\Users\\sam\\Games\\game.exe', 'Games/game.exe', 'D:game.exe',
  'ga\nme.exe', '\u202Egame.exe', 'a'.repeat(77) + '.exe',
]) assert.equal(reportableExe(exe), null, JSON.stringify(exe))

assert.equal(cleanProductName('  Hollow   Knight\n'), 'Hollow Knight')
assert.equal(cleanProductName('Odd\u202Ename\u0000'), 'Oddname')
assert.equal(cleanProductName(undefined), '')
assert.equal([...cleanProductName('x'.repeat(500))].length, 100)

// The body holds exactly three fields, whatever else is around.
const vote = createHash('sha256').update(voteInput('salt', 'Game.exe')).digest('hex')
assert.deepEqual(Object.keys(buildGameReport('Game.exe', ' Game ', vote) ?? {}).sort(), ['exe', 'productName', 'vote'])
assert.deepEqual(buildGameReport('Game.exe', ' Game ', vote), { exe: 'Game.exe', productName: 'Game', vote })
assert.equal(buildGameReport('C:\\Games\\Game.exe', 'Game', vote), null)
assert.equal(buildGameReport('Game.exe', 'Game', 'not-a-hash'), null)
assert.equal(buildGameReport('Game.exe', 'Game', vote.toUpperCase()), null)

// One vote per install per program, and different programs never share a token,
// so two reports from one install cannot be matched to each other.
assert.equal(voteInput('salt', 'GAME.EXE'), voteInput('salt', 'game.exe'))
assert.notEqual(voteInput('salt', 'a.exe'), voteInput('salt', 'b.exe'))
assert.notEqual(voteInput('one', 'a.exe'), voteInput('two', 'a.exe'))

// The setting's own words match what is sent.
assert.match(GAME_REPORT_DESCRIPTION, /Is this a game\?/)
assert.match(GAME_REPORT_DESCRIPTION, /file name/)
assert.match(GAME_REPORT_DESCRIPTION, /product name/)

// What counts as a candidate. Folder listings are what these programs actually
// install beside themselves.
const ELECTRON = ['chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'ffmpeg.dll', 'icudtl.dat',
  'libEGL.dll', 'libGLESv2.dll', 'LICENSES.chromium.html', 'locales', 'resources', 'resources.pak', 'snapshot_blob.bin',
  'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vulkan-1.dll']
const folders: Record<string, { names: string[]; resources?: string[] }> = {
  'C:\\Users\\sam\\AppData\\Local\\AnthropicClaude\\app-1.0.0': { names: ['claude.exe', ...ELECTRON], resources: ['app.asar'] },
  'C:\\Users\\sam\\AppData\\Local\\Programs\\ChatGPT': { names: ['ChatGPT.exe', ...ELECTRON], resources: ['app.asar'] },
  'C:\\Users\\sam\\AppData\\Local\\Discord\\app-1.0.9': { names: ['Discord.exe', ...ELECTRON], resources: ['app.asar'] },
  // A chat app nobody has listed yet, installed somewhere that looks like a game folder.
  'D:\\Games\\NewChat': { names: ['NewChat.exe', 'resources.pak', 'icudtl.dat'], resources: ['app.asar'] },
  'D:\\SteamLibrary\\steamapps\\common\\Hollow Knight': { names: ['hollow_knight.exe', 'hollow_knight_Data', 'UnityPlayer.dll', 'MonoBleedingEdge'] },
  'C:\\Games\\Indie': { names: ['Indie.exe', 'Indie_Data', 'UnityPlayer.dll', 'GameAssembly.dll'] },
  'E:\\Mygame\\Arena\\Binaries\\Win64': { names: ['Arena-Win64-Shipping.exe', 'EOSSDK-Win64-Shipping.dll'] },
  'C:\\Tools\\Viewer': { names: ['Viewer.exe', 'Qt6Core.dll', 'Qt6Gui.dll'] },
}
const folder = (path: string) => {
  const dir = path.slice(0, path.lastIndexOf('\\'))
  const entry = folders[dir]
  return entry ? inspectInstallFolder(path.slice(dir.length + 1), entry.names, entry.resources) : null
}
const big = CANDIDATE_MIN_BYTES + 1
const at = (path: string, pid = 20) => ({ pid, exe: path.slice(path.lastIndexOf('\\') + 1), path, workingSet: big })
const focus = { fullscreen: true, ownPid: 1, known: () => false, folder }

for (const path of [
  'C:\\Users\\sam\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\claude.exe',
  'C:\\Users\\sam\\AppData\\Local\\Programs\\ChatGPT\\ChatGPT.exe',
  'C:\\Users\\sam\\AppData\\Local\\Discord\\app-1.0.9\\Discord.exe',
  'D:\\Games\\NewChat\\NewChat.exe',
  'C:\\Tools\\Viewer\\Viewer.exe',
  'C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT_1.0_x64\\app\\ChatGPT Desktop.exe',
]) assert.equal(looksLikeUnknownGame(at(path), focus), false, `fullscreen ${path} is not a game`)

// Unlisted Electron apps are caught by their folder alone, not by name.
for (const path of ['C:\\Users\\sam\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\claude.exe',
  'C:\\Users\\sam\\AppData\\Local\\Programs\\ChatGPT\\ChatGPT.exe', 'C:\\Users\\sam\\AppData\\Local\\Discord\\app-1.0.9\\Discord.exe',
]) assert.equal(folder(path)?.chromium, true, `${path} is recognised as Electron from its folder too`)
assert.equal(looksLikeUnknownGame(at('D:\\Games\\NewChat\\NewChat.exe'), { ...focus, known: () => false }), false)
assert.deepEqual(folder('D:\\Games\\NewChat\\NewChat.exe'), { chromium: true, engine: false })

const hollow = at('D:\\SteamLibrary\\steamapps\\common\\Hollow Knight\\hollow_knight.exe')
assert.equal(looksLikeUnknownGame(hollow, focus), true, 'Unity game from Steam, fullscreen')
assert.equal(looksLikeUnknownGame(hollow, { ...focus, fullscreen: false }), true, 'a Steam library is enough without fullscreen')
assert.equal(looksLikeUnknownGame(at('C:\\Games\\Indie\\Indie.exe'), focus), true, 'Unity game outside any store, fullscreen')
assert.equal(looksLikeUnknownGame(at('C:\\Games\\Indie\\Indie.exe'), { ...focus, fullscreen: false }), false, 'outside a store it must be fullscreen')
assert.equal(looksLikeUnknownGame(at('E:\\Mygame\\Arena\\Binaries\\Win64\\Arena-Win64-Shipping.exe'), focus), true, 'Unreal shipping build')
assert.equal(looksLikeUnknownGame({ ...hollow, workingSet: CANDIDATE_MIN_BYTES - 1 }, focus), false, 'too small')
assert.equal(looksLikeUnknownGame(hollow, { ...focus, known: exe => exe === 'hollow_knight.exe' }), false, 'already known or answered')
assert.equal(looksLikeUnknownGame(hollow, { ...focus, ownPid: 20 }), false, 'Flash itself')
assert.equal(looksLikeUnknownGame({ ...hollow, path: '' }, focus), false, 'unreadable path')
assert.equal(looksLikeUnknownGame(hollow, { ...focus, folder: () => null }), false, 'unreadable folder')
assert.equal(looksLikeUnknownGame(at('C:\\Windows\\SystemApps\\Photos.exe'), focus), false, 'Windows itself')
assert.equal(looksLikeUnknownGame(at('C:\\Program Files\\Google\\Chrome\\chrome.exe'), focus), false, 'a fullscreen video in a browser')
assert.equal(inStoreFolder('C:\\Users\\sam\\commonplace\\x.exe'), false, 'folder names match whole')

// It has to hold for a minute without a break, and is reported once.
const steam = hollow
const tracker = new CandidateTracker()
const t0 = 1_000_000
assert.equal(tracker.observe(steam, t0), null)
assert.equal(tracker.observe(steam, t0 + CANDIDATE_SECONDS * 1000 - 1), null)
assert.deepEqual(tracker.observe(steam, t0 + CANDIDATE_SECONDS * 1000), { exe: steam.exe, path: steam.path, pid: steam.pid })
assert.equal(tracker.observe(steam, t0 + CANDIDATE_SECONDS * 2000), null, 'only once')
assert.equal(tracker.observe(null, t0 + CANDIDATE_SECONDS * 3000), null)
tracker.reset()
assert.equal(tracker.observe(steam, t0), null)
assert.equal(tracker.observe(null, t0 + 1000), null, 'focus left before it was ready')
assert.equal(tracker.observe(steam, t0 + CANDIDATE_SECONDS * 1000), null, 'the minute starts again')
assert.equal(tracker.observe({ ...steam, pid: 21 }, t0 + CANDIDATE_SECONDS * 1000 + 1), null, 'a new process starts again')

console.log('game report self-check passed')
