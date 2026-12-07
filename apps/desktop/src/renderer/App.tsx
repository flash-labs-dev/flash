import { usePlaybackVisibility } from './usePlaybackVisibility'
import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { DEFAULT_THEME } from '../shared/themes'
import { DEFAULT_AUDIO_LANES, DEFAULT_AUDIO_TRACKS } from '../shared/audioLanes'
import { clipUrl, matchesQuery } from '../shared/editor'
import { rangeCutoff, type ClipTimeRange } from '../shared/clipTime'
import { gameTabs } from '../shared/desktopClips'
import type { AutostartState } from '../preload/preload'
import { clearSelection, selectRange, toggleSelection } from '../shared/selection'
import { SelectionBar } from './SelectionBar'
import { FeedView } from './FeedView'
import { retainThumbnails } from './thumbnails'
import { microphoneError } from '../shared/microphoneError'
import { LibraryView, sortClips, type SortOrder } from './LibraryView'
import type { CaptureHealth, Display, Settings, VoiceStatus } from './SettingsView'
import { SharedClipView, type SharedClipLink } from './SharedClipView'
import {
  type Clip, type ConfirmRequest, ConfirmDialog, DialogFrame, StickmanIcon, formatBytes,
} from './ui'

/* THESIS: one clip owns the window and the next is one flick away; Flash
   refuses the dark-dashboard card grid every clipper ships.
   OWN-WORLD: near-black ground, white outlined glyphs, a soft bottom scrim,
   Geist capitals for titles and tracked small caps for labels,
   and the theme accent only on live or engaged state.
   STORY: open Flash, the newest moment is already playing; flick through,
   star the keepers, edit or export one, find the rest in the library.
   FIRST VIEWPORT: the latest clip full-bleed; game and huge title low-left
   with Edit / Grab frame / Export; action rail right; transport along the
   bottom edge; title bar floating over the top scrim.
   FORM: full-bleed vertical media feed (challenger, chosen by the owner),
   seed f314f4ea.
   FINISH: unreviewed and undocumented is unfinished; this build ends with the
   finish review, the verdict, and DESIGN.md */

type View = 'Feed' | 'Library' | 'Settings' | 'Shared'
const Editor = lazy(() => import('./Editor'))
const SettingsView = lazy(() => import('./SettingsView').then(module => ({ default: module.SettingsView })))
const FeedbackDialog = lazy(() => import('./FeedbackDialog').then(module => ({ default: module.FeedbackDialog })))
const VIEWS = ['Feed', 'Library', 'Settings'] as const
// Shown names. "Feed" is the screen's form, but to a person it promises a
// social feed, and Flash has no account and posts nothing.
const VIEW_LABELS: Record<(typeof VIEWS)[number], string> = { Feed: 'Watch', Library: 'Library', Settings: 'Settings' }

function ShortcutsDialog({ settings, onClose }: { settings: Settings; onClose: () => void }) {
  const shortcuts = [
    ['Save clip', settings.hotkey],
    ['Save short clip', settings.hotkeyShort],
    ['Take screenshot', settings.screenshotHotkey],
    ['Mark moment', settings.markHotkey],
    ['Next / previous clip', '↓ / ↑ or J / K'],
    ['Play / pause', 'Space'],
    ['Open library from Watch', 'Escape'],
    ['Search library', '/'],
    ['Select all in library', 'Ctrl+A'],
    ['Set editor in / out', '[ / ]'],
    ['Show shortcuts', '?'],
  ]
  return <DialogFrame label="Keyboard shortcuts" onBackdrop={onClose} width={440}>
    <h2 className="display" style={{ fontSize: 30, color: 'var(--fg)', marginBottom: 20 }}>Keyboard shortcuts</h2>
    <div style={{ display: 'grid', gap: 12 }}>
      {shortcuts.map(([label, key]) => <div key={label} className="flex items-center justify-between gap-4">
        <span style={{ fontSize: 13, color: 'var(--muted)' }}>{label}</span>
        <span className="keycap" style={{ color: 'var(--fg)', flexShrink: 0 }}>{key || 'Unset'}</span>
      </div>)}
    </div>
    <div className="flex justify-end" style={{ marginTop: 24 }}>
      <button onClick={onClose} className="btn">Close</button>
    </div>
  </DialogFrame>
}

// ── Window Controls ───────────────────────────────────────────────────────────

// Drawn in React rather than via Electron's titleBarOverlay, which paints native
// buttons on top of whatever the app puts in its own top-right corner.
function WindowButton({ label, onClick, path, danger }: { label: string; onClick: () => void; path: string; danger?: boolean }) {
  return (
    <button aria-label={label} title={label} onClick={onClick}
      className="w-12 h-full flex items-center justify-center transition-colors"
      style={{ color: 'var(--muted)' }}
      onMouseEnter={e => {
        e.currentTarget.style.background = danger ? 'var(--alert)' : 'var(--glass)'
        e.currentTarget.style.color = danger ? 'white' : 'var(--fg)'
      }}
      onMouseLeave={e => {
        e.currentTarget.style.background = 'transparent'
        e.currentTarget.style.color = 'var(--muted)'
      }}>
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
        <path d={path} />
      </svg>
    </button>
  )
}

