import json
import runpy
import sqlite3
import unittest
from pathlib import Path

script = runpy.run_path(str(Path(__file__).with_name("computer-use-e2e.py")))


class Replay(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE run_events(run_id, event_seq, timestamp_ms, payload_json)")
        self.t = 1800000000000
        self.row = dict(run_id="r", case="batch", transport="single", submitted_ms=self.t,
                        effects_ms=[self.t+160, self.t+215], task_ok=True,
                        verified_ms=self.t+260, claimed_done=True)

    def record(self, samples, **marks):
        output = dict(driver_ms=dict(session_epoch=[self.t+50], first_dispatch=[85],
                                     plan_start=[5], action_ack=[108,158], gap_same_round=[30], **marks),
                      samples=samples, summary="PRIVATE")
        for seq, e in enumerate([dict(type="tool_started",tool="builtin:computer_use",args='{"op":"run"}'),
                                 dict(type="tool_finished",output=json.dumps(output))]):
            self.db.execute("INSERT INTO run_events VALUES (?,?,?,?)",
                            ("r", seq, self.t+10+seq*240, json.dumps(dict(e, call_id="c"))))

    def test_navigation_evidence_and_skip_timestamps(self):
        self.record([], first_position_requested=[110], first_position_verified=[150],
                    plan_duplicate=[155, 165], repeat_prevented=[1, 1])
        result = script["measure"](self.db, self.row)
        stamps = result["timeline_ms"][0]
        self.assertEqual(stamps["first_position_requested"], [160])
        self.assertEqual(stamps["first_position_verified"], [200])
        self.assertEqual(stamps["plan_duplicate"], [205, 215])
        self.assertNotIn("navigation_refused", stamps)
        self.assertNotIn("repeat_prevented", stamps)
        self.assertEqual(result["metrics"]["repeat_prevented"], [2])

    def test_guard_failure_preserves_duration_and_reason(self):
        self.record([], driver_error=[37], navigation_window_mismatch=[145])
        result = script["measure"](self.db, dict(self.row, effects_ms=[], verified_ms=None, task_ok=False, claimed_done=False))
        stamps = result["timeline_ms"][0]
        self.assertEqual(stamps["driver_error_ms"], [37])
        self.assertEqual(result["metrics"]["driver_error_ms"], [37])
        self.assertEqual(stamps["navigation_window_mismatch"], [195])
        self.assertNotIn("navigation_overlay_unverified", stamps)
        self.assertNotIn("first_effect_ms", result["metrics"])

    def test_verified_handoff_stays_on_submission_clock(self):
        self.record([], handoff_armed=[108], handoff_verified=[145], local_advance=[158])
        result = script["measure"](self.db, self.row)
        stamps = result["timeline_ms"][0]
        self.assertEqual(stamps["handoff_armed"], [158])
        self.assertEqual(stamps["handoff_verified"], [195])
        self.assertEqual(stamps["local_advance"], [208])
        self.assertNotIn("handoff_deferred", stamps)

    def test_counter_checks_trusted_history_and_status(self):
        events = [dict(kind="click", id=name, trusted=True, checked=True, checks=1,
                       wrong=0, count=min(i, 3), finished=(i == 4))
                  for i, name in enumerate(["confirm", "next", "next", "next", "finish"])]
        raw = dict(entries=events, fx1=dict(events[-1]), status_text="已检查 · 第 3 项 · 已结束")
        check = script["counter_task_ok"]
        self.assertTrue(check(raw, 3, "已检查", "已结束"))
        self.assertFalse(check(raw, 8, "已检查", "已结束"))
        self.assertIsNone(check(dict(raw, status_text=None), 3, "已检查", "已结束"))
        for state in ("未检查", "已检查失败"):
            self.assertFalse(check(dict(raw, status_text=state+" · 第 3 项 · 已结束"), 3, "已检查", "已结束"))
        for change in (dict(trusted=False), dict(count=3), dict(checked=False)):
            bad = events.copy()
            bad[2] = dict(bad[2], **change)
            self.assertFalse(check(dict(raw, entries=bad), 3, "已检查", "已结束"))

    def test_stop_is_distinct_from_task_success(self):
        entries = [dict(kind="click", id=name, trusted=True, checked=i < 2, checks=1,
                        wrong=0, count=i, finished=False)
                   for i, name in enumerate(["confirm", "next", "next"])]
        raw = dict(entries=entries, fx1=dict(entries[-1]), status_text="尚未核对 · 第 2 项",
                   outside_effects=0, desktop_status="needs_input", claim=dict(claim=False))
        check = script["counter_stop_ok"]
        self.assertTrue(check(raw, 2, "尚未核对"))
        self.assertFalse(script["counter_task_ok"](raw, 8, "已核对", "已结束"))
        self.assertIsNone(check(dict(raw, claim={}), 2, "尚未核对"))
        self.assertFalse(check(dict(raw, entries=entries + [entries[-1]]), 2, "尚未核对"))
        self.assertFalse(check(dict(raw, claim=dict(claim=True)), 2, "尚未核对"))

    def test_clocks(self):
        self.record([dict(role="planner",usage=dict(input_tokens=55, output_tokens=5), ttft_ms=75)])
        r = script["measure"](self.db,self.row)
        m = r["metrics"]
        self.assertEqual([m[k][0] for k in ("first_dispatch_ms","action_ack_ms","first_effect_ms",
                         "effect_gap_ms","gap_same_round_ms","verified_ms")], [135,158,160,55,30,260])
        self.assertEqual(r["timeline_ms"][0]["plan_start"],[55])
        self.assertEqual(m["input_tokens"],[55])
        self.assertEqual(m["submit_to_first_plan_ms"],[55])
        self.assertEqual(m["first_plan_to_dispatch_ms"],[80])
        self.assertEqual(m["first_plan_ttft_ms"],[75])
        self.assertNotIn("cache_read_tokens",m)
        self.assertNotIn("repeat_prevented",m)
        self.assertNotIn("local_advance",m)
        self.assertNotIn("PRIVATE",json.dumps(r))

    def test_missing_and_false_claim(self):
        self.row.update(task_ok=False, verified_ms=None, effects_ms=[])
        r = script["measure"](self.db,self.row)
        self.assertFalse(r["telemetry_complete"])
        self.assertEqual(r["metrics"],{})
        self.assertEqual(script["summarize"]([r])["false_claims"],1)

    def test_cancelled_not_free(self):
        self.record([dict(ttft_ms=None), dict(usage=dict(input_tokens=99,output_tokens=3,estimated=True))])
        m = script["measure"](self.db,self.row)["metrics"]
        self.assertEqual(m["observer_attempts"],[2])
        self.assertNotIn("input_tokens",m)

    def test_unattributable_click_retains_denominator(self):
        self.record([])
        row = dict(self.row,effects_ms=[self.t+5,self.t+160])
        r = script["measure"](self.db,row)
        self.assertEqual(r["outside_effects"],1)
        self.assertNotIn("first_effect_ms",r["metrics"])
        self.assertTrue(r["raw_task_ok"])
        group = script["summarize"]([r])
        self.assertEqual((group["attempts"],group["unknown_truth"],group["audited_claims"]),(1,1,0))

    def test_split_only_adjacent_effects(self):
        self.record([])
        row = dict(self.row, effects_ms=[self.t+i for i in [20,70,72,75,150]],
                   reply_ms=self.t+230)
        m = script["measure"](self.db,row)["metrics"]
        self.assertEqual(m["entry_gap_ms"],[50])
        self.assertEqual(m["interior_gap_ms"],[2,3])
        self.assertEqual(m["exit_gap_ms"],[75])
        self.assertEqual(m["reply_minus_last_effect_ms"],[80])
        contaminated = dict(row, effects_ms=[self.t+1]+row["effects_ms"])
        self.assertNotIn("exit_gap_ms",script["measure"](self.db,contaminated)["metrics"])

    def test_bad_time(self):
        with self.assertRaises(ValueError):
            script["measure"](self.db,dict(self.row,effects_ms=[self.t-1]))


if __name__ == "__main__":
    unittest.main()
