//! Poison-tolerant lock access.
//!
//! A poisoned lock means some thread panicked mid-write. For this app's small,
//! self-contained state — a key, a session, an idle clock — the honest recovery
//! is to take the inner value and carry on, not to propagate the panic to a
//! user who just wants to read their vault. Centralised here so the
//! `.unwrap_or_else(|e| e.into_inner())` idiom is written once rather than at
//! every call site.

use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

pub trait RwLockExt<T> {
    fn read_or_recover(&self) -> RwLockReadGuard<'_, T>;
    fn write_or_recover(&self) -> RwLockWriteGuard<'_, T>;
}

impl<T> RwLockExt<T> for RwLock<T> {
    fn read_or_recover(&self) -> RwLockReadGuard<'_, T> {
        self.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_or_recover(&self) -> RwLockWriteGuard<'_, T> {
        self.write().unwrap_or_else(|e| e.into_inner())
    }
}
