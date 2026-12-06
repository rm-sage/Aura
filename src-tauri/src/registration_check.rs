//! Keeps Tauri command registration consistent across its three sites
//! (CLAUDE.md "Tauri command registration is three places, all required").
//!
//! A `#[tauri::command]` is only callable when it is:
//! 1. in `tauri::generate_handler![...]` in `src/lib.rs`,
//! 2. in the `commands.allow` list of a `[[permission]]` set in
//!    `permissions/player.toml` (every `.toml` under `permissions/` is read,
//!    as tauri-build loads the whole directory),
//! 3. and that set's identifier is listed in `capabilities/default.json` as a
//!    BARE identifier (never `player:...`).
//!
//! Miss any one and the command silently 401s at runtime. This test reads the
//! three files as text and fails with the exact missing items and the file to
//! fix. It also flags the reverse drift: a command allowed in player.toml that
//! is no longer in the handler (stale), a bare capability identifier that
//! matches no permission set (typo), and a `player:` prefixed identifier.
//!
//! Parsing is deliberately small and dependency-free (no `toml` crate): a TOML
//! construct the line parser does not understand fails the test loudly rather
//! than being skipped.

use std::collections::{BTreeMap, BTreeSet};

/// Command names inside `generate_handler![...]`, comments stripped, path
/// entries (`thumbs::extract_thumbnail`) reduced to their last segment.
fn parse_handler_commands(lib_rs: &str) -> Result<Vec<String>, String> {
    const MARKER: &str = "generate_handler![";
    let start = lib_rs
        .find(MARKER)
        .ok_or_else(|| "no `generate_handler![` found in src/lib.rs".to_string())?
        + MARKER.len();
    let bytes = lib_rs.as_bytes();
    let mut i = start;
    let mut depth = 1usize;
    let mut body = String::new();
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'/' && bytes.get(i + 1) == Some(&b'/') {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && bytes.get(i + 1) == Some(&b'*') {
            let rest = &lib_rs[i + 2..];
            let end = rest
                .find("*/")
                .ok_or_else(|| "unterminated block comment in generate_handler!".to_string())?;
            i += 2 + end + 2;
            continue;
        }
        if c == b'[' {
            depth += 1;
        } else if c == b']' {
            depth -= 1;
            if depth == 0 {
                break;
            }
        }
        body.push(c as char);
        i += 1;
    }
    if depth != 0 {
        return Err("unterminated generate_handler![ in src/lib.rs".to_string());
    }
    let mut out = Vec::new();
    for raw in split_top_level_commas(&body) {
        let mut item = raw.trim();
        // Drop any leading attributes such as `#[cfg(all(windows, debug_assertions))]`,
        // matching brackets so a nested `[` or `]` cannot end it early.
        while item.starts_with("#[") {
            let close = matching_close(item, 1)
                .ok_or_else(|| format!("unterminated attribute in generate_handler!: {item}"))?;
            item = item[close + 1..].trim();
        }
        if item.is_empty() {
            continue;
        }
        let name = item.rsplit("::").next().unwrap_or(item).trim();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(format!("unparseable generate_handler! entry: `{item}`"));
        }
        out.push(name.to_string());
    }
    Ok(out)
}

/// Split on commas that sit outside every `()`, `[]` and `{}` pair, so a
/// `#[cfg(all(a, b))]` attribute stays in one piece.
fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0;
    for (idx, c) in s.char_indices() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            ',' if depth == 0 => {
                out.push(&s[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    out.push(&s[start..]);
    out
}

/// Byte index of the bracket that closes the one opened at `open_idx`.
fn matching_close(s: &str, open_idx: usize) -> Option<usize> {
    let mut depth = 0i32;
    for (idx, c) in s.char_indices().skip_while(|(i, _)| *i < open_idx) {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(idx);
                }
            }
            _ => {}
        }
    }
    None
}

/// Strip a TOML `#` comment that is not inside a quoted string.
fn strip_toml_comment(line: &str) -> &str {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (idx, c) in line.char_indices() {
        match quote {
            Some(q) => {
                if q == '"' && c == '\\' && !escaped {
                    escaped = true;
                    continue;
                }
                if c == q && !escaped {
                    quote = None;
                }
                escaped = false;
            }
            None => match c {
                '"' | '\'' => quote = Some(c),
                '#' => return &line[..idx],
                _ => {}
            },
        }
    }
    line
}

