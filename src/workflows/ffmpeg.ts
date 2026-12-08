import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Media } from '../domain/assets.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import type { Assembler, JoinOptions } from './film.ts'

const exec = promisify(execFile)

export function ffmpegAvailable(): boolean {
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
}

export async function ffmpeg(args: string[]): Promise<void> {
  try {
    await exec('ffmpeg', ['-y', '-v', 'error', ...args], { maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    throw new StudioError('vendor_error', `ffmpeg failed: ${errorMessage(err)}`)
  }
}

async function hasAudio(path: string): Promise<boolean> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', path])
  return stdout.trim().length > 0
}

async function frameCount(path: string): Promise<{ frames: number; fps: number }> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=r_frame_rate,nb_read_packets', '-of', 'csv=p=0', path])
  const [rate, packets] = stdout.trim().split(',') as [string, string]
  const [num, den] = rate.split('/').map(Number) as [number, number]
  return { frames: Number(packets), fps: num / (den || 1) }
}

const ENCODE = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']

/** Joins clips with ffmpeg. Each clip is fitted to the frame first, so clips of different sizes still join. */
export class FfmpegAssembler implements Assembler {
  async concat(clipPaths: string[], frame: { width: number; height: number }, options: JoinOptions = {}): Promise<Media> {
    const dir = mkdtempSync(join(tmpdir(), 'studio-cut-'))
    try {
      const out = join(dir, 'final.mp4')
      const { width: w, height: h } = frame
      const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24`
      const inputs = clipPaths.flatMap((path) => ['-i', path])

      if (options.crossfadeS && clipPaths.length > 1) {
        await ffmpeg([...inputs, '-filter_complex', await crossfadeGraph(clipPaths, fit, options.crossfadeS, options.cuts), '-map', '[v]', '-an', ...ENCODE, out])
        return { bytes: readFileSync(out), mime: 'video/mp4' }
      }

      const withAudio = (await Promise.all(clipPaths.map(hasAudio))).every(Boolean)
      const fitted = clipPaths.map((_, i) => `[${i}:v]${fit}[v${i}]`)
      const streams = clipPaths.map((_, i) => (withAudio ? `[v${i}][${i}:a]` : `[v${i}]`)).join('')
      const join_ = `${streams}concat=n=${clipPaths.length}:v=1:a=${withAudio ? 1 : 0}[v]${withAudio ? '[a]' : ''}`
      await ffmpeg([...inputs, '-filter_complex', [...fitted, join_].join(';'), '-map', '[v]', ...(withAudio ? ['-map', '[a]'] : []), ...ENCODE, out])
      return { bytes: readFileSync(out), mime: 'video/mp4' }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/**
 * The filter graph that fades each clip into the next. Each clip gives up its last frame first:
 * generators tend to repeat it, and a repeated frame in the middle of a move reads as a stutter.
 * A join marked as a cut butts the two clips together instead.
 */
async function crossfadeGraph(clipPaths: string[], fit: string, fadeS: number, cuts: readonly boolean[] = []): Promise<string> {
  const counts = await Promise.all(clipPaths.map(frameCount))
  const graph: string[] = []
  let last = ''
  let at = 0
  counts.forEach(({ frames, fps }, i) => {
    const length = Math.max(frames - 1, 1) / fps
    graph.push(`[${i}:v]trim=duration=${length.toFixed(3)},${fit},settb=AVTB[v${i}]`)
    if (i === 0) {
      last = 'v0'
      at = length
      return
    }
    const out = i === counts.length - 1 ? 'v' : `x${i}`
    if (cuts[i - 1]) {
      // The next fade counts its offset on this stream's clock, so the stream is put back on the common one.
      graph.push(`[${last}][v${i}]concat=n=2:v=1:a=0,settb=AVTB[${out}]`)
      last = out
      at += length
      return
    }
    const fade = Math.min(fadeS, length / 2, at / 2)
    // The fade starts on the first frame at or after the offset. Written a hair early, rounding
    // cannot push it past the frame it is meant for and cost the film a frame.
    graph.push(`[${last}][v${i}]xfade=duration=${fade.toFixed(3)}:offset=${(at - fade - 0.0005).toFixed(4)}[${out}]`)
    last = out
    at += length - fade
  })
  return graph.join(';')
}

/**
 * A picture cut to the frame a video model wants: cropped around its middle to the frame's shape,
 * then sized to it. A model given a picture of another shape crops or stretches it its own way,
 * and then the clip does not start on the picture.
 */
export async function fitPicture(picturePath: string, frame: { width: number; height: number }): Promise<Media> {
  const dir = mkdtempSync(join(tmpdir(), 'studio-fit-'))
  try {
    const out = join(dir, 'fitted.png')
    const { width: w, height: h } = frame
    await ffmpeg(['-i', picturePath, '-frames:v', '1', '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}`, out])
    return { bytes: readFileSync(out), mime: 'image/png' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Width and height of a picture or a clip. */
export async function sizeOf(path: string): Promise<{ width: number; height: number }> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path])
  const [width, height] = stdout.trim().split(',').map(Number) as [number, number]
  return { width, height }
}

/** Used when ffmpeg is not installed: everything works except the final cut. */
export class MissingAssembler implements Assembler {
  async concat(): Promise<Media> {
    throw new StudioError('config', 'ffmpeg is needed to join the clips into the final cut, and it is not installed')
  }
}

/** A plain colored clip of the right length. The mock vendor uses it so offline runs still produce a playable film. */
export async function colorClip(seed: string, durationS: number, frame: { width: number; height: number }): Promise<Media> {
  const dir = mkdtempSync(join(tmpdir(), 'studio-clip-'))
  try {
    const out = join(dir, 'clip.mp4')
    const color = `0x${seed.slice(0, 6).padEnd(6, '0')}`
    await ffmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${frame.width}x${frame.height}:d=${durationS}:r=24`,
      ...['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'],
      out,
    ])
    return { bytes: readFileSync(out), mime: 'video/mp4' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A few still frames spread over a clip, small enough to show to a vision model. */
export async function sampleFrames(clipPath: string, durationS: number, count = 3): Promise<Media[]> {
  const dir = mkdtempSync(join(tmpdir(), 'studio-frames-'))
  try {
    const frames: Media[] = []
    for (let i = 0; i < count; i++) {
      const out = join(dir, `frame-${i}.jpg`)
      const at = (durationS * (i + 0.5)) / count
      await ffmpeg(['-ss', at.toFixed(2), '-i', clipPath, '-frames:v', '1', '-vf', 'scale=640:-2', out])
      frames.push({ bytes: readFileSync(out), mime: 'image/jpeg' })
    }
    return frames
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