function WindowControls() {
  return (
    <div className="flex items-stretch self-stretch titlebar-no-drag" style={{ marginRight: -20 }}>
      <WindowButton label="Minimize" onClick={() => window.flash?.minimize()} path="M0 5h10" />
      <WindowButton label="Maximize" onClick={() => window.flash?.maximize()} path="M0.5 0.5h9v9h-9z" />
      <WindowButton label="Close to tray" onClick={() => window.flash?.close()} path="M0.5 0.5l9 9M9.5 0.5l-9 9" danger />
    </div>
  )
}

// ── Title bar ─────────────────────────────────────────────────────────────────

function TitleBar({ view, setView, overMedia, isRecording, onToggleRecording, detectedGame, captureAvailable, hotkey, saveState, onFeedback }: {
  onFeedback: () => void
  view: View
  setView: (view: View) => void
  overMedia: boolean
  isRecording: boolean
  onToggleRecording: () => void
  detectedGame: string | null
  captureAvailable: boolean
  hotkey: string
  saveState: { saving: boolean; error?: string }
}) {
  return (
    <header className="absolute inset-x-0 top-0 z-30 flex items-center titlebar-drag"
      style={{
        height: 48, padding: '0 20px',
        background: overMedia ? 'transparent' : 'var(--bg)',
        borderBottom: overMedia ? '1px solid transparent' : '1px solid var(--edge-soft)',
      }}>
      <div className="flex items-center gap-2 titlebar-no-drag" style={{ marginRight: 36 }}>
        <span style={{ color: 'var(--accent)', display: 'flex' }}><StickmanIcon size={20} /></span>
        <span className="display" style={{ fontSize: 21, color: 'var(--fg)', letterSpacing: '0.04em' }}>Flash</span>
      </div>

      <nav aria-label="Main" className="flex items-center gap-6 titlebar-no-drag">
        {VIEWS.map(name => (
          <button key={name} className="tab" aria-current={view === name ? 'page' : undefined}
            onClick={() => setView(name)}
            style={overMedia && view !== name ? { color: 'color-mix(in srgb, var(--fg) 62%, transparent)' } : undefined}>
            {VIEW_LABELS[name]}
          </button>
        ))}
      </nav>

      <button onClick={onFeedback} className="caps transition-colors titlebar-no-drag"
        title="Tell us what's broken or what you want. We read every message."
        style={{
          marginLeft: 28, height: 28, padding: '0 14px', borderRadius: 999, cursor: 'pointer',
          color: 'var(--fg)', border: '1px solid var(--accent-line)', background: 'var(--accent-wash)',
        }}>
        Feedback
      </button>

      <div className="ml-auto flex items-center gap-4 titlebar-no-drag">
        {saveState.saving && (
          <span role="status" className="flex items-center gap-2 caps" style={{ color: 'var(--fg)' }}>
            <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 99, background: 'var(--accent)', animation: 'pulse-red 0.8s ease-in-out infinite' }} />
            Saving clip
          </span>
        )}
        {saveState.error && !saveState.saving && (
          <span role="alert" title={saveState.error}
            style={{ fontSize: 12, color: 'var(--alert)', maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {saveState.error}
          </span>
        )}

        {detectedGame && (
          <span className="flex items-center gap-2 caps" style={{ color: 'var(--muted)' }} title="Game Flash is watching">
            <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 99, background: 'var(--fg)' }} />
            {detectedGame}
          </span>
        )}

        <button onClick={onToggleRecording} disabled={!captureAvailable}
          className="flex items-center gap-2 caps transition-colors"
          aria-pressed={isRecording}
          title={captureAvailable ? (isRecording ? 'Replay buffer is running. Click to stop.' : 'Start the replay buffer') : 'Capture engine unavailable'}
          style={{
            height: 28, padding: '0 12px', borderRadius: 999,
            color: isRecording ? 'var(--fg)' : 'var(--muted)',
            border: `1px solid ${isRecording ? 'var(--accent-line)' : 'var(--line)'}`,
            background: isRecording ? 'var(--accent-wash)' : 'transparent',
            cursor: captureAvailable ? 'pointer' : 'not-allowed',
            opacity: captureAvailable ? 1 : 0.5,
          }}>
          <span aria-hidden="true" style={{
            width: 8, height: 8, borderRadius: 99,
            background: isRecording ? 'var(--accent)' : 'transparent',
            border: isRecording ? 'none' : '1.5px solid var(--muted)',
            animation: isRecording ? 'pulse-red 1.6s ease-in-out infinite' : 'none',
          }} />
          {isRecording ? 'Rec' : 'Idle'}
        </button>

        <span className="keycap" title="Clip hotkey">{hotkey || 'Unset'}</span>

        <WindowControls />
      </div>
    </header>
  )
}

