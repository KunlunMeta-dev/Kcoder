//! A connection-owned scan retains only bounded file facts and names. Closing a
//! page does not leave open descriptors or cached access rights behind.
use super::*;
use kcoder_config::NativeEntryFacts as Facts;

pub(super) const MAX_OBSERVATIONS: usize = MAX_PROJECTS * 4;

#[derive(Default)]
pub(super) struct ProjectRevision {
    creations: Option<Facts>,
    buckets: Vec<Bucket>,
}

pub(super) struct Bucket {
    name: OsString,
    directory: Facts,
    files: Vec<Receipt>,
}

struct Receipt {
    name: OsString,
    file: Facts,
    thread: Option<(String, ThreadFiles)>,
    workspace: Option<[u8; 32]>,
}

#[derive(PartialEq, Eq)]
struct ThreadFiles {
    history: Option<Facts>,
    state: Option<Facts>,
    metadata: Option<Facts>,
}

fn facts(parent: &PrivateDirectory, name: &OsStr) -> Result<Option<Facts>> {
    match parent.open_entry_handle(name) {
        Ok(entry) => Ok(Some(entry.native_facts()?)),
        Err(error) if missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn child_file(parent: &PrivateDirectory, thread: &str, leaf: &str) -> Result<Option<Facts>> {
    match parent.open_child(OsStr::new(thread), false) {
        Ok(dir) => facts(&dir, OsStr::new(leaf)),
        Err(error) if missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

impl ThreadFiles {
    fn compatible_history(&self, current: &Self) -> bool {
        let (Some(previous), Some(now)) = (self.history, current.history) else {
            return false;
        };
        previous == now
            || (previous.is_file
                && now.is_file
                && previous.device == now.device
                && previous.file_id == now.file_id
                && previous.link_count == 1
                && now.link_count == 1
                && previous.len < now.len)
    }

    fn read(project: &PrivateDirectory, client: &PrivateDirectory, id: &str) -> Result<Self> {
        let state = match child_file(project, id, "state.json")? {
            Some(state) => Some(state),
            None => facts(project, OsStr::new(&format!("{id}.state.json")))?,
        };
        Ok(Self {
            history: facts(project, OsStr::new(&format!("{id}.jsonl")))?,
            state,
            metadata: child_file(client, id, super::super::super::THREAD_METADATA_FILE)?,
        })
    }
}

impl ProjectRevision {
    pub(super) fn begin(&mut self, creations: &PrivateDirectory) -> Result<()> {
        self.creations = Some(creations.native_facts()?);
        Ok(())
    }

    pub(super) fn len(&self) -> usize {
        self.buckets
            .iter()
            .map(|bucket| 1 + bucket.files.len())
            .sum()
    }

    pub(super) fn bucket(
        &mut self,
        name: &OsStr,
        directory: &PrivateDirectory,
    ) -> Result<&mut Bucket> {
        self.buckets.push(Bucket {
            name: name.to_owned(),
            directory: directory.native_facts()?,
            files: Vec::new(),
        });
        Ok(self.buckets.last_mut().unwrap())
    }

    pub(super) fn verify(
        &self,
        reader: &ProfileWorkspaceLookup,
        page: PageRead<'_>,
        name: &OsStr,
        remaining: &mut u64,
    ) -> Result<()> {
        let projects = page.projects;
        let Some((client, creations)) = open_project_creations(projects, name)? else {
            ensure!(self.creations.is_none(), STALE);
            return Ok(());
        };
        ensure!(Some(creations.native_facts()?) == self.creations, STALE);
        let project = projects.open_entry_handle(name)?.open_child_directory()?;
        for bucket in &self.buckets {
            let directory = creations.open_child(&bucket.name, false)?;
            ensure!(directory.native_facts()? == bucket.directory, STALE);
            for receipt in &bucket.files {
                ensure!(
                    facts(&directory, &receipt.name)? == Some(receipt.file),
                    STALE
                );
                if let Some((thread, previous)) = &receipt.thread {
                    let current = ThreadFiles::read(&project, &client, thread)?;
                    if current == *previous {
                        continue;
                    }
                    // Active turns append history and atomically publish new
                    // sidecars. Recheck only changed, previously visible rows
                    // against the same receipt and the remaining page budget.
                    let workspace = receipt.workspace.context(STALE)?;
                    ensure!(previous.compatible_history(&current), STALE);
                    reader.verify(page.cancel)?;
                    let creation =
                        read_creation_receipt(&directory, &bucket.name, &receipt.name, remaining)?
                            .context(STALE)?;
                    let row = reader
                        .standalone_candidate_in(page, name, &client, creation, remaining, None)?
                        .context(STALE)?;
                    ensure!(
                        row.thread_id == *thread
                            && Sha256::digest(row.workspace_path.as_bytes())[..] == workspace
                            && facts(&directory, &receipt.name)? == Some(receipt.file)
                            && directory.native_facts()? == bucket.directory,
                        STALE
                    );
                }
            }
        }
        Ok(())
    }
}

impl Bucket {
    pub(super) fn receipt(
        &mut self,
        receipts: &PrivateDirectory,
        file: &OsStr,
        projects: &PrivateDirectory,
        name: &OsStr,
        client: &PrivateDirectory,
        receipt: &CreationReceipt,
    ) -> Result<&mut Option<[u8; 32]>> {
        let thread = if standalone_suffix(Path::new(&receipt.workspace)).is_some()
            && kcoder_workspace_resources::managed_worktrees::validate_thread_id(&receipt.thread_id)
                .is_ok()
        {
            let project = projects.open_entry_handle(name)?.open_child_directory()?;
            Some((
                receipt.thread_id.clone(),
                ThreadFiles::read(&project, client, &receipt.thread_id)?,
            ))
        } else {
            None
        };
        self.files.push(Receipt {
            name: file.to_owned(),
            file: facts(receipts, file)?.context(STALE)?,
            thread,
            workspace: None,
        });
        Ok(&mut self.files.last_mut().unwrap().workspace)
    }
}
