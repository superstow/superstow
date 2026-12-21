/**
 * What frontmatter is and how Superstow uses it, shown behind the info button
 * in the frontmatter drawer (the note's and the review rail's). Each claim
 * here is something the app does: keep it in step when that changes.
 */
export function FrontmatterHelp() {
  const key = "font-mono text-[11.5px] text-fg";
  // As the drawer's own "referenced by" heading shows it, so it reads as a name.
  const label = "font-mono text-[10.5px] tracking-[0.04em] text-fg";
  return (
    <>
      <p class="m-0">
        Properties are the fields at the top of a note: a name and a value each, and a list in
        brackets, <code class={key}>[one, two]</code>. Edit as text shows them as YAML, one{" "}
        <code class={key}>key: value</code> per line, as a markdown file starts with them, so an
        export gives you plain markdown files.
      </p>
      <p class="m-0">
        A value written as <code class={key}>"[[Note name]]"</code> links to that note, under any
        key, and so does a list of them. A name with a folder, like{" "}
        <code class={key}>"[[work/Plan]]"</code>, picks one of several notes with the same name.
        Typing <code class={key}>[[</code> lists notes to pick from, and a note's{" "}
        <code class={key}>aliases</code>, a list of other names, find it under those too. Renaming
        or moving a note keeps the links to it working, with one exception: a note agents can read
        is never given the folder of a private note, so a link there that only the folder could keep
        pointing right is left as it was. Once a note is saved, Superstow shows its{" "}
        <code class={key}>status</code> and <code class={key}>date</code> on the line above the
        title, and lists the notes that link to it under <span class={label}>referenced by</span>.
      </p>
      <p class="m-0">
        Tip: reuse the same short keys across your notes. Agents search properties along with the
        text, so consistent keys make notes easier to find.
      </p>
    </>
  );
}
