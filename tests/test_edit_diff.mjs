// Run from the repo root: node tests/test_edit_diff.mjs
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../web/queue_workbench.js", import.meta.url), "utf8").replace(/^import .*$/mg, "");
globalThis.window   = { matchMedia: () => ({ matches: true }) };
globalThis.document = { getElementById: () => null, addEventListener() {}, removeEventListener() {} };
// Mutable stand-ins: tests give app a workflow store / toast and api a fetchApi
const app = { registerExtension() {} };
const api = { addEventListener() {} };
const { diffPrompts, diffWidgets, patchRun, changeLabel, editedRunPayload, editTabName, siblingPatches, loadWorkflowFromItem, runWorkflow, validationMessage, resubmitBody, detailHtml, groupInfo, slotShifts, markDropTarget, trackDropTarget, reorderedIds, onDragStart, onDragEnd, sourceWorkflow, carryBack, widgetChangeName, updateLabel, carryHtml, carryToWorkflow, refreshWorkflowNames, carryPlan, carryNote } = new Function("app", "api",
    src + "\nreturn { diffPrompts, diffWidgets, patchRun, changeLabel, editedRunPayload, editTabName, siblingPatches, loadWorkflowFromItem, runWorkflow, validationMessage, resubmitBody, detailHtml, groupInfo, slotShifts, markDropTarget, trackDropTarget, reorderedIds, onDragStart, onDragEnd, sourceWorkflow, carryBack, widgetChangeName, updateLabel, carryHtml, carryToWorkflow, refreshWorkflowNames, carryPlan, carryNote };")(app, api);

const TEXT = "summary: a woman walks through a sunlit flower shop, smiling at the camera";
function run(id, { seed = 1, text = TEXT, steps = 12, lora = true } = {}) {
    const prompt = {
        "5":  { class_type: "CLIPTextEncode", _meta: { title: "PROMPTS" }, inputs: { text, clip: ["4", 0] } },
        "20": { class_type: "easy seed", _meta: { title: "EasySeed" }, inputs: { seed } },
        "23": { class_type: "Power Lora Loader (rgthree)", inputs: { lora_1: { on: lora, lora: "styles/watercolor_v2.safetensors", strength: 1 } } },
        "24": { class_type: "PrimitiveInt", _meta: { title: "Steps" }, inputs: { value: steps } },
    };
    const workflow = { id: "wf", nodes: [
        { id: 5, widgets_values: [text] }, { id: 20, widgets_values: [seed, "randomize"] }, { id: 24, widgets_values: [steps, "fixed"] },
    ] };
    return [0, id, prompt, { extra_pnginfo: { workflow } }, ["9"]];
}
const edit = (item, fn) => { const copy = structuredClone(item); fn(copy[2], copy[3].extra_pnginfo.workflow); return copy; };
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("prompt typo fix is copied to runs with the same prompt, seeds untouched", () => {
    const a = run("a", { seed: 1 }), b = run("b", { seed: 2 }), c = run("c", { seed: 3, text: TEXT + " (other)" });
    const fixed = edit(a, (p, w) => { p["5"].inputs.text = TEXT.replace("walks", "strolls"); w.nodes[0].widgets_values[0] = p["5"].inputs.text; });
    const { changes, structural } = diffPrompts(a[2], fixed[2]);
    assert.equal(structural, false);
    assert.deepEqual(changes.map(c => `${c.nodeId}.${c.input}`), ["5.text"]);
    const widgetChanges = diffWidgets(a[3].extra_pnginfo.workflow, fixed[3].extra_pnginfo.workflow);
    const patched = patchRun(b, changes, widgetChanges);
    assert.equal(patched.prompt["5"].inputs.text, fixed[2]["5"].inputs.text);
    assert.equal(patched.prompt["20"].inputs.seed, 2);
    assert.equal(patched.workflow.nodes[0].widgets_values[0], fixed[2]["5"].inputs.text);
    assert.equal(b[2]["5"].inputs.text, TEXT, "original sibling is not mutated");
    assert.equal(patchRun(c, changes, widgetChanges), null);
});