/// Every quoted string (double or single quoted) in `s`, in order.
fn quoted_strings(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '"' || c == '\'' {
            let mut v = String::new();
            for d in chars.by_ref() {
                if d == c {
                    break;
                }
                v.push(d);
            }
            out.push(v);
        }
    }
    out
}

#[derive(Debug, Default)]
struct PermissionSet {
    identifier: Option<String>,
    allow: Vec<String>,
}

/// `[[permission]]` sets of an app permission TOML file. Only the shapes Aura
/// uses are understood (`identifier = "..."`, `description = "..."`,
/// `commands.allow = [...]` on one or many lines, `commands.deny`, and a
/// `[permission.commands]` subtable with `allow` / `deny`); anything else is an
/// error so a new shape cannot be silently skipped.
fn parse_permission_sets(file: &str, toml: &str) -> Result<Vec<PermissionSet>, String> {
    let mut sets: Vec<PermissionSet> = Vec::new();
    let mut in_commands_table = false;
    let mut lines = toml.lines().enumerate();
    while let Some((n, raw)) = lines.next() {
        let line = strip_toml_comment(raw).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            match line {
                "[[permission]]" => {
                    sets.push(PermissionSet::default());
                    in_commands_table = false;
                }
                "[permission.commands]" if !sets.is_empty() => in_commands_table = true,
                _ => {
                    return Err(format!(
                        "{file} line {}: unsupported table `{line}` (extend registration_check.rs)",
                        n + 1
                    ))
                }
            }
            continue;
        }
        let (key, value) = line.split_once('=').ok_or_else(|| {
            format!("{file} line {}: expected `key = value`, got `{line}`", n + 1)
        })?;
        let key = key.trim();
        let mut value = value.trim().to_string();
        // Multi-line arrays: keep reading until the bracket closes.
        if value.starts_with('[') {
            while !strip_toml_comment(&value).trim_end().ends_with(']') {
                let (_, more) = lines.next().ok_or_else(|| {
                    format!("{file} line {}: unterminated array for `{key}`", n + 1)
                })?;
                value.push(' ');
                value.push_str(strip_toml_comment(more).trim());
            }
        }
        let set = sets.last_mut().ok_or_else(|| {
            format!("{file} line {}: `{key}` outside any [[permission]]", n + 1)
        })?;
        let key = if in_commands_table { format!("commands.{key}") } else { key.to_string() };
        match key.as_str() {
            "identifier" => {
                let id = quoted_strings(&value).into_iter().next().ok_or_else(|| {
                    format!("{file} line {}: identifier is not a string", n + 1)
                })?;
                if set.identifier.replace(id).is_some() {
                    return Err(format!("{file} line {}: second identifier in one set", n + 1));
                }
            }
            "commands.allow" => set.allow.extend(quoted_strings(&value)),
            "description" | "commands.deny" => {}
            other => {
                return Err(format!(
                    "{file} line {}: unsupported key `{other}` (extend registration_check.rs)",
                    n + 1
                ))
            }
        }
    }
    Ok(sets)
}

/// Permission identifiers in a capability JSON (string entries and
/// `{ "identifier": ... }` object entries).
fn parse_capability_permissions(json: &str) -> Result<Vec<String>, String> {
    let v: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("capabilities/default.json: {e}"))?;
    let arr = v
        .get("permissions")
        .and_then(|p| p.as_array())
        .ok_or_else(|| "capabilities/default.json: no `permissions` array".to_string())?;
    arr.iter()
        .map(|p| match p {
            serde_json::Value::String(s) => Ok(s.clone()),
            serde_json::Value::Object(o) => o
                .get("identifier")
                .and_then(|i| i.as_str())
                .map(str::to_string)
                .ok_or_else(|| format!("capabilities/default.json: entry without identifier: {p}")),
            other => Err(format!("capabilities/default.json: unexpected entry {other}")),
        })
        .collect()
}

