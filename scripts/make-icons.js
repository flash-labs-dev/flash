// Renders one app icon per theme, as PNG (tray/window) and ICO (shortcuts).
// Uses the Electron already installed for the app — no image library.
//
//   pnpm --filter @flash/desktop exec electron ../../scripts/make-icons.js
//
// Output: assets/icons/<theme>.png (512) and assets/icons/<theme>.ico
const { app, BrowserWindow, nativeImage } = require('electron')
const { writeFileSync, mkdirSync } = require('fs')
const { join } = require('path')

const THEMES = {
  blood:       { top: '#9A0000', bg: '#0C0607', glow: '#260000', accent: '#C1121F' },
  ultraviolet: { top: '#4B1D82', bg: '#09060F', glow: '#241539', accent: '#B45CFF' },
  cobalt:      { top: '#1C3C99', bg: '#070910', glow: '#101F3D', accent: '#4D7CFE' },
  fuchsia:     { top: '#8A1650', bg: '#0D0710', glow: '#330F26', accent: '#FF4FA3' },
  indigo:      { top: '#2F2A8C', bg: '#080814', glow: '#191740', accent: '#7C74FF' },
  bone:        { top: '#55545C', bg: '#0A0A0C', glow: '#232327', accent: '#EDE9F5' },
}

const SIZE = 512
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]

// The F bolt, same shape as the Linux app and Discord. White on the theme colour.
const page = ({ top, glow, bg }) => `<html><head><style>
  html,body{margin:0;padding:0;width:${SIZE}px;height:${SIZE}px;overflow:hidden;background:transparent}
  svg{display:block}
</style></head><body>
<svg width="${SIZE}" height="${SIZE}" viewBox="0 0 1024 1024">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="${top}"/><stop offset=".5" stop-color="${glow}"/><stop offset="1" stop-color="${bg}"/>
  </linearGradient></defs>
  <rect width="1024" height="1024" rx="230" fill="url(#bg)"/>
  <polygon transform="translate(-48,-23)" points="380,250 820,250 790,350 480,350 462,430 700,430 480,820 520,560 320,560"
    fill="#fff" stroke="#fff" stroke-width="26" stroke-linejoin="round"/>
</svg></body></html>`
// ICO is a 6-byte header, one 16-byte directory entry per image, then the image
// payloads. Vista+ accepts PNG payloads directly, so no BMP encoding needed.
function buildIco(pngs) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)          // reserved
  header.writeUInt16LE(1, 2)          // type: icon
  header.writeUInt16LE(pngs.length, 4)

  const entries = []
  let offset = 6 + pngs.length * 16
  for (const { size, data } of pngs) {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(size >= 256 ? 0 : size, 0)  // 0 means 256
    entry.writeUInt8(size >= 256 ? 0 : size, 1)
    entry.writeUInt8(0, 2)            // palette count
    entry.writeUInt8(0, 3)            // reserved
    entry.writeUInt16LE(1, 4)         // colour planes
    entry.writeUInt16LE(32, 6)        // bits per pixel
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    entries.push(entry)
    offset += data.length
  }
  return Buffer.concat([header, ...entries, ...pngs.map(p => p.data)])
}

app.on('ready', async () => {
  const outDir = join(__dirname, '..', 'assets', 'icons')
  mkdirSync(outDir, { recursive: true })
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true })

  for (const [name, colors] of Object.entries(THEMES)) {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page(colors)))
    const full = await win.webContents.capturePage()
    writeFileSync(join(outDir, `${name}.png`), full.toPNG())
    const pngs = ICO_SIZES.map(size => ({ size, data: full.resize({ width: size, height: size }).toPNG() }))
    writeFileSync(join(outDir, `${name}.ico`), buildIco(pngs))
    console.log(`${name}: png 512, ico ${ICO_SIZES.join('/')}`)
  }
  app.exit(0)
})
