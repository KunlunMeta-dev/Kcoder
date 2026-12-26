//! The tally through its exported API. Arithmetic limits that real ballots cannot reach are in
//! `src/group_chat/voting/tests.rs`. Results here are built into real Types reveals, and the
//! frozen-roster case folds real rows through `GroupProjection`. The last section compares every
//! small vote against a pairwise oracle that shares no scoring code with the implementation.

use kcoder_engine::group_chat::voting::*;
use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[path = "../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;

use fixtures::*;

const DECISION: &str = "d1";
const OPTION_REVISION: u32 = 2;
const BALLOT_REVISION: u32 = 3;
const REASON: &str = "private-reason-机密";

fn selection(provider: &str, model: &str) -> GroupModelSelection {
    GroupModelSelection {
        provider: provider.into(),
        model: model.into(),
    }
}

fn ballot(who: &str, choice: BallotChoice, reason: &str) -> Ballot {
    Ballot {
        decision_id: decision_id(DECISION),
        member_id: member(who),
        option_revision: OPTION_REVISION,
        ballot_revision: BALLOT_REVISION,
        choice,
        reason: reason.into(),
    }
}

fn ranked(who: &str, ranking: &[&str]) -> Ballot {
    let ranking = ranking.iter().copied().map(option_id).collect();
    ballot(who, BallotChoice::Ranked { ranking }, REASON)
}

fn abstained(who: &str) -> Ballot {
    ballot(who, BallotChoice::Abstain {}, "")
}

/// One decision's inputs, valid until a test breaks them.
#[derive(Clone)]
struct Vote {
    pin: DecisionRevisionRef,
    ballot_revision: u32,
    decision: DecisionDraft,
    roster: Vec<FrozenVoter>,
    ballots: Vec<Ballot>,
}

impl Vote {
    /// Each voter starts on a selection of its own.
    fn new(options: &[&str], voters: &[&str]) -> Self {
        Self {
            pin: revision_ref(DECISION, OPTION_REVISION),
            ballot_revision: BALLOT_REVISION,
            decision: draft(DECISION, OPTION_REVISION, options),
            roster: voters
                .iter()
                .map(|who| FrozenVoter {
                    member_id: member(who),
                    model_selection: model(who),
                })
                .collect(),
            ballots: Vec::new(),
        }
    }

    fn casting(mut self, ballots: Vec<Ballot>) -> Self {
        self.ballots = ballots;
        self
    }

    fn on_models(mut self, selections: &[GroupModelSelection]) -> Self {
        for (voter, selection) in self.roster.iter_mut().zip(selections) {
            voter.model_selection = selection.clone();
        }
        self
    }

    fn tally(&self) -> Result<Tally, VotingError> {
        let ballots: Vec<&Ballot> = self.ballots.iter().collect();
        tally_decision(&DecisionTallyInput {
            revision: &self.pin,
            ballot_revision: self.ballot_revision,
            decision: &self.decision,
            roster: &self.roster,
            ballots: &ballots,
        })
    }

    /// The Types reveal a coordinator would build from this vote.
    fn revealed_as(&self, tally: Tally) -> BallotsRevealed {
        BallotsRevealed {
            ballot_revision: self.ballot_revision,
            eligible_members: self
                .roster
                .iter()
                .map(|voter| voter.member_id.clone())
                .collect(),
            decisions: vec![DecisionReveal {
                decision_id: self.pin.decision_id.clone(),
                option_revision: self.pin.option_revision,
                ballots: self
                    .ballots
                    .iter()
                    .map(|ballot| RevealedBallot {
                        ballot_ref: SealedBallotRef::new(format!(
                            "ref-{}",
                            ballot.member_id.as_str()
                        )),
                        ballot: ballot.clone(),
                    })
                    .collect(),
                tally,
            }],
        }
    }
}

fn scores(tally: &Tally) -> Vec<(&str, u32)> {
    tally
        .scores
        .iter()
        .map(|score| (score.option_id.as_str(), score.score))
        .collect()
}

fn suggested(tally: &Tally) -> Option<&str> {
    tally.suggested.as_ref().map(DecisionOptionId::as_str)
}

fn counts(tally: &Tally) -> [u32; 4] {
    [
        tally.valid_ballots,
        tally.abstained,
        tally.no_response,
        tally.distinct_models,
    ]
}

// Scoring.

#[test]
fn two_options_are_a_simple_majority() {
    let tally = Vote::new(&["a", "b"], &["m1", "m2", "m3"])
        .casting(vec![
            ranked("m1", &["b", "a"]),
            ranked("m2", &["a", "b"]),
            ranked("m3", &["b", "a"]),
        ])
        .tally()
        .unwrap();
    assert_eq!(tally.method, TallyMethod::SimpleMajority);
    assert_eq!(scores(&tally), [("a", 1), ("b", 2)]);
    assert_eq!(suggested(&tally), Some("b"));
    assert_eq!(counts(&tally), [3, 0, 0, 3]);
}

#[test]
fn the_plan_example_scores_three_four_two() {
    let tally = Vote::new(&["A", "B", "C"], &["m1", "m2", "m3"])
        .casting(vec![
            ranked("m1", &["A", "B", "C"]),
            ranked("m2", &["B", "A", "C"]),
            ranked("m3", &["C", "B", "A"]),
        ])
        .tally()
        .unwrap();
    assert_eq!(tally.method, TallyMethod::Borda);
    assert_eq!(scores(&tally), [("A", 3), ("B", 4), ("C", 2)]);
    assert_eq!(suggested(&tally), Some("B"));
}

#[test]
fn scores_keep_the_option_order_of_the_decision() {
    let tally = Vote::new(&["z", "m", "a"], &["m1", "m2"])
        .casting(vec![
            ranked("m1", &["a", "m", "z"]),
            ranked("m2", &["a", "z", "m"]),
        ])
        .tally()
        .unwrap();
    assert_eq!(scores(&tally), [("z", 1), ("m", 1), ("a", 4)]);
    assert_eq!(suggested(&tally), Some("a"));
}

#[test]
fn only_a_unique_top_score_with_two_ranked_ballots_suggests() {
    type Case<'a> = (&'a str, &'a [&'a str], Vec<Ballot>, Option<&'a str>);
    let ab: &[&str] = &["a", "b"];
    let abc: &[&str] = &["a", "b", "c"];
    let cases: Vec<Case<'_>> = vec![
        (
            "two-way tie",
            ab,
            vec![ranked("m1", &["a", "b"]), ranked("m2", &["b", "a"])],
            None,
        ),
        (
            "Borda tie at the top",
            abc,
            vec![
                ranked("m1", &["a", "b", "c"]),
                ranked("m2", &["b", "a", "c"]),
            ],
            None,
        ),
        (
            "three-way cycle",
            abc,
            vec![
                ranked("m1", &["a", "b", "c"]),
                ranked("m2", &["b", "c", "a"]),
                ranked("m3", &["c", "a", "b"]),
            ],
            None,
        ),
        (
            "a tie below the top still suggests",
            abc,
            vec![
                ranked("m1", &["a", "b", "c"]),
                ranked("m2", &["a", "c", "b"]),
            ],
            Some("a"),
        ),
        (
            "one ranked ballot",
            ab,
            vec![ranked("m1", &["a", "b"]), abstained("m2")],
            None,
        ),
        (
            "two ranked and an abstention",
            ab,
            vec![
                ranked("m1", &["a", "b"]),
                ranked("m2", &["a", "b"]),
                abstained("m3"),
            ],
            Some("a"),
        ),
        (
            "all abstain",
            ab,
            vec![abstained("m1"), abstained("m2")],
            None,
        ),
        ("all silent", abc, Vec::new(), None),
    ];
    for (name, options, ballots, expected) in cases {
        let vote = Vote::new(options, &["m1", "m2", "m3"]).casting(ballots);
        let tally = vote.tally().unwrap();
        assert_eq!(suggested(&tally), expected, "{name}");
        vote.revealed_as(tally).validate_shape().expect(name);
    }
}

