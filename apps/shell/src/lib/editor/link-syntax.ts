/** Where the `]]` closing a link whose text starts at `start` is, or -1 when
 *  it is empty or the line ends first. */
export function linkEnd(body: string, start: number, to: number): number {
  for (let i = start; i < to - 1; i++) {
    const c = body.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) return -1;
    if (c === 0x5d && body.charCodeAt(i + 1) === 0x5d) return i === start ? -1 : i;
  }
  return -1;
}
