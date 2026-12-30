/**
 * Characters a line can hold that show as nothing, or change how the text
 * around them reads: zero-width and format characters, direction controls,
 * controls, unusual spaces, tag characters, stray variation selectors and
 * combining marks stacked past what any script needs. Where someone reads an
 * agent's text before accepting it they are swapped for named marks, so the
 * text looks like what would be saved. Words that mix Latin letters with
 * Cyrillic or Greek ones that look the same are flagged too. Nothing here
 * changes the text itself.
 *
 * Text that needs some of them keeps them unmarked: a joiner after a virama
 * before a letter of the same script, a ZWNJ that stops an Arabic-script join
 * and a ZWJ that forces one, a ZWJ inside a known emoji sequence, one emoji
 * variation selector after an emoji, Han and Mongolian variants, an RLM inside
 * right-to-left text, and the tags of the three real subdivision flags.
 * Anything less certain is marked: a mark on real text is noise, a hidden one
 * is the bug.
 */

/** A hidden character, or a run of them, as a mark. */
export type HiddenMark = {
  readonly kind: "hidden";
  /** Short text shown in place of it. */
  readonly label: string;
  /** What it is, with its code point, for a hover. */
  readonly title: string;
  /** The characters it stands for, as saved. */
  readonly text: string;
};

/** A word that mixes Latin letters with Cyrillic or Greek look-alikes. */
export type MixedWord = {
  readonly kind: "mixed";
  readonly text: string;
  /** Which scripts it mixes, with the look-alikes' code points. */
  readonly title: string;
};

export type Revealed = string | HiddenMark | MixedWord;

export type RevealOptions = {
  /** Line breaks are part of the text, as in a note's body, not hidden. */
  readonly multiline?: boolean;
};

/** Characters that may be hidden: formats, controls, ignorables, the Braille
 *  blank, and every space but the plain and the ideographic one. With them,
 *  the combining marks that draw a line through or under a letter: a run of
 *  them looks like text struck out or underlined, as a change is. */
const HIDDEN_CLASS =
  "[\\u0332\\u0333\\u0335-\\u0338\\u0347\\u035F\\u20D2\\u20D3\\u20D8-\\u20DA\\u20E5\\u20E6\\u20EA\\u20EB\\uFE2B-\\uFE2D\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Default_Ignorable_Code_Point}\\u2800]|[^\\P{Zs} \\u3000]";
const HIDDEN = new RegExp(HIDDEN_CLASS, "u");
const HIDDEN_SCAN = new RegExp(HIDDEN_CLASS, "gu");