// Abstention, silence and model diversity.

#[test]
fn abstention_and_silence_are_separate_and_score_nothing() {
    let vote = Vote::new(&["a", "b", "c"], &["m1", "m2", "m3", "m4", "m5"]).casting(vec![
        ranked("m1", &["a", "b", "c"]),
        ranked("m2", &["a", "c", "b"]),
        abstained("m3"),
        ballot("m4", BallotChoice::Abstain {}, "a reason is allowed"),
    ]);
    let tally = vote.tally().unwrap();
    assert_eq!(scores(&tally), [("a", 4), ("b", 1), ("c", 1)]);
    assert_eq!(counts(&tally), [2, 2, 1, 2]);
}

#[test]
fn everyone_silent_or_abstaining_leaves_empty_scores() {
    let silent = Vote::new(&["a", "b"], &["m1", "m2"]).tally().unwrap();
    assert_eq!(counts(&silent), [0, 0, 2, 0]);
    assert_eq!(scores(&silent), [("a", 0), ("b", 0)]);

    let abstaining = Vote::new(&["a", "b"], &["m1", "m2"])
        .casting(vec![abstained("m1"), abstained("m2")])
        .tally()
        .unwrap();
    assert_eq!(counts(&abstaining), [0, 2, 0, 0]);
    assert_eq!(scores(&abstaining), [("a", 0), ("b", 0)]);
}