test("the edited run itself gets every change, even where its queued value drifted in the editor", () => {
    // The editor re-serializes some widgets differently on load (e.g. 0 -> 0.5); the user's edit
    // is diffed against that baseline, so its "old" value need not match the queued graph.
    const a = run("a");
    const change = { nodeId: "24", input: "value", old: 99, new: 13 };
    const patched = patchRun(a, [change], [{ key: "root:24", index: "0", old: 99, new: 13 }], true);
    assert.equal(patched.prompt["24"].inputs.value, 13);
    assert.equal(patched.workflow.nodes[2].widgets_values[0], 13);
    assert.equal(patched.prompt["20"].inputs.seed, 1, "untouched values stay exactly as queued");
    assert.equal(patchRun(a, [change], []), null, "siblings still require the old value");
});

test("edited run uses the editor's graph when a change has no place in the queued one", () => {
    const a = run("a");
    const output = edit(a, p => { p["99"] = { class_type: "Note", inputs: { text: "x" } }; })[2];
    const fallback = editedRunPayload(a, output, { nodes: [] }, [{ nodeId: "99", input: "text", old: "x", new: "y" }], [], false);
    assert.equal(fallback.prompt, output);
    const normal = editedRunPayload(a, output, { nodes: [] }, [{ nodeId: "24", input: "value", old: 14, new: 13 }], [], false);
    assert.equal(normal.prompt["24"].inputs.value, 13);
    assert.equal(normal.prompt["99"], undefined, "value-only edits land on the queued graph");
});

const named = (id, name, opts) => { const r = run(id, opts); r[3].extra_pnginfo.workflow.extra = { qm_name: name }; return r; };

test("edit tab names are unique per run even when position and workflow match", () => {
    const a = named("aaaaaaaa-1111", "Portrait"), b = named("bbbbbbbb-2222", "Portrait");
    assert.notEqual(editTabName(a, "#3"), editTabName(b, "#3"));
});

// The edit from item to its changed copy, as updateQueuedRun() hands it to siblingPatches()
const offered = (item, after, pending, editing = []) => siblingPatches(item, pending, new Set(editing), diffPrompts(item[2], after[2]).changes,
    diffWidgets(item[3].extra_pnginfo?.workflow, after[3].extra_pnginfo?.workflow));
const retext = (item, text) => edit(item, (p, w) => { p["5"].inputs.text = text; w.nodes[0].widgets_values[0] = text; });

test("an edit goes to runs of its workflow with the old value; runs with their own value or of another workflow are only offered", () => {
    const a = named("a", "Portrait"), b = named("b", "Portrait", { seed: 2 }), c = named("c", "Portrait"), d = named("d", "Landscape"),
          own = named("own", "Portrait", { text: "a different text", seed: 5 });
    const found = offered(a, retext(a, "new text"), [a, b, c, d, own], ["c"]);
    assert.deepEqual(found.map(s => [s.item[1], s.other]), [["b", false], ["d", true], ["own", true]], "not the run itself, not one open in its own edit tab");
    for (const { patch } of found) {
        assert.equal(patch.prompt["5"].inputs.text, "new text");
        assert.equal(patch.workflow.nodes[0].widgets_values[0], "new text");
    }
    assert.equal(found[2].patch.prompt["20"].inputs.seed, 5, "the rest of the run stays its own");
    assert.equal(own[2]["5"].inputs.text, "a different text", "nothing changes before the dialog is answered");
});

test("not offered: runs that already have the value, another node under that id, a linked input, runs without a workflow", () => {
    const a = named("a", "Portrait"), after = retext(a, "new text");
    const has = named("has", "Portrait", { text: "new text" }), linked = named("linked", "Portrait"), otherNode = named("node", "Landscape");
    linked[2]["5"].inputs.text = ["7", 0];
    otherNode[2]["5"].class_type = "Note";
    assert.deepEqual(offered(a, after, [has, linked, otherNode, [0, "x", structuredClone(a[2]), {}, []]]), []);
    const api1 = [0, "x", structuredClone(a[2]), {}, []];
    assert.deepEqual(offered(api1, [0, "x", after[2], {}, []], [api1, [0, "y", structuredClone(a[2]), {}, []]]), []);
});

test("a seed is never offered to runs with another one, also not along with another change", () => {
    const a = named("a", "Portrait"), own = named("own", "Portrait", { text: "a different text", seed: 5 });
    const seeded = edit(a, (p, w) => { p["20"].inputs.seed = 99; w.nodes[1].widgets_values[0] = 99; });
    assert.deepEqual(offered(a, seeded, [own]), []);
    const [{ patch }] = offered(a, retext(seeded, "new text"), [own]);
    assert.equal(patch.prompt["5"].inputs.text, "new text");
    assert.equal(patch.prompt["20"].inputs.seed, 5);
    assert.equal(patch.workflow.nodes[1].widgets_values[0], 5);
});

