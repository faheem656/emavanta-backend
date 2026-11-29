/**
 * Blast speed (user directives: "2–5 minutes me mails send ho jaein, multiple
 * sender workers lagao" and later "emavanta koi limit na lgay — sari limits
 * htao"). Locks down both halves:
 *  - BLAST_SENDERS: the campaign queue runs that many parallel sender lanes,
 *  - NO rate limiter anywhere in the campaign send paths (blast runBatch and
 *    the human pacer) — no token buckets, no rate_limit parks.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI;

const { BLAST_SENDERS } = await import('../apps/api/src/workers/campaignRunner.js');
const { closeQueues } = await import('../packages/queue/index.js');

after(async () => { await closeQueues(); });

test('BLAST_SENDERS is a sane parallel-lane count (default 5, clamped 1..10)', () => {
  assert.equal(BLAST_SENDERS, 5, 'default is five sender lanes when BLAST_SENDERS is unset');
  assert.ok(BLAST_SENDERS >= 1 && BLAST_SENDERS <= 10, 'always clamped');
});

test('campaign send paths contain no rate limiter (user: no limits, keep sending)', async () => {
  const runner = await readFile(new URL('../apps/api/src/workers/campaignRunner.js', import.meta.url), 'utf8');
  assert.ok(!runner.includes('acquireStream'), 'runBatch must not throttle through token buckets');
  assert.ok(!runner.includes('blastRateFor'), 'the blast rate profile was removed with the limiter');
  assert.ok(!runner.includes("blockedReason: 'rate_limit'"), 'no rate_limit park');
  assert.ok(!runner.includes("status: 'limited'"), 'a send error must never park the mailbox as limited');

  const pacer = await readFile(new URL('../apps/api/src/workers/outreachPacer.js', import.meta.url), 'utf8');
  assert.ok(!pacer.includes('acquireStream'), 'the human pacer is paced by its gap, not buckets');
});
