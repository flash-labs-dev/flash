// Clips saved while no game is running belong to no game. They are filed
// under Desktop and get their own filter beside Starred instead of a game tab.
export const DESKTOP = 'Desktop'

// Older builds put these clips in an "Unknown" folder and wrote "Unknown" to
// their sidecars, so both read as Desktop in the library.
const NO_GAME = new Set(['', 'unknown', 'desktop'])

export function isDesktopGame(game: string | undefined | null): boolean {
  return NO_GAME.has((game ?? '').trim().toLowerCase())
}

// The group a clip shows under: its sidecar's game, else its folder's name.
export function clipGroup(sidecarGame: string | undefined, folderGame: string | undefined): string {
  if (sidecarGame && !isDesktopGame(sidecarGame)) return sidecarGame
  if (sidecarGame) return DESKTOP
  return isDesktopGame(folderGame) ? DESKTOP : folderGame!
}

// Game tabs come from real games only; Desktop clips are counted apart.
export function gameTabs(clips: { game: string }[]): { games: { name: string; count: number }[]; desktop: number } {
  const counts = new Map<string, number>()
  let desktop = 0
  for (const clip of clips) {
    if (clip.game === DESKTOP) desktop++
    else counts.set(clip.game, (counts.get(clip.game) ?? 0) + 1)
  }
  const games = Array.from(counts, ([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
  return { games, desktop }
}
