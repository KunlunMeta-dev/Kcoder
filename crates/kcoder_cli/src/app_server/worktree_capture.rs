//! A bounded, no-follow input view for the existing private snapshot backend.

use super::*;
use crate::{
    git::{self, run_git_command, run_git_command_with_private_repository},
    workspace_io, workspace_revision,
};
use kcoder_config::PrivateDirectory;
use std::{collections::BTreeSet, ffi::OsStr, fs::File, path::Component, sync::Arc};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_CONCURRENT_COPIES: usize = 4;
const PACKED_INPUT_BATCH: usize = 64;

fn file_parallelism() -> usize {
    #[cfg(test)]
    if std::env::var_os("KCODER_TEST_SERIAL_TURN_SNAPSHOT").is_some() {
        return 1;
    }
    MAX_CONCURRENT_COPIES
}

struct ObservedFile {
    path: String,
    size_bytes: Option<u64>,
    revision: Option<CaptureRevision>,
}

#[derive(PartialEq, Eq)]
enum CaptureRevision {
    Standard(String),
    #[cfg(windows)]
    Native(kcoder_config::NativeEntryFacts),
}

impl CaptureRevision {
    fn matches(&self, file: &File) -> Result<bool> {
        match self {
            Self::Standard(expected) => Ok(workspace_revision::revision(file)? == *expected),
            #[cfg(windows)]
            Self::Native(expected) => {
                Ok(kcoder_config::NativeEntryFacts::of_file(file)? == *expected)
            }
        }
    }
}

struct InputFile {
    path: String,
    source: File,
    length: u64,
    revision: CaptureRevision,
}

impl InputFile {
    fn write_packed(
        mut self,
        writer: &mut packed_input::PackedInput,
        executable: bool,
        deadline: tokio::time::Instant,
    ) -> Result<ObservedFile> {
        writer.add_file(
            &self.path,
            &mut self.source,
            self.length,
            executable,
            deadline,
        )?;
        ensure!(
            self.revision.matches(&self.source)?,
            SnapshotInputsChanged("snapshot input changed while reading")
        );
        Ok(ObservedFile {
            path: self.path,
            size_bytes: Some(self.length),
            revision: Some(self.revision),
        })
    }
}

struct InputCopy {
    input: InputFile,
    destination: File,
}

impl InputCopy {
    async fn finish(self, deadline: tokio::time::Instant) -> Result<ObservedFile> {
        let InputFile {
            path,
            source,
            length,
            revision,
        } = self.input;
        let mut source = tokio::fs::File::from_std(source);
        let mut destination = tokio::fs::File::from_std(self.destination);
        // Bound each read by the size admitted from its already opened handle.
        let copied = tokio::time::timeout_at(deadline, async {
            let count = tokio::io::copy(&mut (&mut source).take(length), &mut destination).await?;
            let mut extra = [0];
            ensure!(
                source.read(&mut extra).await? == 0,
                SnapshotInputsChanged("snapshot input grew while reading")
            );
            destination.flush().await?;
            Ok::<_, anyhow::Error>(count)
        })
        .await;
        // Reap the already submitted file operations before returning a timeout.
        let source = source.into_std().await;
        drop(destination.into_std().await);
        ensure!(
            copied.context("snapshot input capture timed out")?? == length
                && revision.matches(&source)?,
            SnapshotInputsChanged("snapshot input changed while reading")
        );
        Ok(ObservedFile {
            path,
            size_bytes: Some(length),
            revision: Some(revision),
        })
    }
}

pub(super) struct CaptureView {
    pub path: PathBuf,
    pub has_exclusions: bool,
    pub excluded_paths: Vec<String>,
    pub(super) import_input: Option<File>,
    pub(super) root_identity: String,
    inventory: Vec<String>,
    observed: Arc<Vec<ObservedFile>>,
    cleanup: Arc<RemovePrivateDirectoryOnDrop>,
    timing: SnapshotTiming,
}

fn missing(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    })
}

enum CaptureLeaf {
    Regular(File),
    Missing,
    Excluded,
}

