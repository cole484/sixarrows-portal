// netlify/functions/coord-assist-background.js
// Runs one assistant turn to the end (Netlify gives a background function 15
// minutes) and leaves the plan on the turn's row for the page to pick up.
// Started only by coord-assist, which hands over the turn id and its run key.
import Anthropic from '@anthropic-ai/sdk';
import { db } from './lib/coord-db.js';
import { runTurn, MODEL } from './lib/coord-assist.js';

function plain(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'Anthropic refused the API key in Netlify (ANTHROPIC_API_KEY).';
  if (e instanceof Anthropic.PermissionDeniedError) return 'The Anthropic account is not allowed to use ' + MODEL + '.';
  if (e instanceof Anthropic.NotFoundError) return 'Anthropic does not know the model ' + MODEL + '.';
  if (e instanceof Anthropic.RateLimitError) return 'Anthropic is rate limiting this account right now. Try again in a minute.';
  if (e instanceof Anthropic.BadRequestError) return 'Anthropic refused the request: ' + e.message;
  if (e instanceof Anthropic.APIConnectionError) return 'Could not reach Anthropic. Try again in a minute.';
  if (e instanceof Anthropic.APIError) return `Anthropic had a problem (${e.status}). Try again in a minute.`;
  return e.message;
}

export async function run(id, key, opts = {}) {
  const pool = db();
  const t = (await pool.query(`select * from coord.assistant_turns where id = $1 and run_key = $2 and state = 'working'`, [id, key])).rows[0];
  if (!t) return { ok: false, why: 'no such turn' };
  const progress = async (text) => { await pool.query(`update coord.assistant_turns set result = jsonb_build_object('progress', $2::text) where id = $1 and state = 'working'`, [id, text]); };
  try {
    const out = await runTurn(pool, t, { ...opts, progress });
    await pool.query(`update coord.assistant_turns set state = 'ready', result = $2, usage = $3, model = $4, snapshot_at = $5, finished_at = now()
                       where id = $1 and state = 'working'`, [id, JSON.stringify(out.result), JSON.stringify(out.usage), out.usage.model || MODEL, out.W.snapAt]);
    return { ok: true };
  } catch (e) {
    await pool.query(`update coord.assistant_turns set state = 'failed', error = $2, finished_at = now() where id = $1 and state = 'working'`, [id, plain(e)]);
    return { ok: false, why: plain(e) };
  }
}

export const handler = async (event) => {
  let b; try { b = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400 }; }
  if (!b.id || !b.key) return { statusCode: 400 };
  await run(String(b.id), String(b.key));
  return { statusCode: 200 };
};
