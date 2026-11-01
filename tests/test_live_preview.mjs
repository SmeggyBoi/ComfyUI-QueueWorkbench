// Run from the repo root: node tests/test_live_preview.mjs
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../web/queue_workbench.js", import.meta.url), "utf8").replace(/^import .*$/mg, "");
const fake = () => new Proxy(function () {}, {
    get: (t, k) => k === Symbol.toPrimitive ? () => "" : fake(), set: () => true, apply: () => fake(),
});
globalThis.window   = { matchMedia: () => ({ matches: true }), innerWidth: 1000, addEventListener() {} };
globalThis.document = { hidden: false, getElementById: () => null, addEventListener() {}, removeEventListener() {},
                        createElement: () => fake(), body: { appendChild() {} }, querySelector: () => null, querySelectorAll: () => [] };
const api = { addEventListener() {} };
// The poll's timers run at once, so a test doesn't wait out the 500 ms between polls
const soon = (fn) => globalThis.setTimeout(fn, 0);
const { previewImage, shouldPollFrames, stageModel, collapsedPref, setCollapsedPref, interruptRun, STAGE_COLLAPSED_KEY, stageRuns, polling } = new Function("app", "api", "setTimeout", src + `
return { previewImage, shouldPollFrames, stageModel, collapsedPref, setCollapsedPref, interruptRun, STAGE_COLLAPSED_KEY, stageRuns: {
    track: trackStageRun, last: () => lastRun, id: () => stageRunId, reset: resetLiveStage,
    render: renderLiveStage, refresh: refreshQueue, setQueue(q) { queueData = q; },
}, polling: {
    startAnimation, stopAnimation,
    start: startPreviewPolling, stop: stopPreviewPolling, animFrames: () => animFrames,
    reset() { stopPreviewPolling(); stopAnimation(); },
    setState(s) { isGenerating = s.isGenerating; panelOpen = s.panelOpen; liveViewerOpen = s.viewerOpen ?? false; },
} };`)({ registerExtension() {} }, api, soon);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const JPEG = [0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46];
const PNG  = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const be32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const buffer = (...parts) => new Uint8Array(parts.flat()).buffer;
const text = (s) => [...Buffer.from(s)];
// Core's metadata preview: type 4, the length of the JSON, the JSON, then the image
const withMetadata = (json, image) => buffer(be32(4), be32(json.length), text(json), image);
const metadata = (length, fields = '"image_type":"image/png"') => `{${fields},"pad":"${"x".repeat(length - fields.length - 11)}"}`;

test("types 1 and 2: the image sits behind an 8-byte header", () => {
    assert.deepEqual(previewImage(buffer(be32(1), be32(1), JPEG)), { offset: 8, mime: "image/jpeg" });
    assert.deepEqual(previewImage(buffer(be32(2), be32(2), PNG)), { offset: 8, mime: "image/png" });
});

test("type 4: the image starts behind the metadata, however long it is", () => {
    const json = metadata(120);
    assert.equal(json.length, 120);
    assert.deepEqual(previewImage(withMetadata(json, PNG)), { offset: 8 + 120, mime: "image/png" });
});

test("type 4: the type comes from the metadata, or from the image when the metadata has none", () => {
    assert.equal(previewImage(withMetadata('{"image_type":"image/jpeg"}', JPEG)).mime, "image/jpeg");
    assert.equal(previewImage(withMetadata('{"node_id":"3"}', JPEG)).mime, "image/jpeg");
    assert.equal(previewImage(withMetadata("not json", PNG)).mime, "image/png");
});

test("type 4: metadata longer than the message, or no image behind it, is no preview", () => {
    assert.equal(previewImage(buffer(be32(4), be32(500), text("{}"), PNG)), null);
    assert.equal(previewImage(withMetadata("{}", [])), null);
});

test("other message types and short buffers are no preview", () => {
    assert.equal(previewImage(buffer(be32(3), be32(1), JPEG)), null);
    assert.equal(previewImage(buffer(be32(1))), null);
    assert.equal(previewImage(buffer(be32(1), be32(1))), null);
});

