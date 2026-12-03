// The live half of the match watchers: a loopback HTTP endpoint for CS2's Game
// State Integration, a poll of League's Live Client Data API while League runs,
// and a TCP client for Rocket League's Stats API while Rocket League runs. The
// parsing is in shared/matchWatch.ts.
//
// None of this touches a game process. CS2 and Rocket League are told where to
// report through their own official config files, which they read at launch,
// so the first session after Flash writes one recaps on game close instead.
import { createServer, type Server } from 'http'
import { get as httpsGet } from 'https'
import { connect, type Socket } from 'net'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import {
  CS2_GSI_FILE, CS2_GSI_PORT, LEAGUE_ALL_GAME_DATA, cs2GsiConfig, createCs2Tracker, createJsonStreamSplitter,
  createLeagueTracker, createRocketLeagueTracker, enableRocketLeagueStats, type MatchEnd,
} from '../shared/matchWatch'

export interface WatchedGame { name: string; exe: string; path?: string }

const kindOf = (exe: string) => {
  const name = exe.toLowerCase().replace(/\.exe$/, '')
  return name === 'cs2' ? 'cs2' : name === 'league of legends' ? 'league' : name === 'rocketleague' ? 'rocket' : null
}

// Written beside the original and renamed over it, like settings.json, so a
// crash mid-write cannot leave a game with a broken config.
function writeIfChanged(file: string, text: string) {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false
  writeFileSync(`${file}.flash-tmp`, text)
  renameSync(`${file}.flash-tmp`, file)
  return true
}

