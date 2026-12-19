// Opt-in help for game detection. When something that looks like a game is not
// in the bundled list, Flash can ask "Is this a game?" and, on Yes, send two
// things to the home server: the program's file name and the product name
// written into that file. Never the path (it usually contains the Windows user
// name), never a window title (those can show chats or document names), and
// never anything that identifies the machine or the person.
//
// Each report carries a vote token so one install counts once per program. It
// is a hash of a random value kept on this machine and the file name, so it is
// different for every program: two reports from the same install cannot be
// matched to each other, and nothing in them can be matched to a person.
//
// Pure and dependency-free: the main process does the hashing and the network.

export const GAME_REPORT_ENDPOINT = 'https://flashclipping.fyi/api/game-reports'
export const GAME_REPORT_EXE_MAX = 80
export const GAME_REPORT_PRODUCT_MAX = 100

// What the setting tells people, word for word. The renderer shows this line,
// and the self-check holds it to what buildGameReport actually sends.
export const GAME_REPORT_DESCRIPTION =
  'When Flash finds a program it does not recognise that looks like a game, it asks "Is this a game?". ' +
  'If you say yes, it sends only the program\'s file name (like Game.exe) and the product name stored in that file.'

// How long a program has to look like a game, without a break, before it is worth asking about.
export const CANDIDATE_SECONDS = 60
// Anything smaller than this is not a game, whatever else it looks like.
export const CANDIDATE_MIN_BYTES = 250 * 1024 * 1024

// Full-screen apps that are never games. A No would teach Flash these too,
// but asking at all about a browser playing a video is noise.
const NOT_GAMES = new Set([
  'explorer.exe', 'applicationframehost.exe', 'lockapp.exe', 'searchhost.exe', 'searchapp.exe',
  'shellexperiencehost.exe', 'startmenuexperiencehost.exe', 'textinputhost.exe', 'dwm.exe', 'mstsc.exe',
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe', 'iexplore.exe',
  'vlc.exe', 'mpv.exe', 'mpc-hc.exe', 'mpc-hc64.exe', 'mpc-be64.exe', 'potplayermini.exe', 'potplayermini64.exe',
  'wmplayer.exe', 'video.ui.exe', 'microsoft.media.player.exe', 'wwahost.exe', 'kodi.exe', 'plex.exe', 'plexamp.exe',
  'spotify.exe', 'discord.exe', 'slack.exe', 'teams.exe', 'ms-teams.exe', 'zoom.exe', 'telegram.exe', 'whatsapp.exe',
  'obs64.exe', 'obs32.exe', 'streamlabs obs.exe', 'medal.exe', 'flash.exe', 'electron.exe',
  'steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe', 'battle.net.exe', 'riotclientux.exe',
  'riotclientservices.exe', 'leagueclient.exe', 'leagueclientux.exe', 'eadesktop.exe', 'origin.exe',
  'upc.exe', 'ubisoftconnect.exe', 'galaxyclient.exe', 'xboxpcapp.exe', 'gamebar.exe', 'playnite.desktopapp.exe',
  'playnite.fullscreenapp.exe', 'nvidia share.exe', 'nvcontainer.exe', 'code.exe', 'devenv.exe', 'rider64.exe',
  'idea64.exe', 'blender.exe', 'unity.exe', 'unrealeditor.exe', 'godot.exe', 'photoshop.exe', 'afterfx.exe',
  'adobe premiere pro.exe', 'resolve.exe', 'powerpnt.exe', 'winword.exe', 'excel.exe', 'onenote.exe', 'acrobat.exe',
  'notepad.exe', 'mspaint.exe', 'vmware-vmx.exe', 'vmware.exe', 'virtualboxvm.exe', 'vmconnect.exe', 'parsecd.exe',
  'moonlight.exe', 'sunshine.exe', 'anydesk.exe', 'teamviewer.exe', 'rustdesk.exe', 'cmd.exe', 'powershell.exe',
  'windowsterminal.exe', 'conhost.exe', 'taskmgr.exe',
  // AI and chat desktop apps: big, often fullscreen, never games. These are the
  // ones the first attempt at unknown-game detection kept flagging.
  'claude.exe', 'chatgpt.exe', 'openai.chatgpt-desktop.exe', 'perplexity.exe', 'copilot.exe',
  'microsoft.copilot.exe', 'gemini.exe', 'grok.exe', 'msty.exe', 'lm studio.exe', 'lmstudio.exe', 'ollama app.exe',
  'jan.exe', 'cursor.exe', 'windsurf.exe', 'zed.exe', 'notion.exe', 'notion calendar.exe', 'obsidian.exe',
  'figma.exe', 'linear.exe', 'signal.exe', 'element.exe', 'messenger.exe', 'skype.exe', 'webex.exe',
  'guilded.exe', 'revolt.exe', 'vesktop.exe', 'discordptb.exe', 'discordcanary.exe', 'teamspeak.exe', 'ts3client_win64.exe',
  'mumble.exe', 'twitch.exe', 'youtube music.exe', 'apple music.exe', 'itunes.exe', 'tidal.exe', 'deezer.exe',
  'github desktop.exe', 'githubdesktop.exe', 'postman.exe', 'insomnia.exe', 'docker desktop.exe', 'mongodb compass.exe',
  'outlook.exe', 'olk.exe', 'thunderbird.exe', 'evernote.exe', 'todoist.exe', 'clickup.exe', 'loom.exe',
  'davinci resolve.exe', 'capcut.exe', 'clipchamp.exe', 'medal tv.exe', 'outplayed.exe', 'overwolf.exe',
  'steelseriesgg.exe', 'icue.exe', 'lghub.exe', 'razer synapse 3.exe', 'nvidia app.exe', 'radeonsoftware.exe',
  'msiafterburner.exe', 'rtss.exe', 'wallpaper32.exe', 'wallpaper64.exe', 'lively.exe', 'rainmeter.exe',
  'heroic.exe', 'prismlauncher.exe', 'minecraftlauncher.exe', 'r2modman.exe', 'curseforge.exe', 'modrinth app.exe',
  'rockstarlauncher.exe', 'launcher.exe', 'ea app.exe', 'eabackgroundservice.exe',
])

