import { strict as assert } from 'node:assert'
import {
  TEAM_COLORS, createCs2Tracker, createLeagueTracker, createRocketLeagueTracker, createJsonStreamSplitter,
  enableRocketLeagueStats, cs2GsiConfig, cs2MapLabel,
} from './matchWatch.ts'
import { formatPlayed, recapBounds, recapHtml, recapResultLabel, RECAP_WIDTH, type RecapCard } from './windowTemplates.ts'

// ── CS2 ──
{
  const cs2 = createCs2Tracker()
  const me = '76561198000000001'
  const post = (phase: string | null, ct: number, t: number, player: Record<string, unknown> = {}) => ({
    provider: { steamid: me },
    ...(phase ? { map: { mode: 'competitive', name: 'de_mirage', phase, team_ct: { score: ct }, team_t: { score: t } } } : {}),
    player: { steamid: me, team: 'CT', match_stats: { kills: 24, deaths: 15, assists: 6, mvps: 3, score: 61 }, ...player },
  })
  assert.equal(cs2.feed(post(null, 0, 0), 0), null)
  assert.equal(cs2.feed(post('warmup', 0, 0), 1_000), null)
  assert.equal(cs2.feed(post('live', 5, 4), 60_000), null)
  // Spectating a teammate while dead must not swap in their stats or team.
  assert.equal(cs2.feed(post('live', 12, 9, { steamid: 'someone-else', team: 'T', match_stats: { kills: 1 } }), 70_000), null)
  const end = cs2.feed(post('gameover', 13, 9, { steamid: 'someone-else', team: 'T' }), 2_469_000)
  assert.deepEqual(end, {
    game: 'CS2', result: 'win', score: { left: 13, right: 9, leftColor: TEAM_COLORS.ct, rightColor: TEAM_COLORS.t },
    meta: 'Competitive · Mirage',
    stats: [['24/15/6', 'K/D/A'], ['3', 'MVPs'], ['61', 'Score']], playedSec: 2468,
  })
  // Repeated gameover posts are the same ending.
  assert.equal(cs2.feed(post('gameover', 13, 9), 2_470_000), null)

  // Opening Flash on a finished scoreboard is not a new ending.
  const late = createCs2Tracker()
  assert.equal(late.feed(post('gameover', 13, 9), 0), null)

  const tPlayer = createCs2Tracker()
  tPlayer.feed(post('live', 0, 0, { team: 'T' }), 0)
  assert.equal(tPlayer.feed(post('gameover', 13, 9, { team: 'T' }), 1000)?.result, 'loss')
  assert.equal(tPlayer.feed(post('live', 0, 0, { team: 'T' }), 2000), null)
  const tDraw = tPlayer.feed(post('gameover', 12, 12, { team: 'T' }), 3000)
  assert.equal(tDraw?.result, 'draw')
  assert.deepEqual(tDraw?.score, { left: 12, right: 12, leftColor: TEAM_COLORS.t, rightColor: TEAM_COLORS.ct }, 'T side shows its own score first')

  const dm = createCs2Tracker()
  dm.feed({ ...post('live', 0, 0), map: { mode: 'deathmatch', name: 'de_dust2', phase: 'live' } }, 0)
  const dmEnd = dm.feed({ ...post('live', 0, 0), map: { mode: 'deathmatch', name: 'de_dust2', phase: 'gameover' } }, 600_000)
  assert.equal(dmEnd?.result, null)
  assert.equal(dmEnd?.meta, 'Deathmatch · Dust2')
  assert.equal(dmEnd?.score, null, 'deathmatch has no team score')

  assert.equal(cs2MapLabel('cs_office'), 'Office')
  assert.equal(cs2MapLabel('de_ancient_night'), 'Ancient Night')
  const cfg = cs2GsiConfig(51735, 'abc-token')
  assert.match(cfg, /"uri" "http:\/\/127\.0\.0\.1:51735\/cs2"/)
  assert.match(cfg, /"token" "abc-token"/)
  assert.match(cfg, /"player_match_stats" "1"/)
}

