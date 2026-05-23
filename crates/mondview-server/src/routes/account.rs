use axum::{extract::State, Extension, Json};
use mondview_db::accounts;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::Account;

pub async fn get(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Account>> {
    let row = accounts::get_by_id(&state.db, &auth.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("account not found"))?;

    Ok(Json(Account {
        account_id: row.account_id,
        status: row.status,
        paid_through_at: row.paid_through_at,
        last_login_at: row.last_login_at,
        created_at: row.created_at,
    }))
}
