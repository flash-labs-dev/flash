import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { voiceMatch } from '../shared/linuxFeatures'

// A separate process keeps microphone reads and model inference off Electron's
// main thread. Only final recognition results cross the pipe.
const listener = `
import sys, vosk, sounddevice as sd
model = vosk.Model(sys.argv[1])
rate = int(sd.query_devices(kind="input")["default_samplerate"])
recognizer = vosk.KaldiRecognizer(model, rate)
recognizer.SetWords(True)
with sd.RawInputStream(samplerate=rate, channels=1, dtype="int16") as stream:
    while True:
        data, overflow = stream.read(rate // 10)
        if recognizer.AcceptWaveform(bytes(data)):
            import json
            print(json.dumps(json.loads(recognizer.Result())), flush=True)
`

let child: ChildProcess | undefined
let failure = ''
const python = process.env.FLASH_VOSK_PYTHON || 'python3'
const model = process.env.FLASH_VOSK_MODEL || ''
export function linuxVoiceStatus() {
  const available = !!model && existsSync(join(model, 'am/final.mdl')) &&
    (!!child || spawnSync(python, ['-c', 'import vosk, sounddevice'], { timeout: 3000, stdio: 'ignore' }).status === 0)
  return { available, language: failure || 'English (offline Vosk)', error: available ? failure :
    'Install Python vosk and sounddevice and set FLASH_VOSK_MODEL to an English Vosk model directory.' }
}

export function stopLinuxVoice() {
  const previous = child
  child = undefined
  previous?.kill()
}

export function startLinuxVoice(phrases: string[], floor: number, cooldown: number, dispatch: (phrase: string, score: number) => void) {
  stopLinuxVoice()
  failure = ''
  if (!linuxVoiceStatus().available) return
  const worker = spawn(python, ['-c', listener, model], { stdio: ['ignore', 'pipe', 'ignore'] })
  child = worker
  let next = 0
  createInterface({ input: worker.stdout }).on('line', line => {
    if (child !== worker || Date.now() < next) return
    const match = voiceMatch(line, phrases, floor)
    if (!match) return
    next = Date.now() + cooldown
    dispatch(match.phrase, match.score)
  })
  const failed = () => {
    if (child !== worker) return
    child = undefined
    failure = 'Listener stopped. Check the Vosk model and default microphone.'
  }
  worker.once('error', failed)
  worker.once('close', failed)
}
