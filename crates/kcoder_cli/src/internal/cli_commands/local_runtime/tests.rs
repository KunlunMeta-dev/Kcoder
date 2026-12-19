use super::*;
use std::{collections::BTreeMap, fs};

struct Fixture {
    _temp: tempfile::TempDir,
    parent: PathBuf,
    inputs: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("runtimes");
        let inputs = temp.path().join("downloads");
        fs::create_dir(&parent).unwrap();
        fs::create_dir(&inputs).unwrap();
        Self {
            _temp: temp,
            parent,
            inputs,
        }
    }

    fn target(&self) -> PathBuf {
        self.parent.join("b12774-test")
    }

    fn archive(&self, name: &str, bytes: &[u8]) -> ArchiveInput {
        let path = self.inputs.join(name);
        fs::write(&path, bytes).unwrap();
        let format = if name.ends_with(".zip") {
            ArchiveFormat::Zip
        } else {
            ArchiveFormat::TarGz
        };
        ArchiveInput {
            path,
            sha256: sha256_hex(bytes),
            format,
        }
    }

    fn request(&self, archives: Vec<ArchiveInput>, binary: Option<&str>) -> InstallRequest {
        InstallRequest {
            target: self.target(),
            archives,
            binary: binary.map(str::to_owned),
        }
    }

    /// Everything left in the runtimes parent; staging must never remain.
    fn parent_names(&self) -> Vec<String> {
        let mut names = fs::read_dir(&self.parent)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    fn install(&self, archives: Vec<ArchiveInput>, binary: Option<&str>) -> InstallResult {
        install(&self.request(archives, binary), &InstallLimits::default())
    }

    fn assert_failed(&self, result: InstallResult, code: ErrorCode) {
        let error = result.expect_err("installation must fail");
        assert_eq!(error.code, code, "{}", error.message);
        assert!(self.parent_names().is_empty(), "{:?}", self.parent_names());
    }

    fn fails(&self, archives: Vec<ArchiveInput>, binary: Option<&str>, code: ErrorCode) {
        self.assert_failed(self.install(archives, binary), code);
    }

    /// One ZIP archive holding one ordinary file.
    fn single_zip(&self, archive: &str, entry: &str, data: &[u8]) -> ArchiveInput {
        self.archive(archive, &zip_archive(&[Item::File(entry, data, 0o644)]))
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

type InstallResult = Result<InstallOutcome, InstallError>;

enum Item<'a> {
    File(&'a str, &'a [u8], u32),
    Dir(&'a str),
    Link(&'a str, &'a str),
    HardLink(&'a str, &'a str),
    Fifo(&'a str),
    Device(&'a str),
}

const EMPTY: &[u8] = b"";

/// Raw tar headers so hostile names reach the reader unmodified.
fn tar_gz(items: &[Item<'_>]) -> Vec<u8> {
    let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut builder = tar::Builder::new(encoder);
    for item in items {
        let (name, kind, data, mode, link) = match *item {
            Item::File(name, data, mode) => (name, tar::EntryType::Regular, data, mode, None),
            Item::Dir(name) => (name, tar::EntryType::Directory, EMPTY, 0o755, None),
            Item::Link(name, to) => (name, tar::EntryType::Symlink, EMPTY, 0o777, Some(to)),
            Item::HardLink(name, to) => (name, tar::EntryType::Link, EMPTY, 0o644, Some(to)),
            Item::Fifo(name) => (name, tar::EntryType::Fifo, EMPTY, 0o644, None),
            Item::Device(name) => (name, tar::EntryType::Char, EMPTY, 0o644, None),
        };
        let mut header = tar::Header::new_gnu();
        header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
        header.set_entry_type(kind);
        header.set_mode(mode);
        header.set_size(data.len() as u64);
        if let Some(link) = link {
            header.set_link_name_literal(link).unwrap();
        }
        header.set_cksum();
        builder.append(&header, data).unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn zip_archive(items: &[Item<'_>]) -> Vec<u8> {
    use zip::write::SimpleFileOptions;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for item in items {
        match *item {
            Item::File(name, data, mode) => {
                let options = SimpleFileOptions::default().unix_permissions(mode);
                writer.start_file(name, options).unwrap();
                writer.write_all(data).unwrap();
            }
            Item::Dir(name) => writer
                .add_directory(name, SimpleFileOptions::default())
                .unwrap(),
            Item::Link(name, target) => writer
                .add_symlink(name, target, SimpleFileOptions::default())
                .unwrap(),
            _ => unreachable!("ZIP fixtures only contain files, directories and links"),
        }
    }
    writer.finish().unwrap().into_inner()
}

fn small_limits() -> InstallLimits {
    InstallLimits {
        max_entries_per_archive: 8,
        max_file_bytes: 64,
        max_total_bytes: 128,
        ..Default::default()
    }
}

fn manifest(target: &Path) -> (Vec<u8>, serde_json::Value) {
    let bytes = fs::read(target.join(MANIFEST_NAME)).unwrap();
    let value = serde_json::from_slice(&bytes).unwrap();
    (bytes, value)
}

fn manifest_paths(value: &serde_json::Value) -> Vec<String> {
    value["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn windows_style_flat_zips_install_into_one_target() {
    let fixture = Fixture::new();
    let main = fixture.archive(
        "llama-bin-win-cuda.zip",
        &zip_archive(&[
            Item::File("llama-server.exe", b"MZ server", 0o644),
            Item::File("ggml-cuda.dll", b"MZ cuda", 0o644),
        ]),
    );
    let cudart = fixture.archive(
        "cudart-llama-bin-win-cuda.zip",
        &zip_archive(&[Item::File("cudart64_12.dll", b"MZ cudart", 0o644)]),
    );
    let outcome = fixture
        .install(vec![main, cudart], Some("llama-server.exe"))
        .unwrap();
    assert_eq!(fixture.parent_names(), vec!["b12774-test".to_owned()]);
    assert_eq!(outcome.target, fixture.target());
    assert_eq!(outcome.files, 3);
    assert_eq!(outcome.bytes, 25);
    let (bytes, value) = manifest(&fixture.target());
    assert_eq!(outcome.manifest_sha256, sha256_hex(&bytes));
    assert_eq!(value["version"], 1);
    assert_eq!(
        manifest_paths(&value),
        vec!["cudart64_12.dll", "ggml-cuda.dll", "llama-server.exe"]
    );
    let server = &value["files"][2];
    assert_eq!(server["kind"], "file");
    assert_eq!(server["size"], 9);
    let expected = sha256_hex(b"MZ server");
    assert_eq!(server["sha256"], expected.as_str());
    assert_eq!(server["executable"], false);
    assert!(server.get("target").is_none());
    let written = fs::read(fixture.target().join("llama-server.exe")).unwrap();
    assert_eq!(written, b"MZ server");
}

#[cfg(unix)]
#[test]
fn macos_style_tar_keeps_relative_version_links_and_executable_bits() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let archive = fixture.archive(
        "llama-bin-macos-arm64.tar.gz",
        &tar_gz(&[
            Item::Dir("llama-b12774/"),
            Item::File("llama-b12774/llama-server", b"server", 0o755),
            Item::File("llama-b12774/libggml.1.1.1.dylib", b"dylib", 0o644),
            Item::Link("llama-b12774/libggml.1.dylib", "libggml.1.1.1.dylib"),
            Item::Link("llama-b12774/libggml.dylib", "./libggml.1.dylib"),
            Item::File("llama-b12774/LICENSE", b"MIT", 0o644),
        ]),
    );
    let outcome = fixture
        .install(vec![archive], Some("llama-b12774/llama-server"))
        .unwrap();
    let target = fixture.target();
    assert_eq!(fixture.parent_names(), vec!["b12774-test".to_owned()]);
    assert_eq!((outcome.files, outcome.bytes), (3, 14));
    let link = fs::read_link(target.join("llama-b12774/libggml.1.dylib")).unwrap();
    assert_eq!(link, Path::new("libggml.1.1.1.dylib"));
    let resolved = fs::read(target.join("llama-b12774/libggml.dylib")).unwrap();
    assert_eq!(resolved, b"dylib");
    let server = fs::metadata(target.join("llama-b12774/llama-server")).unwrap();
    assert_ne!(server.permissions().mode() & 0o111, 0);
    let license = fs::metadata(target.join("llama-b12774/LICENSE")).unwrap();
    assert_eq!(license.permissions().mode() & 0o7111, 0);

    let (bytes, value) = manifest(&target);
    assert_eq!(outcome.manifest_sha256, sha256_hex(&bytes));
    let paths = manifest_paths(&value);
    let mut sorted = paths.clone();
    sorted.sort();
    assert_eq!(paths, sorted);
    assert!(!paths.iter().any(|path| path.contains(MANIFEST_NAME)));
    let entry = |path: &str| {
        value["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["path"] == path)
            .unwrap()
            .clone()
    };
    assert_eq!(entry("llama-b12774")["kind"], "dir");
    let version_link = entry("llama-b12774/libggml.1.dylib");
    assert_eq!(version_link["kind"], "symlink");
    assert_eq!(version_link["target"], "libggml.1.1.1.dylib");
    assert!(version_link.get("sha256").is_none());
    assert_eq!(entry("llama-b12774/llama-server")["executable"], true);
    assert_eq!(entry("llama-b12774/LICENSE")["executable"], false);
}

#[cfg(unix)]
#[test]
fn zip_executable_bits_are_preserved_without_special_bits() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let archive = fixture.archive(
        "runtime.zip",
        &zip_archive(&[
            Item::Dir("llama/"),
            Item::File("llama/llama-server", b"server", 0o755),
            Item::Link("llama/server", "llama-server"),
        ]),
    );
    fixture
        .install(vec![archive], Some("llama/llama-server"))
        .unwrap();
    let mode = fs::metadata(fixture.target().join("llama/llama-server"))
        .unwrap()
        .permissions()
        .mode();
    assert_ne!(mode & 0o111, 0);
    assert_eq!(mode & 0o7000, 0);
}

#[test]
fn hostile_entry_names_are_rejected_and_staging_is_removed() {
    for name in [
        "../evil",
        "/absolute",
        "llama/../../evil",
        "./../evil",
        "llama/./x",
        "llama//x",
        "C:/evil",
        "C:evil",
        "llama\\evil",
        "\\\\server\\share\\x",
        "llama/file.txt:stream",
        "CON",
        "llama/nul.txt",
        "llama/Com1.dll",
        "lpt9",
        "llama/trailing.",
        "llama/trailing ",
        ".kcoder-runtime.json",
    ] {
        let fixture = Fixture::new();
        let archive = fixture.archive("bad.tar.gz", &tar_gz(&[Item::File(name, b"x", 0o644)]));
        let result = fixture.install(vec![archive], None);
        let error = result.as_ref().expect_err(name);
        let message = &error.message;
        assert_eq!(error.code, ErrorCode::ArchiveUnsafe, "{name}: {message}");
        assert!(fixture.parent_names().is_empty(), "{name}");
        assert!(fixture.inputs.join("bad.tar.gz").is_file());
    }
    for name in ["../evil", "/absolute", "C:\\evil", "aux.dll"] {
        let fixture = Fixture::new();
        let archive = fixture.archive("bad.zip", &zip_archive(&[Item::File(name, b"x", 0o644)]));
        fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);
    }
}

#[test]
fn escaping_absolute_and_unanchored_links_are_rejected() {
    for (name, target) in [
        ("llama/escape", "../../etc/passwd"),
        ("llama/escape", "../outside"),
        ("llama/absolute", "/etc/passwd"),
        ("llama/top", ".."),
        ("llama/drive", "C:/Windows"),
        ("llama/backslash", "..\\x"),
        ("llama/empty-part", "a//b"),
        ("root-link", "llama/x"),
    ] {
        let fixture = Fixture::new();
        let items = [Item::Dir("llama/"), Item::Link(name, target)];
        let archive = fixture.archive("link.tar.gz", &tar_gz(&items));
        fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);
    }
    let fixture = Fixture::new();
    let items = [Item::Dir("llama/"), Item::Link("llama/escape", "../../x")];
    let archive = fixture.archive("link.zip", &zip_archive(&items));
    fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);
}

#[cfg(unix)]
#[test]
fn links_cannot_be_traversed_by_entries_or_other_links() {
    let fixture = Fixture::new();
    // Lexically `llama/x`, but the OS resolves `up` first and escapes the target.
    let items = [
        Item::Dir("llama/a/b/"),
        Item::Link("llama/a/b/up", ".."),
        Item::Link("llama/escape", "a/b/up/../../../x"),
    ];
    let archive = fixture.archive("chain.tar.gz", &tar_gz(&items));
    fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);

    let fixture = Fixture::new();
    let items = [
        Item::Dir("llama/real/"),
        Item::Link("llama/lib", "real"),
        Item::File("llama/lib/injected", b"x", 0o644),
    ];
    let archive = fixture.archive("through.tar.gz", &tar_gz(&items));
    fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);
}

#[test]
fn hard_links_devices_and_fifos_are_rejected() {
    for item in [
        Item::HardLink("llama/hard", "llama/file"),
        Item::Fifo("llama/fifo"),
        Item::Device("llama/device"),
    ] {
        let fixture = Fixture::new();
        let items = [Item::File("llama/file", b"x", 0o644), item];
        let archive = fixture.archive("special.tar.gz", &tar_gz(&items));
        fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);
    }
}

#[test]
fn entry_count_file_size_and_total_size_limits_count_written_bytes() {
    let names = (0..9).map(|index| format!("f{index}")).collect::<Vec<_>>();
    let many = names
        .iter()
        .map(|name| Item::File(name, b"x", 0o644))
        .collect::<Vec<_>>();
    let large = [0u8; 65];
    let half = [0u8; 64];
    let cases: Vec<Vec<Vec<u8>>> = vec![
        vec![tar_gz(&many)],
        vec![zip_archive(&many)],
        vec![tar_gz(&[Item::File("large", &large, 0o644)])],
        vec![zip_archive(&[Item::File("large", &large, 0o644)])],
        vec![
            tar_gz(&[Item::File("a", &half, 0o644), Item::File("b", &half, 0o644)]),
            tar_gz(&[Item::File("c", b"x", 0o644)]),
        ],
    ];
    for archives in cases {
        let fixture = Fixture::new();
        let inputs = archives
            .iter()
            .enumerate()
            .map(|(index, bytes)| {
                let zip = bytes.starts_with(b"PK");
                let name = format!("{index}.{}", if zip { "zip" } else { "tar.gz" });
                fixture.archive(&name, bytes)
            })
            .collect::<Vec<_>>();
        let result = install(&fixture.request(inputs, None), &small_limits());
        fixture.assert_failed(result, ErrorCode::ArchiveLimit);
    }
}

#[test]
fn duplicate_paths_within_and_across_archives_are_rejected() {
    let fixture = Fixture::new();
    let first = fixture.single_zip("main.zip", "ggml.dll", b"a");
    let second = fixture.single_zip("cudart.zip", "GGML.dll", b"b");
    fixture.fails(vec![first, second], None, ErrorCode::ArchiveUnsafe);

    let fixture = Fixture::new();
    let first = fixture.single_zip("main.zip", "a.dll", b"a");
    let second = fixture.single_zip("cudart.zip", "a.dll", b"a");
    fixture.fails(vec![first, second], None, ErrorCode::ArchiveUnsafe);

    let fixture = Fixture::new();
    let items = [
        Item::File("llama/x", b"a", 0o644),
        Item::File("llama/x", b"b", 0o644),
    ];
    let archive = fixture.archive("twice.tar.gz", &tar_gz(&items));
    fixture.fails(vec![archive], None, ErrorCode::ArchiveUnsafe);

    // A shared directory is merged; only leaves must be unique.
    let fixture = Fixture::new();
    let first = fixture.archive("a.tar.gz", &tar_gz(&[Item::File("llama/a", b"a", 0o644)]));
    let second = fixture.archive("b.tar.gz", &tar_gz(&[Item::File("llama/b", b"b", 0o644)]));
    fixture.install(vec![first, second], None).unwrap();
}

#[test]
fn checksum_mismatch_is_reported_before_any_staging_exists() {
    let fixture = Fixture::new();
    let mut archive = fixture.single_zip("a.zip", "a.dll", b"a");
    archive.sha256 = "0".repeat(64);
    fixture.fails(vec![archive], None, ErrorCode::ChecksumMismatch);
    assert!(fixture.inputs.join("a.zip").is_file());
}

#[test]
fn an_existing_target_is_never_replaced() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.target()).unwrap();
    fs::write(fixture.target().join("keep"), b"existing").unwrap();
    let archive = fixture.single_zip("a.zip", "a.dll", b"a");
    let error = fixture.install(vec![archive], None).unwrap_err();
    assert_eq!(error.code, ErrorCode::TargetExists);
    assert_eq!(fixture.parent_names(), vec!["b12774-test".to_owned()]);
    let kept = fs::read(fixture.target().join("keep")).unwrap();
    assert_eq!(kept, b"existing");
}

