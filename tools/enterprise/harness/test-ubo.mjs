/*******************************************************************************

    Functional checks of the uBO Chromium MV3 enterprise build, against a
    real Chrome which received the extension through genuine managed policy.

    Ground truth for "was the request blocked" is the local test server's hit
    log (did the request reach the network), not the extension's own report.

    Expects (see run-ubo-tests.sh):
    - managed storage policy for the extension with the filters below in
      `toOverwrite.filters`;
    - /dist/test-config.json: { "v1": "<version>", "v2": "<version>" }, and
      /dist/update-v2.xml pointing to a CRX of version v2 (upgrade test).

*/

import { CDP, Page, sleep } from './cdp.mjs';
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const EXT_ID = process.env.EXT_ID;
const ONLY = process.env.TEST_FILTER ? new RegExp(process.env.TEST_FILTER) : null;
const config = JSON.parse(fs.readFileSync('/dist/test-config.json', 'utf8'));

// Also used by run-ubo-tests.sh to build the managed storage policy
const TEST_FILTERS = JSON.parse(fs.readFileSync(new URL('./test-ubo-filters.json', import.meta.url), 'utf8'));

/******************************************************************************/

const results = [];
const check = (name, ok, detail = '', opts = {}) => {
    const status = opts.info ? 'INFO' : ok ? 'PASS' : 'FAIL';
    results.push({ name, ok: opts.info ? true : ok, status, detail });
    console.log(`${status}  ${name}${detail ? `  -- ${detail}` : ''}`);
};

const hits = async ( ) => (await fetch('http://127.0.0.1/__hits')).json();
const resetHits = ( ) => fetch('http://127.0.0.1/__reset');
const hitCount = async (host, path) =>
    (await hits()).filter(h => h.host === host && h.path === path).length;

const pageFetch = (page, url, timeout = 40000) => page.evaluate(`(async ( ) => {
    const t0 = performance.now();
    try {
        const r = await fetch(${JSON.stringify(url)}, { cache: 'no-store' });
        return { ok: true, status: r.status, text: await r.text(), ms: performance.now() - t0 };
    } catch (e) {
        return { ok: false, error: String(e), ms: performance.now() - t0 };
    }
})()`, timeout);

// Ask the cross-site frame (site-b.test) embedded in site-a.test/ to do
// something, so that requests originate from the frame.
const frameRequest = (page, message) => page.evaluate(`new Promise(resolve => {
    const onmsg = ev => {
        if ( ev.data instanceof Object === false ) { return; }
        const r = ev.data.frameFetch || ev.data.frameState;
        if ( r === undefined ) { return; }
        removeEventListener('message', onmsg);
        resolve(r);
    };
    addEventListener('message', onmsg);
    document.getElementById('frame').contentWindow.postMessage(${JSON.stringify(message)}, '*');
    setTimeout(( ) => resolve({ timeout: true }), 30000);
})`, 40000);

const restartChrome = async (startUrl = 'about:blank') => {
    try { execSync('pkill -x chrome'); } catch { }
    for ( let i = 0; i < 50; i++ ) {
        try { execSync('pgrep -x chrome'); } catch { break; }
        await sleep(200);
    }
    await sleep(500);
    execSync(`su chrome -s /bin/bash -c "DISPLAY=:99 google-chrome --user-data-dir=$PROFILE --remote-debugging-port=9222 --no-first-run --no-default-browser-check ${startUrl} >>/tmp/chrome.log 2>&1 &"`);
    return CDP.connect();
};

const attachPage = async (cdp, urlPrefix) => {
    const until = Date.now() + 20000;
    while ( Date.now() < until ) {
        const t = (await cdp.targets()).find(t => t.type === 'page' && t.url.startsWith(urlPrefix));
        if ( t ) {
            const sessionId = await cdp.attach(t.targetId);
            await cdp.send('Runtime.enable', {}, sessionId);
            return new Page(cdp, t.targetId, sessionId);
        }
        await sleep(200);
    }
    throw new Error(`no page ${urlPrefix}`);
};

const READY = `self.uBOmv3?.ready === true && self.µBlock?.readyToFilter === true`;

