# mondview desktop

A local-first vault: the frontend from `apps/web` in a webview, over the shared
`mondview-engine` and a local SQLite database. No server, no network.

## Prerequisites

Tauri needs system webkit. On Arch-family distributions:

```sh
sudo pacman -S webkit2gtk-4.1
```

Debian/Ubuntu ship it as `libwebkit2gtk-4.1-dev`.

## Running it

The desktop shell loads the frontend from the dev server, so start that first
(from `apps/web`), then:

```sh
cargo run -p mondview-desktop
```

The dev URL is configured in `tauri.conf.json` and must match the port the
frontend dev server is serving on.

## Testing it

The desktop crate is **not** part of the default workspace build, so the usual
`cargo test` / `cargo nextest run` does not cover it. Run it explicitly:

```sh
cargo nextest run -p mondview-desktop
```

## Why it is not in the default build

`Cargo.toml` at the repo root keeps this crate in `[workspace] members` — so it
shares one lockfile and one target directory — but out of `default-members`. A
bare `cargo build`, the test suite, and CI therefore never pull GTK or webkit,
and a headless machine can still build and test the whole server.

`scripts/headless-build-guard.sh` enforces that arrangement on commit; if you
find yourself wanting to add this crate to a default member's dependencies, that
guard is the thing that will stop you, and it is right to.

## Building a release

```sh
scripts/build-desktop.sh
```

Builds the frontend, bundles the AppImage and the `.deb`, and writes a `.sha256`
beside each. They land in `target/release/bundle/appimage/` and
`target/release/bundle/deb/`. The script fails if a configured target produced
nothing, so a bundler that silently skips one cannot ship a release quietly
missing an artefact.

The script sets `NO_STRIP=true`, which is required rather than optional:
`linuxdeploy` bundles its own `strip`, and that copy cannot parse the
`.relr.dyn` sections a current glibc emits — it fails on nearly every bundled
library. The cost is a larger artefact.

The vault lives in the user's data directory, never inside the AppImage, so
updating is a file replacement and notes survive it.

## Where the vault lives

The platform application-data directory, with a fixed database filename inside
it, so pointing a backup tool at the directory is enough.

Set `MONDVIEW_VAULT_DIR` to override the location — used by tests, and useful for
keeping a vault on removable media or running more than one profile.

Startup is deliberately fatal on failure: if the database cannot be opened or
migrated, the app reports the reason and exits rather than opening a window onto
an empty vault. A vault that looks empty is indistinguishable from a vault that
is gone, and that is the worst thing this app could show you.

## Icons

Generated, like every other brand asset, by `scripts/build-brand.py` from the
vendored IBM Plex Mono source. Do not hand-edit `icons/` — re-run:

```sh
uv run scripts/build-brand.py
```
