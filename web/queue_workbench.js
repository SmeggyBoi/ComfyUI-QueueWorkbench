/**
 * ComfyUI Queue Workbench
 * - Pause / resume queue execution
 * - Drag-and-drop reorder of pending items
 * - Delete individual pending items
 * - Live polling of queue state
 */
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const BUILD = "2026-12-29b";

// Stale-JS detection (PWA caches extension JS hard): compare this bundle's BUILD
// against the stamp the backend reads from web/queue_workbench.js ON DISK.
function qmCheckBuild() {
    fetch("/queue_workbench/build").then(r => (r.ok ? r.json() : null)).then(d => {
        if (!d || !d.build || d.build === BUILD) return;
        const b = document.createElement("div");
        b.id = "qm-stale";
        b.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:99999;background:#b3261e;" +
            "color:#fff;font:600 13px system-ui;padding:8px 12px;text-align:center;cursor:pointer";
        b.textContent = `⚠ Queue Workbench JS is stale — running ${BUILD}, disk has ${d.build}. ` +
            "Hard-reload / clear PWA site data. (tap to dismiss)";
        b.addEventListener("click", () => b.remove());
        document.body.appendChild(b);
    }).catch(() => {});
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let freezeState    = { paused: false, editing: [] };   // /queue_workbench/freeze: Pause, and the runs being edited
const isFrozen     = () => freezeState.paused || freezeState.editing.length > 0;
let panelOpen      = false;
let liveViewerOpen = false;  // true while the live viewer is open; it keeps the frames polled with the panel closed
let liveViewer     = null;   // { frame(url), render() } of the open live viewer
let pollTimer      = null;
let queueData      = { queue_running: [], queue_pending: [] };
let isGenerating   = false;  // true while a job is actively running
let savedJobs      = [];     // backlog persisted from a previous session
let activeTab      = "queue"; // panel tab: "queue" | "history"
let estimates      = null;    // last /queue_workbench/estimates answer; null = none (backend not restarted, or failed)
let toolbarBtn     = null;    // the 🗂️ button, also while it is out of the DOM before a re-insertion

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------
async function fetchQueue() {
    const res = await api.fetchApi("/queue");
    return await res.json();
}

async function deleteItem(promptId) {
    await api.fetchApi("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
    });
}

// With a prompt_id the server interrupts only that run, so a tap that lands as the next run starts
// can't kill the wrong one; without one, whatever is running
async function interruptRun(promptId) {
    const res = await api.fetchApi("/interrupt", promptId
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt_id: promptId }) }
        : { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// ComfyUI stops only after its current step, which can take a while: until the run is gone, its
// Interrupt buttons say that the tap has arrived. They stay tappable, in case it has to be sent again.
// A failure shows there too: on a phone the panel covers ComfyUI's toasts.
let interrupting = null;   // { id, failed } of the run it was tapped for

function paintStop(btn, promptId, ended = false) {
    const asked = !ended && promptId && interrupting?.id === promptId ? interrupting : null;
    btn.textContent   = !asked ? "Interrupt" : asked.failed ? "Failed, tap again" : "Interrupting…";
    btn.disabled      = ended;
    btn.style.opacity = ended ? "0.4" : asked && !asked.failed ? "0.65" : "1";
}

function paintStops() {
    for (const btn of document.querySelectorAll("#qm-running .qm-row-stop")) paintStop(btn, btn.dataset.promptId);
    if (panelOpen) renderLiveStage();
    liveViewer?.render();
}

// Every button in root lights up when it is tapped, also when its effect takes a moment to show.
// Capture phase: the button's own handler may stop the event or replace the button.
function flashTaps(root) {
    root.addEventListener("click", e => {
        e.target.closest?.("button")?.animate(
            [{ boxShadow: "inset 0 0 0 99px #ffffff99" }, { boxShadow: "inset 0 0 0 99px #ffffff00" }],
            { duration: 500, easing: "ease-out" });
    }, true);
    return root;
}

// ---------------------------------------------------------------------------
// Persistence API helpers — saved backlog from previous sessions
// ---------------------------------------------------------------------------
async function fetchSaved() {
    try {
        const res  = await api.fetchApi("/queue_workbench/saved");
        const data = await res.json();
        return data.jobs || [];
    } catch (e) {
        return [];
    }
}

async function restoreSaved(promptIds) {
    // promptIds omitted => restore all
    await api.fetchApi("/queue_workbench/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(promptIds ? { prompt_ids: promptIds } : {}),
    });
}

async function discardSaved(promptIds) {
    await api.fetchApi("/queue_workbench/saved/discard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(promptIds ? { prompt_ids: promptIds } : { all: true }),
    });
}

/**
 * Reorder pending items by deleting all of them and re-submitting
 * in the new order with ascending queue numbers.
 */
async function reorderQueue(newOrder) {
    // newOrder: array of full queue item tuples in desired order
    // Each item: [number, prompt_id, prompt, extra_data, outputs_to_execute]

    // Delete all pending
    const ids = newOrder.map(item => item[1]);
    if (ids.length === 0) return;
    await api.fetchApi("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: ids }),
    });

    // Re-submit in new order with new ascending numbers
    // Use negative numbers so they go to the front of the built-in queue heap
    // ComfyUI uses a min-heap on the number field, so lower = higher priority
    const baseNumber = -9000;
    for (let i = 0; i < newOrder.length; i++) {
        await api.fetchApi("/prompt", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(resubmitBody(newOrder[i], baseNumber + i)),
        });
    }
}

// Re-submits keep the run's prompt_id, so open edit tabs and other clients still
// recognise it after a reorder without the edit backend
function resubmitBody(item, number) {
    const [, promptId, prompt, extra_data, outputs_to_execute] = item;
    return { prompt_id: promptId, prompt, extra_data: extra_data || {}, outputs_to_execute: outputs_to_execute || [], number };
}

// ---------------------------------------------------------------------------
// Freeze — Pause, and every open edit tab, freeze the queue on the server
// (freeze.py): the running job finishes, nothing else starts, and every pending
// run keeps its place. Nothing is deleted or re-submitted.
// ---------------------------------------------------------------------------
async function refreshFreeze() {
    try {
        const res = await api.fetchApi("/queue_workbench/freeze");
        if (res.ok) freezeState = await res.json();
    } catch (e) { /* offline: keep the last state */ }
    updatePauseButton();
}

