#!/usr/bin/env python3
"""Bounded, dotenv-free Base fork acceptance. Never controls the live service.
Only the spawned loopback Anvil receives fixture writes and test signatures.
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys

PROJECT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--block', type=int, help='Pin an existing Base block; otherwise pin latest once.')
parser.add_argument('--output', type=Path, help='New report directory; existing directories are refused.')
parser.add_argument('--upstream', choices=['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], default='https://base-rpc.publicnode.com')
args = parser.parse_args()
if args.block is not None and args.block <= 0:
    parser.error('--block must be positive')
node = shutil.which('node')
if not node:
    parser.error('Node.js 22 is required')
output = (args.output or PROJECT / 'outputs' / ('base-expansion-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ'))).resolve()
output.mkdir(parents=True, exist_ok=False)
# No inherited wallet, provider credentials, NODE_OPTIONS or TLS bypass settings.
env = {'HOME': str(Path.home()), 'PATH': str(Path(node).parent) + ':/opt/homebrew/bin:/usr/bin:/bin', 'LANG': 'en_US.UTF-8'}
probe = r'''
const [url,tag]=process.argv.slice(1);
const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_getBlockByNumber',params:[tag,false]}),signal:AbortSignal.timeout(12000),redirect:'error'});
const p=await r.json();if(!r.ok||p.error||!p.result?.number)throw Error('Cannot pin Base fork');
console.log(JSON.stringify({block:Number(BigInt(p.result.number)),hash:p.result.hash,timestamp:p.result.timestamp,baseFeePerGas:p.result.baseFeePerGas}));
'''
try:
    tag = hex(args.block) if args.block else 'latest'
    head = json.loads(subprocess.check_output([node, '--input-type=module', '-e', probe, args.upstream, tag], cwd=PROJECT, env=env, text=True, timeout=18))
    if args.block and head['block'] != args.block:
        raise RuntimeError('RPC returned a different block')
    (output / 'fork-head.json').write_text(json.dumps(head, indent=2) + '\n')
    env.update({'RPC_URL_8453': args.upstream, 'BASE_FORK_BLOCK': str(head['block']), 'BASE_EXPANSION_OUTPUT': str(output)})
    with (output / 'base-expansion-fork.log').open('w') as log:
        log.write('PINNED_READONLY_UPSTREAM ' + json.dumps(head) + '\n'); log.flush()
        child = subprocess.Popen([node, str(PROJECT / 'ops/test-base-expansion.mjs')], cwd=PROJECT, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = child.wait(timeout=900)
        except subprocess.TimeoutExpired:
            code = 124
        finally:
            # Kill only this invocation's process group, never unrelated Anvil/bot PIDs.
            try: os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError: pass
            try: child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                child.wait()
        log.write('\nISOLATED_FORK_EXIT ' + str(code) + '\n')
    print(json.dumps({'output': str(output), 'block': head['block'], 'exitCode': code}))
    sys.exit(code)
except Exception as error:
    (output / 'runner-error.json').write_text(json.dumps({'error': str(error), 'complete': False}, indent=2) + '\n')
    raise