export function createMatchWatchers(options: {
  userDataDir: string
  enabled: () => boolean
  onMatchEnd: (end: MatchEnd) => void
}) {
  const { userDataDir, enabled, onMatchEnd } = options
  const report = (end: MatchEnd | null) => { if (end && enabled()) onMatchEnd(end) }

  // One random token per install, so only our own CS2 config is listened to.
  const tokenFile = join(userDataDir, 'match-watch.json')
  let token = ''
  try { token = JSON.parse(readFileSync(tokenFile, 'utf8')).token ?? '' } catch { /* made below */ }
  if (!/^[\w-]{16,}$/.test(token)) {
    token = randomUUID()
    try { writeFileSync(tokenFile, JSON.stringify({ token })) } catch (error) { console.warn('Could not save the match watcher token', error) }
  }

  // ── CS2 ──
  const cs2 = createCs2Tracker()
  let server: Server | null = null
  function startCs2Server() {
    if (server) return
    server = createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== '/cs2') { response.writeHead(404).end(); return }
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => {
        body += chunk
        if (body.length > 256 * 1024) { response.writeHead(413).end(); request.destroy() }
      })
      request.on('end', () => {
        response.writeHead(200).end()
        try {
          const payload = JSON.parse(body)
          if (payload?.auth?.token !== token) return
          report(cs2.feed(payload, Date.now()))
        } catch { /* not JSON, ignore */ }
      })
    })
    server.on('error', error => {
      console.warn(`CS2 match watcher could not listen on 127.0.0.1:${CS2_GSI_PORT}`, error)
      server = null
    })
    server.listen(CS2_GSI_PORT, '127.0.0.1')
  }

  // exe lives in <root>/game/bin/<platform>/, the config in <root>/game/csgo/cfg.
  function installCs2Config(exePath: string | undefined) {
    if (!exePath) return
    const cfg = join(dirname(dirname(dirname(exePath))), 'csgo', 'cfg')
    if (!existsSync(cfg)) return
    try {
      if (writeIfChanged(join(cfg, CS2_GSI_FILE), cs2GsiConfig(CS2_GSI_PORT, token))) {
        console.log('Installed the CS2 match watcher config; it applies from the next game launch')
      }
    } catch (error) { console.warn('Could not write the CS2 match watcher config', error) }
  }

  // ── League ──
  const league = createLeagueTracker()
  let leagueTimer: ReturnType<typeof setInterval> | null = null
  function pollLeague() {
    // Riot signs this endpoint with its own root certificate. It is only ever
    // 127.0.0.1, read-only, and used for the recap's stats, so the chain is
    // not checked; nothing is sent to it.
    const request = httpsGet(LEAGUE_ALL_GAME_DATA, { rejectUnauthorized: false, timeout: 2000 }, response => {
      if (response.statusCode !== 200) { response.resume(); league.feed(null); return }
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk; if (body.length > 4 * 1024 * 1024) response.destroy() })
      response.on('end', () => {
        try { report(league.feed(JSON.parse(body))) } catch { /* half-loaded game, try again */ }
      })
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => league.feed(null))
  }
  function startLeague() {
    if (leagueTimer) return
    leagueTimer = setInterval(pollLeague, 3000)
  }
  function stopLeague() {
    if (leagueTimer) clearInterval(leagueTimer)
    leagueTimer = null
    league.feed(null)
  }

  // ── Rocket League ──
  const rocket = createRocketLeagueTracker()
  let rocketSocket: Socket | null = null
  let rocketRetry: ReturnType<typeof setTimeout> | null = null
  let rocketPort = 0
  let rocketWanted = false

  // exe lives in <root>/Binaries/Win64/, the config in <root>/TAGame/Config.
  function enableRocketLeague(exePath: string | undefined) {
    rocketPort = 0
    if (!exePath) return
    const config = join(dirname(dirname(dirname(exePath))), 'TAGame', 'Config')
    const file = ['TAStatsAPI.ini', 'DefaultStatsAPI.ini'].map(name => join(config, name)).find(existsSync)
    if (!file) return
    try {
      const { text, changed, port } = enableRocketLeagueStats(readFileSync(file, 'utf8'))
      if (changed) {
        writeIfChanged(file, text)
        console.log('Turned on the Rocket League Stats API; it applies from the next game launch')
      }
      rocketPort = port
    } catch (error) { console.warn('Could not enable the Rocket League Stats API', error) }
  }
  function connectRocketLeague() {
    if (!rocketWanted || rocketSocket || !rocketPort) return
    const split = createJsonStreamSplitter()
    const socket = connect({ host: '127.0.0.1', port: rocketPort })
    rocketSocket = socket
    socket.setEncoding('utf8')
    socket.on('data', chunk => { for (const message of split(String(chunk))) report(rocket.feed(message, Date.now())) })
    socket.on('error', () => { /* closed below; the game may still be loading */ })
    socket.on('close', () => {
      if (rocketSocket === socket) rocketSocket = null
      if (rocketWanted && !rocketRetry) rocketRetry = setTimeout(() => { rocketRetry = null; connectRocketLeague() }, 5000)
    })
  }
  function stopRocketLeague() {
    rocketWanted = false
    if (rocketRetry) clearTimeout(rocketRetry)
    rocketRetry = null
    rocketSocket?.destroy()
    rocketSocket = null
  }

  let current: string | null = null
  return {
    start() { if (enabled()) startCs2Server() },
    // Called whenever detection changes game, and when the recap setting changes.
    gameChanged(game: WatchedGame | null) {
      if (!enabled()) { stopLeague(); stopRocketLeague(); current = null; server?.close(); server = null; return }
      startCs2Server()
      const kind = game ? kindOf(game.exe) : null
      if (kind === current) return
      current = kind
      if (kind !== 'league') stopLeague()
      if (kind !== 'rocket') stopRocketLeague()
      if (kind === 'cs2') installCs2Config(game?.path)
      if (kind === 'league') startLeague()
      if (kind === 'rocket') { enableRocketLeague(game?.path); rocketWanted = true; connectRocketLeague() }
    },
    stop() {
      stopLeague()
      stopRocketLeague()
      server?.close()
      server = null
    },
  }
}
