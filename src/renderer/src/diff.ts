/** Line diff for "review changes before saving". */
export interface DiffLine {
  kind: ' ' | '+' | '-'
  text: string
  /** Line numbers in the old / new text. */
  a?: number
  b?: number
}

/** Changed lines between two texts, or null when the change is too big to compare line by line. */
export function diffLines(oldText: string, newText: string): DiffLine[] | null {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  // Same start and end: only the middle needs comparing.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - start
  const m = endB - start
  if (n * m > 4_000_000) return null
  // Longest common subsequence table of the middle part.
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[start + i] === b[start + j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: DiffLine[] = []
  for (let k = 0; k < start; k++) out.push({ kind: ' ', text: a[k], a: k + 1, b: k + 1 })
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      out.push({ kind: ' ', text: a[start + i], a: start + i + 1, b: start + j + 1 })
      i++
      j++
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      out.push({ kind: '+', text: b[start + j], b: start + j + 1 })
      j++
    } else {
      out.push({ kind: '-', text: a[start + i], a: start + i + 1 })
      i++
    }
  }
  for (let k = 0; k < a.length - endA; k++) out.push({ kind: ' ', text: a[endA + k], a: endA + k + 1, b: endB + k + 1 })
  return out
}

/** Keep changed lines and `context` lines around them; null entries mark skipped stretches. */
export function withContext(lines: DiffLine[], context = 3): (DiffLine | null)[] {
  const keep = new Uint8Array(lines.length)
  lines.forEach((l, i) => {
    if (l.kind === ' ') return
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = 1
  })
  const out: (DiffLine | null)[] = []
  lines.forEach((l, i) => {
    if (keep[i]) out.push(l)
    else if (out[out.length - 1] !== null) out.push(null)
  })
  return out
}
