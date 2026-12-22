import { linuxVoiceStatus, startLinuxVoice, stopLinuxVoice } from './linuxVoice'
import { linuxFocus } from './linuxFocus'
import { app, BrowserWindow, globalShortcut, Tray, Menu, nativeImage, ipcMain, screen, shell, dialog, clipboard, ClipboardItem, powerMonitor, protocol, net, Notification } from 'electron'
import { join, basename, dirname, extname } from 'path'
import { release, tmpdir } from 'os'

// Must run before the app is ready, or the scheme is not treated as privileged
// and range requests (video seeking) fail.
protocol.registerSchemesAsPrivileged([{
  scheme: 'flash-clip',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true },
}])
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { Readable } from 'stream'
import { pathToFileURL } from 'url'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { open as openFile, readFile, statfs } from 'fs/promises'
import { toastHtml, overlayHtml, cornerBounds, recapHtml, recapBounds, type RecapCard } from '../shared/windowTemplates'
import type { MatchEnd } from '../shared/matchWatch'
import { createMatchWatchers } from './matchWatchers'

import { byteRange } from '../shared/byteRange'
import { createClipDeletion, type DeleteResult } from '../shared/clipDeletion'
import { getTheme } from '../shared/themes'
import { exportSuffix, type ExportCodecChoice } from '../shared/exportLimits'
import { exportLinuxUpload } from './linuxUploadReady'
import { uploadReadyPath } from '../shared/uploadReady'
import { resolveGameSettings, type PerGameSettings } from '../shared/perGame'
import { resolveClipFilename, validateClipName } from '../shared/rename'
import { clipCreatedAt, clipTimestamp, firstFreeName, gameFolderName, isFlashClip, isFlashClipName, sidecarPath } from '../shared/clipPath'
import { migrateSidecars, readSidecar, readSidecarCached, invalidateSidecarCache, pruneSidecarCache, writeSidecar, reserveOutput, reusableShareUrl, cachedShareMp4Url } from '../shared/clipFiles'
import { changeClipTag, normalizeClipTags } from '../shared/clipTags'
import { DESKTOP, clipGroup } from '../shared/desktopClips'
import { clipMarkOffsets, recordClipMark, transferClipMarks } from '../shared/clipMarks'
import { isInsideRoot, samePath } from '../shared/clipsRoot'
import { isStalePartialClip } from '../shared/partialClips'
import { sanitise } from '../shared/sanitise'
import { clipGame, decideRecordingGate, recordingCandidate } from '../shared/recordingGate'
import { saveError } from '../shared/saveError'
import { outputSpaceError } from '../shared/outputSpace'
import { repeatGate } from '../shared/repeatGate'
import { publishScreenshot } from '../shared/publishScreenshot'
import { captureInterruptionNotice } from '../shared/captureInterruption'
import { pruneStorageClips } from '../shared/storagePrune'
import { BatchReservations } from '../shared/batchReservations'
import { DEFAULT_AUDIO_LANES, DEFAULT_AUDIO_TRACKS, type AudioLanesSetting, type AudioTrackId, type AudioTracksSetting } from '../shared/audioLanes'
import { decideAutostart } from '../shared/autostart'
import { clipPathFromUrl, captureCommand, isLinuxInfrastructure, type CaptureCommand } from '../shared/platform'
import { buildFeedbackPayload, FEEDBACK_ENDPOINT } from '../shared/feedback'
import { SHARE_DAYS, SHARE_MAX_BYTES,SHARE_ORIGIN, SHARE_UPLOAD_ENDPOINT, checkShareSize, decideSharePreparation, parseFlashLink, shareExportMaxBytes, shareUrlFromPath, type FlashLink } from '../shared/shareLink'
import { countMp4AudioTracks } from './mp4AudioTracks'
import { clipUrl, validTrimRange } from '../shared/editor'
import { getUpdateState, installUpdateNow, startAutoUpdate } from './updater'
import { linuxAutostartEnabled, setLinuxAutostart, linuxProcessSnapshot } from './linux'
import { recordCrash } from '../shared/crashLog'
import { selectCaptureDisplay } from '../shared/displaySelection'
import { gameQuestionHtml } from '../shared/windowTemplates'
import { buildGameReport, cleanProductName, CandidateTracker, GAME_REPORT_ENDPOINT, inspectInstallFolder, looksLikeUnknownGame, voteInput, type CandidateProcess, type InstallFolder } from '../shared/gameReport'
import { execFile } from 'child_process'
import { endLog, readLogs, startLog } from './logs'

// A monitor only observes: the default crash behaviour is unchanged.
process.on('uncaughtExceptionMonitor', (error, origin) =>
  recordCrash(join(app.getPath('userData'), 'crash.log'), error, origin))

if (process.platform === 'linux') {
  app.setDesktopName('flash.desktop')
}

// Installers own protocol registration. Registering a development executable
// would leave a machine-wide flash:// association pointing into a checkout.
if (app.isPackaged) app.setAsDefaultProtocolClient('flash')

// ── Settings (JSON file, no native deps) ─────────────────────────────────────

