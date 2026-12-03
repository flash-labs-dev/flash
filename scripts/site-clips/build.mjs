#!/usr/bin/env node
// Builds the clip footage for apps/site from sources.json.
//
//   node scripts/site-clips/build.mjs --scan halo            contact sheets for one source (or several ids)
//   node scripts/site-clips/build.mjs --scan halo --from 300 --to 360 --step 1
//   node scripts/site-clips/build.mjs                        every tile with a start, the hero reel, credits
//   node scripts/site-clips/build.mjs --only halo,sf6        just those tiles (and credits)
//   node scripts/site-clips/build.mjs --credits              only rewrite credits.html and clips/SOURCES.md (offline)
//
// Needs ffmpeg with https support on PATH, or its path in FFMPEG. Contact sheets go to the OS temp folder.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const site = path.join(root, 'apps', 'site');
const clipsDir = path.join(site, 'clips');
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'sources.json'), 'utf8'));
const UA = 'flash-site-clip-builder/1.0 (https://github.com/flash-labs-dev/flash)';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const TILE = { w: 640, h: 360, len: 4, crf: 24 };
const HERO = { w: 1280, h: 720, crf: 31 };

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const byId = new Map(manifest.tiles.map((t) => [t.id, t]));

function die(msg) { console.error(`\n${msg}`); process.exit(1); }

function ffmpeg(list, label) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...list], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.error) die(`Could not run ffmpeg (${r.error.code}). Put ffmpeg on PATH or set FFMPEG to its full path.`);
  if (r.status !== 0) die(`ffmpeg failed while making ${label}.`);
}

function checkFfmpeg() {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-protocols'], { encoding: 'utf8' });
  if (r.error) die(`ffmpeg was not found. Put it on PATH or set FFMPEG to its full path. Nothing was changed.`);
  if (!/\bhttps\b/.test(r.stdout || '')) die('This ffmpeg build has no https input support.');
}

async function commons(title) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.search = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', titles: `File:${title}`,
    prop: 'imageinfo|videoinfo', iiprop: 'url|size|extmetadata', viprop: 'derivatives',
  }).toString();
  const res = await fetch(u, { headers: { 'User-Agent': UA } });
  if (!res.ok) die(`Commons API returned ${res.status} for ${title}.`);
  const page = (await res.json()).query?.pages?.[0];
  if (!page || page.missing) die(`Commons has no file named "${title}".`);
  const info = page.imageinfo?.[0] || {};
  const meta = info.extmetadata || {};
  const strip = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  const derivatives = (page.videoinfo?.[0]?.derivatives || [])
    .filter((d) => d.src && d.height && /webm|mp4/.test(d.type || ''))
    .sort((a, b) => a.height - b.height);
  return {
    licence: strip(meta.LicenseShortName?.value),
    artist: strip(meta.Artist?.value),
    duration: info.duration || page.videoinfo?.[0]?.duration || null,
    original: info.url,
    pick(maxHeight, minHeight = 0) {
      const ok = derivatives.filter((d) => d.height <= maxHeight && d.height >= minHeight);
      const d = maxHeight <= 400 ? ok[0] : ok[ok.length - 1];
      return d ? d.src : info.url;
    },
  };
}

async function verified(src) {
  const c = await commons(src.commons);
  if (!manifest.licences.includes(c.licence)) die(`${src.id}: Commons now lists "${c.licence}", which is not an allowed licence. Leave this clip out.`);
  if (c.licence !== src.licence) console.warn(`${src.id}: licence in sources.json is "${src.licence}" but Commons says "${c.licence}". Update sources.json.`);
  if (src.author && c.artist && !c.artist.toLowerCase().includes(src.author.toLowerCase())) console.warn(`${src.id}: Commons credits "${c.artist}"; sources.json says "${src.author}". Check the credit.`);
  return c;
}

async function scan(ids) {
  checkFfmpeg();
  const out = path.join(os.tmpdir(), 'flash-site-clips');
  fs.mkdirSync(out, { recursive: true });
  for (const id of ids) {
    const src = byId.get(id) || die(`No tile "${id}" in sources.json.`);
    const c = await verified(src);
    const from = Number(value('--from') || 0);
    const to = value('--to') ? Number(value('--to')) : null;
    const span = (to ?? c.duration ?? 120) - from;
    const step = Number(value('--step') || Math.max(1, Math.round(span / 72)));
    const base = path.join(out, `${id}-${from}`);
    for (const f of fs.readdirSync(out)) if (f.startsWith(`${id}-${from}-`)) fs.rmSync(path.join(out, f));
    const input = ['-user_agent', UA, ...(from ? ['-ss', String(from)] : []), '-i', c.pick(400, 300), ...(to ? ['-t', String(to - from)] : [])];
    ffmpeg([...input, '-an', '-vf', `fps=1/${step},scale=320:-2,tile=6x6:padding=2`, '-q:v', '4', `${base}-%02d.jpg`], `${id} contact sheet`);
    const sheets = fs.readdirSync(out).filter((f) => f.startsWith(`${id}-${from}-`)).sort();
    console.log(`\n${src.game} (${id}), ${c.duration ? Math.round(c.duration) + ' s long' : 'length unknown'}, licence ${c.licence}`);
    sheets.forEach((f, n) => {
      const t0 = from + n * 36 * step;
      console.log(`  ${path.join(out, f)}  cells left to right, top to bottom: ${t0}s, ${t0 + step}s, ... (every ${step}s)`);
    });
  }
}