test("frames are polled only while generating with the panel or the viewer open and the page visible", () => {
    const on = { isGenerating: true, panelOpen: true, viewerOpen: false, hidden: false };
    assert.equal(shouldPollFrames(on), true);
    assert.equal(shouldPollFrames({ ...on, panelOpen: false, viewerOpen: true }), true);
    assert.equal(shouldPollFrames({ ...on, isGenerating: false }), false);
    assert.equal(shouldPollFrames({ ...on, panelOpen: false }), false);
    assert.equal(shouldPollFrames({ ...on, hidden: true }), false);
    assert.equal(shouldPollFrames({ ...on, panelOpen: false, viewerOpen: true, hidden: true }), false);
});

// A server that answers each poll from `answers`, then ends the run. Calls log the URL and what was animating.
async function runPolls(answers) {
    polling.reset();
    const calls = [];
    globalThis.fetch = async (url) => {
        calls.push({ url, anim: polling.animFrames() });
        const answer = answers.shift();
        if (!answer) { polling.setState({ isGenerating: false, panelOpen: true }); return { ok: false, status: 404 }; }
        return { ok: true, status: answer.body ? 200 : 204, json: async () => answer.body };
    };
    polling.setState({ isGenerating: true, panelOpen: true });
    polling.start(0);
    await new Promise(r => setTimeout(r, 50));
    return calls;
}
const step = (step_id, count, version) => ({ body: { frames: Array(count).fill("/9j/"), step_id, count, version } });

test("polling asks only for what is newer than the last answer, and an unchanged one animates nothing", async () => {
    const calls = await runPolls([step(3, 1, 10), { }, step(3, 2, 11), step(4, 2, 12)]);
    assert.equal(calls.length, 5);
    assert.ok(!calls[0].url.includes("since="), calls[0].url);
    assert.deepEqual(calls.slice(1).map(c => /since=(\d+)/.exec(c.url)[1]), ["10", "10", "11", "12"]);
    const [none, first, unchanged, grown, next] = calls.map(c => c.anim);
    assert.equal(none.length, 0);
    assert.equal(first.length, 1);
    assert.equal(unchanged, first, "a 204 keeps the animation going");
    assert.equal(grown.length, 2, "more frames in the same step restart it");
    assert.notEqual(next, grown, "a new step restarts it");
});

test("polling doesn't fetch while the panel and the viewer are closed, and starts again when asked", async () => {
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; polling.setState({ isGenerating: false, panelOpen: false }); return { ok: false, status: 404 }; };
    polling.setState({ isGenerating: true, panelOpen: false });
    polling.start(0);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(fetched, 0);
    polling.setState({ isGenerating: true, panelOpen: true });
    polling.start(0);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(fetched, 1);
});

test("a poll stopped while its fetch was out doesn't carry on beside the restarted one", async () => {
    const out = [];
    globalThis.fetch = () => new Promise(resolve => out.push(() => resolve({ ok: false, status: 404 })));
    polling.setState({ isGenerating: true, panelOpen: true });
    polling.start(0);
    await new Promise(r => setTimeout(r, 10));
    polling.stop();
    polling.start(0);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(out.length, 2);
    out[0]();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(out.length, 2, "the answer to the stopped poll starts no further one");
    polling.setState({ isGenerating: false, panelOpen: true });
    out[1]();
    await new Promise(r => setTimeout(r, 10));
});

const running = [7, "0123456789abcdef", {}, {}];
const next    = [8, "fedcba9876543210", {}, {}];

test("the stage shows the running run", () => {
    assert.deepEqual(stageModel(running, null, 1000), { visible: true, promptId: running[1], ended: false });
    assert.deepEqual(stageModel(running, { id: "old", endedAt: 0 }, 1000), { visible: true, promptId: running[1], ended: false });
});

test("the stage stays 2 s on the run that just ended, then goes", () => {
    const last = { id: "abc", endedAt: 10000 };
    assert.deepEqual(stageModel(null, last, 11500), { visible: true, promptId: "abc", ended: true });
    assert.deepEqual(stageModel(null, last, 12500), { visible: false, promptId: null, ended: false });
    assert.equal(stageModel(null, null, 12500).visible, false);
});

