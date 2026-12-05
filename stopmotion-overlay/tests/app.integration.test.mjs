// Integration tests for app.js inside a sandboxed fake browser environment.
// No real DOM is available, so we provide just enough stub surface:
// elements with addEventListener/getContext/style/classList, createImageBitmap,
// fetch, and window.  These tests focus on the swap lifecycle, the 3-image
// budget and interleaved (rapid successive) pair changes.
//
// Run: node tests/app.integration.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log('  ok -', name); };

// ---- fakes ----------------------------------------------------------------

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

function makeElement(id) {
  const listeners = new Map();
  const el = {
    id,
    width: 360,
    height: 240,
    style: {},
    classList: makeClassList(),
    disabled: false,
    hidden: false,
    textContent: '',
    files: null,
    value: '55',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      return (listeners.get(type) || []).map((fn) => fn(event));
    },
    getContext() {
      return {
        clearRect() {}, drawImage() {}, fillText() {}, beginPath() {},
        arc() {}, fill() {}, stroke() {}, fillRect() {},
      };
    },
  };
  return el;
}

class FakeFormData {
  constructor() { this.pairs = []; }
  append(key, value) { this.pairs.push([key, value]); }
  get(key) { const found = this.pairs.find(([k]) => k === key); return found ? found[1] : null; }
}

