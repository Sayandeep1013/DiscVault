//! DiscVault's desktop engine, with no UI: the worker that does the network
//! and disk work (`worker`), the data it sends to a window (`model`), what it
//! keeps on this PC (`store`), the signed-in accounts (`accounts`), the
//! Windows bits (`platform`), folder trees on this PC (`tree`) and what a
//! webview is sent (`wire`). The egui app draws on top of it today; the
//! Tauri shell (`crates/shell`, preview) does too.

pub mod accounts;
pub mod model;
pub mod platform;
pub mod store;
pub mod tree;
pub mod wire;
pub mod worker;