// Install folders a store only puts games in. Lower case, with the separators
// on both sides so "D:\SteamLibrary\steamapps\common\X\x.exe" matches and
// "commonplace" does not.
const STORE_FOLDERS = [
  '\\steamapps\\common\\', '\\epic games\\', '\\riot games\\', '\\xboxgames\\', '\\gog galaxy\\games\\',
  '\\gog games\\', '\\ubisoft game launcher\\games\\', '\\ea games\\', '\\origin games\\',
  '\\amazon games\\library\\', '\\itch\\apps\\',
]

// Files that only a game, or a game engine, puts beside its program. Lower case.
const ENGINE_FILES = [
  'unityplayer.dll', 'gameassembly.dll', 'mono-2.0-bdwgc.dll',            // Unity
  'steam_api.dll', 'steam_api64.dll', 'galaxy.dll', 'galaxy64.dll',       // Steam, GOG
  'eossdk-win64-shipping.dll', 'eossdk-win32-shipping.dll',               // Epic Online Services
  'physx3_x64.dll', 'physx_64.dll', 'physxloader.dll', 'nvphysx.dll',     // PhysX
  'fmod.dll', 'fmod64.dll', 'fmodstudio.dll', 'fmodstudio64.dll', 'fmodl.dll', 'fmodstudiol.dll',
  'bink2w64.dll', 'bink2w32.dll', 'binkw64.dll', 'binkw32.dll',           // Bink video
  'aksoundengine.dll', 'love.dll', 'godotsharp.dll', 'data.win',          // Wwise, LOVE, Godot, GameMaker
  'easyanticheat', 'easyanticheat_eos', 'battleye', 'beservice.exe',      // anti-cheat folders
  'renpy',
]

// Files that mark a Chromium or Electron app: the shape of Claude, ChatGPT,
// Discord, Slack, Spotify, Teams, VS Code and every launcher. Lower case.
const CHROMIUM_FILES = [
  'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'v8_context_snapshot.bin', 'snapshot_blob.bin',
  'icudtl.dat', 'libcef.dll', 'chrome_elf.dll', 'cefsharp.dll', 'cefsharp.core.dll', 'msedgewebview2.exe',
  'webview2loader.dll', 'microsoft.web.webview2.core.dll', 'nw.dll', 'node.dll', 'qt6webenginecore.dll', 'qt5webenginecore.dll',
]

export type InstallFolder = { chromium: boolean; engine: boolean }

// What the program's own folder says about it, from the names in that folder
// (and in a resources folder, if there is one). Electron keeps its app in
// resources\app.asar.
export function inspectInstallFolder(exe: string, names: string[], resourceNames: string[] = []): InstallFolder {
  const files = new Set(names.map(name => name.toLowerCase()))
  const base = exe.toLowerCase().replace(/\.exe$/, '')
  const resources = new Set(resourceNames.map(name => name.toLowerCase()))
  const chromium = CHROMIUM_FILES.some(name => files.has(name)) || resources.has('app.asar') || resources.has('electron.asar')
  const engine = ENGINE_FILES.some(name => files.has(name))
    || files.has(`${base}_data`)                        // Unity: Game.exe beside Game_Data
    || files.has(`${base}.pck`)                         // Godot
    || /-(win64|wingdk|win32)-shipping$/.test(base)     // Unreal's shipping build
  return { chromium, engine }
}

