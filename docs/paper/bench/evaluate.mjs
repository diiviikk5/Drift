// Evaluation for the Drift paper: runs Drift's planners on real recorded
// telemetry and reports aggregate metrics (no screen content is used).
//
//   node docs/paper/bench/evaluate.mjs <sessionsDir> [<sessionsDir> ...] > results.json
//
// Each session directory holds telemetry.json (cursor samples, px, ms on the
// video timeline), keystrokes.json and session.json (resolution, offsets).
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { InteractionAnalyzer } from '../../../src/lib/zoom/InteractionAnalyzer.js';
import { buildCameraTrack, sampleCameraTrack } from '../../../src/lib/zoom/cameraTrack.js';
import { getSmoothedCursorPath } from '../../../src/lib/zoom/cursorPathSmoothing.js';
import { buildFocusSamples } from '../../../src/lib/zoom/typingFocus.js';

const MODES = {
    minimal: { minActions: 2, maxZoomedShare: 0.4 },
    every: { minActions: 1, maxZoomedShare: 1 },
};

function loadSession(dir) {
    const meta = JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8'));
    const tele = JSON.parse(readFileSync(join(dir, 'telemetry.json'), 'utf8'));
    const keys = existsSync(join(dir, 'keystrokes.json')) ? JSON.parse(readFileSync(join(dir, 'keystrokes.json'), 'utf8')) : [];
    const W = meta.width || 1920;
    const H = meta.height || 1080;
    const samples = tele
        .filter((s) => Number.isFinite(s.t) && s.t >= 0)
        .map((s) => ({ time: s.t, x: s.x / W, y: s.y / H, click: s.click || null, scroll: s.scroll ?? undefined }))
        .sort((a, b) => a.time - b.time);
    const clicks = samples.filter((s) => s.click).map((s) => ({ time: s.time, x: s.x, y: s.y, button: s.click }));
    const duration = Math.max((meta.duration_ms || 0) / 1000, samples.length ? samples[samples.length - 1].time / 1000 : 0);
    return { meta, samples, clicks, keys, duration, W, H };
}

/** Perceived camera speed (viewport widths per second, pan + log-zoom), van Wijk & Nuij metric. */
function speedAt(prev, cur, dt) {
    const wPrev = 1 / prev.scale;
    const wCur = 1 / cur.scale;
    const w = (wPrev + wCur) / 2;
    return Math.hypot(Math.hypot(cur.x - prev.x, cur.y - prev.y) / w, Math.log(wPrev / wCur)) / dt;
}

function cursorAt(samples, tMs) {
    let lo = 0;
    let hi = samples.length - 1;
    if (hi < 0 || tMs < samples[0].time) return null;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (samples[mid].time <= tMs) lo = mid; else hi = mid - 1;
    }
    return samples[lo];
}

/** Camera metrics sampled at 30 Hz over the recording. */
function cameraMetrics(camAt, samples, duration) {
    const dt = 1 / 30;
    let prev = null;
    let zoomedFrames = 0;
    let inView = 0;
    let frames = 0;
    let moving = 0;
    const speeds = [];
    let pathLength = 0;
    for (let t = 0; t <= duration; t += dt) {
        const cam = camAt(t);
        frames++;
        if (prev) {
            const v = speedAt(prev, cam, dt);
            speeds.push(v);
            pathLength += v * dt;
            if (v > 0.02) moving++;
        }
        if (cam.scale > 1.001) {
            zoomedFrames++;
            const c = cursorAt(samples, t * 1000);
            if (c) {
                const half = 0.5 / cam.scale;
                if (Math.abs(c.x - cam.x) <= half && Math.abs(c.y - cam.y) <= half) inView++;
            }
        }
        prev = cam;
    }
    speeds.sort((a, b) => a - b);
    const q = (p) => (speeds.length ? speeds[Math.min(speeds.length - 1, Math.floor(p * speeds.length))] : 0);
    return {
        zoomedShare: zoomedFrames / frames,
        cursorInViewWhileZoomed: zoomedFrames ? inView / zoomedFrames : null,
        movingShare: moving / Math.max(1, frames - 1),
        p95Speed: q(0.95),
        maxSpeed: q(1) || 0,
        pathLengthPerMin: pathLength / (duration / 60),
    };
}

/**
 * Baseline "chase cam": zoom on every click (1.5 s hold, 0.4 s ease) and keep
 * the cursor centred with a 100 ms exponential follow. A common approach in
 * auto-zoom screen recorders, implemented here only for comparison.
 */
function chaseCam(clicks, samples, scale = 1.35) {
    const hold = 1.5;
    const ease = 0.4;
    const tau = 0.1;
    const dt = 1 / 120;
    const end = (samples.length ? samples[samples.length - 1].time / 1000 : 0) + 3;
    const track = [];
    let x = 0.5;
    let y = 0.5;
    let s = 1;
    const clickT = clicks.map((c) => c.time / 1000);
    for (let t = 0; t <= end; t += dt) {
        const last = clickT.filter((c) => c <= t).pop();
        const target = last != null && t - last < hold ? scale : 1;
        const k = 1 - Math.exp(-dt / (ease / 3));
        s += (target - s) * k;
        const c = cursorAt(samples, t * 1000) || { x: 0.5, y: 0.5 };
        const a = 1 - Math.exp(-dt / tau);
        const half = 0.5 / s;
        x += (Math.min(1 - half, Math.max(half, s > 1.001 ? c.x : 0.5)) - x) * a;
        y += (Math.min(1 - half, Math.max(half, s > 1.001 ? c.y : 0.5)) - y) * a;
        track.push({ x, y, scale: s < 1.0005 ? 1 : s });
    }
    return (t) => track[Math.min(track.length - 1, Math.max(0, Math.round(t / dt)))];
}

