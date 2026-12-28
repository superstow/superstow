import { createSignal, onMount, Show } from "solid-js";
import { SITE, sourceAt } from "@/lib/site/config";
import { transport } from "@/lib/transport";

/**
 * Offers the source to the people using this copy, as the AGPL asks of a
 * service: the exact commit it runs when the server says, else the repository.
 */
export function SourceLine() {
  const [commit, setCommit] = createSignal<string | null>(null);
  onMount(() => {
    // The repository is link enough when the server cannot say.
    transport.server.commit().then(setCommit, () => {});
  });
  const href = () => {
    const ref = commit();
    return ref ? sourceAt(ref) : SITE.sourceUrl;
  };
  return (
    <Show when={href()}>
      {(url) => (
        <p class="m-0 font-sans text-caption text-fg-tertiary">
          Superstow is open source under the AGPL.{" "}
          <a href={url()} class="text-fg-secondary" rel="noopener noreferrer">
            Source code
          </a>
          <Show when={commit()}>
            {(ref) => (
              <>
                {" "}
                for this version, <code class="font-mono">{ref().slice(0, 7)}</code>
              </>
            )}
          </Show>
          .
        </p>
      )}
    </Show>
  );
}
