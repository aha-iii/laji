import json
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace
from pathlib import Path
import subprocess
import tempfile
from cu_retest_scope import scope_environment, send_to_test_composer


class IsolationTests(unittest.TestCase):
    def test_wrong_renderer_or_failed_preflight_sends_nothing(self):
        harness = Mock(WEB_PORT=9055, VITE_PORT=5100)
        c = harness.connect.return_value
        c.url.return_value = "https://example.org/index.html"
        with self.assertRaises(RuntimeError):
            send_to_test_composer(harness, "test", 1, lambda: None)
        c.call.assert_not_called()
        c.eval.assert_not_called()
        c.url.return_value = "http://localhost:5100/index.html"
        c.eval.side_effect = [True, True]
        with self.assertRaises(RuntimeError):
            send_to_test_composer(harness, "test", 1, Mock(side_effect=[None, RuntimeError()]))
        c.call.assert_called_once_with("Input.insertText", {"text": "test"})

    def test_local_renderer_only(self):
        harness = Mock(WEB_PORT=9055, VITE_PORT=5100)
        c = harness.connect.return_value
        c.url.return_value = "http://localhost:5100/index.html"
        c.eval.side_effect = [True, True, "test"]
        harness.sends.side_effect = [[], [dict(kind="keydown", key="Enter", composing=False, repeat=False, ms=12)]]
        self.assertEqual(send_to_test_composer(harness, "test", 1, lambda: None)["t_send"], 12)
        self.assertEqual([call.args[0] for call in c.call.call_args_list],
                         ["Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent"])

    def test_pin_challenge(self):
        chrome = Mock(spec=subprocess.Popen)
        chrome.poll.return_value = None
        chrome.pid = 98
        root = "/tmp/cu-retest/r27/unit"
        chrome.args = ["/Applications/Google Chrome", "--user-data-dir="+root+"/chrome",
                       "--remote-debugging-port=9001"]
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        helper = Path(tmp.name)/"isolated/laji-cu"
        helper.parent.mkdir()
        helper.touch()
        def reply(**kw):
            return SimpleNamespace(stdout=json.dumps(kw))
        def settings():
            return scope_environment(chrome,root,9001,99,"Test",helper)
        reject = reply(ok=False, code="E_TARGET_MISMATCH")
        with patch("subprocess.run", return_value=reply(ok=True)):
            with self.assertRaises(RuntimeError):
                settings()
        with patch("subprocess.run", side_effect=[reject, reply(ok=True,data=dict(restricted=True,pid=98,window=99))]):
            self.assertEqual(settings()["LAJI_CU_TEST_WINDOW"],"98:99:Test")
        root = "/tmp/cu-retest/r28/unit"
        chrome.args[1] = "--user-data-dir=" + root + "/chrome"
        with patch("subprocess.run") as run:
            with self.assertRaisesRegex(RuntimeError, "unverified R28 helper"):
                settings()
            run.assert_not_called()
        chrome.poll.return_value = 0
        with self.assertRaises(RuntimeError):
            settings()


if __name__ == "__main__":
    unittest.main()
