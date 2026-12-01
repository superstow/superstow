//! Web Push, the parts that are keys and checks: the server's VAPID key
//! (RFC 8292), what a browser's subscription must look like before the server
//! will send anything to it, and the encryption of what is sent (RFC 8291), so
//! only that browser can read it.
//!
//! The server POSTs to an address the browser gave it, so the address must
//! belong to a known push service ([`check_endpoint`]): anything else would let
//! a signed-in person point the server at a host of their choosing.

use aes_gcm::{aead::Aead, Aes128Gcm, KeyInit, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hkdf::Hkdf;
use p256::ecdsa::{signature::Signer, Signature, SigningKey, VerifyingKey};
use p256::elliptic_curve::{sec1::ToSec1Point, Generate};
use p256::{PublicKey, SecretKey};
use sha2::Sha256;

/// The longest endpoint accepted. Real ones are a few hundred characters.
pub const MAX_ENDPOINT_LEN: usize = 1000;

/// Push services a subscription may name, as host suffixes. An entry with a
/// leading dot allows any subdomain of what follows it; one without allows
/// that host only.
///
/// From each browser's documented behaviour: Chrome, Android, Samsung
/// Internet, Opera and Brave use Google's service; Firefox, Mozilla's; Safari,
/// Apple's (`web.push.apple.com`, and regional hosts under `push.apple.com`);
/// Edge on Windows, Microsoft's.
pub const PUSH_SERVICES: &[&str] = &[
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
    ".push.apple.com",
    ".notify.windows.com",
];

/// Whether `host` (lower case, as a URL parser gives it) is a push service
/// the server sends to.
pub fn is_push_service(host: &str) -> bool {
    PUSH_SERVICES.iter().any(|allowed| {
        if allowed.starts_with('.') {
            host.strip_suffix(allowed)
                .is_some_and(|sub| !sub.is_empty())
        } else {
            host == *allowed
        }
    })
}

/// Why an endpoint was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EndpointError {
    TooLong,
    Malformed,
    NotHttps,
    /// Not the default HTTPS port.
    BadPort,
    /// Carries a user name or password.
    Credentials,
    /// Not a push service the server sends to; carries the host, which is all
    /// that may be logged of an endpoint.
    UnknownService(String),
}

impl std::fmt::Display for EndpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::TooLong => "the endpoint is too long",
            Self::Malformed => "the endpoint is not a URL",
            Self::NotHttps => "the endpoint must be https",
            Self::BadPort => "the endpoint must use port 443",
            Self::Credentials => "the endpoint must not carry credentials",
            Self::UnknownService(_) => "the endpoint is not a known push service",
        })
    }
}

/// `endpoint` parsed, if the server may send to it: `https`, port 443, no
/// credentials, at most [`MAX_ENDPOINT_LEN`] characters, on a push service in
/// [`PUSH_SERVICES`].
pub fn check_endpoint(endpoint: &str) -> Result<url::Url, EndpointError> {
    if endpoint.len() > MAX_ENDPOINT_LEN {
        return Err(EndpointError::TooLong);
    }
    let url = url::Url::parse(endpoint).map_err(|_| EndpointError::Malformed)?;
    if url.scheme() != "https" {
        return Err(EndpointError::NotHttps);
    }
    if url.port_or_known_default() != Some(443) {
        return Err(EndpointError::BadPort);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(EndpointError::Credentials);
    }
    let host = match url.host() {
        Some(url::Host::Domain(host)) => host.to_string(),
        Some(other) => return Err(EndpointError::UnknownService(other.to_string())),
        None => return Err(EndpointError::Malformed),
    };
    if !is_push_service(&host) {
        return Err(EndpointError::UnknownService(host));
    }
    Ok(url)
}

/// Whether `p256dh` is a browser's subscription key: base64url of an
/// uncompressed P-256 point that is on the curve.
pub fn is_subscription_key(p256dh: &str) -> bool {
    decode(p256dh).is_some_and(|bytes| {
        bytes.len() == 65 && bytes[0] == 4 && PublicKey::from_sec1_bytes(&bytes).is_ok()
    })
}

/// Whether `auth` is a subscription's auth secret: base64url of 16 bytes.
pub fn is_subscription_auth(auth: &str) -> bool {
    decode(auth).is_some_and(|bytes| bytes.len() == 16)
}

/// Base64url, with or without padding, as browsers vary.
pub fn decode(value: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(value.trim_end_matches('=')).ok()
}

