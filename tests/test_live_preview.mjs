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
globalThis.localStorage = { getItem: () => null, setItem() {} };
// The module's WS listeners (execution_start, progress, ...), so a test can fire them
const listeners = {};
const api = { addEventListener(type, fn) { (listeners[type] ??= []).push(fn); } };
const fire = (type, detail) => (listeners[type] || []).forEach(fn => fn({ detail }));
// The poll's timers run at once, so a test doesn't wait out the 500 ms between polls
const soon = (fn) => globalThis.setTimeout(fn, 0);
const { previewImage, shouldPollFrames, stageModel, collapsedPref, setCollapsedPref, interruptRun, STAGE_COLLAPSED_KEY, endLabel, viewerRunStep,
        openLiveViewer, setLiveFrame, createLiveStage, flashTaps, viewer, stageRuns, polling } = new Function("app", "api", "setTimeout", src + `
return { previewImage, shouldPollFrames, stageModel, collapsedPref, setCollapsedPref, interruptRun, STAGE_COLLAPSED_KEY, endLabel, viewerRunStep,
    openLiveViewer, setLiveFrame, createLiveStage, flashTaps, viewer: { open: () => liveViewerOpen, refreshing: () => !!pollTimer }, stageRuns: {
    track: trackStageRun, last: () => lastRun, id: () => stageRunId, reset: resetLiveStage,
    render: renderLiveStage, refresh: refreshQueue, setQueue(q) { queueData = q; },
}, polling: {
    startAnimation, stopAnimation,
    start: startPreviewPolling, stop: stopPreviewPolling, animFrames: () => animFrames, index: () => animIndex,
    process: processPreviewBuffer, wsFrames: { get: () => wsFramesReceived, set(n) { wsFramesReceived = n; } },
    reset() { stopPreviewPolling(); stopAnimation(); liveRunId = null; liveRunBefore = null; wsFramesReceived = 0; },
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

test("every 200 with frames animates its frames, also when the step and the count stay the same", async () => {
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

test("a run that ends is labelled by how it ended, anything unknown as ended", () => {
    assert.equal(endLabel("success"), "Finished");
    assert.equal(endLabel("interrupted"), "Interrupted");
    assert.equal(endLabel("error"), "Failed");
    assert.equal(endLabel(undefined), "Ended");
    assert.equal(endLabel(null), "Ended");
    assert.equal(endLabel("whatever"), "Ended");
});

test("the live viewer follows the queue: a new run takes over, an empty queue ends the run, anything else changes nothing", () => {
    const live = { runId: running[1], ended: false };
    assert.equal(viewerRunStep(live, running), null);
    assert.deepEqual(viewerRunStep(live, next), { runId: next[1], ended: false });
    assert.deepEqual(viewerRunStep(live, null), { runId: running[1], ended: true });
    const over = { runId: running[1], ended: true };
    assert.equal(viewerRunStep(over, null), null, "an ended run ends once");
    assert.deepEqual(viewerRunStep(over, next), { runId: next[1], ended: false });
});

test("a panel closed inside the grace period isn't brought back by the grace timer", async () => {
    const dom = fakeDom();
    await withDom(dom, async () => {
        polling.setState({ isGenerating: true, panelOpen: true });
        stageRuns.setQueue(queueOf(running));
        stageRuns.track(running);
        stageRuns.render();
        stageRuns.setQueue(queueOf());
        stageRuns.track(null);   // the run ended: the timer that takes the stage away is on its way
        polling.setState({ isGenerating: false, panelOpen: false });
        stageRuns.reset();       // the panel closes before it fires
        stageRuns.setQueue(queueOf(next));   // the queue the panel last saw names the next run
        await new Promise(r => setTimeout(r, 10));
        assert.equal(dom["qm-live-stage"].style.display, "none", "no stale Live for the next run");
        assert.equal(dom["qm-queue-view"].style.flexShrink, "");
    });
});

// Enough of an element for the live viewer: it keeps its listeners, hands out one stand-in per selector
function stubElement() {
    return {
        style: {}, dataset: {}, listeners: {}, found: {}, removed: false, textContent: "", disabled: false, offsetWidth: 400, offsetHeight: 300, clientWidth: 400, clientHeight: 300,
        set innerHTML(html) { this.html = html; },
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
        querySelector(sel) { return this.found[sel] ??= stubElement(); },
        querySelectorAll(sel) { return [this.querySelector(sel)]; },
        removeAttribute(name) { delete this[name]; },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
        setPointerCapture() {},
        remove() { this.removed = true; },
    };
}
const keys = new Set();
const press = (key) => [...keys].forEach(fn => fn({ key, stopPropagation() {}, preventDefault() {} }));

// A page where the live viewer can open: the stage in the panel, the viewer's overlay appended to the body
async function withViewer(fn, { stage = {} } = {}) {
    const dom = fakeDom();
    Object.assign(dom["qm-stage-img"], stage);
    const overlays = [];
    const real = { create: document.createElement, append: document.body.appendChild, add: window.addEventListener, remove: window.removeEventListener };
    document.createElement      = () => stubElement();
    document.body.appendChild   = (el) => overlays.push(el);
    window.addEventListener     = (type, fn) => { if (type === "keydown") keys.add(fn); };
    window.removeEventListener  = (type, fn) => { if (type === "keydown") keys.delete(fn); };
    const frames = { fetched: 0 };
    globalThis.fetch = async () => { frames.fetched++; return { ok: false, status: 404 }; };
    api.fetchApi = async (url) => ({ ok: true, json: async () => url === "/queue" ? stageRuns.queue() : { paused: false, editing: [] } });
    const queue = Object.assign([], { set(...items) { this.length = 0; this.push(...items); stageRuns.setQueue(queueOf(...items)); } });
    stageRuns.queue = () => queueOf(...queue);
    try {
        await withDom(dom, () => fn({ dom, overlays, frames, queue, view: () => overlays.at(-1) }));
    } finally {
        press("Escape");
        document.createElement = real.create; document.body.appendChild = real.append;
        window.addEventListener = real.add; window.removeEventListener = real.remove;
    }
}
const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));
const frameOf = (view) => view.found[".qm-live-img"];

test("the stage's preview opens the live viewer", async () => {
    await withViewer(async ({ overlays }) => {
        const stage = createLiveStage();
        assert.equal(stage.found["#qm-stage-img"].listeners.click[0], openLiveViewer);
        assert.equal(overlays.length, 0);
    });
});

test("opening the viewer with the panel closed fetches the queue and the frames; closing it stops both", async () => {
    await withViewer(async ({ dom, overlays, frames, queue }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: false });
        openLiveViewer();
        assert.equal(overlays.length, 1);
        assert.equal(viewer.open(), true);
        assert.equal(viewer.refreshing(), true, "the queue keeps being polled with the panel closed");
        assert.equal(keys.size, 1);
        await settle();
        assert.ok(frames.fetched > 0, "the frames poll was started with the viewer");
        press("Escape");
        assert.equal(overlays[0].removed, true);
        assert.equal(viewer.open(), false);
        assert.equal(viewer.refreshing(), false, "nothing keeps polling for a viewer that is gone");
        assert.equal(keys.size, 0);
        await settle(30);
        const after = frames.fetched;
        await settle(30);
        assert.equal(frames.fetched, after, "the frames poll ended itself");
    });
});

test("the viewer stays polling while the panel is open and closes under it, and ✕ closes it", async () => {
    await withViewer(async ({ dom, overlays, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        openLiveViewer();
        assert.equal(overlays.length, 1, "a second tap opens no second viewer");
        view().found[".qm-live-close"].listeners.click[0]();
        assert.equal(overlays[0].removed, true);
        assert.equal(viewer.refreshing(), true, "the panel is open: its own poll goes on");
    });
});

test("live frames reach the viewer; clearing the stage leaves its last frame", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: false });
        openLiveViewer();
        assert.notEqual(frameOf(view()).style.display, "block");
        assert.notEqual(view().found[".qm-live-wait"].style.display, "none", "waiting for the first frame");
        setLiveFrame("blob:one");
        assert.equal(frameOf(view()).src, "blob:one");
        assert.equal(frameOf(view()).style.display, "block");
        assert.equal(view().found[".qm-live-wait"].style.display, "none");
        setLiveFrame(null);
        assert.equal(frameOf(view()).src, "blob:one", "the stage going away doesn't empty the viewer");
        assert.equal(frameOf(view()).style.display, "block");
    });
});

test("opened in the grace period, the viewer copies the stage's frame, which outlives its blob URL", async () => {
    const revoked = [];
    const realRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => { revoked.push(url); };
    try {
        await withViewer(async ({ dom, view }) => {
            document.createElement = (tag) => {
                const el = stubElement();
                if (tag === "canvas") {
                    el.getContext = () => ({ drawImage(img, x, y) { el.drawn = img; } });
                    el.toBlob = (done) => queueMicrotask(() => done(new Blob(["frame"])));
                }
                return el;
            };
            dom["qm-live-stage"].dataset.promptId = running[1];
            dom["qm-stage-img"].src = "blob:revoked";
            polling.setState({ isGenerating: false, panelOpen: true });
            openLiveViewer();
            await settle();
            const copy = frameOf(view()).src;
            assert.match(copy, /^blob:/);
            assert.notEqual(copy, "blob:revoked", "a revoked URL would show a broken image");
            assert.equal(frameOf(view()).style.display, "block");
            setLiveFrame("blob:live");
            assert.equal(frameOf(view()).src, "blob:live");
            assert.ok(revoked.includes(copy), "the copy is let go once a live frame replaces it");
        }, { stage: { complete: true, naturalWidth: 640, naturalHeight: 480 } });
    } finally { URL.revokeObjectURL = realRevoke; }
});

test("the stage's frame isn't copied into a viewer that has moved on to the next run", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        document.createElement = (tag) => {
            const el = stubElement();
            if (tag === "canvas") {
                el.getContext = () => ({ drawImage() {} });
                el.toBlob = (done) => queueMicrotask(() => done(new Blob(["frame"])));
            }
            return el;
        };
        dom["qm-live-stage"].dataset.promptId = running[1];   // the stage still shows the run before
        queue.set(next);
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        await settle();
        assert.match(view().found[".qm-live-title"].textContent, new RegExp(`^● Live · ${next[1].slice(0, 8)}`));
        assert.notEqual(frameOf(view()).style.display, "block", "the old run's picture isn't the new run's");
    }, { stage: { complete: true, naturalWidth: 640, naturalHeight: 480 } });
});

test("a stage without a frame gives the viewer none to copy, and a live frame beats a slow copy", async () => {
    await withViewer(async ({ dom, view }) => {
        document.createElement = (tag) => {
            const el = stubElement();
            if (tag === "canvas") {
                el.getContext = () => ({ drawImage() {} });
                el.toBlob = (done) => setTimeout(() => done(new Blob(["frame"])), 5);
            }
            return el;
        };
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        setLiveFrame("blob:live");
        await settle();
        assert.equal(frameOf(view()).src, "blob:live", "the copy came too late");
    }, { stage: { complete: true, naturalWidth: 640, naturalHeight: 480 } });
    await withViewer(async ({ dom, view }) => {
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        await settle();
        assert.notEqual(frameOf(view()).style.display, "block");
    });
});

const endedWith = (status_str, ...types) => ({ run: { status: { status_str, messages: types.map(t => [t, { timestamp: 1 }]) } } });
// The queue is empty once the run is over: the viewer notices on the next refresh
async function runOver(queue, how) {
    queue.set();
    api.fetchApi = async (url) => url === "/queue" ? { ok: true, json: async () => queueOf() }
        : url.startsWith("/queue_workbench/history/") ? how(url)
        : { ok: true, json: async () => ({ paused: false, editing: [] }) };
    polling.setState({ isGenerating: true, panelOpen: true });
    await stageRuns.refresh();
    await settle();
}

test("when the run ends, the viewer stays on its last frame and says how it ended", async () => {
    for (const [answer, label] of [
        [endedWith("success", "execution_success"), "Finished"],
        [endedWith("error", "execution_error"), "Failed"],
        [endedWith("error", "execution_interrupted"), "Interrupted"],
    ]) {
        await withViewer(async ({ dom, queue, view }) => {
            queue.set(running);
            dom["qm-live-stage"].dataset.promptId = running[1];
            polling.setState({ isGenerating: true, panelOpen: true });
            openLiveViewer();
            setLiveFrame("blob:last");
            assert.match(view().found[".qm-live-title"].textContent, /^● Live · /);
            const asked = [];
            await runOver(queue, (url) => { asked.push(url); return { ok: true, json: async () => answer }; });
            assert.equal(asked[0], `/queue_workbench/history/${running[1]}`);
            assert.match(view().found[".qm-live-title"].textContent, new RegExp(`^● ${label} · `));
            assert.equal(frameOf(view()).src, "blob:last");
            assert.equal(view().found[".qm-live-stop"].disabled, true, "nothing left to interrupt");
            assert.equal(view().removed, false, "it stays open");
        });
    }
});

test("a run the history doesn't have yet is asked for again; one it never has is just ended", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        let asked = 0;
        await runOver(queue, () => ++asked < 3 ? { ok: false, status: 404 } : { ok: true, json: async () => endedWith("success", "execution_success") });
        assert.equal(asked, 3);
        assert.match(view().found[".qm-live-title"].textContent, /^● Finished · /);
    });
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        let asked = 0;
        await runOver(queue, () => { asked++; return { ok: false, status: 404 }; });
        assert.equal(asked, 3, "it gives up after a few tries");
        assert.match(view().found[".qm-live-title"].textContent, /^● Ended · /);
    });
});

test("opened in the grace period, the viewer shows how the run ended right away", async () => {
    await withViewer(async ({ dom, view }) => {
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: false, panelOpen: true });
        stageRuns.setQueue(queueOf());
        api.fetchApi = async (url) => ({ ok: true, json: async () => url.startsWith("/queue_workbench/history/") ? endedWith("error", "execution_error") : url === "/queue" ? queueOf() : { paused: false, editing: [] } });
        openLiveViewer();
        await settle();
        assert.match(view().found[".qm-live-title"].textContent, /^● Failed · /);
        assert.equal(view().found[".qm-live-stop"].disabled, true);
    });
});

test("Interrupt says that the tap has arrived until the run is gone, or that it failed", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        const stop      = view().found[".qm-live-stop"];
        const stageStop = stubElement();
        const others    = dom["qm-live-stage"].querySelector;
        dom["qm-live-stage"].querySelector = (sel) => sel === "#qm-stage-stop" ? stageStop : others(sel);
        const answers = (interrupt) => async (url) => url === "/interrupt" ? interrupt
            : { ok: true, json: async () => url === "/queue" ? queueOf(running) : { paused: false, editing: [] } };
        assert.equal(stop.textContent, "Interrupt");

        let answer;
        api.fetchApi = answers(new Promise(resolve => { answer = resolve; }));
        const sent = window._qmInterrupt(running[1]);
        assert.equal(stop.textContent, "Interrupting…", "before the server has answered");
        assert.equal(stageStop.textContent, "Interrupting…");
        assert.equal(stop.disabled, false, "it can be sent again");
        answer({ ok: true });
        await sent;
        assert.equal(stop.textContent, "Interrupting…", "the run is still finishing its step");

        api.fetchApi = answers({ ok: false, status: 500 });
        await window._qmInterrupt(running[1]);
        assert.equal(stop.textContent, "Failed, tap again");
        assert.equal(stageStop.textContent, "Failed, tap again");

        api.fetchApi = answers({ ok: true });
        await window._qmInterrupt(running[1]);
        queue.set(next);
        api.fetchApi = async (url) => ({ ok: true, json: async () => url === "/queue" ? queueOf(next) : { paused: false, editing: [] } });
        await stageRuns.refresh();
        assert.equal(stop.textContent, "Interrupt", "the next run isn't being interrupted");
    });
});

test("a tap lights up the button it hit, and only a button", () => {
    let listener, capture;
    flashTaps({ addEventListener(type, fn, options) { assert.equal(type, "click"); listener = fn; capture = options; } });
    assert.equal(capture, true, "the button's own handler may stop the event");
    const lit = [];
    const button = { animate: (frames) => lit.push(frames.length) };
    listener({ target: { closest: (selector) => selector === "button" ? button : null } });
    listener({ target: { closest: () => null } });
    listener({ target: {} });
    assert.deepEqual(lit, [2]);
});

test("a run that starts while the viewer is open takes it over: new label, empty frame, Interrupt for the new run", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: true });
        openLiveViewer();
        setLiveFrame("blob:old");
        const pane = view().found[".qm-live-pane"];
        const tap  = () => {
            pane.listeners.pointerdown[0]({ pointerId: 1, target: frameOf(view()), clientX: 200, clientY: 150 });
            pane.listeners.pointerup[0]({ pointerId: 1, type: "pointerup", clientX: 200, clientY: 150 });
        };
        tap(); tap();
        assert.match(frameOf(view()).style.transform, /scale\(2\.5\)/, "zoomed in on the old run");
        await runOver(queue, () => ({ ok: true, json: async () => endedWith("success", "execution_success") }));
        assert.match(view().found[".qm-live-title"].textContent, /^● Finished · /);
        assert.match(frameOf(view()).style.transform, /scale\(2\.5\)/, "an ended run keeps the zoom");
        queue.set(next);
        api.fetchApi = async (url) => ({ ok: true, json: async () => url === "/queue" ? queueOf(next) : { paused: false, editing: [] } });
        await stageRuns.refresh();
        assert.equal(view().found[".qm-live-title"].textContent, `● Live · ${next[1].slice(0, 8)}…`);
        assert.equal(frameOf(view()).style.display, "none", "the old run's frame is gone");
        assert.equal(frameOf(view()).style.transform, "", "the new run starts unzoomed on the one persistent <img>");
        assert.notEqual(view().found[".qm-live-wait"].style.display, "none");
        assert.equal(view().found[".qm-live-stop"].disabled, false);
        const stopped = [];
        const realInterrupt = window._qmInterrupt;
        window._qmInterrupt = async (id) => { stopped.push(id); };
        view().found[".qm-live-stop"].listeners.click[0]();
        window._qmInterrupt = realInterrupt;
        assert.deepEqual(stopped, [next[1]]);
        setLiveFrame("blob:new");
        assert.equal(frameOf(view()).src, "blob:new");
        assert.equal(frameOf(view()).style.transform, "", "its first frame is unzoomed too");
    });
});

test("the viewer zooms like the gallery's: a double-tap on the frame zooms in, and the next frame keeps the zoom", async () => {
    await withViewer(async ({ dom, queue, view }) => {
        queue.set(running);
        dom["qm-live-stage"].dataset.promptId = running[1];
        polling.setState({ isGenerating: true, panelOpen: false });
        openLiveViewer();
        setLiveFrame("blob:one");
        const stage = view().found[".qm-live-pane"];
        const img   = frameOf(view());
        const tap = () => {
            stage.listeners.pointerdown[0]({ pointerId: 1, target: img, clientX: 200, clientY: 150 });
            stage.listeners.pointerup[0]({ pointerId: 1, type: "pointerup", clientX: 200, clientY: 150 });
        };
        tap(); tap();
        assert.match(img.style.transform, /scale\(2\.5\)/);
        setLiveFrame("blob:two");
        assert.match(img.style.transform, /scale\(2\.5\)/, "a live frame doesn't reset the zoom");
        stage.listeners.click[0]();
        assert.equal(view().removed, false, "a tap on the black doesn't close a live view");
    });
});

// Paints right away: a preload that loads at once
const instantImages = () => { globalThis.Image = class { set src(url) { queueMicrotask(() => this.onload()); } }; };
const ticks = () => settle(250);   // three 12 fps animation ticks

test("a run that follows another at once starts the stage and the viewer on the placeholder; the animation before it stops", async () => {
    for (const panelOpen of [true, false]) {
        await withViewer(async ({ dom, queue, view }) => {
            instantImages();
            queue.set(running);
            dom["qm-live-stage"].dataset.promptId = running[1];
            polling.setState({ isGenerating: true, panelOpen });
            await stageRuns.refresh();
            openLiveViewer();
            polling.startAnimation(["blob:a1", "blob:a2"]);
            await ticks();
            assert.match(frameOf(view()).src, /^blob:a/);
            if (panelOpen) assert.match(dom["qm-stage-img"].src, /^blob:a/);
            queue.set(next);   // no empty queue in between; the frames poll finds nothing (404) for the new run yet
            await stageRuns.refresh();
            await ticks();
            assert.equal(polling.animFrames().length, 0, `the run before's animation is over (panel ${panelOpen ? "open" : "closed"})`);
            assert.match(view().found[".qm-live-title"].textContent, new RegExp(`^● Live · ${next[1].slice(0, 8)}`));
            assert.equal(frameOf(view()).style.display, "none", "no frame of the run before in the viewer");
            assert.notEqual(view().found[".qm-live-wait"].style.display, "none");
            if (panelOpen) {
                assert.equal(dom["qm-stage-img"].src, undefined, "no frame of the run before on the stage");
                assert.equal(dom["qm-stage-wait"].style.display, "flex");
            }
        });
    }
});

