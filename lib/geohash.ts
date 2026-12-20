// Geohash cells, as Bitchat's location channels use them: which strings are
// cells, a cell's centre and level, and the relays nearest a cell.

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz'
const CELL = /^[0-9bcdefghjkmnpqrstuvwxyz]{1,12}$/

// Bitchat's channel levels, by geohash length.
const LEVELS: Record<number, string> = {
  1: 'region',
  2: 'region',
  3: 'province',
  4: 'province',
  5: 'city',
  6: 'neighborhood',
  7: 'block',
  8: 'building'
}

export interface Georelay {
  url: string
  lat: number
  lon: number
}

export function valid(geohash: string): boolean {
  return CELL.test(geohash.toLowerCase())
}

export function level(geohash: string): string | null {
  if (geohash.length > 8) return 'building'
  return LEVELS[geohash.length] ?? null
}

export function center(geohash: string): { lat: number; lon: number } {
  const lat = [-90, 90]
  const lon = [-180, 180]
  let even = true
  for (const char of geohash.toLowerCase()) {
    const bits = BASE32.indexOf(char)
    for (let bit = 4; bit >= 0; bit--) {
      const range = even ? lon : lat
      const mid = (range[0] + range[1]) / 2
      if ((bits >> bit) & 1) range[0] = mid
      else range[1] = mid
      even = !even
    }
  }
  return { lat: (lat[0] + lat[1]) / 2, lon: (lon[0] + lon[1]) / 2 }
}

// The cell of a given length that holds a position.
export function encode(lat: number, lon: number, length: number): string {
  const lats = [-90, 90]
  const lons = [-180, 180]
  let cell = ''
  let bits = 0
  let count = 0
  let even = true
  while (cell.length < length) {
    const range = even ? lons : lats
    const value = even ? lon : lat
    const mid = (range[0] + range[1]) / 2
    bits <<= 1
    if (value >= mid) {
      bits |= 1
      range[0] = mid
    } else {
      range[1] = mid
    }
    even = !even
    if (++count === 5) {
      cell += BASE32[bits]
      bits = 0
      count = 0
    }
  }
  return cell
}

// The cells of the same length around a cell: eight, or fewer at a pole.
// Across the date line they wrap.
export function neighbours(geohash: string): string[] {
  const { lat, lon } = center(geohash)
  const { height, width } = size(geohash.length)
  const cells: string[] = []
  for (const dy of [1, 0, -1]) {
    for (const dx of [-1, 0, 1]) {
      if (dx === 0 && dy === 0) continue
      const la = lat + dy * height
      if (la > 90 || la < -90) continue
      let lo = lon + dx * width
      if (lo >= 180) lo -= 360
      if (lo < -180) lo += 360
      cells.push(encode(la, lo, geohash.length))
    }
  }
  return cells
}

// A cell's height and width in degrees.
function size(length: number): { height: number; width: number } {
  const bits = length * 5
  const lonBits = Math.ceil(bits / 2)
  const latBits = bits - lonBits
  return { height: 180 / 2 ** latBits, width: 360 / 2 ** lonBits }
}

// Bitchat's relay list (`relays/online_relays_gps.csv` in its repo): a
// header, then host, latitude, longitude. Lines that don't read are left out.
export function georelays(csv: string): Georelay[] {
  const relays: Georelay[] = []
  for (const line of csv.split('\n').slice(1)) {
    const [host, lat, lon] = line.split(',').map((part) => part.trim())
    if (!host || !lat || !lon) continue
    const la = Number(lat)
    const lo = Number(lon)
    if (!Number.isFinite(la) || !Number.isFinite(lo)) continue
    const name = host.replace(/^wss?:\/\//i, '').replace(/\/+$/, '')
    relays.push({ url: 'wss://' + name, lat: la, lon: lo })
  }
  return relays
}

// The relays nearest a cell's centre, as Bitchat picks them, so we publish
// and listen where its users do. Ties go by URL: everyone with the same list
// picks the same relays.
export function closest(relays: Georelay[], geohash: string, count = 5): string[] {
  if (!valid(geohash)) return []
  const at = unit(center(geohash))
  return relays
    .map((relay) => ({ url: relay.url, score: 1 - dot(at, unit(relay)) }))
    .sort((a, b) => a.score - b.score || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
    .slice(0, count)
    .map((relay) => relay.url)
}

function unit({ lat, lon }: { lat: number; lon: number }): number[] {
  const la = (lat * Math.PI) / 180
  const lo = (lon * Math.PI) / 180
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)]
}

function dot(a: number[], b: number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