// Scriptlets are injected from the service worker when a document is
// committed (same as uBO MV2 on Chromium): whether they land before the
// page's inline scripts depends on the worker handling the event at once.
// Wait until the worker's event loop is idle (i.e. not compiling filter lists
// in the background) before asserting that timing.
const waitWorkerIdle = async (cdp, timeout = 120000) => {
    const until = Date.now() + timeout;
    let calm = 0;
    while ( Date.now() < until ) {
        const lag = await cdp.evalInWorker(EXT_ID, `new Promise(resolve => {
            const t0 = performance.now();
            setTimeout(( ) => resolve(performance.now() - t0), 0);
        })`).catch(( ) => 1000);
        calm = lag < 10 ? calm + 1 : 0;
        if ( calm >= 10 ) { return true; }
        await sleep(200);
    }
    return false;
};

const swState = cdp => cdp.evalInWorker(EXT_ID, `({
    swStartedAt: self.uBOmv3.stats.swStartedAt,
    stats: self.uBOmv3.stats,
    late: self.uBOmv3.lateRegistrations,
})`);

// The state of site-a.test/ as observed from the page's main world
const SITE_A_STATE = `({
    atLoad: window.atLoad,
    constNow: window.uboTestConst,
    evalResult: window.evalResult,
    trackerLoaded: window.trackerLoaded,
    trackerEvent: window.trackerEvent,
    adDisplay: getComputedStyle(document.getElementById('ad')).display,
    contentDisplay: getComputedStyle(document.getElementById('content')).display,
    procDisplay: getComputedStyle(document.getElementById('proc')).display,
    isoAttr: document.getElementById('iso-target').getAttribute('data-ubo'),
    localStorageItem: localStorage.getItem('uboTestKey'),
    adImgLoaded: document.getElementById('adimg').naturalWidth > 0,
})`;

const checkSiteA = (label, s, opts = {}) => {
    check(`${label}: cosmetic filter hides .ad-banner, leaves #content`,
        s.adDisplay === 'none' && s.contentDisplay !== 'none', `ad=${s.adDisplay} content=${s.contentDisplay}`, opts);
    check(`${label}: procedural cosmetic filter (:has-text)`,
        s.procDisplay === 'none', `proc=${s.procDisplay}`, opts);
    check(`${label}: scriptlet set-constant (MAIN) effective before page scripts`,
        s.atLoad?.uboTestConst === 42, `${JSON.stringify(s.atLoad)} after load=${s.constNow}`, opts);
    check(`${label}: scriptlet nofab (imported from WAR resource) effective before page scripts`,
        s.atLoad?.fab === 'object', `typeof fuckAdBlock at load=${s.atLoad?.fab}`, opts);
    check(`${label}: scriptlet noeval (imported from WAR resource)`,
        s.evalResult === undefined, `evalResult=${s.evalResult}`, opts);
    check(`${label}: scriptlet set-attr`,
        s.isoAttr === 'true', `data-ubo=${s.isoAttr}`, opts);
    check(`${label}: scriptlet set-local-storage-item (ISOLATED world)`,
        s.localStorageItem === 'true', `uboTestKey=${s.localStorageItem}`, opts);
    check(`${label}: $redirect=noop.js: script redirected to neutered resource`,
        s.trackerLoaded === undefined && s.trackerEvent === 'load',
        `trackerLoaded=${s.trackerLoaded} scriptEvent=${s.trackerEvent}`, opts);
};

/******************************************************************************/

const phases = [];
const phase = (name, fn) => phases.push({ name, fn });

const ctx = {};

