"""Run from the repo root: ~/ComfyUI/venv/bin/python -m unittest discover -s tests -v"""
import importlib.util
import io
import pathlib
import unittest

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("qm_live_frames", ROOT / "live_frames.py")
live_frames = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(live_frames)

JPEG = b"\xff\xd8\xff\xe0jpeg-body"
PNG = b"\x89PNG\r\n\x1a\npng-body"


def solid(size, color):
    return Image.new("RGB", size, color)


class LiveFramesTests(unittest.TestCase):
    def setUp(self):
        self.now = [100.0]
        self.frames = live_frames.LiveFrames(clock=lambda: self.now[0])

    def test_vhs_bytes_frame_kept(self):
        self.assertTrue(self.frames.capture(1, b"\x00" * 8 + JPEG))
        self.assertEqual(self.frames.latest(), JPEG)

    def test_png_bytes_frame_kept(self):
        self.assertTrue(self.frames.capture(1, b"\x00" * 8 + PNG))
        self.assertTrue(self.frames.latest().startswith(b"\x89PNG"))

    def test_core_metadata_frame_encoded(self):
        self.assertTrue(self.frames.capture(4, (("JPEG", solid((64, 64), "red"), 512), {"node_id": "3"})))
        latest = self.frames.latest()
        self.assertTrue(latest.startswith(b"\xff\xd8"))
        self.assertEqual(Image.open(io.BytesIO(latest)).size, (64, 64))

    def test_core_unencoded_frame_resized(self):
        self.assertTrue(self.frames.capture(2, ("JPEG", solid((1024, 512), "blue"), 512)))
        self.assertEqual(Image.open(io.BytesIO(self.frames.latest())).size, (512, 256))

    def test_core_frame_without_max_size_keeps_its_size(self):
        self.frames.capture(2, ("JPEG", solid((300, 200), "blue"), None))
        self.assertEqual(Image.open(io.BytesIO(self.frames.latest())).size, (300, 200))

    def test_core_png_frame_stays_png(self):
        self.frames.capture(2, ("PNG", solid((32, 32), "green"), 512))
        latest = self.frames.latest()
        self.assertTrue(latest.startswith(b"\x89PNG"))
        self.assertEqual(Image.open(io.BytesIO(latest)).size, (32, 32))

    def test_core_non_rgb_frame_saved_as_jpeg(self):
        self.frames.capture(2, ("JPEG", Image.new("RGBA", (16, 16), (255, 0, 0, 128)), 512))
        self.assertTrue(self.frames.latest().startswith(b"\xff\xd8"))

    def test_other_events_rejected(self):
        for event, data in (("status", {}), (3, b"\xff\xd8"), (2, "not a tuple"), (4, (None, {}))):
            with self.subTest(event=event):
                self.assertFalse(self.frames.capture(event, data))
        self.assertIsNone(self.frames.latest())

    def test_step_boundary_after_gap(self):
        self.frames.capture(1, JPEG)
        self.now[0] += 0.1
        self.frames.capture(1, JPEG)
        first = self.frames.frames()
        self.assertEqual(first["count"], 2)
        self.now[0] += 0.5
        self.frames.capture(1, JPEG)
        second = self.frames.frames()
        self.assertEqual(second["step_id"], first["step_id"] + 1)
        self.assertEqual(second["count"], 1)

    def test_cap_keeps_newest(self):
        last = None
        for i in range(60):
            self.now[0] += 0.01
            last = JPEG + bytes([i])
            self.frames.capture(1, last)
        result = self.frames.frames()
        self.assertEqual(result["count"], 50)
        self.assertEqual(len(result["frames"]), 50)
        self.assertEqual(result["frames"][-1], last)
        self.assertEqual(result["frames"][0], JPEG + bytes([10]))

    def test_version_changes_per_frame(self):
        v0 = self.frames.version
        self.frames.capture(1, JPEG)
        self.assertEqual(self.frames.version, v0 + 1)
        self.frames.capture(2, ("JPEG", solid((8, 8), "red"), 512))
        self.assertEqual(self.frames.version, v0 + 2)
        self.assertFalse(self.frames.capture("status", {}))
        self.assertEqual(self.frames.version, v0 + 2)
        self.assertEqual(self.frames.frames()["version"], v0 + 2)

    def test_version_starts_from_clock(self):
        frames = live_frames.LiveFrames(clock=lambda: 1_800_000_000.0)
        self.assertGreaterEqual(frames.version, int(1_800_000_000.0 * 1000))

    def test_frames_payload_is_bytes(self):
        self.frames.capture(1, JPEG)
        self.frames.capture(1, b"\x00" * 8 + PNG)
        result = self.frames.frames()
        self.assertEqual(result["frames"], [JPEG, PNG])
        self.frames.capture(4, (("JPEG", solid((8, 8), "red"), 512), {}))
        result = self.frames.frames()
        self.assertTrue(all(isinstance(f, bytes) for f in result["frames"]))
        self.assertEqual(result["frames"][-1], self.frames.latest())

    def test_core_frames_are_steps_of_their_own(self):
        """Core sends one frame per sampler step: however fast they come, each one replaces the last."""
        self.frames.capture(2, ("JPEG", solid((8, 8), "red"), 512))
        first = self.frames.frames()["step_id"]
        self.now[0] += 0.05
        self.frames.capture(4, (("JPEG", solid((8, 8), "blue"), 512), {"node_id": "3"}))
        result = self.frames.frames()
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["step_id"], first + 1)
        self.assertEqual(result["frames"], [self.frames.latest()])
        self.assertGreater(Image.open(io.BytesIO(self.frames.latest())).getpixel((4, 4))[2], 200, "the newest frame")
        self.now[0] += 0.05
        self.frames.capture(2, ("JPEG", solid((8, 8), "green"), 512))
        self.assertEqual(self.frames.frames()["step_id"], first + 2)

    def test_burst_after_core_frame_starts_a_new_step(self):
        self.frames.capture(2, ("JPEG", solid((8, 8), "red"), 512))
        self.now[0] += 0.05
        self.frames.capture(1, JPEG)
        self.now[0] += 0.05
        self.frames.capture(1, JPEG)
        self.assertEqual(self.frames.frames()["count"], 2)

    def test_execution_start_clears(self):
        self.frames.capture(1, JPEG)
        self.frames.on_event("execution_start", {"prompt_id": "x"})
        self.assertIsNone(self.frames.frames())
        self.assertIsNone(self.frames.latest())

    def test_other_events_do_not_clear(self):
        self.frames.capture(1, JPEG)
        self.frames.on_event("progress", {"value": 1})
        self.frames.on_event("status", {"status": {"exec_info": {"queue_remaining": 1}}})
        self.frames.on_event("executed", None)
        self.assertEqual(self.frames.latest(), JPEG)

    def test_events_of_the_same_run_do_not_clear(self):
        self.frames.on_event("executing", {"node": "3", "prompt_id": "a"})
        self.frames.capture(1, JPEG)
        for event in ("progress", "progress_state", "executing", "execution_success"):
            with self.subTest(event=event):
                self.frames.on_event(event, {"node": "3", "value": 2, "max": 20, "prompt_id": "a"})
                self.assertEqual(self.frames.latest(), JPEG)

    def test_an_event_of_another_run_clears(self):
        """execution_start reaches the server only for a run with a client_id; runs queued by scripts
        or timers announce themselves with progress, executing and progress_state."""
        for event in ("progress", "executing", "progress_state"):
            with self.subTest(event=event):
                frames = live_frames.LiveFrames(clock=lambda: self.now[0])
                frames.on_event("progress", {"value": 1, "max": 20, "prompt_id": "a", "node": "3"})
                frames.capture(1, JPEG)
                before = frames.frames()["step_id"]
                frames.on_event(event, {"value": 1, "max": 20, "node": "3", "nodes": {}, "prompt_id": "b"})
                self.assertIsNone(frames.frames())
                self.assertIsNone(frames.latest())
                frames.capture(1, JPEG)
                self.assertNotEqual(frames.frames()["step_id"], before)
                frames.on_event("progress", {"value": 2, "max": 20, "prompt_id": "b", "node": "3"})
                self.assertEqual(frames.latest(), JPEG, "the new run's own events keep its frames")

    def test_clear(self):
        self.frames.capture(1, JPEG)
        self.frames.clear()
        self.assertIsNone(self.frames.frames())
        self.assertIsNone(self.frames.latest())

    def test_first_step_after_clear_gets_a_new_step_id(self):
        self.frames.capture(1, JPEG)
        before = self.frames.frames()["step_id"]
        self.frames.clear()
        self.frames.capture(1, JPEG)
        self.assertNotEqual(self.frames.frames()["step_id"], before)

    def test_core_frame_is_encoded_once(self):
        self.frames.capture(2, ("JPEG", solid((8, 8), "red"), 512))
        self.assertIs(self.frames.latest(), self.frames.frames()["frames"][0])

    def test_empty_store(self):
        self.assertIsNone(self.frames.latest())
        self.assertIsNone(self.frames.frames())


if __name__ == "__main__":
    unittest.main()