fn open_capture_leaf(directory: &PrivateDirectory, leaf: &OsStr) -> Result<CaptureLeaf> {
    // Windows checks reparse points, regular-file type and link count on
    // the same no-follow handle. Probe metadata separately only on failure.
    #[cfg(windows)]
    let failed_open = match directory.open_single_link_regular_file(leaf) {
        Ok(file) => return Ok(CaptureLeaf::Regular(file)),
        Err(error) => Some(error),
    };
    #[cfg(not(windows))]
    let failed_open: Option<anyhow::Error> = None;

    let metadata = match directory.entry_metadata(leaf) {
        Ok(metadata) => metadata,
        Err(error) if missing(&error) && failed_open.as_ref().is_none_or(missing) => {
            return Ok(CaptureLeaf::Missing);
        }
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Ok(CaptureLeaf::Excluded);
    }
    if let Some(error) = failed_open {
        return Err(error);
    }
    Ok(CaptureLeaf::Regular(
        directory.open_single_link_regular_file(leaf)?,
    ))
}

struct PackedSourceParents {
    root: Arc<PrivateDirectory>,
    recent: Option<(PathBuf, Arc<PrivateDirectory>)>,
    aliases: packed_paths::PackedDirectoryAliases,
}

impl PackedSourceParents {
    fn parent(&mut self, relative: &Path) -> Result<Option<Arc<PrivateDirectory>>> {
        let path = relative.parent().context("missing snapshot parent")?;
        if let Some((recent, parent)) = &self.recent
            && recent == path
        {
            return Ok(Some(Arc::clone(parent)));
        }
        let mut opened = None;
        let mut prefix = PathBuf::new();
        for component in path.components() {
            let Component::Normal(name) = component else {
                anyhow::bail!("unsupported snapshot path component");
            };
            let child = match opened
                .as_ref()
                .unwrap_or(&self.root)
                .open_child(name, false)
            {
                Ok(child) => child,
                Err(error) if missing(&error) => return Ok(None),
                Err(error) => return Err(error),
            };
            prefix.push(name);
            self.aliases.observe(&prefix, &child)?;
            opened = Some(Arc::new(child));
        }
        let parent = opened.unwrap_or_else(|| Arc::clone(&self.root));
        self.recent = Some((path.to_path_buf(), Arc::clone(&parent)));
        Ok(Some(parent))
    }
}

enum PreparedPackedLeaf {
    File(InputFile, bool),
    Missing(String),
    Excluded(String),
}

#[cfg(windows)]
fn prepare_packed_leaf(path: String, parent: &PrivateDirectory) -> Result<PreparedPackedLeaf> {
    let leaf = Path::new(&path)
        .file_name()
        .context("missing snapshot filename")?;
    match parent.open_single_link_regular_file_with_facts(leaf) {
        Ok((source, facts)) => Ok(PreparedPackedLeaf::File(
            InputFile {
                path,
                source,
                length: facts.len,
                revision: CaptureRevision::Native(facts),
            },
            false,
        )),
        Err(open_error) => match parent.entry_metadata(leaf) {
            Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
                Ok(PreparedPackedLeaf::Excluded(path))
            }
            Err(error) if missing(&error) && missing(&open_error) => {
                Ok(PreparedPackedLeaf::Missing(path))
            }
            _ => Err(open_error),
        },
    }
}

#[cfg(not(windows))]
fn prepare_packed_leaf(path: String, parent: &PrivateDirectory) -> Result<PreparedPackedLeaf> {
    let leaf = Path::new(&path)
        .file_name()
        .context("missing snapshot filename")?;
    let source = match open_capture_leaf(parent, leaf)? {
        CaptureLeaf::Regular(file) => file,
        CaptureLeaf::Missing => return Ok(PreparedPackedLeaf::Missing(path)),
        CaptureLeaf::Excluded => return Ok(PreparedPackedLeaf::Excluded(path)),
    };
    let (metadata, revision) = workspace_revision::snapshot(&source)?;
    #[cfg(unix)]
    let executable = std::os::unix::fs::PermissionsExt::mode(&metadata.permissions()) & 0o100 != 0;
    #[cfg(not(unix))]
    let executable = false;
    Ok(PreparedPackedLeaf::File(
        InputFile {
            path,
            source,
            length: metadata.len(),
            revision: CaptureRevision::Standard(revision),
        },
        executable,
    ))
}

