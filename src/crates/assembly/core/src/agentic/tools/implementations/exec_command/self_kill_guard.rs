//! Preflight guard preventing local `ExecCommand` / `WriteStdin` invocations
//! from accidentally terminating the host `openbitfun` process itself (e.g.
//! `pkill -f "vinext dev"` when the CLI prompt text is present in the host's
//! `/proc/<pid>/cmdline`).

use regex::RegexBuilder;
use std::path::Path;

const MAX_SHELL_RECURSION_DEPTH: usize = 4;
const REGEX_SIZE_LIMIT_BYTES: usize = 1 << 20;

/// Snapshot of the local host process identity used to check whether a shell
/// signal command would match and terminate the current `openbitfun` process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HostProcessIdentity {
    pub pid: u32,
    pub ppid: Option<u32>,
    pub pgid: Option<u32>,
    pub sid: Option<u32>,
    pub comm: String,
    pub cmdline: String,
}

impl HostProcessIdentity {
    pub(crate) fn current() -> Self {
        let pid = std::process::id();
        let argv_joined = std::env::args_os()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");

        let fallback_comm = std::env::current_exe()
            .ok()
            .and_then(|path| {
                path.file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .or_else(|| {
                std::env::args_os().next().map(|arg| {
                    let s = arg.to_string_lossy();
                    command_basename(&s).to_string()
                })
            })
            .unwrap_or_default();

        #[cfg(target_os = "linux")]
        {
            let cmdline = read_linux_proc_cmdline().unwrap_or(argv_joined);
            let comm = std::fs::read_to_string("/proc/self/comm")
                .ok()
                .map(|value| value.trim_end_matches(['\r', '\n']).to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or(fallback_comm);
            let (ppid, pgid, sid) = read_linux_proc_stat_ids().unwrap_or((
                Some(std::os::unix::process::parent_id()),
                None,
                None,
            ));
            Self {
                pid,
                ppid,
                pgid,
                sid,
                comm,
                cmdline,
            }
        }

        #[cfg(all(unix, not(target_os = "linux")))]
        {
            Self {
                pid,
                ppid: Some(std::os::unix::process::parent_id()),
                pgid: None,
                sid: None,
                comm: fallback_comm,
                cmdline: argv_joined,
            }
        }

        #[cfg(not(unix))]
        {
            Self {
                pid,
                ppid: None,
                pgid: None,
                sid: None,
                comm: fallback_comm,
                cmdline: argv_joined,
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn read_linux_proc_cmdline() -> Option<String> {
    let bytes = std::fs::read("/proc/self/cmdline").ok()?;
    let trimmed = match bytes.iter().rposition(|byte| *byte != 0) {
        Some(last_non_zero) => &bytes[..=last_non_zero],
        None => return None,
    };
    let joined = trimmed
        .split(|byte| *byte == 0)
        .map(|segment| String::from_utf8_lossy(segment).into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    (!joined.is_empty()).then_some(joined)
}

#[cfg(target_os = "linux")]
fn read_linux_proc_stat_ids() -> Option<(Option<u32>, Option<u32>, Option<u32>)> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    parse_linux_proc_stat_ids(&stat)
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_stat_ids(stat: &str) -> Option<(Option<u32>, Option<u32>, Option<u32>)> {
    let close_paren = stat.rfind(')')?;
    let mut fields = stat[close_paren + 1..].split_ascii_whitespace();
    let _state = fields.next()?;
    let ppid = fields.next().and_then(|value| value.parse::<u32>().ok());
    let pgid = fields.next().and_then(|value| value.parse::<u32>().ok());
    let sid = fields.next().and_then(|value| value.parse::<u32>().ok());
    Some((ppid, pgid, sid))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SelfKillViolation {
    pub command: String,
    pub pattern: Option<String>,
    pub match_target: &'static str,
}

impl SelfKillViolation {
    pub(crate) fn format_rejection_message(&self, host: &HostProcessIdentity) -> String {
        let host_label = if host.comm.is_empty() {
            format!("host process (PID {})", host.pid)
        } else {
            format!("host `{}` process (PID {})", host.comm, host.pid)
        };
        let detail = match (self.match_target, self.pattern.as_deref()) {
            ("cmdline", Some(pattern)) => format!(
                "`{}` with pattern {:?} matches the {}'s own full command line \
                 (for example, CLI arguments/prompt text or the executable path), \
                 so running it would terminate the host agent process itself.",
                self.command, pattern, host_label
            ),
            ("process_name", Some(pattern)) => format!(
                "`{}` with pattern {:?} matches the {}'s own process name, \
                 so running it would terminate the host agent process itself.",
                self.command, pattern, host_label
            ),
            ("pid", _) => format!(
                "`{}` directly signals the {}'s own PID, \
                 so running it would terminate the host agent process itself.",
                self.command, host_label
            ),
            ("pgid", _) => format!(
                "`{}` signals the {}'s own process group, \
                 so running it would terminate the host agent process itself.",
                self.command, host_label
            ),
            ("all_user_processes", _) => format!(
                "`{}` signals all user processes (`-1`), \
                 which would terminate the {} itself.",
                self.command, host_label
            ),
            _ => format!(
                "`{}` would terminate the {} itself.",
                self.command, host_label
            ),
        };

        format!(
            "Command was not executed: {detail}\n\
             Safe alternatives to stop a child process without killing the host:\n\
             - If started via `ExecCommand`, stop it with `ExecControl` using its `session_id`.\n\
             - Target a specific PID (e.g., save `$!` to a PID file and run `kill \"$(cat /tmp/app.pid)\"`, \
               or look up the listener PID by port with `ss`/`lsof`/`fuser`).\n\
             - Anchor `pkill -f` to the child executable at the start of the command line so it cannot match `{}` \
               (e.g., `pkill -f '^(/usr/bin/|.*/)?node.*<target>'`), pass `-A` (`--ignore-ancestors`, if supported), \
               or exclude the host PID explicitly (e.g., `pgrep -f '<pattern>' | grep -vw {} | xargs -r kill`).",
            if host.comm.is_empty() {
                "openbitfun"
            } else {
                &host.comm
            },
            host.pid,
        )
    }
}

/// Inspect a shell command string and return a violation if any executed
/// subcommand would terminate the current host process.
pub(crate) fn check_self_kill_command(
    cmd: &str,
    host: &HostProcessIdentity,
) -> Option<SelfKillViolation> {
    check_shell_script(cmd, host, 0)
}

fn check_shell_script(
    script: &str,
    host: &HostProcessIdentity,
    depth: usize,
) -> Option<SelfKillViolation> {
    if depth > MAX_SHELL_RECURSION_DEPTH || script.trim().is_empty() {
        return None;
    }

    let tokens = tokenize_shell(script);
    let pipelines = split_into_pipelines(tokens);

    for pipeline in pipelines {
        let mut parsed_stages = Vec::with_capacity(pipeline.len());
        for stage in pipeline {
            // Check command substitutions inside any word of this stage first.
            for word in &stage {
                for subst in &word.cmd_substitutions {
                    if let Some(violation) = check_shell_script(subst, host, depth + 1) {
                        return Some(violation);
                    }
                }
            }
            let normalized = normalize_simple_command(&stage);
            parsed_stages.push(normalized);
        }

        // Check each simple command individually.
        for stage in &parsed_stages {
            if let Some(violation) = check_simple_command(stage, host, depth) {
                return Some(violation);
            }
        }

        // Check unfiltered `pgrep ... | xargs ... kill ...` pipelines.
        for pair in parsed_stages.windows(2) {
            let producer = &pair[0];
            let consumer = &pair[1];
            if producer.is_empty() || consumer.is_empty() {
                continue;
            }
            if command_basename(&producer[0].text) == "pgrep" && xargs_invokes_lethal_kill(consumer)
            {
                if let Some(match_info) =
                    analyze_pgrep_or_pkill(&producer[1..], host, /* allow_signal_flag */ false)
                {
                    return Some(SelfKillViolation {
                        command: "pgrep | xargs kill".to_string(),
                        pattern: match_info.pattern,
                        match_target: match_info.match_target,
                    });
                }
            }
        }
    }

    None
}

fn check_simple_command(
    words: &[ShellWord],
    host: &HostProcessIdentity,
    depth: usize,
) -> Option<SelfKillViolation> {
    let first = words.first()?;
    let cmd_name = command_basename(&first.text);
    let args = &words[1..];

    match cmd_name {
        "pkill" => analyze_pgrep_or_pkill(args, host, /* allow_signal_flag */ true).map(|m| {
            SelfKillViolation {
                command: if m.full {
                    "pkill -f".to_string()
                } else {
                    "pkill".to_string()
                },
                pattern: m.pattern,
                match_target: m.match_target,
            }
        }),
        "killall" => check_killall(args, host),
        "kill" => check_kill(args, host, depth),
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "ash" => {
            if let Some(inline_script) = extract_shell_c_script(args) {
                check_shell_script(inline_script, host, depth + 1)
            } else {
                None
            }
        }
        _ => None,
    }
}

struct PkillMatch {
    full: bool,
    pattern: Option<String>,
    match_target: &'static str,
}

fn analyze_pgrep_or_pkill(
    args: &[ShellWord],
    host: &HostProcessIdentity,
    allow_signal_flag: bool,
) -> Option<PkillMatch> {
    let mut full = false;
    let mut ignore_case = false;
    let mut exact = false;
    let mut inverse = false;
    let mut ignore_ancestors = false;
    let mut signal_is_zero = false;
    let mut has_pidfile = false;
    let mut parent_filter: Option<String> = None;
    let mut pgroup_filter: Option<String> = None;
    let mut session_filter: Option<String> = None;
    let mut pattern: Option<&ShellWord> = None;
    let mut end_of_opts = false;

    let mut idx = 0usize;
    while idx < args.len() {
        let word = &args[idx];
        let text = word.text.as_str();

        if end_of_opts {
            if pattern.is_none() {
                pattern = Some(word);
            }
            idx += 1;
            continue;
        }

        if text == "--" {
            end_of_opts = true;
            idx += 1;
            continue;
        }

        if let Some(long_opt) = text.strip_prefix("--") {
            let (name, attached_value) = match long_opt.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (long_opt, None),
            };
            match name {
                "help" | "version" => return None,
                "full" => full = true,
                "ignore-case" => ignore_case = true,
                "exact" => exact = true,
                "inverse" => inverse = true,
                "ignore-ancestors" => ignore_ancestors = true,
                "require-handler" | "echo" | "count" | "newest" | "oldest" | "logpidfile"
                | "list-name" | "list-full" | "lightweight" => {}
                "signal" => {
                    let val = attached_value.map(str::to_string).or_else(|| {
                        idx += 1;
                        args.get(idx).map(|w| w.text.clone())
                    });
                    if val.as_deref().is_some_and(is_zero_signal) {
                        signal_is_zero = true;
                    }
                }
                "pidfile" => {
                    has_pidfile = true;
                    if attached_value.is_none() {
                        idx += 1;
                    }
                }
                "parent" => {
                    parent_filter = attached_value.map(str::to_string).or_else(|| {
                        idx += 1;
                        args.get(idx).map(|w| w.text.clone())
                    });
                }
                "pgroup" => {
                    pgroup_filter = attached_value.map(str::to_string).or_else(|| {
                        idx += 1;
                        args.get(idx).map(|w| w.text.clone())
                    });
                }
                "session" => {
                    session_filter = attached_value.map(str::to_string).or_else(|| {
                        idx += 1;
                        args.get(idx).map(|w| w.text.clone())
                    });
                }
                "queue" | "group" | "older" | "terminal" | "euid" | "uid" | "runstates"
                | "cgroup" | "ns" | "nslist" | "delimiter" => {
                    if attached_value.is_none() {
                        idx += 1;
                    }
                }
                _ => {}
            }
            idx += 1;
            continue;
        }

        if let Some(short_cluster) = text.strip_prefix('-') {
            if short_cluster.is_empty() {
                if pattern.is_none() {
                    pattern = Some(word);
                }
                idx += 1;
                continue;
            }

            if allow_signal_flag {
                if is_named_signal(short_cluster) {
                    if is_zero_signal(short_cluster) {
                        signal_is_zero = true;
                    }
                    idx += 1;
                    continue;
                }
                if short_cluster.chars().all(|c| c.is_ascii_digit()) {
                    if is_zero_signal(short_cluster) {
                        signal_is_zero = true;
                    }
                    idx += 1;
                    continue;
                }
            }

            // Support combined numeric signal + short flags (e.g. `-9f`, `-15if`).
            let mut chars_start = 0usize;
            if allow_signal_flag {
                let digit_prefix_len = short_cluster
                    .bytes()
                    .take_while(|b| b.is_ascii_digit())
                    .count();
                if digit_prefix_len > 0 && digit_prefix_len < short_cluster.len() {
                    let sig_digits = &short_cluster[..digit_prefix_len];
                    if is_zero_signal(sig_digits) {
                        signal_is_zero = true;
                    }
                    chars_start = digit_prefix_len;
                }
            }

            let mut iter = short_cluster[chars_start..].char_indices();
            while let Some((char_idx, ch)) = iter.next() {
                let rest = &short_cluster[chars_start + char_idx + ch.len_utf8()..];
                match ch {
                    'h' | 'V' => return None,
                    'f' => full = true,
                    'i' => ignore_case = true,
                    'x' => exact = true,
                    'v' => inverse = true,
                    'A' => ignore_ancestors = true,
                    'H' | 'e' | 'c' | 'n' | 'o' | 'L' | 'l' | 'a' | 'w' => {}
                    'F' => {
                        has_pidfile = true;
                        if rest.is_empty() {
                            idx += 1;
                        }
                        break;
                    }
                    'P' => {
                        parent_filter = if !rest.is_empty() {
                            Some(rest.to_string())
                        } else {
                            idx += 1;
                            args.get(idx).map(|w| w.text.clone())
                        };
                        break;
                    }
                    'g' => {
                        pgroup_filter = if !rest.is_empty() {
                            Some(rest.to_string())
                        } else {
                            idx += 1;
                            args.get(idx).map(|w| w.text.clone())
                        };
                        break;
                    }
                    's' => {
                        session_filter = if !rest.is_empty() {
                            Some(rest.to_string())
                        } else {
                            idx += 1;
                            args.get(idx).map(|w| w.text.clone())
                        };
                        break;
                    }
                    'q' | 'G' | 'O' | 't' | 'u' | 'U' | 'r' | 'd' => {
                        if rest.is_empty() {
                            idx += 1;
                        }
                        break;
                    }
                    _ if ch.is_ascii_digit() => {}
                    _ => {}
                }
            }

            idx += 1;
            continue;
        }

        if pattern.is_none() {
            pattern = Some(word);
        }
        idx += 1;
    }

    if signal_is_zero || ignore_ancestors || has_pidfile {
        return None;
    }
    if let Some(ref parents) = parent_filter {
        if parent_filter_excludes_host(parents, host) {
            return None;
        }
    }
    if let Some(ref pgroups) = pgroup_filter {
        if id_filter_excludes_host(pgroups, host.pgid) {
            return None;
        }
    }
    if let Some(ref sessions) = session_filter {
        if id_filter_excludes_host(sessions, host.sid) {
            return None;
        }
    }

    let pattern_word = pattern?;
    if pattern_word.has_var_expansion || !pattern_word.cmd_substitutions.is_empty() {
        // Dynamic pattern value is unknown at preflight; avoid false positives.
        return None;
    }

    let pattern_text = pattern_word.text.as_str();
    let (target, match_target) = if full {
        let target = if host.cmdline.is_empty() {
            host.comm.as_str()
        } else {
            host.cmdline.as_str()
        };
        (target, "cmdline")
    } else {
        (host.comm.as_str(), "process_name")
    };

    if target.is_empty() {
        return None;
    }

    let raw_matches = pkill_pattern_matches(pattern_text, target, ignore_case, exact)?;
    let matches_host = if inverse { !raw_matches } else { raw_matches };

    matches_host.then(|| PkillMatch {
        full,
        pattern: Some(pattern_text.to_string()),
        match_target,
    })
}

fn parent_filter_excludes_host(filter: &str, host: &HostProcessIdentity) -> bool {
    let items: Vec<&str> = filter
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if items.is_empty() {
        return false;
    }
    items.iter().all(|item| {
        if *item == "$$" || *item == "${$}" {
            // `$$` is the child shell's PID; the host process is its ancestor,
            // never its child.
            return true;
        }
        match (item.parse::<u32>(), host.ppid) {
            (Ok(ppid), Some(host_ppid)) => ppid != host_ppid,
            _ => false,
        }
    })
}

fn id_filter_excludes_host(filter: &str, host_id: Option<u32>) -> bool {
    let items: Vec<&str> = filter
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if items.is_empty() {
        return false;
    }
    items.iter().all(|item| {
        if *item == "0" {
            // In `pkill`/`pgrep`, `-g 0` and `-s 0` refer to `pkill`'s own
            // process group / session, which is isolated from the host via
            // `setsid` / PTY session.
            return true;
        }
        match (item.parse::<u32>(), host_id) {
            (Ok(id), Some(host_val)) => id != host_val,
            _ => false,
        }
    })
}

fn pkill_pattern_matches(
    pattern: &str,
    target: &str,
    ignore_case: bool,
    exact: bool,
) -> Option<bool> {
    let expr = if exact {
        format!("^(?:{pattern})$")
    } else {
        pattern.to_string()
    };

    let build = |source: &str| {
        RegexBuilder::new(source)
            .case_insensitive(ignore_case)
            .multi_line(false)
            .dot_matches_new_line(true)
            .size_limit(REGEX_SIZE_LIMIT_BYTES)
            .build()
    };

    if let Ok(regex) = build(&expr) {
        return Some(regex.is_match(target));
    }

    // Translate POSIX ERE word boundaries `\<` / `\>` if present.
    let translated = expr.replace(r"\<", r"\b").replace(r"\>", r"\b");
    if translated != expr {
        if let Ok(regex) = build(&translated) {
            return Some(regex.is_match(target));
        }
    }

    None
}

fn check_killall(args: &[ShellWord], host: &HostProcessIdentity) -> Option<SelfKillViolation> {
    if host.comm.is_empty() {
        return None;
    }
    let mut ignore_case = false;
    let mut regexp = false;
    let mut signal_is_zero = false;
    let mut end_of_opts = false;
    let mut names: Vec<&ShellWord> = Vec::new();

    let mut idx = 0usize;
    while idx < args.len() {
        let word = &args[idx];
        let text = word.text.as_str();
        if end_of_opts {
            names.push(word);
            idx += 1;
            continue;
        }
        if text == "--" {
            end_of_opts = true;
            idx += 1;
            continue;
        }
        if let Some(long_opt) = text.strip_prefix("--") {
            let (name, attached) = match long_opt.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (long_opt, None),
            };
            match name {
                "help" | "version" | "list" => return None,
                "ignore-case" => ignore_case = true,
                "regexp" => regexp = true,
                "signal" => {
                    let val = attached.map(str::to_string).or_else(|| {
                        idx += 1;
                        args.get(idx).map(|w| w.text.clone())
                    });
                    if val.as_deref().is_some_and(is_zero_signal) {
                        signal_is_zero = true;
                    }
                }
                "user" | "older-than" | "younger-than" | "ns" | "context" => {
                    if attached.is_none() {
                        idx += 1;
                    }
                }
                _ => {}
            }
            idx += 1;
            continue;
        }
        if let Some(short) = text.strip_prefix('-') {
            if short.is_empty() {
                idx += 1;
                continue;
            }
            if is_named_signal(short) || short.chars().all(|c| c.is_ascii_digit()) {
                if is_zero_signal(short) {
                    signal_is_zero = true;
                }
                idx += 1;
                continue;
            }
            let mut iter = short.char_indices();
            while let Some((char_idx, ch)) = iter.next() {
                let rest = &short[char_idx + ch.len_utf8()..];
                match ch {
                    'h' | 'V' | 'l' => return None,
                    'I' => ignore_case = true,
                    'r' => regexp = true,
                    's' => {
                        let val = if !rest.is_empty() {
                            Some(rest.to_string())
                        } else {
                            idx += 1;
                            args.get(idx).map(|w| w.text.clone())
                        };
                        if val.as_deref().is_some_and(is_zero_signal) {
                            signal_is_zero = true;
                        }
                        break;
                    }
                    'u' | 'o' | 'y' | 'n' | 'Z' => {
                        if rest.is_empty() {
                            idx += 1;
                        }
                        break;
                    }
                    _ => {}
                }
            }
            idx += 1;
            continue;
        }
        names.push(word);
        idx += 1;
    }

    if signal_is_zero {
        return None;
    }

    for name in names {
        if name.has_var_expansion || !name.cmd_substitutions.is_empty() {
            continue;
        }
        let matches = if regexp {
            pkill_pattern_matches(&name.text, &host.comm, ignore_case, false).unwrap_or(false)
        } else if ignore_case {
            name.text.eq_ignore_ascii_case(&host.comm)
        } else {
            name.text == host.comm
        };
        if matches {
            return Some(SelfKillViolation {
                command: "killall".to_string(),
                pattern: Some(name.text.clone()),
                match_target: "process_name",
            });
        }
    }

    None
}

fn check_kill(
    args: &[ShellWord],
    host: &HostProcessIdentity,
    depth: usize,
) -> Option<SelfKillViolation> {
    let mut signal_is_zero = false;
    let mut saw_signal = false;
    let mut end_of_opts = false;
    let mut targets: Vec<&ShellWord> = Vec::new();

    let mut idx = 0usize;
    while idx < args.len() {
        let word = &args[idx];
        let text = word.text.as_str();
        if end_of_opts {
            targets.push(word);
            idx += 1;
            continue;
        }
        if text == "--" {
            end_of_opts = true;
            idx += 1;
            continue;
        }
        if !saw_signal && targets.is_empty() {
            if let Some(long_opt) = text.strip_prefix("--") {
                let (name, attached) = match long_opt.split_once('=') {
                    Some((n, v)) => (n, Some(v)),
                    None => (long_opt, None),
                };
                match name {
                    "list" | "table" | "help" | "version" => return None,
                    "signal" => {
                        let val = attached.map(str::to_string).or_else(|| {
                            idx += 1;
                            args.get(idx).map(|w| w.text.clone())
                        });
                        if val.as_deref().is_some_and(is_zero_signal) {
                            signal_is_zero = true;
                        }
                        saw_signal = true;
                    }
                    _ => {}
                }
                idx += 1;
                continue;
            }
            if let Some(short) = text.strip_prefix('-') {
                if short == "l" || short == "L" || short == "h" || short == "V" {
                    return None;
                }
                if short == "s" || short == "n" {
                    idx += 1;
                    if args
                        .get(idx)
                        .is_some_and(|w| is_zero_signal(w.text.as_str()))
                    {
                        signal_is_zero = true;
                    }
                    saw_signal = true;
                    idx += 1;
                    continue;
                }
                if let Some(attached) = short.strip_prefix('s').filter(|s| !s.is_empty()) {
                    if is_zero_signal(attached) {
                        signal_is_zero = true;
                    }
                    saw_signal = true;
                    idx += 1;
                    continue;
                }
                if is_named_signal(short) || short.chars().all(|c| c.is_ascii_digit()) {
                    if is_zero_signal(short) {
                        signal_is_zero = true;
                    }
                    saw_signal = true;
                    idx += 1;
                    continue;
                }
            }
        }
        targets.push(word);
        idx += 1;
    }

    if signal_is_zero {
        return None;
    }

    for target in targets {
        if let Ok(pid) = target.text.parse::<i64>() {
            if pid == host.pid as i64 {
                return Some(SelfKillViolation {
                    command: "kill".to_string(),
                    pattern: Some(target.text.clone()),
                    match_target: "pid",
                });
            }
            if pid == -1 {
                return Some(SelfKillViolation {
                    command: "kill".to_string(),
                    pattern: Some("-1".to_string()),
                    match_target: "all_user_processes",
                });
            }
            if let Some(pgid) = host.pgid {
                if pid < -1 && pid == -(pgid as i64) {
                    return Some(SelfKillViolation {
                        command: "kill".to_string(),
                        pattern: Some(target.text.clone()),
                        match_target: "pgid",
                    });
                }
            }
        }

        // Check unfiltered `kill $(pgrep ...)` substitutions.
        if depth < MAX_SHELL_RECURSION_DEPTH {
            for subst in &target.cmd_substitutions {
                if let Some(match_info) = single_stage_pgrep_match(subst, host) {
                    return Some(SelfKillViolation {
                        command: "kill $(pgrep ...)".to_string(),
                        pattern: match_info.pattern,
                        match_target: match_info.match_target,
                    });
                }
            }
        }
    }

    None
}

fn single_stage_pgrep_match(script: &str, host: &HostProcessIdentity) -> Option<PkillMatch> {
    let tokens = tokenize_shell(script);
    let pipelines = split_into_pipelines(tokens);
    if pipelines.len() != 1 || pipelines[0].len() != 1 {
        return None;
    }
    let stage = normalize_simple_command(&pipelines[0][0]);
    let first = stage.first()?;
    if command_basename(&first.text) != "pgrep" {
        return None;
    }
    analyze_pgrep_or_pkill(&stage[1..], host, /* allow_signal_flag */ false)
}

fn xargs_invokes_lethal_kill(stage: &[ShellWord]) -> bool {
    let Some(first) = stage.first() else {
        return false;
    };
    if command_basename(&first.text) != "xargs" {
        return false;
    }

    let mut idx = 1usize;
    while idx < stage.len() {
        let text = stage[idx].text.as_str();
        if text == "--" {
            idx += 1;
            break;
        }
        if let Some(long_opt) = text.strip_prefix("--") {
            let (name, attached) = match long_opt.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (long_opt, None),
            };
            match name {
                "no-run-if-empty" | "null" | "verbose" | "interactive" | "exit" | "open-tty"
                | "show-limits" => {}
                "replace" | "max-args" | "max-procs" | "max-lines" | "max-chars" | "delimiter"
                | "arg-file" | "eof" | "process-slot-var" => {
                    if attached.is_none() {
                        idx += 1;
                    }
                }
                _ => {}
            }
            idx += 1;
            continue;
        }
        if let Some(short) = text.strip_prefix('-') {
            if short.is_empty() {
                break;
            }
            let mut iter = short.char_indices();
            while let Some((char_idx, ch)) = iter.next() {
                let rest = &short[char_idx + ch.len_utf8()..];
                match ch {
                    '0' | 'r' | 't' | 'p' | 'o' | 'x' => {}
                    'I' | 'J' | 'L' | 'n' | 'P' | 's' | 'd' | 'a' | 'E' => {
                        if rest.is_empty() {
                            idx += 1;
                        }
                        break;
                    }
                    _ => {}
                }
            }
            idx += 1;
            continue;
        }
        break;
    }

    let inner = normalize_simple_command(&stage[idx..]);
    let Some(cmd) = inner.first() else {
        return false;
    };
    if command_basename(&cmd.text) != "kill" {
        return false;
    }

    // Check that the `kill` command is not signal 0 or `-l`/`-L`.
    let kill_args = &inner[1..];
    let mut k = 0usize;
    while k < kill_args.len() {
        let text = kill_args[k].text.as_str();
        if text == "--" {
            break;
        }
        if text == "-l" || text == "-L" || text == "--list" || text == "--table" {
            return false;
        }
        if text == "-s" || text == "-n" || text == "--signal" {
            if kill_args
                .get(k + 1)
                .is_some_and(|w| is_zero_signal(&w.text))
            {
                return false;
            }
            k += 2;
            continue;
        }
        if let Some(val) = text.strip_prefix("--signal=") {
            if is_zero_signal(val) {
                return false;
            }
        } else if let Some(short) = text.strip_prefix('-') {
            if is_zero_signal(short) {
                return false;
            }
        }
        k += 1;
    }

    true
}

fn extract_shell_c_script(args: &[ShellWord]) -> Option<&str> {
    let mut idx = 0usize;
    while idx < args.len() {
        let text = args[idx].text.as_str();
        if text == "--" {
            return None;
        }
        if text == "-o" || text == "+o" {
            idx += 2;
            continue;
        }
        if let Some(short) = text.strip_prefix('-') {
            if !short.starts_with('-') && short.contains('c') {
                return args.get(idx + 1).map(|w| w.text.as_str());
            }
        }
        if !text.starts_with('-') && !text.starts_with('+') {
            return None;
        }
        idx += 1;
    }
    None
}

fn is_zero_signal(sig: &str) -> bool {
    sig == "0" || sig.eq_ignore_ascii_case("NULL") || sig.eq_ignore_ascii_case("SIGNULL")
}

fn is_named_signal(token: &str) -> bool {
    let upper = token.to_ascii_uppercase();
    let stripped = upper.strip_prefix("SIG").unwrap_or(&upper);
    matches!(
        stripped,
        "HUP"
            | "INT"
            | "QUIT"
            | "ILL"
            | "TRAP"
            | "ABRT"
            | "IOT"
            | "BUS"
            | "FPE"
            | "KILL"
            | "USR1"
            | "SEGV"
            | "USR2"
            | "PIPE"
            | "ALRM"
            | "TERM"
            | "STKFLT"
            | "CHLD"
            | "CLD"
            | "CONT"
            | "STOP"
            | "TSTP"
            | "TTIN"
            | "TTOU"
            | "URG"
            | "XCPU"
            | "XFSZ"
            | "VTALRM"
            | "PROF"
            | "WINCH"
            | "IO"
            | "POLL"
            | "PWR"
            | "SYS"
            | "NULL"
    )
}

fn command_basename(cmd: &str) -> &str {
    Path::new(cmd)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(cmd)
}

fn is_env_assignment(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn normalize_simple_command(words: &[ShellWord]) -> Vec<ShellWord> {
    let mut idx = 0usize;

    loop {
        // Strip leading shell control keywords and grouping tokens.
        while idx < words.len()
            && matches!(
                words[idx].text.as_str(),
                "if" | "then" | "else" | "elif" | "do" | "while" | "until" | "time" | "!" | "{"
            )
        {
            idx += 1;
        }

        // Strip leading VAR=VALUE assignments.
        while idx < words.len() && is_env_assignment(&words[idx].text) {
            idx += 1;
        }

        let Some(first) = words.get(idx) else {
            return Vec::new();
        };
        let name = command_basename(&first.text);
        let prev_idx = idx;

        match name {
            "builtin" | "exec" | "nohup" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    idx += 1;
                    if t == "--" {
                        break;
                    }
                    if name == "exec" && t == "-a" {
                        idx += 1;
                    }
                }
            }
            "command" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    if t == "-v" || t == "-V" {
                        // `command -v pkill` only inspects PATH; it does not run `pkill`.
                        return words[prev_idx..].to_vec();
                    }
                    idx += 1;
                    if t == "--" {
                        break;
                    }
                }
            }
            "env" => {
                idx += 1;
                while idx < words.len() {
                    let t = words[idx].text.as_str();
                    if t == "--" {
                        idx += 1;
                        break;
                    }
                    if t == "-u" || t == "-C" || t == "--unset" || t == "--chdir" {
                        idx += 2;
                        continue;
                    }
                    if t.starts_with('-') || is_env_assignment(t) {
                        idx += 1;
                        continue;
                    }
                    break;
                }
            }
            "sudo" => {
                idx += 1;
                while idx < words.len() {
                    let t = words[idx].text.as_str();
                    if t == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(t, "-u" | "-g" | "-C" | "-h" | "-p" | "-r" | "-t" | "-T") {
                        idx += 2;
                        continue;
                    }
                    if t.starts_with('-') || is_env_assignment(t) {
                        idx += 1;
                        continue;
                    }
                    break;
                }
            }
            "nice" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    if t == "--" {
                        idx += 1;
                        break;
                    }
                    if t == "-n" || t == "--adjustment" {
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                }
            }
            "setsid" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    idx += 1;
                    if t == "--" {
                        break;
                    }
                }
            }
            "stdbuf" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    if t == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(t, "-i" | "-o" | "-e") {
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                }
            }
            "timeout" => {
                idx += 1;
                while idx < words.len() && words[idx].text.starts_with('-') {
                    let t = words[idx].text.as_str();
                    if t == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(t, "-s" | "-k" | "--signal" | "--kill-after") {
                        idx += 2;
                    } else {
                        idx += 1;
                    }
                }
                // Consume the duration positional argument of `timeout`.
                if idx < words.len() {
                    idx += 1;
                }
            }
            _ => break,
        }

