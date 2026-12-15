// Adapted from Fraymus Ultimate admin/app/utils/agent_tools/render_video.ts and admin/app/utils/agent_media.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
/**
 * render_video: an MP4 cut from still images in the media folder, made by FFmpeg, checked by ffprobe.
 *
 * Limits (Fraymus'): 1-6 shots, 1-10 whole seconds each, 30 s total, 24 fps, three sizes (landscape 1280x720,
 * portrait 720x1280, square 960x960); each shot is still, push_in, pull_out, pan_left or pan_right over a centre
 * crop; hard cuts between shots. Title and captions are drawn with drawtext reading text files (expansion off), so
 * text never reaches the filter syntax. Narration (a WAV in the media folder) longer than the video is refused;
 * shorter narration is padded with silence. The result is verified (H.264, exact frame count, dimensions, AAC when
 * there is narration) before it is saved. One encode at a time; time, input size and output size are capped.
 *
 * No shell (execFile), no remote inputs, no arbitrary paths, no caller filter expressions. Inputs are bare file
 * names inside `mediaDir`. This module never decides approvals.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, extname } from 'node:path'

export const FORMATS = Object.freeze({ landscape: [1280, 720], portrait: [720, 1280], square: [960, 960] })
export const MOTIONS = Object.freeze(['still', 'push_in', 'pull_out', 'pan_left', 'pan_right'])
export const FPS = 24
export const MAX_SHOTS = 6
export const MAX_SHOT_SECONDS = 10
export const MAX_TOTAL_SECONDS = 30
export const MAX_INPUT_BYTES = 24 * 1024 * 1024
export const MAX_OUTPUT_BYTES = 32_000_000
export const RENDER_TIMEOUT_MS = 120_000
export const MAX_TITLE = 80
export const MAX_CAPTION = 120

export const MEDIA_TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', wav: 'audio/wav', mp4: 'video/mp4' })
/** Bare media file names: letters, digits, "_" and "-", one extension. No paths, no second dot. */
export const MEDIA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\.(png|jpg|webp|wav|mp4)$/

/** Fonts tried for title and captions, first one found wins (after an explicit fontFile). */
export const FONT_CANDIDATES = Object.freeze([
  '/usr/share/fonts/opentype/urw-base35/NimbusSans-Bold.otf',
  '/usr/share/fonts/truetype/noto/NotoSansMono-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
  'C:\\Windows\\Fonts\\segoeuib.ttf',
])

/** A media name of the right kind ('image' or 'audio'), or null. */
export function mediaName(value, kind) {
  if (typeof value !== 'string' || !MEDIA_NAME_RE.test(value)) return null
  const type = MEDIA_TYPES[value.split('.')[1]]
  return type.startsWith(kind + '/') ? value : null
}

/** A new output name: YYYYMMDD-<16 hex>.<ext>. */
export function newMediaName(ext, now = new Date()) {
  const day = now.toISOString().slice(0, 10).replaceAll('-', '')
  return `${day}-${randomBytes(8).toString('hex')}.${ext}`
}

/** Plain one-line text for an overlay: control characters and runs of whitespace collapse, length is capped. */
export function cleanText(value, max) {
  if (typeof value !== 'string') return undefined
  const t = value.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  return t || undefined
}

/** Greedy word wrap; a word longer than the line is split. */
export function wrapText(text, maxChars) {
  const lines = []
  let line = ''
  for (let word of text.split(' ')) {
    while (word.length > maxChars) {
      if (line) lines.push(line)
      lines.push(word.slice(0, maxChars))
      line = ''
      word = word.slice(maxChars)
    }
    if (line && line.length + 1 + word.length > maxChars) {
      lines.push(line)
      line = word
    } else line = line ? line + ' ' + word : word
  }
  if (line) lines.push(line)
  return lines.join('\n')
}

const NEED_IMAGE = 'Each shot needs "image": the file name of an image (png, jpg or webp) in the media folder.'

/**
 * Pure: validate arguments into a storyboard. Throws Error with a message for the model.
 * args: {format?: 'landscape'|'portrait'|'square', shots: [{image, seconds, motion?, text?}], title?, audio?}
 */