// ── Root App ──────────────────────────────────────────────────────────────────

export default function App() {
  usePlaybackVisibility()
  const [view, setView] = useState<View>('Feed')
  const [sharedClip, setSharedClip] = useState<SharedClipLink | null>(null)
  const [gameFilter, setGameFilter] = useState('All')
  const [starredOnly, setStarredOnly] = useState(false)
  const [tagFilter, setTagFilter] = useState('')
  const [clipQuery, setClipQuery] = useState('')
  const [dateRange, setDateRange] = useState<ClipTimeRange>('any')
  const [filterNow, setFilterNow] = useState(() => Date.now())
  const [sort, setSort] = useState<SortOrder>('Recent')
  const [feedPath, setFeedPath] = useState('')
  const [editingClip, setEditingClip] = useState<Clip | null>(null)
  useEffect(() => {
    window.flash?.setEditorClip(editingClip?.filePath ?? null)
    return () => window.flash?.setEditorClip(null)
  }, [editingClip?.filePath])
  useEffect(() => {
    const refreshNow = () => setFilterNow(Date.now())
    window.addEventListener('focus', refreshNow)
    // Also every minute, so "Today" rolls over at midnight while the window stays focused.
    const timer = window.setInterval(refreshNow, 60_000)
    return () => { window.removeEventListener('focus', refreshNow); window.clearInterval(timer) }
  }, [])
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [update, setUpdate] = useState<{ status: 'idle' | 'downloading' | 'ready'; version?: string }>({ status: 'idle' })
  // By version: the 4-hourly check re-announces the same update, a newer one should show.
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(null)
  const [feedbackSent, setFeedbackSent] = useState(false)
  const [isRecording, setIsRecording] = useState(false)
  const [detectedGame, setDetectedGame] = useState<string | null>(null)
  const [clips, setClips] = useState<Clip[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const selectionAnchor = useRef<string | null>(null)
  const [storage, setStorage] = useState({ used: 0, clips: 0 })
  const [settings, setSettings] = useState<Settings>({
    clipsFolder: '', theme: DEFAULT_THEME, hotkey: 'F8', hotkeyShort: 'Shift+F8', screenshotHotkey: 'F9', markHotkey: '',
    shortClipSeconds: 15, displayId: 0, overlay: true, overlayPosition: 'top-left', recap: true, alwaysRecord: false, recapPosition: 'top-right',
    voiceEnabled: false, voicePhrase: '', voiceRawFloor: 0.5, voiceCooldownMs: 3000,
    quality: '1080p 60fps', bufferLength: 30,
    audioCapture: true, audioTracks: DEFAULT_AUDIO_TRACKS, audioLanes: DEFAULT_AUDIO_LANES, micDeviceId: '', autoSave: true, notifications: true, autoDeleteDays: 0,
    perGame: {}, gameReports: false, sendLogs: false,
  })
  const settingsRef = useRef(settings)
  const settingsSave = useRef<Promise<void>>(Promise.resolve())
  const settingsRevision = useRef(0)
  const [encoder, setEncoder] = useState('none')
  const [captureBackend, setCaptureBackend] = useState('unknown')
  const [captureAvailable, setCaptureAvailable] = useState(false)
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (shortcutsOpen && event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        setShortcutsOpen(false)
        return
      }
      if (event.key !== '?' || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
          shortcutsOpen || document.querySelector('[role="dialog"], [data-hotkey-listening="true"]')) return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable)) return
      event.preventDefault()
      setShortcutsOpen(true)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [shortcutsOpen])
  const [autostart, setAutostart] = useState<AutostartState>(
    { enabled: false, managedByWindows: false, supported: false })
  // Re-read every time Settings is opened. Windows can have been changed
  // underneath us since the app started - Task Manager's Startup tab is one
  // click away - and a toggle showing a cached answer is a toggle that lies.
  useEffect(() => {
    if (view === 'Settings') window.flash?.getAutostart().then(setAutostart)
  }, [view])

  const toggleAutostart = useCallback(async () => {
    const next = await window.flash?.setAutostart(!autostart.enabled)
    if (next) setAutostart(next)
  }, [autostart.enabled])

  // Every configured key, so a secondary hotkey lost to another app is visible in
  // Settings instead of looking fine and doing nothing.
  const [hotkeysRegistered, setHotkeysRegistered] = useState(
    { hotkey: '', clip: true, short: true, screenshot: true, mark: false })
  const [health, setHealth] = useState<CaptureHealth | null>(null)
  const [learnedGames, setLearnedGames] = useState<Record<string, string>>({})
  // A Yes to "Is this a game?" teaches Flash a game while Settings is closed.
  useEffect(() => {
    if (view === 'Settings') window.flash?.getLearnedGames().then(setLearnedGames)
  }, [view])
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>({
    available: false,
    language: '',
    error: 'Checking voice activation…',
  })

  // Poll only while Settings is open — a background timer for a panel nobody is
  // looking at is exactly the kind of idle cost this app exists to avoid.
  const settingsPollBusy = useRef(false)
  useEffect(() => {
    if (view !== 'Settings' || !window.flash) return
    let cancelled = false
    const read = async () => {
      // A hidden window shows nothing, so skip the IPC until it is visible again.
      if (document.hidden || settingsPollBusy.current) return
      settingsPollBusy.current = true
      try {
        let captureStatus: any = null
        try {
          captureStatus = await window.flash!.capture.getStatus()
        } catch (error) {
          console.error('Could not read capture status', error)
        }
        const voice = await window.flash!.getVoiceStatus().catch(error => {
          console.error('Could not read voice status', error)
          return null
        })
        if (cancelled) return
        if (voice) setVoiceStatus(voice)
        if (!captureStatus) {
          setHealth({ healthy: false, fps: 0, buffered: 0, error: 'Capture unavailable' })
          return
        }
        const s: any = captureStatus
        setHealth({
          healthy: s.captureHealthy !== false && s.recording !== false,
          fps: s.lastIntervalMs > 0 ? 1000 / s.lastIntervalMs : 0,
          buffered: s.bufferSeconds ?? 0,
          audioMode: s.audioMode,
          error: s.captureError,
          audioError: microphoneError(s.audioError, settingsRef.current.audioCapture && settingsRef.current.audioTracks.mic),
        })
        if (s.encoder) setEncoder(s.encoder)
        if (s.captureBackend) setCaptureBackend(s.captureBackend)
      } catch (error) {
        console.error('Could not read capture status', error)
        if (!cancelled) setHealth({ healthy: false, fps: 0, buffered: 0, error: 'Capture unavailable' })
      } finally {
        settingsPollBusy.current = false
      }
    }
    read()
    const timer = setInterval(read, 2000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [view])
  const [displays, setDisplays] = useState<Display[]>([])
  // A monitor can be plugged in or removed while Flash sits in the tray, so
  // re-read the list whenever the Settings panel opens.
  useEffect(() => {
    if (view !== 'Settings') return
    window.flash?.capture?.listDisplays?.()?.then(setDisplays)
  }, [view])
  const [saveState, setSaveState] = useState<{ saving: boolean; error?: string }>({ saving: false })

  // The theme is a data attribute on <html>; index.css keys every palette off it.
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme
  }, [settings.theme])

  // Save errors are transient — clear them rather than leaving a stale banner.
  useEffect(() => {
    if (!saveState.error) return
    const timer = setTimeout(() => setSaveState(s => ({ ...s, error: undefined })), 6000)
    return () => clearTimeout(timer)
  }, [saveState.error])

  const refreshClipsRequest = useRef(0)
  const refreshClips = useCallback(async () => {
    if (!window.flash) return
    const requestId = ++refreshClipsRequest.current
    try {
      const [clipList, storageInfo] = await Promise.all([
        window.flash.getClips(),
        window.flash.getStorage(),
      ])
      if (requestId !== refreshClipsRequest.current) return
      retainThumbnails(clipList)
      setClips(clipList)
      setStorage(storageInfo)
    } catch (error) {
      console.error('Could not refresh clips', error)
    }
  }, [])

  // Build game list from actual clips. Clips taken with no game open are
  // counted apart and get the Desktop filter instead of a game tab.
  const { games, desktop: desktopCount } = gameTabs(clips)

  const allGames = clips.length > 0 ? [{ name: 'All', count: clips.length }, ...games] : []
  const allTags = useMemo(() => {
    const byKey = new Map<string, string>()
    for (const clip of clips) for (const tag of clip.tags) {
      const key = tag.toLocaleLowerCase()
      if (!byKey.has(key)) byKey.set(key, tag)
    }
    return Array.from(byKey.values()).sort((a, b) => a.localeCompare(b))
  }, [clips])
  // The last clip carrying the filtered tag can lose it; do not leave a filter with no option.
  useEffect(() => {
    if (tagFilter && !allTags.some(tag => tag.toLocaleLowerCase() === tagFilter)) setTagFilter('')
  }, [allTags, tagFilter])

  // One list drives both the feed and the library, so the clip after this one
  // in the feed is the tile after it in the grid.
  const shownClips = useMemo(() => {
    const byGame = gameFilter === 'All' ? clips : clips.filter(c => c.game === gameFilter)
    const byStar = starredOnly ? byGame.filter(c => c.starred) : byGame
    const byTag = tagFilter ? byStar.filter(c => c.tags.some(tag => tag.toLocaleLowerCase() === tagFilter)) : byStar
    const byQuery = clipQuery ? byTag.filter(clip => matchesQuery(clip, clipQuery)) : byTag
    const cutoff = rangeCutoff(dateRange, filterNow)
    const byDate = cutoff === null ? byQuery : byQuery.filter(clip => clip.createdAt > 0 && clip.createdAt >= cutoff)
    return sortClips(byDate, sort)
  }, [clips, gameFilter, starredOnly, tagFilter, clipQuery, dateRange, filterNow, sort])
  const filtered = gameFilter !== 'All' || starredOnly || tagFilter !== '' || clipQuery !== '' || dateRange !== 'any'
  const filterLabel = [
    gameFilter === 'All' ? 'All games' : gameFilter,
    starredOnly ? 'Starred' : '',
    tagFilter ? `Tag: ${allTags.find(tag => tag.toLocaleLowerCase() === tagFilter) ?? tagFilter}` : '',
    clipQuery ? `“${clipQuery}”` : '',
    dateRange === 'any' ? '' : dateRange === 'today' ? 'Today' : dateRange === '7days' ? 'Last 7 days' : 'Last 30 days',
  ].filter(Boolean).join(' · ')
  const selectedClips = useMemo(() => clips.filter(clip => selectedIds.has(clip.id)), [clips, selectedIds])

  const clearFilters = useCallback(() => {
    setGameFilter('All'); setStarredOnly(false); setTagFilter(''); setClipQuery(''); setDateRange('any')
  }, [])

  const clearSelected = useCallback(() => {
    selectionAnchor.current = null
    setSelectedIds(clearSelection())
  }, [])

  const toggleSelected = useCallback((id: string) => {
    selectionAnchor.current = id
    setSelectedIds(selected => toggleSelection(selected, id))
  }, [])

  const selectDisplayedRange = useCallback((displayedIds: readonly string[], targetId: string) => {
    const previousAnchor = selectionAnchor.current
    const anchor = previousAnchor && displayedIds.includes(previousAnchor) ? previousAnchor : targetId
    if (anchor !== previousAnchor) selectionAnchor.current = anchor
    setSelectedIds(selected => selectRange(selected, displayedIds, anchor, targetId))
  }, [])

  const selectAllDisplayed = useCallback((displayedIds: readonly string[]) => {
    selectionAnchor.current = displayedIds[0] ?? null
    setSelectedIds(new Set(displayedIds))
  }, [])

  // A rename, delete or move changes IDs because IDs are paths. Drop only the
  // stale entries; filtering the grid does not discard a deliberate selection.
  useEffect(() => {
    const liveIds = new Set(clips.map(clip => clip.id))
    if (selectionAnchor.current && !liveIds.has(selectionAnchor.current)) selectionAnchor.current = null
    setSelectedIds(selected => {
      const next = new Set([...selected].filter(id => liveIds.has(id)))
      return next.size === selected.size ? selected : next
    })
  }, [clips])

  const updateSettings = useCallback((change: Partial<Settings> | ((current: Settings) => Partial<Settings>)) => {
    if (!window.flash) return
    const partial = typeof change === 'function' ? change(settingsRef.current) : change
    settingsRef.current = { ...settingsRef.current, ...partial }
    setSettings(settingsRef.current)
    const revision = ++settingsRevision.current
    settingsSave.current = settingsSave.current.then(async () => {
      try {
        const updated = await window.flash!.setSettings(partial)
        if (revision === settingsRevision.current) {
          settingsRef.current = updated
          setSettings(updated)
        }
        if (partial.clipsFolder) refreshClips()
        // A rebind can fail if another program already owns the key.
        if (partial.hotkey !== undefined || partial.hotkeyShort !== undefined || partial.screenshotHotkey !== undefined || partial.markHotkey !== undefined) {
          setHotkeysRegistered(await window.flash!.getHotkeyStatus())
        }
        if (partial.voiceEnabled !== undefined || partial.voicePhrase !== undefined
          || partial.voiceRawFloor !== undefined || partial.voiceCooldownMs !== undefined) {
          setVoiceStatus(await window.flash!.getVoiceStatus())
          // The speech engine now applies changes in the background.
          setTimeout(() => { void window.flash!.getVoiceStatus().then(setVoiceStatus) }, 2000)
        }
      } catch (error) {
        console.error('Could not save settings', error)
        if (revision === settingsRevision.current) {
          try {
            const actual = await window.flash!.getSettings()
            if (revision === settingsRevision.current) {
              settingsRef.current = actual
              setSettings(actual)
            }
          } catch (readError) {
            console.error('Could not reload settings', readError)
          }
        }
      }
    })
  }, [refreshClips])

  // Confirmation lives here so the feed and the library get the same dialog
  // without either of them knowing it exists.
  const deleteClip = useCallback((clip: Clip) => {
    setConfirmRequest({
      title: 'Delete this clip?',
      body: `"${clip.title}" (${clip.game}, ${formatBytes(clip.size)}) will be permanently deleted from disk.`,
      confirmLabel: 'Delete',
      destructive: true,
      onConfirm: async () => {
        const result = await window.flash?.deleteClip(clip.filePath)
        // A failed delete used to be silent and the clip just stayed put.
        if (result?.error) setSaveState(state => ({ ...state, error: result.error! }))
        else if (!result?.deleted) setSaveState(state => ({ ...state, error: `Could not delete "${clip.title}". It may be open in another program.` }))
        refreshClips()
      },
    })
  }, [refreshClips])

  const deleteSelection = useCallback(() => {
    const selection = [...selectedClips]
    const count = selection.length
    if (!count) return
    const itemWord = count === 1 ? 'item' : 'items'
    const size = selection.reduce((total, clip) => total + clip.size, 0)
    // Filtering keeps the selection, so say when some of it is off screen.
    const shownIds = new Set(shownClips.map(clip => clip.id))
    const hidden = selection.filter(clip => !shownIds.has(clip.id)).length
    const hiddenNote = hidden ? ` ${hidden} of them ${hidden === 1 ? 'is' : 'are'} hidden by the current filters.` : ''
    setConfirmRequest({
      title: `Delete ${count} ${itemWord}?`,
      body: `${count} selected ${itemWord} (${formatBytes(size)}) will be permanently deleted from disk.${hiddenNote}`,
      confirmLabel: 'Delete',
      destructive: true,
      onConfirm: async () => {
        const results = await Promise.allSettled(selection.map(clip => window.flash?.deleteClip(clip.filePath)))
        const failed = results.filter(result => result.status === 'rejected' || !result.value?.deleted)
        if (failed.length) {
          const reason = failed
            .map(result => result.status === 'fulfilled' ? result.value?.error : undefined)
            .find((message): message is string => !!message)
          setSaveState(state => ({ ...state, error: reason || `Could not delete ${failed.length} of ${count} ${itemWord}.` }))
        } else {
          clearSelected()
        }
        // Refresh drops deleted IDs from the selection; failed ones stay for a retry.
        await refreshClips()
      },
    })
  }, [clearSelected, refreshClips, selectedClips, shownClips])

  // Written to the clip's sidecar, so the answer survives a settings reset and
  // travels with the file. The list is updated optimistically because the round
  // trip is a small file write and a flicker on a star is worse than a stale one.
  const starClip = useCallback(async (clip: Clip) => {
    const next = !clip.starred
    setClips(current => current.map(c => c.filePath === clip.filePath ? { ...c, starred: next } : c))
    const result = await window.flash?.setClipStarred(clip.filePath, next)
    if (!result || result.error) {
      setClips(current => current.map(c => c.filePath === clip.filePath ? { ...c, starred: clip.starred } : c))
      setSaveState(state => ({ ...state, error: result?.error ?? 'Could not update the star' }))
    }
  }, [])

  const setClipTags = useCallback(async (clip: Clip, tags: string[]): Promise<string | null> => {
    if (!window.flash) return 'Tagging is unavailable'
    const result = await window.flash.setClipTags(clip.filePath, tags)
    if (result.error || !result.tags) return result.error ?? 'Could not update tags'
    setClips(current => current.map(c => c.filePath === clip.filePath ? { ...c, tags: result.tags! } : c))
    return null
  }, [])

  const renameClip = useCallback(async (clip: Clip, name: string) => {
    if (!window.flash) return 'Rename is unavailable'
    const result = await window.flash.renameClip(clip.filePath, name)
    if (result.error) return result.error
    await refreshClips()
    return null
  }, [refreshClips])

  const toggleRecording = useCallback(async () => {
    if (!window.flash) return
    try {
      if (isRecording) await window.flash.capture.stopReplayBuffer()
      else if (!await window.flash.capture.startReplayBuffer()) {
        setSaveState(state => ({ ...state, error: 'Could not start the replay buffer' }))
      }
    } catch (error) {
      setSaveState(state => ({
        ...state,
        error: error instanceof Error ? error.message : 'Could not change the replay buffer',
      }))
    }
  }, [isRecording])

  // A freshly saved clip goes to the top of the feed, so the moment you just
  // kept is the one playing when you look over.
  const lastClipCount = useRef(0)
  useEffect(() => {
    if (clips.length > lastClipCount.current && lastClipCount.current > 0 && view === 'Feed' && sort === 'Recent' && !filtered) {
      const newest = shownClips[0]
      if (newest) setFeedPath(newest.filePath)
    }
    lastClipCount.current = clips.length
  }, [clips.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!window.flash) return

    const unsubscribe: (() => void)[] = []
    unsubscribe.push(window.flash.onRecordingState(setIsRecording))
    unsubscribe.push(window.flash.onNavigate((target: string) => setView(target === 'Settings' ? 'Settings' : target === 'Feed' ? 'Feed' : 'Library')))
    unsubscribe.push(window.flash.onShowGameClips((game: string) => {
      setStarredOnly(false); setTagFilter(''); setClipQuery(''); setDateRange('any')
      setGameFilter(game)
      setView('Library')
    }))
    window.flash.getRecordingState().then(setIsRecording)
    window.flash.getSettings().then(value => {
      if (settingsRevision.current === 0) {
        settingsRef.current = value
        setSettings(value)
      }
    })
    window.flash.getVoiceStatus().then(setVoiceStatus)
    window.flash.getHotkeyStatus().then(setHotkeysRegistered)
    window.flash.getAutostart().then(setAutostart)
    window.flash.capture?.listDisplays?.()?.then(setDisplays)
    unsubscribe.push(window.flash.capture.onSaveState(setSaveState))
    window.flash.getLearnedGames().then(setLearnedGames)
    window.flash.hasCaptureAddon().then(setCaptureAvailable)
    window.flash.capture?.getStatus?.()?.then(s => { setEncoder(s.encoder); if (s.captureBackend) setCaptureBackend(s.captureBackend) })
    unsubscribe.push(window.flash.onGameDetected(setDetectedGame))
    window.flash.getCurrentGame().then(setDetectedGame)
    unsubscribe.push(window.flash.onClipSavedRefresh(() => refreshClips()))
    unsubscribe.push(window.flash.onOpenSharedClip(link => {
      setSharedClip(link)
      setEditingClip(null)
      setView('Shared')
    }))
    window.flash.getUpdateState?.().then(setUpdate).catch(() => {})
    unsubscribe.push(window.flash.onUpdateState(setUpdate))

    // Served over flash-clip, not file://. A renderer page on
    // http://localhost:5173 cannot load file:// media, so in development the
    // sound silently never played - and the empty catch below hid it.
    unsubscribe.push(window.flash.onPlayClipSound((soundPath: string) => {
      const audio = new Audio(clipUrl(soundPath))
      audio.volume = 0.7
      audio.play().catch(error => console.warn('Could not play the clip sound', error))
    }))

    refreshClips()
    return () => { unsubscribe.forEach(remove => remove()) }
  }, [refreshClips])

  const emptyHint = !captureAvailable
    ? 'The capture engine is unavailable. Check that the native addon is built.'
    : isRecording
      ? <>Flash is holding the last {settings.bufferLength} seconds. {settings.hotkey ? <>Press <span className="keycap" style={{ color: 'var(--fg)' }}>{settings.hotkey}</span> in game to keep them.</> : 'Use Save clip to keep them.'}</>
      : <>Start the replay buffer from the Idle button above, then {settings.hotkey ? <>press <span className="keycap" style={{ color: 'var(--fg)' }}>{settings.hotkey}</span> in game.</> : 'use Save clip to keep a moment.'}</>

  return (
    <div className="relative" style={{ width: '100vw', height: '100vh', background: 'var(--bg)', overflow: 'hidden' }}>
      <TitleBar
        view={view} setView={next => { setSharedClip(null); setView(next) }} overMedia={view === 'Feed' && !editingClip}
        isRecording={isRecording} onToggleRecording={toggleRecording}
        detectedGame={detectedGame} captureAvailable={captureAvailable}
        hotkey={settings.hotkey} saveState={saveState}
        onFeedback={() => setFeedbackOpen(true)}
      />

      {update.status === 'ready' && (update.version ?? '') !== dismissedUpdate && (
        <div role="status" className="absolute flex items-center gap-3"
          style={{ zIndex: 40, right: 20, bottom: 20, padding: '10px 14px', borderRadius: 14, background: 'var(--surface, #16161a)', border: '1px solid var(--edge-soft)', boxShadow: '0 8px 30px rgba(0,0,0,0.4)' }}>
          <span style={{ fontSize: 13 }}>Update ready{update.version ? ` (${update.version})` : ''}</span>
          <button className="btn btn-sm" onClick={() => window.flash?.installUpdate()}>Restart to update</button>
          <button className="btn btn-sm btn-ghost" onClick={() => setDismissedUpdate(update.version ?? '')}>Later</button>
        </div>
      )}

      {/* The feed is unmounted while the editor is open, not just covered by
          it. Left mounted, its <video> keeps playing underneath and its key
          listener steals the arrow keys from the editor's own scrubbing. */}
      {view === 'Feed' && !editingClip && (
        <FeedView
          clips={shownClips}
          currentPath={feedPath}
          onPathChange={setFeedPath}
          filterLabel={filterLabel}
          filtered={filtered}
          onClearFilters={clearFilters}
          onOpenLibrary={() => setView('Library')}
          onDelete={deleteClip}
          onEdit={setEditingClip}
          onRename={renameClip}
          onStar={starClip}
          isRecording={isRecording} captureAvailable={captureAvailable}
          hotkey={settings.hotkey} bufferLength={settings.bufferLength}
          onToggleRecording={toggleRecording}
        />
      )}

      {/* Kept mounted while hidden so the scroll position survives a trip to
          the feed; hidden tiles fall out of view and release their decoders. */}
      <main className="absolute inset-0 flex flex-col grain" style={{ top: 48, display: view === 'Library' ? 'flex' : 'none' }}>
        <LibraryView
          clips={shownClips}
          games={allGames} gameFilter={gameFilter} setGameFilter={setGameFilter} desktopCount={desktopCount}
          starredOnly={starredOnly} setStarredOnly={setStarredOnly}
          starredCount={clips.filter(c => c.starred).length}
          allClips={clips} tags={allTags} tagFilter={tagFilter} setTagFilter={setTagFilter}
          sort={sort} setSort={setSort}
          dateRange={dateRange} setDateRange={range => { setDateRange(range); clearSelected() }}
          query={clipQuery} onQueryChange={setClipQuery}
          storage={storage} onOpenFolder={() => window.flash?.openClipsFolder()}
          shortcutsEnabled={view === 'Library' && editingClip === null}
          selectedIds={selectedIds}
          onToggleSelection={toggleSelected}
          onSelectRange={selectDisplayedRange}
          onSelectAll={selectAllDisplayed}
          onClearSelection={clearSelected}
          onOpenClip={clip => { setFeedPath(clip.filePath); setView('Feed') }}
          onDeleteClip={deleteClip}
          onStarClip={starClip}
          onSetTags={setClipTags}
          suspendThumbnails={editingClip !== null}
          emptyHint={emptyHint}
        />
        {selectedClips.length > 0 && (
          <SelectionBar
            items={selectedClips}
            games={games.map(game => game.name)}
            tags={allTags}
            onTagsChanged={updated => setClips(current => current.map(clip => {
              const tags = updated.get(clip.filePath)
              return tags ? { ...clip, tags } : clip
            }))}
            onClear={clearSelected}
            onDelete={deleteSelection}
            onRefresh={refreshClips}
            onConfirmShare={(count, onConfirm) => setConfirmRequest({
              title: `Share ${count} clips?`,
              body: `${count} selected clips will be uploaded. Their links are public and can be opened by anyone with a link.`,
              confirmLabel: 'Share',
              onConfirm,
            })}
          />
        )}
      </main>

      {view === 'Settings' && (
        <main className="absolute inset-0 flex flex-col" style={{ top: 48 }}>
          <Suspense fallback={null}><SettingsView
            previewClip={clips.filter(clip => clip.kind !== 'shot').sort((x, y) => y.createdAt - x.createdAt)[0]?.filePath}
            settings={settings} onChange={updateSettings} storage={storage} encoder={encoder}
            captureBackend={captureBackend}
            voiceStatus={voiceStatus}
            hotkeysRegistered={hotkeysRegistered} autostart={autostart} onToggleAutostart={toggleAutostart}
            displays={displays} health={health}
            learnedGames={learnedGames}
            onForgetGame={async exe => setLearnedGames(await window.flash!.forgetGame(exe))}
            onOpenFolder={() => window.flash?.openClipsFolder()}
            onPickFolder={async () => {
              try {
                const folder = await window.flash?.pickClipsFolder()
                if (folder) { ++settingsRevision.current; settingsRef.current = { ...settingsRef.current, clipsFolder: folder }; setSettings(settingsRef.current); refreshClips() }
              } catch (error) {
                setSaveState({ saving: false, error: error instanceof Error ? error.message : 'Could not change clips folder' })
              }
            }}
          /></Suspense>
        </main>
      )}

      {view === 'Shared' && sharedClip && <SharedClipView link={sharedClip} />}

      {editingClip && (
        <Suspense fallback={null}><Editor clip={editingClip} onClose={() => { setEditingClip(null); refreshClips() }} /></Suspense>
      )}
      {feedbackOpen && <Suspense fallback={null}><FeedbackDialog onClose={() => setFeedbackOpen(false)} onSent={() => {
        setFeedbackSent(true)
        setTimeout(() => setFeedbackSent(false), 4000)
      }} /></Suspense>}
      {feedbackSent && (
        <div role="status" className="fixed z-[110]"
          style={{
            right: 24, bottom: 24, padding: '12px 18px', borderRadius: 8, fontSize: 13, color: 'var(--fg)',
            background: 'var(--panel)', border: '1px solid var(--edge)', boxShadow: '0 12px 32px rgba(0,0,0,0.5)',
          }}>
          Feedback sent. Thank you!
        </div>
      )}
      {confirmRequest && (
        <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />
      )}
      {shortcutsOpen && <ShortcutsDialog settings={settings} onClose={() => setShortcutsOpen(false)} />}
    </div>
  )
}