test("a run that starts in the grace period of the one before starts on the placeholder too", async () => {
    await withViewer(async ({ dom, queue }) => {
        instantImages();
        queue.set(running);
        polling.setState({ isGenerating: true, panelOpen: true });
        await stageRuns.refresh();
        polling.startAnimation(["blob:a1"]);
        await ticks();
        queue.set();
        await stageRuns.refresh();
        assert.equal(dom["qm-stage-img"].src, "blob:a1", "the ended run keeps its last frame for the grace period");
        queue.set(next);
        await stageRuns.refresh();
        await ticks();
        assert.equal(dom["qm-live-stage"].dataset.promptId, next[1]);
        assert.equal(dom["qm-stage-img"].src, undefined);
        assert.equal(dom["qm-stage-wait"].style.display, "flex");
    });
});

test("opening the panel during a run keeps the frames that are already there", async () => {
    await withViewer(async ({ dom, queue }) => {
        instantImages();
        polling.setState({ isGenerating: true, panelOpen: true });
        polling.startAnimation(["blob:b1"]);
        queue.set(next);
        await stageRuns.refresh();
        await ticks();
        assert.equal(polling.animFrames().length, 1);
        assert.equal(dom["qm-stage-img"].src, "blob:b1");
    });
});

test("the next run is polled for again, also on a page that had stopped polling because WS frames came", async () => {
    await withViewer(async ({ queue, frames }) => {
        queue.set(running);
        polling.setState({ isGenerating: true, panelOpen: true });
        await stageRuns.refresh();
        polling.wsFrames.set(10);   // a run queued without a client_id sends its frames to every page...
        polling.start(0);
        await settle();
        const before = frames.fetched;
        assert.equal(before, 0, "...so the frames poll ended itself");
        queue.set(next);   // queued from another device: its frames go to that device only
        await stageRuns.refresh();
        await settle();
        assert.equal(polling.wsFrames.get(), 0);
        assert.ok(frames.fetched > before, "the next run's frames are polled");
    });
});