// ComfyUI 0.49 saves the values by name too, and loads those
const withNames = item => edit(item, (p, w) => {
    w.nodes[0].widgets_values_named = { text: w.nodes[0].widgets_values[0] };
    w.nodes[1].widgets_values_named = { seed: w.nodes[1].widgets_values[0], control_after_generate: "randomize" };
    w.nodes[2].widgets_values_named = { value: w.nodes[2].widgets_values[0], control_after_generate: "fixed" };
});

test("an edit changes both copies of a widget value: in the run, its siblings and the workflow", () => {
    const a = withNames(named("a", "Portrait")), b = withNames(named("b", "Portrait", { seed: 2 }));
    const after = edit(a, (p, w) => { p["5"].inputs.text = w.nodes[0].widgets_values[0] = w.nodes[0].widgets_values_named.text = "new text"; });
    const { changes } = diffPrompts(a[2], after[2]);
    const widgetChanges = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    assert.equal(widgetChanges.length, 1, "listed once");
    const own = editedRunPayload(a, after[2], after[3].extra_pnginfo.workflow, changes, widgetChanges, false).workflow;
    const [{ patch }] = siblingPatches(a, [b], new Set(), changes, widgetChanges);
    const carried = carryBack(a[3].extra_pnginfo.workflow, widgetChanges).workflow;
    for (const w of [own, patch.workflow, carried]) {
        assert.equal(w.nodes[0].widgets_values[0], "new text");
        assert.equal(w.nodes[0].widgets_values_named.text, "new text");
    }
    assert.equal(patch.workflow.nodes[1].widgets_values_named.seed, 2);
});

test("a run edited before both copies were kept in step opens with what it renders", async () => {
    const stale = withNames(named("a", "Portrait"));
    stale[2]["5"].inputs.text = stale[3].extra_pnginfo.workflow.nodes[0].widgets_values[0] = "edited text";
    stale[2]["20"].inputs.seed = stale[3].extra_pnginfo.workflow.nodes[1].widgets_values[0] = 7;
    const before = structuredClone(stale);
    let opened;
    app.loadGraphData = async w => { opened = w; };
    await loadWorkflowFromItem(stale);
    assert.equal(opened.nodes[0].widgets_values_named.text, "edited text");
    assert.deepEqual(opened.nodes[1].widgets_values_named, { seed: 7, control_after_generate: "randomize" });
    assert.deepEqual(stale, before, "the queue's own entry isn't touched");
});

test("a value that a node only changes on its way to the queue stays as the workflow has it", () => {
    const item = withNames(named("a", "Portrait"));
    item[2]["5"].inputs.text = "resolved text";   // e.g. a wildcard, the widget keeps its template
    item[2]["24"].inputs.value = ["9", 0];        // linked: the widget's value isn't used
    assert.deepEqual(runWorkflow(item), item[3].extra_pnginfo.workflow);
    assert.equal(runWorkflow([0, "x", {}, {}, []]), null);
});

test("validation errors name the node of the run they belong to", () => {
    const edited = run("a"), sibling = run("b");
    sibling[2]["24"]._meta.title = "Steps (other run)";
    const items = [{ prompt_id: "a", prompt: edited[2] }, { prompt_id: "b", prompt: sibling[2] }];
    const data  = { prompt_id: "b", node_errors: { "24": { errors: [{ message: "Value 0 smaller than min of 1" }], class_type: "PrimitiveInt" } } };
    assert.equal(validationMessage(data, items), "Steps (other run): Value 0 smaller than min of 1");
});

test("a change on an input the queued node lacks falls back to the editor's graph", () => {
    const a = run("a");
    const output = edit(a, p => { p["24"].inputs.extra_flag = true; })[2];
    const payload = editedRunPayload(a, output, { nodes: [] }, [{ nodeId: "24", input: "extra_flag", old: false, new: true }], [], false);
    assert.equal(payload.prompt, output);
});

test("re-submitting a run (reorder without the edit backend) keeps its prompt_id", () => {
    const body = resubmitBody(run("keep-me"), -9000);
    assert.equal(body.prompt_id, "keep-me");
    assert.equal(body.number, -9000);
});

