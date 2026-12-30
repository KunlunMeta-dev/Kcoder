use super::*;
use std::collections::BTreeSet;

#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
struct Sequence(usize);

impl Entry for Sequence {
    const FILE_STEM: &str = "test-receipt";
    const LEAF_SIZE: usize = 3;

    fn validate_entry(&self, key: &str) -> Result<()> {
        ensure!(key == format!("receipt-{}", self.0), INVALID);
        Ok(())
    }
}

fn restore(bytes: &[u8]) -> Result<Index<Sequence>> {
    let index: Index<Sequence> = serde_json::from_slice(bytes)?;
    index.validate()?;
    Ok(index)
}

#[test]
fn pages_split_recursively_and_an_unpublished_root_does_not_lose_old_receipts() -> Result<()> {
    let root = tempfile::tempdir()?;
    let directory = PrivateDirectory::open_existing(root.path())?;
    let mut index = Index::empty();
    for i in 0..600 {
        let before = serde_json::to_vec(&index)?;
        let key = format!("receipt-{i}");
        index.insert(&directory, key.clone(), Sequence(i))?;
        let old = restore(&before)?;
        assert_eq!(old.len(), i);
        assert_eq!(old.get(&directory, &key)?, None);
        if i % 73 == 0 {
            old.validate_pages(&directory)?;
        }
        if i == 2 {
            assert_eq!(
                serde_json::to_value(&index)?,
                serde_json::json!({
                    "receipt-0": 0, "receipt-1": 1, "receipt-2": 2,
                })
            );
        }
    }
    let mut reopened = restore(&serde_json::to_vec(&index)?)?;
    reopened.validate_pages(&directory)?;
    let mut ids = BTreeSet::new();
    for offset in (0..600).step_by(7) {
        for (key, item) in reopened.window(&directory, offset, 7)? {
            assert!(ids.insert(key.clone()));
            assert_eq!(reopened.get(&directory, &key)?, Some(item));
        }
    }
    assert_eq!(ids.len(), 600);
    assert!(
        reopened
            .insert(&directory, "receipt-4".into(), Sequence(4))
            .is_err()
    );
    assert_eq!(reopened.len(), 600);
    Ok(())
}

#[test]
fn page_corruption_blocks_the_affected_key_and_audit_without_scanning_unrelated_pages() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let directory = PrivateDirectory::open_existing(temp.path())?;
    let mut index = Index::empty();
    for i in 0..120 {
        index.insert(&directory, format!("receipt-{i}"), Sequence(i))?;
    }
    let mut path = Vec::new();
    assert_eq!(
        index.observe(&directory, "receipt-1", &mut path)?,
        Some(Sequence(1))
    );
    assert!((1..=5).contains(&path.len()));
    let page = path.last().unwrap();
    assert!(page.current(&directory)?);
    directory.atomic_replace(OsStr::new(&page.name), b"{}")?;
    assert!(!page.current(&directory)?);
    assert!(index.get(&directory, "receipt-1").is_err());
    assert!(index.validate_pages(&directory).is_err());
    let other = (2..120)
        .find(|n| hash(format!("receipt-{n}").as_bytes())[..1] != hash(b"receipt-1")[..1])
        .unwrap();
    assert_eq!(
        index.get(&directory, &format!("receipt-{other}"))?,
        Some(Sequence(other))
    );
    directory.remove_regular_file(OsStr::new(&page.name))?;
    assert!(index.get(&directory, "receipt-1").is_err());
    assert!(
        index
            .insert(&directory, "receipt-1".into(), Sequence(1))
            .is_err()
    );
    Ok(())
}

#[test]
fn malformed_link_metadata_cannot_name_arbitrary_files_or_overflow_the_total() {
    let link = |n: usize| serde_json::json!({"slot":false, "count":n, "digest":"0".repeat(64)});
    for children in [
        serde_json::json!({"..":link(9)}),
        serde_json::json!({"C":link(9)}),
        serde_json::json!({"0":link(usize::MAX),"a":link(1)}),
        serde_json::json!({"4":link(0)}),
    ] {
        let root = serde_json::json!({"version":2,"children":children});
        assert!(restore(&serde_json::to_vec(&root).unwrap()).is_err());
    }
}
