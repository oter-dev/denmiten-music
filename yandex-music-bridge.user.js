// ==UserScript==
// @name         Yandex Music Link-Parser Bridge
// @namespace    http://oterworlds.xyz/
// @version      11.1
// @description  Отправка трека, статуса и таймкодов из Яндекс Музыки в OBS в реальном времени
// @author       oter-dev
// @match        https://music.yandex.ru/*
// @match        https://music.yandex.by/*
// @match        https://music.yandex.kz/*
// @match        https://music.yandex.com/*
// @match        https://music.yandex.ua/*
// @connect      yandex-bridge.kirillselivonchik0.workers.dev
// @updateURL    https://raw.githubusercontent.com/oter-dev/denmiten-music/main/yandex-music-bridge.user.js
// @downloadURL  https://raw.githubusercontent.com/oter-dev/denmiten-music/main/yandex-music-bridge.user.js
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @inject-into  content
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const WORKER_URL = 'https://yandex-bridge.kirillselivonchik0.workers.dev/';
    const HEARTBEAT_MS = 5000;
    const POLL_INTERVAL_MS = 250;
    const SEEK_THRESHOLD_SEC = 1.5;

    let lastMetaKey = '';
    let lastSentPlaying = null;
    let lastSentPosition = 0;
    let lastSentDuration = 0;
    let lastSentAt = 0;

    let isSending = false;
    let pendingData = null;
    let debounceTimer = null;

    function queryFirst(root, selectors) {
        if (!root) return null;
        for (const sel of selectors) {
            const el = root.querySelector(sel);
            if (el) return el;
        }
        return null;
    }

    function sendData(data) {
        if (isSending) {
            pendingData = data;
            return;
        }
        isSending = true;

        const payload = {
            ...data,
            sentAt: Date.now()
        };

        const finish = () => {
            isSending = false;
            if (pendingData) {
                const next = pendingData;
                pendingData = null;
                sendData(next);
            }
        };

        try {
            GM_xmlhttpRequest({
                method: 'POST',
                url: WORKER_URL,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                timeout: 4000,
                onload: function (res) {
                    if (res.status < 200 || res.status >= 300) {
                        console.warn('[OBS Bridge] Ошибка сервера:', res.status);
                    }
                    finish();
                },
                onerror: finish,
                ontimeout: finish
            });
        } catch (err) {
            console.error('[OBS Bridge] Ошибка GM_xmlhttpRequest:', err);
            finish();
        }
    }

    function normalizeCover(url) {
        if (!url) return '';
        let cleanUrl = String(url).replace(/^url\(['"]?/, '').replace(/['"]?\)$/, '');
        if (cleanUrl.startsWith('//')) cleanUrl = 'https:' + cleanUrl;
        return cleanUrl.replace(/(?:\/m?\d+x\d+|%%)(?=[?#]|$)/, (m) =>
            m.startsWith('/') ? '/400x400' : '400x400'
        );
    }

    function parseTimeToSeconds(str) {
        if (!str || typeof str !== 'string') return null;
        const clean = str.trim();
        if (clean.startsWith('-')) return null;
        const match = clean.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (!match) return null;

        if (match[3] !== undefined) {
            return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        }
        return Number(match[1]) * 60 + Number(match[2]);
    }

    function getExternalApiData() {
        const sources = [];
        try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.externalAPI) sources.push(unsafeWindow.externalAPI); } catch (_) {}
        try { if (window.wrappedJSObject?.externalAPI) sources.push(window.wrappedJSObject.externalAPI); } catch (_) {}

        for (const api of sources) {
            try {
                const track = api.getCurrentTrack?.();
                const progress = api.getProgress?.();
                const isPlaying = typeof api.isPlaying === 'function' ? Boolean(api.isPlaying()) : null;

                if (track || progress) {
                    const artists = Array.isArray(track?.artists)
                        ? track.artists.map((a) => a?.title).filter(Boolean).join(', ')
                        : '';
                    return {
                        title: track?.title ? String(track.title).trim() : '',
                        artist: artists,
                        cover: track?.cover ? 'https://' + String(track.cover).replace(/^https?:\/\//, '') : '',
                        isPlaying,
                        position: Number.isFinite(progress?.position) ? Number(progress.position) : null,
                        duration: Number.isFinite(progress?.duration) ? Number(progress.duration) : null
                    };
                }
            } catch (_) {}
        }
        return null;
    }

    function getMediaSessionData() {
        const candidates = [];
        try { if (window.wrappedJSObject?.navigator?.mediaSession) candidates.push(window.wrappedJSObject.navigator.mediaSession); } catch (_) {}
        try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.navigator?.mediaSession) candidates.push(unsafeWindow.navigator.mediaSession); } catch (_) {}
        try { if (navigator.mediaSession) candidates.push(navigator.mediaSession); } catch (_) {}

        let title = '';
        let artist = '';
        let cover = '';
        let playbackState = 'none';

        for (const ms of candidates) {
            try {
                if (playbackState === 'none' && ms.playbackState && ms.playbackState !== 'none') {
                    playbackState = String(ms.playbackState);
                }
                if (!title && ms.metadata?.title) {
                    title = String(ms.metadata.title).trim();
                    artist = String(ms.metadata.artist || '').trim();
                    const artworks = ms.metadata.artwork;
                    if (artworks && artworks.length > 0) {
                        cover = String(artworks[artworks.length - 1].src || '');
                    }
                }
            } catch (_) {}
        }

        return { title, artist, cover, playbackState };
    }

    function getAudioElementProgress() {
        const mediaEls = Array.from(document.querySelectorAll('audio, video'));
        let best = null;
        for (const el of mediaEls) {
            if (!Number.isFinite(el.duration) || el.duration <= 0) continue;
            if (!el.paused) {
                return {
                    position: el.currentTime,
                    duration: el.duration,
                    isPlaying: true
                };
            }
            if (!best || el.currentTime > 0) {
                best = {
                    position: el.currentTime,
                    duration: el.duration,
                    isPlaying: !el.paused
                };
            }
        }
        return best;
    }

    function findPlayerBar() {
        const selectors = [
            '[class*="PlayerBarDesktop"]',
            '[class*="PlayerBarMobile"]',
            '[class*="PlayerBar"]',
            '[data-test-id*="PLAYER" i]',
            '[data-testid*="PLAYER" i]',
            'footer',
            '.bar'
        ];
        for (const sel of selectors) {
            const elements = document.querySelectorAll(sel);
            for (const el of elements) {
                if (el.querySelector('button') && (el.querySelector('a[href*="/track/"]') || el.textContent.length > 5)) {
                    return el;
                }
            }
        }
        return document.body;
    }

    function getDomTimeProgress(playerBar) {
        if (!playerBar) return { position: null, duration: null };

        let position = null;
        let duration = null;

        const slider = playerBar.querySelector('[role="slider"], input[type="range"]');
        if (slider) {
            const val = Number(slider.getAttribute('aria-valuenow') ?? slider.value);
            const max = Number(slider.getAttribute('aria-valuemax') ?? slider.max);
            if (Number.isFinite(max) && max > 10 && Number.isFinite(val) && val >= 0) {
                position = val;
                duration = max;
            }
        }

        const timeCandidates = [];
        const nodes = playerBar.querySelectorAll('span, div, time');
        for (const node of nodes) {
            if (node.children.length > 0) continue;
            const sec = parseTimeToSeconds(node.textContent);
            if (sec !== null) {
                timeCandidates.push(sec);
            }
        }

        if (timeCandidates.length >= 2) {
            const domPos = timeCandidates[0];
            const domDur = timeCandidates[timeCandidates.length - 1];
            if (domDur >= domPos && domDur > 0) {
                if (duration === null || Math.abs(duration - domDur) > 2) {
                    position = domPos;
                    duration = domDur;
                } else if (position !== null && Math.abs(position - domPos) > 2) {
                    position = domPos;
                }
            }
        }

        return { position, duration };
    }

    function getDomState(playerBar) {
        if (!playerBar) {
            return { title: '', artist: '', cover: '', isPlaying: null, position: null, duration: null };
        }

        let title = '';
        const titleEl = queryFirst(playerBar, [
            '[data-test-id="TRACK_TITLE"]',
            '[data-testid="TRACK_TITLE"]',
            'a[href*="/track/"]',
            '[class*="Meta_title"]',
            '[class*="TrackTitle"]'
        ]);
        if (titleEl) title = titleEl.textContent.trim();

        let artist = '';
        const artistLinks = Array.from(playerBar.querySelectorAll('a[href*="/artist/"]'));
        if (artistLinks.length > 0) {
            artist = [...new Set(artistLinks.map((a) => a.textContent.trim()).filter(Boolean))].join(', ');
        } else {
            const artistEl = queryFirst(playerBar, [
                '[class*="Meta_artists"]',
                '[class*="SeparatedArtists"]',
                '[class*="Artist"]',
                '[class*="subtitle"]'
            ]);
            if (artistEl) artist = artistEl.textContent.trim();
        }

        let cover = '';
        const imgEl = queryFirst(playerBar, [
            'img[src*="avatars.yandex.net"]',
            'img[src*="get-music-cover"]',
            '[class*="Cover"] img',
            'div[style*="avatars.yandex.net"]'
        ]);
        if (imgEl) {
            cover = imgEl.src || imgEl.currentSrc || '';
            if (!cover && imgEl.style) {
                const bg = imgEl.style.backgroundImage;
                const match = bg.match(/url\(['"]?(.*?)['"]?\)/);
                if (match) cover = match[1];
            }
        }

        let isPlaying = null;
        const playPauseBtn = queryFirst(playerBar, [
            '[data-test-id*="PAUSE"]',
            '[data-test-id*="PLAY"]',
            '[data-testid*="PAUSE"]',
            '[data-testid*="PLAY"]',
            'button[aria-label*="Пауза"]',
            'button[aria-label*="Воспроизвести"]',
            'button[aria-label*="Pause"]',
            'button[aria-label*="Play"]'
        ]);

        if (playPauseBtn) {
            const label = (playPauseBtn.getAttribute('aria-label') || '').toLowerCase();
            const testId = (playPauseBtn.getAttribute('data-test-id') || playPauseBtn.getAttribute('data-testid') || '').toLowerCase();
            const html = playPauseBtn.innerHTML.toLowerCase();
            if (label.includes('пауза') || label.includes('pause') || testId.includes('pause') || html.includes('pause')) {
                isPlaying = true;
            } else if (label.includes('воспроизвест') || label.includes('слушать') || label.includes('play') || testId.includes('play') || html.includes('play')) {
                isPlaying = false;
            }
        }

        const { position, duration } = getDomTimeProgress(playerBar);

        return { title, artist, cover, isPlaying, position, duration };
    }

    function collectTrackData() {
        const ext = getExternalApiData();
        const ms = getMediaSessionData();
        const playerBar = findPlayerBar();
        const dom = getDomState(playerBar);
        const audio = getAudioElementProgress();

        const title = dom.title || ext?.title || ms.title || '';
        const artist = dom.artist || ext?.artist || ms.artist || 'Яндекс Музыка';
        const cover = normalizeCover(dom.cover || ext?.cover || ms.cover);

        let isPlaying = false;
        if (dom.isPlaying !== null) {
            isPlaying = dom.isPlaying;
        } else if (ext?.isPlaying !== null && ext?.isPlaying !== undefined) {
            isPlaying = ext.isPlaying;
        } else if (audio) {
            isPlaying = audio.isPlaying;
        } else if (ms.playbackState === 'playing') {
            isPlaying = true;
        } else {
            isPlaying = Boolean(title);
        }

        let position = 0;
        let duration = 0;

        if (audio && audio.duration > 0) {
            position = audio.position;
            duration = audio.duration;
        } else if (ext && ext.duration > 0) {
            position = ext.position ?? 0;
            duration = ext.duration;
        } else if (dom.duration !== null && dom.duration > 0) {
            position = dom.position ?? 0;
            duration = dom.duration;
        }

        position = Math.max(0, Math.round(position * 100) / 100);
        duration = Math.max(0, Math.round(duration * 100) / 100);
        if (duration > 0 && position > duration) position = duration;

        return { title, artist, cover, isPlaying, position, duration };
    }

    function checkTrack(force = false) {
        try {
            const current = collectTrackData();
            if (!current.title) return;

            const now = Date.now();
            const metaKey = `${current.title}|${current.artist}|${current.cover}`;
            const metaChanged = metaKey !== lastMetaKey;
            const playChanged = current.isPlaying !== lastSentPlaying;
            const durationChanged = Math.abs(current.duration - lastSentDuration) > 1;

            const elapsedSec = lastSentPlaying ? (now - lastSentAt) / 1000 : 0;
            const expectedPosition = lastSentPosition + elapsedSec;
            const seekDetected = Math.abs(current.position - expectedPosition) > SEEK_THRESHOLD_SEC;

            const heartbeatDue = now - lastSentAt >= HEARTBEAT_MS;

            if (force || metaChanged || playChanged || durationChanged || seekDetected || heartbeatDue) {
                lastMetaKey = metaKey;
                lastSentPlaying = current.isPlaying;
                lastSentPosition = current.position;
                lastSentDuration = current.duration;
                lastSentAt = now;

                sendData(current);

                if (metaChanged) {
                    console.log('[OBS Bridge v11.1] Трек обновлён:', current);
                }
            }
        } catch (e) {
            console.error('[OBS Bridge] Ошибка сбора данных:', e);
        }
    }

    if (document.body) {
        const observer = new MutationObserver(() => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => checkTrack(false), 120);
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'aria-label', 'src', 'href', 'style']
        });
    }

    setInterval(() => checkTrack(false), POLL_INTERVAL_MS);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) checkTrack(true);
    });

    console.info('[OBS Bridge] v11.1 успешно инициализирован');
})();