test("detail card shows the whole prompt when runs share it, and greys only the shared part when they differ", () => {
    const solo = run("solo");
    assert.ok(detailHtml(solo, groupInfo([solo]).get("solo"), "#1").includes("sunlit flower shop"), "single run");
    const a = named("a", "Shop"), b = named("b", "Shop", { text: TEXT + ", golden hour" });
    const html = detailHtml(a, groupInfo([a, b]).get("a"), "#1");
    assert.ok(html.includes("sunlit flower shop") && html.includes("qm-div"), "differing runs keep both parts");
});

test("seed edit is never copied", () => {
    const a = run("a", { seed: 1 }), b = run("b", { seed: 2 });
    const reseeded = edit(a, p => { p["20"].inputs.seed = 99; });
    const { changes } = diffPrompts(a[2], reseeded[2]);
    assert.equal(patchRun(b, changes, []), null);
});

test("steps change only reaches runs that still have the old steps", () => {
    const a = run("a"), b = run("b", { seed: 2 }), d = run("d", { seed: 4, steps: 14 });
    const more = edit(a, p => { p["24"].inputs.value = 14; });
    const { changes } = diffPrompts(a[2], more[2]);
    assert.equal(patchRun(b, changes, []).prompt["24"].inputs.value, 14);
    assert.equal(patchRun(d, changes, []), null);
});

test("added nodes or rewired links are structural", () => {
    const a = run("a");
    assert.equal(diffPrompts(a[2], edit(a, p => { p["30"] = { class_type: "Note", inputs: {} }; })[2]).structural, true);
    assert.equal(diffPrompts(a[2], edit(a, p => { p["5"].inputs.clip = ["6", 0]; })[2]).structural, true);
});

test("object-style widgets_values (VHS) are diffed by key", () => {
    const before = { nodes: [{ id: 7, widgets_values: { frame_rate: 24, format: "video/h264-mp4" } }] };
    const after  = { nodes: [{ id: 7, widgets_values: { frame_rate: 30, format: "video/h264-mp4" } }] };
    assert.deepEqual(diffWidgets(before, after), [{ key: "root:7", index: "frame_rate", old: 24, new: 30 }]);
});

test("change labels read like the chips", () => {
    const a = run("a");
    const off = edit(a, p => { p["23"].inputs.lora_1.on = false; p["24"].inputs.value = 14; });
    const labels = diffPrompts(a[2], off[2]).changes.map(c => changeLabel(c, off[2]));
    assert.deepEqual(labels, ["watercolor_v2: 1.0 → off", "Steps: 12 → 14"]);
});

test("rows that changed slots slide from their old place; new, gone and unmoved rows don't", () => {
    const before = new Map([["a", 0], ["b", 64], ["c", 128], ["gone", 192], ["d", 256]]);
    const after  = new Map([["c", 0], ["a", 64], ["b", 128], ["new", 192], ["d", 256]]);
    assert.deepEqual([...slotShifts(before, after)], [["c", 128], ["a", -64], ["b", -64]]);
    assert.equal(slotShifts(after, after).size, 0);
});

test("while dragging, red follows the row under the cursor and clears off the rows", () => {
    const log = [];
    const row = (name, index) => ({ dataset: { index: String(index) }, animate: () => { log.push(`on ${name}`); return { cancel: () => log.push(`off ${name}`) }; } });
    const a = row("a", 0), b = row("b", 1);
    const over = el => trackDropTarget({ target: { closest: () => el } });
    over(a); over(a); over(b); over(null);
    markDropTarget(null);
    assert.deepEqual(log, ["on a", "off a", "on b", "off b"]);
});

test("never red over the dragged run itself", () => {
    const log = [];
    const row = name => ({ dataset: { promptId: name }, animate: () => { log.push(`on ${name}`); return { cancel: () => log.push(`off ${name}`) }; } });
    const a = row("a"), b = row("b");
    onDragStart({ currentTarget: { dataset: { promptId: "a" }, style: {} }, dataTransfer: {} });
    const over = el => trackDropTarget({ target: { closest: () => el } });
    over(a);   // dragged row itself: no highlight
    over(b);   // a different row: highlighted
    onDragEnd({ currentTarget: { style: {} } });
    assert.deepEqual(log, ["on b", "off b"]);
});

