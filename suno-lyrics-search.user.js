// ==UserScript==
// @name         Suno Lyrics Search
// @namespace    suno-lyrics-search
// @version      1.2.2
// @description  Поиск публичных треков Suno по тексту песни (не по тегам и не по названию)
// @match        https://suno.com/*
// @match        https://*.suno.com/*
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/obrradioend/suno-lyrics-search/main/suno-lyrics-search.user.js
// @updateURL    https://raw.githubusercontent.com/obrradioend/suno-lyrics-search/main/suno-lyrics-search.user.js
// ==/UserScript==

(function () {
    'use strict';

    var API = 'https://studio-api.prod.suno.com/api/search';
    var PAGE_SIZE = 20;
    var MAX_INDEX = 200;          // глубже сервер отдаёт пусто

    var state = {
        term: '',
        rank: 'most_relevant',
        exact: false,
        from: 0,
        hasMore: false,
        hits: [],
        shown: {},
        busy: false
    };

    // ── Auth ────────────────────────────────────────────────────────────
    function cookieValue(name) {
        var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : '';
    }

    function isJwt(value) {
        return !!value && value.split('.').length === 3;
    }

    // Suno keeps the access JWT in the readable __session cookie.
    // Clerk sometimes splits a long cookie into __session_<suffix> chunks.
    function sessionToken() {
        var base = cookieValue('__session');
        if (isJwt(base)) return base;
        var parts = document.cookie.split(';')
            .map(function (s) { return s.trim(); })
            .filter(function (c) { return c.indexOf('__session_') === 0; })
            .map(function (c) { return decodeURIComponent(c.slice(c.indexOf('=') + 1)); });
        var joined = parts.join('');
        return isJwt(joined) ? joined : '';
    }

    function deviceId() {
        var device = cookieValue('suno_device_id');
        if (device) return device;
        var m = document.cookie.match(/(?:^|; )ab\.storage\.deviceId[^=]*=([^;]+)/);
        if (m) {
            var found = decodeURIComponent(m[1]).match(/g[:%]3A([a-f0-9-]+)/);
            if (found) return found[1];
        }
        var stored = localStorage.getItem('sls-device-id');
        if (stored) return stored;
        var id = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            var r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
        localStorage.setItem('sls-device-id', id);
        return id;
    }

    function browserToken() {
        return JSON.stringify({ token: btoa(JSON.stringify({ timestamp: Date.now() })) });
    }

    function jwt() {
        var token = sessionToken();
        if (token) return Promise.resolve(token);
        try {
            if (window.Clerk && window.Clerk.session && window.Clerk.session.getToken) {
                return window.Clerk.session.getToken().catch(function () { return null; });
            }
        } catch (e) { /* ignore */ }
        return Promise.resolve(null);
    }

    function apiSearch(term, from, rank) {
        return jwt().then(function (token) {
            var headers = {
                'Content-Type': 'application/json',
                'browser-token': browserToken(),
                'device-id': deviceId()
            };
            if (token) headers['authorization'] = 'Bearer ' + token;
            return fetch(API, {
                method: 'POST',
                headers: headers,
                credentials: 'include',
                body: JSON.stringify({
                    search_queries: [{
                        name: 'lyrics',
                        search_type: 'lyrics',
                        term: term,
                        from_index: from,
                        size: PAGE_SIZE,
                        rank_by: rank,
                        is_public: true
                    }]
                })
            });
        }).then(function (res) {
            if (res.status === 401) throw new Error('сессия истекла — обновите страницу suno.com');
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        }).then(function (data) {
            var block = ((data || {}).result || {}).lyrics;
            if (!block) throw new Error('Сервер не вернул результат «lyrics»');
            return {
                total: block.total_hits || 0,
                clips: block.result || []
            };
        });
    }

    // ── Helpers ─────────────────────────────────────────────────────────
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function lyricsOf(clip) {
        return ((clip.metadata || {}).prompt || '');
    }

    function snippet(text, term) {
        var flat = text.replace(/\s+/g, ' ').trim();
        if (!flat) return '';
        var i = flat.toLowerCase().indexOf(term.toLowerCase());
        if (i < 0) return esc(flat.slice(0, 140)) + (flat.length > 140 ? '…' : '');
        var start = Math.max(0, i - 50);
        var chunk = flat.slice(start, start + 160);
        var cut = chunk.toLowerCase().indexOf(term.toLowerCase());
        if (cut < 0) return chunk;
        return (start > 0 ? '…' : '') +
            esc(chunk.slice(0, cut)) + '<mark>' + esc(chunk.slice(cut, cut + term.length)) + '</mark>' +
            esc(chunk.slice(cut + term.length)) + '…';
    }

    function plays(n) {
        n = n || 0;
        if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
        return String(n);
    }

    // ── UI ──────────────────────────────────────────────────────────────
    var panel, input, list, status, moreBtn, rankSel, exactBox;

    function build() {
        var btn = document.createElement('button');
        btn.id = 'sls-open';
        btn.textContent = '🎤 Текст';
        btn.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483646;' +
            'background:linear-gradient(135deg,#8b5cf6,#6d28d9);color:#fff;border:none;' +
            'border-radius:10px;padding:10px 14px;font:600 13px system-ui,sans-serif;cursor:pointer;' +
            'box-shadow:0 6px 20px rgba(0,0,0,.35);';
        btn.onclick = function () {
            panel.style.display = panel.style.display === 'none' ? 'flex' : 'none';
            if (panel.style.display === 'flex') input.focus();
        };
        document.body.appendChild(btn);

        panel = document.createElement('div');
        panel.id = 'sls-panel';
        panel.style.cssText = 'display:none;position:fixed;right:18px;bottom:70px;z-index:2147483647;' +
            'width:min(520px,94vw);max-height:78vh;flex-direction:column;gap:10px;padding:14px;' +
            'background:rgba(18,18,26,.97);backdrop-filter:blur(12px);color:#fff;' +
            'border:1px solid rgba(139,92,246,.45);border-radius:14px;' +
            'box-shadow:0 12px 40px rgba(0,0,0,.55);font:13px system-ui,sans-serif;';

        var head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:center;gap:8px;';
        var version = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '1.2.2';
        head.innerHTML = '<b style="font-size:14px">Поиск по тексту песни</b>' +
            '<span style="color:#6f6f85;font-size:11px">v' + version + '</span>';
        var close = document.createElement('button');
        close.textContent = '×';
        close.style.cssText = 'margin-left:auto;background:none;border:none;color:#999;font-size:18px;cursor:pointer;';
        close.onclick = function () { panel.style.display = 'none'; };
        head.appendChild(close);

        var row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;';

        input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'строка из песни, например: и снова дождь стучит';
        input.style.cssText = 'flex:1;min-width:0;background:#0f0f16;color:#fff;' +
            'border:1px solid #3a3a4a;border-radius:8px;padding:8px 10px;font-size:13px;';
        input.onkeydown = function (e) {
            if (e.key === 'Enter') run(true);
            if (e.key === 'Escape') panel.style.display = 'none';
        };

        var go = document.createElement('button');
        go.textContent = 'Найти';
        go.style.cssText = 'background:#8b5cf6;color:#fff;border:none;border-radius:8px;' +
            'padding:8px 14px;font-weight:600;cursor:pointer;';
        go.onclick = function () { run(true); };

        row.appendChild(input);
        row.appendChild(go);

        var opts = document.createElement('div');
        opts.style.cssText = 'display:flex;gap:12px;align-items:center;flex-wrap:wrap;color:#b9b9c9;font-size:12px;';

        rankSel = document.createElement('select');
        rankSel.style.cssText = 'background:#0f0f16;color:#ddd;border:1px solid #3a3a4a;border-radius:6px;padding:3px 6px;';
        [['most_relevant', 'по релевантности'], ['play_count', 'по прослушиваниям'], ['trending', 'по тренду']]
            .forEach(function (o) {
                var opt = document.createElement('option');
                opt.value = o[0];
                opt.textContent = o[1];
                rankSel.appendChild(opt);
            });

        var label = document.createElement('label');
        label.style.cssText = 'display:flex;gap:5px;align-items:center;cursor:pointer;';
        exactBox = document.createElement('input');
        exactBox.type = 'checkbox';
        exactBox.onchange = function () {
            state.exact = exactBox.checked;
            if (!state.hits.length) return;
            render(true, state.hits);
            refreshStatus('');
        };
        label.appendChild(exactBox);
        label.appendChild(document.createTextNode('только где строка есть в тексте'));

        opts.appendChild(rankSel);
        opts.appendChild(label);

        status = document.createElement('div');
        status.style.cssText = 'color:#8f8fa3;font-size:12px;min-height:16px;';

        list = document.createElement('div');
        list.style.cssText = 'overflow-y:auto;display:flex;flex-direction:column;gap:8px;flex:1;';

        moreBtn = document.createElement('button');
        moreBtn.textContent = 'Показать ещё';
        moreBtn.style.cssText = 'display:none;background:#242433;color:#ddd;border:1px solid #3a3a4a;' +
            'border-radius:8px;padding:8px;font-weight:600;cursor:pointer;';
        moreBtn.onclick = function () { run(false); };

        panel.appendChild(head);
        panel.appendChild(row);
        panel.appendChild(opts);
        panel.appendChild(status);
        panel.appendChild(list);
        panel.appendChild(moreBtn);
        document.body.appendChild(panel);
    }

    // One shared audio element, so only one track plays at a time.
    var player = null;
    var playingBtn = null;

    function stopPlayback() {
        if (player && !player.paused) player.pause();
        if (playingBtn) {
            playingBtn.textContent = '▶';
            playingBtn.title = 'Играть';
            playingBtn = null;
        }
    }

    // The search answer often gives audio_url = ".../api/forbidden" (HTTP 403).
    // The real files sit in media_urls, or in video_url as a last resort.
    function audioUrls(clip) {
        var urls = [];
        var main = clip.audio_url || '';
        if (main && main.indexOf('/api/forbidden') < 0) urls.push(main);
        (clip.media_urls || []).forEach(function (m) {
            if (m && m.url && urls.indexOf(m.url) < 0) urls.push(m.url);
        });
        if (clip.video_url && urls.indexOf(clip.video_url) < 0) urls.push(clip.video_url);
        return urls;
    }

    function resetPlayIcon(btn) {
        if (!btn) return;
        btn.textContent = '▶';
        btn.title = 'Играть';
        btn.setAttribute('aria-label', 'Играть');
    }

    function togglePlay(clip, btn) {
        var urls = audioUrls(clip);
        if (!urls.length) {
            status.textContent = 'У этого трека нет рабочей ссылки на аудио.';
            return;
        }
        if (playingBtn === btn) {
            if (player) player.pause();
            resetPlayIcon(btn);
            playingBtn = null;
            return;
        }
        if (playingBtn && playingBtn !== btn) resetPlayIcon(playingBtn);
        if (!player) {
            player = new Audio();
            player.preload = 'none';
        }

        var index = 0;

        function fail() {
            resetPlayIcon(btn);
            playingBtn = null;
            status.textContent = 'Не удалось включить этот трек.';
        }

        function start() {
            var url = urls[index];
            if (player.src !== url) player.src = url;
            btn.textContent = '⏸';
            btn.title = 'Стоп';
            btn.setAttribute('aria-label', 'Стоп');
            playingBtn = btn;
            player.play().catch(function (e) {
                if (e && e.name === 'NotAllowedError') {
                    resetPlayIcon(btn);
                    playingBtn = null;
                    status.textContent = 'Браузер не дал включить звук. Нажмите «Играть» ещё раз.';
                    return;
                }
                next();
            });
        }

        function next() {
            index++;
            if (index >= urls.length) { fail(); return; }
            start();
        }

        player.onended = function () {
            resetPlayIcon(btn);
            playingBtn = null;
        };
        player.onerror = function () {
            if (playingBtn === btn) next();
        };

        start();
    }

    function card(clip, term, index) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:10px;padding:8px;border-radius:10px;' +
            'background:#1b1b26;color:#fff;';

        var num = document.createElement('span');
        num.textContent = String(index);
        num.style.cssText = 'flex:none;align-self:center;min-width:26px;height:26px;padding:0 5px;' +
            'display:flex;align-items:center;justify-content:center;border-radius:13px;' +
            'background:#8b5cf6;color:#fff;font:700 12px system-ui,sans-serif;';

        var link = document.createElement('a');
        link.href = 'https://suno.com/song/' + clip.id;
        link.target = '_blank';
        link.rel = 'noopener';
        link.title = 'Открыть трек';
        link.style.cssText = 'flex:none;display:block;';

        var img = document.createElement('img');
        img.src = clip.image_url || '';
        img.alt = '';
        img.style.cssText = 'width:52px;height:52px;border-radius:8px;object-fit:cover;' +
            'display:block;background:#2a2a38;';
        link.appendChild(img);

        var body = document.createElement('div');
        body.style.cssText = 'min-width:0;flex:1;';

        var lyric = lyricsOf(clip);
        var hasLine = !!term && lyric.toLowerCase().indexOf(term.toLowerCase()) >= 0;

        var title = document.createElement('a');
        title.href = 'https://suno.com/song/' + clip.id;
        title.target = '_blank';
        title.rel = 'noopener';
        title.textContent = clip.title || 'Без названия';
        title.style.cssText = 'display:block;font-weight:600;font-size:13px;color:#fff;' +
            'text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';

        var meta = document.createElement('div');
        meta.style.cssText = 'color:#9a9ab0;font-size:11px;margin:1px 0 4px;';
        meta.innerHTML = esc(clip.display_name || clip.handle || '') +
            ' · ' + plays(clip.play_count) + ' прослушиваний' +
            (hasLine ? ' · <span style="color:#4ade80">строка в тексте</span>' : '');

        var text = document.createElement('div');
        text.style.cssText = 'color:#c9c9d8;font-size:11px;line-height:1.35;max-height:44px;overflow:hidden;';
        text.innerHTML = snippet(lyric, term);

        body.appendChild(title);
        body.appendChild(meta);
        body.appendChild(text);

        var play = document.createElement('button');
        play.type = 'button';
        play.textContent = '▶';
        play.title = 'Играть';
        play.setAttribute('aria-label', 'Играть');
        play.style.cssText = 'flex:none;align-self:center;width:34px;height:34px;border-radius:17px;' +
            'background:#8b5cf6;color:#fff;border:none;font-size:13px;cursor:pointer;' +
            'display:flex;align-items:center;justify-content:center;padding:0;';
        play.onclick = function (e) {
            e.preventDefault();
            e.stopPropagation();
            togglePlay(clip, play);
        };

        row.appendChild(num);
        row.appendChild(link);
        row.appendChild(body);
        row.appendChild(play);
        return row;
    }

    // The server hit counter is not usable: it counts loose matches,
    // changes between pages (197, 198) and jumps to 10000 on deep pages.
    // Show only numbers of cards that are really on screen.
    function refreshStatus(note) {
        var shown = list.children.length;
        var line = 'Найдено: ' + shown + (state.exact ? ' (строка есть в тексте)' : '');
        line += state.hasMore
            ? ' · есть ещё, нажмите «Показать ещё»'
            : (state.exact ? ' · больше совпадений со строкой нет' : ' · это весь список');
        status.textContent = line + (note ? ' · ' + note : '');
        if (!state.hits.length) status.textContent = 'Ничего не найдено.';
    }

    // reset=true: clear the list and show the given clips.
    // reset=false: append only clips that are not on screen yet, so
    // "Показать ещё" never adds a track twice.
    function render(reset, clips) {
        if (reset) {
            list.innerHTML = '';
            state.shown = {};
        }
        var needle = state.term.toLowerCase();
        (clips || []).forEach(function (clip) {
            if (!clip.id || state.shown[clip.id]) return;
            if (state.exact && lyricsOf(clip).toLowerCase().indexOf(needle) < 0) return;
            state.shown[clip.id] = 1;
            list.appendChild(card(clip, state.term, list.children.length + 1));
        });
        moreBtn.style.display = (state.hasMore && state.hits.length) ? 'block' : 'none';
    }

    // The server answers a lyrics query with many tracks that do not contain
    // the line at all. With the exact filter on, one page can add no cards,
    // so "Показать ещё" looks frozen. Skip such pages automatically.
    var SKIP_PAGES = 8;

    function run(reset) {
        var term = input.value.trim();
        if (!term) { status.textContent = 'Введите строку из песни.'; return; }
        if (state.busy) return;

        if (reset) {
            state.term = term;
            state.from = 0;
            state.hits = [];
            state.shown = {};
            state.hasMore = false;
            list.innerHTML = '';
            stopPlayback();
        } else if (state.from >= MAX_INDEX) {
            return;
        }

        state.rank = rankSel.value;
        state.exact = exactBox.checked;
        state.busy = true;
        status.textContent = 'Ищу…';
        moreBtn.style.display = 'none';

        var first = reset;
        var skipped = 0;

        function step() {
            apiSearch(state.term, state.from, state.rank).then(function (res) {
                var before = list.children.length;
                var fresh = first ? res.clips : state.hits.concat(res.clips);
                var seen = {};
                state.hits = fresh.filter(function (c) {
                    if (!c.id || seen[c.id]) return false;
                    seen[c.id] = 1;
                    return true;
                });
                state.from = Math.min(state.from + (res.clips || []).length, MAX_INDEX);
                state.hasMore = (res.clips || []).length > 0 && state.from < MAX_INDEX;
                render(first, res.clips);
                first = false;

                var added = list.children.length - before;
                var canMore = state.hasMore && state.hits.length;
                if (state.exact && added === 0 && canMore && ++skipped <= SKIP_PAGES) {
                    status.textContent = 'Ищу… пропускаю страницы без строки (' + skipped + ')';
                    step();
                    return;
                }
                state.busy = false;
                refreshStatus('');
            }).catch(function (e) {
                state.busy = false;
                status.textContent = 'Ошибка: ' + e.message;
            });
        }

        step();
    }

    function init() {
        if (document.getElementById('sls-open')) return;
        if (!document.body) { setTimeout(init, 500); return; }
        build();
    }

    init();
    // SPA navigation: the panel lives on <body>, so it survives route changes.
    window.addEventListener('popstate', init);
})();