        if idx == prev_idx {
            break;
        }
    }

    words[idx..].to_vec()
}

// ============================================================================
// Lightweight POSIX shell tokenizer
// ============================================================================

#[derive(Debug, Clone)]
struct ShellWord {
    text: String,
    has_var_expansion: bool,
    cmd_substitutions: Vec<String>,
}

#[derive(Debug, Clone)]
enum ShellToken {
    Word(ShellWord),
    Pipe,
    ListSep,
}

fn split_into_pipelines(tokens: Vec<ShellToken>) -> Vec<Vec<Vec<ShellWord>>> {
    let mut pipelines = Vec::new();
    let mut current_pipeline: Vec<Vec<ShellWord>> = Vec::new();
    let mut current_stage: Vec<ShellWord> = Vec::new();

    for token in tokens {
        match token {
            ShellToken::Word(word) => current_stage.push(word),
            ShellToken::Pipe => {
                if !current_stage.is_empty() {
                    current_pipeline.push(std::mem::take(&mut current_stage));
                }
            }
            ShellToken::ListSep => {
                if !current_stage.is_empty() {
                    current_pipeline.push(std::mem::take(&mut current_stage));
                }
                if !current_pipeline.is_empty() {
                    pipelines.push(std::mem::take(&mut current_pipeline));
                }
            }
        }
    }

    if !current_stage.is_empty() {
        current_pipeline.push(current_stage);
    }
    if !current_pipeline.is_empty() {
        pipelines.push(current_pipeline);
    }

    pipelines
}