test("reorder: a run dropped on another takes that run's slot; to top; no-ops", () => {
    const ids = ["a", "b", "c", "d", "e"];
    assert.deepEqual(reorderedIds(ids, "b", "d"), ["a", "c", "d", "b", "e"], "down: b takes d's slot");
    assert.deepEqual(reorderedIds(ids, "d", "b"), ["a", "d", "b", "c", "e"], "up: d takes b's slot");
    assert.deepEqual(reorderedIds(ids, "e", "top"), ["e", "a", "b", "c", "d"]);
    assert.equal(reorderedIds(ids, "a", "top"), null, "already first");
    assert.equal(reorderedIds(ids, "c", "c"), null, "dropped on itself");
    assert.equal(reorderedIds(ids, "gone", "b"), null, "dragged run already started");
    assert.equal(reorderedIds(ids, "b", "gone"), null, "target already started");
    assert.deepEqual(ids, ["a", "b", "c", "d", "e"], "input not mutated");
});

test("detail card offers Move to top only for pending runs #2 and later", () => {
    const a = run("a");
    const info = groupInfo([a]).get("a");
    const has = where => detailHtml(a, info, where).includes("qm-detail-top");
    assert.equal(has("#3 of 5"), true);
    assert.equal(has("#10 of 12"), true);
    assert.equal(has("#1 of 5"), false);
    assert.equal(has("Running"), false);
    assert.equal(has("Saved"), false);
    assert.equal(has("✓ Finished 14:32 · 3m 12s"), false);
});

// A run as queued from the tab "Long Videos" (the stamp the queue wrapper adds)
const stamped = (item, name = "Long Videos") => { item[3].extra_pnginfo.workflow.extra = { qm_name: name }; return item; };
const openTab = (path, state) => ({ path, filename: path.split("/").pop().replace(/\.json$/, ""), activeState: state });
const edited  = (item, fn) => { const copy = structuredClone(item); fn(copy[3].extra_pnginfo.workflow); return copy; };

test("source workflow: the open tab with the run's name and workflow id, not a Save As copy", () => {
    const a      = stamped(run("a"));
    const state  = structuredClone(a[3].extra_pnginfo.workflow);
    const source = openTab("workflows/sub/Long Videos.json", state);
    const copy   = openTab("workflows/Long Videos v2.json", state);       // Save As keeps the workflow id
    const other  = openTab("workflows/Other.json", { ...state, id: "x" });
    assert.equal(sourceWorkflow(a, [copy, other, source], {}).tab, source);
    assert.equal(sourceWorkflow(a, [copy, other], {}), null);
});

test("source workflow: the saved file when it isn't open; nothing when ambiguous or unknown", () => {
    const a = stamped(run("a"));
    assert.deepEqual(sourceWorkflow(a, [], { wf: ["sub/Long Videos.json", "Long Videos v2.json"] }), { path: "workflows/sub/Long Videos.json" });
    assert.equal(sourceWorkflow(a, [], { wf: ["a/Long Videos.json", "b/Long Videos.json"] }), null);
    const state = structuredClone(a[3].extra_pnginfo.workflow);
    assert.equal(sourceWorkflow(a, [openTab("workflows/a/Long Videos.json", state), openTab("workflows/b/Long Videos.json", state)], {}), null);
    assert.equal(sourceWorkflow(run("b"), [], { wf: ["Long Videos.json"] }), null, "no stamped name, no unambiguous id match in the panel's map");
    const noId = stamped(run("c"));
    delete noId[3].extra_pnginfo.workflow.id;
    assert.equal(sourceWorkflow(noId, [openTab("workflows/Long Videos.json", {})], {}), null);
});

test("carry back: values the workflow still has are applied, values changed there are conflicts, the input stays as it was", () => {
    const a       = run("a", { steps: 12 });
    const newText = TEXT.replace("walks", "strolls");
    const after   = edited(a, w => { w.nodes[0].widgets_values[0] = newText; w.nodes[2].widgets_values[0] = 30; });
    const changes = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    const source  = structuredClone(a[3].extra_pnginfo.workflow);
    source.nodes[2].widgets_values[0] = 25;                                 // Steps changed in the workflow since queueing
    const before  = structuredClone(source);
    const r = carryBack(source, changes);
    assert.deepEqual(r.applied.map(c => c.key), ["root:5"]);
    assert.deepEqual(r.conflicts.map(({ change, current }) => [change.key, current]), [["root:24", 25]]);
    assert.deepEqual(r.missing, []);
    assert.equal(r.workflow.nodes[0].widgets_values[0], newText);
    assert.equal(r.workflow.nodes[2].widgets_values[0], 25);
    assert.deepEqual(source, before, "the workflow passed in is not mutated");
    const forced = carryBack(source, changes, new Set(["root:24|0"]));
    assert.equal(forced.workflow.nodes[2].widgets_values[0], 30);
    assert.deepEqual(forced.applied.map(c => c.key).sort(), ["root:24", "root:5"]);
    assert.equal(forced.conflicts.length, 1, "a ticked conflict is still reported as one");
});

