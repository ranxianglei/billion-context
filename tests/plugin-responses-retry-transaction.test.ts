import { test } from "node:test";
import assert from "node:assert/strict";
import { pipePluginResponsesWithStrip } from "../src/plugin.ts";
import { ResponsesRetryPrelude } from "../src/responses-retry-prelude.ts";
import type { ServerResponse } from "node:http";

type E = Record<string, any>;
const echo = '<acp tokens="247" type="text">m00155</acp>';
const message = (id: string, text: string) => ({id, type:"message", role:"assistant", status:"completed", content:[{type:"output_text", text, annotations:[]}]});
const func = (id: string, call: string, args: string, status="completed") => ({id, type:"function_call", call_id:call, name:"read", arguments:args, status});
const start = (id: string): E[] => [
    {type:"response.created", response:{id, status:"in_progress", output:[]}},
    {type:"response.in_progress", response:{id, status:"in_progress", output:[]}},
];
const complete = (id:string,output:E[]): E => ({type:"response.completed",response:{id,status:"completed",output}});
function textFrames(id:string,index:number,text:string): E[] {
    const p={type:"output_text",text,annotations:[]};
    return [
        {type:"response.output_item.added",output_index:index,item:{id,type:"message",role:"assistant",status:"in_progress",content:[]}},
        {type:"response.content_part.added",item_id:id,output_index:index,content_index:0,part:{...p,text:""}},
        {type:"response.output_text.delta",item_id:id,output_index:index,content_index:0,delta:text},
        {type:"response.output_text.done",item_id:id,output_index:index,content_index:0,text},
        {type:"response.content_part.done",item_id:id,output_index:index,content_index:0,part:p},
        {type:"response.output_item.done",output_index:index,item:message(id,text)},
    ];
}
const reasonItem=(id:string,text:string)=>({id,type:"reasoning",summary:[{type:"summary_text",text}]});
function reasoningFrames(id:string,index:number,text:string):E[]{
    const part={type:"summary_text",text};
    return [
        {type:"response.output_item.added",output_index:index,item:{id,type:"reasoning",summary:[]}},
        {type:"response.reasoning_summary_part.added",item_id:id,output_index:index,summary_index:0,part:{...part,text:""}},
        {type:"response.reasoning_summary_text.delta",item_id:id,output_index:index,summary_index:0,delta:text},
        {type:"response.reasoning_summary_text.done",item_id:id,output_index:index,summary_index:0,text},
        {type:"response.reasoning_summary_part.done",item_id:id,output_index:index,summary_index:0,part},
        {type:"response.output_item.done",output_index:index,item:reasonItem(id,text)},
    ];
}
const emptyEcho=(r="resp_old",id="msg_old"):E[]=>[...start(r),...textFrames(id,0,echo),complete(r,[message(id,echo)])];
const reasoningOnly=(r="resp_old",id="rs_old"):E[]=>[...start(r),...reasoningFrames(id,0,"old thinking"),complete(r,[reasonItem(id,"old thinking")])];
const goodText=(r="resp_new",id="msg_new"):E[]=>[...start(r),...textFrames(id,0,"real answer"),complete(r,[message(id,"real answer")])];
function callsTurn(n=2, withReasoning=false):E[]{
    const id="resp_new", offset=withReasoning?1:0;
    const items=[func("fc_a","call_a",'{"path":"a"}'),func("fc_b","call_b",'{"path":"b"}')].slice(0,n);
    const frames=[...start(id)];
    if(withReasoning) frames.push(...reasoningFrames("rs_new",0,"new thinking"));
    for(const [i,item] of items.entries()) frames.push({type:"response.output_item.added",output_index:offset+i,item:{...item,arguments:"",status:"in_progress"}});
    const delta=(i:number,d:string):E=>({type:"response.function_call_arguments.delta",item_id:items[i]!.id,output_index:offset+i,delta:d});
    const done=(i:number):E[]=>[{type:"response.function_call_arguments.done",item_id:items[i]!.id,output_index:offset+i,arguments:items[i]!.arguments},{type:"response.output_item.done",output_index:offset+i,item:items[i]}];
    // Both items are announced before interleaved deltas; A finishes while B
    // remains open, so delayed item.done frames would also reorder sequences.
    frames.push(delta(0,'{"path":'));
    if(n>1) frames.push(delta(1,'{"path":'));
    frames.push(delta(0,'"a"}'),...done(0));
    if(n>1) frames.push(delta(1,'"b"}'),...done(1));
    frames.push(complete(id,[...(withReasoning?[reasonItem("rs_new","new thinking")]:[]),...items]));
    return frames;
}
function stream(events:E[],chunked=false):ReadableStream<Uint8Array>{
    const wire=events.map((ev,i)=>`event: ${ev.type}\ndata: ${JSON.stringify({...ev,sequence_number:i})}\n\n`).join("");
    const bytes=new TextEncoder().encode(wire);
    const size=chunked?17:bytes.length || 1;
    let at=0;
    return new ReadableStream({pull(c){if(at>=bytes.length){c.close();return;}c.enqueue(bytes.slice(at,at+size));at+=size;}});
}
function decode(wire:string):E[]{return wire.split(/\r?\n\r?\n/).flatMap(frame=>{
    const s=frame.split(/\r?\n/).filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trimStart()).join("\n");
    return s&&s!=="[DONE]"?[JSON.parse(s)]:[];
});}
async function run(first:E[],retries:(E[]|null|Error)[],budget=1,chunked=false){
    const chunks:string[]=[];const logs:string[]=[];let refetches=0;
    const res={write(s:Buffer|string){chunks.push(s.toString());return true;},end(s?:Buffer|string){if(s)chunks.push(s.toString());},once(){},destroyed:false,writableEnded:false} as unknown as ServerResponse;
    await pipePluginResponsesWithStrip(stream(first,chunked),res,undefined,s=>logs.push(s),async()=>{
        const next=retries[refetches++];if(next instanceof Error)throw next;return next?stream(next,chunked):null;
    },undefined,undefined,undefined,undefined,undefined,false,budget);
    const wire=chunks.join("");return {wire,events:decode(wire),refetches,logs};
}
/** Independent strict assembler. Validate identities, item registration, complete
 * argument assembly, final response identity, final array order and sequences. */
