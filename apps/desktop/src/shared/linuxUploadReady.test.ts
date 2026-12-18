import { strict as assert } from 'node:assert'
import { promisify } from 'node:util'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { exportLinuxUpload } from '../main/linuxUploadReady.ts'
import { uploadReadyPath } from './uploadReady.ts'

test('Linux Upload Ready exports 4K H.264 with audio and protects existing copies', async t => {
  if (process.platform !== 'linux' || spawnSync('/usr/bin/ffprobe', ['-version']).status !== 0 ||
      !spawnSync('/usr/bin/ffmpeg', ['-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264'))
    return t.skip('Requires Linux, ffprobe and FFmpeg with libx264')
  const dir = mkdtempSync(join(tmpdir(), 'flash-upload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'test clip.mp4')
  const output = uploadReadyPath(input)
  execFileSync('/usr/bin/ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=10',
    '-f', 'lavfi', '-i', 'sine', '-t', '0.3', '-c:v', 'libx264', input], { stdio: 'inherit' })
  const progress: number[] = []
  const result = await exportLinuxUpload(input, output, value => progress.push(value))
  assert.ok(progress.some(value => value > 0 && value <= 1))
  assert.equal(result.bytes, statSync(output).size)
  const { stdout: probe } = await promisify(execFile)('/usr/bin/ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name,width,height', '-of', 'json', output], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(probe).streams, [
    { codec_name: 'h264', width: 3840, height: 2160 }, { codec_name: 'aac' },
  ])
  await assert.rejects(exportLinuxUpload(input, output, () => {}), { code: 'EEXIST' })
  assert.equal(readdirSync(dir).length, 2)
})
