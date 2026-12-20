//! NSH compiles android/res into APKs and AABs, but only DevActivity can
//! reference a loopback-only policy. Add that one reference at resource link
//! time, before NSH signs the app. Remove once NSH supports this for AppActivity.
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;
use std::process::{Command, ExitCode};

fn loopback_manifest(xml: &str) -> io::Result<Option<String>> {
    let start = xml
        .find("<application")
        .ok_or_else(|| io::Error::other("NSH Android manifest has no application"))?;
    let app = xml[start..]
        .split_once('>')
        .ok_or_else(|| io::Error::other("Invalid NSH Android manifest"))?
        .0;
    // NSH generates this tag. Allow a future template to change indentation
    // or quote style without adding a second network policy attribute.
    let attrs = app.split_ascii_whitespace().collect::<String>();
    if attrs.contains(r#"android:usesCleartextTraffic="true""#)
        || attrs.contains("android:usesCleartextTraffic='true'")
    {
        return Err(io::Error::other(
            "Refusing app-wide Android cleartext traffic",
        ));
    }
    if attrs.contains("android:networkSecurityConfig=") {
        return Ok(None);
    }
    let mut patched = xml.to_owned();
    patched.insert_str(
        start + "<application".len(),
        r#" android:networkSecurityConfig="@xml/openbitfun_loopback""#,
    );
    Ok(Some(patched))
}

fn main() -> io::Result<ExitCode> {
    let mut args: Vec<OsString> = env::args_os().skip(1).collect();
    if args.first().is_some_and(|s| s == "link") {
        let index = args
            .windows(2)
            .position(|a| a[0] == "--manifest")
            .ok_or_else(|| io::Error::other("Missing NSH Android manifest"))?
            + 1;
        let source = Path::new(&args[index]);
        if let Some(xml) = loopback_manifest(&fs::read_to_string(source)?)? {
            let staged = source.with_file_name("OpenBitFunManifest.xml");
            fs::write(&staged, xml)?;
            args[index] = staged.into_os_string();
        }
    }
    // Standalone host build tool, compiled by rustc outside the app workspace.
    let mut tool = Command::new(
        env::var_os("OPENBITFUN_ANDROID_AAPT2")
            .ok_or_else(|| io::Error::other("Missing Android SDK aapt2"))?,
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        tool.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let status = tool.args(args).status()?;
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}
