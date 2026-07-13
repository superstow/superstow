# Contributing to mondview

Thanks for considering a contribution. mondview is solo-founder maintained today, so the workflow is small and explicit.

Canonical repository: [codeberg.org/mondview/mondview](https://codeberg.org/mondview/mondview).

## Before you start

For anything beyond a typo fix or a docs tweak, please open an issue first to discuss the change.

## Local checks

```sh
bun install
just build-crypto-wasm    # once on a fresh clone (and after any crypto change)
just check                # cargo fmt + clippy + biome ci + tsc --noEmit
just test                 # cargo nextest + bun test
```

The web app's crypto is one Rust crate (`mondview-crypto`) compiled to wasm.
The compiled output under `packages/crypto-wasm/pkg` is generated, not
committed, so the shipped binary is always verifiable from source — run
`just build-crypto-wasm` once on a fresh clone (needs the `wasm32` Rust target
and `wasm-pack`) before building or testing the web app. CI builds it the same
way.

`just check` and `just test` mirror what CI runs. If they pass locally, the Codeberg CI run will pass too.

Git hooks are managed by [lefthook](https://lefthook.dev). Install once after cloning:

```sh
lefthook install
```

Pre-commit runs fast file-targeted checks (fmt, clippy, biome, tsc, taplo, trufflehog, semgrep). Pre-push runs the slower suite (tests, cargo-deny, cargo-audit).

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/):

```
<type>: <description>

[optional body]

[optional footer(s)]
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`, `revert`.

Rules: lowercase type and description, imperative mood, no period at end, keep description under 72 characters.

## DCO sign-off

All commits must carry a Developer Certificate of Origin sign-off. Add `-s` to every commit:

```sh
git commit -s -m "feat: add foo"
```

This appends `Signed-off-by: Your Name <your.email@example.com>` to the commit message, signalling that you are the author of the work and have the right to contribute it under the AGPL-3.0 licence the project ships under.

If you forget on a commit you haven't pushed yet:

```sh
git commit --amend -s --no-edit
```

For older commits in a branch, rebase and re-sign as needed.

## Code style

- Rust: `cargo fmt` and `cargo clippy -- -D warnings`. Both run on commit via lefthook.
- TS/JS/JSX/JSON: Biome (`bun run biome check`).
- TOML: `taplo format`.
- Markdown: not auto-formatted; mind line length informally.

## Licence

By contributing, you agree that your contributions are licensed under the [AGPL-3.0-or-later](./LICENSE) (the licence the rest of the project ships under). The DCO sign-off certifies that you have the right to make that agreement.