phase('install', async ( ) => {
    const t0 = Date.now();
    ctx.cdp = await CDP.connect();
    if ( process.env.DEBUG_SW ) {
        await ctx.cdp.captureWorkerConsole(EXT_ID, (n, type, text) => {
            if ( new RegExp(process.env.DEBUG_SW).test(text) === false ) { return; }
            console.log(`    [SW#${n} ${type}] ${text.slice(0, 500)}`);
        });
    }
    await ctx.cdp.waitForExtensionWorker(EXT_ID, 90000);
    // Chrome populates storage.managed shortly after a forced install; the
    // extension restarts itself to apply the admin settings (sw-policy.js).
    const ADMIN_APPLIED = `${READY} && chrome.storage.local.get('user-filters').then(b =>
        ${JSON.stringify(TEST_FILTERS)}.every(f => (b['user-filters'] || '').includes(f))
    )`;
    const applied = await ctx.cdp.waitInWorker(EXT_ID, ADMIN_APPLIED, 90000).catch(e => e.message);
    check('admin policy filters (managed storage toOverwrite.filters) in effect after install',
        applied === true, `after ${Date.now() - t0} ms from browser launch`);
    const timeline = await ctx.cdp.evalInWorker(EXT_ID, `chrome.storage.local.get('uBOmv3.policyRestarts').then(b => ({
        policyRestarts: b['uBOmv3.policyRestarts'] || [],
        swStartedAt: self.uBOmv3.stats.swStartedAt,
    }))`).catch(e => ({ error: e.message }));
    check('admin policy restarts (ms from browser launch)', true, JSON.stringify({
        policyRestarts: timeline.policyRestarts?.map(t => t - t0),
        swStartedAt: timeline.swStartedAt - t0,
    }), { info: true });
    await sleep(2000);
    await ctx.cdp.waitInWorker(EXT_ID, READY, 30000);
    const info = await ctx.cdp.evalInWorker(EXT_ID, `chrome.management.getSelf().then(s => ({
        installType: s.installType, version: s.version, versionName: s.versionName,
        mayDisable: s.mayDisable, enabled: s.enabled,
        appVersion: vAPI.app.version, appName: vAPI.app.name,
    }))`);
    check('policy install: installType === "admin", not user-disableable',
        info.installType === 'admin' && info.mayDisable === false && info.enabled, JSON.stringify(info));
    check('manifest version tracks upstream and version_name adds -ent',
        info.version === config.v1 && info.versionName === `${config.v1}-ent`, JSON.stringify(info));
    const st = await swState(ctx.cdp);
    check('all event listeners registered synchronously at SW start', st.late.length === 0, JSON.stringify(st.late));
    check('engine ready (no forced readiness)', st.stats.readyForced !== true, `readyAfter=${st.stats.readyAfter} ms`);
    const userFilters = await ctx.cdp.evalInWorker(EXT_ID, `self.µBlock.availableFilterLists['user-filters']`);
    check('admin filters compiled into engine', userFilters?.entryCount >= TEST_FILTERS.length, JSON.stringify(userFilters));
});

phase('network', async ( ) => {
    const { cdp } = ctx;
    await resetHits();
    const page = ctx.page = await cdp.newPage('http://site-a.test/');
    await sleep(1000);
    check('||ads.test^ blocks image (no request reached network)',
        await hitCount('ads.test', '/banner.png') === 0, `hits=${await hitCount('ads.test', '/banner.png')}`);
    check('$redirect: tracker script never reached network',
        await hitCount('tracker.test', '/t.js') === 0);
    let r = await pageFetch(page, 'http://ads.test/probe/xhr');
    check('||ads.test^ blocks fetch', r.ok === false && await hitCount('ads.test', '/probe/xhr') === 0, JSON.stringify(r));
    r = await pageFetch(page, 'http://ads.test/probe/allowed');
    check('@@ exception filter overrides block', r.ok && r.text === 'probe:/probe/allowed', JSON.stringify(r));
    r = await pageFetch(page, 'http://cdn.test/probe/plain');
    check('unrelated 3rd-party request passes', r.ok && r.text === 'probe:/probe/plain', JSON.stringify(r));
    r = await pageFetch(page, 'http://cdn.test/probe/request-header');
    check('$requestheader matches a request to its target host',
        r.ok === false && await hitCount('cdn.test', '/probe/request-header') === 1, JSON.stringify(r));
    check('$domain=site-b.test: request from site-b frame blocked, control passes',
        await hitCount('cdn.test', '/probe/frame-only') === 0 && await hitCount('cdn.test', '/probe/frame-control') === 1,
        `frame-only=${await hitCount('cdn.test', '/probe/frame-only')} frame-control=${await hitCount('cdn.test', '/probe/frame-control')}`);
    r = await pageFetch(page, 'http://cdn.test/probe/frame-only?from-a');
    check('$domain=site-b.test does not block same URL from site-a.test', r.ok, JSON.stringify(r));

    const p2 = await cdp.newPage('about:blank');
    await resetHits();
    await p2.goto('http://site-a.test/probe/param?utm_source=x&keep=1');
    const h = (await hits()).filter(h => h.path === '/probe/param');
    check('$removeparam strips utm_source from navigation',
        h.length !== 0 && h.every(h => h.query === 'keep=1'), JSON.stringify(h.map(h => h.query)));

    const p3 = await cdp.newPage('http://site-b.test/csp-inject.html');
    const csp = await p3.evaluate('({ title: document.title, url: location.href })');
    check('$csp injects Content-Security-Policy (inline script prevented)', csp.title === 'before', JSON.stringify(csp));
    await p3.close();

    await resetHits();
    const nav = await p2.goto('http://site-a.test/probe/strict');
    await sleep(500);
    const url = await p2.evaluate('location.href').catch(e => e.message);
    check('strict blocking ($document): navigation replaced by document-blocked page',
        await hitCount('site-a.test', '/probe/strict') === 0 && url.startsWith(`chrome-extension://${EXT_ID}/document-blocked.html`),
        `url=${url.slice(0, 80)} errorText=${nav.errorText}`);

    await p2.close();
});