test("carry back: a value the workflow already has is left out; a deleted node or widget is missing", () => {
    const a      = run("a", { steps: 12 });
    const after  = edited(a, w => { w.nodes[0].widgets_values[0] = "new text"; w.nodes[2].widgets_values[0] = 30; w.nodes[1].widgets_values[1] = "fixed"; });
    const changes = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    const source = structuredClone(a[3].extra_pnginfo.workflow);
    source.nodes[0].widgets_values[0] = "new text";                        // already there
    source.nodes = source.nodes.filter(n => n.id !== 24);                  // Steps node deleted
    source.nodes.find(n => n.id === 20).widgets_values = [1];              // seed control widget gone
    const r = carryBack(source, changes);
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.conflicts, []);
    assert.deepEqual(r.missing.map(c => `${c.key}|${c.index}`).sort(), ["root:20|1", "root:24|0"]);
});

test("carry back reads the workflow store's reactive state (a Proxy structuredClone can't copy)", () => {
    const a       = run("a", { steps: 12 });
    const after   = edited(a, w => { w.nodes[2].widgets_values[0] = 30; });
    const changes = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    const state   = new Proxy(structuredClone(a[3].extra_pnginfo.workflow), {});   // like a Vue reactive object
    const r = carryBack(state, changes);
    assert.equal(r.workflow.nodes[2].widgets_values[0], 30);
    assert.equal(state.nodes[2].widgets_values[0], 12);
});

test("carry back: subgraph nodes and object-style widgets_values (VHS)", () => {
    const workflow = { id: "wf", nodes: [{ id: 9, type: "sg1", widgets_values: [] }],
        definitions: { subgraphs: [{ id: "sg1", nodes: [{ id: 3, widgets_values: { frame_rate: 16, format: "video/h264-mp4" } }] }] } };
    const r = carryBack(workflow, [{ key: "sg1:3", index: "frame_rate", old: 16, new: 24 }]);
    assert.equal(r.applied.length, 1);
    assert.equal(r.workflow.definitions.subgraphs[0].nodes[0].widgets_values.frame_rate, 24);
    assert.equal(workflow.definitions.subgraphs[0].nodes[0].widgets_values.frame_rate, 16);
});

test("a seed the workflow re-rolled since queueing is a conflict", () => {
    const a       = run("a", { seed: 111 });
    const after   = edited(a, w => { w.nodes[1].widgets_values[0] = 222; });
    const changes = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    const source  = structuredClone(a[3].extra_pnginfo.workflow);
    source.nodes[1].widgets_values[0] = 987654;                            // "randomize" fired after queueing
    const r = carryBack(source, changes);
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.conflicts.map(({ current }) => current), [987654]);
    assert.equal(r.workflow.nodes[1].widgets_values[0], 987654);
});

// The Steps / PROMPTS edit of a run "a" (prompt text longer than 30 characters, so it is named
// by its node title alone, like real prompts)
const NEW_TEXT = TEXT.replace("walks", "strolls");
function stepsAndText() {
    const a       = stamped(run("a", { steps: 12 }));
    const after   = edited(a, w => { w.nodes[0].widgets_values[0] = NEW_TEXT; w.nodes[2].widgets_values[0] = 30; });
    const prompt  = structuredClone(a[2]);
    prompt["5"].inputs.text = NEW_TEXT;
    prompt["24"].inputs.value = 30;
    const { changes } = diffPrompts(a[2], prompt);
    const widgetChanges = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    return { a, prompt, changes, widgetChanges };
}

test("widget changes take the name of their prompt change, others their node title", () => {
    const { a, prompt, changes, widgetChanges } = stepsAndText();
    const wf = a[3].extra_pnginfo.workflow;
    assert.deepEqual(widgetChanges.map(c => widgetChangeName(c, changes, prompt, wf)), ["PROMPTS", "Steps"]);
    const control = { key: "root:20", index: "1", old: "randomize", new: "fixed" };
    wf.nodes[1].title = "EasySeed";
    assert.equal(widgetChangeName(control, changes, prompt, wf), "EasySeed");
});

