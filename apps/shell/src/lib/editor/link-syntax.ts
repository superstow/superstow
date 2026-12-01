/**
 * Where a link's text `[[inner]]` ends, as the tokenizer's rule and the scan
 * that pins links in a note's text both read it: at the first `]]` on the same
 * line, so the text may hold a `[` or a lone `]`. A backslash inside escapes
 * nothing. Returns where that `]]` is in `src[start, to)`, or -1 when the text
 * is empty or the line ends first.
 *
 * The scan reads a note as written, where a line may end in `\r`; the tokenizer
 * reads it after markdown-it has turned every line ending into `\n`.
 */
export function wikilinkEnd(src: string, start: number, to: number): number {
  for (let i = start; i < to - 1; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) return -1;
    if (c === 0x5d && src.charCodeAt(i + 1) === 0x5d) return i === start ? -1 : i;
  }
  return -1;
}