phase('cosmetic-scriptlets', async ( ) => {
    const { cdp, page } = ctx;
    // The page was loaded shortly after install, while uBO was possibly still
    // compiling/updating filter lists: reported, not asserted.
    checkSiteA('shortly after install', await page.evaluate(SITE_A_STATE), { info: true });
    check('service worker idle', await waitWorkerIdle(cdp));
    // Same-site navigations: see the scriptlet-timing phase
    await page.goto('http://cdn.test/');
    await page.goto('http://site-a.test/');
    await sleep(500);
    checkSiteA('warm SW', await page.evaluate(SITE_A_STATE));
    const frameState = await frameRequest(page, 'state');
    check('cosmetic filter applied in cross-site frame', frameState.adDisplay === 'none' && frameState.contentDisplay !== 'none', JSON.stringify(frameState));

    const p2 = await cdp.newPage('http://site-a.test/csp.html');
    await sleep(500);
    const s = await p2.evaluate(`({
        atLoad: window.atLoad,
        isoAttr: document.getElementById('iso-target').getAttribute('data-ubo'),
        localStorageItem: localStorage.getItem('uboTestKey'),
    })`);
    check('strict page CSP (no inline script): MAIN scriptlets still effective before page scripts',
        s.atLoad?.uboTestConst === 42 && s.atLoad?.fab === 'object', JSON.stringify(s.atLoad));
    check('strict page CSP: set-attr and ISOLATED scriptlets effective',
        s.isoAttr === 'true' && s.localStorageItem === 'true', JSON.stringify(s));
    await p2.close();

    const p3 = await cdp.newPage('http://cdn.test/');
    const leak = await p3.evaluate('({ c: window.uboTestConst, ls: localStorage.getItem("uboTestKey") })');
    check('site-specific scriptlets not injected on other sites', leak.c === undefined && leak.ls === null, JSON.stringify(leak));
    await p3.close();
});

// MAIN world scriptlets which must run before the page's own inline scripts
// (set-constant, nofab), over repeated navigations. Scriptlets are injected
// when the navigation is committed, as uBO MV2 does on Chromium, which races
// with the parsing of the document by the renderer:
// - a navigation in a new renderer process (new tab, cross-site navigation)
//   is slow enough to start that the injection wins: asserted;
// - a same-site navigation reuses the renderer process: the injection wins
//   only if the HTML reaches the renderer some 20 ms after the response
//   headers. Reported, not asserted (documented limitation).
phase('scriptlet-timing', async ( ) => {
    const { cdp } = ctx;
    const N = Number(process.env.TIMING_RUNS || 10);
    const MIN_RATIO = 0.9;
    check('service worker idle', await waitWorkerIdle(cdp));
    const onTime = s => s.atLoad?.uboTestConst === 42 && s.atLoad?.fab === 'object';
    const report = (label, ok, asserted) => {
        check(`MAIN scriptlets before inline page scripts: ${label}`,
            ok >= N * MIN_RATIO, `${ok}/${N}`, { info: asserted !== true });
    };
    const tab = await cdp.newPage('about:blank');
    for ( const bodydelay of [ 0, 10, 20, 50 ] ) {
        let ok = 0;
        for ( let i = 0; i < N; i++ ) {
            await tab.goto(`http://site-a.test/?bodydelay=${bodydelay}&i=${i}`);
            if ( onTime(await tab.evaluate(SITE_A_STATE)) ) { ok += 1; }
        }
        report(`same-site navigation, HTML body ${bodydelay} ms after headers`, ok, bodydelay >= 50);
    }
    {
        let ok = 0;
        for ( let i = 0; i < N; i++ ) {
            await tab.goto(`http://cdn.test/?i=${i}`);
            await tab.goto(`http://site-a.test/?i=${i}`);
            if ( onTime(await tab.evaluate(SITE_A_STATE)) ) { ok += 1; }
        }
        report('cross-site navigation in same tab', ok, true);
    }
    await tab.close();
    {
        let ok = 0;
        for ( let i = 0; i < N; i++ ) {
            const p = await cdp.newPage(`http://site-a.test/?i=${i}`);
            if ( onTime(await p.evaluate(SITE_A_STATE)) ) { ok += 1; }
            await p.close();
        }
        report('new tab', ok, true);
    }
});

