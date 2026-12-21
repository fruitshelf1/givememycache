'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../index.js'),'utf8');
const css=fs.readFileSync(require.resolve('../style.css'),'utf8');

function mount(native=true,mobile=true,storage=new Map()) {
    const events={}, ids={};
    class El {
        constructor(tag){
            this.tag=tag;this.style={setProperty(k,v){this[k]=v}};this.dataset={};
            this.nodes={};this.actions={};this.children=[];this.innerHTML='';
            this.classList={contains:()=>false,toggle(){},add(){},remove(){}};
            this.scrollTop=0;
        }
        setAttribute(k,v){this[k]=v}
        appendChild(n){n.remove();this.children.push(n);n.parentElement=this;if(n.id)ids[n.id]=n}
        remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(e=>e!==this);this.parentElement=null;}
        focus(){}
        addEventListener(k,f){this.actions[k]=f}
        removeEventListener(k,f){if(this.actions[k]===f)delete this.actions[k]}
        click(){this.actions.click?.({target:this,currentTarget:this,stopPropagation(){},preventDefault(){}})}
        querySelector(k){
            // The gear moves the actual controls out of the extension settings wrapper.
            if(this===ids.extensions_settings.children[0] && form.parentElement!==home && k.startsWith('#'))return null;
            if(k.startsWith('#'))return ids[k.slice(1)]??=new El(k);
            if(k.startsWith('[data-')&&!this.innerHTML.includes(k.slice(1,-1)))return null;
            return this.nodes[k]??=new El(k);
        }
        querySelectorAll(k){
            if(k==='[data-gmc-row]')return Array.from(this.innerHTML.matchAll(/data-gmc-row="([^"]+)"/g),m=>{
                const b=new El('button');b.dataset.gmcRow=m[1];return b;
            }).map((b,i)=>this.nodes['row'+i]=b);
            if(k==='[data-gmc-close]')return [this.querySelector(k)].filter(Boolean);
            return [];
        }
    }
    class Dialog extends El {
        showModal(){this.open=true;this.shown=true}
        close(){this.open=false;this.actions.close?.()}
    }
    const body=new El('body'), doc=new El('doc'), win=new El('win');
    const form=new El('prefs'), home=new El('home');home.appendChild(form);
    for(const id of ['extensions_settings','extensionsMenu','send_form']) ids[id]=new El(id);
    Object.assign(doc,{body,createElement:t=>t==='dialog'?new Dialog(t):new El(t),
        getElementById:id=>ids[id]||null,querySelector:k=>k==='.gmc-preferences'?form:k==='.gmc-settings'?ids.extensions_settings.children[0]:null});
    const view=Object.assign(new El('view'),{width:375,height:768,offsetLeft:0,offsetTop:0});
    Object.assign(win,{localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},fetch:()=>assert.fail('network'),HTMLDialogElement:native?Dialog:null,visualViewport:view,matchMedia:q=>({matches:mobile})});
    const ctx={chatId:'A',chat:[],extensionSettings:{give_me_my_cache:{keepHistory:false}},event_types:new Proxy({},{get:(_,k)=>k}),eventSource:{on:(k,f)=>events[k]=f}};
    const scope={window:win,document:doc,getComputedStyle:()=>({position:"relative",display:"flex"}),SillyTavern:{getContext:()=>ctx},jQuery:fn=>fn(),setTimeout,clearTimeout,TextEncoder,URL,console,
        module:{exports:{}},process:{versions:{node:'24'}},confirm:()=>false};
    vm.runInNewContext(source,scope);
    return {api:scope.module.exports,ids,view,ctx,events,modal:()=>body.children.at(-1),home};
}
function measure({ctx,api},n=84,text='start'){
    api.generationStarted('normal');
    const rec=api.beginRecord({messages:[{role:'system',content:text}],model:'test'},api.state.expectMain);
    ctx.chat.push({mes:'reply'+n,send_date:n});api.messageReceived(ctx.chat.length-1);
    api.finishRecord(rec,{input:100,cached:n,write:null});api.generationEnded();
}
test('iOS-style visual viewport, three entry points, gear, list back, cancel and cleanup',()=>{
    const d=mount(),{ids,modal,view,home}=d;
    measure(d);
    ids.gmc_gauge.click();
    assert.ok(modal().shown);
    assert.equal(modal().style['--gmc-vh'],'768px');
    view.height=340;view.offsetTop=56;view.actions.resize();
    assert.equal(modal().style['--gmc-vh'],'340px');assert.equal(modal().style['--gmc-vy'],'56px');
    assert.match(modal().innerHTML,/gc-score gmc-l-good/);
    modal().querySelector('[data-gmc-list]').click();
    const list=modal().querySelector('.gmc-list');list.scrollTop=160;
    modal().nodes.row0.click();modal().querySelector('[data-gmc-list]').click();
    assert.equal(modal().querySelector('.gmc-list').scrollTop,160);
    modal().querySelector('[data-gmc-settings]').click();
    assert.equal(home.children.length,0);modal().actions.cancel({preventDefault(){}});
    assert.equal(home.children.length,1);assert.equal(view.actions.scroll,undefined);
    for(const button of [ids.gmc_wand,ids.gmc_open_log]){
        button.click();assert.ok(modal().shown);assert.match(modal().innerHTML,/내 캐시 내놔 로그/);
        modal().querySelector('[data-gmc-close]').click();assert.equal(modal(),undefined);
    }
});
test('fallback, layout range, theme, cap confirmation, device preview and gauge visibility',()=>{
    const d=mount(false),{ids,api,modal}=d;
    measure(d);ids.gmc_gauge.click();assert.equal(modal().tag,'div');api.closeOverlay();
    assert.equal(ids.gmc_size.textContent,'26px');
    for(let i=0;i<10;i++)ids.gmc_smaller.click();
    assert.equal(ids.gmc_gauge.style['--gmc-size'],'20px');
    for(let i=0;i<12;i++)ids.gmc_larger.click();
    assert.equal(ids.gmc_sample.style['--gmc-size'],'40px');
    ids.gmc_default_size.click();assert.equal(api.gaugeSize(),26);
    ids.gmc_theme.value='dark';ids.gmc_theme.actions.change();
    assert.match(ids.gmc_gauge.className,/gmc-theme-dark gmc-l-good/);
    ids.gmc_logSize.value='10';ids.gmc_logSize.actions.change();assert.equal(api.settings().logSize,30);
    ids.gmc_logSize.value='100';ids.gmc_logSize.actions.change();assert.equal(api.settings().logSize,100);
    ids.gmc_showGauge.checked=false;ids.gmc_showGauge.actions.change();
    assert.equal(ids.send_form.children.length,0);
    ids.gmc_showGauge.checked=true;ids.gmc_showGauge.actions.change();
    assert.equal(ids.send_form.children.length,1);
    assert.match(ids.gmc_gauge.className,/gmc-pos-fixed/);
    assert.match(css,/\.gmc-mini \.menu_button[^}]*white-space: nowrap/);
    assert.match(css,/safe-area-inset-bottom/);
});
test('measured colors ignore cause, missing vs similarity differ and segments count only their part',()=>{
    const {api}=mount();
    for(const [p,level] of [[0,'bad'],[30,'bad'],[31,'mid'],[69,'mid'],[70,'good'],[84,'good']]){
        for(const cause of ['first','cold','route','write','ok'])assert.equal(api.levelOf({p,i:100,c:p,v:2,cause}),level);
    }
    assert.equal(api.levelOf({v:2,p:null,q:null}),'idle');
    assert.equal(api.levelOf({v:2,p:null,q:0}),'neutral');
    const rows=Array.from({length:12},(_,i)=>({text:'abc',role:i===0?'system':'assistant'}));
    const segs=api.buildSegments(rows,{breakAt:4,count:12,prevCount:12},{kind:'ext'});
    assert.deepEqual(Array.from(segs,s=>s.label),['시스템 · 카드 · 프리셋','대화 기록 3개','확장 글과 유사','대화 기록 5개','최근']);
    assert.match(css,/\.gmc-bar\s*\{[^}]*flex-wrap: wrap/);
});
test('model is on initially and report options persist on a new preview; text changes with partial match do not trigger large gap note',()=>{
    const d=mount();measure(d,20,'ABCDE111');measure(d,75,'ABCDE222');
    const e=d.api.state.log[0];assert.equal(e.q,63);assert.doesNotMatch(d.api.detailHtml(e),/직전 요청과 글이 달라도/);
    d.api.openDetail(e);
    const click=()=>d.modal().querySelector('[data-gmc-copy]').click();
    click();
    const model=d.modal().querySelector('[data-gmc-model]');
    assert.equal(model.checked,true);
    const excerpt=d.modal().querySelector('[data-gmc-excerpt]');
    assert.equal(excerpt.checked,false);
    excerpt.checked=true;excerpt.actions.change();
    model.checked=false;model.actions.change();
    d.modal().querySelector('[data-gmc-show]').click();
    const visible=d.modal().querySelector('.gmc-copybox').value;
    assert.match(visible,/ABCDE111/);assert.doesNotMatch(visible,/모델 test/);
    d.modal().querySelector('[data-gmc-back]').click();
    d.modal().querySelector('[data-gmc-back]').click();click();
    assert.equal(d.modal().querySelector('[data-gmc-model]').checked,false);
    assert.equal(d.modal().querySelector('[data-gmc-excerpt]').checked,true);
    assert.doesNotMatch(JSON.stringify(d.ctx.extensionSettings),/ABCDE/);
    d.api.closeOverlay();
});

