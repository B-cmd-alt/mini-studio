import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Media } from '../domain/assets.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import { ffmpeg, sizeOf } from './ffmpeg.ts'

const exec = promisify(execFile)

// A drawn figure laid over a photograph by arithmetic, not by a model. Asked to "add the character
// to this photograph", an image model also redraws the photograph a little (in one trial it built a
// stone that was never on the roof) and picks its own size for the figure. Laid over, the photograph
// keeps every pixel and the figure stands exactly where it was put.

export interface Layer {
  /** A figure on a clear background, or on plain paper, which is then taken out. */
  path: string
  /** Where it stands: the middle of its bottom edge, as fractions of the frame from the top left. */
  x: number
  y: number
  /** Its height as a fraction of the frame's height. */
  height: number
  /** Mirror it, to face the other way. */
  flip?: boolean
  /** It is cloud, smoke or light, drawn pale on dark paper: the brighter a pixel, the more of it is there. Thin wisps then stay thin instead of turning into grey paint. */
  mist?: boolean
}

/** A part of the picture to use instead of all of it: its left and top edge and its width, as fractions of the picture. Its height follows the frame's shape. */
export interface Crop {
  x: number
  y: number
  width: number
}

/** Colour distance from the paper at which a pixel starts to count as ink, and the further distance over which it becomes solid. */
const PAPER = { near: 18, soft: 110 }
/** For mist: how far above the paper's brightness a pixel starts to count, and the brightness at which it is solid. */
const MIST = { near: 6, solid: 235 }
/** Alpha from which a pixel counts as part of the figure when its box is found, and the margin kept around that box for soft edges. Mist, and a picture that came with its own clear background, may be soft all through (a shadow, a wisp), so less is asked of them. */
const SOLID = 128
/** Closed-in paper thinner than about twice this many pixels is a gap in the outline, not part of the figure. */
const THIN = 2
const SOLID_SOFT = 32
const EDGE = 6

