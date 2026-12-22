'use strict';
// node --test tests/cache.test.cjs (Node 20+, no network, no packages)
const {test, beforeEach} = require('node:test');
const assert = require('node:assert/strict');
let c, response;
global.SillyTavern = {getContext: () => c};
global.document = {addEventListener(){}, querySelectorAll:()=>[], querySelector:()=>null, getElementById:()=>null};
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
    return state.log.find(e=>e.id===rec.id);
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
test('a missing Google cache counter stays unknown even on direct connections',()=>{
    const u={promptTokenCount:100};
    assert.equal(normalizeUsage([u],{source:'makersuite',direct:true}),null);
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
    state.lastMainAt-=600000;const miss=done(0);assert.equal(miss.cause,'miss');assert.doesNotMatch(detailHtml(miss),/참고 시간|시간 간격이 길었어요/);
});
test('route changes, images, and tool calls suppress misleading comparisons',()=>{
    done(90);const b={...body,custom_url:'https://example.invalid/v1'};
    assert.equal(done(null,b).cause,'route');
    assert.equal(done(null,{...b,tools:[{}]}).q,null);
    assert.equal(done(null,{...b,messages:[{role:'user',content:[{type:'image_url'}]}]}).q,null);
});
test('legacy options cannot enable raw text export or logging',()=>{
    c.extensionSettings.give_me_my_cache={copyIncludesText:true};

    const b={...body,custom_url:'https://private-host.invalid/path?secret=private-key'};
    done(80,b);
    const content='lore-input-xyz'.repeat(5);
    const e=done(0,{...b,messages:[{role:'system',content}]});
    const report=buildReport([e],true);
    assert.doesNotMatch(report,/private-|test-character|lore-input-xyz/);
    assert.doesNotMatch(JSON.stringify(settings()),/private-|lore-input-xyz/);
    settings().copyIncludesText=true;
    assert.doesNotMatch(buildReport([e],true),/lore-input-xyz/);
    assert.doesNotMatch(buildReport([e],false),/lore-input-xyz/);
});
test('chart and logs ignore historical measurements and inferred ratios',()=>{
    const e=done(80);
    state.log=[{...e,p:null,c:null,q:100},e,{...e,v:1,p:0,c:0},{...e,rg:'other',p:10,c:10}];
    assert.match(logHtml(),/최근 평균 적중률 <b>80%/);
    assert.match(logHtml(),/구버전 <\/small>0%/);
});
test('disabled or switched chat rejects pending responses, even after re-enable',()=>{
    const rec=start();settings().enabled=false;resetSession();settings().enabled=true;
    finishRecord(rec,known(80));assert.equal(state.log.length,0);assert.equal(state.prev,null);
    const another=start();c.chatId='chat-b';finishRecord(another,known(20));
    assert.equal(state.log.length,0); assert.equal(state.details.size,0);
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
    assert.equal(getData(m).p,90);assert.equal(m.extra.gmc,undefined);
    assert.equal(m.swipe_info[0].extra.gmc,undefined);
    m.swipe_id=0;assert.equal(getData(m),null); // stale body mid-transition
    m.mes=m.swipes[0];assert.equal(getData(m).p,20);assert.equal(getData(structuredClone(m)),null);
});
test('replaced message and ambiguous concurrent requests get no chip',()=>{
    const first=start();c.chat=[msg('first')];messageReceived(0);generationEnded();
    c.chat=[msg('second')];finishRecord(first,known(70));assert.equal(getData(c.chat[0]),null);
    const a=start(), b=start();messageReceived(0);finishRecord(b,known(10));finishRecord(a,known(20));
    assert.equal(getData(c.chat[0]),null);
});
test('stop cancels measurement and clears the next baseline',()=>{
    const rec=start();generationEnded(true);finishRecord(rec,known(55));
    assert.equal(state.log.length,0);assert.equal(state.prev,null);
});
test('response clone leaves JSON response, request and status unchanged',async()=>{
    const payload={usage:open(83)};const res=Response.json(payload);
    const init={method:'POST',body:JSON.stringify(body)};let calls=0;
    response=(u,o)=>{assert.equal(u,url);assert.equal(o,init);calls++;return res};
    generationStarted('normal');const output=await window.fetch(url,init);
    assert.equal(output,res);assert.deepEqual(await output.json(),payload);await tick();
    assert.equal(calls,1);assert.equal(state.log[0].p,83);
});
test('failed and quiet requests never become cache records',async()=>{
    response=()=>new Response('error',{status:500});generationStarted('normal');
    const init={body:JSON.stringify(body)};assert.equal((await window.fetch(url,init)).status,500);
    generationEnded();generationStarted('quiet');await window.fetch(url,init);
    assert.equal(state.log.length,0);assert.equal(state.prev,null);
});
test('long-running SSE can be disabled without aborting the host response',async()=>{
    let ctrl;
    response=()=>new Response(new ReadableStream({start(c){ctrl=c}}),{headers:{'Content-Type':'text/event-stream'}});
    generationStarted('normal');const res=await window.fetch(url,{body:JSON.stringify({...body,stream:true})});
    const host=res.text();resetSession();const line='data: '+JSON.stringify({usage:open(77)})+'\n\n';
    ctrl.enqueue(new TextEncoder().encode(line));ctrl.close();assert.equal(await host,line);await tick();
    assert.equal(state.details.size,0);assert.equal(state.log.length,0);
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
    const m={mes:'hello',extra:{},send_date:123};c.chat=[m];
    const rec=start();finishRecord(rec,known(70));messageReceived(0);
    m.swipe_id=0;m.swipe_info=[{send_date:123,extra:{}}];m.swipes=['hello'];
    assert.equal(getData(m).p,70);assert.equal(m.extra.gmc,undefined);
});
test('SillyTavern mock UI mounts, applies zero threshold, renders one gauge, toggles and rejects old callback',async()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const slots={}, events={}, chips=[];
    const element=()=>({
        style:{},dataset:{},classList:{toggle(){},remove(){},contains(){return false}},children:[],listeners:{},
        setAttribute(){},addEventListener(k,f){this.listeners[k]=f},
        appendChild(el){el.parentElement=this; this.children.push(el); if(el.id==='gmc_gauge')chips.push(el)},querySelectorAll(){return []},
        querySelector(k){return k.startsWith('#gmc_')?(slots[k]??=element()):null},
        remove(){const i=chips.indexOf(this);if(i!==-1)chips.splice(i,1)}
    });
    const host=element(),chat=element(),root=element(),buttons=element(),form=element();
    buttons.appendChild=()=>assert.fail('no per-message chips');root.getAttribute=()=>0;
    root.querySelector=k=>k==='.mes_buttons'?buttons:k==='.gmc-chip'?chips[0]:null;
    root.querySelectorAll=()=>chips.slice();
    const doc={...element(),body:element(),getElementById:k=>k==='extensions_settings2'?host:k==='chat'?chat:k==='send_form'?form:slots['#'+k],
        createElement:element,querySelector:k=>k.startsWith('#chat .mes[')?root:null,
        querySelectorAll:k=>k==='#chat .mes[mesid]'?[root]:k.startsWith('#chat .gmc-chip')?chips.slice():[]};
    c.extensionSettings.give_me_my_cache={copyIncludesText:true};c.event_types=new Proxy({},{get:(o,k)=>k});
    c.eventSource={on:(k,f)=>events[k]=f};
    const win={fetch:(...args)=>response(...args)};
    const sandbox={window:win,document:doc,SillyTavern:global.SillyTavern,jQuery:fn=>fn(),
        setTimeout,clearTimeout,URL,Response,TextDecoder,TextEncoder,console};
    vm.runInNewContext(fs.readFileSync(require.resolve('../index.js'),'utf8'),sandbox);
    assert.equal(win.__GMC_TEST__,undefined);assert.equal(slots['#gmc_copyIncludesText'],undefined);assert.equal(slots['#gmc_persistChips'],undefined);
    const warn=slots['#gmc_warnPct'];warn.value='0';warn.listeners.change();assert.equal(settings().warnPct,0);
    c.chat=[msg('a')];response=()=>Response.json({usage:open(72)});
    events.GENERATION_STARTED('normal',{},false);await win.fetch(url,{body:JSON.stringify(body)});
    events.GENERATION_ENDED();events.MESSAGE_RECEIVED(0,'normal');await tick();
    assert.equal(chips.length,1);assert.match(chips[0].innerHTML,/72%/);
    let resolve;response=()=>new Promise(r=>resolve=r);events.GENERATION_STARTED('normal');
    const flight=win.fetch(url,{body:JSON.stringify(body)});
    const toggle=slots['#gmc_enabled'];toggle.checked=false;toggle.listeners.change();assert.equal(chips.length,0);
    toggle.checked=true;toggle.listeners.change();assert.equal(chips.length,1);
    assert.match(chips[0].innerHTML,/기록 없음/);
    resolve(Response.json({usage:open(1)}));await flight;await tick();
    assert.equal(chips.length,1);assert.match(chips[0].innerHTML,/기록 없음/);
    const show=slots['#gmc_showGauge'];show.checked=false;show.listeners.change();assert.equal(chips.length,0);
    assert.equal(settings().enabled,true);
    response=()=>Response.json({usage:open(38)});
    events.GENERATION_STARTED('normal');await win.fetch(url,{body:JSON.stringify(body)});
    events.MESSAGE_RECEIVED(0,'normal');events.GENERATION_ENDED();await tick();
    show.checked=true;show.listeners.change();assert.equal(chips.length,1);assert.match(chips[0].innerHTML,/38%/);
    c.chat[0].mes='edited';events.MESSAGE_EDITED(0);await tick();assert.match(chips[0].innerHTML,/기록 없음/);
    assert.equal(c.chat[0].extra.gmc,undefined);assert.equal(c.extensionSettings.give_me_my_cache.log,undefined);
});
test('single diagnostic does not include logs from other chats or models',()=>{
    const first=done(80);done(20,{...body,model:'unrelated-model'});
    assert.doesNotMatch(buildReport([first],true),/unrelated-model/);
    assert.doesNotMatch(buildReport(state.log,false),/unrelated-model/);
});
test('status color rules override all component fallback colors',()=>{
    const css=require('node:fs').readFileSync(require.resolve('../style.css'),'utf8');
    for(const component of ['chip']){
        for(const level of ['good','bad','mid','warm','neutral']){
            assert.ok(css.indexOf('.gmc-l-'+level+' { --gmc-c: var(--gmc-'+level+'); }')>css.indexOf('.gmc-'+component+' {'));
        }
    }
});
test('no chat writes, no log in settings, ignores prior persisted chip preference',()=>{
    let saves=0;
    c.saveChatDebounced=c.saveChat=c.saveSettingsDebounced=()=>saves++;
    c.extensionSettings.give_me_my_cache={persistChips:true, copyIncludesText:true};
    const m=msg('private-answer');c.chat=[m];
    const snapshot=structuredClone(m);
    const rec=start();messageReceived(0);finishRecord(rec,known(28));generationEnded();
    assert.deepEqual(m,snapshot);
    assert.equal(saves,0);
    assert.equal(getData(m).p,28);
    assert.equal(settings().log,undefined);
    assert.doesNotMatch(JSON.stringify(c.extensionSettings),/test-model|private-|test-character/);
    resetSession();
    assert.equal(getData(m),null);
    assert.deepEqual(state.log,[]);
    assert.equal(state.details.size,0); assert.equal(state.prev,null);
});
test('diagnostics exclude raw names, free text, URLs, model, role, date and labels',()=>{
    const text='PRIVATE prompt'.repeat(10);
    const b={...body,model:'PRIVATE-model',chat_completion_source:'PRIVATE-source',reverse_proxy:'https://PRIVATE.example/path?key=PRIVATE',messages:[{role:'system',content:text}]};
    done(90,b);
    generationStarted('normal');state.activated=[{comment:'PRIVATE-lore',content:'PRIVATE-lore'.repeat(10)}];
    const r=beginRecord({...b,messages:[{role:'system',content:state.activated[0].content}]},state.expectMain);
    finishRecord(r,known(12));generationEnded();
    const e=state.log[0], d=state.details.get(e.id);
    assert.equal(d.culprit.kind,'lore');
    assert.doesNotMatch(detailHtml(e),/PRIVATE-lore|PRIVATE prompt/);
    d.role='PRIVATE-role'; d.stream='PRIVATE-stream';
    for(const single of [true,false]){
        const report=buildReport(state.log,single);
        assert.doesNotMatch(report,/PRIVATE|test-character|chat-a|sk-123|\d{4}-\d{2}-\d{2}/);
        assert.match(report,/로어북과 유사/);assert.match(report,/12%/);
        assert.doesNotMatch(buildReport([{...e,i:'PRIVATE',c:'PRIVATE',p:'PRIVATE',q:'PRIVATE',gap:'PRIVATE',w:'PRIVATE'}],single),/PRIVATE/);
    }
});
test('one missing measurement cannot attribute a cache miss to a text change',()=>{
    done(90);
    const e=done(null,{...body,messages:[{role:'system',content:'changed'}]});
    assert.equal(e.cause,'noUsage');assert.equal(e.q,0);
    assert.doesNotMatch(detailHtml(e),/원인 후보|옮기|설정 문제/);
    assert.match(detailHtml(e),/0%라는 뜻은 아니에요/);
});
test('a high measured hit with changed text does not blame a lorebook',()=>{
    done(90);
    const e=done(89,{...body,messages:[{role:'system',content:'changed'}]});
    state.details.get(e.id).culprit={label:'PRIVATE',kind:'lore'};
    assert.equal(e.cause,'ok'); assert.doesNotMatch(detailHtml(e),/원인 후보|PRIVATE|옮기/);
});
test('non-unique matches including identical names are ambiguous',()=>{
    const text='same repeated header '.repeat(6);
    const entries=[1,2].map(i=>({comment:'same',content:text+i}));
    assert.deepEqual(api.findCulprit({kind:'prompt',breakAt:0,curSpan:text,prevSpan:''},entries,[],{},{}),{kind:'lore',side:'cur',label:''});
});
test('lorebook entries sharing one depth message are recognized when a reply takes that slot',()=>{
    const lore=['A','B','C','D'].map(n=>({comment:'Entry '+n,content:`[Character ${n}: a long enough description of person ${n}]`}));
    const wi=lore.map(e=>e.content).join('\n');
    const turn=(...tail)=>({...body,messages:[{role:'system',content:'same'},{role:'user',content:'hi'},...tail]});
    const go=(b,hits,active)=>{generationStarted('normal');state.activated=active;const gen=state.expectMain;state.expectMain=null;
        const r=beginRecord(b,gen);finishRecord(r,known(hits));generationEnded();return state.log[0]};
    go(turn({role:'user',content:wi}),0,lore);
    const e=go(turn({role:'assistant',content:'a new reply'},{role:'user',content:'next'},{role:'user',content:wi}),78,lore);
    assert.deepEqual([e.facts.match,e.facts.side,e.facts.role],[1,1,3]);
    const html=detailHtml(e);
    assert.match(html,/로어북 자리가 뒤로 밀림/);assert.match(html,/자연스러운 변화/);assert.doesNotMatch(html,/활성화 키워드/);
    const report=api.selectedReport([e],true,{changes:true,lore:true});
    assert.match(report,/Entry A, Entry B, Entry C 외 1개/);assert.match(report,/뒤로 밀리고/);
});
test('depth text merged from a lorebook, a note and a preset is still recognized as pushed back',()=>{
    const lore=[{comment:'Reyes',content:'[Major Reyes: combat instructor with a long enough description]'}];
    const note='Author note that is always here and is long enough to match', rule='Preset rule: keep the replies short and stay in character always';
    const block=[rule,lore[0].content,note].join('\n');
    const go=(active,ext,...tail)=>{generationStarted('normal');state.activated=active;c.extensionPrompts=ext;const gen=state.expectMain;state.expectMain=null;
        const r=beginRecord({...body,messages:[{role:'system',content:'same'},{role:'user',content:'hi'},...tail]},gen);finishRecord(r,known(80));generationEnded();return state.log[0]};
    const next=t=>[{role:'assistant',content:'a new reply'},{role:'user',content:'next'},{role:'system',content:t}];
    go(lore,{2:{value:note}},{role:'system',content:block});
    let e=go(lore,{2:{value:note}},...next(block));
    assert.deepEqual([e.facts.match,e.facts.moved],[1,1]);assert.match(detailHtml(e),/로어북 자리가 뒤로 밀림/);
    assert.equal(state.details.get(e.id).culprit.label,'Reyes');
    assert.equal(api.fromWire({...api.toWire(e),bind:undefined}).facts.moved,1);
    // Even when the host never reports which entries were active.
    resetSession();go([],{},{role:'system',content:block});
    e=go([],{},...next(block+'\nplus one more line that was not there before today'));
    assert.match(detailHtml(e),/고정 글 자리가 뒤로 밀림/);
    // A reply that simply differs is not reported as moved.
    resetSession();go([],{},{role:'assistant',content:block});e=go([],{},{role:'assistant',content:'edited reply'},{role:'user',content:'next'});
    assert.doesNotMatch(detailHtml(e),/뒤로 밀림/);
});
test('new cache writes are split into added input and input stored again',()=>{
    const base=done(80), row=(id,i,c,w)=>({...base,id,i,c,w,p:Math.round(c/i*100)});
    state.log=[row('b',39700,31137,8232),row('a',37141,29957,6853)];
    assert.deepEqual(api.writeSplit(state.log[0]),{again:5673,fresh:2559});
    assert.match(detailHtml(state.log[0]),/2,559[\s\S]*5,673/);
    assert.match(detailHtml(state.log[0]),/어떤 글 때문인지는 아직 몰라요/);
    assert.equal(api.writeSplit(state.log[1]),null);
    state.log=[row('b',40000,0,39669),row('a',37141,29957,6853)];
    assert.equal(api.writeSplit(state.log[0]),null);assert.match(detailHtml(state.log[0]),/지난 캐시를 다시 쓰지 못했어요/);
    state.log=[row('b',40000,36810,2859),row('a',37141,29957,6853)];
    assert.deepEqual(api.writeSplit(state.log[0]),{again:0,fresh:2859});assert.match(detailHtml(state.log[0]),/다시 저장한 글/);
    state.log=[row('b',40000,30000,9000),{...row('a',37141,29957,null),w:null}];
    assert.equal(api.writeSplit(state.log[0]),null);
});
test('write panel uses plain, tentative wording and estimates only when they fit',()=>{
    const base={...done(80),source:'claude'}, tail=x=>({chars:140000,total:0,fresh:0,lore:0,ext:0,chat:0,other:0,names:[],...x});
    const judge=(w,c,x,source='claude')=>{state.log=[{...base,id:'n',i:36045,c,w,p:89,source,tail:x&&tail(x)},{...base,id:'o',i:34753,c:31023,w:3399,p:89}];return api.judgeWrite(state.log[0])};
    const html=()=>detailHtml(state.log[0]);
    let v=judge(3607,32107,{total:2072,lore:2057,other:15,names:['Reyes']});
    assert.deepEqual(v.split,{again:2315,fresh:1292});
    assert.equal(v.kind,'turn');assert.match(v.title,/수 있어요/);assert.match(html(),/claude-write-guide/);assert.match(html(),/Reyes/);
    assert.notEqual(judge(3607,32107,{total:2072,lore:2057},'custom').kind,'turn');
    v=judge(6000,28900,{total:20000,ext:18000,lore:2000,exts:[{name:'story_ext',size:18000}]});
    assert.equal(v.title,'그대로 둬도 괜찮아요');assert.match(html(),/확장이 넣은 분량/);assert.match(html(),/약 4,634/);
    assert.doesNotMatch(html()+api.selectedReport([state.log[0]],true,{tokens:true,ext:true,excerpt:true})+JSON.stringify(api.toWire(state.log[0])),/story_ext/);
    v=judge(3607,32107,{total:90000,lore:90000});
    assert.equal(v.sized,false);assert.equal(v.title,'그대로 둬도 괜찮아요');assert.match(html(),/90,000자/);
    v=judge(35000,0,{total:9000,lore:9000});assert.equal(v.kind,'cold');assert.equal(v.split,null);
    assert.equal(judge(6000,28900,{total:20000,chat:20000}).kind,'chat');
    assert.equal(judge(3607,32107,null).kind,'unknown');
    assert.doesNotMatch(html(),/추정량|유사한 글|정상이에요/);
});
test('closing assistant text is counted only in repeated characters',()=>{
    const m=(role,text)=>({role,name:'',text}), wi='A long enough lorebook line that repeats', pre='Understood, continuing the story as co-author';
    const a=[m('user','one'),m('system',wi),m('assistant',pre)], b=[m('user','one'),m('assistant','reply'),m('user','two'),m('system',wi),m('assistant',pre)];
    assert.equal(api.repeatedTail(a,b,api.compare(a,b),[],{},true).total,wi.length+pre.length);
    assert.equal(api.repeatedTail(a,b,api.compare(a,b),[],{}).total,wi.length+pre.length);
});
test('repeated tail names what is sent again and keeps text out of default reports',()=>{
    const lore=[{comment:'Reyes',content:'[Major Reyes: combat instructor with a long enough description]'}];
    const note='Author note that is always here and is long enough to match', rule='Preset rule: keep the replies short and stay in character always';
    const block=[rule,lore[0].content,note].join('\n');
    const m=(role,text)=>({role,name:'',text});
    const prev=[m('system','top'),m('user','first message of the chat here'),m('system',block)];
    const cur=[...prev.slice(0,2),m('assistant','brand new reply text'),m('user','brand new user text'),m('system',block)];
    const r=api.repeatedTail(prev,cur,api.compare(prev,cur),lore,{'2_floating_prompt':note});
    assert.equal(r.other,rule.length);assert.equal(r.lore,lore[0].content.length);assert.equal(r.ext,note.length);
    assert.equal(r.total,rule.length+lore[0].content.length+note.length);assert.equal(r.chat,0);
    assert.doesNotMatch(JSON.stringify(r),/floating_prompt/);
    assert.deepEqual(r.names,['Reyes']);assert.equal(r.blocks[0].head,'');
    assert.match(api.repeatedTail(prev,cur,api.compare(prev,cur),lore,{}).blocks[0].head,/^preset rule/i);
    r.blocks=[{size:9,chat:false,head:'preset rule start'}];
    // A mid-chat insertion drags older chat behind it.
    c.chat=[{mes:'an older chat message that is long enough'},{mes:'another older chat message, long enough'}];
    const p2=[m('system','top'),m('system',rule),m('user',c.chat[0].mes),m('assistant',c.chat[1].mes)];
    const c2=[p2[0],m('user',c.chat[0].mes),m('system',rule),m('assistant',c.chat[1].mes)];
    assert.ok(api.repeatedTail(p2,c2,api.compare(p2,c2),[],{}).chat>=c.chat[0].mes.length);
    const same=[m('user','x')];assert.equal(api.repeatedTail(same,same,api.compare(same,same),[],{}),null);
    const e=done(80),older=done(80);state.log=[{...e,i:200,c:80,w:100,p:40},{...older,i:180,c:80,w:90,p:44}];
    state.details.set(e.id,{breakAt:-1,tail:r});
    const plain=api.selectedReport([state.log[0]],true,{tokens:true,changes:true});
    assert.doesNotMatch(plain,/floating_prompt/);
    assert.doesNotMatch(detailHtml(state.log[0]),/floating_prompt/);
    assert.match(plain,/다시 들어간 글/);assert.doesNotMatch(plain,/preset rule|Reyes/i);
    assert.match(api.selectedReport([state.log[0]],true,{excerpt:true}),/preset rule/i);
    assert.doesNotMatch(JSON.stringify(api.toWire({...state.log[0],tail:r})),/preset rule|combat|always here|blocks|head/i);
    const back=api.fromWire({...api.toWire({...state.log[0],tail:r}),bind:undefined});
    assert.deepEqual([back.tail.total,back.tail.names,back.tail.exts],[r.total,['Reyes'],undefined]);
    state.details.clear();state.log[0]={...state.log[0],tail:back.tail};
    assert.match(detailHtml(state.log[0]),/Reyes/);assert.doesNotMatch(detailHtml(state.log[0]),/관련 메시지의 시작 부분/);
    assert.match(api.selectedReport([state.log[0]],true,{lore:true}),/Reyes/);
    assert.equal(api.fromWire({...api.toWire(state.log[0]),bind:undefined,tail:{total:5,names:[{},'x'.repeat(500)],exts:[{name:'api_key=abc',size:1},{size:'9'}]}}).tail.names[0].length,60);
    state.details.set(e.id,{breakAt:-1,tail:r});
    assert.match(detailHtml(state.log[0]),/프리셋 등이 넣은 분량/);
});
test('gauge background has a fallback when following the host theme, and checkboxes draw one tick',()=>{
    const css=require('node:fs').readFileSync(require.resolve('../style.css'),'utf8');
    for(const [rule] of css.matchAll(/#gmc_gauge\s*\{[^}]*\}/g)) assert.doesNotMatch(rule,/var\(--gmc-bg\)/);
    assert.doesNotMatch(css,/gc-check input[^{]*:after/);
});
test('repeated writes are counted only for adjacent measured requests in one route',()=>{
    function write(b=body){
        const r=start(b);finishRecord(r,{input:5000,cached:0,write:4200});generationEnded();
        return state.log[0];
    }
    const first=write();write();const third=write();
    assert.match(detailHtml(third),/3회 연속 새로 저장/);
    assert.doesNotMatch(detailHtml(first),/3회 연속/);
    done(null);assert.doesNotMatch(detailHtml(write()),/연속 새로 저장/);
    write();assert.doesNotMatch(detailHtml(write({...body,model:'second'})),/연속 새로 저장/);
});
test('recent report has at most 10 rows and no older raw data',()=>{
    settings().logSize=10;
    for(let i=0;i<12;i++)done(i);
    assert.equal(state.log.length,10);assert.equal(state.details.size,10);
    const report=buildReport([...state.log,...state.log],false);
    assert.equal(report.split('\n').filter(line=>/^\[\d+\]/.test(line)).length,10);
});
test('all copy buttons preview first, require confirmation and copy only the visible snapshot',async()=>{
    const original=global.document;
    const addedNavigator=typeof global.navigator==='undefined';
    if(addedNavigator) global.navigator={};
    const clipboard=Object.getOwnPropertyDescriptor(navigator,'clipboard');
    const writes=[];
    let panel;
    function element() {
        const buttons={};
        return {
            dataset:{},listeners:{},setAttribute(){},remove(){},addEventListener(k,f){this.listeners[k]=f},
            querySelectorAll(){return []},
            querySelector(k){
                if(k==='.gmc-copybox')return buttons[k]??=element();
                if(!k.startsWith('[data-')||!this.innerHTML.includes(k.slice(1,-1)))return null;
                return buttons[k]??=element();
            },
        };
    }
    const click=k=>{const b=panel.querySelector('[data-gmc-'+k+']');return b.listeners.click({currentTarget:b})};
    try {
        global.document={...original,createElement:element,body:{appendChild(el){panel=el}}};
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{writes.push(text)}}});
        done(14);const e=done(25);done(30,{...body,model:'other-model'});
        api.openDetail(e);click('recent');
        assert.match(panel.innerHTML,/이 채팅방/);assert.equal(writes.length,0);
        for(const action of ['copy','copyall']){
            if(action==='copyall')api.openLog();else api.openDetail(e);
            const before=writes.length;
            click(action);
            assert.match(panel.innerHTML,/기본 정보만/);
            assert.equal(writes.length,before);
            click('back');
            assert.equal(writes.length,before);
            click(action);
            assert.equal(panel.querySelector('[data-gmc-model]').checked,true);
            assert.equal(panel.querySelector('[data-gmc-excerpt]').checked,false);
            click('show');
            assert.match(panel.innerHTML,/자동으로 보내지 않아요/);
            const visible=panel.querySelector('.gmc-copybox').value;
            assert.doesNotMatch(visible,/private-prompt|test-character/);
            assert.doesNotMatch(visible,action==='copyall'?/test-model/:/other-model/);
            assert.match(visible,action==='copyall'?/other-model/:/test-model/);
            assert.match(visible,action==='copyall'?/30%/:/25%/);
            assert.equal(visible.split('\n').filter(x=>/^\[\d+\]/.test(x)).length,1);
            await click('confirm');
            assert.equal(writes.length,before+1);assert.equal(writes.at(-1),visible);
        }
    }finally{
        api.closeOverlay();global.document=original;
        if(clipboard)Object.defineProperty(navigator,'clipboard',clipboard);else delete navigator.clipboard;
        if(addedNavigator)delete global.navigator;
    }
});
test('a late chat change event cannot mix sessions or reuse previous prompt text',()=>{
    done(75);
    c.chatId='new-chat';
    const e=done(20);
    assert.equal(state.log.length,1);
    assert.equal(state.details.size,1);
    assert.equal(e.q,null);
    assert.equal(e.cause,'first');
});

