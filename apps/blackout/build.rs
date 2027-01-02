// XENON_UIACCESS=1 builds the variant that can draw above the lock screen. Windows runs
// it only when it is signed and installed under Program Files; the ordinary build needs
// neither and works while unlocked.
fn main() {
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-env-changed=XENON_UIACCESS");
    if std::env::var("XENON_UIACCESS").as_deref() == Ok("1") {
        let m = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("app.manifest");
        println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-bins=/MANIFESTUAC:NO");
        println!("cargo:rustc-link-arg-bins=/MANIFESTINPUT:{}", m.display());
    }
}
