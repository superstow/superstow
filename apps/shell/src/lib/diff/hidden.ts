/**
 * Characters a line can hold that show as nothing, or change how the text
 * around them reads: zero-width and format characters, direction controls,
 * controls, unusual spaces, tag characters and stray variation selectors. In a
 * diff someone reads before accepting an agent's text they are swapped for
 * named marks, so the line looks like what would be saved. Nothing here
 * changes the text itself.
 *
 * Text that needs some of them keeps them unmarked: a joiner right after an
 * Indic virama, a ZWNJ that stops an Arabic-script join, a ZWJ between two
 * emoji, one emoji variation selector after an emoji, and the tags of the
 * three real subdivision flags. Anything less certain is marked.
 */

/** A hidden character, or a run of tag characters, as a mark. */
export type HiddenMark = {
  /** Short text shown in place of it. */
  readonly label: string;
  /** What it is, with its code point, for a hover. */
  readonly title: string;
};

export type Revealed = string | HiddenMark;

/** Characters that may be hidden: formats, controls, ignorables, the Braille
 *  blank, and every space but the plain and the ideographic one. */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} \u3000]/u;

/** Names for the ones people meet; the rest show their code point. */
const NAMES: ReadonlyMap<number, readonly [string, string]> = new Map([
  [0x00, ["NUL", "null character"]],
  [0xa0, ["NBSP", "no-break space"]],
  [0xad, ["SHY", "soft hyphen"]],
  [0x34f, ["CGJ", "combining grapheme joiner"]],
  [0x61c, ["ALM", "Arabic letter mark"]],
  [0x200b, ["ZWSP", "zero-width space"]],
  [0x200c, ["ZWNJ", "zero-width non-joiner"]],
  [0x200d, ["ZWJ", "zero-width joiner"]],
  [0x200e, ["LRM", "left-to-right mark"]],
  [0x200f, ["RLM", "right-to-left mark"]],
  [0x2028, ["LSEP", "line separator"]],
  [0x2029, ["PSEP", "paragraph separator"]],
  [0x202a, ["LRE", "left-to-right embedding"]],
  [0x202b, ["RLE", "right-to-left embedding"]],
  [0x202c, ["PDF", "pop directional formatting"]],
  [0x202d, ["LRO", "left-to-right override"]],
  [0x202e, ["RLO", "right-to-left override"]],
  [0x202f, ["NNBSP", "narrow no-break space"]],
  [0x2060, ["WJ", "word joiner"]],
  [0x2066, ["LRI", "left-to-right isolate"]],
  [0x2067, ["RLI", "right-to-left isolate"]],
  [0x2068, ["FSI", "first strong isolate"]],
  [0x2069, ["PDI", "pop directional isolate"]],
  [0xfeff, ["ZWNBSP", "zero-width no-break space"]],
]);

const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const VS15 = 0xfe0e;
const VS16 = 0xfe0f;
/** Tag characters that stand for printable ASCII, offset by this. */
const TAG_BASE = 0xe0000;
const isTagText = (cp: number) => cp >= 0xe0020 && cp <= 0xe007e;

/** Viramas of the Indic scripts: a joiner right after one picks how a
 *  conjunct is drawn. Anywhere else in these scripts it does nothing. */
const VIRAMA = /[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA]/u;
const INDIC_LETTER = /[\u0900-\u0DFF]/u;
/** Arabic letters, and those among them that join only to the right or not
 *  at all. A ZWNJ is wanted only where it stops a join: after a letter that
 *  joins on both sides, before one that joins to the right. */
const ARABIC_LETTER =
  /[\u0620-\u064A\u066E\u066F\u0671-\u06D3\u06D5\u06EE\u06EF\u06FA-\u06FC\u06FF]/u;
const ARABIC_NOT_DUAL =
  /[\u0621-\u0625\u0627\u0629\u062F-\u0632\u0648\u0671-\u0677\u0688-\u0699\u06C0\u06C3-\u06CB\u06CD\u06CF\u06D2\u06D3\u06D5\u06EE\u06EF]/u;
const ARABIC_NON_JOINING = /[\u0621\u0674]/u;
const LETTER = /[\p{L}\p{M}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SKIN_TONE = /\p{Emoji_Modifier}/u;
const EMOJI = /\p{Emoji}/u;
const HAN = /\p{Script=Han}/u;
/** The three subdivision flags there are: England, Scotland, Wales. Any other
 *  run of tags after a black flag draws as the flag alone, so it is marked. */
const TAG_FLAG =
  /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;

type Spans = ReadonlyArray<readonly [number, number]>;

const charOf = (cp: number | undefined) => (cp === undefined ? "" : String.fromCodePoint(cp));

/** The code point that ends just before `i`. */
function before(text: string, i: number): number | undefined {
  if (i <= 0) return undefined;
  const low = text.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.codePointAt(i - 2);
  }
  return low;
}

