'use strict';
// Node 20+ mock host. The fake IDB schedules callbacks after the current turn,
// just like a browser, and serializes all records to isolate them from memory.
const {test, beforeEach} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
let ctx, confirmClear, failed, delay;
const disk = new Map();
const copy = structuredClone;
global.SillyTavern = {getContext:()=>ctx};
global.document = {addEventListener(){},getElementById(){return null},querySelectorAll(){return []}};
global.confirm = () => confirmClear;
global.alert = () => assert.fail('unexpected storage alert');
global.IDBKeyRange = {bound:(lo,hi)=>({lo,hi})};
const db = {
    createObjectStore(name){assert.equal(name,'rooms')},
    transaction(name,mode){
        assert.equal(name,'rooms');
        const tx={objectStore:()=>({
            get(key){
                const request={};
                setTimeout(()=>{
                    if(failed)return tx.onerror();
                    request.result=copy(disk.get(JSON.stringify(key)));
                    request.onsuccess();
                    tx.oncomplete();
                },delay);
                return request;
            },
            put(rows,key){
                assert.equal(mode,'readwrite');
                disk.set(JSON.stringify(key),copy(rows));
            },
            delete(key){
                assert.equal(mode,'readwrite');
                if (key.lo) {
                    assert.deepEqual(key.hi,[key.lo[0],[]]);
                    for (const k of disk.keys()) if(JSON.parse(k)[0]===key.lo[0])disk.delete(k);
                } else disk.delete(JSON.stringify(key));
                queueMicrotask(()=>tx.oncomplete());
            }
        })};
        return tx;
    }
};
global.window = {fetch:()=>assert.fail('unexpected fetch'),indexedDB:{
    open(){const r={result:db};queueMicrotask(()=>{r.onupgradeneeded();r.onsuccess()});return r}
}};
const api=require('../index.js');
const {settings,state,generationStarted,messageReceived,generationEnded,beginRecord,finishRecord,
    resetSession,loadHistory,clearHistory,gaugeValue,digest,whenIdle,buildReport,detailHtml,logHtml}=api;
const idle=async()=>{await whenIdle();await new Promise(r=>setImmediate(r))};
function account(){
    const kv = new Map();
    return { getItem:k=>kv.get(k), setItem:(k,v)=>kv.set(k,v) };
}
const message = () => ({mes:'PRIVATE reply 0',send_date:'PRIVATE stamp 0',gen_started:12345000,swipe_id:0,
    swipes:['PRIVATE reply 0'],swipe_info:[{send_date:'PRIVATE stamp 0',gen_started:12345000}],extra:{}});