function makeEnvironment(options = {}) {
  const ids = [
    'file-ref', 'file-try', 'canvas-ref', 'canvas-try', 'hint-ref', 'hint-try',
    'clear-ref', 'clear-try', 'marks-ref', 'marks-try', 'upload-state-ref',
    'upload-state-try', 'apply', 'opacity',
    'opacity-value', 'status', 'stage', 'layer-ref', 'layer-try',
    'transform-info', 'info-scale', 'info-rotate', 'info-translate',
    'info-residual',
  ];
  const elements = new Map(ids.map((id) => [id, makeElement(id)]));
  elements.get('stage').parentElement = { clientWidth: 800 };
  const windowListeners = new Map();

  let bitmapId = 0;
  const liveBitmaps = new Map();
  let peak = 0;
  let probeArmed = false;
  const createImageBitmap = async (file) => {
    if (options.badFiles && options.badFiles.has(file.name)) {
      throw new Error('decode failed for ' + file.name);
    }
    // The optional gate blocks swap probes only when explicitly enabled via
    // gateOnDecode; previews always run immediately.
    if (options.gateFactory && options.gateOnDecode && probeArmed) {
      await options.gateFactory();
    }
    if (options.decodeDelay) await new Promise((r) => setTimeout(r, options.decodeDelay));
    const id = ++bitmapId;
    const bitmap = {
      id,
      width: file.width,
      height: file.height,
      closed: false,
      close() {
        if (this.closed) return;
        this.closed = true;
        liveBitmaps.delete(id);
      },
    };
    liveBitmaps.set(id, bitmap);
    peak = Math.max(peak, liveBitmaps.size);
    return bitmap;
  };

  const abortError = () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
  };

  // Default fake upload endpoint. Records every started upload by file name,
  // honours AbortSignal (a cancelled upload rejects instead of responding),
  // and tracks the real on-the-wire concurrency for the two-in-flight cap.
  const fetchCalls = [];
  const uploadLog = [];
  let wireInFlight = 0;
  let wirePeak = 0;
  const awaitControls = (init) => {
    const waits = [];
    if (options.gateFactory) waits.push(Promise.resolve(options.gateFactory()));
    if (options.fetchDelay) {
      waits.push(new Promise((r) => setTimeout(r, options.fetchDelay)));
    }
    if (!waits.length) {
      if (init.signal && init.signal.aborted) return Promise.reject(abortError());
      return Promise.resolve();
    }
    const all = Promise.all(waits);
    if (!init.signal) return all.then(() => {});
    return Promise.race([
      all,
      new Promise((_, reject) => {
        if (init.signal.aborted) reject(abortError());
        else init.signal.addEventListener('abort', () => reject(abortError()), { once: true });
      }),
    ]).then(() => {
      if (init.signal.aborted) throw abortError();
    });
  };
  const defaultFetch = async (_url, init) => {
    const file = init.body && init.body.get ? init.body.get('image') : null;
    fetchCalls.push(init);
    uploadLog.push(file && file.name);
    wireInFlight += 1;
    wirePeak = Math.max(wirePeak, wireInFlight);
    try {
      await awaitControls(init);
      const reject = options.rejectUpload && options.rejectUpload(file);
      if (reject) {
        return {
          ok: false,
          status: 422,
          json: async () => ({ ok: false, reason: '服务端拒绝：' + (file && file.name) }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, width: file.width, height: file.height }),
      };
    } finally {
      wireInFlight -= 1;
    }
  };
  const fetch = options.fetch || defaultFetch;

  const sandbox = {
    console,
    setTimeout,
    Promise,
    Map,
    Set,
    Object,
    Array,
    Math,
    JSON,
    Error,
    AbortController,
    FormData: FakeFormData,
    OverlayCore: core,
    createImageBitmap,
    fetch,
  };
  sandbox.window = {
    OverlayCore: core,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  sandbox.document = {
    getElementById: (id) => elements.get(id),
  };

  const context = vm.createContext(sandbox);
  const appSource = readFileSync(
    path.join(here, '..', 'app', 'static', 'app.js'), 'utf8'
  );
  vm.runInContext(appSource, context, { filename: 'app.js' });

  return {
    elements,
    sandbox,
    overlay: sandbox.window.__overlay,
    stats: {
      get liveBitmapCount() { return liveBitmaps.size; },
      get peak() { return peak; },
      get fetchCalls() { return fetchCalls.length; },
      get uploadLog() { return uploadLog.slice(); },
      get wirePeak() { return wirePeak; },
      closedBitmapIds: () => Array.from(liveBitmaps.keys()),
    },
    chooseFile(role, file) {
      const input = elements.get(role === 'ref' ? 'file-ref' : 'file-try');
      input.files = [file];
      input.dispatch('change', { target: input });
    },
    clickApply() { probeArmed = true; elements.get('apply').dispatch('click', {}); },
    setMarks(role, marks) {
      this.overlay.pending[role].marks = marks.map((p) => ({ ...p }));
    },
    // Directly install a pending pair without going through async preview
    // decoding, so interleave tests control state with full determinism.
    injectPending(p) {
      const refFile = goodFile(p.ref, p.w, 300);
      const tryFile = goodFile(p.try, p.w, 300);
      this.overlay.pending.ref = {
        role: 'ref', file: refFile, width: p.w, height: 300, previewScale: 0.9,
        marks: p.rm.map((x) => ({ ...x })),
      };
      this.overlay.pending.try = {
        role: 'try', file: tryFile, width: p.w, height: 300, previewScale: 0.9,
        marks: p.tm.map((x) => ({ ...x })),
      };
      // Replacing the picks re-evaluates which uploads are still worth keeping.
      this.overlay.refreshRetention();
    },
    async waitForPreview(role) {
      const deadline = Date.now() + 2000;
      while (!this.overlay.pending[role] && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      if (!this.overlay.pending[role]) throw new Error('preview for ' + role + ' never loaded');
    },
    async waitForPick(role, name) {
      const deadline = Date.now() + 2000;
      const current = () => this.overlay.pending[role];
      while ((!current() || current().file.name !== name) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      if (!current() || current().file.name !== name) {
        throw new Error('pick ' + name + ' for ' + role + ' never loaded');
      }
    },
    statusText() { return elements.get('status').textContent; },
    statusKind() { return elements.get('status').className; },
  };
}

const goodFile = (name, width = 400, height = 300) =>
  ({ name, width, height, type: 'image/png' });
const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];

async function settle(ms = 90) {
  // The decode chain is microtask-driven; flush microtasks first so chained
  // previews actually run, then allow any decode/fetch-delay timers to elapse.
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

// ---- tests ----------------------------------------------------------------

await test('successful swap commits two bitmaps and holds peak at three', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('a-ref.png'));
  env.chooseFile('try', goodFile('a-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();

  // After painting, bitmaps are closed and slots released: displayed pixels
  // live in the canvas backing stores, so the steady state holds none.
  assert.equal(env.stats.liveBitmapCount, 0, 'bitmaps released after paint');
  assert.ok(env.overlay.committed, 'overlay committed');
  assert.ok(env.stats.peak <= 3, 'peak decoded images must stay <= 3, got ' + env.stats.peak);
  assert.ok(env.statusKind().includes('ok'));
  assert.equal(env.overlay.slots.size, 0);

  // The committed transform maps both try marks onto the ref marks.
  const t = env.overlay.committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(Math.abs(q.x - refMarks[i].x) < 1e-9);
    assert.ok(Math.abs(q.y - refMarks[i].y) < 1e-9);
  }

  // The on-screen CSS transform must scale first then apply the similarity, so
  // the marks still coincide after the responsive fit (here fit === 1).
  const css = env.elements.get('layer-try').style.transform;
  assert.ok(css.startsWith('scale(1) matrix('), 'unexpected transform order: ' + css);
  const nums = css.match(/-?\d+(\.\d+)?/g).map(Number);
  const [a, b, c, d, e, f] = nums.slice(1);
  const m = core.toCssMatrix(t);
  assert.ok(Math.abs(a - m.a) < 1e-6 && Math.abs(b - m.b) < 1e-6);
  assert.ok(Math.abs(e - m.e) < 1e-6 && Math.abs(f - m.f) < 1e-6);
});

await test('coincident marks reject the pair and leave no overlay behind', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('b-ref.png'));
  env.chooseFile('try', goodFile('b-try.png'));
  await settle();
  // Picks are validated eagerly, so both uploads already happened at selection.
  assert.equal(env.stats.fetchCalls, 2, 'eager validation uploads each pick once');
  env.setMarks('ref', [{ x: 10, y: 10 }, { x: 10.4, y: 10 }]);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, null);
  assert.ok(env.statusText().includes('参考帧的两个标记重合'));
  assert.equal(env.stats.fetchCalls, 2, 'mark validation adds no server calls');
});