test("primary button label follows the ticks", () => {
    assert.equal(updateLabel(3, "#3", true), "Update 3 runs + workflow");
    assert.equal(updateLabel(1, "#3", true), "Update run #3 + workflow");
    assert.equal(updateLabel(3, "#3", false), "Update 3 runs");
    assert.equal(updateLabel(1, "#3", false), "Update run #3");
});

test("the workflow section: target, conflict rows unticked and disabled with the box off, missing names, escaped", () => {
    const { a, prompt, changes, widgetChanges } = stepsAndText();
    const source = structuredClone(a[3].extra_pnginfo.workflow);
    source.nodes[2].widgets_values[0] = 25;
    source.nodes = source.nodes.filter(n => n.id !== 5);                  // PROMPTS node deleted
    const result = carryBack(source, widgetChanges);
    const names  = new Map(widgetChanges.map(c => [`${c.key}|${c.index}`, widgetChangeName(c, changes, prompt, a[3].extra_pnginfo.workflow)]));
    const carry  = { name: "Long <Videos>", where: "open tab", result, names };
    const off = carryHtml(carry, false), on = carryHtml(carry, true);
    assert.ok(off.includes("Also update workflow <b>Long &#60;Videos&#62;</b>"), off);
    assert.ok(off.includes("(open tab)"));
    assert.ok(off.includes("Steps: workflow has 25 → set 30"));
    assert.ok(off.includes("Not in the workflow anymore: PROMPTS"));
    assert.ok(!/class="qm-carry"[^>]*checked/.test(off) && /class="qm-carry"[^>]*checked/.test(on));
    assert.ok(/qm-carry-overwrite[^>]*disabled/.test(off) && !/qm-carry-overwrite[^>]*disabled/.test(on));
    assert.ok(!/qm-carry-overwrite[^>]*checked/.test(on), "conflicts start unticked");
});

// A workflow-store stand-in for one saved file: load({ force }) reads `disk`; a leftover draft
// applies on a normal load and sets isModified, which (like ComfyUI's) nothing clears again;
// save() records what would be written
function savedWorkflow(disk, { draft = false, failSave = false } = {}) {
    return {
        isLoaded: false, isModified: false, changeTracker: null, saved: null, loads: [],
        get activeState() { return this.changeTracker?.activeState ?? null; },
        async load({ force = false } = {}) {
            this.loads.push(force);
            this.isLoaded = true;
            this.changeTracker = { activeState: structuredClone(disk) };
            if (draft && !force) this.isModified = true;
        },
        async save() { if (failSave) throw new Error("403 Forbidden"); this.saved = structuredClone(this.changeTracker.activeState); },
        unload() { this.isLoaded = false; this.changeTracker = null; },
    };
}
function useStore(store) {
    const toasts = [];
    app.extensionManager = { workflow: store, toast: { add: t => toasts.push(t) } };
    return toasts;
}

test("carrying back into an open tab replaces its graph and marks it modified; nothing is saved", async () => {
    const { a, widgetChanges } = stepsAndText();
    const tab = { path: "workflows/Long Videos.json", filename: "Long Videos", isModified: false,
        changeTracker: { activeState: structuredClone(a[3].extra_pnginfo.workflow) },
        get activeState() { return this.changeTracker.activeState; } };
    useStore({ openWorkflows: [tab], getWorkflowByPath: () => undefined });
    assert.equal(await carryToWorkflow(a, widgetChanges, new Set()), "unsaved tab");
    assert.equal(tab.activeState.nodes[2].widgets_values[0], 30);
    assert.equal(tab.activeState.nodes[0].widgets_values[0], NEW_TEXT);
    assert.equal(tab.isModified, true);
});

test("a saved file is loaded fresh, patched against what it holds now, and saved", async () => {
    const { a, widgetChanges } = stepsAndText();
    const disk = structuredClone(a[3].extra_pnginfo.workflow);
    disk.nodes[2].widgets_values[0] = 25;                                  // changed on another device meanwhile
    const wf = savedWorkflow(disk);
    useStore({ openWorkflows: [], getWorkflowByPath: p => p === "workflows/sub/Long Videos.json" ? wf : undefined });
    api.fetchApi = async () => ({ ok: true, json: async () => ({ names: { wf: ["sub/Long Videos.json"] } }) });
    await refreshWorkflowNames();
    assert.equal(await carryToWorkflow(a, widgetChanges, new Set()), "saved");
    assert.deepEqual(wf.loads, [false, true]);
    assert.equal(wf.saved.nodes[0].widgets_values[0], NEW_TEXT);
    assert.equal(wf.saved.nodes[2].widgets_values[0], 25, "an unticked conflict keeps the workflow's value");
    assert.equal(wf.isLoaded, false, "unloaded again: it wasn't loaded before");
});

