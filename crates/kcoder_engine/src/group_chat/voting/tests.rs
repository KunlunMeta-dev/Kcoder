//! Private helpers and arithmetic limits that real ballots cannot reach. Behavior through the
//! public API is in `tests/group_chat_voting.rs`.
use super::*;
use kcoder_types::group_chat::DecisionId;

fn option(id: &str) -> DecisionOptionId {
    DecisionOptionId::new(id)
}

fn options(ids: &[&str]) -> Vec<DecisionOptionId> {
    ids.iter().copied().map(option).collect()
}

fn scored(values: &[(&str, u32)]) -> Vec<OptionScore> {
    values
        .iter()
        .map(|(id, score)| OptionScore {
            option_id: option(id),
            score: *score,
        })
        .collect()
}

fn ballot(choice: BallotChoice, reason: &str) -> Ballot {
    Ballot {
        decision_id: DecisionId::new("d"),
        member_id: GroupMemberId::new("m"),
        option_revision: 1,
        ballot_revision: 1,
        choice,
        reason: reason.into(),
    }
}

#[test]
fn points_and_counts_refuse_to_wrap_or_saturate() {
    assert_eq!(add_points(u32::MAX - 1, 1), Ok(u32::MAX));
    assert_eq!(add_points(u32::MAX, 1), Err(VotingError::TallyOverflow));
    assert_eq!(count(u32::MAX as usize), Ok(u32::MAX));
    if usize::BITS > u32::BITS {
        assert_eq!(count(usize::MAX), Err(VotingError::TallyOverflow));
    }
}

#[test]
fn a_ranking_adds_the_number_of_options_it_places_below_each_one() {
    let ids = options(&["a", "b", "c", "d"]);
    let mut totals: Totals<'_> = ids.iter().map(|id| (id, 10)).collect();
    add_ranking(&mut totals, &options(&["c", "a", "d", "b"])).unwrap();
    let values: Vec<_> = ids.iter().map(|id| totals[id]).collect();
    assert_eq!(values, [12, 10, 13, 11]);
}

#[test]
fn a_ranking_that_would_overflow_a_total_is_an_error() {
    let ids = options(&["a", "b"]);
    let mut totals: Totals<'_> = ids.iter().map(|id| (id, u32::MAX)).collect();
    assert_eq!(
        add_ranking(&mut totals, &options(&["a", "b"])),
        Err(VotingError::TallyOverflow)
    );
}

#[test]
fn only_a_unique_top_score_of_two_ranked_ballots_is_suggested() {
    type Scores<'a> = &'a [(&'a str, u32)];
    let cases: &[(Scores<'_>, usize, Option<&str>)] = &[
        (&[("a", 2), ("b", 1)], 3, Some("a")),
        (&[("a", 1), ("b", 2)], 3, Some("b")),
        (&[("a", 2), ("b", 0)], 2, Some("a")),
        (&[("a", 1), ("b", 1)], 2, None),
        (&[("a", 3), ("b", 3), ("c", 0)], 3, None),
        (&[("a", 3), ("b", 3), ("c", 4)], 3, Some("c")),
        (&[("a", 1), ("b", 0)], 1, None),
        (&[("a", 0), ("b", 0)], 0, None),
        (&[], 2, None),
    ];
    for (scores, ranked, expected) in cases {
        assert_eq!(
            suggestion(&scored(scores), *ranked),
            expected.map(option),
            "{scores:?} with {ranked} ranked ballots"
        );
    }
}

#[test]
fn content_checks_classify_each_defect() {
    let ids = options(&["a", "b", "c"]);
    let totals: Totals<'_> = ids.iter().map(|id| (id, 0)).collect();
    let rank = |ranking: &[&str]| BallotChoice::Ranked {
        ranking: options(ranking),
    };
    let cases: &[(BallotChoice, &str, Result<(), VotingError>)] = &[
        (rank(&["a", "b", "c"]), "why", Ok(())),
        (BallotChoice::Abstain {}, "", Ok(())),
        (BallotChoice::Abstain {}, " ", Ok(())),
        (BallotChoice::Abstain {}, "why", Ok(())),
        (
            rank(&["a", "b", "c"]),
            "",
            Err(VotingError::BlankRankedReason),
        ),
        (
            rank(&["a", "b", "c"]),
            " \t\n",
            Err(VotingError::BlankRankedReason),
        ),
        (rank(&[]), "why", Err(VotingError::MissingRankedOption)),
        (
            rank(&["a", "b"]),
            "why",
            Err(VotingError::MissingRankedOption),
        ),
        (
            rank(&["a", "b", "b"]),
            "why",
            Err(VotingError::RepeatedRankedOption),
        ),
        (
            rank(&["a", "b", "c", "a"]),
            "why",
            Err(VotingError::RepeatedRankedOption),
        ),
        (
            rank(&["a", "b", "z"]),
            "why",
            Err(VotingError::UnknownRankedOption),
        ),
        (
            rank(&["a", "b", ""]),
            "why",
            Err(VotingError::UnknownRankedOption),
        ),
    ];
    for (choice, reason, expected) in cases {
        let actual = check_content(&ballot(choice.clone(), reason), &totals);
        assert_eq!(&actual, expected, "reason {reason:?}");
    }
}