/** Names for the ones people meet; the rest show their code point. */
const NAMES: ReadonlyMap<number, readonly [string, string]> = new Map([
  [0x00, ["NUL", "null character"]],
  [0xa0, ["NBSP", "no-break space"]],
  [0xad, ["SHY", "soft hyphen"]],
  [0x34f, ["CGJ", "combining grapheme joiner"]],
  [0x332, ["UNDERLINE", "combining low line"]],
  [0x333, ["UNDERLINE", "combining double low line"]],
  [0x335, ["STRIKE", "combining short stroke"]],
  [0x336, ["STRIKE", "combining long stroke"]],
  [0x337, ["STRIKE", "combining short slash"]],
  [0x338, ["STRIKE", "combining long slash"]],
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

const LF = 0x0a;
const CR = 0x0d;
const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const RLM = 0x200f;
const VS15 = 0xfe0e;
const VS16 = 0xfe0f;
/** Tag characters that stand for printable ASCII, offset by this. */
const TAG_BASE = 0xe0000;
const isTagText = (cp: number) => cp >= 0xe0020 && cp <= 0xe007e;

/** The most combining marks one letter takes in real text: Vietnamese stacks
 *  two, an Indic syllable or a pointed Hebrew letter three. */
const MAX_MARKS = 3;
const MARK_RUN_SOURCE = `\\p{M}{${MAX_MARKS + 1},}`;
const MARK_RUN = new RegExp(MARK_RUN_SOURCE, "u");
const MARK_RUNS = new RegExp(MARK_RUN_SOURCE, "gu");

/** Viramas, and the Khmer coeng: a joiner right after one picks how a conjunct
 *  is drawn, when a letter of the same script follows. Thai, Lao and Myanmar
 *  have virama-like signs but use no joiner after them. */
const VIRAMA =
  /[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D3B\u0D3C\u0D4D\u0DCA\u0F84\u1714\u1715\u1734\u17D2\u1A60\u1B44\u1BAA\u1BAB\u1BF2\u1BF3\uA806\uA8C4\uA953\uA9C0\uAAF6\uABED\u{10A3F}\u{11046}\u{110B9}\u{11133}\u{11134}\u{111C0}\u{11235}\u{112EA}\u{1134D}\u{11442}\u{114C2}\u{115BF}\u{1163F}\u{116B6}\u{1172B}]/u;
/** The scripts of those viramas. */
const VIRAMA_SCRIPTS = [
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
  "Tibetan",
  "Tagalog",
  "Hanunoo",
  "Khmer",
  "Tai_Tham",
  "Balinese",
  "Sundanese",
  "Batak",
  "Syloti_Nagri",
  "Saurashtra",
  "Rejang",
  "Javanese",
  "Meetei_Mayek",
  "Kharoshthi",
  "Brahmi",
  "Kaithi",
  "Chakma",
  "Sharada",
  "Khojki",
  "Khudawadi",
  "Grantha",
  "Newa",
  "Tirhuta",
  "Siddham",
  "Modi",
  "Takri",
  "Ahom",
].map((script) => new RegExp(`\\p{Script=${script}}`, "u"));
/** Letters that a virama and ZWJ at the end of a word turn into khanda ta
 *  (Bengali ta) or a chillu (Malayalam nna, na, ra, la, lla and ka). */
const WORD_END_FORM = /[\u09A4\u0D23\u0D28\u0D30\u0D32\u0D33\u0D15]/u;
const WORD_END_VIRAMA = /[\u09CD\u0D4D]/u;
/** What may follow the end of a word. */
const WORD_BREAK = /[\p{P}\p{Z}\s]/u;
/** Arabic letters, and those among them that join only to the right or not
 *  at all. */
const ARABIC_LETTER =
  /[\u0620-\u064A\u066E\u066F\u0671-\u06D3\u06D5\u06EE\u06EF\u06FA-\u06FC\u06FF]/u;
const ARABIC_NOT_DUAL =
  /[\u0621-\u0625\u0627\u0629\u062F-\u0632\u0648\u0671-\u0677\u0688-\u0699\u06C0\u06C3-\u06CB\u06CD\u06CF\u06D2\u06D3\u06D5\u06EE\u06EF]/u;
const ARABIC_NON_JOINING = /[\u0621\u0674]/u;
const LETTER = /\p{L}/u;
const MARK = /\p{M}/u;
/** Letters of the scripts written right to left. */
const RTL_SCRIPT =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
const RTL_LETTER = new RegExp(`(?=\\p{L})${RTL_SCRIPT.source}`, "u");
/** Code points whose bidi class is R, AL or AN (Unicode 17.0.0), with the
 *  unassigned ones in right-to-left blocks at their default class, as
 *  inclusive [first, last] pairs sorted by first. Generated from Python's
 *  unicodedata.bidirectional() plus the default ranges in the header of
 *  DerivedBidiClass.txt; regenerate the same way for a later Unicode. */
const RTL_RANGES: readonly number[] = [
  0x590, 0x590, 0x5be, 0x5be, 0x5c0, 0x5c0, 0x5c3, 0x5c3, 0x5c6, 0x5c6, 0x5c8, 0x605, 0x608, 0x608,
  0x60b, 0x60b, 0x60d, 0x60d, 0x61b, 0x64a, 0x660, 0x669, 0x66b, 0x66f, 0x671, 0x6d5, 0x6dd, 0x6dd,
  0x6e5, 0x6e6, 0x6ee, 0x6ef, 0x6fa, 0x710, 0x712, 0x72f, 0x74b, 0x7a5, 0x7b1, 0x7ea, 0x7f4, 0x7f5,
  0x7fa, 0x7fc, 0x7fe, 0x815, 0x81a, 0x81a, 0x824, 0x824, 0x828, 0x828, 0x82e, 0x858, 0x85c, 0x896,
  0x8a0, 0x8c9, 0x8e2, 0x8e2, 0x200f, 0x200f, 0xfb1d, 0xfb1d, 0xfb1f, 0xfb28, 0xfb2a, 0xfbc2,
  0xfbd3, 0xfd3d, 0xfd50, 0xfd8f, 0xfd92, 0xfdc7, 0xfdf0, 0xfdfc, 0xfe70, 0xfefe, 0x10800, 0x1091e,
  0x10920, 0x10a00, 0x10a04, 0x10a04, 0x10a07, 0x10a0b, 0x10a10, 0x10a37, 0x10a3b, 0x10a3e, 0x10a40,
  0x10ae4, 0x10ae7, 0x10b38, 0x10b40, 0x10d23, 0x10d28, 0x10d68, 0x10d6f, 0x10eaa, 0x10ead, 0x10ecf,
  0x10ed9, 0x10ef9, 0x10f00, 0x10f45, 0x10f51, 0x10f81, 0x10f86, 0x10fff, 0x1e800, 0x1e8cf, 0x1e8d7,
  0x1e943, 0x1e94b, 0x1eeef, 0x1eef2, 0x1efff,
];
/** Code points whose bidi class is EN: digits, and the superscripts and other
 *  numbers that act as them (same source). */
const EN_RANGES: readonly number[] = [
  0x30, 0x39, 0xb2, 0xb3, 0xb9, 0xb9, 0x6f0, 0x6f9, 0x2070, 0x2070, 0x2074, 0x2079, 0x2080, 0x2089,
  0x2488, 0x249b, 0xff10, 0xff19, 0x102e1, 0x102fb, 0x1ccf0, 0x1ccf9, 0x1d7ce, 0x1d7ff, 0x1f100,
  0x1f10a, 0x1fbf0, 0x1fbf9,
];

/** Whether `cp` falls in one of the [first, last] pairs of `ranges`. */
function inRanges(ranges: readonly number[], cp: number): boolean {
  let lo = 0;
  let hi = ranges.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < (ranges[mid * 2] ?? 0)) hi = mid - 1;
    else if (cp > (ranges[mid * 2 + 1] ?? 0)) lo = mid + 1;
    else return true;
  }
  return false;
}
/** A letter or number: left to right, unless it is in RTL_RANGES. */
const LTR_CHAR = /[\p{L}\p{Nl}\p{Nd}]/u;
/** What takes no direction of its own: digits, punctuation, spaces. */
const NEUTRAL = /[\p{Nd}\p{P}\p{Z}]/u;
const NEUTRAL_OR_MARK = /[\p{Nd}\p{P}\p{Z}\p{M}]/u;
const FORMAT = /\p{Cf}/u;
const MONGOLIAN_LETTER = /[\u1820-\u1878\u1880-\u18AA]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SKIN_TONE = /\p{Emoji_Modifier}/u;
const EMOJI = /\p{Emoji}/u;
/** A keycap's base: an emoji selector after one is wanted only before U+20E3. */
const KEYCAP_BASE = /[0-9#*]/u;
const KEYCAP = 0x20e3;
/** What starts an emoji ZWJ sequence: people and body parts (the skin tone
 *  bases), and the flags, animals, faces, hearts and things that begin the
 *  others, or come before a later ZWJ in one. */
const ZWJ_BASE =
  /[\p{Emoji_Modifier_Base}\u{1F3F3}\u{1F3F4}\u{1F415}\u{1F408}\u{1F43B}\u{1F426}\u{1F34B}\u{1F344}\u26D3\u{1F642}\u{1F441}\u{1F636}\u{1F62E}\u{1F635}\u2764\u{1F46F}\u{1F93C}\u{1F9DE}\u{1F9DF}\u{1F48B}\u{1F91D}]/u;
/** What comes after a ZWJ in the emoji sequences there are: family members,
 *  the tools of a profession, hair, gender signs, and the parts of the
 *  rainbow, trans and pirate flags, animals, faces and hearts. */
const ZWJ_SEQUENCE_PART =
  /[\u{1F466}-\u{1F469}\u{1F9D1}\u{1F9D2}\u{1F48B}\u2764\u{1F91D}\u{1FAF2}\u2695\u2696\u2708\u{1F33E}\u{1F373}\u{1F37C}\u{1F384}\u{1F393}\u{1F3A4}\u{1F3A8}\u{1F3EB}\u{1F3ED}\u{1F4BB}\u{1F4BC}\u{1F527}\u{1F52C}\u{1F680}\u{1F692}\u{1F9AF}\u{1F9BC}\u{1F9BD}\u{1F9B0}-\u{1F9B3}\u2640\u2642\u26A7\u{1F308}\u2620\u2B1B\u{1F9BA}\u2744\u{1F525}\u{1F7E9}\u{1F7EB}\u{1F5E8}\u{1F32B}\u{1F4A8}\u{1F4AB}\u2194\u2195\u{1FA79}\u{1F4A5}\u27A1]/u;
const GENDER_SIGN = /[\u2640\u2642]/u;
/** People already a man, woman, boy, girl, baby or elder: no sign follows. */
const GENDERED_PERSON = /[\u{1F466}-\u{1F469}\u{1F474}-\u{1F476}]/u;
/** The three subdivision flags there are: England, Scotland, Wales. Any other
 *  run of tags after a black flag draws as the flag alone, so it is marked. */
const TAG_FLAG =
  /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;

/** Cyrillic and Greek letters that look like Latin ones. */
const LOOKALIKE =
  /[\u0405\u0406\u0408\u0410\u0412\u0415\u041A\u041C\u041D\u041E\u0420\u0421\u0422\u0425\u0430\u0435\u043E\u0440\u0441\u0443\u0445\u0455\u0456\u0458\u04AE\u04AF\u04BB\u04C0\u04CF\u0501\u051B\u051D\u0391\u0392\u0395\u0396\u0397\u0399\u039A\u039C\u039D\u039F\u03A1\u03A4\u03A5\u03A7\u03B1\u03B9\u03BA\u03BD\u03BF\u03C1\u03C5\u03F2\u03F3]/u;
const LATIN = /\p{Script=Latin}/u;
const DIGIT = /\p{Nd}/u;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const WORD = /[\p{L}\p{M}\p{Nd}]+/gu;

type Span = {
  readonly start: number;
  readonly end: number;
  readonly title: string;
  /** How many characters, for a run of marks. */
  readonly count?: number;
};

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

/** The nearest character before `i` that `skip` does not match. */
function backPast(text: string, i: number, skip: RegExp): string {
  for (let at = i; at > 0; ) {
    const c = charOf(before(text, at));
    if (!skip.test(c)) return c;
    at -= c.length;
  }
  return "";
}

/** The nearest character from `i` on that `skip` does not match. */
function onPast(text: string, i: number, skip: RegExp): string {
  for (let at = i; at < text.length; ) {
    const c = charOf(text.codePointAt(at));
    if (!skip.test(c)) return c;
    at += c.length;
  }
  return "";
}

/** Where the tags of the subdivision flags in `text` are. */
function flagTags(text: string): ReadonlySet<number> {
  const out = new Set<number>();
  if (!text.includes("\u{1F3F4}")) return out;
  // The black flag is two units; the tags after it, two each.
  for (const m of text.matchAll(TAG_FLAG)) {
    for (let at = m.index + 2; at < m.index + m[0].length; at += 2) out.add(at);
  }
  return out;
}

function hex(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** The distinct code points of `text`, as "U+0301, U+0302". */
function codesOf(text: string): string {
  return [...new Set(Array.from(text, (c) => c.codePointAt(0) ?? 0))].map(hex).join(", ");
}

/** Runs of combining marks on one letter past what any script needs. */
function markRuns(text: string): ReadonlyArray<Span> {
  return [...text.matchAll(MARK_RUNS)].map((m) => {
    const count = Array.from(m[0]).length;
    return {
      start: m.index,
      end: m.index + m[0].length,
      count,
      title: `${count} combining marks on one letter (${codesOf(m[0])})`,
    };
  });
}

/** Words that mix Latin letters, or digits, with Cyrillic or Greek letters
 *  that look like Latin ones. */
function mixedWords(text: string): ReadonlyArray<Span> {
  if (!LOOKALIKE.test(text) || !(LATIN.test(text) || DIGIT.test(text))) return [];
  const out: Span[] = [];
  for (const m of text.matchAll(WORD)) {
    const letters = Array.from(m[0]);
    const alike = letters.filter((c) => LOOKALIKE.test(c));
    if (alike.length === 0) continue;
    const latin = letters.some((c) => LATIN.test(c));
    if (!latin && !letters.some((c) => DIGIT.test(c))) continue;
    const scripts = [...new Set(alike.map((c) => (CYRILLIC.test(c) ? "Cyrillic" : "Greek")))].sort(
      (a, b) => (a < b ? -1 : 1),
    );
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      title: `mixes ${latin ? "Latin" : "digits"} and ${scripts.join(" and ")} letters that look like Latin ones (${codesOf(alike.join(""))})`,
    });
  }
  return out;
}