export function storyboard(args) {
  const format = args?.format ?? 'landscape'
  if (typeof format !== 'string' || !Object.hasOwn(FORMATS, format)) throw new Error('Unknown format')
  const [width, height] = FORMATS[format]
  if (!Array.isArray(args.shots) || !args.shots.length || args.shots.length > MAX_SHOTS) throw new Error(`Provide 1-${MAX_SHOTS} shots`)
  let duration = 0
  const shots = args.shots.map((shot) => {
    const image = mediaName(shot?.image, 'image')
    if (!image) throw new Error(NEED_IMAGE)
    const seconds = shot.seconds
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SHOT_SECONDS) throw new Error(`Each shot needs 1-${MAX_SHOT_SECONDS} whole seconds`)
    duration += seconds
    const motion = shot.motion ?? 'still'
    if (!MOTIONS.includes(motion)) throw new Error('Unknown camera move')
    return { image, frames: seconds * FPS, motion: String(motion), text: cleanText(shot.text, MAX_CAPTION) }
  })
  if (duration > MAX_TOTAL_SECONDS) throw new Error(`Maximum duration is ${MAX_TOTAL_SECONDS} seconds`)
  // An empty or blank audio field means "no narration", the same as leaving it out.
  const blank = args.audio == null || (typeof args.audio === 'string' && !args.audio.trim())
  const audio = blank ? null : mediaName(args.audio, 'audio')
  if (!blank && !audio) throw new Error('audio must be the file name of a WAV in the media folder; leave it out for a silent video')
  return { format, shots, width, height, duration, audio, title: cleanText(args.title, MAX_TITLE) }
}

const SAFE_PATH = /^[A-Za-z0-9_./-]+$/

/** drawtext reads its text from a file (expansion off), so the text never touches the filter syntax or a shell. */
function overlay(font, file, size, y) {
  if (!SAFE_PATH.test(font) || !SAFE_PATH.test(file)) throw new Error('Unsafe overlay path')
  return (
    'drawtext=fontfile=' + font + ':textfile=' + file + ':expansion=none:fontcolor=white:fontsize=' + size +
    ':borderw=' + Math.max(2, Math.round(size / 14)) + ':bordercolor=black:x=(w-text_w)/2:y=' + y
  )
}
export const titleSize = (b) => Math.round(Math.min(b.width, b.height) / 9)
export const captionSize = (b) => Math.round(Math.min(b.width, b.height) / 16)

/** Pure: the filter graph. `over` = {font, title, shots[]} with relative file paths, or undefined for no text. */
export function filters(board, over) {
  const { shots, width, height } = board
  const tracks = shots.map(({ frames, motion }, i) => {
    const t = `on/${frames - 1}`
    const zoom =
      motion === 'push_in' ? `1+0.16*${t}` : motion === 'pull_out' ? `1.16-0.16*${t}` : motion.startsWith('pan_') ? '1.16' : '1'
    const x = motion === 'pan_left' ? `1-${t}` : motion === 'pan_right' ? t : '0.5'
    const cap = over?.shots[i] ? ',' + overlay(over.font, over.shots[i], captionSize(board), 'h*0.74-text_h/2') : ''
    return (
      `[${i}:v]scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,` +
      `crop=${width * 2}:${height * 2},format=yuv444p,` +
      `zoompan=z='${zoom}':x='(iw-iw/zoom)*(${x})':y='(ih-ih/zoom)/2':d=${frames}:s=${width}x${height}:fps=${FPS},` +
      `trim=end_frame=${frames},setsar=1,format=yuv420p${cap}[v${i}]`
    )
  })
  const joined = tracks.join(';') + ';' + shots.map((_, i) => `[v${i}]`).join('') + `concat=n=${shots.length}:v=1:a=0`
  return over?.title ? joined + '[cat];[cat]' + overlay(over.font, over.title, titleSize(board), 'h*0.1') + '[out]' : joined + '[out]'
}

const DEMUXERS = { png: 'png_pipe', jpg: 'jpeg_pipe', webp: 'webp_pipe', wav: 'wav' }