test("a new run named over the WS (execution_start, or progress of a run queued without a client_id) starts the frames over", async () => {
    for (const event of ["execution_start", "progress"]) {
        await withViewer(async ({ dom }) => {
            instantImages();
            polling.setState({ isGenerating: true, panelOpen: true });
            fire(event, { prompt_id: running[1], value: 1, max: 20 });
            polling.startAnimation(["blob:a1"]);
            await ticks();
            fire(event, { prompt_id: running[1], value: 2, max: 20 });
            assert.equal(polling.animFrames().length, 1, `the same run's ${event} changes nothing`);
            fire(event, { prompt_id: next[1], value: 1, max: 20 });
            await ticks();
            assert.equal(polling.animFrames().length, 0, `${event} of the next run`);
            assert.equal(dom["qm-stage-img"].src, undefined);
        });
    }
});

test("a queue answer fetched before the WS named the next run doesn't bring the run before back", async () => {
    await withViewer(async ({ dom, queue }) => {
        instantImages();
        polling.setState({ isGenerating: true, panelOpen: true });
        fire("execution_start", { prompt_id: running[1] });
        fire("execution_start", { prompt_id: next[1] });
        polling.startAnimation(["blob:b1"]);
        queue.set(running);   // still running when the queue answered
        await stageRuns.refresh();
        await ticks();
        assert.equal(polling.animFrames().length, 1, "the next run's frames stay");
        assert.equal(dom["qm-stage-img"].src, "blob:b1");
        queue.set(next);
        await stageRuns.refresh();
        await ticks();
        assert.equal(polling.animFrames().length, 1, "and are still its own on the next answer");
    });
});

