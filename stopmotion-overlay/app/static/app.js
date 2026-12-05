// app.js — browser wiring: file picking, marking, overlay swap lifecycle.
// All pure math/session/budget logic lives in overlay-core.js (OverlayCore).
//
// Decoded-image budget (hard requirement: <= 3 full-size decoded images at
// once, including ones about to be displayed):
//   * A full-size ImageBitmap is acquired only to paint a canvas, and is
//     closed immediately afterwards, so the displayed overlay keeps no bitmap.
//   * Previews and swap probes share one serial lock, so at most one transient
//     bitmap exists at a time; a swap briefly holds its two new bitmaps
//     together (peak 2), always within the cap of three.
//   * Canvas backing stores are draw targets, not "decoded images", and the
//     previews are deliberately downscaled.
//
// Upload-validation reuse (hard requirement: <= 2 in-flight upload requests):
//   * Each file pick is a new "entry"; its server-validation result is cached
//     on the entry, so re-marking or swapping only the other image never
//     re-uploads it, while re-picking a file (even the same name) does.
//   * Picks are validated eagerly; the submit path reuses those results and
//     only uploads what is missing or previously failed.
//   * When both in-flight slots are busy, uploads for entries the latest
//     submission no longer needs are cancelled to make room at once.

(function () {
  'use strict';

  const core = window.OverlayCore;

  const slots = core.createSlotRegistry(3);
  const session = core.createSwapSession();

  const MAX_PREVIEW_W = 360;
  const MAX_PREVIEW_H = 300;

  const el = {
    fileRef: document.getElementById('file-ref'),
    fileTry: document.getElementById('file-try'),
    canvasRef: document.getElementById('canvas-ref'),
    canvasTry: document.getElementById('canvas-try'),
    hintRef: document.getElementById('hint-ref'),
    hintTry: document.getElementById('hint-try'),
    clearRef: document.getElementById('clear-ref'),
    clearTry: document.getElementById('clear-try'),
    marksRef: document.getElementById('marks-ref'),
    marksTry: document.getElementById('marks-try'),
    uploadStateRef: document.getElementById('upload-state-ref'),
    uploadStateTry: document.getElementById('upload-state-try'),
    apply: document.getElementById('apply'),
    opacity: document.getElementById('opacity'),
    opacityValue: document.getElementById('opacity-value'),
    status: document.getElementById('status'),
    stage: document.getElementById('stage'),
    layerRef: document.getElementById('layer-ref'),
    layerTry: document.getElementById('layer-try'),
    info: document.getElementById('transform-info'),
    infoScale: document.getElementById('info-scale'),
    infoRotate: document.getElementById('info-rotate'),
    infoTranslate: document.getElementById('info-translate'),
    infoResidual: document.getElementById('info-residual'),
  };

  // pending[role] = {
  //   role, file, width, height (full px), previewScale,
  //   marks: [{x,y} in FULL pixels]
  // }
  // Each pending object is also the upload-coordinator ENTRY: its identity
  // keys the cached server-validation result. Re-marking mutates the object
  // (identity kept, result reused); a new pick creates a new object, so a
  // re-picked file — even with the same name — is validated afresh.
  const pending = { ref: null, try: null };
  // Committed overlay state (null until first successful swap). The decoded
  // bitmaps are only held long enough to paint the two canvases, then closed;
  // what stays on screen lives in the canvas backing stores, so the steady
  // state holds ZERO full-size decoded images and a swap peaks at two.
  // committed = { dims, marks, transform }
  let committed = null;
  let previewSerial = { ref: 0, try: 0 };
  let tokenSerial = 0;
  const nextToken = (role) => 'tok-' + role + '-' + (++tokenSerial);

  function setStatus(text, kind) {
    el.status.textContent = text || '';
    el.status.className = 'status' + (kind ? ' ' + kind : '');
  }

  function reasonText(code, detail) {
    const base = core.REASON_TEXT_ZH[code] || code;
    return detail ? base + '（' + detail + '）' : base;
  }

  // ---------- preview rendering (small canvas, transient full-size decode) --

  function drawPreview(role) {
    const state = pending[role];
    const target = role === 'ref' ? el.canvasRef : el.canvasTry;
    const hint = role === 'ref' ? el.hintRef : el.hintTry;
    const ctx = target.getContext('2d');
    if (!state) {
      ctx.clearRect(0, 0, target.width, target.height);
      hint.textContent = '未选片';
      hint.style.display = 'flex';
      return;
    }
    hint.style.display = 'none';
    ctx.clearRect(0, 0, target.width, target.height);
    const color = role === 'ref' ? '#e0a458' : '#6fb7d9';
    state.marks.forEach((p, i) => {
      const x = p.x * state.previewScale;
      const y = p.y * state.previewScale;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#14171c';
      ctx.stroke();
      ctx.fillStyle = '#14171c';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    if (state.marks.length < 2) {
      ctx.fillStyle = 'rgba(231,235,240,0.85)';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('点第 ' + (state.marks.length + 1) + ' 个布景点', 10, target.height - 12);
    }
  }

  function refreshMarkState(role) {
    const state = pending[role];
    const count = state ? state.marks.length : 0;
    const markEl = role === 'ref' ? el.marksRef : el.marksTry;
    const clearBtn = role === 'ref' ? el.clearRef : el.clearTry;
    markEl.textContent = '标记 ' + count + '/2';
    clearBtn.disabled = count === 0;
    el.apply.disabled = !(pending.ref && pending.try);
  }

  // Strictly serial latest-wins decode lock. Only ONE task body runs at a
  // time, so full-size decodes never overlap. A swap's two bitmaps are the
  // most that coexist, and previews run alone, keeping the decoded-image peak
  // at two — within the cap of three. A task that is stale by the time it
  // acquires the lock resolves immediately without decoding or holding a slot;
  // when swaps are queued back-to-back, only the newest generation decodes.
  let lockTail = Promise.resolve();
  function withFullDecodeLock(task, isStale) {
    const run = lockTail.then(() => {
      if (isStale && isStale()) return undefined;
      return task();
    });
    // The lock chain itself never rejects; callers still get the real
    // rejection through `run`, and one failed task cannot block later ones.
    lockTail = run.then(() => {}, () => {});
    return run;
  }

  function loadPreview(role, file) {
    const mySerial = ++previewSerial[role];
    return withFullDecodeLock(async () => {
      if (mySerial !== previewSerial[role]) return; // a newer choice for THIS role
      const token = nextToken('preview-' + role);
      let bitmap;
      try {
        // Full-size decode: counted against the 3-image budget, then closed.
        slots.acquire(token, '预览解码 ' + role);
        bitmap = await createImageBitmap(file);
        const scale = Math.min(
          MAX_PREVIEW_W / bitmap.width,
          MAX_PREVIEW_H / bitmap.height,
          1
        );
        const target = role === 'ref' ? el.canvasRef : el.canvasTry;
        target.width = Math.max(1, Math.round(bitmap.width * scale));
        target.height = Math.max(1, Math.round(bitmap.height * scale));
        target.getContext('2d').drawImage(bitmap, 0, 0, target.width, target.height);
        pending[role] = {
          role,
          file,
          width: bitmap.width,
          height: bitmap.height,
          previewScale: scale,
          marks: [],
        };
        // The previous pick for this role is dead: cancel its upload if one
        // is still in flight, then validate the new pick eagerly.
        refreshUploadRetention();
        eagerValidate(role, pending[role]);
      } catch (err) {
        pending[role] = null;
        refreshUploadRetention();
        setStatus(
          reasonText(role === 'ref' ? 'bad-ref-image' : 'bad-try-image', err.message),
          'error'
        );
      } finally {
        if (bitmap) bitmap.close();
        slots.release(token);
        drawPreview(role);
        refreshMarkState(role);
        paintUploadState(role);
      }
    }, () => mySerial !== previewSerial[role]);
  }

  // ---------- canvas marking ------------------------------------------------

  function canvasToFullPoint(canvas, state, ev) {
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    const backingX = (cssX / rect.width) * canvas.width;
    const backingY = (cssY / rect.height) * canvas.height;
    return {
      x: backingX / state.previewScale,
      y: backingY / state.previewScale,
    };
  }

  function bindCanvas(role, canvas) {
    canvas.addEventListener('click', (ev) => {
      const state = pending[role];
      if (!state) return;
      const p = canvasToFullPoint(canvas, state, ev);
      // First two clicks are marks 1 then 2; a third click restarts the pair.
      if (state.marks.length >= 2) state.marks = [p];
      else state.marks.push(p);
      drawPreview(role);
      refreshMarkState(role);
    });
  }
  bindCanvas('ref', el.canvasRef);
  bindCanvas('try', el.canvasTry);

  el.clearRef.addEventListener('click', () => {
    if (pending.ref) { pending.ref.marks = []; drawPreview('ref'); refreshMarkState('ref'); }
  });
  el.clearTry.addEventListener('click', () => {
    if (pending.try) { pending.try.marks = []; drawPreview('try'); refreshMarkState('try'); }
  });

  el.fileRef.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    // Reset the input so re-picking the SAME file fires `change` again: a
    // re-picked file is a new selection and must be re-validated.
    e.target.value = '';
    if (file) void loadPreview('ref', file);
  });
  el.fileTry.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) void loadPreview('try', file);
  });

  // ---------- opacity: always adjustable, even while swapping ---------------

  el.opacity.addEventListener('input', () => {
    const v = Number(el.opacity.value) / 100;
    el.opacityValue.textContent = el.opacity.value + '%';
    el.layerTry.style.opacity = String(v);
  });

  // ---------- server-side PNG validation (cached per pick, <= 2 in flight) --

  // One upload request. Resolves with {width, height}; throws {reason} on
  // network/validation failure. Aborted requests reject like any error — the
  // coordinator has already settled cancelled records, so it ignores them.
  async function sendValidation(entry, signal) {
    const fd = new FormData();
    fd.append('role', entry.role);
    fd.append('image', entry.file);
    console.info('[upload] 校验上传开始:', entry.role, entry.file && entry.file.name);
    let resp;
    try {
      resp = await fetch('/api/validate', { method: 'POST', body: fd, signal });
    } catch (err) {
      throw { reason: '网络错误：' + ((err && err.message) || err) };
    }
    let body = {};
    try { body = await resp.json(); } catch (_) { /* non-JSON error page */ }
    if (!resp.ok || !body.ok) {
      throw { reason: body.reason || ('HTTP ' + resp.status) };
    }
    console.info('[upload] 校验通过:', entry.role, entry.file && entry.file.name);
    return { width: body.width, height: body.height };
  }

  const uploadCoordinator = core.createUploadCoordinator({
    maxInFlight: 2,
    send: sendValidation,
  });

  // Entries the latest in-flight submission still needs. A re-pick replaces
  // `pending` but must not cancel the submission that is already uploading.
  let activeGenEntries = null;
  let swapsInFlight = 0;

  // Keep only the uploads that are still useful: the two current picks plus
  // the latest in-flight submission's pair. Everything else is cancelled and
  // its in-flight slot freed immediately.
  function refreshUploadRetention() {
    const live = [];
    if (pending.ref) live.push(pending.ref);
    if (pending.try) live.push(pending.try);
    if (activeGenEntries) {
      live.push(activeGenEntries.ref, activeGenEntries.try);
    }
    uploadCoordinator.retain(live);
  }

  function paintUploadState(role) {
    const target = role === 'ref' ? el.uploadStateRef : el.uploadStateTry;
    const state = pending[role];
    if (!state) {
      target.textContent = '';
      target.className = 'upload-state';
      return;
    }
    const info = uploadCoordinator.inspect(state);
    if (info.status === 'ok') {
      target.textContent = '服务端校验：通过（重标/换另一张图不再重传）';
      target.className = 'upload-state ok';
    } else if (info.status === 'validating') {
      target.textContent = '服务端校验：上传校验中…';
      target.className = 'upload-state busy';
    } else if (info.status === 'error') {
      target.textContent = '服务端校验：失败（' + (info.reason || '未知原因') + '）';
      target.className = 'upload-state error';
    } else {
      target.textContent = '服务端校验：待上传';
      target.className = 'upload-state';
    }
  }

  // Eager validation right after a pick decodes: by submit time the result is
  // usually already cached, so "整对换上" rarely waits for uploads. Failures
  // surface on the panel (and in the status line when no swap is running).
  function eagerValidate(role, entry) {
    const promise = uploadCoordinator.validate(entry);
    paintUploadState(role);
    promise.then((result) => {
      if (pending[role] !== entry) return; // a newer pick owns the panel now
      paintUploadState(role);
      if (!result.ok && !result.canceled && swapsInFlight === 0) {
        setStatus(
          reasonText(role === 'ref' ? 'bad-ref-image' : 'bad-try-image', result.reason),
          'error'
        );
      }
    });
  }

  // ---------- the atomic pair swap ------------------------------------------

  // Decode one full-size image under the serial lock. The caller owns the
  // returned bitmap and must close it once it has been painted. A superseded
  // generation returns null after closing/releasing everything itself.
  async function decodeCandidate(file, role, gen) {
    const token = nextToken('probe-' + role);
    let bitmap;
    let acquired = false;
    try {
      if (session.isStale(gen)) return null;
      slots.acquire(token, '换片全尺寸解码 ' + role);
      acquired = true;
      bitmap = await createImageBitmap(file);
      if (session.isStale(gen)) {
        bitmap.close();
        slots.release(token);
        return null;
      }
      return {
        bitmap,
        token,
        role,
        width: bitmap.width,
        height: bitmap.height,
      };
    } catch (err) {
      if (bitmap) bitmap.close();
      if (acquired) slots.release(token);
      err.overlayRole = role;
      throw err;
    }
  }

  function fitStage() {
    if (!committed) return;
    const { width, height } = committed.dims.ref;
    const available = el.stage.parentElement.clientWidth || width;
    const fit = Math.min(1, available / width);
    el.stage.style.width = Math.round(width * fit) + 'px';
    el.stage.style.height = Math.round(height * fit) + 'px';

    el.layerRef.style.transform = 'scale(' + fit + ')';
    el.layerRef.style.transformOrigin = '0 0';
    // CSS transforms apply left-to-right, so scale the coordinate system first,
    // then express the similarity in those scaled units (translation included).
    const m = core.toCssMatrix(committed.transform);
    const mf = {
      a: m.a, b: m.b, c: m.c, d: m.d,
      e: m.e * fit, f: m.f * fit,
    };
    el.layerTry.style.transformOrigin = '0 0';
    el.layerTry.style.transform =
      'scale(' + fit + ') matrix(' +
      [mf.a, mf.b, mf.c, mf.d, mf.e, mf.f].map((n) => n.toFixed(6)).join(', ') + ')';
  }
  window.addEventListener('resize', fitStage);

  // Paint both freshly decoded bitmaps onto the stage canvases, then release
  // them: the canvas backing stores retain the pixels without counting as
  // decoded images.
  function paintOverlay(refBitmap, tryBitmap) {
    el.layerRef.width = refBitmap.width;
    el.layerRef.height = refBitmap.height;
    el.layerRef.getContext('2d').drawImage(refBitmap, 0, 0);

    el.layerTry.width = refBitmap.width;
    el.layerTry.height = refBitmap.height;
    el.layerTry.getContext('2d').drawImage(tryBitmap, 0, 0);

    el.stage.classList.remove('empty');
    el.opacity.disabled = false;
    fitStage();
    el.layerTry.style.opacity = String(Number(el.opacity.value) / 100);
  }

  function renderCommitted() {
    const t = committed.transform;
    el.info.hidden = false;
    el.infoScale.textContent = t.scale.toFixed(6) + ' ×';
    el.infoRotate.textContent = t.degrees.toFixed(3) + '°';
    el.infoTranslate.textContent = 'x=' + t.tx.toFixed(2) + '，y=' + t.ty.toFixed(2);
    const residuals = committed.marks.try.map((p, i) => {
      const q = core.applySimilarity(t, p);
      return core.distance(q, committed.marks.ref[i]);
    });
    el.infoResidual.textContent = '最大 ' + Math.max(...residuals).toExponential(2) + ' px';
  }

  async function applySwap() {
    if (!pending.ref || !pending.try) return;
    const gen = session.begin();

    // Snapshot this generation's exact selection. Later file choices replace
    // `pending`; they must never mutate what an in-flight generation validates.
    const refState = pending.ref;
    const tryState = pending.try;
    const refFile = refState.file;
    const tryFile = tryState.file;

    // 1) Mark pair validation (full-pixel coordinates).
    const pair = {
      refMarks: refState.marks.map((p) => ({ ...p })),
      tryMarks: tryState.marks.map((p) => ({ ...p })),
    };
    const markErr = core.validatePendingPair(pair);
    if (markErr) {
      if (session.isCurrent(gen)) setStatus(reasonText(markErr), 'error');
      return;
    }

    // This submission's pair stays upload-retained until its validation
    // settles; anything older (discarded picks, superseded submissions) is
    // cancelled, freeing in-flight slots for what this generation needs.
    swapsInFlight += 1;
    const myGenEntries = { ref: refState, try: tryState };
    activeGenEntries = myGenEntries;
    refreshUploadRetention();

    try {
      const refCached = uploadCoordinator.inspect(refState).status === 'ok';
      const tryCached = uploadCoordinator.inspect(tryState).status === 'ok';
      setStatus(
        refCached && tryCached
          ? '两张图均已通过校验，直接试解码换上，旧叠图保留可调…'
          : '正在上传校验两张 PNG 并试解码，旧叠图保留可调…',
        'busy'
      );

      // 2) Server-side PNG validation, reusing this page's cached results:
      //    an unchanged pick is not re-uploaded; a previously failed one is.
      const [refResult, tryResult] = await Promise.all([
        uploadCoordinator.validate(refState),
        uploadCoordinator.validate(tryState),
      ]);
      if (activeGenEntries === myGenEntries) {
        activeGenEntries = null;
        refreshUploadRetention();
      }
      if (session.isStale(gen)) return; // a newer selection owns the UI now
      if (refResult.canceled || tryResult.canceled) return; // superseded upload
      paintUploadState('ref');
      paintUploadState('try');
      if (!refResult.ok) {
        setStatus(reasonText('bad-ref-image', refResult.reason), 'error');
        return;
      }
      if (!tryResult.ok) {
        setStatus(reasonText('bad-try-image', tryResult.reason), 'error');
        return;
      }

      // 3) Full-size decodes, serialised through one lock. A bitmap is released
      //    as soon as it has been painted, so at most the two new bitmaps ever
      //    coexist (peak 2 <= 3), regardless of how many overlays already exist.
      const decoded = await withFullDecodeLock(async () => {
        if (session.isStale(gen)) return null; // superseded before any decode
        const refDecoded = await decodeCandidate(refFile, 'ref', gen);
        if (!refDecoded) return null;
        let tryDecoded;
        try {
          tryDecoded = await decodeCandidate(tryFile, 'try', gen);
        } catch (err) {
          refDecoded.bitmap.close();
          slots.release(refDecoded.token);
          return { error: err };
        }
        if (!tryDecoded) {
          refDecoded.bitmap.close();
          slots.release(refDecoded.token);
          return null;
        }
        return { refDecoded, tryDecoded };
      }, () => session.isStale(gen));

      // `null` means this generation was superseded (skipped or returned stale).
      if (!decoded) return;
      if (decoded.error) {
        if (session.isCurrent(gen)) {
          const code = decoded.error.overlayRole === 'ref'
            ? 'bad-ref-image' : 'bad-try-image';
          setStatus(reasonText(code, decoded.error.message), 'error');
        }
        return;
      }

      const { refDecoded, tryDecoded } = decoded;

      // Re-check after the await boundary: a newer generation may have begun
      // while these bitmaps were being decoded. Discard and leave the prior
      // overlay (which lives in the canvases) untouched.
      if (session.isStale(gen)) {
        refDecoded.bitmap.close();
        tryDecoded.bitmap.close();
        slots.release(refDecoded.token);
        slots.release(tryDecoded.token);
        return;
      }

      // 4) Similarity transform from the four marks.
      let transform;
      try {
        transform = core.computeSimilarity(pair.refMarks, pair.tryMarks);
      } catch (err) {
        refDecoded.bitmap.close();
        tryDecoded.bitmap.close();
        slots.release(refDecoded.token);
        slots.release(tryDecoded.token);
        if (session.isCurrent(gen)) setStatus(err.message, 'error');
        return;
      }

      // 5) Atomic commit: compute the new state, paint both canvases, then close
      //    the bitmaps and release their slots. The previous overlay needs no
      //    explicit cleanup because it never held decoded bitmaps.
      committed = {
        dims: {
          ref: { width: refDecoded.width, height: refDecoded.height },
          try: { width: tryDecoded.width, height: tryDecoded.height },
        },
        marks: {
          ref: pair.refMarks.map((p) => ({ ...p })),
          try: pair.tryMarks.map((p) => ({ ...p })),
        },
        transform,
      };
      paintOverlay(refDecoded.bitmap, tryDecoded.bitmap);
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);

      session.commit(gen);
      renderCommitted();
      setStatus(
        '整对换上成功：缩放 ' + transform.scale.toFixed(4) +
        ' ×，旋转 ' + transform.degrees.toFixed(2) + '°',
        'ok'
      );
    } finally {
      swapsInFlight -= 1;
    }
  }

  el.apply.addEventListener('click', () => { void applySwap(); });

  // Expose internals for automated self-tests (harmless in normal use).
  window.__overlay = {
    core,
    get slots() { return slots; },
    get session() { return session; },
    get pending() { return pending; },
    get committed() { return committed; },
    get uploads() { return uploadCoordinator; },
    get swapsInFlight() { return swapsInFlight; },
    applySwap,
    refreshRetention: refreshUploadRetention,
  };
})();
