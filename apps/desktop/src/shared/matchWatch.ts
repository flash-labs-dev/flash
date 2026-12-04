// Turns what three games report about themselves into one "the match just
// ended" signal for the recap card. Everything here is pure: the sockets,
// polling and config files live in main/matchWatchers.ts, so the parsing can be
// checked without a game running.
//
//   CS2            Valve Game State Integration, posted to a local HTTP endpoint
//   League         Riot Live Client Data API, https://127.0.0.1:2999
//   Rocket League  the official Stats API, JSON over local TCP (port 49123)
//
// Every other game falls back to a recap when the game closes.

export type MatchResult = 'win' | 'loss' | 'draw' | null

// Big scoreline for the recap: your team on the left when known, each side in its team colour.
export interface MatchScore { left: number; right: number; leftColor: string; rightColor: string }
export const TEAM_COLORS = { blue: '#3D8BFF', orange: '#FF8A2A', ct: '#5AA0E6', t: '#E3A63C' }

export interface MatchEnd {
  game: string
  result: MatchResult
  score?: MatchScore | null
  meta: string
  // [value, label] pairs, at most four, already formatted for the card.
  stats: [string, string][]
  playedSec: number | null
}

const titleCase = (text: string) => text.split(/[\s_]+/).filter(Boolean)
  .map(word => word[0].toUpperCase() + word.slice(1).toLowerCase()).join(' ')

const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0
const str = (value: unknown) => typeof value === 'string' ? value : ''
const obj = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

// ── CS2 (Game State Integration) ─────────────────────────────────────────────

export const CS2_GSI_PORT = 51735
export const CS2_GSI_FILE = 'gamestate_integration_flash.cfg'

// CS2 reads this from game/csgo/cfg at launch, so a newly written file takes
// effect from the next time the game starts.
export function cs2GsiConfig(port: number, token: string): string {
  return `"Flash"
{
  "uri" "http://127.0.0.1:${port}/cs2"
  "timeout" "5.0"
  "buffer" "0.5"
  "throttle" "1.0"
  "heartbeat" "10.0"
  "auth"
  {
    "token" "${token}"
  }
  "data"
  {
    "provider" "1"
    "map" "1"
    "player_id" "1"
    "player_match_stats" "1"
  }
}
`
}

const CS2_MODES: Record<string, string> = {
  competitive: 'Competitive', premier: 'Premier', casual: 'Casual', scrimcomp2v2: 'Wingman',
  deathmatch: 'Deathmatch', gungameprogressive: 'Arms Race', survival: 'Danger Zone',
}
// Modes without two scoring teams have no win or loss to report.
const CS2_NO_TEAMS = new Set(['deathmatch', 'gungameprogressive', 'survival'])

export const cs2MapLabel = (map: string) => titleCase(map.replace(/^(de|cs|ar|dz|gd)_/i, ''))

export function createCs2Tracker() {
  let phase: string | null = null
  let startedAt = 0
  let own: { team: string; kills: number; deaths: number; assists: number; mvps: number; score: number } | null = null

  return {
    feed(payload: unknown, nowMs: number): MatchEnd | null {
      const data = obj(payload)
      const map = obj(data.map)
      const next = str(map.phase) || null
      // No map block means the main menu: forget the last match entirely.
      if (!next) { phase = null; own = null; return null }

      // While dead you see whoever you spectate, so only the provider's own
      // player block is trusted for stats and team.
      const player = obj(data.player)
      const self = str(obj(data.provider).steamid)
      if (self && str(player.steamid) === self && str(player.team)) {
        const stats = obj(player.match_stats)
        own = { team: str(player.team), kills: num(stats.kills), deaths: num(stats.deaths),
          assists: num(stats.assists), mvps: num(stats.mvps), score: num(stats.score) }
      }

      const previous = phase
      phase = next
      if (next === previous) return null
      if ((next === 'warmup' || next === 'live') && (previous === null || previous === 'gameover')) startedAt = nowMs
      // Opening Flash on a finished scoreboard is not a match ending now.
      if (next !== 'gameover' || previous === null || previous === 'gameover') return null

      const mode = str(map.mode)
      const ct = num(obj(map.team_ct).score), t = num(obj(map.team_t).score)
      const mine = own?.team === 'CT' ? ct : own?.team === 'T' ? t : null
      const theirs = own?.team === 'CT' ? t : own?.team === 'T' ? ct : null
      const teams = !CS2_NO_TEAMS.has(mode)
      const result: MatchResult = !teams || mine === null || theirs === null ? null
        : mine > theirs ? 'win' : mine < theirs ? 'loss' : 'draw'
      // Your side first; CT first when Flash never saw which side you were on.
      const score: MatchScore | null = !teams ? null : own?.team === 'T'
        ? { left: t, right: ct, leftColor: TEAM_COLORS.t, rightColor: TEAM_COLORS.ct }
        : { left: ct, right: t, leftColor: TEAM_COLORS.ct, rightColor: TEAM_COLORS.t }
      return {
        game: 'CS2', result, score,
        meta: [CS2_MODES[mode] ?? titleCase(mode), cs2MapLabel(str(map.name))].filter(Boolean).join(' · '),
        stats: own ? [[`${own.kills}/${own.deaths}/${own.assists}`, 'K/D/A'], [String(own.mvps), 'MVPs'], [String(own.score), 'Score']] : [],
        playedSec: startedAt ? Math.max(0, Math.round((nowMs - startedAt) / 1000)) : null,
      }
    },
  }
}