struct PendingHeredoc {
    delimiter: String,
    strip_tabs: bool,
}

fn tokenize_shell(input: &str) -> Vec<ShellToken> {
    let bytes = input.as_bytes();
    let mut tokens = Vec::new();
    let mut pending_heredocs: Vec<PendingHeredoc> = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        // Skip horizontal whitespace.
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }

        // Handle newline (and consume any pending heredoc bodies immediately after it).
        if bytes[i] == b'\n' {
            tokens.push(ShellToken::ListSep);
            i += 1;
            if !pending_heredocs.is_empty() {
                i = consume_heredoc_bodies(input, i, &mut pending_heredocs);
            }
            continue;
        }

        // Shell comment at word boundary.
        if bytes[i] == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Operators.
        match bytes[i] {
            b';' => {
                tokens.push(ShellToken::ListSep);
                i += if i + 1 < bytes.len() && bytes[i + 1] == b';' {
                    2
                } else {
                    1
                };
                continue;
            }
            b'(' | b')' => {
                tokens.push(ShellToken::ListSep);
                i += 1;
                continue;
            }
            b'|' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                    tokens.push(ShellToken::ListSep);
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                    tokens.push(ShellToken::Pipe);
                    i += 2;
                } else {
                    tokens.push(ShellToken::Pipe);
                    i += 1;
                }
                continue;
            }
            b'&' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                    tokens.push(ShellToken::ListSep);
                    i += 2;
                    continue;
                }
                if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                    // `&>` or `&>>` redirection.
                    i += if i + 2 < bytes.len() && bytes[i + 2] == b'>' {
                        3
                    } else {
                        2
                    };
                    i = skip_redirect_target(input, i);
                    continue;
                }
                tokens.push(ShellToken::ListSep);
                i += 1;
                continue;
            }
            b'<' | b'>' => {
                i = consume_redirection(input, i, &mut pending_heredocs);
                continue;
            }
            _ => {}
        }

        // Check for fd-prefixed redirection like `2>&1`, `2>/dev/null`, `1>>out`.
        if bytes[i].is_ascii_digit() {
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j < bytes.len() && matches!(bytes[j], b'<' | b'>') {
                i = consume_redirection(input, j, &mut pending_heredocs);
                continue;
            }
        }

        // Parse a regular word.
        let (word, next_i) = read_shell_word(input, i);
        i = next_i;
        if word.text == "}" {
            tokens.push(ShellToken::ListSep);
        } else {
            tokens.push(ShellToken::Word(word));
        }
    }

    tokens
}

