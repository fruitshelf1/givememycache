// Two isolated extension instances, one mock of ST's user-scoped /user/files and /api/files.
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const src = require('node:fs').readFileSync(require.resolve('../index.js'),'utf8');
function server() {
    const files=new Map(), calls=[];
    return {files,calls, offline:false, failNext:false, async fetch(url,options={}) {
        calls.push(url);
        if(this.offline)throw Error('offline');
        if(url.endsWith('generate')) return Response.json({usage:{prompt_tokens:120,prompt_tokens_details:{cached_tokens:90},completion_tokens:13}});
        assert.equal(options.credentials,'same-origin');
        const data=options.body && JSON.parse(options.body);
        if(data) assert.equal(options.headers.test,1);
        if(url==='/api/files/upload'){
            assert.match(data.name,/^gmc_history_v2_(?:[a-f0-9]{64}|index)\.json$/);
            if(this.failNext){this.failNext=false;return new Response(null,{status:500})}
            files.set('/user/files/'+data.name,Buffer.from(data.data,'base64').toString());
        } else if(url==='/api/files/delete'){
            files.delete('/'+data.path);
        } else {
            assert.ok(url.startsWith('/user/files/'));
            return files.has(url)?new Response(files.get(url)):new Response(null,{status:404});
        }
        return new Response('ok');
    }};
}
const msg=(n)=>({mes:'PRIVATE reply'+n,send_date:90000+n,swipe_id:0,extra:{},swipes:['PRIVATE reply'+n],swipe_info:[{send_date:90000+n}]});
const body={model:'google/gemini-4-carbon', custom_url:'https://PRIVATE.invalid/api?key=SECRET',chat_completion_source:'PRIVATE',messages:[{role:'system',content:'PRIVATE input'}]};
function device(srv,storage=new Map()){
    const ctx={chat:[],chatId:'PRIVATE chat',characters:[{avatar:'PRIVATE avatar'}],characterId:0,chatMetadata:{integrity:'PRIVATE identifier'},
        extensionSettings:{},getRequestHeaders:()=>({test:1}),extensionPrompts:{}};
    const win={fetch:srv.fetch.bind(srv),localStorage:{getItem:k=>storage.get(k),removeItem:k=>storage.delete(k),setItem:(k,v)=>storage.set(k,v)}};
    const doc={querySelectorAll:()=>[],getElementById:()=>null,addEventListener(){}};
    const scope={SillyTavern:{getContext:()=>ctx},window:win,document:doc,TextEncoder,TextDecoder,URL,Response,
        btoa,AbortController,console,setTimeout,clearTimeout,confirm:()=>true,alert:msg=>assert.fail(msg),
        process:{versions:{node:'24'}}, module:{exports:{}}};
    vm.runInNewContext(src,scope);
    const api=scope.module.exports;
    function enter(room,chat=[]){api.resetSession();ctx.chat=structuredClone(chat);ctx.chatId=room;api.loadHistory()}
    function turn(n,p,request=body){
        ctx.chat.push(msg(n));
        api.generationStarted('normal');
        const r=api.beginRecord(request,api.state.expectMain);
        api.messageReceived(ctx.chat.length-1);
        api.finishRecord(r,{input:100,cached:p,write:null});
        api.generationEnded();
    }
    async function refresh(){api.syncHistory();await api.whenIdle()}
    return {...api,ctx,win,enter,turn,refresh,storage,doc};
}
const values=d=>Array.from(d.state.log,r=>r.p);
test('two browsers share new measurements & selected reply but layout stays on device',async()=>{
    const srv=server(), a=device(srv),b=device(srv);
    a.setGaugeSize(20);
    a.enter('PRIVATE');a.turn(1,84);await a.whenIdle();
    assert.equal(a.state.syncError,false);
    b.enter('PRIVATE',a.ctx.chat);await b.whenIdle();
    assert.equal(b.gaugeValue().label,'84%');
    assert.equal(b.gaugeSize(),32);
    b.turn(2,75);await b.whenIdle();
    a.ctx.chat=structuredClone(b.ctx.chat);await a.refresh();
    assert.equal(a.gaugeValue().label,'75%');assert.deepEqual(values(a),[75,84]);
    assert.equal(a.state.log[0].model,body.model);assert.ok(a.state.log[0].at);
    assert.equal(device(srv,a.storage).gaugeSize(),20);
    assert.doesNotMatch(JSON.stringify([...srv.files]),/PRIVATE|SECRET|\.invalid|https|floatX|pixels/);
    assert.doesNotMatch(a.buildReport(a.state.log,false),/PRIVATE|gemini/);
    assert.match(a.buildReport(a.state.log,false,{model:true}),/gemini/);
});
test('different accounts use different server namespaces; rapid A-B-A never leaks a row',async()=>{
    const srv=server(),a=device(srv),b=device(server());
    a.enter('A');a.turn(1,31);a.enter('B');a.turn(2,82);a.enter('A',[msg(1)]);
    await a.whenIdle();assert.deepEqual(values(a),[31]);
    b.enter('A',[msg(1)]);await b.whenIdle();assert.equal(b.gaugeValue().label,'기록 없음');
    const c=device(srv);c.enter('B',[msg(2)]);await c.whenIdle();
    assert.deepEqual(values(c),[82]);assert.equal(c.gaugeValue().label,'82%');
    c.ctx.characters[0].avatar='other';c.enter('B',[msg(2)]);await c.whenIdle();assert.deepEqual(values(c),[]);
});
test('simultaneous writers, cap, stale browser after clear and all-room deletion',async()=>{
    const srv=server(),a=device(srv),b=device(srv);
    for(const d of [a,b]){d.settings().logSize=10;d.enter('A')}
    a.turn(0,11);b.turn(1,12);
    await Promise.all([a.whenIdle(),b.whenIdle()]);
    await Promise.all([a.refresh(),b.refresh()]);
    assert.deepEqual(values(a).sort(),[11,12]);assert.deepEqual(values(a),values(b));
    for(let n=2;n<16;n++)a.turn(n,n+20);
    await a.whenIdle();await b.refresh();assert.equal(b.state.log.length,10);
    assert.deepEqual(values(a),values(b));
    const count=()=>[...srv.files.values()].reduce((n,v)=>n+(JSON.parse(v).rows?.length||0),0);
    assert.equal(count(),10);
    b.clearHistory(false);await b.whenIdle();
    a.turn(20,86);await a.whenIdle();await b.refresh();
    assert.deepEqual(values(b),[86]);
    a.enter('B');a.turn(22,70);await a.whenIdle();assert.equal(count(),2);
    b.clearHistory(true);await b.whenIdle();assert.equal(count(),0);
    await a.refresh();assert.deepEqual(values(a),[]);
});
test('server unavailable keeps display, retries only pending rows; OFF makes no storage requests',async()=>{
    const srv=server(),a=device(srv);srv.offline=true;
    a.enter('A');a.turn(2,91);await a.whenIdle();assert.equal(a.state.syncError,true);
    assert.equal(a.gaugeValue().label,'91%');
    srv.offline=false;await a.refresh();assert.equal(a.state.syncError,false);
    const b=device(srv);b.enter('A');await b.whenIdle();assert.deepEqual(values(b),[91]);
    const calls=srv.calls.length;
    a.settings().keepHistory=false;a.enter('A');a.turn(3,70);await a.refresh();
    assert.equal(srv.calls.length,calls);
});
test('real fetch wrapper ignores custom requests, measures main usage and preserves body',async()=>{
    const srv=server(),d=device(srv);d.enter('A');
    d.generationStarted('normal');
    const url='/api/backends/chat-completions/generate';
    await d.win.fetch(url,{body:JSON.stringify({...body,type:'custom'})});
    assert.ok(d.state.expectMain);
    const r=await d.win.fetch(url,{body:JSON.stringify(body)});
    assert.equal((await r.json()).usage.completion_tokens,13);
    d.ctx.chat.push(msg(7));d.messageReceived(0);d.generationEnded();
    await new Promise(r=>setTimeout(r,15));await d.whenIdle();
    const b=device(srv);b.enter('A',d.ctx.chat);await b.whenIdle();
    assert.equal(b.gaugeValue().label,'75%');assert.equal(b.state.log[0].o,13);
    assert.equal(b.state.log[0].w,null);assert.match(b.buildReport(b.state.log,true),/미확인/);
    assert.equal(srv.calls.filter(x=>x.endsWith('/generate')).length,2);
});
test('real 0 write stays 0 and SSE output-only final chunk is captured',async()=>{
    const d=device(server()),r={};
    const events=[{usage:{input_tokens:20,cache_read_input_tokens:80,cache_creation_input_tokens:0}},{usage:{output_tokens:100}}];
    const u=await d.readUsage(new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')).body,true,r);
    assert.equal(u.write,0);assert.equal(r.output,100);
});
test('named matches, side, amount and optional report fields round-trip without prompt text',async()=>{
    const srv=server(),d=device(srv);d.enter('room');
    const text='A PRIVATE source text '.repeat(8);
    d.ctx.extensionPrompts.cardinject_manual_PRIVATE={value:text};
    d.turn(1,84,{...body,messages:[{role:'system',content:text}]});
    d.ctx.extensionPrompts={};d.turn(2,75);
    await d.whenIdle();const b=device(srv);b.enter('room');await b.whenIdle();
    const report=b.buildReport(b.state.log,false);
    assert.match(report,/직전 요청에서 확장 글/);assert.doesNotMatch(report,/PRIVATE|CardInject|gemini/);
    assert.match(b.buildReport(b.state.log,false,{ext:true}),/CardInject/);
    assert.match(b.detailHtml(b.state.log[0]),/직전 요청과 글이 달라도/);
    assert.doesNotMatch(JSON.stringify([...srv.files]),/PRIVATE/);
});
test('swipes 3 to 1 restore on another browser after a user message is deleted',async()=>{
    const srv=server(), a=device(srv), b=device(srv);
    const m=msg(1);
    m.swipes=['reply1','reply2','reply3'];m.swipe_info=[1,2,3].map(n=>({send_date:90000+n}));
    function select(m,n){Object.assign(m,{swipe_id:n,mes:m.swipes[n],send_date:m.swipe_info[n].send_date})}
    a.enter('room',[{is_user:true,mes:'PRIVATE input'}]);a.ctx.chat.push(m);
    for(let k=0;k<3;k++){
        select(m,k);a.generationStarted(k?'swipe':'normal');
        const r=a.beginRecord(body,a.state.expectMain);a.messageReceived(1);
        a.finishRecord(r,{input:100,cached:93-k*3,write:null});a.generationEnded();
    }
    await a.whenIdle();
    b.enter('room',[m]);await b.whenIdle();
    assert.equal(b.gaugeValue().label,'87%');
    select(b.ctx.chat[0],0);assert.equal(b.gaugeValue().label,'93%');
    assert.equal(b.state.log.length,3);
});
test('extension processing at fetch entry is compared and auxiliary traffic is ignored',async()=>{
    const srv=server(), a=device(srv);a.enter('room');
    const previous=a.win.fetch;
    const key='cardinject_manual_PRIVATE';
    let text='extension supplied text '.repeat(6);
    a.win.fetch=(url,init)=>{
        const req=JSON.parse(init.body);
        if(text)req.messages.unshift({role:'system',content:text});
        return previous(url,{...init,body:JSON.stringify(req)});
    };
    for(const i of [1,2]){
        a.ctx.extensionPrompts={[key]:{value:text}};
        a.generationStarted('normal');
        await a.win.fetch('/api/backends/chat-completions/generate',{body:JSON.stringify(body)});
        a.ctx.chat.push(msg(i));a.messageReceived(i-1);a.generationEnded();
        await new Promise(r=>setTimeout(r,10));
        text='';
    }
    await a.whenIdle();
    assert.equal(a.state.log[0].facts.at,1);assert.equal(a.state.log[0].facts.side,1);
    assert.equal(a.state.log[0].facts.ext,1);assert.equal(a.state.log[0].q,0);
    assert.doesNotMatch(JSON.stringify([...srv.files]),/extension supplied|PRIVATE/);
});
test('failed update, malformed catalog and private model strings fail safely',async()=>{
    const srv=server(),a=device(srv);
    a.enter('A');a.turn(1,80,{...body,model:'https://user:SECRET@example.com/key'});
    await a.whenIdle();assert.doesNotMatch(JSON.stringify([...srv.files]),/SECRET/);
    srv.failNext=true;a.turn(2,44);await a.whenIdle();assert.equal(a.state.syncError,true);
    assert.equal(a.gaugeValue().label,'44%');await a.refresh();assert.equal(a.state.syncError,false);
    assert.deepEqual(values(a),[44,80]);
    const file='/user/files/gmc_history_v2_index.json';srv.files.set(file,'{"unrelated":true}');
    a.turn(3,66);await a.whenIdle();assert.equal(srv.files.get(file),'{"unrelated":true}');
    assert.equal(a.state.syncError,true);
});

test('stream end can precede the reply by a full server sync, with no extra log row',async()=>{
    const srv=server(), a=device(srv), b=device(srv);
    a.enter('room');a.turn(1,0);a.turn(2,37);await a.whenIdle();
    a.generationStarted('normal');
    const r=a.beginRecord({...body,stream:true},a.state.expectMain);
    const reply=msg(3);a.ctx.chat.push(reply);
    a.finishRecord(r,{input:100,cached:31,write:null});
    a.generationEnded();
    await a.whenIdle();
    assert.deepEqual(values(a),[31,37,0]);
    assert.equal(a.gaugeValue().label,'기록 없음');
    a.messageReceived(2,'normal');
    assert.equal(a.gaugeValue().label,'31%');
    await a.whenIdle();
    b.enter('room',a.ctx.chat);await b.whenIdle();
    assert.equal(b.gaugeValue().label,'31%');assert.deepEqual(values(b),[31,37,0]);
    assert.doesNotMatch(JSON.stringify([...srv.files]),/PRIVATE/);
});

test('final text and completion time are bound on render and survive another device',async()=>{
    const srv=server(), a=device(srv), b=device(srv);
    a.enter('room');await a.whenIdle();
    for(const [i,late] of [false,true].entries()){
        a.generationStarted('normal');
        const r=a.beginRecord(body,a.state.expectMain);
        const reply={...msg(i),gen_started:500+i,gen_finished:800+i};
        a.ctx.chat.push(reply);
        a.messageReceived(i,'normal');
        const finish=()=>a.finishRecord(r,{input:100,cached:31+i,write:null});
        if(!late)finish();
        reply.mes+=' PRIVATE postprocessing';reply.gen_finished++;
        a.messageRendered(i,'normal');
        a.generationEnded();
        if(late)finish();
        await a.whenIdle();
        b.enter('room',a.ctx.chat);await b.whenIdle();
        assert.equal(b.gaugeValue().label,(31+i)+'%');
        assert.equal(b.state.log.length,i+1);
    }
    assert.doesNotMatch(JSON.stringify([...srv.files]),/PRIVATE|gen_started|gen_finished/);
});
test('deletion of a known chat preserves all other rooms and messages',async()=>{
    const srv=server(),a=device(srv);
    a.enter('A');a.turn(1,31);await a.whenIdle();
    a.enter('B');a.turn(2,82);await a.whenIdle();
    const before=structuredClone(a.ctx.chat);
    await a.forgetRoom('character','A');
    assert.deepEqual(a.ctx.chat,before);
    const b=device(srv);
    b.enter('A',[msg(1)]);await b.whenIdle();assert.deepEqual(values(b),[]);
    b.enter('B',[msg(2)]);await b.whenIdle();assert.deepEqual(values(b),[82]);
});
test('ambiguous same chat name cannot cause automatic removal',async()=>{
    const srv=server(),a=device(srv);
    a.enter('A');a.turn(0,30);await a.whenIdle();
    a.ctx.characters[0].avatar='other';a.enter('A');a.turn(1,60);await a.whenIdle();
    const before=[...srv.files];
    await a.forgetRoom('character','A');await a.whenIdle();
    assert.deepEqual([...srv.files],before);
});
test('reset clears settings, records, layout and writer ID but leaves unrelated information intact',async()=>{
    const srv=server(),a=device(srv);
    a.ctx.extensionSettings.unrelated=true;a.storage.set('untouched',1);
    a.setGaugeSize(28);a.enter('A');a.turn(1,44);await a.whenIdle();
    a.enter('B');a.turn(2,86);await a.whenIdle();assert.ok(srv.files.size>=3);
    const before=structuredClone(a.ctx.chat);
    await Promise.all([a.cleanAll(),a.cleanAll()]);
    assert.equal(srv.files.size,0);assert.deepEqual([...a.storage],[['untouched',1]]);
    assert.deepEqual(a.ctx.extensionSettings,{unrelated:true});
    assert.deepEqual(a.ctx.chat,before);assert.deepEqual(values(a),[]);
});