const DEFAULTS = {
  clipsFolder: join(app.getPath('videos'), 'Flash'),
  theme: 'blood',
  hotkey: 'F8',
  hotkeyShort: 'Shift+F8',
  screenshotHotkey: 'F9',
  markHotkey: '',
  shortClipSeconds: 15,
  voiceEnabled: false,
  voicePhrase: '',
  // Measured, not guessed. Across fifteen deliberate utterances the three
  // phrases scored: "flash clip short" 0.784-0.960, "flash screenshot"
  // 0.591-0.828, and "flash clip that" only 0.317-0.730 - never once High.
  // The 0.5 this started at would have silently dropped two of five "flash
  // clip that" commands, which reads as a broken feature rather than a tuned
  // one. 0.30 sits just under the worst real command observed.
  //
  // This is deliberately the permissive side of the trade: a missed clip is
  // the moment gone, while a false positive is one delete. It is set from
  // real-command data only - the false-positive half of the calibration has
  // not been run, so how much room is left above ordinary speech is unknown.
  voiceRawFloor: 0.30,
  voiceCooldownMs: 3000,
  displayId: 0,
  displayName: '',
  overlay: !(process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland'),
  portalRestoreToken: '',
  overlayPosition: 'top-left' as 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
  // End-of-match recap card. Its corner is separate from the REC pill's so the
  // two can sit apart; in the same corner the card stacks under the pill.
  recap: !(process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland'),
  recapPosition: 'top-right' as 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
  quality: '1080p 60fps',
  bufferLength: 30,
  alwaysRecord: false,
  audioCapture: true,
  audioTracks: DEFAULT_AUDIO_TRACKS as AudioTracksSetting,
  audioLanes: DEFAULT_AUDIO_LANES as AudioLanesSetting,
  micDeviceId: '',   // empty = the Windows default communications mic
  autoSave: true,
  notifications: true,
  autoDeleteDays: 0,  // 0 = never
  maxStorageGB: 0, // 0 = no size limit
  // WHICH installer request has already been acted on for this Windows
  // account, as the marker file's modification time. Not a boolean: the app
  // cannot delete the marker (it lives in Program Files, which it may not
  // write), so a plain "already done" flag would make every later install
  // ignore the checkbox. A new install writes a new marker with a new
  // timestamp, which is a new request. 0 means none consumed yet.
  autostartMarkerConsumedAt: 0,
  learnedGames: {} as Record<string, string>,   // exe (lowercase) -> display name
  ignoredGames: [] as string[],                 // exe the user said is not a game
  // Off until the user turns it on. When on, Flash asks "Is this a game?" about
  // programs it does not recognise, and a Yes sends the file name and product
  // name to the home server. See shared/gameReport.ts for exactly what is sent.
  gameReports: false,
  // Off until the user says yes: after a run that did not quit cleanly, send
  // Flash's own log. Asked once.
  sendLogs: false,
  logsPromptAnswered: false,
  perGame: {} as PerGameSettings,
}

type Settings = typeof DEFAULTS

let settings: Settings = { ...DEFAULTS }
let settingsPath = ''
let sessionClipsFolder: string | null = null
const activeClipsFolder = () => sessionClipsFolder ?? settings.clipsFolder

function sanitiseSettings(parsed: unknown, defaults: Settings = DEFAULTS): Partial<Settings> {
  return sanitise(defaults, parsed)
}

function loadSettings() {
  settingsPath = join(app.getPath('userData'), 'settings.json')
  try {
    if (existsSync(settingsPath)) {
      settings = { ...DEFAULTS, ...sanitiseSettings(JSON.parse(readFileSync(settingsPath, 'utf8'))) }
      settings.shortClipSeconds = Math.min(settings.shortClipSeconds, settings.bufferLength)
      // "Not a game" answers have to survive a restart or Flash asks again.
      for (const exe of settings.ignoredGames ?? []) ignoredExecutables.add(exe)
    }
  } catch { /* use defaults */ }
}

function saveSettings() {
  settings = { ...DEFAULTS, ...sanitiseSettings(settings) }
  settings.shortClipSeconds = Math.min(settings.shortClipSeconds, settings.bufferLength)
  // Written to a sibling and renamed over the real file. A direct write that is
  // interrupted (crash, power loss, full disk) leaves valid JSON impossible to
  // parse, loadSettings falls back to DEFAULTS, and every learned game, hotkey
  // and folder choice is silently gone. Rename on Windows replaces atomically.
  try {
    const temporary = `${settingsPath}.tmp`
    writeFileSync(temporary, JSON.stringify(settings, null, 2))
    renameSync(temporary, settingsPath)
    return true
  } catch (error) {
    console.error('Failed to save settings', error)
    return false
  }
}

// "1080p 60fps" → encoder config. Bitrate is ~0.08 bits/px/frame at 1080p60.
// Two things let a clip stay small without a visible loss: past 60 fps each frame
// differs less from the last, so bitrate grows with fps^0.45 rather than linearly;
// and larger frames compress better per pixel, so bits/px falls slowly with
// resolution (and rises a little below 1080p). 1080p60 is ~10 Mbps, 1080p144 ~15.
function parseQuality(quality: string) {
  const match = /^(\d+)(?:p|K)\s+(\d+)fps$/i.exec(quality.trim())
  const height = match ? (match[1] === '4' ? 2160 : Number(match[1])) : 1080
  const fps = match ? Number(match[2]) : 60
  const effectiveFps = fps > 60 ? 60 * Math.pow(fps / 60, 0.45) : fps
  const pixels = height * (height * 16 / 9)
  const bitsPerPixel = 0.08 * Math.pow(pixels / (1080 * 1920), -0.1)
  const bitrateKbps = Math.round((pixels * effectiveFps * bitsPerPixel) / 1000)
  return { height, fps, bitrateKbps }
}

// Repaints the tray, taskbar and shortcut icons to match the active theme.
// Shortcuts only exist in an installed build, so this is a no-op in dev.
function applyThemeIcons() {
  const png = resource(`assets/icons/${settings.theme}.png`, `assets/icons/${settings.theme}.png`)
  const ico = resource(`assets/icons/${settings.theme}.ico`, `assets/icons/${settings.theme}.ico`)
  if (!existsSync(png)) return

  const image = nativeImage.createFromPath(png)
  tray?.setImage(image.resize({ width: 16, height: 16 }))
  mainWindow?.setIcon(image)

  if (process.platform !== 'win32' || !app.isPackaged || !existsSync(ico)) return
  const shortcuts = [
    join(app.getPath('desktop'), 'Flash.lnk'),
    join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/Flash.lnk'),
  ]
  for (const link of shortcuts) {
    if (!existsSync(link)) continue
    // ponytail: Explorer caches shortcut icons, so a changed theme can take a
    // refresh (or a relogin) to show up on the desktop. Call SHChangeNotify via
    // a native module if that ever becomes annoying enough to matter.
    // 'update' still requires the full details object, so read the existing
    // shortcut and change only the icon.
    try {
      const existing = shell.readShortcutLink(link)
      shell.writeShortcutLink(link, 'update', { ...existing, icon: ico, iconIndex: 0 })
    } catch (error) { console.warn(`Could not update shortcut icon at ${link}`, error) }
  }
}

function applyCaptureSettings(game: string | null = currentGame) {
  const resolved = resolveGameSettings(settings.perGame ?? {}, game, settings)
  try { captureAddon?.setBufferLength(resolved.bufferLength) }
  catch (error) { console.warn('Could not apply buffer length', error) }
  try { captureAddon?.setQuality?.(parseQuality(resolved.quality)) }
  catch (error) { console.warn('Could not apply quality', error) }
}

// Every path below arrives from the renderer. isInsideRoot resolves '..' and
// compares whole path segments, so neither a traversal nor a sibling folder
// sharing the root's name gets through.
const isInsideClips = (filePath: string) => isInsideRoot(activeClipsFolder(), filePath)

// The only two kinds of file Flash ever puts in the library.
const MEDIA_EXTENSIONS = new Set(['.mp4', '.png'])

// Returns the error rather than throwing: this runs before the window exists,
// and a clips folder on a removable or network drive that is not mounted would
// otherwise take the whole app down at startup with nothing on screen to say
// why. Falling back to the default keeps Flash usable and recording.
function ensureClipsFolder(): string | null {
  try {
    if (!existsSync(settings.clipsFolder)) mkdirSync(settings.clipsFolder, { recursive: true })
    sessionClipsFolder = null
    return null
  } catch (error: any) {
    const unavailable = settings.clipsFolder
    if (unavailable === DEFAULTS.clipsFolder) return error?.message || 'Could not create the clips folder'
    console.warn(`Clips folder ${unavailable} is unavailable, falling back to ${DEFAULTS.clipsFolder}`, error)
    const fallback = DEFAULTS.clipsFolder
    sessionClipsFolder = fallback
    try { mkdirSync(fallback, { recursive: true }) }
    catch (fallbackError: any) { return fallbackError?.message || 'Could not create the clips folder' }
    return `${unavailable} is not available — clips are going to ${fallback} for now`
  }
}

// ── Start with Windows ───────────────────────────────────────────────────────

// The argument Windows launches us with, and the only way to know it did.
// Electron's `wasOpenedAtLogin` and `openAsHidden` are macOS-only, so the
// launch item carries its own flag and we read our own argv.
const AUTOSTART_FLAG = '--autostart'
const startedByWindows = process.argv.includes(AUTOSTART_FLAG)

// The installer drops this beside the app when its checkbox was ticked. It is a
// request, never a state: the app owns the actual Windows startup entry, because
// the installer runs elevated per-machine and a startup entry written from there
// would land on the administrator's account rather than the person using Flash.
const autostartMarkerPath = () => resource('autostart-requested', 'autostart-requested')

function loginItemArgs(): string[] {
  return [AUTOSTART_FLAG]
}

// Windows is the source of truth, never the settings file. Someone can turn
// Flash off in Task Manager's Startup tab, and a toggle that reported our own
// saved boolean would sit there claiming to be on.
function autostartState(): { enabled: boolean; managedByWindows: boolean } {
  if (process.platform === 'linux') return { enabled: linuxAutostartEnabled(), managedByWindows: false }
  if (process.platform !== 'win32' || !app.isPackaged) return { enabled: false, managedByWindows: false }
  try {
    const state = app.getLoginItemSettings({ path: app.getPath('exe'), args: loginItemArgs() })
    // executableWillLaunchAtLogin accounts for Task Manager having disabled the
    // entry, which openAtLogin on its own does not.
    return {
      enabled: state.executableWillLaunchAtLogin,
      managedByWindows: state.openAtLogin && !state.executableWillLaunchAtLogin,
    }
  } catch (error) {
    console.warn('Could not read the Windows startup entry', error)
    return { enabled: false, managedByWindows: false }
  }
}

function setAutostart(enabled: boolean): { enabled: boolean; managedByWindows: boolean; error?: string } {
  if (process.platform === 'linux') {
    if (!app.isPackaged) return { ...autostartState(), error: 'Autostart requires a packaged build.' }
    try {
      setLinuxAutostart(enabled, process.env.APPIMAGE || app.getPath('exe'))
      return autostartState()
    } catch (error: any) { return { ...autostartState(), error: error?.message || 'Could not update autostart.' } }
  }
  if (process.platform !== 'win32') return { enabled: false, managedByWindows: false, error: 'Autostart is unavailable on this platform.' }
  // A development run would register electron.exe in the user's Run key, which
  // is somebody else's mess to clean up.
  if (!app.isPackaged) return { enabled: false, managedByWindows: false, error: 'Only an installed build can start with Windows' }
  try {
    app.setLoginItemSettings({ openAtLogin: enabled, path: app.getPath('exe'), args: loginItemArgs() })
  } catch (error: any) {
    return { ...autostartState(), error: error?.message || 'Windows refused the change' }
  }
  // Read back rather than report what was asked for: the write can be refused by
  // policy without throwing.
  const state = autostartState()
  if (state.enabled !== enabled) {
    return { ...state, error: enabled ? 'Windows did not accept the change' : 'Windows still lists Flash as a startup app' }
  }
  return state
}

// Runs once at startup. Deliberately never turns autostart OFF: the marker is
// absent both when the user declined and when they simply were not asked, and
// an update that silently switched off a setting they chose would be worse than
// not having the feature.
function applyInstallerAutostartRequest() {
  if (process.platform !== 'win32') return
  const marker = autostartMarkerPath()
  let writtenAt = 0
  try { writtenAt = existsSync(marker) ? Math.round(statSync(marker).mtimeMs) : 0 }
  catch { writtenAt = 0 }

  const decision = decideAutostart({
    installerRequested: writtenAt !== 0,
    markerConsumed: writtenAt !== 0 && writtenAt === settings.autostartMarkerConsumedAt,
    currentlyEnabled: autostartState().enabled,
    packaged: app.isPackaged,
  })
  if (!decision.consumeMarker) return

  if (decision.apply) {
    const result = setAutostart(true)
    if (result.error) {
      // Leave the request unconsumed so the next launch can try again; marking
      // it now would silently drop the installer's opt-in forever.
      console.warn('Could not apply the installer autostart request:', result.error)
      return
    }
    console.log('Autostart enabled from the installer request')
  }
  settings.autostartMarkerConsumedAt = writtenAt
  saveSettings()
}

// ── Capture Addon ────────────────────────────────────────────────────────────

type CaptureAddon = {
  setPortalRestoreToken?(token: string, callback: (token: string) => void): void
  // build=false stores the settings and builds nothing until startReplayBuffer.
  initialize(clipsDir: string, displayId?: number, build?: boolean): { error?: string }
  startReplayBuffer(): boolean
  stopReplayBuffer(): void
  // Stops capture and frees the encoder, capture devices and buffers.
  releasePipeline?(): void
  resetReplayAfterResume?(): boolean
  // seconds omitted = the whole buffer, exactly as before.
  saveClip(seconds?: number): Promise<{ path: string; duration: number; game: string }>
  saveScreenshot(path: string): Promise<string>
  setClipsDir?(path: string): void
  trimClip?(input: string, output: string, startSeconds: number, endSeconds: number):
    Promise<{ path: string; duration: number; actualStartSeconds?: number }>
  exportClip?(input: string, output: string, options: {
    maxBytes: number; maxHeight?: number; startSeconds?: number; endSeconds?: number
    // Gains are keyed by track name so a caller cannot silence the wrong lane
    // by miscounting. Omitting either leaves the export unchanged.
    gains?: Partial<Record<AudioTrackId, number>>
    saturation?: number
    // 'auto' takes the best codec the GPU can encode; the result says which.
    codec?: ExportCodecChoice
    maxFps?: number
    uploadReady?: boolean
    onProgress?: (fraction: number) => void
  }): Promise<{ path: string; duration: number; width: number; height: number; bytes: number; bitrateKbps: number; codec: string }>
  decodeClipAudio?(input: string):
    Promise<{ sampleRate: number; tracks: { id: string; samples: Float32Array }[] }>
  getClipKeyframes?(input: string):
    Promise<{ keyframesSec: number[]; durationSeconds: number; bitrateKbps: number }>
  getStatus(): {
    recording: boolean
    bufferSeconds: number
    encoder: string
    audioMode?: string
    captureHealthy?: boolean
    capturePending?: boolean
    captureError?: string
    audioError?: string
    displayId?: number
    // Which screen-capture backend is actually running. Desktop Duplication
    // cannot see a fullscreen game; knowing which one is in use turns a black
    // clip from a mystery into a one-line answer.
    captureBackend?: string
  }
  setCurrentGame(game: string, processId?: number): void
  setBufferLength(seconds: number): void
  setQuality?(options: { height: number; fps: number; bitrateKbps: number }): void
  listDisplays?(): Display[]
  setDisplay?(id: number): void
  // All three recorded tracks at once. The engine keeps them separate so the
  // editor can mix them; this is the blanket on/off.
  setAudioTracks?(tracks: Record<AudioTrackId, boolean>): void
  setAudioLanes?(lanes: AudioLanesSetting): void
  listCaptureDevices?(): { id: string; name: string; isDefault: boolean }[]
  setCaptureDevice?(id: string): void
  listAudioApps?(): { exe: string; name: string; lane: string; pid: number; capturing: boolean }[]
  capabilities?: { smartRender?: boolean; perAppAudio?: boolean }
  listProcesses?(): ProcessSnapshot
  setVoiceEnabled?(enabled: boolean): void
  setVoicePhrases?(phrases: string[]): boolean
  setVoiceThreshold?(rawFloor: number, cooldownMs: number): void
  getVoiceStatus?(): VoiceStatus
  onVoiceCommand?(callback: (phrase: string, rawConfidence: number) => void): void
}

interface VoiceStatus {
  available: boolean
  language: string
  error: string
}

interface ProcessEntry {
  parentPid?: number
  cmdline?: string
  steamAppId?: string
  pid: number
  exe: string
  path: string
  windowTitle: string
  workingSet: number
  startTicks: number
}

interface ProcessSnapshot {
  processes: ProcessEntry[]
  foregroundPid: number
  // Older addon builds leave this out, which reads as "not fullscreen".
  foregroundFullscreen?: boolean
}

export interface Display {
  id: number
  name: string
  width: number
  height: number
  isPrimary: boolean
  refreshHz?: number
  x?: number
  y?: number
}

let captureAddon: CaptureAddon | null = null
let captureStatusError: string | undefined
// Startup failures cannot be console.warn only: the window may never exist by
// the time they happen, and the person cannot see a log they do not open.
let captureStartupError: string | undefined

const BUILT_IN_VOICE_PHRASES = [
  'flash clip that',
  'flash clip short',
  'flash screenshot',
]

function configuredVoicePhrases(): string[] {
  const phrases = [...BUILT_IN_VOICE_PHRASES]
  const custom = settings.voicePhrase.trim()
  if (custom && !phrases.some(phrase => phrase.toLocaleLowerCase() === custom.toLocaleLowerCase())) {
    phrases.push(custom)
  }
  return phrases
}

// The Audio capture switch. It persisted a boolean and nothing read it, so
// turning it off changed nothing at all and clips kept their audio — which is
// the one setting where "looks applied but is not" costs you a recording you
// thought was silent.
function applyAudioCapture() {
  const on = settings.audioCapture
  try { captureAddon?.setAudioTracks?.({
    game: on && settings.audioTracks.game, mic: on && settings.audioTracks.mic,
    other: on && settings.audioTracks.other, discord: on && settings.audioTracks.discord,
    music: on && settings.audioTracks.music,
  }) }
  catch (error) { console.warn('Could not apply audio capture setting', error) }
}

// Which apps are recorded to the Discord and Music lanes. Applied to the
// running capture; nothing needs restarting and saved clips are not touched.
function applyMicDevice() {
  try { captureAddon?.setCaptureDevice?.(settings.micDeviceId) }
  catch (error) { console.warn('Could not apply microphone choice', error) }
}

function applyAudioLanes() {
  try { captureAddon?.setAudioLanes?.(settings.audioLanes) }
  catch (error) { console.warn('Could not apply audio lanes', error) }
}

function applyVoicePhrases() {
  if (process.platform === 'linux') return applyVoiceEnabled()
  if (!captureAddon?.setVoicePhrases) return
  try {
    if (!captureAddon.setVoicePhrases(configuredVoicePhrases())) {
      console.warn('Voice phrase list was rejected by the capture engine')
    }
  } catch (error) { console.warn('Could not apply voice phrases', error) }
}

function applyVoiceThreshold() {
  if (process.platform === 'linux') return applyVoiceEnabled()
  if (!captureAddon?.setVoiceThreshold) return
  try { captureAddon.setVoiceThreshold(settings.voiceRawFloor, settings.voiceCooldownMs) }
  catch (error) { console.warn('Could not apply voice threshold', error) }
}

function applyVoiceEnabled() {
  if (process.platform === 'linux') {
    if (!settings.voiceEnabled) return stopLinuxVoice()
    return startLinuxVoice(configuredVoicePhrases(), settings.voiceRawFloor, settings.voiceCooldownMs, handleVoiceCommand)
  }
  if (!captureAddon?.setVoiceEnabled) return
  try { captureAddon.setVoiceEnabled(settings.voiceEnabled) }
  catch (error) { console.warn('Could not update voice activation', error) }
}

function initializeVoiceActivation() {
  if (process.platform === 'linux') return applyVoiceEnabled()
  if (!captureAddon) return
  if (captureAddon.onVoiceCommand) {
    try { captureAddon.onVoiceCommand(handleVoiceCommand) }
    catch (error) { console.warn('Could not register voice command handler', error) }
  }
  applyVoicePhrases()
  applyVoiceThreshold()
  applyVoiceEnabled()
}

function readVoiceStatus(): VoiceStatus {
  if (process.platform === 'linux') return linuxVoiceStatus()
  if (!captureAddon) {
    return { available: false, language: '', error: 'Capture engine not available.' }
  }
  if (!captureAddon.getVoiceStatus) {
    return { available: false, language: '', error: 'Voice activation requires a newer capture engine build.' }
  }
  try { return captureAddon.getVoiceStatus() }
  catch (error: any) {
    return { available: false, language: '', error: error?.message || 'Could not read voice activation status.' }
  }
}

// Packaged, everything ships flat in resources/; in dev it lives in the repo.
// Every non-code asset must go through here or it breaks once packaged.
function resource(packaged: string, repoRelative: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, packaged)
    : join(__dirname, '../../../..', repoRelative)
}

// The toast and overlay are separate windows loaded from data URLs, so they
// cannot reach the renderer's bundled font; embed it once, read from assets
// (which ship with the app), and degrade to the fallback stack if it is gone.
let uiFontDataUrl: string | null = null
function uiFont(): string {
  if (uiFontDataUrl !== null) return uiFontDataUrl
  try {
    uiFontDataUrl = 'data:font/woff2;base64,' + readFileSync(resource('assets/fonts/geist.woff2', 'assets/fonts/geist.woff2')).toString('base64')
  } catch (error) {
    console.warn('Could not load the Geist UI font for the toast and overlay', error)
    uiFontDataUrl = ''
  }
  return uiFontDataUrl
}

function loadCaptureAddon(): CaptureAddon | null {
  const addonPath = resource('flash_capture.node', 'packages/flash-capture/build/Release/flash_capture.node')
  try { return require(addonPath) as CaptureAddon }
  catch (error: any) {
    console.warn(`Flash capture addon unavailable at ${addonPath}`, error)
    captureStartupError = `Capture engine failed to start: ${error?.message || 'the capture addon could not be loaded'}`
    return null
  }
}

let mainWindow: BrowserWindow | null = null
let rendererReady = false
const pendingFlashLinks: FlashLink[] = []

function reportClipError(message: string) {
  console.warn(message)
  mainWindow?.webContents.send('clip-save-state', { saving: false, error: message })
}

let tray: Tray | null = null
let notificationWindow: BrowserWindow | null = null
let isRecording = false
let currentGame: string | null = null
let currentGamePid = 0
const ignoredExecutables = new Set<string>()
let gameDetectorInterval: ReturnType<typeof setInterval> | null = null
let gameStopTimer: ReturnType<typeof setTimeout> | null = null
let gameStopAt: number | null = null
let manualRecordingOverride: boolean | null = null
// The game that closed last, so a save during its exit grace is filed under it.
let closedGame: string | null = null

// Windows frees the whole capture pipeline while no game runs; the next start
// rebuilds it. Linux only stops, so the portal is not asked again every game.
function stopOrReleaseCapture() {
  if (process.platform === 'win32' && captureAddon?.releasePipeline) captureAddon.releasePipeline()
  else captureAddon?.stopReplayBuffer()
}

function reconcileRecordingGate(immediateIdle = false) {
  if (gameStopTimer) { clearTimeout(gameStopTimer); gameStopTimer = null }
  const decision = decideRecordingGate({
    alwaysRecord: settings.alwaysRecord, game: currentGame, recording: isRecording,
    manualOverride: manualRecordingOverride, stopAt: gameStopAt, now: Date.now(), immediateIdle,
  })
  gameStopAt = decision.stopAt
  if (decision.action === 'start') {
    try {
      const started = captureAddon?.startReplayBuffer() ?? false
      setRecordingState(started, started ? undefined : 'Could not start the replay buffer. Check the clips folder and drive.')
    } catch (error) {
      setRecordingState(readRecordingState(), `Could not start the replay buffer: ${saveError(error)}`)
    }
  } else if (decision.action === 'stop') {
    try { stopOrReleaseCapture(); setRecordingState(false) }
    catch (error) { console.warn('Could not stop the replay buffer', error); setRecordingState(readRecordingState()) }
  }
  if (gameStopAt !== null) gameStopTimer = setTimeout(() => reconcileRecordingGate(), Math.max(0, gameStopAt - Date.now()))
  // With no game running, name what a save would hold. One argument renames
  // only; the audio target is left as detection set it.
  if (!currentGame) {
    try { captureAddon?.setCurrentGame(clipGame(null, closedGame, gameStopAt) ?? DESKTOP) }
    catch (error) { console.warn('Could not name the clip game', error) }
  }
}

// ── Clip Management ──────────────────────────────────────────────────────────

interface ClipInfo {
  id: string
  title: string
  game: string
  kind: 'clip' | 'shot'
  duration: string
  durationSec: number
  filePath: string
  size: number
  createdAt: number
  starred: boolean
  tags: string[]
  marksSec: number[]
  trim?: { inSec: number; outSec: number }
}

let reportedMissingClipsFolder = ''

function scanClips(): ClipInfo[] {
  const clips: ClipInfo[] = []
  const folder = activeClipsFolder()
  if (!existsSync(folder)) {
    pruneSidecarCache(new Set())
    // An unplugged or deleted folder used to read as an empty library with no
    // explanation. Say it once per missing episode, not on every refresh.
    if (reportedMissingClipsFolder !== folder) {
      reportedMissingClipsFolder = folder
      reportClipError(`Clips folder is not available: ${folder}`)
    }
    return clips
  }
  reportedMissingClipsFolder = ''

  // Scan for MP4 and PNG files in clips folder and game subfolders
  const scanDir = (dir: string, game: string) => {
    try {
      const protectedPaths = migrateSidecars(dir)
      for (const file of readdirSync(dir)) {
        try {
          const filePath = join(dir, file)
          const stat = statSync(filePath)
          if (stat.isDirectory()) {
            scanDir(filePath, file) // subfolder name = game name
          } else if (!file.includes('.partial.') && (file.endsWith('.mp4') || file.endsWith('.png'))) {
            const kind = file.endsWith('.png') ? 'shot' : 'clip'
            const name = basename(file, extname(file))
            // Real duration comes from the sidecar written at save time; fall back to a
            // size estimate (~2MB/s at 1080p60) for clips saved before sidecars existed.
            const sidecar = readSidecarCached(filePath)
            const estimatedSec = kind === 'shot' ? 0 : sidecar?.duration
              ?? Math.max(1, Math.round(stat.size / (2 * 1024 * 1024)))
            const wholeSec = Math.round(estimatedSec)
            const minutes = Math.floor(wholeSec / 60)
            const seconds = wholeSec % 60
            clips.push({
              id: filePath,
              title: isFlashClipName(file) ? name.replace(/_/g, ' ').replace(/-/g, ' ') : name,
              game: clipGroup(sidecar?.game, game),
              kind,
              duration: kind === 'shot' ? '—' : `${minutes}:${String(seconds).padStart(2, '0')}`,
              durationSec: estimatedSec,
              filePath,
              size: stat.size,
              createdAt: clipCreatedAt(stat),
              starred: protectedPaths.has(filePath) || sidecar?.starred === true,
              tags: sidecar?.tags ?? [],
              marksSec: sidecar?.marksSec ?? [],
              trim: sidecar?.trim,
            })
          }
        } catch { /* A file may be moved or deleted during this scan. Continue with its siblings. */ }
      }
    } catch { /* skip unreadable dirs */ }
  }

  scanDir(folder, '')
  pruneSidecarCache(new Set(clips.map(clip => clip.filePath)))
  // Newest first
  clips.sort((a, b) => b.createdAt - a.createdAt)
  return clips
}

function sharedMp4Url(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.origin !== SHARE_ORIGIN || url.username || url.password || url.search || url.hash) return null
    if (!/^\/c\/[A-Za-z0-9_-]{12}\.mp4$/.test(url.pathname)) return null
    return url.href
  } catch {
    return null
  }
}

async function saveSharedClip(rawUrl: unknown): Promise<{ path?: string; error?: string }> {
  const mp4Url = sharedMp4Url(rawUrl)
  if (!mp4Url) return { error: 'Shared clip link is not valid' }

  const folderError = ensureClipsFolder()
  // A configured removable folder may have fallen back to the default. That
  // warning is not a failed save as long as the active fallback now exists.
  if (folderError && !existsSync(activeClipsFolder())) return { error: folderError }
  let reservation: ReturnType<typeof reserveOutput> | undefined
  let temporary = ''
  let file: Awaited<ReturnType<typeof openFile>> | undefined
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 2 * 60 * 1000)
  try {
    reservation = reserveOutput(join(activeClipsFolder(), `${clipTimestamp(new Date())}.mp4`))
    temporary = `${reservation.path}.partial.${randomUUID()}`
    const response = await net.fetch(mp4Url, { redirect: 'error', signal: controller.signal })
    // redirect: 'error' already rejects redirects. Electron's net.fetch leaves response.url empty, so it cannot be compared.
    if (!response.ok) throw new Error('The shared clip could not be downloaded')
    const declaredBytes = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredBytes) && declaredBytes > SHARE_MAX_BYTES) throw new Error('The shared clip is over 100MB')
    if (!response.body) throw new Error('The shared clip response was empty')

    file = await openFile(temporary, 'wx')
    const reader = response.body.getReader()
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > SHARE_MAX_BYTES) {
        await reader.cancel()
        throw new Error('The shared clip is over 100MB')
      }
      await file.write(value)
    }
    if (received === 0) throw new Error('The shared clip response was empty')
    await file.sync()
    await file.close()
    file = undefined
    renameSync(temporary, reservation.path)
    temporary = ''
    try { writeSidecar(reservation.path, { game: 'Shared clip' }) }
    catch (error) { showSaveError('clip', `Shared clip saved, but its metadata could not be saved: ${saveError(error)}`, true) }
    mainWindow?.webContents.send('clip-saved-refresh')
    pruneStorage(reservation.path)
    return { path: reservation.path }
  } catch (error: any) {
    return { error: error?.name === 'AbortError' ? 'The shared clip download timed out' : error?.message || 'Could not save the shared clip' }
  } finally {
    clearTimeout(timeout)
    if (file) await file.close().catch(() => {})
    if (temporary && existsSync(temporary)) {
      try { unlinkSync(temporary) } catch { /* best effort cleanup */ }
    }
    reservation?.release()
  }
}

