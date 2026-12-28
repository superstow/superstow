# Contributing to superstow

Thanks for considering a contribution. superstow is solo-founder maintained today, so the workflow is small and explicit.

Canonical repository: [github.com/superstow/superstow](https://github.com/superstow/superstow).

## Before you start

For anything beyond a typo fix or a docs tweak, please open an issue first to discuss the change.

Branch from `develop` and open your pull request into it.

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

Sign your commits with your own key, and add its public half to your GitHub account as a **signing key** (an authentication key alone does not count). With SSH, using the path of your own key:

```sh
git config gpg.format ssh
git config user.signingkey ~/.ssh/id_ed25519.pub
git config commit.gpgsign true
```

Every commit in this clone is then signed. Unsigned commits are sent back in review.

Do **not** use `git commit -s`. That adds a `Signed-off-by` trailer, which this project does not use.

## Licence

By contributing, you agree that your contributions are licensed under the [AGPL-3.0-or-later](./LICENSE) (the licence the rest of the project ships under).
