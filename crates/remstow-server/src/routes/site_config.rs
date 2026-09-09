//! Site configuration endpoint.

use axum::Json;

use crate::wire::SiteConfig;

pub async fn get() -> Json<SiteConfig> {
    Json(SiteConfig {
        billing_enabled: false,
        pricing: None,
    })
}
