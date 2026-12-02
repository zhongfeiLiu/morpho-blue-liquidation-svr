#!/usr/bin/env python3
"""Human-only Base market activation. Importing this module performs no I/O.

Usage: python3 market-expansion-switch.py --manifest /release/manifest.json check|preflight
       python3 market-expansion-switch.py --manifest /release/manifest.json activate kta|expanded
       python3 market-expansion-switch.py --manifest /release/manifest.json rollback

check/preflight are read-only and hash, but never parse/copy, the private runtime env.
preflight also checks process ownership, execution-idle and public RPC nonces.
Activation/rollback require a TTY and exact confirmation. Only four nonsecret env
fields may change. A failed transition restores the immediately preceding files,
but NEVER automatically restarts a service whose transaction state is uncertain.
"""
import argparse
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.request


EDITABLE = frozenset(("MARKET_IDS_8453", "ALLOWED_ASSETS_8453",
                      "FLASHBLOCKS_MAX_CANDIDATES", "MARKET_MAX_REPAY_USD_8453"))
GLOBALS = frozenset(("LIVE_TRADING", "MAX_REPAY_USD", "MIN_NET_PROFIT_USD",
                     "MAX_GAS_USD", "HEALTH_SERVER_HOST", "HEALTH_SERVER_PORT"))
NUMERIC_GLOBALS = frozenset(("MAX_REPAY_USD", "MIN_NET_PROFIT_USD", "MAX_GAS_USD"))
ORIGINAL = ("0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
            "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836")
KTA = "0x6b52694164c1c86d6e834b05b8d35eb5d178ca2587a059143ac8b159a4dcf225"
DOGE = "0x73527ddd796e6d4f48387adaae36f6f3d49d606d7f2a15eb0c931416a58875d8"
ASSETS = ("0x4200000000000000000000000000000000000006",
          "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
          "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf",
          "0xc0634090f2fe6c6d75e61be2b949464abb498973")
DOGE_ASSET = "0xcbd06e5a2b0c65597161de254aa074e489deb510"
LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=(.*)$")
NODE_RPC = r"""
let s=''; for await (const c of process.stdin) s+=c;
try {
 const {url,method,params}=JSON.parse(s);
 if (!['eth_chainId','eth_getTransactionCount'].includes(method)) throw Error('read-only only');
 if(new URL(url).protocol!=='https:') throw Error('HTTPS required');
 const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(10000)});
 const p=await r.json(); if(!r.ok||p.error||!/^0x[0-9a-f]+$/i.test(p.result)) throw Error('RPC failed');
 process.stdout.write(JSON.stringify({result:p.result}));
} catch { process.stdout.write('{"error":"read-only RPC failed"}'); process.exitCode=1; }
"""


class Refused(RuntimeError):
    """An operator-visible, deliberately secret-free failure."""


def digest_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise Refused("Required regular file is absent or is a symlink.")
    result = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(65536), b""):
            result.update(chunk)
    return result.hexdigest()


