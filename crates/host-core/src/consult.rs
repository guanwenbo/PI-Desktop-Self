//! Adaptive consultation policy — the decision half of a multi-model loop.
//!
//! Keep a cheap model in charge of a run and call a stronger reference model
//! only when the run needs it, instead of paying for every model on every turn.
//! Three things make that work, and all three live here rather than in the loop:
//!
//! 1. **When to ask.** A run that is converging must never be interrupted; a run
//!    that stopped making progress, keeps retrying the same action, or asks for
//!    help is exactly the run a second opinion helps.
//! 2. **How often.** Consultations are rate limited and share the run's budget,
//!    so an unproductive loop cannot turn into an expensive one.
//! 3. **What comes back.** Reference suggestions are scored, filtered, and
//!    capped before they reach the context: a weak suggestion costs context and
//!    can pull the main model off course.
//!
//! Everything here is pure — no model calls, no clock — so a recorded run can be
//! replayed against the policy and the resulting schedule asserted in tests.
//! Wiring it into the agent loop is the next step; this module is compiled for
//! tests until then.

/// What the loop knows when the policy is asked.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct ConsultState {
    /// Rounds completed so far.
    pub iteration: u32,
    /// Last round that produced measurable progress: a check passed, a failing
    /// test flipped, new information arrived.
    pub last_progress: u32,
    /// Consecutive failures of the current step.
    pub failures: u32,
    /// Consultations this run already paid for.
    pub consultations: u32,
    /// The round of the most recent consultation, if there was one.
    pub last_consult: Option<u32>,
    /// Share of the run's budget already spent, `0.0..=1.0`.
    pub spent: f32,
    /// The main model repeated its previous action verbatim.
    pub repeated_action: bool,
    /// The main model said it is unsure what to do next.
    pub uncertain: bool,
    /// The main model asked for a second opinion directly.
    pub requested: bool,
}

/// Why the policy decided to consult.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Trigger {
    /// The main model asked for help.
    Requested,
    /// The same action keeps being retried.
    Repeated,
    /// Nothing measurable has happened for a while.
    Stalled,
    /// The main model flagged uncertainty on a run that is still cheap.
    Uncertain,
}

/// Why the policy decided not to consult.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SkipReason {
    /// The budget is nearly spent; a consultation would trade the run for advice.
    BudgetSpent,
    /// This run already consulted as often as it may.
    TooManyConsultations,
    /// The previous consultation was too recent to be worth another.
    JustConsulted,
    /// The run is making progress.
    OnTrack,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Consult(Trigger),
    Skip(SkipReason),
}

/// Rounds without progress before the policy steps in.
const STALL_ROUNDS: u32 = 3;
/// Consultations one run may pay for.
const MAX_CONSULTATIONS: u32 = 6;
/// Rounds that must pass between two consultations.
const MIN_GAP: u32 = 2;
/// Budget share above which a consultation is no longer affordable.
const SPEND_CEILING: f32 = 0.85;
/// Consecutive failures that justify a second opinion.
const FAILURE_LIMIT: u32 = 2;

/// Decide whether this round should consult a reference model.
///
/// The guards come first: no trigger is worth a consultation the run cannot
/// afford, and an explicit request does not override the budget either.
pub(crate) fn decide(state: &ConsultState) -> Decision {
    if state.spent >= SPEND_CEILING {
        return Decision::Skip(SkipReason::BudgetSpent);
    }
    if state.consultations >= MAX_CONSULTATIONS {
        return Decision::Skip(SkipReason::TooManyConsultations);
    }
    if let Some(last) = state.last_consult {
        if state.iteration.saturating_sub(last) < MIN_GAP {
            return Decision::Skip(SkipReason::JustConsulted);
        }
    }
    // An explicit request is the cheapest signal there is: the main model has
    // already noticed it cannot settle the next step on its own.
    if state.requested {
        return Decision::Consult(Trigger::Requested);
    }
    // Otherwise only a run that is being retried or has stopped moving gets a
    // second opinion; a converging run is left alone.
    if state.repeated_action || state.failures >= FAILURE_LIMIT {
        return Decision::Consult(Trigger::Repeated);
    }
    if state.iteration.saturating_sub(state.last_progress) >= STALL_ROUNDS {
        return Decision::Consult(Trigger::Stalled);
    }
    if state.uncertain {
        return Decision::Consult(Trigger::Uncertain);
    }
    Decision::Skip(SkipReason::OnTrack)
}

/// One suggestion returned by a reference model, already scored by the decision
/// model that reviewed it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Candidate {
    /// Which reference model produced it, for the run record.
    pub source: String,
    /// Usefulness score in `0.0..=1.0`.
    pub score: f32,
    /// The suggestion itself, as it would be injected into the context.
    pub text: String,
}

/// Score below which a suggestion is not worth the context it costs.
const KEEP_THRESHOLD: f32 = 0.55;
/// Suggestions handed back to the main model at most.
const MAX_KEPT: usize = 3;

