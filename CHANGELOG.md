# Changelog

## Unreleased

- Live stage: the running job's preview is pinned above the *Queue* / *History* tabs, on every device and for runs queued by timers or scripts too, with a progress bar, the time left and a big *Interrupt* (which stops that run only). Tapping its top line (or **▾**) collapses it to a slim bar with just the progress, remembered per device; the slim bar has no *Interrupt*, so opening it again can never stop the run. It replaces the small preview on the running row.
- Tap the preview for a full-screen live view: it keeps updating, zooms like the gallery viewer (pinch, double-tap, drag) and has progress and a big *Interrupt* at the bottom. When the run ends it stays on the last frame and says *Finished*, *Interrupted* or *Failed*; a run that starts meanwhile takes it over. ✕ or Esc closes it, and it keeps working if the panel closes under it.
- Other devices ask for frames only while the panel or the full-screen view is open and download them only when they changed. The server keeps at most 50 frames per step.
- Previews from core ComfyUI (not only from Video Helper Suite and the WanVideo wrapper) now reach other devices, including for runs queued by scripts.
- Previews from KJNodes' *Model Preview Override* show in the live stage and the full-screen view, also when it suppresses the default preview.
- History: ☆ in the filter bar shows only the pinned runs, together with the status, workflow and text filters.
- Phones: the queue list scrolls as a whole, so an opened run's details and the pending runs below it can always be reached while the live preview is up. The preview makes room while details are open, and long prompts have a *Show all* button instead of a scroll box of their own.
- Notifications: `ntfy_quiet_seconds: 0` notifies right away; the unfinished passes of a VHS meta-batch no longer count as finished runs for the notification.
- Fixed: on ComfyUI 0.49 the queue could stand still for up to 17 minutes after *Resume*, a finished edit or *Unfreeze*, when the running job had ended in the meantime.
- Fixed: runs queued after *Restore* went ahead of the restored ones.
- Buttons light up when tapped, and *Interrupt* says *Interrupting…* until the run has stopped (ComfyUI finishes its current step first).
- Fixed: on ComfyUI 0.49 an edited run, and a run queued with 🎲, opened with its old values (its settings and its render were right). ComfyUI now keeps widget values twice in a workflow and only one copy was changed. Runs already in the queue or the history are repaired when they are opened, edited or queued again. For the same reason the *Update* dialog often didn't offer the other runs.
- The *Update* dialog also lists queued runs that have their own value for the changed setting, or that come from another tab or workflow with the same node. They are not ticked: tick them to overwrite.
- README: how to get sharp previews (`--preview-method taesd` plus the TAE decoders in `models/vae_approx`).

## 1.2.0

- Notifications: the *Open in browser* button is now *Save*. It downloads the finished file to the phone (its `Download` folder) instead of showing it in a browser tab, and clears the notification.
- Editing a queued run can carry the change back into its workflow: *Also update workflow* in the Update dialog patches the workflow's open tab (marked modified) or, when it isn't open, its saved file. Values changed in the workflow since queueing are listed so you can choose which to overwrite.
- Pause keeps the queue as it is: runs are no longer taken out and re-submitted, so their order never changes, they stay visible (also in ComfyUI's own queue) and can be edited, moved or deleted while paused. Every device sees the same paused state.
- Editing a queued run freezes the queue until you update or cancel, so the run can't start while you edit it. An edit left open on another device shows as *FROZEN — editing #n* with *▶ Unfreeze*.

## 1.1.0

- History tab: the last 200 finished runs, newest first, kept across restarts. Same rows as the queue plus the first output, a ✓ / ✕ / ⏹ status mark, finish time and duration; the detail card shows every output and the error of a failed run.
- Queue a finished run again (same settings, same seed) or remove it from the history.
- Pending runs slide to their new place when the order changes (drag and drop, a reorder on another device, the next run starting); the run you dragged flashes briefly.
- While dragging, the row the run would move to is highlighted red (replaces the flickering drop line).
- Reorder on phones: long-press ⠿ and drag (same red target, slide and flash), or ⤒ Move to top in a pending run's detail.
- A run that fails because the GPU ran out of memory is queued again once, right away (`oom_retry`, on by default; not while paused). History marks the retry with ↻.
- With ntfy configured, a *Queue finished* summary (runs, ✓ / ✕, total time, failed runs, last output) arrives after two or more runs.
- Time estimates: pending runs show when they start, the status bar when the queue will be empty, the running run a progress bar with the time left (on every device, also one that didn't queue it), and the 🗂️ button the time left as a badge. An estimate is the median of the workflow's last five successful runs with the same time settings (steps, frames, duration, size, FPS, batch size), else of any of its runs.
- Variations: *🎲 New seed* or *🎲 ×N* in a finished run's detail card, and *⧉ ×N* in a pending or running run's card, queue it again at the end of the queue with every seed re-rolled (seeds that matched still match).
- History filters: status, workflow and a search over prompts and workflow names, over every stored run. Pin a run with ☆ to keep it: pinned runs are never trimmed and don't count toward the 200.
- Gallery: ▦ in the History tab shows one tile per run with its first output; a tile opens the run's outputs in a full-screen viewer (swipe or ‹ › / ← → between them, pinch or double-tap to zoom, download).
- Compare two finished runs: *⇄ Compare…* in a run's detail card, then a tap on the other run, or *⇄ vs previous* for the workflow's run before it. Shows their outputs side by side, the settings that differ, and a word-level diff of the prompts.

## 1.0.0

First public release.

- Queue panel next to the Run button: running and pending runs, delete, pause/resume, drag to reorder (in place — runs keep their IDs).
- Tell queued runs apart: workflow name, queue time, a colour stripe per workflow, input thumbnails, and colour-coded setting chips (sampling, time, LoRA, size). Bright chips differ from the workflow's other queued runs, dimmed ones are shared.
- Detail card on hover (desktop) or tap (touch): all inputs, settings, seeds and the full prompt, with the part that differs from the other runs highlighted.
- Edit queued runs in place: open a run in its own tab, change it, and write it back into the same queue slot — optionally copying the change into the workflow's other queued runs that still have the old values.
- Queue survives restarts: pending and paused runs are mirrored to a local SQLite file and can be restored or discarded.
- Live preview in the panel, also for clients that didn't queue the run (e.g. a phone).
- Optional ntfy push notification when a generation finishes.