def atomic_write(path, data):
    path = Path(path)
    if path.is_symlink():
        raise Refused("Refusing to overwrite a symlink.")
    fd, temporary = tempfile.mkstemp(prefix=".market-switch-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def public_values(raw, allowed):
    """Only decode explicitly allowlisted keys; secret-bearing lines stay opaque."""
    values = {}
    for line in raw.decode("utf-8").splitlines():
        match = LINE.match(line)
        if not match or match[1] not in allowed:
            continue
        key, value = match.groups()
        if key in values:
            raise Refused("Duplicate protected/editable env key; manual review required.")
        value = value.strip()
        if value.startswith(("'", '"')):
            quote = value[0]
            end = value.find(quote, 1)
            suffix = value[end + 1:].strip() if end >= 0 else ""
            if end < 0 or (suffix and not suffix.startswith("#")):
                raise Refused("Unsupported quoted public env value.")
            value = value[1:end]
        else:
            value = value.split(" #", 1)[0].strip()
        values[key] = value
    return values


def patch_env(raw, values):
    # Preserve every non-editable line byte-for-byte, including secrets/comments.
    public_values(raw, EDITABLE | GLOBALS)  # Reject ambiguous duplicate public keys.
    newline = b"\r\n" if b"\r\n" in raw else b"\n"
    updated, seen = [], set()
    for line in raw.splitlines(keepends=True):
        match = LINE.match(line.decode("utf-8").rstrip("\r\n"))
        if match and match[1] in EDITABLE:
            key = match[1]
            updated.append(f"{key}={values[key]}".encode() + newline)
            seen.add(key)
        else:
            updated.append(line)
    if updated and not updated[-1].endswith((b"\n", b"\r")):
        updated.append(newline)
    for key in sorted(EDITABLE - seen):
        updated.append(f"{key}={values[key]}".encode() + newline)
    return b"".join(updated)


def equal_number(left, right):
    try:
        a, b = Decimal(left), Decimal(right)
        return a.is_finite() and b.is_finite() and a == b
    except (InvalidOperation, TypeError):
        return False


class System:
    def __init__(self, manifest):
        self.m = manifest
        self.domain = f'gui/{manifest["uid"]}'
        self.service = f'{self.domain}/{manifest["label"]}'
        self.plist = Path.home() / "Library/LaunchAgents" / (manifest["label"] + ".plist")

    @staticmethod
    def run(*args):
        # Never print subprocess output: launchctl may contain inherited secrets.
        return subprocess.run(args, capture_output=True, text=True, timeout=25,
                              env={"HOME": str(Path.home()), "PATH": "/usr/bin:/bin",
                                   "LANG": "en_US.UTF-8"})

    def syntax(self, bundle):
        if self.run(self.m["node"], "--check", str(bundle)).returncode:
            raise Refused("Candidate JavaScript syntax check failed.")
        if self.run("/usr/bin/plutil", "-lint", str(self.plist)).returncode:
            raise Refused("Installed launchd plist is invalid.")

    def state(self):
        result = self.run("/bin/launchctl", "print", self.service)
        if result.returncode:
            if f'Could not find service "{self.m["label"]}"' in result.stderr:
                return False, None
            raise Refused("Cannot determine service state.")
        match = re.search(r"^\s*pid = (\d+)\s*$", result.stdout, re.MULTILINE)
        return True, int(match[1]) if match else None

    def listeners(self):
        result = self.run("/usr/sbin/lsof", "-nP", "-t",
                          f'-iTCP:{self.m["healthPort"]}', "-sTCP:LISTEN")
        if result.returncode and not (result.returncode == 1 and not result.stdout.strip()
                                      and not result.stderr.strip()):
            raise Refused("Cannot determine health-port ownership.")
        return {int(line) for line in result.stdout.splitlines() if line.isdigit()}

    def health(self):
        with urllib.request.urlopen(self.m["healthUrl"], timeout=4) as response:
            return json.load(response)

    def precheck(self):
        loaded, pid = self.state()
        if loaded and not pid:
            raise Refused("Loaded service has no live PID; inspect before switching.")
        if self.listeners() != ({pid} if pid else set()):
            raise Refused("Unexpected health-port owner.")
        if pid:
            value = self.health()
            if value.get("executionInFlight") is not False:
                raise Refused("Liquidation execution may be in flight; retry later.")
            if value.get("status") != "ok":
                raise Refused("Current service is not healthy; inspect before switching.")
        self.nonces()  # Fail before stopping if there is already unresolved activity.
        return pid

    def rpc(self, url, method, params):
        result = subprocess.run(
            [self.m["node"], "--input-type=module", "-e", NODE_RPC],
            input=json.dumps({"url": url, "method": method, "params": params}),
            capture_output=True, text=True, timeout=15,
            env={"HOME": str(Path.home()), "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"},
        )
        try:
            value = json.loads(result.stdout)["result"]
            if result.returncode or not re.fullmatch(r"0x[0-9a-fA-F]+", value):
                raise ValueError()
            return int(value, 16)
        except (KeyError, ValueError, TypeError):
            raise Refused("Read-only nonce RPC failed; no restart permitted.") from None

    def nonces(self):
        values = []
        for endpoint in self.m["rpcReadEndpoints"]:
            if self.rpc(endpoint, "eth_chainId", []) != 8453:
                raise Refused("Read-only RPC is not Base.")
            values.extend(self.rpc(endpoint, "eth_getTransactionCount", [self.m["eoa"], tag])
                          for tag in ("latest", "pending"))
        if len(set(values)) != 1:
            raise Refused("Pending nonce or RPC disagreement; do not start the service.")
        return values[0]

    def stop(self):
        loaded, pid = self.state()
        if loaded and self.run("/bin/launchctl", "bootout", self.domain, str(self.plist)).returncode:
            raise Refused("Service stop failed; refusing file replacement.")
        deadline = time.monotonic() + 25
        while pid and time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.25)
        else:
            if pid:
                raise Refused("Old PID survived stop; refusing file replacement.")
        if self.state()[0] or self.listeners():
            raise Refused("Service/listener survived stop.")

    def reconcile(self):
        time.sleep(8)
        first = self.nonces()
        time.sleep(4)
        if self.nonces() != first:
            raise Refused("Nonce changed after stop; service remains stopped.")

    def start(self):
        if self.run("/bin/launchctl", "bootstrap", self.domain, str(self.plist)).returncode:
            raise Refused("launchctl bootstrap failed.")

    def prepare_startup(self, expected):
        self.startup_expected = expected
        self.stdout_log = Path(self.m.get("stdoutLog", str(
            Path.home() / "Library/Logs/morpho-blue-liquidator.out.log")))
        if self.stdout_log.is_symlink():
            raise Refused("Startup log is a symlink.")
        self.log_offset = self.stdout_log.stat().st_size if self.stdout_log.exists() else 0

    def startup_matches(self):
        try:
            if self.stdout_log.is_symlink() or self.stdout_log.stat().st_size < self.log_offset:
                return False
            with self.stdout_log.open("rb") as source:
                source.seek(self.log_offset)
                text = source.read(1_000_000).decode("utf-8", errors="replace")
        except OSError:
            return False
        expected = self.startup_expected
        mode = "LIVE" if expected["LIVE_TRADING"] == "true" else "DRY-RUN"
        identity = f'markets={expected["MARKET_IDS_8453"]} assets={expected["ALLOWED_ASSETS_8453"]}'
        if f"[教学][启动] 模式={mode}，chainId=8453" not in text or identity.lower() not in text.lower():
            return False
        desired_cap = json.loads(expected.get("MARKET_MAX_REPAY_USD_8453", "{}"))
        for line in text.splitlines():
            if "[教学][风控]" not in line:
                continue
            if any(not (match := re.search(rf'\b{key}=([^\s]+)', line)) or
                   not equal_number(match[1], expected[key]) for key in NUMERIC_GLOBALS):
                continue
            match = re.search(r"MARKET_MAX_REPAY_USD=(\{.*\})", line)
            candidate_cap = re.search(r"FLASHBLOCKS_MAX_CANDIDATES=(\d+)", line)
            # Original bundle predates this field; new profiles must report
            # the configured cap, not the current number of sampled positions.
            if len(expected["MARKET_IDS_8453"].split(",")) > 2 and not candidate_cap:
                continue
            if candidate_cap and candidate_cap[1] != expected["FLASHBLOCKS_MAX_CANDIDATES"]:
                continue
            try:
                if (json.loads(match[1]) if match else {}) == desired_cap:
                    return True
            except ValueError:
                pass
        return False

    def ready(self, old_pid):
        deadline, previous, progress, seen_pid = time.monotonic() + 120, None, 0, None
        while time.monotonic() < deadline:
            loaded, pid = self.state()
            if loaded and pid and pid != old_pid and self.listeners() == {pid}:
                if seen_pid != pid:
                    seen_pid, previous, progress = pid, None, 0
                try:
                    value = self.health()
                    count = value.get("processedScans", 0)
                    fresh = (value.get("status") == "ok" and value.get("running") is True
                             and value.get("lastScanAgeMs", 999999) < 15000
                             and value.get("consecutiveFailures", 1) == 0
                             and value.get("consecutiveExecutionFailures", 1) == 0)
                    progress = progress + 1 if fresh and previous is not None and count > previous else 0
                    previous = count
                    if progress >= 2 and self.startup_matches():
                        return {"pid": pid, "processedScans": count}
                except (OSError, ValueError, TypeError):
                    previous, progress = None, 0
            else:
                previous, progress, seen_pid = None, 0, None
            time.sleep(1)
        raise Refused("New process/port/fresh-scan verification failed.")


