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
    assert.match(logHtml(),/구버전 0%/);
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
    for(const component of ['ring','chip','tag','cause']){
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
    assert.equal(api.findCulprit({kind:'prompt',breakAt:0,curSpan:text,prevSpan:''},entries,[],{},{}),null);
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
    assert.equal(report.split('\n').filter(line=>/^\| \d+ /.test(line)).length,10);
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
            dataset:{},listeners:{},remove(){},addEventListener(k,f){this.listeners[k]=f},
            querySelectorAll(){return []},
            querySelector(k){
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
        for(const action of ['copy','recent','copyall']){
            if(action==='copyall')api.openLog();else api.openDetail(e);
            const before=writes.length;
            click(action);
            assert.match(panel.innerHTML,/자동으로 보내지 않아요/);
            assert.equal(writes.length,before);
            click('back');
            assert.equal(writes.length,before);
            click(action);
            const visible=panel.innerHTML.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)[1];
            assert.doesNotMatch(visible,/private-prompt|test-character|other-model|test-model/);
            assert.match(visible,action==='copyall'?/30%/:/25%/);
            if(action==='recent')assert.doesNotMatch(visible,/30%/);
            assert.equal(visible.split('\n').filter(x=>/^\| \d+ /.test(x)).length,action==='recent'?2:1);
            await click('confirm');
            assert.equal(writes.length,before+1);assert.equal(writes.at(-1),visible);
        }
    }finally{
        global.document=original;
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
    assert.equal(manifest.version,'0.1.3');
    assert.match(manifest.display_name,/베타/);
    const icon=css.match(/url\("\.\/([^"]+\.webp)"\)/)[1];
    assert.equal(fs.readFileSync(path.join(__dirname,'..',icon)).toString('ascii',8,12),'WEBP');
    const e=done(93);
    assert.equal(displayLabel(e),'93%');
    assert.equal(displayLabel({...e,p:null,q:95}),'일치 95%');
    assert.equal(displayLabel({...e,p:null,q:null}),'측정 불가');
    const html=detailHtml(e);
    for(const label of ['캐시 적중률','재사용 토큰 / 전체 입력','앞부분 일치율','요청 간격','실제 캐시 적중률과 다를 수 있어요.']) assert.ok(html.includes(label));
    assert.match(buildReport([e],true),/v0\.1\.3 베타/);
    assert.match(buildReport([e],true),/재사용 \| 새로 저장 \| 캐시 적중률/);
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
test('Claude reverse proxy opt-in: one generation, native blocks, non-stream UI and actual cache counters',async()=>{
    assert.equal(settings().claudeProxyUsage,false);
    settings().claudeProxyUsage=true;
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
test('opt-in is inert for other sources, direct Claude, quiet, schema, streaming and disabled',async()=>{
    for(const [enabled,b] of [[false,proxy],[true,{...proxy,reverse_proxy:''}],[true,{...proxy,chat_completion_source:'custom'}],
        [true,{...proxy,type:'quiet'}],[true,{...proxy,json_schema:{}}],[true,{...proxy,stream:true}]]){
        resetSession();settings().claudeProxyUsage=enabled;
        const init={body:JSON.stringify(b)},res=Response.json({choices:[]});
        response=(u,o)=>{assert.equal(o,init);return res};
        generationStarted(b.type);assert.equal(await window.fetch(url,init),res);
        await tick();generationEnded();
    }
});
test('proxy keeps missing usage unknown, distinguishes zero, handles native JSON and rerolls',async()=>{
    settings().claudeProxyUsage=true;
    response=()=>new Response(wire(events({input_tokens:44,output_tokens:1})));
    await request();assert.equal(state.log[0].p,null);generationEnded();
    response=()=>Response.json({type:'message',content:[{type:'text',text:'ok'}],usage:{...counts,cache_read_input_tokens:0}});
    assert.equal((await (await request({...proxy,type:'swipe'})).json()).choices[0].message.content,'ok');
    assert.equal(state.log[0].p,0);assert.equal(state.log[0].w,130);
});
test('Claude tool payload is restored and never interpreted as usage',async()=>{
    settings().claudeProxyUsage=true;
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
    settings().claudeProxyUsage=true;let calls=0;
    for(const raw of [wire(events().slice(0,-1)),wire([{type:'error',error:{message:'sensitive'}}]),'data: {private\n\ndata: [DONE]']){
        response=()=>{calls++;return new Response(raw)};
        const json=await (await request()).json();assert.ok(json.error);
        assert.doesNotMatch(JSON.stringify(json),/private|sensitive/);generationEnded();
    }
    const fail=new Response('upstream',{status:429});
    response=()=>{calls++;return fail};assert.equal(await request(),fail);generationEnded();
    const controller=new AbortController();
    response=()=>{calls++;controller.abort();return new Response(wire(events()))};
    await assert.rejects(request(proxy,controller.signal),{name:'AbortError'});
    assert.equal(calls,5);assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('chat switch while buffering returns JSON to the host without recording in the new chat',async()=>{
    settings().claudeProxyUsage=true;
    let ctrl;
    response=()=>new Response(new ReadableStream({start(c){ctrl=c}}));
    const pending=request();await tick();c.chatId='chat-b';resetSession();
    ctrl.enqueue(new TextEncoder().encode(wire(events())));ctrl.close();
    assert.equal((await (await pending).json()).choices[0].message.content,'테스트 🌱');
    assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('stopping a buffered generation discards its measurement without replaying it',async()=>{
    settings().claudeProxyUsage=true;
    let ctrl, calls=0;
    response=()=>{calls++;return new Response(new ReadableStream({start(c){ctrl=c}}))};
    const pending=request();await tick();
    generationEnded(true);
    ctrl.enqueue(new TextEncoder().encode(wire(events())));ctrl.close();
    await pending;
    assert.equal(calls,1);assert.equal(state.log.length,0);assert.equal(state.records.size,0);
});
test('regular JSON from a proxy stays usable, including explicit 0 cache reads',async()=>{
    settings().claudeProxyUsage=true;
    const payload={choices:[{message:{content:'ok'}}],usage:open(0)};
    response=()=>Response.json(payload);
    assert.deepEqual(await (await request()).json(),payload);
    assert.equal(state.log[0].p,0);
});