/** Whether a line of `text` holds a right-to-left character (bidi class R,
 *  AL or AN) and a left-to-right one or a number: the bidi algorithm may then
 *  show its words in another order than they are saved in. */
export function mixesDirections(text: string): boolean {
  let rtl = false;
  let ltr = false;
  for (const c of text) {
    if (c === "\n" || c === "\r") {
      rtl = false;
      ltr = false;
      continue;
    }
    const cp = c.codePointAt(0) ?? 0;
    if (inRanges(RTL_RANGES, cp)) rtl = true;
    else if (LTR_CHAR.test(c) || inRanges(EN_RANGES, cp)) ltr = true;
    if (rtl && ltr) return true;
  }
  return false;
}

/** Whether an emoji that starts a ZWJ sequence ends just before `i`: alone,
 *  with its skin tone, or with its emoji style selector. */
function sequenceBaseEndsAt(text: string, i: number, next: string): boolean {
  let prev = before(text, i);
  if (prev === VS16) prev = before(text, i - 1);
  else if (SKIN_TONE.test(charOf(prev))) prev = before(text, i - 2);
  const c = charOf(prev);
  // A gender sign goes on a role or activity, never on a gendered person.
  if (GENDER_SIGN.test(next) && GENDERED_PERSON.test(c)) return false;
  return PICTOGRAPH.test(c) && ZWJ_BASE.test(c);
}