#[test]
fn unanimous_replicas_of_one_selection_count_once() {
    let same = selection("provider-a", "model-x");
    let tally = Vote::new(&["a", "b", "c"], &["m1", "m2", "m3"])
        .on_models(&[same.clone(), same.clone(), same])
        .casting(vec![
            ranked("m1", &["b", "a", "c"]),
            ranked("m2", &["b", "a", "c"]),
            ranked("m3", &["b", "a", "c"]),
        ])
        .tally()
        .unwrap();
    assert_eq!(suggested(&tally), Some("b"));
    assert_eq!(tally.valid_ballots, 3);
    assert_eq!(tally.distinct_models, 1);
}

#[test]
fn distinct_models_counts_exact_configured_pairs() {
    let cases = [
        ("same pair", ("p", "m"), ("p", "m"), 1),
        ("same model, two providers", ("p", "m"), ("q", "m"), 2),
        ("same provider, two models", ("p", "m"), ("p", "n"), 2),
        ("model case is preserved", ("p", "m"), ("p", "M"), 2),
        ("provider case is preserved", ("p", "m"), ("P", "m"), 2),
        (
            "the pair is not a joined string",
            ("a", "b/c"),
            ("a/b", "c"),
            2,
        ),
        ("nor one with swapped fields", ("x", "y"), ("y", "x"), 2),
    ];
    for (name, left, right, expected) in cases {
        let tally = Vote::new(&["a", "b"], &["m1", "m2"])
            .on_models(&[selection(left.0, left.1), selection(right.0, right.1)])
            .casting(vec![ranked("m1", &["a", "b"]), ranked("m2", &["a", "b"])])
            .tally()
            .unwrap();
        assert_eq!(tally.distinct_models, expected, "{name}");
    }
}

#[test]
fn only_ranked_ballots_contribute_model_diversity() {
    let tally = Vote::new(&["a", "b"], &["m1", "m2", "m3", "m4"])
        .on_models(&[
            selection("p", "shared"),
            selection("p", "shared"),
            selection("p", "abstains"),
            selection("p", "silent"),
        ])
        .casting(vec![
            ranked("m1", &["a", "b"]),
            ranked("m2", &["a", "b"]),
            abstained("m3"),
        ])
        .tally()
        .unwrap();
    assert_eq!(counts(&tally), [2, 1, 1, 1]);
}

// Rejection.

fn valid_vote() -> Vote {
    Vote::new(&["a", "b", "c"], &["m1", "m2", "m3"]).casting(vec![
        ranked("m1", &["a", "b", "c"]),
        ranked("m2", &["b", "a", "c"]),
        abstained("m3"),
    ])
}

