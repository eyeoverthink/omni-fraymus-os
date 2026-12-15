// Adapted from Fraymus Ultimate admin/tests/unit/render_video.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import {
  storyboard,
  renderVideo,
  cleanText,
  wrapText,
  filters,
  buildFfmpegArgs,
  verifyProbe,
  mediaName,
  newMediaName,
  ffmpegAvailable,
  FONT_CANDIDATES,
} from '../../tools/render_video.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const TMP = join(here, `.tmp-video-${process.pid}`)
before(() => mkdirSync(TMP, { recursive: true }))
after(() => rmSync(TMP, { recursive: true, force: true }))

/** A small RGB PNG (gradient), written with node:zlib. */
function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1)
    raw[row] = 0
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = Math.round((x * 255) / w)
      raw[row + 2 + x * 3] = Math.round((y * 255) / h)
      raw[row + 3 + x * 3] = 128
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** A mono 16-bit PCM WAV of a sine tone. */
function wav(seconds, rate = 16000) {
  const n = Math.round(seconds * rate)
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0, 'latin1')
  h.writeUInt32LE(36 + data.length, 4)
  h.write('WAVEfmt ', 8, 'latin1')
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36, 'latin1')
  h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

function mediaFolder(label) {
  const dir = join(TMP, label)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'shot1.png'), png(320, 180))
  writeFileSync(join(dir, 'voice.wav'), wav(1.5))
  return dir
}

const shot = { image: 'shot1.png', seconds: 6 }

test('storyboards accept bounded moves, the three sizes and local media names only', () => {
  assert.equal(storyboard({ shots: [shot], format: 'portrait' }).height, 1280)
  assert.deepEqual([storyboard({ shots: [shot] }).width, storyboard({ shots: [shot] }).height], [1280, 720])
  assert.deepEqual([storyboard({ shots: [shot], format: 'square' }).width, storyboard({ shots: [shot], format: 'square' }).height], [960, 960])
  const b = storyboard({ shots: [{ ...shot, motion: 'pan_right' }, { image: 'b.jpg', seconds: 10 }], audio: 'voice.wav' })
  assert.equal(b.duration, 16)
  assert.equal(b.shots[0].frames, 144)
  assert.equal(b.shots[1].motion, 'still')
  assert.equal(b.audio, 'voice.wav')
  for (const args of [
    { shots: [] },
    { shots: Array(7).fill({ ...shot, seconds: 1 }) },
    { shots: Array(6).fill(shot) }, // 36 s > 30 s
    { shots: [{ ...shot, seconds: 1.5 }] },
    { shots: [{ ...shot, seconds: 11 }] },
    { shots: [{ ...shot, seconds: 0 }] },
    { shots: [{ ...shot, motion: 'pan_left;movie=x' }] },
    { shots: [shot], format: 'constructor' },
    { shots: [shot], audio: 'shot1.png' },
    { shots: 'nope' },
    ...['../a.png', 'https://example.com/a.png', 'a.png.wav', 'clip.mp4', 'a.png?q=1', '/abs/a.png', 'C:\\a.png', 'a b.png', '.hidden.png', ''].map((image) => ({
      shots: [{ ...shot, image }],
    })),
  ])
    assert.throws(() => storyboard(args), undefined, JSON.stringify(args))
  assert.equal(mediaName('clip.mp4', 'image'), null)
  assert.match(newMediaName('mp4', new Date('2026-12-15T00:00:00Z')), /^20261215-[0-9a-f]{16}\.mp4$/)
})

test('blank audio counts as no audio; a non-WAV narration is refused with a clear message', () => {
  for (const audio of ['', '   ', null, undefined]) assert.equal(storyboard({ shots: [shot], audio }).audio, null)
  assert.throws(() => storyboard({ shots: [shot], audio: 'https://x/y.wav' }), /WAV in the media folder/)
  for (const bad of ['5f3d4e6a0c6b2', 'https://example.com/a.png', 'nope', '']) assert.throws(() => storyboard({ shots: [{ ...shot, image: bad }] }), /image/)
})