phase('sw-restart', async ( ) => {
    const { cdp, page } = ctx;
    for ( let i = 0; i < 3; i++ ) {
        const before = (await swState(cdp)).swStartedAt;
        await cdp.stopExtensionWorker(EXT_ID);
        await resetHits();
        const r = await pageFetch(page, `http://ads.test/probe/cold?i=${i}`);
        await cdp.waitInWorker(EXT_ID, READY);
        const st = await swState(cdp);
        check(`[${i}] SW stopped: first request (ads) wakes SW, is held, then blocked by real engine`,
            r.ok === false && await hitCount('ads.test', '/probe/cold') === 0 && st.swStartedAt !== before &&
            st.stats.heldRequests > 0 && st.stats.heldRequestsFailOpen === 0,
            `ms=${Math.round(r.ms)} readyAfter=${st.stats.readyAfter} held=${st.stats.heldRequests}`);
    }

    // Not "block everything while initializing"
    await cdp.stopExtensionWorker(EXT_ID);
    let r = await pageFetch(page, 'http://cdn.test/probe/pass-cold');
    check('SW stopped: first request (allowed) passes once engine ready (no blanket blocking)',
        r.ok && r.text === 'probe:/probe/pass-cold', `ok=${r.ok} ms=${Math.round(r.ms ?? 0)}`);

    // Requests from an existing cross-site frame
    await cdp.stopExtensionWorker(EXT_ID);
    await resetHits();
    r = await frameRequest(page, 'fetch:http://cdn.test/probe/frame-only?cold');
    check('SW stopped: request from existing site-b frame filtered with frame context ($domain)',
        r.ok === false && await hitCount('cdn.test', '/probe/frame-only') === 0, JSON.stringify(r));
    r = await frameRequest(page, 'fetch:http://cdn.test/probe/frame-control?cold');
    check('after SW restart: control request from frame passes', r.ok === true, JSON.stringify(r));

    // Cold navigation: SW stopped, then a navigation. The engine is then
    // loaded from the selfie, as in most restarts of the service worker.
    // The selfie is normally created after a delay (timer or alarm): create it
    // now, then let uBO save its asset cache registry (throttled by 3 s), as
    // it would before the service worker is stopped for being idle.
    await cdp.evalInWorker(EXT_ID, 'self.µBlock.selfieManager.create().then(( ) => true)');
    await sleep(4000);
    await cdp.stopExtensionWorker(EXT_ID);
    await resetHits();
    const p2 = await cdp.newPage('http://site-a.test/');
    await sleep(1000);
    check('SW stopped -> navigation: subresources blocked',
        await hitCount('ads.test', '/banner.png') === 0 && await hitCount('tracker.test', '/t.js') === 0);
    // Scriptlet injection timing at cold start is a documented limitation:
    // reported, not asserted.
    checkSiteA('SW stopped -> navigation', await p2.evaluate(SITE_A_STATE), { info: true });
    const fromSelfie = await cdp.evalInWorker(EXT_ID, 'self.µBlock.supportStats.allReadyAfter');
    check('SW restart: engine loaded from selfie', /selfie/.test(fromSelfie), fromSelfie);
    // Scriptlets imported from resources must also be available when the
    // engine is loaded from the selfie
    await p2.goto('http://cdn.test/');
    await p2.goto('http://site-a.test/');
    await sleep(500);
    checkSiteA('SW restart from selfie, cross-site navigation', await p2.evaluate(SITE_A_STATE));
    await p2.close();

    // Alarms
    const alarms = await cdp.evalInWorker(EXT_ID, 'chrome.alarms.getAll().then(a => a.map(a => a.name))');
    check('asset updater alarm scheduled', alarms.includes('assetUpdater'), JSON.stringify(alarms));
});