function postFreeze(body) {
    return api.fetchApi("/queue_workbench/freeze", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
}

async function setPaused(on) {
    const res = await postFreeze({ pause: on });
    if (!res.ok) {
        toast("error", on ? "Couldn't pause the queue" : "Couldn't resume the queue", "Restart ComfyUI to finish the update.");
        return;
    }
    freezeState = await res.json();
    updatePauseButton();
    await refreshQueue();
}

// Freezes the queue for an edit of promptId: "frozen", "started" (no longer pending) or
// "unsupported" (a backend without /queue_workbench/freeze: edit without freezing)
async function freezeFor(promptId, token) {
    const res = await postFreeze({ edit: promptId, token, on: true });
    if (res.status === 409) return "started";
    if (!res.ok) return "unsupported";
    freezeState = await res.json();
    return "frozen";
}

function releaseEdit(token) {
    if (token) postFreeze({ token, on: false }).catch(() => {});
}

// queuePrompt is passed through natively; setup() only stamps the tab's
// filename + queue time into a copy of the workflow extra (qm_name / qm_queued_at)

// ---------------------------------------------------------------------------
// Panel UI
// ---------------------------------------------------------------------------
const TAB        = "background:none;border:none;border-bottom:2px solid transparent;color:#888;padding:4px 10px 6px;cursor:pointer;font-size:12px;";
const TAB_ACTIVE = "color:#ddd;border-bottom-color:#7b5cfa;";
const FILTER     = "background:#141414;border:1px solid #444;color:#ddd;border-radius:5px;padding:3px 6px;font-size:12px;";

// The panel's right offset: under the 🗂️ button, but never past the left edge of a narrow
// screen (on a phone the toolbar puts the button far to the left)
const panelRight = (viewport, buttonRight, width) => Math.min(viewport - buttonRight, viewport - width - 8);

function createPanel() {
    const panel = document.createElement("div");
    panel.id    = "qm-panel";
    panel.style.cssText = `
        position: fixed;
        top: 60px;
        right: 16px;
        width: min(420px, calc(100vw - 32px));
        max-height: 70vh;
        background: #1a1a1a;
        border: 1px solid #444;
        border-radius: 8px;
        box-shadow: 0 4px 24px rgba(0,0,0,0.6);
        z-index: 9999;
        display: flex;
        flex-direction: column;
        font-family: sans-serif;
        font-size: 13px;
        color: #ddd;
        overflow: hidden;
    `;

    // Position panel below the toolbar button dynamically
    function repositionPanel() {
        const btn = document.getElementById("qm-toolbar-btn");
        if (!btn) return;
        const rect = btn.getBoundingClientRect();
        panel.style.top  = (rect.bottom + 8) + "px";
        panel.style.right = panelRight(window.innerWidth, rect.right, panel.offsetWidth) + "px";
    }
    panel._reposition = repositionPanel;

    // Header
    const header = document.createElement("div");
    header.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 14px;
        background: #252525;
        border-bottom: 1px solid #444;
        flex-shrink: 0;
    `;
    header.innerHTML = `<span style="font-weight:600;font-size:14px;">🗂️ Queue Workbench</span>`;

    // Pause button
    const pauseBtn = document.createElement("button");
    pauseBtn.id = "qm-pause-btn";
    pauseBtn.style.cssText = `
        padding: 4px 12px;
        border-radius: 5px;
        border: none;
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        background: #e07b00;
        color: #fff;
    `;
    pauseBtn.textContent = "⏸ Pause";
    pauseBtn.onclick = () => setPaused(!freezeState.paused).catch(console.error);
    header.appendChild(pauseBtn);

    // Close button
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "✕";
    closeBtn.style.cssText = `
        background: none;
        border: none;
        color: #aaa;
        font-size: 16px;
        cursor: pointer;
        margin-left: 8px;
    `;
    closeBtn.onclick = togglePanel;
    header.appendChild(closeBtn);

    // Status bar
    const statusBar = document.createElement("div");
    statusBar.id = "qm-status";
    statusBar.style.cssText = `
        padding: 6px 14px;
        background: #1e1e1e;
        border-bottom: 1px solid #333;
        font-size: 11px;
        color: #888;
        flex-shrink: 0;
    `;
    statusBar.textContent = "Loading...";

    // Saved (previous session) section — hidden unless there is a backlog
    const savedSection = document.createElement("div");
    savedSection.id = "qm-saved-section";
    savedSection.style.cssText = `display:none; flex-shrink:0; border-bottom:1px solid #333; background:#1d1b12;`;

    const savedHeader = document.createElement("div");
    savedHeader.style.cssText = `display:flex; align-items:center; justify-content:space-between; gap:6px; padding:8px 14px 4px;`;
    savedHeader.innerHTML = `
        <span id="qm-saved-title" style="font-size:11px;color:#d9b54a;text-transform:uppercase;letter-spacing:0.05em;">💾 Saved</span>
        <span style="display:flex;gap:6px;flex-shrink:0;">
            <button id="qm-restore-all" style="background:#2a7a2a;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">Restore all</button>
            <button id="qm-discard-all" style="background:#5a1a1a;border:none;color:#f88;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">Discard</button>
        </span>`;

    const savedList = document.createElement("div");
    savedList.id = "qm-saved-list";
    savedList.style.cssText = `padding: 0 10px 8px; max-height: 26vh; overflow-y:auto;`;

    savedSection.appendChild(savedHeader);
    savedSection.appendChild(savedList);

    // Running section
    const runningLabel = document.createElement("div");
    runningLabel.style.cssText = `padding: 8px 14px 4px; font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: 0.05em; flex-shrink:0;`;
    runningLabel.textContent = "Currently Running";

    const runningEl = document.createElement("div");
    runningEl.id = "qm-running";
    runningEl.style.cssText = `padding: 0 10px 8px; flex-shrink:0;`;

    // Pending section
    const pendingLabel = document.createElement("div");
    pendingLabel.style.cssText = `padding: 8px 14px 4px; font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: 0.05em; border-top: 1px solid #333; flex-shrink:0;`;
    pendingLabel.textContent = "Pending (drag to reorder)";

    const pendingEl = document.createElement("div");
    pendingEl.id = "qm-pending";
    pendingEl.style.cssText = `flex-shrink:0; padding: 0 10px 10px;`;

    // Tabs: the live queue and the finished runs
    const tabs = document.createElement("div");
    tabs.id = "qm-tabs";
    tabs.style.cssText = `display:flex;gap:4px;padding:6px 10px 0;background:#1e1e1e;border-bottom:1px solid #333;flex-shrink:0;`;
    tabs.innerHTML = `<button data-tab="queue"></button><button data-tab="history"></button>`;
    tabs.addEventListener("click", (e) => {
        const tab = e.target.closest("button[data-tab]")?.dataset.tab;
        if (tab && tab !== activeTab) setTab(tab);
    });

    const queueView = document.createElement("div");
    queueView.id = "qm-queue-view";
    // Scrolls as a whole: an opened running run can be taller than the panel, and would hide the pending ones
    queueView.style.cssText = `display:flex;flex-direction:column;flex:1;min-height:0;overflow-y:auto;`;
    queueView.append(savedSection, runningLabel, runningEl, pendingLabel, pendingEl);

    const historyView = document.createElement("div");
    historyView.id = "qm-history-view";
    historyView.style.cssText = `display:none;flex-direction:column;flex:1;min-height:0;overflow-y:auto;padding:4px 10px 10px;`;
    historyView.innerHTML = `
        <div style="position:sticky;top:0;z-index:1;display:flex;flex-wrap:wrap;gap:4px;margin:-4px -10px 2px;padding:6px 10px;background:#1a1a1a;border-bottom:1px solid #333;">
            <select id="qm-filter-status" title="Status" style="${FILTER}">
                <option value="">All statuses</option><option value="success">Succeeded</option><option value="error">Failed</option><option value="interrupted">Interrupted</option>
            </select>
            <select id="qm-filter-workflow" title="Workflow" style="${FILTER}flex:1 1 120px;min-width:0;">${workflowOptionsHtml([], null)}</select>
            <input id="qm-filter-q" type="search" placeholder="Search prompts" style="${FILTER}flex:1 1 140px;min-width:0;">
            <button id="qm-filter-pinned" title="Show only pinned runs" style="${FILTER}cursor:pointer;">☆</button>
            <button id="qm-layout" title="Show as a grid of outputs" style="${FILTER}cursor:pointer;">▦</button>
            <div id="qm-compare-pick" style="display:none;width:100%;align-items:center;gap:8px;padding:4px 4px 4px 8px;border-radius:5px;background:#2a2547;color:#c9b8ff;font-size:12px;"></div>
        </div>
        <div id="qm-history"></div>
        <button id="qm-history-more" style="display:none;${BTN}width:100%;margin-top:6px;">Show more</button>`;
    historyView.querySelector("#qm-history-more").addEventListener("click", () =>
        loadMoreHistory().catch(e => console.warn("[QueueWorkbench] Failed to fetch history:", e)));
    historyView.querySelector("#qm-layout").addEventListener("click", () => setHistoryLayout(historyLayout === "grid" ? "list" : "grid"));
    historyView.querySelector("#qm-filter-pinned").addEventListener("click", () => setPinnedFilter(!historyFilter.pinned));
    historyView.querySelector("#qm-filter-status").addEventListener("change", e => setHistoryFilter({ status: e.target.value }));
    historyView.querySelector("#qm-filter-workflow").addEventListener("change", e =>
        setHistoryFilter({ workflow: e.target.value === "" ? null : e.target.value.slice(1) }));
    const search = historyView.querySelector("#qm-filter-q");
    search.addEventListener("input", () => {
        clearTimeout(historySearchTimer);
        historySearchTimer = setTimeout(() => setHistoryFilter({ q: search.value }), SEARCH_DEBOUNCE_MS);
    });

    panel.append(header, createLiveStage(), statusBar, tabs, queueView, historyView);
    document.body.appendChild(flashTaps(panel));
    updateTabs();

    // Saved-section bulk actions
    savedHeader.querySelector("#qm-restore-all").addEventListener("click", async () => {
        await restoreSaved();          // restore all
        await refreshSaved();
        await refreshQueue();
    });
    savedHeader.querySelector("#qm-discard-all").addEventListener("click", async () => {
        if (!confirm(`Discard ${savedJobs.length} saved job(s)? This cannot be undone.`)) return;
        await discardSaved();          // discard all
        await refreshSaved();
    });

    return panel;
}

// ---------------------------------------------------------------------------
// Live stage — the running job's preview, pinned above the tabs. Built once in
// createPanel() and updated in place, so switching tabs or rebuilding the queue
// rows never touches it.
// ---------------------------------------------------------------------------
const STAGE_GRACE_MS      = 2000;   // how long the last frame stays after the run has ended
const STAGE_COLLAPSED_KEY = "qm.liveStageCollapsed";
const STAGE_STOP          = "background:#8b0000;border:none;color:#fff;border-radius:4px;cursor:pointer;flex-shrink:0;";
const STAGE_LIST_FLOOR    = "min(180px, 25vh)";   // how far the lists give way to the stage
const STAGE_DETAIL_FLOOR  = "35vh";               // the same while a run's details are open in the list

let stageRunId     = null;    // the run the stage last saw running...
let stageItem      = null;    // ...and its queue entry, for the title
let lastRun        = null;    // { id, endedAt } of the run that ended last
let stageCollapsed = false;

// What the stage shows: the running run; for STAGE_GRACE_MS after that one ended, the run (ended); then nothing.
// runningItem: the queue entry or null. last: { id, endedAt } or null.
function stageModel(runningItem, last, now) {
    if (runningItem) return { visible: true, promptId: runningItem[1], ended: false };
    if (last && now - last.endedAt < STAGE_GRACE_MS) return { visible: true, promptId: last.id, ended: true };
    return { visible: false, promptId: null, ended: false };
}

function collapsedPref(storage) {
    try { return storage.getItem(STAGE_COLLAPSED_KEY) === "1"; } catch (e) { return false; }
}

function setCollapsedPref(storage, collapsed) {
    try { storage.setItem(STAGE_COLLAPSED_KEY, collapsed ? "1" : "0"); } catch (e) { /* not remembered */ }
}

// The one place that notices a run ending: the run the stage saw running is gone from the queue
function trackStageRun(running) {
    const id = running ? running[1] : null;
    if (stageRunId && stageRunId !== id) {
        lastRun = { id: stageRunId, endedAt: Date.now() };
        setTimeout(() => { if (panelOpen) renderLiveStage(); }, STAGE_GRACE_MS + 50);   // takes the stage away once the grace is over; a closed panel has no stage to take
    }
    stageRunId = id;
    if (running) stageItem = running;
}

// The bar + label that showProgress() fills (same inner classes as the running row's block)
const stageProgressHtml = (style) => `
    <div class="qm-stage-progress" style="display:none;${style}">
        <div style="height:3px;background:#2a2547;border-radius:2px;overflow:hidden;"><div class="qm-run-bar" style="height:100%;width:0;background:#7b5cfa;border-radius:2px;"></div></div>
        <div class="qm-run-label" style="margin-top:3px;font-size:10px;color:#a99be0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
    </div>`;

function createLiveStage() {
    stageCollapsed = collapsedPref(localStorage);
    const stage = document.createElement("div");
    stage.id = "qm-live-stage";
    stage.style.cssText = "display:none;flex-direction:column;flex:0 1 auto;min-height:0;overflow:hidden;background:#17151f;border-bottom:1px solid #333;";
    stage.innerHTML = `
        <div id="qm-stage-head" style="display:flex;align-items:center;gap:8px;padding:6px 10px;flex-shrink:0;cursor:pointer;">
            <span id="qm-stage-title" style="flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;"></span>
            <div id="qm-stage-mini" style="display:none;flex:1 1 0;min-width:0;align-items:center;gap:8px;">
                ${stageProgressHtml("flex:1 1 0;min-width:40px;")}
            </div>
            <button id="qm-stage-toggle" style="background:none;border:none;color:#aaa;font-size:14px;cursor:pointer;padding:4px 8px;margin:-4px -8px -4px auto;"></button>
        </div>
        <div id="qm-stage-body" style="display:flex;flex-direction:column;flex:1 1 auto;min-height:0;gap:6px;padding:0 10px 10px;">
            <div id="qm-stage-media" style="flex:1 1 auto;min-height:0;display:flex;flex-direction:column;background:#000;border-radius:5px;overflow:hidden;">
                <div id="qm-stage-wait" style="height:min(30vh,220px);display:flex;align-items:center;justify-content:center;color:#777;font-size:12px;">waiting for preview…</div>
                <img id="qm-stage-img" alt="" title="Open full screen" style="display:none;width:100%;flex:0 1 auto;min-height:0;max-height:min(60vh,520px);object-fit:contain;cursor:zoom-in;">
            </div>
            ${stageProgressHtml("flex-shrink:0;")}
            <button id="qm-stage-stop" style="${STAGE_STOP}width:100%;padding:8px;font-size:13px;">Interrupt</button>
        </div>`;
    stage.querySelector("#qm-stage-img").addEventListener("click", openLiveViewer);
    // The whole top line toggles, so the small ▸ isn't the only target. The collapsed bar has no
    // Interrupt: a tap meant to open the preview must never stop the run.
    stage.querySelector("#qm-stage-head").addEventListener("click", () => {
        stageCollapsed = !stageCollapsed;
        setCollapsedPref(localStorage, stageCollapsed);
        renderLiveStage();
    });
    stage.querySelector("#qm-stage-stop").addEventListener("click", () => window._qmInterrupt(stage.dataset.promptId || null));
    return stage;
}

// The one place a live frame goes to the screen; null shows the placeholder again
function setLiveFrame(url) {
    if (url) liveViewer?.frame(url);   // clearing the stage leaves the live viewer on its last frame
    const img  = document.getElementById("qm-stage-img");
    const wait = document.getElementById("qm-stage-wait");
    if (!img || !wait) return;
    if (url) img.src = url;
    else img.removeAttribute("src");
    img.style.display  = url ? "block" : "none";
    wait.style.display = url ? "none" : "flex";
}

// With the stage up, the lists give way first, down to a floor that keeps the queue usable; only
// then does the preview shrink (flex shrinks in proportion to size, and a long list is the bigger one).
// shortBy: how far the panel would run over with the lists at their floor; they go that much lower.
function setStageRoom(on, shortBy = 0) {
    for (const id of ["qm-queue-view", "qm-history-view"]) {
        const view = document.getElementById(id);
        if (!view) continue;
        const floor = view.querySelector(".qm-row-detail") ? STAGE_DETAIL_FLOOR : STAGE_LIST_FLOOR;
        view.style.minHeight  = !on ? "" : shortBy > 0 ? `max(0px, ${floor} - ${shortBy}px)` : floor;
        view.style.flexShrink = on ? "1000" : "";
    }
}

// The stage's top line, progress and Interrupt always stay in view; only the preview gives way. In a
// short viewport (a phone on its side) that can still leave too little room for the lists' floor:
// then the lists go below it rather than out of the bottom of the panel.
function fitLiveStage(stage) {
    const panel = stage.parentElement;
    const media = stage.querySelector("#qm-stage-media");
    stage.style.minHeight = "";
    if (!panel || !media || stageCollapsed) return;
    stage.style.flexShrink = "0";   // measured at its full height; nothing is painted in between
    const fixed = stage.clientHeight - media.offsetHeight;
    stage.style.flexShrink = "";
    stage.style.minHeight = `${fixed}px`;
    // The shown list is the panel's last box; its content may run past it, so its box is what counts
    const list = document.getElementById(activeTab === "history" ? "qm-history-view" : "qm-queue-view");
    const over = list ? list.offsetTop + list.offsetHeight - panel.clientHeight : 0;
    if (over > 0) setStageRoom(true, over);
}

function hideLiveStage() {
    const stage = document.getElementById("qm-live-stage");
    if (!stage) return;
    setStageRoom(false);
    if (stage.style.display !== "none") {
        stage.style.display = "none";
        stage.dataset.promptId = "";
        setLiveFrame(null);   // the next run starts on the placeholder
    }
}

// The panel closes. refreshQueue() only runs while it is open, so a run that ends meanwhile would be
// noticed as ending on the next open: the stage would show a stale frame as "Ended" for the grace period.
function resetLiveStage() {
    stageRunId = null;
    stageItem  = null;
    lastRun    = null;
    hideLiveStage();
}

function renderLiveStage() {
    const stage = document.getElementById("qm-live-stage");
    if (!stage) return;
    const running = (queueData.queue_running || [])[0] || null;
    const model   = stageModel(running, lastRun, Date.now());
    if (!model.visible) {
        hideLiveStage();
        return;
    }
    setStageRoom(true);
    stage.style.display    = "flex";
    stage.dataset.promptId = model.promptId;

    const item  = stageItem?.[1] === model.promptId ? stageItem : null;
    const name  = item && workflowName(item);
    const title = stage.querySelector("#qm-stage-title");
    title.textContent = `● ${model.ended ? "Ended" : "Live"} · ${shortId(model.promptId)}${name && !stageCollapsed ? ` · ${name}` : ""}`;
    title.style.color = model.ended ? "#888" : "#c9b8ff";

    stage.querySelector("#qm-stage-body").style.display = stageCollapsed ? "none" : "flex";
    stage.querySelector("#qm-stage-mini").style.display = stageCollapsed ? "flex" : "none";
    const toggle = stage.querySelector("#qm-stage-toggle");
    toggle.textContent = stageCollapsed ? "▸" : "▾";
    toggle.title       = stageCollapsed ? "Show the live preview" : "Collapse the live preview";

    const progress = running ? runningProgress(estimates, running) : null;
    for (const block of stage.querySelectorAll(".qm-stage-progress")) showProgress(block, progress);
    paintStop(stage.querySelector("#qm-stage-stop"), model.promptId, model.ended);
    fitLiveStage(stage);
}

function setTab(tab) {
    activeTab = tab;
    hideDetailCard();
    leaveComparePick();
    renderHistory();
    updateTabs();
    if (tab === "history") {
        refreshHistory();
        refreshHistoryWorkflows();
    }
}

function updateTabs() {
    const queueView   = document.getElementById("qm-queue-view");
    const historyView = document.getElementById("qm-history-view");
    if (!queueView || !historyView) return;
    queueView.style.display   = activeTab === "queue" ? "flex" : "none";
    historyView.style.display = activeTab === "history" ? "flex" : "none";
    const count = (queueData.queue_running || []).length + (queueData.queue_pending || []).length;
    for (const btn of document.querySelectorAll("#qm-tabs button[data-tab]")) {
        btn.textContent   = btn.dataset.tab === "queue" ? `Queue (${count})` : "History";
        btn.style.cssText = TAB + (btn.dataset.tab === activeTab ? TAB_ACTIVE : "");
    }
}

// ---------------------------------------------------------------------------
// Saved (previous session) backlog rendering
// ---------------------------------------------------------------------------
async function refreshSaved() {
    savedJobs = await fetchSaved();
    renderSaved();
}

function renderSaved() {
    const section = document.getElementById("qm-saved-section");
    const list    = document.getElementById("qm-saved-list");
    const title   = document.getElementById("qm-saved-title");
    if (!section || !list) return;

    if (!savedJobs || savedJobs.length === 0) {
        section.style.display = "none";
        list.innerHTML = "";
        return;
    }

    section.style.display = "block";
    if (title) title.textContent = `💾 Saved from previous session (${savedJobs.length})`;

    list.innerHTML = "";
    const info = groupInfo(savedJobs);
    for (const item of savedJobs) {
        // item shape: [number, prompt_id, prompt, extra_data, outputs]
        const id       = item[1];
        const name     = workflowName(item);
        const { chips, thumbs } = info.get(id);

        const el = document.createElement("div");
        el.style.cssText = `
            background:#262217; border:1px solid #4a4020; border-radius:5px;
            border-left:3px solid ${stripeColor(groupKey(item))};
            padding:6px 10px; margin:3px 0; display:flex; flex-wrap:wrap; align-items:center;
            justify-content:space-between; min-height:52px;
        `;
        el.innerHTML = `
            <span style="display:flex;align-items:center;gap:6px;overflow:hidden;flex:1;min-width:0;">
                <span style="display:flex;gap:3px;flex-shrink:0;">${thumbsHtml(thumbs, 40, "#5a4a1a", "#3a3320")}</span>
                <span style="display:flex;flex-direction:column;gap:2px;overflow:hidden;min-width:0;">
                    <span style="font-size:11px;color:#776;white-space:nowrap;"><span class="qm-saved-load" style="color:#d9b54a;cursor:pointer;text-decoration:underline;text-decoration-style:dotted;" title="Load this workflow onto canvas">${shortId(id)}</span> · ${queuedAt(item)}</span>
                    ${nameHtml(name)}
                </span>
            </span>
            <span style="display:flex;gap:4px;flex-shrink:0;">
                <button class="qm-saved-restore" title="Restore to queue" style="background:#2a7a2a;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">⤴</button>
                <button class="qm-saved-discard" title="Discard" style="background:#5a1a1a;border:none;color:#f88;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">✕</button>
            </span>
            ${chipsRowHtml(chips)}`;

        el.querySelector(".qm-saved-load").addEventListener("click", async (e) => {
            e.stopPropagation();
            await loadWorkflowFromItem(item);
        });
        el.querySelector(".qm-saved-restore").addEventListener("click", async (e) => {
            e.stopPropagation();
            await restoreSaved([id]);
            await refreshSaved();
            await refreshQueue();
        });
        el.querySelector(".qm-saved-discard").addEventListener("click", async (e) => {
            e.stopPropagation();
            await discardSaved([id]);
            await refreshSaved();
        });
        attachDetail(el, item, info.get(id), renderSaved, "Saved");

        list.appendChild(el);
    }
}

function updatePauseButton() {
    const btn = document.getElementById("qm-pause-btn");
    if (!btn) return;
    if (freezeState.paused) {
        btn.textContent   = "▶ Resume";
        btn.style.background = "#2a7a2a";
    } else {
        btn.textContent   = "⏸ Pause";
        btn.style.background = "#e07b00";
    }
}

function shortId(id) {
    return id ? id.slice(0, 8) + "…" : "?";
}

// ---------------------------------------------------------------------------
// Load a queued workflow onto the canvas
// item[3] = extra_data which contains extra_pnginfo.workflow (full format)
// Falls back to a best-effort load of the API format prompt if not present
// ---------------------------------------------------------------------------
async function loadWorkflowFromItem(item) {
    const workflow = runWorkflow(item);

    if (workflow) {
        // Full workflow format — load directly
        await app.loadGraphData(workflow);
    } else {
        // API format only — no position data, but still loadable as a
        // best-effort using the app's built-in API format import if available
        const prompt = item[2];
        if (app.loadApiJson) {
            await app.loadApiJson(prompt);
        } else {
            // Last resort: show a notification and do nothing
            alert("This queue item does not contain full workflow data and cannot be loaded onto the canvas.");
        }
    }
}

// ---------------------------------------------------------------------------
// Thumbnail extraction — any node input that names an image/video file
// Returns array of {url, label, video} objects, one per distinct file
// ---------------------------------------------------------------------------
const MEDIA_RE = /\.(png|jpe?g|webp|bmp|gif|tiff?|mp4|webm|mov|mkv|avi)$/i;
const VIDEO_RE = /\.(mp4|webm|mov|mkv|avi)$/i;

const viewUrl  = (filename, type, subfolder) =>
    `/view?filename=${encodeURIComponent(filename)}&type=${encodeURIComponent(type)}&subfolder=${encodeURIComponent(subfolder)}`;

// "sub/file.png [output]" -> { subfolder: "sub", filename: "file.png", type: "output" }
function mediaRef(value) {
    if (typeof value !== "string") return null;
    const [, path, type] = value.match(/^([\s\S]*?)(?: \[(input|output|temp)\])?$/);
    if (!MEDIA_RE.test(path)) return null;
    const slash = path.lastIndexOf("/");
    return { subfolder: slash >= 0 ? path.slice(0, slash) : "", filename: path.slice(slash + 1), type };
}

function extractThumbnails(prompt) {
    const results = [];
    const seen    = new Set();
    for (const node of Object.values(prompt || {})) {
        for (const value of Object.values(node?.inputs || {})) {
            const ref = mediaRef(value);
            if (!ref || seen.has(value)) continue;
            seen.add(value);
            const type = ref.type || (node.class_type === "FramePickerNode" ? "output" : "input");
            results.push({
                url:   viewUrl(ref.filename, type, ref.subfolder),
                label: ref.filename,
                video: VIDEO_RE.test(ref.filename),
            });
        }
    }
    return results;
}

const MAX_THUMBS = 2; // max row thumbnails before the +N overflow indicator (detail shows all)

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// An image, or a video showing its first frame; a file that fails to load is hidden
function mediaHtml(t, style) {
    return t.video
        ? `<video src="${t.url}#t=0.1" title="${esc(t.label)}" muted preload="metadata" style="${style}" onerror="this.style.display='none'"></video>`
        : `<img src="${t.url}" title="${esc(t.label)}" style="${style}" onerror="this.style.display='none'">`;
}

function thumbHtml(t, size, border) {
    // Images shared by every run of the workflow fade; the ones that tell runs apart stay bright
    return mediaHtml(t, `width:${size}px;height:${size}px;object-fit:cover;border-radius:4px;flex-shrink:0;border:1px solid ${border};${t.shared ? "opacity:0.45;" : ""}`);
}

function thumbsHtml(thumbs, size, border, bg) {
    const visible  = thumbs.slice(0, MAX_THUMBS);
    const overflow = thumbs.length - visible.length;
    if (visible.length === 0) {
        return `<div style="width:${size}px;height:${size}px;border-radius:4px;background:${bg};flex-shrink:0;display:flex;align-items:center;justify-content:center;color:#555;font-size:18px;">?</div>`;
    }
    return visible.map(t => thumbHtml(t, size, border)).join("")
        + (overflow > 0 ? `<div style="width:${size - 12}px;height:${size}px;border-radius:4px;background:${bg};flex-shrink:0;display:flex;align-items:center;justify-content:center;color:#aaa;font-size:11px;font-weight:600;">+${overflow}</div>` : "");
}

// ---------------------------------------------------------------------------
// Telling items apart — workflow name, queue time, colour stripe, chips for
// the widget values that differ between items of the same workflow, and a
// detail card (hover beside the panel on mouse devices, tap-to-expand on touch)
// ---------------------------------------------------------------------------
let workflowNames = {};   // saved-workflow uuid -> [relative filenames], from the backend
let expandedId    = null; // prompt_id whose detail is expanded inline (touch devices)
const HOVER       = window.matchMedia("(hover: hover)").matches;

async function refreshWorkflowNames() {
    try {
        const res = await api.fetchApi("/queue_workbench/workflow_names");
        if (res.ok) workflowNames = (await res.json()).names || {};
    } catch (e) { /* non-fatal — items stay unnamed */ }
}

function workflowName(item) {
    const wf = item[3]?.extra_pnginfo?.workflow;
    if (wf?.extra?.qm_name) return wf.extra.qm_name.replace(/\.json$/, "");
    // Save As keeps the uuid, so only trust an unambiguous match
    const files = workflowNames[wf?.id];
    return files?.length === 1 ? files[0].split("/").pop().replace(/\.json$/, "") : null;
}

function groupKey(item) {
    return workflowName(item) || item[3]?.extra_pnginfo?.workflow?.id || null;
}

function stripeColor(key) {
    if (!key) return "#555";
    let h = 0;
    for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360} 55% 55%)`;
}

// "14:32" today, "02.10 14:32" on other days
function fmtTime(t) {
    const d    = new Date(t);
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === new Date().toDateString()
        ? time
        : `${d.toLocaleDateString([], { day: "2-digit", month: "2-digit" })} ${time}`;
}

// qm_queued_at survives reorder/pause (which re-POST and reset create_time)
function queuedAt(item) {
    const t = item[3]?.extra_pnginfo?.workflow?.extra?.qm_queued_at ?? item[3]?.create_time;
    return t ? fmtTime(t) : "";
}

// Prompt-like text: several words, not a model filename, not serialized JSON (e.g. crop boxes)
const isJson   = v => typeof v === "string" && /^\s*[\[{]/.test(v);
const isPrompt = v => typeof v === "string" && v.length > 30 && (v.match(/\s/g) || []).length >= 3
    && !isJson(v) && !/\.(safetensors|ckpt|pt|pth|bin|gguf|sft|onnx)$/i.test(v);

// Setting chips. Bright = differs between runs of the same workflow, dimmed = shared by all.
const CATEGORIES = {
    sampling: { label: "Sampling", color: "#6cc68a" },
    time:     { label: "Time",     color: "#e3ad54" },
    lora:     { label: "LoRA",     color: "#a78bfa" },
    size:     { label: "Size",     color: "#60a5e8" },
    other:    { label: "Other",    color: "#b4b4b4" },
};
const CATEGORY_ORDER = Object.keys(CATEGORIES);
const MAX_CHIPS      = 12;

// [input name or primitive title, category, label, unit, accept(value)]
const SETTINGS = [
    [/^steps$/,                                               "sampling", "Steps"],
    [/^(cfg|cfg_scale|guidance)$/,                            "sampling", "CFG"],
    [/^(sampler|sampler_name)$/,                              "sampling", "Sampler"],
    [/^scheduler$/,                                           "sampling", "Scheduler"],
    [/^denoise$/,                                             "sampling", "Denoise"],
    [/^(duration|seconds)$/,                                  "time",     "Duration", "s"],
    [/^(frames|num_frames|frame_count|length|video_length)$/, "time",     "Frames", "", v => v > 1],  // length 1 = single-frame slice
    [/^(fps|frame_rate)$/,                                    "time",     "FPS"],
    [/^(aspect|aspect_ratio)$/,                               "size",     ""],
    [/^(megapixels?|mp)$/,                                    "size",     "", " MP"],
];

const fmtNumber   = v => String(+v.toFixed(2));
const fmtStrength = v => { const s = fmtNumber(v); return s.includes(".") ? s : `${s}.0`; };
const loraName    = v => String(v).split("/").pop().replace(/\.safetensors$/, "");

// [{ cat, text }] for one run. Key categories always; the "other" ones are
// filtered to the differing ones later. Links, seeds, media and prompt text are left out.
function settingChips(prompt) {
    const chips = [];
    const add = (cat, text) => { if (!chips.some(c => c.cat === cat && c.text === text)) chips.push({ cat, text }); };
    for (const node of Object.values(prompt || {})) {
        const inputs  = node?.inputs || {};
        const isLora  = typeof inputs.lora_name === "string";   // LoraLoader / LoraLoaderModelOnly
        const hasSize = typeof inputs.width === "number" && typeof inputs.height === "number";
        if (isLora)  add("lora", `${loraName(inputs.lora_name)} · ${fmtStrength(inputs.strength_model ?? inputs.strength ?? 1)}`);
        if (hasSize) add("size", `${inputs.width}×${inputs.height}`);
        for (const [key, value] of Object.entries(inputs)) {
            if (value && typeof value === "object" && !Array.isArray(value)) {
                // rgthree Power Lora Loader slot — only active ones
                if (value.on && "lora" in value) add("lora", `${loraName(value.lora)} · ${fmtStrength(value.strength)}`);
                continue;
            }
            if (Array.isArray(value) || /seed/i.test(key) || mediaRef(value) || isPrompt(value) || isJson(value)) continue;
            if ((isLora && /^(lora_name|strength)/.test(key)) || (hasSize && /^(width|height)$/.test(key))) continue;
            // Primitive nodes carry their meaning in the title: "Float (duration, seconds)" -> "duration"
            const name  = key === "value" ? (node._meta?.title || node.class_type).replace(/^\w+\s*\(([^,)]*).*\)$/, "$1") : key;
            const shown = typeof value === "number" ? fmtNumber(value) : typeof value === "boolean" ? (value ? "on" : "off") : String(value);
            const rule  = SETTINGS.find(([re]) => re.test(name.toLowerCase()));
            if (!rule) {
                add("other", `${name.charAt(0).toUpperCase()}${name.slice(1).replace(/_/g, " ")} ${shown}`);
                continue;
            }
            const [, cat, label, unit = "", accept] = rule;
            if (accept && !accept(value)) continue;
            // "9:16 (Portrait Widescreen)" -> "9:16"
            const v = cat === "size" && typeof value === "string" ? (value.match(/\d+(?:\.\d+)?:\d+(?:\.\d+)?/)?.[0] ?? value) : shown;
            add(cat, `${label ? label + " " : ""}${v}${unit}`);
        }
    }
    return chips;
}

// Long text inputs (prompts), labelled with their node title
function promptTexts(prompt) {
    return Object.entries(prompt || {}).flatMap(([nodeId, node]) =>
        Object.entries(node?.inputs || {}).filter(([, v]) => isPrompt(v) && !mediaRef(v))
            .map(([key, text]) => ({ key: `${nodeId}.${key}`, label: node._meta?.title || node.class_type, text })));
}

function commonPrefixLength(strings) {
    if (strings.length === 0) return 0;
    let n = 0;
    while (n < strings[0].length && strings.every(s => s[n] === strings[0][n])) n++;
    return n;
}

const wordStart = (s, n) => n === 0 ? 0 : Math.max(s.lastIndexOf(" ", n), s.lastIndexOf("\n", n)) + 1;

// prompt_id -> { chips, thumbs, texts }, compared within each workflow group:
// chip.diff / !thumb.shared mark what tells a run apart from its siblings,
// text.divergeAt is where its prompt starts to differ from theirs (0 = no difference).
function groupInfo(items) {
    const groups = new Map();
    for (const item of items) {
        const key = groupKey(item) ?? item[1];   // unnamed API prompts stay on their own
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    const info = new Map();
    for (const group of groups.values()) {
        const multi  = group.length > 1;
        const thumbs = group.map(item => extractThumbnails(item[2]));
        const chips  = group.map(item => settingChips(item[2]));
        const texts  = group.map(item => promptTexts(item[2]));
        group.forEach((item, i) => info.set(item[1], {
            thumbs: thumbs[i].map(t => ({ ...t, shared: multi && thumbs.every(ts => ts.some(o => o.url === t.url)) }))
                .sort((a, b) => a.shared - b.shared),
            chips: chips[i].map(c => ({ ...c, diff: multi && !chips.every(cs => cs.some(o => o.cat === c.cat && o.text === c.text)) }))
                .filter(c => c.cat !== "other" || c.diff)
                .sort((a, b) => CATEGORY_ORDER.indexOf(a.cat) - CATEGORY_ORDER.indexOf(b.cat)),
            texts: texts[i].map(t => {
                const variants = texts.map(ts => ts.find(o => o.key === t.key)?.text ?? "");
                return { ...t, divergeAt: new Set(variants).size > 1 ? wordStart(t.text, commonPrefixLength(variants)) : 0 };
            }),
        }));
    }
    return info;
}

function nameHtml(name) {
    return name ? `<span title="${esc(name)}" style="color:#ddd;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(name)}</span>` : "";
}

function chipHtml(c, maxWidth = 150, fontSize = 10) {
    const color = CATEGORIES[c.cat].color;
    const look  = c.diff
        ? `background:${color}33;color:${color};border:1px solid ${color}99;`
        : `background:${color}14;color:${color}b3;border:1px solid transparent;`;
    return `<span title="${esc(c.text)}" style="${look}border-radius:3px;padding:0 5px;font-size:${fontSize}px;line-height:${fontSize + 5}px;white-space:nowrap;max-width:${maxWidth}px;overflow:hidden;text-overflow:ellipsis;">${esc(c.text)}</span>`;
}

function chipsRowHtml(chips) {
    if (!chips?.length) return "";
    const shown = chips.slice(0, MAX_CHIPS);
    return `<div style="width:100%;display:flex;flex-wrap:wrap;gap:3px;margin-top:5px;">${shown.map(c => chipHtml(c)).join("")}${chips.length > shown.length ? chipHtml({ cat: "other", text: `+${chips.length - shown.length}` }) : ""}</div>`;
}

// ---------------------------------------------------------------------------
// Finished runs (History tab) — status, timing and outputs read from a ComfyUI
// history entry, the row built from them, and the body to queue a run again.
// A run is { id, item, outputs, status, pinned }; item has the queue-item shape.
// ---------------------------------------------------------------------------
const OUTPUT_BORDER = "#7b5cfa";
const PINNED_COLOR  = "#f5c518";
const STATUS_MARKS  = {
    success:     { mark: "✓", color: "#6f6", label: "Finished" },
    error:       { mark: "✕", color: "#f66", label: "Failed" },
    interrupted: { mark: "⏹", color: "#999", label: "Interrupted" },
};

// ComfyUI reports an interrupt as status_str "error" with an execution_interrupted message
function runResult(status) {
    const messages = status?.messages || [];
    const find     = type => messages.find(([t]) => t === type)?.[1];
    const end      = find("execution_success") || find("execution_error") || find("execution_interrupted");
    const error    = find("execution_error");
    return {
        state:      !status ? null : status.status_str === "success" ? "success" : find("execution_interrupted") ? "interrupted" : "error",
        startedAt:  find("execution_start")?.timestamp ?? null,
        finishedAt: end?.timestamp ?? null,
        error:      error ? { node: error.node_type, message: error.exception_message } : null,
    };
}

function fmtDuration(ms) {
    const s   = Math.round(ms / 1000);
    const pad = n => String(n).padStart(2, "0");
    if (s < 60)   return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
    return `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`;
}

// Mark, label and "14:32 · 3m 12s" of a finished run
function finishedInfo(run) {
    const result = runResult(run.status);
    const look   = STATUS_MARKS[result.state] || { mark: "", color: "#888", label: "Finished" };
    const { startedAt, finishedAt } = result;
    const text   = [finishedAt && fmtTime(finishedAt), startedAt && finishedAt && fmtDuration(finishedAt - startedAt)]
        .filter(Boolean).join(" · ");
    return { ...result, ...look, text };
}

// Every output file of a run (any output list of {filename, subfolder, type}); saved
// outputs before temp previews such as image-compare halves
function outputMedia(outputs) {
    const seen = new Set();
    return Object.values(outputs || {}).flatMap(node => Object.values(node || {}))
        .filter(Array.isArray).flat()
        .filter(f => typeof f?.filename === "string" && MEDIA_RE.test(f.filename))
        .map(f => ({ ...f, type: f.type || "output" }))
        .sort((a, b) => (a.type !== "output") - (b.type !== "output"))
        .map(f => ({ url: viewUrl(f.filename, f.type, f.subfolder || ""), label: f.filename, video: VIDEO_RE.test(f.filename) }))
        .filter(m => !seen.has(m.url) && seen.add(m.url));
}

// A finished run queued again as a new run: same graph and seed. The server picks the
// prompt_id, the queue time is stamped fresh and the live preview goes to clientId.
function requeueBody(item, clientId) {
    const { client_id, create_time, qm_retry_of, ...extra } = structuredClone(item[3] || {});
    const workflow = runWorkflow(item);
    if (workflow) extra.extra_pnginfo.workflow = { ...workflow, extra: { ...workflow.extra, qm_queued_at: Date.now() } };
    return { prompt: item[2], extra_data: extra, client_id: clientId, partial_execution_targets: item[4] };
}