const clipDeletion = createClipDeletion({
  allowed: (filePath, intent) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return false
    if (intent === 'prune' && inUseClips.has(filePath)) return false
    if (migrateSidecars(dirname(filePath)).has(filePath)) return false
    const metadata = readSidecar(filePath)
    if (metadata?.unreadable) return false
    if (intent === 'manual') return true
    if (metadata?.starred || !isFlashClip(basename(filePath), metadata)) return false
    if (storagePruneCandidates.has(filePath)) {
      const name = basename(filePath)
      const stat = lstatSync(filePath)
      return settings.maxStorageGB > 0 && stat.isFile() && !name.includes('.partial.') &&
        !savedSinceLastPrune.has(filePath)
    }
    if (!settings.autoDeleteDays) return false
    // A file whose age cannot be read is never old enough to prune.
    const createdAt = clipCreatedAt(statSync(filePath))
    return createdAt > 0 && createdAt < Date.now() - settings.autoDeleteDays * 86400000
  },
  unlink: unlinkSync,
  cleanup: filePath => { invalidateSidecarCache(filePath); try { unlinkSync(sidecarPath(filePath)) } catch { /* No sidecar remains to remove. */ } },
})

function deleteClip(filePath: string, intent: 'manual' | 'prune' = 'manual'): Promise<DeleteResult> {
  return clipDeletion.remove(filePath, intent)
}

function renameClip(filePath: string, requestedName: string): { filePath?: string; error?: string } {
  if (clipDeletion.busy(filePath)) return { error: 'This clip is being deleted. Try again shortly.' }
  const name = requestedName.trim()
  const validationError = validateClipName(name)
  if (validationError) return { error: validationError }
  if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }

  const extension = extname(filePath).toLowerCase()
  if (extension !== '.mp4' && extension !== '.png') return { error: 'Only clips and screenshots can be renamed' }

  const folder = dirname(filePath)
  const originalFilename = basename(filePath)
  if (migrateSidecars(dirname(filePath)).has(filePath)) return { error: 'Could not migrate clip metadata' }
  const originalSidecar = sidecarPath(filePath)
  const originalSidecarFilename = basename(originalSidecar)
  let existing: string[]
  try {
    // Exact match only: on Linux a name differing in case is a different file.
    existing = readdirSync(folder).filter(filename =>
      filename !== originalFilename && filename !== originalSidecarFilename)
  } catch (error: any) {
    return { error: error?.message || 'Could not read the clips folder' }
  }

  const target = join(folder, resolveClipFilename(name, extension, existing))
  if (target === filePath) return { filePath }
  const targetSidecar = sidecarPath(target)
  const hasSidecar = existsSync(originalSidecar)
  invalidateSidecarCache(filePath)
  invalidateSidecarCache(target)

  try {
    renameSync(filePath, target)
    if (hasSidecar) {
      try {
        renameSync(originalSidecar, targetSidecar)
      } catch (error) {
        try { renameSync(target, filePath) }
        catch (restoreError) {
          console.error('Could not restore clip after sidecar rename failed', restoreError)
          return { error: 'Rename failed and the original clip name could not be restored' }
        }
        throw error
      }
    }
    return { filePath: target }
  } catch (error: any) {
    const busy = error?.code === 'EBUSY' || error?.code === 'EPERM'
    return { error: busy ? 'Close anything using this file, then try again' : error?.message || 'Rename failed' }
  }
}

function moveClipToGame(filePath: string, requestedGame: string): { filePath?: string; error?: string } {
  if (clipDeletion.busy(filePath)) return { error: 'This clip is being deleted. Try again shortly.' }
  const game = requestedGame.trim()
  const validationError = validateClipName(game)
  if (validationError) return { error: validationError }
  if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }

  const sourceExtension = extname(filePath)
  const extension = sourceExtension.toLowerCase()
  if (extension !== '.mp4' && extension !== '.png') return { error: 'Only clips and screenshots can be moved' }

  const targetFolder = join(activeClipsFolder(), game)
  if (samePath(dirname(filePath), targetFolder, process.platform)) return { filePath }

  let existing: string[]
  try {
    mkdirSync(targetFolder, { recursive: true })
    existing = readdirSync(targetFolder)
  } catch (error: any) {
    return { error: error?.message || 'Could not read the target game folder' }
  }

  const originalName = basename(filePath).slice(0, -sourceExtension.length)
  const target = join(targetFolder, resolveClipFilename(originalName, sourceExtension, existing))
  if (migrateSidecars(dirname(filePath)).has(filePath)) return { error: 'Could not migrate clip metadata' }
  const originalSidecar = sidecarPath(filePath)
  const targetSidecar = sidecarPath(target)
  const hasSidecar = existsSync(originalSidecar)
  const metadata = readSidecar(filePath)
  invalidateSidecarCache(filePath)
  invalidateSidecarCache(target)
  if (metadata?.unreadable) return { error: 'Could not read clip metadata' }

  markClipInUse(filePath)
  try {
    renameSync(filePath, target)
    if (hasSidecar) {
      try {
        renameSync(originalSidecar, targetSidecar)
      } catch (error) {
        try { renameSync(target, filePath) }
        catch (restoreError) {
          console.error('Could not restore clip after sidecar move failed', restoreError)
          return { error: 'Move failed and the original clip could not be restored' }
        }
        throw error
      }
    }
    try { writeSidecar(target, { ...metadata, game }) }
    catch (error) {
      if (hasSidecar) renameSync(targetSidecar, originalSidecar)
      renameSync(target, filePath)
      throw error
    }
    return { filePath: target }
  } catch (error: any) {
    const busy = error?.code === 'EBUSY' || error?.code === 'EPERM'
    return { error: busy ? 'Close anything using this file, then try again' : error?.message || 'Move failed' }
  } finally { releaseClipInUse(filePath) }
}

function moveClips(filePaths: string[], game: string): { moved: number; error?: string } {
  if (!Array.isArray(filePaths)) return { moved: 0, error: 'No clips selected' }
  let moved = 0
  const errors: string[] = []
  for (const filePath of filePaths) {
    const result = moveClipToGame(filePath, game)
    if (result.error) errors.push(result.error)
    else moved++
  }
  if (!errors.length) return { moved }
  const count = errors.length
  return { moved, error: `${count} item${count === 1 ? '' : 's'} could not be moved: ${errors[0]}` }
}

// Flash lives in the tray for days at a time, so running this only at launch
// meant "delete clips older than N days" quietly did nothing until the next
// restart — on a machine that never restarts, nothing at all.
let pruneTimer: ReturnType<typeof setInterval> | null = null

function prunePartialClips() {
  const scan = (folder: string) => {
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const filePath = join(folder, entry.name)
        if (entry.isDirectory()) scan(filePath)
        else if (entry.isFile()) {
          try {
            if (isStalePartialClip(entry.name, statSync(filePath).mtimeMs, Date.now())) unlinkSync(filePath)
          } catch (error) { console.warn('Could not remove partial clip', filePath, error) }
        }
      }
    } catch (error) { console.warn('Could not scan partial clips', folder, error) }
  }
  scan(activeClipsFolder())
}

function pruneOldClips() {
  if (!settings.autoDeleteDays) return
  const cutoff = Date.now() - settings.autoDeleteDays * 86400000
  // A starred clip is the one the user said they wanted to keep, which makes it
  // exactly the wrong thing for a background timer to delete. Only files Flash
  // itself wrote are candidates: a general clips folder can contain the user's
  // own videos, and those must never be aged out by our timer.
  for (const clip of scanClips()) {
    if (clip.createdAt <= 0) continue
    if (clip.createdAt >= cutoff || clip.starred) continue
    if (!isFlashClip(basename(clip.filePath), readSidecar(clip.filePath))) continue
    void deleteClip(clip.filePath, 'prune')
  }
}

const storagePruneCandidates = new Set<string>()
const inUseClips = new Set<string>()
const inUseCounts = new Map<string, number>()
const batchShareClips = new BatchReservations()
const batchShareSenders = new Set<number>()
const editorClipSenders = new Set<number>()
let editorClipPath: string | null = null
let editorClipSender: number | null = null
function markClipInUse(filePath: string) {
  inUseCounts.set(filePath, (inUseCounts.get(filePath) ?? 0) + 1)
  inUseClips.add(filePath)
}
function releaseClipInUse(filePath: string) {
  const remaining = (inUseCounts.get(filePath) ?? 0) - 1
  if (remaining > 0) inUseCounts.set(filePath, remaining)
  else { inUseCounts.delete(filePath); inUseClips.delete(filePath) }
}
function releaseBatchShare(senderId: number, token?: string) {
  for (const path of batchShareClips.release(senderId, token)) releaseClipInUse(path)
}
function releaseEditorClip(senderId: number) {
  if (editorClipSender !== senderId) return
  if (editorClipPath) releaseClipInUse(editorClipPath)
  editorClipPath = null
  editorClipSender = null
}
let storagePruneRunning = false
let storagePruneRequested = false
const savedSinceLastPrune = new Map<string, number>()
let saveProtectionVersion = 0
let storagePruneNotified = false
let storageFloorNotified = false

function isRegularClipFile(filePath: string): boolean {
  try { return lstatSync(filePath).isFile() }
  catch { return false }
}

function isManagedStorageClip(filePath: string): boolean {
  return isRegularClipFile(filePath) &&
    isFlashClip(basename(filePath), readSidecar(filePath))
}

function pruneStorage(savedPath?: string) {
  if (settings.maxStorageGB <= 0) return
  if (savedPath) savedSinceLastPrune.set(savedPath, ++saveProtectionVersion)
  if (storagePruneRunning) { storagePruneRequested = true; return }
  storagePruneRunning = true
  void (async () => {
    let removed = 0
    let limitCannotBeMet = false
    try {
      do {
        storagePruneRequested = false
        const protectedAtStart = new Map(savedSinceLastPrune)
        const clips = scanClips()
        removed += await pruneStorageClips(clips.filter(clip => isManagedStorageClip(clip.filePath)).map(clip => ({
          filePath: clip.filePath,
          size: clip.size,
          createdAt: clip.createdAt,
          eligible: !clip.starred && !savedSinceLastPrune.has(clip.filePath) &&
            !readSidecar(clip.filePath)?.unreadable,
        })), settings.maxStorageGB * 1024 ** 3, async filePath => {
          if (!settings.maxStorageGB) return false
          storagePruneCandidates.add(filePath)
          try {
            const result = await deleteClip(filePath, 'prune')
            return result.deleted
          } finally {
            storagePruneCandidates.delete(filePath)
          }
        }, () => { limitCannotBeMet = true })
        for (const [filePath, version] of protectedAtStart) {
          if (savedSinceLastPrune.get(filePath) === version) savedSinceLastPrune.delete(filePath)
        }
      } while (storagePruneRequested && settings.maxStorageGB > 0)
    } catch (error) {
      console.warn('Could not prune clips for storage limit', error)
    } finally {
      storagePruneRunning = false
      if (limitCannotBeMet && !storageFloorNotified) {
        storageFloorNotified = true
        try { new Notification({ title: 'Flash storage limit', body: 'The limit cannot be met while starred, just-saved, and newest clips and screenshots are kept.' }).show() }
        catch (error) { console.warn('Could not show storage notification', error) }
      }
      if (removed > 0) {
        mainWindow?.webContents.send('clip-saved-refresh')
        if (!storagePruneNotified) {
          storagePruneNotified = true
          try { new Notification({ title: 'Flash storage limit', body: `Removed ${removed} old clip${removed === 1 ? '' : 's'} to free space.` }).show() }
          catch (error) { console.warn('Could not show storage notification', error) }
        }
      }
    }
  })()
}

// A 30s 1080p60 clip at 20 Mbps is ~75 MB. Refuse below a floor rather than
// letting the buffer quietly fill the drive and corrupt the write mid-mux.
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024

async function checkDiskSpace(): Promise<string | null> {
  try {
    // The save writer recreates a deleted folder, so do the same before measuring.
    // A missing drive still fails here with ENOENT.
    mkdirSync(activeClipsFolder(), { recursive: true })
    const fs = await statfs(activeClipsFolder())
    const free = fs.bavail * fs.bsize
    if (free < MIN_FREE_BYTES) {
      return `Only ${(free / 1e9).toFixed(1)} GB free on the clips drive — need at least 2 GB`
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENODEV') {
      return saveError(error)
    }
    // Unsupported filesystem: let the save attempt decide.
  }
  return null
}

async function checkDerivedOutputSpace(filePath: string, maxBytes?: number): Promise<string | null> {
  if (process.platform !== 'win32' && process.platform !== 'linux') return null
  try {
    const fs = await statfs(dirname(filePath))
    const sourceBytes = statSync(filePath).size
    return outputSpaceError(fs.bavail * fs.bsize, maxBytes === undefined ? sourceBytes : Math.min(maxBytes, sourceBytes))
  } catch (error) {
    return saveError(error, 'Could not check free disk space')
  }
}

// Both the hotkey and the renderer's save button land here.
function onClipSaved(clip: { path: string; duration: number }, game: string, saveTimeMs: number, savedMarksMs: readonly number[]) {
  let metadataError: string | undefined
  try {
    writeSidecar(clip.path, { duration: clip.duration, game,
      marksSec: clipMarkOffsets(savedMarksMs, saveTimeMs, clip.duration) })
  } catch (error) { metadataError = `Clip saved, but its metadata could not be saved: ${saveError(error)}` }
  // The clip is already on disk; a toast that fails to draw must not turn a
  // successful save into a reported error.
  try { showClipNotification(clip.duration) } catch (error) { console.warn('Could not show the clip toast', error) }
  // The boundary probe evaluates this handler by itself, without the recap.
  if (typeof noteRecapClip === 'function') noteRecapClip(game, clip.path)
  playClipSound()
  mainWindow?.webContents.send('clip-saved-refresh')
  // The boundary probe evaluates this save handler by itself.
  if (typeof pruneStorage === 'function') pruneStorage(clip.path)
  return metadataError
}

function writeDerivedClipSidecar(sourcePath: string, outputPath: string, duration: number, startSeconds: number) {
  const source = readSidecar(sourcePath)
  writeSidecar(outputPath, {
    duration,
    game: source?.game ?? basename(dirname(sourcePath)),
    marksSec: transferClipMarks(source?.marksSec ?? [], startSeconds, duration),
    tags: source?.tags,
  })
}

// Single save path for the hotkey, the tray and the renderer, so the disk check
// and the in-progress signal cannot be skipped by one caller.
// Mashing the clip key is exactly what people do when something good happens, and
// two saves in the same second used to open two sink writers on the same path.
// Coalesce instead: a second press while one is in flight returns that same save.
let saveInFlight: Promise<{ path?: string; duration?: number; error?: string }> | null = null
let saveInFlightSeconds: number | undefined
// A timed-out request must release the UI queue, but the native writer may
// still own its output path. Keep this guard until that promise really settles.
let nativeSaveInFlight: Promise<{ path: string; duration: number; game: string }> | null = null
const CLIP_SAVE_TIMEOUT_MS = 120_000
const pendingOutputJobs = new Set<Promise<unknown>>()
let quitAfterOutputJobs = false

async function trackOutputJob<T>(job: Promise<T>): Promise<T> {
  pendingOutputJobs.add(job)
  try { return await job }
  finally {
    pendingOutputJobs.delete(job)
    if (quitAfterOutputJobs && pendingOutputJobs.size === 0) {
      // Let the awaiting save/export handler publish metadata and release its
      // reservation before Electron starts shutting down.
      setImmediate(() => {
        if (quitAfterOutputJobs && pendingOutputJobs.size === 0) {
          quitAfterOutputJobs = false
          app.quit()
        }
      })
    }
  }
}

function showSaveError(kind: 'clip' | 'screenshot', message: string, mediaSaved = false) {
  mainWindow?.webContents.send('clip-save-state', { saving: false, error: message })
  // A window behind a fullscreen game counts as visible, so only focus proves it was seen.
  if (mainWindow?.isFocused()) return
  try { new Notification({ title: mediaSaved ? `Flash saved the ${kind} without metadata` : `Flash could not save the ${kind}`, body: message }).show() }
  catch (error) { console.warn('Could not show save error notification', error) }
}

function saveClipNow(seconds?: number): Promise<{ path?: string; duration?: number; error?: string }> {
  // No argument means the whole buffer. Only a positive number is a short
  // clip, which is exactly how runSaveClip distinguishes the two.
  const requested = typeof seconds === 'number' && seconds > 0 ? seconds : undefined
  // Mashing the same key can share the save; a different length cannot. A
  // short-clip hotkey during a full-buffer save waits for that save and then
  // runs its own, instead of returning the wrong length.
  if (saveInFlight && saveInFlightSeconds === requested) return saveInFlight
  const previous = saveInFlight ?? Promise.resolve({} as { path?: string; duration?: number; error?: string })
  const next = previous.then(() => runSaveClip(seconds))
  const clear = () => {
    if (saveInFlight === next) { saveInFlight = null; saveInFlightSeconds = undefined }
  }
  saveInFlight = next
  saveInFlightSeconds = requested
  next.then(clear, clear)
  return next
}