// ── League ──
{
  const league = createLeagueTracker()
  const data = (events: unknown[]) => ({
    activePlayer: { riotId: 'Des#NA1', summonerName: 'Des' },
    allPlayers: [
      { riotId: 'Other#NA1', championName: 'Lux', level: 18, scores: { kills: 20, deaths: 0, assists: 0, creepScore: 300 } },
      { riotId: 'Des#NA1', championName: 'Ahri', level: 16, scores: { kills: 7, deaths: 5, assists: 9, creepScore: 211 } },
    ],
    events: { Events: events },
    gameData: { gameMode: 'CLASSIC', gameTime: 1904.6 },
  })
  assert.equal(league.feed(data([{ EventName: 'GameStart' }])), null)
  const end = league.feed(data([{ EventName: 'GameStart' }, { EventName: 'GameEnd', Result: 'Lose' }]))
  assert.deepEqual(end, {
    game: 'League of Legends', result: 'loss', meta: "Summoner's Rift · Ahri",
    stats: [['7/5/9', 'K/D/A'], ['211', 'CS'], ['16', 'Level']], playedSec: 1905,
  })
  // The victory screen keeps serving the same events.
  assert.equal(league.feed(data([{ EventName: 'GameEnd', Result: 'Lose' }])), null)
  league.feed(null)
  assert.equal(league.feed(data([{ EventName: 'GameEnd', Result: 'Win' }]))?.result, 'win')
  // A half-loaded game (no players yet) still recaps without stats.
  const bare = createLeagueTracker().feed({ events: { Events: [{ EventName: 'GameEnd', Result: 'Win' }] }, gameData: { gameMode: 'ARAM' } })
  assert.deepEqual(bare, { game: 'League of Legends', result: 'win', meta: 'ARAM', stats: [], playedSec: null })
}

// ── Rocket League ──
{
  const ini = '[TAGame.MatchStatsExporter_TA]\r\nPacketSendRate=0\r\nPort=49123\r\nWebPort=49124\r\n'
  const on = enableRocketLeagueStats(ini)
  assert.equal(on.changed, true)
  assert.equal(on.port, 49123)
  assert.equal(on.text, '[TAGame.MatchStatsExporter_TA]\r\nPacketSendRate=4\r\nPort=49123\r\nWebPort=49124\r\n')
  assert.deepEqual(enableRocketLeagueStats(on.text), { text: on.text, changed: false, port: 49123 })
  assert.equal(enableRocketLeagueStats('[TAGame.MatchStatsExporter_TA]\nPacketSendRate=30\nPort=5000\n').port, 5000)
  assert.equal(enableRocketLeagueStats('[TAGame.MatchStatsExporter_TA]\nPort=0\n').port, 0)
  const added = enableRocketLeagueStats('[Other]\nA=1\n\n[TAGame.MatchStatsExporter_TA]\nPort=49123\n\n[Last]\nB=2\n')
  assert.equal(added.text, '[Other]\nA=1\n\n[TAGame.MatchStatsExporter_TA]\nPort=49123\nPacketSendRate=4\n\n[Last]\nB=2\n')
  assert.equal(enableRocketLeagueStats('').text, '[TAGame.MatchStatsExporter_TA]\nPacketSendRate=4')

  const split = createJsonStreamSplitter()
  assert.deepEqual(split('{"Event":"A","Data":{"Name":"a}{\\"b"}}{"Ev'), [{ Event: 'A', Data: { Name: 'a}{"b' } }])
  assert.deepEqual(split('ent":"B","Data":{}}\n{bad}{"Event":"C"}'), [{ Event: 'B', Data: {} }, { Event: 'C' }])

  const rocket = createRocketLeagueTracker()
  const state = (blue: number, orange: number) => ({ Event: 'UpdateState', Data: {
    MatchGuid: 'm1',
    Players: [
      { Name: 'Des', Shortcut: 1, TeamNum: 0, Goals: 2, Assists: 1, Saves: 3, Score: 520 },
      { Name: 'Rival', Shortcut: 2, TeamNum: 1, Goals: 2, Assists: 0, Saves: 1, Score: 400 },
    ],
    Game: { Teams: [{ Name: 'Blue', TeamNum: 0, Score: blue }, { Name: 'Orange', TeamNum: 1, Score: orange }],
      bOvertime: false, bHasTarget: true, Target: { Name: 'Des', Shortcut: 1, TeamNum: 0 } },
  } })
  assert.equal(rocket.feed({ Event: 'MatchCreated', Data: {} }, 1), null)
  assert.equal(rocket.feed(state(3, 2), 300_000), null)
  // Data sent as a string is tolerated.
  assert.equal(rocket.feed({ Event: 'UpdateState', Data: JSON.stringify(state(4, 2).Data) }, 412_000), null)
  const end = rocket.feed({ Event: 'MatchEnded', Data: { MatchGuid: 'm1', WinnerTeamNum: 0 } }, 412_000)
  assert.deepEqual(end, {
    game: 'Rocket League', result: 'win', score: { left: 4, right: 2, leftColor: TEAM_COLORS.blue, rightColor: TEAM_COLORS.orange }, meta: '',
    stats: [['2', 'Goals'], ['1', 'Assists'], ['3', 'Saves']], playedSec: 412,
  })
  assert.equal(rocket.feed({ Event: 'MatchEnded', Data: { WinnerTeamNum: 0 } }, 413_000), null)

  // No view target (spectating a replay, say): a scoreline but no result.
  const watched = createRocketLeagueTracker()
  const noTarget = state(1, 3)
  noTarget.Data.Game = { ...noTarget.Data.Game, bHasTarget: false, bOvertime: true }
  watched.feed(noTarget, 0)
  const neutral = watched.feed({ Event: 'MatchEnded', Data: { WinnerTeamNum: 1 } }, 1000)
  assert.equal(neutral?.result, null)
  assert.equal(neutral?.meta, 'Overtime')
  assert.deepEqual(neutral?.score, { left: 1, right: 3, leftColor: TEAM_COLORS.blue, rightColor: TEAM_COLORS.orange })
}

