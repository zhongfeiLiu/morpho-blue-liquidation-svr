import fs from 'node:fs/promises';
import path from 'node:path';
import { startVitest } from 'vitest/node';
if (!process.env.RELEASE_TEST_OUTPUT || !process.env.RELEASE_FORK_BLOCK) throw Error('Use the isolated Python runner');
const ctx=await startVitest('test',['apps/client/test/vitest/execution/baseReleaseReadiness.test.ts'],{watch:false,setupFiles:['./vitest.unit.setup.ts'],testTimeout:180000,hookTimeout:180000,maxWorkers:1,minWorkers:1});
if(!ctx)throw Error('Vitest did not start');
const files=ctx.state.getFiles(),tests=[];
function visit(t){if(t.type==='test')tests.push({name:t.name,state:t.result?.state,duration:t.result?.duration});for(const c of t.tasks??[])visit(c);}
for(const f of files)visit(f);
const errors=ctx.state.getUnhandledErrors().length;
const passed=files.length===1&&tests.length===4&&tests.every(t=>t.state==='pass')&&files.every(f=>f.result?.state==='pass')&&ctx.state.getCountOfFailedTests()===0&&errors===0;
const result={passed,tests,unhandledErrors:errors,localForkOnly:true,historicalProfitReplay:false};
await fs.writeFile(path.join(process.env.RELEASE_TEST_OUTPUT,'result.json'),JSON.stringify(result,null,2));
console.log('STRICT_RELEASE_RESULT',JSON.stringify(result));
await ctx.close();process.exitCode=passed?0:1;
