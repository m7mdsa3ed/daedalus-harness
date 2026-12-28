//! The Windows program's icon and version. GPUI's window takes the icon numbered 1.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../deprecated/client/build/icon.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let version = std::env::var("CARGO_PKG_VERSION").unwrap();
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap());
    std::fs::copy("../deprecated/client/build/icon.ico", out.join("icon.ico")).unwrap();
    let numbers = version.split('.').chain(["0"]).collect::<Vec<_>>().join(",");
    let rc = format!(
        r#"1 ICON "icon.ico"
1 VERSIONINFO
FILEVERSION {numbers}
PRODUCTVERSION {numbers}
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "FileDescription", "Daedalus"
      VALUE "ProductName", "Daedalus"
      VALUE "FileVersion", "{version}"
      VALUE "ProductVersion", "{version}"
      VALUE "OriginalFilename", "daedalus-client.exe"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#
    );
    let file = out.join("app.rc");
    std::fs::write(&file, rc).unwrap();
    embed_resource::compile(&file, embed_resource::ParamsIncludeDirs([&out])).manifest_optional().unwrap();
}