test('composer keeps the same anchor during keyboard moves, compacts and recovers without collisions',()=>{
    const {api,ids}=mount();
    const form=ids.send_form;
    // Switch to the geometry-aware form after initial setup.
    api.settings().showGauge=false;api.renderGauge();
    let top=590, width=393;
    const rect=(x,y,w,h)=>({top:top+y,bottom:top+y+h,left:x,right:x+w,width:w,height:h});
    const controls=[];
    function add(x,y,w,h=28,field=false){
        const el={parentElement:form,children:[],matches:()=>true,x,y,w,h,
            getBoundingClientRect(){return rect(this.x,this.y,this.w,this.h)}};
        form.children.push(el);controls.push(el);
        if(field)form.querySelector=()=>el;
        return el;
    }
    const first=add(5,10,130),second=add(95,44,292),field=add(4,79,340,34,true);
    add(350,79,35);
    Object.assign(form,{clientWidth:width,clientTop:1,clientLeft:0,getBoundingClientRect:()=>rect(0,0,width,120)});
    // DOM helpers for the in-memory fixture
    const proto=Object.getPrototypeOf(form);
    proto.removeAttribute=function(k){if(k==='data-compact')delete this.dataset.compact};
    Object.defineProperty(proto,'offsetHeight',{get(){return 26}});
    Object.defineProperty(proto,'offsetWidth',{get(){return ({full:78,short:60,text:39,icon:26})[this.parentElement?.dataset.compact]||78}});
    api.settings().showGauge=true;api.renderGauge();
    const dock=ids.gmc_gauge.parentElement;
    const pos=()=>[dock.style['--gmc-top'],dock.style['--gmc-right'],dock.dataset.compact];
    assert.deepEqual(pos(),['10px','6px','full']);
    for(top of [320,200,68,590]) { api.renderGauge(); assert.deepEqual(pos(),['10px','6px','full']); }
    first.w=380;second.x=5;second.w=200;
    api.renderGauge();assert.deepEqual(pos(),['44px','6px','full']);
    first.w=130;second.w=337;
    api.renderGauge();assert.deepEqual(pos(),['44px','6px','text']);
    first.w=380;second.w=346;
    api.renderGauge();assert.equal(dock.dataset.compact,'icon');
    second.w=380;api.renderGauge();assert.equal(dock.dataset.compact,undefined);
    first.w=130;api.renderGauge();assert.deepEqual(pos(),['10px','6px','full']);
    field.y=4;api.renderGauge();assert.equal(dock.dataset.compact,undefined);
    field.y=79;ids.gmc_gauge.getBoundingClientRect=()=>rect(50,-100,60,26);
    api.renderGauge();
    assert.equal(dock.dataset.compact,undefined);
    ids.gmc_gauge.getBoundingClientRect=()=>rect(309,11,78,26);
    api.renderGauge();assert.equal(dock.dataset.compact,"full");
});