class Switch:
    def __init__(self, manifest_path, backend=None):
        self.path = Path(manifest_path).resolve()
        self.release = self.path.parent
        self.manifest_digest = sha(self.path)
        self.m = json.loads(self.path.read_text())
        if self.m.get("schemaVersion") != 1 or not re.fullmatch(r"[A-Za-z0-9._-]+", self.m["releaseId"]):
            raise Refused("Unsupported manifest schema/release ID.")
        self.root = Path(self.m["runtimeRoot"])
        if not self.root.is_absolute() or self.root.is_symlink():
            raise Refused("Runtime root must be an absolute real directory.")
        self.bundle, self.env = self.root / "liquidator.cjs", self.root / ".env"
        self.private = self.root / ".market-expansion-backups" / self.m["releaseId"]
        self.baseline = self.private / "baseline"
        self.state_path = self.private / "state.json"
        self.lock = self.root / ".market-expansion-switch.lock"
        self.backend = backend or System(self.m)

    def artifact(self, spec):
        path = self.release / spec["path"]
        if path.is_symlink() or not path.resolve().is_relative_to(self.release):
            raise Refused("Release artifact escapes release directory.")
        if sha(path) != spec["sha256"]:
            raise Refused("Release artifact checksum mismatch.")
        return path

    def state(self):
        if not self.state_path.exists():
            return {"profile": "original", "envSha256": self.m["originalEnvSha256"],
                    "bundleSha256": self.m["previous"]["sha256"]}
        if self.state_path.is_symlink():
            raise Refused("Private state is a symlink.")
        return json.loads(self.state_path.read_text())

    def profiles(self):
        result = {}
        for name in ("kta", "expanded"):
            raw = self.artifact(self.m["profiles"][name]).read_bytes()
            values = public_values(raw, EDITABLE | GLOBALS)
            if set(values) != EDITABLE | GLOBALS:
                raise Refused("Candidate profile is missing required public fields.")
            expected_markets = [*ORIGINAL, KTA] + ([DOGE] if name == "expanded" else [])
            expected_assets = [*ASSETS] + ([DOGE_ASSET] if name == "expanded" else [])
            if values["MARKET_IDS_8453"].lower().split(",") != expected_markets:
                raise Refused("Candidate market list differs from reviewed expansion.")
            if values["ALLOWED_ASSETS_8453"].lower().split(",") != expected_assets:
                raise Refused("Candidate asset list differs from reviewed expansion.")
            if values["FLASHBLOCKS_MAX_CANDIDATES"] != str(len(expected_markets) * 25):
                raise Refused("Candidate count differs from reviewed expansion.")
            caps = json.loads(values["MARKET_MAX_REPAY_USD_8453"])
            if caps != ({DOGE: 10} if name == "expanded" else {}):
                raise Refused("Candidate per-market repayment cap is not the reviewed cap.")
            if values["LIVE_TRADING"] != "false" or values["HEALTH_SERVER_HOST"] != "127.0.0.1" or values["HEALTH_SERVER_PORT"] != "39002":
                raise Refused("Candidate must remain an isolated dry-run overlay.")
            for key in NUMERIC_GLOBALS:
                if not equal_number(values[key], self.m["expectedGlobals"][key]):
                    raise Refused("Candidate global risk values differ from approved runtime baseline.")
            result[name] = values
        return result

    def validate(self):
        if os.getuid() != self.m["uid"] or sha(self.path) != self.manifest_digest:
            raise Refused("User identity or manifest changed; re-review required.")
        if set(self.m["expectedGlobals"]) != GLOBALS:
            raise Refused("Manifest must identify all protected public globals.")
        for directory in (self.root / ".market-expansion-backups", self.private, self.baseline):
            if directory.is_symlink():
                raise Refused("Private backup/state directory is a symlink.")
        if self.m["healthUrl"] != f'http://127.0.0.1:{self.m["healthPort"]}/health/ready':
            raise Refused("Health endpoint must be the fixed loopback listener.")
        if str(self.m["healthPort"]) != self.m["expectedGlobals"]["HEALTH_SERVER_PORT"]:
            raise Refused("Manifest health port mismatch.")
        if len(set(self.m["rpcReadEndpoints"])) < 2 or any(not url.startswith("https://") for url in self.m["rpcReadEndpoints"]):
            raise Refused("At least two HTTPS read-only RPC endpoints are required.")
        required_immutable = {str(self.root / "runtime-launcher.sh"),
                              str(Path.home() / "Library/LaunchAgents" / (self.m["label"] + ".plist"))}
        if not required_immutable.issubset(self.m["immutableFiles"]):
            raise Refused("Manifest must pin launcher and installed plist fingerprints.")
        for filename, expected in self.m["immutableFiles"].items():
            if sha(filename) != expected:
                raise Refused("Pinned launcher/plist/configuration drift; refusing switch.")
        candidate = self.artifact(self.m["candidate"])
        self.artifact(self.m["previous"])
        code = candidate.read_bytes()
        if b"MARKET_MAX_REPAY_USD_" not in code or b"marketMaxRepayUsd" not in code:
            raise Refused("Candidate bundle lacks required per-market cap implementation markers.")
        profiles = self.profiles()
        state = self.state()
        if state.get("profile") not in ("original", "kta", "expanded"):
            raise Refused("Unknown private activation state.")
        expected_bundle = self.m["previous" if state["profile"] == "original" else "candidate"]["sha256"]
        if state["bundleSha256"] != expected_bundle or sha(self.bundle) != expected_bundle or sha(self.env) != state["envSha256"]:
            raise Refused("Runtime bundle/env drift; refusing overwrite.")
        if self.baseline.exists():
            if sha(self.baseline / "original.env") != self.m["originalEnvSha256"] or sha(self.baseline / "original.cjs") != self.m["previous"]["sha256"]:
                raise Refused("Private original backup checksum mismatch.")
            metadata = json.loads((self.baseline / "backup-manifest.json").read_text())
            if metadata != {"releaseId": self.m["releaseId"],
                            "envSha256": self.m["originalEnvSha256"],
                            "bundleSha256": self.m["previous"]["sha256"]}:
                raise Refused("Original backup belongs to a different release/configuration.")
        elif state["profile"] != "original":
            raise Refused("Activated state has no original private backup.")
        self.backend.syntax(candidate)
        return profiles, state

    def check_globals(self, raw):
        actual = public_values(raw, GLOBALS)
        for key, expected in self.m["expectedGlobals"].items():
            if key not in actual or (not equal_number(actual[key], expected) if key in NUMERIC_GLOBALS else actual[key] != expected):
                raise Refused("Protected runtime global differs from approved baseline.")

    def backup(self, directory, env_data, bundle_data):
        for parent in (self.root / ".market-expansion-backups", self.private, directory):
            if parent.is_symlink():
                raise Refused("Private backup path must not be a symlink.")
        directory.mkdir(parents=True, mode=0o700)
        for parent in (self.root / ".market-expansion-backups", self.private, directory):
            if parent.is_symlink():
                raise Refused("Private backup path must not be a symlink.")
            parent.chmod(0o700)
        atomic_write(directory / "original.env", env_data)
        atomic_write(directory / "original.cjs", bundle_data)
        atomic_write(directory / "backup-manifest.json", (json.dumps({
            "releaseId": self.m["releaseId"], "envSha256": digest_bytes(env_data),
            "bundleSha256": digest_bytes(bundle_data),
        }, indent=2) + "\n").encode())

    def install(self, bundle_data, env_data):
        atomic_write(self.bundle, bundle_data)
        atomic_write(self.env, env_data)
        atomic_write(self.root / "liquidator.cjs.sha256",
                     f'{digest_bytes(bundle_data)}  {self.bundle}\n'.encode())

    def perform(self, action="check", profile=None, tty=None, confirm=None):
        profiles, before_state = self.validate()
        if self.lock.exists():
            raise Refused("Another operator transition holds the lock.")
        if action in ("check", "preflight"):
            loaded, pid = self.backend.state()
            if action == "preflight":
                pid = self.backend.precheck()
            return {"actionTaken": "none", "checks": "passed", "profile": before_state["profile"],
                    "serviceLoaded": loaded, "pid": pid, "rpcAndExecutionPreflight": action == "preflight"}
        if action not in ("activate", "rollback") or (action == "activate" and profile not in profiles):
            raise Refused("Expected activate kta|expanded or rollback.")
        if not (sys.stdin.isatty() if tty is None else tty):
            raise Refused("Interactive operator terminal required.")
        token = f'ACTIVATE {profile}' if action == "activate" else "ROLLBACK ORIGINAL"
        answer = (confirm or input)(f"将保留 LIVE/钱包/RPC/全局风控，只切换已验收市场。请输入 {token}: ")
        if answer.strip() != token:
            raise Refused("Cancelled; no service/configuration changes.")
        self.lock.mkdir(mode=0o700)
        stopped = swapped = False
        before_env = before_bundle = None
        try:
            profiles, before_state = self.validate()  # Recheck after confirmation/lock.
            old_pid = self.backend.precheck()
            # This is the first content read of the runtime env. It is reached
            # only in a human-confirmed operator invocation, never by check.
            before_env, before_bundle = self.env.read_bytes(), self.bundle.read_bytes()
            self.check_globals(before_env)
            if not self.baseline.exists():
                if action == "rollback":
                    raise Refused("No confirmed activation backup exists; nothing to roll back.")
                self.backup(self.baseline, before_env, before_bundle)
            baseline_env = (self.baseline / "original.env").read_bytes()
            self.check_globals(baseline_env)
            expected_current = baseline_env if before_state["profile"] == "original" else patch_env(baseline_env, profiles[before_state["profile"]])
            if expected_current != before_env:
                raise Refused("Runtime protected bytes differ from original plus reviewed overlay.")
            target_profile = profile if action == "activate" else "original"
            target_env = patch_env(baseline_env, profiles[profile]) if action == "activate" else baseline_env
            target_bundle = self.artifact(self.m["candidate"]).read_bytes() if action == "activate" else (self.baseline / "original.cjs").read_bytes()
            self.check_globals(target_env)
            transaction = Path(tempfile.mkdtemp(prefix="transition-", dir=self.private))
            transaction.chmod(0o700)
            atomic_write(transaction / "before.env", before_env)
            atomic_write(transaction / "before.cjs", before_bundle)
            self.backend.stop()
            stopped = True
            self.backend.reconcile()
            self.validate()  # Config/bundle/plist/launcher fingerprints immediately before write.
            swapped = True  # Before the first replace; even partial installation must restore.
            self.install(target_bundle, target_env)
            after_state = {"profile": target_profile, "envSha256": digest_bytes(target_env),
                           "bundleSha256": digest_bytes(target_bundle)}
            atomic_write(self.state_path, (json.dumps(after_state, indent=2) + "\n").encode())
            self.validate()
            # No process was running while writes occurred, but RPC settlement
            # can still change independently: reconcile once more before start.
            self.backend.reconcile()
            self.backend.prepare_startup(public_values(target_env, EDITABLE | GLOBALS))
            self.backend.start()
            ready = self.backend.ready(old_pid)
            self.validate()
            return {"action": action, **after_state, **ready,
                    "notice": "Scanner liveness, not a liquidation/profit guarantee."}
        except BaseException:
            if swapped:
                # Stop before restoring code/env. If stopping cannot be proved,
                # fail loudly without swapping beneath a possibly live process.
                self.backend.stop()
                self.install(before_bundle, before_env)
                atomic_write(self.state_path, (json.dumps(before_state, indent=2) + "\n").encode())
                print("已还原本次操作前 bundle/env，服务保持停止；需人工核对 nonce 后再操作。", file=sys.stderr)
            elif stopped:
                print("校验失败，文件未切换，服务保持停止。", file=sys.stderr)
            raise
        finally:
            self.lock.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("action", choices=("check", "preflight", "activate", "rollback"), nargs="?", default="check")
    parser.add_argument("profile", choices=("kta", "expanded"), nargs="?")
    args = parser.parse_args()
    try:
        print(json.dumps(Switch(args.manifest).perform(args.action, args.profile), ensure_ascii=False, indent=2))
        return 0
    except BaseException as error:
        # Never print arbitrary exception strings: they can contain env/RPC data.
        message = str(error) if isinstance(error, Refused) else type(error).__name__
        print(f"操作中止：{message}；没有自动恢复启动。", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