/// Rank what the reference models returned: keep the useful ones, drop the weak
/// ones, and cap the total so a consultation cannot flood the context.
pub(crate) fn shortlist(candidates: &[Candidate]) -> Vec<&Candidate> {
    let mut kept: Vec<&Candidate> = candidates
        .iter()
        .filter(|candidate| candidate.score >= KEEP_THRESHOLD)
        .filter(|candidate| !candidate.text.trim().is_empty())
        .collect();
    // Highest score first; ties fall back to the source name so the same input
    // always produces the same order.
    kept.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.source.cmp(&right.source))
    });
    kept.truncate(MAX_KEPT);
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    fn healthy() -> ConsultState {
        ConsultState {
            iteration: 5,
            last_progress: 5,
            ..ConsultState::default()
        }
    }

    fn candidate(source: &str, score: f32) -> Candidate {
        Candidate {
            source: source.into(),
            score,
            text: format!("advice from {source}"),
        }
    }

    #[test]
    fn a_converging_run_is_not_interrupted_by_a_periodic_check() {
        let mut run = healthy();
        run.iteration = 40;
        run.last_progress = 39;
        assert_eq!(decide(&run), Decision::Skip(SkipReason::OnTrack));
        // Uncertainty on a healthy run is answered, but it is the weakest
        // signal: rate limits and the stall window come first.
        run.uncertain = true;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Uncertain));
    }

    #[test]
    fn an_explicit_request_is_answered_before_any_periodic_check() {
        let mut run = healthy();
        run.iteration = 40;
        run.last_progress = 39;
        run.requested = true;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Requested));
        // ... but it still cannot buy a consultation the run cannot afford.
        run.spent = SPEND_CEILING;
        assert_eq!(decide(&run), Decision::Skip(SkipReason::BudgetSpent));
    }

    #[test]
    fn three_barren_rounds_trigger_a_consultation() {
        let mut run = healthy();
        run.iteration = run.last_progress + STALL_ROUNDS;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Stalled));
        run.iteration = run.last_progress + STALL_ROUNDS - 1;
        assert_eq!(decide(&run), Decision::Skip(SkipReason::OnTrack));
    }

    #[test]
    fn retrying_the_same_action_is_answered_before_stalling() {
        let mut run = healthy();
        run.iteration = run.last_progress + STALL_ROUNDS;
        run.repeated_action = true;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Repeated));
        run.repeated_action = false;
        run.failures = FAILURE_LIMIT;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Repeated));
    }

    #[test]
    fn consultations_are_rate_limited() {
        let mut run = healthy();
        run.last_progress = 0;
        run.iteration = 10;
        run.last_consult = Some(9);
        assert_eq!(decide(&run), Decision::Skip(SkipReason::JustConsulted));
        run.iteration = 9 + MIN_GAP;
        assert_eq!(decide(&run), Decision::Consult(Trigger::Stalled));
    }

    #[test]
    fn a_run_stops_asking_once_it_is_out_of_budget_or_out_of_patience() {
        let mut run = healthy();
        run.iteration = 10;
        run.last_progress = 0;
        run.spent = SPEND_CEILING;
        assert_eq!(decide(&run), Decision::Skip(SkipReason::BudgetSpent));
        run.spent = 0.1;
        run.consultations = MAX_CONSULTATIONS;
        assert_eq!(
            decide(&run),
            Decision::Skip(SkipReason::TooManyConsultations)
        );
    }

    #[test]
    fn only_useful_suggestions_survive_in_score_order() {
        let candidates = vec![
            candidate("weak", 0.2),
            candidate("strong", 0.9),
            candidate("medium", 0.6),
            Candidate {
                source: "empty".into(),
                score: 0.99,
                text: "   ".into(),
            },
        ];
        let kept = shortlist(&candidates);
        let sources: Vec<&str> = kept.iter().map(|item| item.source.as_str()).collect();
        assert_eq!(sources, vec!["strong", "medium"]);
    }

    #[test]
    fn a_consultation_cannot_flood_the_context() {
        let candidates: Vec<Candidate> = (0..10)
            .map(|index| candidate(&format!("model-{index}"), 0.6 + index as f32 / 100.0))
            .collect();
        assert_eq!(shortlist(&candidates).len(), MAX_KEPT);
    }

    #[test]
    fn the_same_scores_always_produce_the_same_order() {
        let candidates = vec![candidate("b", 0.7), candidate("a", 0.7)];
        let once: Vec<&str> = shortlist(&candidates)
            .iter()
            .map(|item| item.source.as_str())
            .collect();
        let twice: Vec<&str> = shortlist(&candidates)
            .iter()
            .map(|item| item.source.as_str())
            .collect();
        assert_eq!(once, vec!["a", "b"]);
        assert_eq!(once, twice);
    }
}