#[test]
fn a_target_appearing_before_publication_is_not_replaced() {
    let fixture = Fixture::new();
    let archive = fixture.single_zip("a.zip", "a.dll", b"a");
    let request = fixture.request(vec![archive], Some("a.dll"));
    let target = fixture.target();
    let error = install_with_hook(&request, &InstallLimits::default(), || {
        fs::create_dir(&target).unwrap();
        fs::write(target.join("racer"), b"other owner").unwrap();
        Ok(())
    })
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::TargetExists);
    assert_eq!(fixture.parent_names(), vec!["b12774-test".to_owned()]);
    assert_eq!(fs::read(target.join("racer")).unwrap(), b"other owner");
    assert!(!target.join(MANIFEST_NAME).exists());
}

#[test]
fn a_missing_or_non_regular_binary_fails_and_removes_staging() {
    let fixture = Fixture::new();
    let archive = fixture.single_zip("a.zip", "ggml.dll", b"a");
    let result = fixture.install(vec![archive], Some("llama-server.exe"));
    fixture.assert_failed(result, ErrorCode::BinaryMissing);

    let fixture = Fixture::new();
    let archive = fixture.archive("d.tar.gz", &tar_gz(&[Item::Dir("llama/bin/")]));
    let result = fixture.install(vec![archive], Some("llama/bin"));
    fixture.assert_failed(result, ErrorCode::BinaryMissing);

    #[cfg(unix)]
    {
        let fixture = Fixture::new();
        let items = [
            Item::File("llama/real", b"x", 0o755),
            Item::Link("llama/llama-server", "real"),
        ];
        let archive = fixture.archive("l.tar.gz", &tar_gz(&items));
        let result = fixture.install(vec![archive], Some("llama/llama-server"));
        fixture.assert_failed(result, ErrorCode::BinaryMissing);
    }
}