function assertComplete(events:E[],expectedResponse:string,expectedCalls:string[]){
    const items=new Map<number,{id:string,type:string,call?:string,args:string,argsDone:boolean,done:boolean}>();
    const ids=new Set<string>(),calls=new Set<string>();let created=0,completed=0,lastSeq=-1;
    for(const ev of events){
        if(typeof ev.sequence_number==="number") {assert.ok(ev.sequence_number>lastSeq,`nonmonotonic sequence ${lastSeq} -> ${ev.sequence_number} (${ev.type})`);lastSeq=ev.sequence_number;}
        if(ev.type==="response.created"){created++;assert.equal(ev.response.id,expectedResponse);}
        if(ev.type==="response.in_progress")assert.equal(ev.response.id,expectedResponse);
        if(ev.type==="response.output_item.added"){
            assert.ok(!items.has(ev.output_index),`duplicate index ${ev.output_index}`);assert.ok(!ids.has(ev.item.id));ids.add(ev.item.id);
            if(ev.item.type==="function_call"){assert.ok(ev.item.call_id);assert.ok(!calls.has(ev.item.call_id));calls.add(ev.item.call_id);}
            items.set(ev.output_index,{id:ev.item.id,type:ev.item.type,call:ev.item.call_id,args:ev.item.arguments??"",argsDone:false,done:false});
        } else if(ev.item_id!==undefined){
            const it=items.get(ev.output_index);assert.ok(it,`unannounced index: ${ev.type}`);assert.equal(it.id,ev.item_id);assert.ok(!it.done,`event after item.done: ${ev.type}`);
            if(ev.type==="response.function_call_arguments.delta"){assert.equal(it.type,"function_call");assert.ok(!it.argsDone);it.args+=ev.delta;}
            if(ev.type==="response.function_call_arguments.done"){assert.equal(it.type,"function_call");assert.equal(ev.arguments,it.args);it.argsDone=true;}
        } else if(ev.type==="response.output_item.done"){
            const it=items.get(ev.output_index);assert.ok(it,`unannounced item.done: ${ev.output_index}`);assert.equal(it.id,ev.item.id);assert.equal(it.type,ev.item.type);assert.ok(!it.done);
            if(it.type==="function_call"){assert.ok(it.argsDone);assert.equal(ev.item.call_id,it.call);assert.equal(ev.item.arguments,it.args);}
            it.done=true;
        } else if(ev.type==="response.completed"){
            completed++;assert.equal(ev.response.id,expectedResponse);assert.equal(ev.response.output.length,items.size);
            for(const [i,out] of ev.response.output.entries()){
                const it=items.get(i);assert.ok(it,`missing final index ${i}`);assert.ok(it.done,`unclosed item ${i}`);assert.equal(out.id,it.id);assert.equal(out.type,it.type);
                if(it.type==="function_call"){assert.equal(out.call_id,it.call);assert.equal(out.arguments,it.args);}
            }
        }
    }
    assert.equal(created,1);assert.equal(completed,1);assert.deepEqual([...calls].sort(),[...expectedCalls].sort());
}

