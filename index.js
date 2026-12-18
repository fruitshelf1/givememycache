// 내 캐시 내놔 (Give Me My Cache) — SillyTavern extension (beta)
// Shows how much of each chat reply's prompt was served from the provider's prompt cache,
// Only display preferences and thresholds are persisted. Chat data stays in memory.
(function () {
    'use strict';

    const MODULE = 'give_me_my_cache';
    const VERSION = '0.1.2';
    const README_URL = 'https://github.com/fruitshelf1/givememycache#readme';
    const COIN = '<span class="gmc-coin" aria-hidden="true"></span>';
    const GEN_URL = /\/api\/backends\/chat-completions\/generate\/?(?:[?#]|$)/;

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
        logSize: 50,
    };

    // ---------------------------------------------------------------- utils
    const ctx = () => SillyTavern.getContext();
    function settings() {
        const es = ctx().extensionSettings;
        if (!es[MODULE]) es[MODULE] = {};
        const s = es[MODULE];
        if (s.logSize !== undefined && (!Number.isInteger(s.logSize) || s.logSize < 10 || s.logSize > 1000)) s.logSize = DEFAULTS.logSize;
        for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = Array.isArray(v) ? [] : v;
        return s;
    }
    const save = () => { try { ctx().saveSettingsDebounced(); } catch { /* ignore */ } };
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmt = (n) => (typeof n === 'number' ? n.toLocaleString() : '-');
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
    function endpointOf(u) {
        try { const url = new URL(u); return url.origin + url.pathname; } catch { return ''; }
    }
    function routeOf(body) {
        // Never use password, authorization, query string, or fragment in a route identifier.
        return JSON.stringify([body.chat_completion_source || '', body.model || '', endpointOf(body.reverse_proxy || body.custom_url)]);
    }
    function chatKey() {
        const c = ctx();
        return JSON.stringify([c.groupId ?? null, c.groupId == null ? c.characterId ?? null : null, c.chatId ?? null]);
    }
    function plainTextMessages(body) {
        return !body.tools?.length && !body.functions?.length
            && body.messages.every(m => m && typeof m.role === 'string'
                && !m.tool_calls && !m.function_call && !m.tool_call_id
                && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every(p => p?.type === 'text' && typeof p.text === 'string'))));
    }
    function ttlMs() {
        const s = settings();
        return Math.max(1, Number(s.ttlMode === 'manual' ? s.ttlMinutes : 5) || 5) * 60000;
    }

    // ---------------------------------------------------------------- state
    const state = {
        expectMain: null,          // generation waiting for its main request
        sessionChat: null,
        log: [],
        prev: null,                // previous main request snapshot in this chat
        lastMainAt: 0,
        active: null,              // generation awaiting its message event
        records: new Set(),        // in-flight records, including bound but unfinished ones
        epoch: 0,                  // invalidates callbacks on disable / chat switch
        genSeq: 0,
        routeSession: Date.now() + '-' + Math.random().toString(36).slice(2),
        routeSeq: 0,
        activated: [],             // world info entries activated for the current generation
        details: new Map(),        // recId -> detail object (memory only, holds text snippets)
        owners: new WeakMap(),     // latest generation bound to each message/swipe
        mem: new WeakMap(),        // message object -> {swipeId: data} (memory only)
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
    const tokenCount = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
    const firstCount = (...values) => values.map(tokenCount).find(v => v !== null) ?? null;

    function normalizeUsage(list) {
        // Each candidate is a coherent snapshot. Never combine maxima from unrelated fields.
        let best = null;
        for (const u of list) {
            if (!u || typeof u !== 'object') continue;
            const cr = tokenCount(u.cache_read_input_tokens);
            const cw = firstCount(u.cache_creation_input_tokens, u.prompt_tokens_details?.cache_write_tokens,
                u.input_tokens_details?.cache_write_tokens, u.prompt_tokens_details?.cache_creation_tokens);
            const ct = firstCount(u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens,
                u.cachedContentTokenCount, u.prompt_cache_hit_tokens, cr);
            let input = null, cached = ct, write = cw;
            if (tokenCount(u.prompt_tokens) !== null) {
                input = u.prompt_tokens;
            } else if (tokenCount(u.promptTokenCount) !== null) {
                input = u.promptTokenCount;
            } else if (tokenCount(u.input_tokens) !== null) {
                // Anthropic counts uncached tokens separately; OpenAI-style input_tokens is total.
                const nativeClaude = cr !== null || tokenCount(u.cache_creation_input_tokens) !== null;
                if (nativeClaude) input = u.input_tokens + (cr ?? 0) + (cw ?? 0);
                else input = u.input_tokens;
            }
            // Missing, invalid, or internally inconsistent cache fields are not a measured 0%.
            if (!Number.isSafeInteger(input) || input <= 0 || cached === null || cached > input || (write !== null && cached + write > input)) continue;
            const candidate = { input, cached, write };
            if (!best || input >= best.input) best = candidate;
        }
        return best;
    }

    // Read only the cloned response; preserve the exact Response object for SillyTavern.
    // Incremental SSE handling supports split chunks and standard multi-line data events.
    // Keep only the latest valid usage snapshot, not response texts or arbitrary raw usage.
    async function readUsage(stream, isStream, rec = null) {
        if (!stream) return null;
        if (!isStream) {
            const obj = await new Response(stream).json();
            const found = [];
            collectUsage(obj, found);
            return normalizeUsage(found);
        }
        const reader = stream.getReader();
        if (rec) rec.cancelReader = () => { reader.cancel().catch(() => {}); };
        const decoder = new TextDecoder();
        let buffer = '', eventLines = [], eventSize = 0, skipEvent = false, best = null;
        const LIMIT = 2 * 1024 * 1024;
        const parse = value => {
            if (!value || value === '[DONE]') return true;
            let obj;
            try { obj = JSON.parse(value); } catch { return false; }
            const found = [];
            collectUsage(obj, found);
            const next = normalizeUsage(found);
            if (next && (!best || next.input >= best.input)) best = next;
            return true;
        };
        function flush() {
            if (!skipEvent && eventLines.length) parse(eventLines.join('\n'));
            eventLines = []; eventSize = 0; skipEvent = false;
        }
        function line(t) {
            t = t.replace(/\r$/, '');
            if (!t) { flush(); return; }
            if (!t.startsWith('data:') || skipEvent) return;
            const value = t.slice(5).replace(/^ /, '');
            // Some compatible endpoints omit the empty separator between complete JSON events.
            if (!eventLines.length && parse(value)) return;
            eventSize += value.length;
            if (eventSize > LIMIT) { eventLines = []; skipEvent = true; return; }
            eventLines.push(value);
        }
        let droppingLine = false;
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let i;
                while ((i = buffer.indexOf('\n')) >= 0) {
                    if (!droppingLine) line(buffer.slice(0, i));
                    else { droppingLine = false; skipEvent = true; }
                    buffer = buffer.slice(i + 1);
                }
                if (buffer.length > LIMIT) { buffer = ''; droppingLine = true; }
            }
            buffer += decoder.decode();
            if (!droppingLine && buffer) line(buffer);
            flush();
            return best;
        } finally {
            if (rec) rec.cancelReader = null;
            reader.releaseLock();
        }
    }

    // ---------------------------------------------------------------- comparison
    function commonPrefix(a, b) { let i = 0; const n = Math.min(a.length, b.length); while (i < n && a[i] === b[i]) i++; return i; }
    function commonSuffix(a, b, limit) { let i = 0; while (i < limit && i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++; return i; }

    function compare(prev, cur) {
        const total = cur.reduce((n, m) => n + m.text.length, 0);
        if (!prev) return { first: true, total, ratio: null, breakAt: -1 };
        let i = 0, same = 0;
        while (i < prev.length && i < cur.length && prev[i].role === cur[i].role && prev[i].name === cur[i].name && prev[i].text === cur[i].text) { same += cur[i].text.length; i++; }
        if (i >= prev.length) return { total, same, ratio: total ? same / total : null, breakAt: -1, count: cur.length, prevCount: prev.length };
        const a = prev[i].text, b = cur[i] ? cur[i].text : '';
        const c = cur[i] && prev[i].role === cur[i].role && prev[i].name === cur[i].name ? commonPrefix(a, b) : 0;
        same += c;
        const suf = cur[i] ? commonSuffix(a, b, Math.min(a.length, b.length) - c) : 0;
        const r = {
            total, same, ratio: total ? same / total : null, breakAt: i, count: cur.length, prevCount: prev.length,
            role: prev[i].role, charAt: c,
            prevSpan: a.slice(c, a.length - suf), curSpan: cur[i] ? b.slice(c, b.length - suf) : '',
            prevAround: a.slice(Math.max(0, c - 60), c + 240), curAround: cur[i] ? b.slice(Math.max(0, c - 60), c + 240) : '',
        };
        const sig = (m) => JSON.stringify([m.role, m.name, m.text]);
        const nChatPrev = prev.length;
        if (prev[i].role === 'system' || cur[i]?.role === 'system') r.kind = 'prompt';
        else if (cur[i] && prev.slice(i + 1).some((m, j) => sig(m) === sig(cur[i])
            && cur.slice(i).every((x, k) => !prev[i + 1 + j + k] || sig(x) === sig(prev[i + 1 + j + k])))) r.kind = 'dropped';
        else if (i >= nChatPrev - 3 && i >= Math.floor(nChatPrev / 2)) r.kind = 'tail';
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
            if (span.length >= 30 && (span.includes(probe) || probe.includes(span.slice(0, 60)))) hits.push({ label, kind, side });
        };
        for (const e of curActivated) test(e.content, e.comment || (Array.isArray(e.key) ? e.key[0] : e.key) || '이름 없는 항목', 'lore', 'cur');
        for (const e of prevActivated) test(e.content, e.comment || (Array.isArray(e.key) ? e.key[0] : e.key) || '이름 없는 항목', 'lore', 'prev');
        for (const [k, v] of Object.entries(curExt)) test(v, k, 'ext', 'cur');
        for (const [k, v] of Object.entries(prevExt)) test(v, k, 'ext', 'prev');
        return hits.length === 1 ? hits[0] : null;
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
            if (cmp?.first || cmp?.unsupported) { out.push({ label: g.label, state: 'unknown', w: weight(g.from, g.to) }); continue; }
            if (b < 0 && cmp.prevCount < n && g.to > cmp.prevCount) {
                const split = Math.max(g.from, cmp.prevCount);
                if (split > g.from) out.push({ label: g.label, state: 'same', w: weight(g.from, split) });
                out.push({ label: '추가', state: 'after', w: weight(split, g.to) });
                continue;
            }
            if (b < 0 || g.to <= b) { out.push({ label: g.label, state: 'same', w: weight(g.from, g.to) }); continue; }
            if (g.from > b) { out.push({ label: g.label, state: 'after', w: weight(g.from, g.to) }); continue; }
            if (b > g.from) out.push({ label: g.label, state: 'same', w: weight(g.from, b) });
            const lab = culprit ? (culprit.kind === 'lore' ? '로어북과 유사' : '확장 글과 유사') : (msgs[b]?.role === 'system' ? '바뀐 칸' : '바뀐 메시지');
            out.push({ label: lab, state: 'break', w: Math.max(2, weight(b, b + 1)) });
            if (g.to > b + 1) out.push({ label: g.label, state: 'after', w: weight(b + 1, g.to) });
        }
        return out;
    }

    // ---------------------------------------------------------------- classification
    // Describe measurements separately from text changes. Never present a match as a cause.
    const CAUSES = {
        first: { short: '첫 기록', title: '첫 기록이에요', desc: '비교할 이전 기록이 없어요. 설정은 그대로 두고 평소처럼 대화해 보세요.' },
        write: { short: '새로 저장', title: '이번에는 캐시를 새로 저장했어요', desc: '이번에 재사용한 토큰은 없어요. 다음 답장에서 재사용 토큰이 늘어나는지 보세요.' },
        ok: { short: '재사용', title: '캐시를 잘 사용하고 있어요', desc: '새로 보낸 글도 입력에 포함돼요. 100%를 맞추려고 설정을 바꿀 필요는 없어요.' },
        reroll: { short: '다시 생성', title: '답장을 다시 만들 때 캐시를 사용했어요', desc: '지금처럼 사용하셔도 돼요.' },
        cold: { short: '긴 간격', title: '직전 요청과 시간 간격이 길었어요', desc: '설정한 참고 시간을 넘겼어요. 캐시가 실제로 만료됐는지는 알 수 없어요. 다음에 대화를 이어갈 때 재사용 토큰을 확인해 보세요.' },
        route: { short: '연결 변경', title: '모델이나 연결이 바뀌었어요', desc: '이전 연결과 비교하지 않았어요. 새 연결로 대화를 이어가면 다음 기록부터 비교할 수 있어요.' },
        dropped: { short: '대화 순서 변경', title: '이전 대화의 순서가 달라졌어요', desc: '예전 메시지를 지운 적이 없다면, 오래된 대화가 요청에서 빠지는지 아래 비교를 펼쳐 보세요. 원본 대화를 삭제할 필요는 없어요.' },
        lore: { short: '앞부분 변경', title: '앞부분에서 바뀐 글이 로어북과 비슷해요', desc: '아래 비교를 열어 어떤 항목인지 확인해 보세요. 이 변화가 적중률에 영향을 줬는지는 알 수 없으니 위치는 일단 그대로 두세요.' },
        ext: { short: '앞부분 변경', title: '앞부분에서 바뀐 글이 확장이 넣은 글과 비슷해요', desc: '아래 비교에서 어떤 글이 바뀌었는지 확인해 보세요. 이번 기록만 보고 확장을 끌 필요는 없어요.' },
        prompt: { short: '앞부분 변경', title: 'AI에게 보낸 글의 앞부분이 달라졌어요', desc: '아래 비교에서 처음 바뀐 문장을 확인해 보세요. 어디서 들어온 글인지 모를 때는 설정을 그대로 두세요.' },
        edited: { short: '대화 변경', title: '대화 중간에 달라진 글이 있어요', desc: '예전 메시지를 고쳤다면 자연스러운 변화예요. 그대로 대화를 이어가 보세요.' },
        tail: { short: '끝부분 변경', title: '대화 끝부분에서 글이 달라졌어요', desc: '최근 메시지를 수정했다면 자연스러운 변화예요. 설정을 바꿀 필요는 없어요.' },
        miss: { short: '낮은 적중률', title: '캐시 적중률이 낮아요', desc: '이번 한 번으로는 이유를 알 수 없어요. 설정을 바꾸기 전에 다음 답장에서도 같은 일이 생기는지 보세요.' },
        partial: { short: '일부 재사용', title: '입력의 일부를 재사용했어요', desc: '새로 추가된 글이 많으면 비율이 낮아질 수 있어요. 한 번의 비율보다 최근 기록을 함께 보세요.' },
        noUsage: { short: '측정 불가', title: '캐시를 얼마나 썼는지 알 수 없어요', desc: '응답에서 캐시 사용량을 확인하지 못했어요. 0%라는 뜻은 아니에요. 프리셋이나 로어북은 그대로 두세요.' },
        unknown: { short: '판단 보류', title: '아직 이유를 알 수 없어요', desc: '설정을 바꾸기 전에 아래 진단서를 열어 사용 중인 AI에 물어볼 수 있어요.' },
    };

    function pctOf(r) {
        return r.usage && r.usage.input > 0 ? Math.round(r.usage.cached / r.usage.input * 100) : null;
    }
    function prefixPctOf(r) {
        return !r.routeChanged && !r.cmp?.first && !r.cmp?.unsupported && r.cmp?.ratio != null
            ? Math.round(r.cmp.ratio * 100) : null;
    }
    const isMeasured = data => data?.v === 2 && Number.isFinite(data.p) && Number.isFinite(data.c) && data.i > 0;
    const prefixOf = data => data?.v === 2 ? (Number.isFinite(data.q) ? data.q : null) : data?.est && Number.isFinite(data.p) ? data.p : null;
    const dataCause = data => Object.hasOwn(CAUSES, data.cause) ? CAUSES[data.cause] : CAUSES.unknown;
    const displayPct = data => isMeasured(data) ? data.p : null;
    function displayLabel(data) {
        if (isMeasured(data)) return data.cause === 'write' ? '저장 · ' + data.p + '%' : data.p + '%';
        if (data.v !== 2) return Number.isFinite(data.p) ? '구버전 ' + (data.est ? '≈' : '') + data.p + '%' : '이전 기록';
        const q = prefixOf(data);
        return q === null ? '측정 불가' : '일치 ' + q + '%';
    }
    function classify(r) {
        const c = r.cmp;
        const pct = pctOf(r);
        if (r.routeChanged) return 'route';
        if (pct === null) return 'noUsage';
        if (r.usage.cached === 0 && r.usage.write > 0) return 'write';
        if (c.first) return 'first';
        const changed = !c.unsupported && c.breakAt >= 0;
        const candidate = changed && c.kind === 'prompt' ? (r.culprit?.kind || 'prompt') : changed ? c.kind : null;
        if (pct >= 70 && pct > settings().warnPct) return r.reroll ? 'reroll' : 'ok';
        if ((!changed || c.kind === 'tail') && r.gapMs > (r.ttl || ttlMs()) && pct < 50) return 'cold';
        if (candidate && pct < 70 && pct <= settings().warnPct) return candidate;
        if (c.unsupported && pct === 0) return 'unknown';
        return pct <= settings().warnPct ? 'miss' : 'partial';
    }
    function levelOf(data) {
        if (!isMeasured(data)) return 'neutral';
        if (data.cause === 'cold') return 'warm';
        if (data.cause === 'write' || data.cause === 'first' || data.cause === 'route') return 'neutral';
        if (data.p <= settings().warnPct) return 'bad';
        return data.p < 70 ? 'mid' : 'good';
    }

    // ---------------------------------------------------------------- fetch hook (read-only)
    function valid(rec) {
        return !rec.cancelled && rec.epoch === state.epoch && settings().enabled && rec.chatKey === chatKey();
    }
    function cancelRecord(rec) {
        rec.cancelled = true;
        rec.cancelReader?.();
        delete rec.msgs;
        delete rec.cmp;
        delete rec.culprit;
        state.records.delete(rec);
    }
    function failRecord(rec) {
        if (state.prev?.id === rec.id) { state.prev = null; state.lastMainAt = 0; state.routeSeq++; }
        cancelRecord(rec);
        if (state.active?.rec === rec) state.active.rec = null;
    }
    function resetSession() {
        state.epoch++; state.routeSeq++;
        for (const rec of state.records) cancelRecord(rec);
        state.expectMain = null; state.active = null; state.prev = null;
        state.lastMainAt = 0; state.activated = []; state.details.clear();
        state.sessionChat = null; state.log = []; state.mem = new WeakMap(); state.owners = new WeakMap();
        updateStatus();
    }
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        let s;
        try { s = settings(); } catch { return origFetch(input, init); }
        if (!s.enabled || !state.expectMain) return origFetch(input, init);
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || '';
        if (!GEN_URL.test(url) || !init || typeof init.body !== 'string') return origFetch(input, init);
        let body;
        try { body = JSON.parse(init.body); } catch { return origFetch(input, init); }
        if (!Array.isArray(body?.messages) || ['quiet', 'impersonate'].includes(body.type)) return origFetch(input, init);
        const gen = state.expectMain;
        if (gen.epoch !== state.epoch || gen.chatKey !== chatKey()) return origFetch(input, init);
        state.expectMain = null;
        let rec;
        try { rec = beginRecord(body, gen); } catch (e) { console.warn('[GMC] begin failed'); return origFetch(input, init); }

        let res;
        try { res = await origFetch(input, init); }
        catch (error) { failRecord(rec); throw error; }
        try {
            if (!valid(rec)) { cancelRecord(rec); return res; }
            if (!res.ok || !res.body) { failRecord(rec); return res; }
            const copy = res.clone();
            const mime = res.headers.get('content-type') || '';
            const isStream = /text\/event-stream/i.test(mime) || (rec.stream && !/application\/json/i.test(mime));
            readUsage(copy.body, isStream, rec).then(
                usage => finishRecord(rec, usage),
                () => finishRecord(rec, null)
            ).catch(e => { console.warn('[GMC] measurement failed'); cancelRecord(rec); });
        } catch (e) {
            console.warn('[GMC] response not measurable');
            try { finishRecord(rec, null); } catch { cancelRecord(rec); }
        }
        return res;
    };

    function beginRecord(body, gen) {
        const comparable = plainTextMessages(body);
        const msgs = comparable ? body.messages.map(m => ({ role: m.role, name: m.name || '', text: msgText(m) })) : [];
        const now = Date.now(), route = routeOf(body);
        const curExt = comparable ? extPromptSnapshot() : {};
        const curAct = comparable ? state.activated.slice() : [];
        const prev = state.prev;
        const routeChanged = !!prev && prev.route !== route;
        const cmp = comparable && !routeChanged && (!prev || prev.comparable)
            ? compare(prev?.msgs, msgs) : { first: !prev, unsupported: true, total: 0, ratio: null, breakAt: -1 };
        const rec = {
            id: `${now}-${++state.seq}`, at: now, genType: gen.type, genId: gen.id,
            epoch: state.epoch, chatKey: chatKey(),
            reroll: gen.type === 'swipe' || gen.type === 'regenerate',
            model: body.model || body.chat_completion_source || '?', source: body.chat_completion_source || '',
            routeChanged,
            // A session-local group keeps proxy addresses out of persistent storage.
            routeGroup: state.routeSession + '-' + (state.routeSeq + (routeChanged ? 1 : 0)),
            stream: !!body.stream, ttl: ttlMs(),
            gapMs: state.lastMainAt ? now - state.lastMainAt : 0,
            cmp, msgs, usage: null, done: false, attached: false, target: null,
        };
        if (routeChanged) state.routeSeq++;
        rec.culprit = findCulprit(cmp, curAct, prev?.activated || [], curExt, prev?.ext || {});
        state.prev = { id: rec.id, msgs, route, comparable, activated: curAct, ext: curExt };
        state.lastMainAt = now;
        gen.rec = rec;
        state.records.add(rec);
        return rec;
    }

    function finishRecord(rec, usage) {
        if (rec.done) return;
        if (!valid(rec)) { cancelRecord(rec); return; }
        rec.done = true; rec.usage = usage;
        rec.cause = classify(rec);
        rec.p = pctOf(rec);
        rec.q = prefixPctOf(rec);
        rec.segments = buildSegments(rec.msgs, rec.cmp, rec.culprit);
        state.details.set(rec.id, {
            segments: rec.segments, prevAround: rec.cmp.prevAround || '', curAround: rec.cmp.curAround || '',
            breakAt: rec.cmp.breakAt, count: rec.cmp.count, prevCount: rec.cmp.prevCount, role: rec.cmp.role,
            culprit: rec.culprit, stream: rec.stream,
        });
        delete rec.msgs; delete rec.cmp; delete rec.culprit;
        pushLog(rec);
        tryAttach(rec);
        state.records.delete(rec);
    }

    // ---------------------------------------------------------------- attach to messages
    function recToData(rec) {
        return {
            id: rec.id, at: rec.at, model: rec.model, source: rec.source, p: rec.p, q: rec.q, cause: rec.cause,
            i: rec.usage?.input ?? null, c: rec.usage?.cached ?? null, w: rec.usage?.write ?? null,
            gap: rec.gapMs || 0, ttl: rec.ttl, rg: rec.routeGroup, v: 2,
        };
    }
    function generationStarted(type, _opts, dryRun) {
        if (dryRun || !settings().enabled || type === 'quiet' || type === 'impersonate') return;
        // Some hosts deliver chat-change notifications late. Do not mix two chats.
        const key = chatKey();
        if (state.sessionChat !== null && state.sessionChat !== key) {
            resetSession(); closeOverlay();
            document.querySelectorAll('.gmc-mini, #chat .gmc-chip').forEach(el => el.remove());
        }
        state.sessionChat = key;
        // A new generation must not inherit a prior generation's message or unconsumed request.
        const ambiguous = !!state.active?.rec && !state.active.ended && !state.active.rec.target;
        const gen = { id: ++state.genSeq, type: type || 'normal', epoch: state.epoch,
            chatKey: key, ended: false, rec: null, ambiguous };
        if (state.active) state.active.ended = true;
        state.expectMain = gen; state.active = gen; state.activated = [];
    }
    function messageReceived(mesId, type) {
        const gen = state.active;
        const rec = gen?.rec;
        if (!rec || gen.ambiguous || !valid(rec) || rec.target || rec.genId !== gen.id) return;
        if (['quiet', 'impersonate', 'first_message'].includes(type)) return;
        const id = Number(mesId);
        const msg = ctx().chat?.[id];
        if (!Number.isInteger(id) || !msg || msg.is_user || msg.is_system) return;
        if (gen.ended && (gen.finalMessage !== msg || gen.finalSwipe !== swipeIdOf(msg))) return;
        if (id !== ctx().chat.length - 1) return;
        // Capture the exact object AND swipe when ST announces it; delayed usage may finish later.
        const sid = swipeIdOf(msg);
        let owners = state.owners.get(msg);
        if (!owners) { owners = new Map(); state.owners.set(msg, owners); }
        owners.set(sid, rec.id);
        rec.target = { msg, sid, text: msg.mes ?? msg.swipes?.[sid], genId: msg.extra?.gen_id };
        tryAttach(rec);
        if (gen.ended && state.active === gen) state.active = null;
    }
    function generationEnded(stopped = false) {
        const gen = state.active;
        if (!gen) return;
        gen.ended = true; state.expectMain = null; state.activated = [];
        // Streaming can emit GENERATION_ENDED immediately before MESSAGE_RECEIVED.
        // Keep only that specific tail message eligible until the next event loop turn.
        if (!stopped && gen.rec && !gen.rec.target && !gen.ambiguous) {
            gen.finalMessage = ctx().chat?.at(-1);
            gen.finalSwipe = swipeIdOf(gen.finalMessage);
            setTimeout(() => { if (state.active === gen) state.active = null; }, 0);
        } else state.active = null;
        if (stopped && gen.rec && !gen.rec.done && !gen.rec.cancelled) {
            // Abort analysis only; the host owns the actual request.
            failRecord(gen.rec);
        }
    }
    function tryAttach(rec) {
        if (!rec?.done || rec.attached || !rec.target || !valid(rec)) return;
        const { msg, sid, text, genId } = rec.target;
        if (state.owners.get(msg)?.get(sid) !== rec.id) return;
        const id = (ctx().chat || []).indexOf(msg);
        if (id < 0 || msg.is_user || msg.is_system) return;
        const currentText = sid === swipeIdOf(msg) ? msg.mes ?? msg.swipes?.[sid] : msg.swipes?.[sid];
        if (currentText !== text) return;
        const storedGenId = msg.swipe_info?.[sid]?.extra?.gen_id ?? (sid === swipeIdOf(msg) ? msg.extra?.gen_id : undefined);
        if (genId != null && storedGenId != null && genId !== storedGenId) return;
        rec.attached = true;
        setData(msg, recToData(rec), sid);
        renderChip(id);
    }
    function swipeIdOf(msg) { return Number.isInteger(msg?.swipe_id) ? msg.swipe_id : 0; }
    function setData(msg, data, sid = swipeIdOf(msg)) {
        let m = state.mem.get(msg); if (!m) { m = {}; state.mem.set(msg, m); }
        m[sid] = { data, swipe: msg.swipe_info?.[sid], timestamp: msg.swipe_info?.[sid]?.send_date ?? msg.send_date };
    }
    function getData(msg) {
        if (!msg) return null;
        const sid = swipeIdOf(msg);
        const m = state.mem.get(msg);
        const slot = m?.[sid];
        if (slot && slot.swipe === msg.swipe_info?.[sid] &&
            slot.timestamp === (msg.swipe_info?.[sid]?.send_date ?? msg.send_date)) return slot.data;
        // ST may create swipe_info only after MESSAGE_RECEIVED.
        if (slot && !slot.swipe && slot.timestamp === (msg.swipe_info?.[sid]?.send_date ?? msg.send_date)) return slot.data;
        return null;
    }

    // ---------------------------------------------------------------- log
    function trimLog() {
        while (state.log.length > settings().logSize) state.details.delete(state.log.pop().id);
    }
    function pushLog(rec) {
        if (!valid(rec)) return;
        state.log.unshift(recToData(rec));
        state.log.sort((a, b) => b.at - a.at);
        trimLog();
        updateStatus(); refreshLogIfOpen();
    }
    function relevantRows(data) {
        return data?.rg ? state.log.filter(e => e.rg === data.rg && e.model === data.model && e.source === data.source) : [];
    }
    function streakOf(data, qualifies) {
        const rows = relevantRows(data);
        const start = rows.findIndex(e => e.id === data.id);
        let n = 0;
        if (start >= 0) {
            for (const row of rows.slice(start)) {
                if (!isMeasured(row) || !qualifies(row)) break;
                n++;
            }
        }
        return n;
    }
    function badStreak(data) {
        return streakOf(data, e => !['cold', 'route', 'first', 'write'].includes(e.cause) && e.p <= settings().warnPct);
    }
    function guidance(data) {
        const writes = streakOf(data, e => e.w > 0 && e.c === 0);
        if (writes >= 3) return {
            title: `${writes}회 연속 새로 저장했지만 재사용한 토큰은 없어요`,
            desc: '로어북은 일단 그대로 두세요. 최근 진단서에서 새로 저장한 양과 재사용한 양을 비교해 보세요.',
        };
        const low = badStreak(data);
        if (low >= 3) return {
            title: `${low}회 연속 캐시 사용 비율이 낮아요`,
            desc: '설정을 바꾸기 전에 최근 진단서를 열어 보세요. AI에 붙여넣으면 어떤 항목부터 확인할지 물어볼 수 있어요.',
        };
        return dataCause(data);
    }

    // ---------------------------------------------------------------- gauge + chip
    function gaugeSvg(p, level, cold) {
        if (p == null) return '<svg class="gmc-gauge gmc-l-neutral" viewBox="0 0 24 24" aria-hidden="true"><path class="gmc-g-track" d="M4 16A8 8 0 0 1 20 16"/><path class="gmc-g-needle" d="M10 15h4"/></svg>';
        const pct = Math.max(0, Math.min(100, p));
        const th = Math.PI * (1 - pct / 100);
        const ex = (12 + 8 * Math.cos(th)).toFixed(2), ey = (16 - 8 * Math.sin(th)).toFixed(2);
        const nx = (12 + 6 * Math.cos(th)).toFixed(2), ny = (16 - 6 * Math.sin(th)).toFixed(2);
        const prog = pct > 0 ? `<path class="gmc-g-prog" d="M4 16A8 8 0 0 1 ${ex} ${ey}"/>` : '';
        const dot = cold ? '<circle class="gmc-g-dot" cx="20.5" cy="5" r="3"/>' : '';
        return `<svg class="gmc-gauge gmc-l-${level}" viewBox="0 0 24 24" aria-hidden="true"><path class="gmc-g-track" d="M4 16A8 8 0 0 1 20 16"/>${prog}<path class="gmc-g-needle" d="M12 16L${nx} ${ny}"/><circle class="gmc-g-hub" cx="12" cy="16" r="1.8"/>${dot}</svg>`;
    }
    function chipLabel(data) {
        const s = settings();
        const pctTxt = displayLabel(data);
        if (s.chipSize !== 'detail') return `<span class="gmc-num">${esc(pctTxt)}</span>`;
        const level = levelOf(data);
        let extra = data.gap ? `+${fmtGap(data.gap)}` : '';
        if (level === 'bad' || level === 'mid' || level === 'warm') extra = dataCause(data).short || extra;
        return `${isMeasured(data) ? "캐시 " : ""}<span class="gmc-num">${esc(pctTxt)}</span>${extra ? `<span class="gmc-sub"> · ${esc(extra)}</span>` : ''}`;
    }
    function chipTitle(data) {
        const parts = [data.model];
        if (isMeasured(data)) parts.push(`${fmt(data.c)} / ${fmt(data.i)} tk`, `캐시 적중률 ${data.p}%`);
        else parts.push('측정 불가');
        if (prefixOf(data) != null) parts.push(`앞부분 일치율 ${prefixOf(data)}% (캐시 적중률 아님)`);
        parts.push(dataCause(data).short);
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
    function renderChip(mesId, batch = false) {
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
        el.innerHTML = gaugeSvg(displayPct(data), level, data.cause === 'cold') + `<span class="gmc-label">${chipLabel(data)}</span><span class="gmc-elapsed"></span>`;
        host.appendChild(el);
        updateExtraMenuVisibility(root);
        if (!batch) updateElapsed();
    }
    function renderAllChips() {
        document.querySelectorAll('#chat .gmc-chip, #chat .gmc-bottom').forEach((el) => el.remove());
        const chat = ctx().chat || [];
        document.querySelectorAll('#chat .mes[mesid]').forEach((el) => {
            const id = Number(el.getAttribute('mesid'));
            if (chat[id]) renderChip(id, true);
        });
        updateElapsed();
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
    let restoreSettings = null;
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
    function closeOverlay() {
        if (!overlay) return;
        restoreSettings?.();
        restoreSettings = null;
        overlay.remove();
        overlay = null;
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlay) closeOverlay(); });

    function findLogEntry(id) { return state.log.find((x) => x.id === id); }

    function detailHtml(data) {
        const d = state.details.get(data.id);
        const cause = !d && ['lore', 'ext', 'prompt'].includes(data.cause)
            ? {title:'변경된 글의 보관 기간이 끝났어요', desc:'이 답장의 진단서에는 남아 있는 수치만 담겨요.'}
            : guidance(data);
        const level = levelOf(data);
        let h = `<div class="gmc-head"><div class="gmc-head-t"><b>${esc(data.model)}</b><span class="gmc-dim">${esc(timeStr(data.at))}</span></div><button class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div><div class="gmc-body">`;
        h += `<div class="gmc-sum"><div class="gmc-ring gmc-l-${level}"><span>${isMeasured(data) ? data.p + '%' : '–'}</span><small>${isMeasured(data) ? '캐시 적중률' : '측정 불가'}</small></div><div class="gmc-stats">`;
        if (isMeasured(data)) h += `<div><span class="gmc-dim">재사용 토큰 / 전체 입력</span><b>${fmt(data.c)} / ${fmt(data.i)} tk</b>${data.w ? `<span class="gmc-dim"> · 새로 저장 ${fmt(data.w)}</span>` : ''}</div>`;
        else h += `<div><b>캐시 적중률</b><span class="gmc-dim">응답에서 재사용량을 확인할 수 없어요.</span></div>`;
        h += `<div><span class="gmc-dim">앞부분 일치율</span><b>${prefixOf(data) == null ? '비교 불가' : prefixOf(data) + '%'}</b><span class="gmc-dim">실제 캐시 적중률과 다를 수 있어요.</span></div>`;
        h += `<div><span class="gmc-dim">요청 간격</span><b>${data.gap ? '+' + fmtGap(data.gap) : '-'}</b>${data.gap && data.gap > (data.ttl || ttlMs()) ? '<span class="gmc-dim"> · 참고 시간 넘음</span>' : ''}</div></div></div>`;
        h += `<div class="gmc-cause gmc-l-${level}"><b>${esc(cause.title)}</b>`;
        h += `<div>${esc(cause.desc)}</div></div>`;
        if (data.gap > data.ttl && data.cause !== 'cold') h += '<div class="gmc-dim">참고 시간을 넘겼어요. 서버의 실제 만료 여부는 알 수 없어요.</div>';
        if (d?.segments?.length && prefixOf(data) !== null) {
            h += '<div class="gmc-sec"><div class="gmc-dim">직전 요청과 비교 · 실제 캐시 위치는 알 수 없어요.</div>';
            if (d.breakAt >= d.count) h += '<div>직전 요청의 끝부분이 이번에는 빠졌어요.</div>';
            else if (d.breakAt >= 0) h += `<div>이번 요청 ${d.count}개 메시지 중 ${d.breakAt + 1}번째부터 달라졌어요.</div>`;
            else h += '<div>직전 요청의 글이 앞에서부터 그대로 이어져요.</div>';
            h += `<div class="gmc-bar">${d.segments.map(s => `<div class="gmc-seg gmc-seg-${s.state}" style="flex:${s.w}">${esc(s.label)}</div>`).join('')}</div></div>`;
            if (d.breakAt >= 0) h += '<details class="gmc-local"><summary>변경된 글 보기 · 대화나 설정 원문이 보여요</summary><div data-gmc-local></div></details>';
        }
        h += `<div class="gmc-dim gmc-small">진단서에는 대화나 이름이 들어가지 않아요. 직접 복사해 원하는 AI에 붙여넣을 수 있어요. <a href="${README_URL}" target="_blank" rel="noopener noreferrer">도움말</a></div></div>`;
        h += '<div class="gmc-foot"><button class="menu_button gmc-primary" data-gmc-copy>이 답장 진단서 보기</button>';
        if (relevantRows(data).length > 1) h += '<button class="menu_button" data-gmc-recent>최근 진단서 보기</button>';
        return h + '</div>';
    }
    function openDetail(data) {
        if (!data) return;
        openOverlay(detailHtml(data), ov => {
            const local = ov.querySelector('.gmc-local');
            local?.addEventListener('toggle', () => {
                const d = state.details.get(data.id);
                const box = local.querySelector('[data-gmc-local]');
                box.replaceChildren();
                if (!local.open || !d) return;
                if (d.culprit) {
                    const match = document.createElement('p');
                    match.textContent = `${d.culprit.kind === 'lore' ? '로어북' : '확장'} [${d.culprit.label}]에 비슷한 글이 있어요. 캐시에 미친 영향은 알 수 없어요.`;
                    box.appendChild(match);
                }
                const pair = document.createElement('div');
                pair.className = 'gmc-diff';
                for (const [heading, snippet] of [['직전 요청', d.prevAround], ['이번 요청', d.curAround]]) {
                    const side = document.createElement('div');
                    side.textContent = heading;
                    const pre = document.createElement('pre');
                    pre.textContent = snippet;
                    side.appendChild(pre); pair.appendChild(side);
                }
                box.appendChild(pair);
            });
            ov.querySelector('[data-gmc-copy]')?.addEventListener('click', () => previewReport([data], true, () => openDetail(data)));
            ov.querySelector('[data-gmc-recent]')?.addEventListener('click', () => previewReport(relevantRows(data), false, () => openDetail(data)));
        });
    }
    function openMini(data, anchor) {
        document.querySelectorAll('.gmc-mini').forEach((m) => m.remove());
        const m = document.createElement('div');
        m.className = `gmc-mini ${themeClass()}`;
        m.innerHTML = `<b>${esc(data.model)}</b><div>${isMeasured(data) ? `${fmt(data.c)} / ${fmt(data.i)} tk` : esc(displayLabel(data))}</div><div class="gmc-dim">${esc(dataCause(data).short)}</div><button class="menu_button">자세히</button>`;
        document.body.appendChild(m);
        const r = anchor.getBoundingClientRect();
        m.style.top = `${Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 6)}px`;
        m.style.left = `${Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth))}px`;
        m.querySelector('button').addEventListener('click', () => { m.remove(); openDetail(data); });
        setTimeout(() => document.addEventListener('click', function off(ev) { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener('click', off); } }), 0);
    }

    function logHtml() {
        const rows = state.log;
        const latest = rows[0];
        const recent = relevantRows(latest).filter(isMeasured).slice(0, 20);
        const avg = recent.length ? Math.round(recent.reduce((a, e) => a + e.c, 0) / recent.reduce((a, e) => a + e.i, 0) * 100) : null;
        const streak = badStreak(latest);
        let h = `<div class="gmc-head"><div class="gmc-head-t"><b class="gmc-brand">${COIN}내 캐시 내놔 로그</b>${avg != null ? `<span class="gmc-dim">최근 평균 적중률 <b>${avg}%</b></span>` : ''}</div>
            <button type="button" class="gmc-x gmc-gear menu_button" data-gmc-settings aria-label="설정" title="설정"><span aria-hidden="true">⚙︎</span></button>
            <button type="button" class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div>`;
        h += `<div class="gmc-dim gmc-small gmc-pad">현재 채팅을 보는 동안만 기록해요. 채팅 전환·새로고침·확장 끄기 시 사라져요.</div>`;
        if (streak >= 3) h += `<div class="gmc-note gmc-pad">최근 ${streak}턴 연속 경고 기준 이하예요. 최근 진단서를 열어 수치를 비교해 보세요.</div>`;
        h += '<div class="gmc-body gmc-list">';
        if (!rows.length) h += '<div class="gmc-dim gmc-pad">아직 기록이 없어요. 메시지를 하나 보내 보세요.</div>';
        for (const e of rows) {
            const level = levelOf(e);
            const pctTxt = displayLabel(e);
            h += `<button class="gmc-row" data-gmc-row="${esc(e.id)}">${gaugeSvg(displayPct(e), level, e.cause === 'cold')}<span class="gmc-row-main"><b>${esc(e.model)}</b><span class="gmc-dim">${esc(timeStr(e.at))} · ${e.gap ? '+' + fmtGap(e.gap) : '—'}<span class="gmc-row-tk-m">${isMeasured(e) ? ` · ${fmt(e.c)} / ${fmt(e.i)} tk` : ''}</span></span></span><span class="gmc-row-tk">${isMeasured(e) ? `<b>${fmt(e.c)}</b> / ${fmt(e.i)} tk` : '<span class="gmc-dim">측정 불가</span>'}</span><span class="gmc-row-p"><b>${esc(pctTxt)}</b><span class="gmc-tag gmc-l-${level}">${esc(dataCause(e).short)}</span></span></button>`;
        }
        h += '</div><div class="gmc-foot">';
        if (latest) h += '<button class="menu_button gmc-primary" data-gmc-copyall>최근 진단서 보기</button>';
        return h + '<button class="menu_button" data-gmc-clear>기록 지우기</button></div>';
    }
    function openLog() {
        openOverlay(logHtml(), bindLog);
    }
    function bindLog(ov) {
        ov.querySelector('[data-gmc-settings]')?.addEventListener('click', openSettings);
        ov.querySelectorAll('[data-gmc-row]').forEach((b) => b.addEventListener('click', () => openDetail(findLogEntry(b.dataset.gmcRow))));
        ov.querySelector('[data-gmc-copyall]')?.addEventListener('click', () => previewReport(relevantRows(state.log[0]), false, openLog));
        ov.querySelector('[data-gmc-clear]')?.addEventListener('click', () => {
            if (!confirm('이번 채팅의 측정 기록과 칩을 지울까요? 대화 내용은 그대로 남아요.')) return;
            resetSession(); renderAllChips(); openLog();
        });
    }
    function refreshLogIfOpen() {
        if (overlay && overlay.querySelector('[data-gmc-clear]')) { const p = overlay.querySelector('.gmc-panel'); p.innerHTML = `<div class="gmc-handle"></div>${logHtml()}`; p.querySelectorAll('[data-gmc-close]').forEach((b) => b.addEventListener('click', closeOverlay)); bindLog(overlay); }
    }

    // ---------------------------------------------------------------- report / copy
    // Positive allowlist: never serialize a request, response, label, model, URL, ID or timestamp.
    const number = n => Number.isSafeInteger(n) && n >= 0 ? String(n) : '미확인';
    const percent = n => Number.isSafeInteger(n) && n >= 0 && n <= 100 ? n + '%' : '미확인';
    function changeSummary(e) {
        const d = state.details.get(e.id);
        if (e.cause === 'route') return '연결 변경';
        if (e.cause === 'first') return '첫 기록';
        if (!d || prefixOf(e) == null) return '비교 불가';
        if (d.breakAt < 0) return '기존 글 유지';
        if (d.breakAt >= d.count) return '끝부분 누락';
        const kind = d.culprit?.kind === 'lore' ? '로어북과 유사' :
            d.culprit?.kind === 'ext' ? '확장 글과 유사' : '글 변경';
        return `${number(d.breakAt + 1)}번째/${number(d.count)}개 · ${kind}`;
    }
    function buildReport(entries, single) {
        const rows = entries.slice(0, single ? 1 : 10);
        const lines = [
            '실리태번에서 프롬프트 캐시를 사용하고 있어요. 아래 기록을 초보자도 이해할 수 있게 설명해 주세요.',
            '확인된 사실과 추측을 구분하고, 설정을 바꾸기 전에 가장 먼저 확인할 한 가지와 확인 방법을 알려 주세요.',
            '문제가 확인되지 않으면 그대로 사용해도 되는지 알려 주세요. 정보가 부족해도 대화 원문이나 인증 정보는 요청하지 마세요.',
            '',
            `내 캐시 내놔 v${VERSION} 베타 · ${single ? '선택한 답장' : '같은 채팅·연결의 최근 기록 (최신순)'}`,
            '전체 입력, 재사용, 새로 저장은 토큰 수예요. 미확인은 0이 아니에요.',
            '앞부분 일치율은 글자 기준이에요. 글 변경이나 요청 간격만으로 캐시 미사용 원인이나 만료 여부는 알 수 없어요.',
            '',
            '| 순서 | 전체 입력 | 재사용 | 새로 저장 | 캐시 적중률 | 앞부분 일치율 | 요청 간격(초) | 글 비교 | 응답 방식 |',
            '|---|---|---|---|---|---|---|---|---|',
        ];
        rows.forEach((e, idx) => {
            const stream = state.details.get(e.id)?.stream;
            const mode = stream === true ? '스트리밍' : stream === false ? '일반' : '미확인';
            lines.push(`| ${idx + 1} | ${number(e.i)} | ${number(e.c)} | ${number(e.w)} | ${percent(e.p)} | ${percent(e.q)} | ${Number.isSafeInteger(e.gap) && e.gap > 0 ? number(Math.round(e.gap / 1000)) : '–'} | ${changeSummary(e)} | ${mode} |`);
        });
        return lines.join('\n');
    }
    function previewReport(entries, single, back) {
        const report = buildReport(entries, single);
        const epoch = state.epoch;
        openOverlay(`<div class="gmc-head"><b>AI에 물어볼 진단서</b><button class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div>
            <div class="gmc-body"><div>${single ? '선택한 답장 1건' : '같은 채팅·연결에서 최근 ' + Math.min(entries.length, 10) + '건'}의 수치와 글 변경 유형만 담았어요. 대화·프롬프트 원문, 이름, 모델명, 주소, API 키는 제외했어요.</div>
            <div class="gmc-dim">아래 내용만 복사돼요. AI에 자동으로 보내지 않아요. 다른 서비스에 붙여넣기 전에 내용을 확인해 주세요.</div>
            <textarea class="gmc-copybox" aria-label="복사할 진단서" readonly spellcheck="false">${esc(report)}</textarea></div>
            <div class="gmc-foot"><button class="menu_button" data-gmc-back>돌아가기</button><button class="menu_button gmc-primary" data-gmc-confirm>진단서 복사</button></div>`, ov => {
            ov.querySelector('[data-gmc-back]').addEventListener('click', back);
            ov.querySelector('[data-gmc-confirm]').addEventListener('click', e => {
                if (epoch !== state.epoch || state.sessionChat !== chatKey()) return closeOverlay();
                copyText(report, e.currentTarget);
            });
        });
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
  <div class="inline-drawer-toggle inline-drawer-header"><b class="gmc-brand">${COIN}내 캐시 내놔 <small>베타</small></b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
   <div class="gmc-preferences">
    <label class="checkbox_label"><input type="checkbox" id="gmc_enabled"> <b>켜기</b></label>
    <div class="gmc-status gmc-dim" id="gmc_status"></div>
    <button type="button" class="menu_button" id="gmc_open_log">로그 열기</button>
    <div class="inline-drawer gmc-sub-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><span>부가 설정</span><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content">
        <h4>보이는 것</h4>
        <label>칩 크기 <select id="gmc_chipSize" class="text_pole"><option value="small">작게</option><option value="detail">자세히</option></select></label>
        <label>칩 위치 <select id="gmc_chipPosition" class="text_pole"><option value="buttons">버튼 줄 오른쪽</option><option value="bottom">메시지 맨 아래</option><option value="meta">#번호 옆 (PC)</option></select></label>
        <label>칩을 누르면 <select id="gmc_chipClick" class="text_pole"><option value="detail">바로 상세</option><option value="mini">미니 팝업 먼저</option></select></label>
        <label class="checkbox_label"><input type="checkbox" id="gmc_showElapsed"> 마지막 요청 후 지난 시간 표시</label>
        <label>테마 <select id="gmc_theme" class="text_pole"><option value="auto">실리태번 따라가기</option><option value="light">밝게</option><option value="dark">어둡게</option></select></label>
        <h4>측정</h4>
        <label>요청 간격 참고 시간 <select id="gmc_ttlMode" class="text_pole"><option value="auto">기본 (5분, 참고용)</option><option value="manual">직접 입력</option></select></label>
        <label id="gmc_ttl_row">참고 시간(분) <input type="number" id="gmc_ttlMinutes" class="text_pole" min="1" max="120"></label>
        <label>경고 기준 % <input type="number" id="gmc_warnPct" class="text_pole" min="0" max="100"></label>
        <h4>기록</h4>
        <label>임시 로그 개수 <input type="number" id="gmc_logSize" class="text_pole" min="10" max="1000"></label>
        <small class="gmc-dim">채팅을 바꾸거나 새로고침하거나 확장을 끄면 칩과 기록이 사라져요. 진단서에는 대화 원문이 들어가지 않아요.</small>
      </div>
    </div>
    <div class="gmc-guide"><a href="${README_URL}" target="_blank" rel="noopener noreferrer">사용 안내서 ↗</a> <small class="gmc-dim">v${VERSION} 베타</small></div>
    <small class="gmc-dim">추가 AI 호출 없이 확인해요. 진단서를 자동으로 보내지 않아요.</small>
   </div>
  </div>
</div>`;
    }
    // Reuse the bound controls so both entry points share values, IDs and listeners.
    function openSettings() {
        mountSettings();
        const form = document.querySelector('.gmc-preferences');
        if (!form) return;
        const home = form.parentElement;
        openOverlay(`<div class="gmc-head"><b class="gmc-brand gmc-head-t">${COIN}내 캐시 내놔 설정 <small>베타</small></b>
            <button type="button" class="gmc-x menu_button" data-gmc-close aria-label="닫기">✕</button></div>
            <div class="gmc-body gmc-settings"></div>`, ov => {
            restoreSettings = () => home.appendChild(form);
            ov.querySelector('.gmc-body').appendChild(form);
            ov.querySelector('[role="dialog"]').setAttribute('aria-label', '내 캐시 내놔 설정');
            ov.querySelector('[data-gmc-close]').focus();
        });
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
        const bindNum = (k, min, max, after) => { const el = wrap.querySelector(`#gmc_${k}`); el.value = s[k]; el.addEventListener('change', () => { const n = Number(el.value); const v = Math.max(min, Math.min(max, el.value.trim() !== '' && Number.isFinite(n) ? Math.trunc(n) : DEFAULTS[k])); el.value = v; settings()[k] = v; save(); after?.(); }); };
        bindCheck('enabled', () => { applyEnabled(); updateStatus(); });
        bindSel('chipSize', renderAllChips);
        bindSel('chipPosition', renderAllChips);
        bindSel('chipClick');
        bindCheck('showElapsed', updateElapsed);
        bindSel('theme', () => {
            if (overlay) overlay.className = `gmc-overlay ${themeClass()}`;
        });
        bindSel('ttlMode', () => { toggleTtlRow(); renderAllChips(); });
        bindNum('ttlMinutes', 1, 120, renderAllChips);
        bindNum('warnPct', 0, 100, renderAllChips);
        bindNum('logSize', 10, 1000, () => { trimLog(); updateStatus(); });
        wrap.querySelector('#gmc_open_log').addEventListener('click', openLog);
        const toggleTtlRow = () => { wrap.querySelector('#gmc_ttl_row').style.display = settings().ttlMode === 'manual' ? '' : 'none'; };
        toggleTtlRow();
        updateStatus();
    }
    function updateStatus() {
        const el = document.getElementById('gmc_status');
        if (!el) return;
        const s = settings();
        el.textContent = s.enabled ? `작동 중 · 임시 기록 ${state.log.length}개` : '꺼짐 · 요청을 보지도, 기록하지도 않아요';
    }
    function applyEnabled() {
        const on = settings().enabled;
        document.body.classList.toggle('gmc-off', !on);
        if (!on) { resetSession(); closeOverlay(); document.querySelectorAll('.gmc-mini').forEach(el => el.remove()); }
        renderAllChips();
        updateElapsed();
    }

    function mountWand() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('gmc_wand')) return;
        const item = document.createElement('div');
        item.id = 'gmc_wand';
        item.className = 'list-group-item flex-container flexGap5';
        item.innerHTML = `<span class="gmc-coin extensionsMenuExtensionButton" aria-hidden="true"></span><span>내 캐시 내놔</span>`;
        item.setAttribute('role', 'button');
        item.tabIndex = 0;
        item.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); item.click(); }
        });
        item.addEventListener('click', openLog);
        menu.appendChild(item);
    }

    // ---------------------------------------------------------------- events
    function init() {
        const c = ctx();
        const ev = c.eventSource, T = c.event_types;
        settings();
        ev.on(T.GENERATION_STARTED, generationStarted);
        if (T.WORLD_INFO_ACTIVATED) ev.on(T.WORLD_INFO_ACTIVATED, entries => {
            if (settings().enabled && state.active && Array.isArray(entries))
                state.activated = entries.map(e => ({ content: e.content, comment: e.comment, key: e.key }));
        });
        ev.on(T.MESSAGE_RECEIVED, messageReceived);
        if (T.GENERATION_ENDED) ev.on(T.GENERATION_ENDED, () => generationEnded());
        if (T.GENERATION_STOPPED) ev.on(T.GENERATION_STOPPED, () => generationEnded(true));
        const rerender = (id) => { if (settings().enabled) setTimeout(() => renderChip(Number(id)), 0); };
        ev.on(T.CHARACTER_MESSAGE_RENDERED, rerender);
        if (T.MESSAGE_SWIPED) ev.on(T.MESSAGE_SWIPED, rerender);
        if (T.MESSAGE_UPDATED) ev.on(T.MESSAGE_UPDATED, rerender);
        if (T.MESSAGE_EDITED) ev.on(T.MESSAGE_EDITED, rerender);
        if (T.MORE_MESSAGES_LOADED) ev.on(T.MORE_MESSAGES_LOADED, () => setTimeout(renderAllChips, 0));
        ev.on(T.CHAT_CHANGED, () => {
            resetSession(); closeOverlay(); document.querySelectorAll(".gmc-mini").forEach(el => el.remove());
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
        console.log(`[GMC] 내 캐시 내놔 ${VERSION} 베타 loaded`);
    }

    // Node-only test access. The browser never exposes the prompt state.
    if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined' && process.versions?.node) module.exports = {
        compare, normalizeUsage, readUsage, findCulprit, classify, buildSegments, pctOf, prefixPctOf,
        levelOf, gaugeSvg, buildReport, displayLabel, settings, generationStarted, generationEnded,
        messageReceived, resetSession, beginRecord, finishRecord, getData, state, detailHtml, logHtml, openLog, openDetail,
    };

    if (typeof jQuery === 'function') jQuery(() => { try { init(); } catch (e) { console.error('[GMC] init failed'); } });
})();
