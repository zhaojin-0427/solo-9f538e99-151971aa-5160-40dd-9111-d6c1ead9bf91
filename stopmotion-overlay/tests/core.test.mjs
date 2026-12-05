// Core-logic self-tests: similarity math, mark validation, slot budget and
// interleaved swap-session semantics. Run with: node tests/core.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log('  ok -', name);
}

const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('two-point similarity maps both test marks exactly onto reference marks', () => {
  const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
  const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(approx(q.x, refMarks[i].x, 1e-9), `x residual pair ${i}`);
    assert.ok(approx(q.y, refMarks[i].y, 1e-9), `y residual pair ${i}`);
  }
});

test('scale equals the ratio of the two inter-mark distances', () => {
  const refMarks = [{ x: 0, y: 0 }, { x: 0, y: 200 }];
  const tryMarks = [{ x: 50, y: 50 }, { x: 50, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 4));
  assert.ok(approx(t.degrees, 0, 1e-9));
});

test('rotation by 90 degrees around the first mark', () => {
  const refMarks = [{ x: 100, y: 100 }, { x: 100, y: 200 }];
  const tryMarks = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 1, 1e-12));
  assert.ok(approx(t.degrees, 90, 1e-9));
  const q = core.applySimilarity(t, tryMarks[1]);
  assert.ok(approx(q.x, 100, 1e-9) && approx(q.y, 200, 1e-9));
});

test('combined translation, rotation and uniform scale round-trips', () => {
  const refMarks = [{ x: 30, y: 40 }, { x: 310, y: 260 }];
  // Build try marks from a known transform and recover it.
  const gold = { scale: 1.25, radians: 0.6, tx: -18, ty: 27 };
  const tryMarks = refMarks.map((p) => {
    const cos = Math.cos(gold.radians);
    const sin = Math.sin(gold.radians);
    return {
      x: (cos * (p.x - gold.tx) + sin * (p.y - gold.ty)) / gold.scale,
      y: (-sin * (p.x - gold.tx) + cos * (p.y - gold.ty)) / gold.scale,
    };
  });
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, gold.scale, 1e-10));
  assert.ok(approx(t.radians, gold.radians, 1e-10));
  assert.ok(approx(t.tx, gold.tx, 1e-8));
  assert.ok(approx(t.ty, gold.ty, 1e-8));
});

test('CSS matrix reconstructs the same affine mapping', () => {
  const refMarks = [{ x: 12, y: 34 }, { x: 280, y: 190 }];
  const tryMarks = [{ x: 77, y: 12 }, { x: 210, y: 250 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  const m = core.toCssMatrix(t);
  for (const p of tryMarks) {
    const x = m.a * p.x + m.c * p.y + m.e;
    const y = m.b * p.x + m.d * p.y + m.f;
    const q = core.applySimilarity(t, p);
    assert.ok(approx(x, q.x, 1e-9) && approx(y, q.y, 1e-9));
  }
});

test('missing marks are rejected with a stable reason code', () => {
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 1, y: 1 }], tryMarks: [] }),
    'missing-marks'
  );
});

test('coincident marks under one pixel are rejected per image', () => {
  const good = [{ x: 0, y: 0 }, { x: 50, y: 0 }];
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }], tryMarks: good }),
    'ref-coincident-marks'
  );
  assert.equal(
    core.validatePendingPair({ refMarks: good, tryMarks: [{ x: 9, y: 9 }, { x: 9.9, y: 9 }] }),
    'try-coincident-marks'
  );
  assert.equal(core.validatePendingPair({ refMarks: good, tryMarks: good }), null);
});

test('slot registry enforces a hard cap of three decoded images', () => {
  const slots = core.createSlotRegistry(3);
  slots.acquire('a', 'committed ref');
  slots.acquire('b', 'committed try');
  assert.equal(slots.size, 2);
  assert.ok(slots.canAcquire(1));
  slots.acquire('c', 'transient probe');
  assert.equal(slots.size, 3);
  assert.throws(() => slots.acquire('d', 'would be fourth'));
  slots.release('c');
  assert.doesNotThrow(() => slots.acquire('e', 'probe after release'));
});

