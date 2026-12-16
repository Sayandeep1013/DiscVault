fn main() {
    // Reads tauri.conf.json and capabilities/, embeds the icon and version
    // resource, and sets cfg(dev) when tauri is built without custom-protocol.
    tauri_build::build()
}
