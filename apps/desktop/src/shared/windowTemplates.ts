import { getTheme, WINDOW_TOKENS } from './themes.ts'
import type { MatchResult, MatchScore } from './matchWatch.ts'

function style(theme: string, font: string) {
  const t = getTheme(theme)
  return `
    @font-face{font-family:Geist;src:url('${font}') format('woff2');font-weight:100 900;font-display:swap}
    *{margin:0;padding:0;box-sizing:border-box}
    body{font-family:Geist,system-ui,sans-serif;background:transparent;color:${t.fg};overflow:hidden}
    .surface{background:${t.bg};border:1px solid ${t.edge};border-radius:${WINDOW_TOKENS.popover}px}
    .label{font-size:11px;font-weight:600;letter-spacing:${WINDOW_TOKENS.tracking};text-transform:uppercase}
    .dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:${t.accent}}
    .dot.idle{background:${t.muted}}
    .dot.live{animation:pulse 1.6s ease-in-out infinite}
    @keyframes pulse{50%{opacity:.4}}
    @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  `
}

export function toastHtml(theme: string, font: string, durationSeconds: number) {
  const seconds = Math.max(0, Math.floor(durationSeconds))
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${style(theme, font)}
    .toast{height:72px;display:flex;align-items:center;gap:12px;padding:12px 18px;animation:enter .16s ease-out}
    h3{font-family:Geist,system-ui,sans-serif;font-size:26px;font-weight:600;line-height:.92;letter-spacing:-.005em;text-transform:uppercase;margin-bottom:7px}
    .label{font-size:10px;font-variant-numeric:tabular-nums}
    @keyframes enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  </style></head><body><div class="surface toast"><div><h3>Clip saved</h3><p class="label">${duration} saved to library</p></div></div></body></html>`
}

export function overlayHtml(theme: string, font: string) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${style(theme, font)}
    .pill{height:40px;display:flex;align-items:center;gap:9px;padding:10px 14px;opacity:0;transition:opacity .16s ease}
    .pill.on{opacity:1}
    .label{flex-shrink:0}
    .game{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  </style></head><body><div class="surface pill" id="pill"><div class="dot" id="dot"></div><span class="label" id="label">REC</span><span class="game" id="game"></span></div>
    <script>window.setState = s => {
      document.getElementById('pill').className = 'surface pill' + (s.visible ? ' on' : '')
      document.getElementById('dot').className = 'dot ' + (s.recording || s.saving ? 'live' : 'idle')
      document.getElementById('label').textContent = s.saving ? 'SAVING' : s.recording ? 'REC' : 'IDLE'
      document.getElementById('game').textContent = s.game || ''
    }</script></body></html>`
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string)

