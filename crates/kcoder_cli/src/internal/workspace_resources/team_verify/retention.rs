//! Prepare a two-parent commit away from the source repository. The caller
//! must journal the exact commit and authorize the owner before consuming it.
//! Partial writes are never retried or reset over a user's edits.
use super::*;

#[derive(Clone)]
pub struct RetentionSpec {
    pub names: [String; 3],
    pub commits: [String; 3],
    pub tree: String,
    pub candidate: String,
    pub test: String,
}

pub struct PreparedRetention {
    spec: RetentionSpec,
    target: LocalGit,
    before: Snapshot,
    commit: String,
    pack: Vec<u8>,
}

impl RetentionSpec {
    /// The worktree record belongs to the workspace that created it. Only
    /// consider a regular linked worktree of a non-bare primary checkout.
    pub async fn primary_checkout(&self, repo: &Path) -> Result<PathBuf> {
        self.validate()?;
        ensure!(
            repo.join(".git").symlink_metadata()?.is_file(),
            "team_retention_not_linked"
        );
        let git = LocalGit {
            cwd: dunce::canonicalize(repo)?,
            objects: None,
        };
        let (identity, objects) = git.source_identity().await?;
        let common = objects.parent().context("team_retention_not_linked")?;
        ensure!(common.ends_with(".git"), "team_retention_not_linked");
        let main = common.parent().context("team_retention_not_linked")?;
        let primary = LocalGit {
            cwd: main.to_owned(),
            objects: None,
        };
        ensure!(
            primary.cwd != git.cwd && primary.source_identity().await?.0 == identity,
            "team_retention_not_linked"
        );
        Ok(primary.cwd)
    }

    pub fn runner_identity(&self, repo: &Path, node: &Path) -> Result<String> {
        Ok(digest(&serde_json::to_vec(&(
            &self.test,
            runner(repo, Some(node))?,
            digest(REPORTER.as_bytes()),
        ))?))
    }

    fn refs(&self) -> [&str; 3] {
        self.names.each_ref().map(String::as_str)
    }

    fn validate(&self) -> Result<()> {
        let [name, left, right] = self.refs();
        ensure!(
            name.strip_prefix("kcoder/integration/")
                .is_some_and(|s| !s.is_empty())
                && name != left
                && name != right
                && left != right
                && self.commits.iter().all(|id| valid_git_object_id(id))
                && valid_git_object_id(&self.tree)
                && self.candidate.len() == 64
                && self.candidate.bytes().all(|b| b.is_ascii_hexdigit()),
            "team_retention_invalid"
        );
        Ok(())
    }

    async fn checkout(&self, repo: &Path, expected: &str) -> Result<()> {
        self.validate()?;
        let git = LocalGit {
            cwd: dunce::canonicalize(repo)?,
            objects: None,
        };
        ensure!(
            git.cwd == repo && repo.join(".git").symlink_metadata()?.is_file(),
            "team_retention_not_linked"
        );
        let checkout = inspect_checkout(repo, repo, &self.candidate).await?;
        let reference = format!("refs/heads/{}", self.names[0]);
        ensure!(
            !checkout.dirty
                && checkout.branch == self.names[0]
                && checkout.head == expected
                && git
                    .text(&["symbolic-ref", "-q", "--no-recurse", "HEAD"])
                    .await?
                    == reference
                && git
                    .execute(&["symbolic-ref", "-q", &reference])
                    .await?
                    .status
                    .code()
                    == Some(1),
            "team_retention_changed"
        );
        // Ignored files, unfinished user operations and index flags can all
        // make an apparently clean checkout unsafe to advance.
        ensure!(
            git.text(&[
                "status",
                "--porcelain=v1",
                "--ignored",
                "--untracked-files=all",
                "--ignore-submodules=all"
            ])
            .await?
            .is_empty()
                && git
                    .text(&["ls-files", "-v", "-z"])
                    .await?
                    .split_terminator('\0')
                    .all(|entry| entry.starts_with("H ")),
            "team_retention_dirty"
        );
        let git_dir = PathBuf::from(git.text(&["rev-parse", "--absolute-git-dir"]).await?);
        let (_, objects) = git.source_identity().await?;
        ensure!(
            git_dir.parent() == Some(objects.with_file_name("worktrees").as_path())
                && dunce::canonicalize(&git_dir)? == git_dir,
            "team_retention_not_linked"
        );
        for marker in [
            "MERGE_HEAD",
            "REVERT_HEAD",
            "CHERRY_PICK_HEAD",
            "BISECT_START",
            "rebase-apply",
            "rebase-merge",
            "sequencer",
            "index.lock",
            "HEAD.lock",
        ] {
            ensure!(!git_dir.join(marker).try_exists()?, "team_retention_busy");
        }
        Ok(())
    }