const isJoiner = (c: string) => c === "\u200C" || c === "\u200D";

const isArabicLetter = (c: string) => ARABIC_LETTER.test(c);
const joinsBothSides = (c: string) => isArabicLetter(c) && !ARABIC_NOT_DUAL.test(c);
const joinsRight = (c: string) => isArabicLetter(c) && !ARABIC_NON_JOINING.test(c);

/** Whether a joiner at `i`, between `prev` and `next`, changes how they draw.
 *  A second joiner next to it never does. */
function joins(text: string, i: number, cp: number, prev: string, next: string): boolean {
  if (isJoiner(prev) || isJoiner(next)) return false;
  if (VIRAMA.test(prev)) {
    // Khanda ta and the chillus end a word.
    if (
      cp === ZWJ &&
      WORD_END_VIRAMA.test(prev) &&
      WORD_END_FORM.test(charOf(before(text, i - 1))) &&
      (next === "" || WORD_BREAK.test(next))
    ) {
      return true;
    }
    const script = VIRAMA_SCRIPTS.find((s) => s.test(prev));
    return LETTER.test(next) && !!script?.test(next);
  }
  // Harakat on either side do not change how the letters join.
  const letter = backPast(text, i, MARK);
  const after = onPast(text, i + 1, MARK);
  if (isJoiner(letter) || isJoiner(after)) return false;
  // A ZWNJ stops a join: after a letter that joins on both sides, before one
  // that joins to the right.
  if (cp === ZWNJ) return joinsBothSides(letter) && joinsRight(after);
  // A ZWJ forces a join on one side only: between letters that join anyway it
  // does nothing.
  return (
    joinsBothSides(letter) !== joinsRight(after) &&
    (isArabicLetter(letter) || isArabicLetter(after))
  );
}

