#!/usr/bin/env node
/**
 * Historical official Atlas Simulator harness. DEFAULT: decode fixtures only.
 * Optional --local-rpc http://127.0.0.1:18547 attaches ONLY to an already running
 * Anvil fork at the selected incident's block-1. No remote write transport exists.
 * For our solver, also pass --collateral-path 0x... --profit-path 0x....
 * Uses a fresh ephemeral test key in memory, locally funded/bonded; never .env.
 * Simulator intentionally relaxes auctioneer verification: NEVER live acceptance.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseAbi, decodeFunctionData, encodeFunctionData, parseEther, zeroAddress, toHex, keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { tsImport } from 'tsx/esm/api';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const options={};for(let i=2;i<process.argv.length;i+=2){assert(process.argv[i].startsWith('--')&&process.argv[i+1],'Options require values');options[process.argv[i].slice(2)]=process.argv[i+1];}
for(const k of Object.keys(options))assert(['local-rpc','case','collateral-path','profit-path','bid-wei'].includes(k),`Unknown option ${k}`);
const incident=JSON.parse(fs.readFileSync(path.join(root,'outputs/diagnosis-20260925/incident/multicall-report.json')));
const selected=Number(options.case??0);assert(Number.isInteger(selected)&&selected>=0&&selected<incident.cases.length);
const c=incident.cases[selected],txPath=path.join(root,`outputs/diagnosis-20260925/chain-preceding/tx-${c.hash}.json`);
const txRaw=fs.readFileSync(txPath),tx=JSON.parse(txRaw);
const U='(address from,address to,uint256 value,uint256 gas,uint256 maxFeePerGas,uint256 nonce,uint256 deadline,address dapp,address control,uint32 callConfig,uint32 dappGasLimit,uint32 solverGasLimit,uint24 bundlerSurchargeRate,address sessionKey,bytes data,bytes signature)';
const S='(address from,address to,uint256 value,uint256 gas,uint256 maxFeePerGas,uint256 deadline,address solver,address control,bytes32 userOpHash,address bidToken,uint256 bidAmount,bytes data,bytes signature)';
const D='(address from,address to,uint256 nonce,uint256 deadline,address control,address bundler,bytes32 userOpHash,bytes32 callChainHash,bytes signature)';
const metacallAbi=parseAbi([`function metacall(${U} userOp,${S}[] solverOps,${D} dAppOp,address gasRefundBeneficiary) payable returns(bool)`]);
const simulatorAbi=parseAbi([`function simSolverCall(${U} userOp,${S} solverOp,${D} dAppOp) payable returns(bool success,uint8 result,uint256 detail)`]);
const atlasAbi=parseAbi(['function SIMULATOR() view returns(address)','function VERIFICATION() view returns(address)','function depositAndBond(uint256 amount) payable','function balanceOfBonded(address) view returns(uint256)']);
const [userOp,originalSolvers,dAppOp]=decodeFunctionData({abi:metacallAbi,data:tx.input}).args;
const names=['Unknown','VerificationSimFail','PreOpsSimFail','UserOpSimFail','SolverSimFail','AllocateValueSimFail','SimulationPassed'];
const report={kind:'atlas-official-simulator-historical-harness',fullAtlasReplayPassed:false,deployableAcceptance:false,authenticationRelaxedByOfficialSimulator:true,originalTransaction:c.hash,forkBlock:c.block-1,sourceSha256:createHash('sha256').update(txRaw).digest('hex'),steps:[],limitations:['Official Simulator executes the pipeline but intentionally relaxes auctioneer/callChainHash authentication. This is not proof of gateway selection, real auctioneer signatures or settlement.','Any fresh deployment/funding/bonding here happens only on a verified loopback Anvil fork. No private key is printed or saved.','A Simulator success alone is not sufficient: inventory/gas/net-profit trace checks and live-access authorization remain separate acceptance requirements.']};
report.decoded={userOp:{...userOp,dataBytes:(userOp.data.length-2)/2,data:undefined,signature:userOp.signature==='0x'?'empty':'present'},solverCount:originalSolvers.length,dAppOp:{...dAppOp,signature:dAppOp.signature==='0x'?'empty':'present'},verifyCallChainHash:Boolean(userOp.callConfig&(1<<13))};
const finish=()=>console.log(JSON.stringify(report,(_k,v)=>typeof v==='bigint'?v.toString():v,2));
const errorText=e=>String(e.shortMessage??e.message??e).slice(0,2000);
const step=async(name,fn)=>{try{const value=await fn();report.steps.push({name,status:'completed',value});return value;}catch(e){report.steps.push({name,status:'blocked',error:errorText(e)});throw e;}};
if(!options['local-rpc']){report.nextStep='Start a separate Anvil fork at forkBlock and pass --local-rpc; current run decoded files only.';finish();process.exit(0);}
const url=new URL(options['local-rpc']);
assert(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash,'Only plain http://127.0.0.1:PORT is accepted');
const client=createPublicClient({chain:base,cacheTime:0,transport:http(url.toString(),{retryCount:0,timeout:120000})});
// Poll the receipt itself: auto-mining may finish before viem's block watcher subscribes.
// This never resubmits a transaction and is used only after loopback Anvil verification.
const localReceipt=async(hash)=>{
  const until=Date.now()+120000;
  while(Date.now()<until){
    try{return await client.getTransactionReceipt({hash});}
    catch(e){if(e.name!=='TransactionReceiptNotFoundError')throw e;}
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  throw new Error('local-receipt-timeout');
};
try{
  await step('verify-local-anvil',async()=>{
    const version=await client.request({method:'web3_clientVersion'});assert(/^anvil\//i.test(version),'Not Anvil');
    assert.equal(await client.getChainId(),8453);assert.equal(await client.getBlockNumber(),BigInt(c.block-1),'Fork must start exactly at block-1, before any deployment');
    return {version,endpoint:url.toString()};
  });
  const simulator=await step('load-real-atlas-simulator',()=>client.readContract({address:userOp.to,abi:atlasAbi,functionName:'SIMULATOR'}));
  const simulate=async(solverOp)=>{
    const r=await client.simulateContract({address:simulator,abi:simulatorAbi,functionName:'simSolverCall',args:[userOp,solverOp,dAppOp],gas:30000000n,gasPrice:userOp.maxFeePerGas});
    return {success:r.result[0],result:Number(r.result[1]),detail:r.result[2],resultName:names[Number(r.result[1])]??'unmapped'};
  };
  const positive=await step('original-solver-positive-control',()=>simulate(originalSolvers[0]));
  if(!positive.success)throw new Error('Original solver positive-control did not pass; do not attribute failure to our solver');
  if(!options['collateral-path']||!options['profit-path'])throw new Error('Our-solver replay blocked: supply independently verified fixed Uniswap SwapRouter02 paths via --collateral-path/--profit-path; original competitor calldata is not a reusable router quote');
  const {SVR_BASE:B,SVR_DOMAIN}=await tsImport('../apps/config/src/svrAtlas.ts',import.meta.url);
  const {solverTypes}=await tsImport('../apps/client/src/svr/protocol.ts',import.meta.url);
  const {liquidationSize}=await tsImport('../apps/client/src/svr/economics.ts',import.meta.url);
  const marketParams={...incident.params,lltv:BigInt(incident.params.lltv)};
  const prev=c.states.find(s=>s.block===c.block-1),after=c.states.find(s=>s.block===c.block);
  const first=c.events.find(e=>e.eventName==='Liquidate').args;
  const p=prev.results.find(r=>r.name==='position'&&r.borrower.toLowerCase()===first.borrower.toLowerCase()).value;
  const m=prev.results.find(r=>r.name==='market').value,newPrice=BigInt(after.results.find(r=>r.name==='price').value);
  const size=liquidationSize({borrowShares:BigInt(p[1]),collateral:BigInt(p[2])},{totalBorrowAssets:BigInt(m[2]),totalBorrowShares:BigInt(m[3])},newPrice,marketParams.lltv,2500n*10n**6n);assert(size);
  const bid=BigInt(options['bid-wei']??1);assert(bid>0n&&bid<=parseEther('0.001'),'Local replay bid limit');
  const artifact=JSON.parse(fs.readFileSync(path.join(root,'contracts/atlas/out/MorphoAtlasSolver.sol/MorphoAtlasSolver.json')));
  const account=privateKeyToAccount(generatePrivateKey()); // Test-only, ephemeral, never serialized.
  const wallet=createWalletClient({chain:base,account,transport:http(url.toString(),{retryCount:0,timeout:120000})});
  await step('fund-fresh-local-test-account',async()=>{await client.request({method:'anvil_setBalance',params:[account.address,toHex(parseEther('100'))]});return {address:account.address,localOnly:true};});
  const solver=await step('deploy-local-solver',async()=>{
    const h=await wallet.deployContract({abi:artifact.abi,bytecode:artifact.bytecode.object,args:[B.weth,B.atlas,account.address,B.morpho,B.router,marketParams,options['collateral-path'],options['profit-path'],{maxSeizedAssets:10n**30n,maxRepaidAssets:2500n*10n**6n,maxBidWei:parseEther('1'),minProfitWei:1n}],gas:8000000n});
    const receipt=await localReceipt(h);assert.equal(receipt.status,'success');assert(receipt.contractAddress);return receipt.contractAddress;
  });
  await step('bond-local-test-account',async()=>{
    const hash=await wallet.writeContract({address:B.atlas,abi:atlasAbi,functionName:'depositAndBond',args:[parseEther('1')],value:parseEther('1'),gas:1000000n});
    assert.equal((await localReceipt(hash)).status,'success');
    return await client.readContract({address:B.atlas,abi:atlasAbi,functionName:'balanceOfBonded',args:[account.address]});
  });
  const plan={marketParams,borrower:first.borrower,seizedAssets:size.seizedAssets,maxRepaidAssets:size.maxRepaidAssets,collateralToLoanPath:options['collateral-path'],loanToWethPath:options['profit-path'],minLoanOut:size.maxRepaidAssets+1n,minNativeOut:bid+1n,deadlineBlock:userOp.deadline};
  // Tiny bid only exercises execution. These are NOT production profitability parameters.
  const op={from:account.address,to:B.atlas,value:0n,gas:BigInt(userOp.solverGasLimit),maxFeePerGas:userOp.maxFeePerGas,deadline:userOp.deadline,solver,control:B.control,userOpHash:originalSolvers[0].userOpHash,bidToken:zeroAddress,bidAmount:bid,data:encodeFunctionData({abi:artifact.abi,functionName:'execute',args:[plan]})};
  const signature=await account.signTypedData({domain:SVR_DOMAIN,types:solverTypes,primaryType:'SolverOperation',message:op});
  const outcome=await step('our-solver-official-simulator',()=>simulate({...op,signature}));
  report.ourSolver={address:solver,codeHash:keccak256(await client.getCode({address:solver})),simulatorSuccess:outcome.success,profitabilityValidated:false,bidWei:bid,parameters:'execution-only bid, NOT production economics'};
}catch(e){report.blocked=errorText(e);process.exitCode=2;}
finish();