test("a closed workflow with a leftover draft is left alone", async () => {
    const { a, widgetChanges } = stepsAndText();
    const wf = savedWorkflow(structuredClone(a[3].extra_pnginfo.workflow), { draft: true });
    const toasts = useStore({ openWorkflows: [], getWorkflowByPath: () => wf });
    api.fetchApi = async () => ({ ok: true, json: async () => ({ names: { wf: ["Long Videos.json"] } }) });
    await refreshWorkflowNames();
    assert.equal(await carryToWorkflow(a, widgetChanges, new Set()), null);
    assert.equal(wf.saved, null);
    assert.deepEqual(wf.loads, [false]);
    assert.equal(wf.isLoaded, false);
    assert.deepEqual(toasts.map(t => [t.severity, t.summary, t.detail]), [["warn", "Long Videos has unsaved changes", "Open it and update it there."]]);
    assert.equal(wf.isModified, false, "closed again without a stale modified flag");
});

test("a stale modified flag on a closed workflow (closed earlier with \"close anyway\") doesn't block the carry", async () => {
    const { a, widgetChanges } = stepsAndText();
    const wf = savedWorkflow(structuredClone(a[3].extra_pnginfo.workflow));
    wf.isModified = true;                                                  // ComfyUI leaves it set after closing
    useStore({ openWorkflows: [], getWorkflowByPath: () => wf });
    api.fetchApi = async () => ({ ok: true, json: async () => ({ names: { wf: ["Long Videos.json"] } }) });
    await refreshWorkflowNames();
    assert.equal(await carryToWorkflow(a, widgetChanges, new Set()), "saved");
    assert.equal(wf.saved.nodes[2].widgets_values[0], 30);
    assert.equal(wf.isModified, false);
});

test("the toast says when the workflow was left as it was", () => {
    assert.equal(carryNote("Long Videos", "saved"), " · Long Videos updated (saved)");
    assert.equal(carryNote("Long Videos", "unsaved tab"), " · Long Videos updated (unsaved tab)");
    assert.equal(carryNote("Long Videos", null), " · Long Videos not updated");
});

test("names in the workflow section come from the run's graph, also for nodes the workflow no longer has", async () => {
    const a = stamped(run("a", { steps: 12 }));
    a[3].extra_pnginfo.workflow.nodes[1].title = "EasySeed";
    const after   = edited(a, w => { w.nodes[2].widgets_values[0] = 30; w.nodes[1].widgets_values[1] = "fixed"; });
    const prompt  = structuredClone(a[2]);
    prompt["24"].inputs.value = 30;
    const { changes } = diffPrompts(a[2], prompt);
    const widgetChanges = diffWidgets(a[3].extra_pnginfo.workflow, after[3].extra_pnginfo.workflow);
    const state = structuredClone(a[3].extra_pnginfo.workflow);
    state.nodes = state.nodes.filter(n => n.id !== 20);                    // seed node deleted in the workflow
    const tab = { path: "workflows/Long Videos.json", filename: "Long Videos", isModified: false,
        changeTracker: { activeState: state }, get activeState() { return this.changeTracker.activeState; } };
    useStore({ openWorkflows: [tab], getWorkflowByPath: () => undefined });
    api.fetchApi = async () => ({ ok: true, json: async () => ({ names: {} }) });
    const carry = await carryPlan(a, widgetChanges, changes, prompt);
    assert.equal(carry.where, "open tab");
    assert.deepEqual(carry.result.missing.map(c => carry.names.get(`${c.key}|${c.index}`)), ["EasySeed"]);
});

test("a failed save still unloads the workflow and reports the error", async () => {
    const { a, widgetChanges } = stepsAndText();
    const wf = savedWorkflow(structuredClone(a[3].extra_pnginfo.workflow), { failSave: true });
    useStore({ openWorkflows: [], getWorkflowByPath: () => wf });
    api.fetchApi = async () => ({ ok: true, json: async () => ({ names: { wf: ["Long Videos.json"] } }) });
    await refreshWorkflowNames();
    await assert.rejects(carryToWorkflow(a, widgetChanges, new Set()), /403 Forbidden/);
    assert.equal(wf.isLoaded, false);
});

let failed = 0;
for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
