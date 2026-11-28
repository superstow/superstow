/** Where on screen a point in some text is: what a list under the caret
 *  hangs from. */
export type Anchor = { readonly left: number; readonly top: number; readonly bottom: number };

/** The styles that decide where text in a text area wraps and sits. */
const COPIED = [
  "boxSizing",
  "width",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderStyle",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "textIndent",
  "tabSize",
  "wordSpacing",
] as const;

/**
 * Where character `index` of a text area's value is drawn. A text area cannot
 * say, so an invisible copy of it, with the same wrapping, holds the text up
 * to there and a marker after it, and the marker is measured.
 */
export function textareaCaretRect(area: HTMLTextAreaElement, index: number): Anchor {
  const box = area.getBoundingClientRect();
  const style = getComputedStyle(area);
  const mirror = document.createElement("div");
  for (const prop of COPIED) mirror.style[prop] = style[prop];
  // The width text wraps in, without a scrollbar the area may show: its
  // inner width (padding included) and its borders.
  if (area.clientWidth > 0) {
    mirror.style.boxSizing = "border-box";
    mirror.style.width = `${area.clientWidth + Number.parseFloat(style.borderLeftWidth || "0") + Number.parseFloat(style.borderRightWidth || "0")}px`;
  }
  mirror.style.position = "fixed";
  mirror.style.visibility = "hidden";
  mirror.style.top = "0";
  mirror.style.left = "0";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.overflow = "hidden";
  mirror.textContent = area.value.slice(0, index);
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.append(marker);
  document.body.append(mirror);
  const at = marker.getBoundingClientRect();
  const from = mirror.getBoundingClientRect();
  mirror.remove();
  const left = box.left + (at.left - from.left) - area.scrollLeft;
  const top = box.top + (at.top - from.top) - area.scrollTop;
  const height = at.height || Number.parseFloat(style.lineHeight) || 16;
  return { left, top, bottom: top + height };
}
