/** "1 file", "1,200 files": a number with its word. */
export const counted = (n: number, one: string): string =>
  `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
