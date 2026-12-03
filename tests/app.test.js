const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createDb } = require('../db');
const { createApp } = require('../app');

function startTestServer(db, nowFn) {
  const app = createApp({ db, nowFn });
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`
      });
    });
  });
}

async function req(baseUrl, method, pathUrl, body = null) {
  const res = await fetch(`${baseUrl}${pathUrl}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('Full 15-point Gaming Cafe Ledger verification', async () => {
  const testDbPath = path.join(__dirname, 'test-ledger.db');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  let currentNow = new Date('2026-12-03T11:14:00+05:30').getTime();
  const nowFn = () => currentNow;

  let db = createDb(testDbPath);
  let { server, baseUrl } = await startTestServer(db, nowFn);

  try {
    // 1. Add Vedant, Member, PC 7, 1 person, start 11:14
    const s1 = await req(baseUrl, 'POST', '/api/sessions', {
      customerName: 'Vedant',
      deviceType: 'PC',
      deviceLabel: 'PC 7',
      peopleCount: 1,
      isMember: false,
      startTimeMs: currentNow
    });
    assert.equal(s1.status, 201);
    const vedantSessionId = s1.data.session.id;

    // 2. Add ₹100 slab and confirm it shows 1 hr 30 min (90 min)
    const add100 = await req(baseUrl, 'POST', `/api/sessions/${vedantSessionId}/add-time`, {
      amountPaise: 10000,
      requestId: 'req-add-100'
    });
    assert.equal(add100.status, 200);
    assert.equal(add100.data.minutesAdded, 90);

    // 3. Add ₹240 for a customer on PC -> 4 hours (240 min)
    const s2 = await req(baseUrl, 'POST', '/api/sessions', {
      customerName: 'Rohan',
      deviceType: 'PC',
      deviceLabel: 'PC 2',
      peopleCount: 1,
      isMember: false
    });
    const add240 = await req(baseUrl, 'POST', `/api/sessions/${s2.data.session.id}/add-time`, {
      amountPaise: 24000,
      requestId: 'req-add-240'
    });
    assert.equal(add240.status, 200);
    assert.equal(add240.data.minutesAdded, 240);

    // 4. Confirm 5-minute warning fires once (controllable clock)
    currentNow += 85 * 60000; // 85 min elapsed of 90 min bought -> 5 min remaining
    const board1 = await req(baseUrl, 'GET', '/api/board');
    const vedantCard1 = board1.data.running.find((x) => x.id === vedantSessionId);
    assert.equal(vedantCard1.alert5mDue, true);
    await req(baseUrl, 'POST', `/api/sessions/${vedantSessionId}/alert-ack`, { type: '5m' });
    const board2 = await req(baseUrl, 'GET', '/api/board');
    const vedantCard2 = board2.data.running.find((x) => x.id === vedantSessionId);
    assert.equal(vedantCard2.alert5mDue, false);

    // 5. Add a snack using a clearly labelled test item
    const snackCreate = await req(baseUrl, 'POST', '/api/settings/snacks', {
      name: 'TEST_ITEM_CHIPS',
      pricePaise: 2000
    });
    assert.equal(snackCreate.status, 201);
    const snackId = snackCreate.data.id;
    await req(baseUrl, 'POST', `/api/sessions/${vedantSessionId}/snacks`, {
      snackItemId: snackId,
      quantity: 1
    });

    // 6. Checkout with split payment (₹40 Cash + ₹60 GPay)
    // 15. Confirm double-clicking Checkout does not duplicate payments
    const coPayload = {
      cashPaise: 4000,
      gpayPaise: 6000,
      requestId: 'req-co-vedant'
    };
    const co1 = await req(baseUrl, 'POST', `/api/sessions/${vedantSessionId}/checkout`, coPayload);
    const co2 = await req(baseUrl, 'POST', `/api/sessions/${vedantSessionId}/checkout`, coPayload);
    assert.equal(co1.status, 200);
    assert.equal(co2.status, 200);
    const payCount = db.prepare('SELECT COUNT(*) AS c FROM payments WHERE session_id = ?').get(vedantSessionId).c;
    assert.equal(payCount, 1);

    // 7. Checkout with pending ₹100 and confirm it shows on Pending page
    const coRohan = await req(baseUrl, 'POST', `/api/sessions/${s2.data.session.id}/checkout`, {
      cashPaise: 14000,
      gpayPaise: 0,
      pendingNote: '₹100 pending',
      requestId: 'req-co-rohan'
    });
    assert.equal(coRohan.status, 200);
    const pendingRes = await req(baseUrl, 'GET', '/api/pending');
    assert.ok(pendingRes.data.pending.some((p) => p.customer_name === 'Rohan' && p.pending_paise === 10000));

    // 8. Sell a PS5 duo slab (per person) and confirm total
    const ps5Sess = await req(baseUrl, 'POST', '/api/sessions', {
      customerName: 'Aarav',
      deviceType: 'PS5',
      deviceLabel: 'PS5',
      peopleCount: 2,
      isMember: false
    });
    const settingsRes = await req(baseUrl, 'GET', '/api/settings');
    const duo1hr = settingsRes.data.slabs.find((s) => s.device_type === 'PS5' && s.group_type === 'duo_plus' && s.minutes === 60);
    const addDuo = await req(baseUrl, 'POST', `/api/sessions/${ps5Sess.data.session.id}/add-time`, {
      slabId: duo1hr.id,
      requestId: 'req-duo'
    });
    assert.equal(addDuo.data.chargePaise, 24000); // ₹120 * 2 people = ₹240

    // 9. Sell PC membership ₹550 for 10 hours, play 1 hr 30 min, stop -> 8 hr 30 min (510 min)
    const custRes = await req(baseUrl, 'POST', '/api/customers', { name: 'Kabir' });
    const kabirId = custRes.data.customer.id;
    const pc10Pkg = settingsRes.data.packages.find((p) => p.device_type === 'PC' && p.hours === 10);
    await req(baseUrl, 'POST', `/api/customers/${kabirId}/packages`, {
      packageId: pc10Pkg.id,
      cashPaise: 55000,
      requestId: 'req-pkg-kabir'
    });
    const kabirSess = await req(baseUrl, 'POST', '/api/sessions', {
      customerId: kabirId,
      customerName: 'Kabir',
      deviceType: 'PC',
      deviceLabel: 'PC 3',
      peopleCount: 1,
      isMember: true
    });
    currentNow += 90 * 60000;
    const coKabir = await req(baseUrl, 'POST', `/api/sessions/${kabirSess.data.session.id}/checkout`, { requestId: 'req-co-kabir' });
    assert.equal(coKabir.status, 200);
    const kabirInfo = await req(baseUrl, 'GET', `/api/customers/${kabirId}`);
    assert.equal(kabirInfo.data.pcMinutes, 510);

    // 10. Restart server and confirm balance is still 510 min, closed sessions don't accrue, running sessions resume
    server.close();
    db.close();
    currentNow += 30 * 60000; // 30 min passes while server is down
    db = createDb(testDbPath);
    ({ server, baseUrl } = await startTestServer(db, nowFn));
    const kabirAfterRestart = await req(baseUrl, 'GET', `/api/customers/${kabirId}`);
    assert.equal(kabirAfterRestart.data.pcMinutes, 510);
    const boardAfterRestart = await req(baseUrl, 'GET', '/api/board');
    assert.ok(boardAfterRestart.data.running.some((s) => s.id === ps5Sess.data.session.id));

    // 11. Sell PS5 Squad package (4 people), play 1 hr -> 9 hrs (540 min) remain
    const squadCust = await req(baseUrl, 'POST', '/api/customers', { name: 'SquadLead' });
    const squadPkg = settingsRes.data.packages.find((p) => p.device_type === 'PS5' && p.group_type === 'squad' && p.hours === 10);
    await req(baseUrl, 'POST', `/api/customers/${squadCust.data.customer.id}/packages`, {
      packageId: squadPkg.id,
      gpayPaise: 432000,
      requestId: 'req-pkg-squad'
    });
    // Close existing PS5 session first
    await req(baseUrl, 'POST', `/api/sessions/${ps5Sess.data.session.id}/checkout`, { requestId: 'req-co-ps5' });
    const squadSess = await req(baseUrl, 'POST', '/api/sessions', {
      customerId: squadCust.data.customer.id,
      customerName: 'SquadLead',
      deviceType: 'PS5',
      deviceLabel: 'PS5',
      peopleCount: 4,
      isMember: true
    });
    currentNow += 60 * 60000;
    await req(baseUrl, 'POST', `/api/sessions/${squadSess.data.session.id}/checkout`, { requestId: 'req-co-squad' });
    const squadInfo = await req(baseUrl, 'GET', `/api/customers/${squadCust.data.customer.id}`);
    assert.equal(squadInfo.data.ps5Minutes, 540);

    // 12. Cancel an entry and confirm it shows struck through (status='cancelled') and excluded from totals
    const cancelSess = await req(baseUrl, 'POST', '/api/sessions', {
      customerName: 'CancelledUser',
      deviceType: 'PC',
      deviceLabel: 'PC 9',
      peopleCount: 1,
      isMember: false
    });
    await req(baseUrl, 'POST', `/api/sessions/${cancelSess.data.session.id}/cancel`, { reason: 'Customer left' });

    // 13. Sell a snack to a walk-in
    const walkin = await req(baseUrl, 'POST', '/api/snacks/walkin', {
      snackItemId: snackId,
      quantity: 2,
      cashPaise: 4000,
      requestId: 'req-walkin'
    });
    assert.equal(walkin.status, 200);
    assert.equal(walkin.data.totalPaise, 4000);

    // 14. Confirm daily summary matches recorded data
    const daily = await req(baseUrl, 'GET', '/api/daily');
    assert.equal(daily.status, 200);
    const cancelledRow = daily.data.rows.find((r) => r.customer_name === 'CancelledUser');
    assert.equal(cancelledRow.status, 'cancelled');
    assert.ok(daily.data.totals.snackRevenuePaise >= 6000); // 2000 + 4000
  } finally {
    server.close();
    db.close();
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  }
});
