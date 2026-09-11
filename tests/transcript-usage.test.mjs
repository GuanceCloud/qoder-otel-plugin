import test from 'node:test';
import assert from 'node:assert/strict';
import {collectLlmEvents, perCallUsage, parseTurn, buildSpans} from '../src/qoder-hook-wrapper.js';
import {buildQoderMetrics} from '../src/qoder-metrics.js';
const user = {type:'user', timestamp:'2026-09-11T02:00:00.000Z', message:{role:'user',content:'Read demo'}};
const a = (id,input,output,cache) => ({type:'assistant',uuid:id,timestamp:'2026-09-11T02:00:01.000Z',message:{role:'assistant',model:'demo/model',content:[{type:'text',text:'done'}],usage:{input_tokens:input,output_tokens:output,cache_read_input_tokens:cache}}});
test('transcript wins over DB and cache is already included',()=>{
 const events=collectLlmEvents([user,a('a',3648,49,2048)],[{usage:{prompt_tokens:999,completion_tokens:999}}]);
 assert.deepEqual(perCallUsage(events[0].tokenInfo.usage),{inputTokens:3648,outputTokens:49,cachedTokens:2048,promptTokens:3648});
});
test('repeated stream snapshots in one block are not summed',()=>{
 const blocks=collectLlmEvents([user,a('a',3648,20,2048),a('a',3648,49,2048)]);
 assert.equal(blocks.length,1);assert.equal(perCallUsage(blocks[0].tokenInfo.usage).outputTokens,49);
});
test('legacy DB usage still works; missing usage stays missing; zero is valid',()=>{
 const e=a('a',0,0,0);delete e.message.usage;
 assert.equal(perCallUsage(collectLlmEvents([user,e],[{usage:{prompt_tokens:9,completion_tokens:2}}])[0].tokenInfo.usage).inputTokens,9);
 assert.equal(collectLlmEvents([user,e])[0].tokenInfo,undefined);
 assert.equal(perCallUsage({input_tokens:0,output_tokens:0}).outputTokens,0);
});
test('two calls have exact turn totals and token metrics derive only from LLMs',()=>{
 const events=[user,a('a',3648,49,2048),{type:'user',timestamp:'2026-09-11T02:00:02.000Z',message:{role:'user',content:[{type:'tool_result',tool_use_id:'t',content:'marker'}]}},{...a('b',3735,13,3072),timestamp:'2026-09-11T02:00:03.000Z'}];
 const hook={session_id:'test-session',cwd:'/demo',transcript_path:'/demo/session.jsonl'};
 const turn=parseTurn(events,hook,{rows:[],latest:{}});
 const spans=buildSpans({max_chars:1000},hook,turn);
 const root=spans.find(s=>s.name==='invoke_agent');
 assert.equal(root.attributes['gen_ai.usage.input_tokens'],7383);
 assert.equal(root.attributes['gen_ai.usage.output_tokens'],62);
 assert.equal(root.attributes['gen_ai.usage.cache_read.input_tokens'],5120);
 const llms=spans.filter(s=>s.name==='llm');assert.equal(llms.length,2);
 assert.equal(llms[0].attributes['gen_ai.request.model'],'demo/model');
 assert.equal(spans.find(s=>s.name==='assistant').attributes['gen_ai.usage.input_tokens'],undefined);
 assert.equal(buildQoderMetrics(spans).filter(m=>m.name==='gen_ai.client.token.usage').length,4);
});
