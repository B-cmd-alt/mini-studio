/** Plain-text table: columns padded to the widest cell. */
export function table(header: string[], rows: (string | number)[][]): string {
  const cells = [header, ...rows.map((row) => row.map(String))]
  const widths = header.map((_, col) => Math.max(...cells.map((row) => (row[col] ?? '').length)))
  return cells
    .map((row) =>
      row
        .map((cell, col) => cell.padEnd(widths[col] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

export function credits(amount: number): string {
  return `${amount} credit${amount === 1 ? '' : 's'}`
}

/** Whole numbers with runs folded: 4, 6, 8 is "4/6/8"; 2 to 10, then 12 and 15 is "2-10/12/15". */
export function spans(numbers: readonly number[]): string {
  const parts: string[] = []
  for (let i = 0; i < numbers.length; ) {
    let j = i
    while (numbers[j + 1] === (numbers[j] as number) + 1) j++
    parts.push(j - i >= 2 ? `${numbers[i]}-${numbers[j]}` : numbers.slice(i, j + 1).join('/'))
    i = j + 1
  }
  return parts.join('/')
}