for (const mobile of [true,false]) test((mobile?'mobile':'desktop')+' ignores old free placement, keeps size and measurement and has no drag handlers',()=>{
    const key='give_me_my_cache_layout_v1';
    const old={pixels:24,chipPosition:'floating',floatX:.48,floatY:.7,floatLocked:true};
    const disk=new Map([[key,JSON.stringify(old)],['unrelated','keep']]);
    const d=mount(true,mobile,disk);
    const {ids,api,modal}=d;
    assert.deepEqual(JSON.parse(disk.get(key)),{pixels:24});
    assert.equal(disk.get('unrelated'),'keep');
    const g=ids.gmc_gauge;
    assert.equal(g.parentElement.parentElement,ids.send_form);
    assert.deepEqual(Object.keys(g.actions),['click']);
    assert.equal(g.style['--gmc-size'],'24px');
    assert.doesNotMatch(ids.extensions_settings.children[0].innerHTML,/위치 잠금|자유 배치|위치 초기화|자동 배치|배치 상태|gmc_chipPosition|floatLocked/);
    assert.doesNotMatch(css,/gmc-dragging|gmc-movable|gmc-pos-floating/);
    measure(d,85);
    ids.gmc_larger.click();
    assert.equal(g.style['--gmc-size'],'26px');
    assert.deepEqual(JSON.parse(disk.get(key)),{pixels:26});
    assert.equal(mount(true,mobile,disk).api.gaugeSize(),26);
    ids.gmc_default_size.click();
    assert.equal(api.gaugeSize(),mobile?26:32);
    assert.equal(api.state.log.length,1);
    g.click();assert.match(modal().innerHTML,/85%/);
    api.closeOverlay();
});
test('mini popup still follows the gauge inside the visible keyboard viewport',()=>{
    const d=mount(), {ids,modal,view}=d;
    measure(d,91);
    ids.gmc_chipClick.value='mini';ids.gmc_chipClick.actions.change();
    const proto=Object.getPrototypeOf(ids.gmc_gauge);
    proto.offsetWidth=165;proto.offsetHeight=130;proto.contains=()=>false;
    view.height=300;view.offsetTop=65;
    ids.gmc_gauge.getBoundingClientRect=()=>({right:373,bottom:340,top:314});
    ids.gmc_gauge.click();
    const mini=modal();
    assert.match(mini.className,/gmc-mini/);
    assert.equal(mini.style.left,'204px');
    assert.equal(mini.style.top,'178px');
    mini.querySelector('button').click();
    assert.match(modal().innerHTML,/91%/);
    d.api.closeOverlay();
});

