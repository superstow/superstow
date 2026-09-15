//! HTTP client the desktop uses to talk to a relay.

use reqwest::{Client, StatusCode};
use thiserror::Error;

use crate::wire::{
    AckRequest, AckResponse, ProvisionResponse, PullResponse, PushRequest, PushResponse,
    RelayStatus, WireNote,
};
use remstow_engine::{shared_set_digest, SealedNote};

#[derive(Debug, Error)]
pub enum RelayClientError {
    #[error("the relay refused the request ({0})")]
    Refused(StatusCode),
    #[error("the relay returned a malformed body")]
    BadBody,
    #[error(transparent)]
    Transport(#[from] reqwest::Error),
}

/// A pairing-authenticated client. The bearer is the desktop's relay pairing;
/// this type never sends an OAuth token.
#[derive(Clone)]
pub struct RelayClient {
    http: Client,
    base: String,
    bearer: String,
}

impl RelayClient {
    pub fn new(base: impl Into<String>, bearer: impl Into<String>) -> Self {
        Self {
            http: Client::new(),
            base: base.into().trim_end_matches('/').to_string(),
            bearer: bearer.into(),
        }
    }

    fn url(&self, path: &str) -> String {
        // `base` is the relay's origin as the user typed it into the card --
        // e.g. https://relay.example.com -- not a scoped path. The client
        // scopes itself, the same convention the one-shot provision call
        // already follows, so a stored connection survives a relay whose
        // route prefix changes.
        format!("{}/api/v1/relay{path}", self.base)
    }

    /// Push the sealed shared set and the folders it was shared under.
    /// Computes the digest here so a caller cannot send one that disagrees
    /// with what it is sending.
    pub async fn push(
        &self,
        notes: &[SealedNote],
        shared_folders: &[String],
        as_of: &str,
    ) -> Result<PushResponse, RelayClientError> {
        let req = PushRequest {
            digest: shared_set_digest(notes, shared_folders),
            as_of: as_of.into(),
            notes: notes.iter().map(WireNote::from).collect(),
            shared_folders: shared_folders.to_vec(),
        };
        let res = self
            .http
            .post(self.url("/push"))
            .bearer_auth(&self.bearer)
            .json(&req)
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(RelayClientError::Refused(res.status()));
        }
        res.json().await.map_err(|_| RelayClientError::BadBody)
    }

    pub async fn pull(&self) -> Result<PullResponse, RelayClientError> {
        let res = self
            .http
            .get(self.url("/pull"))
            .bearer_auth(&self.bearer)
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(RelayClientError::Refused(res.status()));
        }
        res.json().await.map_err(|_| RelayClientError::BadBody)
    }

    pub async fn ack(&self, ids: &[String]) -> Result<AckResponse, RelayClientError> {
        let res = self
            .http
            .post(self.url("/ack"))
            .bearer_auth(&self.bearer)
            .json(&AckRequest { ids: ids.to_vec() })
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(RelayClientError::Refused(res.status()));
        }
        res.json().await.map_err(|_| RelayClientError::BadBody)
    }

    pub async fn status(&self) -> Result<RelayStatus, RelayClientError> {
        let res = self
            .http
            .get(self.url("/status"))
            .bearer_auth(&self.bearer)
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(RelayClientError::Refused(res.status()));
        }
        res.json().await.map_err(|_| RelayClientError::BadBody)
    }
}

impl RelayClient {
    /// Register a relay pairing: present the account's provision credential
    /// once, and receive the pairing bearer this client will use for every
    /// later call. A one-shot, not a client method — the credential and the
    /// bearer never coexist, and the bearer is only knowable at mint time.
    /// Tell the relay this pairing is finished: revoke it and delete the
    /// account's copy. Self-revocation is authenticated by the bearer
    /// itself — possession of the bearer is exactly what revocation defends
    /// against having leaked, so proving it is authority enough to end it.
    pub async fn revoke(&self) -> Result<(), RelayClientError> {
        let res = self
            .http
            .post(self.url("/revoke"))
            .bearer_auth(&self.bearer)
            .send()
            .await?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(RelayClientError::Refused(res.status()))
        }
    }

    pub async fn provision(
        base: impl Into<String>,
        credential: impl Into<String>,
        req: &crate::wire::ProvisionRequest,
    ) -> Result<ProvisionResponse, RelayClientError> {
        let http = Client::new();
        let res = http
            .post(format!(
                "{}/api/v1/relay/provision",
                base.into().trim_end_matches('/')
            ))
            .bearer_auth(credential.into())
            .json(req)
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(RelayClientError::Refused(res.status()));
        }
        res.json().await.map_err(|_| RelayClientError::BadBody)
    }
}