// ── League of Legends (Live Client Data API) ────────────────────────────────

export const LEAGUE_ALL_GAME_DATA = 'https://127.0.0.1:2999/liveclientdata/allgamedata'

const LEAGUE_MODES: Record<string, string> = {
  CLASSIC: "Summoner's Rift", ARAM: 'ARAM', CHERRY: 'Arena', URF: 'URF', ARURF: 'ARURF',
  ONEFORALL: 'One for All', NEXUSBLITZ: 'Nexus Blitz', ULTBOOK: 'Ultimate Spellbook', TUTORIAL: 'Tutorial',
  PRACTICETOOL: 'Practice Tool', STRAWBERRY: 'Swarm',
}

// The API answers only while a game is loaded, and keeps answering on the
// victory screen, so the tracker fires once per game and re-arms when the
// endpoint goes away (feed(null)).
export function createLeagueTracker() {
  let fired = false
  return {
    feed(allGameData: unknown): MatchEnd | null {
      if (allGameData === null) { fired = false; return null }
      const data = obj(allGameData)
      const events: unknown[] = Array.isArray(obj(data.events).Events) ? obj(data.events).Events : []
      const end = events.map(obj).find(event => event.EventName === 'GameEnd')
      if (!end || fired) return null
      fired = true

      const active = obj(data.activePlayer)
      const players: Record<string, any>[] = Array.isArray(data.allPlayers) ? data.allPlayers.map(obj) : []
      const me = players.find(player => (str(active.riotId) && player.riotId === active.riotId) ||
        (str(active.summonerName) && player.summonerName === active.summonerName))
      const scores = obj(me?.scores)
      const gameData = obj(data.gameData)
      const mode = str(gameData.gameMode)
      const result = end.Result === 'Win' ? 'win' : end.Result === 'Lose' ? 'loss' : null
      return {
        game: 'League of Legends', result,
        meta: [LEAGUE_MODES[mode] ?? titleCase(mode), str(me?.championName)].filter(Boolean).join(' · '),
        stats: me ? [[`${num(scores.kills)}/${num(scores.deaths)}/${num(scores.assists)}`, 'K/D/A'],
          [String(num(scores.creepScore)), 'CS'], [String(num(me.level)), 'Level']] : [],
        playedSec: num(gameData.gameTime) ? Math.round(num(gameData.gameTime)) : null,
      }
    },
  }
}

// ── Rocket League (official Stats API) ──────────────────────────────────────

export const ROCKET_LEAGUE_DEFAULT_PORT = 49123
const RL_SECTION = '[TAGame.MatchStatsExporter_TA]'
// Updates per second. The recap only needs the last state before MatchEnded,
// and event messages are sent immediately whatever this is set to.
const RL_SEND_RATE = 4

// The Stats API is off until PacketSendRate is above 0 in TAStatsAPI.ini (or
// DefaultStatsAPI.ini), read at launch. Returns the text to write back, whether
// it changed, and the TCP port to connect to (0 when the player turned it off).
export function enableRocketLeagueStats(ini: string): { text: string; changed: boolean; port: number } {
  const newline = ini.includes('\r\n') ? '\r\n' : '\n'
  const lines = ini.trim() ? ini.split(/\r?\n/) : []
  let start = lines.findIndex(line => line.trim().toLowerCase() === RL_SECTION.toLowerCase())
  if (start < 0) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('')
    lines.push(RL_SECTION)
    start = lines.length - 1
  }
  let end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line))
  if (end < 0) end = lines.length
  while (end - 1 > start && lines[end - 1].trim() === '') end--

  let port = ROCKET_LEAGUE_DEFAULT_PORT
  let changed = false
  let rateLine = -1
  for (let index = start + 1; index < end; index++) {
    const match = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(lines[index])
    if (!match) continue
    if (match[1].toLowerCase() === 'port') port = Number.parseInt(match[2], 10) || 0
    if (match[1].toLowerCase() === 'packetsendrate') rateLine = index
  }
  if (rateLine < 0) {
    lines.splice(end, 0, `PacketSendRate=${RL_SEND_RATE}`)
    changed = true
  } else if (!(Number.parseFloat(lines[rateLine].split('=')[1]) > 0)) {
    lines[rateLine] = `PacketSendRate=${RL_SEND_RATE}`
    changed = true
  }
  return { text: lines.join(newline), changed, port }
}