// Variations: a run queued again with every seed re-rolled. A seed is any integer input named
// like one, except 0 (nodes with per-clip seed slots often leave unused ones at 0); a decimal
// like variation_seed_strength is never a seed.
const isSeed = (input, value) => /seed/i.test(input) && Number.isInteger(value) && value !== 0;

// A prompt's unique seeds, the values a variation re-rolls
const seedValues = prompt => [...new Set(Object.values(prompt || {}).flatMap(n => Object.entries(n?.inputs || {}))
    .filter(([k, v]) => isSeed(k, v)).map(([, v]) => v))];

// A seed in [1, 2^31 - 1], other than old. Narrower than ComfyUI's own "randomize" range because
// several nodes (SeedVR2, Comfy API nodes, some TTS / utility packs) cap their seed input at a
// 32-bit int and reject anything wider.
function newSeed(old, random) {
    let seed = old;
    while (seed === old) seed = 1 + Math.floor(random() * (2 ** 31 - 1));
    return seed;
}

// The GUI nodes an API node id passes through (nodes = workflowNodes(workflow)): "459:451" is
// root node 459, a subgraph instance whose type is the subgraph's id, then node 451 inside
// that subgraph; "a:b:c" nests deeper. [] when the workflow has no such path (a script's run,
// legacy group nodes).
function guiPath(nodes, nodeId) {
    const path = [];
    let graph  = "root";
    for (const id of nodeId.split(":")) {
        const node = nodes.get(`${graph}:${id}`);
        if (!node) return [];
        path.push(node);
        graph = node.type;
    }
    return path;
}

// A GUI node keeps its widget values twice: widgets_values (an array or, on VHS nodes, an object)
// and, since ComfyUI 0.49, widgets_values_named { name: value }, which is the one ComfyUI loads.
// widgetNameAt: the name of widgets_values[index], undefined when the two can't be lined up.
function widgetNameAt(node, index) {
    if (!Array.isArray(node.widgets_values)) return index;
    const names = Object.keys(node.widgets_values_named || {});
    return names.length === node.widgets_values.length ? names[index] : undefined;
}

function setWidgetValue(node, index, value) {
    const named = node.widgets_values_named;
    const old   = node.widgets_values[index];
    node.widgets_values[index] = structuredClone(value);
    if (!named) return;
    const name = widgetNameAt(node, index) ?? Object.keys(named).find(n => same(named[n], old));
    if (name in named) named[name] = structuredClone(value);
}

// A copy of the run's workflow, null without one. Runs edited or re-rolled by older versions of
// this panel have the new value only in widgets_values: the run's own inputs tell which copy is right.
function runWorkflow(item) {
    const workflow = structuredClone(item[3]?.extra_pnginfo?.workflow ?? null);
    const nodes    = workflowNodes(workflow);
    for (const [nodeId, { inputs } = {}] of Object.entries(item[2] || {})) {
        const node  = guiPath(nodes, nodeId).at(-1);
        const named = node?.widgets_values_named;
        if (!named || !node.widgets_values) continue;
        for (const [input, value] of Object.entries(inputs || {})) {
            if (!(input in named) || isLink(value) || same(named[input], value)) continue;
            const index = Object.keys(node.widgets_values).find(i => same(node.widgets_values[i], value)
                && [input, undefined].includes(widgetNameAt(node, i)));
            if (index !== undefined) named[input] = structuredClone(value);
        }
    }
    return workflow;
}

// Swaps the node's first widget value strictly equal to old. Only the first: a small seed can equal
// a later widget of the same node (KSampler [seed, control, steps, cfg, …] with seed 1 and cfg 1).
// Returns true if swapped.
function swapWidgetValue(node, old, seed) {
    const values = node.widgets_values;
    if (!values || typeof values !== "object") return false;
    const key = Object.keys(values).find(k => values[k] === old);
    if (key === undefined) return false;
    setWidgetValue(node, key, seed);
    return true;
}

// Copies of a run's graph and workflow with every seed re-rolled: one new value per distinct
// old value, so seeds that matched still match; linked seeds ([id, slot]) change at their
// source. Each seed stops at the first GUI node that holds it (instance if promoted, inner node
// if not). changed = re-rolled inputs; workflow is null for a run without one.
function rerollSeeds(item, random = Math.random) {
    const prompt   = structuredClone(item[2] || {});
    const workflow = runWorkflow(item);
    const nodes    = workflowNodes(workflow);
    const fresh    = new Map();   // old seed -> { seed, done: GUI nodes that already took it }
    let changed    = 0;
    for (const [nodeId, node] of Object.entries(prompt)) {
        for (const [input, old] of Object.entries(node?.inputs || {})) {
            if (!isSeed(input, old)) continue;
            if (!fresh.has(old)) fresh.set(old, { seed: newSeed(old, random), done: new Set() });
            const { seed, done } = fresh.get(old);
            node.inputs[input] = seed;
            changed++;
            for (const guiNode of guiPath(nodes, nodeId)) {
                if (done.has(guiNode)) break;
                if (swapWidgetValue(guiNode, old, seed)) {
                    done.add(guiNode);
                    break;
                }
            }
        }
    }
    return { prompt, workflow, changed };
}

// requeueBody of the run with its seeds re-rolled
function variationBody(item, clientId, random = Math.random) {
    const { prompt, workflow } = rerollSeeds(item, random);
    const extra = workflow ? { ...item[3], extra_pnginfo: { ...item[3].extra_pnginfo, workflow } } : item[3];
    return requeueBody([item[0], item[1], prompt, extra, item[4]], clientId);
}

const MAX_VARIATIONS = 20;
let variationCount   = 4;   // N of the detail cards' ×N buttons: the last one entered

// N from the ×N number field: rounded into 1–MAX_VARIATIONS, previous for an empty field
function variationCountFrom(value, previous) {
    const n = Math.round(Number(value));
    return value === "" || !Number.isFinite(n) ? previous : Math.min(MAX_VARIATIONS, Math.max(1, n));
}

// New runs (newest first) go on top; a prompt_id that finished again keeps only its newest run.
// Like the backend's trim, the newest `cap` unpinned runs stay, and every pinned one.
function mergeNewRuns(runs, incoming, cap = HISTORY_CLIENT_CAP) {
    const ids = new Set(incoming.map(r => r.item[1]));
    let unpinned = 0;
    return [...incoming, ...runs.filter(r => !ids.has(r.item[1]))].filter(r => r.pinned || ++unpinned <= cap);
}

// The History list's query string: the page or poll part, then the filters that are set
function historyQuery(filter, extra) {
    const params = new URLSearchParams(extra);
    if (filter.status) params.set("status", filter.status);
    if (filter.workflow !== null) params.set("workflow", filter.workflow);
    if (filter.pinned) params.set("pinned", "1");
    if (filter.q.trim()) params.set("q", filter.q.trim());
    return params.toString();
}

// The workflow filter's options. Values: "" = all, "=" + name ("=" alone = the unnamed runs). The
// chosen workflow stays listed after its runs are gone, so the select never shows "All" wrongly.
function workflowOptionsHtml(workflows, selected) {
    const list   = selected === null || workflows.some(w => (w.name ?? "") === selected)
        ? workflows : [...workflows, { name: selected || null, count: 0 }];
    const chosen = selected === null ? "" : "=" + selected;
    const option = (value, label) => `<option value="${esc(value)}"${value === chosen ? " selected" : ""}>${esc(label)}</option>`;
    return option("", "All workflows") + list.map(w => option("=" + (w.name ?? ""), `${w.name ?? "Unnamed"} (${w.count})`)).join("");
}

function historyRowHtml(run, info) {
    const f   = finishedInfo(run);
    const out = outputMedia(run.outputs)[0];
    return `
        <span style="display:flex;align-items:center;gap:6px;overflow:hidden;flex:1;min-width:0;">
            <span style="display:flex;gap:3px;flex-shrink:0;">${out ? thumbHtml(out, 44, OUTPUT_BORDER) : ""}${out && !info.thumbs.length ? "" : thumbsHtml(info.thumbs, 44, "#444", "#333")}</span>
            <span style="display:flex;flex-direction:column;gap:2px;overflow:hidden;min-width:0;">
                <span style="color:#aaa;font-size:12px;white-space:nowrap;">${run.item[3]?.qm_retry_of ? `<span title="Queued again after running out of memory" style="color:#e3ad54;">↻</span> ` : ""}<span style="color:${f.color};">${f.mark}</span> ${esc(f.text)} <span style="color:#666;font-size:11px;">· <span class="qm-load-workflow" style="color:#7b9cfa;cursor:pointer;text-decoration:underline;text-decoration-style:dotted;" title="Load this workflow onto canvas">${shortId(run.item[1])}</span></span></span>
                ${nameHtml(workflowName(run.item))}
            </span>
        </span>
        <span style="display:flex;gap:4px;flex-shrink:0;">
            <button class="qm-pin-btn" title="${run.pinned ? "Unpin" : "Pin: never trimmed from the history"}" style="background:#333;border:none;color:${run.pinned ? PINNED_COLOR : "#aaa"};border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">${run.pinned ? "★" : "☆"}</button>
            <button class="qm-requeue-btn" title="Queue this run again (same seed)" style="background:#2a7a2a;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">⤴</button>
            <button class="qm-history-delete" title="Remove from history" style="background:#5a1a1a;border:none;color:#f88;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">✕</button>
        </span>
        ${chipsRowHtml(info.chips)}`;
}

// A gallery tile, inside the square cell renderHistory makes: the run's first output (or "No
// output"), the status mark, ★ when pinned, +N for its other outputs, a faint red border if it failed
function galleryTileHtml(run) {
    const f      = finishedInfo(run);
    const media  = outputMedia(run.outputs);
    const failed = f.state === "error";
    const badge  = (place, color, text) => `<span style="position:absolute;${place};background:#000b;color:${color};border-radius:3px;padding:0 4px;font-size:11px;line-height:16px;pointer-events:none;">${text}</span>`;
    return `
        <div title="${esc([workflowName(run.item) || "Unnamed workflow", f.label, f.text].filter(Boolean).join(" · "))}" style="position:absolute;inset:0;overflow:hidden;border-radius:5px;background:${failed ? "#2a1f1f" : "#242424"};border:1px solid ${failed ? "#6a2c2c" : "#3a3a3a"};">
            ${media.length ? mediaHtml(media[0], "display:block;width:100%;height:100%;object-fit:cover;")
                : `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#555;font-size:11px;">No output</div>`}
        </div>
        ${f.mark ? badge("top:4px;left:4px", f.color, f.mark) : ""}
        ${run.pinned ? badge("top:4px;right:4px", PINNED_COLOR, "★") : ""}
        ${media.length > 1 ? badge("bottom:4px;right:4px", "#ddd", `+${media.length - 1}`) : ""}`;
}

// where: "#3 of 22" / "Running" / "Saved" / "✓ Finished 14:32 · 3m 12s"; run (History tab)
// adds the run's outputs and error
function detailHtml(item, info, where, run = null) {
    const prompt  = item[2] || {};
    const outputs = run ? outputMedia(run.outputs) : [];
    const error   = run ? runResult(run.status).error : null;
    const queued  = !run && (where === "Running" || where.startsWith("#"));   // a pending or the running run
    const gallery = (label, thumbs, border) => thumbs.length ? `
        ${label ? `<div style="margin-top:12px;font-size:11px;color:#8a8a8a;">${label}</div>` : ""}
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:${label ? 4 : 12}px;">${thumbs.map(t => thumbHtml(t, 112, border)).join("")}</div>` : "";
    const seeds  = seedValues(prompt);
    const row = (label, color, body) => `
        <div style="display:grid;grid-template-columns:64px 1fr;gap:8px;align-items:baseline;margin-top:6px;">
            <span style="color:${color};font-size:11px;">${label}</span>
            <div style="display:flex;flex-wrap:wrap;gap:4px;min-width:0;">${body}</div>
        </div>`;
    const settings = CATEGORY_ORDER
        .map(cat => [cat, info.chips.filter(c => c.cat === cat)])
        .filter(([, cs]) => cs.length)
        .map(([cat, cs]) => row(CATEGORIES[cat].label, CATEGORIES[cat].color, cs.map(c => chipHtml(c, 420, 11)).join("")));
    if (seeds.length) {
        settings.push(row("Seeds", "#8a8a8a", seeds.map(s => `<span style="font-family:monospace;font-size:11px;color:#cfcfcf;">${s}</span>`).join("")));
    }
    // Prompt boxes: the part shared with the sibling runs is greyed, the differing rest stays bright
    const texts = info.texts.map(t => `
        <div title="${esc(t.label)}" style="margin-top:12px;font-size:11px;color:#8a8a8a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(t.label)}</div>
        <div class="qm-prompt" style="position:relative;margin-top:4px;max-height:220px;overflow-y:auto;background:#141414;border:1px solid #333;border-radius:4px;padding:8px 10px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;user-select:text;cursor:text;color:${t.divergeAt ? "#777" : "#cfcfcf"};">${t.divergeAt
            ? `${esc(t.text.slice(0, t.divergeAt))}<span class="qm-div" style="color:#ececec;">${esc(t.text.slice(t.divergeAt))}</span>`
            : esc(t.text)}</div>`);
    return `
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;">
            <span style="font-size:14px;font-weight:600;color:#e6e6e6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(workflowName(item) || "Unnamed workflow")}</span>
            <span style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                <span style="font-size:12px;color:#9a9a9a;">${esc(where)}</span>
                ${run?.pinned ? `<span style="font-size:12px;color:${PINNED_COLOR};">★ Pinned</span>` : ""}
                ${where.startsWith("#") && !where.startsWith("#1 ") ? `<button class="qm-detail-top" style="${BTN}padding:2px 10px;">⤒ Move to top</button>` : ""}
                ${canEdit && where.startsWith("#") ? `<button class="qm-detail-edit" style="${BTN}padding:2px 10px;">✎ Edit</button>` : ""}
            </span>
        </div>
        <div style="margin-top:2px;font-size:11px;color:#777;">Queued ${esc(queuedAt(item))}<span style="margin-left:10px;font-family:monospace;">${esc(item[1])}</span>${item[3]?.qm_retry_of ? `<span style="margin-left:10px;color:#e3ad54;">↻ Retry of ${esc(shortId(item[3].qm_retry_of))}</span>` : ""}</div>
        ${queued ? `<div class="qm-est-line" data-est-id="${esc(item[1])}" style="display:none;margin-top:2px;font-size:11px;color:#e3ad54;"></div>` : ""}
        ${run || queued ? `<div style="display:flex;align-items:center;gap:6px;margin-top:8px;">
            ${run ? `<button class="qm-vary-one" title="Queue this run again with new seeds, at the end of the queue" style="${BTN}padding:2px 10px;">🎲 New seed</button>` : ""}
            <button class="qm-vary-many" title="Queue this many copies with new seeds, at the end of the queue" style="${BTN}padding:2px 10px;">${run ? "🎲" : "⧉"} ×</button>
            <input class="qm-vary-count" type="number" min="1" max="${MAX_VARIATIONS}" step="1" value="${variationCount}" aria-label="Number of variations" style="width:48px;box-sizing:border-box;background:#141414;border:1px solid #444;color:#ddd;border-radius:5px;padding:2px 4px;font-size:12px;">
        </div>` : ""}
        ${run ? `<div style="display:flex;align-items:center;gap:6px;margin-top:6px;">
            <button class="qm-compare" title="Then tap the run to compare this one with" style="${BTN}padding:2px 10px;">⇄ Compare…</button>
            ${previousRun(run, historyRuns) ? `<button class="qm-compare-prev" title="Compare with the run of this workflow before it" style="${BTN}padding:2px 10px;">⇄ vs previous</button>` : ""}
        </div>` : ""}
        ${error ? `<div style="margin-top:8px;max-height:120px;overflow-y:auto;color:#f88;font-size:12px;white-space:pre-wrap;word-break:break-word;user-select:text;">${esc([error.node, error.message].filter(Boolean).join(": "))}</div>` : ""}
        ${gallery("Outputs", outputs, OUTPUT_BORDER)}
        ${gallery(outputs.length ? "Inputs" : "", info.thumbs, "#3a3a3a")}
        ${settings.length ? `<div style="margin-top:8px;">${settings.join("")}</div>` : ""}
        ${texts.join("")}`;
}

// Scroll each prompt box so the start of the differing part is in view
function revealDivergence(container) {
    for (const span of container.querySelectorAll(".qm-div")) {
        span.parentElement.scrollTop = Math.max(0, span.offsetTop - 40);
    }
}

// On touch screens a prompt box that scrolls by itself catches the finger (one long prompt took ~70
// swipes to get past). There it only clips, with a button that shows the whole text in place.
function unnestPrompts(detail) {
    for (const box of detail.querySelectorAll(".qm-prompt")) {
        box.style.overflowY = "hidden";
        if (box.scrollHeight <= box.clientHeight) continue;
        const clipped = box.style.maxHeight;
        const more = document.createElement("button");
        more.className = "qm-prompt-more";
        more.style.cssText = `${BTN}width:100%;margin-top:4px;`;
        more.textContent = "Show all";
        more.addEventListener("click", () => {
            const open = box.style.maxHeight === clipped;
            box.style.maxHeight = open ? "none" : clipped;
            more.textContent    = open ? "Show less" : "Show all";
            if (!open) box.scrollIntoView({ block: "nearest" });   // the list was far down the long text
        });
        box.after(more);
    }
}

let cardHideTimer = null;
let cardItemId    = null; // prompt_id shown in the hover card

function detailCard() {
    let card = document.getElementById("qm-detail");
    if (!card) {
        card = document.createElement("div");
        card.id = "qm-detail";
        card.style.cssText = `display:none;position:fixed;box-sizing:border-box;overflow-y:auto;background:#1e1e1e;border:1px solid #444;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.65);z-index:10000;padding:14px;font:12px sans-serif;color:#bbb;`;
        // Moving from the row into the card keeps it open, so the prompt can be scrolled / selected
        card.addEventListener("mouseenter", () => clearTimeout(cardHideTimer));
        card.addEventListener("mouseleave", scheduleHideCard);
        document.body.appendChild(flashTaps(card));
    }
    return card;
}

// Buttons inside a detail card (hover card or inline on touch); run = the History run shown
function wireDetailButtons(container, item, run = null) {
    container.querySelector(".qm-detail-edit")?.addEventListener("click", e => { e.stopPropagation(); editQueuedRun(item).catch(console.error); });
    container.querySelector(".qm-compare")?.addEventListener("click", e => { e.stopPropagation(); startComparePick(run); });
    container.querySelector(".qm-compare-prev")?.addEventListener("click", e => {
        e.stopPropagation();
        const previous = previousRun(run, historyRuns);   // looked up again: it may have left the list since the card opened
        if (previous) openCompare(previous, run);
    });
    container.querySelector(".qm-detail-top")?.addEventListener("click", e => {
        e.stopPropagation();
        hideDetailCard();
        expandedId = null;
        moveRun(item[1], "top").catch(console.error);
    });
    const count = container.querySelector(".qm-vary-count");
    const vary  = n => queueVariations(item, run, n).catch(err => toast("error", "Couldn't queue variations", err.message));
    // Like the buttons, the number field keeps its taps: a tap on a row toggles its detail
    count?.addEventListener("click", e => e.stopPropagation());
    count?.addEventListener("input", () => { variationCount = variationCountFrom(count.value, variationCount); });
    container.querySelector(".qm-vary-one")?.addEventListener("click", e => { e.stopPropagation(); vary(1); });
    container.querySelector(".qm-vary-many")?.addEventListener("click", e => {
        e.stopPropagation();
        count.value = variationCount;
        vary(variationCount);
    });
}

function showDetailCard(row, item, info, where, run = null) {
    clearTimeout(cardHideTimer);
    const card      = detailCard();
    const wasHidden = card.style.display === "none";
    card.innerHTML  = detailHtml(item, info, where, run);
    wireDetailButtons(card, item, run);
    applyEstimates();
    cardItemId      = item[1];
    // Left of the panel; rows in the lower half anchor the card's bottom so it grows upward
    const panelRect = document.getElementById("qm-panel").getBoundingClientRect();
    const rowRect   = row.getBoundingClientRect();
    const lower     = rowRect.top > window.innerHeight / 2;
    card.style.width     = Math.min(500, panelRect.left - 16) + "px";
    card.style.right     = (window.innerWidth - panelRect.left + 8) + "px";
    card.style.top       = lower ? "auto" : rowRect.top + "px";
    card.style.bottom    = lower ? (window.innerHeight - rowRect.bottom) + "px" : "auto";
    card.style.maxHeight = (lower ? rowRect.bottom : window.innerHeight - rowRect.top) - 8 + "px";
    card.style.display   = "block";
    revealDivergence(card);
    if (wasHidden && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100 });
    }
}

function scheduleHideCard() {
    clearTimeout(cardHideTimer);
    cardHideTimer = setTimeout(hideDetailCard, 250);
}

function hideDetailCard() {
    clearTimeout(cardHideTimer);
    cardItemId = null;
    const card = document.getElementById("qm-detail");
    if (card) card.style.display = "none";
}

function attachDetail(el, item, info, rerender, where, run = null) {
    if (HOVER) {
        el.addEventListener("mouseenter", () => showDetailCard(el, item, info, where, run));
        el.addEventListener("mouseleave", scheduleHideCard);
        return;
    }
    el.addEventListener("click", () => {
        expandedId = expandedId === item[1] ? null : item[1];
        rerender();
        renderLiveStage();   // open details get more room
    });
    if (expandedId === item[1]) {
        const detail = document.createElement("div");
        detail.className = "qm-row-detail";
        detail.style.cssText = "width:100%;margin-top:8px;padding-top:10px;border-top:1px solid #3a3a3a;font-size:12px;color:#bbb;cursor:auto;user-select:text;";
        detail.innerHTML = detailHtml(item, info, where, run);
        wireDetailButtons(detail, item, run);
        // Scrolling / selecting the prompt shouldn't collapse the row
        detail.addEventListener("click", e => e.stopPropagation());
        el.appendChild(detail);
        requestAnimationFrame(() => { unnestPrompts(detail); revealDivergence(detail); });
    }
}

// ---------------------------------------------------------------------------
// Edit queued runs in place — change detection. An edit is compared with the
// run it came from; its value changes can then be copied into sibling runs
// that still hold the old values.
// ---------------------------------------------------------------------------
const same   = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isLink = v => Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && Number.isInteger(v[1]);

// API-prompt value changes: { changes: [{ nodeId, input, old, new }], structural }.
// structural = nodes, class types or links differ (such edits aren't copied to other runs).
function diffPrompts(before, after) {
    const changes  = [];
    let structural = !same(Object.keys(before).sort(), Object.keys(after).sort());
    for (const [nodeId, node] of Object.entries(after)) {
        const prev = before[nodeId];
        if (!prev || prev.class_type !== node.class_type) { structural = true; continue; }
        const inputs = new Set([...Object.keys(prev.inputs || {}), ...Object.keys(node.inputs || {})]);
        for (const input of inputs) {
            const a = prev.inputs?.[input], b = node.inputs?.[input];
            if (same(a, b)) continue;
            if (a === undefined || b === undefined || isLink(a) || isLink(b)) { structural = true; continue; }
            changes.push({ nodeId, input, old: a, new: b });
        }
    }
    return { changes, structural };
}

// GUI nodes by "<graph>:<id>" — the root graph and every subgraph definition
function workflowNodes(workflow) {
    const nodes = new Map();
    for (const n of workflow?.nodes || []) nodes.set(`root:${n.id}`, n);
    for (const sg of workflow?.definitions?.subgraphs || []) {
        for (const n of sg.nodes || []) nodes.set(`${sg.id}:${n.id}`, n);
    }
    return nodes;
}