/// The server's VAPID key: one P-256 key pair, which every push it sends is
/// signed with, so a push service can tell the sends come from the server a
/// browser subscribed with.
#[derive(Clone)]
pub struct VapidKey(SigningKey);

/// Why a VAPID private key was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BadVapidKey;

impl std::fmt::Display for BadVapidKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("not a P-256 private key (32 bytes, base64url)")
    }
}

impl std::error::Error for BadVapidKey {}

impl std::fmt::Debug for VapidKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The private half never reaches a log.
        write!(f, "VapidKey({})", self.public_key())
    }
}

impl VapidKey {
    /// A new random key pair.
    pub fn generate() -> Self {
        Self(SigningKey::generate())
    }

    /// The key from its private half: 32 bytes, base64url on one line.
    pub fn from_private(value: &str) -> Result<Self, BadVapidKey> {
        let bytes = decode(value.trim()).ok_or(BadVapidKey)?;
        if bytes.len() != 32 {
            return Err(BadVapidKey);
        }
        SigningKey::from_slice(&bytes)
            .map(Self)
            .map_err(|_| BadVapidKey)
    }

    /// The private half, base64url: what goes in the server's secret.
    pub fn private_key(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0.to_bytes())
    }

    /// The public half, base64url of the uncompressed point: what a browser
    /// subscribes with (`applicationServerKey`).
    pub fn public_key(&self) -> String {
        URL_SAFE_NO_PAD.encode(VerifyingKey::from(&self.0).to_sec1_point(false).as_bytes())
    }

    /// The `Authorization` header for a push to `audience` (the push service's
    /// origin, `https://host`): a JWT signed with ES256 that expires at
    /// `expires_at` (Unix seconds) and names `subject` as the contact, with the
    /// public key beside it.
    pub fn authorization(&self, audience: &str, expires_at: u64, subject: &str) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(
            serde_json::json!({ "aud": audience, "exp": expires_at, "sub": subject }).to_string(),
        );
        let signed = format!("{header}.{claims}");
        let signature: Signature = self.0.sign(signed.as_bytes());
        let signature = URL_SAFE_NO_PAD.encode(signature.to_bytes());
        format!("vapid t={signed}.{signature}, k={}", self.public_key())
    }
}

/// The record size every push declares: one record, as browsers expect.
const RECORD_SIZE: u32 = 4096;
/// The AES-GCM tag.
const TAG_LEN: usize = 16;

/// What every push's one record holds before it is sealed: the plaintext, the
/// byte that ends the record, and zeros to this size. Every body is then the
/// same size, so a push service learns nothing from it; the plaintext can be
/// up to one byte less.
pub const PADDED_RECORD: usize = 2048;

/// RFC 8291 section 4: at most 3993 bytes of plaintext fit a push (4096 less
/// the 86 byte header, the tag and the end byte).
const MAX_PLAINTEXT: usize = 3993;
const _: () = assert!(PADDED_RECORD - 1 <= MAX_PLAINTEXT);

/// `plaintext` encrypted for the browser whose subscription has key `p256dh`
/// and secret `auth` (both base64url), padded to [`PADDED_RECORD`]: the
/// `aes128gcm` body of a push. `None` if the keys do not decode or the
/// plaintext does not fit.
pub fn encrypt(plaintext: &[u8], p256dh: &str, auth: &str) -> Option<Vec<u8>> {
    let browser = PublicKey::from_sec1_bytes(&decode(p256dh)?).ok()?;
    let auth: [u8; 16] = decode(auth)?.try_into().ok()?;
    let mut salt = [0u8; 16];
    getrandom::getrandom(&mut salt).ok()?;
    encrypt_with(
        salt,
        &SecretKey::generate(),
        &browser,
        &auth,
        plaintext,
        PADDED_RECORD,
    )
}

