import { execFile, spawn } from 'node:child_process'
import { link, mkdtemp, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const missingTools = 'Upload Ready requires ffprobe and ffmpeg with libx264 in /usr/bin.'

export async function exportLinuxUpload(input: string, path: string, progress: (fraction: number) => void) {
  const { stdout } = await promisify(execFile)('/usr/bin/ffprobe', [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index:format=duration', '-of', 'json', input,
  ]).catch(error => {
    if (error.code === 'ENOENT') throw new Error(missingTools)
    throw error
  })
  const info = JSON.parse(stdout)
  const duration = Number(info.format?.duration)
  if (!(duration > 0 && Number.isFinite(duration))) throw new Error('Could not read clip duration')
  // Upload services generally play only one track. Include every recorded lane.
  const lanes = info.streams.length
  const audio = lanes > 1
    ? ['-filter_complex', Array.from({ length: lanes }, (_, i) => `[0:a:${i}]`).join('') +
      `amix=inputs=${lanes}:normalize=0,alimiter=latency=1[mix]`, '-map', '[mix]']
    : ['-map', '0:a:0?']
  const folder = await mkdtemp(join(dirname(path), '.upload-'))
  const temporary = join(folder, 'copy.tmp')
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/ffmpeg', [
        '-nostdin', '-v', 'error', '-xerror', '-progress', 'pipe:1', '-i', input,
        '-map', '0:v:0', ...audio,
        '-vf', 'hqdn3d=1.5:1.5:3:3,scale=3840:2160:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,' +
          'pad=3840:2160:(ow-iw)/2:(oh-ih)/2,setsar=1,unsharp=5:5:0.5',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '2', '-b:a', '320k', '-movflags', '+faststart', '-f', 'mp4', temporary,
      ], { stdio: ['ignore', 'pipe', 'pipe'] })
      let errors = ''
      child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2048) })
      createInterface({ input: child.stdout }).on('line', line => {
        const match = /^out_time_us=(\d+)$/.exec(line)
        if (match) progress(Math.min(1, Number(match[1]) / 1e6 / duration))
      })
      child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(missingTools) : error))
      child.on('close', code => {
        if (code === 0) resolve()
        else reject(new Error(errors.trim() || 'FFmpeg export failed'))
      })
    })
    const { size: bytes } = await stat(temporary)
    if (!bytes) throw new Error('FFmpeg produced an empty copy')
    // Publish only a finished file, without replacing a competing writer.
    await link(temporary, path)
    return { path, bytes, duration, width: 3840, height: 2160, codec: 'h264' }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