// "Is this a game?" with Yes and No, nothing to type. The window cannot take
// focus; the page reports the answer through its title, which main reads.
export function gameQuestionHtml(theme: string, font: string, name: string, exe: string) {
  const t = getTheme(theme)
  const detail = name.toLowerCase() === exe.toLowerCase() ? '' : `<p class="exe">${escapeHtml(exe)}</p>`
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${style(theme, font)}
    .card{height:116px;display:flex;flex-direction:column;justify-content:space-between;padding:14px 16px;animation:enter .16s ease-out}
    .name{font-size:14px;font-weight:600;margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .exe{font-size:11px;color:${t.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .row{display:flex;gap:8px;justify-content:flex-end}
    button{font:inherit;font-size:12px;font-weight:600;padding:6px 16px;border-radius:6px;cursor:pointer;border:1px solid ${t.edge};background:transparent;color:${t.fg}}
    button.yes{background:${t.accent};border-color:${t.accent};color:${t.bg}}
    @keyframes enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  </style></head><body><div class="surface card"><div><p class="label">Is this a game?</p><p class="name">${escapeHtml(name)}</p>${detail}</div>
    <div class="row"><button onclick="document.title='game:no'">No</button><button class="yes" onclick="document.title='game:yes'">Yes</button></div></div></body></html>`
}

export function cornerBounds(area: { x: number; y: number; width: number; height: number }, position: string, width: number, height: number) {
  const pad = 16
  return { width, height,
    x: position.endsWith('right') ? area.x + area.width - width - pad : area.x + pad,
    y: position.startsWith('bottom') ? area.y + area.height - height - pad : area.y + pad,
  }
}

// ── End-of-match recap ───────────────────────────────────────────────────────

export const RECAP_WIDTH = 340
export const RECAP_SECONDS = 5
// Win has no theme token: every theme's accent already means "live", so a
// victory gets its own green rather than reading as a recording state.
const WIN = '#3DDC84'

export interface RecapCard {
  game: string
  result: MatchResult
  // Team-coloured scoreline (CS2, Rocket League); null when the game has none.
  score?: MatchScore | null
  // True when a watcher reported the end; false for the game-closed fallback.
  fromMatch: boolean
  meta: string
  stats: [string, string][]
  playedSec: number | null
  clips: number
  marks: number
  // flash-clip:// URL of the first clip of the match, looped muted.
  clipUrl: string | null
}

export function formatPlayed(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!))

export function recapResultLabel(card: Pick<RecapCard, 'result' | 'fromMatch'>) {
  return card.result === 'win' ? 'Victory' : card.result === 'loss' ? 'Defeat' : card.result === 'draw' ? 'Draw'
    : card.fromMatch ? 'Match over' : 'Session over'
}

// The card talks back through its title: "recap:open", "recap:dismiss" and
// "recap:done" (the timer ran out). The main process starts the timer with
// window.startRecap() once the window is sized and visible, so the 5 seconds
// are not spent loading. Hovering pauses it.
export function recapHtml(theme: string, font: string, card: RecapCard, logo = '') {
  const t = getTheme(theme)
  const played = formatPlayed(card.playedSec)
  const label = recapResultLabel(card)
  const badge = card.result === 'win' ? ['W', 'win'] : card.result === 'loss' ? ['L', 'loss'] : card.result === 'draw' ? ['D', 'draw'] : null
  const score = card.score
  // Medal-style hero: a filled W/L badge beside the big team-coloured score; games without a
  // scoreline (League, the game-closed fallback) show the result word instead.
  const hero = score
    ? `<div class="score" aria-label="${escapeHtml(`${label}, ${score.left} to ${score.right}`)}"><b style="color:${escapeHtml(score.leftColor)}">${score.left}</b><i>–</i><b style="color:${escapeHtml(score.rightColor)}">${score.right}</b></div>`
    : `<div class="word ${badge?.[1] ?? ''}">${escapeHtml(label)}</div>`
  const sub = [card.meta || (card.fromMatch ? '' : 'Game closed'), played ? `Played ${played}` : ''].filter(Boolean).join(' · ')
  const stats = card.stats.slice(0, 3)
  const marks = card.marks ? `<small>${card.marks} mark${card.marks === 1 ? '' : 's'}</small>` : ''
  const media = card.clips && card.clipUrl
    ? `<div class="clip"><video src="${escapeHtml(card.clipUrl)}" muted autoplay loop playsinline disablepictureinpicture></video>
        <div class="tag"><span class="chip live">Clip 1 of ${card.clips}</span><span class="chip">Muted</span></div></div>`
    : ''

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>recap</title><style>${style(theme, font)}
    .card{overflow:hidden;animation:enter .16s ease-out;text-align:center}
    .timer{height:3px;background:${t.field}}
    .timer i{display:block;height:100%;width:100%;background:${t.accent};transform-origin:left}
    .body{padding:14px 14px 14px}
    .logo{height:26px;display:flex;align-items:center;justify-content:center;gap:7px}
    .logo img{width:22px;height:22px;border-radius:6px}
    .logo span{font-size:15px;font-weight:800;letter-spacing:.26em;margin-right:-.26em}
    .kicker{margin-top:6px;color:${t.muted}}
    .hero{display:flex;align-items:center;justify-content:center;gap:12px;margin:10px 0 4px;min-height:52px}
    .badge{width:30px;height:30px;border-radius:7px;display:grid;place-items:center;font-size:16px;font-weight:800;flex-shrink:0}
    .badge.win{background:${WIN};color:#05200F}.badge.loss{background:${t.alert};color:#fff}.badge.draw{background:${t.muted};color:${t.bg}}
    .score{display:flex;align-items:center;gap:10px;font-size:46px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
    .score i{font-style:normal;font-size:30px;line-height:1;color:${t.muted};font-weight:400;transform:translateY(-2px)}
    .word{font-size:28px;font-weight:700;line-height:1;text-transform:uppercase;letter-spacing:-.005em}
    .word.win{color:${WIN}}.word.loss{color:${t.alert}}
    .sub{font-size:12px;color:${t.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:1em}
    .stats{display:grid;grid-template-columns:repeat(${Math.max(1, stats.length)},minmax(0,1fr));gap:6px;margin-top:12px}
    .stats div{background:${t.panel};border:1px solid ${t.edge};border-radius:${WINDOW_TOKENS.control}px;padding:8px 6px;min-width:0}
    .stats b{display:block;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .stats span{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:${t.muted}}
    .total{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;padding:9px 12px;background:${t.panel};border:1px solid ${t.edge};border-radius:${WINDOW_TOKENS.control}px;text-align:left}
    .total .label{color:${t.muted}}.total .label small{margin-left:8px;letter-spacing:.08em;opacity:.8}
    .total b{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
    .clip{position:relative;aspect-ratio:16/9;background:#000;overflow:hidden;border-radius:${WINDOW_TOKENS.control}px;margin-top:10px}
    .clip video{width:100%;height:100%;object-fit:cover;display:block}
    .tag{position:absolute;left:8px;bottom:8px;display:flex;gap:6px}
    .chip{font-size:10px;font-weight:600;letter-spacing:${WINDOW_TOKENS.tracking};text-transform:uppercase;background:${t.bg}d1;border:1px solid ${t.edge};border-radius:4px;padding:3px 6px}
    .chip.live::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:${t.accent};margin-right:5px;vertical-align:1px}
    .acts{display:flex;gap:8px;margin-top:12px}
    .acts button{flex:1;min-height:34px;border-radius:${WINDOW_TOKENS.control}px;font:500 13px Geist,system-ui,sans-serif;cursor:pointer;border:1px solid ${t.edge};background:${t.field};color:${t.fg}}
    .acts button:hover{background:${t.hover}}
    .acts .pri{background:${t.accent};border-color:${t.accent};color:${t.onAccent}}
    .acts .pri:hover{background:${t.accent};filter:brightness(1.1)}
    @keyframes enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  </style></head><body><div class="surface card" id="card" role="dialog" aria-label="Match recap">
    <div class="timer"><i id="bar"></i></div>
    <div class="body">
      <div class="logo">${logo ? `<img src="${escapeHtml(logo)}" alt="">` : ''}<span>FLASH</span></div>
      <div class="label kicker">Your last match · ${escapeHtml(card.game)}</div>
      <div class="hero">${badge ? `<span class="badge ${badge[1]}" aria-hidden="true">${badge[0]}</span>` : ''}${hero}</div>
      <div class="sub">${escapeHtml(sub)}</div>
      ${stats.length ? `<div class="stats">${stats.map(([value, name]) => `<div><b>${escapeHtml(value)}</b><span>${escapeHtml(name)}</span></div>`).join('')}</div>` : ''}
      <div class="total"><span class="label">Total clips${marks}</span><b>${card.clips}</b></div>
      ${media}
      <div class="acts">${card.clips ? '<button type="button" class="pri" id="open">Open in library</button>' : ''}<button type="button" id="dismiss">Dismiss</button></div>
    </div></div>
    <script>{
      const total = ${RECAP_SECONDS * 1000}, card = document.getElementById('card'), bar = document.getElementById('bar')
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches
      let left = total, last = 0, hover = false, timer = 0, done = false
      const finish = action => { if (done) return; done = true; clearInterval(timer); document.title = 'recap:' + action }
      card.addEventListener('mouseenter', () => { hover = true })
      card.addEventListener('mouseleave', () => { hover = false; last = performance.now() })
      document.getElementById('dismiss').onclick = () => finish('dismiss')
      const open = document.getElementById('open')
      if (open) open.onclick = () => finish('open')
      window.startRecap = () => {
        last = performance.now()
        timer = setInterval(() => {
          const now = performance.now()
          if (!hover) left -= now - last
          last = now
          if (!still) bar.style.transform = 'scaleX(' + Math.max(0, left / total) + ')'
          if (left <= 0) finish('done')
        }, 50)
      }
    }</script></body></html>`
}

// The recap has its own corner. Sharing the REC pill's corner stacks it under
// the pill (or above it, in a bottom corner) instead of covering it.
export function recapBounds(area: { x: number; y: number; width: number; height: number },
  position: string, pillPosition: string | null, height: number) {
  const bounds = cornerBounds(area, position, RECAP_WIDTH, height)
  if (pillPosition === position) bounds.y += position.startsWith('bottom') ? -48 : 48
  return bounds
}