test("a run that succeeds leaves the server's frames alone: the server starts them over with the next run", async () => {
    const calls = [];
    api.fetchApi = async (url, init) => { calls.push(url); return { ok: true, json: async () => ({}) }; };
    fire("execution_success", { prompt_id: running[1] });
    await settle();
    assert.deepEqual(calls.filter(url => url.includes("/preview/clear")), []);
    polling.reset();
});

test("a core preview over the WS (type 4, one per sampler step) shows at once; a burst of type 1 frames waits for its end", async () => {
    polling.reset();
    polling.setState({ isGenerating: true, panelOpen: true });
    const core = () => withMetadata('{"image_type":"image/jpeg"}', JPEG);
    polling.process(core());
    assert.equal(polling.animFrames().length, 1, "no wait for the end of a burst");
    const first = polling.animFrames();
    polling.process(core());
    assert.equal(polling.animFrames().length, 1, "each one is a step of its own");
    assert.notEqual(polling.animFrames(), first);
    const shown = polling.animFrames();
    polling.process(buffer(be32(1), be32(1), JPEG));
    polling.process(buffer(be32(1), be32(1), JPEG));
    assert.equal(polling.animFrames(), shown, "a burst is collected first");
    await settle();
    assert.equal(polling.animFrames().length, 2, "then animated");
    polling.reset();
    polling.setState({ isGenerating: false, panelOpen: false });
});