async function runSaveClip(seconds?: number): Promise<{ path?: string; duration?: number; error?: string }> {
  if (nativeSaveInFlight) {
    const message = 'The previous clip save is still writing. Try again after it finishes.'
    showSaveError('clip', message)
    return { error: message }
  }
  if (!captureAddon) { showSaveError('clip', 'Capture engine not available'); return { error: 'Capture engine not available' } }
  if (!isRecording) {
    const message = !settings.alwaysRecord && !currentGame ? 'Nothing to save: Flash records only while a game is running' : 'Replay buffer is not running'
    showSaveError('clip', message); return { error: message }
  }

  // Ask the engine rather than trusting our own flag. If capture died since the
  // last watchdog tick, the buffer holds stale frames and saving it would hand
  // back a clip of something that happened minutes ago — worse than no clip,
  // because it looks like it worked.
  try {
    const status = captureAddon.getStatus()
    if (status.recording === false || status.captureHealthy === false) {
      const reason = status.captureError || 'capture stopped'
      // Handed to the watchdog, which keeps trying to bring capture back. Left as
      // a plain stop, nothing would ever restart it and every later hotkey press
      // would report the same error.
      const message = `Capture stopped: ${reason}. Retrying automatically.`
      setRecordingState(false, message, true)
      return { error: message }
    }
  } catch { /* fall through and let the save attempt report the failure */ }

  const diskError = await checkDiskSpace()
  if (diskError) {
    showSaveError('clip', diskError)
    return { error: diskError }
  }

  // Muxing a long clip takes real time; without this the hotkey feels dead.
  mainWindow?.webContents.send('clip-save-state', { saving: true })
  updateOverlay(true)
  try {
    // Call with no argument at all for a full-buffer save. Passing undefined is
    // not the same thing to N-API: the argument still counts, and the engine
    // rejects it as a non-numeric clip length.
    const saveTimeMs = Date.now()
    const savedMarksMs = [...markTimesMs]
    const nativeSave = trackOutputJob(typeof seconds === 'number' && seconds > 0
      ? captureAddon.saveClip(seconds)
      : captureAddon.saveClip())
    nativeSaveInFlight = nativeSave
    void nativeSave.then(
      () => { if (nativeSaveInFlight === nativeSave) nativeSaveInFlight = null },
      () => { if (nativeSaveInFlight === nativeSave) nativeSaveInFlight = null },
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // A writer that finishes late still left a clip on disk: give it its
        // sidecar, marks and library refresh.
        nativeSave.then(late => {
          const metadataError = onClipSaved(late, late.game, saveTimeMs, savedMarksMs)
          if (metadataError) showSaveError('clip', metadataError, true)
        })
          .catch(error => console.warn('Late clip save did not complete', error))
        reject(new Error('Clip save timed out. The writer may still finish; try again after it does.'))
      }, CLIP_SAVE_TIMEOUT_MS)
    })
    let clip: { path: string; duration: number; game: string }
    try { clip = await Promise.race([nativeSave, timeout]) }
    finally { if (timer !== undefined) clearTimeout(timer) }
    const metadataError = onClipSaved(clip, clip.game, saveTimeMs, savedMarksMs)
    mainWindow?.webContents.send('clip-save-state', { saving: false })
    if (metadataError) showSaveError('clip', metadataError, true)
    updateOverlay(false)
    return { path: clip.path, duration: clip.duration }
  } catch (error: any) {
    const message = saveError(error, 'Failed to save clip')
    console.error('Failed to save clip', error)
    showSaveError('clip', message)
    updateOverlay(false)
    return { error: message }
  }
}

// Screenshots are taken one at a time, chained rather than concurrent. The
// filename is chosen by listing the folder, so two presses inside the same
// second would both see the name as free, pick it, and the second would
// overwrite the first. The native clip writer keeps a reservation list for the
// same reason; awaiting the previous save is the cheaper answer here.
let screenshotQueue: Promise<void> = Promise.resolve()

function saveScreenshotNow(): Promise<void> {
  screenshotQueue = screenshotQueue.then(runSaveScreenshot, runSaveScreenshot)
  return screenshotQueue
}

async function runSaveScreenshot(): Promise<void> {
  let screenshotPath = ''
  try {
    const addon = captureAddon
    if (!addon) throw new Error('Capture engine not available')

    const game = currentGame ?? DESKTOP
    const folder = join(activeClipsFolder(), gameFolderName(game))
    mkdirSync(folder, { recursive: true })
    const filename = firstFreeName(clipTimestamp(new Date()), '.png', readdirSync(folder))
    screenshotPath = join(folder, filename)

    await publishScreenshot(screenshotPath, temporary => trackOutputJob(addon.saveScreenshot(temporary)))
    try { writeSidecar(screenshotPath, { duration: 0, game }) }
    catch (error) { showSaveError('screenshot', `Screenshot saved, but its metadata could not be saved: ${saveError(error)}`, true) }
    playClipSound()
    mainWindow?.webContents.send('clip-saved-refresh')
    if (typeof pruneStorage === 'function') pruneStorage(screenshotPath)
    // Clipboard failure must not hide a successfully published screenshot.
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([readFileSync(screenshotPath)], { type: 'image/png' }) })])
    } catch (error) {
      console.warn('Screenshot saved, but clipboard copy failed', error)
      mainWindow?.webContents.send('clip-save-state', { saving: false, error: 'Screenshot saved to library, but could not copy it to the clipboard.' })
    }
  } catch (error: any) {
    const message = saveError(error, 'Failed to save screenshot')
    console.error('Failed to save screenshot', error)
    showSaveError('screenshot', message)
  }
}

function handleVoiceCommand(phrase: string, _rawConfidence: number) {
  if (!settings.voiceEnabled) return
  const recognised = phrase.trim().toLocaleLowerCase()
  const custom = settings.voicePhrase.trim().toLocaleLowerCase()

  if (recognised === 'flash clip short') {
    mainWindow?.webContents.send('hotkey-clip')
    void saveClipNow(settings.shortClipSeconds)
  } else if (recognised === 'flash screenshot') {
    void saveScreenshotNow()
  } else if (recognised === 'flash clip that' || (custom && recognised === custom)) {
    mainWindow?.webContents.send('hotkey-clip')
    void saveClipNow()
  }
}

function getStorageUsage(): { used: number; clips: number } {
  const clips = scanClips()
  const used = clips.reduce((sum, c) => sum + c.size, 0)
  return { used, clips: clips.length }
}

// ── Game Detection ────────────────────────────────────────────────────────────

const GAME_DB: Record<string, string> = {}

function loadGameDb() {
  try {
    const dbPath = resource('games.json', 'packages/flash-detector/src/games.json')
    const data = JSON.parse(readFileSync(dbPath, 'utf8'))
    for (const entry of data.games) {
      GAME_DB[entry.processName.toLowerCase()] = entry.displayName
    }
  } catch { /* Game DB not found */ }
}

// The PID matters as much as the name: the capture engine can only split game
// audio from everything else by targeting the game's process tree, and without
// a PID it falls back to a single mixed track.
// Names the user has taught Flash, keyed by executable. Persisted in settings so
// a game only has to be identified once.
const learnedGames = (): Record<string, string> => settings.learnedGames ?? {}

type DetectedGame = { name: string; pid: number; exe: string; path?: string }

// One native call, no child processes.
//
// Detection used to cost three process spawns every three seconds, for the life
// of the app: `tasklist` for the known-game match, and two PowerShell scripts —
// one to guess an unrecognised game from window titles and memory, one to find
// the focused window and the candidates' start times. Measured on this machine
// that was 648ms and 627ms respectively, so an idle Flash spent roughly 40% of a
// core asking what was running. The native snapshot answers all three questions
// in 21ms. For an app whose whole argument is that it is lighter than Medal,
// that was the wrong number to leave in the background.
function snapshot(): ProcessSnapshot | null {
  try { if (captureAddon?.listProcesses) return process.platform === 'linux' ? { ...captureAddon.listProcesses(), ...linuxFocus() } : captureAddon.listProcesses() }
  catch (error) { console.warn('Could not list native processes', error) }
  try { return process.platform === 'linux' ? { ...linuxProcessSnapshot(), ...linuxFocus() } : null }
  catch (error) { console.warn('Could not read /proc', error); return null }
}

// Tier 1 + 2: the bundled database and anything the user has already named.
function detectKnownGame(processes: ProcessEntry[], foregroundPid: number): DetectedGame | null {
  const learned = learnedGames()
  const linux = process.platform === 'linux'
  const matches: DetectedGame[] = []
  for (const process of processes) {
    if (linux && isLinuxInfrastructure(process.exe)) continue
    const exe = process.exe.toLowerCase()
    // javaw.exe runs any Java app, so only a versioned Minecraft window counts.
    const minecraft = exe === 'javaw.exe' && /^Minecraft(?!.*Launcher).*\b(\d+\.\d+|\d\dw\d\d[a-z])/i.test(process.windowTitle)
    const name = learned[exe] ?? (minecraft ? 'Minecraft (Java)' : GAME_DB[exe])
    if (name)matches.push({ name, pid: process.pid, exe: process.exe, path: process.path })
  }
  if (!matches.length) return null
  if (matches.length === 1) return matches[0]

  // More than one known game is running — a launcher left open, or another game
  // idling in the background. Taking the first match would let enumeration order
  // decide, which files clips under whichever game happened to start first. The
  // window you are actually looking at wins instead.
  const startedAt = new Map(processes.map(process => [process.pid, process.startTicks]))
  return matches.find(match => match.pid === foregroundPid)      // the window you are looking at
    ?? matches.find(match => match.pid === currentGamePid)       // alt-tabbed away, keep what we had
    // Neither: prefer the most recently launched. If two games are open you are
    // almost always playing the one you started last, not the one left running.
    ?? [...matches].sort((a, b) => (startedAt.get(b.pid) ?? 0) - (startedAt.get(a.pid) ?? 0))[0]
}

function detectCurrentGame(current: ProcessSnapshot | null = snapshot()): DetectedGame | null {
  if (!current) return null
  const known = detectKnownGame(current.processes, current.foregroundPid)
  if (known) return known
  if (process.platform === 'linux') {
    const steam = current.processes.filter(p => p.steamAppId && !isLinuxInfrastructure(p.exe) && !ignoredExecutables.has(p.exe.toLowerCase()))
      .sort((a, b) => b.workingSet - a.workingSet)
    const game = steam.find(p => p.pid === current.foregroundPid) ?? steam[0]
    if (game) return { name: `Steam ${game.steamAppId}`, pid: game.pid, exe: game.exe, path: game.path }
  }
  if (process.platform === 'win32' || process.platform === 'linux') {
    const focused = current.processes.find(entry => entry.pid === current.foregroundPid)
    if (recordingCandidate(focused, {
      linux: process.platform === 'linux', fullscreen: current.foregroundFullscreen === true, ownPid: process.pid,
      known: knownOrAnswered, folder: installFolder,
    })) return { name: focused!.exe.replace(/\.exe$/i, ''), pid: focused!.pid, exe: focused!.exe, path: focused!.path }
  }
  return null
}

function startGameDetection() {
  loadGameDb()
  const poll = () => {
    const current = snapshot()
    const game = detectCurrentGame(current)
    watchForUnknownGame(current, game && GAME_DB[game.exe.toLowerCase()] ? game : null, game?.pid)
    // Re-arm on a PID change too — relaunching a game keeps the name but the old
    // process tree is gone, and audio would stay bound to a dead PID.
    // `game?.name` is undefined when nothing runs and currentGame is null, so
    // compare against null explicitly - otherwise every idle poll counted as a
    // change and re-applied capture settings, resetting the replay buffer.
    if ((game?.name ?? null) !== currentGame || (game && game.pid !== currentGamePid)) {
      // Before currentGame moves on: a closed game gets its session recap.
      // (The detection probe runs this poll without the recap code.)
      if (typeof recapDetectedGame === 'function') recapDetectedGame(currentGame, game)
      if (currentGame && !game) closedGame = currentGame
      currentGame = game?.name ?? null
      currentGamePid = game?.pid ?? 0
      console.log('Game:', currentGame ?? 'none')
      manualRecordingOverride = null
      if (game) {
        applyCaptureSettings(game.name)
        try { captureAddon?.setCurrentGame(game.name, game.pid) }
        catch (error) { console.warn('Could not target game audio', error) }
      } else {
        applyCaptureSettings(null)
        try { captureAddon?.setCurrentGame('', 0) }
        catch (error) { console.warn('Could not clear game audio target', error) }
      }
      mainWindow?.webContents.send('game-detected', currentGame)
      reconcileRecordingGate()
      updateTrayMenu()
      updateOverlay()
    }
  }
  poll()
  gameDetectorInterval = setInterval(poll, 3000)
}

function stopGameDetection() {
  if (gameStopTimer) { clearTimeout(gameStopTimer); gameStopTimer = null }
  if (gameDetectorInterval) {
    clearInterval(gameDetectorInterval)
    gameDetectorInterval = null
  }
}

// ── Unknown Game Reports ──────────────────────────────────────────────────────

// Only with gameReports on. A program Flash does not know that stays focused,
// big and fullscreen (or installed in a games folder) for a minute is a
// candidate. Flash waits until it closes, so the question never lands on top of
// a game being played, then asks "Is this a game?" with Yes and No only: no
// free text, so nobody can type a name into the shared list.
// Yes teaches Flash the game on this machine and, since the user opted in,
// sends the file name and product name. No adds it to the ignored list. Either
// way the program is never asked about again.
const unknownGameTracker = new CandidateTracker()
let pendingGameQuestion: { exe: string; productName: string } | null = null
let gameQuestionWindow: BrowserWindow | null = null

function knownOrAnswered(exe: string): boolean {
  return Boolean(GAME_DB[exe] || learnedGames()[exe] || ignoredExecutables.has(exe))
}

// What a program's install folder says about it: Chromium or Electron, or a
// game engine. Read once per program and kept, since it is asked every poll
// while that program is focused.
const installFolders = new Map<string, InstallFolder | null>()
function installFolder(path: string): InstallFolder | null {
  const cached = installFolders.get(path)
  if (cached !== undefined) return cached
  let found: InstallFolder | null = null
  try {
    const folder = dirname(path)
    let resources: string[] = []
    try { resources = readdirSync(join(folder, 'resources')) } catch { /* most programs have none */ }
    found = inspectInstallFolder(basename(path), readdirSync(folder), resources)
  } catch { /* unreadable folder: never a candidate */ }
  if (installFolders.size > 200) installFolders.clear()
  installFolders.set(path, found)
  return found
}

function watchForUnknownGame(current: ProcessSnapshot | null, game: DetectedGame | null, detectedPid?: number) {
  if (!['linux', 'win32'].includes(process.platform) || !settings.gameReports || !current) return
  if (pendingGameQuestion) {
    // Ask once the program has closed (every copy of it) and nothing known is running.
    const exe = pendingGameQuestion.exe.toLowerCase()
    if (!game && !current.processes.some(entry => entry.exe.toLowerCase() === exe)) {
      const question = pendingGameQuestion
      pendingGameQuestion = null
      unknownGameTracker.reset()
      askIsThisAGame(question.exe, question.productName)
    }
    return
  }
  // Without compositor focus, only consider the detected Steam process.
  // The store-folder evidence check still applies without fullscreen.
  const focused = game ? undefined : current.processes.find(entry =>
    current.foregroundPid ? entry.pid === current.foregroundPid :
      process.platform === 'linux' && entry.steamAppId && entry.pid === detectedPid)
  const candidate: CandidateProcess | null = focused && looksLikeUnknownGame(focused, {
    linux: process.platform === 'linux', fullscreen: current.foregroundFullscreen === true, ownPid: process.pid, known: knownOrAnswered, folder: installFolder,
  }) ? focused : null
  const ready = unknownGameTracker.observe(candidate, Date.now())
  if (!ready) return
  pendingGameQuestion = { exe: ready.exe, productName: '' }
  const question = pendingGameQuestion
  if (process.platform === 'win32') readProductName(ready.path).then(name => { question.productName = name })
}

// The product name from the program's version information, read once when a
// candidate is found. The path is used here, on this machine, and nowhere else.
function readProductName(path: string): Promise<string> {
  return new Promise(resolve => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-Item -LiteralPath $env:FLASH_PRODUCT_PATH).VersionInfo.ProductName',
    ], {
      // Passed through the environment, never pasted into the command text.
      env: { ...process.env, FLASH_PRODUCT_PATH: path },
      windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
    }, (error, stdout) => resolve(error ? '' : cleanProductName(String(stdout))))
  })
}

function closeGameQuestion() {
  if (gameQuestionWindow && !gameQuestionWindow.isDestroyed()) gameQuestionWindow.close()
  gameQuestionWindow = null
}

function stopUnknownGameQuestions() {
  pendingGameQuestion = null
  unknownGameTracker.reset()
  closeGameQuestion()
}