#[test]
fn corrupt_archives_are_invalid_after_their_checksum_matches() {
    for name in ["corrupt.zip", "corrupt.tar.gz"] {
        let fixture = Fixture::new();
        let archive = fixture.archive(name, b"not an archive at all");
        fixture.fails(vec![archive], None, ErrorCode::ArchiveInvalid);
    }
}

#[test]
fn archive_inputs_and_target_parent_are_validated() {
    let fixture = Fixture::new();
    let mut missing = fixture.single_zip("a.zip", "a.dll", b"a");
    missing.path = fixture.inputs.join("absent.zip");
    let result = fixture.install(vec![missing], None);
    fixture.assert_failed(result, ErrorCode::InvalidArguments);

    let mut directory = fixture.single_zip("b.zip", "a.dll", b"a");
    directory.path = fixture.inputs.clone();
    let result = fixture.install(vec![directory], None);
    fixture.assert_failed(result, ErrorCode::InvalidArguments);

    #[cfg(unix)]
    {
        let real = fixture.single_zip("c.zip", "a.dll", b"a");
        let link = fixture.inputs.join("link.zip");
        std::os::unix::fs::symlink(&real.path, &link).unwrap();
        let linked = ArchiveInput { path: link, ..real };
        let result = fixture.install(vec![linked], None);
        fixture.assert_failed(result, ErrorCode::InvalidArguments);
    }

    let archive = fixture.single_zip("d.zip", "a.dll", b"a");
    let mut request = fixture.request(vec![archive], None);
    request.target = fixture.parent.join("absent-parent").join("b12774");
    let error = install(&request, &InstallLimits::default()).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidArguments);
}