test("a 200 for the step that animates goes on from the frame it is at; a new step starts at its first", async () => {
    polling.reset();
    const answers = [step(3, 50, 10), step(3, 50, 11), step(4, 50, 12)];
    const at = [];
    globalThis.fetch = async () => {
        at.push(polling.index());
        const answer = answers.shift();
        if (!answer) { polling.setState({ isGenerating: false, panelOpen: true }); return { ok: false, status: 404 }; }
        if (at.length > 1) await ticks();   // the animation moves on while the poll is out
        return { ok: true, status: 200, json: async () => answer.body };
    };
    polling.setState({ isGenerating: true, panelOpen: true });
    polling.start(0);
    await settle(1000);
    assert.equal(at.length, 4);
    assert.ok(at[2] >= 2, `the same step's newest frames go on where it was (at ${at[2]})`);
    assert.equal(at[3], 0, "a new step starts at its first frame");
    polling.reset();
});

// A stage as the browser lays it out: 160 px tall unshrunk (60 of it the preview), 75 px when the panel
// squeezes it; the queue list's box ends at listBottom (its content may run further)
function laidOutStage({ panelHeight, listBottom }) {
    const dom = fakeDom();
    const stage = dom["qm-live-stage"];
    const media = { offsetHeight: 60 };
    Object.defineProperty(stage, "clientHeight", { get() { return this.style.flexShrink === "0" ? 160 : 75; } });
    stage.parentElement = { clientHeight: panelHeight, scrollHeight: listBottom + 200 };
    stage.querySelector = (sel) => sel === "#qm-stage-media" ? media : { style: {}, textContent: "" };
    stage.querySelectorAll = () => [];
    Object.assign(dom["qm-queue-view"], { offsetTop: listBottom - 98, offsetHeight: 98, querySelector: () => null });
    dom["qm-history-view"].querySelector = () => null;
    return dom;
}