fn consume_redirection(
    input: &str,
    mut i: usize,
    pending_heredocs: &mut Vec<PendingHeredoc>,
) -> usize {
    let bytes = input.as_bytes();
    if bytes[i] == b'<' {
        if i + 2 < bytes.len() && bytes[i + 1] == b'<' && bytes[i + 2] == b'<' {
            // Here-string `<<< word`.
            i += 3;
            return skip_redirect_target(input, i);
        }
        if i + 1 < bytes.len() && bytes[i + 1] == b'<' {
            // Heredoc `<<` or `<<-`.
            i += 2;
            let strip_tabs = if i < bytes.len() && bytes[i] == b'-' {
                i += 1;
                true
            } else {
                false
            };
            while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                i += 1;
            }
            let (delim_word, next_i) = read_shell_word(input, i);
            if !delim_word.text.is_empty() {
                pending_heredocs.push(PendingHeredoc {
                    delimiter: delim_word.text,
                    strip_tabs,
                });
            }
            return next_i;
        }
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'&' | b'>') {
            i += 1;
        }
        return skip_redirect_target(input, i);
    }

    // `>` redirection.
    i += 1;
    if i < bytes.len() && matches!(bytes[i], b'>' | b'&' | b'|') {
        i += 1;
    }
    skip_redirect_target(input, i)
}