/// [`encrypt`] with a given salt and server key, which must each be fresh
/// for every message (RFC 8291, section 3), the plaintext padded to make a
/// record of `record_len` bytes before its tag.
fn encrypt_with(
    salt: [u8; 16],
    server: &SecretKey,
    browser: &PublicKey,
    auth: &[u8; 16],
    plaintext: &[u8],
    record_len: usize,
) -> Option<Vec<u8>> {
    if plaintext.len() >= record_len || record_len + TAG_LEN > RECORD_SIZE as usize {
        return None;
    }
    let server_public = server.public_key().to_sec1_point(false);
    let browser_public = browser.to_sec1_point(false);
    let shared = server.diffie_hellman(browser);

    // The input key: the shared secret, keyed by the browser's auth secret and
    // bound to both public keys.
    let mut key_info = b"WebPush: info\0".to_vec();
    key_info.extend_from_slice(browser_public.as_bytes());
    key_info.extend_from_slice(server_public.as_bytes());
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes())
        .expand(&key_info, &mut ikm)
        .ok()?;

    // The content key and nonce, from it and the salt (RFC 8188).
    let content = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut key = [0u8; 16];
    content
        .expand(b"Content-Encoding: aes128gcm\0", &mut key)
        .ok()?;
    let mut nonce = [0u8; 12];
    content
        .expand(b"Content-Encoding: nonce\0", &mut nonce)
        .ok()?;

    let mut record = plaintext.to_vec();
    record.push(2); // the last record
    record.resize(record_len, 0); // padding, which the browser drops
    let sealed = Aes128Gcm::new_from_slice(&key)
        .ok()?
        .encrypt(Nonce::from_slice(&nonce), record.as_slice())
        .ok()?;

    let key_id = server_public.as_bytes();
    let mut body = Vec::with_capacity(16 + 4 + 1 + key_id.len() + sealed.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(key_id.len() as u8);
    body.extend_from_slice(key_id);
    body.extend_from_slice(&sealed);
    Some(body)
}

#[cfg(test)]
mod tests {
    use p256::ecdsa::signature::Verifier;

    use super::*;

    #[test]
    fn only_https_on_443_at_a_push_service_is_accepted() {
        let cases: &[(&str, Result<(), EndpointError>)] = &[
            ("https://fcm.googleapis.com/fcm/send/abc", Ok(())),
            ("https://fcm.googleapis.com:443/fcm/send/abc", Ok(())),
            (
                "https://updates.push.services.mozilla.com/wpush/v2/abc",
                Ok(()),
            ),
            ("https://web.push.apple.com/QGx", Ok(())),
            ("https://api.push.apple.com/3/device/x", Ok(())),
            ("https://wns2-db5p.notify.windows.com/w/?token=x", Ok(())),
            ("HTTPS://FCM.GOOGLEAPIS.COM/fcm/send/abc", Ok(())),
            (
                "http://fcm.googleapis.com/fcm/send/abc",
                Err(EndpointError::NotHttps),
            ),
            (
                "https://fcm.googleapis.com:8443/x",
                Err(EndpointError::BadPort),
            ),
            (
                "https://user:pw@fcm.googleapis.com/x",
                Err(EndpointError::Credentials),
            ),
            (
                "https://evil.example/fcm.googleapis.com",
                Err(EndpointError::UnknownService("evil.example".into())),
            ),
            (
                "https://fcm.googleapis.com.evil.example/x",
                Err(EndpointError::UnknownService(
                    "fcm.googleapis.com.evil.example".into(),
                )),
            ),
            (
                "https://evilpush.apple.com/x",
                Err(EndpointError::UnknownService("evilpush.apple.com".into())),
            ),
            (
                "https://push.apple.com/x",
                Err(EndpointError::UnknownService("push.apple.com".into())),
            ),
            (
                "https://notify.windows.com/x",
                Err(EndpointError::UnknownService("notify.windows.com".into())),
            ),
            (
                "https://127.0.0.1/x",
                Err(EndpointError::UnknownService("127.0.0.1".into())),
            ),
            (
                "https://[::1]/x",
                Err(EndpointError::UnknownService("[::1]".into())),
            ),
            ("not a url", Err(EndpointError::Malformed)),
            ("ftp://fcm.googleapis.com/x", Err(EndpointError::NotHttps)),
        ];
        for (endpoint, expected) in cases {
            assert_eq!(
                &check_endpoint(endpoint).map(|_| ()),
                expected,
                "{endpoint}"
            );
        }
        let long = format!(
            "https://fcm.googleapis.com/{}",
            "a".repeat(MAX_ENDPOINT_LEN)
        );
        assert_eq!(
            check_endpoint(&long).map(|_| ()),
            Err(EndpointError::TooLong)
        );
    }

    #[test]
    fn subscription_keys_must_be_a_curve_point_and_a_16_byte_secret() {
        let point = VapidKey::generate().public_key();
        assert!(is_subscription_key(&point));
        assert!(is_subscription_key(&format!("{point}=")));
        let mut off_curve = decode(&point).unwrap();
        off_curve[64] ^= 1;
        let mut compressed = decode(&point).unwrap()[..33].to_vec();
        compressed[0] = 2;
        for bad in [
            URL_SAFE_NO_PAD.encode(off_curve),
            URL_SAFE_NO_PAD.encode(compressed),
            URL_SAFE_NO_PAD.encode([4u8; 65]),
            "not base64!".into(),
            String::new(),
        ] {
            assert!(!is_subscription_key(&bad), "{bad}");
        }

        assert!(is_subscription_auth(&URL_SAFE_NO_PAD.encode([7u8; 16])));
        assert!(!is_subscription_auth(&URL_SAFE_NO_PAD.encode([7u8; 15])));
        assert!(!is_subscription_auth(&URL_SAFE_NO_PAD.encode([7u8; 17])));
    }

