//! The address a request really came from, for the per-IP rate limiters.
//!
//! In production this server listens on loopback behind a reverse proxy, so
//! every connection's socket address is `127.0.0.1`. Keyed on that, all users
//! would share one rate-limit bucket and one person could lock everyone out.
//! The proxy names the real client in `X-Forwarded-For`, so for a connection
//! from loopback we use that header; from anywhere else we ignore it, since
//! any client can send it.
//!
//! The proxy must replace (not pass through) a client-sent `X-Forwarded-For`,
//! which Caddy does by default. We read the rightmost entry either way: it is
//! the one the nearest proxy wrote, so a value the client put in front of it
//! never counts.
//!
//! An IPv6 client is keyed on its /64: one connection usually holds a whole
//! /64, so a single address would give it billions of fresh rate-limit
//! buckets. Logins are keyed wider, on the /48 (see [`ClientIp::network`]), and
//! sign-ups on both.

use std::net::{IpAddr, Ipv6Addr, SocketAddr};

use axum::{
    async_trait,
    extract::{ConnectInfo, FromRequestParts},
    http::{request::Parts, HeaderMap},
};

const FORWARDED_FOR: &str = "x-forwarded-for";

/// The client's rate-limit key: the socket peer, or the proxy's
/// `X-Forwarded-For` when the peer is loopback, with IPv6 cut to its /64.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientIp(pub IpAddr);

impl ClientIp {
    pub fn resolve(peer: SocketAddr, headers: &HeaderMap) -> Self {
        let peer_ip = peer.ip();
        let ip = if peer_ip.is_loopback() {
            forwarded_for(headers).unwrap_or(peer_ip)
        } else {
            peer_ip
        };
        Self(bucket(ip))
    }
}

impl ClientIp {
    /// The key for the login limit and the wider sign-up limit: IPv6 cut to
    /// its /48. Each login with a new account number writes a failure row and
    /// each sign-up an account, so these limits are what bounds those tables,
    /// and an ordinary hosting allocation is a /48 of 65,536 /64s.
    ///
    /// A customer of an ISP that hands out /56s shares its /48 with up to 255
    /// others, and a mobile subscriber with far more, so a neighbour can spend
    /// the budget for all of them. A device that signed in to the account
    /// before then still has a per-host budget (see `routes::auth::login`), and
    /// the signed-in passphrase routes key on the host alone. A first sign-in
    /// on a new device from such a block can be refused by a neighbour. A
    /// sign-up can too, but only by several hosts together: each has a budget
    /// of its own, checked first, smaller than the /48's.
    pub fn network(self) -> IpAddr {
        prefix(self.0, 48)
    }
}

/// IPv4 as is (an IPv4-mapped IPv6 address counts as its IPv4 address); IPv6
/// with everything past the first 64 bits zeroed.
fn bucket(ip: IpAddr) -> IpAddr {
    prefix(ip.to_canonical(), 64)
}

/// IPv6 with everything past the first `bits` zeroed; IPv4 as is.
fn prefix(ip: IpAddr, bits: u32) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => {
            let prefix = u128::from(v6) & !((1u128 << (128 - bits)) - 1);
            IpAddr::V6(Ipv6Addr::from(prefix))
        }
        v4 => v4,
    }
}

/// The rightmost address in `X-Forwarded-For`, across every copy of the
/// header. `None` when it is missing or the last entry isn't an address.
fn forwarded_for(headers: &HeaderMap) -> Option<IpAddr> {
    let last = headers
        .get_all(FORWARDED_FOR)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .rfind(|v| !v.is_empty())?;
    last.parse().ok()
}

#[async_trait]
impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = <ConnectInfo<SocketAddr> as FromRequestParts<S>>::Rejection;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let ConnectInfo(peer) = ConnectInfo::<SocketAddr>::from_request_parts(parts, state).await?;
        Ok(Self::resolve(peer, &parts.headers))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(values: &[&str]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for v in values {
            map.append(FORWARDED_FOR, HeaderValue::from_str(v).unwrap());
        }
        map
    }

    fn loopback() -> SocketAddr {
        "127.0.0.1:50000".parse().unwrap()
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn loopback_peer_uses_the_forwarded_address() {
        let got = ClientIp::resolve(loopback(), &headers(&["203.0.113.7"]));
        assert_eq!(got, ClientIp(ip("203.0.113.7")));
    }

    #[test]
    fn ipv6_loopback_counts_as_the_proxy_too() {
        let peer: SocketAddr = "[::1]:50000".parse().unwrap();
        let got = ClientIp::resolve(peer, &headers(&["2001:db8::1"]));
        assert_eq!(got, ClientIp(ip("2001:db8::")));
    }

    #[test]
    fn ipv6_clients_share_a_bucket_per_64() {
        let a = ClientIp::resolve(loopback(), &headers(&["2001:db8:1:2:aaaa::1"]));
        let b = ClientIp::resolve(loopback(), &headers(&["2001:db8:1:2:bbbb::9"]));
        let c = ClientIp::resolve(loopback(), &headers(&["2001:db8:1:3::1"]));
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn networks_share_a_bucket_per_48_and_ipv4_keeps_its_address() {
        let a = ClientIp::resolve(loopback(), &headers(&["2001:db8:1:2::1"]));
        let b = ClientIp::resolve(loopback(), &headers(&["2001:db8:1:ffff::1"]));
        let c = ClientIp::resolve(loopback(), &headers(&["2001:db8:2::1"]));
        assert_eq!(a.network(), b.network());
        assert_ne!(a.network(), c.network());
        assert_eq!(a.network(), ip("2001:db8:1::"));
        let v4 = ClientIp::resolve(loopback(), &headers(&["203.0.113.7"]));
        assert_eq!(v4.network(), ip("203.0.113.7"));
    }

    #[test]
    fn an_ipv4_mapped_address_is_its_ipv4_address() {
        let got = ClientIp::resolve(loopback(), &headers(&["::ffff:203.0.113.7"]));
        assert_eq!(got, ClientIp(ip("203.0.113.7")));
    }

    #[test]
    fn the_rightmost_entry_wins_over_anything_the_client_prepended() {
        let got = ClientIp::resolve(loopback(), &headers(&["198.51.100.1, 203.0.113.7"]));
        assert_eq!(got, ClientIp(ip("203.0.113.7")));
        let got = ClientIp::resolve(loopback(), &headers(&["198.51.100.1", "203.0.113.7"]));
        assert_eq!(got, ClientIp(ip("203.0.113.7")));
    }

    #[test]
    fn a_remote_peer_cannot_choose_its_address() {
        let peer: SocketAddr = "198.51.100.9:443".parse().unwrap();
        let got = ClientIp::resolve(peer, &headers(&["203.0.113.7"]));
        assert_eq!(got, ClientIp(ip("198.51.100.9")));
    }

    #[test]
    fn missing_or_garbled_header_falls_back_to_the_peer() {
        assert_eq!(
            ClientIp::resolve(loopback(), &HeaderMap::new()),
            ClientIp(ip("127.0.0.1"))
        );
        assert_eq!(
            ClientIp::resolve(loopback(), &headers(&["not-an-ip"])),
            ClientIp(ip("127.0.0.1"))
        );
        assert_eq!(
            ClientIp::resolve(loopback(), &headers(&["203.0.113.7, "])),
            ClientIp(ip("203.0.113.7"))
        );
    }
}