    pub async fn verify_kept(&self, repo: &Path, commit: &str) -> Result<()> {
        ensure!(valid_git_object_id(commit), "team_retention_invalid");
        self.checkout(repo, commit).await?;
        let git = LocalGit {
            cwd: repo.to_owned(),
            objects: None,
        };
        let current = git.tips(self.refs()).await?;
        ensure!(
            current[0] == commit
                && current[1..] == self.commits[1..]
                && git.text(&["rev-parse", "--verify", "HEAD^{tree}"]).await? == self.tree
                && git
                    .text(&["rev-list", "--parents", "-n", "1", "HEAD"])
                    .await?
                    == format!("{} {} {}", commit, self.commits[1], self.commits[2]),
            "team_retention_changed"
        );
        Ok(())
    }

    pub async fn prepare(&self, repo: &Path) -> Result<PreparedRetention> {
        self.checkout(repo, &self.commits[0]).await?;
        let target = LocalGit {
            cwd: repo.to_owned(),
            objects: None,
        };
        let before = target.snapshot(self.refs()).await?;
        ensure!(before.tips == self.commits, "team_retention_changed");
        let private = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .prefix("kcoder-retain-")
            .tempdir_in("/tmp")?;
        let git = LocalGit {
            cwd: private.path().to_owned(),
            objects: Some(before.objects.clone()),
        };
        let [base, left, right] = self.commits.each_ref().map(String::as_str);
        let format = if base.len() == 64 {
            "--object-format=sha256"
        } else {
            "--object-format=sha1"
        };
        git.text(&["init", format, "-q"]).await?;
        ensure!(
            git.text(&["merge-base", "--all", left, right]).await? == base
                && git
                    .text(&["merge-tree", "--write-tree", "--no-messages", left, right])
                    .await?
                    == self.tree,
            "team_retention_changed"
        );
        git.validate_tree(base, &self.test).await?;
        git.validate_tree(&self.tree, &self.test).await?;
        let subject = format!("KCoder local integration {}", self.candidate);
        let commit = git
            .text(&[
                "-c",
                "user.name=KCoder",
                "-c",
                "user.email=kcoder@localhost.invalid",
                "commit-tree",
                &self.tree,
                "-p",
                left,
                "-p",
                right,
                "-m",
                &subject,
            ])
            .await?;
        ensure!(valid_git_object_id(&commit), "team_retention_invalid");
        // The pack contains only objects introduced by this merge. No remote
        // or local transport, working-directory files or branch updates.
        let revisions = format!("{commit}\n^{left}\n^{right}\n");
        let mut pack = git.command(&[
            "pack-objects",
            "--stdout",
            "--revs",
            "--no-reuse-delta",
            "--window=0",
        ]);
        let out = run_input(&mut pack, Some(revisions.as_bytes())).await?;
        ensure!(
            out.status.success()
                && out.stdout.starts_with(b"PACK")
                && out.stdout.len() < OUTPUT_LIMIT,
            "team_retention_pack"
        );
        private
            .close()
            .context("verification_cleanup_unconfirmed")?;
        Ok(PreparedRetention {
            spec: self.clone(),
            target,
            before,
            commit,
            pack: out.stdout,
        })
    }
}

impl PreparedRetention {
    pub fn commit(&self) -> &str {
        &self.commit
    }

    async fn verify(&self) -> Result<()> {
        let repo = &self.target.cwd;
        ensure!(
            self.target.source_identity().await?
                == (self.before.common.clone(), self.before.objects.clone())
                && PrivateDirectory::open_existing(repo)?.directory_identity()? == self.before.root
                && PrivateDirectory::open_existing(&self.before.objects)?.directory_identity()?
                    == self.before.store
                && self.target.tips(self.spec.refs()).await? == self.before.tips
                && self
                    .target
                    .text(&["symbolic-ref", "--no-recurse", "HEAD"])
                    .await?
                    == format!("refs/heads/{}", self.spec.names[0]),
            "team_retention_changed"
        );
        Ok(())
    }

    pub async fn write(self, authorized: impl Fn() -> Result<()> + Send + Sync) -> Result<()> {
        let repo = &self.target.cwd;
        let _lease = GitWriteLease::reserve(
            repo,
            &self.before.root,
            &self.before.common,
            &self.spec.refs(),
        )?;
        self.verify().await?;
        self.spec.checkout(repo, &self.before.tips[0]).await?;
        authorized()?;
        let mut upload = self.target.command(&["unpack-objects", "-q", "--strict"]);
        ensure!(
            run_input(&mut upload, Some(&self.pack))
                .await?
                .status
                .success(),
            "team_retention_import"
        );
        let expected = &self.before.tips[0];
        let next = &self.commit;
        self.verify().await?;
        self.spec.checkout(repo, expected).await?;
        authorized()?;
        // A two-tree read preserves unrelated edits. Never force the checkout,
        // use an implicit HEAD destination or attempt recovery by overwriting it.
        self.target
            .text(&["read-tree", "-m", "-u", expected, next])
            .await?;
        self.verify().await?;
        authorized()?;
        let name = format!("refs/heads/{}", self.spec.names[0]);
        self.target
            .text(&["update-ref", "--no-deref", &name, next, expected])
            .await?;
        self.spec.verify_kept(repo, next).await
    }
}
