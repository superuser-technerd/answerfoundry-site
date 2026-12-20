import test from "node:test";
import assert from "node:assert/strict";
import {buildPrompts, runBatch, coverageIssue, VERSION, isControl, runOne, providers} from "../netlify/functions/_lib/engines.mjs";
import {scoreFromRuns} from "../netlify/functions/_lib/snapshot.mjs";
import {comparable, renderComparison} from "../netlify/functions/_lib/compare.mjs";
import {score, plan} from "../netlify/functions/_lib/score.mjs";
import {renderReport} from "../netlify/functions/_lib/render.mjs";

const intake = {business:"Harbor Dental", city:"Orlando, FL", service:"dentistry",
  competitors:["Oak Dental"], questions:["Why Harbor Dental?", "Who offers whitening?", "What does it cost?"], website:"https://harbor.example"};
const prompts = buildPrompts(intake);
const rows = ["openai","perplexity"].flatMap(providerId => prompts.map(p => ({
  ...p, prompt:p.text, platform:providerId, providerId, model:"fixture", version:VERSION,
  appeared: isControl(p) && providerId === "openai", ok:true, settings:{}, response:"Example"
})));
const source = {url:"https://harbor.example/dental",title:"Dentistry"};
const run = (id, prompt=prompts[0]) => runOne({provider:providers.find(p=>p.id===id),prompt,business:intake.business});
for (const p of providers) process.env[p.env] = "offline-fixture";
const reply = data => async () => Response.json(data);
globalThis.fetch = async () => { throw Error("No outbound requests in tests"); };

test("prompt budget reserves control, comparisons and custom questions are separate",()=>{
  assert.equal(prompts.length,9);
  assert.equal(prompts.filter(isControl).length,1);
  assert.equal(prompts.filter(p=>p.scored).length,5);
  assert.ok(prompts.filter(p=>p.scored).every(p=>!p.text.includes(intake.business)));
  assert.throws(()=>buildPrompts({...intake,service:"Harbor Dental"}));
});
test("opposing controls contribute 15 points regardless of order",()=>{
  assert.equal(scoreFromRuns(rows).score,15);
  assert.equal(scoreFromRuns([...rows].reverse()).score,15);
  assert.equal(scoreFromRuns(rows.filter(isControl)).score,null);
});
test("coverage excludes duplicate, failed and missing samples",()=>{
  assert.equal(coverageIssue(rows),null);
  assert.ok(coverageIssue(rows.slice(1)));
  assert.ok(coverageIssue([...rows.slice(1),rows[1]]));
  assert.ok(coverageIssue(rows,5,["gemini"]));
  assert.ok(coverageIssue(rows.map(r=>({...r,ok:false}))));
});
test("monthly trend withheld after a model, coverage or settings change",()=>{
  assert.ok(comparable(rows,[...rows].reverse()));
  for(const patch of [{model:"new"},{settings:{effort:"high"}},{version:"old"},{ok:false}]) {
    const current=[{...rows[0],...patch},...rows.slice(1)];
    assert.equal(comparable(rows,current),false);
    assert.match(renderComparison({baseline:rows,current}),/New measurement baseline/);
  }
});
test("OpenAI stores full evidence, usage and task-specific settings",async()=>{
  const body="Harbor Dental "+"x".repeat(5100);
  globalThis.fetch=reply({status:"completed",usage:{input_tokens:80},model:"fixture",output:[
    {type:"web_search_call",status:"completed",action:{sources:[source]}},
    {type:"message",content:[{type:"output_text",text:body,annotations:[{...source,type:"url_citation"}]}]}]});
  const r=await run("openai");
  assert.ok(r.ok); assert.ok(r.appeared); assert.equal(r.response,body);
  assert.deepEqual(r.citedDomains,["harbor.example"]); assert.equal(r.usage.input_tokens,80);
  assert.equal(r.settings.tool_choice,"required"); assert.ok(r.latencyMs>=0);
  if (!process.env.OPENAI_MODEL || process.env.OPENAI_MODEL==="gpt-6-luna") {
    assert.equal(r.settings.reasoning.effort,"low");
    assert.equal((await run("openai",prompts[5])).settings.reasoning.effort,"medium");
  }
});
test("reject ungrounded, incomplete and empty responses",async()=>{
  for(const data of [{status:"completed",output_text:"Harbor Dental"},{status:"incomplete",output_text:"partial"},{status:"completed"}]){
    globalThis.fetch=reply(data); assert.equal((await run("openai")).ok,false);
  }
  globalThis.fetch=reply({}); const r=await run("aioverview");
  assert.ok(r.absent); assert.equal(r.appeared,null);
});
test("Perplexity references only sources cited by result ID",async()=>{
  globalThis.fetch=reply({status:"completed",output:[{type:"message",content:[{type:"output_text",text:"Harbor Dental [2]"}]},
    {type:"search_results",results:[{id:1,url:"https://other.example"},{id:2,...source}]}]});
  const r=await run("perplexity"); assert.ok(r.ok); assert.equal(r.sources.length,2);
  assert.deepEqual(r.citedDomains,["harbor.example"]);
});
test("Claude tool errors and pauses are excluded",async()=>{
  for (const stop_reason of ["pause_turn","end_turn"]){
    globalThis.fetch=reply({stop_reason,content:[{type:"web_search_tool_result",content:{type:"web_search_tool_result_error"}},{type:"text",text:"partial"}]});
    assert.equal((await run("anthropic")).ok,false);
  }
  globalThis.fetch=reply({stop_reason:"end_turn",content:[{type:"web_search_tool_result",content:[source]},{type:"text",text:"Harbor Dental",citations:[source]}]});
  assert.ok((await run("anthropic")).ok);
});
test("Gemini reports returned model, excludes thought text",async()=>{
  globalThis.fetch=reply({modelVersion:"deployed",candidates:[{finishReason:"STOP",content:{parts:[{thought:true,text:"Harbor Dental"},{text:"Oak Dental"}]},
    groundingMetadata:{groundingChunks:[{web:{uri:source.url}}],groundingSupports:[{groundingChunkIndices:[0]}]}}]});
  const r=await run("gemini"); assert.ok(r.ok); assert.equal(r.appeared,false); assert.equal(r.model,"deployed");
});
test("four simultaneous calls maximum, no retry on bad credentials",async()=>{
  let calls=0; globalThis.fetch=async()=>{calls++;return new Response("",{status:401})};
  const jobs=prompts.map(prompt=>({providerId:"openai",prompt}));
  await assert.rejects(runBatch(jobs,intake));
  const results=await runBatch(jobs.slice(0,4),intake);
  assert.equal(calls,4); assert.ok(results.every(r=>!r.ok));
});
test("paid report renders with exactly ten scored observations",()=>{
  const site={origin:"https://harbor.example",pages:[],robots:"",llmsTxt:"",sitemapUrlCount:0};
  const scoreObj=score({site,runs:rows,intake}); assert.equal(scoreObj.scoredCount,10);
  const planObj=plan([],scoreObj,intake);
  const {html}=renderReport({intake,site,runs:rows,scoreObj,planObj,reference:"TEST",tier:"audit"});
  assert.match(html,/discovery-2/);
});

