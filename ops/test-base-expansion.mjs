// Invoked only by test-base-expansion.py with an isolated env and read-only upstream.
import fs from 'node:fs/promises';
import path from 'node:path';
if (!process.env.BASE_EXPANSION_OUTPUT || !process.env.BASE_FORK_BLOCK) throw Error('Use the isolated Python runner');
import { startVitest } from 'vitest/node';
const ctx=await startVitest('test',['apps/client/test/vitest/execution/baseMarketExpansion.test.ts'],{
 watch:false,setupFiles:['./vitest.unit.setup.ts'],testTimeout:180000,hookTimeout:180000,maxWorkers:1,minWorkers:1,
});
if(!ctx)throw Error('Vitest did not start');
const files=ctx.state.getFiles();
const tests=[];
function visit(task){if(task.type==='test')tests.push({name:task.name,state:task.result?.state,duration:task.result?.duration});for(const child of task.tasks??[])visit(child);}
for(const file of files)visit(file);
const failed=files.length!==1||tests.length!==5||tests.some(t=>t.state!=='pass')||files.some(f=>f.result?.state!=='pass')||ctx.state.getCountOfFailedTests()>0||ctx.state.getUnhandledErrors().length>0;
const report={files:files.map(f=>({path:f.filepath,state:f.result?.state})),tests,failedTestCount:ctx.state.getCountOfFailedTests(),unhandledErrorCount:ctx.state.getUnhandledErrors().length,passed:!failed};
await fs.writeFile(path.join(process.env.BASE_EXPANSION_OUTPUT,'fork-result.json'),JSON.stringify(report,null,2)+'\n');
console.log('STRICT_EXPANSION_RESULT',JSON.stringify(report));
await ctx.close();process.exitCode=failed?1:0;