fn os(values: &[&str]) -> Vec<OsString> {
    values.iter().map(OsString::from).collect()
}

/// Expand placeholder tokens so each argument vector stays one short line.
struct Arguments {
    values: BTreeMap<&'static str, String>,
}

impl Arguments {
    fn value(&self, token: &str) -> OsString {
        let value = self.values.get(token).map_or(token, String::as_str);
        OsString::from(value)
    }

    fn parse(&self, spec: &str) -> Result<InstallRequest, InstallError> {
        let spec = spec.replace("$COMPLETE", "--archive $A --sha256 $S --format tar.gz");
        let values = spec
            .split_whitespace()
            .map(|token| self.value(token))
            .collect::<Vec<_>>();
        parse_install_args(&values)
    }
}

#[test]
fn arguments_require_install_and_complete_ordered_triplets() {
    let fixture = Fixture::new();
    let lower = "ab".repeat(32);
    let path = |path: PathBuf| path.to_str().unwrap().to_owned();
    let arguments = Arguments {
        values: BTreeMap::from([
            ("$T", path(fixture.target())),
            ("$A", path(fixture.inputs.join("main.zip"))),
            ("$B", path(fixture.inputs.join("cudart.zip"))),
            ("$D", format!("{}/../b1", fixture.parent.display())),
            ("$S", lower.clone()),
            ("$U", lower.to_ascii_uppercase()),
            ("$G", "g".repeat(64)),
        ]),
    };
    let full = "install --target $T --archive $A --sha256 $U --format zip \
        --archive $B --format zip --sha256 $S --binary ./llama-server.exe";
    let parsed = arguments.parse(full).unwrap();
    assert_eq!(parsed.target, fixture.target());
    assert_eq!(parsed.archives.len(), 2);
    assert_eq!(parsed.archives[0].sha256, lower);
    assert_eq!(parsed.archives[0].format, ArchiveFormat::Zip);
    assert_eq!(parsed.archives[1].path, fixture.inputs.join("cudart.zip"));
    assert_eq!(parsed.binary.as_deref(), Some("llama-server.exe"));
    let single = arguments.parse("install --target $T $COMPLETE").unwrap();
    assert_eq!(single.archives[0].format, ArchiveFormat::TarGz);
    assert_eq!(single.binary, None);

    for spec in [
        "install --target $T --sha256 $S --archive $A --format zip",
        "install --target $T --archive $A --sha256 $S",
        "install --target $T --archive $A --sha256 abc --format zip",
        "install --target $T --archive $A --sha256 $G --format zip",
        "install --target $T --archive $A --sha256 $S --format rar",
        "install --target $T --archive relative.zip --sha256 $S --format zip",
        "install --target $T --archive $A --sha256 $S --sha256 $S --format zip",
        "install --target $T",
        "install --target $T --target $T $COMPLETE",
        "install --target $T $COMPLETE --unknown x",
        "install --target $T $COMPLETE --binary ../llama-server",
        "install --target $T $COMPLETE --binary bin/",
        "install --target $T $COMPLETE --archive",
        "install --target relative/b1 $COMPLETE",
        "install --target $D $COMPLETE",
        "install $COMPLETE",
        "remove --target $T $COMPLETE",
        "",
        "install --target $T $COMPLETE $COMPLETE $COMPLETE $COMPLETE $COMPLETE",
    ] {
        let error = arguments.parse(spec).expect_err(spec);
        assert_eq!(error.code, ErrorCode::InvalidArguments, "{spec}");
    }
}

#[test]
fn result_lines_have_the_documented_shape() {
    let outcome = InstallOutcome {
        target: PathBuf::from("/runtimes/b12774-cpu"),
        manifest_sha256: "a".repeat(64),
        files: 3,
        bytes: 42,
    };
    let success: serde_json::Value = serde_json::from_str(&success_line(&outcome)).unwrap();
    assert_eq!(
        success,
        serde_json::json!({
            "version": 1,
            "status": "installed",
            "target": "/runtimes/b12774-cpu",
            "manifestSha256": "a".repeat(64),
            "files": 3,
            "bytes": 42,
        })
    );
    let long = InstallError::new(ErrorCode::ArchiveUnsafe, "x".repeat(4096));
    assert!(long.message.len() <= MESSAGE_LIMIT);
    let line = failure_line(&long.at(0, "entry"));
    assert!(!line.contains('\n'));
    let failure: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(failure["version"], 1);
    assert_eq!(failure["error"]["code"], "LOCAL_RUNTIME_ARCHIVE_UNSAFE");
    assert!(failure["error"]["message"].as_str().unwrap().len() <= MESSAGE_LIMIT);
    assert_eq!(run(&os(&["install"])), EXIT_FAILURE);
}