test('release number and beta label, packaged icon, short cache labels and report terms',()=>{
    const fs=require('node:fs'), path=require('node:path');
    const manifest=require('../manifest.json');
    const css=fs.readFileSync(require.resolve('../style.css'),'utf8');
    assert.equal(manifest.version,'0.2.0');
    assert.match(manifest.display_name,/베타/);
    const icon=css.match(/url\("\.\/([^"]+\.webp)"\)/)[1];
    assert.equal(fs.readFileSync(path.join(__dirname,'..',icon)).toString('ascii',8,12),'WEBP');
    const e=done(93);
    assert.equal(displayLabel(e),'93%');
    assert.equal(displayLabel({...e,p:null,q:95}),'일치 95%');
    assert.equal(displayLabel({...e,p:null,q:null}),'측정 불가');
    const html=detailHtml(e);
    for(const label of ['캐시 적중률','재사용 토큰 / 전체 입력','앞부분 일치율','요청 간격','실제 캐시 적중률과 다를 수 있어요.']) assert.ok(html.includes(label));
    assert.match(buildReport([e],true),/v0\.2\.0 베타/);
    assert.match(buildReport([e],true),/캐시 적중률 93%.*\n전체 입력 100 · 재사용 93 · 새로 저장 미확인/);
});

test('wand gear shares the bound settings form, restores on close, log return, chat change and disable',()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const events={}, slots={}, keys={};
    const el=()=>({
        style:{},children:[],listeners:{},classList:{toggle(){}},dataset:{},innerHTML:'',
        focus(){this.focused=true},setAttribute(k,v){this[k]=v},
        addEventListener(k,f){this.listeners[k]=f},
        click(){this.listeners.click({target:this})},
        remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(x=>x!==this);this.parentElement=null},
        appendChild(x){x.remove();this.children.push(x);x.parentElement=this},
        querySelectorAll(k){return k==='[data-gmc-close]'?[this.querySelector(k)]:[]},
        querySelector(k){
            if(k.startsWith('#gmc_'))return slots[k]??=el();
            return (this.nodes??={})[k]??=el();
        },
    });
    const host=el(),menu=el(),home=el(),form=el(),body=el();
    home.appendChild(form);
    const doc={body,createElement:el,
        addEventListener:(k,f)=>keys[k]=f,querySelectorAll:()=>[],
        getElementById:k=>k==='extensions_settings'?host:k==='extensionsMenu'?menu:slots['#'+k],
        querySelector:k=>k==='.gmc-preferences'?form:k==='.gmc-settings'?host.children[0]:null};
    c.event_types=new Proxy({},{get:(_,k)=>k});
    c.eventSource={on:(k,f)=>events[k]=f};
    const sandbox={window:{fetch:()=>assert.fail('unexpected fetch')},document:doc,SillyTavern:global.SillyTavern,
        jQuery:fn=>fn(),setTimeout,clearTimeout,console};
    vm.runInNewContext(fs.readFileSync(require.resolve('../index.js'),'utf8'),sandbox);
    const wand=menu.children[0], panel=()=>body.children[0];
    assert.match(wand.innerHTML,/gmc-coin.*>내 캐시 내놔<\/span>/);
    assert.match(host.children[0].innerHTML,/사용 안내서/);
    const gear=()=>{
        assert.match(panel().innerHTML,/data-gmc-settings aria-label="설정"/);
        panel().querySelector('[data-gmc-settings]').click();
        assert.match(panel().innerHTML,/내 캐시 내놔 설정/);
        assert.equal(form.parentElement,panel().querySelector('.gmc-body'));
        assert.equal(home.children.length,0);
    };
    wand.click();gear();
    const theme=slots['#gmc_theme'];theme.value='light';theme.listeners.change();
    assert.equal(settings().theme,'light');assert.match(panel().className,/gmc-theme-light/);
    keys.keydown({key:'Escape'});
    assert.equal(form.parentElement,home);assert.equal(body.children.length,0);
    wand.click();gear();slots['#gmc_open_log'].click();
    assert.equal(form.parentElement,home);gear();
    panel().querySelector('[data-gmc-close]').click();
    assert.equal(form.parentElement,home);
    wand.click();gear();events.CHAT_CHANGED();
    assert.equal(form.parentElement,home);
    wand.click();gear();const toggle=slots['#gmc_enabled'];toggle.checked=false;toggle.listeners.change();
    assert.equal(body.children.length,0);assert.equal(home.children.length,1);assert.equal(home.children[0],form);
    assert.equal(host.children.length,1);
});
test('weighted usage and chronological display match four measured replies',()=>{
    const rows=[[40606,34396,2],[41199,30350,1],[41483,30350,1],[39229,37182,2]].map(([i,c,type])=>({
        i,c,v:2,p:Math.round(100*c/i),facts:{type,role:1,at:105,count:111,reason:7},model:'PRIVATE',
    }));
    const report=buildReport(rows,false);
    assert.match(report,/162,517토큰 · 재사용 132,278토큰 · 나머지 입력 30,239토큰/);
    assert.match(report,/81.4% · 최저 73% · 최고 95% · 재사용 0토큰 0회/);
    assert.match(report,/95% → 73% → 74% → 85%/);
    assert.match(report,/일반 2건 73.4% · 스와이프 2건 89.7%/);
    assert.match(report,/105번째 시스템 4회/);assert.doesNotMatch(report,/PRIVATE/);
});
test('summary separates true misses, missing counts and tiny nonzero hits',()=>{
    const missing={i:10000,c:null,q:100,p:null,v:2};
    const zero={...missing,c:0,p:0,w:20}, small={...zero,c:1};
    assert.match(buildReport([missing],true),/계산을 건너뛰었어요/);
    assert.match(buildReport([zero,zero,zero],false),/최근 3건은 모두 새로 저장/);
    const report=buildReport([small,zero,missing],false);
    assert.match(report,/확인 2건 · 미확인 1건/);
    assert.match(report,/재사용 0토큰 1회/);
    assert.match(report,/반올림해 0%/);
});

