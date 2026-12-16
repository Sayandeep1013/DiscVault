//! DiscVault desktop app: screens (`view`), what they show (`model`), the two
//! looks (`skin`) and the window (`app`). The network and disk work, and what
//! is kept on disk, are the engine's (`discvault_engine`).

mod app;
mod graphics;
pub mod model;
pub mod motion;
pub mod skin;
mod tray;
pub mod view;
mod widgets;

pub use discvault_engine::{platform, store, worker};

pub use app::run;