/** Cursor smoothing metrics on a 240 Hz grid. */
function cursorMetrics(samples) {
    const moves = samples.filter((s) => !s.scroll);
    if (moves.length < 20) return null;
    const path = getSmoothedCursorPath(moves, 1.0);
    const raw = getSmoothedCursorPath(moves, 0);
    const t0 = moves[0].time;
    const t1 = moves[moves.length - 1].time;
    const step = 1000 / 240;
    const rx = [], ry = [], sx = [], sy = [];
    for (let t = t0; t <= t1; t += step) {
        const r = raw.sampleAt(t);
        const p = path.sampleAt(t);
        rx.push(r.cx); ry.push(r.cy); sx.push(p.cx); sy.push(p.cy);
    }
    // Jerkiness: RMS of the second difference (acceleration), per frame.
    const rmsAcc = (xs, ys) => {
        let sum = 0;
        for (let i = 1; i < xs.length - 1; i++) {
            const ax = xs[i + 1] - 2 * xs[i] + xs[i - 1];
            const ay = ys[i + 1] - 2 * ys[i] + ys[i - 1];
            sum += ax * ax + ay * ay;
        }
        return Math.sqrt(sum / Math.max(1, xs.length - 2));
    };
    // Lag: shift (in grid steps) maximizing velocity correlation, smoothed vs raw.
    const vel = (xs) => xs.slice(1).map((v, i) => v - xs[i]);
    const vrx = vel(rx), vsx = vel(sx), vry = vel(ry), vsy = vel(sy);
    let bestShift = 0;
    let best = -Infinity;
    for (let sh = -24; sh <= 24; sh++) {
        let c = 0;
        for (let i = Math.max(0, -sh); i < vrx.length && i + sh < vsx.length; i++) {
            if (i + sh < 0) continue;
            c += vrx[i] * vsx[i + sh] + vry[i] * vsy[i + sh];
        }
        if (c > best) { best = c; bestShift = sh; }
    }
    // Click landing error (normalized distance at the click instant).
    const clickErr = moves.filter((s) => s.click).map((c) => {
        const p = path.sampleAt(c.time);
        return Math.hypot(p.cx - c.x, p.cy - c.y);
    });
    // Mean deviation from the raw path (how far smoothing moves the pointer).
    let dev = 0;
    for (let i = 0; i < rx.length; i++) dev += Math.hypot(sx[i] - rx[i], sy[i] - ry[i]);
    return {
        jerkReduction: 1 - rmsAcc(sx, sy) / Math.max(1e-12, rmsAcc(rx, ry)),
        lagMs: bestShift * step,
        maxClickErrorPx: clickErr.length ? Math.max(...clickErr) * 1920 : 0,
        meanDeviationPx: (dev / rx.length) * 1920,
    };
}

function evaluateSession(dir) {
    const s = loadSession(dir);
    if (s.samples.length < 20 || s.duration < 3) return null;
    const focus = buildFocusSamples(s.samples, [], s.keys);
    const out = {
        duration: s.duration,
        resolution: `${s.W}x${s.H}`,
        clicks: s.clicks.length,
        typedKeys: s.keys.filter((k) => k.typed).length,
        telemetryOffsetMs: s.meta.telemetry_offset_ms ?? null,
        modes: {},
    };
    for (const [mode, opts] of Object.entries(MODES)) {
        const analyzer = new InteractionAnalyzer({ ...opts, sourceWidth: 1, sourceHeight: 1 });
        let t = performance.now();
        const segs = analyzer.analyze(s.clicks, focus, s.duration, s.keys);
        const tPlan = performance.now() - t;
        t = performance.now();
        const track = buildCameraTrack(segs, focus, { duration: s.duration });
        const tTrack = performance.now() - t;
        const cam = cameraMetrics((time) => sampleCameraTrack(track, time), s.samples, s.duration);
        out.modes[mode] = { shots: segs.length, moves: track.moves.length, planMs: tPlan, trackMs: tTrack, ...cam };
    }
    out.baseline = cameraMetrics(chaseCam(s.clicks, s.samples), s.samples, s.duration);
    out.cursor = cursorMetrics(s.samples);
    return out;
}

const dirs = process.argv.slice(2);
const sessions = [];
for (const root of dirs) {
    for (const name of readdirSync(root)) {
        const dir = join(root, name);
        if (!existsSync(join(dir, 'telemetry.json')) || !existsSync(join(dir, 'session.json'))) continue;
        try {
            const r = evaluateSession(dir);
            if (r) sessions.push(r);
        } catch (e) {
            console.error('skip', name, e.message);
        }
    }
}
writeFileSync(1, JSON.stringify({ count: sessions.length, sessions }, null, 1));
