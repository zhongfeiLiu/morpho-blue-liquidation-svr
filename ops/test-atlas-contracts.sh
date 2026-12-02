#!/usr/bin/env bash
# No RPC, wallet, .env, deployment, signing or transaction broadcasting.
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
contract_root="$repo_root/contracts/atlas"
python3 - "$contract_root" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
for source in json.loads((root / 'vendor/manifest.json').read_text()):
    dirname = 'atlas' if source['repository'] == 'FastLane-Labs/atlas' else 'solady'
    path = root / 'vendor' / dirname / source['path']
    assert hashlib.sha256(path.read_bytes()).hexdigest() == source['sha256'], f'vendor changed: {path}'
print('Pinned vendor SHA-256 checks passed.')
PY
forge test --root "$contract_root" --offline -vv
python3 - "$contract_root" <<'PY'
import json, pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1])
actual = json.loads(subprocess.check_output(['forge', 'inspect', '--root', str(root), '--offline', 'MorphoAtlasSolver', 'abi', '--json']))
expected = json.loads((root / 'MorphoAtlasSolver.abi.json').read_text())
assert actual == expected, 'Regenerate contracts/atlas/MorphoAtlasSolver.abi.json after Solidity ABI changes.'
print('Compiler ABI matches committed integration ABI.')
PY