type InvalidCase = (&'static str, fn(&mut Vote), VotingError);

fn invalid_cases() -> Vec<InvalidCase> {
    let m1 = || member("m1");
    let m2 = || member("m2");
    let cases: &[InvalidCase] = &[
        (
            "blank question",
            |v| v.decision.question = " ".into(),
            VotingError::InvalidDecision,
        ),
        (
            "one option",
            |v| v.decision.options.truncate(1),
            VotingError::InvalidDecision,
        ),
        (
            "repeated option",
            |v| v.decision.options[1].option_id = option_id("a"),
            VotingError::InvalidDecision,
        ),
        (
            "invalid option id",
            |v| v.decision.options[1].option_id = option_id(" b"),
            VotingError::InvalidDecision,
        ),
        (
            "draft newer than the pin",
            |v| v.decision.option_revision = OPTION_REVISION + 1,
            VotingError::DecisionRevisionMismatch,
        ),
        (
            "draft older than the pin",
            |v| v.decision.option_revision = OPTION_REVISION - 1,
            VotingError::DecisionRevisionMismatch,
        ),
        (
            "draft of another decision",
            |v| v.pin.decision_id = decision_id("d2"),
            VotingError::DecisionRevisionMismatch,
        ),
        (
            "invalid pin",
            |v| v.pin.decision_id = decision_id(""),
            VotingError::DecisionRevisionMismatch,
        ),
        (
            "zero ballot revision",
            |v| v.ballot_revision = 0,
            VotingError::InvalidBallotRevision,
        ),
        ("no roster", |v| v.roster.clear(), VotingError::EmptyRoster),
        (
            "invalid roster member",
            |v| v.roster[2].member_id = member(" m3"),
            VotingError::InvalidVoterId,
        ),
        (
            "repeated roster member",
            |v| v.roster[2].member_id = member("m2"),
            VotingError::DuplicateVoter { member_id: m2() },
        ),
        (
            "empty provider",
            |v| v.roster[0].model_selection.provider = String::new(),
            VotingError::InvalidModelSelection { member_id: m1() },
        ),
        (
            "padded model",
            |v| v.roster[1].model_selection.model = " model".into(),
            VotingError::InvalidModelSelection { member_id: m2() },
        ),
        (
            "invalid ballot member",
            |v| v.ballots[0].member_id = member(""),
            VotingError::InvalidBallotIdentity,
        ),
        (
            "invalid ballot decision",
            |v| v.ballots[0].decision_id = decision_id("d\n1"),
            VotingError::InvalidBallotIdentity,
        ),
        (
            "ballot from outside the roster",
            |v| v.ballots[0].member_id = member("m9"),
            VotingError::UnknownVoter {
                member_id: member("m9"),
            },
        ),
        (
            "identical ballot twice",
            |v| v.ballots.push(v.ballots[0].clone()),
            VotingError::DuplicateBallot { member_id: m1() },
        ),
        (
            "second ballot with another ranking",
            |v| v.ballots.push(ranked("m1", &["c", "b", "a"])),
            VotingError::DuplicateBallot { member_id: m1() },
        ),
        (
            "a ranking and an abstention",
            |v| v.ballots.push(abstained("m2")),
            VotingError::DuplicateBallot { member_id: m2() },
        ),
        (
            "ballot for another decision",
            |v| v.ballots[1].decision_id = decision_id("d2"),
            VotingError::WrongDecision { member_id: m2() },
        ),
        (
            "stale option revision",
            |v| v.ballots[0].option_revision = OPTION_REVISION - 1,
            VotingError::OptionRevisionMismatch { member_id: m1() },
        ),
        (
            "future option revision",
            |v| v.ballots[0].option_revision = OPTION_REVISION + 1,
            VotingError::OptionRevisionMismatch { member_id: m1() },
        ),
        (
            "zero option revision",
            |v| v.ballots[0].option_revision = 0,
            VotingError::OptionRevisionMismatch { member_id: m1() },
        ),
        (
            "stale ballot revision",
            |v| v.ballots[1].ballot_revision = BALLOT_REVISION - 1,
            VotingError::BallotRevisionMismatch { member_id: m2() },
        ),
        (
            "future ballot revision",
            |v| v.ballots[1].ballot_revision = BALLOT_REVISION + 1,
            VotingError::BallotRevisionMismatch { member_id: m2() },
        ),
        (
            "zero ballot revision on a ballot",
            |v| v.ballots[1].ballot_revision = 0,
            VotingError::BallotRevisionMismatch { member_id: m2() },
        ),
        (
            "abstention of a stale round",
            |v| v.ballots[2].ballot_revision = BALLOT_REVISION - 1,
            VotingError::BallotRevisionMismatch {
                member_id: member("m3"),
            },
        ),
        (
            "ranked with an empty reason",
            |v| v.ballots[0].reason = String::new(),
            VotingError::BlankRankedReason,
        ),
        (
            "ranked with a blank reason",
            |v| v.ballots[0].reason = " \n\t".into(),
            VotingError::BlankRankedReason,
        ),
        (
            "empty ranking",
            |v| v.ballots[0] = ranked("m1", &[]),
            VotingError::MissingRankedOption,
        ),
        (
            "partial ranking",
            |v| v.ballots[0] = ranked("m1", &["a", "b"]),
            VotingError::MissingRankedOption,
        ),
        (
            "repeated option in a ranking",
            |v| v.ballots[0] = ranked("m1", &["a", "a", "b"]),
            VotingError::RepeatedRankedOption,
        ),
        (
            "unknown option in a ranking",
            |v| v.ballots[0] = ranked("m1", &["a", "b", "ghost"]),
            VotingError::UnknownRankedOption,
        ),
        (
            "invalid option in a ranking",
            |v| v.ballots[0] = ranked("m1", &["a", "b", " c"]),
            VotingError::UnknownRankedOption,
        ),
    ];
    cases.to_vec()
}

#[test]
fn every_defect_fails_the_whole_tally() {
    assert!(valid_vote().tally().is_ok());
    for (name, corrupt, expected) in invalid_cases() {
        let mut vote = valid_vote();
        corrupt(&mut vote);
        assert_eq!(vote.tally(), Err(expected), "{name}");
    }
}

#[test]
fn diagnostics_hold_no_vote_content() {
    for (name, corrupt, _) in invalid_cases() {
        let mut vote = valid_vote();
        corrupt(&mut vote);
        let error = vote.tally().unwrap_err();
        for text in [error.to_string(), format!("{error:?}")] {
            assert!(!text.contains(REASON), "{name}: {text}");
            assert!(!text.contains("ghost"), "{name}: {text}");
            assert!(!text.contains(SECRET), "{name}: {text}");
            assert!(!text.contains("provider-a"), "{name}: {text}");
            assert!(!text.contains("model-m"), "{name}: {text}");
        }
    }
}

#[test]
fn content_errors_cannot_say_who_did_not_abstain() {
    for who in ["m1", "m2"] {
        let mut vote = valid_vote();
        let index = vote
            .ballots
            .iter()
            .position(|ballot| ballot.member_id == member(who))
            .unwrap();
        for broken in [
            ranked(who, &["a", "b"]),
            ranked(who, &["a", "a", "b"]),
            ranked(who, &["a", "b", "ghost"]),
            ballot(
                who,
                BallotChoice::Ranked {
                    ranking: ["a", "b", "c"].map(option_id).into(),
                },
                "",
            ),
        ] {
            vote.ballots[index] = broken;
            let error = vote.tally().unwrap_err();
            for text in [error.to_string(), format!("{error:?}")] {
                assert!(!text.contains(who), "{text}");
            }
        }
    }
}

#[test]
fn debug_of_the_inputs_shows_no_content_or_model_names() {
    let vote = valid_vote();
    let ballots: Vec<&Ballot> = vote.ballots.iter().collect();
    let input = DecisionTallyInput {
        revision: &vote.pin,
        ballot_revision: vote.ballot_revision,
        decision: &vote.decision,
        roster: &vote.roster,
        ballots: &ballots,
    };
    let text = format!("{input:?} {:?}", vote.roster);
    for hidden in [REASON, SECRET, "provider-a", "model-m1"] {
        assert!(!text.contains(hidden), "{text}");
    }
}

fn assert_same_error_in_any_order(vote: &Vote, expected: VotingError) {
    let mut random = Seeded::new(11);
    let mut shuffled = vote.clone();
    assert_eq!(shuffled.tally(), Err(expected.clone()));
    for _ in 0..200 {
        random.shuffle(&mut shuffled.ballots);
        random.shuffle(&mut shuffled.roster);
        assert_eq!(shuffled.tally(), Err(expected.clone()));
    }
}

/// Each step repairs the defect the previous one reported, so every stage is exercised while
/// later stages still have defects of their own.
#[test]
fn the_reported_error_does_not_depend_on_input_order() {
    let mut vote = valid_vote();
    let [m1, m2, m3] = [
        ranked("m1", &["a", "b"]),
        ranked("m2", &["a", "a", "b"]),
        ranked("m3", &["a", "b", "ghost"]),
    ];
    let mut stale_option = m2.clone();
    stale_option.option_revision = OPTION_REVISION + 1;
    let mut stale_round = m3.clone();
    stale_round.ballot_revision = BALLOT_REVISION + 1;

    vote.ballots = vec![
        m1.clone(),
        stale_option.clone(),
        stale_round.clone(),
        abstained("m2"),
        ranked("m3", &["c", "b", "a"]),
        ranked("m8", &["a", "b", "c"]),
        abstained("m9"),
    ];
    let unknown = VotingError::UnknownVoter {
        member_id: member("m8"),
    };
    assert_same_error_in_any_order(&vote, unknown);

    vote.ballots.truncate(5);
    let duplicate = VotingError::DuplicateBallot {
        member_id: member("m2"),
    };
    assert_same_error_in_any_order(&vote, duplicate);

    vote.ballots.truncate(3);
    let option = VotingError::OptionRevisionMismatch {
        member_id: member("m2"),
    };
    assert_same_error_in_any_order(&vote, option);

    vote.ballots = vec![m1.clone(), m2.clone(), stale_round];
    let round = VotingError::BallotRevisionMismatch {
        member_id: member("m3"),
    };
    assert_same_error_in_any_order(&vote, round);

    vote.ballots = vec![m1, m2, m3];
    assert_same_error_in_any_order(&vote, VotingError::MissingRankedOption);
}

#[test]
fn only_complete_permutations_are_rankings() {
    for option_count in 2..=4 {
        let options = &OPTIONS[..option_count];
        let mut alphabet = options.to_vec();
        alphabet.push("ghost");
        for length in 0..=option_count + 1 {
            for code in 0..alphabet.len().pow(length as u32) {
                let mut rest = code;
                let sequence: Vec<&str> = (0..length)
                    .map(|_| {
                        let item = alphabet[rest % alphabet.len()];
                        rest /= alphabet.len();
                        item
                    })
                    .collect();
                let mut sorted = sequence.clone();
                sorted.sort_unstable();
                let mut dedup = sorted.clone();
                dedup.dedup();
                let mut expected = options.to_vec();
                expected.sort_unstable();
                let result = Vote::new(options, &["m1", "m2"])
                    .casting(vec![ranked("m1", &sequence), ranked("m2", options)])
                    .tally();
                if sorted == expected {
                    assert!(result.is_ok(), "{sequence:?}");
                } else if sequence.contains(&"ghost") {
                    assert!(
                        matches!(
                            result,
                            Err(VotingError::UnknownRankedOption
                                | VotingError::RepeatedRankedOption)
                        ),
                        "{sequence:?}"
                    );
                } else if dedup.len() != sorted.len() {
                    assert_eq!(
                        result,
                        Err(VotingError::RepeatedRankedOption),
                        "{sequence:?}"
                    );
                } else {
                    assert_eq!(
                        result,
                        Err(VotingError::MissingRankedOption),
                        "{sequence:?}"
                    );
                }
            }
        }
    }
}

// Types and State accept what the tally computes.

#[test]
fn a_reveal_built_from_the_result_passes_validate_shape() {
    let vote = Vote::new(&["a", "b", "c"], &["m1", "m2", "m3", "m4"]).casting(vec![
        ranked("m1", &["a", "b", "c"]),
        ranked("m2", &["b", "a", "c"]),
        ranked("m3", &["b", "c", "a"]),
    ]);
    let tally = vote.tally().unwrap();
    tally.validate_shape().unwrap();
    vote.revealed_as(tally.clone()).validate_shape().unwrap();

    // Controls: the same reveal stops passing once a count disagrees with its ballots.
    for corrupt in [
        |tally: &mut Tally| tally.no_response = 0,
        |tally: &mut Tally| tally.valid_ballots -= 1,
        |tally: &mut Tally| tally.abstained += 1,
    ] {
        let mut wrong = tally.clone();
        corrupt(&mut wrong);
        assert!(vote.revealed_as(wrong).validate_shape().is_err());
    }
}

/// `m1` to `m4` on the roster. `m1`, `m2` and `m3` vote, `m4` stays silent; then `m2` is removed,
/// `m3` goes offline, `m4` is removed and `m5` joins.
#[test]
fn the_frozen_roster_outlives_offline_and_removed_members() {
    let ballot_of = |who: &str, id: &str, ranking: &[&str]| {
        PrivateBallotRecord::new(
            SealedBallotRef::new(format!("{who}-{id}")),
            call(&format!("ballot-{who}")),
            Ballot {
                decision_id: decision_id(id),
                member_id: member(who),
                option_revision: 1,
                ballot_revision: 1,
                choice: BallotChoice::Ranked {
                    ranking: ranking.iter().copied().map(option_id).collect(),
                },
                reason: REASON.into(),
            },
        )
    };
    let records = [
        ballot_of("m1", "d1", &["a", "b"]),
        ballot_of("m1", "d2", &["x", "y", "z"]),
        ballot_of("m2", "d1", &["a", "b"]),
        ballot_of("m2", "d2", &["y", "x", "z"]),
        ballot_of("m3", "d1", &["b", "a"]),
        ballot_of("m3", "d2", &["z", "y", "x"]),
    ];

    let mut script = Script::new();
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![
            draft("d1", 1, &["a", "b"]),
            draft("d2", 1, &["x", "y", "z"]),
        ]),
    );
    script.phase(GroupPhase::Voting);
    script.ok(script.voting_open(1, &["m1", "m2", "m3", "m4"], &[("d1", 1), ("d2", 1)]));
    for who in ["m1", "m2", "m3"] {
        let id = format!("ballot-{who}");
        ballot_call(&mut script, &id, who);
        let receipts = records
            .iter()
            .filter(|record| record.ballot.member_id == member(who))
            .map(PrivateBallotRecord::receipt)
            .collect();
        script.submit(&id, sealed(receipts));
    }
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m2"),
    }));
    script.ok(offline("m3"));
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m4"),
    }));
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m5"),
    }));

    let round = script.projection.open_voting().unwrap();
    let opened = round.opened.clone();
    let room = script.room();
    let voter_of = |id: &GroupMemberId| FrozenVoter {
        member_id: id.clone(),
        model_selection: room
            .members
            .iter()
            .find(|item| &item.profile.member_id == id)
            .unwrap()
            .profile
            .model_selection
            .clone(),
    };
    let frozen: Vec<_> = opened.eligible_members.iter().map(voter_of).collect();
    let online: Vec<_> = room
        .members
        .iter()
        .filter(|item| matches!(item.status, MemberStatus::Online {}))
        .map(|item| voter_of(&item.profile.member_id))
        .collect();
    assert_eq!(frozen.len(), 4);
    assert_eq!(online.len(), 2);

    let mut decisions = Vec::new();
    for pin in &opened.decisions {
        let decision = &room
            .decisions
            .iter()
            .find(|item| item.draft.decision_id == pin.decision_id)
            .unwrap()
            .draft;
        let own: Vec<&PrivateBallotRecord> = records
            .iter()
            .filter(|record| record.ballot.decision_id == pin.decision_id)
            .collect();
        let ballots: Vec<&Ballot> = own.iter().map(|record| &record.ballot).collect();
        let tally_over = |roster: &[FrozenVoter]| {
            tally_decision(&DecisionTallyInput {
                revision: pin,
                ballot_revision: opened.ballot_revision,
                decision,
                roster,
                ballots: &ballots,
            })
        };

        // Rebuilding the roster from who is online now would lose accepted votes, and fails.
        assert_eq!(
            tally_over(&online),
            Err(VotingError::UnknownVoter {
                member_id: member("m2")
            })
        );
        let tally = tally_over(&frozen).unwrap();
        assert_eq!(counts(&tally), [3, 0, 1, 3]);
        decisions.push(DecisionReveal {
            decision_id: pin.decision_id.clone(),
            option_revision: pin.option_revision,
            ballots: own
                .into_iter()
                .map(|record| record.clone().into_revealed())
                .collect(),
            tally,
        });
    }
    assert_eq!(
        scores(&decisions[0].tally),
        [("a", 2), ("b", 1)],
        "the removed and offline voters still count"
    );
    assert_eq!(scores(&decisions[1].tally), [("x", 3), ("y", 4), ("z", 2)]);

    let published = decisions[1].tally.clone();
    script.ok(Event::BallotsRevealed(BallotsRevealed {
        ballot_revision: opened.ballot_revision,
        eligible_members: opened.eligible_members.clone(),
        decisions,
    }));
    let folded = script
        .room()
        .decisions
        .iter()
        .find(|item| item.draft.decision_id == decision_id("d2"))
        .unwrap();
    assert_eq!(folded.state, DecisionState::Tallied);
    assert_eq!(folded.tally.as_ref(), Some(&published));
    assert!(
        folded.resolution.is_none(),
        "a suggestion resolves nothing: only the user does"
    );
}