function askIsThisAGame(exe: string, productName: string) {
  closeGameQuestion()
  const question = new BrowserWindow({
    ...cornerBounds(captureDisplay().workArea, settings.overlayPosition, 320, 116),
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    resizable: false, focusable: false, show: false, hasShadow: false, type: 'toolbar',
  })
  gameQuestionWindow = question
  question.setAlwaysOnTop(true, 'screen-saver')
  question.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  question.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  question.webContents.on('will-navigate', event => event.preventDefault())
  // No answer is not a No: the program can be asked about again next time.
  const timer = setTimeout(() => { if (!question.isDestroyed()) question.close() }, 30_000)
  question.once('closed', () => {
    clearTimeout(timer)
    if (gameQuestionWindow === question) gameQuestionWindow = null
  })
  question.on('page-title-updated', (event, title) => {
    event.preventDefault()
    if (title !== 'game:yes' && title !== 'game:no') return
    answerIsThisAGame(exe, productName, title === 'game:yes')
    if (!question.isDestroyed()) question.close()
  })
  question.once('ready-to-show', () => { if (!question.isDestroyed()) question.showInactive() })
  question.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(gameQuestionHtml(settings.theme, uiFont(), productName || exe, exe))}`)
}

function answerIsThisAGame(exe: string, productName: string, isGame: boolean) {
  const key = exe.toLowerCase()
  if (isGame) {
    // The name clips are filed under. The product name is what the game calls
    // itself; without one, the file name minus .exe.
    settings.learnedGames = { ...learnedGames(), [key]: productName || exe.replace(/\.exe$/i, '') }
  } else {
    ignoredExecutables.add(key)
    settings.ignoredGames = [...new Set([...(settings.ignoredGames ?? []), key])]
  }
  saveSettings()
  if (isGame && settings.gameReports) void sendGameReport(exe, productName)
}

// A random value that never leaves this machine. Hashed with each file name
// into that report's vote token, so the server can count one vote per install
// per program without being able to link two reports from the same install.
function gameVoteSalt(): string {
  const path = join(app.getPath('userData'), 'game-vote-salt')
  try {
    const existing = readFileSync(path, 'utf8').trim()
    if (/^[0-9a-f]{64}$/.test(existing)) return existing
  } catch { /* first report */ }
  const salt = randomBytes(32).toString('hex')
  try { writeFileSync(path, salt, { mode: 0o600 }) }
  catch (error) { console.warn('Could not keep the game vote salt', error) }
  return salt
}

async function sendGameReport(exe: string, productName: string) {
  const vote = createHash('sha256').update(voteInput(gameVoteSalt(), exe)).digest('hex')
  const report = buildGameReport(exe, productName, vote, process.platform === 'linux')
  if (!report) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    // Best effort: a report that fails is not retried or kept.
    await net.fetch(GAME_REPORT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      signal: controller.signal,
    })
  } catch { /* offline or the server is down */ }
  finally { clearTimeout(timer) }
}

// ── Notification Popup ────────────────────────────────────────────────────────

let sessionDisplayId: number | null = null
let captureDisplayName = ''
const activeDisplayId = () => sessionDisplayId ?? settings.displayId

function availableDisplay(requested: number, name = ''): number {
  try {
    const displays = captureAddon?.listDisplays?.() ?? []
    return selectCaptureDisplay(displays, requested, name)?.id ?? 0
  } catch { return 0 }
}

function recoverDisplay() {
  try {
    const displays = captureAddon?.listDisplays?.() ?? []
    const selected = selectCaptureDisplay(displays, settings.displayId, settings.displayName)
    if (!selected || (selected.id === activeDisplayId() && selected.name === captureDisplayName)) return
    captureAddon?.setDisplay?.(selected.id)
    captureDisplayName = selected.name
    sessionDisplayId = selected.id
    if (selected.name === settings.displayName && selected.id !== settings.displayId) {
      settings.displayId = selected.id
      saveSettings()
    }
  } catch (error) { console.warn('Could not recover capture display', error) }
}

function captureDisplay() {
  try {
    const selected = captureAddon?.listDisplays?.().find(display => display.id === activeDisplayId())
    if (process.platform === 'win32' && selected?.x !== undefined && selected.y !== undefined) {
      // Native DXGI uses physical pixels; Electron window bounds use DIPs.
      const centre = screen.screenToDipPoint({ x: selected.x + Math.floor(selected.width / 2), y: selected.y + Math.floor(selected.height / 2) })
      return screen.getDisplayNearestPoint(centre)
    }
  } catch { /* A disconnected display falls back to the primary display. */ }
  return screen.getPrimaryDisplay()
}

function showClipNotification(durationSeconds: number) {
  if (!settings.notifications) return

  if (notificationWindow && !notificationWindow.isDestroyed()) {
    notificationWindow.close()
  }

  const notification = new BrowserWindow({
    ...cornerBounds(captureDisplay().workArea, settings.overlayPosition, 280, 72),
    frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, focusable: false, show: false,
    type: 'toolbar', hasShadow: false,
  })

  notificationWindow = notification
  notification.setAlwaysOnTop(true, 'screen-saver')
  notification.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  notification.setIgnoreMouseEvents(true, { forward: true })
  const html = toastHtml(settings.theme, uiFont(), durationSeconds)
  notification.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  let timer: ReturnType<typeof setTimeout> | undefined
  notification.once('closed', () => {
    if (timer) clearTimeout(timer)
    if (notificationWindow === notification) notificationWindow = null
  })
  // Each callback owns its window, so an older toast cannot close a newer one.
  notification.once('ready-to-show', () => {
    if (notification.isDestroyed()) return
    notification.showInactive()
    timer = setTimeout(() => { if (!notification.isDestroyed()) notification.close() }, 3200)
  })
}

function playClipSound() {
  if (!settings.notifications) return
  const soundPath = resource('assets/sounds/clip-saved.wav', 'assets/sounds/clip-saved.wav')
  mainWindow?.webContents.send('play-clip-sound', soundPath)
}

function playMarkSound() {
  if (!settings.notifications) return
  const soundPath = resource('assets/sounds/mark-tick.wav', 'assets/sounds/mark-tick.wav')
  mainWindow?.webContents.send('play-clip-sound', soundPath)
}

// ── In-Game Overlay ───────────────────────────────────────────────────────────

// Deliberately NOT a DirectX/Vulkan hook. Injecting into a game's render loop is
// what kernel anti-cheat (Vanguard, EAC, BattlEye) flags, and a false positive
// costs real accounts. This is our own click-through window composited by DWM:
// it never touches the game process. The tradeoff is that it cannot draw over
// true exclusive-fullscreen — borderless and windowed are fine.
let overlayWindow: BrowserWindow | null = null

let overlaySaving = false

function overlayBounds() {
  return cornerBounds(captureDisplay().workArea, settings.overlayPosition, 240, 40)
}

function createOverlay() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return
  overlayWindow = new BrowserWindow({
    ...overlayBounds(),
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    resizable: false, focusable: false, show: false, hasShadow: false, type: 'toolbar',
  })
  overlayWindow.setAlwaysOnTop(true, 'screen-saver')
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  overlayWindow.setIgnoreMouseEvents(true, { forward: true })

  const overlay = overlayWindow
  const html = overlayHtml(settings.theme, uiFont())
  overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  overlay.once('ready-to-show', () => {
    if (overlay.isDestroyed() || overlayWindow !== overlay) return
    overlay.showInactive()
    updateOverlay()
  })
}

function destroyOverlay() {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.close()
  overlayWindow = null
}

function updateOverlay(saving?: boolean) {
  if (saving !== undefined) overlaySaving = saving
  if (!settings.overlay) { destroyOverlay(); return }
  if (!overlayWindow || overlayWindow.isDestroyed()) { createOverlay(); return }
  overlayWindow.setBounds(overlayBounds())
  overlayWindow.setAlwaysOnTop(true, 'screen-saver')
  // Only worth showing while a game is up — a permanent desktop badge is clutter.
  const state = { visible: !!currentGame || overlaySaving, recording: isRecording, game: currentGame, saving: overlaySaving }
  overlayWindow.webContents.executeJavaScript(`window.setState(${JSON.stringify(state)})`).catch(() => {})
}

// ── End-of-match recap ────────────────────────────────────────────────────────

// What the card counts: clips and marks since the game started or since the
// last recap, whichever is later. A match-end recap starts the next window.
interface RecapSession { game: string; startedAt: number; clips: string[]; marks: number; matchRecapShown: boolean }
let recapSession: RecapSession | null = null
let recapWindow: BrowserWindow | null = null
let watchedGame: DetectedGame | null = null
let matchWatchers: ReturnType<typeof createMatchWatchers> | null = null
// A game seen for less than this is a launcher flash or a crash on start, not
// a session worth a card.
const MIN_SESSION_RECAP_MS = 60_000

function recapGameChanged(previous: string | null, next: string | null) {
  const session = recapSession
  recapSession = next ? { game: next, startedAt: Date.now(), clips: [], marks: 0, matchRecapShown: false } : null
  if (!previous || !session || session.game !== previous) return
  // A game with a watcher already had its recap at match end; closing it only
  // earns another card if something was clipped since.
  if (session.matchRecapShown && !session.clips.length) return
  const elapsed = Date.now() - session.startedAt
  if (!session.matchRecapShown && elapsed < MIN_SESSION_RECAP_MS) return
  showRecap({ game: previous, result: null, fromMatch: false, meta: '', stats: [],
    playedSec: Math.round(elapsed / 1000), clips: session.clips.length, marks: session.marks,
    clipUrl: session.clips[0] ? clipUrl(session.clips[0]) : null }, false)
}

function recapDetectedGame(previous: string | null, game: DetectedGame | null) {
  if ((game?.name ?? null) !== previous) {
    // With two games open, detection follows the foreground window. Switching
    // to the other one is not closing the first, so that gets no card.
    const stillRunning = !!watchedGame && watchedGame.name === previous && processAlive(watchedGame.pid)
    recapGameChanged(stillRunning ? null : previous, game?.name ?? null)
  }
  watchedGame = game
  try { matchWatchers?.gameChanged(game) } catch (error) { console.warn('Could not update the match watchers', error) }
}

function processAlive(pid: number) {
  if (!pid) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function noteRecapMark() {
  if (recapSession && recapSession.game === currentGame) recapSession.marks++
}

function noteRecapClip(game: string, path: string) {
  if (recapSession && recapSession.game === game) recapSession.clips.push(path)
}

function onMatchEnd(end: MatchEnd) {
  // The watcher names the game itself; clips only count when detection agrees.
  const session = recapSession?.game === end.game ? recapSession : null
  showRecap({ ...end, fromMatch: true, clips: session?.clips.length ?? 0, marks: session?.marks ?? 0,
    playedSec: end.playedSec ?? (session ? Math.round((Date.now() - session.startedAt) / 1000) : null),
    clipUrl: session?.clips[0] ? clipUrl(session.clips[0]) : null }, true)
  if (session) Object.assign(session, { startedAt: Date.now(), clips: [], marks: 0, matchRecapShown: true })
}

function closeRecap() {
  if (recapWindow && !recapWindow.isDestroyed()) recapWindow.close()
  recapWindow = null
}

function showRecap(card: RecapCard, gameRunning: boolean) {
  if (!settings.recap) return
  closeRecap()
  const area = captureDisplay().workArea
  const pill = settings.overlay && gameRunning ? settings.overlayPosition : null
  const recap = new BrowserWindow({
    ...recapBounds(area, settings.recapPosition, pill, 400),
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    resizable: false, focusable: false, show: false, hasShadow: false, type: 'toolbar',
  })
  recapWindow = recap
  recap.setAlwaysOnTop(true, 'screen-saver')
  recap.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // Unlike the pill and the toast, this card takes clicks: Open in library, Dismiss.
  // It stays unfocusable, so a click never takes focus away from the game.
  recap.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  recap.webContents.on('will-navigate', event => event.preventDefault())

  // Hover can hold the card open; this is only a backstop if the page stalls.
  const backstop = setTimeout(() => { if (!recap.isDestroyed()) recap.close() }, 10 * 60_000)
  recap.once('closed', () => {
    clearTimeout(backstop)
    if (recapWindow === recap) recapWindow = null
  })
  recap.on('page-title-updated', (event, title) => {
    event.preventDefault()
    if (!title.startsWith('recap:') || title === 'recap:' || recap.isDestroyed()) return
    if (title === 'recap:open') openGameInLibrary(card.game)
    recap.close()
  })
  recap.webContents.once('did-finish-load', async () => {
    try {
      const height = await recap.webContents.executeJavaScript(`document.getElementById('card').getBoundingClientRect().height`)
      if (recap.isDestroyed()) return
      recap.setBounds(recapBounds(area, settings.recapPosition, pill, Math.ceil(Number(height) || 400)))
      recap.showInactive()
      await recap.webContents.executeJavaScript('window.startRecap()')
    } catch (error) {
      console.warn('Could not show the match recap', error)
      if (!recap.isDestroyed()) recap.close()
    }
  })
  recap.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(recapHtml(settings.theme, uiFont(), card, recapLogo()))}`)
}

// The theme's app icon, shrunk to 52px (26px at 2x) so the card carries a few KB, not the 100 KB source.
function recapLogo() {
  try {
    const icon = nativeImage.createFromPath(resource(`assets/icons/${settings.theme}.png`, `assets/icons/${settings.theme}.png`))
    return icon.isEmpty() ? '' : icon.resize({ width: 52, height: 52, quality: 'best' }).toDataURL()
  } catch { return '' }
}

function openGameInLibrary(game: string) {
  showMainWindow()
  mainWindow?.webContents.send('navigate', 'Library')
  mainWindow?.webContents.send('show-game-clips', game)
}

// ── Tray ──────────────────────────────────────────────────────────────────────

function createTray() {
  // Placeholder image only — applyThemeIcons() swaps in the themed one.
  tray = new Tray(nativeImage.createFromPath(resource('assets/icon.png', 'assets/icon.png')))
  updateTrayMenu()
  tray.on('double-click', showMainWindow)
}

function updateTrayMenu() {
  if (!tray) return
  const status = isRecording ? `Flash — Recording (${currentGame ?? 'Desktop'})`
    : currentGame || manualRecordingOverride === false ? 'Flash — Paused' : 'Flash — Waiting for a game'
  tray.setToolTip(status)
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show Flash', click: showMainWindow },
    { label: status, enabled: false },
    { label: isRecording ? 'Stop Replay Buffer' : 'Start Replay Buffer', click: () => {
      const wasRecording = isRecording
      if (isRecording) {
        try {
          captureAddon?.stopReplayBuffer()
          setRecordingState(false)
        } catch (error) {
          console.warn('Could not stop the replay buffer', error)
          setRecordingState(readRecordingState())
        }
      } else {
        try {
          const started = captureAddon?.startReplayBuffer() ?? false
          setRecordingState(started, started ? undefined : 'Could not start the replay buffer. Check the clips folder and drive.')
        } catch (error) {
          console.warn('Could not start the replay buffer', error)
          setRecordingState(readRecordingState(), `Could not start the replay buffer: ${saveError(error)}`)
        }
      }
      if (isRecording !== wasRecording) {
        manualRecordingOverride = isRecording
        reconcileRecordingGate()
        updateTrayMenu()
      }
    }},
    { label: 'Save Replay Clip', enabled: isRecording, click: () => { void saveClipNow() } },
    { type: 'separator' },
    { label: 'Open Clips Folder', click: () => shell.openPath(activeClipsFolder()) },
    { label: 'Settings', click: () => { showMainWindow(); mainWindow?.webContents.send('navigate', 'Settings') } },
    { type: 'separator' },
    { label: 'Quit Flash', click: () => app.quit() },
  ])
  tray.setContextMenu(contextMenu)
}

// ── Main Window ───────────────────────────────────────────────────────────────

function createWindow() {
  rendererReady = false
  mainWindow = new BrowserWindow({
    width: 1280, height: 800,
    minWidth: 900, minHeight: 600,
    // No titleBarOverlay: Chromium draws those controls on top of the app's own
    // top-right buttons. The window controls are rendered in React instead.
    frame: false,
    // Created hidden when Windows launched us, not shown and then hidden: the
    // second way paints a full window for a frame before it disappears, at every
    // single login. Every other background app on a normal machine starts quiet
    // (Steam -silent, Discord --start-inactive, Spotify --minimized).
    show: !startedByWindows,
    backgroundColor: '#0C0607',
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
    icon: resource('assets/icon-512.png', 'assets/icon-512.png'),
  })
  const window = mainWindow
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    // The dev server reloads the page it is already on.
    if (url !== window.webContents.getURL()) event.preventDefault()
  })

  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173')
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  const publishVisibility = () => mainWindow?.webContents.send('playback-visibility', playbackVisible())
  mainWindow.on('show', publishVisibility)
  mainWindow.on('hide', publishVisibility)
  mainWindow.on('minimize', publishVisibility)
  mainWindow.on('restore', publishVisibility)
  let recentRendererExits: number[] = []
  window.webContents.on('render-process-gone', (_event, details) => {
    if (mainWindow !== window) return
    rendererReady = false
    if (details.reason === 'clean-exit' || (app as any).isQuitting || window.isDestroyed()) return
    const now = Date.now()
    recentRendererExits = recentRendererExits.filter(time => now - time < 60_000)
    if (recentRendererExits.length >= 2) {
      console.error('Flash renderer exited repeatedly; automatic reload stopped', details)
      return
    }
    recentRendererExits.push(now)
    window.webContents.reload()
  })
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow !== window) return
    rendererReady = true
    publishVisibility()
    flushFlashLinks()
  })

  mainWindow.on('close', (event) => {
    if (!(app as any).isQuitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })
  window.on('closed', () => { if (mainWindow === window) { mainWindow = null; rendererReady = false } })
}

// ── IPC Handlers ──────────────────────────────────────────────────────────────

function playbackVisible(): boolean {
  return !!mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()
}

