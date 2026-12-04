// ==UserScript==
// @name         Yandex Music Link-Parser Bridge
// @namespace    http://oterworlds.xyz/
// @version      10.2
// @description  Автоматическая отправка текущего трека из Яндекс Музыки в OBS (Улучшенная стабильность v10.2)
// @author       oter-dev
// @match        https://music.yandex.ru/*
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
    const HEARTBEAT_MS = 6000;

    let lastStateKey = '';
    let lastSentAt = 0;
    let isSending = false;
    let debounceTimer = null;

    function sendData(data) {
        if (isSending) return;
        isSending = true;

        GM_xmlhttpRequest({
            method: 'POST',
            url: WORKER_URL,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify(data),
            timeout: 4000,
            onload: function (res) {
                isSending = false;
                if (res.status < 200 || res.status >= 300) {
                    console.warn('[OBS Bridge] Ошибка сервера:', res.status);
                }
            },
            onerror: function () {
                isSending = false;
            },
            ontimeout: function () {
                isSending = false;
            }
        });
    }

    function normalizeCover(url) {
        if (!url) return '';
        // Подменяем размер обложки на качественный 400x400
        let cleanUrl = String(url).replace(/^url\(['"]?/, '').replace(/['"]?\)$/, '');
        if (cleanUrl.startsWith('//')) cleanUrl = 'https:' + cleanUrl;
        return cleanUrl.replace(/(?:\/m?\d+x\d+|%%)(?=[?#]|$)/, (m) =>
            m.startsWith('/') ? '/400x400' : '400x400'
        );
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

    function findPlayerBar() {
        // Расширенный поиск панели плеера внизу страницы
        const selectors = [
            '[class*="PlayerBar"]',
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

    function getDomState(playerBar) {
        if (!playerBar) return { title: '', artist: '', cover: '', isPlaying: null };

        // Надежный поиск названия трека
        let title = '';
        const titleEl = playerBar.querySelector('a[href*="/track/"], [class*="TrackTitle"], [class*="Title"]');
        if (titleEl) title = titleEl.textContent.trim();

        // Надежный поиск исполнителей
        let artist = '';
        const artistLinks = Array.from(playerBar.querySelectorAll('a[href*="/artist/"]'));
        if (artistLinks.length > 0) {
            artist = [...new Set(artistLinks.map((a) => a.textContent.trim()).filter(Boolean))].join(', ');
        } else {
            const artistEl = playerBar.querySelector('[class*="Artist"], [class*="subtitle"]');
            if (artistEl) artist = artistEl.textContent.trim();
        }

        // Поиск обложки
        let cover = '';
        const imgEl = playerBar.querySelector('img[src*="get-music-cover"], img[src*="avatars.yandex.net"], div[style*="avatars.yandex.net"]');
        if (imgEl) {
            cover = imgEl.src || imgEl.currentSrc || '';
            if (!cover && imgEl.style) {
                const bg = imgEl.style.backgroundImage;
                const match = bg.match(/url\(['"]?(.*?)['"]?\)/);
                if (match) cover = match[1];
            }
        }

        // Определение статуса воспроизведения (Играет / Пауза)
        let isPlaying = null;
        const playPauseBtn = playerBar.querySelector('[data-testid*="PLAY"], [data-testid*="PAUSE"], button[aria-label*="Пауза"], button[aria-label*="Воспроизвести"], button[aria-label*="Play"], button[aria-label*="Pause"]');
        
        if (playPauseBtn) {
            const label = (playPauseBtn.getAttribute('aria-label') || '').toLowerCase();
            const html = playPauseBtn.innerHTML.toLowerCase();
            if (label.includes('пауза') || label.includes('pause') || html.includes('pause')) {
                isPlaying = true;
            } else if (label.includes('воспроизвест') || label.includes('слушать') || label.includes('play') || html.includes('play')) {
                isPlaying = false;
            }
        }

        return { title, artist, cover, isPlaying };
    }

    function collectTrackData() {
        const ms = getMediaSessionData();
        const playerBar = findPlayerBar();
        const dom = getDomState(playerBar);

        const title = dom.title || ms.title || '';
        const artist = dom.artist || ms.artist || 'Яндекс Музыка';
        const cover = normalizeCover(dom.cover || ms.cover);

        let isPlaying = false;
        if (dom.isPlaying !== null) {
            isPlaying = dom.isPlaying;
        } else if (ms.playbackState === 'playing') {
            isPlaying = true;
        } else {
            // Если явных признаков паузы нет, но трек есть — считаем играющим
            isPlaying = Boolean(title);
        }

        return { title, artist, cover, isPlaying };
    }

    function checkTrack(force = false) {
        try {
            const currentData = collectTrackData();
            if (!currentData.title) return;

            const stateKey = JSON.stringify(currentData);
            const now = Date.now();
            const changed = stateKey !== lastStateKey;
            const heartbeatDue = now - lastSentAt >= HEARTBEAT_MS;

            if (changed || force || heartbeatDue) {
                lastStateKey = stateKey;
                lastSentAt = now;
                sendData(currentData);
                if (changed) {
                    console.log('[OBS Bridge v10.2] Трек обновлен:', currentData);
                }
            }
        } catch (e) {
            console.error('[OBS Bridge] Ошибка сбора трека:', e);
        }
    }

    // Наблюдатель за изменениями DOM на странице (мгновенная реакция)
    if (document.body) {
        const observer = new MutationObserver(() => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => checkTrack(false), 150);
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'aria-label', 'src', 'href', 'style']
        });
    }

    // Регулярный опрос для надежности (каждые 500мс)
    setInterval(() => checkTrack(false), 500);
    
    // При возвращении во вкладку принудительно шлем актуальный статус
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) checkTrack(true);
    });

    console.info('[OBS Bridge] v10.2 успешно инициализирован');
})();