function credits() {
  const used = new Set([...manifest.tiles.map((t) => t.id)]);
  const licenceUrl = {
    'CC BY 3.0': 'https://creativecommons.org/licenses/by/3.0/',
    'CC BY-SA 3.0 de': 'https://creativecommons.org/licenses/by-sa/3.0/de/deed.en',
  };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const commonsUrl = (t) => `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(t.replace(/ /g, '_'))}`;
  const rows = manifest.tiles.filter((t) => used.has(t.id)).sort((a, b) => a.game.localeCompare(b.game)).map((t) => {
    const yt = t.youtube ? ` · <a href="https://www.youtube.com/watch?v=${esc(t.youtube)}">original upload</a>` : '';
    return `<li><b>${esc(t.game)}</b><span>${esc(t.author)} · <a href="${commonsUrl(t.commons)}">${esc(t.commons.replace(/\.webm$/, '').trim())}</a>${yt}</span><span><a href="${licenceUrl[t.licence]}">${esc(t.licence)}</a> · trimmed, scaled, re-encoded, audio removed${/SA/.test(t.licence) ? '; this cut is shared under the same licence' : ''}</span></li>`;
  });
  const own = manifest.own.map((o) => `<li><b>${esc(o.game)}</b><span>Recorded with Flash by the Flash team.</span><span>All rights reserved.</span></li>`);
  const tpl = fs.readFileSync(path.join(here, 'credits.template.html'), 'utf8');
  fs.writeFileSync(path.join(site, 'credits.html'), tpl.replace('<!--ROWS-->', [...rows, ...own].join('\n')));

  const md = [
    '# Clip sources',
    '',
    'Generated by `scripts/site-clips/build.mjs` from `scripts/site-clips/sources.json`. Every file here is either the Flash team\'s own recording or a short cut of an official upload under the licence listed. The public credit page is `credits.html`.',
    '',
    '| File | Game | Source on Wikimedia Commons | Author | Licence | Start (s) | Length (s) |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...manifest.tiles.map((t) => `| ${t.id}.mp4 | ${t.game} | [${t.commons}](${commonsUrl(t.commons)}) | ${t.author} | ${t.licence} | ${t.start ?? 'not cut yet'} | ${TILE.len} |`),
    ...manifest.own.map((o) => `| ${o.id}.mp4 | ${o.game} | own recording | Flash team | all rights reserved | | |`),
    `| hero.mp4 | ${manifest.hero.map((h) => byId.get(h.id).game).join(', ')} | segments of the sources above | | | ${manifest.hero.map((h) => h.start ?? '?').join(', ')} | ${manifest.hero.map((h) => h.length).join(' + ')} |`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(clipsDir, 'SOURCES.md'), md);
  console.log('Wrote apps/site/credits.html and apps/site/clips/SOURCES.md');
}

const vf = (w, h) => `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},fps=30,format=yuv420p`;
const x264 = (crf) => ['-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', String(crf), '-profile:v', 'high', '-movflags', '+faststart'];

async function tile(src) {
  const c = await verified(src);
  const out = path.join(clipsDir, `${src.id}.mp4`);
  ffmpeg(['-user_agent', UA, '-ss', String(src.start), '-i', c.pick(1080, 480), '-t', String(TILE.len), '-vf', vf(TILE.w, TILE.h), ...x264(TILE.crf), out], `${src.id}.mp4`);
  ffmpeg(['-ss', String(src.poster ?? 0), '-i', out, '-frames:v', '1', '-q:v', '3', path.join(clipsDir, `${src.id}.jpg`)], `${src.id}.jpg`);
  console.log(`  ${src.id}.mp4  ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
}

async function hero() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-hero-'));
  const parts = [];
  for (const [n, seg] of manifest.hero.entries()) {
    const src = byId.get(seg.id) || die(`Hero segment ${seg.id} is not a tile in sources.json.`);
    if (seg.start == null) die(`Hero segment ${seg.id} has no start yet.`);
    const c = await verified(src);
    const part = path.join(tmp, `${n}.mp4`);
    ffmpeg(['-user_agent', UA, '-ss', String(seg.start), '-i', c.pick(1080, 720), '-t', String(seg.length), '-vf', vf(HERO.w, HERO.h), ...x264(HERO.crf), part], `hero segment ${seg.id}`);
    parts.push(part);
  }
  const list = path.join(tmp, 'list.txt');
  fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  const out = path.join(clipsDir, 'hero.mp4');
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out], 'hero.mp4');
  ffmpeg(['-i', out, '-frames:v', '1', '-q:v', '3', path.join(clipsDir, 'hero.jpg')], 'hero.jpg');
  fs.rmSync(tmp, { recursive: true, force: true });
  const cuts = manifest.hero.reduce((a, h) => [...a, a[a.length - 1] + h.length], [0]).slice(0, -1);
  console.log(`  hero.mp4  ${(fs.statSync(out).size / 1024).toFixed(0)} KB. Cuts at ${cuts.join(', ')} s; index.html's data-cuts must match.`);
}

if (flag('--credits')) {
  credits();
} else if (flag('--scan')) {
  const ids = args.slice(args.indexOf('--scan') + 1).filter((a) => !a.startsWith('--') && !/^\d/.test(a));
  if (!ids.length) die('Name at least one tile id after --scan.');
  await scan(ids);
} else {
  checkFfmpeg();
  const only = value('--only')?.split(',');
  const todo = manifest.tiles.filter((t) => (!only || only.includes(t.id)));
  const missing = todo.filter((t) => t.start == null).map((t) => t.id);
  if (missing.length) console.warn(`No start yet, skipped: ${missing.join(', ')}`);
  for (const t of todo.filter((t) => t.start != null)) await tile(t);
  if (!only) await hero();
  credits();
}