function setupIPC() {
  ipcMain.handle('playback-visibility', playbackVisible)
  // ── Capture ──
  ipcMain.handle('capture-start-replay', () => {
    if (!captureAddon) return false
    try {
      const started = captureAddon?.startReplayBuffer() ?? false
      setRecordingState(started)
      if (started) { manualRecordingOverride = true; reconcileRecordingGate(); updateTrayMenu() }
      return started
    } catch (error) {
      console.error('Failed to start replay buffer', error)
      setRecordingState(false)
      return false
    }
  })

  ipcMain.handle('capture-stop-replay', () => {
    try {
      captureAddon?.stopReplayBuffer()
      setRecordingState(false)
      manualRecordingOverride = false
      reconcileRecordingGate()
      updateTrayMenu()
    } catch (error) {
      console.warn('Could not stop the replay buffer', error)
      setRecordingState(readRecordingState())
    }
  })

  ipcMain.handle('capture-save-clip', (_event, seconds?: number) => saveClipNow(seconds))

  ipcMain.handle('list-displays', () => {
    try { return captureAddon?.listDisplays?.() ?? [] } catch { return [] }
  })

  ipcMain.handle('capture-status', () => {
    if (!captureAddon) return { recording: false, bufferSeconds: settings.bufferLength, encoder: 'none', available: false }
    try {
      const status = captureAddon.getStatus()
      return { ...status, captureError: status.captureError ?? captureStatusError, available: true }
    } catch {
      return { recording: isRecording, bufferSeconds: settings.bufferLength, encoder: 'unknown', available: true, captureError: captureStatusError }
    }
  })

  ipcMain.handle('capture-set-buffer-length', (_event, seconds: number) => {
    const changed = sanitiseSettings({ bufferLength: seconds }, settings)
    if (changed.bufferLength === undefined) return
    settings.bufferLength = changed.bufferLength
    settings.shortClipSeconds = Math.min(settings.shortClipSeconds, settings.bufferLength)
    saveSettings()
    applyCaptureSettings()
  })

  ipcMain.handle('voice-status', () => readVoiceStatus())

  // ── Clips ──
  ipcMain.handle('get-clips', () => scanClips())
  ipcMain.handle('get-storage', () => getStorageUsage())
  ipcMain.handle('set-batch-share-clips', (event, paths: string[] | null, token?: string) => {
    if (!paths) {
      if (typeof token === 'string') releaseBatchShare(event.sender.id, token)
      return null
    }
    const unique = [...new Set(paths)].filter(path => typeof path === 'string' &&
      isInsideClips(path) && existsSync(path) && extname(path).toLowerCase() === '.mp4')
    const nextToken = randomUUID()
    for (const path of batchShareClips.replace(event.sender.id, nextToken, unique)) releaseClipInUse(path)
    for (const path of unique) markClipInUse(path)
    if (!batchShareSenders.has(event.sender.id)) {
      batchShareSenders.add(event.sender.id)
      event.sender.on('did-start-navigation', (_event, _url, isSameDocument, isMainFrame) => {
        if (isMainFrame && !isSameDocument) {
          releaseBatchShare(event.sender.id)
          releaseEditorClip(event.sender.id)
        }
      })
      event.sender.once('destroyed', () => {
        releaseBatchShare(event.sender.id)
        releaseEditorClip(event.sender.id)
        batchShareSenders.delete(event.sender.id)
      })
      event.sender.on('render-process-gone', () => {
        releaseBatchShare(event.sender.id)
        releaseEditorClip(event.sender.id)
      })
    }
    return nextToken
  })
  ipcMain.on('set-editor-clip', (event, filePath: string | null) => {
    if (!batchShareSenders.has(event.sender.id) && !editorClipSenders.has(event.sender.id)) {
      editorClipSenders.add(event.sender.id)
      event.sender.on('did-start-navigation', (_event, _url, isSameDocument, isMainFrame) => {
        if (isMainFrame && !isSameDocument) releaseEditorClip(event.sender.id)
      })
      event.sender.once('destroyed', () => { releaseEditorClip(event.sender.id); editorClipSenders.delete(event.sender.id) })
      event.sender.on('render-process-gone', () => releaseEditorClip(event.sender.id))
    }
    if (editorClipSender !== null) releaseEditorClip(editorClipSender)
    editorClipPath = typeof filePath === 'string' && isInsideClips(filePath) && existsSync(filePath) ? filePath : null
    if (editorClipPath) { editorClipSender = event.sender.id; markClipInUse(editorClipPath) }
  })
  ipcMain.handle('save-shared-clip', (_event, mp4Url: unknown) => trackOutputJob(saveSharedClip(mp4Url)))
  ipcMain.handle('delete-clip', (_event, filePath: string) => deleteClip(filePath))
  ipcMain.handle('rename-clip', (_event, filePath: string, name: string) => renameClip(filePath, name))
  // Kept in the clip's own sidecar rather than in settings, so a starred clip
  // that is moved to another machine, or restored from a backup, is still
  // starred - and so a settings file that gets reset cannot silently un-protect
  // everything from the auto-delete timer.
  ipcMain.handle('set-clip-starred', (_event, filePath: string, starred: boolean) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (migrateSidecars(dirname(filePath)).has(filePath)) return { error: 'Could not migrate clip metadata' }
    const sidecar = readSidecar(filePath) ?? {}
    if (sidecar.unreadable) return { error: 'Could not read clip metadata' }
    try {
      writeSidecar(filePath, { ...sidecar, starred: starred === true })
      return { starred: starred === true }
    } catch (error: any) {
      return { error: error?.message || 'Could not update this clip' }
    }
  })
  ipcMain.handle('set-clip-tags', (_event, filePath: unknown, input: unknown) => {
    if (typeof filePath !== 'string' || !isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    const tags = normalizeClipTags(input)
    if (tags === null) return { error: 'Use up to 8 unique tags of 24 characters each' }
    if (migrateSidecars(dirname(filePath)).has(filePath)) return { error: 'Could not migrate clip metadata' }
    const sidecar = readSidecar(filePath) ?? {}
    if (sidecar.unreadable) return { error: 'Could not read clip metadata' }
    try {
      writeSidecar(filePath, { ...sidecar, tags })
      return { tags }
    } catch (error: any) {
      return { error: error?.message || 'Could not update this clip' }
    }
  })
  ipcMain.handle('change-clip-tags-batch', (_event, filePaths: unknown, tag: unknown, action: unknown) => {
    if (!Array.isArray(filePaths)) return { updated: [], failed: 0, error: 'Invalid clip selection' }
    if (changeClipTag([], tag, action) === null) return { updated: [], failed: filePaths.length, error: 'Invalid tag' }
    const updated: { filePath: string; tags: string[] }[] = []
    let failed = 0
    for (const filePath of filePaths) {
      try {
        if (typeof filePath !== 'string' || !isInsideClips(filePath) || !isManagedStorageClip(filePath) ||
            migrateSidecars(dirname(filePath)).has(filePath)) { failed++; continue }
        const sidecar = readSidecar(filePath) ?? {}
        if (sidecar.unreadable) { failed++; continue }
        const tags = changeClipTag(sidecar.tags ?? [], tag, action)
        if (!tags) { failed++; continue }
        writeSidecar(filePath, { ...sidecar, tags })
        updated.push({ filePath, tags })
      } catch {
        failed++
      }
    }
    return { updated, failed }
  })
  ipcMain.handle('set-clip-trim', (_event, filePath: unknown, trim: unknown, durationSec: unknown) => {
    if (typeof filePath !== 'string' || !isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (migrateSidecars(dirname(filePath)).has(filePath)) return { error: 'Could not migrate clip metadata' }
    const sidecar = readSidecar(filePath) ?? {}
    if (sidecar.unreadable) return { error: 'Could not read clip metadata' }
    const range = validTrimRange(trim, typeof durationSec === 'number' ? durationSec : 0)
    if (!range) return { error: 'Invalid trim range' }
    try {
      writeSidecar(filePath, { ...sidecar, trim: range })
      return { trim: range }
    } catch (error: any) {
      return { error: error?.message || 'Could not update this clip' }
    }
  })
  ipcMain.handle('move-clips', (_event, filePaths: string[], game: string) => moveClips(filePaths, game))
  // Library thumbnails. Each tile used to be a live <video> that was unloaded
  // whenever it scrolled away, so scrolling back showed black tiles reloading.
  // A small JPEG is now made once per clip version and kept in userData, keyed
  // by path, size and mtime so a trimmed or replaced file gets a fresh one.
  const thumbnailFile = (filePath: string, markSec?: number | null): string | null => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return null
    if (markSec != null && (!Number.isFinite(markSec) || markSec < 0)) return null
    const info = statSync(filePath)
    const cachePath = process.platform === 'win32' || process.platform === 'darwin' ? filePath.toLowerCase() : filePath
    const key = createHash('sha1').update(`${cachePath}|${info.size}|${info.mtimeMs}${markSec == null ? '' : `|mark:${markSec}`}`).digest('hex')
    return join(app.getPath('userData'), 'thumbnails', `${key}.jpg`)
  }
  ipcMain.handle('thumbnail-read', (_event, filePath: string, markSec?: number | null) => {
    try {
      const file = thumbnailFile(filePath, markSec)
      return file && existsSync(file) ? new Uint8Array(readFileSync(file)) : null
    } catch { return null }
  })
  ipcMain.handle('thumbnail-write', (_event, filePath: string, bytes: Uint8Array, markSec?: number | null) => {
    try {
      const file = thumbnailFile(filePath, markSec)
      // A 480px JPEG is ~20-40 KB; anything far larger is not a thumbnail.
      if (!file || !(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 1024 * 1024) return false
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, bytes)
      return true
    } catch { return false }
  })

  ipcMain.handle('save-clip-frame', async (_event, filePath: string, playheadSeconds: number, bytes: Uint8Array) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (extname(filePath).toLowerCase() !== '.mp4') return { error: 'Frames can only be grabbed from clips' }
    if (!Number.isFinite(playheadSeconds) || playheadSeconds < 0) return { error: 'Invalid playhead position' }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return { error: 'Screenshot was empty' }

    const folder = dirname(filePath)
    try {
      const totalMilliseconds = Math.round(playheadSeconds * 1000)
      const milliseconds = totalMilliseconds % 1000
      const totalSeconds = Math.floor(totalMilliseconds / 1000)
      const seconds = totalSeconds % 60
      const totalMinutes = Math.floor(totalSeconds / 60)
      const minutes = totalMinutes % 60
      const hours = Math.floor(totalMinutes / 60)
      const pad = (value: number, length = 2) => String(value).padStart(length, '0')
      const timestamp = `${pad(hours)}-${pad(minutes)}-${pad(seconds)}.${pad(milliseconds, 3)}`
      const stem = `${basename(filePath, extname(filePath))} - ${timestamp}`
      const reservation = reserveOutput(join(folder, `${stem}.png`))
      const output = reservation.path
      try {
        await publishScreenshot(output, temporary => writeFileSync(temporary, bytes, { flag: 'wx' }))
        try { writeSidecar(output, { duration: 0, game: readSidecar(filePath)?.game ?? basename(folder) }) }
        catch (error) { showSaveError('screenshot', `Screenshot saved, but its metadata could not be saved: ${saveError(error)}`, true) }
      } finally { reservation.release() }
      mainWindow?.webContents.send('clip-saved-refresh')
      return { path: output }
    } catch (error: any) {
      return { error: saveError(error, 'Could not save screenshot') }
    }
  })
  // openPath hands the file to whatever Windows has associated with it, which
  // for an .exe or .bat means running it. The path comes over the bridge, so it
  // has to be a media file inside the library before it goes anywhere near the
  // shell — the same rule every other clip handler already follows.
  ipcMain.handle('open-clip', (_event, filePath: string) => {
    if (!isInsideClips(filePath) || !MEDIA_EXTENSIONS.has(extname(filePath).toLowerCase())) return
    shell.openPath(filePath)
  })
  // Trim is lossless: a remux, not a re-encode, so this returns in well under a
  // second even for a long clip. Writes beside the original with a " - trim"
  // suffix rather than overwriting, since the cut snaps to a keyframe and the
  // user may want to retry with different bounds.
  ipcMain.handle('trim-clip', async (_event, filePath: string, start: number, end: number) => {
    if (!captureAddon?.trimClip) return { error: 'This build cannot trim clips' }
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (!(end > start)) return { error: 'End must be after start' }
    if (extname(filePath).toLowerCase() !== '.mp4') return { error: 'Only clips can be processed' }
    const spaceError = await checkDerivedOutputSpace(filePath)
    if (spaceError) return { error: spaceError }
    let reservation: ReturnType<typeof reserveOutput> | undefined
    const requested = filePath.replace(/\.mp4$/i, ' - trim.mp4')
    markClipInUse(filePath)
    try {
      reservation = reserveOutput(requested)
      const output = reservation.path
      const result = await trackOutputJob(captureAddon.trimClip(filePath, output, start, end))
      try {
        writeDerivedClipSidecar(filePath, result.path, result.duration, result.actualStartSeconds ?? start)
      } catch (error) { showSaveError('clip', `Trim saved, but its metadata could not be saved: ${saveError(error)}`, true) }
      mainWindow?.webContents.send('clip-saved-refresh')
      return { path: result.path, duration: result.duration, actualStartSeconds: result.actualStartSeconds }
    } catch (error: any) {
      return { error: saveError(error, 'Trim failed') }
    } finally { reservation?.release(); releaseClipInUse(filePath) }
  })

  // The editor's Save. Which native path it takes depends entirely on what was
  // changed: an untouched mix and unchanged colour can be remuxed, and anything
  // else has to be re-encoded. The renderer decides and says so in its badge;
  // this routes accordingly rather than deciding a second time.
  ipcMain.handle('save-clip-edit', async (_event, filePath: string, options: {
    startSeconds: number
    endSeconds: number
    gains?: Partial<Record<AudioTrackId, number>>
    saturation?: number
    reEncode: boolean
  }) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (!(options.endSeconds > options.startSeconds)) return { error: 'End must be after start' }

    if (extname(filePath).toLowerCase() !== '.mp4') return { error: 'Only clips can be processed' }
    const spaceError = await checkDerivedOutputSpace(filePath)
    if (spaceError) return { error: spaceError }
    let reservation: ReturnType<typeof reserveOutput> | undefined
    const requested = filePath.replace(/\.mp4$/i, ' - edit.mp4')
    markClipInUse(filePath)
    try {
      reservation = reserveOutput(requested)
      const output = reservation.path
      let result: { path: string; duration: number; actualStartSeconds?: number }
      if (options.reEncode) {
        if (!captureAddon?.exportClip) return { error: 'This build cannot re-encode clips' }
        // A ceiling high enough that the size budget never downscales. This is
        // a full-quality edit, not a share copy.
        result = await trackOutputJob(captureAddon.exportClip(filePath, output, {
          maxBytes: Number.MAX_SAFE_INTEGER,
          startSeconds: options.startSeconds,
          endSeconds: options.endSeconds,
          gains: options.gains,
          saturation: options.saturation,
          // A saved edit is opened again by the trimmer, which only reads H.264.
          codec: 'h264',
        }))
      } else {
        if (!captureAddon?.trimClip) return { error: 'This build cannot trim clips' }
        result = await trackOutputJob(captureAddon.trimClip(filePath, output, options.startSeconds, options.endSeconds))
      }
      try {
        writeDerivedClipSidecar(filePath, result.path, result.duration,
          options.reEncode ? options.startSeconds : result.actualStartSeconds ?? options.startSeconds)
      } catch (error) { showSaveError('clip', `Edit saved, but its metadata could not be saved: ${saveError(error)}`, true) }
      mainWindow?.webContents.send('clip-saved-refresh')
      return { path: result.path, duration: result.duration, actualStartSeconds: result.actualStartSeconds }
    } catch (error: any) {
      return { error: saveError(error, 'Save failed') }
    } finally { reservation?.release(); releaseClipInUse(filePath) }
  })

  // Read-only, but both walk or decode the whole file, so the addon runs them
  // on a worker thread and these just await.
  ipcMain.handle('decode-clip-audio', async (_event, filePath: string) => {
    if (!captureAddon?.decodeClipAudio) return { error: 'This build cannot decode clip audio' }
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    try {
      return await captureAddon.decodeClipAudio(filePath)
    } catch (error: any) {
      return { error: error?.message || 'Could not read the clip audio' }
    }
  })

  ipcMain.handle('get-clip-keyframes', async (_event, filePath: string) => {
    if (!captureAddon?.getClipKeyframes) return { error: 'This build cannot read keyframes' }
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    try {
      return await captureAddon.getClipKeyframes(filePath)
    } catch (error: any) {
      return { error: error?.message || 'Could not read the clip keyframes' }
    }
  })

  // A share copy, not a replacement. Capture bitrate stays archival-high on
  // purpose; this produces a small sibling that actually fits an upload limit.
  ipcMain.handle('export-clip', async (_event, filePath: string, maxBytes: number, requested?: ExportCodecChoice) => {
    if (!captureAddon?.exportClip) return { error: 'This build cannot export clips' }
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { error: 'Clip not found' }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { error: 'Export size is not valid' }
    const codec: ExportCodecChoice = requested === 'h264' ? 'h264' : 'auto'
    if (extname(filePath).toLowerCase() !== '.mp4') return { error: 'Only clips can be processed' }
    const spaceError = await checkDerivedOutputSpace(filePath, maxBytes)
    if (spaceError) return { error: spaceError }
    let reservation: ReturnType<typeof reserveOutput> | undefined
    const requestedPath = filePath.replace(/\.mp4$/i, exportSuffix(maxBytes, codec))
    markClipInUse(filePath)
    try {
      reservation = reserveOutput(requestedPath)
      const output = reservation.path
      // 60 fps is the most a chat-window player shows; anything above it is
      // bitrate spent on frames nobody sees.
      const result = await trackOutputJob(captureAddon.exportClip(filePath, output, { maxBytes, codec, maxFps: 60 }))
      try {
        writeDerivedClipSidecar(filePath, result.path, result.duration, 0)
      } catch (error) { showSaveError('clip', `Export saved, but its metadata could not be saved: ${saveError(error)}`, true) }
      mainWindow?.webContents.send('clip-saved-refresh')
      return result
    } catch (error) {
      return { error: saveError(error, 'Export failed') || 'Export failed' }
    } finally { reservation?.release(); releaseClipInUse(filePath) }
  })

  ipcMain.handle('upload-ready', async (_event, filePath: string) => {
    const linux = process.platform === 'linux'
    if (!linux && (process.platform !== 'win32' || !captureAddon?.exportClip))
      return { error: 'This build cannot export clips' }
    if (!isInsideClips(filePath) || !existsSync(filePath) || extname(filePath).toLowerCase() !== '.mp4')
      return { error: 'Clip not found' }
    const spaceError = await checkDerivedOutputSpace(filePath)
    if (spaceError) return { error: spaceError }
    let reservation: ReturnType<typeof reserveOutput> | undefined
    markClipInUse(filePath)
    try {
      reservation = reserveOutput(uploadReadyPath(filePath))
      _event.sender.send('upload-ready-progress', filePath, 0)
      const onProgress = (fraction: number) => {
        if (!_event.sender.isDestroyed())
          _event.sender.send('upload-ready-progress', filePath, Math.round(fraction * 95))
      }
      const result = await trackOutputJob(linux
        ? exportLinuxUpload(filePath, reservation.path, onProgress)
        : captureAddon!.exportClip!(filePath, reservation.path,
          { maxBytes: Number.MAX_SAFE_INTEGER, codec: 'auto', uploadReady: true, onProgress }))
      try { writeDerivedClipSidecar(filePath, result.path, result.duration, 0) }
      catch (error) { showSaveError('clip', `Export saved, but its metadata could not be saved: ${saveError(error)}`, true) }
      mainWindow?.webContents.send('clip-saved-refresh')
      return result
    } catch (error) {
      return { error: saveError(error, 'Upload Ready export failed') }
    } finally { reservation?.release(); releaseClipInUse(filePath) }
  })

  ipcMain.handle('open-clips-folder', async () => {
    const error = await shell.openPath(activeClipsFolder())
    if (error) reportClipError(`Could not open the clips folder: ${error}`)
  })
  ipcMain.handle('show-clip-in-folder', (_event, filePath: string) => {
    if (!isInsideClips(filePath)) return
    shell.showItemInFolder(filePath)
  })

  // Native OS drag, so a clip can be dropped straight into Discord. Must be
  // startDrag on the sender's webContents — an ipcMain.handle reply cannot start
  // a drag, so this is `on`, not `handle`.
  ipcMain.on('start-clip-drag', (event, requestedPaths: string[] | string) => {
    const filePaths = Array.isArray(requestedPaths) ? requestedPaths : [requestedPaths]
    const files = filePaths.filter(filePath => isInsideClips(filePath) && existsSync(filePath))
    if (!files.length) return
    const thumb = nativeImage.createFromPath(
      resource(`assets/icons/${settings.theme}.png`, `assets/icons/${settings.theme}.png`))
    // Electron's type still requires the legacy singular field even though
    // `files` overrides it at runtime.
    event.sender.startDrag({ file: files[0], files, icon: thumb.resize({ width: 64, height: 64 }) })
  })

  // Copy as a file (not a path) so Ctrl+V in Explorer or Discord pastes the clip.
  // CF_HDROP is not exposed by Electron, but Windows also accepts the shell's
  // "FileNameW" format, which is a single null-terminated UTF-16 path.
  // Electron 44 dropped writeBuffer; raw formats now go through its
  // osclipboard escape hatch. Linux file managers and Discord take a URI list.
  ipcMain.handle('copy-clip-file', async (_event, filePath: string) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return false
    try {
      const item: Record<string, Blob | string> = process.platform === 'win32'
        ? { 'electron application/osclipboard;format="FileNameW"': new Blob([Buffer.from(`${filePath}\0`, 'ucs2')]) }
        : { 'text/uri-list': `${pathToFileURL(filePath).href}\r\n` }
      await clipboard.write([new ClipboardItem(item)])
      return true
    } catch (error) {
      console.warn('Could not copy clip to clipboard', error)
      return false
    }
  })

  // ── Settings ──
  ipcMain.handle('get-settings', () => ({ ...settings }))
  ipcMain.handle('set-settings', (_event, partial: Partial<Settings>) => {
    // clipsFolder is the boundary every other handler checks against, so it is
    // not something the renderer gets to move: pointing it at C:\ would make the
    // whole drive deletable through delete-clip. It changes only through
    // pick-clips-folder, where the user picks the folder in an OS dialog.
    // sanitiseSettings runs here too — a bad value from the renderer crashes
    // exactly like a bad value from the file.
    // Everything below keys off `changed`, not the raw request: a value the
    // sanitiser dropped must not trigger the side effect that applies it.
    const { clipsFolder: _ignored, ...changed } = sanitiseSettings(partial, settings)
    const previousSettings = { ...settings }
    const previousDisplay = settings.displayId
    if (changed.displayId === undefined) delete changed.displayName
    if (changed.displayId !== undefined) {
      changed.displayId = availableDisplay(changed.displayId)
      try { changed.displayName = captureAddon?.listDisplays?.()?.find(display => display.id === changed.displayId)?.name ?? '' }
      catch { changed.displayName = '' }
    }
    Object.assign(settings, changed)
    // A short clip longer than the buffer it is cut from cannot exist: the save
    // returns the whole buffer and the UI goes on claiming the longer number.
    // Enforced here rather than only in the slider, because the buffer can be
    // shortened after the short-clip length was set.
    settings.shortClipSeconds = Math.min(settings.shortClipSeconds, settings.bufferLength)
    if (!saveSettings()) {
      settings = previousSettings
      throw new Error('Could not save settings')
    }
    if (changed.bufferLength !== undefined || changed.quality !== undefined || changed.perGame !== undefined) {
      applyCaptureSettings()
    }
    if (changed.audioCapture !== undefined || changed.audioTracks !== undefined) applyAudioCapture()
    if (changed.audioLanes !== undefined) applyAudioLanes()
    if (changed.micDeviceId !== undefined) applyMicDevice()
    if (changed.autoDeleteDays !== undefined) pruneOldClips()
    if (changed.maxStorageGB !== undefined) pruneStorage()
    if (changed.theme !== undefined) { applyThemeIcons(); destroyOverlay(); updateOverlay() }
    if (changed.overlay !== undefined || changed.overlayPosition !== undefined) updateOverlay()
    if (changed.recap !== undefined) {
      if (!settings.recap) closeRecap()
      try { matchWatchers?.gameChanged(watchedGame) } catch (error) { console.warn('Could not update the match watchers', error) }
    }
    if (changed.hotkey !== undefined || changed.hotkeyShort !== undefined || changed.screenshotHotkey !== undefined || changed.markHotkey !== undefined) registerHotkeys()
    if (changed.voicePhrase !== undefined) applyVoicePhrases()
    if (changed.voiceRawFloor !== undefined || changed.voiceCooldownMs !== undefined) applyVoiceThreshold()
    if (changed.voiceEnabled !== undefined) applyVoiceEnabled()
    if (changed.gameReports !== undefined && !settings.gameReports) stopUnknownGameQuestions()
    if (changed.alwaysRecord !== undefined) {
      manualRecordingOverride = null
      reconcileRecordingGate(!settings.alwaysRecord)
      updateTrayMenu()
    }
    if (changed.displayId !== undefined) {
      try { captureAddon?.setDisplay?.(changed.displayId); sessionDisplayId = null; captureDisplayName = settings.displayName }
      catch (error) {
        // The native switch can succeed and then throw when restarting capture.
        // Keep the selected display in sync with the engine in that case.
        let actualDisplay: number | undefined
        try { actualDisplay = captureAddon?.getStatus().displayId } catch { /* keep the previous selection */ }
        if (actualDisplay !== changed.displayId) {
          settings.displayId = previousDisplay
          settings.displayName = previousSettings.displayName
          saveSettings()
        } else {
          sessionDisplayId = null
          captureDisplayName = settings.displayName
        }
        console.warn('Could not switch display', error)
      }
      checkCaptureHealth()
      updateOverlay()
    }
    return { ...settings }
  })
  ipcMain.handle('hotkey-status', () => ({ hotkey: settings.hotkey, ...hotkeyStatus }))
  ipcMain.handle('autostart-status', () => ({ ...autostartState(), supported: process.platform === 'linux' || (process.platform === 'win32' && app.isPackaged) }))
  ipcMain.handle('set-autostart', (_event, enabled: boolean) => ({
    ...setAutostart(enabled === true), supported: process.platform === 'linux' || (process.platform === 'win32' && app.isPackaged),
  }))
  ipcMain.handle('get-learned-games', () => ({ ...learnedGames() }))
  // What the Settings picker shows: apps that have an audio session right now,
  // and which lane each is recorded to.
  ipcMain.handle('list-audio-apps', () => {
    let supported = false
    try {
      // 'unavailable' means no audio source is running yet, so fall back to the platform capability.
      const mode = captureAddon?.getStatus?.().audioMode
      supported = mode && mode !== 'unavailable' ? mode === 'separate' : captureAddon?.capabilities?.perAppAudio === true
    }
    catch (error) { console.warn('Could not read audio mode', error) }
    if (!supported) return { supported: false, apps: [] }
    try {
      const apps = captureAddon?.listAudioApps?.() ?? []
      return { supported: true, apps: apps.map(({ exe, name, lane, capturing }) => ({ exe, name, lane, capturing })) }
    } catch (error) {
      console.warn('Could not list audio apps', error)
      return { supported: true, apps: [] }
    }
  })
  ipcMain.handle('list-mic-devices', () => {
    try { return { devices: captureAddon?.listCaptureDevices?.() ?? [] } }
    catch (error) { console.warn('Could not list microphones', error); return { devices: [] } }
  })
  ipcMain.handle('forget-game', (_event, exe: string) => {
    const learned = { ...learnedGames() }
    delete learned[exe.toLowerCase()]
    settings.learnedGames = learned
    saveSettings()
    return { ...learned }
  })
  ipcMain.handle('pick-clips-folder', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      defaultPath: activeClipsFolder(),
      properties: ['openDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    const previousFolder = settings.clipsFolder
    settings.clipsFolder = result.filePaths[0]
    if (!saveSettings()) {
      settings.clipsFolder = previousFolder
      throw new Error('Could not save clips folder')
    }
    ensureClipsFolder()
    // Without this the engine keeps writing MP4s to the old folder while the
    // library reads the new one: clips save fine and never appear.
    try { captureAddon?.setClipsDir?.(activeClipsFolder()) }
    catch (error) {
      settings.clipsFolder = previousFolder
      saveSettings()
      ensureClipsFolder()
      try { captureAddon?.setClipsDir?.(activeClipsFolder()) }
      catch (restoreError) { console.warn('Could not restore engine clips folder', restoreError) }
      throw error
    }
    return activeClipsFolder()
  })
  ipcMain.handle('send-feedback', (_event, message: unknown, replyContact: unknown, attachLogs: unknown) =>
    postFeedback(message, replyContact, attachLogs === true))

  // Uploads the clip to the home server and puts the resulting link on the
  // clipboard. The server reports when each link expires.
  let sharing = false
  ipcMain.handle('get-update-state', () => getUpdateState())
  ipcMain.handle('install-update', () => {
    if (getUpdateState().status !== 'ready') return
    ;(app as any).isQuitting = true
    try { installUpdateNow() }
    catch (error) { (app as any).isQuitting = false; throw error }
  })
  ipcMain.handle('share-clip-link',async (_event, filePath: string) => {
    if (!isInsideClips(filePath) || !existsSync(filePath)) return { ok: false, error: 'Clip not found' }
    if (extname(filePath).toLowerCase() !== '.mp4') return { ok: false, error: 'Only clips can be shared' }
    if (sharing) return { ok: false, error: 'A link is already being made' }
    sharing = true
    markClipInUse(filePath)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5 * 60_000)
    let temporaryPath: string | null = null
    try {
      const sourceStat = statSync(filePath)
      const originalBytes = sourceStat.size
      // Bump this when export options or mixing inputs change. The version also
      // prevents reusing bytes prepared by a different app build.
      const preparationKey = JSON.stringify({ version: 1, appVersion: app.getVersion(),
        codec: 'h264', maxFps: 60, gains: null })
      const cachedShare = readSidecar(filePath)?.cachedShare
      const existing = reusableShareUrl(cachedShare, {
        path: filePath, size: sourceStat.size, mtimeMs: sourceStat.mtimeMs, preparationKey,
      }, Date.now())
      if (existing) {
        try {
          const head = await net.fetch(cachedShareMp4Url(existing), {
            method: 'HEAD', signal: AbortSignal.timeout(10_000),
          })
          if (head.ok) {
            clipboard.writeText(existing)
            return { ok: true, url: existing,
              days: Math.ceil((Date.parse(cachedShare!.expiresAt) - Date.now()) / 86_400_000) }
          }
        } catch { /* A missing or unreachable link is uploaded again. */ }
      }
      let uploadPath = filePath
      const addon = captureAddon
      let audioTrackCount: number
      try { audioTrackCount = await countMp4AudioTracks(filePath) }
      catch { return { ok: false, error: 'Could not read the clip audio tracks for sharing.' } }
      let durationSeconds = 0
      if (addon?.getClipKeyframes) {
        try {
          durationSeconds = (await addon.getClipKeyframes(filePath)).durationSeconds
        } catch { /* A single-track clip can still be shared unchanged. */ }
      }
      const maxBytes = shareExportMaxBytes({ durationSeconds, fileBytes: originalBytes, audioTrackCount })
      const preparation = decideSharePreparation(audioTrackCount, maxBytes, !!addon?.exportClip)
      if (preparation === 'error') {
        return { ok: false, error: 'Could not mix the clip audio for sharing.' }
      }
      if (preparation === 'export' && addon?.exportClip && maxBytes !== null) {
        try {
          temporaryPath = join(tmpdir(), `flash-share-${process.pid}-${randomUUID()}.mp4`)
          await trackOutputJob(addon.exportClip(filePath, temporaryPath, { maxBytes, codec: 'h264',
            ...(audioTrackCount > 1 && maxBytes === SHARE_MAX_BYTES ? {} : { maxFps: 60 }) }))
          uploadPath = temporaryPath
        } catch {
          if (audioTrackCount > 1) return { ok: false, error: 'Could not mix the clip audio for sharing.' }
          // Preserve the original for a one-track clip when optional compression fails.
        }
      }
      const sizeError = checkShareSize(statSync(uploadPath).size)
      if (sizeError) return { ok: false, error: sizeError }
      const response = await net.fetch(SHARE_UPLOAD_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'video/mp4' },
        body: await readFile(uploadPath),
        signal: controller.signal,
      })
      if (response.status === 429) return { ok: false, error: 'Too many links this hour. Try again later.' }
      if (response.status === 507) return { ok: false, error: 'The share server is full right now.' }
      if (response.status === 413) return { ok: false, error: 'The server refused this clip as too big.' }
      if (response.status !== 201) return { ok: false, error: 'Could not reach the share server.' }
      const answer = (await response.json()) as { path?: unknown; expiresAt?: unknown }
      const url = shareUrlFromPath(answer?.path)
      if (!url) return { ok: false, error: 'The share server sent an unexpected answer.' }
      // Without a usable expiry the upload still counts; the link is just not cached.
      const expiresAt = typeof answer.expiresAt === 'string' && Date.parse(answer.expiresAt) > Date.now()
        ? answer.expiresAt : null
      // The source may have been edited while its copy was being uploaded.
      let currentStat: ReturnType<typeof statSync> | null = null
      if (expiresAt) {
        try { currentStat = statSync(filePath) } catch { /* The upload already succeeded. */ }
      }
      if (expiresAt && currentStat?.size === sourceStat.size && currentStat.mtimeMs === sourceStat.mtimeMs) {
        const sidecar = readSidecar(filePath)
        if (!sidecar?.unreadable) {
          try {
            writeSidecar(filePath, { ...sidecar, cachedShare: {
              url, expiresAt, sourcePath: filePath,
              sourceSize: sourceStat.size, sourceMtimeMs: sourceStat.mtimeMs, preparationKey,
            } })
          } catch { /* A sidecar write failure must not hide a successful upload. */ }
        }
      }
      clipboard.writeText(url)
      return { ok: true, url, days: expiresAt
        ? Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000) : SHARE_DAYS }
    } catch {
      return { ok: false, error: 'Could not reach the share server.' }
    } finally {
      clearTimeout(timer)
      if (temporaryPath !== null) {
        try { unlinkSync(temporaryPath) } catch { /* The export may have failed before creating it. */ }
      }
      sharing = false
      releaseClipInUse(filePath)
    }
  })

  // ── Recording toggle ──
  ipcMain.on('toggle-recording', () => {
    const wasRecording = isRecording
    if (isRecording) {
      try {
        captureAddon?.stopReplayBuffer()
        setRecordingState(false)
      } catch (error) {
        console.warn('Could not stop the replay buffer', error)
        setRecordingState(readRecordingState())
      }
    } else {
      try {
        const started = captureAddon?.startReplayBuffer() ?? false
        setRecordingState(started, started ? undefined : 'Could not start the replay buffer. Check the clips folder and drive.')
      } catch (error) {
        console.warn('Could not start the replay buffer', error)
        setRecordingState(readRecordingState(), `Could not start the replay buffer: ${saveError(error)}`)
      }
    }
    if (isRecording !== wasRecording) {
      manualRecordingOverride = isRecording
      reconcileRecordingGate()
      updateTrayMenu()
    }
  })

  ipcMain.handle('get-recording-state', () => isRecording)
  ipcMain.handle('get-current-game', () => currentGame)
  ipcMain.handle('has-capture-addon', () => !!captureAddon)

  // Window controls
  ipcMain.on('window-minimize', () => mainWindow?.minimize())
  ipcMain.on('window-maximize', () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize()
    else mainWindow?.maximize()
  })
  ipcMain.on('window-close', () => mainWindow?.close())
}