fn skip_redirect_target(input: &str, mut i: usize) -> usize {
    let bytes = input.as_bytes();
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if i >= bytes.len() || is_token_boundary(bytes[i]) {
        return i;
    }
    let (_, next_i) = read_shell_word(input, i);
    next_i
}

fn consume_heredoc_bodies(
    input: &str,
    mut i: usize,
    pending_heredocs: &mut Vec<PendingHeredoc>,
) -> usize {
    let heredocs = std::mem::take(pending_heredocs);
    let bytes = input.as_bytes();

    for heredoc in heredocs {
        while i < bytes.len() {
            let line_start = i;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            let line = input[line_start..i].trim_end_matches('\r');
            if i < bytes.len() && bytes[i] == b'\n' {
                i += 1;
            }
            let candidate = if heredoc.strip_tabs {
                line.trim_start_matches('\t')
            } else {
                line
            };
            if candidate == heredoc.delimiter {
                break;
            }
        }
    }

    i
}

fn is_token_boundary(byte: u8) -> bool {
    matches!(
        byte,
        b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'(' | b')' | b'<' | b'>'
    )
}

fn read_shell_word(input: &str, mut i: usize) -> (ShellWord, usize) {
    let bytes = input.as_bytes();
    let mut text = String::new();
    let mut has_var_expansion = false;
    let mut cmd_substitutions = Vec::new();

    while i < bytes.len() {
        let byte = bytes[i];
        if is_token_boundary(byte) {
            break;
        }

        match byte {
            b'\'' => {
                // Single-quoted segment: completely literal.
                i += 1;
                let start = i;
                while i < bytes.len() && bytes[i] != b'\'' {
                    i += 1;
                }
                text.push_str(&input[start..i]);
                if i < bytes.len() && bytes[i] == b'\'' {
                    i += 1;
                }
            }
            b'"' => {
                // Double-quoted segment.
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        let next = bytes[i + 1];
                        match next {
                            b'"' | b'\\' | b'$' | b'`' => {
                                text.push(next as char);
                                i += 2;
                            }
                            b'\n' => {
                                i += 2;
                            }
                            _ => {
                                text.push('\\');
                                i += 1;
                            }
                        }
                    } else if bytes[i] == b'$' {
                        i = consume_dollar(
                            input,
                            i,
                            &mut text,
                            &mut has_var_expansion,
                            &mut cmd_substitutions,
                        );
                    } else if bytes[i] == b'`' {
                        let (inner, next_i) = read_backtick(input, i);
                        cmd_substitutions.push(inner);
                        i = next_i;
                    } else {
                        let ch = input[i..].chars().next().unwrap();
                        text.push(ch);
                        i += ch.len_utf8();
                    }
                }
                if i < bytes.len() && bytes[i] == b'"' {
                    i += 1;
                }
            }
            b'\\' => {
                if i + 1 < bytes.len() {
                    if bytes[i + 1] == b'\n' {
                        i += 2;
                    } else {
                        let ch = input[i + 1..].chars().next().unwrap();
                        text.push(ch);
                        i += 1 + ch.len_utf8();
                    }
                } else {
                    text.push('\\');
                    i += 1;
                }
            }
            b'$' => {
                i = consume_dollar(
                    input,
                    i,
                    &mut text,
                    &mut has_var_expansion,
                    &mut cmd_substitutions,
                );
            }
            b'`' => {
                let (inner, next_i) = read_backtick(input, i);
                cmd_substitutions.push(inner);
                i = next_i;
            }
            _ => {
                let ch = input[i..].chars().next().unwrap();
                text.push(ch);
                i += ch.len_utf8();
            }
        }
    }

    (
        ShellWord {
            text,
            has_var_expansion,
            cmd_substitutions,
        },
        i,
    )
}

