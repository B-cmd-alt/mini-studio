import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { errorMessage, StudioError } from '../util/errors.ts'

// Numbers read off a finished clip, with no model in the loop. They answer the
// questions a clip made from photographs has to pass before it is worth a
// person's look: does it start on the picture it was given, does it end on the
// one it was told to end on, does anything move, does the camera stay put when
// it was told to, and is there a cut in the middle.
//
// Every frame is shrunk to a small grey square first. That throws away
// compression noise and fine texture, and keeps what the eye reads as "the
// same picture". Differences are a percentage of the full black-to-white range.

const exec = promisify(execFile)
const SIDE = 64
const PIXELS = SIDE * SIDE
/** The square is read as a grid of parts this many pixels wide, to find the part that moves most. */
const PART = 8

export interface ClipMeasure {
  frames: number
  fps: number
  width: number
  height: number
  /** How far the first frame is from the picture the clip was to start on. Null when none was given. */
  startOff: number | null
  /** How far the last frame is from the picture the clip was to end on. Null when none was given. */
  endOff: number | null
  /** Typical change from one frame to the next. Near zero is a still picture. */
  motion: number
  /** The change from one frame to the next in the part of the frame that moves most, in its livelier moments. A small figure acting in front of a still photograph shows here and hardly at all in `motion`. */
  busiest: number
  /** The largest single change from one frame to the next, as a multiple of what is typical around it. A cut or a pop is far above 1. */
  jump: number
  /** Seconds into the clip where that change is. */
  jumpAtS: number
  /** How much of the frame differs between the first frame and the last. Low when the camera held still and only details moved. */
  drift: number
  /** Identical frames at the very end. Generators often repeat the last one. */
  frozenTail: number
}

export interface ClipExpectation {
  /** The picture the clip was to start on. */
  first?: string
  /** The picture the clip was to end on. */
  last?: string
  /** 'hold': the camera was to stay put. 'travel': it was to move from one picture to another. */
  kind?: 'hold' | 'travel'
}

// Read off 24 clips: the same four tasks on five models, one of them through two platforms (evals/photo-bench.md).
export const LIMITS = {
  /** A first or last frame further than this from its picture is not that picture. */
  frameOff: 4,
  /** Less typical change than this over the whole frame, and less than `stillPart` in its busiest part, and nothing is moving. */
  still: 0.05,
  // Read off the story pilot: a drawn figure a tenth of the frame tall throwing a ball measured 0.02 over
  // the whole frame and 0.42 in its own part; the clips where truly nothing moved stayed under 0.19 there.
  stillPart: 0.25,
  /** A change this many times the typical one, and large in itself, is a cut. */
  jump: 8,
  jumpFloor: 4,
  /** More of the frame changed than this and a "locked" camera moved. */
  drift: 6,
} as const

export async function measureClip(clipPath: string, expect: ClipExpectation = {}): Promise<ClipMeasure> {
  const [info, pixels] = await Promise.all([probe(clipPath), greys(clipPath)])
  const frames = Math.floor(pixels.length / PIXELS)
  if (frames < 2) throw new StudioError('invalid_params', `${clipPath} has no frames to measure`)
  const frame = (i: number) => pixels.subarray(i * PIXELS, (i + 1) * PIXELS)

  const steps = Array.from({ length: frames - 1 }, (_, i) => meanDiff(frame(i), frame(i + 1)))
  const motion = median(steps)
  const busiest = quantile(Array.from({ length: frames - 1 }, (_, i) => busiestPart(frame(i), frame(i + 1))), 0.75)
  let jump = 0
  let jumpAt = 0
  steps.forEach((step, i) => {
    // A change too small to see is not a cut, whatever surrounds it.
    if (step < LIMITS.jumpFloor) return
    // Compared with its neighbours, not the whole clip: a fast move is many large steps, a cut is one.
    const around = median([...steps.slice(Math.max(0, i - 6), i), ...steps.slice(i + 1, i + 7)])
    const ratio = step / Math.max(around, 0.05)
    if (ratio > jump) {
      jump = ratio
      jumpAt = i + 1
    }
  })
  let frozenTail = 0
  while (frozenTail < steps.length && (steps[steps.length - 1 - frozenTail] as number) < 0.01) frozenTail++

  const [first, last] = await Promise.all([expect.first ? greys(expect.first, 1) : null, expect.last ? greys(expect.last, 1) : null])
  return {
    frames,
    fps: info.fps,
    width: info.width,
    height: info.height,
    startOff: first ? round(meanDiff(frame(0), first)) : null,
    endOff: last ? round(meanDiff(frame(frames - 1), last)) : null,
    motion: round(motion),
    busiest: round(busiest),
    jump: round(jump),
    jumpAtS: round(jumpAt / info.fps),
    drift: round(medianDiff(frame(0), frame(frames - 1))),
    frozenTail,
  }
}