test('title and shot text are cleaned, capped and wrapped; they only ever reach ffmpeg through text files', () => {
  assert.equal(cleanText('  Hello\n\tFraymus\u0000  ', 80), 'Hello Fraymus')
  assert.equal(cleanText('x'.repeat(500), 80)?.length, 80)
  assert.equal(cleanText('   ', 80), undefined)
  assert.equal(cleanText(42, 80), undefined)
  assert.equal(wrapText('hello from Fraymus today', 12), 'hello from\nFraymus\ntoday')
  assert.equal(wrapText('abcdefghij', 4), 'abcd\nefgh\nij')
  const evil = "x':drawtext=text=%{pid};[y]"
  const board = storyboard({ shots: [{ ...shot, text: evil }], format: 'portrait', title: evil })
  assert.equal(board.title, evil)
  const over = { font: '.render-x/font.ttf', title: '.render-x/title.txt', shots: ['.render-x/shot0.txt'] }
  const g = filters(board, over)
  assert.ok(!g.includes('drawtext=text'), 'text must not be inlined')
  assert.ok(!g.includes(evil))
  assert.equal(g.match(/drawtext=/g)?.length, 2)
  assert.match(g, /expansion=none/)
  assert.match(g, /\[cat\];\[cat\]drawtext=.*\[out\]$/)
  assert.ok(!filters(board).includes('drawtext'))
  assert.throws(() => filters(board, { font: "/f/a'b.otf", title: '/t.txt', shots: [null] }), /Unsafe overlay path/)
  assert.throws(() => filters(board, { font: 'C:\\f.ttf', title: null, shots: ['x.txt'] }), /Unsafe overlay path/)
})

test('filter graph: centre crop, zoompan per move, hard cuts by concat, 24 fps', () => {
  const b = storyboard({ shots: ['still', 'push_in', 'pull_out', 'pan_left', 'pan_right'].map((motion) => ({ image: 'a.png', seconds: 2, motion })) })
  const g = filters(b)
  assert.match(g, /^\[0:v\]scale=2560:1440:force_original_aspect_ratio=increase,crop=2560:1440,/)
  assert.match(g, /zoompan=z='1':x='\(iw-iw\/zoom\)\*\(0\.5\)'/)
  assert.match(g, /zoompan=z='1\+0\.16\*on\/47'/)
  assert.match(g, /zoompan=z='1\.16-0\.16\*on\/47'/)
  assert.match(g, /x='\(iw-iw\/zoom\)\*\(1-on\/47\)'/)
  assert.match(g, /x='\(iw-iw\/zoom\)\*\(on\/47\)'/)
  assert.equal(g.match(/fps=24/g).length, 5)
  assert.match(g, /\[v0\]\[v1\]\[v2\]\[v3\]\[v4\]concat=n=5:v=1:a=0\[out\]$/)
})

test('ffmpeg arguments: file-only inputs with fixed demuxers, H.264, length, size cap; narration padded and mapped', () => {
  const silent = buildFfmpegArgs(storyboard({ shots: [{ image: 'a.png', seconds: 2 }, { image: 'b.jpg', seconds: 1 }] }), undefined, '.render-x/cut.mp4')
  assert.deepEqual(silent.slice(0, 15), ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'png_pipe', '-i', 'a.png', '-protocol_whitelist', 'file', '-f', 'jpeg_pipe', '-i', 'b.jpg'])
  const val = (a, f) => a[a.indexOf(f) + 1]
  assert.equal(val(silent, '-t'), '3')
  assert.equal(val(silent, '-c:v'), 'libx264')
  assert.equal(val(silent, '-fs'), '32000000')
  assert.equal(silent.at(-1), '.render-x/cut.mp4')
  assert.ok(!silent.includes('apad') && !silent.includes('aac'))
  const voiced = buildFfmpegArgs(storyboard({ shots: [{ image: 'a.webp', seconds: 2 }], audio: 'v.wav' }), undefined, 'o.mp4')
  assert.ok(voiced.includes('webp_pipe'))
  assert.deepEqual(voiced.slice(voiced.indexOf('-map', voiced.indexOf('[out]')), voiced.indexOf('-t')), ['-map', '1:a:0', '-c:a', 'aac', '-af', 'apad'])
  assert.ok(voiced.includes('wav'))
})

