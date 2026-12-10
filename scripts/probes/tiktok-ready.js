// Run with FLASH_TEST_SOURCE and FLASH_TEST_OUTPUT set to real clip paths.
const capture = require('../../packages/flash-capture/build/Release/flash_capture.node')
const start = Date.now()
capture.exportClip(process.env.FLASH_TEST_SOURCE, process.env.FLASH_TEST_OUTPUT,
  { maxBytes: Number.MAX_SAFE_INTEGER, tiktokReady: true, codec: process.env.FLASH_TEST_CODEC || 'auto',
    onProgress: fraction => {
      const percent = Math.round(fraction * 100)
      if (percent % 10 === 0) console.log(`progress ${percent}%`)
    } })
  .then(result => console.log(JSON.stringify({ ...result, elapsedSeconds: (Date.now() - start) / 1000 })))
  .catch(error => { console.error(error); process.exitCode = 1 })
