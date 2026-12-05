// overlay-core.js
// DOM-free core logic for the stop-motion overlay page.
// Runs unchanged in the browser (plain script) and under Node (ESM tests).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.OverlayCore = api;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // A point is always expressed in full-resolution image pixels: {x, y}.

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  // Two marks on the same image must not coincide.  Coincidence is judged in
  // full-pixel units; anything strictly below one pixel is unusable because the
  // scale/rotation would be numerically unstable.
  function marksCoincident(points, epsilonPx) {
    if (!Array.isArray(points) || points.length !== 2) return true;
    const [a, b] = points;
    if (!a || !b) return true;
    return distance(a, b) < (epsilonPx == null ? 1 : epsilonPx);
  }

  // Validate a full pending pair.  Returns null when everything is usable,
  // otherwise a stable machine-readable reason code:
  //   missing-marks        one of the four marks is absent
  //   ref-coincident-marks reference marks sit on the same pixel
  //   try-coincident-marks test-shot marks sit on the same pixel
  function validatePendingPair(pending, epsilonPx) {
    if (!pending) return 'missing-marks';
    const ref = pending.refMarks || [];
    const tryMarks = pending.tryMarks || [];
    if (ref.length !== 2 || tryMarks.length !== 2) return 'missing-marks';
    if (ref.some((p) => !p) || tryMarks.some((p) => !p)) return 'missing-marks';
    if (marksCoincident(ref, epsilonPx)) return 'ref-coincident-marks';
    if (marksCoincident(tryMarks, epsilonPx)) return 'try-coincident-marks';
    return null;
  }

  // Two-point similarity transform (translation + rotation + uniform scale):
  // maps the two test-shot points onto the two reference points in order.
  // Returns { scale, radians, degrees, tx, ty } such that
  //   transformed(p) = R(rad) * (scale * p) + (tx, ty)
  // and transformed(tryMarks[i]) == refMarks[i].
  function computeSimilarity(refMarks, tryMarks) {
    const err = validatePendingPair({ refMarks, tryMarks });
    if (err) throw new Error('invalid mark pair: ' + err);

    const r1 = refMarks[0];
    const r2 = refMarks[1];
    const t1 = tryMarks[0];
    const t2 = tryMarks[1];

    const refLen = distance(r1, r2);
    const tryLen = distance(t1, t2);
    const scale = refLen / tryLen;

    const refAngle = Math.atan2(r2.y - r1.y, r2.x - r1.x);
    const tryAngle = Math.atan2(t2.y - t1.y, t2.x - t1.x);
    let radians = refAngle - tryAngle;
    // Normalise to (-pi, pi].
    while (radians <= -Math.PI) radians += 2 * Math.PI;
    while (radians > Math.PI) radians -= 2 * Math.PI;

    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    // t1 must land on r1 after scaling + rotation + translation.
    const tx = r1.x - scale * (cos * t1.x - sin * t1.y);
    const ty = r1.y - scale * (sin * t1.x + cos * t1.y);

    return {
      scale,
      radians,
      degrees: (radians * 180) / Math.PI,
      tx,
      ty,
    };
  }

  function applySimilarity(t, p) {
    const cos = Math.cos(t.radians);
    const sin = Math.sin(t.radians);
    return {
      x: t.scale * (cos * p.x - sin * p.y) + t.tx,
      y: t.scale * (sin * p.x + cos * p.y) + t.ty,
    };
  }

  // CSS matrix() is column-major: matrix(a, b, c, d, e, f)
  // corresponds to [[a c e],[b d f],[0 0 1]].
  function toCssMatrix(t) {
    const a = t.scale * Math.cos(t.radians);
    const b = t.scale * Math.sin(t.radians);
    const c = -b;
    const d = a;
    return { a, b, c, d, e: t.tx, f: t.ty };
  }

  // SwapSession is a generation counter.  Every attempt to swap in a new
  // pair starts a generation; only the latest generation is allowed to commit.
  // Earlier attempts become stale and must leave the previously committed
  // overlay untouched (the caller is responsible for discarding their work).
  function createSwapSession() {
    let generation = 0;
    let committedGeneration = 0;
    return {
      begin() {
        generation += 1;
        return generation;
      },
      isStale(gen) {
        return gen !== generation;
      },
      isCurrent(gen) {
        return gen === generation;
      },
      commit(gen) {
        if (gen !== generation) {
          throw new Error('stale generation cannot commit');
        }
        committedGeneration = gen;
      },
      get currentGeneration() {
        return generation;
      },
      get lastCommittedGeneration() {
        return committedGeneration;
      },
    };
  }

  // Decoded-image budget.  The web page may hold at most `limit` (default 3)
  // full-size decoded images at once, including any image about to be shown.
  // Holds are reference counted: the two committed overlay images keep a hold
  // each, and a short-lived validation decode takes a temporary hold.
  function createSlotRegistry(limit) {
    const max = limit == null ? 3 : limit;
    const holds = new Map(); // token -> description
    return {
      get limit() {
        return max;
      },
      get size() {
        return holds.size;
      },
      canAcquire(count) {
        return holds.size + (count || 1) <= max;
      },
      acquire(token, description) {
        if (token == null) throw new Error('acquire requires a token');
        if (holds.has(token)) return;
        if (!this.canAcquire(1)) {
          throw new Error(
            'decoded-image budget exceeded: ' + holds.size + '/' + max
          );
        }
        holds.set(token, description || 'image');
      },
      release(token) {
        holds.delete(token);
      },
      descriptions() {
        return Array.from(holds.values());
      },
    };
  }

  // Upload-validation coordinator.
  //
  // Caches each selection's server-validation result by ENTRY IDENTITY (the
  // pending-selection object): re-marking or swapping only the other image
  // reuses the entry's result, while re-picking a file — even the same name —
  // creates a new entry and is therefore validated afresh.
  //
  // At most `maxInFlight` (default 2) upload requests are unsettled at once;
  // further requests queue. `retain(liveEntries)` declares which entries are
  // still needed (current picks + the latest in-flight submission). Uploads
  // for any other entry are cancelled and their slots freed IMMEDIATELY, so a
  // newer pick's upload can be sent before the cancelled one's response would
  // have arrived. Entries that are dropped can never become needed again (a
  // re-pick is a new entry), so cancelling them eagerly is always safe.
  //
  // `send(entry, signal)` performs one upload and must resolve with a result
  // object (merged into {ok:true,...}) or throw {reason}. validate() never
  // rejects: failures resolve as {ok:false, reason}, cancellations as
  // {ok:false, canceled:true}. A failed entry is re-uploaded by the next
  // validate() call, so a retry only re-sends the images that failed.
  function createUploadCoordinator(options) {
    const opts = options || {};
    const maxInFlight = opts.maxInFlight == null ? 2 : opts.maxInFlight;
    const send = opts.send;
    if (typeof send !== 'function') {
      throw new Error('createUploadCoordinator requires a send(entry, signal) function');
    }

    const records = new Map(); // entry -> record
    const queue = []; // records waiting for a free in-flight slot
    let inFlight = 0;

    function validate(entry) {
      let rec = records.get(entry);
      if (rec && rec.status === 'ok') return Promise.resolve(rec.result);
      if (rec && rec.status === 'validating') return rec.promise;
      rec = {
        entry,
        status: 'validating',
        started: false,
        settled: false,
        reason: null,
        result: null,
        controller: new AbortController(),
        promise: null,
        resolve: null,
      };
      rec.promise = new Promise((resolve) => { rec.resolve = resolve; });
      records.set(entry, rec);
      queue.push(rec);
      pump();
      return rec.promise;
    }

    function pump() {
      while (inFlight < maxInFlight && queue.length > 0) {
        const rec = queue.shift();
        if (rec.settled) continue; // cancelled while queued
        start(rec);
      }
    }

    function start(rec) {
      rec.started = true;
      inFlight += 1;
      // The upload is sent synchronously: when retain() frees a slot, the
      // replacement request goes out in the same tick, before the cancelled
      // request's response could have arrived.
      let outcome;
      try {
        outcome = send(rec.entry, rec.controller.signal);
      } catch (err) {
        settle(rec, failureOf(err));
        return;
      }
      Promise.resolve(outcome).then(
        (result) => settle(rec, Object.assign({ ok: true }, result)),
        (err) => settle(rec, failureOf(err))
      );
    }

    function failureOf(err) {
      return {
        ok: false,
        reason: (err && err.reason) || (err && err.message) || '上传失败',
      };
    }

    function settle(rec, outcome) {
      if (rec.settled) return; // late response after a cancellation
      rec.settled = true;
      inFlight -= 1;
      if (outcome.ok) {
        rec.status = 'ok';
        rec.result = outcome;
      } else {
        rec.status = 'error';
        rec.reason = outcome.reason;
      }
      rec.resolve(outcome);
      pump();
    }

    function cancel(rec) {
      if (rec.settled) return;
      rec.settled = true;
      if (rec.started) {
        // Free the slot NOW: the aborted request is finished as far as this
        // page is concerned, so its replacement may be sent at once.
        inFlight -= 1;
        try { rec.controller.abort(); } catch (_) { /* best effort */ }
      }
      rec.status = 'idle';
      rec.resolve({ ok: false, canceled: true, reason: '已被更新的选择取代' });
    }

    function retain(liveEntries) {
      const live = new Set(liveEntries);
      Array.from(records.entries()).forEach(([entry, rec]) => {
        if (live.has(entry)) return;
        if (rec.status === 'validating') cancel(rec);
        records.delete(entry); // dead entries can never be needed again
      });
      pump();
    }

    return {
      validate,
      retain,
      get inFlight() { return inFlight; },
      get queued() { return queue.length; },
      inspect(entry) {
        const rec = records.get(entry);
        if (!rec) return { status: 'idle', reason: null };
        return { status: rec.status, reason: rec.reason };
      },
    };
  }

  // Human-readable Chinese reason text used by the UI.
  const REASON_TEXT_ZH = {
    'missing-marks': '标记不完整：每张图都需要按相同顺序标两个布景点',
    'ref-coincident-marks': '参考帧的两个标记重合，无法确定旋转与缩放',
    'try-coincident-marks': '试拍帧的两个标记重合，无法确定旋转与缩放',
    'bad-ref-image': '参考帧图片无效：不是可用的 PNG 或已损坏',
    'bad-try-image': '试拍帧图片无效：不是可用的 PNG 或已损坏',
    'rejected-stale': '已被后续选择取代：只认最后一次选择',
    'server-error': '服务端校验失败，请稍后重试',
  };

  return {
    distance,
    marksCoincident,
    validatePendingPair,
    computeSimilarity,
    applySimilarity,
    toCssMatrix,
    createSwapSession,
    createSlotRegistry,
    createUploadCoordinator,
    REASON_TEXT_ZH,
  };
});