/// Every inconsistency between the three registration sites, one line each.
/// `permission_files` is every app permission file as `(label, contents)`:
/// tauri-build loads all of `src-tauri/permissions/`, not only player.toml.
fn check(
    lib_rs: &str,
    permission_files: &[(String, String)],
    capability_json: &str,
) -> Result<Vec<String>, String> {
    const LIB: &str = "src-tauri/src/lib.rs (generate_handler!)";
    const PERMS: &str = "src-tauri/permissions/";
    const CAP: &str = "src-tauri/capabilities/default.json";

    let handler = parse_handler_commands(lib_rs)?;
    let mut sets: Vec<(&str, PermissionSet)> = Vec::new();
    for (file, toml) in permission_files {
        for set in parse_permission_sets(file, toml)? {
            sets.push((file.as_str(), set));
        }
    }
    let caps = parse_capability_permissions(capability_json)?;

    let mut problems = Vec::new();

    let mut seen = BTreeSet::new();
    for cmd in &handler {
        if !seen.insert(cmd.as_str()) {
            problems.push(format!("command `{cmd}` is listed twice in {LIB}"));
        }
    }

    // identifier -> the file defining it; command -> the sets that allow it,
    // each written as "`identifier` (file)".
    let mut set_ids: BTreeMap<&str, &str> = BTreeMap::new();
    let mut sets_for_cmd: BTreeMap<&str, Vec<(&str, &str)>> = BTreeMap::new();
    let mut set_no = BTreeMap::<&str, usize>::new();
    for &(file, ref set) in &sets {
        let no = set_no.entry(file).or_default();
        *no += 1;
        let Some(id) = set.identifier.as_deref() else {
            problems.push(format!("[[permission]] #{no} has no identifier in {file}"));
            continue;
        };
        if let Some(first) = set_ids.insert(id, file) {
            if first == file {
                problems.push(format!("permission set `{id}` is defined twice in {file}"));
            } else {
                problems.push(format!("permission set `{id}` is defined in both {first} and {file}"));
            }
        }
        for cmd in &set.allow {
            sets_for_cmd.entry(cmd.as_str()).or_default().push((id, file));
        }
    }
    let describe = |ids: &[(&str, &str)]| {
        ids.iter().map(|(i, f)| format!("`{i}` ({f})")).collect::<Vec<_>>().join(", ")
    };

    let cap_bare: BTreeSet<&str> = caps.iter().map(String::as_str).filter(|c| !c.contains(':')).collect();
    for cap in &caps {
        if let Some((prefix, rest)) = cap.split_once(':') {
            if prefix == "player" {
                problems.push(format!(
                    "`{cap}` in {CAP} uses a `player:` prefix, which resolves to nothing: write the BARE identifier `{rest}`"
                ));
            }
        } else if !set_ids.contains_key(cap.as_str()) {
            problems.push(format!(
                "`{cap}` in {CAP} matches no [[permission]] identifier in any file under {PERMS} (typo, or a removed set)"
            ));
        }
    }

    let handler_set: BTreeSet<&str> = handler.iter().map(String::as_str).collect();
    for cmd in &handler_set {
        match sets_for_cmd.get(cmd) {
            None => problems.push(format!(
                "command `{cmd}` is in {LIB} but in no `commands.allow` list of any file under {PERMS}"
            )),
            Some(ids) => {
                if !ids.iter().any(|(id, _)| cap_bare.contains(id)) {
                    problems.push(format!(
                        "command `{cmd}` is allowed only by {}, none of which is listed in {CAP}",
                        describe(ids)
                    ));
                }
            }
        }
    }
    for (cmd, ids) in &sets_for_cmd {
        if !handler_set.contains(cmd) {
            problems.push(format!(
                "command `{cmd}` is allowed by {} but is not in {LIB} (stale entry)",
                describe(ids)
            ));
        }
    }
    Ok(problems)
}

/// Every app permission file under `dir` (recursively, sorted), labelled
/// relative to the crate root. tauri-build loads the whole directory, so a set
/// defined outside player.toml counts. A `.json` permission file is valid for
/// tauri-build but not parsed here, so it fails loudly rather than being
/// skipped.
fn read_permission_files(
    root: &std::path::Path,
    dir: &std::path::Path,
) -> Result<Vec<(String, String)>, String> {
    let mut entries: Vec<std::path::PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| format!("cannot read {}: {e}", dir.display()))?
        .map(|e| e.map(|e| e.path()).map_err(|e| format!("cannot read {}: {e}", dir.display())))
        .collect::<Result<_, _>>()?;
    entries.sort();
    let mut out = Vec::new();
    for path in entries {
        let label = format!(
            "src-tauri/{}",
            path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/")
        );
        if path.is_dir() {
            out.extend(read_permission_files(root, &path)?);
            continue;
        }
        match path.extension().and_then(|e| e.to_str()) {
            Some("toml") => {
                let text = std::fs::read_to_string(&path)
                    .map_err(|e| format!("cannot read {label}: {e}"))?;
                out.push((label, text));
            }
            Some("json") => {
                return Err(format!(
                    "{label}: JSON permission files are not parsed by registration_check.rs (extend it, or use TOML)"
                ))
            }
            _ => {}
        }
    }
    Ok(out)
}

