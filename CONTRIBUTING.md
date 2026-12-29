# Contributing to superstow

Bug reports are welcome. This project does not take outside pull requests: one person maintains it, and only collaborators can open them. The code is public so that you can read it, check it and run your own copy.

Canonical repository: [github.com/superstow/superstow](https://github.com/superstow/superstow).

## Report a bug or suggest a change

[Open an issue](https://github.com/superstow/superstow/issues/new/choose) and pick a template. For a bug, the steps to reproduce it and what you expected to see help the most. Never put note contents, passphrases or keys in an issue.

Report a security problem privately instead: [`SECURITY.md`](./SECURITY.md) says how.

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

## Licence

The code is under the [AGPL-3.0-or-later](./LICENSE). You may fork it and change it under those terms.