// widgets_values changes (array index or object key): [{ key, index, old, new }]
function diffWidgets(before, after) {
    const prev    = workflowNodes(before);
    const changes = [];
    for (const [key, node] of workflowNodes(after)) {
        const old = prev.get(key)?.widgets_values, now = node.widgets_values;
        if (!old || !now || typeof old !== "object" || Array.isArray(old) !== Array.isArray(now)) continue;
        for (const [index, value] of Object.entries(now)) {
            if (index in old && !same(old[index], value)) changes.push({ key, index, old: old[index], new: value });
        }
    }
    return changes;
}

// Copy each change into a sibling run where it still has the old value
// (force: apply regardless — used for the edited run itself).
// Returns { prompt, workflow, applied } or null when nothing applies.
function patchRun(item, changes, widgetChanges, force = false) {
    const prompt   = structuredClone(item[2] || {});
    const workflow = runWorkflow(item) ?? {};
    const applied  = changes.filter(c => {
        const inputs = prompt[c.nodeId]?.inputs;
        if (!inputs || !(c.input in inputs) || !(force || same(inputs[c.input], c.old))) return false;
        inputs[c.input] = structuredClone(c.new);
        return true;
    });
    if (applied.length === 0) return null;
    const nodes = workflowNodes(workflow);
    for (const c of widgetChanges) {
        const node   = nodes.get(c.key);
        const values = node?.widgets_values;
        if (values && c.index in values && (force || same(values[c.index], c.old))) setWidgetValue(node, c.index, c.new);
    }
    return { prompt, workflow, applied };
}

// What the edited run itself is replaced with. Value-only edits land on its queued graph, so
// everything the user didn't touch stays exactly as queued; structural edits, or changes the
// queued graph has no place for, need the editor's full graph.
function editedRunPayload(item, output, workflow, changes, widgetChanges, structural) {
    const patched = structural ? null : patchRun(item, changes, widgetChanges, true);
    return patched && patched.applied.length === changes.length ? patched : { prompt: output, workflow };
}


// Carrying an edit back into the workflow the run was queued from. The run's stamped tab name
// and its workflow id must both match, so a Save As copy (same id) or a workflow renamed since
// is never taken for it. Edit tabs never match: their names start with ✎.
const changeId = c => `${c.key}|${c.index}`;

// { tab } for an open tab, { path } ("workflows/…") for a saved file, null without a single match
function sourceWorkflow(item, openTabs, workflowNames) {
    const name = workflowName(item);
    const id   = item[3]?.extra_pnginfo?.workflow?.id;
    if (!name || !id) return null;
    const tabs = openTabs.filter(t => t.filename === name && t.activeState?.id === id);
    if (tabs.length) return tabs.length === 1 ? { tab: tabs[0] } : null;
    const files = (workflowNames[id] || []).filter(f => f.split("/").pop().replace(/\.json$/, "") === name);
    return files.length === 1 ? { path: `workflows/${files[0]}` } : null;
}

// A copy of workflow with the edit's widget changes: applied where it still has the run's old
// value, a conflict where it has another one (applied only when overwrite holds its changeId),
// missing where the node or widget is gone; a value it already has is left out.
function carryBack(workflow, widgetChanges, overwrite = new Set()) {
    const patched = JSON.parse(JSON.stringify(workflow));   // the workflow store hands out reactive proxies
    const nodes   = workflowNodes(patched);
    const applied = [], conflicts = [], missing = [];
    for (const c of widgetChanges) {
        const node   = nodes.get(c.key);
        const values = node?.widgets_values;
        if (!values || typeof values !== "object" || !(c.index in values)) { missing.push(c); continue; }
        const current = values[c.index];
        if (same(current, c.new)) continue;
        const conflict = !same(current, c.old);
        if (conflict) conflicts.push({ change: c, current });
        if (conflict && !overwrite.has(changeId(c))) continue;
        setWidgetValue(node, c.index, c.new);
        applied.push(c);
    }
    return { workflow: patched, applied, conflicts, missing };
}

// A widget change named like the prompt change it came with (same node, same values), else by its node
function widgetChangeName(c, changes, prompt, workflow) {
    const id    = c.key.split(":").pop();
    const match = changes.find(p => (p.nodeId === id || p.nodeId.endsWith(`:${id}`)) && same(p.old, c.old) && same(p.new, c.new));
    if (match) return changeName(match, prompt);
    const node = workflowNodes(workflow).get(c.key);
    return node?.title || node?.type || id;
}

function conflictLabel(name, current, c) {
    if (typeof c.new === "string" && c.new.length > 30) return `${name} (text): the workflow has other text`;
    return `${name}: workflow has ${fmtValue(current)} → set ${fmtValue(c.new)}`;
}

// "Update 3 runs + workflow", "Update run #3"
const updateLabel = (runs, where, carrying) => `Update ${runs > 1 ? `${runs} runs` : `run ${where}`}${carrying ? " + workflow" : ""}`;

// The Update dialog's workflow section. carry = { name, where, result: carryBack(...), names: changeId -> name }
function carryHtml(carry, ticked) {
    const { name, where, result, names } = carry;
    const conflicts = result.conflicts.map(({ change, current }) => `
        <label style="display:flex;align-items:center;gap:8px;padding:3px 0;cursor:pointer;">
            <input type="checkbox" class="qm-carry-overwrite" data-id="${esc(changeId(change))}"${ticked ? "" : " disabled"} style="accent-color:#a78bfa;">
            <span>${esc(conflictLabel(names.get(changeId(change)), current, change))}</span>
        </label>`).join("");
    const missing = [...new Set(result.missing.map(c => names.get(changeId(c))))].join(", ");
    return `
        <label style="display:flex;align-items:center;gap:8px;margin-top:12px;cursor:pointer;">
            <input type="checkbox" class="qm-carry"${ticked ? " checked" : ""} style="accent-color:#a78bfa;">
            <span>Also update workflow <b>${esc(name)}</b> <span style="color:#999;">(${esc(where)})</span></span>
        </label>
        <div style="margin-left:24px;">
            ${conflicts ? `<div style="color:#999;margin-top:4px;">Changed in the workflow since you queued:</div>${conflicts}` : ""}
            ${missing ? `<div style="color:#777;margin-top:4px;">Not in the workflow anymore: ${esc(missing)}</div>` : ""}
        </div>`;
}

// The workflow box remembers the last choice in this browser
function rememberedCarry() {
    try { return localStorage.getItem("qm.carryToWorkflow") === "1"; } catch (e) { return false; }
}
function rememberCarry(on) {
    try { localStorage.setItem("qm.carryToWorkflow", on ? "1" : "0"); } catch (e) { /* not remembered */ }
}

// The dialog's workflow section for an edit, or null when its workflow has nothing to take.
// A saved file is read from disk here only; it is loaded into the store when the update applies.
async function carryPlan(item, widgetChanges, changes, prompt) {
    if (!widgetChanges.length) return null;
    await refreshWorkflowNames();
    const source = sourceWorkflow(item, workflowStore()?.openWorkflows || [], workflowNames);
    if (!source) return null;
    let state = source.tab?.activeState;
    if (source.path) {
        const res = await api.getUserData(source.path);
        if (!res.ok) return null;
        state = await res.json();
    }
    const result = carryBack(state, widgetChanges);
    if (!result.applied.length && !result.conflicts.length) return null;
    const names = new Map(widgetChanges.map(c => [changeId(c), widgetChangeName(c, changes, prompt, item[3].extra_pnginfo.workflow)]));
    return { name: workflowName(item), where: source.tab ? "open tab" : `saved file ${source.path}`, result, names };
}

// The toast's workflow part: what the carry did, or that the workflow kept its values
const carryNote = (name, done) => done ? ` · ${name} updated (${done})` : ` · ${name} not updated`;

// Writes the edit into the run's workflow, checked again against what it holds now: an open tab
// gets the new graph and is marked modified (saving stays the user's call); a saved file is
// loaded fresh, patched and saved, unless a leftover draft holds unsaved changes.
async function carryToWorkflow(item, widgetChanges, overwrite) {
    const store  = workflowStore();
    const name   = workflowName(item);
    const source = sourceWorkflow(item, store.openWorkflows || [], workflowNames);
    if (source?.tab) {
        const { workflow, applied } = carryBack(source.tab.activeState, widgetChanges, overwrite);
        if (!applied.length) return null;
        source.tab.changeTracker.activeState = workflow;
        source.tab.isModified = true;
        return "unsaved tab";
    }
    const wf = source && store.getWorkflowByPath(source.path);
    if (!wf) return null;
    const wasLoaded = wf.isLoaded;
    // ComfyUI never clears the modified flag a draft once set on a closed workflow, so only this
    // load may decide (it sets the flag again when it applies a leftover draft)
    if (!wasLoaded) wf.isModified = false;
    try {
        await wf.load();
        if (wf.isModified) {
            toast("warn", `${name} has unsaved changes`, "Open it and update it there.");
            return null;
        }
        await wf.load({ force: true });
        const { workflow, applied } = carryBack(wf.activeState, widgetChanges, overwrite);
        if (!applied.length) return null;
        wf.changeTracker.activeState = workflow;
        await wf.save();
        return "saved";
    } finally {
        if (!wasLoaded) {
            wf.unload();
            wf.isModified = false;
        }
    }
}

// "Steps", "PROMPTS", "KSampler › cfg" or a LoRA name
function changeName(c, prompt) {
    if (c.new && typeof c.new === "object" && "lora" in c.new) return loraName(c.new.lora);
    const node  = prompt[c.nodeId] || {};
    const title = node._meta?.title || node.class_type || c.nodeId;
    // Primitives and prompt text are named by their node title alone
    return c.input === "value" || (typeof c.new === "string" && c.new.length > 30) ? title : `${title} › ${c.input}`;
}

// A value as the change list shows it: LoRAs as their strength or "off"
const fmtValue = v => v && typeof v === "object" && "lora" in v ? (v.on ? fmtStrength(v.strength) : "off")
    : typeof v === "number" ? fmtNumber(v) : typeof v === "string" ? v : JSON.stringify(v);

function changeLabel(c, prompt) {
    const name = changeName(c, prompt);
    if (typeof c.new === "string" && c.new.length > 30) return `${name} (text)`;
    return `${name}: ${fmtValue(c.old)} → ${fmtValue(c.new)}`;
}

// ---------------------------------------------------------------------------
// Edit queued runs in place — a run opens in its own tab; "Update queued run"
// writes the edited graph back into the same queue entry via the backend.
// ---------------------------------------------------------------------------
let canEdit        = false;       // backend has /queue_workbench/replace (needs a ComfyUI restart after install)
const editSessions = new Map();   // prompt_id -> { promptId, item, path, name, baseline, token }
let editBusy       = false;
const openingEdits = new Set();   // prompt_ids between ✎'s freeze and its session (a double click opens one tab)
let lastBarRefresh = 0;

const BTN         = "background:#333;border:1px solid #444;color:#ddd;border-radius:5px;padding:5px 12px;cursor:pointer;font-size:12px;";
const BTN_PRIMARY = "background:#7b5cfa;border:1px solid #7b5cfa;color:#fff;border-radius:5px;padding:5px 12px;cursor:pointer;font-size:12px;font-weight:600;";

const workflowStore  = () => app.extensionManager?.workflow;
const editSessionFor = wf => wf ? [...editSessions.values()].find(s => s.path === wf.path) : undefined;

function toast(severity, summary, detail) {
    app.extensionManager?.toast?.add({ severity, summary, detail, life: severity === "error" ? 8000 : 4000 });
}

async function probeEditSupport() {
    try {
        const res = await api.fetchApi("/queue_workbench/replace", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [] }),
        });
        canEdit = res.ok;
    } catch (e) {
        canEdit = false;
    }
}

function pendingSorted() {
    return [...(queueData.queue_pending || [])].sort((a, b) => a[0] - b[0]);
}

function queuePosition(promptId) {
    const i = pendingSorted().findIndex(it => it[1] === promptId);
    return i >= 0 ? `#${i + 1}` : null;
}

// Unique per run: positions shift and sibling runs share the workflow name, and the frontend
// reuses an open tab whose name and workflow match
function editTabName(item, where) {
    return `✎ ${where ?? ""} ${workflowName(item) || "queued run"} (${item[1].slice(0, 8)})`.replace(/\s+/g, " ");
}

// Runs an edit may be copied into: [{ item, patch, other }]. Not the run itself, not one open in an
// edit tab of its own (its Update would overwrite the copy), and never runs without a workflow
// identity (prompts queued by scripts would all match each other).
// other = false: same workflow, still has the old values. other = true: it has its own values, or is
// of another workflow with the same nodes; the edit overwrites them, so the dialog leaves it unticked.
// Seeds are never copied over other ones.
function siblingPatches(item, pending, editingIds, changes, widgetChanges) {
    const key = groupKey(item);
    if (key == null) return [];
    const seeds   = changes.filter(c => isSeed(c.input, c.new));
    const shared  = changes.filter(c => !seeds.includes(c));
    const widgets = widgetChanges.filter(w => !seeds.some(c => same(c.old, w.old) && same(c.new, w.new)));
    const takes   = it => shared.every(c => {
        const node = it[2]?.[c.nodeId];
        return node && node.class_type === item[2][c.nodeId]?.class_type && c.input in (node.inputs || {}) && !isLink(node.inputs[c.input]);
    });
    const found = [];
    for (const it of pending) {
        if (it[1] === item[1] || editingIds.has(it[1]) || groupKey(it) == null) continue;
        const patch = groupKey(it) === key ? patchRun(it, changes, widgetChanges) : null;
        if (patch) found.push({ item: it, patch, other: false });
        else if (takes(it) && shared.some(c => !same(it[2][c.nodeId].inputs[c.input], c.new)))
            found.push({ item: it, patch: patchRun(it, shared, widgets, true), other: true });
    }
    return found;
}

async function editQueuedRun(item) {
    const open = editSessions.get(item[1]);
    if (open) {
        toast("info", "Already open for editing", `Switch to the tab "${open.name}".`);
        return;
    }
    if (openingEdits.has(item[1])) return;
    const workflow = runWorkflow(item);
    if (!workflow) {
        toast("warn", "Can't edit this run", "It was queued without a workflow, for example by a script.");
        return;
    }
    openingEdits.add(item[1]);
    // Freeze first: the run must not start while it is being edited
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let held = null;
    try {
        held = await freezeFor(item[1], token);
        if (held === "started") {
            toast("warn", "This run has already started", "It can't be edited anymore.");
            await refreshQueue();
            return;
        }
        const name = editTabName(item, queuePosition(item[1]));
        hideDetailCard();
        if (panelOpen && !HOVER) togglePanel();   // on touch screens the panel would cover the graph and the edit bar
        const store      = workflowStore();
        const openBefore = new Set((store.openWorkflows || []).map(w => w.path));
        await app.loadGraphData(workflow, true, true, name);
        // A failed load leaves the previous tab active; never turn that tab into the edit session
        const tab = store.activeWorkflow;
        if (!tab || openBefore.has(tab.path)) {
            toast("error", "Couldn't open the run for editing", "ComfyUI didn't open a new tab for it.");
            return;
        }
        // Edits are diffed against the editor's own read-back of the run, not the queued graph:
        // some widgets re-serialize differently on load, and that drift must not count as a change.
        const baseline = await app.graphToPrompt();
        editSessions.set(item[1], { promptId: item[1], item, path: tab.path, name, baseline, token: held === "frozen" ? token : null });
        renderEditBar();
    } finally {
        openingEdits.delete(item[1]);
        // A freeze whose tab never became a session (failed load, an error) must not hold the queue
        if (held === "frozen" && editSessions.get(item[1])?.token !== token) releaseEdit(token);
    }
}

// An edit session ends: forget it and let the queue go on
function endEditSession(session) {
    editSessions.delete(session.promptId);
    releaseEdit(session.token);
}


// Close an edit tab without the "save changes?" prompt: the edit lives in the
// queue, the tab was only the editor. The workflow service reopens the tab used before.
async function closeEditTab(session) {
    endEditSession(session);
    renderEditBar();
    const store = workflowStore();
    const wf    = store.openWorkflows.find(w => w.path === session.path);
    if (!wf) return;
    wf.changeTracker?.reset();
    wf.isModified = false;
    if (store.activeWorkflow?.path === wf.path) await app.extensionManager.command.execute("Workspace.CloseWorkflow");
}

// Modal dialog. buttons: [{ label, value: dialogEl => result, primary }]. Escape or a
// click on the backdrop resolves to cancelValue; onMount(dialogEl) wires live behaviour.
function showDialog(title, bodyHtml, buttons, cancelValue = null, onMount = null) {
    return new Promise(resolve => {
        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;inset:0;z-index:10001;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;padding:16px;";
        overlay.innerHTML = `
            <div role="dialog" aria-modal="true" aria-label="${esc(title)}" style="width:min(480px,100%);max-height:85vh;overflow-y:auto;box-sizing:border-box;background:#1e1e1e;border:1px solid #444;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.65);padding:16px 18px;font:13px/1.45 sans-serif;color:#ccc;">
                <div style="font-size:15px;font-weight:600;color:#e6e6e6;margin-bottom:10px;">${esc(title)}</div>
                ${bodyHtml}
                <div style="display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:16px;">
                    ${buttons.map((b, i) => `<button data-i="${i}"${b.primary ? " data-primary" : ""} style="${b.primary ? BTN_PRIMARY : BTN}">${esc(b.label)}</button>`).join("")}
                </div>
            </div>`;
        const dialog = overlay.firstElementChild;
        const onKey  = e => { if (e.key === "Escape") { e.stopPropagation(); close(cancelValue); } };
        const close  = value => { overlay.remove(); document.removeEventListener("keydown", onKey, true); resolve(value); };
        overlay.addEventListener("click", e => { if (e.target === overlay) close(cancelValue); });
        dialog.querySelectorAll("button[data-i]").forEach(btn =>
            btn.addEventListener("click", () => close(buttons[+btn.dataset.i].value(dialog))));
        document.addEventListener("keydown", onKey, true);
        document.body.appendChild(flashTaps(overlay));
        onMount?.(dialog);
        (dialog.querySelector("button[data-primary]") || dialog.querySelector("button"))?.focus({ preventScroll: true });
    });
}

// Resolves to null for "Back to editing", else { siblings, carry: null | { overwrite } }.
// "Only #n" updates the run alone; carry = the workflow section from carryPlan, or null.
function chooseUpdate(session, prompt, changes, siblings, carry) {
    const info  = groupInfo(pendingSorted());
    const where = queuePosition(session.promptId);
    const row   = s => {
        const thumb = info.get(s.item[1])?.thumbs[0];
        const gets  = [...new Set(s.patch.applied.map(c => changeName(c, prompt)))].join(", ");
        const from  = groupKey(s.item) === groupKey(session.item) ? "" : ` · ${workflowName(s.item) ?? "another workflow"}`;
        return `
            <label style="display:flex;align-items:center;gap:10px;padding:5px 0;cursor:pointer;">
                <input type="checkbox" data-i="${siblings.indexOf(s)}" ${s.other ? "" : "checked "}style="accent-color:#a78bfa;">
                <span style="width:30px;color:#aaa;">${queuePosition(s.item[1])}</span>
                ${thumb ? thumbHtml({ ...thumb, shared: false }, 32, "#3a3a3a") : ""}
                <span style="color:#999;font-size:12px;min-width:0;">gets ${esc(gets)}${esc(from)}</span>
            </label>`;
    };
    const rows  = (title, list) => !list.length ? "" : `
            <div style="color:#999;margin-bottom:4px;">${title}</div>
            <div style="max-height:30vh;overflow-y:auto;margin-bottom:10px;">${list.map(row).join("")}</div>`;
    const ticked = !!carry && rememberedCarry();
    const body = `
        <div style="color:#999;">You changed</div>
        <ul style="margin:4px 0 12px 18px;padding:0;color:#ddd;">${changes.map(c => `<li>${esc(changeLabel(c, prompt))}</li>`).join("")}</ul>
        ${rows("Also apply to the queued runs of this workflow that still have the old values", siblings.filter(s => !s.other))}
        ${rows("Other queued runs have their own values here. Tick a run to overwrite them", siblings.filter(s => s.other))}
        ${carry ? carryHtml(carry, ticked) : ""}`;
    const checked  = dlg => siblings.filter((s, i) => dlg.querySelector(`input[data-i="${i}"]`).checked);
    const carrying = dlg => !!carry && dlg.querySelector(".qm-carry").checked;
    const chosen   = dlg => {
        if (carry) rememberCarry(carrying(dlg));
        const overwrite = new Set([...dlg.querySelectorAll(".qm-carry-overwrite")].filter(b => b.checked).map(b => b.dataset.id));
        return { siblings: checked(dlg), carry: carrying(dlg) ? { overwrite } : null };
    };
    return showDialog(`Update queued run ${where}`, body, [
        { label: "Back to editing", value: () => null },
        { label: `Only ${where}`, value: () => ({ siblings: [], carry: null }) },
        { label: updateLabel(siblings.filter(s => !s.other).length + 1, where, ticked), primary: true, value: chosen },
    ], null, dlg => {
        const primary = dlg.querySelector("button[data-primary]");
        dlg.addEventListener("change", () => {
            dlg.querySelectorAll(".qm-carry-overwrite").forEach(b => { b.disabled = !carrying(dlg); });
            primary.textContent = updateLabel(checked(dlg).length + 1, where, carrying(dlg));
        });
    });
}

// "Steps: Value 0 smaller than min of 1" from a 400 of /queue_workbench/replace; titles come
// from the run that failed (items = the request's items)
function validationMessage(data, items) {
    const prompt = items.find(it => it.prompt_id === data.prompt_id)?.prompt || {};
    const [nodeId, nodeError] = Object.entries(data.node_errors || {})[0] || [];
    const first = nodeError?.errors?.[0];
    if (first) {
        const title = prompt[nodeId]?._meta?.title || nodeError.class_type || nodeId;
        return `${title}: ${first.message}${first.details ? ` (${first.details})` : ""}`;
    }
    return data.error?.message || "The server rejected the run.";
}

async function runAlreadyStarted(session) {
    const choice = await showDialog("This run has already started",
        `<p style="margin:0;">The queue picked up or removed the run while you were editing, so it can't be changed anymore. Your edit is still in this tab.</p>`,
        [{ label: "Keep tab as a copy", value: () => "keep" }, { label: "Queue as new run", primary: true, value: () => "queue" }], "keep");
    if (choice === "queue") {
        // false = node errors (ComfyUI shows them) or another queue request still in flight
        if (!(await app.queuePrompt(0, 1))) {   // stamp wrapper still sees the session -> original name
            endEditSession(session);
            toast("warn", "The edit wasn't queued", "It's still in this tab. Fix any errors and press Run.");
            return;
        }
        toast("success", "Queued the edited version as a new run");
        await closeEditTab(session);
    } else {
        endEditSession(session); // plain unsaved copy from now on
    }
}