#[test]
fn tauri_command_registration_is_consistent() {
    let root = env!("CARGO_MANIFEST_DIR");
    let read = |rel: &str| {
        let path = std::path::Path::new(root).join(rel);
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
    };
    let lib_rs = read("src/lib.rs");
    let root_path = std::path::Path::new(root);
    let perms = read_permission_files(root_path, &root_path.join("permissions"))
        .unwrap_or_else(|e| panic!("read permission files: {e}"));
    assert!(
        perms.iter().any(|(label, _)| label.ends_with("permissions/player.toml")),
        "permissions/player.toml not found among {:?}",
        perms.iter().map(|(l, _)| l).collect::<Vec<_>>()
    );
    let cap = read("capabilities/default.json");
    let handler = parse_handler_commands(&lib_rs).expect("parse generate_handler!");
    assert!(handler.len() > 50, "parsed only {} handler commands: parser broke?", handler.len());
    let problems = check(&lib_rs, &perms, &cap).expect("parse registration files");
    assert!(
        problems.is_empty(),
        "Tauri command registration is inconsistent ({} problem(s); a missed site is a silent 401 at runtime, see CLAUDE.md \"Tauri command registration\"):\n  - {}",
        problems.len(),
        problems.join("\n  - ")
    );
}

#[test]
fn parser_handles_paths_comments_and_multiline_arrays() {
    let lib = r#"
        fn x() { let s = "https://not/a/comment"; }
        .invoke_handler(tauri::generate_handler![
            // ── Player ──
            load_video, /* inline ] block */
            thumbs::extract_thumbnail,
            #[cfg(windows)] win_only,
            #[cfg(all(target_os = "windows", debug_assertions))] win_probe::dump,
            gone_cmd,
        ])
    "#;
    assert_eq!(
        parse_handler_commands(lib).unwrap(),
        vec!["load_video", "extract_thumbnail", "win_only", "dump", "gone_cmd"]
    );
    let toml = r#"
# header # comment
[[permission]]
identifier = "allow-a" # trailing
description = "has a # hash and 'quotes'"
commands.allow = [
  "load_video", # why
  # "commented_out",
  "extract_thumbnail",
]

[[permission]]
identifier = "allow-b"
commands.allow = ["win_only", "stale_cmd"]

[[permission]]
identifier = "allow-unlisted"
commands.allow = ["gone_cmd"]
"#;
    let sets = parse_permission_sets("p.toml", toml).unwrap();
    assert_eq!(sets.len(), 3);
    assert_eq!(sets[0].allow, vec!["load_video", "extract_thumbnail"]);
    // A second permission file: its set is real (no typo / no missing-allow
    // report for `dump`), and a set id repeated across files is flagged.
    let second = r#"
[[permission]]
identifier = "allow-dev"
commands.allow = ["dump"]

[[permission]]
identifier = "allow-a"
"#;
    let files = vec![
        ("p.toml".to_string(), toml.to_string()),
        ("dev.toml".to_string(), second.to_string()),
    ];
    let cap = r#"{ "permissions": ["core:default", "allow-a", "allow-dev", "player:allow-b", "allow-typo"] }"#;
    let problems = check(lib, &files, cap).unwrap();
    let has = |needle: &str| problems.iter().any(|p| p.contains(needle));
    assert!(has("`player:allow-b`"), "{problems:?}");
    assert!(has("`allow-typo`"), "{problems:?}");
    assert!(has("`win_only` is allowed only by `allow-b` (p.toml)"), "{problems:?}");
    assert!(has("`gone_cmd` is allowed only by `allow-unlisted` (p.toml)"), "{problems:?}");
    assert!(has("`stale_cmd`") && has("stale entry"), "{problems:?}");
    assert!(has("`allow-a` is defined in both p.toml and dev.toml"), "{problems:?}");
    assert!(!has("`load_video`") && !has("`extract_thumbnail`"), "{problems:?}");
    assert!(!has("`dump`") && !has("`allow-dev`"), "{problems:?}");
    assert_eq!(problems.len(), 6, "{problems:?}");
}