test("snapshot sends only after both providers complete all eight checks", async()=>{
  const {default: snapshot}=await import("../netlify/functions/snapshot-run-background.mjs");
  const {sign}=await import("../netlify/functions/_lib/util.mjs");
  const {getJson}=await import("../netlify/functions/_lib/blobs.mjs");
  delete process.env.NETLIFY_BLOBS_CONTEXT;
  delete process.env.NETLIFY;
  delete process.env.GMAIL_APP_PASSWORD;
  process.env.AF_SECRET="local-fixture";
  process.env.RESEND_API_KEY="local-fixture";
  const email="lead@example.invalid";
  for (const broken of [true,false]) {
    const recipients=[];
    const reference=broken?"TEST-HELD":"TEST-OK";
    let calls=0;
    globalThis.fetch=async(url,init)=>{
      if(url==="https://api.resend.com/emails"){
        recipients.push(...[JSON.parse(init.body).to].flat());
        return Response.json({id:"mock"});
      }
      calls++;
      if(url.includes("perplexity")) return Response.json({status:broken?"incomplete":"completed",output_text:"Harbor Dental [1]",output:[{type:"search_results",results:[{...source,id:1}]}]});
      return Response.json({status:"completed",output_text:"Harbor Dental",output:[{type:"web_search_call",status:"completed"}]});
    };
    const res=await snapshot({json:async()=>({reference,intake:{...intake,email},key:sign(email)})});
    const outcome=await res.json();
    assert.equal(calls,8);
    assert.equal((await getJson("snapshots",reference+"/evidence")).runs.length,8);
    assert.equal(recipients.includes(email),!broken);
    assert.ok(broken ? outcome.held : outcome.sent);
  }
});
