# Contributing to superstow

Thanks for considering a contribution. superstow is solo-founder maintained today, so the workflow is small and explicit.

Canonical repository: [github.com/superstow/superstow](https://github.com/superstow/superstow).

## Before you start

For anything beyond a typo fix or a docs tweak, please open an issue first to discuss the change.

## Set up

[`docs/developing.md`](./docs/developing.md) lists the tools to install and how to run the app. In short, on a fresh clone:

```sh
bun install
just build-crypto-wasm    # and again after any crypto change
lefthook install          # the git hooks
```

The web app's crypto is one Rust crate (`superstow-crypto`) compiled to wasm.
The compiled output under `packages/crypto-wasm/pkg` is generated, not
committed, so the shipped binary is always verifiable from source. CI builds
it the same way.

## Local checks

```sh
just check                # cargo fmt + clippy + workflow lint + biome + tsc
just test                 # cargo nextest + vitest
```

These cover most of what CI runs. CI also checks licences and advisories, scans for secrets, runs semgrep and makes a production build of the web app.

Git hooks are managed by [lefthook](https://lefthook.dev). Pre-commit runs fast file-targeted checks (fmt, clippy, biome, tsc, taplo, trufflehog, semgrep). Pre-push runs the slower suite (tests, cargo-deny, which also checks Rust advisories, and the lockfile guard).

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
