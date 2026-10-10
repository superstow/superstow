import { onCleanup, onMount } from "solid-js";

/**
 * Title and description for a public page. The app renders in the browser
 * only, so this sets them on mount and puts the previous ones back when the
 * page goes, rather than pulling in a head-management library for two tags.
 */
export function PageMeta(props: { readonly title: string; readonly description: string }) {
  onMount(() => {
    const previousTitle = document.title;
    let tag = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const created = tag === null;
    if (tag === null) {
      tag = document.createElement("meta");
      tag.name = "description";
      document.head.append(tag);
    }
    const previousDescription = tag.content;
    document.title = props.title;
    tag.content = props.description;
    onCleanup(() => {
      document.title = previousTitle;
      if (created) tag?.remove();
      else if (tag) tag.content = previousDescription;
    });
  });
  return null;
}