// Every small vote against the oracle.

const OPTIONS: [&str; 5] = ["a", "b", "c", "d", "e"];
const VOTERS: [&str; 5] = ["m1", "m2", "m3", "m4", "m5"];
const SELECTIONS: [(&str, &str); 3] = [("p", "m"), ("q", "m"), ("p", "M")];
const SAMPLED_PROFILES: usize = 4_000;

#[derive(Clone)]
enum Cast {
    Silent,
    Abstain,
    Rank(Vec<usize>),
}

/// A deterministic xorshift generator, so a failure replays from its seed.
struct Seeded(u64);

impl Seeded {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }

    fn shuffle<T>(&mut self, items: &mut [T]) {
        for last in (1..items.len()).rev() {
            let other = self.below(last + 1);
            items.swap(last, other);
        }
    }
}

fn permutations(size: usize) -> Vec<Vec<usize>> {
    fn extend(prefix: &mut Vec<usize>, size: usize, all: &mut Vec<Vec<usize>>) {
        if prefix.len() == size {
            all.push(prefix.clone());
        }
        for item in 0..size {
            if !prefix.contains(&item) {
                prefix.push(item);
                extend(prefix, size, all);
                prefix.pop();
            }
        }
    }
    let mut all = Vec::new();
    extend(&mut Vec::new(), size, &mut all);
    all
}