// ── Capture Watchdog ──────────────────────────────────────────────────────────

// The capture thread can die under us — a UAC prompt, Win+L, the secure desktop,
// a driver reset, a monitor sleeping. Nothing upstream noticed: isRecording stayed
// true, the tray still said Stop, the overlay still blinked REC, and the hotkey
// happily returned a clip from whenever capture actually died. Finding that out
// while watching the clip is the failure that sends someone back to Medal.
let watchdogTimer: ReturnType<typeof setInterval> | null = null
let restartAttempts = 0
let lastRestart = 0
// True only while the watchdog itself has stopped recording after failed
// restarts. A stop the user asked for never sets it, so the watchdog keeps
// trying to bring capture back without ever overriding a deliberate stop.
let autoStopped = false
let lastAutoRetry = 0
let lastCaptureNotice = -Infinity

function notifyCaptureInterruption(message: string) {
  const now = Date.now()
  const notice = captureInterruptionNotice(isRecording, message, lastCaptureNotice, now)
  if (!notice || mainWindow?.isFocused()) return
  lastCaptureNotice = now
  try { new Notification({ title: 'Flash capture interrupted', body: notice }).show() }
  catch (error) { console.warn('Could not show capture interruption notification', error) }
}

function startCaptureWatchdog() {
  watchdogTimer = setInterval(checkCaptureHealth, 5000)
}