test('ffprobe verification: codec, size, exact frame count, AAC only with narration', () => {
  const b = storyboard({ shots: [{ image: 'a.png', seconds: 2 }] })
  const v = { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, nb_frames: '48' }
  assert.equal(verifyProbe({ streams: [v] }, b), null)
  assert.match(verifyProbe({ streams: [{ ...v, codec_name: 'hevc' }] }, b), /h264/)
  assert.match(verifyProbe({ streams: [{ ...v, width: 1279 }] }, b), /size/)
  assert.match(verifyProbe({ streams: [{ ...v, nb_frames: '47' }] }, b), /frames/)
  assert.match(verifyProbe({ streams: [v, { codec_type: 'audio', codec_name: 'aac' }] }, b), /unexpected audio/)
  const n = storyboard({ shots: [{ image: 'a.png', seconds: 2 }], audio: 'v.wav' })
  assert.equal(verifyProbe({ streams: [{ codec_type: 'audio', codec_name: 'aac' }, v] }, n), null, 'streams found by type, not position')
  assert.match(verifyProbe({ streams: [v, { codec_type: 'audio', codec_name: 'mp3' }] }, n), /AAC/)
  assert.match(verifyProbe({}, b), /missing/)
})

test('missing, oversized and non-file inputs are refused before FFmpeg runs', async () => {
  const dir = mediaFolder('inputs')
  const never = [process.execPath, '-e', 'process.exit(42)']
  const missing = await renderVideo({ shots: [{ image: 'gone.png', seconds: 1 }] }, { mediaDir: dir, ffmpegCommand: never, ffprobeCommand: never })
  assert.equal(missing.status, 'invalid')
  assert.match(missing.message, /not found/)
  writeFileSync(join(dir, 'huge.png'), Buffer.alloc(24 * 1024 * 1024 + 1))
  const huge = await renderVideo({ shots: [{ image: 'huge.png', seconds: 1 }] }, { mediaDir: dir, ffmpegCommand: never, ffprobeCommand: never })
  assert.match(huge.message, /oversized/)
  mkdirSync(join(dir, 'folder.png'))
  const folder = await renderVideo({ shots: [{ image: 'folder.png', seconds: 1 }] }, { mediaDir: dir, ffmpegCommand: never, ffprobeCommand: never })
  assert.match(folder.message, /Invalid/)
  assert.equal((await renderVideo({ shots: [shot] }, {})).status, 'invalid', 'mediaDir is required')
  const cancelled = await renderVideo({ shots: [{ image: 'shot1.png', seconds: 1 }] }, { mediaDir: dir, signal: AbortSignal.abort(), ffmpegCommand: never })
  assert.equal(cancelled.status, 'cancelled')
})