struct Expected {
    scores: Vec<u32>,
    ranked: u32,
    abstained: u32,
    silent: u32,
    models: u32,
    suggested: Option<usize>,
}

/// Scores by pairwise defeats: an option earns one point for every option a ballot puts it above.
/// The implementation scores by position, so the two only agree if both are right.
fn oracle(option_count: usize, casts: &[&Cast], selections: &[(&str, &str)]) -> Expected {
    let rankings: Vec<&Vec<usize>> = casts
        .iter()
        .filter_map(|cast| match cast {
            Cast::Rank(ranking) => Some(ranking),
            _ => None,
        })
        .collect();
    let position =
        |ranking: &[usize], option: usize| ranking.iter().position(|item| *item == option).unwrap();
    let scores: Vec<u32> = (0..option_count)
        .map(|option| {
            let mut wins = 0;
            for ranking in &rankings {
                for rival in (0..option_count).filter(|rival| *rival != option) {
                    if position(ranking, option) < position(ranking, rival) {
                        wins += 1;
                    }
                }
            }
            wins
        })
        .collect();
    let mut models: Vec<(&str, &str)> = casts
        .iter()
        .zip(selections)
        .filter(|(cast, _)| matches!(cast, Cast::Rank(_)))
        .map(|(_, selection)| *selection)
        .collect();
    models.sort_unstable();
    models.dedup();
    let mut descending = scores.clone();
    descending.sort_unstable_by(|left, right| right.cmp(left));
    let suggested = (rankings.len() >= 2 && descending[0] > descending[1])
        .then(|| scores.iter().position(|score| *score == descending[0]))
        .flatten();
    let tagged =
        |wanted: fn(&Cast) -> bool| casts.iter().filter(|cast| wanted(cast)).count() as u32;
    Expected {
        ranked: rankings.len() as u32,
        abstained: tagged(|cast| matches!(cast, Cast::Abstain)),
        silent: tagged(|cast| matches!(cast, Cast::Silent)),
        models: models.len() as u32,
        scores,
        suggested,
    }
}