test("empty echo -> one tool call retains the winning response and exact identities",async()=>{
    const r=await run(emptyEcho(),[callsTurn(1)]);assert.equal(r.refetches,1);assert.ok(!r.wire.includes("msg_old")&&!r.wire.includes("resp_old"));assertComplete(r.events,"resp_new",["call_a"]);
});
test("empty echo -> parallel interleaved function calls, no index/id collisions",async()=>{
    const r=await run(emptyEcho(),[callsTurn()],1,true);assert.equal(r.refetches,1);assert.ok(!r.wire.includes("msg_old"));assertComplete(r.events,"resp_new",["call_a","call_b"]);
});
test("reasoning-only -> reasoning plus two interleaved tools",async()=>{
    const r=await run(reasoningOnly(),[callsTurn(2,true)],1,true);assert.equal(r.refetches,1);assert.ok(!r.wire.includes("rs_old")&&!r.wire.includes("old thinking"));assertComplete(r.events,"resp_new",["call_a","call_b"]);
});
test("multiple empty retries -> last attempt only",async()=>{
    const r=await run(reasoningOnly(),[emptyEcho("resp_middle","msg_middle"),callsTurn()],2);assert.equal(r.refetches,2);assert.ok(!r.wire.includes("resp_old")&&!r.wire.includes("resp_middle"));assertComplete(r.events,"resp_new",["call_a","call_b"]);
});
test("healthy parallel calls are not retried and remain ordered",async()=>{
    const r=await run(callsTurn(2,true),[goodText()]);assert.equal(r.refetches,0);assertComplete(r.events,"resp_new",["call_a","call_b"]);
});
test("healthy prose is not retried",async()=>{
    const r=await run(goodText(),[callsTurn()]);assert.equal(r.refetches,0);assertComplete(r.events,"resp_new",[]);assert.ok(r.wire.includes("real answer"));
});
test("maxAttempts=0 keeps original response",async()=>{
    const r=await run(reasoningOnly(),[callsTurn()],0);assert.equal(r.refetches,0);assertComplete(r.events,"resp_old",[]);
});
for(const failure of [null,new Error("offline")]) test(`refetch ${failure===null?"returns null":"throws"}: original attempt is released intact`,async()=>{
    const r=await run(reasoningOnly(),[failure]);assert.equal(r.refetches,1);assertComplete(r.events,"resp_old",[]);
});
test("terminal-only meaningful text does not get discarded",async()=>{
    const first=[...start("resp_old"),...reasoningFrames("rs_old",0,"thinking"),complete("resp_old",[reasonItem("rs_old","thinking"),message("msg_answer","answer only in final payload")])];
    const r=await run(first,[callsTurn()]);assert.equal(r.refetches,0);assert.ok(r.wire.includes("answer only in final payload"));
});
test("reasoning followed by actual refusal does not retry",async()=>{
    const item={id:"msg_refuse",type:"message",content:[{type:"refusal",refusal:"cannot do that"}],status:"completed"};
    const r=await run([...start("resp_old"),...reasoningFrames("rs_old",0,"thinking"),{type:"response.output_item.added",output_index:1,item:{...item,content:[]}},{type:"response.refusal.delta",item_id:"msg_refuse",output_index:1,content_index:0,delta:"cannot do that"},{type:"response.output_item.done",output_index:1,item},complete("resp_old",[reasonItem("rs_old","thinking"),item])],[callsTurn()]);
    assert.equal(r.refetches,0);assert.ok(r.wire.includes("cannot do that"));
});
test("cut retry emits no old framing, no fabricated completed event",async()=>{
    const retry=callsTurn().slice(0,-1);const r=await run(emptyEcho(),[retry]);assert.equal(r.refetches,1);assert.ok(!r.wire.includes("resp_old"));assert.equal(r.events.filter(e=>e.type==="response.completed").length,0);
});
test("buffer capacity is a commit barrier, never a reason to mix attempts",()=>{
    const p=new ResponsesRetryPrelude(true,8);assert.equal(p.push("abc"),"");assert.equal(p.push("123456"),"abc123456");assert.ok(p.committed);assert.throws(()=>p.replace(true));
});
test("genuinely bare completion is not needlessly reissued",async()=>{
    const r=await run([...start("resp_old"),complete("resp_old",[])],[callsTurn()]);assert.equal(r.refetches,0);assertComplete(r.events,"resp_old",[]);
});
test("custom tool call after empty response keeps its identity and input",async()=>{
    const item={id:"ct_1",type:"custom_tool_call",call_id:"call_custom",name:"edit",input:"*** Begin Patch\n*** End Patch",status:"completed"};
    const r=await run(emptyEcho(),[[...start("resp_new"),{type:"response.output_item.added",output_index:0,item:{...item,input:"",status:"in_progress"}},{type:"response.custom_tool_call_input.delta",item_id:item.id,output_index:0,delta:item.input},{type:"response.custom_tool_call_input.done",item_id:item.id,output_index:0,input:item.input},{type:"response.output_item.done",output_index:0,item},complete("resp_new",[item])]]);
    assert.equal(r.refetches,1);assertComplete(r.events,"resp_new",[]);assert.deepEqual(r.events.find(e=>e.type==="response.completed")?.response.output[0],item);assert.equal(r.events.find(e=>e.type==="response.custom_tool_call_input.delta")?.delta,item.input);
});