fn consume_dollar(
    input: &str,
    i: usize,
    text: &mut String,
    has_var_expansion: &mut bool,
    cmd_substitutions: &mut Vec<String>,
) -> usize {
    let bytes = input.as_bytes();
    if i + 1 >= bytes.len() {
        text.push('$');
        return i + 1;
    }

    // Arithmetic expansion `$(( ... ))`
    if i + 2 < bytes.len() && bytes[i + 1] == b'(' && bytes[i + 2] == b'(' {
        *has_var_expansion = true;
        let mut j = i + 3;
        let mut depth = 2usize;
        while j < bytes.len() && depth > 0 {
            if bytes[j] == b'(' {
                depth += 1;
            } else if bytes[j] == b')' {
                depth -= 1;
            }
            j += 1;
        }
        text.push_str(&input[i..j]);
        return j;
    }

    // Command substitution `$( ... )`
    if bytes[i + 1] == b'(' {
        let (inner, next_i) = read_dollar_paren(input, i);
        cmd_substitutions.push(inner);
        return next_i;
    }

    // Braced parameter expansion `${ ... }`
    if bytes[i + 1] == b'{' {
        let mut j = i + 2;
        let mut depth = 1usize;
        while j < bytes.len() && depth > 0 {
            if bytes[j] == b'\\' && j + 1 < bytes.len() {
                j += 2;
                continue;
            }
            if bytes[j] == b'{' {
                depth += 1;
            } else if bytes[j] == b'}' {
                depth -= 1;
            }
            j += 1;
        }
        let slice = &input[i..j];
        if slice != "${$}" {
            *has_var_expansion = true;
        }
        text.push_str(slice);
        return j;
    }

    // `$$` (shell PID): keep literal so `-P $$` is recognized cleanly.
    if bytes[i + 1] == b'$' {
        text.push_str("$$");
        return i + 2;
    }

    // Named variable `$FOO`
    if bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_' {
        *has_var_expansion = true;
        let mut j = i + 2;
        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
            j += 1;
        }
        text.push_str(&input[i..j]);
        return j;
    }

    // Literal `$` (e.g., regex end-of-line anchor `"vinext$"`).
    text.push('$');
    i + 1
}