// ── Recap card ──
{
  assert.equal(formatPlayed(2468), '41:08')
  assert.equal(formatPlayed(4360), '1:12:40')
  assert.equal(formatPlayed(null), '')
  assert.equal(recapResultLabel({ result: null, fromMatch: false }), 'Session over')
  assert.equal(recapResultLabel({ result: null, fromMatch: true }), 'Match over')
  assert.equal(recapResultLabel({ result: 'draw', fromMatch: true }), 'Draw')

  const card: RecapCard = {
    game: '<img src=x onerror=alert(1)>', result: 'win', fromMatch: true, meta: 'A & B', stats: [['1/2/3', 'K/D/A']],
    playedSec: 61, clips: 2, marks: 1, clipUrl: 'flash-clip://local/C:/Videos/Flash/CS2/a "b".mp4',
  }
  const html = recapHtml('cobalt', '', card)
  assert.ok(!html.includes('<img src=x'), 'game name is escaped')
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(html.includes('A &amp; B'))
  assert.ok(html.includes('a &quot;b&quot;.mp4'))
  assert.ok(html.includes('#4D7CFE'), 'cobalt accent')
  assert.ok(html.includes('Total clips<small>1 mark</small></span><b>2</b>'))
  assert.ok(html.includes('A &amp; B · Played 1:01'), 'play time is a small secondary line')
  assert.ok(!html.includes('<span>Played</span>'), 'no duplicate play-time tile')
  assert.ok(html.includes('class="badge win"') && html.includes('>VICTORY<') === false)
  assert.ok(html.includes('<span>FLASH</span>'), 'wordmark when no logo is passed')
  assert.ok(html.includes('id="open"'))
  assert.ok(html.includes('muted autoplay loop'))

  const empty = recapHtml('blood', '', { ...card, game: 'Rainbow Six Siege', result: null, fromMatch: false, meta: '', stats: [], clips: 0, marks: 0, clipUrl: null, playedSec: 4360 })
  assert.ok(empty.includes('Game closed · Played 1:12:40'))
  assert.ok(empty.includes('Total clips</span><b>0</b>'), 'zero clips still shows the row')
  assert.ok(empty.includes('class="word ">Session over'))
  assert.ok(!empty.includes('class="badge'), 'no badge without a result')
  assert.ok(!empty.includes('id="open"'), 'nothing to open with no clips')
  assert.ok(!empty.includes('<video'))

  const rl = recapHtml('cobalt', '', { ...card, game: 'Rocket League', result: 'win', meta: '', stats: [['1', 'Goals'], ['0', 'Assists'], ['1', 'Saves']],
    score: { left: 2, right: 1, leftColor: '#3D8BFF', rightColor: '#FF8A2A' }, playedSec: 363, clips: 0, marks: 0, clipUrl: null }, 'data:image/png;base64,AAAA')
  assert.ok(rl.includes('<b style="color:#3D8BFF">2</b><i>–</i><b style="color:#FF8A2A">1</b>'))
  assert.ok(rl.includes('class="badge win" aria-hidden="true">W<'))
  assert.ok(rl.includes('Your last match · Rocket League'))
  assert.ok(rl.includes('<img src="data:image/png;base64,AAAA" alt=""><span>FLASH</span>'))
  assert.ok(rl.includes('>Played 6:03<'))
  const league = recapHtml('cobalt', '', { ...card, game: 'League of Legends', result: 'loss', score: null, meta: "Summoner's Rift · Ahri", clips: 0, clipUrl: null })
  assert.ok(league.includes('class="badge loss" aria-hidden="true">L<') && league.includes('class="word loss">Defeat'))

  const area = { x: 0, y: 0, width: 1920, height: 1040 }
  assert.deepEqual(recapBounds(area, 'top-right', null, 380), { width: RECAP_WIDTH, height: 380, x: 1920 - RECAP_WIDTH - 16, y: 16 })
  assert.deepEqual(recapBounds(area, 'top-right', 'top-left', 380).y, 16)
  assert.deepEqual(recapBounds(area, 'top-left', 'top-left', 380), { width: RECAP_WIDTH, height: 380, x: 16, y: 64 })
  assert.deepEqual(recapBounds(area, 'bottom-left', 'bottom-left', 380).y, 1040 - 380 - 16 - 48)
}

console.log('match watchers and recap card self-check passed')
