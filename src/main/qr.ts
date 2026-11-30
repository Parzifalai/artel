// Минимальный генератор QR-кодов (Byte mode, ECC-L, версии 1–6, до 134 символов) без внешних зависимостей.

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}
const gfMul = (a: number, b: number) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0)

function rsPoly(deg: number): number[] {
  let p = [1]
  for (let i = 0; i < deg; i++) {
    const next = new Array(p.length + 1).fill(0)
    for (let j = 0; j < p.length; j++) {
      next[j] ^= p[j]
      next[j + 1] ^= gfMul(p[j], GF_EXP[i])
    }
    p = next
  }
  return p
}

function rsRemainder(data: number[], ecLen: number): number[] {
  const gen = rsPoly(ecLen)
  const buf = [...data, ...new Array(ecLen).fill(0)]
  for (let i = 0; i < data.length; i++) {
    const f = buf[i]
    if (!f) continue
    for (let j = 0; j < gen.length; j++) buf[i + j] ^= gfMul(gen[j], f)
  }
  return buf.slice(data.length)
}

// Версии 1..6 (ECC-L): [размер, всего кодовых слов данных, EC на блок, кол-во блоков, позиции выравнивания]
const VERSIONS: [number, number, number, number, number[]][] = [
  [21, 19, 7, 1, []],
  [25, 34, 10, 1, [6, 18]],
  [29, 55, 15, 1, [6, 22]],
  [33, 80, 20, 1, [6, 26]],
  [37, 108, 26, 1, [6, 30]],
  [41, 136, 18, 2, [6, 34]]
]

export function makeQrSvg(text: string, sizePx = 196): string {
  const bytes = [...Buffer.from(text, 'utf8')]
  const vIdx = VERSIONS.findIndex(([, cap]) => bytes.length + 2 <= cap)
  if (vIdx < 0) return ''
  const [size, dataCap, ecPerBlock, blocks, align] = VERSIONS[vIdx]

  // кодируем Byte mode (0100) + длина (8 бит) + данные + терминатор + паддинг
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, 8)
  for (const b of bytes) pushBits(b, 8)
  for (let i = 0; i < 4 && bits.length < dataCap * 8; i++) bits.push(0)
  while (bits.length % 8) bits.push(0)
  const cw: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]
    cw.push(v)
  }
  let pad = 0xec
  while (cw.length < dataCap) {
    cw.push(pad)
    pad = pad === 0xec ? 0x11 : 0xec
  }

  // делим на блоки и считаем Reed-Solomon ECC
  const bSize = Math.floor(dataCap / blocks)
  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  for (let b = 0; b < blocks; b++) {
    const slice = cw.slice(b * bSize, (b + 1) * bSize)
    dataBlocks.push(slice)
    ecBlocks.push(rsRemainder(slice, ecPerBlock))
  }
  const all: number[] = []
  for (let i = 0; i < bSize; i++) for (let b = 0; b < blocks; b++) all.push(dataBlocks[b][i])
  for (let i = 0; i < ecPerBlock; i++) for (let b = 0; b < blocks; b++) all.push(ecBlocks[b][i])

  const mat: number[][] = Array.from({ length: size }, () => new Array(size).fill(-1))
  const fn: boolean[][] = Array.from({ length: size }, () => new Array(size).fill(false))
  const setFn = (r: number, c: number, v: number) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    mat[r][c] = v
    fn[r][c] = true
  }

  // поисковые квадраты 7×7 + разделители
  const finder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFn(r0 + dr, c0 + dc, inside && (border || core) ? 1 : 0)
      }
    }
  }
  finder(0, 0)
  finder(0, size - 7)
  finder(size - 7, 0)

  // выравнивающие квадраты 5×5
  for (const r of align) {
    for (const c of align) {
      if (fn[r][c]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0)
        }
      }
    }
  }

  // синхролинии
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0 ? 1 : 0)
    setFn(i, 6, i % 2 === 0 ? 1 : 0)
  }
  setFn(size - 8, 8, 1)

  // резерв под форматную строку (ECC-L + маска 0: 0b01000 → 15 бит = 0x77c4)
  const fmt = 0x77c4
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> (14 - i)) & 1
    if (i < 6) setFn(8, i, bit)
    else if (i === 6) setFn(8, 7, bit)
    else if (i === 7) setFn(8, 8, bit)
    else if (i === 8) setFn(7, 8, bit)
    else setFn(14 - i, 8, bit)

    if (i < 8) setFn(size - 1 - i, 8, bit)
    else setFn(8, size - 15 + i, bit)
  }

  // заполняем данные зигзагом с маской 0 ((r + c) % 2 === 0)
  const stream: number[] = []
  for (const b of all) for (let i = 7; i >= 0; i--) stream.push((b >> i) & 1)
  let bi = 0
  let up = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step
      for (const c of [col, col - 1]) {
        if (fn[r][c]) continue
        const bit = bi < stream.length ? stream[bi++] : 0
        mat[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0)
      }
    }
    up = !up
  }

  const quiet = 3
  const full = size + quiet * 2
  const paths: string[] = []
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mat[r][c] === 1) paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#ffffff" rx="2"/><path d="${paths.join('')}" fill="#0b0d14"/></svg>`
}