fn read_dollar_paren(input: &str, start: usize) -> (String, usize) {
    let bytes = input.as_bytes();
    let mut i = start + 2;
    let body_start = i;
    let mut depth = 1usize;
    let mut in_single = false;
    let mut in_double = false;

    while i < bytes.len() && depth > 0 {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if in_double {
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    let body = input[body_start..i].to_string();
                    return (body, i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }

    (input[body_start..i].to_string(), i)
}

fn read_backtick(input: &str, start: usize) -> (String, usize) {
    let bytes = input.as_bytes();
    let mut i = start + 1;
    let mut inner = String::new();
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if matches!(next, b'`' | b'\\' | b'$') {
                inner.push(next as char);
                i += 2;
                continue;
            }
        }
        if bytes[i] == b'`' {
            return (inner, i + 1);
        }
        let ch = input[i..].chars().next().unwrap();
        inner.push(ch);
        i += ch.len_utf8();
    }
    (inner, i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_host(cmdline: &str) -> HostProcessIdentity {
        HostProcessIdentity {
            pid: 4242,
            ppid: Some(1000),
            pgid: Some(4242),
            sid: Some(1000),
            comm: "openbitfun".to_string(),
            cmdline: cmdline.to_string(),
        }
    }

    #[test]
    fn blocks_pkill_f_matching_argv_prompt_text() {
        let host = fixture_host(
            "/usr/local/bin/openbitfun exec --auto -- Rewrite Next.js app using vinext dev and vinext start",
        );

        for cmd in [
            r#"pkill -f "vinext dev""#,
            r#"pkill -f 'vinext start'"#,
            r#"pkill -9f "vinext start""#,
            r#"pkill -9 -f "vinext dev" || true"#,
            r#"pkill -SIGTERM -f "vinext""#,
            r#"pkill --signal TERM --full "vinext dev""#,
            r#"pkill -if "VINEXT DEV""#,
            r#"cd /workspace && /usr/bin/pkill -f "vinext dev"; sleep 1"#,
            r#"timeout 5 pkill -f "vinext dev""#,
            r#"bash -c 'pkill -f "vinext dev"'"#,
            r#"FOO=1 pkill -f "vinext dev""#,
            r#"pkill -f "[v]inext dev""#,
            r#"pkill -f "openbitfun""#,
            r#"pkill openbitfun"#,
            r#"pkill -9 openbitfun"#,
            r#"killall openbitfun"#,
            r#"kill -TERM 4242"#,
            r#"kill -9 -4242"#,
            r#"kill -9 -1"#,
            r#"kill -- -1"#,
            r#"kill $(pgrep -f "vinext dev")"#,
            r#"pgrep -f "vinext dev" | xargs -r kill -9"#,
            r#"pkill -vf "does-not-exist""#,
        ] {
            let violation = check_self_kill_command(cmd, &host)
                .unwrap_or_else(|| panic!("expected self-kill guard to block: {cmd}"));
            let message = violation.format_rejection_message(&host);
            assert!(
                message.contains("4242") && message.contains("ExecControl"),
                "unexpected message for `{cmd}`: {message}"
            );
        }
    }

    #[test]
    fn allows_ordinary_pkill_and_non_matching_or_safe_commands() {
        let prompt_in_argv = fixture_host(
            "/usr/local/bin/openbitfun exec --auto -- Rewrite Next.js app using vinext dev",
        );
        let prompt_from_file =
            fixture_host("/usr/local/bin/openbitfun exec --auto --prompt-file /tmp/instruction.md");

        // When prompt is loaded via --prompt-file, `vinext dev` is NOT in cmdline.
        assert!(check_self_kill_command(r#"pkill -f "vinext dev""#, &prompt_from_file).is_none());

        // Ordinary non-matching or safely scoped commands even when prompt IS in argv.
        for cmd in [
            r#"pkill -f "unrelated-daemon-xyz""#,
            r#"pkill -f "^node.*vinext dev""#,
            r#"pkill -f "^(/usr/bin/|.*/)?node.*vinext""#,
            r#"pkill -x -f "vinext dev""#,
            r#"pkill -0 -f "vinext dev""#,
            r#"pkill --signal 0 -f "vinext dev""#,
            r#"pkill -A -f "vinext dev""#,
            r#"pkill --ignore-ancestors -f "vinext dev""#,
            r#"pkill -F /tmp/vinext.pid"#,
            r#"pkill -P $$ -f "vinext dev""#,
            r#"pkill -P 9999 -f "vinext dev""#,
            r#"pkill -g 0 -f "vinext dev""#,
            r#"pkill -s 0 -f "vinext dev""#,
            r#"pkill node"#,
            r#"pkill -9 vite"#,
            r#"pkill -f "$DYNAMIC_TARGET""#,
            r#"kill -0 4242"#,
            r#"kill -1 99999"#,
            r#"kill -9 99999"#,
            r#"kill -TERM 0"#,
            r#"kill -l"#,
            r#"pgrep -f "vinext dev""#,
            r#"pgrep -f "vinext dev" | wc -l"#,
            r#"pgrep -f "vinext dev" | grep -vw 4242 | xargs -r kill"#,
            r#"echo 'pkill -f "vinext dev"'"#,
            r#"git commit -m "fix pkill -f vinext dev""#,
            "# pkill -f \"vinext dev\"\necho ok",
            "cat <<'EOF'\npkill -f \"vinext dev\"\nEOF",
            r#"command -v pkill"#,
        ] {
            let violation = check_self_kill_command(cmd, &prompt_in_argv);
            assert!(
                violation.is_none(),
                "expected command to be allowed, got {violation:?} for: {cmd}"
            );
        }
    }

    #[test]
    fn multiline_cmdline_matches_posix_ere_semantics() {
        let host = fixture_host("openbitfun exec -- Line 1\nRun vinext dev\nLine 3");
        // Dot matches newline, unanchored substring matches across multiline cmdline.
        assert!(check_self_kill_command(r#"pkill -f "vinext dev""#, &host).is_some());
        assert!(check_self_kill_command(r#"pkill -f "Line 1.*Line 3""#, &host).is_some());
        // Anchored to start of cmdline does NOT match a middle line.
        assert!(check_self_kill_command(r#"pkill -f "^Run vinext dev""#, &host).is_none());
    }

    #[test]
    fn parses_linux_proc_stat_with_spaces_and_parens_in_comm() {
        let stat = "4242 (open bit (fun)) S 1000 4242 900 0 -1 4194304";
        assert_eq!(
            parse_linux_proc_stat_ids(stat),
            Some((Some(1000), Some(4242), Some(900)))
        );
    }
}
