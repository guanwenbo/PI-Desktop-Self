/**
 * Stage-budget identity: a multi-stage script declares the stages it plans to
 * run, and fails when a planned stage never reported. A partially-run suite
 * must not end with a normal "Summary: N passed" line (AGENTS.md §12: never
 * report a skipped command as passing).
 *
 * Results are the script's own records: { id, ok, skipped? }. A stage may be
 * skipped only when its id is listed in `allowSkipped` — the explicit
 * environment-conditioned exceptions (for example no API key for a live test).
 *
 * @param {{ planned: readonly string[], results: readonly {id: string, ok?: boolean, skipped?: boolean}[], allowSkipped?: readonly string[] }} input
 */
export function assertStageBudget({ planned, results, allowSkipped = [] }) {
  const allowed = new Set(allowSkipped);
  const ids = new Set(results.map((result) => result.id));
  const problems = [];

  const missing = planned.filter((id) => !ids.has(id) && !allowed.has(id));
  if (missing.length) {
    problems.push(`planned stage(s) never reported: ${missing.join(", ")}`);
  }
  const undeclaredSkips = [
    ...new Set(
      results
        .filter((result) => result.skipped && planned.includes(result.id) && !allowed.has(result.id))
        .map((result) => result.id),
    ),
  ];
  if (undeclaredSkips.length) {
    problems.push(
      `stage(s) skipped without being declared in allowSkipped: ${undeclaredSkips.join(", ")}`,
    );
  }
  if (problems.length) {
    throw new Error(
      `stage budget not satisfied (planned ${planned.length}): ${problems.join("; ")}`,
    );
  }
}
