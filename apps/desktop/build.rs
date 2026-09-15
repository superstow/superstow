use std::path::Path;

/// The frontend bundle is embedded into the binary at compile time, so it is a
/// build input like any source file. `tauri_build` declares the dist directory
/// itself, but a directory's mtime does not change when a file inside one of
/// its subdirectories is rewritten -- and a frontend rebuild rewrites hashed
/// assets in place under `_build/`. Cargo therefore saw nothing to do and
/// relinked nothing, and `cargo build --release` after a frontend change
/// produced a binary that still carried the previous bundle while reporting
/// itself up to date. Declaring every file makes the dependency real.
fn watch_tree(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        // Absent on a checkout that has not built the frontend yet. The build
        // fails later, in tauri_build, with a message about the missing dist;
        // failing here instead would only obscure it.
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            watch_tree(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

fn main() {
    watch_tree(Path::new("../shell/.output/public"));
    tauri_build::build()
}