const isRtlLetter = (c: string) => RTL_LETTER.test(c);

/** Whether the code point at `i` is one that reads fine where it is. */
function wanted(
  text: string,
  i: number,
  cp: number,
  flags: ReadonlySet<number>,
  multiline: boolean,
): boolean {
  if (cp === 0x09) return true;
  if (multiline && (cp === LF || (cp === CR && text.charCodeAt(i + 1) === LF))) return true;
  const size = cp > 0xffff ? 2 : 1;
  const prev = charOf(before(text, i));
  const next = charOf(text.codePointAt(i + size));
  if (cp === ZWJ && ZWJ_SEQUENCE_PART.test(next) && sequenceBaseEndsAt(text, i, next)) return true;
  if (cp === ZWJ || cp === ZWNJ) return joins(text, i, cp, prev, next);
  // An RLM settles where right-to-left text meets digits, punctuation or a
  // space. Between two letters, or next to another format character, it
  // settles nothing.
  if (cp === RLM) {
    if (!NEUTRAL.test(prev) && !NEUTRAL.test(next)) return false;
    if (FORMAT.test(prev) || FORMAT.test(next)) return false;
    return (
      isRtlLetter(backPast(text, i, NEUTRAL_OR_MARK)) ||
      isRtlLetter(onPast(text, i + size, NEUTRAL_OR_MARK))
    );
  }
  if (cp === VS15 || cp === VS16) {
    if (KEYCAP_BASE.test(prev)) return text.codePointAt(i + size) === KEYCAP;
    return EMOJI.test(prev);
  }
  // Variation selectors after Han letters are not wanted either: one per
  // letter can carry a byte of hidden text.
  if (cp === 0x180b || cp === 0x180c || cp === 0x180d || cp === 0x180f) {
    return MONGOLIAN_LETTER.test(prev);
  }
  if (cp >= 0xe0020 && cp <= 0xe007f) return flags.has(i);
  return false;
}