async fn open_packed_leaves(
    paths: Vec<(String, Arc<PrivateDirectory>)>,
    deadline: tokio::time::Instant,
) -> Result<Vec<PreparedPackedLeaf>> {
    let parallelism = file_parallelism();
    let opening_workers = if cfg!(windows) && parallelism == MAX_CONCURRENT_COPIES {
        8
    } else {
        parallelism
    };
    let width = paths.len().div_ceil(opening_workers).max(1);
    let mut paths = paths.into_iter();
    let mut workers = Vec::new();
    loop {
        let group: Vec<_> = paths.by_ref().take(width).collect();
        if group.is_empty() {
            break;
        }
        workers.push(tokio::task::spawn_blocking(move || {
            group
                .into_iter()
                .map(|(path, parent)| {
                    ensure!(
                        tokio::time::Instant::now() < deadline,
                        "snapshot input capture timed out"
                    );
                    prepare_packed_leaf(path, &parent)
                })
                .collect::<Result<Vec<_>>>()
        }));
    }
    let mut opened = Vec::new();
    for worker in workers {
        opened.extend(
            worker
                .await
                .context("snapshot input open worker failed")??,
        );
    }
    Ok(opened)
}

fn parent(
    root: &PrivateDirectory,
    relative: &Path,
    create: bool,
) -> Result<Option<PrivateDirectory>> {
    let mut opened: Option<PrivateDirectory> = None;
    for component in relative.parent().into_iter().flat_map(Path::components) {
        match component {
            Component::Normal(name) => {
                opened = Some(opened.as_ref().unwrap_or(root).open_child(name, create)?);
            }
            _ => anyhow::bail!("unsupported snapshot path component"),
        }
    }
    Ok(opened)
}

fn capture_parent<'a, 'path>(
    root: &'a PrivateDirectory,
    relative: &'path Path,
    create: bool,
    recent: &'a mut Option<(&'path Path, Option<PrivateDirectory>)>,
) -> Result<&'a PrivateDirectory> {
    let directory = relative.parent().context("missing snapshot parent")?;
    if recent
        .as_ref()
        .is_none_or(|(current, _)| *current != directory)
    {
        *recent = Some((directory, parent(root, relative, create)?));
    }
    Ok(recent
        .as_ref()
        .and_then(|(_, opened)| opened.as_ref())
        .unwrap_or(root))
}

