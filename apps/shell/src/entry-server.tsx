// @refresh reload
import { createHandler, StartServer } from "@solidjs/start/server";

import { PRE_PAINT_SCRIPT } from "@/lib/pre-paint";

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
