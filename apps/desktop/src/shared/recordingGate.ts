import { looksLikeUnknownGame, type CandidateProcess, type InstallFolder } from './gameReport.ts'

export const GAME_EXIT_GRACE_MS = 60_000

export function recordingCandidate(process: CandidateProcess | undefined, focus: {
  linux?: boolean; fullscreen: boolean; ownPid: number; known: (exe: string) => boolean; folder: (path: string) => InstallFolder | null
}): boolean {
  return !!process && focus.fullscreen && looksLikeUnknownGame(process, focus)
}

// The game a saved clip is filed under. While the exit grace runs, the buffer
// still holds footage of the game that just closed, so the clip keeps its name.
export function clipGame(game: string | null, closedGame: string | null, stopAt: number | null): string | null {
  return game ?? (stopAt !== null ? closedGame : null)
}

export function decideRecordingGate(input: {
  alwaysRecord: boolean; game: string | null; recording: boolean; manualOverride: boolean | null
  stopAt: number | null; now: number; immediateIdle?: boolean
}): { action: 'start' | 'stop' | null; stopAt: number | null } {
  if (input.manualOverride !== null) return { action: null, stopAt: null }
  if (input.alwaysRecord || input.game) return { action: input.recording ? null : 'start', stopAt: null }
  if (!input.recording) return { action: null, stopAt: null }
  if (input.immediateIdle) return { action: 'stop', stopAt: null }
  const stopAt = input.stopAt ?? input.now + GAME_EXIT_GRACE_MS
  return { action: input.now >= stopAt ? 'stop' : null, stopAt: input.now >= stopAt ? null : stopAt }
}