test('mobile gauge accepts delayed streaming receipt and keeps the same reply through render',async()=>{
    const {api,ids,ctx,events}=mount();
    events.GENERATION_STARTED('normal');
    const rec=api.beginRecord({messages:[],model:'test',stream:true},api.state.expectMain);
    const reply={mes:'draft',send_date:44,gen_started:40,gen_finished:50,swipe_id:0};
    ctx.chat.push(reply);
    api.finishRecord(rec,{input:100,cached:31,write:null});
    events.GENERATION_ENDED();
    await new Promise(resolve=>setTimeout(resolve,12));
    events.MESSAGE_RECEIVED(0,'normal');
    assert.equal(api.gaugeValue().label,'31%');
    reply.mes='final';reply.gen_finished=51;
    events.CHARACTER_MESSAGE_RENDERED(0,'normal');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.match(ids.gmc_gauge.innerHTML,/31%/);
    assert.equal(api.state.log.length,1);
    reply.mes='manual edit';events.MESSAGE_EDITED(0);
    events.CHARACTER_MESSAGE_RENDERED(0,'normal');
    assert.equal(api.gaugeValue().label,'기록 없음');
});

test('a final host formatting pass in the same frame keeps a confirmed reply linked',async()=>{
    const {api,ctx,events,ids}=mount();
    events.GENERATION_STARTED('normal');
    const rec=api.beginRecord({messages:[],model:'test'},api.state.expectMain);
    const reply={mes:'raw',send_date:44,gen_started:40,gen_finished:50,swipe_id:0};
    ctx.chat.push(reply);
    events.MESSAGE_RECEIVED(0,'normal');
    api.finishRecord(rec,{input:100,cached:37,write:null});
    events.CHARACTER_MESSAGE_RENDERED(0,'normal');
    events.GENERATION_ENDED();
    reply.mes='formatted';reply.gen_finished=51;
    await new Promise(resolve=>setTimeout(resolve,12));
    assert.match(ids.gmc_gauge.innerHTML,/37%/);
    assert.equal(api.state.pendingRender,null);
    reply.mes='a later unrelated edit';
    events.MESSAGE_UPDATED(0);
    assert.equal(api.gaugeValue().label,'기록 없음');
});

