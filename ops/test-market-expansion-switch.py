#!/usr/bin/env python3
"""Offline temporary-directory tests. Never opens real runtime env or services."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("market_switch", Path(__file__).with_name("market-expansion-switch.py"))
switch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(switch)


class FakeSystem(switch.System):
    def __init__(self, manifest):
        super().__init__(manifest)
        self.loaded, self.pid, self.busy = True, 11, False
        self.events = []
        self.pending, self.fail_reconcile, self.fail_ready = False, False, False

    def syntax(self, bundle):
        self.events.append("syntax")

    def state(self):
        return self.loaded, self.pid if self.loaded else None

    def listeners(self):
        return {self.pid} if self.loaded else set()

    def health(self):
        return {"executionInFlight": self.busy, "status": "ok"}

    def rpc(self, url, method, params):
        if method == "eth_chainId":
            return 8453
        return 2 if self.pending and params[1] == "pending" else 1

    def stop(self):
        self.events.append("stop")
        self.loaded = False

    def reconcile(self):
        self.events.append("reconcile")
        if self.fail_reconcile:
            raise switch.Refused("Test nonce uncertainty after stop.")
        self.nonces()

    def prepare_startup(self, expected):
        self.expected_startup = expected

    def start(self):
        self.events.append("start")
        self.loaded, self.pid = True, self.pid + 1

    def ready(self, old_pid):
        self.events.append("ready")
        if self.fail_ready:
            raise switch.Refused("Test unhealthy new process.")
        return {"pid": self.pid, "processedScans": 3}


class SwitchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.home = self.base / "home"
        self.home.mkdir()
        self.home_patch = patch.object(switch.Path, "home", return_value=self.home)
        self.home_patch.start()
        self.addCleanup(self.home_patch.stop)
        self.root = self.base / "runtime"
        self.root.mkdir()
        self.release = self.base / "release"
        self.release.mkdir()
        self.original_bundle = b"// original fixture bundle\n"
        self.candidate_bundle = b'const marker="MARKET_MAX_REPAY_USD_8453";const state={marketMaxRepayUsd:{}};\n'
        self.original_env = (
            "# Preserve opaque lines byte-for-byte.\n"
            "LIQUIDATION_PRIVATE_KEY_8453=TEST_ONLY_NOT_A_KEY\n"
            "RPC_URL_8453=https://example.invalid/not-a-real-provider\n"
            "LIVE_TRADING=true\nMAX_REPAY_USD=2500\nMIN_NET_PROFIT_USD=0\nMAX_GAS_USD=2.00\n"
            "HEALTH_SERVER_HOST=127.0.0.1\nHEALTH_SERVER_PORT=39001\n"
            f'MARKET_IDS_8453={",".join(switch.ORIGINAL)}\n'
            f'ALLOWED_ASSETS_8453={",".join(switch.ASSETS[:3])}\n'
            "FLASHBLOCKS_MAX_CANDIDATES=50\n"
        ).encode()
        (self.root / ".env").write_bytes(self.original_env)
        (self.root / "liquidator.cjs").write_bytes(self.original_bundle)
        (self.release / "previous.cjs").write_bytes(self.original_bundle)
        (self.release / "candidate.cjs").write_bytes(self.candidate_bundle)
        launcher = self.root / "runtime-launcher.sh"
        launcher.write_text("test-only launcher\n")
        plist = self.home / "Library/LaunchAgents/dev.morpho.svr.test-market.plist"
        plist.parent.mkdir(parents=True)
        plist.write_text("test-only plist\n")
        self.manifest = {
            "schemaVersion": 1, "releaseId": "test-release", "uid": os.getuid(),
            "label": "dev.morpho.svr.test-market", "node": "/not-executed/node", "runtimeRoot": str(self.root),
            "healthUrl": "http://127.0.0.1:39001/health/ready", "healthPort": 39001,
            "eoa": "0x" + "11" * 20,
            "rpcReadEndpoints": ["https://one.invalid", "https://two.invalid"],
            "candidate": {"path": "candidate.cjs", "sha256": switch.sha(self.release / "candidate.cjs")},
            "previous": {"path": "previous.cjs", "sha256": switch.sha(self.release / "previous.cjs")},
            "originalEnvSha256": switch.sha(self.root / ".env"),
            "immutableFiles": {str(launcher): switch.sha(launcher), str(plist): switch.sha(plist)},
            "expectedGlobals": {"LIVE_TRADING": "true", "MAX_REPAY_USD": "2500", "MIN_NET_PROFIT_USD": "0",
                                "MAX_GAS_USD": "2", "HEALTH_SERVER_HOST": "127.0.0.1", "HEALTH_SERVER_PORT": "39001"},
            "profiles": {},
        }
        for name in ("kta", "expanded"):
            public = Path(__file__).parent / "candidates" / f"base-{name}.env"
            target = self.release / f"base-{name}.env"
            target.write_bytes(public.read_bytes())
            self.manifest["profiles"][name] = {"path": target.name, "sha256": switch.sha(target)}
        self.path = self.release / "manifest.json"
        self.path.write_text(json.dumps(self.manifest))
        self.backend = FakeSystem(self.manifest)
        self.tool = switch.Switch(self.path, self.backend)

    def activate(self, profile="expanded"):
        return self.tool.perform("activate", profile, tty=True, confirm=lambda _: f"ACTIVATE {profile}")

    def rollback(self):
        return self.tool.perform("rollback", tty=True, confirm=lambda _: "ROLLBACK ORIGINAL")

    def assert_original(self):
        self.assertEqual((self.root / ".env").read_bytes(), self.original_env)
        self.assertEqual((self.root / "liquidator.cjs").read_bytes(), self.original_bundle)

    def assert_no_control(self):
        self.assertNotIn("stop", self.backend.events)
        self.assertNotIn("start", self.backend.events)

    def test_check_does_not_read_env_content_or_mutate(self):
        original_read = Path.read_bytes
        def guarded(path):
            self.assertNotEqual(path, self.root / ".env")
            return original_read(path)
        with patch.object(Path, "read_bytes", guarded):
            result = self.tool.perform("check")
        self.assertEqual(result["actionTaken"], "none")
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()
        self.assert_original()

    def test_cancel_has_no_backup_and_no_control(self):
        with self.assertRaisesRegex(switch.Refused, "Cancelled"):
            self.tool.perform("activate", "kta", tty=True, confirm=lambda _: "no")
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()
        self.assert_original()

    def test_non_tty_refused(self):
        with self.assertRaisesRegex(switch.Refused, "Interactive"):
            self.tool.perform("activate", "expanded", tty=False)
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()

    def test_preflight_reads_no_env_content_and_performs_no_service_control(self):
        original_read = Path.read_bytes
        def guarded(path):
            self.assertNotEqual(path, self.root / ".env")
            return original_read(path)
        with patch.object(Path, "read_bytes", guarded):
            result = self.tool.perform("preflight")
        self.assertTrue(result["rpcAndExecutionPreflight"])
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()
        self.backend.pending = True
        with self.assertRaises(switch.Refused):
            self.tool.perform("preflight")
        self.assert_no_control()

    def test_busy_execution_refused_before_backup(self):
        self.backend.busy = True
        with self.assertRaisesRegex(switch.Refused, "in flight"):
            self.activate()
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()

    def test_pending_nonce_refused_before_stop(self):
        self.backend.pending = True
        with self.assertRaisesRegex(switch.Refused, "Pending nonce"):
            self.activate()
        self.assertFalse(self.tool.private.exists())
        self.assert_no_control()

    def test_nonce_uncertainty_after_stop_leaves_stopped(self):
        self.backend.fail_reconcile = True
        with self.assertRaisesRegex(switch.Refused, "nonce uncertainty"):
            self.activate()
        self.assertFalse(self.backend.loaded)
        self.assertNotIn("start", self.backend.events)
        self.assert_original()

    def test_drift_of_env_bundle_or_launcher_refused(self):
        for path in (self.root / ".env", self.root / "liquidator.cjs", self.root / "runtime-launcher.sh"):
            with self.subTest(path=path.name):
                original = path.read_bytes()
                path.write_bytes(original + b"# changed\n")
                with self.assertRaises(switch.Refused):
                    self.activate()
                path.write_bytes(original)
        self.assert_no_control()

    def test_drift_during_confirmation_refused(self):
        def confirmation(_):
            (self.root / ".env").write_bytes(self.original_env + b"# drift\n")
            return "ACTIVATE kta"
        with self.assertRaisesRegex(switch.Refused, "drift"):
            self.tool.perform("activate", "kta", tty=True, confirm=confirmation)
        self.assert_no_control()

    def test_profile_switch_preserves_protected_bytes_and_original_backup(self):
        self.activate("kta")
        original_backup = (self.tool.baseline / "original.env").read_bytes()
        self.assertEqual(original_backup, self.original_env)
        first = (self.root / ".env").read_bytes()
        self.assertIn(b"LIVE_TRADING=true\n", first)
        self.assertIn(b"HEALTH_SERVER_PORT=39001\n", first)
        self.assertIn(b"TEST_ONLY_NOT_A_KEY\n", first)
        self.assertIn(b"FLASHBLOCKS_MAX_CANDIDATES=75", first)
        self.assertNotIn(switch.DOGE.encode(), first)
        self.activate("expanded")
        second = (self.root / ".env").read_bytes()
        self.assertIn(b"FLASHBLOCKS_MAX_CANDIDATES=100", second)
        self.assertIn(switch.DOGE.encode(), second)
        self.assertIn(b'":10}', second)
        self.assertEqual((self.tool.baseline / "original.env").read_bytes(), original_backup)
        self.assertEqual(self.backend.expected_startup["HEALTH_SERVER_PORT"], "39001")
        self.assertEqual(self.backend.expected_startup["LIVE_TRADING"], "true")
        self.rollback()
        self.assert_original()
        self.assertEqual(self.tool.state()["profile"], "original")
        self.assertTrue(self.backend.loaded)

    def test_partial_install_failure_restores_both_files_and_stops(self):
        actual = switch.atomic_write
        failed = False
        def broken(path, data):
            nonlocal failed
            if Path(path) == self.root / ".env" and not failed:
                failed = True
                raise OSError("test-only failure after bundle replacement")
            return actual(path, data)
        with patch.object(switch, "atomic_write", broken):
            with self.assertRaises(OSError):
                self.activate()
        self.assert_original()
        self.assertFalse(self.backend.loaded)
        self.assertNotIn("start", self.backend.events)

    def test_unhealthy_activation_restores_files_without_auto_restart(self):
        self.backend.fail_ready = True
        with self.assertRaisesRegex(switch.Refused, "unhealthy"):
            self.activate()
        self.assert_original()
        self.assertFalse(self.backend.loaded)
        self.assertEqual(self.backend.events.count("start"), 1)
        self.assertEqual(self.tool.state()["profile"], "original")

    def test_nonce_becomes_uncertain_after_installation_never_starts(self):
        actual = self.backend.reconcile
        calls = 0
        def reconcile():
            nonlocal calls
            calls += 1
            if calls == 2:
                raise switch.Refused("Test nonce changed after installation.")
            actual()
        with patch.object(self.backend, "reconcile", reconcile):
            with self.assertRaisesRegex(switch.Refused, "after installation"):
                self.activate()
        self.assert_original()
        self.assertFalse(self.backend.loaded)
        self.assertNotIn("start", self.backend.events)

    def test_bootstrap_failure_restores_before_files_without_second_start(self):
        def failing_start():
            self.backend.events.append("start")
            self.backend.loaded = True  # Failure does not prove no child started.
            raise switch.Refused("Test ambiguous bootstrap failure.")
        with patch.object(self.backend, "start", failing_start):
            with self.assertRaisesRegex(switch.Refused, "bootstrap"):
                self.activate()
        self.assert_original()
        self.assertFalse(self.backend.loaded)
        self.assertEqual(self.backend.events.count("start"), 1)

    def test_failed_expanded_switch_restores_kta_not_original(self):
        self.activate("kta")
        kta_env = (self.root / ".env").read_bytes()
        self.backend.fail_ready = True
        with self.assertRaises(switch.Refused):
            self.activate("expanded")
        self.assertEqual((self.root / ".env").read_bytes(), kta_env)
        self.assertEqual((self.root / "liquidator.cjs").read_bytes(), self.candidate_bundle)
        self.assertEqual(self.tool.state()["profile"], "kta")
        self.assertFalse(self.backend.loaded)
        self.backend.fail_ready = False
        self.rollback()
        self.assert_original()

    def test_rollback_failure_restores_pre_rollback_expanded_files_and_stops(self):
        self.activate()
        expanded_env = (self.root / ".env").read_bytes()
        self.backend.fail_ready = True
        with self.assertRaises(switch.Refused):
            self.rollback()
        self.assertEqual((self.root / ".env").read_bytes(), expanded_env)
        self.assertEqual((self.root / "liquidator.cjs").read_bytes(), self.candidate_bundle)
        self.assertFalse(self.backend.loaded)

    def test_backup_permissions_and_wrong_release_are_checked(self):
        self.activate()
        self.assertEqual(self.tool.baseline.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.tool.baseline / "original.env").stat().st_mode & 0o777, 0o600)
        meta = self.tool.baseline / "backup-manifest.json"
        data = json.loads(meta.read_text())
        data["releaseId"] = "other-release"
        meta.write_text(json.dumps(data))
        with self.assertRaisesRegex(switch.Refused, "different release"):
            self.rollback()

    def test_amount_format_equality_and_numeric_change(self):
        self.tool.check_globals(self.original_env)
        with self.assertRaisesRegex(switch.Refused, "global"):
            self.tool.check_globals(self.original_env.replace(b"MAX_GAS_USD=2.00", b"MAX_GAS_USD=3"))

    def test_duplicate_protected_keys_refused(self):
        with self.assertRaisesRegex(switch.Refused, "Duplicate"):
            self.tool.check_globals(self.original_env + b"LIVE_TRADING=false\n")

    def test_lock_refuses_parallel_operator(self):
        self.tool.lock.mkdir()
        with self.assertRaisesRegex(switch.Refused, "lock"):
            self.activate()
        self.assert_no_control()

    def test_startup_validation_requires_new_log_not_old(self):
        log = self.base / "stdout.log"
        values = switch.public_values(switch.patch_env(self.original_env, self.tool.profiles()["expanded"]), switch.EDITABLE | switch.GLOBALS)
        text = ("[教学][启动] 模式=LIVE，chainId=8453\n"
                f'[教学][启动] markets={values["MARKET_IDS_8453"]} assets={values["ALLOWED_ASSETS_8453"]}\n'
                '[教学][风控] MAX_REPAY_USD=2500 MIN_NET_PROFIT_USD=0 MAX_GAS_USD=2 '
                f'MARKET_MAX_REPAY_USD={values["MARKET_MAX_REPAY_USD_8453"]} FLASHBLOCKS_MAX_CANDIDATES=100\n')
        log.write_text(text)
        self.manifest["stdoutLog"] = str(log)
        system = switch.System(self.manifest)
        system.prepare_startup(values)
        self.assertFalse(system.startup_matches())
        with log.open("a") as target:
            target.write(text.replace('":10}', '":2500}'))
        self.assertFalse(system.startup_matches())
        with log.open("a") as target:
            target.write(text.replace("FLASHBLOCKS_MAX_CANDIDATES=100", "FLASHBLOCKS_MAX_CANDIDATES=75"))
        self.assertFalse(system.startup_matches())
        with log.open("a") as target:
            target.write(text)
        self.assertTrue(system.startup_matches())


if __name__ == "__main__":
    unittest.main(verbosity=2)
