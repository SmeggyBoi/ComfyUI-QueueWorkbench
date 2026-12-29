"""Run from the repo root: ~/ComfyUI/venv/bin/python -m unittest discover -s tests -v

Loads the package itself with a fake ComfyUI server, so the event hook, the timers and the summary
run as they do live; only the push to ntfy is caught."""
import importlib.util
import json
import os
import pathlib
import shutil
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]


class NotificationTest(unittest.TestCase):
    def setUp(self):
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        package = folder / "qw_under_test"
        package.mkdir()
        for source in ROOT.glob("*.py"):
            shutil.copy(source, package)
        (package / "config.json").write_text(json.dumps(
            {"ntfy_url": "http://ntfy.invalid/topic", "public_url": "http://pc", "ntfy_quiet_seconds": 0, "oom_retry": False}))
        self.remaining = 0
        queue = types.SimpleNamespace(currently_running={}, get_tasks_remaining=lambda: self.remaining)
        routes = types.SimpleNamespace(get=lambda path: lambda fn: fn, post=lambda path: lambda fn: fn)
        self.server = types.SimpleNamespace(prompt_queue=queue, routes=routes, send_sync=lambda *a: None)
        fakes = {"server": types.SimpleNamespace(PromptServer=types.SimpleNamespace(instance=self.server)),
                 "folder_paths": types.SimpleNamespace(get_directory_by_type=lambda kind: str(folder))}
        self.enterContext(mock.patch.dict(sys.modules, fakes))
        self.enterContext(mock.patch.dict(os.environ))
        for name in ("QUEUE_WORKBENCH_NTFY_URL", "QUEUE_WORKBENCH_PUBLIC_URL"):
            os.environ.pop(name, None)
        self.enterContext(mock.patch("builtins.print"))   # the fake queue has nothing for persistence and freeze to hook into
        spec = importlib.util.spec_from_file_location("qw_under_test", package / "__init__.py",
                                                      submodule_search_locations=[str(package)])
        module = importlib.util.module_from_spec(spec)
        sys.modules["qw_under_test"] = module
        spec.loader.exec_module(module)
        self.sent = []
        module._send_ntfy = lambda title, message, *args, **kwargs: self.sent.append((title, message))

    def run_one(self, prompt_id, output, remaining=1):
        self.remaining = remaining
        self.server.send_sync("execution_start", {"prompt_id": prompt_id}, "c")
        self.server.send_sync("executed", {"prompt_id": prompt_id, "node": "1", "output": output}, "c")
        self.server.send_sync("execution_success", {"prompt_id": prompt_id}, "c")
        time.sleep(0.1)

    def test_without_a_wait_every_run_notifies_at_once(self):
        self.run_one("a", {"gifs": [{"filename": "a.mp4"}]})
        self.assertEqual(self.sent, [("Generation complete ✅", "Tap Save to download a.mp4.")])
        self.run_one("b", {"gifs": [{"filename": "b.mp4"}]})
        self.assertEqual([message for _, message in self.sent[1:]], ["Tap Save to download b.mp4."])

    def test_a_meta_batch_notifies_once_with_its_file(self):
        for i in range(3):
            self.run_one(f"pass{i}", {"unfinished_batch": [True]})
        self.assertEqual(self.sent, [])
        self.run_one("last", {"gifs": [{"filename": "whole.mp4"}]})
        self.assertEqual(self.sent, [("Generation complete ✅", "Tap Save to download whole.mp4.")])

    def test_the_summary_comes_once_the_queue_is_empty(self):
        self.run_one("a", {"images": [{"filename": "a.png"}]})
        self.run_one("b", {"images": [{"filename": "b.png"}]})
        self.assertNotIn("Queue finished ✅", [title for title, _ in self.sent])
        self.remaining = 0
        time.sleep(1.2)     # it looks again every second while a run is still being put away
        self.assertEqual([title for title, _ in self.sent].count("Queue finished ✅"), 1)


if __name__ == "__main__":
    unittest.main()