async function updateQueuedRun(session) {
    if (editBusy) return;
    editBusy = true;
    renderEditBar();
    try {
        const { output, workflow } = await app.graphToPrompt();   // doesn't queue: seed controls don't fire
        queueData = await fetchQueue();
        // Patch the run as it is queued now: another edit tab may have copied changes into it
        const current = pendingSorted().find(it => it[1] === session.promptId) ?? session.item;
        const { changes, structural } = diffPrompts(session.baseline.output, output);
        if (!structural && changes.length === 0) {
            toast("info", "No changes to update", `Run ${queuePosition(session.promptId) ?? ""} is unchanged.`);
            await closeEditTab(session);
            return;
        }
        const widgetChanges = structural ? [] : diffWidgets(session.baseline.workflow, workflow);
        const siblings = structural ? [] : siblingPatches(current, pendingSorted(), new Set(editSessions.keys()), changes, widgetChanges);
        const carry = structural ? null : await carryPlan(current, widgetChanges, changes, output);
        let choice  = { siblings: [], carry: null };
        if (siblings.length || carry) {
            choice = await chooseUpdate(session, output, changes, siblings, carry);
            if (choice === null) return;
        }
        const edited = editedRunPayload(current, output, workflow, changes, widgetChanges, structural);
        const items  = [{ prompt_id: session.promptId, prompt: edited.prompt, workflow: edited.workflow },
            ...choice.siblings.map(s => ({ prompt_id: s.item[1], prompt: s.patch.prompt, workflow: s.patch.workflow }))];
        const res  = await api.fetchApi("/queue_workbench/replace", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }),
        });
        const data = await res.json();
        if (!res.ok) {
            toast("error", `Couldn't update run ${queuePosition(data.prompt_id) ?? ""}`, validationMessage(data, items));
            return;
        }
        if (data.not_pending.includes(session.promptId)) {
            await runAlreadyStarted(session);
            return;
        }
        const others  = data.replaced.length - 1;
        const skipped = data.not_pending.length;
        const notes   = [
            structural && "The graph structure changed, so the other runs and the workflow were left as they were.",
            skipped && `${skipped} selected run${skipped > 1 ? "s" : ""} had already started and kept the old version.`,
        ].filter(Boolean).join(" ");
        let carried = "";
        if (choice.carry) {
            try {
                carried = carryNote(workflowName(current), await carryToWorkflow(current, widgetChanges, choice.carry.overwrite));
            } catch (e) {
                toast("error", `Couldn't save workflow ${workflowName(current)}`, e.message);
            }
        }
        toast("success", `Updated run ${queuePosition(session.promptId)}${others ? ` and ${others} other${others > 1 ? "s" : ""}` : ""}${carried}`, notes || undefined);
        await closeEditTab(session);
        await refreshQueue();
    } finally {
        editBusy = false;
        renderEditBar();
    }
}

// The edit bar's word on the queue: frozen for this edit, paused, or running again (▶ Unfreeze
// pressed elsewhere); nothing for an edit without a freeze (older backend)
function freezeNote(session, state) {
    if (!session.token) return "";
    if (state.editing.includes(session.promptId)) return " · queue frozen";
    return state.paused ? " · queue paused" : " · queue running — this run may start";
}


function editBar() {
    let bar = document.getElementById("qm-edit-bar");
    if (bar) return bar;
    bar = document.createElement("div");
    bar.id = "qm-edit-bar";
    bar.style.cssText = `display:none;position:fixed;transform:translateX(-50%);z-index:9998;align-items:center;gap:10px;box-sizing:border-box;padding:8px 8px 8px 14px;background:#1e1e1e;border:1px solid #a78bfa;border-radius:8px;box-shadow:0 4px 24px rgba(0,0,0,0.6);font:13px sans-serif;color:#ddd;`;
    bar.innerHTML = `
        <span class="qm-edit-label" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></span>
        <button class="qm-edit-update" style="${BTN_PRIMARY}flex-shrink:0;">Update queued run</button>
        <button class="qm-edit-cancel" style="${BTN}flex-shrink:0;">Cancel</button>`;
    bar.querySelector(".qm-edit-update").addEventListener("click", () => {
        const session = editSessionFor(workflowStore()?.activeWorkflow);
        if (session) updateQueuedRun(session).catch(e => toast("error", "Couldn't update the run", String(e)));
    });
    bar.querySelector(".qm-edit-cancel").addEventListener("click", () => {
        const session = editSessionFor(workflowStore()?.activeWorkflow);
        if (session) closeEditTab(session);
    });
    document.body.appendChild(flashTaps(bar));
    return bar;
}

// Runs every 500ms: shows the bar on an edit tab and drops sessions whose tab was closed
function renderEditBar() {
    const store = workflowStore();
    if (!store) return;
    const openPaths = new Set((store.openWorkflows || []).map(w => w.path));
    for (const s of [...editSessions.values()]) if (!openPaths.has(s.path)) endEditSession(s);
    const session = editSessionFor(store.activeWorkflow);
    const bar     = editBar();
    if (!session) { bar.style.display = "none"; return; }
    if (!panelOpen && Date.now() - lastBarRefresh > 2000) {   // keep the position live while the panel isn't polling
        lastBarRefresh = Date.now();
        fetchQueue().then(d => { queueData = d; }).catch(() => {});
        refreshFreeze();
    }
    const where = queuePosition(session.promptId) ?? "(already started)";
    const name  = workflowName(session.item);
    const note  = esc(freezeNote(session, freezeState));
    bar.querySelector(".qm-edit-label").innerHTML = name
        ? `Editing <b>${esc(name)}</b> <span style="color:#999;">(queued ${esc(where)}${note})</span>`
        : `Editing queued run <b>${esc(where)}</b><span style="color:#999;">${note}</span>`;
    const update = bar.querySelector(".qm-edit-update");
    update.disabled    = editBusy;
    update.textContent = editBusy ? "Updating…" : "Update queued run";
    // Centred below the toolbar, in the space left of the panel when it's open
    const btn   = document.getElementById("qm-toolbar-btn");
    const right = panelOpen ? document.getElementById("qm-panel").getBoundingClientRect().left : window.innerWidth;
    bar.style.top      = ((btn?.getBoundingClientRect().bottom ?? 48) + 8) + "px";
    bar.style.left     = right / 2 + "px";
    bar.style.maxWidth = (right - 32) + "px";
    bar.style.display  = "flex";
}

// ---------------------------------------------------------------------------
// Time estimates — from the backend (estimates.py): each queued run's expected
// duration (median of its workflow's newest successful runs) and the running run's
// progress, captured server-side so every device sees it. An answer is
//   { now, running: { prompt_id, started_at, estimate_ms, basis, runs, node, value, max } | null,
//     pending: { <prompt_id>: { estimate_ms, basis, runs } | null }, remaining_ms, unknown }
// with every time on the server's clock (a phone with a wrong clock still adds up right).
// Rows, status bar, detail cards and the toolbar badge carry empty placeholders that
// applyEstimates() fills in place: estimates change on every poll, and rebuilding the
// rows for them would close hover cards and restart video thumbnails.
// ---------------------------------------------------------------------------
const ESTIMATES_CLOSED_MS = 15_000;   // badge refresh while the panel is closed (open, refreshQueue fetches every 2 s)

// "<1m", "8m", "1h 12m"
function fmtMinutes(ms) {
    const m = Math.round(ms / 60_000);
    if (m < 1)  return "<1m";
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// "~12 min left", "~1h 12m left", "<1 min left"
function leftText(ms) {
    const m = Math.round(ms / 60_000);
    if (m < 1)  return "<1 min left";
    if (m < 60) return `~${m} min left`;
    return `~${fmtMinutes(ms)} left`;
}

// ms the running run still needs by its estimate (0 once past it), null without an estimate.
// A start the capture missed counts the whole estimate.
function runningRemaining(est) {
    const r = est?.running;
    if (r?.estimate_ms == null) return null;
    return Math.max(0, r.estimate_ms - (r.started_at != null ? est.now - r.started_at : 0));
}

// prompt_id -> { at, exact } | null for the pending runs in queue order: the server's now +
// the running run's remaining time + the estimates of the runs before it. After a run without
// an estimate, or one running past its own estimate (the running one included either way) the
// time is only a lower bound (exact false, shown "starts ≥ ~21:10"); a lower bound that is just
// "now" says nothing and is null. Runs the estimates don't list yet (queued since the last
// fetch) count as runs without an estimate.
function startTimes(est, pendingIds) {
    const starts = {};
    if (!est) return starts;
    let at    = est.now;
    let exact = true;
    if (est.running) {
        const r = est.running;
        const overdue = r.estimate_ms != null && r.started_at != null && est.now - r.started_at >= r.estimate_ms;
        const left = runningRemaining(est);
        if (left == null || overdue) exact = false;
        else at += left;
    }
    for (const id of pendingIds) {
        starts[id] = exact || at > est.now ? { at, exact } : null;
        const ms = est.pending?.[id]?.estimate_ms;
        if (ms == null) exact = false;
        else at += ms;
    }
    return starts;
}

// The running row's bar + label: elapsed / estimate, capped at 99 %, with the time left; past
// the estimate an indeterminate bar (fraction null) and "running longer than usual"; without an
// estimate or start time the current node's value / max under its title (_meta.title or
// class_type); null when there is nothing to show or the estimates are of another run.
function runningProgress(est, item) {
    const r = est?.running;
    if (!r || r.prompt_id !== item[1]) return null;
    if (r.estimate_ms != null && r.started_at != null) {
        const elapsed = est.now - r.started_at;
        if (elapsed >= r.estimate_ms) return { fraction: null, label: "running longer than usual" };
        return { fraction: Math.min(0.99, Math.max(0, elapsed / r.estimate_ms)), label: leftText(r.estimate_ms - elapsed) };
    }
    if (r.max > 0 && r.value != null) {
        const node  = item[2]?.[r.node];
        const title = node?._meta?.title || node?.class_type;
        return { fraction: Math.min(1, r.value / r.max), label: `${title ? `${title} · ` : ""}${r.value}/${r.max}` };
    }
    return null;
}

const estimatedRuns = est => (est?.running ? 1 : 0) + Object.keys(est?.pending || {}).length;

// Toolbar badge: time until the queue is empty, "+" when runs without an estimate come on top,
// "?" when no run has one, "" when nothing is queued or running (or there are no estimates)
function badgeText(est) {
    const count = estimatedRuns(est);
    if (!count) return "";
    if (est.unknown >= count) return "?";
    return fmtMinutes(est.remaining_ms) + (est.unknown ? "+" : "");
}

// Status bar and badge tooltip: "queue empty ~23:40", "… · 2 without estimate"; "" when idle
function queueEndText(est) {
    const count = estimatedRuns(est);
    if (!count) return "";
    const without = est.unknown ? `${est.unknown} without estimate` : "";
    if (est.unknown >= count) return without;
    return [`queue empty ~${fmtTime(est.now + est.remaining_ms)}`, without].filter(Boolean).join(" · ");
}

// Detail card of a pending / running run: "Estimated 32m 10s (from 5 runs with these settings)"
function estimateLine(e) {
    if (e?.estimate_ms == null) return "";
    const runs = e.runs === 1 ? "1 run" : `${e.runs} runs`;
    return `Estimated ${fmtDuration(e.estimate_ms)} (from ${runs} ${e.basis === "settings" ? "with these settings" : "of this workflow with other settings"})`;
}

async function refreshEstimates() {
    try {
        const res = await api.fetchApi("/queue_workbench/estimates");
        estimates = res.ok ? await res.json() : null;
    } catch (e) {
        estimates = null;   // e.g. offline; a 404 (backend not restarted yet) lands above: nothing shown
    }
    applyEstimates();
}

// The badge, the status bar's queue end and the pending start times. While the queue is frozen
// nothing counts down: no start times or queue end, and ⏸ on the badge while runs wait.
function queueTexts(est, pendingIds, frozen) {
    if (frozen) return { badge: pendingIds.length ? "⏸" : badgeText(est), end: "", starts: {} };
    return { badge: badgeText(est), end: queueEndText(est), starts: startTimes(est, pendingIds) };
}


// Writes the current estimates into every placeholder that is rendered
function applyEstimates() {
    const est = estimates;
    const { badge: badgeLabel, end, starts } = queueTexts(est, pendingSorted().map(it => it[1]), isFrozen());
    if (toolbarBtn) {
        toolbarBtn.title = end ? `Queue Workbench · ${end}` : "Queue Workbench";
        const badge = toolbarBtn.querySelector(".qm-badge");
        badge.textContent   = badgeLabel;
        badge.style.display = badge.textContent ? "block" : "none";
    }
    const eta = document.getElementById("qm-eta");
    if (eta) eta.textContent = end ? ` · ${end}` : "";
    for (const el of document.querySelectorAll("#qm-pending .qm-start")) {
        const s = starts[el.dataset.estId];
        el.textContent = s ? ` · starts ${s.exact ? "" : "≥ "}~${fmtTime(s.at)}` : "";
    }
    const running = (queueData.queue_running || [])[0];
    const block   = document.querySelector("#qm-running .qm-run-progress");
    if (block) showProgress(block, running ? runningProgress(est, running) : null);
    for (const el of document.querySelectorAll(".qm-est-line")) {
        const id = el.dataset.estId;
        el.textContent   = estimateLine(est?.running?.prompt_id === id ? est.running : est?.pending?.[id]);
        el.style.display = el.textContent ? "block" : "none";
    }
}

// The running row's progress block: a filling bar, a sweeping one (fraction null) or hidden
function showProgress(block, p) {
    block.style.display = p ? "block" : "none";
    if (!p) return;
    block.querySelector(".qm-run-label").textContent = p.label;
    const bar  = block.querySelector(".qm-run-bar");
    const mode = p.fraction == null ? "indeterminate" : "determinate";
    if (bar.dataset.mode !== mode) {   // only on a change, so the sweep keeps going across polls
        bar.dataset.mode = mode;
        bar.getAnimations().forEach(a => a.cancel());
        bar.style.opacity = "1";
        if (mode === "indeterminate") {
            const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            bar.style.width = still ? "100%" : "35%";
            if (still) bar.style.opacity = "0.4";
            else bar.animate([{ transform: "translateX(-100%)" }, { transform: "translateX(300%)" }],
                             { duration: 1400, iterations: Infinity, easing: "ease-in-out" });
        }
    }
    if (mode === "determinate") {
        // No transition on a bar's first width write: a row rebuilt from scratch (any queue
        // change, not just this run starting) must jump straight to its current fill instead of
        // replaying a 0 -> x% animation every time. Later writes on the same element animate.
        if (bar.dataset.widthSet) bar.style.transition = "width 0.5s linear";
        else bar.dataset.widthSet = "1";
        bar.style.width = `${(p.fraction * 100).toFixed(1)}%`;
    }
}

let lastRenderKey = null; // skip rebuilding the DOM on polls where nothing changed

// The rows, then the estimates into their placeholders (also on polls that rebuild nothing)
function renderQueue() {
    renderQueueRows();
    applyEstimates();
}

// " · PAUSED", " · FROZEN — editing #3", " · PAUSED · editing #3 and #1" (+ ▶ Unfreeze while an
// edit holds the queue); "" when nothing does. pending: in queue order.
function freezeTagHtml(state, pending) {
    const where = state.editing.map(id => pending.findIndex(it => it[1] === id) + 1).filter(n => n > 0).map(n => `#${n}`).join(" and ");
    const text  = [state.paused && "PAUSED", where && `${state.paused ? "" : "FROZEN — "}editing ${where}`].filter(Boolean).join(" · ");
    if (!text) return "";
    const unfreeze = where ? ` <button class="qm-unfreeze" style="${BTN}padding:1px 8px;font-size:11px;">▶ Unfreeze</button>` : "";
    return ` · <span style="color:#f90">${text}</span>${unfreeze}`;
}


function renderQueueRows() {
    const statusEl  = document.getElementById("qm-status");
    const runningEl = document.getElementById("qm-running");
    const pendingEl = document.getElementById("qm-pending");
    if (!statusEl || !runningEl || !pendingEl) return;

    const running = queueData.queue_running || [];
    const pending = queueData.queue_pending || [];

    // In-place edits keep IDs and numbers, so the prompts themselves are part of the key
    const renderKey = JSON.stringify([running.map(i => i[1]), pending.map(i => [i[0], i[1], i[2]]),
        freezeState, expandedId, canEdit, Object.keys(workflowNames).length]);
    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;
    updateTabs();
    // Keep an open hover card across re-renders while its run is still listed
    const listed = [...running, ...pending, ...savedJobs, ...historyRuns.map(r => r.item)];
    if (cardItemId && !listed.some(it => it[1] === cardItemId)) hideDetailCard();
    const info = groupInfo([...running, ...pending]);

    // Status bar
    statusEl.innerHTML = `Running: ${running.length} · Pending: ${pending.length}${freezeTagHtml(freezeState, pendingSorted())}<span id="qm-eta"></span>`;
    statusEl.querySelector(".qm-unfreeze")?.addEventListener("click", () => postFreeze({ edits: "clear" }).then(refreshQueue).catch(console.error));

    // Running item
    runningEl.innerHTML = "";
    if (running.length === 0) {
        runningEl.innerHTML = `<div style="color:#555;padding:4px 4px;font-size:12px;">Nothing running</div>`;
    } else {
        for (const item of running) {
            const id     = item[1];
            const { chips, thumbs } = info.get(id);

            const el = document.createElement("div");
            el.className = "qm-running-item";
            el.style.cssText = `
                background: #1f3520;
                border: 1px solid #3a5c3a;
                border-left: 3px solid ${stripeColor(groupKey(item))};
                border-radius: 5px;
                padding: 6px 10px;
                margin: 3px 0;
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                justify-content: space-between;
                min-height: 58px;
            `;
            el.innerHTML = `
                <span style="display:flex;align-items:center;gap:6px;overflow:hidden;flex:1;min-width:0;">
                    <span style="color:#6f6;font-size:14px;flex-shrink:0;">▶</span>
                    <span id="qm-thumb-container" style="position:relative;display:inline-flex;flex-shrink:0;width:44px;height:44px;overflow:hidden;border-radius:4px;">
                        ${thumbsHtml(thumbs, 44, "#3a5c3a", "#2a3a2a")}
                    </span>
                    <span style="display:flex;flex-direction:column;gap:2px;overflow:hidden;min-width:0;">
                        <span style="font-size:11px;color:#6a6;white-space:nowrap;"><span class="qm-load-workflow" data-running="true" style="color:#6f6;cursor:pointer;text-decoration:underline;text-decoration-style:dotted;" title="Load this workflow onto canvas">${shortId(id)}</span> · ${queuedAt(item)}</span>
                        ${nameHtml(workflowName(item))}
                    </span>
                </span>
                <button class="qm-row-stop" data-prompt-id="${esc(id)}" onclick="event.stopPropagation();window._qmInterrupt(this.dataset.promptId)" style="background:#8b0000;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;flex-shrink:0;">Interrupt</button>
                <div class="qm-run-progress" style="display:none;width:100%;margin-top:5px;">
                    <div style="height:3px;background:#2a3a2a;border-radius:2px;overflow:hidden;"><div class="qm-run-bar" style="height:100%;width:0;background:#6f6;border-radius:2px;"></div></div>
                    <div class="qm-run-label" style="margin-top:3px;font-size:10px;color:#6a6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
                </div>
                ${chipsRowHtml(chips)}
            `;

            paintStop(el.querySelector(".qm-row-stop"), id);
            el.querySelector(".qm-load-workflow")?.addEventListener("click", async (e) => {
                e.stopPropagation();
                await loadWorkflowFromItem(item);
            });
            attachDetail(el, item, info.get(id), renderQueue, "Running");

            runningEl.appendChild(el);
        }
    }

    // Pending items — drag-and-drop list
    if (touchDrag) endTouchDrag();   // the rows are about to be replaced
    const tops = rowTops(pendingEl);   // where each row was, so rows that change slots can slide
    pendingEl.innerHTML = "";
    if (pending.length === 0) {
        pendingEl.innerHTML = `<div style="color:#555;padding:4px 4px;font-size:12px;">Queue is empty</div>`;
        return;
    }

    // Sort by queue number ascending (lower number = runs first)
    const sorted = [...pending].sort((a, b) => a[0] - b[0]);

    for (let i = 0; i < sorted.length; i++) {
        const item = sorted[i];
        const id   = item[1];
        const { chips, thumbs } = info.get(id);
        const el   = document.createElement("div");
        el.dataset.promptId = id;
        el.dataset.index    = i;
        el.draggable        = HOVER;   // touch screens use the pointer drag on the handle (no HTML5 drag)
        el.style.cssText = `
            background: #242424;
            border: 1px solid #3a3a3a;
            border-left: 3px solid ${stripeColor(groupKey(item))};
            border-radius: 5px;
            padding: 6px 10px;
            margin: 3px 0;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            cursor: grab;
            user-select: none;
            transition: background 0.1s;
            min-height: 58px;
        `;

        el.innerHTML = `
            <span style="display:flex;align-items:center;gap:6px;overflow:hidden;flex:1;min-width:0;">
                <span class="qm-drag-handle" style="color:#555;font-size:16px;cursor:grab;flex-shrink:0;touch-action:none;padding:8px 10px;margin:-8px -10px;">⠿</span>
                <span style="display:flex;gap:3px;flex-shrink:0;">${thumbsHtml(thumbs, 44, "#444", "#333")}</span>
                <span style="display:flex;flex-direction:column;gap:2px;overflow:hidden;min-width:0;">
                    <span style="color:#aaa;font-size:12px;white-space:nowrap;">#${i + 1}${freezeState.editing.includes(id) ? ' <span style="color:#a78bfa;">✎ editing</span>' : ""} <span style="color:#666;font-size:11px;">· ${queuedAt(item)}<span class="qm-start" data-est-id="${esc(id)}" style="color:#9a9a9a;"></span> · <span class="qm-load-workflow" data-index="${i}" style="color:#7b9cfa;cursor:pointer;text-decoration:underline;text-decoration-style:dotted;" title="Load this workflow onto canvas">${shortId(id)}</span></span></span>
                    ${nameHtml(workflowName(item))}
                </span>
            </span>
            <span style="display:flex;gap:4px;flex-shrink:0;">
                ${canEdit ? `<button class="qm-edit-btn" title="Edit this queued run" style="background:#2f2750;border:none;color:#c9b8ff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">✎</button>` : ""}
                <button data-id="${id}" class="qm-delete-btn" style="background:#5a1a1a;border:none;color:#f88;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;">✕</button>
            </span>
            ${chipsRowHtml(chips)}
        `;

        // Delete button
        el.querySelector(".qm-delete-btn").addEventListener("click", async (e) => {
            e.stopPropagation();
            await deleteItem(id);
            await refreshQueue();
        });
        el.querySelector(".qm-edit-btn")?.addEventListener("click", (e) => {
            e.stopPropagation();
            editQueuedRun(item).catch(console.error);
        });

        // Load workflow button
        el.querySelector(".qm-load-workflow")?.addEventListener("click", async (e) => {
            e.stopPropagation();
            await loadWorkflowFromItem(item);
        });
        attachDetail(el, item, info.get(id), renderQueue, `#${i + 1} of ${sorted.length}`);

        // Drag events
        el.addEventListener("dragstart", onDragStart);
        el.addEventListener("dragover",  onDragOver);
        el.addEventListener("drop",      onDrop);
        el.addEventListener("dragend",   onDragEnd);
        const handle = el.querySelector(".qm-drag-handle");
        handle.addEventListener("pointerdown", onHandlePointerDown);
        handle.addEventListener("contextmenu", e => e.preventDefault());   // long press must not open the menu

        pendingEl.appendChild(el);
    }
    slideMovedRows(pendingEl, tops);
}

// ---------------------------------------------------------------------------
// History tab — finished runs persisted by the backend (persistence.py), newest
// first. Listed runs carry a cut-down workflow; loading or re-queueing a run
// fetches its full entry.
// ---------------------------------------------------------------------------
let historyRuns     = [];    // { id, item, outputs, status, pinned }, newest first
let historyMore     = false; // older runs exist beyond the loaded ones
let historyLoaded   = false;
let historyError    = false; // last fetch (first load or refresh) failed, e.g. 404 before a restart
let historyNewestId = 0;     // poll cursors, kept apart from the list so deleting rows never moves them
let historyOldestId = null;
let historyBusy     = false;
let historyMoreBusy = false;
let varyBusy        = false; // true while a ×N series is posting, so overlapping clicks don't stack
let lastHistoryKey  = null;
let historyLayout   = "list";   // "list" | "grid" (☰ / ▦), this session only
let historyFilter   = { status: "", workflow: null, q: "", pinned: false };   // workflow: null = all, "" = the unnamed runs
let historyWorkflows   = [];    // [{ name, count }] for the workflow filter
let historySearchTimer = null;
const HISTORY_CLIENT_CAP = 200; // matches the backend's HISTORY_LIMIT (unpinned runs); keeps the client list from growing forever
const SEARCH_DEBOUNCE_MS = 300;

// null when the filter changed while the request was out: that answer is for the old filter
async function fetchHistory(extra) {
    const filter = historyFilter;
    const res  = await api.fetchApi(`/queue_workbench/history?${historyQuery(filter, extra)}`);
    const data = await res.json();
    if (filter !== historyFilter) return null;
    const runs = data.runs.map(r => ({ id: r.id, item: r.prompt, outputs: r.outputs || {}, status: r.status, pinned: r.pinned }));
    for (const r of runs) {
        historyNewestId = Math.max(historyNewestId, r.id);
        historyOldestId = historyOldestId === null ? r.id : Math.min(historyOldestId, r.id);
    }
    return { runs, more: data.more };
}

// First page on first use, afterwards only the runs that finished since
async function refreshHistory() {
    if (historyBusy) return;
    historyBusy = true;
    const filter = historyFilter;
    try {
        if (!historyLoaded) {
            const page = await fetchHistory({ limit: 50 });
            if (page) {
                historyRuns   = page.runs;
                historyMore   = page.more;
                historyLoaded = true;
            }
        } else {
            const page = await fetchHistory({ after: historyNewestId });
            if (page?.runs.length) {
                historyRuns = mergeNewRuns(historyRuns, page.runs);
                refreshHistoryWorkflows();
            }
        }
        historyError = false;
    } catch (e) {
        console.warn("[QueueWorkbench] Failed to fetch history:", e);   // e.g. backend not restarted since updating
        historyError = true;
    } finally {
        historyBusy = false;
    }
    if (filter !== historyFilter) return refreshHistory();   // changed meanwhile: load the new filter's first page
    renderHistory();   // also on failure, so the empty state shows
}

async function loadMoreHistory() {
    if (historyMoreBusy) return;
    historyMoreBusy = true;
    try {
        const page = await fetchHistory({ limit: 50, before: historyOldestId });
        if (page) {
            historyRuns = [...historyRuns, ...page.runs];
            historyMore = page.more;
            renderHistory();
        }
    } finally {
        historyMoreBusy = false;
    }
}

// A filter change starts the list over: first page and poll cursors of the new filter
function setHistoryFilter(change) {
    historyFilter   = { ...historyFilter, ...change };
    historyRuns     = [];
    historyMore     = false;
    historyLoaded   = false;
    historyNewestId = 0;
    historyOldestId = null;
    refreshHistory();
}

// ☆ / ★ in the filter bar. A run unpinned while it is on stays listed until the next change, so a mis-tap can be undone.
function setPinnedFilter(pinned) {
    const toggle = document.getElementById("qm-filter-pinned");
    toggle.textContent = pinned ? "★" : "☆";
    toggle.title       = pinned ? "Show all runs" : "Show only pinned runs";
    toggle.style.color = pinned ? PINNED_COLOR : "#ddd";
    setHistoryFilter({ pinned });
}

function clearHistoryFilter() {
    clearTimeout(historySearchTimer);
    document.getElementById("qm-filter-status").value = "";
    document.getElementById("qm-filter-q").value = "";
    historyFilter = { status: "", workflow: null, q: "", pinned: false };
    setPinnedFilter(false);
    renderWorkflowFilter();
}

async function refreshHistoryWorkflows() {
    try {
        const res = await api.fetchApi("/queue_workbench/history/workflows");
        historyWorkflows = res.ok ? (await res.json()).workflows : [];
    } catch (e) {
        historyWorkflows = [];   // the filter offers just "All workflows"
    }
    renderWorkflowFilter();
}

let lastWorkflowFilterHTML = null; // skip the reassignment when nothing changed, so an open dropdown stays put

function renderWorkflowFilter() {
    const select = document.getElementById("qm-filter-workflow");
    if (!select) return;
    const html = workflowOptionsHtml(historyWorkflows, historyFilter.workflow);
    if (html === lastWorkflowFilterHTML) return;
    lastWorkflowFilterHTML = html;
    select.innerHTML = html;
}

async function fullHistoryItem(run) {
    // Bounded: a request that never answers (phone dropping off the network) would otherwise keep
    // the variation buttons busy until a reload
    const res = await api.fetchApi(`/queue_workbench/history/${encodeURIComponent(run.item[1])}`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("This run is no longer in the history.");
    return (await res.json()).run.prompt;
}

async function requeueRun(run) {
    const item = await fullHistoryItem(run);
    const body = requeueBody(item, api.clientId);
    const res  = await api.fetchApi("/prompt", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast("error", "Couldn't queue the run again", validationMessage(data, [{ prompt_id: data.prompt_id, prompt: body.prompt }]));
        return;
    }
    toast("success", "Queued again", workflowName(item) || undefined);
    await refreshQueue();
}

const POST_TIMEOUT_MS = 30000;  // one request of a ×N series; a phone that locks or drops off the network may never get its answer
const RECHECK_DELAY_MS = 2000;  // before asking whether a lost one landed: lets a phone that just woke reconnect
const POST_ATTEMPTS    = 3;     // sends of one variation, and tries at asking the server about it

// A new prompt_id in the canonical form the server accepts. crypto.randomUUID only exists on
// https/localhost pages; getRandomValues works on plain-http LAN addresses too.
function newPromptId() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Whether the server has the run with this id: queued, running or already finished. Throws when
// it can't be reached POST_ATTEMPTS times in a row.
async function promptLanded(promptId) {
    for (let attempt = 1; ; attempt++) {
        await new Promise(resolve => setTimeout(resolve, RECHECK_DELAY_MS));
        try {
            const signal = AbortSignal.timeout(POST_TIMEOUT_MS);
            const queue  = await (await api.fetchApi("/queue", { signal })).json();
            if ([...queue.queue_running, ...queue.queue_pending].some(i => i[1] === promptId)) return true;
            return promptId in await (await api.fetchApi(`/history/${promptId}`, { signal })).json();
        } catch (err) {
            if (attempt >= POST_ATTEMPTS) throw err;
        }
    }
}

// POST one variation (it carries its own prompt_id) and return { res, data }, or null when the
// answer got lost but the server has the run. A lost answer (timeout, dropped network) is only
// sent again once the server says it doesn't have the run, so it is neither dropped nor queued
// twice; throws after POST_ATTEMPTS sends, or when the server can't be asked.
async function postVariation(body) {
    for (let attempt = 1; ; attempt++) {
        try {
            const res = await api.fetchApi("/prompt", {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
                signal: AbortSignal.timeout(POST_TIMEOUT_MS),
            });
            return { res, data: await res.json().catch(() => ({})) };
        } catch (err) {
            if (await promptLanded(body.prompt_id)) return null;
            if (attempt >= POST_ATTEMPTS) throw err;
        }
    }
}

// count copies of a run at the end of the queue, each with its own new seeds. A History run is
// fetched in full first (the list carries a cut-down workflow); queued runs carry theirs. Stops
// at the first copy the server rejects, can't take, or only partially queues (some outputs
// failed validation but ComfyUI queued the rest anyway, so it still counts).
async function queueVariations(item, run, count) {
    if (varyBusy) {
        toast("warn", "Still sending variations", "The previous batch is still being queued, try again in a moment.");
        return;
    }
    varyBusy = true;
    try {
        const full   = run ? await fullHistoryItem(run) : item;
        const name   = workflowName(full) || "this run";
        const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
        const seeded = rerollSeeds(full).changed > 0;
        for (let k = 0; k < count; k++) {
            const body = { ...variationBody(full, api.clientId), prompt_id: newPromptId() };
            let answer;
            try {
                answer = await postVariation(body);
            } catch (err) {
                toast("error", `Couldn't queue variation ${k + 1} of ${count}`, `${err.message} — ${k} of ${count} queued`);
                if (k > 0) await refreshQueue();
                return;
            }
            if (!answer) continue;
            const { res, data } = answer;
            if (!res.ok) {
                toast("error", `Couldn't queue variation ${k + 1} of ${count}`,
                    `${validationMessage(data, [{ prompt_id: data.prompt_id, prompt: body.prompt }])} — ${k} of ${count} queued`);
                if (k > 0) await refreshQueue();
                return;
            }
            if (Object.keys(data.node_errors || {}).length) {
                toast("warn", `Variation ${k + 1} of ${count} skipped some outputs`,
                    `${validationMessage(data, [{ prompt_id: data.prompt_id, prompt: body.prompt }])} — ${k + 1} of ${count} queued`);
                await refreshQueue();
                return;
            }
        }
        if (seeded) toast("success", `Queued ${plural(count, "variation")} of ${name}`);
        else toast("warn", `No seeds found — queued ${plural(count, "identical run")} of ${name}`);
        await refreshQueue();
    } finally {
        varyBusy = false;
    }
}

async function deleteHistoryRun(run) {
    const res = await api.fetchApi("/queue_workbench/history/delete", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt_ids: [run.item[1]] }),
    });
    if (!res.ok) {
        toast("error", "Couldn't remove the run from the history");
        return;
    }
    if (cardItemId === run.item[1]) hideDetailCard();
    historyRuns = historyRuns.filter(r => r !== run);
    renderHistory();
}