test('pending receipt is invalidated by edits, navigation, swipes, deletion and stop',()=>{
    for(const event of ['MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_SWIPE_DELETED','MESSAGE_DELETED','CHAT_CHANGED','GENERATION_STOPPED']){
        const {api,ctx,events}=mount();
        events.GENERATION_STARTED('normal');
        const rec=api.beginRecord({messages:[],model:'test',stream:true},api.state.expectMain);
        ctx.chat.push({mes:'answer',gen_started:20,send_date:22});
        api.finishRecord(rec,{input:100,cached:31,write:null});
        events.GENERATION_ENDED();
        events[event](0);
        events.MESSAGE_RECEIVED(0,'normal');
        assert.equal(api.gaugeValue().label,'기록 없음',event);
        assert.equal(rec.attached,false,event);
    }
});

test('an edit during rendering cannot silently adopt a measured value',async()=>{
    const {api,ctx,events}=mount();
    events.GENERATION_STARTED('normal');
    const rec=api.beginRecord({messages:[],model:'test'},api.state.expectMain);
    ctx.chat.push({mes:'initial',send_date:1,gen_started:2,gen_finished:3});
    events.MESSAGE_RECEIVED(0,'normal');
    api.finishRecord(rec,{input:100,cached:31,write:null});
    ctx.chat[0].mes='manual edit';
    events.MESSAGE_EDITED(0);
    events.CHARACTER_MESSAGE_RENDERED(0,'normal');
    events.GENERATION_ENDED();
    await new Promise(resolve=>setTimeout(resolve,12));
    assert.equal(api.gaugeValue().label,'기록 없음');
});

test('settings no longer expose the internal measurement switches',()=>{
    assert.doesNotMatch(fs.readFileSync(require.resolve('../index.js'),'utf8'),/id="gmc_(claude|gemini)ProxyUsage"/);
});
test('internal streaming control defaults on and can be turned off',()=>{
    const d=mount(),box=d.ids.gmc_internalStream;
    assert.equal(box.checked,true);
    box.checked=false;box.actions.change();
    assert.equal(d.api.settings().internalStream,false);
});
