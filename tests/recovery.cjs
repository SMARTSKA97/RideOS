// Optional browser integration test. Run from the repository root after npm run build.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

async function testRecovery() {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'rideos.test' || !/^\/[\w.-]*$/.test(url.pathname)) return route.abort();
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      return route.fulfill({ path: 'src/client/dist/rideos/browser' + path });
    });
    const click = text => page.getByText(text, { exact: true }).first().click();
    async function connect() {
      await click('Simulator');
      await click('Continue');
      await page.getByText('Free Ride', { exact: true }).first().waitFor();
    }
    await page.goto('http://rideos.test');
    await connect();
    await click('Free Ride');
    await click('Start');
    await page.getByText('Pause', { exact: true }).waitFor();
    const readCheckpoint = () => page.evaluate(async () => {
      const db = await new Promise(resolve => {
        const req = indexedDB.open('rideos-data');
        req.onsuccess = () => resolve(req.result);
      });
      const tx = db.transaction('checkpoints');
      const req = tx.objectStore('checkpoints').get('active');
      db.close();
      return new Promise(resolve => { req.onsuccess = () => resolve(req.result?.elapsedSeconds >= 5 ? req.result.elapsedSeconds : false); });
    });
    const deadline = Date.now() + 15000;
    while (!(await readCheckpoint())) {
      assert.ok(Date.now() < deadline, 'No saved checkpoint after 15 seconds');
      await page.waitForTimeout(250);
    }
    await page.reload();
    await page.getByText(/^(Continue|Save & Review)$/).first().waitFor();
    if (await page.getByText('Continue', { exact: true }).count()) await connect();
    await click('Save & Review');
    await page.getByText('Save PNG', { exact: true }).waitFor();
    const saved = await page.evaluate(() => new Promise(resolve => {
      const req = indexedDB.open('rideos-data');
      req.onsuccess = () => {
        const tx = req.result.transaction(['history', 'checkpoints']);
        const history = tx.objectStore('history').getAll();
        const checkpoints = tx.objectStore('checkpoints').count();
        tx.oncomplete = () => resolve({ history: history.result, remaining: checkpoints.result });
      };
    }));
    assert.deepEqual(errors, []);
    assert.equal(saved.remaining, 0);
    assert.equal(saved.history.length, 1);
    const [ride] = saved.history;
    assert.equal(ride.complete, true);
    assert.ok(ride.rows.length >= 5);
    assert.equal(ride.events.at(-1).running, false);
    assert.ok(ride.rows.every((row, i) => row.offset === i * 1000 && row.watts > 0));
    console.log('Recovered', ride.rows.length, 'seconds with no stale checkpoint');
  } finally {
    await browser.close();
  }
}

testRecovery().catch(error => { console.error(error); process.exitCode = 1; });