function select(m,id){m.swipe_id=id;m.mes=m.swipes[id];Object.assign(m,m.swipe_info[id])}
function variant(m,id){
    m.swipes[id]='PRIVATE reply '+id;
    m.swipe_info[id]={send_date:'PRIVATE stamp '+id,gen_started:12345000+id};
    select(m,id);
}
function enter(chatId='PRIVATE A',avatar='PRIVATE avatar',chat=[message()]){
    resetSession(); Object.assign(ctx,{chat,chatId,characters:[{avatar}]});loadHistory();
}
function start(){
    generationStarted('swipe');
    const gen=state.expectMain;state.expectMain=null;
    return beginRecord({model:'PRIVATE model',custom_url:'https://private.example/?apiKey=PRIVATE',
        messages:[{role:'user',content:'PRIVATE question'}]},gen);
}
const usage=p=>p==null?null:{input:100,cached:p,write:null};
function measure(p){
    const rec=start();messageReceived(ctx.chat.length-1);finishRecord(rec,usage(p));generationEnded();
    return rec;
}
beforeEach(async()=>{
    await idle();disk.clear();delay=0;failed=false;confirmClear=true;
    ctx={extensionSettings:{},accountStorage:account(),chatMetadata:{integrity:'PRIVATE UUID'},characterId:0,
        saveChat(){assert.fail('chat write')},saveMetadataDebounced(){assert.fail('metadata write')}};
    enter();
});
test('identity digests match SHA-256 with Unicode, padding boundaries and long replies',()=>{
    for(const s of ['', '한글🙂', ...[55,56,63,64,65,119,120,8192].map(n=>'a'.repeat(n))]){
        assert.equal(digest(s),createHash('sha256').update(s).digest('hex'));
    }
});
test('default 30, one selected swipe, 3 -> 1 and unknown swipe, no extra request',async()=>{
    assert.equal(gaugeValue().label,'불러오는 중');await idle();
    const m=ctx.chat[0];assert.equal(settings().keepHistory,true);assert.equal(settings().logSize,30);
    for (let i=0;i<3;i++){variant(m,i);measure([93,92,87][i])}
    assert.equal(gaugeValue().label,'87%');
    select(m,0);assert.equal(gaugeValue().label,'93%');
    variant(m,3);assert.equal(gaugeValue().label,'기록 없음');
    assert.equal(state.log.length,3);
    select(m,0);
    enter(undefined,undefined,[copy(m)]);await idle();
    assert.equal(gaugeValue().label,'93%');
    assert.deepEqual(state.log.map(r=>r.p),[87,92,93]);
    assert.equal(state.prev,null);assert.equal(state.details.size,0);
    assert.doesNotMatch(detailHtml(state.log[0])+logHtml(),/Invalid Date|PRIVATE/);
    assert.doesNotMatch(buildReport(state.log,false),/PRIVATE|private\.example/);
});
test('reload round trip excludes source strings, timestamps and account salt from database',async()=>{
    const before=copy(ctx.chat);
    const r=measure(0);await idle();
    assert.deepEqual(ctx.chat,before);
    const saved=JSON.stringify([...disk]);
    assert.doesNotMatch(saved,/PRIVATE|private\.example|apiKey|12345000|send_date|gen_started|model|source|timestamp/);
    assert.ok(!saved.includes(String(r.at)));
    assert.ok(!saved.includes(ctx.accountStorage.getItem('give_me_my_cache_scope')));
    enter();await idle();assert.equal(gaugeValue().label,'0%');
    const next=measure(null);assert.equal(next.q,null);assert.equal(gaugeValue().label,'측정 불가');
});
test('message #96 -> #95, swipe deletion, user tail, edits, and removing last answer',async()=>{
    let m=message();
    ctx.chat=[...Array.from({length:96},()=>({is_user:true,mes:'PRIVATE input'})),m];
    measure(20);variant(m,1);measure(85);
    ctx.chat.splice(95,1);
    assert.equal(ctx.chat.indexOf(m),95);assert.equal(gaugeValue().label,'85%');
    m.swipes.shift();m.swipe_info.shift();select(m,0);
    assert.equal(gaugeValue().label,'85%');
    enter(undefined,undefined,copy(ctx.chat));await idle();m=ctx.chat.at(-1);
    ctx.chat.push({is_user:true});assert.equal(gaugeValue().label,'85%');
    m.mes='changed';assert.equal(gaugeValue().label,'기록 없음');
    ctx.chat.splice(95,1);assert.equal(gaugeValue().label,'기록 없음');
    assert.equal(state.log.length,2);
});
test('same file name across characters, groups, renamed rooms and integrity IDs is isolated',async()=>{
    measure(31);enter('PRIVATE A','PRIVATE other');await idle();assert.equal(state.log.length,0);
    measure(51);enter();await idle();assert.equal(gaugeValue().label,'31%');
    ctx.groupId='group1';enter();await idle();assert.equal(state.log.length,0);measure(74);
    ctx.groupId='group2';enter();await idle();assert.equal(state.log.length,0);
    ctx.groupId=null;ctx.chatMetadata.integrity='recreated';enter();await idle();assert.equal(state.log.length,0);
});
test('rapid A -> B -> A resists stale reads, delayed usage, writes and temporary prompt reuse',async()=>{
    measure(93);await idle();enter('B');measure(67);await idle();
    delay=8;enter();await new Promise(r=>setTimeout(r,1));
    enter('B');const old=start();enter();finishRecord(old,usage(1));await idle();
    assert.equal(gaugeValue().label,'93%');assert.equal(state.log.length,1);assert.equal(state.prev,null);
    enter('B');await idle();assert.equal(gaugeValue().label,'67%');
});
test('usage before late swipe_info and after MESSAGE_RECEIVED both survive reload',async()=>{
    const a=start(),m=ctx.chat[0];delete m.swipe_info;delete m.swipes;
    finishRecord(a,usage(73));messageReceived(0);generationEnded();
    m.swipes=[m.mes];m.swipe_info=[{send_date:m.send_date,gen_started:m.gen_started}];
    variant(m,1);const b=start();messageReceived(0);generationEnded();
    select(m,0);finishRecord(b,usage(12));enter(undefined,undefined,[copy(m)]);await idle();
    assert.equal(gaugeValue().label,'73%');select(ctx.chat[0],1);assert.equal(gaugeValue().label,'12%');
});
test('unbound, ambiguous or missing identity must not guess from the log or a number',async()=>{
    const m=ctx.chat[0];measure(85);measure(37);enter();await idle();
    assert.equal(gaugeValue().label,'기록 없음');
    const unknown={mes:m.mes};enter(undefined,undefined,[unknown]);await idle();
    assert.equal(gaugeValue().label,'기록 없음');
});
test('confirmation, per-room deletion, queued writes and account-only clear',async()=>{
    const user=ctx.accountStorage;
    measure(82);enter('B');measure(40);enter();await idle();
    confirmClear=false;clearHistory(false);assert.equal(gaugeValue().label,'82%');
    confirmClear=true;clearHistory(false);enter();await idle();assert.equal(state.log.length,0);
    enter('B');await idle();assert.equal(gaugeValue().label,'40%');
    ctx.accountStorage=account();enter('B');await idle();assert.equal(state.log.length,0);
    measure(20);clearHistory(true);enter('B');await idle();assert.equal(state.log.length,0);
    ctx.accountStorage=user;enter('B');await idle();assert.equal(gaugeValue().label,'40%');
});
test('history disabled keeps only new volatile results; switching it on restores saved rows',async()=>{
    measure(87);await idle();settings().keepHistory=false;enter();await idle();
    assert.equal(state.log.length,0);measure(38);assert.equal(gaugeValue().label,'38%');
    enter();await idle();assert.equal(state.log.length,0);
    settings().keepHistory=true;enter();await idle();assert.equal(gaugeValue().label,'87%');
});
test('per-room cap and delayed completion preserve request order',async()=>{
    settings().logSize=10;
    const m=ctx.chat[0];
    for(let i=0;i<12;i++){variant(m,i);measure(i)}
    variant(m,12);const a=start();messageReceived(0);generationEnded();
    variant(m,13);measure(13);finishRecord(a,usage(12));enter(undefined,undefined,[copy(m)]);await idle();
    assert.deepEqual(state.log.map(x=>x.p),[13,12,11,10,9,8,7,6,5,4]);
    assert.equal([...disk.values()][0].length,10);
});
test('storage failure leaves measurement available and indicates temporary storage',async()=>{
    failed=true;measure(65);await idle();assert.equal(gaugeValue().label,'65%');
    assert.match(logHtml(),/임시 기록/);assert.equal(disk.size,0);
});
test('real control bounds pick the upper right space even on a narrow left toolbar',()=>{
    const row=(left,right,top,anchor=true)=>({left,right,top,bottom:top+32,anchor});
    const controls=[row(0,120,4),row(114,355,40),row(0,360,76,false)];
    assert.deepEqual(api.toolbarGaps(360,116,controls,26)[0],{left:125,right:354,y:20,edge:true});
    controls.push(row(120,360,4));
    assert.deepEqual(api.toolbarGaps(360,116,controls,26)[0],{left:6,right:109,y:56,edge:false});
    controls.push(row(0,115,40));
    assert.deepEqual(api.toolbarGaps(360,116,controls,26),[]);
    assert.deepEqual(api.toolbarGaps(360,116,[row(0,350,4,false)],26),[]);
});
test('fresh extension instance restores selected swipe and keeps the prior log order after new requests',async()=>{
    const m=ctx.chat[0];
    measure(10);variant(m,1);measure(80);variant(m,2);measure(90);
    await idle();
    const fresh=()=>{
        delete require.cache[require.resolve('../index.js')];
        const instance=require('../index.js');
        ctx.chat=JSON.parse(JSON.stringify(ctx.chat));
        instance.loadHistory();
        return instance;
    };
    const page=fresh();await page.whenIdle();
    assert.equal(page.gaugeValue().label,'90%');
    variant(ctx.chat[0],3);page.generationStarted('swipe');
    const rec=page.beginRecord({model:'PRIVATE',messages:[]},page.state.expectMain);
    page.messageReceived(0);page.finishRecord(rec,usage(33));page.generationEnded();
    await page.whenIdle();
    select(ctx.chat[0],0);
    const next=fresh();await next.whenIdle();
    assert.equal(next.gaugeValue().label,'10%');
    assert.deepEqual(next.state.log.map(row=>row.p),[33,90,80,10]);
    variant(ctx.chat[0],4);next.generationStarted('swipe');
    const last=next.beginRecord({model:'PRIVATE',messages:[]},next.state.expectMain);
    next.messageReceived(0);next.finishRecord(last,usage(41));next.generationEnded();
    assert.deepEqual(next.state.log.map(row=>row.p),[41,33,90,80,10]);
    await next.whenIdle();
});