test("a run that starts within the grace period takes the stage over", () => {
    const last = { id: running[1], endedAt: 10000 };
    assert.deepEqual(stageModel(next, last, 10500), { visible: true, promptId: next[1], ended: false });
});

test("the collapsed choice is remembered: expanded by default", () => {
    const store = {};
    const storage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    assert.equal(collapsedPref(storage), false);
    setCollapsedPref(storage, true);
    assert.equal(store[STAGE_COLLAPSED_KEY], "1");
    assert.equal(collapsedPref(storage), true);
    setCollapsedPref(storage, false);
    assert.equal(store[STAGE_COLLAPSED_KEY], "0");
    assert.equal(collapsedPref(storage), false);
});

test("the stage notices a run that left the queue, and a run replaced by the next one", () => {
    stageRuns.track(running);
    assert.equal(stageRuns.last(), null, "still running");
    stageRuns.track(running);
    assert.equal(stageRuns.last(), null);
    const before = Date.now();
    stageRuns.track(null);
    assert.equal(stageRuns.last().id, running[1]);
    assert.ok(stageRuns.last().endedAt >= before);
    const ended = stageRuns.last();
    stageRuns.track(null);
    assert.equal(stageRuns.last(), ended, "an empty queue again doesn't end it twice");
    stageRuns.track(next);
    stageRuns.track(running);
    assert.equal(stageRuns.last().id, next[1], "the next run took over: the one before it has ended");
});

test("a storage that throws leaves the stage expanded", () => {
    const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
    assert.equal(collapsedPref(broken), false);
    setCollapsedPref(broken, true);
});

test("interrupting a run names it, interrupting without one is an empty POST", async () => {
    const calls = [];
    api.fetchApi = async (url, init) => { calls.push({ url, init }); return { ok: true }; };
    await interruptRun("abc");
    assert.equal(calls[0].url, "/interrupt");
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].init.body), { prompt_id: "abc" });
    await interruptRun(null);
    assert.equal(calls[1].url, "/interrupt");
    assert.equal(calls[1].init.method, "POST");
    assert.equal(calls[1].init.body, undefined);
});

// A page with just the elements the stage touches; each id gets one element, any selector inside it another
function fakeDom() {
    const el = () => ({ style: {}, dataset: {}, removeAttribute() { delete this.src; }, querySelector: () => el(), querySelectorAll: () => [] });
    const dom = Object.fromEntries(["qm-live-stage", "qm-queue-view", "qm-history-view", "qm-stage-img", "qm-stage-wait"].map(id => [id, el()]));
    dom["qm-live-stage"].style.display = "none";
    return dom;
}
async function withDom(dom, fn) {
    const real = document.getElementById;
    document.getElementById = (id) => dom[id] ?? null;
    try { await fn(); } finally { document.getElementById = real; polling.reset(); stageRuns.reset(); stageRuns.setQueue({ queue_running: [], queue_pending: [] }); polling.setState({ isGenerating: false, panelOpen: false }); }
}
const queueOf = (...items) => ({ queue_running: items, queue_pending: [] });

test("a run that ends while the panel is closed isn't shown as ended when it opens again", async () => {
    const dom = fakeDom();
    await withDom(dom, () => {
        stageRuns.setQueue(queueOf(running));
        stageRuns.track(running);
        stageRuns.render();
        assert.equal(dom["qm-live-stage"].style.display, "flex");
        assert.equal(dom["qm-queue-view"].style.flexShrink, "1000");
        stageRuns.reset();   // the panel closes
        assert.equal(dom["qm-live-stage"].style.display, "none", "nothing stale is waiting behind the closed panel");
        assert.equal(dom["qm-queue-view"].style.flexShrink, "");
        stageRuns.setQueue(queueOf());   // the run ended meanwhile; the panel opens and its first refresh finds an empty queue
        stageRuns.track(null);
        stageRuns.render();
        assert.equal(stageRuns.last(), null);
        assert.equal(dom["qm-live-stage"].style.display, "none");
    });
});