/** Spans `[start, end)` of the subdivision flags in `text`. */
function flagSpans(text: string): Spans {
  if (!text.includes("\u{1F3F4}")) return [];
  return [...text.matchAll(TAG_FLAG)].map((m) => [m.index, m.index + m[0].length] as const);
}

/** Whether an emoji ends just before `i`: its picture or skin tone, or its
 *  emoji style selector when that follows an emoji. */
function emojiEndsAt(text: string, i: number): boolean {
  const prev = before(text, i);
  if (prev === VS16) return EMOJI.test(charOf(before(text, i - 1)));
  const c = charOf(prev);
  return PICTOGRAPH.test(c) || SKIN_TONE.test(c);
}

/** Whether a joiner at `i`, between `prev` and `next`, changes how they draw. */
function joins(cp: number, prev: string, next: string): boolean {
  if (VIRAMA.test(prev)) return INDIC_LETTER.test(next) && LETTER.test(next);
  return (
    cp === ZWNJ &&
    ARABIC_LETTER.test(prev) &&
    !ARABIC_NOT_DUAL.test(prev) &&
    ARABIC_LETTER.test(next) &&
    !ARABIC_NON_JOINING.test(next)
  );
}

/** Whether the code point at `i` is one that reads fine where it is. Where
 *  in doubt it is marked: a mark on real text is noise, a hidden one is not. */
function wanted(text: string, i: number, cp: number, flags: Spans): boolean {
  if (cp === 0x09) return true;
  const prev = charOf(before(text, i));
  const next = charOf(text.codePointAt(i + charOf(cp).length));
  if (cp === ZWJ && emojiEndsAt(text, i) && PICTOGRAPH.test(next)) return true;
  if (cp === ZWJ || cp === ZWNJ) return joins(cp, prev, next);
  if (cp === VS15 || cp === VS16) return EMOJI.test(prev);
  if (cp >= 0xe0100 && cp <= 0xe01ef) return HAN.test(prev);
  if (cp >= 0xe0020 && cp <= 0xe007f) return flags.some(([s, e]) => i > s && i < e);
  return false;
}

function hex(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Tag characters spell out ASCII that shows as nothing: a run is one mark. */
const TAG_TITLE = `hidden tag text (${hex(TAG_BASE + 0x20)} to ${hex(TAG_BASE + 0x7e)})`;

function markFor(cp: number): HiddenMark {
  const named = NAMES.get(cp);
  if (named) return { label: named[0], title: `${named[1]} (${hex(cp)})` };
  const what = /\p{Zs}/u.test(charOf(cp))
    ? "unusual space"
    : /\p{Cc}/u.test(charOf(cp))
      ? "control character"
      : "invisible character";
  return { label: hex(cp), title: `${what} (${hex(cp)})` };
}

/**
 * Reveals parts of one line: `text[from, to)` with its hidden characters as
 * marks. The rest of the line is the context that decides whether a joiner or
 * selector at an edge is wanted, so a line cut into changed words reads the
 * same as the whole line.
 */
export function revealer(text: string): (from?: number, to?: number) => ReadonlyArray<Revealed> {
  let flags: Spans | undefined;
  return (from = 0, to = text.length) => {
    const part = text.slice(from, to);
    // Most lines have none: one native scan, rather than one per character.
    if (!HIDDEN.test(part)) return part === "" ? [] : [part];
    flags ??= flagSpans(text);
    const out: Revealed[] = [];
    let plain = from;
    for (let i = from; i < to; ) {
      const cp = text.codePointAt(i) ?? 0;
      const size = cp > 0xffff ? 2 : 1;
      if (HIDDEN.test(text.slice(i, i + size)) && !wanted(text, i, cp, flags)) {
        if (plain < i) out.push(text.slice(plain, i));
        const last = out.at(-1);
        if (!isTagText(cp)) out.push(markFor(cp));
        else if (typeof last === "object" && last.title === TAG_TITLE) {
          out[out.length - 1] = { ...last, label: last.label + String.fromCharCode(cp - TAG_BASE) };
        } else out.push({ label: `TAG ${String.fromCharCode(cp - TAG_BASE)}`, title: TAG_TITLE });
        plain = i + size;
      }
      i += size;
    }
    if (plain < to) out.push(text.slice(plain, to));
    return out;
  };
}