/** Pure: the ffmpeg argument list. Input names and `output` are relative to ffmpeg's working directory (the media folder). */
export function buildFfmpegArgs(board, over, output) {
  const inputs = [...board.shots.map((s) => s.image), ...(board.audio ? [board.audio] : [])].flatMap((name) => [
    '-protocol_whitelist', 'file', '-f', DEMUXERS[name.split('.')[1]], '-i', name,
  ])
  return [
    '-nostdin', '-v', 'error',
    ...inputs,
    '-filter_complex_threads', '2',
    '-filter_complex', filters(board, over),
    '-map', '[out]',
    ...(board.audio ? ['-map', `${board.shots.length}:a:0`, '-c:a', 'aac', '-af', 'apad'] : []),
    '-t', String(board.duration),
    '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '20',
    '-movflags', '+faststart',
    '-fs', String(MAX_OUTPUT_BYTES),
    output,
  ]
}

/** Pure: does an ffprobe JSON report match the storyboard? Returns null when it does, else the reason. */
export function verifyProbe(probe, board) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : []
  const video = streams.find((s) => s.codec_type === 'video') ?? streams[0]
  const sound = streams.find((s) => s.codec_type === 'audio')
  if (video?.codec_name !== 'h264') return `video codec is ${video?.codec_name ?? 'missing'}, not h264`
  if (video.width !== board.width || video.height !== board.height) return `size is ${video.width}x${video.height}, not ${board.width}x${board.height}`
  if (Number(video.nb_frames) !== board.duration * FPS) return `${video.nb_frames} frames, not ${board.duration * FPS}`
  if (board.audio && sound?.codec_name !== 'aac') return 'narration is not AAC'
  if (!board.audio && sound) return 'unexpected audio stream'
  return null
}

const fail = (status, message) => ({ ok: false, status, message })
let busy = false

/**
 * Render a video.
 *
 * @param {object} args {format?, shots: [{image, seconds, motion?, text?}], title?, audio?}
 * @param {object} opts
 * @param {string} opts.mediaDir folder holding the inputs; the MP4 is saved here
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs] whole render, default 120 s
 * @param {string} [opts.fontFile] font for title/captions (else the first of FONT_CANDIDATES found)
 * @param {string[]} [opts.ffmpegCommand] default ['ffmpeg']
 * @param {string[]} [opts.ffprobeCommand] default ['ffprobe']
 * @returns {Promise<{ok: true, status: 'ok', name: string, path: string, width: number, height: number,
 *   duration: number, fps: number, sha256: string, bytes: number}
 *   | {ok: false, status: 'invalid'|'busy'|'unavailable'|'cancelled'|'error', message: string}>}
 */
