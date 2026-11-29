import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { Prose, Section } from "./Section";

/**
 * Who builds Superstow, and what that means for the people relying on it: one
 * person and their agents, at one person's pace. The name and link come from
 * the build (`SITE.maintainer`), never from the repository; without them the
 * page still reads true.
 */
export function About() {
  return (
    <Section eyebrow="About" title="One person, and a few agents." width="prose">
      <Prose>
        <p>
          Superstow is built and run by one person
          <Show when={SITE.maintainer} fallback=".">
            {(name) => (
              <>
                :{" "}
                <Show when={SITE.maintainerUrl} fallback={name()}>
                  {(url) => (
                    <a href={url()} rel="noopener noreferrer">
                      {name()}
                    </a>
                  )}
                </Show>
                .
              </>
            )}
          </Show>{" "}
          There's no team of engineers behind it. It's one developer working with AI agents, the
          same kind Superstow is built for. Agents help write and review the code, and every change
          still goes through me.
        </p>

        <h2>What that means for you</h2>
        <ul>
          <li>
            Things move at one person's pace. Fixes and features take longer than they would at a
            bigger company, and I'd rather say so than promise dates I can't keep.
          </li>
          <Show when={SITE.contactUrl}>
            {(url) => (
              <li>
                When you <a href={url()}>write in</a>, the person who wrote the code reads it.
              </li>
            )}
          </Show>
          <li>
            Notes are end-to-end encrypted, sealed in your browser before they reach the server. The{" "}
            <A href="/security">security page</A> lists exactly what the server can see, and the
            limits.
          </li>
          <li>
            <Show
              when={SOURCE_PUBLIC}
              fallback={
                <>
                  You're not stuck with Superstow. You can export every note as markdown at any
                  time, and the code will be published under the AGPL at public launch.
                </>
              }
            >
              You're not stuck with Superstow. It's open source under the AGPL, you can export every
              note as markdown at any time, and anyone can run their own server.
            </Show>
          </li>
        </ul>

        <h2>What's next</h2>
        <p>
          There's no public roadmap yet. Next up is a one-click Claude Desktop extension, and
          testing more agent apps so they can be listed as working. Until something is tested, the
          site doesn't claim it.
        </p>

        {/* Null until the source is public (see `SOURCE_PUBLIC`). */}
        <Show when={SITE.sourceUrl}>
          {(url) => (
            <p>
              The code, the issues and every change are in{" "}
              <a href={url()} rel="noopener noreferrer">
                the source repository
              </a>
              .
            </p>
          )}
        </Show>
      </Prose>
    </Section>
  );
}