/** Tag characters spell out ASCII that shows as nothing: a run is one mark. */
const TAG_TITLE = `hidden tag text (${hex(TAG_BASE + 0x20)} to ${hex(TAG_BASE + 0x7e)})`;

function markFor(cp: number): HiddenMark {
  const text = charOf(cp);
  const named = NAMES.get(cp);
  if (named) return { kind: "hidden", label: named[0], title: `${named[1]} (${hex(cp)})`, text };
  const what = /\p{Zs}/u.test(text)
    ? "unusual space"
    : /\p{Cc}/u.test(text)
      ? "control character"
      : MARK.test(text)
        ? "combining line"
        : "invisible character";
  return { kind: "hidden", label: hex(cp), title: `${what} (${hex(cp)})`, text };
}

/** Whether `text` may hold anything to reveal: one native scan or three. */
function suspect(text: string): boolean {
  return HIDDEN.test(text) || MARK_RUN.test(text) || (LOOKALIKE.test(text) && LATIN.test(text));
}

/**
 * Reveals parts of one text: `text[from, to)` with its hidden characters as
 * marks. The rest of the text is the context that decides whether a joiner or
 * selector at an edge is wanted, so a line cut into changed words reads the
 * same as the whole line.
 */
export function revealer(
  text: string,
  options: RevealOptions = {},
): (from?: number, to?: number) => ReadonlyArray<Revealed> {
  const multiline = options.multiline ?? false;
  let found:
    | {
        flags: ReadonlySet<number>;
        runs: ReadonlyArray<Span>;
        mixed: ReadonlyArray<Span>;
        hits: ReadonlyArray<number>;
      }
    | undefined;
  let clean: boolean | undefined;
  return (from = 0, to = text.length) => {
    const part = text.slice(from, to);
    // Most text has none: a few native scans, rather than one per character.
    clean ??= !suspect(text);
    if (clean) return part === "" ? [] : [part];
    found ??= {
      flags: flagTags(text),
      runs: markRuns(text),
      mixed: mixedWords(text),
      hits: [...text.matchAll(HIDDEN_SCAN)].map((m) => m.index),
    };
    const { flags, runs, mixed, hits } = found;
    const out: Revealed[] = [];

    // Both lists are in order and do not overlap, so one pass along each
    // keeps the whole scan linear: these are the first that end after `from`.
    let r = firstEndingAfter(runs, from);
    let w = firstEndingAfter(mixed, from);
    let h = firstAtOrAfter(hits, from);

    // Plain text, with the mixed words in it set apart.
    const plain = (start: number, end: number) => {
      let at = start;
      while (w < mixed.length && (mixed[w]?.end ?? 0) <= at) w++;
      for (let k = w; k < mixed.length; k++) {
        const word = mixed[k];
        if (!word || word.start >= end) break;
        const s = Math.max(word.start, at);
        const e = Math.min(word.end, end);
        if (at < s) out.push(text.slice(at, s));
        out.push({ kind: "mixed", text: text.slice(s, e), title: word.title });
        at = e;
      }
      if (at < end) out.push(text.slice(at, end));
    };

    let shown = from;
    for (let i = from; i < to; ) {
      while (r < runs.length && (runs[r]?.end ?? 0) <= i) r++;
      const run = runs[r];
      if (run && run.start <= i) {
        if (shown < i) plain(shown, i);
        const end = Math.min(run.end, to);
        out.push({
          kind: "hidden",
          label: `+${run.count} marks`,
          title: run.title,
          text: text.slice(i, end),
        });
        i = shown = end;
        continue;
      }
      // Skip ahead to the next character that may be hidden, or run of marks.
      while (h < hits.length && (hits[h] ?? 0) < i) h++;
      const hit = hits[h];
      let next = hit !== undefined && hit < to ? hit : to;
      if (run && run.start < next) next = run.start;
      if (next > i) {
        i = next;
        continue;
      }
      const cp = text.codePointAt(i) ?? 0;
      const size = cp > 0xffff ? 2 : 1;
      if (!wanted(text, i, cp, flags, multiline)) {
        if (shown < i) plain(shown, i);
        const last = out.at(-1);
        const char = charOf(cp);
        if (!isTagText(cp)) out.push(markFor(cp));
        else if (typeof last === "object" && last.kind === "hidden" && last.title === TAG_TITLE) {
          out[out.length - 1] = {
            ...last,
            label: last.label + String.fromCharCode(cp - TAG_BASE),
            text: last.text + char,
          };
        } else {
          out.push({
            kind: "hidden",
            label: `TAG ${String.fromCharCode(cp - TAG_BASE)}`,
            title: TAG_TITLE,
            text: char,
          });
        }
        shown = i + size;
      }
      i += size;
    }
    if (shown < to) plain(shown, to);
    return out;
  };
}