phase('session-rules', async ( ) => {
    const { cdp, page } = ctx;
    const tabId = await cdp.evalInWorker(EXT_ID,
        `chrome.tabs.query({ url: 'http://site-a.test/' }).then(t => t[0].id)`);
    ctx.tabId = tabId;
    // Per-tab counters are not persisted across worker restarts: count from
    // a fresh page load.
    await page.goto('http://site-a.test/');
    await sleep(500);
    // Through the same messaging path as the popup panel
    const popup = await cdp.newPage(`chrome-extension://${EXT_ID}/popup-fenix.html?tabId=${tabId}`);
    const send = msg => popup.evaluate(`vAPI.messaging.send('popupPanel', ${JSON.stringify(msg)})`);
    // Dynamic filtering is an "advanced user" feature, as on all platforms
    await popup.evaluate(`vAPI.messaging.send('default', { what: 'userSettings', name: 'advancedUserEnabled', value: true })`);
    const pd = await send({ what: 'getPopupData', tabId });
    check('popup panel: getPopupData for tab (hostname, blocked count)',
        pd.pageHostname === 'site-a.test' && pd.pageCounts?.blocked?.any > 0,
        `hostname=${pd.pageHostname} blocked=${JSON.stringify(pd.pageCounts?.blocked)}`);
    await sleep(500);
    const text = await popup.evaluate('document.body.textContent');
    check('popup panel renders', text.includes('site-a.test'), '');
    await popup.goto(`chrome-extension://${EXT_ID}/popup-fenix.html?tabId=${tabId}`);
    await sleep(300);

    await send({ what: 'toggleFirewallRule', tabId, srcHostname: 'site-a.test', desHostname: 'cdn.test', requestType: '*', action: 1, persist: false });
    let r = await pageFetch(page, 'http://cdn.test/probe/fw?1');
    check('temporary dynamic rule (popup) blocks', r.ok === false, JSON.stringify(r));
    await sleep(1000);
    await cdp.stopExtensionWorker(EXT_ID);
    await resetHits();
    r = await pageFetch(page, 'http://cdn.test/probe/fw?2');
    check('temporary dynamic rule survives SW restart',
        r.ok === false && await hitCount('cdn.test', '/probe/fw') === 0, JSON.stringify(r));
    const permanent = await cdp.evalInWorker(EXT_ID,
        `chrome.storage.local.get('dynamicFilteringString').then(b => b.dynamicFilteringString || '')`);
    check('temporary rule not committed to permanent rules', permanent.includes('site-a.test cdn.test') === false);

    await popup.goto(`chrome-extension://${EXT_ID}/popup-fenix.html?tabId=${tabId}`);
    await sleep(300);
    await send({ what: 'toggleFirewallRule', tabId, srcHostname: 'site-a.test', desHostname: 'cdn.test', requestType: '*', action: 0, persist: false });
    await sleep(1000);
    await cdp.stopExtensionWorker(EXT_ID);
    r = await pageFetch(page, 'http://cdn.test/probe/fw?3');
    check('removal of temporary rule survives SW restart', r.ok === true, JSON.stringify(r));

    // Left in place to verify that browser restart resets it, as with MV2
    await popup.goto(`chrome-extension://${EXT_ID}/popup-fenix.html?tabId=${tabId}`);
    await sleep(300);
    await send({ what: 'toggleFirewallRule', tabId, srcHostname: 'site-a.test', desHostname: 'cdn.test', requestType: '*', action: 1, persist: false });
    // Persistent rule + setting, to be verified after upgrade
    await send({ what: 'toggleFirewallRule', tabId, srcHostname: 'site-a.test', desHostname: 'tracker.test', requestType: 'image', action: 1, persist: true });
    await popup.close();
});