test("only the preview gives way: the stage keeps room for its top line, progress and Interrupt", async () => {
    const dom = laidOutStage({ panelHeight: 600, listBottom: 560 });
    await withDom(dom, () => {
        stageRuns.setQueue(queueOf(running));
        stageRuns.render();
        assert.equal(dom["qm-live-stage"].style.minHeight, "100px");
        assert.equal(dom["qm-live-stage"].style.flexShrink, "", "measured unshrunk, then left to shrink again");
        assert.equal(dom["qm-queue-view"].style.minHeight, "min(180px, 25vh)", "room enough: the lists keep their floor");
    });
});

test("a list with a run's details open gets more room, the other list keeps its floor", async () => {
    const dom = laidOutStage({ panelHeight: 600, listBottom: 560 });
    dom["qm-queue-view"].querySelector = sel => sel === ".qm-row-detail" ? {} : null;
    await withDom(dom, () => {
        stageRuns.setQueue(queueOf(running));
        stageRuns.render();
        assert.equal(dom["qm-queue-view"].style.minHeight, "35vh");
        assert.equal(dom["qm-history-view"].style.minHeight, "min(180px, 25vh)");
    });
});

test("in a short panel (a phone on its side) the lists go below their floor rather than out of the panel", async () => {
    const dom = laidOutStage({ panelHeight: 273, listBottom: 298 });
    await withDom(dom, () => {
        stageRuns.setQueue(queueOf(running));
        stageRuns.render();
        assert.equal(dom["qm-live-stage"].style.minHeight, "100px");
        assert.equal(dom["qm-queue-view"].style.minHeight, "max(0px, min(180px, 25vh) - 25px)");
        assert.equal(dom["qm-history-view"].style.minHeight, "max(0px, min(180px, 25vh) - 25px)");
    });
});

let failed = 0;
for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