/** The picture (or the cropped part of it) cut to the frame, with each layer laid over it in order. */
export async function composePicture(basePath: string, frame: { width: number; height: number }, layers: readonly Layer[], crop?: Crop): Promise<Media> {
  const dir = mkdtempSync(join(tmpdir(), 'studio-compose-'))
  try {
    const { width: w, height: h } = frame
    const graph = [`[0:v]${await cropFilter(basePath, frame, crop)}scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}[b0]`]
    const inputs = ['-i', basePath]
    for (const [i, layer] of layers.entries()) {
      const figure = await cutOut(layer.path, join(dir, `figure-${i}.png`), layer.mist === true)
      const height = Math.max(2, Math.round(layer.height * h))
      const width = Math.max(2, Math.round((figure.width * height) / figure.height))
      inputs.push('-i', figure.path)
      graph.push(`[${i + 1}:v]${layer.flip ? 'hflip,' : ''}scale=${width}:${height}:flags=lanczos[f${i}]`)
      graph.push(`[b${i}][f${i}]overlay=${Math.round(layer.x * w - width / 2)}:${Math.round(layer.y * h - height)}:format=auto[b${i + 1}]`)
    }
    const out = join(dir, 'composed.png')
    await ffmpeg([...inputs, '-filter_complex', graph.join(';'), '-map', `[b${layers.length}]`, '-frames:v', '1', '-pix_fmt', 'rgb24', out])
    return { bytes: readFileSync(out), mime: 'image/png' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function cropFilter(basePath: string, frame: { width: number; height: number }, crop?: Crop): Promise<string> {
  if (!crop) return ''
  const picture = await sizeOf(basePath)
  const width = Math.round(crop.width * picture.width)
  const height = Math.round((width * frame.height) / frame.width)
  const x = Math.round(crop.x * picture.width)
  const y = Math.round(crop.y * picture.height)
  if (width < 2 || x < 0 || y < 0 || x + width > picture.width || y + height > picture.height) {
    throw new StudioError('invalid_params', `The crop (${width}x${height} at ${x},${y}) does not fit inside the ${picture.width}x${picture.height} picture`)
  }
  return `crop=${width}:${height}:${x}:${y},`
}

/**
 * The figure alone, trimmed to its own edges, as a PNG with a clear background. A picture that
 * already has one is only trimmed. An opaque one is taken to be drawn on paper: the colour of its
 * border is the paper, and a pixel around the figure is as solid as it is far from that colour (for
 * mist: every pixel, as it is brighter than the paper).
 */
async function cutOut(path: string, out: string, mist: boolean): Promise<{ path: string; width: number; height: number }> {
  const { width, height } = await sizeOf(path)
  const pixels = await rgba(path)
  if (pixels.length !== width * height * 4) throw new StudioError('invalid_params', `${path} could not be read as one picture`)

  let opaque = true
  for (let i = 3; i < pixels.length; i += 4) {
    if ((pixels[i] as number) < 250) {
      opaque = false
      break
    }
  }
  if (opaque) {
    const paper = borderColour(pixels, width, height)
    const [r, g, b] = paper
    const dark = (r + g + b) / 3
    const solid = new Float32Array(width * height)
    for (let at = 0; at < solid.length; at++) {
      const [pr, pg, pb] = [pixels[at * 4] as number, pixels[at * 4 + 1] as number, pixels[at * 4 + 2] as number]
      solid[at] = Math.min(1, Math.max(0, mist ? ((pr + pg + pb) / 3 - dark - MIST.near) / (MIST.solid - dark) : (fromPaper(pr - r, pg - g, pb - b, dark) - PAPER.near) / PAPER.soft))
    }
    // Paper is what lies around the figure, not every pixel of the paper's colour: the white of an
    // eye, or a white cloud in the figure's arms, is closed in by ink and stays. Mist has no outline
    // to close anything in, so there every pixel is judged on its own.
    const around = mist ? null : outside(solid, width, height)
    for (let at = 0; at < solid.length; at++) {
      const share = around && !around[at] ? 1 : (solid[at] as number)
      if (share > 0 && share < 1) {
        // A soft edge is ink mixed with paper. With the paper's share taken out it keeps the ink's
        // own colour, and no rim of paper follows the figure onto the photograph.
        for (let c = 0; c < 3; c++) {
          pixels[at * 4 + c] = Math.min(255, Math.max(0, Math.round(((pixels[at * 4 + c] as number) - (1 - share) * (paper[c] as number)) / share)))
        }
      }
      pixels[at * 4 + 3] = Math.round(share * 255)
    }
  }

  // The figure's box is where rows and columns hold a run of solid pixels. One stray speck of paper
  // grain is not a figure, and would stretch the box to the edge of the sheet.
  const solidFrom = mist || !opaque ? SOLID_SOFT : SOLID
  const inRow = new Uint32Array(height)
  const inColumn = new Uint32Array(width)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((pixels[(y * width + x) * 4 + 3] as number) < solidFrom) continue
      inRow[y] = (inRow[y] as number) + 1
      inColumn[x] = (inColumn[x] as number) + 1
    }
  }
  // The box grows outwards from the figure's thickest line, across gaps no wider than a few percent
  // of the sheet (the space between a body and a thin leg), and stops at the first wider one.
  const span = (counts: Uint32Array): [number, number] => {
    let thickest = 0
    counts.forEach((count, i) => {
      if (count > (counts[thickest] as number)) thickest = i
    })
    if ((counts[thickest] as number) < 2) return [0, -1]
    const gap = Math.max(4, Math.round(counts.length * 0.03))
    const reach = (from: number, step: 1 | -1): number => {
      let edge = from
      for (let i = from + step, empty = 0; i >= 0 && i < counts.length && empty <= gap; i += step) {
        if ((counts[i] as number) >= 2) {
          edge = i
          empty = 0
        } else empty++
      }
      return edge
    }
    // The soft edge of a brush stroke lies just outside the solid part.
    return [Math.max(0, reach(thickest, -1) - EDGE), Math.min(counts.length - 1, reach(thickest, 1) + EDGE)]
  }
  const [left, right] = span(inColumn)
  const [top, bottom] = span(inRow)
  if (right < left || bottom < top) throw new StudioError('invalid_params', `${path} is all background: there is no figure in it to lay over the picture`)

  const boxWidth = right - left + 1
  const boxHeight = bottom - top + 1
  const box = Buffer.alloc(boxWidth * boxHeight * 4)
  for (let y = 0; y < boxHeight; y++) {
    const from = ((top + y) * width + left) * 4
    pixels.copy(box, y * boxWidth * 4, from, from + boxWidth * 4)
  }
  await ffmpegFrom(box, ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${boxWidth}x${boxHeight}`, '-i', '-', '-frames:v', '1', out])
  return { path: out, width: boxWidth, height: boxHeight }
}

/**
 * How far a colour is from the paper's, counting only the side ink can be on: darker than light
 * paper, lighter than dark paper. The halo an image file leaves beside a dark line is lighter than
 * the paper it lies on, and is paper.
 */
function fromPaper(dr: number, dg: number, db: number, paperBrightness: number): number {
  const ink = paperBrightness > 128 ? Math.min : Math.max
  return Math.hypot(ink(0, dr), ink(0, dg), ink(0, db))
}

/**
 * Which pixels are outside the figure: those reached from the sheet's edge through pixels that are
 * mostly paper, and the few pixels of soft edge next to them.
 */
function outside(solid: Float32Array, width: number, height: number): Uint8Array {
  const reached = new Uint8Array(width * height)
  const queue = new Int32Array(width * height)
  let head = 0
  let tail = 0
  const visit = (at: number) => {
    if (reached[at] || (solid[at] as number) >= 0.5) return
    reached[at] = 1
    queue[tail++] = at
  }
  for (let x = 0; x < width; x++) {
    visit(x)
    visit((height - 1) * width + x)
  }
  for (let y = 0; y < height; y++) {
    visit(y * width)
    visit(y * width + width - 1)
  }
  while (head < tail) {
    const at = queue[head++] as number
    const x = at % width
    if (x > 0) visit(at - 1)
    if (x < width - 1) visit(at + 1)
    if (at >= width) visit(at - width)
    if (at < (height - 1) * width) visit(at + width)
  }
  // A sliver of paper caught between two strokes of one outline is closed in too, and is not an eye:
  // closed-in paper stays only where it is more than a few pixels thick.
  const closedIn = new Uint8Array(reached.length)
  for (let at = 0; at < reached.length; at++) closedIn[at] = !reached[at] && (solid[at] as number) < 0.5 ? 1 : 0
  const thick = spread(shrink(closedIn, width, height, THIN), width, height, THIN + 1)
  const out = new Uint8Array(reached.length)
  for (let at = 0; at < reached.length; at++) out[at] = reached[at] || (closedIn[at] && !thick[at]) ? 1 : 0
  // The outer half of a brush stroke's soft edge is more ink than paper, and still edge.
  return spread(out, width, height, 2)
}

/** The mask grown by so many pixels in every direction. */
function spread(mask: Uint8Array, width: number, height: number, by: number): Uint8Array {
  let grown = mask
  for (let round = 0; round < by; round++) {
    const next = new Uint8Array(grown)
    for (let at = 0; at < grown.length; at++) {
      if (!grown[at]) continue
      const x = at % width
      if (x > 0) next[at - 1] = 1
      if (x < width - 1) next[at + 1] = 1
      if (at >= width) next[at - width] = 1
      if (at < (height - 1) * width) next[at + width] = 1
    }
    grown = next
  }
  return grown
}

/** The mask with so many pixels taken off its edges. */
function shrink(mask: Uint8Array, width: number, height: number, by: number): Uint8Array {
  const inverse = Uint8Array.from(mask, (value) => (value ? 0 : 1))
  return Uint8Array.from(spread(inverse, width, height, by), (value) => (value ? 0 : 1))
}

/** The middle colour of the picture's outer edge. A figure touching one side does not move it. */
function borderColour(pixels: Buffer, width: number, height: number): [number, number, number] {
  const channels: [number[], number[], number[]] = [[], [], []]
  const take = (x: number, y: number) => {
    const at = (y * width + x) * 4
    channels.forEach((channel, c) => channel.push(pixels[at + c] as number))
  }
  for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 400))) {
    take(x, 0)
    take(x, height - 1)
  }
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 400))) {
    take(0, y)
    take(width - 1, y)
  }
  const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)] as number
  return [middle(channels[0]), middle(channels[1]), middle(channels[2])]
}

async function rgba(path: string): Promise<Buffer> {
  try {
    const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], {
      encoding: 'buffer',
      maxBuffer: 512 * 1024 * 1024,
    })
    return stdout
  } catch (err) {
    throw new StudioError('vendor_error', `ffmpeg could not read ${path}: ${errorMessage(err)}`)
  }
}

/** Runs ffmpeg with bytes on its standard input. */
function ffmpegFrom(input: Uint8Array, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn('ffmpeg', ['-y', '-v', 'error', ...args], { stdio: ['pipe', 'ignore', 'pipe'] })
    let said = ''
    child.stderr.on('data', (chunk) => (said += chunk))
    child.on('error', (err) => fail(new StudioError('vendor_error', `ffmpeg failed: ${errorMessage(err)}`)))
    child.on('close', (code) => (code === 0 ? done() : fail(new StudioError('vendor_error', `ffmpeg failed: ${said.trim()}`))))
    // ffmpeg closing early is reported by its exit code, not by the broken pipe.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}
