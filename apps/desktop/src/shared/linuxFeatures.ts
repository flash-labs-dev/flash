export function parseFocus(properties: string) {
  const foregroundPid = Number(/^_NET_WM_PID\(CARDINAL\) = (\d+)$/m.exec(properties)?.[1] ?? 0)
  return { foregroundPid, foregroundFullscreen: foregroundPid > 0 && /\b_NET_WM_STATE_FULLSCREEN\b/.test(properties) }
}

export function voiceMatch(line: string, phrases: string[], floor: number) {
  try {
    const { text, result } = JSON.parse(line)
    const phrase = phrases.find(p => p.toLowerCase() === text?.trim().toLowerCase())
    if (!phrase || !Array.isArray(result) || !result.length) return null
    const score = Math.min(...result.map(word => word.conf))
    return score >= floor && score <= 1 ? { phrase, score } : null
  } catch { return null }
}
