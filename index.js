// 내 캐시 내놔 (Give Me My Cache) — SillyTavern extension (beta)
// Shows how much of each chat reply's prompt was served from the provider's prompt cache,
// and why the cache broke when it did. Read-only: it never changes a request, never sends
// anything anywhere, and measures only the main chat-reply request.
(function () {
    'use strict';

    const MODULE = 'give_me_my_cache';
    const VERSION = '0.1.0-beta';
    const README_URL = 'https://github.com/fruitshelf1/givememycache#사전-준비';
    const GEN_URL = /\/api\/backends\/chat-completions\/generate/;

    const DEFAULTS = {
        enabled: true,
        chipSize: 'small',          // small | detail
        chipPosition: 'buttons',    // buttons | bottom | meta
        chipClick: 'detail',        // detail | mini
        showElapsed: false,
        theme: 'auto',              // auto | light | dark
        ttlMode: 'auto',            // auto | manual
        ttlMinutes: 5,
        warnPct: 30,
        persistChips: true,
        logSize: 100,
        copyIncludesText: true,
        log: [],
    };

    // ---------------------------------------------------------------- utils
    const ctx = () => SillyTavern.getContext();
    function settings() {
        const es = ctx().extensionSettings;
        if (!es[MODULE]) es[MODULE] = {};
        const s = es[MODULE];
        for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = Array.isArray(v) ? [] : v;
        return s;
    }
    const save = () => { try { ctx().saveSettingsDebounced(); } catch { /* ignore */ } };
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmt = (n) => (typeof n === 'number' ? n.toLocaleString() : '-');
    const estTok = (chars) => Math.round(chars / 3.2);
    const fmtGap = (ms) => {
        if (!ms || ms < 0) return '';
        const s = Math.round(ms / 1000);
        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    const timeStr = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    function msgText(m) {
        const c = m?.content;
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return c.map((p) => (p?.type === 'text' ? p.text : p?.type ? `[${p.type}]` : '')).join('\n');
        return c == null ? '' : JSON.stringify(c);
    }
    function hostOf(u) { try { return u ? new URL(u).host : ''; } catch { return 'custom'; } }
    function ttlMs() {
        const s = settings();
        return Math.max(1, Number(s.ttlMode === 'manual' ? s.ttlMinutes : 5) || 5) * 60000;
    }

    // ---------------------------------------------------------------- state
    const state = {
        expectMain: null,          // {type, at} set by GENERATION_STARTED
        prev: null,                // previous main request snapshot in this chat
        lastMainAt: 0,
        pending: null,             // record waiting to be attached to a message
        lastRecv: null,            // {mesId, at}
        activated: [],             // world info entries activated for the current generation
        details: new Map(),        // recId -> detail object (memory only, holds text snippets)
        mem: new WeakMap(),        // message object -> {swipeId: data} when persistence is off
        seq: 0,
    };

    // ---------------------------------------------------------------- usage parsing
    function collectUsage(obj, out, depth = 0) {
        if (!obj || typeof obj !== 'object' || depth > 6) return;
        for (const key of Object.keys(obj)) {
            const v = obj[key];
            if ((key === 'usage' || key === 'usageMetadata') && v && typeof v === 'object') out.push(v);
            else if (v && typeof v === 'object') collectUsage(v, out, depth + 1);
        }
    }
    function normalizeUsage(list) {
        let input = 0, cached = 0, write = 0, seen = false;
        for (const u of list) {
            const cr = u.cache_read_input_tokens || 0;
            const cw = u.cache_creation_input_tokens || u.prompt_tokens_details?.cache_write_tokens || 0;
            const ct = u.prompt_tokens_details?.cached_tokens || u.input_tokens_details?.cached_tokens
                || u.cachedContentTokenCount || u.prompt_cache_hit_tokens || 0;
            if (typeof u.prompt_tokens === 'number') {
                seen = true; input = Math.max(input, u.prompt_tokens); cached = Math.max(cached, ct || cr); write = Math.max(write, cw);
            } else if (typeof u.promptTokenCount === 'number') {
                seen = true; input = Math.max(input, u.promptTokenCount); cached = Math.max(cached, ct);
            } else if (typeof u.input_tokens === 'number') {
                // Anthropic: input_tokens excludes cache reads and writes
                seen = true; input = Math.max(input, u.input_tokens + cr + cw); cached = Math.max(cached, cr || ct); write = Math.max(write, cw);
            }
        }
        return seen && input > 0 ? { input, cached: Math.min(cached, input), write } : null;
    }
    async function readUsage(stream, isStream) {
        const text = await new Response(stream).text();
        const found = [];
        if (isStream) {
            for (const line of text.split('\n')) {
                const t = line.trim();
                if (!t.startsWith('data:')) continue;
                const p = t.slice(5).trim();
                if (!p || p === '[DONE]') continue;
                try { collectUsage(JSON.parse(p), found); } catch { /* not json */ }
            }
        } else {
            try { collectUsage(JSON.parse(text), found); } catch { /* not json */ }
        }
        return { usage: normalizeUsage(found), raw: found.slice(-2) };
    }

    // ---------------------------------------------------------------- comparison
    function commonPrefix(a, b) { let i = 0; const n = Math.min(a.length, b.length); while (i < n && a[i] === b[i]) i++; return i; }
    function commonSuffix(a, b, limit) { let i = 0; while (i < limit && i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++; return i; }

    function compare(prev, cur) {
        const total = cur.reduce((n, m) => n + m.text.length, 0);
        if (!prev) return { first: true, total, ratio: null, breakAt: -1 };
        let i = 0, same = 0;
        while (i < prev.length && i < cur.length && prev[i].role === cur[i].role && prev[i].text === cur[i].text) { same += cur[i].text.length; i++; }
        if (i >= prev.length) return { total, same, ratio: total ? same / total : 1, breakAt: -1, count: cur.length, prevCount: prev.length };
        const a = prev[i].text, b = cur[i] ? cur[i].text : '';
        const c = cur[i] && prev[i].role === cur[i].role ? commonPrefix(a, b) : 0;
        same += c;
        const suf = cur[i] ? commonSuffix(a, b, Math.min(a.length, b.length) - c) : 0;
        const r = {
            total, same, ratio: total ? same / total : 0, breakAt: i, count: cur.length, prevCount: prev.length,
            role: prev[i].role, charAt: c,
            prevSpan: a.slice(c, a.length - suf), curSpan: cur[i] ? b.slice(c, b.length - suf) : '',
            prevAround: a.slice(Math.max(0, c - 60), c + 240), curAround: cur[i] ? b.slice(Math.max(0, c - 60), c + 240) : '',
        };
        const sig = (m) => m.role + '\u0000' + m.text;
        const nChatPrev = prev.length;
        if (cur[i] && prev.slice(i + 1).some((m) => sig(m) === sig(cur[i]))) r.kind = 'dropped';
        else if (i >= nChatPrev - 3 && i >= Math.floor(nChatPrev / 2)) r.kind = 'tail';
        else if (prev[i].role === 'system' || cur[i]?.role === 'system') r.kind = 'prompt';
        else r.kind = 'edited';
        return r;
    }

    // Find a lorebook entry or extension prompt whose text clearly matches the changed span.
    function findCulprit(cmp, curActivated, prevActivated, curExt, prevExt) {
        if (!cmp || cmp.breakAt < 0 || cmp.kind !== 'prompt') return null;
        const spans = [{ text: norm(cmp.curSpan), side: 'cur' }, { text: norm(cmp.prevSpan), side: 'prev' }];
        const hits = [];
        const test = (content, label, kind, side) => {
            const c = norm(content);
            if (c.length < 30) return;
            const probe = c.slice(0, Math.min(80, c.length));
            const span = spans.find((s) => s.side === side)?.text || '';
            if (span.length >= 30 && (span.includes(probe) || probe.includes(span.slice(0, 60)))) hits.push({ label, kind, side, evidence: probe });
        };
        for (const e of curActivated) test(e.content, e.comment || (Array.isArray(e.key) ? e.key[0] : e.key) || '이름 없는 항목', 'lore', 'cur');
        for (const e of prevActivated) test(e.content, e.comment || (Array.isArray(e.key) ? e.key[0] : e.key) || '이름 없는 항목', 'lore', 'prev');
        for (const [k, v] of Object.entries(curExt)) test(v, k, 'ext', 'cur');
        for (const [k, v] of Object.entries(prevExt)) test(v, k, 'ext', 'prev');
        const uniq = [...new Map(hits.map((h) => [h.kind + h.label, h])).values()];
        return uniq.length === 1 ? uniq[0] : null;
    }
    const EXT_NAMES = { '1_memory': '요약', '2_floating_prompt': '작가 노트', '3_vectors': '벡터 검색', '4_vectors_data_bank': 'Data Bank' };
    function extPromptSnapshot() {
        const out = {};
        try {
            const ep = ctx().extensionPrompts || {};
            for (const [k, v] of Object.entries(ep)) { const val = typeof v === 'string' ? v : v?.value; if (val) out[EXT_NAMES[k] || k] = String(val); }
        } catch { /* ignore */ }
        return out;
    }

    function buildSegments(msgs, cmp, culprit) {
        const n = msgs.length;
        let s = 0; while (s < n && msgs[s].role === 'system') s++;
        const recentStart = Math.max(s, n - 2);
        const groups = [
            { from: 0, to: s, label: '시스템 · 카드 · 프리셋' },
            { from: s, to: recentStart, label: `대화 기록 ${Math.max(0, recentStart - s)}개` },
            { from: recentStart, to: n, label: '최근' },
        ].filter((g) => g.to > g.from);
        const weight = (from, to) => Math.max(1, Math.round(Math.sqrt(msgs.slice(from, to).reduce((a, m) => a + m.text.length, 0)) / 4));
        const out = [];
        const b = cmp && !cmp.first ? cmp.breakAt : -1;
        for (const g of groups) {
            if (b < 0 || g.to <= b) { out.push({ label: g.label, state: 'same', w: weight(g.from, g.to) }); continue; }
            if (g.from > b) { out.push({ label: g.label, state: 'after', w: weight(g.from, g.to) }); continue; }
            if (b > g.from) out.push({ label: g.label, state: 'same', w: weight(g.from, b) });
            const lab = culprit ? (culprit.kind === 'lore' ? `로어북 [${culprit.label}]` : `확장 [${culprit.label}]`) : (msgs[b]?.role === 'system' ? '바뀐 칸' : '바뀐 메시지');
            out.push({ label: lab, state: 'break', w: Math.max(2, weight(b, b + 1)) });
            if (g.to > b + 1) out.push({ label: g.label, state: 'after', w: weight(b + 1, g.to) });
        }
        return out;
    }

    // ---------------------------------------------------------------- classification
    const CAUSES = {
        first:   { short: '첫 요청', title: '이 채팅의 첫 요청이에요', desc: '비교할 직전 요청이 없어요. 새로고침이나 채팅을 바꾼 직후에도 이렇게 나와요.', tone: 'neutral' },
        write:   { short: '새로 저장', title: '캐시를 새로 저장했어요', desc: '이번 요청으로 캐시가 만들어졌어요. 다음 요청부터 재활용돼요. 정상이에요.', tone: 'neutral' },
        ok:      { short: '유지', title: '캐시가 잘 이어졌어요', desc: '직전 요청의 앞부분이 그대로라 캐시를 재활용했어요.', tone: 'good' },
        reroll:  { short: '리롤', title: '리롤(스와이프) 요청이에요', desc: '직전과 거의 같은 요청이라 보통 캐시가 잘 걸려요.', tone: 'good' },
        cold:    { short: '식었을 수 있음', title: '캐시가 식었을 수 있어요', desc: '직전 요청에서 시간이 꽤 지났어요. 캐시가 자연스럽게 사라진 거라 정상이에요.', tone: 'warm' },
        route:   { short: '모델·연결 바뀜', title: '모델이나 연결이 바뀌었어요', desc: '모델이나 API 경로가 바뀌면 캐시는 처음부터 다시 쌓여요. 정상이에요.', tone: 'neutral' },
        dropped: { short: '옛 대화 잘림', title: '옛 대화가 잘려 나갔어요', desc: '컨텍스트가 차서 오래된 메시지가 빠졌어요. 매 턴 이러면 캐시가 계속 깨져요. 컨텍스트 크기를 늘리거나 옛 대화를 한 번에 정리해 보세요.', tone: 'bad' },
        lore:    { short: '로어북', title: '로어북 항목 글이 바뀌었어요', desc: '키워드로 켜지는 로어북이 프롬프트 앞쪽에 들어가면 매 턴 깨질 수 있어요. 자주 깨지면 이 항목 위치를 대화 뒤쪽(@Depth)으로 옮기는 걸 고려해 보세요.', tone: 'bad' },
        ext:     { short: '확장 글', title: '확장이 넣은 글이 바뀌었어요', desc: '확장이 프롬프트 앞쪽에 글을 넣고 있어요. 그 확장 설정에서 넣는 위치를 대화 뒤쪽으로 바꿀 수 있는지 확인해 보세요.', tone: 'bad' },
        prompt:  { short: '앞쪽 변경', title: '앞쪽 프롬프트의 일부 글이 바뀌었어요 (출처를 찾지 못했어요)', desc: '다른 확장, {{time}}·{{random}} 같은 매크로, 또는 프리셋 항목일 수 있어요. 아래 달라진 글에 힌트가 있을 거예요. 모르겠다면 진단을 복사해서 AI나 커뮤니티에 물어보세요.', tone: 'bad' },
        edited:  { short: '중간 수정', title: '대화 중간 글이 바뀌었어요', desc: '옛 메시지를 수정하거나 삭제하면 생겨요. 가끔이면 정상이에요.', tone: 'mid' },
        tail:    { short: '끝부분 변경', title: '맨 끝부분만 바뀌었어요', desc: '마지막 메시지 수정이나 @Depth로 넣은 글이 한 칸씩 밀리면서 생겨요. 끝 몇 개만 새로 읽어서 손해는 작아요.', tone: 'mid' },
        unknown: { short: '알 수 없음', title: '원인을 확실히 알 수 없어요', desc: '진단을 복사해서 AI나 커뮤니티에 물어보세요.', tone: 'mid' },
    };

    function pctOf(r) {
        if (r.usage) return Math.round((r.usage.cached / r.usage.input) * 100);
        if (r.cmp && !r.cmp.first && r.cmp.ratio != null) return Math.round(r.cmp.ratio * 100);
        return null;
    }
    function classify(r) {
        const c = r.cmp;
        const pct = pctOf(r);
        if (c.first) return r.usage?.write > 0 ? 'write' : 'first';
        if (r.routeChanged) return 'route';
        const intact = c.breakAt < 0 || c.kind === 'tail';
        if (r.usage && r.usage.cached === 0 && r.usage.write > 0 && intact) return 'write';
        if (intact && r.gapMs > ttlMs() && pct != null && pct < 50) return 'cold';
        if (c.breakAt < 0) return r.reroll ? 'reroll' : 'ok';
        if (c.kind === 'prompt') return r.culprit ? r.culprit.kind : 'prompt';
        if (pct != null && pct >= 70) return r.reroll ? 'reroll' : 'ok';
        return c.kind || 'unknown';
    }
    function levelOf(data) {
        const tone = CAUSES[data.cause]?.tone;
        if (data.cause === 'cold') return 'warm';
        if (data.cause === 'write' || data.cause === 'first' || data.cause === 'route') return 'neutral';
        if (data.p == null) return 'neutral';
        if (data.p <= settings().warnPct) return 'bad';
        if (data.p < 70) return tone === 'good' ? 'good' : 'mid';
        return 'good';
    }

    // ---------------------------------------------------------------- fetch hook (read-only)
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        let s;
        try { s = settings(); } catch { return origFetch(input, init); }
        if (!s.enabled || !state.expectMain) return origFetch(input, init);
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (!GEN_URL.test(url) || !init || typeof init.body !== 'string') return origFetch(input, init);
        let body;
        try { body = JSON.parse(init.body); } catch { return origFetch(input, init); }
        if (!Array.isArray(body.messages) || body.type === 'quiet') return origFetch(input, init);

        const gen = state.expectMain; state.expectMain = null;
        let rec;
        try { rec = beginRecord(body, gen); } catch (e) { console.warn('[GMC] begin failed', e); return origFetch(input, init); }

        const res = await origFetch(input, init);
        try {
            if (!res.ok || !res.body) { finishRecord(rec, null, []); return res; }
            const [a, b] = res.body.tee();
            readUsage(b, !!body.stream).then(({ usage, raw }) => finishRecord(rec, usage, raw)).catch(() => finishRecord(rec, null, []));
            return new Response(a, { status: res.status, statusText: res.statusText, headers: res.headers });
        } catch (e) {
            console.warn('[GMC]', e);
            finishRecord(rec, null, []);
            return res;
        }
    };

    function beginRecord(body, gen) {
        const msgs = body.messages.map((m) => ({ role: m.role, text: msgText(m) }));
        const now = Date.now();
        const route = `${body.chat_completion_source || ''}|${body.model || ''}|${hostOf(body.reverse_proxy || body.custom_url)}`;
        const curExt = extPromptSnapshot();
        const curAct = state.activated.slice();
        const prev = state.prev;
        const cmp = compare(prev?.msgs, msgs);
        const rec = {
            id: `${now}-${++state.seq}`, at: now, genType: gen.type,
            reroll: gen.type === 'swipe' || gen.type === 'regenerate',
            model: body.model || body.chat_completion_source || '?', source: body.chat_completion_source || '',
            host: hostOf(body.reverse_proxy || body.custom_url), stream: !!body.stream,
            routeChanged: !!prev && prev.route !== route,
            gapMs: state.lastMainAt ? now - state.lastMainAt : 0,
            cmp, msgs, usage: null, raw: [], done: false, attached: false,
            activatedNames: curAct.map((e) => e.comment || (Array.isArray(e.key) ? e.key[0] : e.key)).filter(Boolean),
            extNames: Object.keys(curExt),
        };
        rec.culprit = findCulprit(cmp, curAct, prev?.activated || [], curExt, prev?.ext || {});
        state.prev = { msgs, route, activated: curAct, ext: curExt };
        state.lastMainAt = now;
        state.pending = rec;
        return rec;
    }

    function finishRecord(rec, usage, raw) {
        if (rec.done) return;
        rec.done = true; rec.usage = usage; rec.raw = raw;
        rec.cause = classify(rec);
        rec.p = pctOf(rec);
        rec.est = !usage && rec.p != null;
        rec.segments = buildSegments(rec.msgs, rec.cmp, rec.culprit);
        state.details.set(rec.id, {
            segments: rec.segments, prevAround: rec.cmp.prevAround || '', curAround: rec.cmp.curAround || '',
            breakAt: rec.cmp.breakAt, count: rec.cmp.count, prevCount: rec.cmp.prevCount, role: rec.cmp.role,
            culprit: rec.culprit, raw: rec.raw, stream: rec.stream, host: rec.host, source: rec.source,
            activatedNames: rec.activatedNames, extNames: rec.extNames, total: rec.cmp.total, same: rec.cmp.same,
        });
        if (state.details.size > 60) state.details.delete(state.details.keys().next().value);
        delete rec.msgs; // drop full prompt text right away
        pushLog(rec);
        tryAttach();
    }

    // ---------------------------------------------------------------- attach to messages
    function recToData(rec) {
        return {
            id: rec.id, at: rec.at, model: rec.model, p: rec.p, est: rec.est, cause: rec.cause,
            cn: rec.culprit?.label || '', i: rec.usage?.input ?? null, c: rec.usage?.cached ?? null, w: rec.usage?.write ?? null,
            gap: rec.gapMs || 0, v: 1,
        };
    }
    function tryAttach() {
        const rec = state.pending;
        if (!rec || !rec.done || rec.attached) return;
        if (rec.genType === 'impersonate') { rec.attached = true; return; }
        const recv = state.lastRecv;
        if (!recv || recv.at < rec.at) return;
        const chat = ctx().chat || [];
        const msg = chat[recv.mesId];
        if (!msg || msg.is_user) return;
        rec.attached = true;
        const data = recToData(rec);
        setData(msg, data);
        renderChip(recv.mesId);
        const log = settings().log;
        const entry = log.find((x) => x.id === rec.id);
        if (entry) { entry.mes = recv.mesId; save(); }
    }
    function swipeIdOf(msg) { return Number.isInteger(msg?.swipe_id) ? msg.swipe_id : 0; }
    function setData(msg, data) {
        const sid = swipeIdOf(msg);
        if (settings().persistChips) {
            msg.extra = msg.extra || {};
            msg.extra.gmc = data;
            if (Array.isArray(msg.swipe_info) && msg.swipe_info[sid]) {
                msg.swipe_info[sid].extra = msg.swipe_info[sid].extra || {};
                msg.swipe_info[sid].extra.gmc = data;
            }
            try { (ctx().saveChatDebounced || ctx().saveChat)?.(); } catch { /* ignore */ }
        }
        let m = state.mem.get(msg); if (!m) { m = {}; state.mem.set(msg, m); }
        m[sid] = data;
    }
    function getData(msg) {
        if (!msg) return null;
        const m = state.mem.get(msg);
        const sid = swipeIdOf(msg);
        if (m && m[sid]) return m[sid];
        if (settings().persistChips && msg.extra?.gmc?.v) {
            // make sure the stored data belongs to this swipe
            const si = Array.isArray(msg.swipe_info) ? msg.swipe_info[sid] : null;
            if (!si || !si.extra || si.extra.gmc?.id === msg.extra.gmc.id) return msg.extra.gmc;
        }
        return null;
    }

    // ---------------------------------------------------------------- log
    function pushLog(rec) {
        const s = settings();
        let chatName = '';
        try { chatName = ctx().name2 || ''; } catch { /* ignore */ }
        s.log.unshift({ ...recToData(rec), chat: chatName, gen: rec.genType });
        if (s.log.length > s.logSize) s.log.length = s.logSize;
        save();
        refreshLogIfOpen();
    }
    function badStreak() {
        let n = 0;
        for (const e of settings().log) {
            if (['cold', 'route', 'first', 'write'].includes(e.cause)) continue;
            if (e.p != null && e.p <= settings().warnPct) n++; else break;
        }
        return n;
    }
    function neverCached(model) {
        const rows = settings().log.filter((e) => e.model === model && e.i != null);
        return rows.length >= 3 && rows.every((e) => !e.c && !e.w);
    }

    // ---------------------------------------------------------------- gauge + chip
    function gaugeSvg(p, level, cold) {
        const pct = p == null ? 0 : Math.max(0, Math.min(100, p));
        const th = Math.PI * (1 - pct / 100);
        const ex = (12 + 8 * Math.cos(th)).toFixed(2), ey = (16 - 8 * Math.sin(th)).toFixed(2);
        const nx = (12 + 6 * Math.cos(th)).toFixed(2), ny = (16 - 6 * Math.sin(th)).toFixed(2);
        const prog = pct > 0 ? `<path class="gmc-g-prog" d="M4 16A8 8 0 0 1 ${ex} ${ey}"/>` : '';
        const dot = cold ? '<circle class="gmc-g-dot" cx="20.5" cy="5" r="3"/>' : '';
        return `<svg class="gmc-gauge gmc-l-${level}" viewBox="0 0 24 24" aria-hidden="true"><path class="gmc-g-track" d="M4 16A8 8 0 0 1 20 16"/>${prog}<path class="gmc-g-needle" d="M12 16L${nx} ${ny}"/><circle class="gmc-g-hub" cx="12" cy="16" r="1.8"/>${dot}</svg>`;
    }
    function chipLabel(data) {
        const s = settings();
        const pctTxt = data.cause === 'write' ? '저장' : data.p == null ? '–' : `${data.est ? '≈' : ''}${data.p}%`;
        if (s.chipSize !== 'detail') return `<span class="gmc-num">${esc(pctTxt)}</span>`;
        const level = levelOf(data);
        let extra = data.gap ? `+${fmtGap(data.gap)}` : '';
        if (level === 'bad' || level === 'mid' || level === 'warm') extra = CAUSES[data.cause]?.short || extra;
        return `캐시 <span class="gmc-num">${esc(pctTxt)}</span>${extra ? `<span class="gmc-sub"> · ${esc(extra)}</span>` : ''}`;
    }
    function chipTitle(data) {
        const parts = [data.model];
        if (data.i != null) parts.push(`${fmt(data.c)} / ${fmt(data.i)} tk`);
        if (data.p != null) parts.push(`${data.est ? '추정 ' : ''}캐시 적중률 ${data.p}%`);
        parts.push(CAUSES[data.cause]?.short || '');
        return parts.filter(Boolean).join(' · ');
    }
    function chipHost(mesEl) {
        const pos = settings().chipPosition;
        if (pos === 'bottom') {
            let h = mesEl.querySelector(':scope .gmc-bottom');
            if (!h) { h = document.createElement('div'); h.className = 'gmc-bottom'; const t = mesEl.querySelector('.mes_text'); (t ? t.parentNode : mesEl).insertBefore(h, t ? t.nextSibling : null); }
            return h;
        }
        if (pos === 'meta') return mesEl.querySelector('.mesIDDisplay')?.parentNode || mesEl.querySelector('.mes_buttons');
        return mesEl.querySelector('.mes_buttons');
    }
    function renderChip(mesId) {
        const root = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
        if (!root) return;
        root.querySelectorAll('.gmc-chip, .gmc-bottom:empty').forEach((el) => el.remove());
        const s = settings();
        if (!s.enabled) return;
        const msg = (ctx().chat || [])[mesId];
        if (!msg || msg.is_user || msg.is_system) return;
        const data = getData(msg);
        if (!data) return;
        const host = chipHost(root);
        if (!host) return;
        const level = levelOf(data);
        const el = document.createElement('span');
        el.className = `gmc-chip gmc-l-${level} gmc-size-${s.chipSize} gmc-pos-${s.chipPosition}`;
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.title = chipTitle(data);
        el.dataset.mesid = String(mesId);
        el.innerHTML = gaugeSvg(data.p, level, data.cause === 'cold') + `<span class="gmc-label">${chipLabel(data)}</span><span class="gmc-elapsed"></span>`;
        host.appendChild(el);
        updateExtraMenuVisibility(root);
        updateElapsed();
    }
    function renderAllChips() {
        document.querySelectorAll('#chat .gmc-chip, #chat .gmc-bottom').forEach((el) => el.remove());
        const chat = ctx().chat || [];
        document.querySelectorAll('#chat .mes[mesid]').forEach((el) => {
            const id = Number(el.getAttribute('mesid'));
            if (chat[id]) renderChip(id);
        });
    }
    function updateExtraMenuVisibility(mesEl) {
        const extra = mesEl.querySelector('.extraMesButtons');
        const chip = mesEl.querySelector('.gmc-chip');
        if (!chip) return;
        const open = !!extra && extra.offsetParent !== null && getComputedStyle(extra).display !== 'none';
        chip.classList.toggle('gmc-hidden', open && settings().chipPosition === 'buttons');
    }

    // elapsed time on the latest chip (optional)
    let elapsedTimer = null;
    function updateElapsed() {
        const s = settings();
        document.querySelectorAll('#chat .gmc-elapsed').forEach((el) => { el.textContent = ''; el.classList.remove('gmc-elapsed-warn'); });
        if (!s.enabled || !s.showElapsed || !state.lastMainAt) { if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; } return; }
        const chips = document.querySelectorAll('#chat .gmc-chip');
        const last = chips[chips.length - 1];
        if (last) {
            const ms = Date.now() - state.lastMainAt;
            const el = last.querySelector('.gmc-elapsed');
            el.textContent = ` · ${fmtGap(ms)} 지남`;
            el.classList.toggle('gmc-elapsed-warn', ms > ttlMs());
        }
        if (!elapsedTimer) elapsedTimer = setInterval(updateElapsed, 1000);
    }

    // ---------------------------------------------------------------- overlay (detail / log)
    let overlay = null;
    function themeClass() {
        const t = settings().theme;
        return t === 'light' ? 'gmc-theme-light' : t === 'dark' ? 'gmc-theme-dark' : 'gmc-theme-auto';
    }
    function openOverlay(html, onBind) {
        closeOverlay();
        overlay = document.createElement('div');
        overlay.className = `gmc-overlay ${themeClass()}`;
        overlay.innerHTML = `<div class="gmc-panel" role="dialog" aria-modal="true"><div class="gmc-handle"></div>${html}</div>`;
        overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOverlay(); });
        overlay.querySelectorAll('[data-gmc-close]').forEach((b) => b.addEventListener('click', closeOverlay));
        document.body.appendChild(overlay);
        if (onBind) onBind(overlay);
    }
    function closeOverlay() { if (overlay) { overlay.remove(); overlay = null; } }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlay) closeOverlay(); });

    function findLogEntry(id) { return settings().log.find((x) => x.id === id); }

    function detailHtml(data) {
        const d = state.details.get(data.id);
        const cause = CAUSES[data.cause] || CAUSES.unknown;
        const level = levelOf(data);
        const streak = badStreak();
        let h = `<div class="gmc-head"><div class="gmc-head-t"><b>${esc(data.model)}</b><span class="gmc-dim">${esc(timeStr(data.at))}${data.chat ? ' · ' + esc(data.chat) : ''}</span></div><button class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div><div class="gmc-body">`;
        if (streak >= 3 && level === 'bad') h += `<div class="gmc-note">최근 ${streak}턴 연속 깨졌어요. 설정 문제일 수 있어요.</div>`;
        h += `<div class="gmc-sum"><div class="gmc-ring gmc-l-${level}"><span>${data.cause === 'write' ? '저장' : data.p == null ? '–' : (data.est ? '≈' : '') + data.p + '%'}</span><small>${data.est ? '추정' : '캐시 적중'}</small></div><div class="gmc-stats">`;
        if (data.i != null) h += `<div><span class="gmc-dim">캐시 / 전체 입력</span><b>${fmt(data.c)} / ${fmt(data.i)} tk</b>${data.w ? `<span class="gmc-dim"> · 새로 저장 ${fmt(data.w)}</span>` : ''}</div>`;
        else h += `<div><span class="gmc-dim">실측</span><b>모델이 캐시 정보를 보내지 않았어요</b><span class="gmc-dim">직전 요청과 비교한 추정치예요.</span></div>`;
        h += `<div><span class="gmc-dim">직전 요청과 간격</span><b>${data.gap ? '+' + fmtGap(data.gap) : '-'}</b>${data.gap && data.gap > ttlMs() ? '<span class="gmc-dim"> · 기준 시간 넘음</span>' : ''}</div></div></div>`;
        h += `<div class="gmc-cause gmc-l-${CAUSES[data.cause]?.tone === 'bad' ? 'bad' : level}"><b>${esc(cause.title)}</b>`;
        if (d?.culprit) h += `<div>${d.culprit.kind === 'lore' ? '로어북' : '확장'} <b>[${esc(d.culprit.label)}]</b> 글과 일치해요${d.culprit.side === 'prev' ? ' (이번엔 빠졌어요)' : ' (새로 들어왔어요)'}.</div><div class="gmc-dim">일치한 부분: <code>${esc(d.culprit.evidence.slice(0, 80))}…</code></div>`;
        h += `<div class="gmc-dim">${esc(cause.desc)}</div>`;
        if (d && d.breakAt >= 0) h += `<div class="gmc-dim">이번 요청 ${d.count}개 메시지 중 ${d.breakAt + 1}번째(${esc(d.role)})부터 달라졌어요.</div>`;
        h += `</div>`;
        if (neverCached(data.model)) h += `<div class="gmc-note">이 모델은 지금까지 캐시를 한 번도 쓰지 않았어요. 확장 설명글의 "사전 준비"를 확인해 주세요. <a href="${README_URL}" target="_blank" rel="noopener">설명글 열기</a></div>`;
        if (d) {
            h += `<div class="gmc-sec"><div class="gmc-dim">프롬프트 구조 · 빨간 칸부터 새로 읽었어요</div><div class="gmc-bar">${d.segments.map((s) => `<div class="gmc-seg gmc-seg-${s.state}" style="flex:${s.w}" title="${esc(s.label)}">${esc(s.label)}</div>`).join('')}</div></div>`;
            if (d.breakAt >= 0) h += `<div class="gmc-sec gmc-diff"><div><div class="gmc-dim">직전 요청</div><pre>${esc(d.prevAround)}</pre></div><div><div class="gmc-dim">이번 요청</div><pre>${esc(d.curAround)}</pre></div></div>`;
            h += `<div class="gmc-dim gmc-small">글 비교는 이 화면에서만 보여요. 새로고침하면 지워지고, 숫자와 원인만 남아요.</div>`;
        } else {
            h += `<div class="gmc-dim gmc-small">이 턴의 글 비교는 새로고침 전에만 볼 수 있어요. 숫자와 원인만 남아 있어요.</div>`;
        }
        h += `</div><div class="gmc-foot"><button class="menu_button gmc-primary" data-gmc-copy="${esc(data.id)}">이 턴 진단 복사</button><span class="gmc-dim gmc-small">${settings().copyIncludesText ? '대화 일부가 포함돼요' : '숫자와 원인만 복사돼요'}</span></div>`;
        return h;
    }
    function openDetail(data) {
        if (!data) return;
        openOverlay(detailHtml(data), (ov) => {
            ov.querySelector('[data-gmc-copy]')?.addEventListener('click', (e) => copyText(buildReport([data], true), e.currentTarget));
        });
    }
    function openMini(data, anchor) {
        document.querySelectorAll('.gmc-mini').forEach((m) => m.remove());
        const m = document.createElement('div');
        m.className = `gmc-mini ${themeClass()}`;
        m.innerHTML = `<b>${esc(data.model)}</b><div>${data.i != null ? `${fmt(data.c)} / ${fmt(data.i)} tk` : '실측 정보 없음'}</div><div class="gmc-dim">${esc(CAUSES[data.cause]?.short || '')}</div><button class="menu_button">자세히</button>`;
        document.body.appendChild(m);
        const r = anchor.getBoundingClientRect();
        m.style.top = `${Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 6)}px`;
        m.style.left = `${Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth))}px`;
        m.querySelector('button').addEventListener('click', () => { m.remove(); openDetail(data); });
        setTimeout(() => document.addEventListener('click', function off(ev) { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener('click', off); } }), 0);
    }

    function logHtml() {
        const s = settings();
        const rows = s.log;
        const recent = rows.slice(0, 20).filter((e) => e.p != null && !['first', 'write', 'route'].includes(e.cause));
        const avg = recent.length ? Math.round(recent.reduce((a, e) => a + e.p, 0) / recent.length) : null;
        const streak = badStreak();
        let h = `<div class="gmc-head"><div class="gmc-head-t"><b>내 캐시 내놔 로그</b>${avg != null ? `<span class="gmc-dim">최근 평균 <b>${avg}%</b></span>` : ''}</div><button class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div>`;
        h += `<div class="gmc-dim gmc-small gmc-pad">채팅 답장 요청만 기록해요 · 토큰 = 캐시 / 전체 입력</div>`;
        if (streak >= 3) h += `<div class="gmc-note gmc-pad">최근 ${streak}턴 연속 깨졌어요. 설정 문제일 수 있어요.</div>`;
        h += '<div class="gmc-body gmc-list">';
        if (!rows.length) h += '<div class="gmc-dim gmc-pad">아직 기록이 없어요. 메시지를 하나 보내 보세요.</div>';
        for (const e of rows) {
            const level = levelOf(e);
            const pctTxt = e.cause === 'write' ? '저장' : e.p == null ? '–' : `${e.est ? '≈' : ''}${e.p}%`;
            h += `<button class="gmc-row" data-gmc-row="${esc(e.id)}">${gaugeSvg(e.p, level, e.cause === 'cold')}<span class="gmc-row-main"><b>${esc(e.model)}</b><span class="gmc-dim">${esc(timeStr(e.at))} · ${e.gap ? '+' + fmtGap(e.gap) : '—'}${e.chat ? ' · ' + esc(e.chat) : ''}<span class="gmc-row-tk-m">${e.i != null ? ` · ${fmt(e.c)} / ${fmt(e.i)} tk` : ''}</span></span></span><span class="gmc-row-tk">${e.i != null ? `<b>${fmt(e.c)}</b> / ${fmt(e.i)} tk` : '<span class="gmc-dim">실측 없음</span>'}</span><span class="gmc-row-p"><b>${esc(pctTxt)}</b><span class="gmc-tag gmc-l-${level}">${esc(CAUSES[e.cause]?.short || '')}</span></span></button>`;
        }
        h += '</div><div class="gmc-foot"><button class="menu_button gmc-primary" data-gmc-copyall>전체 로그 복사</button><button class="menu_button" data-gmc-clear>기록 지우기</button></div>';
        return h;
    }
    function openLog() {
        openOverlay(logHtml(), bindLog);
    }
    function bindLog(ov) {
        ov.querySelectorAll('[data-gmc-row]').forEach((b) => b.addEventListener('click', () => openDetail(findLogEntry(b.dataset.gmcRow))));
        ov.querySelector('[data-gmc-copyall]')?.addEventListener('click', (e) => copyText(buildReport(settings().log, false), e.currentTarget));
        ov.querySelector('[data-gmc-clear]')?.addEventListener('click', () => {
            if (!confirm('로그 기록을 모두 지울까요? 메시지에 붙은 칩은 그대로 남아요.')) return;
            settings().log = []; save(); openLog();
        });
    }
    function refreshLogIfOpen() {
        if (overlay && overlay.querySelector('[data-gmc-copyall]')) { const p = overlay.querySelector('.gmc-panel'); p.innerHTML = `<div class="gmc-handle"></div>${logHtml()}`; p.querySelectorAll('[data-gmc-close]').forEach((b) => b.addEventListener('click', closeOverlay)); bindLog(overlay); }
    }

    // ---------------------------------------------------------------- report / copy
    function buildReport(entries, single) {
        const s = settings();
        const L = ['# 내 캐시 내놔 진단 리포트', `- 확장 버전: ${VERSION} · ${new Date().toLocaleString()}`];
        if (single) {
            const e = entries[0];
            const d = state.details.get(e.id);
            L.push(`- 모델: ${e.model}${d?.source ? ` (소스: ${d.source})` : ''}`);
            L.push(`- 실측 캐시: ${e.i != null ? `${e.p}% (캐시 ${e.c} / 전체 ${e.i} tk${e.w ? `, 새로 저장 ${e.w}` : ''})` : `응답에 캐시 정보 없음${e.p != null ? ` · 추정 ≈${e.p}%` : ''}`}`);
            L.push(`- 직전 요청과 간격: ${e.gap ? fmtGap(e.gap) : '-'} (기준 ${Math.round(ttlMs() / 60000)}분)`);
            L.push(`- 원인: ${CAUSES[e.cause]?.title || e.cause}${e.cn ? ` [${e.cn}]` : ''}`);
            if (d) {
                if (d.breakAt >= 0) L.push(`- 깨진 위치: 이번 ${d.count}개 메시지 중 ${d.breakAt + 1}번째 (${d.role}), 직전 ${d.prevCount}개`);
                L.push(`- 앞부분 일치(글자 기준 추정): 약 ${estTok(d.same || 0)} / ${estTok(d.total || 0)} tk`);
                L.push(`- 프롬프트 구조: ${d.segments.map((x) => `${x.label}(${x.state === 'same' ? '같음' : x.state === 'break' ? '깨짐' : '새로 읽음'})`).join(' | ')}`);
                if (s.copyIncludesText && d.breakAt >= 0) {
                    L.push('- 직전 요청의 해당 부분:', '```', d.prevAround, '```', '- 이번 요청의 해당 부분:', '```', d.curAround, '```');
                }
                if (!d.culprit && e.cause === 'prompt') {
                    L.push(`- 이번 턴에 켜진 로어북: ${d.activatedNames.join(', ') || '없음'}`);
                    L.push(`- 확장이 넣은 글: ${d.extNames.join(', ') || '없음'}`);
                }
                L.push('', '## 기술 정보', `- stream: ${d.stream} · source: ${d.source || '-'} · host: ${d.host || '-'}`, `- usage 원본: ${JSON.stringify(d.raw || []).slice(0, 1200)}`);
            } else {
                L.push('- (글 비교 정보는 새로고침 전에만 있어요)');
            }
        }
        L.push('', '## 최근 기록 (최신순)', '| 시각 | 모델 | 캐시/전체 tk | % | 간격 | 원인 |', '|---|---|---|---|---|---|');
        for (const e of (single ? s.log.slice(0, 10) : entries)) {
            L.push(`| ${timeStr(e.at)} | ${e.model} | ${e.i != null ? `${e.c}/${e.i}` : '-'} | ${e.p == null ? '-' : (e.est ? '≈' : '') + e.p} | ${e.gap ? fmtGap(e.gap) : '-'} | ${CAUSES[e.cause]?.short || e.cause}${e.cn ? ` [${e.cn}]` : ''} |`);
        }
        L.push('', '※ 프롬프트 전체는 담지 않았어요.');
        return L.join('\n');
    }
    async function copyText(text, btn) {
        let ok = false;
        try { await navigator.clipboard.writeText(text); ok = true; } catch { /* fallback */ }
        if (!ok) {
            const ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
            try { ok = document.execCommand('copy'); } catch { ok = false; }
            ta.remove();
        }
        if (!ok) { // last resort: show the text so it can be copied by hand
            openOverlay(`<div class="gmc-head"><b>직접 복사해 주세요</b><button class="gmc-x menu_button" data-gmc-close>✕</button></div><div class="gmc-body"><textarea class="gmc-copybox" readonly>${esc(text)}</textarea></div>`);
            return;
        }
        if (btn) { const t = btn.textContent; btn.textContent = '복사됨!'; setTimeout(() => { btn.textContent = t; }, 1500); }
    }

    // ---------------------------------------------------------------- settings UI
    function settingsHtml() {
        return `
<div class="gmc-settings inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>내 캐시 내놔 <small>(Beta)</small></b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
    <label class="checkbox_label"><input type="checkbox" id="gmc_enabled"> <b>켜기</b></label>
    <div class="gmc-status gmc-dim" id="gmc_status"></div>
    <div class="menu_button" id="gmc_open_log">로그 열기</div>
    <div class="inline-drawer gmc-sub-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><span>부가 설정</span><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content">
        <h4>보이는 것</h4>
        <label>칩 크기 <select id="gmc_chipSize" class="text_pole"><option value="small">작게</option><option value="detail">자세히</option></select></label>
        <label>칩 위치 <select id="gmc_chipPosition" class="text_pole"><option value="buttons">버튼 줄 오른쪽</option><option value="bottom">메시지 맨 아래</option><option value="meta">#번호 옆 (PC)</option></select></label>
        <label>칩 누르면 <select id="gmc_chipClick" class="text_pole"><option value="detail">바로 상세</option><option value="mini">미니 팝업 먼저</option></select></label>
        <label class="checkbox_label"><input type="checkbox" id="gmc_showElapsed"> 마지막 요청 후 지난 시간 표시</label>
        <label>테마 <select id="gmc_theme" class="text_pole"><option value="auto">실리태번 따라가기</option><option value="light">밝게</option><option value="dark">어둡게</option></select></label>
        <h4>측정</h4>
        <label>캐시 유지 기준 시간 <select id="gmc_ttlMode" class="text_pole"><option value="auto">자동 (5분)</option><option value="manual">직접 입력</option></select></label>
        <label id="gmc_ttl_row">기준 시간(분) <input type="number" id="gmc_ttlMinutes" class="text_pole" min="1" max="120"></label>
        <label>경고 기준 % <input type="number" id="gmc_warnPct" class="text_pole" min="0" max="100"></label>
        <h4>기록</h4>
        <label class="checkbox_label"><input type="checkbox" id="gmc_persistChips"> 새로고침 후에도 칩 남기기 (채팅 파일에 숫자만 저장)</label>
        <label>로그 보관 개수 <input type="number" id="gmc_logSize" class="text_pole" min="10" max="1000"></label>
        <label class="checkbox_label"><input type="checkbox" id="gmc_copyIncludesText"> 진단 복사에 글 비교 포함</label>
      </div>
    </div>
    <small class="gmc-dim">v${VERSION} · 요청을 바꾸지 않고 읽기만 해요. 외부로 아무것도 보내지 않아요. <a href="https://github.com/fruitshelf1/givememycache" target="_blank" rel="noopener">설명글</a></small>
  </div>
</div>`;
    }
    function mountSettings() {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host || document.querySelector('.gmc-settings')) return;
        const wrap = document.createElement('div');
        wrap.innerHTML = settingsHtml();
        host.appendChild(wrap);
        const s = settings();
        const bindCheck = (k, after) => { const el = wrap.querySelector(`#gmc_${k}`); el.checked = !!s[k]; el.addEventListener('change', () => { settings()[k] = el.checked; save(); after?.(); }); };
        const bindSel = (k, after) => { const el = wrap.querySelector(`#gmc_${k}`); el.value = s[k]; el.addEventListener('change', () => { settings()[k] = el.value; save(); after?.(); }); };
        const bindNum = (k, min, max, after) => { const el = wrap.querySelector(`#gmc_${k}`); el.value = s[k]; el.addEventListener('change', () => { const v = Math.max(min, Math.min(max, Number(el.value) || DEFAULTS[k])); el.value = v; settings()[k] = v; save(); after?.(); }); };
        bindCheck('enabled', () => { applyEnabled(); updateStatus(); });
        bindSel('chipSize', renderAllChips);
        bindSel('chipPosition', renderAllChips);
        bindSel('chipClick');
        bindCheck('showElapsed', updateElapsed);
        bindSel('theme');
        bindSel('ttlMode', () => { toggleTtlRow(); renderAllChips(); });
        bindNum('ttlMinutes', 1, 120, renderAllChips);
        bindNum('warnPct', 0, 100, renderAllChips);
        bindCheck('persistChips');
        bindNum('logSize', 10, 1000, () => { const l = settings().log; if (l.length > settings().logSize) l.length = settings().logSize; save(); });
        bindCheck('copyIncludesText');
        wrap.querySelector('#gmc_open_log').addEventListener('click', openLog);
        const toggleTtlRow = () => { wrap.querySelector('#gmc_ttl_row').style.display = settings().ttlMode === 'manual' ? '' : 'none'; };
        toggleTtlRow();
        updateStatus();
    }
    function updateStatus() {
        const el = document.getElementById('gmc_status');
        if (!el) return;
        const s = settings();
        el.textContent = s.enabled ? `작동 중 · 기록 ${s.log.length}개` : '꺼짐 · 요청을 보지도, 기록하지도 않아요';
    }
    function applyEnabled() {
        const on = settings().enabled;
        document.body.classList.toggle('gmc-off', !on);
        if (!on) { state.expectMain = null; state.pending = null; closeOverlay(); }
        renderAllChips();
        updateElapsed();
    }

    function mountWand() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('gmc_wand')) return;
        const item = document.createElement('div');
        item.id = 'gmc_wand';
        item.className = 'list-group-item flex-container flexGap5';
        item.innerHTML = '<div class="fa-solid fa-gauge-high extensionsMenuExtensionButton"></div><span>내 캐시 내놔 로그</span>';
        item.addEventListener('click', openLog);
        menu.appendChild(item);
    }

    // ---------------------------------------------------------------- events
    function init() {
        const c = ctx();
        const ev = c.eventSource, T = c.event_types;
        settings();
        ev.on(T.GENERATION_STARTED, (type, _opts, dryRun) => {
            if (dryRun || !settings().enabled) return;
            if (type === 'quiet') return;
            state.expectMain = { type: type || 'normal', at: Date.now() };
            state.activated = [];
        });
        if (T.WORLD_INFO_ACTIVATED) ev.on(T.WORLD_INFO_ACTIVATED, (entries) => { if (Array.isArray(entries)) state.activated = entries.map((e) => ({ content: e.content, comment: e.comment, key: e.key })); });
        ev.on(T.MESSAGE_RECEIVED, (mesId) => { if (!settings().enabled) return; state.lastRecv = { mesId: Number(mesId), at: Date.now() }; tryAttach(); });
        if (T.GENERATION_ENDED) ev.on(T.GENERATION_ENDED, () => setTimeout(tryAttach, 50));
        if (T.GENERATION_STOPPED) ev.on(T.GENERATION_STOPPED, () => setTimeout(tryAttach, 300));
        const rerender = (id) => { if (settings().enabled) setTimeout(() => renderChip(Number(id)), 0); };
        ev.on(T.CHARACTER_MESSAGE_RENDERED, rerender);
        if (T.MESSAGE_SWIPED) ev.on(T.MESSAGE_SWIPED, rerender);
        if (T.MESSAGE_UPDATED) ev.on(T.MESSAGE_UPDATED, rerender);
        if (T.MESSAGE_EDITED) ev.on(T.MESSAGE_EDITED, rerender);
        if (T.MORE_MESSAGES_LOADED) ev.on(T.MORE_MESSAGES_LOADED, () => setTimeout(renderAllChips, 0));
        ev.on(T.CHAT_CHANGED, () => {
            state.prev = null; state.lastMainAt = 0; state.pending = null; state.lastRecv = null; state.expectMain = null;
            setTimeout(() => { renderAllChips(); updateElapsed(); }, 0);
        });

        // chip clicks and the "…" menu
        const chatEl = document.getElementById('chat');
        chatEl?.addEventListener('click', (e) => {
            const chip = e.target.closest?.('.gmc-chip');
            if (chip) {
                e.stopPropagation();
                const msg = (ctx().chat || [])[Number(chip.dataset.mesid)];
                const data = getData(msg);
                if (!data) return;
                const full = findLogEntry(data.id) || data;
                if (settings().chipClick === 'mini') openMini(full, chip); else openDetail(full);
                return;
            }
            const mes = e.target.closest?.('.mes');
            if (mes) setTimeout(() => updateExtraMenuVisibility(mes), 30);
        }, true);
        chatEl?.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('gmc-chip')) { e.preventDefault(); e.target.click(); } });

        mountSettings();
        mountWand();
        applyEnabled();
        console.log(`[GMC] 내 캐시 내놔 ${VERSION} loaded`);
    }

    // exposed for tests only
    if (typeof window !== 'undefined') window.__GMC_TEST__ = { compare, normalizeUsage, findCulprit, classify, buildSegments, pctOf, levelOf, gaugeSvg, buildReport, state, settings };

    if (typeof jQuery === 'function') jQuery(() => { try { init(); } catch (e) { console.error('[GMC] init failed', e); } });
})();
