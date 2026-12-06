// netlify/functions/lib/coord-dispatch.js
// Ask GitHub to run the coordinator now, so the schedule is recalculated
// without waiting for the half-hourly check. Needs GH_DISPATCH_TOKEN (a
// fine-grained token for cole484/sixarrows-coordinator, Actions: read and
// write). Returns null on success, or a sentence saying why it did not happen.
export async function dispatchRecalc() {
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) return 'Recalculate now is not switched on yet (GH_DISPATCH_TOKEN). The board updates at the next half-hour check.';
  try {
    const r = await fetch('https://api.github.com/repos/cole484/sixarrows-coordinator/actions/workflows/coordinator.yml/dispatches', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
                                 'Content-Type': 'application/json', 'User-Agent': 'six-arrows-coordinator' },
      body: JSON.stringify({ ref: 'main' }) });
    return r.status === 204 ? null : `GitHub refused the recalculation (${r.status}). The board updates at the next half-hour check.`;
  } catch (e) { return 'Could not reach GitHub. The board updates at the next half-hour check.'; }
}