await test('server-rejected image explains the reason and keeps the old overlay', async () => {
  // The server rejects any upload of the bad test-shot file.
  const env = makeEnvironment({
    rejectUpload: (file) => file && file.name === 'c-try-bad.png',
  });
  env.chooseFile('ref', goodFile('c-ref.png'));
  env.chooseFile('try', goodFile('c-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const firstOverlay = env.overlay.committed;
  assert.ok(firstOverlay, 'first pair commits');

  // Second pair with a bad test-shot image.
  env.chooseFile('ref', goodFile('d-ref.png'));
  env.chooseFile('try', goodFile('c-try-bad.png'));
  await settle();
  env.setMarks('ref', [{ x: 1, y: 1 }, { x: 2, y: 2 }]);
  env.setMarks('try', [{ x: 3, y: 3 }, { x: 4, y: 4 }]);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, firstOverlay, 'previous overlay retained');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.ok(env.statusText().includes('服务端拒绝'));
  assert.equal(env.stats.liveBitmapCount, 0, 'no bitmaps linger after a rejected swap');
  // The healthy reference frame was uploaded exactly once; only the bad test
  // shot was retried (once eagerly, once at submit).
  const uploads = env.stats.uploadLog;
  assert.equal(uploads.filter((n) => n === 'd-ref.png').length, 1);
  assert.equal(uploads.filter((n) => n === 'c-try-bad.png').length, 2);
});

await test('interleaved swaps: only the last selection commits', async () => {
  // Deterministic interleave. Probe decodes block on a shared gate, and the
  // three applies are fired synchronously back-to-back, so generations 1-3 all
  // exist (with 1 and 2 stale) before any full-size decode completes. When the
  // gate opens, only generation 3 decodes and commits.
  const sharedGate = createGate();
  const env = makeEnvironment({
    gateFactory: () => sharedGate.promise,
    gateOnDecode: true,
  });

  const pairs = [
    { ref: 'e1-ref.png', try: 'e1-try.png', w: 400, rm: refMarks, tm: tryMarks },
    { ref: 'e2-ref.png', try: 'e2-try.png', w: 410,
      rm: [{ x: 5, y: 5 }, { x: 55, y: 55 }],
      tm: [{ x: 8, y: 2 }, { x: 40, y: 60 }] },
    { ref: 'e3-ref.png', try: 'e3-try.png', w: 420,
      rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
      tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }] },
  ];

  // Synchronous burst: inject each pair and click apply with no await, so each
  // applySwap snapshots a distinct, deterministic pending state and all three
  // generations are created before the first decode can resolve.
  for (const p of pairs) {
    env.injectPending(p);
    env.clickApply();
  }
  await tick();

  assert.equal(env.overlay.session.currentGeneration, 3);
  assert.equal(env.overlay.committed, null, 'nothing commits while the gate is closed');

  sharedGate.resolveAll();
  await settle();
  await settle();

  assert.equal(env.overlay.session.lastCommittedGeneration, 3);
  assert.ok(env.overlay.committed, 'an overlay must exist');
  assert.equal(env.overlay.committed.dims.ref.width, 420, 'latest pair wins');
  assert.ok(env.stats.peak <= 3, 'peak=' + env.stats.peak);
  assert.equal(env.stats.liveBitmapCount, 0, 'winning pair released its bitmaps after paint');
});

