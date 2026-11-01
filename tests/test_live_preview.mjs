// Run from the repo root: node tests/test_live_preview.mjs
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../web/queue_workbench.js", import.meta.url), "utf8").replace(/^import .*$/mg, "");
const fake = () => new Proxy(function () {}, {
    get: (t, k) => k === Symbol.toPrimitive ? () => "" : fake(), set: () => true, apply: () => fake(),
});
globalThis.window   = { matchMedia: () => ({ matches: true }), innerWidth: 1000, addEventListener() {} };
globalThis.document = { hidden: false, getElementById: () => null, addEventListener() {}, removeEventListener() {},
                        createElement: () => fake(), body: { appendChild() {} }, querySelectorAll: () => [] };
const api = { addEventListener() {} };
// The poll's timers run at once, so a test doesn't wait out the 500 ms between polls
const soon = (fn) => globalThis.setTimeout(fn, 0);
const { previewImage, shouldPollFrames, polling } = new Function("app", "api", "setTimeout", src + `
return { previewImage, shouldPollFrames, polling: {
    start: startPreviewPolling, stop: stopPreviewPolling, animFrames: () => animFrames,
    setState(s) { isGenerating = s.isGenerating; panelOpen = s.panelOpen; },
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

let failed = 0;
for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
