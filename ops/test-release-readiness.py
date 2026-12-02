#!/usr/bin/env python3
"""Finite, dotenv-free acceptance on owned loopback forks. Never installs or restarts LIVE."""
import argparse,datetime,json,os,shutil,signal,subprocess,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--block',type=int,help='Replay the exact pinned Base height; never changes risk or execution deadlines.')
parser.add_argument('--block-tag',choices=['latest','pending'],default='pending',help='Exercise actual pending submission freshness by default; only disposable Anvil clock is advanced.')
args=parser.parse_args()
if args.block is not None and args.block <= 0: parser.error('--block must be positive')
OUT=ROOT/'outputs/release-readiness-20261011'/datetime.datetime.now(datetime.timezone.utc).strftime('fork-%Y%m%dT%H%M%SZ')
OUT.mkdir(parents=True,exist_ok=False)
node=shutil.which('node'); assert node
# No wallet, RPC credential, NODE_OPTIONS, or .env enters the test runner.
env={'HOME':str(Path.home()),'PATH':str(Path(node).parent)+':/opt/homebrew/bin:/usr/bin:/bin','LANG':'en_US.UTF-8'}
url='https://base-rpc.publicnode.com'
probe=r'''
const [url,tag]=process.argv.slice(1);
async function rpc(method,params){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(12000),redirect:'error'});const p=await r.json();if(!r.ok||p.error||p.result===undefined)throw Error('Read-only fork pin failed');return p.result;}
const head=await rpc('eth_getBlockByNumber',[tag,false]);const tip=await rpc('eth_maxPriorityFeePerGas',[]);console.log(JSON.stringify({block:Number(BigInt(head.number)),hash:head.hash,timestamp:head.timestamp,baseFeeWei:BigInt(head.baseFeePerGas).toString(),tipWei:BigInt(tip).toString()}));
'''
try:
 head=json.loads(subprocess.check_output([node,'--input-type=module','-e',probe,url,hex(args.block) if args.block else 'latest'],cwd=ROOT,env=env,text=True,timeout=30))
 if args.block: assert head['block']==args.block
 (OUT/'head.json').write_text(json.dumps(head,indent=2))
 env.update(RELEASE_FORK_UPSTREAM=url,RELEASE_FORK_BLOCK=str(head['block']),RELEASE_BASE_FEE_WEI=head['baseFeeWei'],RELEASE_TIP_WEI=head['tipWei'],RELEASE_TEST_OUTPUT=str(OUT),RELEASE_BLOCK_TAG=args.block_tag)
 with (OUT/'fork.log').open('w') as log:
  child=subprocess.Popen([node,str(ROOT/'ops/test-release-readiness.mjs')],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
  try: code=child.wait(timeout=900)
  except subprocess.TimeoutExpired: code=124
  finally:
   try: os.killpg(child.pid,signal.SIGTERM)
   except ProcessLookupError: pass
   try: child.wait(timeout=8)
   except subprocess.TimeoutExpired:
    os.killpg(child.pid,signal.SIGKILL);child.wait()
 (OUT/'runner.json').write_text(json.dumps({'exitCode':code,'upstream':url,'head':head,'blockTag':args.block_tag,'liveServiceTouched':False},indent=2))
 print(json.dumps({'output':str(OUT),'exitCode':code}));sys.exit(code)
except Exception as error:
 (OUT/'runner-error.json').write_text(json.dumps({'complete':False,'error':str(error)},indent=2));raise