function createGate() {
  const waiters = [];
  return {
    promise: new Promise((resolve) => waiters.push(resolve)),
    resolveAll() { waiters.forEach((r) => r()); },
  };
}
function tick() { return new Promise((r) => setTimeout(r, 1)); }

async function waitFor(cond, what) {
  const deadline = Date.now() + 2000;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (!cond()) throw new Error('timed out waiting for ' + what);
}

await test('latest of rapid choices failing keeps the last successful overlay', async () => {
  // First a healthy overlay exists; then the newest choice carries a bad image.
  const env = makeEnvironment({ badFiles: new Set(['f-try-bad.png']) });
  env.chooseFile('ref', goodFile('f-ref.png'));
  env.chooseFile('try', goodFile('f-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const good = env.overlay.committed;

  // The newest pair references a bad test-shot image. Inject pending directly
  // (the preview path would already have flagged the file) so we exercise the
  // swap-time decode rejection and confirm the previous overlay is retained.
  env.injectPending({
    ref: 'f-ref-2.png', try: 'f-try-bad.png', w: 400,
    rm: [{ x: 1, y: 1 }, { x: 20, y: 20 }],
    tm: [{ x: 2, y: 2 }, { x: 22, y: 22 }],
  });
  env.clickApply();
  await settle();

  assert.equal(env.overlay.committed, good, 'failed newest pair keeps old overlay');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.equal(env.stats.liveBitmapCount, 0, 'failed probe releases its bitmap');
});

await test('a second healthy swap on top of an existing overlay never exceeds three slots', async () => {
  // Regression for the 3-image cap: two consecutive successful pairs must both
  // commit. Because bitmaps are released right after painting, a later swap
  // never has to make room by evicting the overlay already on screen.
  const env = makeEnvironment();
  env.injectPending({
    ref: 'h1-ref.png', try: 'h1-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'first pair commits');
  assert.equal(env.stats.liveBitmapCount, 0);
  assert.ok(env.stats.peak <= 3, 'peak after first swap=' + env.stats.peak);

  env.injectPending({
    ref: 'h2-ref.png', try: 'h2-try.png', w: 420,
    rm: [{ x: 10, y: 10 }, { x: 60, y: 60 }],
    tm: [{ x: 12, y: 8 }, { x: 50, y: 64 }],
  });
  env.clickApply();
  await settle();

  assert.ok(env.statusKind().includes('ok'), 'second swap succeeds: ' + env.statusText());
  assert.equal(env.overlay.committed.dims.ref.width, 420);
  assert.equal(env.stats.liveBitmapCount, 0, 'new pair released after painting');
  assert.ok(env.stats.peak <= 3, 'peak across both swaps=' + env.stats.peak);
});

await test('opacity slider stays live while no swap is in flight and after commits', async () => {
  const env = makeEnvironment();
  const slider = env.elements.get('opacity');
  const tryLayer = env.elements.get('layer-try');
  slider.value = '80';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.8', 'opacity adjustable before first swap');

  env.chooseFile('ref', goodFile('g-ref.png'));
  env.chooseFile('try', goodFile('g-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  slider.value = '30';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.3');
});

await test('a failed preview does not poison the shared decode lock for a later swap', async () => {
  // The bad preview decodes inside the same serial lock; its rejection must be
  // swallowed by the lock chain so the subsequent healthy swap still runs.
  const env = makeEnvironment({ badFiles: new Set(['bad-preview.png']) });
  env.chooseFile('ref', goodFile('bad-preview.png'));
  await settle();
  assert.equal(env.overlay.pending.ref, null, 'bad preview leaves no pending ref');

  env.injectPending({
    ref: 'ok-ref.png', try: 'ok-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'swap still works after a failed preview');
  assert.ok(env.statusKind().includes('ok'));
});

// ---- upload-validation reuse, two-in-flight cap and preemption -------------

await test('re-marking or swapping only the test shot reuses the reference upload', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('keep-ref.png'));
  env.chooseFile('try', goodFile('try-1.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'first pair commits');
  assert.deepEqual(env.stats.uploadLog, ['keep-ref.png', 'try-1.png']);

  // Re-mark the reference and swap ONLY the test shot.
  env.setMarks('ref', [{ x: 95, y: 85 }, { x: 290, y: 200 }]);
  env.chooseFile('try', goodFile('try-2.png'));
  await env.waitForPick('try', 'try-2.png');
  await settle();
  env.setMarks('try', tryMarks);
  env.clickApply();
  // Both validations are already cached, so the submit does not wait for uploads.
  assert.ok(env.statusText().includes('直接试解码'), 'cached pair skips upload wait: ' + env.statusText());
  await settle();

  assert.ok(env.statusKind().includes('ok'), 'second swap commits: ' + env.statusText());
  const uploads = env.stats.uploadLog;
  assert.equal(uploads.filter((n) => n === 'keep-ref.png').length, 1,
    'reference frame must not be re-uploaded after re-marking');
  assert.equal(uploads.filter((n) => n === 'try-1.png').length, 1);
  assert.equal(uploads.filter((n) => n === 'try-2.png').length, 1,
    'only the new test shot is uploaded');
  assert.equal(uploads.length, 3, 'no duplicate uploads at all');
});

await test('re-picking the same file name validates it again', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('same-ref.png'));
  env.chooseFile('try', goodFile('same-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed);

  // Same name, but a new pick is a new selection and must be re-validated.
  env.chooseFile('ref', goodFile('same-ref.png'));
  await env.waitForPick('ref', 'same-ref.png');
  await settle();
  assert.equal(env.stats.uploadLog.filter((n) => n === 'same-ref.png').length, 2,
    'a re-picked file is uploaded again even with the same name');

  env.setMarks('ref', refMarks);
  env.clickApply();
  await settle();
  assert.ok(env.statusKind().includes('ok'));
  assert.equal(env.stats.uploadLog.filter((n) => n === 'same-try.png').length, 1,
    'the untouched test shot is still not re-uploaded');
});

await test('full upload slots: swapping only the test shot preempts the old upload', async () => {
  // Per-file gates hold every upload until the test opens it. Both slots are
  // busy when the second submission arrives, which must cancel the stale test
  // shot's upload and send the new one BEFORE the old one could respond.
  const gates = new Map();
  const started = [];
  const aborted = [];
  let wireNow = 0;
  let wireMax = 0;
  const gatedFetch = (_url, init) => {
    const file = init.body.get('image');
    const name = file.name;
    started.push(name);
    wireNow += 1;
    wireMax = Math.max(wireMax, wireNow);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        gates.delete(name);
        if (init.signal) init.signal.removeEventListener('abort', onAbort);
      };
      const open = () => {
        cleanup();
        wireNow -= 1;
        resolve({
          ok: true, status: 200,
          json: async () => ({ ok: true, width: file.width, height: file.height }),
        });
      };
      const onAbort = () => {
        cleanup();
        wireNow -= 1;
        aborted.push(name);
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };
      gates.set(name, open);
      if (init.signal) {
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  };
  const env = makeEnvironment({ fetch: gatedFetch });

  env.chooseFile('ref', goodFile('busy-ref.png'));
  env.chooseFile('try', goodFile('busy-try-1.png'));
  await waitFor(() => started.length >= 2, 'first two uploads to start');
  assert.equal(env.overlay.uploads.inFlight, 2, 'both upload slots busy');

  // First submission keeps both uploads needed (deduped, not re-sent).
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await tick();
  assert.equal(started.length, 2, 'submitting the same pair starts no new uploads');

  // Pick a new test shot: its eager upload must queue behind the busy slots.
  env.chooseFile('try', goodFile('busy-try-2.png', 430, 300));
  await env.waitForPick('try', 'busy-try-2.png');
  await tick();
  assert.equal(started.length, 2, 'no slot for the new test shot yet');
  assert.equal(env.overlay.uploads.queued, 1, 'new test shot waits for a slot');

  // Submit again: only the test shot changed. The reference upload is reused,
  // the stale test-shot upload is cancelled, and the new one goes out at once.
  env.setMarks('try', tryMarks);
  env.clickApply();
  await tick();
  assert.deepEqual(started, ['busy-ref.png', 'busy-try-1.png', 'busy-try-2.png'],
    'new test shot uploaded before the old one could respond');
  assert.deepEqual(aborted, ['busy-try-1.png'], 'stale test-shot upload cancelled');
  assert.equal(env.overlay.uploads.inFlight, 2, 'cap still holds after preemption');
  assert.ok(wireMax <= 2, 'on-the-wire concurrency never exceeded two, saw ' + wireMax);

  // The stale first submission must not commit; open the two live gates.
  gates.get('busy-ref.png')();
  gates.get('busy-try-2.png')();
  await settle();
  assert.equal(env.overlay.session.lastCommittedGeneration, 2, 'only the last submission commits');
  assert.ok(env.overlay.committed, 'second pair commits');
  assert.equal(env.overlay.committed.dims.try.width, 430, 'the newest test shot is on stage');
  assert.equal(env.stats.liveBitmapCount, 0);
});

await test('retry after a single-side failure re-uploads only the failed image', async () => {
  let rejectBad = true;
  const env = makeEnvironment({
    rejectUpload: (file) => rejectBad && file && file.name === 'flaky-try.png',
  });
  env.chooseFile('ref', goodFile('solid-ref.png'));
  env.chooseFile('try', goodFile('flaky-try.png'));
  await settle();

  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, null, 'failed pair does not commit');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.ok(env.statusText().includes('服务端拒绝'));
  let uploads = env.stats.uploadLog;
  assert.equal(uploads.filter((n) => n === 'solid-ref.png').length, 1,
    'healthy reference uploaded once, never retried');
  assert.equal(uploads.filter((n) => n === 'flaky-try.png').length, 2,
    'failed test shot uploaded once eagerly and once at submit');

  // The server recovers; retrying re-sends ONLY the failed image.
  rejectBad = false;
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'retry commits');
  uploads = env.stats.uploadLog;
  assert.equal(uploads.filter((n) => n === 'solid-ref.png').length, 1,
    'reference still not re-uploaded on retry');
  assert.equal(uploads.filter((n) => n === 'flaky-try.png').length, 3,
    'only the previously failed image is re-uploaded');
});

await test('fixed response delay: discard a previewed test shot, submit another', async () => {
  // Mirrors the delivery scenario: with a fixed 150 ms server delay, preview a
  // test shot, discard it, pick another, mark and submit. Record what was
  // uploaded and whether the submit still had to wait for uploads.
  const env = makeEnvironment({ fetchDelay: 150 });
  env.chooseFile('ref', goodFile('delay-ref.png'));
  env.chooseFile('try', goodFile('delay-try-1.png'));
  await env.waitForPick('try', 'delay-try-1.png');

  // Discard the first test shot before its validation returns; pick another.
  env.chooseFile('try', goodFile('delay-try-2.png', 440, 300));
  await env.waitForPick('try', 'delay-try-2.png');
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);

  env.clickApply();
  const inFlightAtApply = env.overlay.uploads.inFlight;
  assert.ok(inFlightAtApply > 0, 'submit happens while uploads are still in flight');
  assert.ok(env.statusText().includes('正在上传校验'),
    'submit must wait for the in-flight validation: ' + env.statusText());
  await settle(400);

  assert.ok(env.overlay.committed, 'pair commits after the in-flight validation');
  assert.equal(env.overlay.committed.dims.try.width, 440);
  const uploads = env.stats.uploadLog;
  assert.deepEqual(uploads, ['delay-ref.png', 'delay-try-1.png', 'delay-try-2.png'],
    'discarded pick was uploaded eagerly, then the replacement; nothing twice');

  // Submitting the same pair again needs no upload and does not wait.
  const before = uploads.length;
  env.clickApply();
  assert.ok(env.statusText().includes('直接试解码'),
    'second submit reuses cached validations: ' + env.statusText());
  await settle(400);
  assert.equal(env.stats.uploadLog.length, before, 'no further uploads');
  assert.ok(env.statusKind().includes('ok'));
});

console.log(`\n${passed} app.js integration tests passed`);
