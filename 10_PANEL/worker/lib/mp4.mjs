import fs from 'node:fs/promises'

/**
 * The few facts the worker needs about an .mp4/.mov, read from its index (`moov`):
 * { width, height, fps, duration (seconds), hasAudio }. Null when the file is not one or cannot be read,
 * which a caller takes as "not known", never as an answer.
 */
export async function mp4Info(file) {
  let fh
  try {
    fh = await fs.open(file, 'r')
    const { size } = await fh.stat()
    const head = Buffer.alloc(16)
    for (let at = 0; at + 8 <= size;) {
      await fh.read(head, 0, 16, at)
      let len = head.readUInt32BE(0)
      if (len === 1) len = Number(head.readBigUInt64BE(8))
      if (len === 0) len = size - at
      if (len < 8) return null
      if (head.toString('latin1', 4, 8) === 'moov') {
        if (len > 64 * 1024 * 1024) return null
        const moov = Buffer.alloc(len)
        await fh.read(moov, 0, len, at)
        return fromMoov(moov)
      }
      at += len
    }
    return null
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

/**
 * What people call a picture this size: "480p", "1080p", "4k". A wide or a tall frame counts as the 16:9 one
 * it was cut from, and a size a few lines off the usual one (864x496) is the usual one.
 */
export function sizeName({ width, height }) {
  const lines = Math.max(Math.min(width, height), Math.round((Math.max(width, height) * 9) / 16))
  const usual = [480, 720, 1080, 1440, 2160].find((n) => Math.abs(lines - n) <= n * 0.05) ?? lines
  return usual >= 2160 ? '4k' : `${usual}p`
}

/** The payloads of the boxes called `name` directly inside `buf`, whose first `skip` bytes are its own header. */
function boxes(buf, name, skip = 8) {
  const out = []
  for (let at = skip; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at)
    if (len < 8) break
    if (buf.toString('latin1', at + 4, at + 8) === name) out.push(buf.subarray(at, at + len))
    at += len
  }
  return out
}

function fromMoov(moov) {
  const info = { width: null, height: null, fps: null, duration: null, hasAudio: false }
  for (const trak of boxes(moov, 'trak')) {
    const [mdia] = boxes(trak, 'mdia')
    const [hdlr] = mdia ? boxes(mdia, 'hdlr') : []
    const kind = hdlr?.toString('latin1', 16, 20)
    if (kind === 'soun') info.hasAudio = true
    if (kind !== 'vide' || info.width) continue
    const [tkhd] = boxes(trak, 'tkhd')
    info.width = tkhd.readUInt32BE(tkhd.length - 8) / 65536
    info.height = tkhd.readUInt32BE(tkhd.length - 4) / 65536
    const [mdhd] = boxes(mdia, 'mdhd')
    const long = mdhd[8] === 1
    const scale = mdhd.readUInt32BE(long ? 28 : 20)
    const length = long ? Number(mdhd.readBigUInt64BE(32)) : mdhd.readUInt32BE(24)
    if (scale && length) info.duration = length / scale
    const stbl = boxes(boxes(mdia, 'minf')[0] ?? Buffer.alloc(0), 'stbl')[0]
    const stts = stbl && boxes(stbl, 'stts')[0]
    if (stts && scale && length) {
      let frames = 0
      for (let i = 0, n = stts.readUInt32BE(12); i < n; i++) frames += stts.readUInt32BE(16 + i * 8)
      if (frames) info.fps = (frames * scale) / length
    }
  }
  return info.width ? info : null
}