test("a queue refresh that lands after the panel closed leaves the stage alone", async () => {
    const dom = fakeDom();
    api.fetchApi = async (url) => ({ ok: true, json: async () => url === "/queue" ? queueOf(running) : { paused: false, editing: [] } });
    await withDom(dom, async () => {
        polling.setState({ isGenerating: false, panelOpen: false });
        await stageRuns.refresh();
        assert.equal(stageRuns.id(), null);
        assert.equal(dom["qm-live-stage"].style.display, "none");
        polling.reset();
        polling.setState({ isGenerating: false, panelOpen: true });
        await stageRuns.refresh();
        assert.equal(stageRuns.id(), running[1], "with the panel open the run is tracked");
        assert.equal(dom["qm-live-stage"].style.display, "flex");
    });
});

test("the animation paints only while the panel or the viewer is open", async () => {
    const dom = fakeDom();
    let preloads = 0;
    globalThis.Image = class { set src(url) { preloads++; queueMicrotask(() => this.onload()); } };
    const tick = () => new Promise(r => setTimeout(r, 250));
    await withDom(dom, async () => {
        polling.setState({ isGenerating: true, panelOpen: false });
        polling.startAnimation(["blob:a", "blob:b"]);
        await tick();
        assert.equal(preloads, 0, "no preloads into a closed panel");
        assert.equal(dom["qm-stage-img"].src, undefined, "no frame written either");
        polling.setState({ isGenerating: true, panelOpen: true });
        await tick();
        assert.ok(preloads > 0, "the panel opens: the animation paints again");
        assert.ok(["blob:a", "blob:b"].includes(dom["qm-stage-img"].src));
        polling.setState({ isGenerating: true, panelOpen: false });
        const painted = preloads;
        await tick();
        assert.equal(preloads, painted, "the panel closes: painting stops");
        polling.setState({ isGenerating: true, panelOpen: false, viewerOpen: true });
        await tick();
        assert.ok(preloads > painted, "an open viewer wants frames with the panel closed");
    });
});

test("stopping the animation keeps the last frame while the stage shows it, and clears it when the stage is away", async () => {
    const dom = fakeDom();
    globalThis.Image = class { set src(url) { queueMicrotask(() => this.onload()); } };
    await withDom(dom, async () => {
        polling.setState({ isGenerating: true, panelOpen: true });
        dom["qm-live-stage"].style.display = "flex";
        polling.startAnimation(["blob:a"]);
        assert.equal(dom["qm-stage-img"].src, "blob:a");
        polling.stopAnimation();
        assert.equal(dom["qm-stage-img"].src, "blob:a", "the grace period still shows it");
        dom["qm-live-stage"].style.display = "none";
        polling.stopAnimation();
        assert.equal(dom["qm-stage-img"].src, undefined, "no stale frame is left for the next run");
    });
});

test("every 200 with frames restarts the animation, also when the step and the count stay the same", async () => {
    // The server keeps the newest 50 frames of a step: during a long burst count sticks at 50 and so does step_id
    const calls = await runPolls([step(3, 50, 10), step(3, 50, 11)]);
    const [none, first, second] = calls.map(c => c.anim);
    assert.equal(none.length, 0);
    assert.equal(first.length, 50);
    assert.equal(second.length, 50);
    assert.notEqual(second, first, "the second set of frames is what animates");
});

test("an answer to a poll that was stopped meanwhile starts no animation", async () => {
    for (const slow of ["fetch", "json"]) {
        polling.reset();
        const out = [];
        const body = step(3, 2, 10).body;
        globalThis.fetch = () => new Promise(resolve => out.push(() => resolve({
            ok: true, status: 200,
            json: () => slow === "fetch" ? Promise.resolve(body) : new Promise(r => out.push(() => r(body))),
        })));
        polling.setState({ isGenerating: true, panelOpen: true });
        polling.start(0);
        await new Promise(r => setTimeout(r, 10));
        if (slow === "json") { out.shift()(); await new Promise(r => setTimeout(r, 10)); }
        polling.stop();
        out.shift()();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(polling.animFrames().length, 0, `stopped while the ${slow} was out`);
        polling.setState({ isGenerating: false, panelOpen: true });
    }
});

let failed = 0;
for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