test('a stale receipt cannot consume a new generation or a different swipe',async()=>{
    const previous=start(); const old=msg('old');c.chat=[old];
    finishRecord(previous,known(37));generationEnded();await tick();
    const current=start();
    messageReceived(0,'normal');
    assert.equal(current.target,null);
    const next=msg('new');c.chat.push(next);
    messageReceived(1,'normal');finishRecord(current,known(31));generationEnded();
    assert.equal(getData(old),null);assert.equal(getData(next).p,31);
    const third=start(body,'swipe');
    next.swipe_id=1;next.mes='new swipe';next.swipes.push(next.mes);
    generationEnded();await tick();
    next.swipe_id=0;next.mes='new';messageReceived(1,'swipe');finishRecord(third,known(92));
    assert.equal(getData(next).p,31);assert.equal(third.attached,false);
});

test('end-before-receipt rejects changed generation, replaced reply and changed swipe identity',()=>{
    for(const change of [
        m=>{m.gen_started++},m=>{m.send_date++},m=>{m.extra.gen_id++},
        m=>{c.chat[0]=structuredClone(m)},m=>{m.swipe_info[0]={extra:{}}}
    ]){
        resetSession();
        const r=start(), m={...msg('same'),gen_started:1,send_date:2,extra:{gen_id:3}};
        c.chat=[m];generationEnded();change(m);
        messageReceived(0,'normal');finishRecord(r,known(31));
        assert.equal(getData(c.chat[0]),null);assert.equal(r.attached,false);
    }
});