fn check_profile(option_count: usize, casts: &[&Cast], seed: u64) {
    let mut random = Seeded::new(seed + 1);
    let options = &OPTIONS[..option_count];
    let selections: Vec<(&str, &str)> = casts
        .iter()
        .map(|_| SELECTIONS[random.below(SELECTIONS.len())])
        .collect();
    let configured: Vec<_> = selections
        .iter()
        .map(|(provider, model)| selection(provider, model))
        .collect();
    let ballots = casts
        .iter()
        .zip(VOTERS)
        .filter_map(|(cast, who)| match cast {
            Cast::Silent => None,
            Cast::Abstain => Some(abstained(who)),
            Cast::Rank(ranking) => {
                let names: Vec<&str> = ranking.iter().map(|index| options[*index]).collect();
                Some(ranked(who, &names))
            }
        })
        .collect();
    let mut vote = Vote::new(options, &VOTERS[..casts.len()])
        .on_models(&configured)
        .casting(ballots);

    let expected = oracle(option_count, casts, &selections);
    let tally = vote.tally().unwrap();
    let actual: Vec<u32> = tally.scores.iter().map(|score| score.score).collect();
    assert_eq!(actual, expected.scores);
    assert_eq!(
        counts(&tally),
        [
            expected.ranked,
            expected.abstained,
            expected.silent,
            expected.models
        ]
    );
    assert_eq!(
        suggested(&tally),
        expected.suggested.map(|index| options[index])
    );
    assert_eq!(
        tally.method,
        if option_count == 2 {
            TallyMethod::SimpleMajority
        } else {
            TallyMethod::Borda
        }
    );
    let pairs = (option_count * (option_count - 1) / 2) as u32;
    assert_eq!(actual.iter().sum::<u32>(), expected.ranked * pairs);
    vote.revealed_as(tally.clone()).validate_shape().unwrap();

    // Neither the order of the ballots nor of the roster changes anything.
    random.shuffle(&mut vote.ballots);
    random.shuffle(&mut vote.roster);
    assert_eq!(vote.tally().unwrap(), tally);
}

