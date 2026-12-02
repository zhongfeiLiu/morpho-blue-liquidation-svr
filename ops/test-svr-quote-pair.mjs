// Local EVM only; zero signed/broadcast transactions, no deployments or wallet files.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {createRequire} from 'node:module';
import {createPublicClient,custom,encodeAbiParameters,parseAbi} from 'viem';
import {SVR_BASE as B} from '../apps/config/dist/svrAtlas.js';
import {quotePair} from '../apps/client/src/svr/quotePair.ts';
const require=createRequire(import.meta.url);
const solc=require('../node_modules/.pnpm/node_modules/solc');
const source=`pragma solidity 0.8.26; contract MockQuoter {
 function quoteExactInput(bytes memory path,uint256 amount) external pure returns(uint256,uint160[] memory,uint32[] memory,uint256) {
  (uint256 mode,uint256 fixedOutput)=abi.decode(path,(uint256,uint256));
  require(mode!=2,"mock-liquidity-failed");
  return (mode==1?amount:fixedOutput,new uint160[](0),new uint32[](0),1);
 }
}`;
const compiled=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{'Mock.sol':{content:source}},settings:{optimizer:{enabled:true,runs:200},evmVersion:'cancun',outputSelection:{'*':{'*':['evm.deployedBytecode.object']}}}})));
assert.ok(!(compiled.errors??[]).some(x=>x.severity==='error'));
const mockCode='0x'+compiled.contracts['Mock.sol'].MockQuoter.evm.deployedBytecode.object;
const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.on('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const home=fs.mkdtempSync(path.join(os.tmpdir(),'svr-quote-pair-offline-'));
const child=spawn('/opt/homebrew/bin/anvil',['--silent','--host','127.0.0.1','--port',String(port),'--chain-id','31337'],{cwd:home,env:{HOME:home,PATH:'/usr/bin:/bin:/opt/homebrew/bin'},stdio:'ignore'});
let calls=0;
const client=createPublicClient({transport:custom({request:async({method,params})=>{
 assert.ok(['eth_chainId','eth_call'].includes(method),'forbidden test RPC method');calls++;
 const response=await fetch(`http://127.0.0.1:${port}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:calls,method,params}),signal:AbortSignal.timeout(2000)});
 const result=await response.json();if(result.error)throw Error(result.error.message);return result.result;
}},{retryCount:0})});
const mockClient={call:params=>client.call({...params,stateOverride:[{address:B.quoter,code:mockCode}]})};
const pathData=(mode,fixed=0n)=>encodeAbiParameters([{type:'uint256'},{type:'uint256'}],[BigInt(mode),fixed]);
const abi=parseAbi(['function quoteExactInput(bytes path,uint256 amountIn) returns(uint256,uint160[],uint32[],uint256)']);
const input=(raw,repay=1n,slippage=50n)=>({collateralToLoan:pathData(0,raw),loanToNative:pathData(1),seizedAssets:1000n,maxRepaidAssets:repay,slippageBps:slippage,blockNumber:0n});
let tests=0;
try {
 for(let i=0;i<100;i++){try{if(await client.getChainId()===31337)break;}catch{}if(child.exitCode!==null)throw Error('local Anvil exited');await new Promise(r=>setTimeout(r,30));}
 for(const [raw,repay,slippage] of [[1100000000n,950000000n,50n],[10003n,1n,3333n],[(1n<<256n)-1n,1n,1n],[100n,100n,0n],[100n,99n,100n],[100n,1n,10000n],[100n,1n,0n]]){
  const x=input(raw,repay,slippage), result=await quotePair(mockClient,x);
  const old=await client.simulateContract({address:B.quoter,abi,functionName:'quoteExactInput',args:[x.collateralToLoan,x.seizedAssets],blockNumber:0n,stateOverride:[{address:B.quoter,code:mockCode}]});
  const minLoan=(old.result[0]*(10000n-slippage))/10000n;
  const expectedNative=minLoan>repay?(await client.simulateContract({address:B.quoter,abi,functionName:'quoteExactInput',args:[x.loanToNative,minLoan-repay],blockNumber:0n,stateOverride:[{address:B.quoter,code:mockCode}]})).result[0]:0n;
  assert.deepEqual(result,[old.result[0],expectedNative]);tests++;
 }
 const below=input(100n,100n,0n);below.loanToNative=pathData(2);
 assert.deepEqual(await quotePair(mockClient,below),[100n,0n]);tests++;
 for(const leg of ['collateralToLoan','loanToNative']){const x=input(1000n);x[leg]=pathData(2);await assert.rejects(quotePair(mockClient,x),/deployless-quote-pair-failed/);tests++;}
 for(const overrides of [{seizedAssets:0n},{maxRepaidAssets:0n},{slippageBps:10001n},{slippageBps:-1n}]){await assert.rejects(quotePair(mockClient,{...input(1000n),...overrides}),/invalid-input/);tests++;}
 for(const data of [undefined,'0x','0x1234']){await assert.rejects(quotePair({call:async()=>({data})},input(1000n)),/invalid-return-data/);tests++;}
 console.log(JSON.stringify({tests,passed:true,localOnly:true,rpcMethods:['eth_chainId','eth_call'],stateOverrideOnly:true,signed:false,broadcast:false,deployed:false}));
}finally{child.kill('SIGTERM');await new Promise(r=>child.once('exit',r));fs.rmSync(home,{recursive:true,force:true});}
