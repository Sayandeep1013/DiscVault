//! DiscVault desktop app: screens (`view`), what they show (`model`), the two
//! looks (`skin`) and the window (`app`).

mod app;
pub mod model;
pub mod motion;
pub mod skin;
pub mod view;
mod widgets;

pub use app::run;
