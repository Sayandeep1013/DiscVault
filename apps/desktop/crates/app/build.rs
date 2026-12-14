//! Puts the app icon and version details into DiscVault.exe on Windows, so
//! Explorer, the Start Menu and Settings > Apps show them.

fn main() {
    println!("cargo:rerun-if-changed=assets/icon/discvault.ico");
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/icon/discvault.ico");
        if let Err(e) = res.compile() {
            panic!("couldn't embed the app icon: {e}");
        }
    }
}
