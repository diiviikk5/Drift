// Planning time vs recording length on synthetic sessions (seeded random
// work: bursts of clicks in regions, cursor moves sampled at 120 Hz).
import { performance } from 'node:perf_hooks';
import { InteractionAnalyzer } from '../../../src/lib/zoom/InteractionAnalyzer.js';
import { buildCameraTrack } from '../../../src/lib/zoom/cameraTrack.js';

function rng(seed) {
    let s = seed >>> 0;
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function synth(minutes, seed = 7) {
    const r = rng(seed);
    const samples = [];
    const clicks = [];
    let t = 0;
    let x = 0.5;
    let y = 0.5;
    const end = minutes * 60000;
    while (t < end) {
        // travel to a region, then a burst of 1-4 actions there
        const tx = 0.1 + r() * 0.8;
        const ty = 0.1 + r() * 0.8;
        const travel = 300 + r() * 700;
        for (let k = 0; k <= travel; k += 1000 / 120) {
            const u = k / travel;
            samples.push({ time: t + k, x: x + (tx - x) * u, y: y + (ty - y) * u });
        }
        t += travel;
        x = tx; y = ty;
        const n = 1 + Math.floor(r() * 4);
        for (let i = 0; i < n; i++) {
            t += 400 + r() * 1200;
            x += (r() - 0.5) * 0.04; y += (r() - 0.5) * 0.04;
            samples.push({ time: t, x, y, click: 'left' });
            clicks.push({ time: t, x, y });
        }
        t += 500 + r() * 3000;
    }
    return { samples, clicks, duration: t / 1000 };
}

const rows = [];
for (const minutes of [1, 5, 15, 30, 60]) {
    const s = synth(minutes);
    const a = new InteractionAnalyzer({ minActions: 2, maxZoomedShare: 0.4, sourceWidth: 1, sourceHeight: 1 });
    let t0 = performance.now();
    const segs = a.analyze(s.clicks, s.samples, s.duration, []);
    const plan = performance.now() - t0;
    t0 = performance.now();
    const track = buildCameraTrack(segs, s.samples, { duration: s.duration });
    const camera = performance.now() - t0;
    rows.push({ minutes, samples: s.samples.length, clicks: s.clicks.length, shots: segs.length, moves: track.moves.length, planMs: +plan.toFixed(1), cameraMs: +camera.toFixed(1) });
}
console.log(JSON.stringify(rows, null, 1));
