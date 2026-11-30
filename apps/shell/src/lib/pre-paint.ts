import { DEFAULT_FONT_SCALE, SYSTEM_THEMES, THEMES, UI_PREFS_KEY } from "@/lib/theme";

const js = JSON.stringify;

/**
 * Runs before first paint, so a stored theme, font size or typeface shows from
 * the first frame. It is a copy of what `lib/theme` does at runtime, built from
 * that module's constants; a test checks the two agree.
 */
export const PRE_PAINT_SCRIPT = `(function(){try{var REGISTERED=${js(Object.keys(THEMES))};var ui=JSON.parse(localStorage.getItem(${js(UI_PREFS_KEY)})||'{}');var root=document.documentElement;var theme=ui.theme||'system';if(theme==='system'||REGISTERED.indexOf(theme)===-1){theme=window.matchMedia('(prefers-color-scheme: light)').matches?${js(SYSTEM_THEMES.light)}:${js(SYSTEM_THEMES.dark)};}root.dataset.theme=theme;if(ui.reduceMotion==='always')root.dataset.reduceMotion='always';if(ui.bodyTypeface==='sans')root.dataset.bodyTypeface='sans';if(ui.fontScale&&ui.fontScale!==${DEFAULT_FONT_SCALE})root.dataset.fontScale=String(ui.fontScale);}catch(e){}})();`;
