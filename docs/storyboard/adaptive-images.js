/* Adaptive picture loading for the Bark Boat reader (Miguel #23149, #23153, #23158).
 *
 * Every page picture exists twice: the light 384-px thumbnail (thumbs/NNN.webp, ~30 KB)
 * and the full picture (img.dataset.src, ~470 KB). The reader shows whatever has arrived,
 * never replaces a sharp picture by a light one, and keeps at most two downloads running.
 *
 * Speed is measured from the reader's own picture downloads (Resource Timing), so it works
 * on iPhone Safari too. The slower the line, the further ahead light pictures are loaded,
 * counted in seconds of reading. The page in view always comes first; jumping elsewhere
 * re-plans from there, so the old queue is dropped (at most two downloads finish late).
 *
 * Print is untouched: reader.js loadImage() still swaps in the full picture from data-src.
 * Text and page order are untouched: only <img>.src changes.
 *
 * window.adaptiveImages.stats exposes what the throttled test needs: speed, per-page
 * state, and every moment a page in view had no picture (count and milliseconds).
 */
(function () {
  'use strict';
  const MAX_ACTIVE = 2;
  const READ_SECONDS = 12;          // a child's page, read aloud
  const SHARP_BYTES = 480e3;        // median full picture
  const LIGHT_BYTES = 30e3;         // thumbnail
  const MIN_LIGHT_AHEAD_S = 60;     // always one minute of reading ready
  const BEHIND = 2;                 // pages behind the reader also kept light

  let pages = [];                   // {img, n, light, sharp, state, failedLight}
  let active = 0;
  let current = 0;
  let bps = 0;                      // bytes per second, EWMA; 0 = not yet measured
  let samples = 0;
  let timer = 0;
  // Downloads in progress. An Image that nothing references can be garbage-collected, and the
  // browser then cancels its request (seen as ERR_ABORTED every ~26 s on bath-magic).
  const inflight = new Set();
  const blank = new Map();          // page -> time it entered view without picture
  const stats = { bps: 0, samples: 0, blankEvents: 0, blankMs: 0, longestBlankMs: 0,
                  loads: { light: 0, sharp: 0 }, log: [] };

  const speed = () => bps || 125e3;                // unknown yet: assume a slow 1 Mbit/s
  const seconds = bytes => bytes / speed();

  function measure(url, sharing) {
    const entry = performance.getEntriesByName(new URL(url, location.href).href).pop();
    // The browser keeps only ~250 timing entries; clear them so later samples still arrive.
    performance.clearResourceTimings();
    const bytes = entry && (entry.encodedBodySize || entry.transferSize);
    const ms = entry && entry.responseEnd - entry.requestStart;
    if (!bytes || !ms || ms <= 0) return;            // served from memory cache: no sample
    if (entry.transferSize === 0) return;            // disk cache: says nothing about the line
    // Downloads running together share the line: scale the sample back to the whole line.
    const sample = bytes / (ms / 1000) * Math.max(1, sharing);
    bps = samples ? 0.7 * bps + 0.3 * sample : sample;
    samples++;
    stats.bps = Math.round(bps); stats.samples = samples;
  }

  function lightAheadPages() {
    // Slower line -> a sharp picture takes longer -> keep more light pages ready.
    const sharpS = seconds(SHARP_BYTES);
    const ahead = Math.max(MIN_LIGHT_AHEAD_S, 30 * sharpS);
    return Math.ceil(ahead / READ_SECONDS);
  }
  function sharpAheadPages() {
    // How many sharp pages the line can keep ahead of a child reading.
    const sharpS = seconds(SHARP_BYTES);
    if (sharpS > READ_SECONDS) return 0;             // can't keep up: light ahead, sharp only here
    return Math.max(1, Math.min(6, Math.floor(READ_SECONDS / sharpS)));
  }

  function nextJob() {
    const n = pages.length;
    const here = pages[current];
    const now = performance.now();
    const want = (p, kind) => p && !(p.retryAt?.[kind] > now) && (kind === 'light'
      ? p.state === 'none' && !p.lightBusy && !p.failedLight && p.img.dataset.src !== undefined
      : p.state !== 'sharp' && !p.sharpBusy);
    // 1. The page in view: sharp at once on a good line or when it has no light picture,
    //    otherwise light first.
    if (here) {
      if ((seconds(SHARP_BYTES) < 1.5 || here.failedLight) && want(here, 'sharp')) return [here, 'sharp'];
      if (want(here, 'light')) return [here, 'light'];
    }
    // 2. Light pictures ahead (and a little behind), further on a slower line.
    const la = lightAheadPages();
    for (let i = 1; i <= la && current + i < n; i++) if (want(pages[current + i], 'light')) return [pages[current + i], 'light'];
    for (let i = 1; i <= BEHIND; i++) if (want(pages[current - i], 'light')) return [pages[current - i], 'light'];
    // 3. Sharp: this page, then as many ahead as the line sustains. On a line too slow to keep
    //    sharp pictures ahead of a child, a sharp picture here (the 593 KB title cover, say) waits
    //    until twice the light buffer is ready, so it never holds up the next pages.
    const sa = sharpAheadPages();
    if (sa === 0) {
      for (let i = la + 1; i <= 2 * la && current + i < n; i++) if (want(pages[current + i], 'light')) return [pages[current + i], 'light'];
    }
    if (want(here, 'sharp')) return [here, 'sharp'];
    for (let i = 1; i <= sa && current + i < n; i++) if (want(pages[current + i], 'sharp')) return [pages[current + i], 'sharp'];
    // 4. The rest of the book, step by step: all light first, in reading order from here.
    for (let i = current + 1; i < n; i++) if (want(pages[i], 'light')) return [pages[i], 'light'];
    for (let i = current - 1; i >= 0; i--) if (want(pages[i], 'light')) return [pages[i], 'light'];
    // 5. Then sharp everywhere, nearest first, only once the light book is complete.
    for (let d = 1; d < n; d++) {
      if (want(pages[current + d], 'sharp')) return [pages[current + d], 'sharp'];
      if (want(pages[current - d], 'sharp')) return [pages[current - d], 'sharp'];
    }
    return null;
  }

  function pump() {
    while (active < MAX_ACTIVE) {
      const job = nextJob();
      if (!job) return;
      start(...job);
    }
  }

  function start(p, kind) {
    const url = kind === 'light' ? p.light : p.sharp;
    p[kind + 'Busy'] = true;
    active++;
    const probe = new Image();
    probe.decoding = 'async';
    inflight.add(probe);
    let finished = false;
    // A stalled download must not hold one of the two slots: give up after a while and retry.
    // Expected time with the line shared by both slots, three times over, plus 5 s of slack:
    // about 8 s for a light picture on weak mobile data, about 40 s for a sharp one.
    // A full picture gets at least 45 s, and every timeout on the same picture doubles its limit,
    // so a slow line can never keep cancelling the same download before it completes.
    const tries = (p.failures && p.failures[kind]) || 0;
    const base = Math.max(kind === 'light' ? 8000 : 45000,
                          5000 + 3 * MAX_ACTIVE * seconds(kind === 'light' ? LIGHT_BYTES : SHARP_BYTES));
    const limit = base * 2 ** tries;
    const stall = setTimeout(() => { probe.onload = probe.onerror = null; probe.src = ''; done(false); }, limit);
    const done = ok => {
      if (finished) return;
      finished = true;
      clearTimeout(stall);
      inflight.delete(probe);
      const sharing = active;                        // downloads running when this one ended
      active--;
      p[kind + 'Busy'] = false;
      // The print path (loadImage) may already have put the full picture in place.
      if (p.state === 'none' && p.img.dataset.src === undefined) p.state = 'sharp';
      if (ok) {
        measure(url, sharing);
        stats.loads[kind]++;
        // Never downgrade: a light picture only shows where nothing better is.
        if (kind === 'sharp' || p.state === 'none') {
          p.img.loading = 'eager';                           // already fetched: show it now
          p.img.src = url;
          if (kind === 'sharp') delete p.img.dataset.src;   // print sees it as loaded
          p.state = kind;
          seen(p);
        }
      } else {
        // Retry later with growing waits (2, 4, 8 ... 30 s). A thumbnail that fails twice is
        // treated as missing, so the page goes straight to its full picture.
        p.failures = p.failures || {};
        const tries = p.failures[kind] = (p.failures[kind] || 0) + 1;
        stats.failures = (stats.failures || 0) + 1;
        if (kind === 'light' && tries >= 3) p.failedLight = true;
        // First failure: try again at once (the line may simply have dropped one download);
        // only repeated failures wait 2, 4, 8 ... 30 s.
        const wait = tries === 1 ? 0 : Math.min(30000, 1000 * 2 ** (tries - 1));
        p.retryAt = p.retryAt || {};
        p.retryAt[kind] = performance.now() + wait;
        setTimeout(pump, wait + 10);
      }
      pump();
    };
    probe.onload = () => done(true);
    probe.onerror = () => done(false);
    probe.src = url;
  }

  function seen(p) {
    if (!blank.has(p.n)) return;
    const ms = performance.now() - blank.get(p.n);
    blank.delete(p.n);
    stats.blankMs += ms;
    stats.longestBlankMs = Math.max(stats.longestBlankMs, Math.round(ms));
    stats.log.push({ page: p.n, ms: Math.round(ms) });
  }

  function locate() {
    timer = 0;
    const mid = innerHeight / 2;
    let best = current, bestDistance = Infinity;
    pages.forEach((p, i) => {
      const r = p.img.getBoundingClientRect();
      if (r.bottom > 0 && r.top < innerHeight && p.state === 'none' && !blank.has(p.n)) {
        blank.set(p.n, performance.now());
        stats.blankEvents++;
      }
      const d = Math.abs((r.top + r.bottom) / 2 - mid);
      if (d < bestDistance) { bestDistance = d; best = i; }
    });
    if (best !== current) { current = best; pump(); }
  }
  const onScroll = () => { if (!timer) timer = setTimeout(locate, 120); };

  function begin(article) {
    pages = [...article.querySelectorAll('.scene-art img')].map(img => {
      const n = Number(img.dataset.page);
      const sharp = img.dataset.src || img.currentSrc || img.src;
      const light = img.dataset.light || (n > 0 ? `thumbs/${String(n).padStart(3, '0')}.webp` : null);
      return { img, n, sharp, light, failedLight: !light, state: img.dataset.src ? 'none' : 'sharp' };
    });
    current = 0;
    locate();
    pump();
  }

  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', onScroll, { passive: true });
  document.addEventListener('scroll', onScroll, { passive: true, capture: true });

  window.adaptiveImages = {
    start: begin,
    stats,
    state: () => pages.map(p => ({ page: p.n, state: p.state })),
  };
})();
