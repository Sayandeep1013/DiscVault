//! DiscVault desktop app: screens (`view`), what they show (`model`), the two
//! looks (`skin`) and the window (`app`).

mod app;
mod graphics;
pub mod model;
pub mod motion;
pub mod platform;
pub mod skin;
pub mod store;
mod tray;
pub mod view;
mod widgets;
pub mod worker;

pub use app::run;
