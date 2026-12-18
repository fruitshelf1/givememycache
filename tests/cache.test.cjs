'use strict';
// node --test tests/cache.test.cjs (Node 20+, no network, no packages)
const {test, beforeEach} = require('node:test');
const assert = require('node:assert/strict');
let c, response;
global.SillyTavern = {getContext: () => c};
global.document = {addEventListener(){}, querySelector:()=>null, getElementById:()=>null};
global.window = {fetch: async (...args)=>response(...args)};
const api = require('../index.js');
const {state, normalizeUsage, readUsage, settings, generationStarted, generationEnded, messageReceived, resetSession,
    beginRecord, finishRecord, getData, displayLabel, buildReport, detailHtml, logHtml} = api;
const body = {model:'test-model', chat_completion_source:'openai', messages:[{role:'system',content:'private-prompt-a'}]};
const open = (hits, input=100) => ({prompt_tokens:input,prompt_tokens_details:{cached_tokens:hits}});
const known = hits=>normalizeUsage([open(hits)]);
const msg = text => ({mes:text, swipe_id:0, extra:{}, swipes:[text], swipe_info:[{extra:{}}]});
const start = (b=body,t='normal')=>{
    generationStarted(t);
    const gen=state.expectMain;
    state.expectMain=null;
    return beginRecord(b,gen);
};
function done(hits,b=body) {
    const rec=start(b);
    finishRecord(rec,hits===null?null:known(hits));
    generationEnded();
    return settings().log.find(e=>e.id===rec.id);
}
const url='/api/backends/chat-completions/generate';
const tick=()=>new Promise(r=>setTimeout(r,10));
beforeEach(()=>{
    c={chatId:'chat-a',name2:'test-character',chat:[],extensionSettings:{},saveSettingsDebounced(){},saveChatDebounced(){}};
    resetSession();
    response=()=>{throw Error('unexpected request')};
});
for(const [label,input,expected] of [
    ['OpenAI',open(80),[100,80,null]],
    ['OpenAI Responses',{input_tokens:100,input_tokens_details:{cached_tokens:52}},[100,52,null]],
    ['Claude',{input_tokens:10,cache_creation_input_tokens:20,cache_read_input_tokens:70},[100,70,20]],
    ['Claude zero remainder',{input_tokens:0,cache_creation_input_tokens:20,cache_read_input_tokens:80},[100,80,20]],
    ['Gemini',{promptTokenCount:100,cachedContentTokenCount:53},[100,53,null]],
    ['DeepSeek',{prompt_tokens:100,prompt_cache_hit_tokens:50},[100,50,null]],
    ['explicit zero',open(0),[100,0,null]],
    ['missing field',{prompt_tokens:100},null],
    ['unknown read on write-only usage',{input_tokens:100,cache_creation_input_tokens:1},null],
    ['invalid negative',open(-1),null],['invalid type',open('5'),null],
    ['too many cached',open(101),null],['zero denominator',open(0,0),null],
    ['null field',open(null),null],
]) test(label,()=>assert.deepEqual(normalizeUsage([input]),expected?{input:expected[0],cached:expected[1],write:expected[2]}:null));
test('Google direct zero omission has a narrow exception',()=>{
    const u={promptTokenCount:100};
    assert.equal(normalizeUsage([u],{source:'makersuite',direct:true}).cached,0);
    assert.equal(normalizeUsage([u],{source:'makersuite',direct:false}),null);
    assert.equal(normalizeUsage([{...u,cachedContentTokenCount:-1}],{source:'makersuite',direct:true}),null);
});
test('SSE chunks, Unicode, nested Claude usage, CRLF, no final newline',async()=>{
    const data=': ping\r\ndata: {"text":"테스트"}\r\n\r\ndata: {"message":{"usage":{"input_tokens":20,\r\ndata: "cache_read_input_tokens":80,"cache_creation_input_tokens":0}}}\r\n\r\ndata: [DONE]';
    const bytes=new TextEncoder().encode(data);
    const stream=new ReadableStream({start(ctrl){ for (const b of bytes) ctrl.enqueue(Uint8Array.of(b)); ctrl.close(); }});
    assert.deepEqual(await readUsage(stream,true),{input:100,cached:80,write:0});
});
test('SSE usage is a snapshot, not a cumulative sum',async()=>{
    const bytes=[open(73),open(73),{completion_tokens:5}].map(usage=>'data: '+JSON.stringify({usage})).join('\n');
    assert.deepEqual(await readUsage(new Response(bytes).body,true),known(73));
});
test('real 0% with identical text must not claim a hit',()=>{
    done(90); const e=done(0);
    assert.equal(e.p,0);assert.equal(e.q,100);assert.equal(e.cause,'miss');
    assert.doesNotMatch(detailHtml(e),/잘 이어졌어요/);
});
test('similarity remains separate after a long interval',()=>{
    done(90);state.lastMainAt-=600000;
    const e=done(null);assert.equal(e.p,null);assert.equal(e.q,100);assert.equal(e.cause,'noUsage');
    assert.equal(displayLabel(e),'일치 100%');assert.equal(api.levelOf(e),'neutral');
    state.lastMainAt-=600000;assert.equal(done(0).cause,'cold');
});
test('route changes, images, and tool calls suppress misleading comparisons',()=>{
    done(90);const b={...body,custom_url:'https://example.invalid/v1'};
    assert.equal(done(null,b).cause,'route');
    assert.equal(done(null,{...b,tools:[{}]}).q,null);
    assert.equal(done(null,{...b,messages:[{role:'user',content:[{type:'image_url'}]}]}).q,null);
});
test('default copy migration is once only, report excludes prompt, lore, chat and proxy names',()=>{
    c.extensionSettings.give_me_my_cache={copyIncludesText:true};
    assert.equal(settings().copyIncludesText,false);
    const b={...body,custom_url:'https://private-host.invalid/path?secret=private-key'};
    done(80,b);
    const content='lore-input-xyz'.repeat(5);
    const e=done(0,{...b,messages:[{role:'system',content}]});
    const report=buildReport([e],true);
    assert.doesNotMatch(report,/private-|test-character|lore-input-xyz/);
    assert.doesNotMatch(JSON.stringify(settings()),/private-|lore-input-xyz/);
    settings().copyIncludesText=true;
    assert.match(buildReport([e],true),/lore-input-xyz/);
    assert.doesNotMatch(buildReport([e],false),/lore-input-xyz/);
});
test('chart and logs ignore historical measurements and inferred ratios',()=>{
    const e=done(80);
    settings().log=[{...e,p:null,c:null,q:100},e,{...e,v:1,p:0,c:0},{...e,rg:'other',p:10,c:10}];
    assert.match(logHtml(),/실측 <b>80%/);
    assert.match(logHtml(),/구버전 0%/);
});
test('disabled or switched chat rejects pending responses, even after re-enable',()=>{
    const rec=start();settings().enabled=false;resetSession();settings().enabled=true;
    finishRecord(rec,known(80));assert.equal(settings().log.length,0);assert.equal(state.prev,null);
    const another=start();c.chatId='chat-b';finishRecord(another,known(20));
    assert.equal(settings().log.length,0); assert.equal(state.details.size,0);
});
test('both end / message event orders attach to the correct response',()=>{
    for(const earlyEnd of [true,false]){
        const rec=start(); const m=msg('hello');c.chat.push(m);
        finishRecord(rec,known(42));if(earlyEnd) generationEnded();
        messageReceived(c.chat.length-1,'normal'); if(!earlyEnd)generationEnded();
        assert.equal(getData(m).id,rec.id);
    }
});
test('delayed first swipe cannot overwrite the active second swipe',()=>{
    const first=start(); const m=msg('first');c.chat=[m];messageReceived(0);generationEnded();
    m.swipe_id=1; m.swipes.push('next');m.mes='next';m.swipe_info.push({extra:{}});m.extra={};
    const second=start(body,'swipe');messageReceived(0);finishRecord(second,known(90));generationEnded();
    finishRecord(first,known(20));
    assert.equal(getData(m).p,90);assert.equal(m.extra.gmc.p,90);
    assert.equal(m.swipe_info[0].extra.gmc.p,20);
    m.swipe_id=0;assert.equal(getData(structuredClone(m)).p,20);
});
test('replaced message and ambiguous concurrent requests get no chip',()=>{
    const first=start();c.chat=[msg('first')];messageReceived(0);generationEnded();
    c.chat=[msg('second')];finishRecord(first,known(70));assert.equal(getData(c.chat[0]),null);
    const a=start(), b=start();messageReceived(0);finishRecord(b,known(10));finishRecord(a,known(20));
    assert.equal(getData(c.chat[0]),null);
});
test('stop cancels measurement and clears the next baseline',()=>{
    const rec=start();generationEnded(true);finishRecord(rec,known(55));
    assert.equal(settings().log.length,0);assert.equal(state.prev,null);
});
test('response clone leaves JSON response, request and status unchanged',async()=>{
    const payload={usage:open(83)};const res=Response.json(payload);
    const init={method:'POST',body:JSON.stringify(body)};let calls=0;
    response=(u,o)=>{assert.equal(u,url);assert.equal(o,init);calls++;return res};
    generationStarted('normal');const output=await window.fetch(url,init);
    assert.equal(output,res);assert.deepEqual(await output.json(),payload);await tick();
    assert.equal(calls,1);assert.equal(settings().log[0].p,83);
});
test('failed and quiet requests never become cache records',async()=>{
    response=()=>new Response('error',{status:500});generationStarted('normal');
    const init={body:JSON.stringify(body)};assert.equal((await window.fetch(url,init)).status,500);
    generationEnded();generationStarted('quiet');await window.fetch(url,init);
    assert.equal(settings().log.length,0);assert.equal(state.prev,null);
});
test('long-running SSE can be disabled without aborting the host response',async()=>{
    let ctrl;
    response=()=>new Response(new ReadableStream({start(c){ctrl=c}}),{headers:{'Content-Type':'text/event-stream'}});
    generationStarted('normal');const res=await window.fetch(url,{body:JSON.stringify({...body,stream:true})});
    const host=res.text();resetSession();const line='data: '+JSON.stringify({usage:open(77)})+'\n\n';
    ctrl.enqueue(new TextEncoder().encode(line));ctrl.close();assert.equal(await host,line);await tick();
    assert.equal(state.details.size,0);assert.equal(settings().log.length,0);
});
test('an old response cannot overwrite a new generation with identical output',()=>{
    const a=start();c.chat=[msg('same')];messageReceived(0);generationEnded();
    const b=start(body,'regenerate');messageReceived(0);finishRecord(b,known(91));generationEnded();
    finishRecord(a,known(1));assert.equal(getData(c.chat[0]).p,91);
});
test('deleting a swipe does not leave stale in-memory data in its index',()=>{
    const m=msg('old');c.chat=[m];const a=start();messageReceived(0);finishRecord(a,known(8));generationEnded();
    m.swipe_info[0]={extra:{}};m.swipes[0]='new';m.mes='new';
    assert.equal(getData(m),null);
});
test('a nested group start with no outgoing request does not swallow the reply',()=>{
    c.groupId='group';generationStarted('normal');const rec=start();
    c.chat=[msg('hello')];messageReceived(0);c.characterId=7;finishRecord(rec,known(38));
    assert.equal(getData(c.chat[0]).p,38);
});
test('ordinary messages remain readable after delayed swipe_info creation',()=>{
    const m={mes:'hello',extra:{},send_date:123};c.chat=[m];settings().persistChips=false;
    const rec=start();finishRecord(rec,known(70));messageReceived(0);
    m.swipe_id=0;m.swipe_info=[{send_date:123,extra:{}}];m.swipes=['hello'];
    assert.equal(getData(m).p,70);assert.equal(m.extra.gmc,undefined);
});
test('SillyTavern mock UI mounts, applies zero threshold, renders chip, toggles and rejects old callback',async()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const slots={}, events={}, chips=[];
    const element=()=>({
        style:{},dataset:{},classList:{toggle(){},remove(){}},children:[],listeners:{},
        setAttribute(){},addEventListener(k,f){this.listeners[k]=f},
        appendChild(el){this.children.push(el)},querySelectorAll(){return []},
        querySelector(k){return k.startsWith('#gmc_')?(slots[k]??=element()):null},
        remove(){const i=chips.indexOf(this);if(i!==-1)chips.splice(i,1)}
    });
    const host=element(),chat=element(),root=element(),buttons=element();
    buttons.appendChild=el=>chips.push(el);root.getAttribute=()=>0;
    root.querySelector=k=>k==='.mes_buttons'?buttons:k==='.gmc-chip'?chips[0]:null;
    root.querySelectorAll=()=>chips.slice();
    const doc={...element(),body:element(),getElementById:k=>k==='extensions_settings2'?host:k==='chat'?chat:slots['#'+k],
        createElement:element,querySelector:k=>k.startsWith('#chat .mes[')?root:null,
        querySelectorAll:k=>k==='#chat .mes[mesid]'?[root]:k.startsWith('#chat .gmc-chip')?chips.slice():[]};
    c.extensionSettings.give_me_my_cache={copyIncludesText:true};c.event_types=new Proxy({},{get:(o,k)=>k});
    c.eventSource={on:(k,f)=>events[k]=f};
    const win={fetch:(...args)=>response(...args)};
    const sandbox={window:win,document:doc,SillyTavern:global.SillyTavern,jQuery:fn=>fn(),
        setTimeout,clearTimeout,URL,Response,TextDecoder,console};
    vm.runInNewContext(fs.readFileSync(require.resolve('../index.js'),'utf8'),sandbox);
    assert.equal(win.__GMC_TEST__,undefined);assert.equal(slots['#gmc_copyIncludesText'].checked,false);
    const warn=slots['#gmc_warnPct'];warn.value='0';warn.listeners.change();assert.equal(settings().warnPct,0);
    c.chat=[msg('a')];response=()=>Response.json({usage:open(72)});
    events.GENERATION_STARTED('normal',{},false);await win.fetch(url,{body:JSON.stringify(body)});
    events.GENERATION_ENDED();events.MESSAGE_RECEIVED(0,'normal');await tick();
    assert.equal(chips.length,1);assert.match(chips[0].innerHTML,/72%/);
    let resolve;response=()=>new Promise(r=>resolve=r);events.GENERATION_STARTED('normal');
    const flight=win.fetch(url,{body:JSON.stringify(body)});
    const toggle=slots['#gmc_enabled'];toggle.checked=false;toggle.listeners.change();assert.equal(chips.length,0);
    toggle.checked=true;toggle.listeners.change();assert.equal(chips.length,1);
    resolve(Response.json({usage:open(1)}));await flight;await tick();
    assert.equal(settings().log.length,1);assert.equal(getData(c.chat[0]).p,72);
});
test('single diagnostic does not include logs from other chats or models',()=>{
    const first=done(80);done(20,{...body,model:'unrelated-model'});
    assert.doesNotMatch(buildReport([first],true),/unrelated-model/);
    assert.match(buildReport(settings().log,false),/unrelated-model/);
});
test('status color rules override all component fallback colors',()=>{
    const css=require('node:fs').readFileSync(require.resolve('../style.css'),'utf8');
    for(const component of ['ring','chip','tag','cause']){
        for(const level of ['good','bad','mid','warm','neutral']){
            assert.ok(css.indexOf('.gmc-l-'+level+' { --gmc-c: var(--gmc-'+level+'); }')>css.indexOf('.gmc-'+component+' {'));
        }
    }
});
