import { getTheme, WINDOW_TOKENS } from './themes.ts'
import type { MatchResult } from './matchWatch.ts'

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
export function recapHtml(theme: string, font: string, card: RecapCard) {
  const t = getTheme(theme)
  const played = formatPlayed(card.playedSec)
  const saved = card.clips
    ? `${card.clips} clip${card.clips === 1 ? '' : 's'}${card.marks ? ` · ${card.marks} mark${card.marks === 1 ? '' : 's'}` : ''} saved`
    : ''
  const stats = card.stats.slice(0, 3).concat(played ? [[played, 'Played']] : [])
  const media = card.clips && card.clipUrl
    ? `<div class="clip"><video src="${escapeHtml(card.clipUrl)}" muted autoplay loop playsinline disablepictureinpicture></video>
        <div class="tag"><span class="chip live">Clip 1 of ${card.clips}</span><span class="chip">Muted</span></div></div>`
    : `<div class="empty"><div><b>${escapeHtml(played || '0:00')}</b>played, no clips this time</div></div>`
  const resultClass = card.result === 'win' ? 'win' : card.result === 'loss' ? 'loss' : ''
  const meta = card.meta || (card.fromMatch ? '' : 'Game closed')

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>recap</title><style>${style(theme, font)}
    .card{overflow:hidden;animation:enter .16s ease-out}
    .timer{height:3px;background:${t.field}}
    .timer i{display:block;height:100%;width:100%;background:${t.accent};transform-origin:left}
    .clip{position:relative;aspect-ratio:16/9;background:#000;overflow:hidden}
    .clip video{width:100%;height:100%;object-fit:cover;display:block}
    .tag{position:absolute;left:8px;bottom:8px;display:flex;gap:6px}
    .chip{font-size:10px;font-weight:600;letter-spacing:${WINDOW_TOKENS.tracking};text-transform:uppercase;background:${t.bg}d1;border:1px solid ${t.edge};border-radius:4px;padding:3px 6px}
    .chip.live::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:${t.accent};margin-right:5px;vertical-align:1px}
    .empty{display:grid;place-items:center;height:96px;background:${t.panel};color:${t.muted};font-size:13px;text-align:center;padding:12px}
    .empty b{display:block;color:${t.fg};font-size:22px;font-weight:600;letter-spacing:.02em;margin-bottom:2px;font-variant-numeric:tabular-nums}
    .body{padding:12px 14px 14px}
    .label{color:${t.muted}}
    .head{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
    .head .label:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .head .label:last-child{flex-shrink:0}
    .result{font-size:26px;font-weight:600;line-height:.92;text-transform:uppercase;letter-spacing:-.005em;margin:6px 0 4px}
    .result.win{color:${WIN}}.result.loss{color:${t.alert}}
    .meta{font-size:12px;color:${t.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:1em}
    .stats{display:grid;grid-template-columns:repeat(${Math.max(1, stats.length)},minmax(0,1fr));gap:1px;background:${t.edge};border:1px solid ${t.edge};border-radius:${WINDOW_TOKENS.control}px;overflow:hidden;margin-top:10px}
    .stats div{background:${t.panel};padding:7px 8px;min-width:0}
    .stats b{display:block;font-size:16px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .stats span{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:${t.muted}}
    .acts{display:flex;gap:8px;margin-top:12px}
    .acts button{flex:1;min-height:34px;border-radius:${WINDOW_TOKENS.control}px;font:500 13px Geist,system-ui,sans-serif;cursor:pointer;border:1px solid ${t.edge};background:${t.field};color:${t.fg}}
    .acts button:hover{background:${t.hover}}
    .acts .pri{background:${t.accent};border-color:${t.accent};color:${t.onAccent}}
    .acts .pri:hover{background:${t.accent};filter:brightness(1.1)}
    @keyframes enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  </style></head><body><div class="surface card" id="card" role="dialog" aria-label="Match recap">
    <div class="timer"><i id="bar"></i></div>${media}
    <div class="body">
      <div class="head"><span class="label">${escapeHtml(card.game)}</span><span class="label">${escapeHtml(saved)}</span></div>
      <div class="result ${resultClass}">${escapeHtml(recapResultLabel(card))}</div>
      <div class="meta">${escapeHtml(meta)}</div>
      ${card.stats.length ? `<div class="stats">${stats.map(([value, label]) => `<div><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`).join('')}</div>` : ''}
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