phase('dashboard-offscreen', async ( ) => {
    const { cdp } = ctx;
    const exceptions = [];
    const off = cdp.on(m => {
        if ( m.method === 'Runtime.exceptionThrown' ) {
            exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
        }
    });
    const dash = await cdp.newPage(`chrome-extension://${EXT_ID}/dashboard.html#1p-filters.html`);
    await sleep(2000);
    const ok = await dash.evaluate(`document.querySelector('iframe')?.contentDocument?.body?.textContent.length > 0`);
    check('dashboard opens (My filters pane)', ok === true && exceptions.length === 0, exceptions.join(' | ').slice(0, 300));
    await dash.evaluate(`vAPI.messaging.send('default', { what: 'userSettings', name: 'colorBlindFriendly', value: true })`);

    const lookup = ( ) => dash.evaluate(
        `vAPI.messaging.send('default', { what: 'listsFromNetFilter', rawFilter: '||ads.test^' })`, 60000);
    let r = await lookup();
    check('filter reverse lookup (Worker in offscreen document)',
        JSON.stringify(r).includes('user-filters'), JSON.stringify(r).slice(0, 200));
    // A dashboard message must still wake the worker and reconnect to the
    // offscreen document after the service worker stops.
    await cdp.stopExtensionWorker(EXT_ID);
    await sleep(Number(process.env.LOOKUP_DELAY ?? 1000));
    r = await lookup().catch(e => e.message);
    const lookupOk = `${JSON.stringify(r)}`.includes('user-filters');
    let diag = '';
    if ( lookupOk === false ) {
        diag = await cdp.evalInWorker(EXT_ID, `chrome.runtime.getContexts({}).then(c => JSON.stringify({
            ready: self.uBOmv3.ready, stats: self.uBOmv3.stats, bridges: self.uBOmv3.bridges().filter(b => b.queued || b.waiting),
            contexts: c.map(c => c.contextType + ':' + c.documentUrl),
        }))`).catch(e => e.message);
    }
    check('filter reverse lookup after SW restart', lookupOk, `${JSON.stringify(r)}`.slice(0, 200) + ` ${diag}`);
    off();
    await dash.close();
});

// The administrator changes the policy while the browser is running: Chrome
// reloads the policy files on change (Linux), then updates storage.managed.
phase('policy-change', async ( ) => {
    const { cdp } = ctx;
    const POLICY_FILE = '/etc/opt/chrome/policies/managed/ubo-enterprise-test.json';
    const original = fs.readFileSync(POLICY_FILE, 'utf8');
    const PROBE = '/probe/policy-change';
    const FILTER = `||cdn.test${PROBE}^`;
    const setFilters = filters => {
        const policy = JSON.parse(original);
        policy['3rdparty'].extensions[EXT_ID].toOverwrite.filters = filters;
        fs.writeFileSync(POLICY_FILE, JSON.stringify(policy, null, 2));
    };
    // Not from site-a.test: a temporary `site-a.test cdn.test * block` rule
    // is left in place by the session-rules phase.
    const page = await cdp.newPage('http://site-b.test/frame.html');
    const probe = async ( ) => {
        await resetHits();
        await pageFetch(page, `http://cdn.test${PROBE}`);
        return await hitCount('cdn.test', PROBE) === 0;
    };
    const waitFor = async (blocked, timeout = 90000) => {
        const t0 = Date.now();
        while ( Date.now() - t0 < timeout ) {
            if ( await probe().catch(( ) => !blocked) === blocked ) { return Date.now() - t0; }
            await sleep(1000);
        }
    };
    check('policy-change: probe not blocked before change', await probe() === false);
    try {
        setFilters([ ...TEST_FILTERS, FILTER ]);
        let ms = await waitFor(true);
        check('policy-change: filter added by the administrator in effect without browser restart',
            ms !== undefined, `after ${ms} ms`);
        const r = await pageFetch(page, 'http://ads.test/probe/policy-change-existing');
        check('policy-change: existing admin filters still in effect', r.ok === false);
        setFilters(TEST_FILTERS);
        ms = await waitFor(false);
        check('policy-change: filter removed by the administrator no longer in effect',
            ms !== undefined, `after ${ms} ms`);
    } finally {
        fs.writeFileSync(POLICY_FILE, original);
    }
    await page.close();
});