// The TCP stream has no documented delimiter, so split it on balanced top-level
// JSON objects. Text outside an object is skipped; a broken object is dropped.
export function createJsonStreamSplitter() {
  let buffer = ''
  return (chunk: string): unknown[] => {
    buffer += chunk
    const out: unknown[] = []
    let depth = 0, inString = false, escaped = false, begin = -1, consumed = 0
    for (let index = 0; index < buffer.length; index++) {
      const char = buffer[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"' && depth > 0) inString = true
      else if (char === '{') { if (depth++ === 0) begin = index }
      else if (char === '}' && depth > 0 && --depth === 0) {
        try { out.push(JSON.parse(buffer.slice(begin, index + 1))) } catch { /* malformed, skip */ }
        consumed = index + 1
      } else if (depth === 0) consumed = index + 1
    }
    buffer = buffer.slice(consumed)
    // A runaway object (never closed) must not grow without bound.
    if (buffer.length > 1 << 20) buffer = ''
    return out
  }
}

export function createRocketLeagueTracker() {
  let state: Record<string, any> | null = null
  let startedAt = 0
  let ended = false

  return {
    feed(message: unknown, nowMs: number): MatchEnd | null {
      const { Event: event, Data } = obj(message)
      // The docs say Data is an object; tolerate a string in case a build sends one.
      let data = Data
      if (typeof data === 'string') { try { data = JSON.parse(data) } catch { data = {} } }
      data = obj(data)

      if (event === 'MatchCreated' || event === 'MatchInitialized' || event === 'MatchDestroyed') {
        state = null; ended = false
        startedAt = event === 'MatchDestroyed' ? 0 : event === 'MatchCreated' ? nowMs : startedAt || nowMs
        return null
      }
      if (event === 'UpdateState') {
        if (state && data.MatchGuid && state.MatchGuid && data.MatchGuid !== state.MatchGuid) { ended = false; startedAt = 0 }
        if (!startedAt) startedAt = nowMs
        state = data
        return null
      }
      if (event !== 'MatchEnded' || ended) return null
      ended = true

      const game = obj(state?.Game)
      const target = game.bHasTarget ? obj(game.Target) : {}
      const players: Record<string, any>[] = Array.isArray(state?.Players) ? state!.Players.map(obj) : []
      const me = str(target.Name) ? players.find(player => player.Name === target.Name &&
        (!str(target.Shortcut) || String(player.Shortcut) === String(target.Shortcut))) : undefined
      const myTeam = me ? num(me.TeamNum) : null
      const winner = typeof data.WinnerTeamNum === 'number' ? data.WinnerTeamNum : null
      const teams: Record<string, any>[] = Array.isArray(game.Teams) ? game.Teams.map(obj) : []
      const score = (team: number) => num(teams.find(entry => num(entry.TeamNum) === team)?.Score)

      // Your team first; blue first when spectating with no view target.
      const colour = (team: number) => team === 1 ? TEAM_COLORS.orange : TEAM_COLORS.blue
      const left = myTeam ?? 0
      const scoreline: MatchScore | null = teams.length >= 2
        ? { left: score(left), right: score(1 - left), leftColor: colour(left), rightColor: colour(1 - left) } : null

      return {
        game: 'Rocket League',
        result: myTeam === null || winner === null ? null : myTeam === winner ? 'win' : 'loss',
        score: scoreline,
        meta: game.bOvertime ? 'Overtime' : '',
        stats: me ? [[String(num(me.Goals)), 'Goals'], [String(num(me.Assists)), 'Assists'], [String(num(me.Saves)), 'Saves']] : [],
        playedSec: startedAt ? Math.max(0, Math.round((nowMs - startedAt) / 1000)) : null,
      }
    },
  }
}