// ⭐ on a history row: a pinned run is never trimmed. A run removed meanwhile leaves the list.
// The in-flight flag lives on the run itself, so a click on a different row isn't gated by it.
async function togglePin(run) {
    if (run.pinBusy) return;
    run.pinBusy = true;
    try {
        const res = await api.fetchApi("/queue_workbench/history/pin", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt_id: run.item[1], pinned: !run.pinned }),
        });
        if (res.status === 404) {
            toast("error", "This run is no longer in the history");
            if (cardItemId === run.item[1]) hideDetailCard();
            historyRuns = historyRuns.filter(r => r !== run);
        } else if (res.ok) {
            run.pinned = (await res.json()).pinned;
        } else {
            toast("error", run.pinned ? "Couldn't unpin the run" : "Couldn't pin the run");
        }
        renderHistory();
    } finally {
        run.pinBusy = false;
    }
}

// ☰ / ▦ in the filter bar: the runs as rows or as a grid of output tiles
function setHistoryLayout(layout) {
    historyLayout = layout;
    const toggle = document.getElementById("qm-layout");
    toggle.textContent = layout === "grid" ? "☰" : "▦";
    toggle.title       = layout === "grid" ? "Show as a list" : "Show as a grid of outputs";
    renderHistory();
}

function renderHistory() {
    const list = document.getElementById("qm-history");
    const more = document.getElementById("qm-history-more");
    if (!list || !more) return;
    // A picked run that left the list (removed, aged out, filtered away) can't be tapped any more
    if (comparePick && historyLoaded && !historyRuns.some(r => r.item[1] === comparePick.item[1])) {
        leaveComparePick();
        toast("warn", "Compare cancelled", "The run you picked is no longer in the list.");
    }
    const key = JSON.stringify([historyRuns.map(r => [r.id, r.pinned]), historyMore, expandedId, Object.keys(workflowNames).length,
        historyLoaded, historyError, historyFilter, historyLayout, comparePick?.item[1]]);
    if (key === lastHistoryKey) return;
    lastHistoryKey = key;
    more.style.display = historyMore ? "block" : "none";
    list.innerHTML = "";
    if (historyRuns.length === 0) {
        const filtered = historyFilter.status || historyFilter.workflow !== null || historyFilter.q.trim() || historyFilter.pinned;
        const text = !historyLoaded
            ? (historyError ? "Couldn't load the history. Restart ComfyUI if you just updated." : "Loading…")
            : filtered
                ? `No runs match these filters · <span class="qm-clear-filters" style="color:#7b9cfa;cursor:pointer;text-decoration:underline;">Clear filters</span>`
                : "No finished runs yet";
        list.innerHTML = `<div style="color:#555;padding:4px 4px;font-size:12px;">${text}</div>`;
        list.querySelector(".qm-clear-filters")?.addEventListener("click", clearHistoryFilter);
        return;
    }
    const info = groupInfo(historyRuns.map(r => r.item));
    if (historyLayout === "grid") {
        const grid = document.createElement("div");
        grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:6px;margin-top:4px;";
        for (const run of historyRuns) {
            const f     = finishedInfo(run);
            const items = viewerItems(run);
            const el    = document.createElement("div");
            el.style.cssText = `position:relative;aspect-ratio:1;cursor:${items.length ? "pointer" : "default"};`;
            el.innerHTML = galleryTileHtml(run);
            attachPick(el, run);
            if (items.length) el.addEventListener("click", () => openViewer(items, 0));
            // The detail card on hover; on touch screens a tap goes straight to the viewer
            if (HOVER) attachDetail(el, run.item, info.get(run.item[1]), renderHistory, `${f.mark} ${f.label} ${f.text}`.trim(), run);
            grid.appendChild(el);
        }
        list.appendChild(grid);
        return;
    }
    for (const run of historyRuns) {
        const id     = run.item[1];
        const f      = finishedInfo(run);
        const failed = f.state === "error";
        const el     = document.createElement("div");
        el.style.cssText = `
            background: ${failed ? "#2a1f1f" : "#242424"};
            border: 1px solid ${failed ? "#4a2a2a" : "#3a3a3a"};
            border-left: 3px solid ${stripeColor(groupKey(run.item))};
            border-radius: 5px;
            padding: 6px 10px;
            margin: 3px 0;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            min-height: 58px;
        `;
        el.innerHTML = historyRowHtml(run, info.get(id));
        attachPick(el, run);
        el.querySelector(".qm-load-workflow").addEventListener("click", (e) => {
            e.stopPropagation();
            fullHistoryItem(run).then(loadWorkflowFromItem).catch(err => toast("error", "Couldn't load the run", err.message));
        });
        el.querySelector(".qm-pin-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            togglePin(run).catch(err => toast("error", "Couldn't pin the run", err.message));
        });
        el.querySelector(".qm-requeue-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            requeueRun(run).catch(err => toast("error", "Couldn't queue the run again", err.message));
        });
        el.querySelector(".qm-history-delete").addEventListener("click", (e) => {
            e.stopPropagation();
            deleteHistoryRun(run).catch(err => toast("error", "Couldn't remove the run from the history", err.message));
        });
        attachDetail(el, run.item, info.get(id), renderHistory, `${f.mark} ${f.label} ${f.text}`.trim(), run);
        list.appendChild(el);
    }
}

// ---------------------------------------------------------------------------
// Viewer — outputs full screen, above the panel and the detail card. Images fit the
// screen; pinch or double-tap zooms, a drag pans the zoomed image. A swipe, ‹ › or
// ← → step through the items; Esc, ✕ or a tap beside the image closes.
// ---------------------------------------------------------------------------
const MAX_ZOOM = 5;
const TAP_ZOOM = 2.5;   // a double-tap / double-click switches between 1× and this

// The zoom after a gesture: the image point that was under `from` lands under `to`, at the new
// scale (kept within 1–MAX_ZOOM), panned no further than the zoomed image's edges allow.
// view = { scale, x, y }; points are relative to the screen's centre, fit = the image's size
// at 1×, box = the screen's size.
function zoomView(view, from, to, scale, fit, box) {
    const s   = Math.min(MAX_ZOOM, Math.max(1, scale));
    const pan = (v, size, room) => {
        const max = Math.max(0, (size * s - room) / 2);
        return max ? Math.min(max, Math.max(-max, v)) : 0;
    };
    return { scale: s,
             x: pan(to.x - (from.x - view.x) * s / view.scale, fit.w, box.w),
             y: pan(to.y - (from.y - view.y) * s / view.scale, fit.h, box.h) };
}

// A History run's outputs for the viewer, captioned "<workflow> · ✓ · 14:32"
function viewerItems(run) {
    const f       = finishedInfo(run);
    const caption = [workflowName(run.item) || "Unnamed workflow", f.mark, f.finishedAt && fmtTime(f.finishedAt)].filter(Boolean).join(" · ");
    return outputMedia(run.outputs).map(m => ({ ...m, caption }));
}

// Pinch, double-tap and drag-pan of the image image() returns inside `stage` (null for a video: nothing
// to zoom). A swipe at 1× calls onSwipe(±1), a tap beside the image onClose(). reset() puts the zoom
// (and the image's transform) back when the stage shows something else.
function attachZoom(stage, { image, onSwipe, onClose }) {
    const pointers = new Map();   // pointerId -> point, relative to the stage's centre
    let view    = { scale: 1, x: 0, y: 0 };
    let gesture = null;           // { view, start: pointerId -> point, moved, multi, target }, since a finger last went down or up
    let lastTap = null;           // { time, at } of the last tap on the image, for a double-tap

    const point = e => {
        const r = stage.getBoundingClientRect();
        return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
    };
    const fit   = () => ({ w: image().offsetWidth, h: image().offsetHeight });
    const box   = () => ({ w: stage.clientWidth, h: stage.clientHeight });
    const apply = v => {
        view = v;
        image().style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
    };
    // Two quick taps on the image zoom in, or back out; a tap beside it closes (below, on "click":
    // a touch's click fires after pointerup, at whatever's still there, so closing here rather than
    // in pointerup keeps that click from reaching the element underneath once we're gone)
    const tap = (target, at) => {
        if (target !== image()) return;
        const now = Date.now();
        if (lastTap && now - lastTap.time < 300 && Math.hypot(at.x - lastTap.at.x, at.y - lastTap.at.y) < 30) {
            lastTap = null;
            apply(zoomView(view, at, at, view.scale > 1 ? 1 : TAP_ZOOM, fit(), box()));
        } else {
            lastTap = { time: now, at };
        }
    };
    stage.addEventListener("pointerdown", e => {
        if (e.target.tagName === "VIDEO") return;   // the video's own controls
        stage.setPointerCapture(e.pointerId);
        const first = pointers.size === 0;
        pointers.set(e.pointerId, point(e));
        gesture = { view, start: new Map(pointers), moved: !first && gesture.moved, multi: !first, target: first ? e.target : gesture.target };
    });
    stage.addEventListener("pointermove", e => {
        if (!pointers.has(e.pointerId)) return;
        pointers.set(e.pointerId, point(e));
        const ids  = [...pointers.keys()];
        const from = ids.map(id => gesture.start.get(id));
        const to   = ids.map(id => pointers.get(id));
        if (to.some((p, i) => Math.hypot(p.x - from[i].x, p.y - from[i].y) > 10)) gesture.moved = true;
        if (!image()) return;
        if (to.length > 1) {   // pinch: zoom by how far the fingers spread, around their midpoint
            const mid    = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
            const spread = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
            apply(zoomView(gesture.view, mid(from[0], from[1]), mid(to[0], to[1]),
                gesture.view.scale * spread(to[0], to[1]) / spread(from[0], from[1]), fit(), box()));
        } else if (gesture.view.scale > 1) {
            apply(zoomView(gesture.view, from[0], to[0], gesture.view.scale, fit(), box()));
        }
    });
    const lift = e => {
        if (!pointers.has(e.pointerId)) return;
        const start = gesture.start.get(e.pointerId);
        const end   = point(e);
        pointers.delete(e.pointerId);
        if (pointers.size) {   // one finger of a pinch lifted: the other carries on from here
            gesture = { ...gesture, view, start: new Map(pointers) };
            return;
        }
        if (e.type === "pointercancel") return;
        const dx = end.x - start.x, dy = end.y - start.y;
        if (!gesture.moved) tap(gesture.target, end);
        else if (onSwipe && !gesture.multi && view.scale === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) onSwipe(dx < 0 ? 1 : -1);
    };
    stage.addEventListener("pointerup", lift);
    stage.addEventListener("pointercancel", lift);
    stage.addEventListener("click", () => { if (onClose && gesture?.target === stage && !gesture.moved && !gesture.multi) onClose(); });
    return {
        reset() {
            view = { scale: 1, x: 0, y: 0 };
            pointers.clear();
            lastTap = null;
            const img = image();
            if (img) img.style.transform = "";   // an <img> that stays (the live viewer's) keeps its old zoom otherwise
        },
    };
}

// items: [{ url, label, video, caption }], starting at items[index]
function openViewer(items, index) {
    hideDetailCard();
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;z-index:10002;background:#000;display:flex;flex-direction:column;font:13px sans-serif;color:#ddd;";
    const nav = side => `position:absolute;top:50%;${side}:8px;transform:translateY(-50%);background:#0009;border:none;color:#fff;font-size:30px;line-height:1;width:44px;height:64px;border-radius:6px;cursor:pointer;`;
    overlay.innerHTML = `
        <div class="qm-viewer-stage" style="flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none;user-select:none;"></div>
        <button class="qm-viewer-prev" title="Previous (←)" style="${nav("left")}">‹</button>
        <button class="qm-viewer-next" title="Next (→)" style="${nav("right")}">›</button>
        <button class="qm-viewer-close" title="Close (Esc)" style="position:absolute;top:8px;right:8px;background:#0009;border:none;color:#fff;font-size:20px;width:40px;height:40px;border-radius:6px;cursor:pointer;">✕</button>
        <div style="display:flex;align-items:center;gap:10px;padding:8px 16px;background:#111;">
            <span class="qm-viewer-count" style="color:#888;flex-shrink:0;"></span>
            <span class="qm-viewer-caption" style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></span>
            <a class="qm-viewer-download" style="max-width:45%;color:#7b9cfa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></a>
        </div>`;
    const stage    = overlay.querySelector(".qm-viewer-stage");
    const prev     = overlay.querySelector(".qm-viewer-prev");
    const next     = overlay.querySelector(".qm-viewer-next");
    const download = overlay.querySelector(".qm-viewer-download");
    let img = null;   // the image shown; null for a video

    const show = i => {
        if (i < 0 || i >= items.length) return;
        index = i;
        const item = items[i];
        stage.innerHTML = item.video
            ? `<video src="${item.url}" controls autoplay loop muted playsinline style="max-width:100%;max-height:100%;"></video>`
            : `<img src="${item.url}" alt="${esc(item.label)}" draggable="false" style="max-width:100%;max-height:100%;" onerror="this.style.display='none'">`;
        img = item.video ? null : stage.querySelector("img");
        zoom.reset();
        overlay.querySelector(".qm-viewer-count").textContent   = `${i + 1} / ${items.length}`;
        overlay.querySelector(".qm-viewer-caption").textContent = item.caption;
        download.href         = item.url;
        download.download     = item.label;
        download.textContent  = `⬇ ${item.label}`;
        prev.style.visibility = i > 0 ? "visible" : "hidden";
        next.style.visibility = i < items.length - 1 ? "visible" : "hidden";
    };
    // On window: the viewer opens over the compare view, which listens on document, and Esc must close only the viewer
    const onKey = e => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (!step && e.key !== "Escape") return;
        e.stopPropagation();
        e.preventDefault();
        if (step) show(index + step);
        else close();
    };
    const close = () => {
        overlay.remove();
        window.removeEventListener("keydown", onKey, true);
    };

    const zoom = attachZoom(stage, { image: () => img, onSwipe: step => show(index + step), onClose: close });
    prev.addEventListener("click", () => show(index - 1));
    next.addEventListener("click", () => show(index + 1));
    overlay.querySelector(".qm-viewer-close").addEventListener("click", close);
    window.addEventListener("keydown", onKey, true);
    document.body.appendChild(flashTaps(overlay));
    show(index);
}

// ---------------------------------------------------------------------------
// Live viewer — the stage's preview full screen, above the panel and the detail card, with the
// viewer's zoom. It keeps updating with live frames; when its run ends it stays on the last one
// and says how the run ended, and a run that starts meanwhile takes it over. ✕ or Esc closes it.
// It polls the queue itself while open, so it also works with the panel closed.
// ---------------------------------------------------------------------------
const END_LOOKUPS = 3;   // tries at a finished run's status, 1 s apart: the history records it just after the queue lets go of the run

