//! `vapid-keygen` prints a key pair the server accepts.

use std::process::Command;

use superstow_crypto::webpush::VapidKey;

#[test]
fn keygen_prints_a_private_key_the_server_reads_and_its_public_key() {
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_superstow-cli"))
        .arg("vapid-keygen")
        .env("RUST_LOG", "off")
        .current_dir(dir.path())
        .output()
        .expect("run superstow-cli");
    assert!(out.status.success(), "{out:?}");
    let stdout = String::from_utf8(out.stdout).unwrap();

    let private = stdout
        .lines()
        .find_map(|l| l.strip_prefix("VAPID_PRIVATE_KEY="))
        .expect("a VAPID_PRIVATE_KEY= line");
    let key = VapidKey::from_private(private).expect("the server reads the private key");
    assert!(
        stdout.contains(&key.public_key()),
        "the public key it derives is printed: {stdout}"
    );
}