test('interleaved swaps: only the last generation commits; failures keep the old overlay', () => {
  const session = core.createSwapSession();
  assert.equal(session.currentGeneration, 0);

  const g1 = session.begin(); // first rapid choice
  const g2 = session.begin(); // second rapid choice supersedes it
  const g3 = session.begin(); // third (latest) choice is what counts
  assert.equal(g3, 3);
  assert.ok(session.isStale(g1));
  assert.ok(session.isStale(g2));
  assert.ok(session.isCurrent(g3));

  // g1 must be refused when it tries to commit late.
  assert.throws(() => session.commit(g1));
  assert.equal(session.lastCommittedGeneration, 0);

  // g3 fails (bad image / coincident marks): no commit, prior success remains.
  // Simulate the previous successful generation g0-style overlay via g... none.
  // Then a fresh attempt g4 succeeds and becomes the retained overlay.
  const g4 = session.begin();
  session.commit(g4);
  assert.equal(session.lastCommittedGeneration, g4);

  // A late-arriving result from g3 cannot mutate the committed state.
  assert.ok(session.isStale(g3));
  assert.throws(() => session.commit(g3));
  assert.equal(session.lastCommittedGeneration, g4);
});

test('interleaved slot simulation never exceeds three simultaneous bitmaps', () => {
  // Replays the app's lifecycle: two committed bitmaps + one serialised probe.
  const slots = core.createSlotRegistry(3);
  const live = new Map();
  const hold = (token, label) => { slots.acquire(token, label); live.set(token, label); };
  const drop = (token) => { slots.release(token); live.delete(token); };

  // First successful pair.
  hold('ref-1', 'overlay1 ref');
  hold('try-1', 'overlay1 try');

  // Second pair probes one bitmap at a time, stale generations decode nothing.
  const gen1 = sessionlessBegin();
  const gen2 = gen1 + 1;
  assert.ok(gen2 > gen1);
  hold('probe-ref-2', 'probe');
  assert.equal(slots.size, 3);
  drop('probe-ref-2');
  hold('probe-try-2', 'probe');
  drop('probe-try-2');
  // Commit swaps holders atomically.
  drop('ref-1'); drop('try-1');
  hold('ref-2', 'overlay2 ref');
  hold('try-2', 'overlay2 try');
  assert.equal(slots.size, 2);
});

function sessionlessBegin() {
  // Tiny stand-in: generations are monotonically increasing integers.
  if (!sessionlessBegin.value) sessionlessBegin.value = 0;
  sessionlessBegin.value += 1;
  return sessionlessBegin.value;
}

// ---- upload coordinator (async) ---------------------------------------------

// A send() whose promises are settled manually by the test.
function manualSend() {
  const calls = [];
  const send = (entry, signal) => new Promise((resolve, reject) => {
    calls.push({ entry, signal, resolve, reject });
  });
  return { send, calls };
}

const asyncTest = async (name, fn) => { await fn(); passed += 1; console.log('  ok -', name); };

await asyncTest('upload coordinator caches per entry and dedupes in-flight requests', async () => {
  const { send, calls } = manualSend();
  const up = core.createUploadCoordinator({ maxInFlight: 2, send });
  const a = { name: 'a' };
  const b = { name: 'b' };

  const p1 = up.validate(a);
  const p2 = up.validate(a); // same entry, still in flight: dedupe
  assert.equal(calls.length, 1, 'in-flight request is reused');
  calls[0].resolve({ width: 10, height: 8 });
  const r1 = await p1;
  const r2 = await p2;
  assert.ok(r1.ok && r2.ok && r1.width === 10);

  const r3 = await up.validate(a); // settled ok: cached, no new upload
  assert.ok(r3.ok);
  assert.equal(calls.length, 1, 'ok result is cached per entry');

  up.validate(b); // a different entry is uploaded separately
  assert.equal(calls.length, 2);
  calls[1].resolve({ width: 1, height: 1 });
  await up.validate(b);
});