// A run's label once it has ended; status: "success", "interrupted" or "error"
const endLabel = status => STATUS_MARKS[status]?.label ?? "Ended";

// What the viewer's run becomes after a queue answer: the run that took over, the same run now ended,
// or null for no change. run = { runId, ended }; running = the queue entry or null.
function viewerRunStep(run, running) {
    if (running && running[1] !== run.runId) return { runId: running[1], ended: false };
    if (!running && !run.ended) return { runId: run.runId, ended: true };
    return null;
}

// How a run ended ("success", "interrupted", "error"), from the history; undefined if it never shows up there
async function runEndState(promptId) {
    for (let i = 0; i < END_LOOKUPS; i++) {
        if (i) await new Promise(r => setTimeout(r, 1000));
        try {
            const res = await api.fetchApi(`/queue_workbench/history/${encodeURIComponent(promptId)}`);
            if (res.ok) return runResult((await res.json()).run.status).state;
        } catch (e) { /* offline: ask again */ }
    }
}

// An <img>'s picture as an object URL of its own. The stage keeps showing its last frame after
// stopAnimation() has revoked the frame's URL, so that src can't be handed to another <img>.
function copyFrame(img) {
    const canvas  = document.createElement("canvas");
    canvas.width  = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    return new Promise(resolve => canvas.toBlob(blob => resolve(blob && URL.createObjectURL(blob))));
}

function openLiveViewer() {
    if (liveViewer) return;
    let run         = { runId: document.getElementById("qm-live-stage")?.dataset.promptId || null, ended: false };   // the stage's run; render() finds out whether it still runs
    let item        = stageItem?.[1] === run.runId ? stageItem : null;
    let outcome;                  // how the ended run ended, once the history has said
    let copy        = null;       // the object URL of the stage's frame copied in, until a live frame replaces it
    let copyPending = false;      // the stage's frame is being copied; any frame shown meanwhile is newer
    let closed      = false;
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;z-index:10002;background:#000;display:flex;flex-direction:column;font:13px sans-serif;color:#ddd;";
    overlay.innerHTML = `
        <div class="qm-live-pane" style="flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none;user-select:none;">
            <div class="qm-live-wait" style="color:#777;">waiting for preview…</div>
            <img class="qm-live-img" alt="" draggable="false" style="display:none;max-width:100%;max-height:100%;">
        </div>
        <button class="qm-live-close" title="Close (Esc)" style="position:absolute;top:8px;right:8px;background:#0009;border:none;color:#fff;font-size:20px;width:40px;height:40px;border-radius:6px;cursor:pointer;">✕</button>
        <div style="flex-shrink:0;display:flex;flex-direction:column;gap:8px;padding:10px 16px calc(10px + env(safe-area-inset-bottom));background:#111;">
            <div class="qm-live-title" style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
            ${stageProgressHtml("")}
            <button class="qm-live-stop" style="${STAGE_STOP}width:100%;padding:14px;font-size:16px;">Interrupt</button>
        </div>`;
    const pane     = overlay.querySelector(".qm-live-pane");
    const wait     = overlay.querySelector(".qm-live-wait");
    const frameImg = overlay.querySelector(".qm-live-img");
    const title    = overlay.querySelector(".qm-live-title");
    const stop     = overlay.querySelector(".qm-live-stop");
    const progress = overlay.querySelector(".qm-stage-progress");

    const showFrame = (url, isCopy) => {
        copyPending = false;
        if (copy && copy !== url) URL.revokeObjectURL(copy);
        copy = isCopy ? url : null;
        if (url) frameImg.src = url;
        else frameImg.removeAttribute("src");
        frameImg.style.display = url ? "block" : "none";
        wait.style.display     = url ? "none" : "flex";
    };
    const paint = running => {
        const name = item && workflowName(item);
        title.textContent = `● ${run.ended ? endLabel(outcome) : "Live"} · ${shortId(run.runId)}${name ? ` · ${name}` : ""}`;
        title.style.color = run.ended ? (STATUS_MARKS[outcome]?.color ?? "#888") : "#c9b8ff";
        paintStop(stop, run.runId, run.ended);
        showProgress(progress, running ? runningProgress(estimates, running) : null);
    };
    const render = () => {
        const running = (queueData.queue_running || [])[0] || null;
        const step    = viewerRunStep(run, running);
        if (step) {
            run     = step;
            outcome = undefined;
            if (step.ended) {
                runEndState(step.runId).then(state => {
                    if (closed || run.runId !== step.runId) return;   // gone, or another run took over
                    outcome = state;
                    paint(null);
                });
            } else {
                showFrame(null);   // the new run starts on the placeholder, unzoomed
                zoom.reset();
            }
        }
        if (running && running[1] === run.runId) item = running;
        paint(running);
    };
    const onKey = e => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        e.preventDefault();
        close();
    };
    const close = () => {
        closed = true;
        overlay.remove();
        window.removeEventListener("keydown", onKey, true);
        if (copy) URL.revokeObjectURL(copy);
        liveViewer     = null;
        liveViewerOpen = false;
        if (!panelOpen) stopPolling();
    };

    const zoom = attachZoom(pane, { image: () => frameImg });
    stop.addEventListener("click", () => window._qmInterrupt(run.runId));
    overlay.querySelector(".qm-live-close").addEventListener("click", close);
    window.addEventListener("keydown", onKey, true);
    document.body.appendChild(flashTaps(overlay));

    // The stage's current frame goes in until the next live one; a run that has just ended has no more
    const shown = document.getElementById("qm-stage-img");
    copyPending = !!(shown?.complete && shown.naturalWidth);
    liveViewer     = { frame: url => showFrame(url, false), render };
    liveViewerOpen = true;
    startPolling();
    if (isGenerating) startPreviewPolling(0);
    render();
    if (copyPending) {
        copyFrame(shown).then(url => {
            if (url && copyPending && !closed) showFrame(url, true);
            else if (url) URL.revokeObjectURL(url);
        });
    }
}

// ---------------------------------------------------------------------------
// Compare two finished runs — outputs side by side, the settings that differ and a
// word diff of the prompts. ⇄ Compare… in a detail card starts pick mode: the next
// tap on a row or tile picks the second run.
// ---------------------------------------------------------------------------
let comparePick = null;   // the run ⇄ Compare… was pressed on, while waiting for the second one

const onComparePickKey = e => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    leaveComparePick();
    renderHistory();
};

function startComparePick(run) {
    comparePick = run;
    expandedId  = null;   // fold the open detail away: the list is for picking now
    hideDetailCard();
    document.addEventListener("keydown", onComparePickKey, true);
    const f      = finishedInfo(run);
    const banner = document.getElementById("qm-compare-pick");
    banner.innerHTML = `
        <span style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Tap a run to compare with ${esc(workflowName(run.item) || "Unnamed workflow")}${f.finishedAt ? ` · ${fmtTime(f.finishedAt)}` : ""}</span>
        <button class="qm-compare-cancel" style="${BTN}padding:2px 10px;">Cancel</button>`;
    banner.querySelector(".qm-compare-cancel").addEventListener("click", () => { leaveComparePick(); renderHistory(); });
    banner.style.display = "flex";
    renderHistory();
}

// Ends pick mode; the caller re-renders the list
function leaveComparePick() {
    comparePick = null;
    document.removeEventListener("keydown", onComparePickKey, true);
    document.getElementById("qm-compare-pick").style.display = "none";
}

// The tap that ends pick mode: the comparison, or nothing when it's the picked run itself
function pickCompare(run) {
    const first = comparePick;
    leaveComparePick();
    renderHistory();
    if (first.item[1] !== run.item[1]) openCompare(first, run);
}

// In pick mode a tap anywhere on a row or tile, its buttons included, picks that run instead
// of expanding it or opening the viewer
function attachPick(el, run) {
    if (!comparePick) return;
    el.style.cursor = "copy";
    el.addEventListener("click", e => {
        e.stopImmediatePropagation();
        e.preventDefault();
        pickCompare(run);
    }, true);
}

// "vs previous": the newest loaded run of the same workflow that is older than run. None for
// runs without a workflow identity (prompts queued by scripts would all match each other).
function previousRun(run, runs) {
    const key = groupKey(run.item);
    return key == null ? undefined : runs.find(r => r.id < run.id && groupKey(r.item) === key);
}

// Word diff of two prompts: [{ op: "same" | "del" | "add", text }], neighbours of one op merged.
// Tokens are words with their trailing whitespace. The common start and end are cut off first;
// the middle gets an LCS, or, past WORD_DIFF_CELLS word pairs, one del and one add.
const WORD_DIFF_CELLS = 4_000_000;

function wordDiff(a, b) {
    const ta = a.match(/\S+\s*|\s+/g) || [];
    const tb = b.match(/\S+\s*|\s+/g) || [];
    let start = 0, endA = ta.length, endB = tb.length;
    while (start < endA && start < endB && ta[start] === tb[start]) start++;
    while (endA > start && endB > start && ta[endA - 1] === tb[endB - 1]) { endA--; endB--; }
    const out  = [];
    const push = (op, text) => {
        if (out.at(-1)?.op === op) out.at(-1).text += text;
        else if (text) out.push({ op, text });
    };
    push("same", ta.slice(0, start).join(""));
    const ma = ta.slice(start, endA), mb = tb.slice(start, endB);
    const n = ma.length, m = mb.length;
    if (n * m > WORD_DIFF_CELLS) {
        push("del", ma.join(""));
        push("add", mb.join(""));
    } else {
        // lcs[i * (m + 1) + j] = LCS length of ma[i..] and mb[j..]; at most min(n, m) <= 2000, so 16 bits do
        const lcs = new Uint16Array((n + 1) * (m + 1));
        for (let i = n - 1; i >= 0; i--) {
            for (let j = m - 1; j >= 0; j--) {
                lcs[i * (m + 1) + j] = ma[i] === mb[j] ? lcs[(i + 1) * (m + 1) + j + 1] + 1
                    : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1]);
            }
        }
        let i = 0, j = 0;
        while (i < n || j < m) {
            if (i < n && j < m && ma[i] === mb[j]) { push("same", ma[i++]); j++; }
            else if (j === m || (i < n && lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1])) push("del", ma[i++]);
            else push("add", mb[j++]);
        }
    }
    push("same", ta.slice(endA).join(""));
    return out;
}

// The settings that tell two runs apart: { rows: [{ cat, onlyA, onlyB }], same }. Per chip
// category (settingChips) the chips only A has and only B has, then a "seeds" row if the
// seeds differ; same = the number of chips both have.
function settingsDiff(promptA, promptB) {
    const ca  = settingChips(promptA), cb = settingChips(promptB);
    const has = (chips, c) => chips.some(o => o.cat === c.cat && o.text === c.text);
    const rows = CATEGORY_ORDER.map(cat => ({
        cat,
        onlyA: ca.filter(c => c.cat === cat && !has(cb, c)).map(c => c.text),
        onlyB: cb.filter(c => c.cat === cat && !has(ca, c)).map(c => c.text),
    })).filter(r => r.onlyA.length || r.onlyB.length);
    const sa = seedValues(promptA), sb = seedValues(promptB);
    const seeds = { cat: "seeds", onlyA: sa.filter(s => !sb.includes(s)).map(String), onlyB: sb.filter(s => !sa.includes(s)).map(String) };
    if (seeds.onlyA.length || seeds.onlyB.length) rows.push(seeds);
    return { rows, same: ca.filter(c => has(cb, c)).length };
}

// The comparison of a, the older run (left, or on top on narrow screens), with b
function compareHtml(a, b) {
    const pair   = (left, right) => `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:8px 12px;margin-top:6px;">${left}${right}</div>`;
    const title  = text => `<div style="margin-top:18px;font-size:11px;color:#8a8a8a;text-transform:uppercase;letter-spacing:0.05em;">${text}</div>`;
    const quiet  = text => `<div style="margin-top:6px;color:#777;">${text}</div>`;
    const header = (run, side) => {
        const f = finishedInfo(run);
        return `<div style="min-width:0;">
            <div style="font-size:11px;color:#777;">${side}</div>
            <div style="font-size:14px;font-weight:600;color:#e6e6e6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(workflowName(run.item) || "Unnamed workflow")}</div>
            <div style="font-size:12px;color:#9a9a9a;"><span style="color:${f.color};">${f.mark}</span> ${esc(f.text)} · <span style="font-family:monospace;">${esc(shortId(run.item[1]))}</span></div>
        </div>`;
    };
    // The first output (tap: the viewer over all of them), +N more
    const output = (run, side) => {
        const media = outputMedia(run.outputs);
        if (!media.length) return `<div style="display:flex;align-items:center;justify-content:center;height:120px;background:#141414;border-radius:4px;color:#555;">No output</div>`;
        return `<div style="min-width:0;">
            <div data-side="${side}" data-index="0" style="cursor:zoom-in;">${mediaHtml(media[0], "display:block;width:100%;max-height:min(50vh,420px);object-fit:contain;background:#111;border-radius:4px;")}</div>
            ${media.length > 1 ? `<span data-side="${side}" data-index="1" style="display:inline-block;margin-top:4px;color:#7b9cfa;cursor:pointer;">+${media.length - 1} more</span>` : ""}
        </div>`;
    };
    const diff     = settingsDiff(a.item[2], b.item[2]);
    const values   = (cat, texts) => texts.length
        ? texts.map(text => cat === "seeds" ? `<span style="font-family:monospace;font-size:11px;color:#cfcfcf;">${esc(text)}</span>` : chipHtml({ cat, text, diff: true }, 420, 11)).join("")
        : `<span style="color:#555;">—</span>`;
    const settings = diff.rows.map(r => {
        const look = r.cat === "seeds" ? { label: "Seeds", color: "#8a8a8a" } : CATEGORIES[r.cat];
        return `<div style="display:grid;grid-template-columns:64px 1fr;gap:8px;align-items:baseline;margin-top:6px;">
            <span style="color:${look.color};font-size:11px;">${look.label}</span>
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0;">${values(r.cat, r.onlyA)}<span style="color:#777;">→</span>${values(r.cat, r.onlyB)}</div>
        </div>`;
    }).join("");
    // Prompts matched by node and input: identical ones folded, one-sided ones whole, the rest as a
    // word diff (removed words struck out on the older side, added ones green on the newer)
    const textsA = promptTexts(a.item[2]), textsB = promptTexts(b.item[2]);
    const box    = html => `<div style="max-height:260px;overflow-y:auto;background:#141414;border:1px solid #333;border-radius:4px;padding:8px 10px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;user-select:text;cursor:text;color:#cfcfcf;">${html}</div>`;
    const label  = text => `<div style="margin-top:12px;font-size:11px;color:#8a8a8a;">${text}</div>`;
    const prompts = [...new Set([...textsA, ...textsB].map(t => t.key))].map(key => {
        const ta = textsA.find(t => t.key === key), tb = textsB.find(t => t.key === key);
        const name = esc((ta || tb).label);
        if (!ta || !tb) return label(`${name} — only in the ${ta ? "older" : "newer"} run`) + box(esc((ta || tb).text));
        if (ta.text === tb.text) return `<details style="margin-top:12px;"><summary style="font-size:11px;color:#8a8a8a;cursor:pointer;">${name} — identical</summary>${box(esc(ta.text))}</details>`;
        const parts = wordDiff(ta.text, tb.text);
        const side  = (op, tag, look) => parts.filter(p => p.op === "same" || p.op === op)
            .map(p => p.op === "same" ? esc(p.text) : `<${tag} style="${look}">${esc(p.text)}</${tag}>`).join("");
        return label(name) + pair(box(side("del", "del", "color:#f88;background:#ff666622;")),
                                  box(side("add", "ins", "color:#7e7;background:#66ff6622;text-decoration:none;")));
    }).join("");
    return `
        ${groupKey(a.item) !== groupKey(b.item) ? `<div style="margin-bottom:10px;padding:6px 10px;border-radius:5px;background:#2a2617;color:#d9b54a;">These runs are from different workflows: settings and prompts are matched by node, so some may not line up.</div>` : ""}
        ${pair(header(a, "Older"), header(b, "Newer"))}
        ${pair(output(a, 0), output(b, 1))}
        ${title("Settings that differ")}
        ${settings || quiet("None")}
        ${quiet(`${diff.same} setting${diff.same === 1 ? "" : "s"} identical`)}
        ${title("Prompts")}
        ${prompts || quiet("None")}`;
}

// Full screen over the panel and the detail card; the viewer opens on top of it
function openCompare(x, y) {
    leaveComparePick();   // harmless when pickCompare already did this; needed for ⇄ vs previous
    renderHistory();
    const [a, b] = x.id < y.id ? [x, y] : [y, x];
    hideDetailCard();
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;z-index:10001;overflow-y:auto;background:#1a1a1a;font:12px sans-serif;color:#bbb;";
    overlay.innerHTML = `
        <div style="position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;padding:10px 16px;background:#252525;border-bottom:1px solid #444;">
            <span style="font-weight:600;font-size:14px;color:#e6e6e6;">Compare runs</span>
            <button class="qm-compare-close" title="Close (Esc)" style="background:none;border:none;color:#aaa;font-size:18px;cursor:pointer;">✕</button>
        </div>
        <div style="max-width:1100px;margin:0 auto;padding:12px 16px 24px;">${compareHtml(a, b)}</div>`;
    const onKey = e => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        close();
    };
    const close = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKey, true);
    };
    overlay.querySelector(".qm-compare-close").addEventListener("click", close);
    overlay.querySelectorAll("[data-side]").forEach(el =>
        el.addEventListener("click", () => openViewer(viewerItems([a, b][el.dataset.side]), +el.dataset.index)));
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(flashTaps(overlay));
}

// ---------------------------------------------------------------------------
// Drag-and-drop
// ---------------------------------------------------------------------------
let dragSrcId    = null; // prompt_id of the row being dragged (mouse)
let movedId      = null; // prompt_id of the dropped row, flashed once the server's new order lands

// prompt_id -> layout top of each pending row (offsetTop ignores the list's scroll position)
function rowTops(list) {
    return new Map([...list.querySelectorAll("[data-prompt-id]")].map(el => [el.dataset.promptId, el.offsetTop]));
}

// Rows that changed slots: prompt_id -> how far (px) the row starts from its new place
function slotShifts(before, after) {
    const shifts = new Map();
    for (const [id, top] of after) {
        if (before.has(id) && before.get(id) !== top) shifts.set(id, before.get(id) - top);
    }
    return shifts;
}

// After a re-render, rows that changed slots slide from their old place (FLIP), and the
// row just dropped flashes, so a reorder is visible at a glance
function slideMovedRows(list, before) {
    const shifts = slotShifts(before, rowTops(list));
    const still  = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const el of list.querySelectorAll("[data-prompt-id]")) {
        const dy = shifts.get(el.dataset.promptId);
        if (!dy) continue;
        if (!still) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 200, easing: "ease-out" });
        if (el.dataset.promptId === movedId) {
            el.animate([{ backgroundColor: "#3a2f6a", boxShadow: "0 0 0 2px #7b5cfa" }, { backgroundColor: "#242424", boxShadow: "0 0 0 2px #7b5cfa00" }],
                { duration: 700, easing: "ease-out" });
        }
    }
}

// Pending order (prompt ids) after moving `movedId` onto `targetId`'s slot ("top" = first),
// or null when nothing moves (dropped on itself, already first, or either run already started)
function reorderedIds(ids, movedId, targetId) {
    const from = ids.indexOf(movedId);
    const to   = targetId === "top" ? 0 : ids.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return null;
    const order = [...ids];
    order.splice(to, 0, order.splice(from, 1)[0]);
    return order;
}

// Mouse drop, touch drop and Move to top all end here. Positions come from the queue as it
// is now (a run may have started since the drag began), not from the indexes rendered then.
async function moveRun(promptId, targetId) {
    queueData   = await fetchQueue();
    const pending = pendingSorted();
    const order   = reorderedIds(pending.map(it => it[1]), promptId, targetId);
    if (!order) { renderQueue(); return; }   // nothing moved: still re-render (e.g. an inline detail that was left open)
    movedId = promptId;
    try {
        if (canEdit) {
            // Renumber in place: prompt IDs (and any open edit tab's link to its run) stay intact
            await api.fetchApi("/queue_workbench/reorder", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ prompt_ids: order }),
            });
        } else {
            const byId = new Map(pending.map(it => [it[1], it]));
            await reorderQueue(order.map(id => byId.get(id)));
        }
        await refreshQueue();
    } finally {
        movedId = null;
    }
}

let dropTarget = null; // { el, anim }: the row a drop would move the dragged run to, highlighted red

function markDropTarget(el) {
    if ((dropTarget?.el ?? null) === el) return;
    dropTarget?.anim.cancel();
    dropTarget = el && { el, anim: el.animate({ backgroundColor: "#4a1f24", boxShadow: "0 0 0 2px #e05260" }, { duration: 120, fill: "forwards" }) };
}

// dragover keeps firing while the cursor is over a row's children (dragenter/dragleave pairs
// don't), so the highlight can't flicker. Nothing is red over the dragged row or off the list.
function trackDropTarget(e) {
    const row = e.target.closest?.("#qm-pending [data-prompt-id]");
    markDropTarget(row && row.dataset.promptId !== dragSrcId ? row : null);
}

function onDragStart(e) {
    dragSrcId = e.currentTarget.dataset.promptId;
    e.currentTarget.style.opacity = "0.4";
    e.dataTransfer.effectAllowed = "move";
    document.addEventListener("dragover", trackDropTarget);
}

function onDragEnd(e) {
    e.currentTarget.style.opacity = "1";
    document.removeEventListener("dragover", trackDropTarget);
    markDropTarget(null);
    dragSrcId = null;
}

function onDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
}

async function onDrop(e) {
    e.preventDefault();
    const dragged = dragSrcId;
    dragSrcId = null;
    if (dragged) await moveRun(dragged, e.currentTarget.dataset.promptId).catch(console.error);
}

// ---------------------------------------------------------------------------
// Touch drag — touch browsers don't fire HTML5 drag events, so on phones a long press on
// the ⠿ handle starts a pointer drag with the same red target, move, slide and flash
// ---------------------------------------------------------------------------
const LONG_PRESS_MS = 300;
let touchDrag = null; // { el, id, pointerId, x, y, startY, startScroll, maxScroll, active, armed, timer, raf }

function onHandlePointerDown(e) {
    if (e.pointerType !== "touch" || touchDrag) return;
    const el   = e.currentTarget.closest("[data-prompt-id]");
    const list = document.getElementById("qm-queue-view");   // what scrolls
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.addEventListener("pointermove", onHandlePointerMove);
    e.currentTarget.addEventListener("pointerup", onHandlePointerUp);
    e.currentTarget.addEventListener("pointercancel", onHandlePointerCancel);
    touchDrag = { el, handle: e.currentTarget, id: el.dataset.promptId, pointerId: e.pointerId, x: e.clientX, y: e.clientY,
        startY: e.clientY, startScroll: list.scrollTop, active: false, armed: false, raf: null,
        timer: setTimeout(startTouchDrag, LONG_PRESS_MS) };
}

function startTouchDrag() {
    touchDrag.active = true;
    // The dragged row's own translateY grows the list's scrollHeight, so the real limit has to be
    // captured now, before any transform is applied, or auto-scroll would chase a moving target
    const list = document.getElementById("qm-queue-view");   // what scrolls
    touchDrag.maxScroll = list.scrollHeight - list.clientHeight;
    navigator.vibrate?.(10);
    // Click-through so elementFromPoint finds the row underneath; pointer capture keeps the events coming
    Object.assign(touchDrag.el.style, { opacity: "0.6", pointerEvents: "none", position: "relative", zIndex: "1" });
    touchDrag.raf = requestAnimationFrame(autoScrollTouchDrag);
}

