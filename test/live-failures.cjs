'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { chromium } = require('playwright');

// Exercise real keyboard/wheel handlers against a synthetic catalogue. No media
// is downloaded, decoded, or accepted as evidence of television playback.
async function main() {
  const root = path.resolve(__dirname, '..');
  const preview = spawn(process.execPath, ['scripts/preview.cjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Navigation preview did not start')), 5000);
      preview.once('error', error => { clearTimeout(timeout); reject(error); });
      preview.once('exit', () => { clearTimeout(timeout); reject(new Error('Navigation preview exited before startup')); });
      preview.stdout.once('data', () => { clearTimeout(timeout); resolve(); });
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    let unexpectedRequests = 0;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === 'http://127.0.0.1:4173' && route.request().resourceType() !== 'media') return route.continue();
      unexpectedRequests++;
      return route.abort();
    });
    await page.addInitScript(() => {
      const states = new WeakMap();
      const state = video => {
        if (!states.has(video)) states.set(video, { paused: true, time: 0, source: '' });
        return states.get(video);
      };
      window.__mediaStarts = 0;
      const originalTimeout = window.setTimeout;
      window.setTimeout = function (fn, ms, ...args) { return originalTimeout(fn, ms === 15000 ? 100 : ms === 5000 ? 400 : ms === 12000 ? 800 : ms === 25000 ? 1200 : ms, ...args); };
      window.__seekWrites = 0;
      const proto = HTMLMediaElement.prototype;
      Object.defineProperty(proto, 'src', { configurable: true, get() { return state(this).source; }, set(value) { state(this).source = value; } });
      Object.defineProperty(proto, 'paused', { configurable: true, get() { return state(this).paused; } });
      Object.defineProperty(proto, 'currentTime', { configurable: true, get() { return state(this).time; }, set(value) { window.__seekWrites++; state(this).time = value; } });
      Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get() { return 1920; } });
      Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get() { return 1080; } });
      Object.defineProperty(proto, 'duration', { configurable: true, get() { return 3600; } });
      Object.defineProperty(proto, 'seekable', { configurable: true, get() { return { length: 1, start() { return 0; }, end() { return 3600; } }; } });
      proto.load = function () {};
      HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) { this.__frame = () => { this.__frame = null; callback(performance.now(), {}); }; return 1; };
      HTMLVideoElement.prototype.cancelVideoFrameCallback = function () { this.__frame = null; };
      proto.play = function () {
        window.__mediaStarts++;
        state(this).paused = false;
        const mode = window.__nextPlayMode; window.__nextPlayMode = null;
        if (mode === 'reject') return Promise.reject(new Error('synthetic rejection'));
        if (mode === 'timeout') return Promise.resolve();
        if (mode === 'refuse-late') { originalTimeout(() => { if (this.isConnected) this.dispatchEvent(new Event('error')); }, 40); return Promise.resolve(); }
        if (mode === 'frame-then-refuse') {
          // A frame is shown, then the error comes before any time update.
          const video = this; queueMicrotask(() => { if (video.__frame) video.__frame(); originalTimeout(() => { if (video.isConnected) video.dispatchEvent(new Event('error')); }, 20); });
          return Promise.resolve();
        }
        if (mode === 'refuse2') window.__nextPlayMode = 'refuse';
        if (mode === 'refuse' || mode === 'refuse2') { queueMicrotask(() => { if (this.isConnected) this.dispatchEvent(new Event('error')); }); return Promise.resolve(); }
        queueMicrotask(() => {
          if (!this.isConnected || state(this).paused) return;
          this.dispatchEvent(new Event('playing'));
          state(this).time += 0.04;
          this.dispatchEvent(new Event('timeupdate'));
        });
        return Promise.resolve();
      };
      proto.pause = function () { state(this).paused = true; this.dispatchEvent(new Event('pause')); };


      window.fetch = async () => {
        if (window.__nativePlaylistFixture) return new Response([
          '#EXTM3U',
          '#EXTINF:-1 group-title="Live",عنصر 0',
          'https://provider.example.test/user/pass/42',
          '#EXTINF:-1 group-title="Live",عنصر 1',
          'https://provider.example.test/live/user/pass/43.ts'
        ].join('\n'));
        const lines = ['#EXTM3U'];
        for (const [i, kind] of ['live', 'movie', 'live', 'series', 'live', 'live', 'movie'].entries()) {
          const trailer = i === 1 ? 'https://media.example.test/trailer.mp4' : i === 6 ? 'https://media.example.test/' + 'x'.repeat(5000) : '';
          lines.push(`#EXTINF:-1 trailer="${trailer}" group-title="${i === 5 ? 'مجموعة أخرى' : 'مجموعة الاختبار'}",عنصر ${i}`);
          lines.push(`https://media.example.test/${kind}/${i}.m3u8` + (i === 6 ? '?x=' + 'x'.repeat(5000) : ''));
        }
        return new Response(lines.join('\n'));
      };
    });
    await page.goto('http://127.0.0.1:4173');
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.locator('#setup-button').click();
    await page.evaluate(() => { if (document.getElementById('add-source-panel').hidden) document.getElementById('add-source').click(); document.querySelector('[data-add-mode="link"]').click(); }); await page.locator('#playlist-url').fill('https://catalog.example.test/list');
    await page.locator('#load-playlist').click();
    await page.waitForFunction(() => document.getElementById('setup-panel').hidden);

    const columns = await page.evaluate(() => {
      const groups = document.getElementById('groups').getBoundingClientRect();
      const channels = document.getElementById('channels').getBoundingClientRect();
      return { top: Math.abs(groups.top - channels.top), bottom: Math.abs(groups.bottom - channels.bottom) };
    });
    assert.ok(columns.top < 1 && columns.bottom < 1, 'Default live lists share their top and bottom edges');
    await page.screenshot({ path: path.join(root, 'artifacts/ui-live-columns-1080.png') });
    async function watch(index) {
      await page.locator(`#channels [data-index="${index}"]`).click();
      await page.locator('#display-fullscreen').click();
    }
    async function current(index) {
      await page.waitForFunction(index => document.getElementById('channel-title').textContent === `عنصر ${index}` && document.body.dataset.state === 'playing', index);
      assert.equal(await page.locator('video').count(), 1);
    }
    async function keys(...names) {
      await page.evaluate(names => names.forEach(key => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))), names);
    }
    // All terminal live states keep the viewer in place and let the next arrow work.
    for (const kind of ['error', 'ended', 'reject', 'timeout']) {
      await watch(0);
      if (kind === 'error' || kind === 'ended') await page.evaluate(kind => document.querySelector('video').dispatchEvent(new Event(kind)), kind);
      else {
        await page.evaluate(kind => { window.__nextPlayMode = kind; }, kind);
        await page.keyboard.press('ArrowDown');
      }
      await page.waitForFunction(() => ['error', 'ended', 'play-rejected', 'startup-timeout'].includes(document.body.dataset.state));
      const reconnecting = kind === 'error' || kind === 'timeout';
      assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-mode')), true, kind);
      assert.equal(await page.locator('#status').isVisible(), true, kind);
      if (kind !== 'ended') assert.equal(await page.locator('#quality-badge').innerText(), 'غير متاحة', 'A released failed video has no current measured quality');
      assert.match(await page.locator('#status').innerText(), reconnecting ? /جارٍ إعادة الاتصال… \(1\/3\)/ : /البث مقطوع/, kind);
      const startsBeforeArrow = await page.evaluate(() => window.__mediaStarts);
      await page.keyboard.press('ArrowDown');
      await current(kind === 'error' || kind === 'ended' ? 2 : 4);
      if (reconnecting) {
        await page.waitForTimeout(700);
        assert.equal(await page.evaluate(() => window.__mediaStarts), startsBeforeArrow + 1, 'A channel request cancels the pending automatic reconnect');
      }
      await page.keyboard.press('Escape');
    }
    // Live failures reconnect automatically at most three times in a row, then wait for the viewer.
    await watch(0);
    const reconnectStart = await page.evaluate(() => window.__mediaStarts);
    const failCurrent = () => page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('error')));
    await failCurrent();
    await page.waitForFunction(() => /\(1\/3\)/.test(document.getElementById('status').textContent));
    assert.equal(await page.locator('video').count(), 0, 'The failed element is released while waiting to reconnect');
    await current(0);
    assert.equal(await page.evaluate(() => window.__mediaStarts), reconnectStart + 1, 'First reconnect after the delay');
    for (const attempt of [2, 3]) {
      await failCurrent();
      await page.waitForFunction(attempt => document.getElementById('status').textContent.includes('(' + attempt + '/3)'), attempt);
      await page.waitForFunction(() => document.body.dataset.state === 'playing');
      assert.equal(await page.evaluate(() => window.__mediaStarts), reconnectStart + attempt);
    }
    await failCurrent();
    await page.waitForTimeout(2000);
    assert.equal(await page.evaluate(() => window.__mediaStarts), reconnectStart + 3, 'No fourth consecutive automatic attempt');
    assert.match(await page.locator('#status').innerText(), /البث مقطوع/);
    assert.equal(await page.locator('video').count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('#nav-settings').click();
    await page.locator('#settings-info').click();
    const log = await page.locator('#interruption-log li').allTextContents();
    await page.locator('#close-diagnostics').click();
    if (await page.locator('#settings-home').isVisible()) await page.keyboard.press('Escape');
    assert.ok(log.filter(row => row.includes('إعادة اتصال تلقائية')).length >= 2 && log.some(row => row.includes('عاد البث')), 'Diagnostics list reconnects and recoveries');
    assert.ok(log.length <= 20 && log.every(row => !/https?:|example|عنصر/.test(row)), 'The interruption log holds no URLs or channel names');
    // Live OK opens only channels; held OK must not immediately close the drawer.
    await watch(0);
    const beforeHeldOK = await page.evaluate(() => window.__mediaStarts);
    await page.keyboard.down('Enter');
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true);
    await page.keyboard.down('Enter');
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true, 'Repeated OK must not close the newly opened list');
    await page.keyboard.up('Enter');
    assert.equal(await page.evaluate(() => document.body.dataset.state), 'playing');
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeHeldOK);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true);
    assert.equal(await page.locator('#media-controls').isVisible(), false);
    assert.equal(await page.locator('#groups').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '0');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeHeldOK, 'Browsing never starts a channel');
    await page.keyboard.press('Enter'); await current(2);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true, 'First OK starts the channel and keeps the list');
    await page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('error')));
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true, 'A broken channel must not close the list');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '2');
    await page.keyboard.press('Enter'); await current(2);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true, 'OK on a failed channel retries explicitly and keeps the list');
    await page.screenshot({ path: path.join(root, 'artifacts/ui-watch-channels-1080.png') });
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), false, 'OK on current channel returns to fullscreen');
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeHeldOK + 2, 'Closing the list never restarts playback');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Escape');
    await current(2);
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeHeldOK + 2, 'Back discards the highlighted channel without playing it');
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-mode')), false);
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('group-button')), true);
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#media-controls').isVisible(), true);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), false, 'Right replaces the channel list with playback controls');
    await page.keyboard.press('Escape');
    await page.keyboard.press('ArrowUp'); await current(0);
    // Broken-source controls offer a real retry of the same live channel.
    await page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('error')));
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#media-toggle').innerText(), 'إعادة المحاولة');
    await page.keyboard.press('Enter'); await current(0);
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeHeldOK + 4);
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    // Search has the same stop-before-VOD behavior as the main navigation.
    await page.locator('#groups-filter').focus(); await page.keyboard.press('ArrowLeft');
    await page.locator('#nav-search').click();
    await page.locator('#channel-search').fill('عنصر 1');
    await page.locator('#search-results button').click();
    assert.equal(await page.locator('video').count(), 0, 'Opening a movie result releases live audio before showing posters/details');
    assert.equal(await page.locator('#details-panel').isVisible(), true);
    await page.locator('#close-details').click();
    await page.locator('#groups-filter').focus(); await page.keyboard.press('ArrowLeft');
    await page.locator('.primary-button[data-section="tv"]').click();
    await page.locator('#groups [data-group=""]').click();
    // Highlighting another channel must not change the anchor for live arrows.
    await page.locator('#channels [data-index="0"]').click();
    await page.locator('#channels [data-index="4"]').focus();
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowDown'); await current(2);
    const beforeBurst = await page.evaluate(() => window.__mediaStarts);
    await keys('ArrowDown', 'ArrowDown', 'ArrowDown');
    assert.equal(await page.locator('#watch-quality-value').innerText(), 'بانتظار القياس', 'A pending target never advertises the old channel resolution');
    await current(5);
    assert.equal(await page.locator('#watch-channel-name').innerText(), 'عنصر 5');
    assert.equal(await page.locator('#fullscreen-hint').isVisible(), true);
    assert.equal(await page.locator('#watch-quality-value').innerText(), 'FHD · 1920×1080');
    assert.equal(await page.locator('#watch-channel-number').innerText(), '4');
    const numberBox = await page.locator('#watch-channel-number').boundingBox();
    const nameBox = await page.locator('#watch-channel-name').boundingBox();
    assert.ok(numberBox.x > nameBox.x, 'Arabic channel number is physically to the right of the name');
    await page.waitForTimeout(3200);
    assert.equal(await page.locator('#fullscreen-hint').isVisible(), true, 'Announcement remains beyond the former three seconds');
    await page.waitForFunction(() => document.getElementById('fullscreen-hint').hidden, { timeout: 4000 });
    await page.keyboard.press('ArrowUp'); await current(4);
    await page.keyboard.press('ArrowDown'); await current(5);
    const playingAnnouncement = await page.locator('#fullscreen-hint').boundingBox();
    await page.evaluate(() => { document.body.dataset.state = 'loading'; });
    const announcementLayout = await page.evaluate(() => {
      const hint = document.getElementById('fullscreen-hint').getBoundingClientRect();
      const bar = document.querySelector('.playback-bar').getBoundingClientRect();
      return { top: hint.top, right: hint.right, bottom: hint.bottom, barTop: bar.top };
    });
    assert.ok(announcementLayout.bottom < announcementLayout.barTop, 'Channel name leaves the loading/status bar readable');
    assert.equal(announcementLayout.top, 48, 'Announcement is anchored to the top');
    assert.equal(announcementLayout.top, playingAnnouncement.y, 'Starting playback does not move the announcement');
    assert.equal(announcementLayout.right, playingAnnouncement.x + playingAnnouncement.width, 'Announcement stays at the same right edge');
    await page.evaluate(() => { document.body.dataset.state = 'playing'; });
    await page.screenshot({ path: path.join(root, 'artifacts/ui-channel-switch-1080.png') });
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeBurst + 3, 'A burst opens only the final live source');
    await page.keyboard.press('ArrowDown'); await page.waitForTimeout(160);
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeBurst + 3, 'Last live channel does not wrap');
    await page.keyboard.press('Escape');
    await page.locator('#groups [data-group="مجموعة الاختبار"]').focus();
    assert.equal(await page.locator('#fullscreen-hint').isVisible(), false);
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#media-controls').isVisible(), true, 'A playing channel outside the visible group leaves controls accessible');
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');

    // Seed a synthetic mixed favourites view; no actual account/catalogue is used.
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('lg-stream-view-v1'));
      state.section = 'favorites'; state.favorites = [0, 1, 2, 3, 4]; state.groupIndex = -1; state.selected = 0;
      localStorage.setItem('lg-stream-view-v1', JSON.stringify(state));
    });
    // Restore on the same page after suppressing the fixture's outgoing view save.
    await page.evaluate(() => { const set = localStorage.setItem.bind(localStorage); Storage.prototype.setItem = function (key, value) { if (key !== 'lg-stream-view-v1') set(key, value); }; });
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.querySelectorAll('#channels .channel-button').length === 5);
    await watch(0);
    await keys('ArrowDown', 'Enter');
    await page.waitForTimeout(160);
    await current(0);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-channels')), true);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '0', 'OK cancels pending zap and anchors the list to the actual channel');
    assert.deepEqual(await page.locator('#channels .channel-button').evaluateAll(nodes => nodes.map(node => Number(node.dataset.index))), [0, 2, 4], 'Live drawer excludes VOD from mixed favorites');
    assert.equal(await page.locator('#fullscreen-hint').isVisible(), false);
    await page.keyboard.press('Escape');
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowDown'); await current(2);
    await page.keyboard.press('ArrowDown'); await current(4);
    await page.keyboard.press('ArrowUp'); await current(2);
    await page.keyboard.press('PageUp'); await current(4);
    await page.keyboard.press('PageDown'); await current(2);
    await page.keyboard.press('Escape');
    // A VOD error offers its own bounded retry (not the live reconnect); Back cancels it and leaves playback.
    await page.locator('#channels [data-index="1"]').click();
    await page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('error')));
    await page.locator('#vod-retry').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'vod-retry-cancel');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#vod-retry').isVisible(), false);
    assert.equal(await page.locator('body').evaluate(node => node.classList.contains('watch-mode')), false);
    await page.locator('#groups-filter').focus(); await page.keyboard.press('ArrowLeft');
    await page.locator('.primary-button[data-section="movies"]').click();
    await page.locator('#groups [data-group=""]').click();
    await page.locator('#movie-grid [data-index="6"]').click();
    await page.locator('#details-play').click();
    assert.equal(await page.locator('video').count(), 0);
    assert.equal(await page.locator('#movie-browser').isVisible(), true, 'Rejected VOD source restores the grid');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'retry-button');
    for (const kind of ['ended', 'error', 'reject', 'timeout']) {
      await page.locator('#movie-grid [data-index="1"]').click();
      if (kind === 'reject' || kind === 'timeout') await page.evaluate(kind => { window.__nextPlayMode = kind; }, kind);
      await page.locator('#details-trailer').click();
      if (kind === 'ended' || kind === 'error') await page.evaluate(kind => document.querySelector('video').dispatchEvent(new Event(kind)), kind);
      await page.waitForFunction(() => document.querySelectorAll('video').length === 0);
      assert.equal(await page.locator('video').count(), 0, 'Trailer completion/failure releases media');
      assert.equal(await page.locator('#movie-browser').isVisible(), true);
      assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '1');
    }
    await page.locator('#movie-grid [data-index="6"]').click();
    await page.locator('#details-trailer').click();
    assert.equal(await page.locator('video').count(), 0);
    assert.equal(await page.locator('#movie-browser').isVisible(), true, 'Invalid trailer restores the grid');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '6');

    // Native HLS changes the playback URL only. The synthetic catalogue remains intact.
    const nativePlaylist = 'https://provider.example.test/get.php?username=user&password=pass&type=m3u_plus&output=mpegts';
    await page.evaluate(() => { window.__nativePlaylistFixture = true; });
    await page.locator('#setup-button').click();
    await page.evaluate(() => { if (document.getElementById('add-source-panel').hidden) document.getElementById('add-source').click(); document.querySelector('[data-add-mode="link"]').click(); }); await page.locator('#playlist-url').fill(nativePlaylist);
    await page.locator('#load-playlist').click();
    await page.waitForFunction(() => document.getElementById('setup-panel').hidden);
    await page.locator('#channels [data-index="0"]').click();
    await current(0);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/user/pass/42');
    await page.locator('#channels [data-favorite-index="0"]').click();
    await page.locator('#setup-button').click();
    const beforePreference = await page.evaluate(() => window.__mediaStarts);
    await page.locator('#refresh-saved').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'live-transport', 'Remote reaches the transport choice');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('live-transport').getAttribute('aria-pressed') === 'true');
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforePreference, 'Changing preference does not restart playback');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'live-transport', 'Saving retains remote focus');
    await page.locator('#close-setup').click();
    await page.locator('#retry-button').click();
    await current(0);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/live/user/pass/42.m3u8', 'Manual retry applies the saved transport');
    await page.locator('#channels [data-index="1"]').click();
    await current(1);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/live/user/pass/43.m3u8');
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowUp');
    await current(0);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/live/user/pass/42.m3u8');
    assert.equal(await page.locator('#channels [data-favorite-index="0"]').getAttribute('aria-pressed'), 'true');
    // The second link became a second provider; the first one is kept.
    const catalog = await page.evaluate(async () => {
      const store = window.LGCatalogStore.createStore(); const meta = (await store.loadMeta(['sources'])).records.sources;
      const active = meta.list.find(item => item.id === meta.activeId);
      return Object.assign(await store.load(active.ns), { providers: meta.list.length, firstKept: (await store.load(meta.list[0].ns)).source });
    });
    assert.equal(catalog.providers, 2);
    assert.equal(catalog.firstKept, 'https://catalog.example.test/list');
    assert.equal(catalog.source, nativePlaylist);
    assert.equal(catalog.entries[0].url, 'https://provider.example.test/user/pass/42');
    assert.equal(catalog.liveTransport, 'hls');
    await page.waitForTimeout(160);
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.locator('#channels [data-index="0"]').waitFor();
    await page.locator('#channels [data-index="0"]').click();
    await current(0);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/live/user/pass/42.m3u8');
    assert.equal(await page.locator('#channels [data-favorite-index="0"]').getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => document.querySelector('video').dispatchEvent(new Event('error')));
    const afterError = await page.evaluate(() => window.__mediaStarts);
    await page.waitForTimeout(160);
    assert.equal(await page.evaluate(() => window.__mediaStarts), afterError, 'A failure after the picture moved does not switch to the original link');
    // A refused HLS start (no picture yet) tries the channel's original link once, at once.
    await page.locator('#channels [data-index="1"]').click();
    await current(1);
    const beforeRefusal = await page.evaluate(() => window.__mediaStarts);
    await page.evaluate(() => { window.__nextPlayMode = 'refuse'; });
    await page.locator('#channels [data-index="0"]').click();
    await current(0);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/user/pass/42', 'The refused HLS start falls back to the original link');
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeRefusal + 2, 'One HLS attempt, then one original-link attempt');
    // The next selection uses HLS again; a refused original link takes the bounded reconnect, not another fallback.
    await page.locator('#channels [data-index="1"]').click();
    await current(1);
    assert.equal(await page.locator('video').evaluate(video => video.src), 'https://provider.example.test/live/user/pass/43.m3u8');
    await page.evaluate(() => { window.__nextPlayMode = 'refuse2'; });
    await page.locator('#channels [data-index="0"]').click();
    await page.waitForFunction(() => /\(1\/3\)/.test(document.getElementById('status').textContent));
    // A picture that was shown is not a refused start: no switch to the original link.
    await page.locator('#channels [data-index="1"]').click();
    await current(1);
    const beforeFrame = await page.evaluate(() => window.__mediaStarts);
    await page.evaluate(() => { window.__nextPlayMode = 'frame-then-refuse'; });
    await page.locator('#channels [data-index="0"]').click();
    await page.waitForFunction(() => /\(1\/3\)/.test(document.getElementById('status').textContent));
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__mediaStarts), beforeFrame + 1, 'A start that showed a frame does not fall back');
    // An arrow pressed while the HLS start is being refused wins over the fallback.
    await page.locator('#channels [data-index="1"]').click();
    await current(1);
    await page.locator('#display-fullscreen').click();
    const raced = await page.evaluate(async () => {
      const starts = window.__mediaStarts; window.__nextPlayMode = 'refuse-late';
      const press = key => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      press('ArrowUp');
      while (!(document.querySelector('video') && /42\.m3u8$/.test(document.querySelector('video').src))) await new Promise(r => setTimeout(r, 0));
      press('ArrowDown');
      const end = performance.now() + 2000;
      while (performance.now() < end && !(document.body.dataset.state === 'playing' && document.getElementById('channel-title').textContent === 'عنصر 1')) await new Promise(r => setTimeout(r, 10));
      await new Promise(r => setTimeout(r, 200));
      return { title: document.getElementById('channel-title').textContent, src: document.querySelector('video') && document.querySelector('video').src, starts: window.__mediaStarts - starts };
    });
    assert.deepEqual(raced, { title: 'عنصر 1', src: 'https://provider.example.test/live/user/pass/43.m3u8', starts: 2 }, 'The pending arrow press plays; the refused channel is not restarted');

    assert.deepEqual(errors, []);
    assert.equal(unexpectedRequests, 0);
    console.log('Live failures: errors/end/rejection/timeout, burst/bounds, actual playing anchor, mixed favorites, held OK, retry, refused-HLS fallback to the original link (not after a frame, never over a newer arrow press), search-to-VOD and VOD isolation passed. Synthetic only.');
  } finally {
    if (browser) await browser.close();
    if (preview.exitCode === null) { const closed = once(preview, 'exit'); preview.kill(); await closed; }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
