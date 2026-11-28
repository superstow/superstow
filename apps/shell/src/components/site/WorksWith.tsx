import { A } from "@solidjs/router";
import { BRIDGE_PUBLISHED, type ClientGroup, clientSetups } from "@/lib/bridges/setup";
import { PointGrid } from "./Section";

/** The apps with a tested setup, by group, named from the setup guide's own
 *  list so the page cannot claim an app the guide does not cover. */
function namesIn(group: ClientGroup): string {
  const names = clientSetups("")
    .filter((s) => s.group === group)
    .map((s) => s.label);
  return new Intl.ListFormat("en", { type: "conjunction" }).format(names);
}

/**
 * What connects today, said carefully: agent apps connect in different ways,
 * and only what has been tested is listed. Everything else is "not yet",
 * never "coming soon".
 */
export function WorksWith() {
  return (
    <div class="mt-12" data-testid="works-with">
      <h3 class="eyebrow-label m-0 mb-2">What works today</h3>
      <p class="font-sans text-ui text-fg-secondary leading-relaxed m-0 mb-8 max-w-prose">
        Agent apps connect in different ways, and only the ones tested so far are listed.
      </p>
      <PointGrid
        items={[
          {
            title: "Chat apps",
            // How it works, not a step to take now, until the bridge is on npm.
            body: BRIDGE_PUBLISHED
              ? `${namesIn("chat")}. You paste a short setup into its settings for now; a one-click Claude Desktop extension is in progress.`
              : `${namesIn("chat")}. A short setup in the app's settings starts the bridge; a one-click Claude Desktop extension is in progress.`,
          },
          {
            title: "Coding agents",
            body: BRIDGE_PUBLISHED
              ? `${namesIn("coding")}. One line in a terminal, or a few in a config file.`
              : `${namesIn("coding")}. A line of setup starts the same bridge.`,
          },
          {
            title: "Not yet",
            body: (
              <>
                AI chat in a web browser, such as Claude or ChatGPT on the web, can't connect yet (
                <A href="/security#web-browser" class="text-fg">
                  why not
                </A>
                ). Other desktop apps that can start a local MCP server may well work, but they
                haven't been tested, so they aren't listed.
              </>
            ),
          },
        ]}
      />
    </div>
  );
}
