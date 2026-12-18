//! Run the user's TeX installation on the host that owns the workspace.

use super::{shell_quote_posix, SSHCommandOptions, SSHConnectionManager};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use openbitfun_services_core::{
    bounded_fs::{is_symlink_or_reparse, read_bounded_file, BoundedFileRead},
    process_manager::create_tokio_command,
    process_tree::ProcessTreeChild,
};
use serde::{Deserialize, Serialize};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt};

const COMPILE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PDF_BYTES: usize = 8 * 1024 * 1024;
const MAX_LOG_BYTES: usize = 16 * 1024;
const MISSING_COMPILER: &str = "latexmk is required on the machine that owns this workspace.";
const MISSING_PDF: &str = "LaTeX did not produce a PDF.";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum LatexEngine {
    PdfLatex,
    XeLatex,
}

impl LatexEngine {
    fn arguments(self) -> [&'static str; 6] {
        [
            "-norc",
            match self {
                Self::PdfLatex => "-pdf",
                Self::XeLatex => "-xelatex",
            },
            "-no-shell-escape",
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-file-line-error",
        ]
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileWorkspaceLatexRequest {
    pub workspace_id: String,
    file_path: String,
    engine: LatexEngine,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileWorkspaceLatexResponse {
    pdf_base64: String,
    log: String,
}

#[derive(Debug)]
struct CompiledLatex {
    pdf: Vec<u8>,
    log: String,
}

pub async fn compile(
    root: &Path,
    remote: Option<(SSHConnectionManager, &str)>,
    request: CompileWorkspaceLatexRequest,
) -> Result<CompileWorkspaceLatexResponse, String> {
    let (pdf_base64, log) = if let Some((ssh, connection_id)) = remote {
        compile_remote(&ssh, connection_id, &root.to_string_lossy(), &request).await?
    } else {
        let output = compile_local(root, &request).await?;
        (BASE64.encode(output.pdf), output.log)
    };
    Ok(CompileWorkspaceLatexResponse { pdf_base64, log })
}

// latexmk invokes TeX and bibliography programs via their command templates.
// Avoid names that are shell syntax in either a POSIX or Windows invocation.
fn source_stem(file_name: &str) -> Result<&str, String> {
    let (stem, extension) = file_name.rsplit_once('.').unwrap_or_default();
    if stem.is_empty() || !extension.eq_ignore_ascii_case("tex") {
        return Err("Select the main .tex file.".into());
    }
    if file_name
        .chars()
        .any(|c| c.is_control() || "'\"\\`$%!*?[]{}|&;<>".contains(c))
    {
        return Err("The LaTeX source filename contains unsupported characters.".into());
    }
    Ok(stem)
}

async fn compile_local(
    root: &Path,
    request: &CompileWorkspaceLatexRequest,
) -> Result<CompiledLatex, String> {
    let candidate = if Path::new(&request.file_path).is_absolute() {
        std::path::PathBuf::from(&request.file_path)
    } else {
        root.join(&request.file_path)
    };
    let source = tokio::fs::canonicalize(candidate)
        .await
        .map_err(|error| error.to_string())?;
    if !tokio::fs::metadata(&source)
        .await
        .is_ok_and(|entry| entry.is_file())
    {
        return Err("The main .tex file is unavailable.".into());
    }
    let file_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("The LaTeX source filename is invalid.")?;
    let stem = source_stem(file_name)?;
    let directory = source
        .parent()
        .ok_or("The LaTeX source directory is invalid.")?;
    let build = tempfile::tempdir().map_err(|error| error.to_string())?;
    let mut command = create_tokio_command("latexmk");
    #[cfg(target_os = "macos")]
    if let Some(path) = openbitfun_services_core::process_manager::platform_path_env() {
        let entries = std::env::split_paths(&path).chain([Path::new("/Library/TeX/texbin").into()]);
        command.env(
            "PATH",
            std::env::join_paths(entries).map_err(|error| error.to_string())?,
        );
    }
    command
        .current_dir(directory)
        .args(request.engine.arguments())
        .arg(format!("-outdir={}", build.path().display()))
        .arg(format!("./{file_name}"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = ProcessTreeChild::spawn(&mut command)
        .await
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                MISSING_COMPILER.into()
            } else {
                format!("Could not start latexmk: {error}")
            }
        })?;
    let stdout = child
        .take_stdout()
        .ok_or("Could not capture LaTeX output.")?;
    let stderr = child
        .take_stderr()
        .ok_or("Could not capture LaTeX errors.")?;
    let (status, stdout, stderr) = tokio::time::timeout(COMPILE_TIMEOUT, async {
        tokio::try_join!(child.wait(), read_log_tail(stdout), read_log_tail(stderr))
    })
    .await
    .map_err(|_| "LaTeX compilation timed out.")?
    .map_err(|error| error.to_string())?;
    let log = format!("{stdout}\n{stderr}");
    if !status.success() {
        return Err(format!("latexmk exited with {status}.\n{}", log.trim()));
    }
    drop(child);

    let pdf = build.path().join(format!("{stem}.pdf"));
    let pdf = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let _build = build;
        let metadata = std::fs::symlink_metadata(&pdf).map_err(|_| MISSING_PDF)?;
        if !metadata.is_file() || is_symlink_or_reparse(&metadata) {
            return Err(MISSING_PDF.into());
        }
        match read_bounded_file(&pdf, MAX_PDF_BYTES).map_err(|error| error.to_string())? {
            BoundedFileRead::Content(bytes) if bytes.starts_with(b"%PDF-") => Ok(bytes),
            BoundedFileRead::Content(_) => Err(MISSING_PDF.into()),
            BoundedFileRead::TooLarge => Err("The PDF exceeds the 8 MiB preview limit.".into()),
        }
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(CompiledLatex { pdf, log })
}

async fn read_log_tail(mut reader: impl AsyncRead + Unpin) -> std::io::Result<String> {
    let mut tail = Vec::with_capacity(MAX_LOG_BYTES);
    let mut chunk = [0; 4096];
    loop {
        let size = reader.read(&mut chunk).await?;
        if size == 0 {
            return Ok(String::from_utf8_lossy(&tail).into_owned());
        }
        let overflow = (tail.len() + size).saturating_sub(MAX_LOG_BYTES);
        tail.drain(..overflow);
        tail.extend_from_slice(&chunk[..size]);
    }
}

fn remote_build_command(root: &str, path: &str, engine: LatexEngine) -> Result<String, String> {
    if path.chars().any(char::is_control) || path.split('/').any(|part| part == "..") {
        return Err("The main .tex file path is invalid.".into());
    }
    let root = root.trim_end_matches('/');
    let (directory_path, file_name) = if path.starts_with('/') {
        let (dir, name) = path
            .rsplit_once('/')
            .ok_or("The main .tex file path is invalid.")?;
        let dir = if dir.is_empty() {
            "/".to_string()
        } else {
            dir.to_string()
        };
        (dir, name)
    } else {
        let (directory, file_name) = path.rsplit_once('/').unwrap_or(("", path));
        let directory_path = if directory.is_empty() {
            if root.is_empty() {
                "/".to_string()
            } else {
                format!("{root}/")
            }
        } else {
            format!("{root}/{directory}")
        };
        (directory_path, file_name)
    };
    let stem = source_stem(file_name)?;
    let script = format!(
        r#"set -eu
CDPATH= cd -P -- {directory}
source={source}
[ -f "$source" ] || {{ echo "The main .tex file is unavailable." >&2; exit 1; }}
PATH="$PATH:/Library/TeX/texbin"
export PATH
command -v latexmk >/dev/null || {{ echo "{MISSING_COMPILER}" >&2; exit 127; }}
build=$(mktemp -d /tmp/openbitfun-latex.XXXXXXXX)
trap 'rm -rf -- "$build"' EXIT
trap 'exit 124' HUP INT TERM
if latexmk {arguments} "-outdir=$build" "$source" </dev/null >"$build/compile.log" 2>&1; then
    pdf="$build/"{pdf}
    [ -f "$pdf" ] && [ ! -L "$pdf" ] || {{ echo "{MISSING_PDF}" >&2; exit 1; }}
    [ "$(wc -c < "$pdf")" -le {MAX_PDF_BYTES} ] || {{ echo "The PDF exceeds the 8 MiB preview limit." >&2; exit 1; }}
    tail -c {MAX_LOG_BYTES} "$build/compile.log" >&2
    base64 < "$pdf"
else
    tail -c {MAX_LOG_BYTES} "$build/compile.log" >&2
    exit 1
fi"#,
        directory = shell_quote_posix(&directory_path),
        source = shell_quote_posix(&format!("./{file_name}")),
        arguments = engine.arguments().join(" "),
        pdf = shell_quote_posix(&format!("{stem}.pdf")),
    );
    Ok(format!("sh -c {}", shell_quote_posix(&script)))
}

async fn compile_remote(
    ssh: &SSHConnectionManager,
    connection_id: &str,
    root: &str,
    request: &CompileWorkspaceLatexRequest,
) -> Result<(String, String), String> {
    let command = remote_build_command(root, &request.file_path, request.engine)?;
    let result = ssh
        .execute_command_with_options(
            connection_id,
            &command,
            SSHCommandOptions {
                timeout_ms: Some(COMPILE_TIMEOUT.as_millis() as u64),
                ..Default::default()
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    if result.timed_out {
        return Err("LaTeX compilation timed out on the workspace host.".into());
    }
    if result.interrupted || result.exit_code != 0 {
        return Err(format!(
            "Remote LaTeX compilation failed.\n{}",
            result.stderr.trim()
        ));
    }
    let encoded: String = result
        .stdout
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    // The remote shell limits the output before encoding it. Recheck it before
    // accepting the result from the workspace host.
    if encoded.len() > MAX_PDF_BYTES.div_ceil(3) * 4 {
        return Err("The PDF exceeds the 8 MiB preview limit.".into());
    }
    let pdf = BASE64.decode(&encoded).map_err(|_| MISSING_PDF)?;
    if pdf.len() > MAX_PDF_BYTES || !pdf.starts_with(b"%PDF-") {
        return Err(MISSING_PDF.into());
    }
    Ok((encoded, result.stderr))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compile_paths_validate_names_and_allow_absolute_paths_outside_workspace() {
        for path in [
            "../main.tex",
            "/paper/chapters/../main.tex",
            "draft.pdf",
            "unsafe%name.tex",
        ] {
            assert!(
                remote_build_command("/paper", path, LatexEngine::PdfLatex).is_err(),
                "{path}"
            );
        }
        assert!(
            remote_build_command("/paper", "/paper-other/main.tex", LatexEngine::PdfLatex).is_ok()
        );
        assert!(remote_build_command(
            "/paper's folder",
            "/paper's folder/manuscript draft.tex",
            LatexEngine::XeLatex
        )
        .is_ok());
    }

    #[tokio::test]
    #[ignore = "requires a working latexmk and TeX installation"]
    async fn builds_a_paper_without_replacing_workspace_files() {
        let root = tempfile::tempdir().unwrap();
        let file_path = "main draft.tex";
        let source = root.path().join(file_path);
        std::fs::write(
            &source,
            r"\documentclass{article}
\begin{document}
\input{section}
\cite{knuth1984}
\bibliographystyle{plain}
\bibliography{refs}
\end{document}",
        )
        .unwrap();
        std::fs::write(root.path().join("section.tex"), "An equation: $E = mc^2$.").unwrap();
        std::fs::write(
            root.path().join("refs.bib"),
            "@book{knuth1984, title={The TeXbook}, author={Donald Knuth}, year={1984}, publisher={Addison-Wesley}}",
        ).unwrap();
        std::fs::write(
            root.path().join("latexmkrc"),
            "die 'Project rc must not run';",
        )
        .unwrap();
        let previous_pdf = root.path().join("main draft.pdf");
        std::fs::write(&previous_pdf, "previous build").unwrap();

        let request = CompileWorkspaceLatexRequest {
            workspace_id: "fixture".into(),
            file_path: file_path.into(),
            engine: LatexEngine::PdfLatex,
        };
        let pdf = compile_local(root.path(), &request).await.unwrap();
        assert!(pdf.pdf.starts_with(b"%PDF-"));
        assert!(pdf.log.contains("Latexmk"));
        assert!(!root.path().join("main draft.aux").exists());
        assert_eq!(
            std::fs::read_to_string(previous_pdf).unwrap(),
            "previous build"
        );

        #[cfg(unix)]
        {
            // Exercise the POSIX build command independently of the SSH transport.
            let command = remote_build_command(
                root.path().to_str().unwrap(),
                file_path,
                LatexEngine::XeLatex,
            )
            .unwrap();
            let output = create_tokio_command("sh")
                .arg("-c")
                .arg(command)
                .output()
                .await
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let encoded: Vec<u8> = output
                .stdout
                .into_iter()
                .filter(|byte| !byte.is_ascii_whitespace())
                .collect();
            assert!(BASE64.decode(encoded).unwrap().starts_with(b"%PDF-"));
        }

        std::fs::write(
            &source,
            r"\documentclass{article}\begin{document}\undefinedcommand\end{document}",
        )
        .unwrap();
        let error = compile_local(root.path(), &request).await.unwrap_err();
        assert!(error.contains("Undefined control sequence"), "{error}");
    }
}
