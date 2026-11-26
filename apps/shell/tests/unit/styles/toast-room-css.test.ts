/**
 * The workspace leaves the room a toast claims (`--toast-room`, set by the
 * toast stack while one shows) around its main column at every width, so the
 * last control on a page can always be scrolled clear of the toast.
 *
 * jsdom applies no media queries and resolves no `var()`, so this reads the
 * real stylesheet, evaluates its width queries for a given viewport, and asks
 * which rules that give up the toast's room match the page's main column or
 * one of its ancestors. The landing page's demo frame is not where the toast
 * sits, so it must never give up that room.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHELL_CSS = resolve(HERE, "..", "..", "..", "src", "styles", "shell.css");

function loadSheet(): CSSStyleSheet {
  const style = document.createElement("style");
  style.textContent = readFileSync(SHELL_CSS, "utf8");
  document.head.append(style);
  return style.sheet as CSSStyleSheet;
}

/** Width queries only; any other media feature counts as not matching. */
function mediaMatches(mediaText: string, width: number): boolean {
  const features = mediaText.split(/\band\b/).map((part) => part.trim());
  return features.every((feature) => {
    const min = /^\(min-width:\s*(\d+)px\)$/.exec(feature);
    if (min) return width >= Number(min[1]);
    const max = /^\(max-width:\s*(\d+)px\)$/.exec(feature);
    if (max) return width <= Number(max[1]);
    return false;
  });
}

function roomSelectors(rules: CSSRuleList, width: number): string[] {
  const out: string[] = [];
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSMediaRule) {
      if (mediaMatches(rule.media.mediaText, width))
        out.push(...roomSelectors(rule.cssRules, width));
    } else if (rule instanceof CSSStyleRule) {
      if (/padding-bottom:[^;]*--toast-room/.test(rule.cssText)) out.push(rule.selectorText);
    }
  }
  return out;
}

/** Does any rule that gives up the toast's room apply to `main` or above it? */
function leavesRoom(sheet: CSSStyleSheet, main: HTMLElement, width: number): boolean {
  const selectors = roomSelectors(sheet.cssRules, width);
  for (let el: HTMLElement | null = main; el; el = el.parentElement) {
    if (selectors.some((selector) => el?.matches(selector))) return true;
  }
  return false;
}

function frame(extraClass = ""): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = `<div class="app-frame ${extraClass}"><div class="app-body"><main class="app-main"></main></div></div>`;
  document.body.append(root);
  return root.querySelector(".app-main") as HTMLElement;
}

afterEach(() => {
  for (const el of Array.from(document.head.querySelectorAll("style"))) el.remove();
  document.body.innerHTML = "";
});

describe("toast room in the workspace frame", () => {
  it.each([
    390, 767, 768, 900, 1023, 1280,
  ])("leaves the room around the main column at %ipx", (width) => {
    const sheet = loadSheet();
    expect(leavesRoom(sheet, frame(), width)).toBe(true);
  });

  it.each([390, 900, 1280])("leaves no room in the landing page's demo frame at %ipx", (width) => {
    const sheet = loadSheet();
    expect(leavesRoom(sheet, frame("app-demo"), width)).toBe(false);
  });
});