export function inStoreFolder(path: string): boolean {
  const lower = path.toLowerCase().replace(/\//g, '\\')
  return STORE_FOLDERS.some(folder => lower.includes(folder))
}

// The name as it is sent: a bare file name ending in .exe, printable, short.
// Anything else (a path, an empty name, control or formatting characters) is
// not a program name and is never sent.
export function reportableExe(exe: unknown, linux = false): string | null {
  if (typeof exe !== 'string') return null
  const name = exe.trim()
  if (!name || [...name].length > GAME_REPORT_EXE_MAX) return null
  if (/[\\/:*?"<>|]/.test(name)) return null
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]/u.test(name)) return null
  if (!(linux && /^[a-z0-9_][a-z0-9_.+-]*$/i.test(name)) && !/^.+\.exe$/i.test(name)) return null
  return name
}

// The product name from the file's version information, trimmed and capped. An
// unreadable or odd value becomes '', which still lets the vote count.
export function cleanProductName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]/gu, '').replace(/\s+/g, ' ').trim()
  return [...cleaned].slice(0, GAME_REPORT_PRODUCT_MAX).join('').trim()
}

// What gets hashed into the vote token. The salt never leaves the machine.
export function voteInput(salt: string, exe: string): string {
  return `flash-game-vote:${salt}:${exe.toLowerCase()}`
}

export type GameReport = { exe: string; productName: string; vote: string; platform?: 'linux' }

// The whole request body. Nothing is added to it anywhere else.
export function buildGameReport(exe: unknown, productName: unknown, vote: unknown, linux = false): GameReport | null {
  const name = reportableExe(exe, linux)
  if (!name || typeof vote !== 'string' || !/^[0-9a-f]{64}$/.test(vote)) return null
  return { exe: name, productName: cleanProductName(productName), vote, ...(linux && !/\.exe$/i.test(name) ? { platform: 'linux' as const } : {}) }
}

export type CandidateProcess = { pid: number; exe: string; path: string; workingSet: number }

// Whether the focused program looks enough like a game to be worth asking
// about. `known` covers the bundled list and everything already learned or
// answered, so a program is only ever asked about once.
//
// Strict on purpose: a missed game costs nothing (it can still be named by
// hand), but asking about Claude or ChatGPT every day is why the first version
// of this was taken out. So it needs all of:
// - not a known non-game, not Windows itself, big enough;
// - not built on Chromium or Electron (checked from its install folder, which
//   catches new chat apps nobody has listed yet);
// - evidence it is a game: installed by a game store, or a game engine's files
//   beside it;
// - fullscreen, unless the store folder already says it is a game.
export function looksLikeUnknownGame(process: CandidateProcess, focus: {
  linux?: boolean; fullscreen: boolean; ownPid: number; known: (exe: string) => boolean; folder: (path: string) => InstallFolder | null
}): boolean {
  const exe = process.exe.toLowerCase()
  if (!reportableExe(process.exe, focus.linux) || process.pid === focus.ownPid) return false
  if (NOT_GAMES.has(exe) || (focus.linux && NOT_GAMES.has(exe + '.exe')) || focus.known(exe)) return false
  const path = process.path.toLowerCase().replace(/\//g, '\\')
  // System and Store-app programs, and anything Flash cannot read the path of, are left alone.
  if (!path || /^[a-z]:\\windows\\/.test(path) || path.includes('\\windowsapps\\')) return false
  if (process.workingSet < CANDIDATE_MIN_BYTES) return false
  const store = inStoreFolder(path)
  if (!store && !focus.fullscreen) return false
  const folder = focus.folder(process.path)
  if (!folder || folder.chromium) return false
  return store || folder.engine
}

// Tracks one candidate across polls. It becomes ready once the same process has
// looked like a game for CANDIDATE_SECONDS without a break, and reports it once.
export class CandidateTracker {
  private current: { pid: number; exe: string; path: string; since: number; ready: boolean } | null = null

  observe(candidate: CandidateProcess | null, nowMs: number): { exe: string; path: string; pid: number } | null {
    if (!candidate) {
      // Losing focus to Flash's own prompt or to a chat window is a break, but
      // a ready candidate is remembered until something else replaces it.
      if (this.current && !this.current.ready) this.current = null
      return null
    }
    if (!this.current || this.current.pid !== candidate.pid) {
      this.current = { pid: candidate.pid, exe: candidate.exe, path: candidate.path, since: nowMs, ready: false }
      return null
    }
    if (this.current.ready || nowMs - this.current.since < CANDIDATE_SECONDS * 1000) return null
    this.current.ready = true
    return { exe: this.current.exe, path: this.current.path, pid: this.current.pid }
  }

  reset() { this.current = null }
}