// Keep the dragged row under the finger (also while the list auto-scrolls) and mark the target
function placeTouchDrag() {
    const list = document.getElementById("qm-queue-view");   // what scrolls
    touchDrag.el.style.transform = `translateY(${touchDrag.y - touchDrag.startY + list.scrollTop - touchDrag.startScroll}px)`;
    const row = document.elementFromPoint(touchDrag.x, touchDrag.y)?.closest("#qm-pending [data-prompt-id]");
    markDropTarget(row && row !== touchDrag.el ? row : null);
}

function onHandlePointerMove(e) {
    if (!touchDrag || e.pointerId !== touchDrag.pointerId) return;
    touchDrag.x = e.clientX;
    touchDrag.y = e.clientY;
    if (touchDrag.active) {
        // Auto-scroll only once the finger has actually moved: holding still right after the long
        // press fires on a row flush with the list's top/bottom edge must not start scrolling (and
        // so must not reorder on release) just because the handle happens to sit in the scroll zone
        if (!touchDrag.armed && Math.abs(e.clientY - touchDrag.startY) > 8) touchDrag.armed = true;
        placeTouchDrag();
    }
    else if (Math.abs(e.clientY - touchDrag.startY) > 8) endTouchDrag();   // moved before the long press: not a drag
}

function autoScrollTouchDrag() {
    if (!touchDrag?.active) return;
    const list = document.getElementById("qm-queue-view");   // what scrolls
    const box  = list.getBoundingClientRect();
    const step = !touchDrag.armed ? 0 : touchDrag.y < box.top + 40 ? -8 : touchDrag.y > box.bottom - 40 ? 8 : 0;
    if (step) {
        // Clamp to the real max: the dragged row's transform must never be read back as extra scroll room
        const next = Math.max(0, Math.min(touchDrag.maxScroll, list.scrollTop + step));
        if (next !== list.scrollTop) {
            list.scrollTop = next;
            placeTouchDrag();
        }
    }
    touchDrag.raf = requestAnimationFrame(autoScrollTouchDrag);
}

function onHandlePointerUp(e) {
    if (!touchDrag || e.pointerId !== touchDrag.pointerId) return;
    const { id, active } = touchDrag;
    const target = dropTarget?.el.dataset.promptId;
    endTouchDrag();
    if (active && target) moveRun(id, target).catch(console.error);
}

function onHandlePointerCancel(e) {
    if (!touchDrag || e.pointerId !== touchDrag.pointerId) return;   // a second finger's own cancel isn't ours
    endTouchDrag();
}

function endTouchDrag() {
    if (!touchDrag) return;
    const { el, handle, active, timer, raf } = touchDrag;
    touchDrag = null;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    handle.removeEventListener("pointermove", onHandlePointerMove);
    handle.removeEventListener("pointerup", onHandlePointerUp);
    handle.removeEventListener("pointercancel", onHandlePointerCancel);
    Object.assign(el.style, { opacity: "", pointerEvents: "", position: "", zIndex: "", transform: "" });
    markDropTarget(null);
    if (active) {
        // The finger lifting off ends in a click on the row; it must not toggle the detail
        const swallow = ev => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
    }
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------
async function refreshQueue() {
    try {
        // The estimates alongside, so rows and their start times are of the same moment
        const [data] = await Promise.all([fetchQueue(), refreshFreeze(), panelOpen || liveViewerOpen ? refreshEstimates() : null]);
        queueData = data;
        const running = (queueData.queue_running || [])[0] || null;
        if (interrupting?.id !== running?.[1]) interrupting = null;
        if (panelOpen) trackStageRun(running);   // an answer that lands after the panel closed must not start tracking again
        if (running && !isGenerating) {
            isGenerating     = true;
            wsFramesReceived = 0;
            startPreviewPolling();
        } else if (!running && isGenerating) {
            isGenerating = false;
            stopPreviewPolling();
            setTimeout(() => { if (!isGenerating) stopAnimation(); }, 2000);
        }
        followLiveRun(running?.[1]);
        renderQueue();
        if (panelOpen) renderLiveStage();
        liveViewer?.render();
    } catch (e) {
        console.warn("[QueueWorkbench] Failed to fetch queue:", e);
    }
    if (panelOpen && activeTab === "history") refreshHistory();
}

function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(refreshQueue, 2000);
    refreshQueue();
}

function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ---------------------------------------------------------------------------
// Toolbar button
// ---------------------------------------------------------------------------
function togglePanel() {
    panelOpen = !panelOpen;
    const panel = document.getElementById("qm-panel");
    if (panel) {
        panel.style.display = panelOpen ? "flex" : "none";
        if (panelOpen && panel._reposition) panel._reposition();
    }
    if (panelOpen) {
        startPolling();
        if (isGenerating) startPreviewPolling(0);   // a poll that ended while the panel was closed
        refreshSaved();   // refresh the previous-session backlog when opened
        if (activeTab === "history") refreshHistoryWorkflows();
        Promise.all([refreshWorkflowNames(), probeEditSupport()]).then(() => { renderQueue(); renderSaved(); renderHistory(); });
    } else {
        if (!liveViewerOpen) stopPolling();   // an open live viewer keeps following the queue
        resetLiveStage();
        hideDetailCard();
        leaveComparePick();
        renderHistory();
    }
    const btn = document.getElementById("qm-toolbar-btn");
    if (btn) btn.style.background = panelOpen ? "#7b5cfa" : "";
}

function createToolbarButton() {
    const btn = document.createElement("button");
    btn.id    = "qm-toolbar-btn";
    btn.title = "Queue Workbench";
    btn.textContent = "🗂️";
    // Time until the queue is empty (applyEstimates). A child of the button, so every
    // re-insertion below carries it along.
    const badge = document.createElement("span");
    badge.className = "qm-badge";
    badge.style.cssText = "display:none;position:absolute;top:-5px;right:-6px;background:#e3ad54;color:#1a1a1a;" +
        "font:700 9px/13px sans-serif;padding:0 4px;border-radius:7px;white-space:nowrap;pointer-events:none;";
    btn.appendChild(badge);
    toolbarBtn = btn;
    btn.style.cssText = `
        position: relative;
        border: 1px solid #555;
        border-radius: 5px;
        color: #ddd;
        font-size: 16px;
        padding: 3px 8px;
        cursor: pointer;
        margin: 0 4px;
        transition: background 0.15s;
        background: #1a1a1a;
        width: auto;
        flex-shrink: 0;
        align-self: center;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: unset;
        max-width: unset;
    `;
    btn.onmouseenter = () => { if (!panelOpen) btn.style.background = "#333"; };
    btn.onmouseleave = () => { if (!panelOpen) btn.style.background = "#1a1a1a"; };
    btn.onclick = togglePanel;

    const tryInsert = () => {
        if (document.getElementById("qm-toolbar-btn")) return true;

        // Most reliable anchor: the cancel button is a direct sibling of what
        // we want — insert our button right after it
        const cancelBtn = document.querySelector("button[aria-label='Cancel current run']");
        if (cancelBtn?.parentElement) {
            cancelBtn.parentElement.insertBefore(btn, cancelBtn.nextSibling);
            if (document.getElementById("qm-toolbar-btn")) return true;
        }

        // Fallback: inside the queue-button-group flex container
        const queueBtnGroup = document.querySelector(".queue-button-group.flex");
        if (queueBtnGroup) {
            queueBtnGroup.appendChild(btn);
            if (document.getElementById("qm-toolbar-btn")) return true;
        }

        // Last fallback: append to actionbar-container
        const actionbar = document.querySelector(".actionbar-container");
        if (actionbar) {
            actionbar.appendChild(btn);
            if (document.getElementById("qm-toolbar-btn")) return true;
        }

        return false;
    };

    let attempts = 0;
    const retry = setInterval(() => {
        attempts++;
        if (tryInsert() || attempts > 30) {
            clearInterval(retry);
            // Fallback: always-visible fixed button
            if (!document.getElementById("qm-toolbar-btn")) {
                btn.style.cssText = `
                    position: fixed;
                    top: 10px;
                    right: 10px;
                    z-index: 9998;
                    background: #1a1a1a;
                    border: 1px solid #555;
                    border-radius: 5px;
                    color: #ddd;
                    font-size: 16px;
                    padding: 3px 8px;
                    cursor: pointer;
                    width: auto;
                    display: inline-flex;
                    align-items: center;
                `;
                document.body.appendChild(btn);
            }

            // MutationObserver — re-inject button if DOM changes remove it
            // (e.g. side panel toggle re-renders the actionbar)
            const observer = new MutationObserver(() => {
                if (!document.getElementById("qm-toolbar-btn")) {
                    // Button was removed — retry insertion up to 10 times
                    // but never fall through to the fixed-position fallback
                    let retries = 0;
                    const reinsert = setInterval(() => {
                        retries++;
                        const cancelBtn = document.querySelector("button[aria-label='Cancel current run']");
                        if (cancelBtn?.parentElement) {
                            cancelBtn.parentElement.insertBefore(btn, cancelBtn.nextSibling);
                        }
                        if (document.getElementById("qm-toolbar-btn") || retries > 10) {
                            clearInterval(reinsert);
                        }
                    }, 100);
                }
            });
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }, 300);
}

// ---------------------------------------------------------------------------
// Live preview — open a second independent WebSocket connection
// This gives us raw binary frames without touching the frontend's own socket.
// The new ComfyUI frontend processes binary messages internally before
// dispatching them, so tapping api.socket doesn't work reliably.
// A second connection is clean, isolated, and guaranteed not to interfere.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Live preview — tap into ComfyUI's existing WebSocket via message listener
// Preview frames are only sent to the client that submitted the job.
// api.clientId is that client — we attach a passive listener to api.socket.
// We wait until the socket exists and is open before attaching.
// ---------------------------------------------------------------------------
let previewListenerAttached = false;

// Animation state
let frameBuffer      = [];   // frames being collected for the current step
let animFrames       = [];   // frames currently being animated
let animIndex        = 0;
let animTimer        = null;
let frameGapTimer    = null; // detects end of a burst
const ANIM_FPS       = 12;
const BURST_GAP_MS   = 200; // ms silence = new step starting
const MAX_BUFFER     = 50;  // trigger animation if buffer hits this size

// The frames go to the stage and the viewer, so there is nothing to paint while neither is open
const framesWanted = () => panelOpen || liveViewerOpen;

// keepPlace: newer frames of the step that is animating, so it goes on from the frame it is at
// instead of starting over (with a poll every 500 ms it would never get past the first few)
function startAnimation(frames, keepPlace = false) {
    if (frames.length === 0) return;

    const wasRunning = !!animTimer;
    const oldFrames  = animFrames;
    animFrames = frames;
    if (!keepPlace) animIndex = 0;

    setTimeout(() => { oldFrames.forEach(u => URL.revokeObjectURL(u)); }, 3000);

    if (!wasRunning) {
        animTimer = setInterval(() => {
            if (!framesWanted() || animFrames.length === 0) return;   // no preloads into a hidden panel; the tick that finds it open paints again
            const url = animFrames[animIndex % animFrames.length];
            animIndex++;
            if (!document.getElementById("qm-stage-img")) return;
            // Preload before swapping to prevent flash
            const preloader = new Image();
            preloader.onload = () => { if (animTimer) setLiveFrame(url); };
            preloader.src = url;
        }, 1000 / ANIM_FPS);
    }

    // Apply immediately in case panel is already open; a running animation shows the next frame on its own
    if (framesWanted() && !(keepPlace && wasRunning)) setLiveFrame(animFrames[animIndex % animFrames.length]);
}

function stopAnimation() {
    if (animTimer) { clearInterval(animTimer); animTimer = null; }
    if (frameGapTimer) { clearTimeout(frameGapTimer); frameGapTimer = null; }
    animFrames.forEach(u => URL.revokeObjectURL(u));
    animFrames  = [];
    frameBuffer = [];
    animIndex   = 0;
    // While the stage shows the run (or its grace period) the last frame stays; otherwise it would greet the next run
    if (document.getElementById("qm-live-stage")?.style.display === "none") setLiveFrame(null);
}

function handlePreviewMessage(event) {
    if (event.data instanceof ArrayBuffer) {
        processPreviewBuffer(event.data);
    } else if (event.data instanceof Blob) {
        const reader = new FileReader();
        reader.onload = () => {
            processPreviewBuffer(reader.result);
        };
        reader.onerror = (e) => console.error("[QueueWorkbench] FileReader error:", e);
        reader.readAsArrayBuffer(event.data);
    }
}

function imageMimeAt(bytes, i) {
    if (bytes[i] === 0xFF && bytes[i + 1] === 0xD8) return "image/jpeg";
    if (bytes[i] === 0x89 && bytes[i + 1] === 0x50) return "image/png";
    return null;
}

// Where the image starts in a binary preview message, and what it is; null for any other message.
// Types 1 and 2 put a short header in front of it. Type 4 puts JSON metadata there: its length is the
// uint32 at bytes 4-7, and it can run past any fixed scan window.
function previewImage(buf) {
    if (buf.byteLength < 8) return null;
    const bytes = new Uint8Array(buf);
    const view  = new DataView(buf);
    const type  = view.getInt32(0);
    if (type === 1 || type === 2) {
        for (let i = 0; i < Math.min(64, bytes.length - 1); i++) {
            const mime = imageMimeAt(bytes, i);
            if (mime) return { offset: i, mime };
        }
    } else if (type === 4) {
        const offset = 8 + view.getUint32(4);
        if (offset >= bytes.length) return null;
        let mime;
        try { mime = JSON.parse(new TextDecoder().decode(bytes.subarray(8, offset))).image_type; } catch { /* the image names its own type */ }
        mime = mime || imageMimeAt(bytes, offset);
        if (mime) return { offset, mime };
    }
    return null;
}

function processPreviewBuffer(buf) {
    const image = previewImage(buf);
    if (!image) return;

    wsFramesReceived++;

    const blob = new Blob([buf.slice(image.offset)], { type: image.mime });
    const url  = URL.createObjectURL(blob);

    // Core sends one frame per sampler step (type 4, with metadata): each is a step of its own and
    // shows at once. Steps faster than BURST_GAP_MS would otherwise pile up into one "burst".
    if (new DataView(buf).getInt32(0) === 4) {
        if (frameGapTimer) { clearTimeout(frameGapTimer); frameGapTimer = null; }
        frameBuffer.forEach(u => URL.revokeObjectURL(u));
        frameBuffer = [];
        startAnimation([url]);
        return;
    }

    frameBuffer.push(url);

    // Safety valve — trigger animation immediately if buffer gets too large
    // This handles cases where frames arrive faster than BURST_GAP_MS continuously
    if (frameBuffer.length >= MAX_BUFFER) {
        if (frameGapTimer) { clearTimeout(frameGapTimer); frameGapTimer = null; }
        startAnimation([...frameBuffer]);
        frameBuffer = [];
        return;
    }

    if (frameGapTimer) clearTimeout(frameGapTimer);
    frameGapTimer = setTimeout(() => {
        if (frameBuffer.length > 0) {
            startAnimation([...frameBuffer]);
            frameBuffer = [];
        }
    }, BURST_GAP_MS);
}

function connectPreviewSocket() {
    if (previewListenerAttached) return;

    // Poll until api.socket exists and is open
    const waitForSocket = setInterval(() => {
        const socket = api.socket;
        if (!socket) return;
        if (socket.readyState !== WebSocket.OPEN) return;

        socket.addEventListener("message", handlePreviewMessage);
        previewListenerAttached = true;
        clearInterval(waitForSocket);
    }, 200);
}

function disconnectPreviewSocket() {
    if (api.socket) {
        api.socket.removeEventListener("message", handlePreviewMessage);
    }
    previewListenerAttached = false;
    stopAnimation();
}

// The run the live frames belong to. A run that follows another starts the stage and the viewer on
// the placeholder: the frames, the animation and the frames poll of the run before must not go on
// under its header. Noticed by the queue poll (any page), execution_start (the queuing page) and
// progress (also every page that gets the WS frames of a run queued without a client_id).
let liveRunId     = null;
let liveRunBefore = null;   // a queue answer fetched just before the WS named the next run still names this one

function followLiveRun(promptId) {
    if (!promptId || promptId === liveRunId || promptId === liveRunBefore) return;
    const before  = liveRunId;
    liveRunBefore = before;
    liveRunId     = promptId;
    // Nothing to start over on the first run a page sees: WS frames come with progress events, which
    // would have named an earlier run, and polled frames are the server's current run's
    if (before === null) return;
    stopAnimation();
    setLiveFrame(null);
    wsFramesReceived = 0;    // the WS frames that stopped this page polling were the run before's
    stopPreviewPolling();    // forgets the last version too
    if (isGenerating) startPreviewPolling(0);
}

api.addEventListener("execution_start", ({ detail }) => {
    isGenerating = true;
    wsFramesReceived = 0;
    followLiveRun(detail?.prompt_id);
    startPreviewPolling();
});

api.addEventListener("progress", ({ detail }) => followLiveRun(detail?.prompt_id));

// A finished run (success, error or interrupted) can be a brand-new workflow or just miss the
// active History filter, so the filtered poll in refreshHistory() never sees it; refresh the
// workflow select straight from the event instead of adding another poll.
function historyMightHaveNewWorkflow() {
    if (panelOpen && activeTab === "history") refreshHistoryWorkflows();
}

api.addEventListener("execution_success", () => {
    isGenerating = false;
    stopPreviewPolling();
    setTimeout(() => { if (!isGenerating) stopAnimation(); }, 2000);
    // No /preview/clear: the server starts the frames over with the next run, and a clear from here
    // could take that run's first frames from other devices
    historyMightHaveNewWorkflow();
});

api.addEventListener("execution_interrupted", () => {
    isGenerating = false;
    stopPreviewPolling();
    stopAnimation();
    historyMightHaveNewWorkflow();
});

api.addEventListener("execution_error", historyMightHaveNewWorkflow);

// ---------------------------------------------------------------------------
// Fallback polling — polls server-side preview cache for non-submitting clients
// WebSocket frames animate directly for the submitting client. For all other
// clients, we poll /queue_workbench/frames.
// ---------------------------------------------------------------------------
let wsFramesReceived  = 0;  // count of WS preview frames received this job
let previewPollTimer  = null;
let lastPollUrl       = null;
let lastFrameVersion  = null; // version of the last answer; the next poll asks only for newer frames
let lastFrameStep     = null; // step_id of the last answer
let pollFrameUrls     = [];   // blob URLs for current polled step

function base64ToUrl(b64) {
    const binary = atob(b64);
    const bytes  = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
}

// Frames are only worth fetching while someone is looking at them
function shouldPollFrames({ isGenerating, panelOpen, viewerOpen, hidden }) {
    return isGenerating && (panelOpen || viewerOpen) && !hidden;
}

// The first poll waits a moment, so a submitting client's own WS frames can show up first
function startPreviewPolling(firstDelay = 2000) {
    if (previewPollTimer) return;
    let consecutive404s = 0;

    previewPollTimer = setTimeout(async function poll() {
        const tick = previewPollTimer;
        if (!shouldPollFrames({ isGenerating, panelOpen, viewerOpen: liveViewerOpen, hidden: document.hidden })) {
            previewPollTimer = null;   // started again by opening the panel or viewer, or by the page becoming visible
            return;
        }

        // If WS frames are arriving we're the submitting client — no need to poll
        if (wsFramesReceived > 5) {
            previewPollTimer = null;
            return;
        }

        const interval = consecutive404s > 5 ? 1000 : 500;
        try {
            const since = lastFrameVersion === null ? "" : `since=${lastFrameVersion}&`;
            const res = await fetch(`/queue_workbench/frames?${since}t=${Date.now()}`);
            if (previewPollTimer !== tick) return;   // stopped, or restarted, while the fetch was out
            if (res.ok) {
                consecutive404s = 0;
                if (res.status !== 204) {   // 204: nothing new since that version
                    const data = await res.json();
                    if (previewPollTimer !== tick) return;
                    lastFrameVersion = data.version;
                    const sameStep   = data.step_id === lastFrameStep;
                    lastFrameStep    = data.step_id;

                    // A 200 means the server's version moved on. The server keeps only the newest frames of a
                    // step, so during a long burst step_id and count stay the same while the frames change.
                    if (data.frames?.length > 0) {
                        // Revoke old poll frame URLs
                        pollFrameUrls.forEach(u => URL.revokeObjectURL(u));
                        pollFrameUrls = data.frames.map(b64 => base64ToUrl(b64));

                        startAnimation([...pollFrameUrls], sameStep);
                    }
                }
            } else {
                consecutive404s++;
            }
        } catch (e) {
            console.error("[QueueWorkbench] fetch error:", e);
            consecutive404s++;
        }
        if (previewPollTimer === tick) {   // not stopped, or restarted, while the fetch was out
            previewPollTimer = setTimeout(poll, interval);
        }
    }, firstDelay);
}

function stopPreviewPolling() {
    if (previewPollTimer) { clearTimeout(previewPollTimer); previewPollTimer = null; }
    if (lastPollUrl) { URL.revokeObjectURL(lastPollUrl); lastPollUrl = null; }
    pollFrameUrls.forEach(u => URL.revokeObjectURL(u));
    pollFrameUrls    = [];
    lastFrameVersion = null;
    lastFrameStep    = null;
}

// NOTE: We deliberately do NOT listen to the "status" websocket event here for polling.
// That event fires on every preview frame during generation and is used by
// ComfyUI to stream live diffusion step previews to the canvas. Calling
// refreshQueue() on it causes async contention that breaks the preview stream.
// Polling via setInterval(refreshQueue, 2000) is sufficient.

// Expose interrupt for inline button
window._qmInterrupt = async (promptId) => {
    interrupting = { id: promptId, failed: false };
    paintStops();
    try {
        await interruptRun(promptId);
    } catch (e) {
        console.error("[QueueWorkbench] interrupt failed:", e);
        interrupting = { id: promptId, failed: true };
        paintStops();
    }
    await refreshQueue();
};

// ---------------------------------------------------------------------------
// Register extension
// ---------------------------------------------------------------------------
app.registerExtension({
    name: "ComfyUI.QueueWorkbench",

    async setup() {

        // Stamp the open tab's filename + queue time so the panel can name the item.
        // Copies workflow/extra so the live graph (and its modified flag) stays untouched.
        const queuePrompt = api.queuePrompt.bind(api);
        api.queuePrompt = (number, data, options) => {
            if (data?.workflow) {
                const active  = app.extensionManager?.workflow?.activeWorkflow;
                // A run queued from an edit tab keeps the name of the run it came from
                const session = editSessionFor(active);
                const name    = session ? workflowName(session.item) : active?.filename;
                // qm_name always overwritten: a graph loaded from an output PNG carries its old stamp
                data = { ...data, workflow: { ...data.workflow, extra: {
                    ...data.workflow.extra, qm_name: name, qm_queued_at: Date.now() } } };
            }
            return queuePrompt(number, data, options);
        };

        createPanel();
        createToolbarButton();
        connectPreviewSocket(); // always attach, regardless of panel state
        qmCheckBuild();
        setInterval(renderEditBar, 500);
        // Badge while the panel is closed; while it is open refreshQueue fetches both
        refreshFreeze().then(refreshEstimates);
        setInterval(() => { if (!panelOpen) refreshFreeze().then(refreshEstimates); }, ESTIMATES_CLOSED_MS);
        document.addEventListener("visibilitychange", () => { if (!document.hidden && isGenerating) startPreviewPolling(0); });
        // Leaving the page ends its edits, so the queue goes on (sendBeacon survives the unload)
        window.addEventListener("pagehide", () => {
            for (const s of editSessions.values()) {
                if (s.token) navigator.sendBeacon(api.apiURL("/queue_workbench/freeze"), JSON.stringify({ token: s.token, on: false }));
            }
        });

        // Hide panel initially
        const panel = document.getElementById("qm-panel");
        if (panel) panel.style.display = "none";
    },
});