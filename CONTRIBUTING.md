# Contributing to superstow

Thanks for considering a contribution. superstow is solo-founder maintained today, so the workflow is small and explicit.

Canonical repository: [github.com/superstow/superstow](https://github.com/superstow/superstow).

## Before you start

For anything beyond a typo fix or a docs tweak, please open an issue first to discuss the change.

## Local checks

```sh
bun install
just build-crypto-wasm    # once on a fresh clone (and after any crypto change)
just check                # cargo fmt + clippy + biome ci + tsc
just test                 # cargo nextest + vitest
```

The web app's crypto is one Rust crate (`superstow-crypto`) compiled to wasm.
The compiled output under `packages/crypto-wasm/pkg` is generated, not
committed, so the shipped binary is always verifiable from source — run
`just build-crypto-wasm` once on a fresh clone before building or testing the
web app. It needs the `wasm32` Rust target, and `wasm-pack` and the
`wasm-bindgen` CLI at the versions it pins (it downloads nothing, and prints
the `cargo install` line for a missing or different version). CI builds it the
same way.

`just check` and `just test` mirror what CI runs. If they pass locally, the CI run will pass too.

Git hooks are managed by [lefthook](https://lefthook.dev). Install once after cloning:

```sh
lefthook install
```

Pre-commit runs fast file-targeted checks (fmt, clippy, biome, tsc, taplo, trufflehog, semgrep). Pre-push runs the slower suite (tests, cargo-deny, which also checks Rust advisories, and the lockfile guard).

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/):

```
<type>: <description>

[optional body]

[optional footer(s)]
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`, `revert`.

Rules: lowercase type and description, imperative mood, no period at end, keep description under 72 characters.

## Signing commits

Commits are SSH-signed, not DCO sign-off'd. Sign with `-S` (the repo is
configured with a signing key); do **not** use `git commit -s` — the
`Signed-off-by` trailer is noise on a single-maintainer repo and GitHub
verifies authorship through the SSH signature instead.

```sh
git commit -S -m "feat: add foo"
```

Unsigned commits are rejected on review, so set `commit.gpgsign` locally and let every commit sign itself rather than remembering the flag each time.

## Licence

By contributing, you agree that your contributions are licensed under the [AGPL-3.0-or-later](./LICENSE) (the licence the rest of the project ships under).
