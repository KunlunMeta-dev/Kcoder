//! Read display metadata for Studio-created standalone conversations.
use super::*;
use serde::Deserialize;
use std::{collections::HashSet, fs::Metadata, path::Component, time::UNIX_EPOCH};

#[path = "standalone_check.rs"]
mod check;
pub use check::verified_standalone_thread;
#[path = "standalone_revision.rs"]
mod revision;
use revision::ProjectRevision;

const MAX_PROJECTS_PER_PAGE: usize = 32;
const MAX_RECEIPTS_PER_PROJECT: usize = 32;
const MAX_RECEIPT_NAMES: usize = 1024;
const MAX_STANDALONE_ROWS: usize = MAX_PROJECTS;
const STALE: &str = "THREAD_STANDALONE_CURSOR_STALE";
const INVALID: &str = "THREAD_STANDALONE_METADATA_INVALID";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreationReceipt {
    version: u8,
    workspace: String,
    request_id: String,
    params_hash: String,
    thread_id: String,
    thread: Option<InitialThread>,
    #[serde(default)]
    initial_creation_sha256: Option<String>,
    // Older Studio builds also recorded the first input. These fields are
    // descriptive only and never establish current workspace ownership.
    #[serde(rename = "initial_scope")]
    _initial_scope: Option<InitialScope>,
    #[serde(rename = "initial_input_id")]
    _initial_input_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialScope {
    #[serde(rename = "accountId")]
    _account_id: String,
    #[serde(rename = "targetId")]
    _target_id: String,
    #[serde(rename = "workspaceId")]
    _workspace_id: String,
    #[serde(rename = "organizationId")]
    _organization_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialThread {
    id: String,
    cwd: Option<String>,
    studio_work_mode: Option<String>,
    channel_task_source: Option<serde_json::Value>,
}

struct Candidate {
    project: OsString,
    bucket: OsString,
    file: OsString,
    row: StandaloneThreadSummary,
}

pub(super) struct StandaloneScan {
    search_query: Option<String>,
    names: Vec<OsString>,
    scanned: usize,
    rows: Vec<Candidate>,
    revisions: Vec<Option<ProjectRevision>>,
    watched: usize,
    published: usize,
    issues: u64,
    stamp: SystemTime,
    identity: String,
    born: Instant,
}

impl ProfileWorkspaceLookup {
    pub fn standalone(
        &mut self,
        params: StandaloneThreadListParams,
        cancel: &CancellationToken,
    ) -> Result<StandaloneThreadListResult> {
        let limit = params.limit.unwrap_or(64) as usize;
        let query = params
            .search_query
            .as_deref()
            .map(|s| s.trim().to_lowercase());
        ensure!(
            query.as_deref() != Some(""),
            "THREAD_STANDALONE_PARAMS_INVALID"
        );
        ensure!(
            (1..=64).contains(&limit),
            "THREAD_STANDALONE_PARAMS_INVALID"
        );
        self.verify(cancel)?;
        self.standalone_cursors
            .retain(|_, scan| scan.born.elapsed() < LIFETIME);
        let Some(projects) = self.projects()? else {
            ensure!(params.cursor.is_none(), STALE);
            return Ok(page_result(Vec::new(), 0, 0, None));
        };
        let mut scan = if let Some(token) = params.cursor {
            let scan = self.standalone_cursors.remove(&token).context(STALE)?;
            ensure!(query == scan.search_query, STALE);
            scan.verify(&projects)?;
            scan
        } else {
            ensure!(
                self.standalone_cursors.len() < MAX_SNAPSHOTS,
                "THREAD_STANDALONE_CAPACITY"
            );
            let identity = projects.directory_identity()?;
            let stamp = projects.directory_metadata()?.modified()?;
            let mut names = Vec::new();
            let inventory = projects.visit_entry_names_bounded(MAX_PROJECTS, |name| {
                if could_store_standalone(name) {
                    names.push(name.to_owned());
                }
                Ok(())
            });
            if inventory
                .as_ref()
                .is_err_and(PrivateDirectory::is_entry_budget_exhausted)
            {
                return Ok(page_result(Vec::new(), 1, 0, None));
            }
            inventory?;
            ensure!(projects.directory_metadata()?.modified()? == stamp, STALE);
            names.sort();
            StandaloneScan {
                search_query: query,
                names,
                scanned: 0,
                rows: Vec::new(),
                revisions: Vec::new(),
                watched: 0,
                published: 0,
                issues: 0,
                stamp,
                identity,
                born: Instant::now(),
            }
        };
        let addresses = WorkspaceIdentity::observe_addresses(&self.profile)?;
        let page = PageRead {
            projects: &projects,
            addresses: &addresses,
            cancel,
        };
        let mut remaining = MAX_PAGE_BYTES;
        let mut scanned_projects = 0;
        let prior = scan.scanned;
        if scan.scanned < scan.names.len() {
            let end = (scan.scanned + limit.min(MAX_PROJECTS_PER_PAGE)).min(scan.names.len());
            scanned_projects = (end - scan.scanned) as u32;
            for name in &scan.names[scan.scanned..end] {
                self.verify(cancel)?;
                let mut revision = ProjectRevision::default();
                let found = self.standalone_project(page, name, &mut remaining, &mut revision);
                self.verify(cancel)?;
                match found {
                    Ok((rows, issues)) => {
                        scan.watched += revision.len();
                        ensure!(scan.watched <= revision::MAX_OBSERVATIONS, STALE);
                        scan.revisions.push(Some(revision));
                        scan.issues = scan.issues.saturating_add(issues);
                        if scan.rows.len() + rows.len() > MAX_STANDALONE_ROWS {
                            scan.issues = scan.issues.saturating_add(1);
                            self.verify_standalone_page(page, &scan)?;
                            return Ok(page_result(
                                Vec::new(),
                                scan.issues,
                                scanned_projects,
                                None,
                            ));
                        }
                        scan.rows.extend(rows);
                    }
                    Err(_) => {
                        scan.revisions.push(None);
                        scan.issues = scan.issues.saturating_add(1);
                    }
                }
            }
            scan.scanned = end;
            if scan.scanned == scan.names.len() {
                scan.remove_ambiguous();
                scan.rows.sort_by(|a, b| {
                    b.row
                        .updated_at_ms
                        .cmp(&a.row.updated_at_ms)
                        .then(a.row.thread_id.cmp(&b.row.thread_id))
                });
            }
        }
        let mut items = Vec::new();
        if scan.scanned == scan.names.len() {
            // Up to eight verified heads (4 MiB) per search page. Empty
            // pages retain a cursor so no client needs one process per chat.
            let publish_limit = if scan.search_query.is_some() {
                limit.min(8)
            } else {
                limit
            };
            let end = (scan.published + publish_limit).min(scan.rows.len());
            for candidate in &scan.rows[scan.published..end] {
                if remaining < MAX_METADATA_BYTES + 3 * super::super::MAX_THREAD_METADATA_BYTES {
                    break;
                }
                self.verify(cancel)?;
                let current = self.standalone_candidate(
                    page,
                    candidate,
                    &mut remaining,
                    scan.search_query.as_deref(),
                );
                self.verify(cancel)?;
                match current {
                    Ok(Some(row))
                        if row.thread_id == candidate.row.thread_id
                            && row.workspace_path == candidate.row.workspace_path =>
                    {
                        items.push(row)
                    }
                    Ok(None) => {}
                    _ => scan.issues = scan.issues.saturating_add(1),
                }
                scan.published += 1;
            }
        }
        // Check the previous scan prefix before publishing the first rows.
        // If publication itself spans pages, check again before completing.
        if prior > 0
            && scan.scanned == scan.names.len()
            && (scanned_projects > 0 || scan.published == scan.rows.len())
        {
            for (name, revision) in scan.names.iter().zip(&scan.revisions).take(prior) {
                ensure!(
                    !cancel.is_cancelled() && scan.born.elapsed() < LIFETIME,
                    STALE
                );
                if let Some(revision) = revision {
                    revision
                        .verify(self, page, name, &mut remaining)
                        .context(STALE)?;
                }
            }
        }
        self.verify_standalone_page(page, &scan)?;
        let issues = scan.issues;
        let next = if scan.scanned < scan.names.len() || scan.published < scan.rows.len() {
            let token = uuid::Uuid::new_v4().to_string();
            self.standalone_cursors.insert(token.clone(), scan);
            Some(token)
        } else {
            None
        };
        Ok(page_result(items, issues, scanned_projects, next))
    }

    fn verify_standalone_page(&self, page: PageRead<'_>, scan: &StandaloneScan) -> Result<()> {
        let PageRead {
            projects,
            addresses,
            cancel,
        } = page;
        self.verify(cancel)?;
        addresses.verify(&self.profile)?;
        scan.verify(projects)?;
        scan.verify(&self.projects()?.context(STALE)?)
    }

    fn standalone_project(
        &self,
        page: PageRead<'_>,
        name: &OsStr,
        remaining: &mut u64,
        revision: &mut ProjectRevision,
    ) -> Result<(Vec<Candidate>, u64)> {
        let PageRead {
            projects, cancel, ..
        } = page;
        let Some((client, creations)) = open_project_creations(projects, name)? else {
            return Ok((Vec::new(), 0));
        };
        revision.begin(&creations)?;
        let mut rows = Vec::new();
        let mut issues = 0_u64;
        let mut files_seen = 0_usize;
        creations.visit_entry_names_bounded(MAX_RECEIPTS_PER_PROJECT, |bucket| {
            self.verify(cancel)?;
            if !bucket.to_str().is_some_and(valid_sha) {
                return Ok(());
            }
            let receipts = creations.open_child(bucket, false)?;
            verify_lookup_directory(&receipts)?;
            let observed = revision.bucket(bucket, &receipts)?;
            let mut conventional_workspace = false;
            let scanned = receipts.visit_entry_names_bounded(MAX_RECEIPT_NAMES, |file| {
                self.verify(cancel)?;
                if !file
                    .to_str()
                    .and_then(|s| s.strip_suffix(".json"))
                    .is_some_and(valid_sha)
                {
                    return Ok(());
                }
                let receipt = match read_creation_receipt(&receipts, bucket, file, remaining) {
                    Ok(Some(receipt)) => receipt,
                    Ok(None) => return Ok(()),
                    Err(_) => {
                        issues = issues.saturating_add(1);
                        return Ok(());
                    }
                };
                let binding =
                    observed.receipt(&receipts, file, projects, name, &client, &receipt)?;
                if standalone_suffix(Path::new(&receipt.workspace)).is_none() {
                    // The bucket hash binds every receipt here to the same
                    // workspace. Its history and other requests are immaterial.
                    conventional_workspace = true;
                    anyhow::bail!("standalone scan left a conventional workspace");
                }
                files_seen += 1;
                ensure!(
                    files_seen <= MAX_RECEIPTS_PER_PROJECT,
                    "THREAD_STANDALONE_PROJECT_LIMIT"
                );
                let candidate =
                    self.standalone_candidate_in(page, name, &client, receipt, remaining, None);
                self.verify(cancel)?;
                match candidate {
                    Ok(Some(row)) => {
                        *binding = Some(Sha256::digest(row.workspace_path.as_bytes()).into());
                        rows.push(Candidate {
                            project: name.to_owned(),
                            bucket: bucket.to_owned(),
                            file: file.to_owned(),
                            row,
                        });
                    }
                    Ok(None) => {}
                    Err(_) => issues = issues.saturating_add(1),
                }
                Ok(())
            });
            if !conventional_workspace {
                scanned?;
            }
            Ok(())
        })?;
        Ok((rows, issues))
    }

    fn standalone_candidate(
        &self,
        page: PageRead<'_>,
        candidate: &Candidate,
        remaining: &mut u64,
        query: Option<&str>,
    ) -> Result<Option<StandaloneThreadSummary>> {
        let Candidate {
            project: name,
            bucket,
            file,
            ..
        } = candidate;
        let projects = page.projects;
        let Some((client, creations)) = open_project_creations(projects, name)? else {
            return Ok(None);
        };
        let receipts = match creations.open_child(bucket, false) {
            Ok(receipts) => receipts,
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(error),
        };
        verify_lookup_directory(&receipts)?;
        let Some(receipt) = read_creation_receipt(&receipts, bucket, file, remaining)? else {
            return Ok(None);
        };
        self.standalone_candidate_in(page, name, &client, receipt, remaining, query)
    }

    fn standalone_candidate_in(
        &self,
        page: PageRead<'_>,
        name: &OsStr,
        client: &PrivateDirectory,
        receipt: CreationReceipt,
        remaining: &mut u64,
        query: Option<&str>,
    ) -> Result<Option<StandaloneThreadSummary>> {
        let PageRead {
            projects,
            addresses,
            ..
        } = page;
        let Some(suffix) = standalone_suffix(Path::new(&receipt.workspace)) else {
            return Ok(None);
        };
        if request_suffix(&receipt.request_id).as_deref() != Some(suffix) {
            return Ok(None);
        }
        let Some(thread) = receipt.thread else {
            return Ok(None);
        };
        if thread.channel_task_source.is_some()
            || !matches!(
                thread.studio_work_mode.as_deref(),
                Some("kcoder" | "kworker")
            )
        {
            return Ok(None);
        }
        ensure!(
            thread.id == receipt.thread_id
                && thread
                    .cwd
                    .as_deref()
                    .is_some_and(|cwd| super::super::same_workspace_form(cwd, &receipt.workspace)),
            INVALID
        );
        let thread_id = receipt.thread_id;
        kcoder_workspace_resources::managed_worktrees::validate_thread_id(&thread_id)?;
        let hint = self.project_hint(page, name, &thread_id, remaining, false);
        let Some(hint) = (match hint {
            Ok(path) => path,
            Err(error) if error.to_string() == "THREAD_WORKSPACE_LOOKUP_VISIBILITY_RESTRICTED" => {
                None
            }
            Err(error) => return Err(error),
        }) else {
            return Ok(None);
        };
        let workspace_path = hint.path;
        let expected_workspace = match addresses
            .lookup(&self.profile, Path::new(&receipt.workspace))?
        {
            Some(
                WorkspaceAddressLookup::Current(location) | WorkspaceAddressLookup::Moved(location),
            ) => {
                location.verify(&self.profile)?;
                location.workspace_path().to_path_buf()
            }
            None => PathBuf::from(&receipt.workspace),
        };
        let expected_workspace = expected_workspace.to_str().context(INVALID)?;
        ensure!(
            super::super::same_workspace_form(&workspace_path, expected_workspace),
            INVALID
        );
        // A workspace moved to a regular project must not reappear as an independent chat.
        if standalone_suffix(Path::new(&workspace_path)).is_none() {
            return Ok(None);
        }
        let session = client.open_child(OsStr::new(&thread_id), false)?;
        session.verify_private_directory()?;
        let (bytes, stat) = read_metadata(
            &session,
            OsStr::new(super::super::THREAD_METADATA_FILE),
            remaining,
        )?;
        let metadata: super::super::ThreadClientMetadata = serde_json::from_slice(&bytes)?;
        ensure!(
            metadata.version == 1
                && metadata.thread_id == thread_id
                && (super::super::same_workspace_form(&metadata.workspace, &receipt.workspace)
                    || super::super::same_workspace_form(&metadata.workspace, &workspace_path))
                && metadata
                    .fields
                    .get("permissionModeAtCreation")
                    .and_then(|v| v.as_deref())
                    .and_then(kcoder_config::PermissionMode::parse)
                    .is_some(),
            INVALID
        );
        // A parented session is subordinate even if its directory name matches.
        if metadata.fields.get("parent").is_some_and(Option::is_some) {
            return Ok(None);
        }
        let project = projects.open_entry_handle(name)?.open_child_directory()?;
        verify_lookup_directory(&project)?;
        let history = match project
            .open_single_link_regular_file(OsStr::new(&format!("{thread_id}.jsonl")))
        {
            Ok(history) => history,
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(error),
        };
        kcoder_config::PortableLeaseIdentity::from_private_regular_handle(&history)?;
        let history_time = modified_ms(&history.metadata()?);
        if let Some(needle) = query
            && (metadata
                .fields
                .get("archivedAt")
                .is_some_and(Option::is_some)
                || !kcoder_state::transcript_head_matches(&history, needle)?)
        {
            return Ok(None);
        }
        let value = |name: &str, max| -> Result<Option<String>> {
            let value = metadata.fields.get(name).and_then(|value| value.as_ref());
            if let Some(value) = value {
                super::super::validate_plain_metadata_text(name, value, max)?;
            }
            Ok(value.cloned())
        };
        let updated_at_ms = metadata
            .updated_at
            .parse()
            .ok()
            .filter(|time: &u64| *time > 0)
            .unwrap_or_else(|| modified_ms(&stat))
            .max(history_time);
        Ok(Some(StandaloneThreadSummary {
            thread_id,
            workspace_path,
            title: value("title", 200)?,
            updated_at_ms,
            archived_at: value("archivedAt", 128)?,
        }))
    }
}

#[cfg(test)]
#[path = "standalone_tests.rs"]
mod tests;

impl StandaloneScan {
    fn verify(&self, projects: &PrivateDirectory) -> Result<()> {
        verify_lookup_directory(projects)?;
        ensure!(
            self.born.elapsed() < LIFETIME
                && projects.directory_identity()? == self.identity
                && projects.directory_metadata()?.modified()? == self.stamp,
            STALE
        );
        Ok(())
    }

    fn remove_ambiguous(&mut self) {
        let duplicates = |key: fn(&Candidate) -> &str| {
            let mut known = HashSet::new();
            let mut duplicates = HashSet::new();
            for item in &self.rows {
                let value = key(item);
                if !known.insert(value) {
                    duplicates.insert(value.to_owned());
                }
            }
            duplicates
        };
        let threads = duplicates(|row| &row.row.thread_id);
        let paths = duplicates(|row| &row.row.workspace_path);
        self.issues = self
            .issues
            .saturating_add((threads.len() + paths.len()) as u64);
        self.rows.retain(|item| {
            !threads.contains(&item.row.thread_id) && !paths.contains(&item.row.workspace_path)
        });
    }
}

fn open_project_creations(
    projects: &PrivateDirectory,
    name: &OsStr,
) -> Result<Option<(PrivateDirectory, PrivateDirectory)>> {
    let entry = projects.open_entry_handle(name)?;
    if entry.metadata().is_file() {
        return Ok(None);
    }
    let project = entry.open_child_directory()?;
    let client = match project.open_child(OsStr::new("client-sessions"), false) {
        Ok(path) => path,
        Err(error) if missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let creations = match client.open_child(OsStr::new("thread-creations"), false) {
        Ok(path) => path,
        Err(error) if missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    verify_lookup_directory(&project)?;
    verify_lookup_directory(&client)?;
    verify_lookup_directory(&creations)?;
    Ok(Some((client, creations)))
}

fn could_store_standalone(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    // Current project keys sanitize separators and truncate after 200 ASCII
    // bytes. Untruncated legacy keys replace separators with underscores.
    // A truncated key can hide the generated suffix, so inspect its receipts.
    let name = name.to_ascii_lowercase();
    name.len() >= 200 || name.contains("documents-kcoder-") || name.contains("documents_kcoder_")
}

fn read_creation_receipt(
    receipts: &PrivateDirectory,
    bucket: &OsStr,
    file: &OsStr,
    remaining: &mut u64,
) -> Result<Option<CreationReceipt>> {
    let (value, _) = match read_metadata(receipts, file, remaining) {
        Ok(value) => value,
        Err(error) if missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    parse_creation_receipt(&value, bucket, file).map(Some)
}

fn parse_creation_receipt(value: &[u8], bucket: &OsStr, file: &OsStr) -> Result<CreationReceipt> {
    let receipt: CreationReceipt = serde_json::from_slice(value)?;
    ensure!(
        receipt.version == 1
            && Path::new(&receipt.workspace).is_absolute()
            && receipt.request_id.len() <= 1024
            && !receipt.request_id.trim().is_empty()
            && valid_sha(&receipt.params_hash)
            && receipt
                .initial_creation_sha256
                .as_deref()
                .is_none_or(valid_sha)
            && bucket == OsStr::new(&hash(&receipt.workspace))
            && file == OsStr::new(&format!("{}.json", hash(&receipt.request_id))),
        INVALID
    );
    Ok(receipt)
}

fn read_metadata(
    directory: &PrivateDirectory,
    name: &OsStr,
    remaining: &mut u64,
) -> Result<(Vec<u8>, Metadata)> {
    let (bytes, stat, _) = read_metadata_file(directory, name, remaining)?;
    Ok((bytes, stat))
}

fn standalone_suffix(path: &Path) -> Option<&str> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| component == Component::ParentDir)
    {
        return None;
    }
    let mut tail = path.components().rev();
    let Component::Normal(slug) = tail.next()? else {
        return None;
    };
    let Component::Normal(date) = tail.next()? else {
        return None;
    };
    let Component::Normal(app) = tail.next()? else {
        return None;
    };
    let Component::Normal(documents) = tail.next()? else {
        return None;
    };
    if !workspace_component(app, "KCoder")
        || !workspace_component(documents, "Documents")
        || !valid_date(date.to_str()?)
    {
        return None;
    }
    let (slug, suffix) = slug.to_str()?.rsplit_once('-')?;
    if slug.is_empty()
        || slug.len() > 20
        || slug.starts_with('-')
        || slug.ends_with('-')
        || !slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        || suffix.len() != 8
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    {
        return None;
    }
    Some(suffix)
}

fn workspace_component(value: &OsStr, expected: &str) -> bool {
    if cfg!(windows) {
        value
            .to_str()
            .is_some_and(|value| value.eq_ignore_ascii_case(expected))
    } else {
        value == expected
    }
}

fn valid_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, byte)| i == 4 || i == 7 || byte.is_ascii_digit())
    {
        return false;
    }
    let year = date[..4].parse::<u32>().unwrap_or(0);
    let month = date[5..7].parse::<u32>().unwrap_or(0);
    let day = date[8..].parse::<u32>().unwrap_or(0);
    let days = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => 0,
    };
    year > 0 && (1..=days).contains(&day)
}

fn request_suffix(request: &str) -> Option<String> {
    let tail = request
        .bytes()
        .rev()
        .filter(u8::is_ascii_alphanumeric)
        .take(8)
        .collect::<Vec<_>>();
    (tail.len() == 8).then(|| {
        tail.into_iter()
            .rev()
            .map(|byte| byte.to_ascii_lowercase() as char)
            .collect()
    })
}

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn valid_sha(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn modified_ms(stat: &Metadata) -> u64 {
    stat.modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .and_then(|value| u64::try_from(value.as_millis()).ok())
        .unwrap_or(0)
}

fn page_result(
    items: Vec<StandaloneThreadSummary>,
    issue_count: u64,
    scanned_projects: u32,
    next_cursor: Option<String>,
) -> StandaloneThreadListResult {
    StandaloneThreadListResult {
        items,
        issue_count,
        scanned_projects,
        completeness: if issue_count == 0 && next_cursor.is_none() {
            ThreadWorkspaceLookupCompleteness::Complete
        } else {
            ThreadWorkspaceLookupCompleteness::Partial
        },
        next_cursor,
    }
}