phase('browser-restart', async ( ) => {
    await resetHits();
    const cdp = ctx.cdp = await restartChrome('http://site-a.test/');
    await cdp.waitForExtensionWorker(EXT_ID, 60000);
    await cdp.waitInWorker(EXT_ID, READY);
    await sleep(1500);
    check('browser cold start: startup page subresources blocked',
        await hitCount('ads.test', '/banner.png') === 0 && await hitCount('tracker.test', '/t.js') === 0,
        `ads=${await hitCount('ads.test', '/banner.png')} tracker=${await hitCount('tracker.test', '/t.js')}`);
    const page = ctx.page = await attachPage(cdp, 'http://site-a.test/');
    checkSiteA('browser cold start page', await page.evaluate(SITE_A_STATE), { info: true });
    const r = await pageFetch(page, 'http://cdn.test/probe/fw?4');
    check('temporary rules reset on browser restart (same as MV2)', r.ok === true, JSON.stringify(r));
    check('service worker idle', await waitWorkerIdle(cdp));
    // Same-site navigations: see the scriptlet-timing phase
    await page.goto('http://cdn.test/');
    await page.goto('http://site-a.test/');
    await sleep(500);
    checkSiteA('after cold start, navigation', await page.evaluate(SITE_A_STATE));
});

phase('upgrade', async ( ) => {
    let { cdp } = ctx;
    fs.copyFileSync('/dist/update-v2.xml', '/dist/update.xml');
    const status = await cdp.evalInWorker(EXT_ID,
        'chrome.runtime.requestUpdateCheck().then(r => r.status || r).catch(e => String(e))');
    check('update check finds new version', status === 'update_available', String(status));
    await sleep(5000);
    // uBO defers updates to the next browser launch (uBlock-issues#717)
    cdp = ctx.cdp = await restartChrome();
    await cdp.waitForExtensionWorker(EXT_ID, 60000);
    await cdp.waitInWorker(EXT_ID, READY);
    const after = await cdp.evalInWorker(EXT_ID, `(async ( ) => ({
        version: chrome.runtime.getManifest().version,
        versionName: chrome.runtime.getManifest().version_name,
        colorBlindFriendly: self.µBlock.userSettings.colorBlindFriendly,
        rules: (await chrome.storage.local.get('dynamicFilteringString')).dynamicFilteringString || '',
        filters: (await chrome.storage.local.get('user-filters'))['user-filters'] || '',
        installType: (await chrome.management.getSelf()).installType,
    }))()`);
    check('upgrade applied at browser restart', after.version === config.v2 && after.versionName === `${config.v2}-ent`,
        `version=${after.version} version_name=${after.versionName}`);
    check('settings, permanent rules and filters preserved across upgrade',
        after.colorBlindFriendly === true &&
        after.rules.includes('site-a.test tracker.test image block') &&
        after.filters.includes('||ads.test^'),
        JSON.stringify({ ...after, rules: undefined, filters: after.filters.length }));
    const page = await cdp.newPage('http://site-a.test/');
    await resetHits();
    const r = await pageFetch(page, 'http://ads.test/probe/after-upgrade');
    check('filtering after upgrade', r.ok === false && await hitCount('ads.test', '/probe/after-upgrade') === 0);
});

/******************************************************************************/

const main = async ( ) => {
    for ( const { name, fn } of phases ) {
        if ( ONLY && ONLY.test(name) === false && name !== 'install' ) { continue; }
        console.log(`\n== ${name}`);
        try {
            await fn();
        } catch (e) {
            check(`phase ${name} completed`, false, e.stack.split('\n').slice(0, 3).join(' | '));
        }
    }
    const failed = results.filter(r => r.ok === false);
    console.log(`\n${results.length - failed.length}/${results.length} passed (INFO = reported, not asserted)`);
    fs.writeFileSync('/dist/test-results.json', JSON.stringify(results, null, 2));
    process.exit(failed.length === 0 ? 0 : 1);
};

main().catch(e => { console.error(e); process.exit(2); });