/** What is wrong with a clip, in words. Empty when nothing is. */
export function clipProblems(measure: ClipMeasure, expect: ClipExpectation = {}): string[] {
  const problems: string[] = []
  if (measure.startOff !== null && measure.startOff > LIMITS.frameOff) {
    problems.push(`it does not start on the picture it was given (${measure.startOff}% off)`)
  }
  if (measure.endOff !== null && measure.endOff > LIMITS.frameOff) {
    problems.push(`it does not end on the picture it was to end on (${measure.endOff}% off)`)
  }
  if (measure.motion < LIMITS.still && measure.busiest < LIMITS.stillPart) problems.push('nothing moves in it')
  if (measure.jump > LIMITS.jump) problems.push(`there is a cut or a pop at ${measure.jumpAtS}s (${measure.jump} times the change around it)`)
  if (expect.kind === 'hold' && measure.drift > LIMITS.drift) {
    problems.push(`the camera was to hold still and the frame moved (${measure.drift}% drift)`)
  }
  return problems
}

// ---- reading pixels -----------------------------------------------------------

async function greys(path: string, frames?: number): Promise<Uint8Array> {
  try {
    const { stdout } = await exec(
      'ffmpeg',
      ['-v', 'error', '-i', path, ...(frames ? ['-frames:v', String(frames)] : []), '-vf', `scale=${SIDE}:${SIDE}:flags=area,format=gray`, '-f', 'rawvideo', '-'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    )
    return stdout
  } catch (err) {
    throw new StudioError('vendor_error', `ffmpeg could not read ${path}: ${errorMessage(err)}`)
  }
}

async function probe(path: string): Promise<{ width: number; height: number; fps: number }> {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'csv=p=0', path])
  const [width, height, rate] = stdout.trim().split(',') as [string, string, string]
  const [num, den] = rate.split('/').map(Number) as [number, number]
  return { width: Number(width), height: Number(height), fps: num / (den || 1) }
}

// ---- arithmetic ---------------------------------------------------------------

function meanDiff(a: Uint8Array, b: Uint8Array): number {
  let sum = 0
  for (let i = 0; i < PIXELS; i++) sum += Math.abs((a[i] as number) - (b[i] as number))
  return (sum / PIXELS / 255) * 100
}

/** The largest mean change among the parts of the frame. */
function busiestPart(a: Uint8Array, b: Uint8Array): number {
  let most = 0
  for (let top = 0; top < SIDE; top += PART) {
    for (let left = 0; left < SIDE; left += PART) {
      let sum = 0
      for (let y = top; y < top + PART; y++) {
        for (let x = left; x < left + PART; x++) sum += Math.abs((a[y * SIDE + x] as number) - (b[y * SIDE + x] as number))
      }
      most = Math.max(most, sum)
    }
  }
  return (most / (PART * PART) / 255) * 100
}

function medianDiff(a: Uint8Array, b: Uint8Array): number {
  return (median(Array.from({ length: PIXELS }, (_, i) => Math.abs((a[i] as number) - (b[i] as number)))) / 255) * 100
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((x, y) => x - y)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
}

const round = (value: number): number => Math.round(value * 100) / 100