test('one encode at a time; a stuck FFmpeg is stopped by the timeout and leaves no work folder', async () => {
  const dir = mediaFolder('busy')
  const fake = join(TMP, 'slow-ffmpeg.mjs')
  writeFileSync(fake, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(TMP, 'ffmpeg-argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n')\nsetTimeout(() => process.exit(1), 5000)\n`)
  const slow = [process.execPath, fake]
  const fontFile = join(TMP, 'stand-in.ttf') // never parsed: the fake FFmpeg only logs its arguments
  writeFileSync(fontFile, 'not a real font')
  const first = renderVideo({ shots: [{ image: 'shot1.png', seconds: 1, text: "it's 100% ok; [x]" }], title: 'T' }, { mediaDir: dir, ffmpegCommand: slow, ffprobeCommand: slow, timeoutMs: 1500, fontFile })
  const second = await renderVideo({ shots: [{ image: 'shot1.png', seconds: 1 }] }, { mediaDir: dir, ffmpegCommand: slow, ffprobeCommand: slow })
  assert.equal(second.status, 'busy')
  const t0 = Date.now()
  const r = await first
  assert.equal(r.status, 'error', JSON.stringify(r))
  assert.match(r.message, /timed out/)
  assert.ok(Date.now() - t0 < 4500, 'stopped well before the fake FFmpeg would exit')
  const argv = JSON.parse(readFileSync(join(TMP, 'ffmpeg-argv.log'), 'utf8').trim().split('\n')[0])
  assert.ok(!argv.join(' ').includes('100%'), 'caption text is not on the command line')
  assert.match(argv[argv.indexOf('-filter_complex') + 1], /textfile=\.render-[A-Za-z0-9]+\/shot0\.txt:expansion=none/)
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.render-')), [])
  const after = await renderVideo({ shots: [{ image: 'gone.png', seconds: 1 }] }, { mediaDir: dir })
  assert.equal(after.status, 'invalid', 'the busy flag was released')
})

test('FFmpeg missing is reported as unavailable', async () => {
  const dir = mediaFolder('nobin')
  const r = await renderVideo({ shots: [{ image: 'shot1.png', seconds: 1 }] }, { mediaDir: dir, ffmpegCommand: [join(TMP, 'no-such-ffmpeg')], ffprobeCommand: [join(TMP, 'no-such-ffprobe')] })
  assert.equal(r.status, 'unavailable')
})

// ---------------------------------------------------------------------------------------------------------------
// Real FFmpeg (skipped with a reason when ffmpeg/ffprobe are not installed)
// ---------------------------------------------------------------------------------------------------------------

const hasFfmpeg = await ffmpegAvailable()
const noFfmpeg = hasFfmpeg ? false : 'FFmpeg/ffprobe not installed (ffmpeg -version failed)'

test('FFmpeg: a verified narrated two-shot cut, a silent portrait clip, too-long narration refused', { skip: noFfmpeg, timeout: 300_000 }, async () => {
  const dir = mediaFolder('real')
  const shots = ['push_in', 'pan_left'].map((motion) => ({ image: 'shot1.png', motion, seconds: 1 }))
  const short = await renderVideo({ shots: shots.slice(0, 1), audio: 'voice.wav' }, { mediaDir: dir })
  assert.equal(short.status, 'invalid')
  assert.match(short.message, /at least 2 seconds/)
  for (const [args, size] of [
    [{ shots, audio: 'voice.wav' }, [1280, 720]],
    [{ shots: shots.slice(0, 1), format: 'portrait' }, [720, 1280]],
    [{ shots: [{ image: 'shot1.png', seconds: 1, motion: 'pull_out' }], format: 'square', audio: '' }, [960, 960]],
  ]) {
    const r = await renderVideo(args, { mediaDir: dir })
    assert.equal(r.ok, true, r.message)
    assert.deepEqual([r.width, r.height], size)
    assert.equal(r.fps, 24)
    assert.match(r.name, /^\d{8}-[0-9a-f]{16}\.mp4$/)
    const bytes = readFileSync(r.path)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), r.sha256)
    assert.equal(bytes.length, r.bytes)
    const probe = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,nb_frames', '-of', 'json', r.path], { encoding: 'utf8', windowsHide: true })
    )
    const types = probe.streams.map((s) => `${s.codec_type}:${s.codec_name}`).sort()
    assert.deepEqual(types, args.audio ? ['audio:aac', 'video:h264'] : ['video:h264'])
    assert.equal(Number(probe.streams.find((s) => s.codec_type === 'video').nb_frames), r.duration * 24)
  }
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.render-')), [], 'work folders removed')
})

const font = await (async () => {
  const { lstat } = await import('node:fs/promises')
  for (const f of FONT_CANDIDATES) if (await lstat(f).then((s) => s.isFile(), () => false)) return f
  return null
})()

test('FFmpeg: title and captions are drawn (the frames differ from the plain render)', { skip: noFfmpeg || (!font && 'no font from FONT_CANDIDATES is installed'), timeout: 300_000 }, async () => {
  const dir = mediaFolder('captions')
  const base = { shots: [{ image: 'shot1.png', seconds: 1 }], format: 'portrait' }
  const texted = await renderVideo({ ...base, shots: [{ ...base.shots[0], text: "hello from 'Fraymus': 100% [ok]; x" }], title: 'Omni Fraymus' }, { mediaDir: dir })
  assert.equal(texted.ok, true, texted.message)
  const plain = await renderVideo(base, { mediaDir: dir })
  assert.equal(plain.ok, true, plain.message)
  assert.notEqual(texted.sha256, plain.sha256)
})
