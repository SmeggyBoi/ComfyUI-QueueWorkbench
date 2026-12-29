"""Run from the repo root: ~/ComfyUI/venv/bin/python -m unittest discover -s tests -v"""
import base64
import importlib.util
import io
import pathlib
import unittest

from PIL import Image

try:
    import av
except ImportError:
    av = None

ROOT = pathlib.Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("qm_live_frames", ROOT / "live_frames.py")
live_frames = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(live_frames)

JPEG = b"\xff\xd8\xff\xe0jpeg-body"
PNG = b"\x89PNG\r\n\x1a\npng-body"


def solid(size, color):
    return Image.new("RGB", size, color)


def kj_event(raw, mime):
    """What KJNodes' Model Preview Override sends per sampler step."""
    return {"node_id": "141", "image": base64.b64encode(raw).decode(), "mime": mime, "step": 1, "total": 8}


def saved(image, fmt, **options):
    out = io.BytesIO()
    image.save(out, format=fmt, **options)
    return out.getvalue()


def ramp(count, size=(64, 48)):
    """Frames from black to white, so their order and spread can be checked."""
    return [solid(size, (round(i * 255 / (count - 1)),) * 3) for i in range(count)]


def fragmented_mp4(images):
    """The same container options KJNodes uses: they leave the frame count out of the header."""
    out = io.BytesIO()
    with av.open(out, "w", format="mp4", options={"movflags": "frag_keyframe+empty_moov+default_base_moof"}) as box:
        stream = box.add_stream("libx264", rate=5)
        stream.width, stream.height = images[0].size
        stream.pix_fmt = "yuv420p"
        for image in images:
            box.mux(stream.encode(av.VideoFrame.from_image(image)))
        box.mux(stream.encode())
    return out.getvalue()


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

    def brightness(self):
        """Of every kept frame, and that each one is a JPEG."""
        kept = self.frames.frames()["frames"]
        self.assertTrue(all(f.startswith(b"\xff\xd8") for f in kept))
        return [Image.open(io.BytesIO(f)).convert("L").getpixel((20, 20)) for f in kept]

    def test_kj_single_image_kept(self):
        self.assertTrue(self.frames.capture("kj_preview_override", kj_event(saved(solid((80, 60), "red"), "JPEG"), "image/jpeg")))
        self.assertEqual(self.frames.frames()["count"], 1)
        self.assertEqual(Image.open(io.BytesIO(self.frames.latest())).size, (80, 60))

    def test_kj_animated_webp_kept_as_frames(self):
        images = ramp(6)
        raw = saved(images[0], "WEBP", save_all=True, append_images=images[1:], duration=200)
        self.assertTrue(self.frames.capture("kj_preview_override", kj_event(raw, "image/webp")))
        shades = self.brightness()
        self.assertEqual(len(shades), 6)
        self.assertEqual(shades, sorted(shades))

    @unittest.skipUnless(av, "PyAV not installed")
    def test_kj_mp4_thinned_to_the_cap_over_the_whole_clip(self):
        self.assertTrue(self.frames.capture("kj_preview_override", kj_event(fragmented_mp4(ramp(121)), "video/mp4")))
        shades = self.brightness()
        self.assertEqual(len(shades), 50)
        self.assertEqual(shades, sorted(shades))
        self.assertLess(shades[0], 10)
        self.assertGreater(shades[-1], 245)

    def test_kj_event_is_a_step_of_its_own(self):
        event = kj_event(saved(solid((8, 8), "red"), "JPEG"), "image/jpeg")
        self.frames.capture("kj_preview_override", event)
        first = self.frames.frames()
        self.now[0] += 0.01
        self.frames.capture("kj_preview_override", event)
        second = self.frames.frames()
        self.assertEqual((second["count"], second["step_id"]), (1, first["step_id"] + 1))
        self.assertNotEqual(second["version"], first["version"])

    def test_kj_event_without_an_image_rejected(self):
        self.assertFalse(self.frames.capture("kj_preview_override", {"node_id": "141", "step": 0, "sigmas": [1.0]}))
        self.assertIsNone(self.frames.latest())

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
