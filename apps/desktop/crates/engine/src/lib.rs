//! DiscVault's desktop engine, with no UI: the worker that does the network
//! and disk work (`worker`), the data it sends to a window (`model`), what it
//! keeps on this PC (`store`) and the Windows bits (`platform`). The egui app
//! draws on top of it today; the Tauri shell will later.

pub mod model;
pub mod platform;
pub mod store;
pub mod worker;