function checkCaptureHealth() {
  if (!captureAddon) return
  if (!isRecording && !autoStopped) return
  // Windows only: after giving up, keep retrying slowly. A display that went
  // away for a moment (mode change, monitor sleep, driver reset) comes back, and
  // waiting for a click on the REC badge left F8 refusing to save until then.
  if (!isRecording && autoStopped) {
    if (process.platform === 'linux' || Date.now() - lastAutoRetry < 10_000) return
    lastAutoRetry = Date.now()
    try {
      recoverDisplay()
      captureAddon?.stopReplayBuffer()
      if (captureAddon?.startReplayBuffer() ?? false) {
        console.log('Capture watchdog: recovered after stop')
        restartAttempts = 0
        setRecordingState(true)
      }
    } catch (error) {
      console.warn('Capture watchdog: slow retry failed', error)
    }
    return
  }
  let status: ReturnType<CaptureAddon['getStatus']>
  try { status = captureAddon.getStatus() }
  catch (error) {
    const message = process.platform === 'linux'
      ? 'Capture stopped: could not read the capture engine status. Press the REC badge to retry.'
      : 'Capture stopped: could not read the capture engine status. Retrying automatically.'
    notifyCaptureInterruption(message)
    // Linux waits for the REC badge, so release the engine now. Windows stops it
    // itself before each slow retry.
    if (process.platform === 'linux') {
      try { captureAddon.stopReplayBuffer() }
      catch (stopError) { console.warn('Capture watchdog: could not stop replay buffer', stopError) }
    }
    setRecordingState(false, message, process.platform !== 'linux')
    console.warn('Capture watchdog: could not read status', error)
    return
  }
  if (status.capturePending) return

  // captureHealthy is the engine's own view; recording is the thread state.
  // Either going false while we believe we are recording means capture died.
  const dead = status.recording === false || status.captureHealthy === false
  if (!dead) { restartAttempts = 0; return }

  const reason = status.captureError || 'capture stopped unexpectedly'
  console.warn('Capture watchdog:', reason)
  notifyCaptureInterruption(process.platform === 'linux'
    ? `Capture stopped: ${reason}. Press the REC badge to retry.`
    : `Capture was interrupted: ${reason}. Flash is restarting the replay buffer.`)
  // A portal denial is a user decision. Retrying automatically would reopen
  // the permission dialog repeatedly; the REC action is the explicit retry.
  if (process.platform === 'linux') {
    try { captureAddon?.stopReplayBuffer() }
    catch (error) { console.warn('Capture watchdog: could not stop replay buffer', error) }
    setRecordingState(false, `Capture stopped: ${reason}. Press the REC badge to retry.`)
    return
  }

  // Cap restarts so a genuinely broken machine does not become a restart loop.
  const now = Date.now()
  if (now - lastRestart > 60_000) restartAttempts = 0
  if (restartAttempts >= 3) {
    setRecordingState(false, `Capture stopped: ${reason}. Retrying automatically.`, true)
    return
  }
  restartAttempts++
  lastRestart = now

  try {
    recoverDisplay()
    captureAddon?.stopReplayBuffer()
    const restarted = captureAddon?.startReplayBuffer() ?? false
    if (restarted) {
      console.log('Capture watchdog: replay buffer restarted')
      setRecordingState(true)
      return
    }
  } catch (error) {
    console.warn('Capture watchdog: restart failed', error)
  }
  setRecordingState(false, `Capture stopped: ${reason}. Retrying automatically.`, true)
}

// One place that fixes the flag, the tray, the overlay and the renderer together,
// so they cannot disagree about whether Flash is recording.
function setRecordingState(recording: boolean, error?: string, byWatchdog = false) {
  if (!recording && error) notifyCaptureInterruption(error)
  isRecording = recording
  if (!recording) { markTimesMs = []; lastMarkPressMs = -Infinity }
  autoStopped = byWatchdog && !recording
  updateTrayMenu()
  updateOverlay()
  mainWindow?.webContents.send('recording-state', recording)
  if (error) mainWindow?.webContents.send('clip-save-state', { saving: false, error })
}

function readRecordingState(): boolean {
  try { return captureAddon?.getStatus().recording ?? false } catch { return false }
}

// ── Hotkeys ───────────────────────────────────────────────────────────────────

// True if the accelerator was claimed. Another app (or a game) holding the same
// key makes this false, which the UI surfaces rather than failing silently. All
// three are tracked: a screenshot key silently lost to another app used to be
// invisible, because Settings drew the other two rows as registered no matter
// what happened.
const hotkeyStatus = { clip: false, short: false, screenshot: false, mark: false }
const acceptScreenshotHotkey = repeatGate(1000)
let markTimesMs: number[] = []
let lastMarkPressMs = -Infinity
let hotkeyRegistered = false

// register() throws on a malformed accelerator and returns false on a taken one.
// Both mean "this key does not work", and both have to reach the UI.
function claim(accelerator: string, handler: () => void): boolean {
  if (!accelerator) return false
  try { return globalShortcut.register(accelerator, handler) }
  catch { return false }
}

function registerHotkeys(): boolean {
  globalShortcut.unregisterAll()

  hotkeyStatus.clip = claim(settings.hotkey, () => {
    mainWindow?.webContents.send('hotkey-clip')
    void saveClipNow()
  })

  // A second key for a short clip. An eight-second play should not ship as
  // thirty seconds of nothing.
  // A key that duplicates another Flash action counts as unregistered rather
  // than silently doing nothing: the first claim wins and the duplicate row
  // should say so.
  hotkeyStatus.short = settings.hotkeyShort !== settings.hotkey &&
    claim(settings.hotkeyShort, () => {
      mainWindow?.webContents.send('hotkey-clip')
      void saveClipNow(settings.shortClipSeconds)
    })

  hotkeyStatus.screenshot =
    settings.screenshotHotkey !== settings.hotkey &&
    settings.screenshotHotkey !== settings.hotkeyShort &&
    claim(settings.screenshotHotkey, () => { if (acceptScreenshotHotkey(Date.now())) void saveScreenshotNow() })

  hotkeyStatus.mark = Boolean(settings.markHotkey) &&
    ![settings.hotkey, settings.hotkeyShort, settings.screenshotHotkey].includes(settings.markHotkey) &&
    claim(settings.markHotkey, () => {
      if (!isRecording || !readRecordingState()) return
      const now = Date.now()
      const bufferLength = resolveGameSettings(settings.perGame ?? {}, currentGame, settings).bufferLength
      const result = recordClipMark(markTimesMs, now, bufferLength, lastMarkPressMs)
      markTimesMs = result.marks
      lastMarkPressMs = result.lastPressMs
      if (result.recorded) {
        playMarkSound()
        if (typeof noteRecapMark === 'function') noteRecapMark()
      }
    })

  hotkeyRegistered = hotkeyStatus.clip
  if (settings.hotkey && !hotkeyStatus.clip) console.warn(`Could not register clip hotkey ${settings.hotkey} — already taken`)
  if (settings.hotkeyShort && !hotkeyStatus.short) console.warn(`Could not register short-clip hotkey ${settings.hotkeyShort} — already taken`)
  if (settings.screenshotHotkey && !hotkeyStatus.screenshot) console.warn(`Could not register screenshot hotkey ${settings.screenshotHotkey} — already taken`)
  if (settings.markHotkey && !hotkeyStatus.mark) console.warn(`Could not register mark hotkey ${settings.markHotkey} — already taken`)
  updateTrayMenu()
  return hotkeyRegistered
}

// ── App Lifecycle ─────────────────────────────────────────────────────────────

// The window hides to tray on close, so clicking the shortcut again is the most
// natural thing a user does — and without this it starts a SECOND instance with
// its own capture thread, encoder and settings writer, whose hotkey registration
// then fails, leaving the window you are looking at unable to clip.
let commandsReady = false
const pendingCommands: CaptureCommand[] = []
function dispatchCaptureCommand(command: CaptureCommand) {
  if (!commandsReady) { pendingCommands.push(command); return }
  if (command === 'screenshot') void saveScreenshotNow()
  else void saveClipNow(command === 'short' ? settings.shortClipSeconds : undefined)
}

function flashLinkFromArgv(argv: readonly string[]): FlashLink | null {
  for (const argument of argv) {
    const link = parseFlashLink(argument)
    if (link) return link
  }
  return null
}

function showMainWindow() {
  if (!app.isReady()) return
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  mainWindow?.show()
  if (mainWindow?.isMinimized()) mainWindow.restore()
  mainWindow?.focus()
}

function dispatchFlashLink(link: FlashLink) {
  showMainWindow()
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) {
    pendingFlashLinks.push(link)
    return
  }
  mainWindow.webContents.send('open-shared-clip', link)
}

function flushFlashLinks() {
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) return
  for (const link of pendingFlashLinks.splice(0)) mainWindow.webContents.send('open-shared-clip', link)
}

const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const command = captureCommand(argv)
    if (command) { dispatchCaptureCommand(command); return }
    const flashLink = flashLinkFromArgv(argv)
    if (flashLink) { dispatchFlashLink(flashLink); return }
    if (!app.isReady()) return
    if (!mainWindow || mainWindow.isDestroyed()) createWindow()
    // Windows launching a second copy at login, while Flash is already open, is
    // not a request to come to the front. Clicking the shortcut is.
    if (argv.includes(AUTOSTART_FLAG)) return
    mainWindow?.show()
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.focus()
  })
  app.on('open-url', (event, rawUrl) => {
    event.preventDefault()
    const flashLink = parseFlashLink(rawUrl)
    if (flashLink) dispatchFlashLink(flashLink)
  })
}

// Clips are served over their own scheme rather than file://.
//
// In development the renderer is a page on http://localhost:5173, and Chromium
// refuses to load file:// media into an http origin - "Media load rejected by
// URL safety check" - so every video was black, the play button did nothing,
// and filmstrip thumbnails never rendered. Only the packaged build, whose
// renderer is itself file://, ever worked.
//
// A privileged scheme fixes both builds with one code path and, unlike turning
// webSecurity off, keeps the renderer unable to read arbitrary files: this
// handler serves nothing outside the clips folder. `stream` is required or
// seeking in a video breaks, since range requests would not be honoured.
function registerClipProtocol() {
  protocol.handle('flash-clip', async request => {
    let target: string
    try {
      // The URL carries a "local" host purely so Chromium does not treat the
      // drive letter as one. Everything after it is the path.
      target = clipPathFromUrl(request.url, process.platform)
    } catch {
      return new Response('bad request', { status: 400 })
    }
    // Two roots are allowed: the clips folder, and the app's own bundled
    // assets. The notification sound lives in the second, and it is served over
    // this scheme for the same reason clips are - a renderer on
    // http://localhost:5173 cannot load file:// media at all.
    const normalised = target
    const assetRoot = resource('assets', 'assets')
    const allowed = isInsideClips(normalised) || isInsideRoot(assetRoot, normalised)
    if (!allowed) {
      return new Response('forbidden', { status: 403 })
    }
    if (!existsSync(normalised)) return new Response('not found', { status: 404 })

    // Range support is what makes a clip seekable. Handing back the whole file
    // in one response plays fine from the start and reports an empty
    // `seekable` range, so the scrubber cannot jump anywhere - measured as
    // "asked for 15.00s, landed at 0.00, seekable 0.0-0.0".
    const size = statSync(normalised).size
    // The scheme serves clips and the notification sound; a wav announced as
    // video/mp4 will not play.
    const contentType = normalised.toLowerCase().endsWith(".wav") ? "audio/wav"
      : normalised.toLowerCase().endsWith(".png") ? "image/png"
      : "video/mp4"
    const asWeb = (start: number, end: number) =>
      Readable.toWeb(createReadStream(normalised, { start, end })) as unknown as ReadableStream<Uint8Array>

    const range = byteRange(request.headers.get('Range'), size)
    if (range.status === 416) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' } })
    }
    const { start, end, status } = range
    return new Response(size === 0 ? null : asWeb(start, end), {
      status,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(size === 0 ? 0 : end - start + 1),
        'Accept-Ranges': 'bytes',
        // Without this every clip is cross-origin to the renderer, so a canvas
        // that draws a frame is tainted and toBlob throws: library stills and
        // Grab frame both failed. Only Flash's own pages can reach this scheme.
        'Access-Control-Allow-Origin': '*',
        ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      },
    })
  })
}

async function postFeedback(message: unknown, replyContact: unknown, attachLogs: boolean) {
  const payload = buildFeedbackPayload(message, replyContact, {
    version: app.getVersion(),
    os: `${process.platform} ${release()}`,
  })
  if (payload === null) return { ok: false, error: 'failed' as const }
  const post = async (body: object) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      return (await net.fetch(FEEDBACK_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })).status
    } catch {
      return 0
    } finally {
      clearTimeout(timer)
    }
  }
  let status = await post(attachLogs ? { ...payload, logs: readLogs() } : payload)
  // A server that does not take logs yet rejects the size; the message still counts.
  if (status === 413 && attachLogs) status = await post(payload)
  if (status === 204) return { ok: true }
  if (status === 429) return { ok: false, error: 'rate-limited' as const }
  return { ok: false, error: 'failed' as const }
}

// Asked once, the first time someone opens Flash themselves (not at login).
async function askAboutLogs() {
  if (settings.logsPromptAnswered || startedByWindows || !mainWindow) return
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['Send logs', 'No thanks'],
    defaultId: 1,
    cancelId: 1,
    message: 'Send logs when Flash crashes?',
    detail: 'If Flash freezes or crashes, it sends its own log on the next start: errors, game names, Flash version and OS. Your user folder and account name are removed. No clips or audio. You can change this in Settings.',
  })
  settings.sendLogs = response === 0
  settings.logsPromptAnswered = true
  saveSettings()
  mainWindow?.webContents.reload()
}

app.on('ready', () => {
  if (!primaryInstance) return
  registerClipProtocol()
  loadSettings()
  const uncleanExit = startLog(app.getPath('userData'), `Flash ${app.getVersion()} started on ${process.platform} ${release()}`)
  if (uncleanExit && settings.sendLogs) {
    void postFeedback('Automatic report: Flash did not quit cleanly last time.', undefined, true)
  }
  const clipsFolderError = ensureClipsFolder()

  applyInstallerAutostartRequest()

  pruneOldClips()
  prunePartialClips()
  pruneStorage()
  pruneTimer = setInterval(() => { pruneOldClips(); pruneStorage() }, 6 * 3600 * 1000)

  captureAddon = loadCaptureAddon()
  if (captureAddon) {
    try {
      captureAddon.setPortalRestoreToken?.(settings.portalRestoreToken, token => {
        settings.portalRestoreToken = token
        saveSettings()
      })
    } catch (error) {
      console.warn('Could not restore the portal token:', error)
      captureStatusError = error instanceof Error ? error.message : String(error)
    }
    sessionDisplayId = availableDisplay(settings.displayId, settings.displayName)
    try { captureDisplayName = captureAddon.listDisplays?.().find(display => display.id === sessionDisplayId)?.name ?? '' }
    catch { captureDisplayName = '' }
    if (settings.displayName && captureDisplayName === settings.displayName && sessionDisplayId !== settings.displayId) {
      settings.displayId = sessionDisplayId
      saveSettings()
    }
    if (!settings.displayName && captureDisplayName) {
      settings.displayName = captureDisplayName
      saveSettings()
    }
    try {
      // With Always record off, Windows and Linux build the pipeline only when a game starts.
      const status = captureAddon.initialize(activeClipsFolder(), sessionDisplayId, settings.alwaysRecord || !['linux', 'win32'].includes(process.platform))
      if (status.error) {
        console.warn('Capture init warning:', status.error)
        captureStatusError = status.error
      }
    } catch (error) {
      console.warn('Could not initialise the capture engine:', error)
      captureStatusError = error instanceof Error ? error.message : String(error)
    }
    // Configure capture before the first game detection poll.
    applyCaptureSettings(null)
    applyAudioLanes()
    applyMicDevice()
    applyAudioCapture()
    // Voice owns the Windows default input stream and is deliberately not tied
    // to replay-buffer state. Once enabled it listens for the lifetime of Flash.
    initializeVoiceActivation()
    if (settings.alwaysRecord) try {
      setRecordingState(captureAddon?.startReplayBuffer() ?? false)
      if (isRecording) console.log('Replay buffer started automatically')
      else {
        console.warn('Replay buffer failed to start')
        captureStartupError = 'Capture engine failed to start: the replay buffer did not start'
      }
    } catch (error: any) {
      console.warn('Could not auto-start replay buffer:', error)
      captureStartupError = `Capture engine failed to start: ${error?.message || 'the replay buffer could not start'}`
    }
  }

  createWindow()
  // Startup checks run before the window exists, so their messages have to
  // wait for one to talk to.
  const startupErrors = [clipsFolderError, captureStartupError].filter((message): message is string => !!message)
  if (startupErrors.length) {
    mainWindow?.webContents.once('did-finish-load', () => {
      mainWindow?.webContents.send('clip-save-state', { saving: false, error: startupErrors.join(' · ') })
    })
  }
  createTray()
  applyThemeIcons()
  updateOverlay()
  setupIPC()
  registerHotkeys()
  matchWatchers = createMatchWatchers({ userDataDir: app.getPath('userData'), enabled: () => settings.recap, onMatchEnd })
  matchWatchers.start()
  startGameDetection()
  startCaptureWatchdog()
  startAutoUpdate((update) => mainWindow?.webContents.send('update-state', update))
  commandsReady = true
  void askAboutLogs()
  const initialCommand = captureCommand(process.argv)
  if (initialCommand) pendingCommands.push(initialCommand)
  for (const command of pendingCommands.splice(0)) dispatchCaptureCommand(command)
  if (!initialCommand) {
    const initialFlashLink = flashLinkFromArgv(process.argv)
    if (initialFlashLink) dispatchFlashLink(initialFlashLink)
  }

  // Resume and display changes are the two events that reliably invalidate DXGI
  // duplication. Nudge the watchdog immediately rather than waiting up to 5s.
  powerMonitor.on('resume', () => {
    restartAttempts = 0
    if (process.platform === 'win32' && isRecording) {
      recoverDisplay()
      try { captureAddon?.resetReplayAfterResume?.() }
      catch (error) {
        console.warn('Capture restart after resume failed', error)
        setRecordingState(false, 'Capture stopped after resume. Retrying automatically.', true)
      }
    }
    checkCaptureHealth()
    console.log('System resumed — rechecking capture')
  })
  screen.on('display-added', () => { restartAttempts = 0; recoverDisplay(); checkCaptureHealth(); updateOverlay() })
  screen.on('display-metrics-changed', () => { restartAttempts = 0; recoverDisplay(); checkCaptureHealth(); updateOverlay() })
  screen.on('display-removed', () => { restartAttempts = 0; recoverDisplay(); checkCaptureHealth(); updateOverlay() })
})

app.on('window-all-closed', () => { /* live in tray */ })
app.on('before-quit', (event) => {
  // A second Quit goes through, so a native job that never settles cannot
  // keep the app open for good.
  if (pendingOutputJobs.size > 0 && !quitAfterOutputJobs) {
    quitAfterOutputJobs = true
    event.preventDefault()
    return
  }
  ;(app as any).isQuitting = true
})
app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  stopGameDetection()
  matchWatchers?.stop()
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null }
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null }
  if (process.platform === 'linux') stopLinuxVoice()
  else try { captureAddon?.setVoiceEnabled?.(false) } catch { /* ignore */ }
  try { captureAddon?.stopReplayBuffer() } catch { /* ignore */ }
  if (primaryInstance) endLog()
})
app.on('activate', () => { if (!mainWindow || mainWindow.isDestroyed()) createWindow() })