fn open_source(root: &PrivateDirectory, path: &str) -> Result<Option<File>> {
    let relative = Path::new(path);
    let result = parent(root, relative, false).and_then(|directory| {
        directory
            .as_ref()
            .unwrap_or(root)
            .open_single_link_regular_file(relative.file_name().context("missing filename")?)
    });
    match result {
        Ok(file) => Ok(Some(file)),
        Err(error) if missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_capture_revision(
    root: &PrivateDirectory,
    observed: &ObservedFile,
) -> Result<Option<CaptureRevision>> {
    #[cfg(windows)]
    if matches!(observed.revision, Some(CaptureRevision::Native(_))) {
        let relative = Path::new(&observed.path);
        let leaf = relative.file_name().context("missing snapshot filename")?;
        let actual = parent(root, relative, false).and_then(|directory| {
            directory
                .as_ref()
                .unwrap_or(root)
                .open_single_link_regular_file_with_facts(leaf)
        });
        return match actual {
            Ok((_, facts)) => Ok(Some(CaptureRevision::Native(facts))),
            Err(error) if missing(&error) => Ok(None),
            Err(error) => Err(error),
        };
    }
    Ok(open_source(root, &observed.path)?
        .as_ref()
        .map(workspace_revision::revision)
        .transpose()?
        .map(CaptureRevision::Standard))
}

async fn inventory(workspace: &Path, repository: &Path) -> Result<Vec<String>> {
    // ls-files reads the actual index, including tracked ignored paths and index
    // flags. Optional locks are disabled by the process owner; no index is written.
    let probe = run_git_command(
        workspace,
        &["rev-parse", "--is-inside-work-tree"],
        4096,
        Duration::from_secs(10),
    )
    .await?;
    let hooks = format!("core.hooksPath={}", git::NULL_DEVICE_PATH);
    let args = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        &hooks,
        "-c",
        "submodule.recurse=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".",
    ];
    let source_repository = probe.success && probe.stdout.as_str().map(str::trim) == Some("true");
    let listing = if source_repository {
        run_git_command(
            workspace,
            &args,
            SNAPSHOT_PATH_LISTING_BYTES,
            Duration::from_secs(15),
        )
        .await?
    } else {
        run_git_command_with_private_repository(
            workspace,
            &args,
            repository,
            Some(workspace),
            None,
            None,
            SNAPSHOT_PATH_LISTING_BYTES,
            Duration::from_secs(15),
        )
        .await?
    };
    ensure!(listing.success, "cannot enumerate snapshot inputs");
    let mut listings = vec![listing];
    if source_repository {
        let mut check = args[..8].to_vec();
        check.extend(["check-ignore", "--quiet", "--", "."]);
        if run_git_command(workspace, &check, 4096, Duration::from_secs(10))
            .await?
            .success
        {
            // A parent repository can ignore the entire selected workspace.
            // Its tracked paths still come from the actual index; local others
            // are enumerated at the workspace root with its own ignore rules.
            listings.push(
                run_git_command_with_private_repository(
                    workspace,
                    &args,
                    repository,
                    Some(workspace),
                    None,
                    None,
                    SNAPSHOT_PATH_LISTING_BYTES,
                    Duration::from_secs(15),
                )
                .await?,
            );
        }
    }
    let mut unique = BTreeSet::new();
    let mut inventory_bytes = 0;
    for listing in listings {
        ensure!(listing.success, "cannot enumerate snapshot inputs");
        let paths = listing
            .stdout
            .as_str()
            .context("invalid snapshot inventory")?;
        ensure!(
            paths.len() < SNAPSHOT_PATH_LISTING_BYTES
                && (paths.is_empty() || paths.ends_with('\0')),
            "snapshot inventory is incomplete"
        );
        inventory_bytes += paths.len();
        ensure!(
            inventory_bytes < SNAPSHOT_PATH_LISTING_BYTES,
            "snapshot inventory budget exceeded"
        );
        for path in paths.split_terminator('\0') {
            ensure!(
                !path.is_empty()
                    && !path.contains('\u{fffd}')
                    && Path::new(path).components().all(|part| {
                        matches!(part, Component::Normal(name) if name != OsStr::new(".git"))
                    }),
                "unsupported snapshot input path"
            );
            unique.insert(path.to_owned());
            ensure!(unique.len() <= 100_000, "snapshot path budget exceeded");
        }
    }
    Ok(unique.into_iter().collect())
}

impl CaptureView {
    /// Stage bytes in the owned repository. The caller must verify the view
    /// after consuming it and before publishing any snapshot.
    pub(super) async fn copy_inputs(
        workspace: &Path,
        repository: &Path,
        policy: &kcoder_config::TurnFileChangesSettings,
        repository_owner: Arc<RemovePrivateDirectoryOnDrop>,
        use_pack: bool,
        expected_workspace_identity: Option<&str>,
        timing: SnapshotTiming,
    ) -> Result<Self> {
        let inventory_started = timing.start();
        let workspace_root = PrivateDirectory::open_existing(workspace)?;
        let root_identity = workspace_root.directory_identity()?;
        ensure!(
            expected_workspace_identity.is_none_or(|expected| root_identity == expected),
            "snapshot workspace identity changed"
        );
        let inputs = inventory(workspace, repository).await?;
        timing.finish("input_inventory", inventory_started);
        // This view is inside the owned repository, so cancellation and crash GC
        // have the same owner as the existing before/after Git object storage.
        let path = repository.join(format!("capture-view-{}", uuid::Uuid::new_v4()));
        let cleanup = RemovePrivateDirectoryOnDrop::armed(path.clone())?;
        let ignore = policy.compile_ignore_globs()?;
        let mut view = Self {
            path,
            root_identity,
            inventory: inputs,
            observed: Arc::default(),
            has_exclusions: false,
            excluded_paths: Vec::new(),
            import_input: None,
            cleanup: Arc::new(cleanup),
            timing,
        };
        let view_root = PrivateDirectory::open_or_create(&view.path)?;
        if use_pack {
            view.copy_packed_inputs(workspace_root, &view_root, policy, repository_owner)
                .await?;
            return Ok(view);
        }
        let mut observed = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut total = 0_u64;
        let mut recent_source = None;
        let mut recent_destination = None;
        let (mut open_time, mut copy_time) = (Duration::ZERO, Duration::ZERO);
        for batch in view.inventory.chunks(file_parallelism()) {
            let open_started = timing.start();
            let mut copies = Vec::with_capacity(batch.len());
            // One owner opens directory names, reserves the shared byte budget
            // and creates distinct leaves before the copy futures run.
            for input in batch {
                ensure!(
                    tokio::time::Instant::now() < deadline,
                    "snapshot input capture timed out"
                );
                let relative = Path::new(input);
                if relative.components().any(|part| {
                    part.as_os_str()
                        .to_str()
                        .is_some_and(workspace_io::internal_name)
                }) || policy.excludes(relative, &ignore)
                {
                    view.has_exclusions = true;
                    view.excluded_paths.push(input.clone());
                    continue;
                }
                let source_parent =
                    match capture_parent(&workspace_root, relative, false, &mut recent_source) {
                        Ok(parent) => parent,
                        Err(error) if missing(&error) => {
                            observed.push(ObservedFile {
                                path: input.clone(),
                                size_bytes: None,
                                revision: None,
                            });
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                let leaf = relative.file_name().context("missing snapshot filename")?;
                let opened = match open_capture_leaf(source_parent, leaf)? {
                    CaptureLeaf::Regular(file) => file,
                    CaptureLeaf::Missing => {
                        observed.push(ObservedFile {
                            path: input.clone(),
                            size_bytes: None,
                            revision: None,
                        });
                        continue;
                    }
                    CaptureLeaf::Excluded => {
                        view.has_exclusions = true;
                        view.excluded_paths.push(input.clone());
                        continue;
                    }
                };
                let (metadata, revision) = workspace_revision::snapshot(&opened)?;
                if policy.file_exceeds_limit(metadata.len()) {
                    view.has_exclusions = true;
                    view.excluded_paths.push(input.clone());
                    continue;
                }
                total = total
                    .checked_add(metadata.len())
                    .context("snapshot byte budget overflow")?;
                ensure!(
                    policy.max_total_bytes == 0 || total <= policy.max_total_bytes,
                    "snapshot inputs exceed the configured storage budget"
                );
                let input = InputFile {
                    path: input.clone(),
                    source: opened,
                    length: metadata.len(),
                    revision: CaptureRevision::Standard(revision),
                };
                #[cfg(unix)]
                let executable_mode =
                    std::os::unix::fs::PermissionsExt::mode(&metadata.permissions()) & 0o111;
                let destination =
                    capture_parent(&view_root, relative, true, &mut recent_destination)?
                        .open_read_write_file(leaf, true)?;
                #[cfg(unix)]
                if executable_mode != 0 {
                    use std::os::unix::fs::PermissionsExt;
                    let mut permissions = destination.metadata()?.permissions();
                    permissions.set_mode(permissions.mode() | executable_mode);
                    destination.set_permissions(permissions)?;
                }
                copies.push(InputCopy { input, destination });
            }
            // Even if the caller drops its waiter, the admitted batch retains
            // both directory owners until all its file operations settle.
            if let Some(open_started) = open_started {
                open_time += open_started.elapsed();
            }
            let copy_started = timing.start();
            let workers: Vec<_> = copies
                .into_iter()
                .map(|copy| {
                    let owner = (Arc::clone(&view.cleanup), Arc::clone(&repository_owner));
                    tokio::spawn(async move {
                        let _owner = owner;
                        copy.finish(deadline).await
                    })
                })
                .collect();
            let mut failure = None;
            for worker in workers {
                match worker
                    .await
                    .context("snapshot copy worker failed")
                    .and_then(std::convert::identity)
                {
                    Ok(file) => observed.push(file),
                    Err(error) => {
                        failure.get_or_insert(error);
                    }
                }
            }
            if let Some(error) = failure {
                return Err(error);
            }
            if let Some(copy_started) = copy_started {
                copy_time += copy_started.elapsed();
            }
        }
        timing.record("input_open", open_time);
        timing.record("input_copy", copy_time);
        view.observed = Arc::new(observed);
        Ok(view)
    }

    async fn copy_packed_inputs(
        &mut self,
        workspace_root: PrivateDirectory,
        view_root: &PrivateDirectory,
        policy: &kcoder_config::TurnFileChangesSettings,
        repository_owner: Arc<RemovePrivateDirectoryOnDrop>,
    ) -> Result<()> {
        let mut writer = packed_input::PackedInput::new(
            view_root.open_read_write_file(OsStr::new("import"), true)?,
        )?;
        let mut parents = PackedSourceParents {
            root: Arc::new(workspace_root),
            recent: None,
            aliases: packed_paths::PackedDirectoryAliases::default(),
        };
        let ignore = policy.compile_ignore_globs()?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut total = 0_u64;
        let mut observed = Vec::new();
        let (mut open_time, mut copy_time) = (Duration::ZERO, Duration::ZERO);
        for batch in self.inventory.chunks(PACKED_INPUT_BATCH) {
            let open_started = self.timing.start();
            let mut leaves = Vec::new();
            for input in batch {
                ensure!(
                    tokio::time::Instant::now() < deadline,
                    "snapshot input capture timed out"
                );
                let relative = Path::new(input);
                if relative.components().any(|part| {
                    part.as_os_str()
                        .to_str()
                        .is_some_and(workspace_io::internal_name)
                }) || policy.excludes(relative, &ignore)
                {
                    self.excluded_paths.push(input.clone());
                } else if let Some(parent) = parents.parent(relative)? {
                    leaves.push((input.clone(), parent));
                } else {
                    observed.push(ObservedFile {
                        path: input.clone(),
                        size_bytes: None,
                        revision: None,
                    });
                }
            }

            // File opens are independent. Reserve the shared byte budget in
            // order before any admitted bytes are passed to the one writer.
            let mut files = Vec::new();
            for leaf in open_packed_leaves(leaves, deadline).await? {
                match leaf {
                    PreparedPackedLeaf::Missing(path) => {
                        observed.push(ObservedFile {
                            path,
                            size_bytes: None,
                            revision: None,
                        });
                    }
                    PreparedPackedLeaf::Excluded(path) => self.excluded_paths.push(path),
                    PreparedPackedLeaf::File(input, _)
                        if policy.file_exceeds_limit(input.length) =>
                    {
                        self.excluded_paths.push(input.path);
                    }
                    PreparedPackedLeaf::File(input, executable) => {
                        total = total
                            .checked_add(input.length)
                            .context("snapshot byte budget overflow")?;
                        ensure!(
                            policy.max_total_bytes == 0 || total <= policy.max_total_bytes,
                            "snapshot inputs exceed the configured storage budget"
                        );
                        files.push((input, executable));
                    }
                }
            }
            if let Some(open_started) = open_started {
                open_time += open_started.elapsed();
            }
            let copy_started = self.timing.start();
            if !files.is_empty() {
                let owner = (Arc::clone(&self.cleanup), Arc::clone(&repository_owner));
                let (next_writer, written) = tokio::task::spawn_blocking(move || {
                    let _owner = owner;
                    let written = files
                        .into_iter()
                        .map(|(input, executable)| {
                            input.write_packed(&mut writer, executable, deadline)
                        })
                        .collect::<Result<Vec<_>>>()?;
                    Ok::<_, anyhow::Error>((writer, written))
                })
                .await
                .context("snapshot import input worker failed")??;
                writer = next_writer;
                observed.extend(written);
            }
            if let Some(copy_started) = copy_started {
                copy_time += copy_started.elapsed();
            }
        }
        self.timing.record("input_open", open_time);
        self.timing.record("input_copy", copy_time);
        #[cfg(windows)]
        {
            // Let the staged path handle multiple inventory names for one
            // verified NTFS file, instead of emitting a fabricated Git tree.
            let mut identities = std::collections::HashSet::new();
            let mut folded_names = std::collections::HashSet::new();
            for entry in &observed {
                if let Some(CaptureRevision::Native(facts)) = &entry.revision
                    && (!identities.insert((facts.device, facts.file_id))
                        || !folded_names.insert(entry.path.replace('\\', "/").to_uppercase()))
                {
                    return Err(packed_paths::PackedPathAlias.into());
                }
            }
        }
        self.import_input = Some(writer.finish()?);
        self.has_exclusions = !self.excluded_paths.is_empty();
        self.observed = Arc::new(observed);
        Ok(())
    }

    /// Transfer the verified lengths without reopening any workspace paths.
    pub(super) fn take_file_sizes(&mut self) -> HashMap<String, u64> {
        Arc::into_inner(std::mem::take(&mut self.observed))
            .into_iter()
            .flatten()
            .filter_map(|file| file.size_bytes.map(|size| (file.path, size)))
            .collect()
    }

    pub(super) async fn verify(&self, workspace: &Path, repository: &Path) -> Result<()> {
        let inventory_started = self.timing.start();
        let workspace_root = PrivateDirectory::open_existing(workspace)?;
        ensure!(
            workspace_root.directory_identity()? == self.root_identity,
            "snapshot workspace identity changed"
        );
        ensure!(
            inventory(workspace, repository).await? == self.inventory,
            SnapshotInputsChanged("snapshot input inventory changed")
        );
        self.timing.finish("verify_inventory", inventory_started);
        let verification_started = self.timing.start();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let observed = Arc::clone(&self.observed);
        tokio::task::spawn_blocking(move || {
            let chunk_size = observed.len().div_ceil(file_parallelism()).max(1);
            std::thread::scope(|scope| -> Result<()> {
                let root = &workspace_root;
                let workers: Vec<_> = observed
                    .chunks(chunk_size)
                    .map(|chunk| {
                        scope.spawn(move || -> Result<()> {
                            for observed in chunk {
                                ensure!(
                                    std::time::Instant::now() < deadline,
                                    "snapshot verification timed out"
                                );
                                let actual = read_capture_revision(root, observed)?;
                                ensure!(
                                    actual == observed.revision,
                                    SnapshotInputsChanged("snapshot input changed during capture")
                                );
                            }
                            Ok(())
                        })
                    })
                    .collect();
                for worker in workers {
                    worker
                        .join()
                        .map_err(|_| anyhow::anyhow!("snapshot verification worker failed"))??;
                }
                Ok(())
            })
        })
        .await
        .context("snapshot verification batch failed")??;
        // Relative opens use a held root; confirm its current pathname still
        // refers to that root before accepting all observed entries.
        ensure!(
            PrivateDirectory::open_existing(workspace)?.directory_identity()? == self.root_identity,
            "snapshot workspace identity changed"
        );
        self.timing.finish("verify_revisions", verification_started);
        Ok(())
    }
}

/// A read-only revision fence for tracked and nonignored regular files. This
/// reuses capture inventory and handle-based revisions without running filters
/// or writing Git objects. It is an observation token, not a content hash.
pub async fn observe_workspace_revision(workspace: &Path) -> Result<String> {
    let workspace_root = PrivateDirectory::open_existing(workspace)?;
    let root = workspace_root.directory_identity()?;
    let paths = inventory(workspace, workspace).await?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut observed = Vec::with_capacity(paths.len());
    for path in &paths {
        ensure!(
            std::time::Instant::now() < deadline,
            "workspace revision observation timed out"
        );
        let revision = open_source(&workspace_root, path)?
            .as_ref()
            .map(workspace_revision::revision)
            .transpose()?;
        observed.push((path.clone(), revision));
    }
    ensure!(
        PrivateDirectory::open_existing(workspace)?.directory_identity()? == root
            && inventory(workspace, workspace).await? == paths,
        "workspace changed during revision observation"
    );
    for (path, revision) in &observed {
        ensure!(
            std::time::Instant::now() < deadline,
            "workspace revision verification timed out"
        );
        let actual = open_source(&workspace_root, path)?
            .as_ref()
            .map(workspace_revision::revision)
            .transpose()?;
        ensure!(
            &actual == revision,
            "workspace changed during revision observation"
        );
    }
    ensure!(
        PrivateDirectory::open_existing(workspace)?.directory_identity()? == root,
        "workspace changed during revision observation"
    );
    Ok(hex_sha256(&serde_json::to_vec(&(root, observed))?))
}
