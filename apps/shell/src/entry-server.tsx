// @refresh reload
import { createHandler, StartServer } from "@solidjs/start/server";

// Dev-only: install the mock API server-side too, so SSR fetches don't
// fail. The mock's store is per-process; the server-side instance is
// independent of the browser's. The client always re-fetches on
// hydration, so any divergence (e.g. SSR rendering the seed account,
// then hydration showing the user's freshly-signed-up account) resolves
// itself before the user sees inconsistency. The real backend makes
// this rendezvous trivial.
const PRE_PAINT_SCRIPT = `(function(){try{var REGISTERED=['superstow-light','superstow-dark'];var FAMILY_DEFAULT_LIGHT='superstow-light';var FAMILY_DEFAULT_DARK='superstow-dark';var ui=JSON.parse(localStorage.getItem('mv-ui')||'{}');var root=document.documentElement;var theme=ui.theme||'system';if(theme==='system'||REGISTERED.indexOf(theme)===-1){theme=window.matchMedia('(prefers-color-scheme: light)').matches?FAMILY_DEFAULT_LIGHT:FAMILY_DEFAULT_DARK;}root.dataset.theme=theme;if(ui.reduceMotion==='always')root.dataset.reduceMotion='always';if(ui.sectionMarkers==='off')root.dataset.sectionMarkers='off';if(ui.bodyTypeface==='sans')root.dataset.bodyTypeface='sans';if(ui.fontScale&&ui.fontScale!==100)root.dataset.fontScale=String(ui.fontScale);if(ui.readingWidth&&ui.readingWidth!==680)root.style.setProperty('--reading-width',ui.readingWidth+'px');}catch(e){}})();`;

export default createHandler(() => (
  <StartServer
    document={({ assets, children, scripts }) => (
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="icon" href="/brand/favicon.svg" type="image/svg+xml" />
          <link rel="icon" href="/brand/favicon-32.png" sizes="32x32" type="image/png" />
          <link rel="apple-touch-icon" href="/brand/apple-touch-icon.png" />
          <link rel="manifest" href="/manifest.webmanifest" />
          <meta name="theme-color" content="#0b0b0c" />
          <meta name="apple-mobile-web-app-capable" content="yes" />
          <meta name="apple-mobile-web-app-title" content="Superstow" />
          <title>Superstow</title>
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
