// ==UserScript==
// @name         Subito.it - Filtri Avanzati & Automazione
// @namespace    http://tampermonkey.net/
// @version      4.1
// @description  Filtra annunci su Subito.it, rimuove pubblicità, auto-scroll e cambio pagina intelligente
// @author       MaffiGabri
// @match        *://*.subito.it/*
// @grant        none
// @homepageURL  https://github.com/MaffiGabri/Subito.it-filtri_avanzati/
// @supportURL   https://github.com/MaffiGabri/Subito.it-filtri_avanzati/issues
// @updateURL    https://raw.githubusercontent.com/MaffiGabri/Subito.it-filtri_avanzati/main/subito-filter.user.js
// @downloadURL  https://raw.githubusercontent.com/MaffiGabri/Subito.it-filtri_avanzati/main/subito-filter.user.js
// ==/UserScript==

(function() {
    'use strict';

    // Evita inizializzazioni duplicate
    if (document.getElementById('tm-filter-panel')) return;

    // --- 1. CONFIGURAZIONE E STATO GLOBALE ---
    const CARD_SELECTOR = 'article[class*="card" i], [data-testid="item-card"]';
    const PAGINATION_SELECTOR = 'nav[class*="pagination-container" i], .pagination-container';
    const NEXT_BTN_SELECTOR = 'nav[class*="pagination" i] button[aria-label*="prossima pagina" i]';
    const LIST_START_SELECTOR = '[class*="ListingHeading-module" i], [data-testid="listing-container"], [class*="ItemListContainer-module" i]';
    const PROFILES_STORAGE_KEY = 'subitoSavedProfiles';
    const PANEL_WIDTH = 305;
    const MAX_METADATA_ENTRIES = 500;

    let savedMin = localStorage.getItem('subitoMinPrice');
    let savedMax = localStorage.getItem('subitoMaxPrice');
    if (savedMin === '0' || savedMin === 'NaN' || savedMin === null) savedMin = '';
    if (savedMax === 'Infinity' || savedMax === 'NaN' || savedMax === null) savedMax = '';

    const state = {
        minPrice: savedMin,
        maxPrice: savedMax,
        blacklist: localStorage.getItem('subitoBlacklist') || '',
        isActive: localStorage.getItem('subitoFilterActive') !== 'false',
        isMinimized: localStorage.getItem('subitoPanelMinimized') === 'true',
        isAdvOpen: localStorage.getItem('subitoAdvDropdownOpen') === 'true',
        hideSponsored: localStorage.getItem('subitoHideSponsored') === 'true',
        collapseMode: localStorage.getItem('subitoCollapseMode') === 'true',
        // Impostazioni Avanzate
        hideNoPrice: localStorage.getItem('subitoHideNoPrice') === 'true',
        hideCompanies: localStorage.getItem('subitoHideCompanies') === 'true',
        hideAdBanners: localStorage.getItem('subitoHideAdBanners') === 'true',
        autoStartList: localStorage.getItem('subitoAutoStartList') === 'true',
        autoScroll: localStorage.getItem('subitoAutoScroll') === 'true',
        autoScrollSpeed: parseFloat(localStorage.getItem('subitoAutoScrollSpeed')) || 5,
        autoSkip: localStorage.getItem('subitoAutoSkip') === 'true',
        autoSkipSeconds: parseFloat(localStorage.getItem('subitoAutoSkipSeconds')) || 3,
        smartAutomation: localStorage.getItem('subitoSmartAutomation') === 'true'
    };

    const adMetadataMap = new Map();

    // Cache Regex blacklist
    let cachedBlacklistStr = null;
    let cachedBlacklistRegex = null;

    // Cache stato UI per evitare lookup/scritture DOM ridondanti a 10 Hz
    let statusTextEl = null;
    let lastStatusText = '';
    let lastStatusColor = '';
    let lastStatusClickable = false;

    // Risorse tracciate (timer, rAF, observer, drag)
    let autoScrollRaf = null;
    let stepScrollTimeout = null;
    let skipCountdownTimer = null;
    let animationFrameId = null;
    let scrollRafId = null;
    let pageChangeTimer = null;
    let initSyncTimer = null;
    let debounceTimer = null;
    let profileFeedbackTimer = null;
    let resizeDebounceTimer = null;
    let isObserverConnected = false;
    let activeDragCleanup = null;

    // Variabili di stato automazione
    let userPausedScroll = false;
    let isHoveringCard = false;
    let skipRemainingTime = 0;
    let lastRowDetectedCount = null;
    let lastPageSignature = '';

    // --- 1B. GESTIONE PROFILI ---
    function loadSavedProfiles() {
        try {
            const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch (err) {
            // Ignora JSON non valido o storage non disponibile
        }
        return {};
    }

    function persistSavedProfiles(profilesObj) {
        try {
            localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(profilesObj));
            return true;
        } catch (err) {
            return false;
        }
    }

    // --- 2. INDICIZZAZIONE DATI NASCOSTI (JSON-LD & NEXT_DATA) ---
    function setMetadataEntry(key, value) {
        if (!key) return;
        if (adMetadataMap.size >= MAX_METADATA_ENTRIES && !adMetadataMap.has(key)) return;
        adMetadataMap.set(key, value);
    }

    function indexPageData() {
        adMetadataMap.clear();

        try {
            const nextDataEl = document.getElementById('__NEXT_DATA__');
            if (nextDataEl && nextDataEl.textContent) {
                const nextData = JSON.parse(nextDataEl.textContent);
                const list = nextData?.props?.pageProps?.initialState?.items?.originalList;
                if (Array.isArray(list)) {
                    for (const item of list) {
                        const url = item?.urls?.default;
                        if (url) {
                            const idMatch = url.match(/-(\d+)\.htm/);
                            const key = idMatch ? idMatch[1] : url;
                            setMetadataEntry(key, {
                                body: (item.body || '').toLowerCase(),
                                isCompany: Boolean(item?.advertiser?.company),
                                shopName: (item?.advertiser?.shopName || '').toLowerCase()
                            });
                        }
                    }
                }
            }
        } catch (err) {
            // Ignora errori di parsing __NEXT_DATA__
        }

        const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (const script of ldScripts) {
            try {
                if (!script.textContent) continue;
                const data = JSON.parse(script.textContent);
                const graph = data?.['@graph'];
                if (Array.isArray(graph)) {
                    for (const node of graph) {
                        if (node.name && node.description) {
                            setMetadataEntry(node.name.trim().toLowerCase(), {
                                body: node.description.toLowerCase(),
                                isCompany: false,
                                shopName: ''
                            });
                        }
                    }
                }
            } catch (err) {
                // Isola eventuali blocchi JSON-LD malformati
            }
        }
    }

    // --- 3. CSS ---
    function injectStyles() {
        if (document.getElementById('tm-subito-styles')) return;

        const style = document.createElement('style');
        style.id = 'tm-subito-styles';
        style.textContent = `
            /* MODALITÀ FANTASMA */
            html body article.tm-filtered-card-ghost,
            html body .tm-filtered-card-ghost {
                opacity: 0.12 !important;
                filter: grayscale(100%) !important;
                transition: opacity 0.25s ease, filter 0.25s ease !important;
            }
            html body article.tm-filtered-card-ghost:hover,
            html body .tm-filtered-card-ghost:hover {
                opacity: 1 !important;
                filter: none !important;
            }

            /* SAFE COLLAPSE: Collassa card e relativi wrapper <div> o <li> nella griglia */
            html body article.tm-filtered-card-collapse,
            html body .tm-filtered-card-collapse,
            html body div[data-google-interstitial]:not(.items__item):has(> .tm-filtered-card-collapse),
            html body li:has(> .tm-filtered-card-collapse) {
                height: 0 !important;
                min-height: 0 !important;
                max-height: 0 !important;
                width: 0 !important;
                margin: 0 !important;
                padding: 0 !important;
                border: 0 !important;
                overflow: hidden !important;
                opacity: 0 !important;
                visibility: hidden !important;
                position: absolute !important;
                pointer-events: none !important;
            }

            /* NASCONDI BANNER PUBBLICITARI */
            html body.tm-hide-banners #apn_skin_tag,
            html body.tm-hide-banners #apnx_preroll_wrapper,
            html body.tm-hide-banners #banner_container,
            html body.tm-hide-banners section[aria-label="Banner promozionale"],
            html body.tm-hide-banners [class*="ListingContainer-module"][class*="__layout__aside"],
            html body.tm-hide-banners [class*="ListingContainer-module"][class*="__listingTop"],
            html body.tm-hide-banners [class*="ListingContainer-module"][class*="__adv"],
            html body.tm-hide-banners [class*="adsense-before-listing-container"],
            html body.tm-hide-banners [class*="lira-container"],
            html body.tm-hide-banners [class*="smart-adv-lira"],
            html body.tm-hide-banners .items__item.listing-widget:has([id^="listing-in-content-"]),
            html body.tm-hide-banners .items__item.listing-widget:has(article[class*="banner-module"]),
            html body.tm-hide-banners .listing-below {
                display: none !important;
                height: 0 !important;
                min-height: 0 !important;
                margin: 0 !important;
                padding: 0 !important;
                overflow: hidden !important;
            }

            /* UI Pannello */
            #tm-filter-panel {
                position: fixed;
                background: #ffffff;
                border: 2px solid #ff3e41;
                border-radius: 10px;
                z-index: 999999;
                box-shadow: 0 10px 28px rgba(0,0,0,0.22);
                font-family: system-ui, -apple-system, sans-serif;
                width: ${PANEL_WIDTH}px;
                max-height: 92vh;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                color: #212529;
            }
            #tm-drag-header {
                background: #f8f9fa;
                padding: 10px 14px;
                border-bottom: 1px solid #e9ecef;
                cursor: grab;
                user-select: none;
                display: flex;
                align-items: center;
                justify-content: space-between;
            }
            #tm-drag-header:active { cursor: grabbing; }
            .tm-panel-body {
                padding: 12px 14px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                overflow-y: auto;
            }
            .tm-hidden { display: none !important; }

            /* Barra di stato cliccabile (ripresa Auto-Scroll) */
            .tm-status-clickable {
                cursor: pointer;
                text-decoration: underline;
                text-underline-offset: 2px;
                user-select: none;
            }
            .tm-status-clickable:hover {
                opacity: 0.85;
            }

            /* Pulsante Info e Vista Guida */
            .tm-info-btn {
                width: 19px;
                height: 19px;
                padding: 0;
                border-radius: 50%;
                border: 1.5px solid #adb5bd;
                background: #ffffff;
                color: #495057;
                font-size: 11px;
                font-weight: 700;
                font-family: Georgia, serif;
                line-height: 1;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                transition: background 0.15s, color 0.15s, border-color 0.15s;
            }
            .tm-info-btn:hover {
                border-color: #ff3e41;
                color: #ff3e41;
            }
            .tm-info-btn.tm-info-active {
                background: #ff3e41;
                border-color: #ff3e41;
                color: #ffffff;
            }
            .tm-info-panel {
                padding: 12px 14px;
                display: flex;
                flex-direction: column;
                gap: 9px;
                overflow-y: auto;
                font-size: 12px;
                line-height: 1.45;
                color: #343a40;
            }
            .tm-info-heading {
                font-size: 12.5px;
                font-weight: 700;
                color: #212529;
                margin: 2px 0 0 0;
                padding-bottom: 4px;
                border-bottom: 1px solid #e9ecef;
            }
            .tm-info-list {
                margin: 0;
                padding: 0;
                list-style: none;
                display: flex;
                flex-direction: column;
                gap: 7px;
            }
            .tm-info-list li strong {
                color: #212529;
            }
            .tm-info-default {
                display: block;
                font-size: 11px;
                color: #6c757d;
                margin-top: 1px;
            }
            .tm-info-summary {
                background: #f8f9fa;
                border: 1px solid #e9ecef;
                border-radius: 6px;
                padding: 8px 10px;
                font-size: 11.5px;
                color: #495057;
            }

            /* Sezione Profili */
            .tm-profiles-box {
                background: #f8f9fa;
                border: 1px solid #e9ecef;
                border-radius: 6px;
                padding: 9px 10px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .tm-profiles-save-row {
                display: flex;
                gap: 6px;
                align-items: center;
            }
            .tm-profiles-save-row .tm-input {
                flex: 1;
                padding: 5px 8px;
                font-size: 12px;
            }
            .tm-profile-save-btn {
                padding: 6px 10px;
                border: none;
                border-radius: 6px;
                background: #ff3e41;
                color: #ffffff;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                flex-shrink: 0;
                transition: background 0.15s;
            }
            .tm-profile-save-btn:hover { background: #e03134; }
            .tm-profiles-feedback {
                font-size: 11px;
                font-weight: 600;
                min-height: 15px;
                color: #28a745;
            }
            .tm-profiles-feedback.tm-feedback-error { color: #dc3545; }
            .tm-profiles-list {
                display: flex;
                flex-direction: column;
                gap: 5px;
                max-height: 145px;
                overflow-y: auto;
            }
            .tm-profiles-empty {
                font-size: 11.5px;
                color: #6c757d;
                margin: 0;
            }
            .tm-profile-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                background: #ffffff;
                border: 1px solid #dee2e6;
                border-radius: 5px;
                padding: 5px 7px;
            }
            .tm-profile-name {
                font-size: 12px;
                font-weight: 600;
                color: #212529;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                flex: 1;
                min-width: 0;
            }
            .tm-profile-actions {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
            }
            .tm-profile-action-btn {
                padding: 3px 7px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                border: 1px solid #ced4da;
                background: #f8f9fa;
                color: #343a40;
                transition: background 0.15s, color 0.15s, border-color 0.15s;
            }
            .tm-profile-action-btn:hover {
                background: #e9ecef;
            }
            .tm-profile-action-btn.tm-profile-load:hover {
                background: #28a745;
                border-color: #28a745;
                color: #ffffff;
            }
            .tm-profile-action-btn.tm-profile-delete:hover {
                background: #dc3545;
                border-color: #dc3545;
                color: #ffffff;
            }

            /* Controlli UI */
            .tm-input { width: 100%; padding: 6px 8px; border: 1px solid #ced4da; border-radius: 6px; font-size: 13px; box-sizing: border-box; background: #fff; color: #212529; transition: border-color 0.2s; }
            .tm-input:focus { border-color: #ff3e41; outline: none; }
            .tm-row { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
            .tm-btn { flex: 1; padding: 8px 10px; border: none; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 13px; transition: all 0.15s; }
            .tm-btn:hover { transform: translateY(-1px); box-shadow: 0 3px 6px rgba(0,0,0,0.1); }
            .tm-btn:active { transform: translateY(0); }
            .tm-btn-primary { background: #ff3e41; color: white; }
            .tm-btn-on { background: #28a745; color: white; }
            .tm-btn-off { background: #e9ecef; color: #495057; }

            /* Checkbox */
            .tm-checkbox-group { display: flex; flex-direction: column; gap: 6px; }
            .tm-checkbox-wrapper { display: flex; align-items: center; gap: 8px; }
            .tm-checkbox-wrapper input[type="checkbox"] {
                appearance: checkbox !important;
                -webkit-appearance: checkbox !important;
                width: 16px !important;
                height: 16px !important;
                margin: 0 !important;
                cursor: pointer !important;
                accent-color: #ff3e41;
                flex-shrink: 0;
            }
            .tm-checkbox-wrapper label { font-size: 12.5px; color: #343a40; cursor: pointer; user-select: none; font-weight: 500; line-height: 1.2; }

            /* Dropdown Impostazioni Avanzate */
            .tm-dropdown-btn {
                background: #f8f9fa;
                border: 1px solid #dee2e6;
                border-radius: 6px;
                padding: 7px 10px;
                font-size: 12.5px;
                font-weight: 600;
                color: #495057;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: space-between;
                user-select: none;
                transition: background 0.15s;
            }
            .tm-dropdown-btn:hover { background: #e9ecef; }
            .tm-dropdown-content {
                background: #fcfcfd;
                border: 1px solid #e9ecef;
                border-radius: 6px;
                padding: 10px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .tm-inline-num {
                width: 58px !important;
                padding: 4px 6px !important;
                font-size: 12px !important;
                text-align: center;
            }

            @keyframes tm-color-cycle {
                0%, 100% { background-color: #ff3e41; }
                50%      { background-color: #28a745; }
            }
            .tm-circle-animated {
                animation: tm-color-cycle 3s infinite ease-in-out;
            }
        `;
        document.head.appendChild(style);
    }

    // --- 4. CORE LOGIC & ESTRAZIONE DATI ---

    function isBannerCard(card) {
        return Boolean(card.className && typeof card.className === 'string' && card.className.toLowerCase().includes('banner'));
    }

    function extractPrice(cardNode) {
        const priceEl = cardNode.querySelector('[class*="priceSection" i] p[class*="price" i], p[class*="price" i], [class*="price" i]');
        if (!priceEl) return null;

        const text = (priceEl.textContent || '').replace(/\s+/g, '');
        const match = text.match(/([\d.,]+)€/i);

        if (match) {
            const priceStr = match[1].replace(/\./g, '').replace(/,/g, '.');
            const parsed = parseFloat(priceStr);
            if (!isNaN(parsed)) return parsed;
        }
        return null;
    }

    function extractCleanCardData(cardNode) {
        const titleEl = cardNode.querySelector('h3, [class*="subject" i]');
        const locEl = cardNode.querySelector('[class*="location" i]');
        const advEl = cardNode.querySelector('[class*="advertiser" i]');
        const linkEl = cardNode.querySelector('a[href*=".htm"]');

        const title = (titleEl?.textContent || '').trim().toLowerCase();
        const location = (locEl?.textContent || '').trim().toLowerCase();
        const advertiser = (advEl?.textContent || '').trim().toLowerCase();

        let extraBody = '';
        let isCompanyFromData = false;
        let shopName = '';

        if (linkEl?.href) {
            const idMatch = linkEl.href.match(/-(\d+)\.htm/);
            const meta = (idMatch && adMetadataMap.get(idMatch[1])) || adMetadataMap.get(title);
            if (meta) {
                extraBody = meta.body;
                isCompanyFromData = meta.isCompany;
                shopName = meta.shopName;
            }
        }

        return {
            searchableText: `${title} ${location} ${advertiser} ${shopName} ${extraBody}`,
            isCompany: Boolean(advEl) || isCompanyFromData
        };
    }

    function isSponsored(cardNode) {
        const badges = cardNode.querySelectorAll('[class*="badges" i] span, [class*="tag" i], [class*="badge" i]');
        for (const badge of badges) {
            const text = (badge.textContent || '').toLowerCase().trim();
            if (text === 'vetrina' || text.includes('venditore pro') || text === 'promosso') {
                return true;
            }
        }
        return false;
    }

    function buildBlacklistRegex(blacklistStr) {
        if (!blacklistStr) return null;
        const terms = blacklistStr.split(',')
            .map(t => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .filter(Boolean);

        if (terms.length === 0) return null;
        const patternString = terms.join('|');

        try {
            return new RegExp(`(?<!\\p{L})(${patternString})(?!\\p{L})`, 'iu');
        } catch (e) {
            return new RegExp(`\\b(${patternString})\\b`, 'i');
        }
    }

    function getBlacklistRegex(blacklistStr) {
        const normalized = blacklistStr || '';
        if (normalized === cachedBlacklistStr) {
            return cachedBlacklistRegex;
        }
        cachedBlacklistStr = normalized;
        cachedBlacklistRegex = buildBlacklistRegex(normalized);
        return cachedBlacklistRegex;
    }

    // --- 5. AUTOMAZIONE INTELLIGENTE: AUTO-START, AUTO-SCROLL E AUTO-SKIP ---

    function isPaginationInViewport() {
        const pagEl = document.querySelector(PAGINATION_SELECTOR);
        if (!pagEl) return false;
        const rect = pagEl.getBoundingClientRect();
        return rect.top <= (window.innerHeight - 20) && rect.bottom >= 0;
    }

    /**
     * Conta quanti annunci validi (non filtrati) ci sono sull'ultima riga della griglia principale
     * subito prima dei bottoni di paginazione.
     */
    function getLastRowValidAdsCount() {
        const layoutCards = Array.from(document.querySelectorAll(CARD_SELECTOR)).filter(card => {
            if (isBannerCard(card)) return false;
            if (card.closest('ul')) return false;
            if (card.classList.contains('tm-filtered-card-collapse')) return false;
            const rect = card.getBoundingClientRect();
            return rect.height > 0 && rect.width > 0;
        });

        if (layoutCards.length === 0) return 0;

        const maxTop = Math.max(...layoutCards.map(c => c.getBoundingClientRect().top));

        const validOnLastRow = layoutCards.filter(card => {
            const rect = card.getBoundingClientRect();
            const isOnLastRow = Math.abs(rect.top - maxTop) < 30;
            const isNotGhosted = !card.classList.contains('tm-filtered-card-ghost');
            return isOnLastRow && isNotGhosted;
        });

        return validOnLastRow.length;
    }

    function computeAutoSkipDuration() {
        const baseSeconds = Math.max(0.5, parseFloat(state.autoSkipSeconds) || 3);
        if (!state.smartAutomation) {
            lastRowDetectedCount = null;
            return baseSeconds;
        }

        const lastRowCount = getLastRowValidAdsCount();
        lastRowDetectedCount = lastRowCount;

        if (lastRowCount === 0) {
            return 1;
        }
        return Math.max(0.5, +((baseSeconds / 3) * lastRowCount).toFixed(1));
    }

    // A. Auto-Start alla lista annunci
    function executeAutoStartToList() {
        if (!state.isActive || !state.autoStartList) return;

        const target = document.querySelector(LIST_START_SELECTOR);
        if (!target) return;

        const rect = target.getBoundingClientRect();
        const targetTop = rect.top + window.scrollY - 12;

        if (window.scrollY < targetTop - 30) {
            window.scrollTo({ top: Math.max(0, targetTop), behavior: 'instant' });
        }
    }

    // B. Auto-Skip (con pausa su Hover e calcolo intelligente ultima riga)
    function stopAutoSkipCountdown() {
        if (skipCountdownTimer) {
            clearInterval(skipCountdownTimer);
            skipCountdownTimer = null;
        }
        skipRemainingTime = 0;
        lastRowDetectedCount = null;
        updateCounterUI();
    }

    function startAutoSkipCountdown() {
        if (!state.isActive || !state.autoSkip || skipCountdownTimer || document.hidden) return;

        const nextBtn = document.querySelector(NEXT_BTN_SELECTOR);
        if (!nextBtn || nextBtn.disabled) return;

        skipRemainingTime = computeAutoSkipDuration();
        updateCounterUI();

        skipCountdownTimer = setInterval(() => {
            if (!state.isActive || !state.autoSkip || document.hidden || !isPaginationInViewport()) {
                stopAutoSkipCountdown();
                return;
            }

            if (isHoveringCard) {
                updateCounterUI();
                return;
            }

            skipRemainingTime = Math.max(0, +(skipRemainingTime - 0.1).toFixed(1));
            updateCounterUI();

            if (skipRemainingTime <= 0) {
                stopAutoSkipCountdown();
                const btnToClick = document.querySelector(NEXT_BTN_SELECTOR);
                if (btnToClick && !btnToClick.disabled) {
                    btnToClick.click();
                }
            }
        }, 100);
    }

    // C. Auto-Scroll (Continuo oppure a Step fluidi in modalità intelligente)
    function stopAutoScroll() {
        if (autoScrollRaf) {
            cancelAnimationFrame(autoScrollRaf);
            autoScrollRaf = null;
        }
        if (stepScrollTimeout) {
            clearTimeout(stepScrollTimeout);
            stepScrollTimeout = null;
        }
    }

    function getStepScrollDistance() {
        const sampleCard = Array.from(document.querySelectorAll(CARD_SELECTOR)).find(c => {
            return !isBannerCard(c) && !c.classList.contains('tm-filtered-card-collapse') && c.getBoundingClientRect().height > 50;
        });
        if (sampleCard) {
            return Math.round(sampleCard.getBoundingClientRect().height + 24);
        }
        return Math.round(window.innerHeight * 0.55);
    }

    function runContinuousScrollStep() {
        if (!state.isActive || !state.autoScroll || state.smartAutomation || userPausedScroll || document.hidden) {
            stopAutoScroll();
            return;
        }

        const atBottom = (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 10);
        if (isPaginationInViewport() || atBottom) {
            stopAutoScroll();
            if (state.autoSkip && isPaginationInViewport()) {
                startAutoSkipCountdown();
            }
            return;
        }

        const speedVal = Math.max(0.5, parseFloat(state.autoScrollSpeed) || 5);
        window.scrollBy(0, speedVal * 0.8);
        autoScrollRaf = requestAnimationFrame(runContinuousScrollStep);
    }

    function runSmartStepScroll() {
        stepScrollTimeout = null;

        if (!state.isActive || !state.autoScroll || !state.smartAutomation || userPausedScroll || document.hidden) {
            stopAutoScroll();
            return;
        }

        const atBottom = (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 10);
        if (isPaginationInViewport() || atBottom) {
            stopAutoScroll();
            if (state.autoSkip && isPaginationInViewport()) {
                startAutoSkipCountdown();
            }
            return;
        }

        const speedVal = Math.max(0.5, parseFloat(state.autoScrollSpeed) || 5);
        const pauseMs = Math.max(400, Math.round(7500 / speedVal));

        if (!isHoveringCard) {
            const stepPx = getStepScrollDistance();
            window.scrollBy({ top: stepPx, behavior: 'smooth' });
        }

        stepScrollTimeout = setTimeout(runSmartStepScroll, pauseMs);
    }

    function triggerPageAutomation() {
        if (!state.isActive || document.hidden) {
            stopAutoScroll();
            stopAutoSkipCountdown();
            return;
        }

        if (isPaginationInViewport()) {
            stopAutoScroll();
            if (state.autoSkip) startAutoSkipCountdown();
        } else {
            stopAutoSkipCountdown();
            if (state.autoScroll && !userPausedScroll) {
                if (state.smartAutomation) {
                    if (!stepScrollTimeout) {
                        const speedVal = Math.max(0.5, parseFloat(state.autoScrollSpeed) || 5);
                        const initialPause = Math.max(400, Math.round(7500 / speedVal));
                        stepScrollTimeout = setTimeout(runSmartStepScroll, initialPause);
                    }
                } else if (!autoScrollRaf) {
                    autoScrollRaf = requestAnimationFrame(runContinuousScrollStep);
                }
            }
        }
    }

    function resumeAutoScroll() {
        if (!state.isActive || !state.autoScroll || !userPausedScroll) return;
        userPausedScroll = false;
        updateCounterUI();
        triggerPageAutomation();
    }

    // Rileva hover sugli annunci solo quando effettivamente richiesto dalle automazioni
    document.addEventListener('mouseover', (e) => {
        if (!state.isActive || (!state.autoSkip && !(state.autoScroll && state.smartAutomation))) {
            isHoveringCard = false;
            return;
        }

        const card = e.target.closest?.(CARD_SELECTOR);
        if (card && !card.classList.contains('tm-filtered-card-collapse') && !isBannerCard(card)) {
            if (!isHoveringCard) {
                isHoveringCard = true;
                if (skipCountdownTimer) updateCounterUI();
            }
        } else if (isHoveringCard) {
            isHoveringCard = false;
            if (skipCountdownTimer) updateCounterUI();
        }
    }, { passive: true });

    // Se l'utente usa la rotellina verso l'alto, mette in pausa l'auto-scroll e aggiorna la barra di stato
    window.addEventListener('wheel', (e) => {
        if (e.deltaY < 0 && state.isActive && state.autoScroll && !userPausedScroll) {
            userPausedScroll = true;
            stopAutoScroll();
            updateCounterUI();
        }
    }, { passive: true });

    // Controlla durante lo scroll (throttled via rAF) se sono comparsi i numeri di paginazione
    window.addEventListener('scroll', () => {
        if (!state.isActive || (!state.autoScroll && !state.autoSkip && !skipCountdownTimer)) return;
        if (scrollRafId) return;

        scrollRafId = requestAnimationFrame(() => {
            scrollRafId = null;
            if (!state.isActive) return;

            if (isPaginationInViewport()) {
                stopAutoScroll();
                if (state.autoSkip && !skipCountdownTimer) {
                    startAutoSkipCountdown();
                }
            } else if (skipCountdownTimer) {
                stopAutoSkipCountdown();
            }
        });
    }, { passive: true });

    // Sospende le automazioni quando la scheda non è visibile
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            stopAutoScroll();
            stopAutoSkipCountdown();
            isHoveringCard = false;
        } else if (state.isActive) {
            triggerPageAutomation();
        }
    });

    // --- 6. MOTORE DI FILTRAGGIO ---

    function setStatusUI(text, color, isClickable = false) {
        if (!statusTextEl) {
            statusTextEl = document.getElementById('tm-status-text');
        }
        if (!statusTextEl) return;

        if (text !== lastStatusText) {
            statusTextEl.textContent = text;
            lastStatusText = text;
        }
        if (color !== lastStatusColor) {
            statusTextEl.style.color = color;
            lastStatusColor = color;
        }
        if (isClickable !== lastStatusClickable) {
            statusTextEl.classList.toggle('tm-status-clickable', isClickable);
            if (isClickable) {
                statusTextEl.setAttribute('role', 'button');
                statusTextEl.setAttribute('tabindex', '0');
                statusTextEl.title = 'Clicca per riprendere lo scorrimento automatico';
            } else {
                statusTextEl.removeAttribute('role');
                statusTextEl.removeAttribute('tabindex');
                statusTextEl.removeAttribute('title');
            }
            lastStatusClickable = isClickable;
        }
    }

    function updateCounterUI() {
        if (!state.isActive) {
            setStatusUI('Filtri Disattivati', '#6c757d', false);
            return;
        }

        if (skipCountdownTimer && skipRemainingTime > 0) {
            if (isHoveringCard) {
                setStatusUI(`⏸️ Skip in pausa (mouse su annuncio) • ${skipRemainingTime.toFixed(1)}s`, '#fd7e14', false);
            } else {
                const rowInfo = (state.smartAutomation && lastRowDetectedCount !== null)
                    ? ` (${lastRowDetectedCount} ann. ultima riga)`
                    : '';
                setStatusUI(`⏭️ Skip tra ${skipRemainingTime.toFixed(1)}s${rowInfo}`, '#ff3e41', false);
            }
            return;
        }

        if (state.autoScroll && userPausedScroll) {
            setStatusUI('⏸️ Scroll in pausa (Clicca per riprendere)', '#fd7e14', true);
            return;
        }

        const allCards = document.querySelectorAll(CARD_SELECTOR);
        let hiddenCount = 0;
        for (const c of allCards) {
            if (c.classList.contains('tm-filtered-card-ghost') || c.classList.contains('tm-filtered-card-collapse')) {
                hiddenCount++;
            }
        }

        setStatusUI(`Attivo • Nascosti: ${hiddenCount} su ${allCards.length} annunci`, '#28a745', false);
    }

    function processCards(cardsArray) {
        const shouldHideBanners = state.isActive && state.hideAdBanners;
        document.body.classList.toggle('tm-hide-banners', shouldHideBanners);

        if (!state.isActive) {
            for (const c of cardsArray) {
                c.classList.remove('tm-filtered-card-ghost', 'tm-filtered-card-collapse');
            }
            updateCounterUI();
            return;
        }

        const blacklistRegex = getBlacklistRegex(state.blacklist);
        const minP = parseFloat(state.minPrice);
        const maxP = parseFloat(state.maxPrice);
        const hasMin = !isNaN(minP);
        const hasMax = !isNaN(maxP);
        const actualMin = hasMin ? minP : 0;
        const actualMax = hasMax ? maxP : Infinity;

        for (const card of cardsArray) {
            if (!card.isConnected || isBannerCard(card)) continue;

            let shouldHide = false;
            const { searchableText, isCompany } = extractCleanCardData(card);

            // 1. Blacklist
            if (blacklistRegex && blacklistRegex.test(searchableText)) {
                shouldHide = true;
            }

            // 2. Vetrina / Sponsorizzati
            if (!shouldHide && state.hideSponsored && isSponsored(card)) {
                shouldHide = true;
            }

            // 3. Aziende / Rivenditori
            if (!shouldHide && state.hideCompanies && isCompany) {
                shouldHide = true;
            }

            // 4. Prezzo e Annunci Senza Prezzo
            if (!shouldHide) {
                const price = extractPrice(card);
                if (price === null) {
                    if (state.hideNoPrice || hasMin) {
                        shouldHide = true;
                    }
                } else if (price < actualMin || price > actualMax) {
                    shouldHide = true;
                }
            }

            // Applicazione classi CSS
            if (shouldHide) {
                const targetClass = state.collapseMode ? 'tm-filtered-card-collapse' : 'tm-filtered-card-ghost';
                const removeClass = state.collapseMode ? 'tm-filtered-card-ghost' : 'tm-filtered-card-collapse';
                card.classList.add(targetClass);
                card.classList.remove(removeClass);
            } else {
                card.classList.remove('tm-filtered-card-ghost', 'tm-filtered-card-collapse');
            }
        }

        updateCounterUI();
        triggerPageAutomation();
    }

    // --- 7. GESTIONE CAMBIO PAGINA (SPA NEXT.JS), OBSERVER E PULIZIA RISORSE ---

    const pendingNodes = new Set();

    function getCurrentPageSignature() {
        const currentPageEl = document.querySelector('[class*="pagination" i] [class*="current-page" i]');
        const pageNum = currentPageEl ? currentPageEl.textContent.trim() : '';
        return `${location.href}|${pageNum}`;
    }

    function handlePageChangeIfNeeded() {
        const sig = getCurrentPageSignature();
        if (sig !== lastPageSignature) {
            lastPageSignature = sig;
            userPausedScroll = false;
            isHoveringCard = false;
            stopAutoSkipCountdown();
            stopAutoScroll();
            indexPageData();
            executeAutoStartToList();

            if (pageChangeTimer) {
                clearTimeout(pageChangeTimer);
            }
            pageChangeTimer = setTimeout(() => {
                pageChangeTimer = null;
                if (!state.isActive) return;
                executeAutoStartToList();
                processCards(Array.from(document.querySelectorAll(CARD_SELECTOR)));
            }, 180);
        }
    }

    function flushMutations() {
        animationFrameId = null;
        if (!state.isActive) {
            pendingNodes.clear();
            return;
        }

        handlePageChangeIfNeeded();

        if (pendingNodes.size > 0) {
            const connectedBatch = [];
            for (const node of pendingNodes) {
                if (node.isConnected) {
                    connectedBatch.push(node);
                }
            }
            pendingNodes.clear();

            if (connectedBatch.length > 0) {
                processCards(connectedBatch);
            }
        }
    }

    const observer = new MutationObserver((mutations) => {
        if (!state.isActive) return;

        for (const mutation of mutations) {
            if (mutation.type === 'childList') {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;
                    if (node.id && node.id.startsWith('tm-')) continue;

                    if (node.matches?.(CARD_SELECTOR)) {
                        pendingNodes.add(node);
                    } else if (node.querySelectorAll) {
                        const innerCards = node.querySelectorAll(CARD_SELECTOR);
                        for (const card of innerCards) {
                            pendingNodes.add(card);
                        }
                    }
                }
            } else if (mutation.type === 'attributes') {
                const closestCard = mutation.target.closest?.(CARD_SELECTOR);
                if (closestCard) {
                    pendingNodes.add(closestCard);
                }
            }
        }

        if (!animationFrameId) {
            animationFrameId = requestAnimationFrame(flushMutations);
        }
    });

    function startObserver() {
        if (isObserverConnected || !document.body) return;
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'href', 'data-testid']
        });
        isObserverConnected = true;
    }

    function stopObserver() {
        if (isObserverConnected) {
            observer.disconnect();
            isObserverConnected = false;
        }
        if (animationFrameId) {
            cancelAnimationFrame(animationFrameId);
            animationFrameId = null;
        }
        pendingNodes.clear();
    }

    function stopAllBackgroundWork(clearMetadata = false) {
        stopObserver();
        stopAutoScroll();
        stopAutoSkipCountdown();

        if (pageChangeTimer) {
            clearTimeout(pageChangeTimer);
            pageChangeTimer = null;
        }
        if (initSyncTimer) {
            clearTimeout(initSyncTimer);
            initSyncTimer = null;
        }
        if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        if (profileFeedbackTimer) {
            clearTimeout(profileFeedbackTimer);
            profileFeedbackTimer = null;
        }
        if (resizeDebounceTimer) {
            clearTimeout(resizeDebounceTimer);
            resizeDebounceTimer = null;
        }
        if (scrollRafId) {
            cancelAnimationFrame(scrollRafId);
            scrollRafId = null;
        }
        if (activeDragCleanup) {
            activeDragCleanup();
        }

        isHoveringCard = false;

        if (clearMetadata) {
            adMetadataMap.clear();
        }
    }

    window.addEventListener('pagehide', () => {
        stopAllBackgroundWork(true);
    });

    window.addEventListener('pageshow', (e) => {
        if (e.persisted && state.isActive) {
            lastPageSignature = getCurrentPageSignature();
            indexPageData();
            startObserver();
            processCards(Array.from(document.querySelectorAll(CARD_SELECTOR)));
        }
    });

    // --- 8. INTERFACCIA UTENTE (UI & EVENTI) ---
    function initUI() {
        injectStyles();

        const panel = document.createElement('div');
        panel.id = 'tm-filter-panel';

        const savedLeft = parseFloat(localStorage.getItem('subitoPanelLeft'));
        const savedTop = parseFloat(localStorage.getItem('subitoPanelTop'));

        if (!isNaN(savedLeft) && !isNaN(savedTop)) {
            const safeX = Math.max(0, Math.min(savedLeft, window.innerWidth - PANEL_WIDTH));
            const safeY = Math.max(0, Math.min(savedTop, window.innerHeight - 50));
            panel.style.left = `${safeX}px`;
            panel.style.top = `${safeY}px`;
        } else {
            panel.style.bottom = '20px';
            panel.style.right = '20px';
        }

        panel.innerHTML = `
            <div id="tm-drag-header">
                <span style="font-weight: 700; color: #ff3e41; font-size: 14px; letter-spacing: -0.3px;">⠿ Filtri Subito</span>
                <div style="display: flex; align-items: center; gap: 8px; margin-left: 15px;">
                    <span id="tm-status-circle" style="width: 10px; height: 10px; border-radius: 50%; display: inline-block;"></span>
                    <button id="tm-info-btn" type="button" class="tm-info-btn" title="Profili e guida ai parametri" aria-label="Profili e informazioni sui parametri" aria-expanded="false">i</button>
                    <button id="tm-toggle-btn" type="button" style="background:none; border:none; font-size:20px; font-weight:bold; color:#6c757d; cursor:pointer; line-height: 1;">
                        ${state.isMinimized ? '+' : '−'}
                    </button>
                </div>
            </div>

            <div id="tm-panel-body" class="tm-panel-body ${state.isMinimized ? 'tm-hidden' : ''}">
                <div class="tm-row">
                    <div style="flex: 1;">
                        <label style="font-size:11.5px; color:#6c757d; font-weight: 500;">Prezzo Min (€)</label>
                        <input type="number" id="tm-input-min" class="tm-input" placeholder="Min">
                    </div>
                    <div style="flex: 1;">
                        <label style="font-size:11.5px; color:#6c757d; font-weight: 500;">Prezzo Max (€)</label>
                        <input type="number" id="tm-input-max" class="tm-input" placeholder="Max">
                    </div>
                </div>

                <div>
                    <label style="font-size:11.5px; color:#6c757d; font-weight: 500;">Blacklist (separate da virgola)</label>
                    <input type="text" id="tm-input-blacklist" class="tm-input" placeholder="es: rotto, cerco, finanziamento">
                </div>

                <div class="tm-checkbox-group">
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-sponsored" ${state.hideSponsored ? 'checked' : ''}>
                        <label for="tm-check-sponsored">Nascondi Vetrina / Pro</label>
                    </div>
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-collapse" ${state.collapseMode ? 'checked' : ''}>
                        <label for="tm-check-collapse">Scomparsa totale (Collassa griglia)</label>
                    </div>
                </div>

                <!-- DROPDOWN IMPOSTAZIONI AVANZATE -->
                <div id="tm-adv-dropdown-btn" class="tm-dropdown-btn">
                    <span>⚙️ Impostazioni Avanzate</span>
                    <span id="tm-adv-arrow">${state.isAdvOpen ? '▴' : '▾'}</span>
                </div>

                <div id="tm-adv-dropdown-content" class="tm-dropdown-content ${state.isAdvOpen ? '' : 'tm-hidden'}">
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-noprice" ${state.hideNoPrice ? 'checked' : ''}>
                        <label for="tm-check-noprice">Nascondi annunci senza prezzo</label>
                    </div>
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-companies" ${state.hideCompanies ? 'checked' : ''}>
                        <label for="tm-check-companies">Nascondi Aziende / Rivenditori</label>
                    </div>
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-adbanners" ${state.hideAdBanners ? 'checked' : ''}>
                        <label for="tm-check-adbanners">Nascondi i banner pubblicità</label>
                    </div>
                    <hr style="border: 0; border-top: 1px solid #e9ecef; margin: 2px 0;">
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-autostart" ${state.autoStartList ? 'checked' : ''}>
                        <label for="tm-check-autostart">Auto-start direttamente alla lista</label>
                    </div>
                    <div class="tm-row" style="gap: 6px;">
                        <div class="tm-checkbox-wrapper" style="flex: 1;">
                            <input type="checkbox" id="tm-check-autoscroll" ${state.autoScroll ? 'checked' : ''}>
                            <label for="tm-check-autoscroll">Auto-scroll (velocità):</label>
                        </div>
                        <input type="number" id="tm-input-scroll-speed" class="tm-input tm-inline-num" min="1" max="50" step="1" title="Velocità dello scroll">
                    </div>
                    <div class="tm-row" style="gap: 6px;">
                        <div class="tm-checkbox-wrapper" style="flex: 1;">
                            <input type="checkbox" id="tm-check-autoskip" ${state.autoSkip ? 'checked' : ''}>
                            <label for="tm-check-autoskip">Auto-skip a fine lista (s):</label>
                        </div>
                        <input type="number" id="tm-input-skip-sec" class="tm-input tm-inline-num" min="1" max="60" step="0.5" title="Secondi di attesa prima del cambio pagina">
                    </div>
                    <div class="tm-checkbox-wrapper">
                        <input type="checkbox" id="tm-check-smartmode" ${state.smartAutomation ? 'checked' : ''}>
                        <label for="tm-check-smartmode">Auto scroll/skip intelligente</label>
                    </div>
                </div>

                <div class="tm-row" style="margin-top: 2px;">
                    <button id="tm-btn-apply" class="tm-btn tm-btn-primary">Applica</button>
                    <button id="tm-btn-reset" class="tm-btn" style="background: #f1f3f5; border: 1px solid #ced4da; color: #495057; flex: 0.5;">Reset</button>
                </div>

                <div class="tm-row">
                    <button id="tm-btn-toggle" class="tm-btn"></button>
                </div>

                <div id="tm-status-text" style="font-size: 11.5px; text-align: center; font-weight: 600; margin-top: 2px;"></div>
            </div>

            <div id="tm-info-panel" class="tm-info-panel tm-hidden">
                <div class="tm-info-heading">Profili salvati</div>
                <div class="tm-profiles-box">
                    <div class="tm-profiles-save-row">
                        <input type="text" id="tm-profile-name-input" class="tm-input" maxlength="40" placeholder="Nome profilo (es. Auto, Telefoni)">
                        <button id="tm-profile-save-btn" type="button" class="tm-profile-save-btn">Salva</button>
                    </div>
                    <div id="tm-profiles-feedback" class="tm-profiles-feedback tm-hidden"></div>
                    <div id="tm-profiles-list" class="tm-profiles-list"></div>
                </div>

                <div class="tm-info-heading">Filtri</div>
                <ul class="tm-info-list">
                    <li><strong>Min / Max:</strong> filtra per prezzo (con Min esclude i senza prezzo).</li>
                    <li><strong>Blacklist:</strong> parole intere da escludere, separate da virgola.</li>
                    <li><strong>Vetrina / Pro:</strong> nasconde promossi e venditori Pro.</li>
                    <li><strong>Scomparsa totale:</strong> elimina le card e compatta la griglia (spento = semitrasparenti).</li>
                </ul>

                <div class="tm-info-heading">Avanzate</div>
                <ul class="tm-info-list">
                    <li><strong>Senza prezzo / Aziende / Banner:</strong> rimuove annunci senza prezzo, negozi e pubblicità.</li>
                    <li><strong>Auto-start:</strong> salta subito al primo annuncio.</li>
                    <li><strong>Auto-scroll:</strong> scorre in basso (rotellina su pausa; clicca lo stato per riprendere).</li>
                    <li><strong>Auto-skip:</strong> cambia pagina a fine lista (pausa col mouse su un annuncio).</li>
                    <li><strong>Intelligente:</strong> scorre a passi e adatta l'attesa all'ultima riga.</li>
                    <li><strong>Reset:</strong> azzera tutto senza eliminare i profili.</li>
                </ul>

                <div class="tm-info-summary">
                    <strong>Default:</strong> Scroll: 5. Skip: 3s.
                </div>

                <button id="tm-info-close-btn" type="button" class="tm-btn tm-btn-off">Torna ai filtri</button>
            </div>
        `;
        document.body.appendChild(panel);

        statusTextEl = document.getElementById('tm-status-text');
        const toggleBtn = document.getElementById('tm-btn-toggle');
        const statusCircle = document.getElementById('tm-status-circle');
        const bodyPanel = document.getElementById('tm-panel-body');
        const infoPanel = document.getElementById('tm-info-panel');
        const infoBtn = document.getElementById('tm-info-btn');
        const infoCloseBtn = document.getElementById('tm-info-close-btn');
        const toggleBtnMain = document.getElementById('tm-toggle-btn');
        const profileNameInput = document.getElementById('tm-profile-name-input');
        const profileSaveBtn = document.getElementById('tm-profile-save-btn');
        const profileFeedbackEl = document.getElementById('tm-profiles-feedback');
        const profilesListEl = document.getElementById('tm-profiles-list');
        const inputMin = document.getElementById('tm-input-min');
        const inputMax = document.getElementById('tm-input-max');
        const inputBlacklist = document.getElementById('tm-input-blacklist');
        const inputScrollSpeed = document.getElementById('tm-input-scroll-speed');
        const inputSkipSec = document.getElementById('tm-input-skip-sec');

        let isInfoOpen = false;
        let savedProfiles = loadSavedProfiles();

        inputMin.value = state.minPrice;
        inputMax.value = state.maxPrice;
        inputBlacklist.value = state.blacklist;
        inputScrollSpeed.value = state.autoScrollSpeed;
        inputSkipSec.value = state.autoSkipSeconds;

        // Ripresa Auto-Scroll cliccando la barra di stato in pausa
        statusTextEl.addEventListener('click', resumeAutoScroll);
        statusTextEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                if (state.isActive && state.autoScroll && userPausedScroll) {
                    e.preventDefault();
                    resumeAutoScroll();
                }
            }
        });

        // Mantiene il pannello dentro i margini visibili della finestra
        function clampPanelToViewport(persist = false) {
            const panelWidth = panel.offsetWidth || (state.isMinimized && !isInfoOpen ? 160 : PANEL_WIDTH);
            const panelHeight = panel.offsetHeight || 50;
            const maxX = Math.max(0, window.innerWidth - panelWidth);
            const maxY = Math.max(0, window.innerHeight - panelHeight);

            const currentLeft = parseFloat(panel.style.left);
            const currentTop = parseFloat(panel.style.top);

            if (!isNaN(currentLeft) && !isNaN(currentTop)) {
                const clampedX = Math.max(0, Math.min(currentLeft, maxX));
                const clampedY = Math.max(0, Math.min(currentTop, maxY));

                if (clampedX !== currentLeft) {
                    panel.style.left = `${clampedX}px`;
                }
                if (clampedY !== currentTop) {
                    panel.style.top = `${clampedY}px`;
                }

                if (persist && (clampedX !== currentLeft || clampedY !== currentTop)) {
                    localStorage.setItem('subitoPanelLeft', clampedX);
                    localStorage.setItem('subitoPanelTop', clampedY);
                }
            } else {
                const rect = panel.getBoundingClientRect();
                if (rect.left < 0 || rect.top < 0 || rect.right > window.innerWidth || rect.bottom > window.innerHeight) {
                    const clampedX = Math.max(0, Math.min(rect.left, maxX));
                    const clampedY = Math.max(0, Math.min(rect.top, maxY));
                    panel.style.left = `${clampedX}px`;
                    panel.style.top = `${clampedY}px`;
                    panel.style.right = 'auto';
                    panel.style.bottom = 'auto';

                    if (persist) {
                        localStorage.setItem('subitoPanelLeft', clampedX);
                        localStorage.setItem('subitoPanelTop', clampedY);
                    }
                }
            }
        }

        window.addEventListener('resize', () => {
            if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
            resizeDebounceTimer = setTimeout(() => {
                resizeDebounceTimer = null;
                clampPanelToViewport(true);
            }, 150);
        }, { passive: true });

        function showProfileFeedback(message, isError = false) {
            if (profileFeedbackTimer) {
                clearTimeout(profileFeedbackTimer);
                profileFeedbackTimer = null;
            }
            profileFeedbackEl.textContent = message;
            profileFeedbackEl.classList.toggle('tm-feedback-error', isError);
            profileFeedbackEl.classList.remove('tm-hidden');

            profileFeedbackTimer = setTimeout(() => {
                profileFeedbackTimer = null;
                profileFeedbackEl.classList.add('tm-hidden');
            }, 2400);
        }

        function renderProfilesList() {
            const sortedNames = Object.keys(savedProfiles).sort((a, b) =>
                a.localeCompare(b, 'it', { sensitivity: 'base' })
            );

            profilesListEl.replaceChildren();

            if (sortedNames.length === 0) {
                const emptyMsg = document.createElement('p');
                emptyMsg.className = 'tm-profiles-empty';
                emptyMsg.textContent = 'Nessun profilo salvato.';
                profilesListEl.appendChild(emptyMsg);
                return;
            }

            const fragment = document.createDocumentFragment();

            for (const name of sortedNames) {
                const row = document.createElement('div');
                row.className = 'tm-profile-item';

                const label = document.createElement('span');
                label.className = 'tm-profile-name';
                label.textContent = name;
                label.title = name;

                const actions = document.createElement('div');
                actions.className = 'tm-profile-actions';

                const loadBtn = document.createElement('button');
                loadBtn.type = 'button';
                loadBtn.className = 'tm-profile-action-btn tm-profile-load';
                loadBtn.textContent = 'Carica';
                loadBtn.dataset.action = 'load';
                loadBtn.dataset.profileName = name;

                const deleteBtn = document.createElement('button');
                deleteBtn.type = 'button';
                deleteBtn.className = 'tm-profile-action-btn tm-profile-delete';
                deleteBtn.textContent = 'Elimina';
                deleteBtn.dataset.action = 'delete';
                deleteBtn.dataset.profileName = name;

                actions.append(loadBtn, deleteBtn);
                row.append(label, actions);
                fragment.appendChild(row);
            }

            profilesListEl.appendChild(fragment);
        }

        function syncPanelVisibility() {
            const isExpanded = isInfoOpen || !state.isMinimized;
            infoPanel.classList.toggle('tm-hidden', !isInfoOpen);
            bodyPanel.classList.toggle('tm-hidden', isInfoOpen || state.isMinimized);
            infoBtn.classList.toggle('tm-hidden', !isExpanded); // <-- Aggiungi questa riga
            infoBtn.classList.toggle('tm-info-active', isInfoOpen);
            infoBtn.setAttribute('aria-expanded', isInfoOpen.toString());
            panel.style.width = isExpanded ? `${PANEL_WIDTH}px` : 'auto';
            toggleBtnMain.textContent = isExpanded ? '−' : '+';

            if (isInfoOpen) {
                savedProfiles = loadSavedProfiles();
                renderProfilesList();
            }

            clampPanelToViewport(false);
        }

        syncPanelVisibility();

        function updateStateUI() {
            if (state.isActive) {
                toggleBtn.textContent = 'Filtro Attivo (Clicca per spegnere)';
                toggleBtn.className = 'tm-btn tm-btn-on';
                statusCircle?.classList.add('tm-circle-animated');
                if (statusCircle) statusCircle.style.backgroundColor = '';
            } else {
                toggleBtn.textContent = 'Filtro Spento (Clicca per attivare)';
                toggleBtn.className = 'tm-btn tm-btn-off';
                statusCircle?.classList.remove('tm-circle-animated');
                if (statusCircle) statusCircle.style.backgroundColor = '#6c757d';
            }
            updateCounterUI();
        }

        updateStateUI();

        const autoSelect = function() { this.select(); };
        [inputMin, inputMax, inputBlacklist, inputScrollSpeed, inputSkipSec].forEach(el => {
            el.addEventListener('focus', autoSelect);
        });

        // Toggle Guida Rapida & Profili (Info)
        infoBtn.addEventListener('click', () => {
            isInfoOpen = !isInfoOpen;
            syncPanelVisibility();
        });

        infoCloseBtn.addEventListener('click', () => {
            isInfoOpen = false;
            syncPanelVisibility();
        });

        // Toggle Dropdown Impostazioni Avanzate
        const advBtn = document.getElementById('tm-adv-dropdown-btn');
        const advContent = document.getElementById('tm-adv-dropdown-content');
        const advArrow = document.getElementById('tm-adv-arrow');

        advBtn.addEventListener('click', () => {
            state.isAdvOpen = !state.isAdvOpen;
            localStorage.setItem('subitoAdvDropdownOpen', state.isAdvOpen);
            advContent.classList.toggle('tm-hidden', !state.isAdvOpen);
            advArrow.textContent = state.isAdvOpen ? '▴' : '▾';
            clampPanelToViewport(false);
        });

        // Drag & Drop con rimozione garantita dei listener
        const header = document.getElementById('tm-drag-header');
        let startX = 0;
        let startY = 0;
        let isDragging = false;

        function onMouseMove(e) {
            const x = Math.max(0, Math.min(e.clientX - startX, window.innerWidth - panel.offsetWidth));
            const y = Math.max(0, Math.min(e.clientY - startY, window.innerHeight - panel.offsetHeight));
            panel.style.left = `${x}px`;
            panel.style.top = `${y}px`;
            panel.style.bottom = 'auto';
            panel.style.right = 'auto';
        }

        function cleanupDragListeners() {
            if (!isDragging) return;
            isDragging = false;
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            window.removeEventListener('blur', cleanupDragListeners);
        }

        function onMouseUp() {
            cleanupDragListeners();
            const left = parseFloat(panel.style.left);
            const top = parseFloat(panel.style.top);
            if (!isNaN(left) && !isNaN(top)) {
                localStorage.setItem('subitoPanelLeft', left);
                localStorage.setItem('subitoPanelTop', top);
            }
        }

        activeDragCleanup = cleanupDragListeners;

        header.addEventListener('mousedown', (e) => {
            if (e.target.tagName === 'BUTTON') return;
            cleanupDragListeners();
            const rect = panel.getBoundingClientRect();
            startX = e.clientX - rect.left;
            startY = e.clientY - rect.top;
            isDragging = true;
            e.preventDefault();
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
            window.addEventListener('blur', cleanupDragListeners);
        });

        // Minimizza pannello
        toggleBtnMain.addEventListener('click', () => {
            if (isInfoOpen) {
                isInfoOpen = false;
                state.isMinimized = true;
            } else {
                state.isMinimized = !state.isMinimized;
            }
            localStorage.setItem('subitoPanelMinimized', state.isMinimized);
            syncPanelVisibility();
        });

        const forceRecalculateAll = () => {
            if (state.isActive) {
                indexPageData();
            }
            const allCards = Array.from(document.querySelectorAll(CARD_SELECTOR));
            processCards(allCards);
        };

        const applyFilters = () => {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }

            state.minPrice = inputMin.value;
            state.maxPrice = inputMax.value;
            state.blacklist = inputBlacklist.value;
            state.hideSponsored = document.getElementById('tm-check-sponsored').checked;
            state.collapseMode = document.getElementById('tm-check-collapse').checked;
            // Avanzate
            state.hideNoPrice = document.getElementById('tm-check-noprice').checked;
            state.hideCompanies = document.getElementById('tm-check-companies').checked;
            state.hideAdBanners = document.getElementById('tm-check-adbanners').checked;
            state.autoStartList = document.getElementById('tm-check-autostart').checked;
            state.autoScroll = document.getElementById('tm-check-autoscroll').checked;
            state.autoScrollSpeed = Math.max(0.5, parseFloat(inputScrollSpeed.value) || 5);
            state.autoSkip = document.getElementById('tm-check-autoskip').checked;
            state.autoSkipSeconds = Math.max(0.5, parseFloat(inputSkipSec.value) || 3);
            state.smartAutomation = document.getElementById('tm-check-smartmode').checked;

            state.isActive = true;
            userPausedScroll = false;
            isHoveringCard = false;
            stopAutoScroll();
            stopAutoSkipCountdown();
            lastPageSignature = getCurrentPageSignature();
            startObserver();

            localStorage.setItem('subitoMinPrice', state.minPrice);
            localStorage.setItem('subitoMaxPrice', state.maxPrice);
            localStorage.setItem('subitoBlacklist', state.blacklist);
            localStorage.setItem('subitoHideSponsored', state.hideSponsored);
            localStorage.setItem('subitoCollapseMode', state.collapseMode);
            localStorage.setItem('subitoHideNoPrice', state.hideNoPrice);
            localStorage.setItem('subitoHideCompanies', state.hideCompanies);
            localStorage.setItem('subitoHideAdBanners', state.hideAdBanners);
            localStorage.setItem('subitoAutoStartList', state.autoStartList);
            localStorage.setItem('subitoAutoScroll', state.autoScroll);
            localStorage.setItem('subitoAutoScrollSpeed', state.autoScrollSpeed);
            localStorage.setItem('subitoAutoSkip', state.autoSkip);
            localStorage.setItem('subitoAutoSkipSeconds', state.autoSkipSeconds);
            localStorage.setItem('subitoSmartAutomation', state.smartAutomation);
            localStorage.setItem('subitoFilterActive', 'true');

            updateStateUI();
            executeAutoStartToList();
            forceRecalculateAll();
        };

        // Salvataggio, caricamento ed eliminazione profili
        function captureCurrentProfileSettings() {
            return {
                minPrice: inputMin.value,
                maxPrice: inputMax.value,
                blacklist: inputBlacklist.value,
                hideSponsored: document.getElementById('tm-check-sponsored').checked,
                collapseMode: document.getElementById('tm-check-collapse').checked,
                hideNoPrice: document.getElementById('tm-check-noprice').checked,
                hideCompanies: document.getElementById('tm-check-companies').checked,
                hideAdBanners: document.getElementById('tm-check-adbanners').checked,
                autoStartList: document.getElementById('tm-check-autostart').checked,
                autoScroll: document.getElementById('tm-check-autoscroll').checked,
                autoScrollSpeed: Math.max(0.5, parseFloat(inputScrollSpeed.value) || 5),
                autoSkip: document.getElementById('tm-check-autoskip').checked,
                autoSkipSeconds: Math.max(0.5, parseFloat(inputSkipSec.value) || 3),
                smartAutomation: document.getElementById('tm-check-smartmode').checked
            };
        }

        function saveCurrentProfile() {
            const rawName = profileNameInput.value.trim();
            if (!rawName) {
                showProfileFeedback('Inserisci un nome per il profilo.', true);
                profileNameInput.focus();
                return;
            }

            savedProfiles = loadSavedProfiles();
            const existingKey = Object.keys(savedProfiles).find(
                key => key.toLowerCase() === rawName.toLowerCase()
            );
            const isOverwrite = Boolean(existingKey);

            if (existingKey && existingKey !== rawName) {
                delete savedProfiles[existingKey];
            }

            savedProfiles[rawName] = captureCurrentProfileSettings();

            if (!persistSavedProfiles(savedProfiles)) {
                showProfileFeedback('Impossibile salvare il profilo nello storage.', true);
                return;
            }

            profileNameInput.value = '';
            renderProfilesList();
            showProfileFeedback(isOverwrite ? 'Profilo aggiornato.' : 'Profilo salvato.');
        }

        function applyProfileByName(name) {
            savedProfiles = loadSavedProfiles();
            const profile = savedProfiles[name];
            if (!profile) {
                renderProfilesList();
                showProfileFeedback('Profilo non trovato.', true);
                return;
            }

            inputMin.value = profile.minPrice ?? '';
            inputMax.value = profile.maxPrice ?? '';
            inputBlacklist.value = profile.blacklist ?? '';
            document.getElementById('tm-check-sponsored').checked = Boolean(profile.hideSponsored);
            document.getElementById('tm-check-collapse').checked = Boolean(profile.collapseMode);
            document.getElementById('tm-check-noprice').checked = Boolean(profile.hideNoPrice);
            document.getElementById('tm-check-companies').checked = Boolean(profile.hideCompanies);
            document.getElementById('tm-check-adbanners').checked = Boolean(profile.hideAdBanners);
            document.getElementById('tm-check-autostart').checked = Boolean(profile.autoStartList);
            document.getElementById('tm-check-autoscroll').checked = Boolean(profile.autoScroll);
            inputScrollSpeed.value = Math.max(0.5, parseFloat(profile.autoScrollSpeed) || 5);
            document.getElementById('tm-check-autoskip').checked = Boolean(profile.autoSkip);
            inputSkipSec.value = Math.max(0.5, parseFloat(profile.autoSkipSeconds) || 3);
            document.getElementById('tm-check-smartmode').checked = Boolean(profile.smartAutomation);

            applyFilters();
            showProfileFeedback(`Profilo "${name}" caricato.`);
        }

        function deleteProfileByName(name) {
            savedProfiles = loadSavedProfiles();
            if (!Object.prototype.hasOwnProperty.call(savedProfiles, name)) {
                renderProfilesList();
                return;
            }

            delete savedProfiles[name];
            if (!persistSavedProfiles(savedProfiles)) {
                showProfileFeedback('Impossibile eliminare il profilo.', true);
                return;
            }

            renderProfilesList();
            showProfileFeedback(`Profilo "${name}" eliminato.`);
        }

        profileSaveBtn.addEventListener('click', saveCurrentProfile);
        profileNameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                saveCurrentProfile();
            }
        });

        // Event delegation sul contenitore lista profili (zero listener duplicati)
        profilesListEl.addEventListener('click', (e) => {
            const btn = e.target.closest?.('button[data-action]');
            if (!btn) return;
            const action = btn.dataset.action;
            const name = btn.dataset.profileName;
            if (!name) return;

            if (action === 'load') {
                applyProfileByName(name);
            } else if (action === 'delete') {
                deleteProfileByName(name);
            }
        });

        const debouncedApply = () => {
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                debounceTimer = null;
                applyFilters();
            }, 300);
        };

        [inputMin, inputMax, inputBlacklist, inputScrollSpeed, inputSkipSec].forEach(el => {
            el.addEventListener('input', debouncedApply);
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    applyFilters();
                }
            });
        });

        document.getElementById('tm-btn-apply').addEventListener('click', applyFilters);

        const allCheckIds = [
            'tm-check-sponsored', 'tm-check-collapse',
            'tm-check-noprice', 'tm-check-companies',
            'tm-check-adbanners', 'tm-check-autostart',
            'tm-check-autoscroll', 'tm-check-autoskip',
            'tm-check-smartmode'
        ];
        allCheckIds.forEach(id => {
            document.getElementById(id).addEventListener('change', applyFilters);
        });

        toggleBtn.addEventListener('click', () => {
            state.isActive = !state.isActive;
            localStorage.setItem('subitoFilterActive', state.isActive.toString());

            if (!state.isActive) {
                stopAllBackgroundWork(true);
            } else {
                userPausedScroll = false;
                lastPageSignature = getCurrentPageSignature();
                startObserver();
            }

            updateStateUI();
            forceRecalculateAll();
        });

        document.getElementById('tm-btn-reset').addEventListener('click', () => {
            stopAllBackgroundWork(true);

            inputMin.value = '';
            inputMax.value = '';
            inputBlacklist.value = '';
            inputScrollSpeed.value = 5;
            inputSkipSec.value = 3;
            allCheckIds.forEach(id => {
                document.getElementById(id).checked = false;
            });

            Object.assign(state, {
                minPrice: '', maxPrice: '', blacklist: '',
                hideSponsored: false, collapseMode: false,
                hideNoPrice: false, hideCompanies: false,
                hideAdBanners: false, autoStartList: false,
                autoScroll: false, autoScrollSpeed: 5,
                autoSkip: false, autoSkipSeconds: 3,
                smartAutomation: false, isActive: false
            });

            cachedBlacklistStr = null;
            cachedBlacklistRegex = null;

            ['subitoMinPrice', 'subitoMaxPrice', 'subitoBlacklist'].forEach(k => localStorage.setItem(k, ''));
            [
                'subitoHideSponsored', 'subitoCollapseMode',
                'subitoHideNoPrice', 'subitoHideCompanies',
                'subitoHideAdBanners', 'subitoAutoStartList',
                'subitoAutoScroll', 'subitoAutoSkip',
                'subitoSmartAutomation', 'subitoFilterActive'
            ].forEach(k => localStorage.setItem(k, 'false'));
            localStorage.setItem('subitoAutoScrollSpeed', '5');
            localStorage.setItem('subitoAutoSkipSeconds', '3');

            updateStateUI();
            forceRecalculateAll();
        });
    }

    // --- 9. AVVIO ---
    initUI();
    lastPageSignature = getCurrentPageSignature();

    if (state.isActive) {
        indexPageData();
        startObserver();
        executeAutoStartToList();
        processCards(Array.from(document.querySelectorAll(CARD_SELECTOR)));

        initSyncTimer = setTimeout(() => {
            initSyncTimer = null;
            if (!state.isActive) return;
            indexPageData();
            executeAutoStartToList();
            processCards(Array.from(document.querySelectorAll(CARD_SELECTOR)));
        }, 600);
    }

})();