await asyncTest('upload coordinator caps in-flight at two and queues the rest', async () => {
  const { send, calls } = manualSend();
  const up = core.createUploadCoordinator({ maxInFlight: 2, send });
  const entries = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const pendingAll = entries.map((e) => up.validate(e));
  assert.equal(calls.length, 2, 'third upload waits for a slot');
  assert.equal(up.inFlight, 2);
  assert.equal(up.queued, 1);

  calls[0].resolve({ width: 1, height: 1 });
  await pendingAll[0];
  assert.equal(calls.length, 3, 'a freed slot starts the queued upload');
  assert.equal(up.inFlight, 2);

  calls[1].resolve({ width: 2, height: 2 });
  calls[2].resolve({ width: 3, height: 3 });
  await Promise.all(pendingAll);
  assert.equal(up.inFlight, 0);
});

await asyncTest('retain cancels dead uploads and frees the slot before they respond', async () => {
  const { send, calls } = manualSend();
  const up = core.createUploadCoordinator({ maxInFlight: 2, send });
  const ref = { name: 'ref' };
  const oldTry = { name: 'old-try' };
  const newTry = { name: 'new-try' };

  const pRef = up.validate(ref);
  const pOld = up.validate(oldTry);
  assert.equal(up.inFlight, 2);
  const pNew = up.validate(newTry);
  assert.equal(calls.length, 2, 'new upload queued while both slots are busy');

  // The next submission only changed the test shot: keep ref + newTry.
  up.retain([ref, newTry]);
  assert.equal(calls.length, 3, 'new test shot is sent before the old one responds');
  assert.ok(calls[1].signal.aborted, 'stale upload is aborted');
  assert.equal(up.inFlight, 2, 'cap holds: ref + new test shot');

  const rOld = await pOld;
  assert.ok(!rOld.ok && rOld.canceled, 'cancelled upload resolves as cancelled');

  calls[0].resolve({ width: 4, height: 4 });
  calls[2].resolve({ width: 6, height: 6 });
  assert.ok((await pRef).ok);
  assert.ok((await pNew).ok);
  assert.equal(up.inFlight, 0);
});

await asyncTest('a failed entry is re-uploaded on the next validate (retry failed only)', async () => {
  let attempts = 0;
  let badAttempts = 0;
  const up = core.createUploadCoordinator({
    maxInFlight: 2,
    send: async (entry) => {
      attempts += 1;
      if (entry.fail) {
        badAttempts += 1;
        if (badAttempts === 1) throw { reason: '服务端拒绝' };
      }
      return { width: 1, height: 1 };
    },
  });
  const good = { name: 'good' };
  const bad = { name: 'bad', fail: true };

  const rGood = await up.validate(good);
  const rBad = await up.validate(bad);
  assert.ok(rGood.ok);
  assert.ok(!rBad.ok && rBad.reason === '服务端拒绝');
  assert.equal(attempts, 2);

  // Retry: the healthy entry is cached, only the failed one is re-sent.
  const rGood2 = await up.validate(good);
  const rBad2 = await up.validate(bad);
  assert.ok(rGood2.ok && rBad2.ok);
  assert.equal(attempts, 3, 'exactly one re-upload for the failed image');
});

await asyncTest('retain prunes dead entries; a re-pick (new entry) validates afresh', async () => {
  const { send, calls } = manualSend();
  const up = core.createUploadCoordinator({ maxInFlight: 2, send });
  const firstPick = { name: 'same.png' };
  up.validate(firstPick);
  calls[0].resolve({ width: 2, height: 2 });
  const r = await up.validate(firstPick);
  assert.ok(r.ok);
  assert.equal(up.inspect(firstPick).status, 'ok');

  up.retain([]); // everything dropped: settled records are pruned
  assert.equal(up.inspect(firstPick).status, 'idle');

  // Re-picking the same file is a NEW entry object and uploads again.
  const secondPick = { name: 'same.png' };
  up.validate(secondPick);
  assert.equal(calls.length, 2, 'new pick starts a fresh upload');
  calls[1].resolve({ width: 2, height: 2 });
  await up.validate(secondPick);
});

console.log(`\n${passed} core tests passed`);
