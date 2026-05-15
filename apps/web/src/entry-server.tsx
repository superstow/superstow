// @refresh reload
import { createHandler, StartServer } from "@solidjs/start/server";

const PRE_PAINT_SCRIPT = `(function(){try{var REGISTERED=['mondview-light','mondview-dark'];var FAMILY_DEFAULT_LIGHT='mondview-light';var FAMILY_DEFAULT_DARK='mondview-dark';var ui=JSON.parse(localStorage.getItem('mv-ui')||'{}');var root=document.documentElement;var theme=ui.theme||'system';if(theme==='system'||REGISTERED.indexOf(theme)===-1){theme=window.matchMedia('(prefers-color-scheme: light)').matches?FAMILY_DEFAULT_LIGHT:FAMILY_DEFAULT_DARK;}root.dataset.theme=theme;if(ui.reduceMotion==='always')root.dataset.reduceMotion='always';if(ui.density)root.dataset.density=ui.density;if(ui.sectionMarkers==='off')root.dataset.sectionMarkers='off';if(ui.fontScale&&ui.fontScale!==100)root.dataset.fontScale=String(ui.fontScale);if(ui.readingWidth&&ui.readingWidth!==720)root.style.setProperty('--reading-width',ui.readingWidth+'px');}catch(e){}})();`;

export default createHandler(() => (
  <StartServer
    document={({ assets, children, scripts }) => (
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="icon" href="/favicon.svg" />
          <title>mondview</title>
          {/* Pre-paint theme bootstrap. Must run synchronously before any
              rendered content to prevent flash of incorrect theme. */}
          <script innerHTML={PRE_PAINT_SCRIPT} />
          {assets}
        </head>
        <body>
          <div id="app">{children}</div>
          {scripts}
        </body>
      </html>
    )}
  />
));