const proxy = {...body, type:'normal', model:'claude-opus-5-5', chat_completion_source:'claude',
    reverse_proxy:'http://proxy.example.invalid/v1', proxy_password:'fake-only', stream:false};
const counts = {input_tokens:10,cache_read_input_tokens:860,cache_creation_input_tokens:130,output_tokens:1};
const events = (usage=counts)=>[
    {type:'message_start',message:{usage,content:[]}},
    {type:'ping'},
    {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}},
    {type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'internal'}},
    {type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig'}},
    {type:'content_block_stop',index:0},
    {type:'content_block_start',index:1,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:1,delta:{type:'text_delta',text:'테스트'}},
    {type:'content_block_delta',index:1,delta:{type:'text_delta',text:' 🌱'}},
    {type:'content_block_stop',index:1},
    {type:'message_delta',usage:{output_tokens:55},delta:{stop_reason:'end_turn'}},
    {type:'message_stop'}
];
const wire = events=>events.map(e=>'event: '+e.type+'\r\ndata: '+JSON.stringify(e)).join('\r\n\r\n');
function request(b=proxy,signal) {
    generationStarted(b.type);
    return window.fetch(url,{method:'POST',body:JSON.stringify(b),signal});
}
test('Claude reverse proxy: one generation, native blocks, non-stream UI and actual cache counters',async()=>{
    const init=Object.freeze({body:JSON.stringify(proxy),headers:{'X-CSRF-Token':'mock'},signal:new AbortController().signal});
    let calls=0;
    response=(u,o)=>{
        calls++; assert.equal(u,url);assert.deepEqual(JSON.parse(o.body),{...proxy,stream:true});
        assert.equal(o.headers,init.headers);assert.equal(o.signal,init.signal);
        const bytes=new TextEncoder().encode(wire(events()));
        return new Response(new ReadableStream({start(s){for(const b of bytes)s.enqueue(Uint8Array.of(b));s.close()}}));
    };
    generationStarted('normal');
    const res=await window.fetch(url,init);
    const json=await res.json();
    assert.equal(calls,1);assert.equal(JSON.parse(init.body).stream,false);
    assert.match(res.headers.get('content-type'),/json/);
    assert.equal(json.choices[0].message.content,'테스트 🌱');
    assert.deepEqual(json.content,[{type:'thinking',thinking:'internal',signature:'sig'},{type:'text',text:'테스트 🌱'}]);
    c.chat=[msg('테스트 🌱')];messageReceived(0);generationEnded();
    const [row]=state.log;
    assert.equal(state.log.length,1);
    assert.deepEqual([row.i,row.c,row.w,row.o,row.p],[1000,860,130,55,86]);
    assert.equal(getData(c.chat[0]).p,86);
    assert.doesNotMatch(JSON.stringify(state.log),/internal|private-prompt|fake-only|localhost|테스트/);
    assert.match(buildReport([row],true),/일반/);
});
test('automatic measurement is inert for other sources, quiet, schema, streaming and disabled',async()=>{
    for(const [enabled,b] of [[true,{...proxy,chat_completion_source:'custom'}],
        [true,{...proxy,type:'quiet'}],[true,{...proxy,json_schema:{}}],[true,{...proxy,stream:true}]]){
        resetSession();
        const init={body:JSON.stringify(b)},res=Response.json({choices:[]});
        response=(u,o)=>{assert.equal(o,init);return res};
        generationStarted(b.type);assert.equal(await window.fetch(url,init),res);
        await tick();generationEnded();
    }
});
test('proxy keeps missing usage unknown, distinguishes zero, handles native JSON and rerolls',async()=>{
    response=()=>new Response(wire(events({input_tokens:44,output_tokens:1})));
    await request();assert.equal(state.log[0].p,null);generationEnded();
    response=()=>Response.json({type:'message',content:[{type:'text',text:'ok'}],usage:{...counts,cache_read_input_tokens:0}});
    assert.equal((await (await request({...proxy,type:'swipe'})).json()).choices[0].message.content,'ok');
    assert.equal(state.log[0].p,0);assert.equal(state.log[0].w,130);
});
test('Claude tool payload is restored and never interpreted as usage',async()=>{
    const stream=events();stream.splice(-2,0,
        {type:'content_block_start',index:2,content_block:{type:'tool_use',id:'id',name:'test',input:{}}},
        {type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:'{"usage":'}},
        {type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:JSON.stringify(open(8,99999))+'}'}},
        {type:'content_block_stop',index:2});
    response=()=>new Response(wire(stream));
    const reply=await (await request()).json();
    assert.deepEqual(reply.content[2].input,{usage:open(8,99999)});
    assert.equal(state.log[0].i,1000);
});
test('proxy HTTP errors, interrupted events, malformed payload and aborted calls never retry or log',async()=>{
    let calls=0;
    for(const raw of [wire(events().slice(0,-1)),wire([{type:'error',error:{message:'sensitive'}}]),'data: {private\n\ndata: [DONE]']){
        response=()=>{calls++;return new Response(raw)};
        const json=await (await request()).json();assert.ok(json.error);
        assert.doesNotMatch(JSON.stringify(json),/private|sensitive/);generationEnded();
    }
    delete settings().plainRoutes;
    const fail=new Response('upstream',{status:429});
    response=()=>{calls++;return fail};assert.equal(await request(),fail);generationEnded();
    const controller=new AbortController();
    response=()=>{calls++;controller.abort();return new Response(wire(events()))};
    await assert.rejects(request(proxy,controller.signal),{name:'AbortError'});
    assert.equal(calls,5);assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('chat switch while buffering returns JSON to the host without recording in the new chat',async()=>{
    let ctrl;
    response=()=>new Response(new ReadableStream({start(c){ctrl=c}}));
    const pending=request();await tick();c.chatId='chat-b';resetSession();
    ctrl.enqueue(new TextEncoder().encode(wire(events())));ctrl.close();
    assert.equal((await (await pending).json()).choices[0].message.content,'테스트 🌱');
    assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('stopping a buffered generation discards its measurement without replaying it',async()=>{
    let ctrl, calls=0;
    response=()=>{calls++;return new Response(new ReadableStream({start(c){ctrl=c}}))};
    const pending=request();await tick();
    generationEnded(true);
    ctrl.enqueue(new TextEncoder().encode(wire(events())));ctrl.close();
    await pending;
    assert.equal(calls,1);assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('regular JSON from a proxy stays usable, including explicit 0 cache reads',async()=>{
    const payload={choices:[{message:{content:'ok'}}],usage:open(0)};
    response=()=>Response.json(payload);
    assert.deepEqual(await (await request()).json(),payload);
    assert.equal(state.log[0].p,0);
});

const local='http://127.0.0.1:4242/v1';
const sseResponse = packets=>new Response(packets.map(x=>'data: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
const googleUsage = {promptTokenCount:24105,cachedContentTokenCount:20688,candidatesTokenCount:2569};
const googlePackets=[
    {candidates:[{content:{parts:[{thought:true,text:'not visible'}]}}]},
    {candidates:[{content:{role:'model',parts:[{text:'답변 '}]}}]},
    {candidates:[{content:{parts:[{text:'완료',thoughtSignature:'sig'}]},finishReason:'STOP'}],usageMetadata:googleUsage}
];
for(const model of ['gemini-carbon','gemini-neon']) {
    for(const stream of [false,true]) test('4242 / Custom / '+model+' / stream='+stream,async()=>{
        let calls=0;
        const b={...body,model,type:'normal',stream,chat_completion_source:'custom',custom_url:local};
        const usage={prompt_tokens:24105,prompt_tokens_details:{cached_tokens:20688},completion_tokens:2569};
        const upstream=stream?sseResponse([{choices:[{delta:{content:'답변'}}]},{choices:[],usage}]):Response.json({choices:[{message:{content:'답변'}}],usage});
        response=(_,init)=>{calls++;assert.deepEqual(JSON.parse(init.body),b);return upstream};
        const r=await request(b);assert.equal(r,upstream);assert.match(await r.text(),/답변/);await tick();
        assert.equal(calls,1);assert.equal(state.log.length,1);
        const e=state.log[0];
        assert.deepEqual([e.i,e.c,e.p,e.w,e.o],[24105,20688,86,null,2569]);
        const html=detailHtml(e);
        assert.match(html,/24,105/);assert.match(html,/제공사에 따라/);assert.doesNotMatch(html,/최근 캐시 쓰기|직전보다|요금이 붙|100%/);
        assert.doesNotMatch(api.selectedReport([e],true,api.reportOptions()),/127\.0|4242|private-prompt/);
    });
    for(const src of ['makersuite','vertexai']) test('4242 / '+src+' / '+model+' / non-stream UI with native SSE',async()=>{
        const b={...proxy,model,chat_completion_source:src,reverse_proxy:local};
        let calls=0;
        response=(_,init)=>{calls++;assert.equal(JSON.parse(init.body).stream,true);return sseResponse(googlePackets)};
        const result=await (await request(b)).json();
        assert.equal(calls,1);assert.equal(b.stream,false);
        assert.equal(result.choices[0].message.content,'답변 완료');
        assert.equal(result.responseContent.parts[1].thoughtSignature,'sig');
        assert.equal(result.responseContent.parts[0].thought,true);
        const e=state.log[0];assert.deepEqual([e.i,e.c,e.p,e.w,e.o,e.buffered],[24105,20688,86,null,2569,true]);
        assert.doesNotMatch(JSON.stringify(api.toWire(e)),/127\.0|4242|not visible|답변/);
    });
}
test('4242 / Gemini using Claude-compatible source follows Claude option',async()=>{
    let calls=0;
    response=(_,init)=>{calls++;assert.equal(JSON.parse(init.body).stream,true);return sseResponse(events())};
    const r=await (await request({...proxy,model:'gemini-carbon',reverse_proxy:local})).json();
    assert.match(r.choices[0].message.content,/테스트/);assert.equal(calls,1);
    assert.equal(state.log[0].p,86);
});
test('4242 / Custom ordinary response without usage is not billed as zero',async()=>{
    response=()=>Response.json({choices:[{message:{content:'답변'}}]});
    const r=await request({...body,model:'gemini-neon',chat_completion_source:'custom',custom_url:local,stream:false});
    await r.text();await tick();assert.equal(state.log[0].p,null);assert.equal(state.log[0].w,null);
});
test('A remembered plain-only proxy leaves wrapped answer intact, missing data stays unknown',async()=>{
    settings().plainRoutes=[api.digest('plain:makersuite'+local)];
    const upstream=Response.json({choices:[{message:{content:'답변'}}],responseContent:{parts:[]}});
    response=(_,init)=>{assert.equal(JSON.parse(init.body).stream,false);return upstream};
    const r=await request({...proxy,chat_completion_source:'makersuite',reverse_proxy:local});
    assert.equal(r,upstream);await r.text();await tick();assert.equal(state.log[0].p,null);
    assert.doesNotMatch(detailHtml(state.log[0]),/적중률이 충분|설정을 그대로/);
});
test('Gemini early stop or missing finish event never retries or logs an incomplete answer',async()=>{
    let calls=0;
    response=()=>{calls++;return sseResponse(googlePackets.slice(0,2))};
    const r=await request({...proxy,chat_completion_source:'makersuite',reverse_proxy:local});
    assert.match((await r.json()).error.message,/Gemini/);assert.equal(calls,1);assert.equal(state.log.length,0);
});
test('actual zero write, unknown previous, valid delta and missing write in chart',()=>{
    const base=done(86);
    const a={...base,i:24105,c:20688,w:3098}, b={...base,id:'b',w:0,c:86}, gap={...base,id:'g',w:null};
    state.log=[a,b,gap];
    assert.equal(api.writeDelta(a),3098);assert.equal(api.writeDelta(b),null);
    assert.match(detailHtml(b),/최근 캐시 쓰기/);assert.match(detailHtml(b),/이전 기록이 아직 없어요/);
    assert.doesNotMatch(detailHtml(b),/flex:0"/);
    assert.doesNotMatch(detailHtml(gap),/최근 캐시 쓰기|직전보다/);
    b.w=2846;b.i=22413;b.c=19248;
    assert.match(detailHtml(a),/직전보다 \+252/);
    assert.match(detailHtml(a),/319/);
    assert.equal(api.writeOf({...a,w:5000}),null);
});
test('report hides all unselected fields, masks recognized secrets, no stored snippets',()=>{
    const r=done(90);state.details.set(r.id,{breakAt:0,prevAround:'Bearer abc_def123',curAround:'api_key="test-secret" https://localhost/secret',preset:'fiction'});
    const only=api.selectedReport([r],true,{excerpt:true});
    assert.doesNotMatch(only,/90%|test-model|test-secret|abc_def|localhost|fiction/);
    assert.match(only,/인증 정보 제외/);
    assert.doesNotMatch(JSON.stringify(api.toWire(r)),/test-secret|abc_def|localhost|fiction/);
    assert.equal(api.reportOptions().excerpt,false);assert.equal(api.reportOptions().model,true);
});
test('only comparable matching changes contribute to the recent 4',()=>{
    const base=done(44),facts={type:1,reason:7,at:39,count:43,role:1,match:1,side:1};
    const rows=Array.from({length:5},(_,i)=>({...base,facts:{...facts},id:'row'+i}));
    state.log=rows;rows[2].facts.match=2;
    assert.equal(api.repeatInfo(rows[0]),'최근 4건 중 3번');
    assert.match(api.selectedReport(rows,true,{repeat:true}),/4건 중 3번/);
    rows[1].facts.type=2;rows[3].facts.at=5;
    assert.equal(api.repeatInfo(rows[0]),null);
    assert.doesNotMatch(detailHtml(rows[0]),/반복해서|충분히 높/);
});
test('invalid warning settings, nested tool usage, impossible write',async()=>{
    settings().warnPct='oops';assert.equal(settings().warnPct,30);
    const r={};const fake={choices:[{message:{tool_calls:[{usage:open(99)}]}}],tool:{usage:open(88)},usage:{prompt_tokens:10,prompt_tokens_details:{cached_tokens:8,cache_write_tokens:9}}};
    assert.equal(await readUsage(Response.json(fake).body,false,r),null);assert.equal(r.reportedWrite,undefined);
});
test('Claude malformed thinking or signature delta is skipped without losing the reply',async()=>{
    for(const [i,key] of [[3,'thinking'],[4,'signature']]){
        resetSession();
        const packets=events();delete packets[i].delta[key];
        let calls=0;response=()=>{calls++;return sseResponse(packets)};
        const reply=await (await request()).json();
        assert.equal(calls,1);assert.equal(reply.error,undefined);assert.doesNotMatch(JSON.stringify(reply),/undefined/);
        assert.equal(reply.choices[0].message.content,'테스트 🌱');assert.equal(state.log[0].p,86);
    }
});
test('Claude damaged tool input still fails rather than running a tool with wrong arguments',async()=>{
    const packets=events();
    packets.splice(10,0,{type:'content_block_start',index:2,content_block:{type:'tool_use',id:'t',name:'n',input:{}}},
        {type:'content_block_delta',index:2,delta:{type:'input_json_delta'}},{type:'content_block_stop',index:2});
    response=()=>sseResponse(packets);
    assert.ok((await (await request()).json()).error);
});
test('Gemini signature on an early chunk does not split the displayed text',async()=>{
    const part=(p,end)=>({candidates:[{content:{role:'model',parts:[p]},...(end?{finishReason:'STOP'}:{})}],usageMetadata:googleUsage});
    const b={...proxy,model:'gemini-carbon',chat_completion_source:'makersuite',reverse_proxy:local};
    response=()=>sseResponse([part({text:'안녕',thoughtSignature:'sig'}),part({text:'하세요 '}),part({text:'반가워요'},true)]);
    const r=await (await request(b)).json();
    assert.equal(r.choices[0].message.content,'안녕하세요 반가워요');
    assert.deepEqual(r.responseContent.parts,[{text:'안녕',thoughtSignature:'sig'},{text:'하세요 반가워요'}]);
});
for(const [src,key,packets,text] of [['claude','claudeProxyUsage',()=>events(),'테스트 🌱'],
    ['makersuite','geminiProxyUsage',()=>googlePackets,'답변 완료'],['vertexai','geminiProxyUsage',()=>googlePackets,'답변 완료']])
for(const direct of [{reverse_proxy:''},{reverse_proxy:undefined}]) test('direct '+src+' without a proxy is measured with streaming off · '+JSON.stringify(direct),async()=>{
    const b={...proxy,...direct,chat_completion_source:src};delete b.proxy_password;
    let calls=0;
    response=(_,o)=>{calls++;assert.equal(JSON.parse(o.body).stream,true);return sseResponse(packets())};
    const r=await (await request(b)).json();
    assert.equal(calls,1);assert.equal(r.choices[0].message.content,text);
    assert.equal(state.log[0].p,86);assert.equal(state.log[0].proxy,false);assert.equal(state.log[0].buffered,true);
});
test('a proxy that cannot stream is remembered, other proxies and official APIs are not affected',async()=>{
    for(const src of ['claude','makersuite']){
        const b={...proxy,chat_completion_source:src};let sent=[];
        const junk=()=>new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
        const plain=()=>Response.json({choices:[{message:{content:'ok'}}]});
        const go=async(x,make)=>{response=(_,o)=>{sent.push(JSON.parse(o.body).stream);return make()};const j=await (await request(x)).json();generationEnded();await tick();return j};
        assert.match((await go(b,junk)).error.message,/평소 방식/);
        assert.equal((await go(b,plain)).choices[0].message.content,'ok');
        assert.match(detailHtml(state.log[0]),/스트리밍을 켜면 볼 수/);assert.doesNotMatch(detailHtml(state.log[0]),/제공사에 따라/);
        await go({...b,reverse_proxy:'http://other.example.invalid/v1'},plain);
        await go({...b,reverse_proxy:''},junk);await go({...b,reverse_proxy:''},plain);
        assert.deepEqual(sent,[true,false,true,true,true]);
        assert.doesNotMatch(JSON.stringify(settings().plainRoutes),/proxy\.example/);
    }
    // A cut or an upstream error is not a format problem.
    const known=settings().plainRoutes.length;
    for(const raw of [wire(events().slice(0,-1)),wire([{type:'error',error:{message:'busy'}}])]){
        response=()=>new Response(raw);
        assert.ok((await (await request({...proxy,reverse_proxy:'http://third.example.invalid'})).json()).error);generationEnded();
    }
    assert.equal(settings().plainRoutes.length,known);
});
test('a remembered proxy recovers after one measured native stream',async()=>{
    settings().plainRoutes=[api.digest('plain:claude'+local)];
    const b={...proxy,reverse_proxy:local};let sent=[];
    response=(_,o)=>{const st=JSON.parse(o.body).stream;sent.push(st);return st?sseResponse(events()):Response.json({choices:[{message:{content:'ok'}}]})};
    for(const stream of [false,true,false]){const r=await request({...b,stream});await r.text();await tick();generationEnded()}
    assert.deepEqual(sent,[false,true,true]);assert.deepEqual(settings().plainRoutes,[]);assert.equal(state.log[0].p,86);
});
test('old option values saved as off no longer block measurement',async()=>{
    c.extensionSettings.give_me_my_cache={claudeProxyUsage:false,geminiProxyUsage:false};
    response=()=>sseResponse(events());await request();
    assert.equal(state.log[0].p,86);assert.equal('claudeProxyUsage' in settings(),false);
});
test('unknown usage while streaming suggests turning streaming off',async()=>{
    response=()=>sseResponse([{choices:[{delta:{content:'x'}}]}]);
    const r=await request({...body,type:'normal',stream:true});await r.text();await tick();
    assert.match(detailHtml(state.log[0]),/스트리밍을 끄면 보일 수/);
    assert.doesNotMatch(detailHtml(done(80)),/스트리밍을 끄면/);
});
test('depth-based change repeats are counted as the chat grows',()=>{
    const base=done(40), f={type:1,mode:1,reason:7,role:3,side:3,match:1};
    const row=(n,at,count,extra={})=>({...base,id:'d'+n,facts:{...f,at,count,...extra}});
    state.log=[row(1,44,48),row(2,42,46),row(3,40,44),row(4,38,42)];
    assert.equal(api.repeatInfo(state.log[0]),'최근 4건 중 4번');
    state.log=[row(1,44,48),row(2,30,46),row(3,21,44),row(4,12,42)];
    assert.equal(api.repeatInfo(state.log[0]),null);
    state.log=[row(1,44,48,{match:0}),row(2,42,46,{match:0})];
    assert.equal(api.repeatInfo(state.log[0]),null);
});
test('gauge shapes: default, invalid fallback, bounds and unknown state',()=>{
    assert.equal(settings().gaugeShape,'ring');
    settings().gaugeShape='star';assert.equal(settings().gaugeShape,'ring');
    settings().gaugeShape='half';assert.equal(settings().gaugeShape,'half');
    for(const shape of ['half','ring','dot','bolt']){
        settings().gaugeShape=shape;
        for(const p of [null,0,1,50,100,140,-5]) assert.doesNotMatch(api.gaugeSvg(p,p==null?'idle':'good'),/NaN|undefined|id="|height="-/);
        assert.match(api.gaugeSvg(null,'idle'),/gmc-l-idle/);assert.match(api.gaugeSvg(50,'bad'),/gmc-l-bad/);
    }
    settings().gaugeShape='ring';assert.doesNotMatch(api.gaugeSvg(0,'bad'),/gmc-g-prog/);
    settings().gaugeShape='bolt';assert.doesNotMatch(api.gaugeSvg(0,'bad'),/gmc-g-fill/);
});
test('Prefix hint only appears next to a prefix value',()=>{
    const hint=/글자 기준이라/;
    assert.match(detailHtml(done(80)),hint);
    assert.doesNotMatch(detailHtml(done(null)),hint);
});

test('passive SSE handles quoted braces, split nested data, null usage and escaped keys',async()=>{
    const data=[
        'data: {"delta":{"text":"} { \\""}}',
        '',
        'data: {"choices":[{"delta":{"content":"text"}}],"usage":null}',
        '',
        'data: {"data":{"choices":[{}]}',
        'data: ,"usage":{"prompt_tokens":200,"prompt_tokens_details":{"cached_tokens":100}}}',
        '',
        'data: {"\\u0075sage":'+JSON.stringify(open(80,201))+'}',
        ''
    ];
    const run=lines=>readUsage(new Response(lines.join('\n')).body,true);
    assert.deepEqual(await run(data.slice(0,7)),{input:200,cached:100,write:null});
    assert.deepEqual(await run(data),{input:201,cached:80,write:null});
});
test('Custom proxy reports the connection without guessing its topology or leaking its address',()=>{
    const d=done(80,{...body,chat_completion_source:'custom',custom_url:local});
    const report=api.selectedReport([d],true,{model:true,proxy:true});
    assert.match(report,/중계 여부 미확인/);assert.doesNotMatch(report,/127\.0|4242|아니요/);
});

test('same extension matches both changed spans without dropping measurement',()=>{
    const a='A'.repeat(90),b='B'.repeat(90);
    assert.deepEqual(api.findCulprit({breakAt:0,prevSpan:a,curSpan:b},[],[],{note:b},{note:a}),{kind:'ext',side:'both',label:'note'});
});
test('explicit stream rejection changes only next request and preserves HTTP error',async()=>{
    for(const src of ['claude','makersuite','vertexai']){
        const sent=[],b={...proxy,chat_completion_source:src};
        response=(_,o)=>{sent.push(JSON.parse(o.body).stream);return Response.json({error:{message:'Streaming is not supported'}},{status:400})};
        for(let i=0;i<2;i++){const r=await request(b);assert.equal(r.status,400);assert.match((await r.json()).error.message,/Streaming/);generationEnded()}
        assert.deepEqual(sent,[true,false]);
    }
});
test('unrelated 400 does not disable automatic buffering',async()=>{
    const sent=[];
    response=(_,o)=>{sent.push(JSON.parse(o.body).stream);return Response.json({error:{message:'Invalid model'}},{status:400})};
    for(let i=0;i<2;i++){await request();generationEnded()}
    assert.deepEqual(sent,[true,true]);
});
test('manual opt out preserves streaming choice for both protocols',async()=>{
    settings().internalStream=false;
    const sent=[];
    response=(_,o)=>{sent.push(JSON.parse(o.body).stream);return new Response('error',{status:400})};
    for(const src of ['claude','makersuite','vertexai'])for(const stream of [false,true]){await request({...proxy,chat_completion_source:src,stream});generationEnded()}
    assert.deepEqual(sent,[false,true,false,true,false,true]);
});
test('assistant tail with lore and possible prefill stays visible',()=>{
    const m=(role,text)=>({role,text,name:''}),lore='An actual entry that is longer than thirty characters';
    const tail=[m('assistant',lore),m('assistant','fixed prefill')];
    const a=[m('user','a'),...tail],b=[m('user','b'),...tail];
    const t=api.repeatedTail(a,b,api.compare(a,b),[{content:lore}],{},true);
    assert.equal(t.lore,lore.length);assert.equal(t.total,lore.length+13);
});
test('no per-item billing inference from a token ratio or a full replacement',()=>{
    const base=done(80),d={...base,id:'b',i:10000,c:7000,w:2500,p:70,tail:{chars:1000,total:500,lore:500,names:[]}};
    state.log=[d,{...d,id:'a'}];
    assert.doesNotMatch(detailHtml(d),/약 5,000|꼭 필요|줄일 수 있음/);
    assert.match(detailHtml(d),/500자/);
    d.c=0;d.p=0;d.w=10000;
    assert.equal(api.writeSplit(d),null);
    assert.doesNotMatch(buildReport([d],true),/전부 다시 저장|다시 저장한 글/);
});
// 0.2.0 looked for usage in only a few places, so gateways that nest it lost their measurement.
for (const [label,reply] of [
    ['inside choices[0]',{choices:[{index:0,delta:{},usage:open(80)}]}],
    ['in a gateway wrapper',{choices:[],gateway:{usage:open(80)}}],
    ['in an array',[{choices:[],usage:open(80)}]],
    ['NanoGPT cache fields',{usage:{prompt_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:80}}],
    ['NanoGPT pricing block',{usage:{prompt_tokens:100},x_nanogpt_pricing:{cacheReadInputTokens:80,cacheCreationInputTokens:0}}],
    ['default 0 next to a real count',{usage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0},cache_read_input_tokens:80}}],
    ['default 0 next to the pricing block',{usage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0},cache_read_input_tokens:0},x_nanogpt_pricing:{cacheReadInputTokens:80}}],
    ['outer 0, real count in choices[0]',{choices:[{index:0,delta:{},usage:open(80)}],usage:open(0)}],
    ['outer 0 first, real count in a wrapper',{usage:open(0),provider:{usage:open(80)}}],
    ['cached tokens beside prompt_tokens',{usage:{prompt_tokens:20,cache_creation_input_tokens:0,cache_read_input_tokens:80}}],
]) for (const stream of [true,false]) for (const source of ['nanogpt','zai','custom']) test(`usage ${label} · ${source} · ${stream?'stream':'plain'}`,async()=>{
    const text=stream?'data: {"choices":[{"delta":{"content":"{답변"}}],"usage":null}\n\ndata: '+JSON.stringify(reply)+'\n\ndata: [DONE]\n\n':JSON.stringify(reply);
    response=async()=>new Response(text,{headers:{'content-type':stream?'text/event-stream':'application/json'}});
    generationStarted('normal');
    const res=await window.fetch(url,{method:'POST',body:JSON.stringify({...body,type:'normal',stream,chat_completion_source:source})});
    assert.equal(await res.text(),text);
    await tick();
    if (/default 0|outer 0|cached tokens beside/.test(label)) { assert.equal(state.log[0].c,null); assert.equal(state.log[0].p,null); }
    else { assert.equal(state.log[0].i,100); assert.equal(state.log[0].c,80); assert.equal(state.log[0].p,80); }
});
test('a reply without any cache counter stays unknown, never 0%',async()=>{
    response=async()=>new Response(JSON.stringify({choices:[],usage:{prompt_tokens:100,prompt_tokens_details:null}}),{headers:{'content-type':'application/json'}});
    generationStarted('normal');
    await window.fetch(url,{method:'POST',body:JSON.stringify({...body,type:'normal',stream:false,chat_completion_source:'nanogpt'})});
    await tick();
    assert.equal(state.log[0].p,null);assert.equal(state.log[0].cause,'noUsage');
});

test('conflicting counters and impossible totals stay unknown',()=>{
 assert.equal(normalizeUsage([{prompt_tokens:100,cache_read_input_tokens:120}]),null);
 assert.equal(normalizeUsage([{prompt_tokens:100,prompt_tokens_details:{cached_tokens:20},cache_read_input_tokens:80}]),null);
 assert.equal(normalizeUsage([{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0},cache_read_input_tokens:80}]),null);
});

test('a default 0 in the pricing block does not cancel the reported count',async()=>{
    response=async()=>new Response(JSON.stringify({choices:[],usage:open(80),x_nanogpt_pricing:{cacheReadInputTokens:0}}),{headers:{'content-type':'application/json'}});
    generationStarted('normal');
    await window.fetch(url,{method:'POST',body:JSON.stringify({...body,type:'normal',stream:false,chat_completion_source:'nanogpt'})});
    await tick();
    assert.equal(state.log[0].p,80);
});