const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** Nothing in it but those, and the spaces between them. */
const SHOWS_NOTHING = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]+$/u;

/**
 * A changed part of a text as marks, when it holds nothing but characters
 * that show as nothing and spaces, or null. Plain spaces stay as text. Where such a character belongs it is not
 * marked, but when it is the whole of a change the change would not show.
 */
export function unseenChange(text: string): ReadonlyArray<string | HiddenMark> | null {
  if (!SHOWS_NOTHING.test(text) || !UNSEEN.test(text)) return null;
  return Array.from(text, (char) =>
    /[ \t\u3000]/.test(char) ? char : markFor(char.codePointAt(0) ?? 0),
  );
}

/** The index of the first of `sorted` at or after `at`, by halving. */
function firstAtOrAfter(sorted: ReadonlyArray<number>, at: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] ?? 0) < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The index of the first span that ends after `at`, by halving. */
function firstEndingAfter(spans: ReadonlyArray<Span>, at: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((spans[mid]?.end ?? 0) <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** `text` as one plain line, each mark as its label in brackets: for a hover
 *  title, which cannot hold marks. */
export function revealedPlain(text: string): string {
  return revealer(text)()
    .map((part) =>
      typeof part === "string" ? part : part.kind === "mixed" ? part.text : `[${part.label}]`,
    )
    .join("");
}
