# Domain docs

Where coding agents find this repo's domain language and past decisions, and how to use them. Skills that explore the codebase read this file.

## Before exploring

This is a single-context repo:

- **`docs/adr/`** holds the architecture decision records. Read the ones that touch the area you are about to work in. <!-- leak-guard: allow -->
- **`CONTEXT.md`** at the root, if there is one, is the glossary. There is none yet, and that is fine: carry on without it. Create one only when a term has been settled.

## Use the project's words

When you name a domain concept (in an issue title, a refactor proposal, a test name), use the word the code, the docs and the decision records already use. Do not drift to a synonym.

If there is no word for it yet, either you are inventing language the project does not use, or there is a real gap. Say which you think it is.

## Say when you disagree with a decision

If what you propose contradicts a decision record, say so plainly rather than overriding it quietly:

> _Contradicts record 0002 (unfiled notes stay private), but worth reopening because..._