    #[test]
    fn a_vapid_key_reads_back_from_its_private_half() {
        let key = VapidKey::generate();
        let again = VapidKey::from_private(&key.private_key()).unwrap();
        assert_eq!(again.public_key(), key.public_key());
        assert_eq!(decode(&key.public_key()).unwrap().len(), 65);

        for bad in [
            "",
            "abc",
            &URL_SAFE_NO_PAD.encode([0u8; 32]),
            &URL_SAFE_NO_PAD.encode([1u8; 33]),
        ] {
            assert_eq!(
                VapidKey::from_private(bad).map(|_| ()),
                Err(BadVapidKey),
                "{bad}"
            );
        }
        assert!(!format!("{key:?}").contains(&key.private_key()));
    }

    #[test]
    fn the_authorization_is_a_jwt_the_public_key_verifies() {
        let key = VapidKey::generate();
        let header = key.authorization(
            "https://fcm.googleapis.com",
            1_900_000_000,
            "mailto:ops@example.com",
        );
        let (token, public) = header
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        assert_eq!(public, key.public_key());

        let (signed, signature) = token.rsplit_once('.').unwrap();
        let (head, claims) = signed.split_once('.').unwrap();
        let head: serde_json::Value = serde_json::from_slice(&decode(head).unwrap()).unwrap();
        assert_eq!(head["alg"], "ES256");
        let claims: serde_json::Value = serde_json::from_slice(&decode(claims).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(claims["exp"], 1_900_000_000);
        assert_eq!(claims["sub"], "mailto:ops@example.com");

        let verifying = VerifyingKey::from_sec1_bytes(&decode(public).unwrap()).unwrap();
        let signature = Signature::from_slice(&decode(signature).unwrap()).unwrap();
        verifying.verify(signed.as_bytes(), &signature).unwrap();
    }

    /// The worked example in RFC 8291, appendix A.
    #[test]
    fn encryption_matches_the_rfc_example() {
        let b = |v: &str| decode(v).unwrap();
        let server =
            SecretKey::from_slice(&b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")).unwrap();
        let browser = PublicKey::from_sec1_bytes(&b(
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        ))
        .unwrap();
        let auth: [u8; 16] = b("BTBZMqHH6r4Tts7J_aSIgg").try_into().unwrap();
        let salt: [u8; 16] = b("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap();
        let body = encrypt_with(
            salt,
            &server,
            &browser,
            &auth,
            b"When I grow up, I want to be a watermelon",
            42,
        )
        .unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(body),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn each_push_is_encrypted_afresh_and_only_with_good_keys() {
        let browser = VapidKey::generate().public_key();
        let auth = URL_SAFE_NO_PAD.encode([3u8; 16]);
        let one = encrypt(b"hello", &browser, &auth).unwrap();
        let two = encrypt(b"hello", &browser, &auth).unwrap();
        assert_ne!(one, two, "a new salt and server key every time");
        assert_eq!(encrypt(b"hello", "nonsense", &auth), None);
        assert_eq!(encrypt(b"hello", &browser, "c2hvcnQ"), None);
        assert_eq!(
            encrypt(&[0u8; 4096], &browser, &auth),
            None,
            "too long for one record"
        );
    }

    /// The push service sees a body's size; every one is the same, so it
    /// says nothing of the bridge's name or the count inside.
    #[test]
    fn every_push_is_padded_to_one_size() {
        let browser = VapidKey::generate().public_key();
        let auth = URL_SAFE_NO_PAD.encode([3u8; 16]);
        let size = |n: usize| encrypt(&vec![b'x'; n], &browser, &auth).map(|b| b.len());
        let header = 16 + 4 + 1 + 65;
        let one = Some(header + PADDED_RECORD + 16);
        assert_eq!(size(1), one);
        assert_eq!(size(700), one);
        assert_eq!(size(PADDED_RECORD - 1), one);
        assert_eq!(
            size(PADDED_RECORD),
            None,
            "no room left for the record's end"
        );
    }
}
