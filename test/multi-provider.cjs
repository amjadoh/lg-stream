'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');

// Several saved providers, one active at a time, each with its own favorites,
// hidden groups and records. Synthetic catalogues and media only.
async function main() {
  const root = path.resolve(__dirname, '..');
  const preview = spawn(process.execPath, ['scripts/preview.cjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Preview did not start')), 5000);
      preview.once('error', error => { clearTimeout(timeout); reject(error); });
      preview.once('exit', () => { clearTimeout(timeout); reject(new Error('Preview exited before startup')); });
      preview.stdout.once('data', () => { clearTimeout(timeout); resolve(); });
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.setDefaultTimeout(5000);
    const errors = []; let unexpectedRequests = 0;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === 'http://127.0.0.1:4173' && route.request().resourceType() !== 'media') return route.continue();
      unexpectedRequests++;
      return route.abort();
    });
    await page.addInitScript(() => {
      const proto = HTMLMediaElement.prototype;
      proto.load = function () {};
      proto.play = function () { queueMicrotask(() => { if (this.isConnected) this.dispatchEvent(new Event('playing')); }); return Promise.resolve(); };
      proto.pause = function () {};
      // Record the stream link instead of requesting it.
      window.__srcs = [];
      Object.defineProperty(proto, 'src', { configurable: true, get() { return this.getAttribute('data-test-src') || ''; }, set(value) { window.__srcs.push(String(value)); this.setAttribute('data-test-src', String(value)); } });
      window.__playlistRequests = 0;
      // Each provider has its own channels; the same stream ids on purpose.
      window.fetch = async url => {
        window.__playlistRequests++;
        const tag = /provider-(\w)\./.exec(String(url))[1].toUpperCase();
        const lines = ['#EXTM3U'];
        for (let i = 0; i < 6; i++) {
          lines.push(`#EXTINF:-1 group-title="${tag} ${i < 3 ? 'One' : 'Two'}",${tag}x${i}`);
          lines.push(`https://provider-${tag.toLowerCase()}.example.test/live/u/p/${100 + i}.m3u8`);
        }
        return new Response(lines.join('\n'));
      };
    });
    await page.goto('http://127.0.0.1:4173');
    await page.locator('#launch-splash').waitFor({ state: 'detached' });

    const names = () => page.locator('#channels .channel-label').allTextContents();
    const favoriteOf = index => page.locator(`#channels [data-favorite-index="${index}"]`).getAttribute('aria-pressed');
    async function addLink(letter) {
      await page.locator('#setup-button').click();
      await page.evaluate(() => { if (document.getElementById('add-source-panel').hidden) document.getElementById('add-source').click(); document.querySelector('[data-add-mode="link"]').click(); });
      await page.locator('#playlist-url').fill(`https://provider-${letter}.example.test/get.php?username=u&password=p&type=m3u_plus`);
      await page.locator('#load-playlist').click();
    }
    async function openTab(name) {
      await page.locator('#setup-button').click();
      await page.locator('#source-tabs .source-tab', { hasText: name }).click();
    }
    const stored = () => page.evaluate(async () => {
      const store = window.LGCatalogStore.createStore(); const meta = (await store.loadMeta(['sources'])).records.sources;
      const result = { activeId: meta.activeId, list: meta.list.map(item => ({ id: item.id, ns: item.ns, name: item.name })) };
      result.counts = []; for (const item of meta.list) { const saved = await store.load(item.ns); result.counts.push(saved.state === 'complete' ? saved.entries.length : saved.state); }
      return result;
    });

    // Provider A, with a favorite.
    await addLink('a');
    await page.waitForFunction(() => document.getElementById('setup-panel').hidden);
    assert.equal((await names())[0].trim(), 'Ax0');
    await page.locator('#channels [data-favorite-index="1"]').click();
    assert.equal(await favoriteOf(1), 'true');
    await page.waitForTimeout(200);

    // Provider B is added beside A and becomes the active one.
    await addLink('b');
    await page.waitForFunction(() => document.getElementById('setup-panel').hidden);
    assert.equal((await names())[0].trim(), 'Bx0', 'The new provider is active');
    assert.equal(await favoriteOf(1), 'false', "A's favorite does not leak into B");
    await page.locator('#channels [data-favorite-index="0"]').click();
    await page.waitForTimeout(200);
    let saved = await stored();
    assert.deepEqual(saved.counts, [6, 6], 'Both catalogues are kept');
    assert.equal(saved.list[0].ns, '', 'The first provider keeps the original keys');
    assert.notEqual(saved.list[1].ns, '');
    assert.equal(saved.activeId, saved.list[1].id);

    // Tabs show both; the active one is marked. Switching back to A restores A's own view.
    await page.locator('#setup-button').click();
    assert.equal(await page.locator('#source-tabs .source-tab').count(), 2);
    assert.match(await page.locator('#source-tabs .source-tab[aria-pressed="true"]').innerText(), /نشط/);
    await page.locator('#close-setup').click();
    const requestsBefore = await page.evaluate(() => window.__playlistRequests);
    await openTab('المصدر الرئيسي');
    assert.equal(await page.locator('#toggle-source').innerText(), 'تفعيل');
    assert.equal(await page.locator('#refresh-saved').isVisible(), false, 'An inactive provider cannot be refreshed');
    await page.locator('#toggle-source').click();
    await page.waitForFunction(() => document.querySelector('#channels .channel-label') && document.querySelector('#channels .channel-label').textContent.trim() === 'Ax0');
    assert.equal(await page.evaluate(() => window.__playlistRequests), requestsBefore, 'Activation reads the saved list; nothing is downloaded');
    await page.locator('#close-setup').click();
    assert.equal(await favoriteOf(1), 'true', "A's favorite is back");
    assert.equal(await favoriteOf(0), 'false', "B's favorite stays with B");
    assert.equal(await page.locator('#channels .channel-button').count(), 6, 'Only one catalogue is loaded');

    // Back to B: its own favorite.
    await openTab('مصدر 2');
    await page.locator('#toggle-source').click();
    await page.waitForFunction(() => { const label = document.querySelector('#channels .channel-label'); return !!label && label.textContent.trim() === 'Bx0'; });
    await page.locator('#close-setup').click();
    assert.equal(await favoriteOf(0), 'true');
    assert.equal(await favoriteOf(1), 'false');
    assert.equal(await page.locator('video').count(), 0, 'Switching leaves no playback running');

    // After a restart B is still the active provider with its favorite.
    await page.waitForTimeout(200);
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.locator('#channels .channel-label').first().waitFor();
    assert.equal((await names())[0].trim(), 'Bx0');
    assert.equal(await favoriteOf(0), 'true');

    // Favorites gather both providers' live favorites: B's own, then A's (a guest), each tagged with its provider.
    await page.locator('.primary-button[data-section="favorites"]').click();
    await page.waitForFunction(() => document.querySelectorAll('#channels .channel-button').length === 2);
    assert.deepEqual((await names()).map(name => name.trim()), ['Bx0', 'Ax1'], 'Favorites list both providers');
    assert.deepEqual((await page.locator('#channels .provider-tag').allTextContents()).map(name => name.trim()), ['مصدر 2', 'المصدر الرئيسي']);
    await page.locator('#channels .channel-button').nth(1).click();
    await page.waitForFunction(() => window.__srcs.length > 0);
    assert.match(await page.evaluate(() => window.__srcs[window.__srcs.length - 1]), /provider-a\.example\.test\/live\/u\/p\/101/, "A guest plays with its own provider's link");
    await page.keyboard.press('Escape'); if (await page.locator('video').count()) await page.keyboard.press('Escape');
    await page.mouse.move(400, 400); await page.mouse.move(430, 420);
    // Up/Down in fullscreen moves between the two providers' channels.
    await page.locator('#channels .channel-button').first().click();
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => /provider-a/.test(window.__srcs[window.__srcs.length - 1]));
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(() => /provider-b/.test(window.__srcs[window.__srcs.length - 1]));
    await page.keyboard.press('Escape'); if (await page.locator('video').count()) await page.keyboard.press('Escape');
    // Live sections and search stay with the active provider only.
    await page.locator('.primary-button[data-section="tv"]').click();
    assert.equal(await page.locator('#channels .channel-button').count(), 6, 'Guests appear only in Favorites');

    // Live TV: one folding header per provider; the active one (B) is open, A is closed.
    const header = name => page.locator('#groups .provider-header', { hasText: name });
    assert.equal(await page.locator('#groups .provider-header').count(), 2, 'One header per saved provider');
    assert.equal(await header('مصدر 2').getAttribute('aria-expanded'), 'true');
    assert.equal(await header('المصدر الرئيسي').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#groups .group-button', { hasText: 'A One' }).count(), 0, "A closed header lists nothing of A");
    // Opening A lists its live groups from its saved list (built once from the stored catalogue here).
    await header('المصدر الرئيسي').click();
    await page.locator('#groups .group-button', { hasText: 'A Two' }).waitFor();
    assert.equal(await header('المصدر الرئيسي').getAttribute('aria-expanded'), 'true');
    assert.match(await header('المصدر الرئيسي').innerText(), /6/, 'The header shows the channel count');
    assert.equal(await page.evaluate(async () => (await window.LGCatalogStore.createStore().loadMeta(['live-channels'], '')).records['live-channels'].list.length), 6, "A's live list is kept for next time");
    await page.locator('#groups .group-button', { hasText: 'A Two' }).click();
    assert.deepEqual((await names()).map(name => name.trim()), ['Ax3', 'Ax4', 'Ax5'], "A's group lists A's channels");
    assert.equal(await page.locator('#channels .favorite-button').first().isDisabled(), true, "Another provider's channel is not starred from here");
    const sourcesBefore = await page.evaluate(() => window.__srcs.length);
    await page.locator('#channels .channel-button').first().click();
    await page.waitForFunction(count => window.__srcs.length > count, sourcesBefore);
    assert.match(await page.evaluate(() => window.__srcs[window.__srcs.length - 1]), /provider-a\.example\.test\/live\/u\/p\/103/, "OK plays A's channel with A's link");
    // Up/Down in fullscreen stays inside A's group.
    await page.locator('#display-fullscreen').click();
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => /provider-a\.example\.test\/live\/u\/p\/104/.test(window.__srcs[window.__srcs.length - 1]));
    await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(1200);
    assert.match(await page.evaluate(() => window.__srcs[window.__srcs.length - 1]), /provider-a\.example\.test\/live\/u\/p\/103/, 'Up stops at the first channel of the group');
    await page.keyboard.press('Escape'); if (await page.locator('video').count()) await page.keyboard.press('Escape');
    await page.mouse.move(400, 400); await page.mouse.move(430, 420);
    // Closing A hides its rows; the closed state survives a restart.
    await header('المصدر الرئيسي').click();
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('#groups .group-button')).some(button => /A Two/.test(button.textContent)));
    assert.equal(await page.locator('#channels .channel-button').count(), 3, "A's channel still plays, so its group stays listed");
    assert.match(await header('المصدر الرئيسي').getAttribute('class'), /\bactive\b/, 'The closed header holds the current group');
    // Once playback stops, the closed list is released and B's channels return.
    await page.locator('#stop-button').click();
    await page.waitForFunction(() => document.querySelectorAll('#channels .channel-button').length === 6);
    await page.waitForTimeout(200);
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.locator('#channels .channel-label').first().waitFor();
    assert.equal(await header('المصدر الرئيسي').getAttribute('aria-expanded'), 'false', 'A stays closed after a restart');
    // Reopening reads the saved list; then closed again for the rest of the scenario.
    await header('المصدر الرئيسي').click();
    await page.locator('#groups .group-button', { hasText: 'A One' }).waitFor();
    // The English UI translates the list's own rows (not the provider's names).
    await page.evaluate(() => document.querySelector('[data-language="en"]').click());
    assert.equal(await page.locator('#groups .group-button', { hasText: "All of this provider's channels" }).count(), 1, 'Interface rows are translated');
    await page.evaluate(() => document.querySelector('[data-language="ar"]').click());
    // Another provider's open group and channel come back after a restart.
    await page.locator('#groups .group-button', { hasText: 'A Two' }).click();
    await page.locator('#channels .channel-button').nth(1).focus();
    await page.waitForTimeout(400);
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.waitForFunction(() => { const label = document.querySelector('#channels .channel-label'); return !!label && label.textContent.trim() === 'Ax3'; });
    assert.match(await page.locator('#groups .group-button.active').innerText(), /A Two/, "A's group is restored");
    assert.equal((await page.evaluate(() => document.activeElement.textContent)).includes('Ax4'), true, "A's channel is selected again");
    await header('المصدر الرئيسي').click();
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('#groups .group-button')).some(button => /A One/.test(button.textContent)));
    assert.equal(await page.locator('#channels .channel-button').count(), 6);
    assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => /example\.test/.test(value))), false, 'No link in local storage');
    // The active provider writes its own live list in a quiet moment.
    await page.waitForTimeout(6500);
    assert.equal(await page.evaluate(async () => {
      const store = window.LGCatalogStore.createStore(); const meta = (await store.loadMeta(['sources'])).records.sources;
      const active = meta.list.find(item => item.id === meta.activeId); const record = (await store.loadMeta(['live-channels'], active.ns)).records['live-channels'];
      return record ? record.list.length : 0;
    }), 6, "The active provider's live list is saved for the other providers' view");
    // Removing the guest here removes it from A as well.
    await page.locator('.primary-button[data-section="favorites"]').click();
    await page.locator('#channels [data-favorite-index]').nth(1).click();
    await page.waitForFunction(() => document.querySelectorAll('#channels .channel-button').length === 1);
    await openTab('المصدر الرئيسي');
    await page.locator('#toggle-source').click();
    await page.waitForFunction(() => document.querySelector('#channels .channel-label') && /Ax/.test(document.querySelector('#channels .channel-label').textContent));
    await page.locator('#close-setup').click();
    await page.locator('.primary-button[data-section="tv"]').click();
    assert.equal(await favoriteOf(1), 'false', "A guest removed while B was active is no longer A's favorite");
    await page.locator('#channels [data-favorite-index="1"]').click();
    await openTab('مصدر 2');
    await page.locator('#toggle-source').click();
    await page.waitForFunction(() => { const label = document.querySelector('#channels .channel-label'); return !!label && /Bx/.test(label.textContent); });
    await page.locator('#close-setup').click();

    // At most three providers.
    await addLink('c');
    await page.waitForFunction(() => document.getElementById('setup-panel').hidden);
    assert.equal((await names())[0].trim(), 'Cx0');
    await addLink('d');
    await page.waitForFunction(() => /3 مصادر كحد أقصى/.test(document.getElementById('form-error').textContent));
    saved = await stored();
    assert.equal(saved.list.length, 3, 'A fourth provider is refused');
    await page.locator('#close-setup').click();

    // Deleting the active provider leaves the other two untouched.
    await page.locator('#setup-button').click();
    await page.locator('#clear-sources').click(); await page.locator('#source-confirm-yes').click();
    await page.waitForFunction(() => /بقية المصادر لم تتغير/.test(document.getElementById('playlist-status').textContent));
    saved = await stored();
    assert.equal(saved.list.length, 2); assert.deepEqual(saved.counts, [6, 6]); assert.equal(saved.activeId, null);
    assert.equal(await page.locator('#channels .channel-button').count(), 0, 'No provider is active after deleting the active one');
    // Deleting an inactive provider keeps the other one.
    await page.locator('#source-tabs .source-tab', { hasText: 'مصدر 2' }).click();
    await page.locator('#clear-sources').click(); await page.locator('#source-confirm-yes').click();
    await page.waitForFunction(() => document.getElementById('source-tabs').hidden);
    saved = await stored();
    assert.deepEqual(saved.list.map(item => item.ns), ['']); assert.deepEqual(saved.counts, [6]);
    await page.locator('#toggle-source').click();
    await page.waitForFunction(() => document.querySelector('#channels .channel-label') && document.querySelector('#channels .channel-label').textContent.trim() === 'Ax0');
    await page.locator('#close-setup').click();
    assert.equal(await favoriteOf(1), 'true', "A's records survived deleting the others");
    const keys = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('@')));
    assert.deepEqual(keys, [], 'Deleted providers leave no local records');

    // Upgrade from 0.10.x: a sources list without namespaces keeps the original keys.
    await page.evaluate(() => window.LGCatalogStore.createStore().saveMeta([{ key: 'sources', list: [{ id: 's1', name: 'Old', url: 'https://provider-a.example.test/get.php?username=u&password=p&type=m3u_plus', addedAt: 1 }], activeId: 's1' }]));
    await page.reload();
    await page.locator('#launch-splash').waitFor({ state: 'detached' });
    await page.locator('#channels .channel-label').first().waitFor();
    assert.equal((await names())[0].trim(), 'Ax0', 'The 0.10.x provider opens with its saved list');
    assert.equal(await favoriteOf(1), 'true', 'and its records');
    await page.locator('#setup-button').click();
    assert.equal(await page.locator('#source-name').innerText(), 'Old');
    await page.locator('#close-setup').click();

    assert.deepEqual(errors, []);
    assert.equal(unexpectedRequests, 0);
    console.log('Multi-provider: upgrade from 0.10.x, add beside, tabs, on/off switching from saved lists, separate favorites, favorites across providers with Up/Down between them, restart, limit of three, delete active and inactive, folding per-provider live lists (open, play with its own link, Up/Down inside the group, closed state kept) passed. Synthetic only.');
  } finally {
    if (browser) await browser.close();
    preview.kill();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