fn choices(option_count: usize) -> Vec<Cast> {
    let mut all: Vec<Cast> = permutations(option_count)
        .into_iter()
        .map(Cast::Rank)
        .collect();
    all.push(Cast::Abstain);
    all.push(Cast::Silent);
    all
}

fn every_profile(option_count: usize, voters: usize) {
    let all = choices(option_count);
    for code in 0..all.len().pow(voters as u32) {
        let mut rest = code;
        let casts: Vec<&Cast> = (0..voters)
            .map(|_| {
                let cast = &all[rest % all.len()];
                rest /= all.len();
                cast
            })
            .collect();
        check_profile(option_count, &casts, code as u64);
    }
}

fn sampled_profiles(option_count: usize, voters: usize) {
    let all = choices(option_count);
    let mut random = Seeded::new((option_count * 10 + voters) as u64);
    for sample in 0..SAMPLED_PROFILES {
        let casts: Vec<&Cast> = (0..voters).map(|_| &all[random.below(all.len())]).collect();
        check_profile(option_count, &casts, sample as u64);
    }
}

#[test]
fn every_vote_of_two_or_three_options_matches_the_oracle() {
    for voters in 2..=5 {
        every_profile(2, voters);
        every_profile(3, voters);
    }
}

#[test]
fn every_small_vote_of_four_or_five_options_matches_the_oracle() {
    every_profile(4, 2);
    every_profile(4, 3);
    every_profile(5, 2);
}

#[test]
fn seeded_larger_votes_match_the_oracle() {
    sampled_profiles(4, 4);
    sampled_profiles(4, 5);
    for voters in 3..=5 {
        sampled_profiles(5, voters);
    }
}

#[test]
fn the_oracle_agrees_with_the_plan_example() {
    let casts = [
        Cast::Rank(vec![0, 1, 2]),
        Cast::Rank(vec![1, 0, 2]),
        Cast::Rank(vec![2, 1, 0]),
    ];
    let expected = oracle(3, &casts.iter().collect::<Vec<_>>(), &SELECTIONS);
    assert_eq!(expected.scores, [3, 4, 2]);
    assert_eq!(expected.suggested, Some(1));
}
