import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { Prose, Section } from "./Section";

/**
 * Who builds Superstow and why, and what that means for the people relying on
 * it: one person and their agents, at one person's pace. The name and link come
 * from the build (`SITE.maintainer`), never from the repository; without them
 * the page still reads true.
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

        <h2>Why I built Superstow</h2>
        <p>
          As a developer, I started throwing questions at ChatGPT back in 2022, and it changed how I
          work. One problem never went away: memory. Every tool kept its own, I couldn't control
          what each agent could see, and switching tools meant starting again.
        </p>
        <p>
          So I did what developers do and built my own: folders of Markdown files that my agents
          read and wrote. It worked, until it didn't. Agents wrote whatever they liked, nothing was
          reviewed, and I ended up with more than 2,000 notes I couldn't manage or trust.
        </p>
        <p>
          You'll hear that Markdown files can't be memory, and that what agents need is a database,
          a graph, a bigger engine. At 2,000 unreviewed notes, I'd have agreed. But the files
          weren't the problem. Nobody was choosing what went in. Superstow keeps Markdown because
          it's the one format both you and every agent can read, and the one you can take anywhere.
          It answers sprawl with review, not a bigger engine.
        </p>
        <p>
          Superstow is what I wanted instead: one memory that every AI tool can share, where I
          decide what each agent can see, and nothing an agent writes lands until I've read it.
          Fewer, better notes. Quality over quantity.
        </p>
        <p>
          It's end-to-end encrypted, and it's yours to leave. Export the whole vault whenever you
          like. If Superstow stops being right for you, your notes go with you.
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
          Superstow is a long-term project, not a weekend experiment. I use it every day, and I'm
          building it to last.
        </p>
        <ul>
          <li>
            <strong>Always-on access.</strong> Your agents should reach your memory when your laptop
            is closed. First through a planned <code>serve</code> mode for the bridge, which can run
            on a server of your own. Later, for chats in the browser or mobile, hosted by Superstow.
            This will only be done in a way that keeps the server unable to read your notes. That
            part isn't built yet, I'm still working through the architecture.
          </li>
          <li>
            <strong>A desktop app for macOS, Windows and Linux,</strong> with Linux as a first-class
            target, not an afterthought. A Linux desktop app was nearly finished once (it's in the
            git history); I set it aside so Superstow could work for everyone on day one, in the
            browser. The web app stays, but it was never the end goal.
          </li>
          <li>
            <strong>One-click setup for Claude Desktop</strong> (planned), and more agent apps
            tested so they can be listed as working. Until something is tested, the site doesn't
            claim it.
          </li>
          <li>
            <strong>Themes,</strong> including a few classic developer ones.
          </li>
          <li>
            <strong>More file types,</strong> starting with CSV.
          </li>
        </ul>
        <p>
          Whatever comes next, your notes are never locked in: you can export the whole vault as
          Markdown at any time.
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
