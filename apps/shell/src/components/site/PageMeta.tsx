import { onCleanup, onMount } from "solid-js";

type Props = {
  readonly title: string;
  readonly description: string;
  /** A robots directive such as "noindex", for a page search engines should skip. */
  readonly robots?: string;
};

/**
 * Sets `<meta name>` in the head and returns how to undo it: the tag goes if
 * this added it, or gets its previous content back if it was already there.
 */
function setMeta(name: string, content: string): () => void {
  let tag = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  const created = tag === null;
  if (tag === null) {
    tag = document.createElement("meta");
    tag.name = name;
    document.head.append(tag);
  }
  const previous = tag.content;
  tag.content = content;
  const placed = tag;
  return () => {
    if (created) placed.remove();
    else placed.content = previous;
  };
}

/**
 * Title, description and, when given, a robots directive for a public page.
 * The app renders in the browser only, so this sets them on mount and puts
 * the previous ones back when the page goes, rather than pulling in a
 * head-management library for three tags.
 */
export function PageMeta(props: Props) {
  onMount(() => {
    const previousTitle = document.title;
    document.title = props.title;
    const restoreDescription = setMeta("description", props.description);
    const restoreRobots = props.robots === undefined ? undefined : setMeta("robots", props.robots);
    onCleanup(() => {
      document.title = previousTitle;
      restoreDescription();
      restoreRobots?.();
    });
  });
  return null;
}
