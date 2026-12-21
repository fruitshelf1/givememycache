'use strict';
// A real local HTTP round trip with synthetic usage. Bind our own loopback-only
// fixture first. Never send anything to an existing proxy, even on a port clash.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');

test('Gemini Custom over loopback HTTP · one request and intact reply in both modes', async t=>{
    const seen=[];
    const server=http.createServer(async(req,res)=>{
        if (req.url!=='/v1/chat/completions'||req.method!=='POST') { res.writeHead(404).end();return; }
        let buf='';
        for await (const chunk of req) buf+=chunk;
        let data;
        try {data=JSON.parse(buf);} catch {res.writeHead(400).end();return;}
        seen.push([data.model,data.stream]);
        const usage={prompt_tokens:24105,prompt_tokens_details:{cached_tokens:20688},completion_tokens:14};
        const content='완성된 답변 🌤️';
        if(!data.stream){
            res.writeHead(200,{'Content-Type':'application/json'});
            res.end(JSON.stringify({choices:[{message:{content}}],usage}));
        }else{
            res.writeHead(200,{'Content-Type':'text/event-stream'});
            res.write('data: '+JSON.stringify({choices:[{delta:{content}}],usage:null})+'\r\n\r\n');
            res.write('data: {"choices":[],"usa');
            await delay(8);
            res.end('ge":'+JSON.stringify(usage)+'}\n\ndata: [DONE]\n\n');
        }
    });
    server.listen(process.env.GMC_LOCAL_FIXTURE==='4242'?4242:0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.close();server.closeAllConnections()});
    const endpoint='http://127.0.0.1:'+server.address().port+'/v1';
    t.diagnostic('Local fixture '+endpoint);
    const ctx={chat:[],chatId:'local',extensionSettings:{give_me_my_cache:{keepHistory:false}}};
    global.SillyTavern={getContext:()=>ctx};
    global.document={addEventListener(){},querySelectorAll:()=>[],getElementById:()=>null};
    // Stand in for the Custom route on the SillyTavern server.
    global.window={fetch:async(url,init)=>{
        assert.equal(url,'/api/backends/chat-completions/generate');
        const {model,messages,stream,custom_url}=JSON.parse(init.body);
        assert.equal(custom_url,endpoint);
        return fetch(endpoint+'/chat/completions',{method:'POST',redirect:'error',
            headers:{'Content-Type':'application/json'},body:JSON.stringify({model,messages,stream})});
    }};
    const api=require('../index.js');
    let n=0;
    for(const model of ['gemini-carbon','gemini-neon']) for(const stream of [false,true]){
        api.generationStarted('normal');
        const payload={model,stream,type:'normal',messages:[{role:'user',content:'TEST'}],chat_completion_source:'custom',custom_url:endpoint};
        const r=await window.fetch('/api/backends/chat-completions/generate',{method:'POST',body:JSON.stringify(payload)});
        if(stream)assert.match(await r.text(),/완성된 답변 🌤️/);
        else assert.equal((await r.json()).choices[0].message.content,'완성된 답변 🌤️');
        for(let i=0;i<50&&api.state.log.length===n;i++)await delay(10);
        n++;
        assert.equal(seen.length,n);assert.deepEqual(seen.at(-1),[model,stream]);
        assert.equal(api.state.log.length,n);
        const row=api.state.log[0];
        assert.deepEqual([row.i,row.c,row.w,row.p,row.o],[24105,20688,null,86,14]);
        api.generationEnded();
    }
});
