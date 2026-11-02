"""
Live preview frames, kept server-side so any connected client can poll them.
Takes the three shapes previews arrive in: raw JPEG/PNG bytes (event 1: VHS animated previews,
the WanVideo wrapper) and core ComfyUI's PIL tuples (event 2, and event 4 with metadata).
"""
import io
import threading
import time
from collections import deque

from PIL import Image, ImageOps

JPEG_QUALITY = 85


def _find_jpeg(data):
    """Extract raw JPEG/PNG bytes from the shapes preview events come in."""
    if isinstance(data, (bytes, bytearray)):
        raw = bytes(data)
        for i in range(min(64, len(raw) - 1)):
            if raw[i:i + 2] == b'\xff\xd8' or raw[i:i + 4] == b'\x89PNG':
                return raw[i:]
    elif isinstance(data, (list, tuple)) and data:
        return _find_jpeg(data[0])
    elif isinstance(data, dict):
        for key in ('images', 'image', 'data', 'preview'):
            val = data.get(key)
            if val is None:
                continue
            if isinstance(val, list) and val:
                val = val[0]
            result = _find_jpeg(val)
            if result:
                return result
    return None


def _core_preview(event, data):
    """The (image_type, PIL image, max_size) tuple of a core preview event, or None."""
    if event == 4 and isinstance(data, tuple) and data:
        data = data[0]
    if event in (2, 4) and isinstance(data, tuple) and len(data) == 3 and isinstance(data[1], Image.Image):
        return data
    return None


def _encode(image_type, image, max_size):
    if max_size is not None and max(image.size) > max_size:     # contain() would also scale small images up
        image = ImageOps.contain(image, (max_size, max_size))
    out = io.BytesIO()
    if image_type == "PNG":
        image.save(out, format="PNG", compress_level=1)
    else:
        if image.mode != "RGB":
            image = image.convert("RGB")
        image.save(out, format="JPEG", quality=JPEG_QUALITY)
    return out.getvalue()


class _Frame:
    """One preview frame. Core's PIL images are encoded on first read, so the sampler thread
    only stores a reference."""
    __slots__ = ("source", "data")

    def __init__(self, source=None, data=None):
        self.source = source
        self.data = data

    def encoded(self):
        source = self.source
        if source is not None:      # two readers may both encode; the result is the same
            self.data = _encode(*source)
            self.source = None      # data is set first, so a reader that sees None finds it
        return self.data


class LiveFrames:
    def __init__(self, step_gap_s=0.4, max_frames=50, clock=time.time):
        self._step_gap_s = step_gap_s
        self._clock = clock
        self._frames = deque(maxlen=max_frames)     # frames of the current diffusion step, newest last
        self._step_id = 0                           # increments each time a new step starts
        self._version = int(clock() * 1000)         # changes with every kept frame, even across restarts
        self._last_frame_time = 0.0
        self._last_was_core = False
        self._prompt_id = None                      # the run the frames belong to
        self._lock = threading.Lock()               # send_sync runs on the sampler thread

    @property
    def version(self):
        with self._lock:
            return self._version

    def capture(self, event, data):
        """Keep the frame in a preview event. True if there was one."""
        core = False
        if event == 1 or event == "b_preview":
            jpeg = _find_jpeg(data)
            frame = _Frame(data=jpeg) if jpeg else None
        else:
            source = _core_preview(event, data)
            frame = _Frame(source=source) if source else None
            core = True
        if frame is None:
            return False
        now = self._clock()
        with self._lock:
            # A gap in frames starts a new step. Core sends one frame per sampler step, so each of
            # its frames is a step of its own, however fast the sampler is.
            new_step = core or self._last_was_core or now - self._last_frame_time > self._step_gap_s
            if new_step and self._frames:
                self._clear_locked()
            self._last_frame_time = now
            self._last_was_core = core
            self._frames.append(frame)
            self._version += 1
        return True

    def on_event(self, event, data):
        """A new run starts the frames over: execution_start (sent only for runs queued with a
        client_id), or any event naming another prompt_id (progress, executing and progress_state
        come for every run, also for those queued by scripts or timers)."""
        prompt_id = data.get("prompt_id") if isinstance(data, dict) else None
        with self._lock:
            new_run = event == "execution_start" or (prompt_id is not None and prompt_id != self._prompt_id)
            if prompt_id is not None:
                self._prompt_id = prompt_id
            if new_run:
                self._clear_locked()

    def latest(self):
        with self._lock:
            frame = self._frames[-1] if self._frames else None
        return frame.encoded() if frame else None

    def frames(self):
        """All frames of the current step, or None when there are none."""
        with self._lock:
            frames = list(self._frames)
            step_id, version = self._step_id, self._version
        if not frames:
            return None
        return {"frames": [f.encoded() for f in frames], "step_id": step_id, "count": len(frames), "version": version}

    def clear(self):
        with self._lock:
            self._clear_locked()

    def _clear_locked(self):
        self._frames.clear()
        self._step_id += 1      # the next step, or the next run's first, must not repeat an id a client already saw