export async function renderVideo(args, opts = {}) {
  let board
  try {
    board = storyboard(args)
  } catch (err) {
    return fail('invalid', err.message)
  }
  const dir = opts.mediaDir
  if (typeof dir !== 'string' || !dir) return fail('invalid', 'mediaDir is required')
  if (busy) return fail('busy', 'Video renderer is busy')
  busy = true
  let work
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? RENDER_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
  const run = (command, extra) => {
    const [file, ...prefix] = command
    return new Promise((resolve, reject) =>
      execFile(file, [...prefix, ...extra], { cwd: dir, signal, maxBuffer: 1024 * 1024, windowsHide: true }, (e, stdout, stderr) =>
        e ? reject(Object.assign(e, { stderr: String(stderr ?? '') })) : resolve({ stdout: String(stdout) })
      )
    )
  }
  const ffmpeg = opts.ffmpegCommand ?? ['ffmpeg']
  const ffprobe = opts.ffprobeCommand ?? ['ffprobe']
  try {
    signal.throwIfAborted()
    for (const name of [...board.shots.map((s) => s.image), ...(board.audio ? [board.audio] : [])]) {
      let info
      try {
        info = await lstat(join(dir, name))
      } catch {
        return fail('invalid', `media input ${name} not found`)
      }
      if (!info.isFile() || info.size > MAX_INPUT_BYTES) return fail('invalid', 'Invalid or oversized media input')
    }
    if (board.audio) {
      const { stdout } = await run(ffprobe, ['-v', 'error', '-f', 'wav', '-show_entries', 'format=duration', '-of', 'csv=p=0', board.audio])
      const length = Number(stdout.trim())
      if (!(length > 0)) return fail('invalid', 'Cannot determine narration length')
      if (length > board.duration)
        return fail('invalid', `Narration needs at least ${Math.ceil(length)} seconds. Extend shots or shorten the voiceover.`)
    }
    work = await mkdtemp(join(dir, '.render-'))
    const rel = basename(work)
    const over = await writeOverlays(board, work, rel, opts.fontFile)
    if (!over) return fail('unavailable', 'No font is installed for title or caption text. Render again without title/text.')
    const output = rel + '/cut.mp4'
    await run(ffmpeg, buildFfmpegArgs(board, over, output))
    const probe = await run(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,nb_frames', '-of', 'json', output])
    const problem = verifyProbe(JSON.parse(probe.stdout), board)
    if (problem) return fail('error', `Video verification failed (${problem}); nothing saved`)
    const data = await readFile(join(work, 'cut.mp4'), { signal })
    if (data.length > MAX_OUTPUT_BYTES) return fail('error', 'Video is larger than the output cap; nothing saved')
    const sha256 = createHash('sha256').update(data).digest('hex')
    await mkdir(dir, { recursive: true })
    const name = newMediaName('mp4')
    const path = join(dir, name)
    await writeFile(path, data, { flag: 'wx' })
    return { ok: true, status: 'ok', name, path, width: board.width, height: board.height, duration: board.duration, fps: FPS, sha256, bytes: data.length }
  } catch (err) {
    if (opts.signal?.aborted) return fail('cancelled', 'Render cancelled')
    if (deadline.aborted) return fail('error', 'Video render timed out')
    if (err?.code === 'ENOENT' && err?.syscall?.startsWith('spawn')) return fail('unavailable', 'FFmpeg/ffprobe unavailable')
    const detail = String(err?.stderr ?? '').trim().split('\n')[0]?.slice(0, 200)
    return fail('error', 'Video render failed. Check source files and local FFmpeg codecs.' + (detail ? ` (${detail})` : ''))
  } finally {
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
    busy = false
  }
}

/** Find a usable font file. */
async function findFont(explicit) {
  for (const f of [explicit, ...FONT_CANDIDATES].filter(Boolean)) {
    try {
      const s = await lstat(f)
      if (s.isFile() && s.size > 0 && s.size < 32 * 1024 * 1024 && /\.(ttf|otf|ttc)$/i.test(f)) return f
    } catch {
      /* next */
    }
  }
  return null
}

/**
 * Writes each overlay text, wrapped to the frame width, into the work folder, and copies the font there, so the
 * filter graph only names short relative paths. Returns undefined-like overlays when there is no text, null when
 * text is wanted but no font exists.
 */
async function writeOverlays(board, work, rel, fontFile) {
  const none = { font: '', title: null, shots: board.shots.map(() => null) }
  if (!board.title && !board.shots.some((s) => s.text)) return none
  const found = await findFont(fontFile)
  if (!found) return null
  const fontName = 'font' + extname(found).toLowerCase()
  await copyFile(found, join(work, fontName))
  const put = async (name, text, size) => {
    const chars = Math.max(6, Math.floor((board.width * 0.86) / (size * 0.6)))
    await writeFile(join(work, name), wrapText(text, chars))
    return rel + '/' + name
  }
  return {
    font: rel + '/' + fontName,
    title: board.title ? await put('title.txt', board.title, titleSize(board)) : null,
    shots: await Promise.all(board.shots.map((s, i) => (s.text ? put('shot' + i + '.txt', s.text, captionSize(board)) : null))),
  }
}

/** True when both ffmpeg and ffprobe run. */
export function ffmpegAvailable(ffmpegCommand = ['ffmpeg'], ffprobeCommand = ['ffprobe']) {
  const probe = ([file, ...prefix]) =>
    new Promise((resolve) => execFile(file, [...prefix, '-version'], { windowsHide: true, timeout: 15_000 }, (e) => resolve(!e)))
  return Promise.all([probe(ffmpegCommand), probe(ffprobeCommand)]).then(([a, b]) => a && b)
}
