const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');
const {
  getApplicableSlabs,
  computeCheapestSlabCombination,
  matchAmountToSlabs
} = require('./pricing');

function getLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function createApp({ db, nowFn = () => Date.now(), dbPath = null }) {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  function getSetting(key, fallback = null) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  function withIdempotency(req, res, fn) {
    const requestId = req.body && req.body.requestId ? String(req.body.requestId) : null;
    if (requestId) {
      const existing = db.prepare('SELECT response_json FROM idempotency_keys WHERE key = ?').get(requestId);
      if (existing) {
        return res.json(JSON.parse(existing.response_json));
      }
    }
    const result = fn();
    if (requestId) {
      db.prepare('INSERT OR IGNORE INTO idempotency_keys (key, response_json, created_at_ms) VALUES (?, ?, ?)')
        .run(requestId, JSON.stringify(result), nowFn());
    }
    return res.json(result);
  }

  function getCustomerBalanceMinutes(customerId, deviceType = null) {
    if (!customerId) return 0;
    if (deviceType) {
      const row = db.prepare(`
        SELECT COALESCE(SUM(remaining_minutes), 0) AS mins
        FROM customer_packages
        WHERE customer_id = ? AND device_type = ? AND voided = 0 AND remaining_minutes > 0
      `).get(customerId, deviceType);
      return row.mins;
    }
    const row = db.prepare(`
      SELECT COALESCE(SUM(remaining_minutes), 0) AS mins
      FROM customer_packages
      WHERE customer_id = ? AND voided = 0 AND remaining_minutes > 0
    `).get(customerId);
    return row.mins;
  }

  function deductMemberMinutes(customerId, deviceType, minutesToDeduct, sessionId, nowMs) {
    let remainingToDeduct = Math.max(0, Math.round(minutesToDeduct));
    let deducted = 0;
    const pkgs = db.prepare(`
      SELECT * FROM customer_packages
      WHERE customer_id = ? AND device_type = ? AND voided = 0 AND remaining_minutes > 0
      ORDER BY purchased_at_ms ASC, id ASC
    `).all(customerId, deviceType);

    for (const pkg of pkgs) {
      if (remainingToDeduct <= 0) break;
      const take = Math.min(pkg.remaining_minutes, remainingToDeduct);
      db.prepare('UPDATE customer_packages SET remaining_minutes = remaining_minutes - ? WHERE id = ?')
        .run(take, pkg.id);
      db.prepare(`
        INSERT INTO balance_ledger (customer_id, customer_package_id, session_id, type, minutes, reason, created_at_ms)
        VALUES (?, ?, ?, 'debit', ?, ?, ?)
      `).run(customerId, pkg.id, sessionId, take, `Session #${sessionId} usage`, nowMs);
      remainingToDeduct -= take;
      deducted += take;
    }

    return { deductedMinutes: deducted, uncoveredMinutes: remainingToDeduct };
  }

  function getSessionPaidPaise(sessionId) {
    const row = db.prepare(`
      SELECT COALESCE(SUM(total_paise), 0) AS total
      FROM payments
      WHERE session_id = ? AND voided = 0
    `).get(sessionId);
    return row.total;
  }

  function getSessionSnacksTotalPaise(sessionId) {
    const row = db.prepare(`
      SELECT COALESCE(SUM(total_paise), 0) AS total
      FROM snack_sales
      WHERE session_id = ? AND voided = 0
    `).get(sessionId);
    return row.total;
  }

  function computeSessionLiveState(session, nowMs) {
    const endMs = session.end_time_ms || nowMs;
    const elapsedMinutes = Math.max(0, Math.floor((endMs - session.start_time_ms) / 60000));
    const snacksTotalPaise = getSessionSnacksTotalPaise(session.id);
    const paidSoFarPaise = getSessionPaidPaise(session.id);

    let remainingMinutes = null;
    let memberBalanceMinutes = 0;

    if (session.is_member && session.customer_id) {
      memberBalanceMinutes = getCustomerBalanceMinutes(session.customer_id, session.device_type);
      remainingMinutes = Math.max(0, memberBalanceMinutes - elapsedMinutes);
    } else if (session.bought_minutes > 0) {
      remainingMinutes = Math.max(0, session.bought_minutes - elapsedMinutes);
    }

    const alert5mDue = remainingMinutes !== null && remainingMinutes <= 5 && remainingMinutes > 0 && !session.alert_5m_fired;
    const alert0mDue = remainingMinutes !== null && remainingMinutes <= 0 && !session.alert_0m_fired;

    let liveExtraPaise = 0;
    if (!session.is_member && elapsedMinutes > session.bought_minutes) {
      const gtaMode = getSetting('gta_vi_billing_mode', 'per_console');
      const slabs = getApplicableSlabs(db, session.device_type, session.people_count, session.game_tag);
      const calc = computeCheapestSlabCombination(slabs, elapsedMinutes - session.bought_minutes, session.people_count, gtaMode);
      liveExtraPaise = calc.totalPaise;
    }

    const runningTotalPaise = session.gaming_charge_paise + liveExtraPaise + snacksTotalPaise;

    return {
      ...session,
      elapsedMinutes,
      remainingMinutes,
      memberBalanceMinutes,
      snacksTotalPaise,
      paidSoFarPaise,
      runningTotalPaise,
      alert5mDue,
      alert0mDue
    };
  }

  // --- LIVE BOARD ---
  app.get('/api/board', (req, res) => {
    const nowMs = nowFn();
    const todayKey = getLocalDateKey(nowMs);
    const running = db.prepare(`
      SELECT * FROM sessions WHERE status = 'running' ORDER BY start_time_ms ASC
    `).all().map((s) => computeSessionLiveState(s, nowMs));

    const dayStartMs = new Date(`${todayKey}T00:00:00`).getTime();
    const dayEndMs = dayStartMs + 86400000;

    const todayPayments = db.prepare(`
      SELECT COALESCE(SUM(cash_paise), 0) AS cash_paise,
             COALESCE(SUM(gpay_paise), 0) AS gpay_paise
      FROM payments
      WHERE voided = 0 AND created_at_ms >= ? AND created_at_ms < ?
    `).get(dayStartMs, dayEndMs);

    const pendingRow = db.prepare(`
      SELECT COALESCE(SUM(pending_paise), 0) AS total_pending_paise
      FROM sessions
      WHERE status = 'closed' AND pending_paise > 0
    `).get();

    const snackCount = db.prepare('SELECT COUNT(*) AS c FROM snack_items WHERE active = 1').get().c;
    const unconfirmedCount =
      db.prepare('SELECT COUNT(*) AS c FROM pricing_slabs WHERE active = 1 AND needs_confirmation = 1').get().c +
      db.prepare('SELECT COUNT(*) AS c FROM membership_packages WHERE active = 1 AND needs_confirmation = 1').get().c;

    res.json({
      serverNowMs: nowMs,
      todayKey,
      running,
      todayCashPaise: todayPayments.cash_paise,
      todayGpayPaise: todayPayments.gpay_paise,
      totalPendingPaise: pendingRow.total_pending_paise,
      snackMenuEmpty: snackCount === 0,
      unconfirmedPricingCount: unconfirmedCount
    });
  });

  // --- SESSIONS ---
  app.post('/api/sessions', (req, res) => {
    try {
      const {
        customerId,
        customerName,
        deviceType,
        deviceLabel,
        peopleCount = 1,
        isMember = false,
        gameTag = null,
        players = null,
        startTimeMs = null
      } = req.body;

      if (!customerName || !String(customerName).trim()) {
        return res.status(400).json({ error: 'Customer name is required.' });
      }
      if (!['PC', 'PS5'].includes(deviceType)) {
        return res.status(400).json({ error: 'Device type must be PC or PS5.' });
      }
      if (!deviceLabel || !String(deviceLabel).trim()) {
        return res.status(400).json({ error: 'Device label is required.' });
      }
      const ppl = Number(peopleCount);
      if (!Number.isInteger(ppl) || ppl < 1) {
        return res.status(400).json({ error: 'People count must be at least 1.' });
      }

      const nowMs = nowFn();
      const startMs = startTimeMs ? Number(startTimeMs) : nowMs;
      const dateKey = getLocalDateKey(startMs);

      // Check device conflict (supports comma-separated multi-PC labels like "PC 1, PC 2")
      const requestedDevices = String(deviceLabel).split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
      const runningSessions = db.prepare(`SELECT id, customer_name, device_label FROM sessions WHERE status = 'running'`).all();
      for (const rs of runningSessions) {
        const busyDevices = String(rs.device_label).split(',').map((d) => d.trim().toLowerCase());
        const overlap = requestedDevices.find((d) => busyDevices.includes(d));
        if (overlap) {
          return res.status(409).json({
            error: `${overlap.toUpperCase()} is already in use by ${rs.customer_name}.`
          });
        }
      }

      const tx = db.transaction(() => {
        let resolvedCustomerId = customerId ? Number(customerId) : null;
        const cleanName = String(customerName).trim();

        if (!resolvedCustomerId) {
          const existingCust = db.prepare(`
            SELECT id FROM customers WHERE archived = 0 AND LOWER(name) = LOWER(?)
          `).get(cleanName);
          if (existingCust) {
            resolvedCustomerId = existingCust.id;
          } else {
            const info = db.prepare(`
              INSERT INTO customers (name, created_at_ms) VALUES (?, ?)
            `).run(cleanName, nowMs);
            resolvedCustomerId = info.lastInsertRowid;
          }
        }

        // Check if customer already has a running session
        const custBusy = db.prepare(`
          SELECT id, device_label FROM sessions
          WHERE status = 'running' AND customer_id = ?
        `).get(resolvedCustomerId);
        if (custBusy) {
          throw Object.assign(
            new Error(`${cleanName} already has a running session on ${custBusy.device_label}.`),
            { statusCode: 409 }
          );
        }

        const serialRow = db.prepare(`
          SELECT COALESCE(MAX(serial_no), 0) AS max_serial FROM sessions WHERE date_key = ?
        `).get(dateKey);
        const serialNo = serialRow.max_serial + 1;

        const info = db.prepare(`
          INSERT INTO sessions (
            date_key, serial_no, customer_id, customer_name, device_type, device_label,
            people_count, is_member, game_tag, players_json, start_time_ms, status, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
        `).run(
          dateKey,
          serialNo,
          resolvedCustomerId,
          cleanName,
          deviceType,
          String(deviceLabel).trim(),
          ppl,
          isMember ? 1 : 0,
          gameTag || null,
          players ? JSON.stringify(players) : null,
          startMs,
          nowMs
        );

        return db.prepare('SELECT * FROM sessions WHERE id = ?').get(info.lastInsertRowid);
      });

      const session = tx();
      return res.status(201).json({ session: computeSessionLiveState(session, nowMs) });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post('/api/sessions/:id/add-time', (req, res) => {
    try {
      return withIdempotency(req, res, () => {
        const sessionId = Number(req.params.id);
        const { slabId = null, amountPaise = null, cashPaise = 0, gpayPaise = 0 } = req.body;
        const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!session || session.status !== 'running') {
          throw Object.assign(new Error('Running session not found.'), { statusCode: 404 });
        }

        const gtaMode = getSetting('gta_vi_billing_mode', 'per_console');
        const slabs = getApplicableSlabs(db, session.device_type, session.people_count, session.game_tag);

        let minutesAdded = 0;
        let chargePaise = 0;
        let note = '';
        let resolvedSlabId = null;

        if (slabId) {
          const slab = slabs.find((s) => s.id === Number(slabId));
          if (!slab) throw Object.assign(new Error('Invalid pricing slab.'), { statusCode: 400 });
          const unitPrice = slab.game_tag === 'GTA_VI'
            ? (gtaMode === 'per_person' ? slab.price_paise * session.people_count : slab.price_paise)
            : (slab.is_per_person ? slab.price_paise * session.people_count : slab.price_paise);
          minutesAdded = slab.minutes;
          chargePaise = unitPrice;
          note = slab.label;
          resolvedSlabId = slab.id;
        } else if (amountPaise) {
          const match = matchAmountToSlabs(slabs, Number(amountPaise), session.people_count, gtaMode);
          if (!match) {
            throw Object.assign(new Error('Amount does not match any valid slab combination.'), { statusCode: 400 });
          }
          minutesAdded = match.totalMinutes;
          chargePaise = match.totalPaise;
          note = match.breakdown.map((b) => `${b.count}x ${b.label}`).join(' + ');
        } else {
          throw Object.assign(new Error('Provide slabId or amountPaise.'), { statusCode: 400 });
        }

        const nowMs = nowFn();
        const tx = db.transaction(() => {
          if (session.is_member && session.customer_id) {
            const cpInfo = db.prepare(`
              INSERT INTO customer_packages (
                customer_id, package_id, device_type, group_type, total_minutes, remaining_minutes, price_paise, purchased_at_ms
              ) VALUES (?, NULL, ?, 'solo', ?, ?, ?, ?)
            `).run(session.customer_id, session.device_type, minutesAdded, minutesAdded, chargePaise, nowMs);

            db.prepare(`
              INSERT INTO balance_ledger (customer_id, customer_package_id, session_id, type, minutes, reason, created_at_ms)
              VALUES (?, ?, ?, 'credit', ?, ?, ?)
            `).run(session.customer_id, cpInfo.lastInsertRowid, sessionId, minutesAdded, `Session recharge: ${note}`, nowMs);
          } else {
            db.prepare(`
              INSERT INTO session_time_additions (session_id, slab_id, amount_paise, minutes_added, note, created_at_ms)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(sessionId, resolvedSlabId, chargePaise, minutesAdded, note, nowMs);

            db.prepare(`
              UPDATE sessions
              SET bought_minutes = bought_minutes + ?,
                  gaming_charge_paise = gaming_charge_paise + ?,
                  alert_5m_fired = 0,
                  alert_0m_fired = 0
              WHERE id = ?
            `).run(minutesAdded, chargePaise, sessionId);
          }

          const cPaise = Math.max(0, Math.round(Number(cashPaise) || 0));
          const gPaise = Math.max(0, Math.round(Number(gpayPaise) || 0));
          if (cPaise + gPaise > 0) {
            db.prepare(`
              INSERT INTO payments (session_id, customer_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(sessionId, session.customer_id, cPaise, gPaise, cPaise + gPaise, `Upfront: ${note}`, nowMs);
          }

          return db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        });

        const updated = tx();
        return {
          session: computeSessionLiveState(updated, nowMs),
          minutesAdded,
          chargePaise,
          note
        };
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post('/api/sessions/:id/snacks', (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const { snackItemId, quantity = 1, takenBy = null } = req.body;
      const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
      if (!session || session.status !== 'running') {
        return res.status(404).json({ error: 'Running session not found.' });
      }
      const snack = db.prepare('SELECT * FROM snack_items WHERE id = ? AND active = 1').get(Number(snackItemId));
      if (!snack) return res.status(404).json({ error: 'Snack item not found.' });
      const qty = Number(quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        return res.status(400).json({ error: 'Quantity must be at least 1.' });
      }

      const nowMs = nowFn();
      const totalPaise = snack.price_paise * qty;
      db.prepare(`
        INSERT INTO snack_sales (session_id, customer_name, snack_item_id, item_name, unit_price_paise, quantity, total_paise, taken_by, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(sessionId, session.customer_name, snack.id, snack.name, snack.price_paise, qty, totalPaise, takenBy ? String(takenBy).trim() : null, nowMs);

      const updated = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
      return res.json({ session: computeSessionLiveState(updated, nowMs) });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/sessions/:id/alert-ack', (req, res) => {
    const sessionId = Number(req.params.id);
    const { type } = req.body;
    if (type === '5m') {
      db.prepare('UPDATE sessions SET alert_5m_fired = 1 WHERE id = ?').run(sessionId);
    } else if (type === '0m') {
      db.prepare('UPDATE sessions SET alert_0m_fired = 1 WHERE id = ?').run(sessionId);
    }
    res.json({ ok: true });
  });

  app.post('/api/sessions/:id/time-edit', (req, res) => {
    const sessionId = Number(req.params.id);
    const { startTimeMs, endTimeMs, auditNote } = req.body;
    if (!auditNote || !String(auditNote).trim()) {
      return res.status(400).json({ error: 'Audit note is required for manual time edits.' });
    }
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found.' });

    const newStart = startTimeMs ? Number(startTimeMs) : session.start_time_ms;
    const newEnd = endTimeMs !== undefined ? (endTimeMs ? Number(endTimeMs) : null) : session.end_time_ms;
    if (newEnd !== null && newEnd < newStart) {
      return res.status(400).json({ error: 'End time cannot be before start time.' });
    }

    db.prepare(`
      UPDATE sessions SET start_time_ms = ?, end_time_ms = ?, time_audit_note = ? WHERE id = ?
    `).run(newStart, newEnd, String(auditNote).trim(), sessionId);

    const updated = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    res.json({ session: computeSessionLiveState(updated, nowFn()) });
  });

  app.get('/api/sessions/:id/checkout-preview', (req, res) => {
    const sessionId = Number(req.params.id);
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found.' });

    const nowMs = nowFn();
    const endMs = session.end_time_ms || nowMs;
    const elapsedMinutes = Math.max(0, Math.floor((endMs - session.start_time_ms) / 60000));
    const gtaMode = getSetting('gta_vi_billing_mode', 'per_console');
    const slabs = getApplicableSlabs(db, session.device_type, session.people_count, session.game_tag);

    let extraMinutes = 0;
    let extraCalc = { totalPaise: 0, totalMinutes: 0, breakdown: [] };
    let memberBalanceMinutes = 0;

    if (session.is_member && session.customer_id) {
      memberBalanceMinutes = getCustomerBalanceMinutes(session.customer_id, session.device_type);
      if (elapsedMinutes > memberBalanceMinutes) {
        extraMinutes = elapsedMinutes - memberBalanceMinutes;
        extraCalc = computeCheapestSlabCombination(slabs, extraMinutes, session.people_count, gtaMode);
      }
    } else if (elapsedMinutes > session.bought_minutes) {
      extraMinutes = elapsedMinutes - session.bought_minutes;
      extraCalc = computeCheapestSlabCombination(slabs, extraMinutes, session.people_count, gtaMode);
    }

    const snacks = db.prepare('SELECT * FROM snack_sales WHERE session_id = ? AND voided = 0').all(sessionId);
    const snacksTotalPaise = snacks.reduce((acc, s) => acc + s.total_paise, 0);
    const paidSoFarPaise = getSessionPaidPaise(sessionId);
    const baseGamingPaise = session.is_member ? 0 : session.gaming_charge_paise;
    const gamingTotalPaise = baseGamingPaise + extraCalc.totalPaise;
    const totalBillPaise = gamingTotalPaise + snacksTotalPaise;
    const amountDuePaise = Math.max(0, totalBillPaise - paidSoFarPaise);

    res.json({
      sessionId,
      elapsedMinutes,
      boughtMinutes: session.bought_minutes,
      memberBalanceMinutes,
      extraMinutes,
      extraCalc,
      gamingChargePaise: session.gaming_charge_paise,
      gamingTotalPaise,
      snacks,
      snacksTotalPaise,
      paidSoFarPaise,
      totalBillPaise,
      amountDuePaise
    });
  });

  app.post('/api/sessions/:id/checkout', (req, res) => {
    try {
      return withIdempotency(req, res, () => {
        const sessionId = Number(req.params.id);
        const {
          cashPaise = 0,
          gpayPaise = 0,
          overrideChargePaise = null,
          overrideReason = null,
          pendingNote = null,
          endTimeMs = null
        } = req.body;

        const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!session) throw Object.assign(new Error('Session not found.'), { statusCode: 404 });
        if (session.status !== 'running') {
          throw Object.assign(new Error('Session is already closed or cancelled.'), { statusCode: 409 });
        }

        const nowMs = nowFn();
        const finalEndMs = endTimeMs ? Number(endTimeMs) : nowMs;
        const elapsedMinutes = Math.max(0, Math.floor((finalEndMs - session.start_time_ms) / 60000));
        const gtaMode = getSetting('gta_vi_billing_mode', 'per_console');
        const slabs = getApplicableSlabs(db, session.device_type, session.people_count, session.game_tag);

        const tx = db.transaction(() => {
          let extraChargePaise = 0;

          if (session.is_member && session.customer_id) {
            const { uncoveredMinutes } = deductMemberMinutes(
              session.customer_id,
              session.device_type,
              elapsedMinutes,
              sessionId,
              nowMs
            );
            if (uncoveredMinutes > 0) {
              const calc = computeCheapestSlabCombination(slabs, uncoveredMinutes, session.people_count, gtaMode);
              extraChargePaise = calc.totalPaise;
            }
          } else if (elapsedMinutes > session.bought_minutes) {
            const extraMinutes = elapsedMinutes - session.bought_minutes;
            const calc = computeCheapestSlabCombination(slabs, extraMinutes, session.people_count, gtaMode);
            extraChargePaise = calc.totalPaise;
          }

          const snacksTotalPaise = getSessionSnacksTotalPaise(sessionId);
          const paidSoFarPaise = getSessionPaidPaise(sessionId);

          const finalGamingTotal = overrideChargePaise !== null && overrideChargePaise !== undefined
            ? Number(overrideChargePaise)
            : session.gaming_charge_paise + extraChargePaise;

          const totalBillPaise = finalGamingTotal + snacksTotalPaise;
          const cPaise = Math.max(0, Math.round(Number(cashPaise) || 0));
          const gPaise = Math.max(0, Math.round(Number(gpayPaise) || 0));

          if (cPaise + gPaise > 0) {
            db.prepare(`
              INSERT INTO payments (session_id, customer_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
              VALUES (?, ?, ?, ?, ?, 'Checkout payment', ?)
            `).run(sessionId, session.customer_id, cPaise, gPaise, cPaise + gPaise, nowMs);
          }

          const totalPaid = paidSoFarPaise + cPaise + gPaise;
          const pendingPaise = Math.max(0, totalBillPaise - totalPaid);
          const verifiedTick = pendingPaise === 0 ? 1 : 0;

          db.prepare(`
            UPDATE sessions
            SET end_time_ms = ?,
                status = 'closed',
                extra_charge_paise = ?,
                override_charge_paise = ?,
                override_reason = ?,
                pending_paise = ?,
                pending_note = ?,
                verified_tick = ?
            WHERE id = ?
          `).run(
            finalEndMs,
            extraChargePaise,
            overrideChargePaise !== null && overrideChargePaise !== undefined ? Number(overrideChargePaise) : null,
            overrideReason || null,
            pendingPaise,
            pendingNote || null,
            verifiedTick,
            sessionId
          );

          return db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        });

        const closed = tx();
        return { session: closed };
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post('/api/sessions/:id/tick', (req, res) => {
    const sessionId = Number(req.params.id);
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found.' });
    const nextTick = session.verified_tick ? 0 : 1;
    db.prepare('UPDATE sessions SET verified_tick = ? WHERE id = ?').run(nextTick, sessionId);
    res.json({ verified_tick: nextTick });
  });

  app.post('/api/sessions/:id/edit-payment', (req, res) => {
    const sessionId = Number(req.params.id);
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found.' });
    const cPaise = Math.max(0, Math.round(Number(req.body.cashPaise) || 0));
    const gPaise = Math.max(0, Math.round(Number(req.body.gpayPaise) || 0));
    const nowMs = nowFn();
    const tx = db.transaction(() => {
      db.prepare("UPDATE payments SET voided = 1, void_reason = 'Edited in Daily Ledger' WHERE session_id = ? AND voided = 0").run(sessionId);
      if (cPaise + gPaise > 0) {
        db.prepare(`
          INSERT INTO payments (session_id, customer_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
          VALUES (?, ?, ?, ?, ?, 'Edited in Daily Ledger', ?)
        `).run(sessionId, session.customer_id, cPaise, gPaise, cPaise + gPaise, nowMs);
      }
    });
    tx();
    res.json({ ok: true });
  });

  app.post('/api/sessions/:id/cancel', (req, res) => {
    const sessionId = Number(req.params.id);
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Cancellation reason is required.' });
    }
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found.' });

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE sessions SET status = 'cancelled', cancelled_reason = ?, pending_paise = 0, verified_tick = 0 WHERE id = ?
      `).run(String(reason).trim(), sessionId);
      db.prepare(`UPDATE payments SET voided = 1, void_reason = ? WHERE session_id = ?`).run(String(reason).trim(), sessionId);
      db.prepare(`UPDATE snack_sales SET voided = 1, void_reason = ? WHERE session_id = ?`).run(String(reason).trim(), sessionId);
    });
    tx();
    res.json({ ok: true });
  });

  // --- WALK-IN SNACKS ---
  app.post('/api/snacks/walkin', (req, res) => {
    try {
      return withIdempotency(req, res, () => {
        const { snackItemId, quantity = 1, customerName = 'Walk-in', cashPaise = 0, gpayPaise = 0 } = req.body;
        const snack = db.prepare('SELECT * FROM snack_items WHERE id = ? AND active = 1').get(Number(snackItemId));
        if (!snack) throw Object.assign(new Error('Snack item not found.'), { statusCode: 404 });
        const qty = Number(quantity);
        if (!Number.isInteger(qty) || qty < 1) {
          throw Object.assign(new Error('Quantity must be at least 1.'), { statusCode: 400 });
        }

        const nowMs = nowFn();
        const totalPaise = snack.price_paise * qty;
        const cPaise = Math.max(0, Math.round(Number(cashPaise) || 0));
        const gPaise = Math.max(0, Math.round(Number(gpayPaise) || 0));

        const tx = db.transaction(() => {
          const saleInfo = db.prepare(`
            INSERT INTO snack_sales (session_id, customer_name, snack_item_id, item_name, unit_price_paise, quantity, total_paise, created_at_ms)
            VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)
          `).run(customerName || 'Walk-in', snack.id, snack.name, snack.price_paise, qty, totalPaise, nowMs);

          db.prepare(`
            INSERT INTO payments (walkin_snack_sale_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(saleInfo.lastInsertRowid, cPaise, gPaise, cPaise + gPaise, `Walk-in snack: ${snack.name} x${qty}`, nowMs);

          return saleInfo.lastInsertRowid;
        });

        const saleId = tx();
        return { ok: true, saleId, totalPaise };
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // --- PENDING ---
  app.get('/api/pending', (req, res) => {
    const nowMs = nowFn();
    const rows = db.prepare(`
      SELECT id, date_key, serial_no, customer_id, customer_name, device_label,
             pending_paise, pending_note, end_time_ms, created_at_ms
      FROM sessions
      WHERE status = 'closed' AND pending_paise > 0
      ORDER BY created_at_ms ASC
    `).all().map((r) => ({
      ...r,
      ageHours: Math.floor((nowMs - (r.end_time_ms || r.created_at_ms)) / 3600000)
    }));
    res.json({ pending: rows });
  });

  app.post('/api/pending/:sessionId/pay', (req, res) => {
    try {
      return withIdempotency(req, res, () => {
        const sessionId = Number(req.params.sessionId);
        const { cashPaise = 0, gpayPaise = 0, note = 'Pending cleared' } = req.body;
        const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!session) throw Object.assign(new Error('Session not found.'), { statusCode: 404 });

        const cPaise = Math.max(0, Math.round(Number(cashPaise) || 0));
        const gPaise = Math.max(0, Math.round(Number(gpayPaise) || 0));
        if (cPaise + gPaise <= 0) {
          throw Object.assign(new Error('Payment amount must be greater than 0.'), { statusCode: 400 });
        }

        const nowMs = nowFn();
        const tx = db.transaction(() => {
          db.prepare(`
            INSERT INTO payments (session_id, customer_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(sessionId, session.customer_id, cPaise, gPaise, cPaise + gPaise, note, nowMs);

          const newPending = Math.max(0, session.pending_paise - (cPaise + gPaise));
          db.prepare(`
            UPDATE sessions SET pending_paise = ?, verified_tick = CASE WHEN ? = 0 THEN 1 ELSE verified_tick END WHERE id = ?
          `).run(newPending, newPending, sessionId);
          return newPending;
        });

        const remainingPendingPaise = tx();
        return { ok: true, remainingPendingPaise };
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // --- CUSTOMERS & MEMBERSHIPS ---
  app.get('/api/customers', (req, res) => {
    const q = (req.query.q || '').trim().toLowerCase();
    const customers = db.prepare(`
      SELECT * FROM customers WHERE archived = 0 ORDER BY name ASC
    `).all().filter((c) => !q || c.name.toLowerCase().includes(q) || (c.phone && c.phone.includes(q)));

    const enriched = customers.map((c) => {
      const pcMinutes = getCustomerBalanceMinutes(c.id, 'PC');
      const ps5Minutes = getCustomerBalanceMinutes(c.id, 'PS5');
      const spent = db.prepare(`
        SELECT COALESCE(SUM(total_paise), 0) AS total FROM payments WHERE customer_id = ? AND voided = 0
      `).get(c.id).total;
      const pending = db.prepare(`
        SELECT COALESCE(SUM(pending_paise), 0) AS total FROM sessions WHERE customer_id = ? AND status = 'closed'
      `).get(c.id).total;
      return {
        ...c,
        pcMinutes,
        ps5Minutes,
        totalMinutes: pcMinutes + ps5Minutes,
        totalSpentPaise: spent,
        pendingPaise: pending
      };
    });

    res.json({ customers: enriched });
  });

  app.post('/api/customers', (req, res) => {
    const { name, phone = null, notes = null, force = false } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Customer name is required.' });
    }
    const cleanName = String(name).trim();
    const cleanPhone = phone ? String(phone).trim() : null;

    if (!force) {
      const dup = db.prepare(`
        SELECT id, name, phone FROM customers
        WHERE archived = 0 AND (LOWER(name) = LOWER(?) OR (? IS NOT NULL AND phone = ?))
      `).get(cleanName, cleanPhone, cleanPhone);
      if (dup) {
        return res.status(409).json({
          warning: true,
          error: `Possible duplicate customer: ${dup.name}${dup.phone ? ` (${dup.phone})` : ''}.`
        });
      }
    }

    const info = db.prepare(`
      INSERT INTO customers (name, phone, notes, created_at_ms) VALUES (?, ?, ?, ?)
    `).run(cleanName, cleanPhone, notes || null, nowFn());

    res.status(201).json({ customer: db.prepare('SELECT * FROM customers WHERE id = ?').get(info.lastInsertRowid) });
  });

  app.get('/api/customers/:id', (req, res) => {
    const id = Number(req.params.id);
    const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });

    const packages = db.prepare(`
      SELECT cp.*, mp.name AS package_name
      FROM customer_packages cp
      LEFT JOIN membership_packages mp ON cp.package_id = mp.id
      WHERE cp.customer_id = ? AND cp.voided = 0
      ORDER BY cp.purchased_at_ms DESC
    `).all(id);

    const ledger = db.prepare(`
      SELECT * FROM balance_ledger WHERE customer_id = ? ORDER BY created_at_ms DESC LIMIT 50
    `).all(id);

    const visits = db.prepare(`
      SELECT * FROM sessions WHERE customer_id = ? ORDER BY start_time_ms DESC LIMIT 50
    `).all(id);

    res.json({
      customer,
      pcMinutes: getCustomerBalanceMinutes(id, 'PC'),
      ps5Minutes: getCustomerBalanceMinutes(id, 'PS5'),
      packages,
      ledger,
      visits
    });
  });

  app.post('/api/customers/:id/archive', (req, res) => {
    db.prepare('UPDATE customers SET archived = 1 WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/customers/:id/packages', (req, res) => {
    try {
      return withIdempotency(req, res, () => {
        const customerId = Number(req.params.id);
        const { packageId = null, customAmountPaise = 0, deviceType = 'PC', cashPaise = 0, gpayPaise = 0 } = req.body;
        const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
        if (!customer) throw Object.assign(new Error('Customer not found.'), { statusCode: 404 });

        let pkg = null;
        let minutes = 0;
        let pricePaise = 0;
        let pkgName = '';
        let resolvedDeviceType = deviceType;
        let resolvedGroupType = 'solo';

        if (packageId) {
          pkg = db.prepare('SELECT * FROM membership_packages WHERE id = ? AND active = 1').get(Number(packageId));
          if (!pkg) throw Object.assign(new Error('Membership package not found.'), { statusCode: 404 });
          minutes = pkg.minutes;
          pricePaise = pkg.price_paise;
          pkgName = pkg.name;
          resolvedDeviceType = pkg.device_type;
          resolvedGroupType = pkg.group_type;
        } else if (Number(customAmountPaise) > 0) {
          pricePaise = Math.round(Number(customAmountPaise));
          // ₹60 = 60 min (1 rupee = 1 min) for PC
          minutes = Math.round(pricePaise / 100);
          pkgName = `Custom Recharge (₹${(pricePaise / 100).toFixed(0)})`;
        } else {
          throw Object.assign(new Error('Provide packageId or customAmountPaise.'), { statusCode: 400 });
        }

        const nowMs = nowFn();
        const cPaise = Math.max(0, Math.round(Number(cashPaise) || 0));
        const gPaise = Math.max(0, Math.round(Number(gpayPaise) || 0));

        const tx = db.transaction(() => {
          const cpInfo = db.prepare(`
            INSERT INTO customer_packages (
              customer_id, package_id, device_type, group_type, total_minutes, remaining_minutes, price_paise, purchased_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(customerId, pkg ? pkg.id : null, resolvedDeviceType, resolvedGroupType, minutes, minutes, pricePaise, nowMs);

          const cpId = cpInfo.lastInsertRowid;

          db.prepare(`
            INSERT INTO balance_ledger (customer_id, customer_package_id, type, minutes, reason, created_at_ms)
            VALUES (?, ?, 'credit', ?, ?, ?)
          `).run(customerId, cpId, minutes, `Purchased ${pkgName}`, nowMs);

          if (cPaise + gPaise > 0) {
            db.prepare(`
              INSERT INTO payments (customer_id, customer_package_id, cash_paise, gpay_paise, total_paise, note, created_at_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(customerId, cpId, cPaise, gPaise, cPaise + gPaise, `Membership: ${pkgName}`, nowMs);
          }

          return cpId;
        });

        const customerPackageId = tx();
        return {
          ok: true,
          customerPackageId,
          pcMinutes: getCustomerBalanceMinutes(customerId, 'PC'),
          ps5Minutes: getCustomerBalanceMinutes(customerId, 'PS5')
        };
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // --- DAILY SUMMARY ---
  app.get('/api/daily', (req, res) => {
    const dateKey = req.query.date || getLocalDateKey(nowFn());
    const sessions = db.prepare(`
      SELECT * FROM sessions WHERE date_key = ? ORDER BY serial_no ASC
    `).all(dateKey);

    const dayStartMs = new Date(`${dateKey}T00:00:00`).getTime();
    const dayEndMs = dayStartMs + 86400000;

    let playTimeMinutes = 0;
    let gamingRevenuePaise = 0;
    let snackRevenuePaise = 0;
    let pendingTotalPaise = 0;

    const rows = sessions.map((s) => {
      const pays = db.prepare(`
        SELECT COALESCE(SUM(cash_paise), 0) AS cash, COALESCE(SUM(gpay_paise), 0) AS gpay
        FROM payments WHERE session_id = ? AND voided = 0
      `).get(s.id);
      const snacks = getSessionSnacksTotalPaise(s.id);
      const endMs = s.end_time_ms || (s.status === 'running' ? nowFn() : s.start_time_ms);
      const mins = s.status === 'cancelled' ? 0 : Math.max(0, Math.floor((endMs - s.start_time_ms) / 60000));
      const gRev = s.status === 'cancelled'
        ? 0
        : (s.override_charge_paise !== null ? s.override_charge_paise : s.gaming_charge_paise + s.extra_charge_paise);

      if (s.status !== 'cancelled') {
        playTimeMinutes += mins;
        gamingRevenuePaise += gRev;
        snackRevenuePaise += snacks;
        pendingTotalPaise += s.pending_paise;
      }

      return {
        ...s,
        elapsedMinutes: mins,
        cashPaise: pays.cash,
        gpayPaise: pays.gpay,
        snacksPaise: snacks,
        gamingRevenuePaise: gRev
      };
    });

    const walkinSnacks = db.prepare(`
      SELECT * FROM snack_sales WHERE session_id IS NULL AND voided = 0 AND created_at_ms >= ? AND created_at_ms < ?
    `).all(dayStartMs, dayEndMs);
    for (const w of walkinSnacks) {
      snackRevenuePaise += w.total_paise;
    }

    const payTotals = db.prepare(`
      SELECT COALESCE(SUM(cash_paise), 0) AS cash, COALESCE(SUM(gpay_paise), 0) AS gpay
      FROM payments WHERE voided = 0 AND created_at_ms >= ? AND created_at_ms < ?
    `).get(dayStartMs, dayEndMs);

    res.json({
      dateKey,
      rows,
      walkinSnacks,
      totals: {
        playTimeMinutes,
        gamingRevenuePaise,
        snackRevenuePaise,
        cashTotalPaise: payTotals.cash,
        gpayTotalPaise: payTotals.gpay,
        pendingTotalPaise
      }
    });
  });

  app.get('/api/daily/csv', (req, res) => {
    const dateKey = req.query.date || getLocalDateKey(nowFn());
    const sessions = db.prepare('SELECT * FROM sessions WHERE date_key = ? ORDER BY serial_no ASC').all(dateKey);
    const lines = ['Serial,Name,Start,Device,People,Member,Cash,GPay,Status,Tick'];
    for (const s of sessions) {
      const pays = db.prepare(`
        SELECT COALESCE(SUM(cash_paise), 0) AS cash, COALESCE(SUM(gpay_paise), 0) AS gpay
        FROM payments WHERE session_id = ? AND voided = 0
      `).get(s.id);
      const startStr = new Date(s.start_time_ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
      lines.push([
        s.serial_no,
        `"${s.customer_name.replace(/"/g, '""')}"`,
        startStr,
        `"${s.device_label}"`,
        s.people_count,
        s.is_member ? 'Member' : 'Non-member',
        (pays.cash / 100).toFixed(2),
        (pays.gpay / 100).toFixed(2),
        s.status,
        s.verified_tick ? 'TICKED' : ''
      ].join(','));
    }
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="ledger-${dateKey}.csv"`);
    res.send(lines.join('\n'));
  });

  // --- SETTINGS & PRICING ---
  app.get('/api/settings', (req, res) => {
    const settingsRows = db.prepare('SELECT * FROM settings').all();
    const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
    const slabs = db.prepare('SELECT * FROM pricing_slabs WHERE active = 1 ORDER BY device_type, group_type, minutes').all();
    const packages = db.prepare('SELECT * FROM membership_packages WHERE active = 1 ORDER BY device_type, hours, expected_people').all();
    const snacks = db.prepare('SELECT * FROM snack_items WHERE active = 1 ORDER BY name ASC').all();
    res.json({ settings, slabs, packages, snacks });
  });

  app.put('/api/settings/general', (req, res) => {
    const allowed = ['pc_count', 'ps5_count', 'gta_vi_billing_mode'];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, String(req.body[k]));
      }
    }
    res.json({ ok: true });
  });

  app.put('/api/settings/slabs/:id', (req, res) => {
    const id = Number(req.params.id);
    const { label, minutes, pricePaise, needsConfirmation, active } = req.body;
    const existing = db.prepare('SELECT * FROM pricing_slabs WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Slab not found.' });

    db.prepare(`
      UPDATE pricing_slabs
      SET label = COALESCE(?, label),
          minutes = COALESCE(?, minutes),
          price_paise = COALESCE(?, price_paise),
          needs_confirmation = COALESCE(?, needs_confirmation),
          active = COALESCE(?, active)
      WHERE id = ?
    `).run(
      label ?? null,
      minutes !== undefined ? Number(minutes) : null,
      pricePaise !== undefined ? Number(pricePaise) : null,
      needsConfirmation !== undefined ? (needsConfirmation ? 1 : 0) : null,
      active !== undefined ? (active ? 1 : 0) : null,
      id
    );
    res.json({ ok: true });
  });

  app.post('/api/settings/slabs', (req, res) => {
    const { deviceType, groupType, gameTag = null, label, minutes, pricePaise, isPerPerson = false } = req.body;
    const info = db.prepare(`
      INSERT INTO pricing_slabs (device_type, group_type, game_tag, label, minutes, price_paise, is_per_person, needs_confirmation)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `).run(deviceType, groupType, gameTag || null, label, Number(minutes), Number(pricePaise), isPerPerson ? 1 : 0);
    res.status(201).json({ id: info.lastInsertRowid });
  });

  app.put('/api/settings/packages/:id', (req, res) => {
    const id = Number(req.params.id);
    const { name, hours, pricePaise, needsConfirmation, active } = req.body;
    const h = hours !== undefined ? Number(hours) : null;
    db.prepare(`
      UPDATE membership_packages
      SET name = COALESCE(?, name),
          hours = COALESCE(?, hours),
          minutes = COALESCE(?, minutes),
          price_paise = COALESCE(?, price_paise),
          needs_confirmation = COALESCE(?, needs_confirmation),
          active = COALESCE(?, active)
      WHERE id = ?
    `).run(
      name ?? null,
      h,
      h !== null ? h * 60 : null,
      pricePaise !== undefined ? Number(pricePaise) : null,
      needsConfirmation !== undefined ? (needsConfirmation ? 1 : 0) : null,
      active !== undefined ? (active ? 1 : 0) : null,
      id
    );
    res.json({ ok: true });
  });

  app.post('/api/settings/snacks', (req, res) => {
    const { name, pricePaise } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Snack name required.' });
    const p = Number(pricePaise);
    if (!Number.isFinite(p) || p < 0) return res.status(400).json({ error: 'Valid price required.' });
    const info = db.prepare('INSERT INTO snack_items (name, price_paise) VALUES (?, ?)').run(String(name).trim(), Math.round(p));
    res.status(201).json({ id: info.lastInsertRowid });
  });

  app.put('/api/settings/snacks/:id', (req, res) => {
    const id = Number(req.params.id);
    const { name, pricePaise, active } = req.body;
    db.prepare(`
      UPDATE snack_items
      SET name = COALESCE(?, name),
          price_paise = COALESCE(?, price_paise),
          active = COALESCE(?, active)
      WHERE id = ?
    `).run(name ?? null, pricePaise !== undefined ? Math.round(Number(pricePaise)) : null, active !== undefined ? (active ? 1 : 0) : null, id);
    res.json({ ok: true });
  });

  // --- BACKUP & RESTORE ---
  app.get('/api/backup', (req, res) => {
    if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) {
      return res.status(400).json({ error: 'Backup not available for in-memory database.' });
    }
    res.download(dbPath, `gaming-cafe-ledger-${getLocalDateKey(nowFn())}.db`);
  });

  app.post('/api/restore', (req, res) => {
    const { base64Db } = req.body;
    if (!base64Db || !dbPath || dbPath === ':memory:') {
      return res.status(400).json({ error: 'Invalid restore request.' });
    }
    const buf = Buffer.from(base64Db, 'base64');
    if (buf.slice(0, 15).toString('utf8') !== 'SQLite format 3') {
      return res.status(400).json({ error: 'Uploaded file is not a valid SQLite database.' });
    }
    fs.writeFileSync(dbPath, buf);
    res.json({ ok: true, message: 'Database restored. Please restart the server.' });
  });

  // --- BOOKINGS & QR ---
  app.get('/api/qr', async (req, res) => {
    const targetUrl = req.query.url || `${req.protocol}://${req.get('host')}/book`;
    try {
      const svg = await QRCode.toString(String(targetUrl), { type: 'svg', margin: 2, width: 180 });
      res.setHeader('Content-Type', 'image/svg+xml');
      res.send(svg);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/book', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'book.html'));
  });

  app.get('/api/availability', (req, res) => {
    const nowMs = nowFn();
    const running = db.prepare("SELECT * FROM sessions WHERE status = 'running'").all()
      .map((s) => {
        const live = computeSessionLiveState(s, nowMs);
        return {
          device_label: s.device_label,
          is_member: !!s.is_member,
          remainingMinutes: live.remainingMinutes
        };
      });
    res.json({ running });
  });

  app.get('/api/bookings', (req, res) => {
    const bookings = db.prepare('SELECT * FROM bookings ORDER BY created_at_ms DESC LIMIT 100').all();
    const pendingCount = db.prepare("SELECT COUNT(*) AS c FROM bookings WHERE status = 'pending'").get().c;
    let lanIp = null;
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (net.family === 'IPv4' && !net.internal) {
          lanIp = net.address;
          break;
        }
      }
      if (lanIp) break;
    }
    const port = req.get('host').split(':')[1] || '3005';
    const lanUrl = lanIp ? `http://${lanIp}:${port}/book` : `${req.protocol}://${req.get('host')}/book`;
    res.json({ bookings, pendingCount, lanUrl });
  });

  app.post('/api/bookings', (req, res) => {
    const { customerName, phone = null, deviceType, peopleCount = 1, gameTag = null, slotTime } = req.body;
    if (!customerName || !String(customerName).trim()) {
      return res.status(400).json({ error: 'Name is required.' });
    }
    if (!['PC', 'PS5'].includes(deviceType)) {
      return res.status(400).json({ error: 'Device type must be PC or PS5.' });
    }
    if (!slotTime || !String(slotTime).trim()) {
      return res.status(400).json({ error: 'Slot time is required.' });
    }
    const info = db.prepare(`
      INSERT INTO bookings (customer_name, phone, device_type, people_count, game_tag, slot_time, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(String(customerName).trim(), phone ? String(phone).trim() : null, deviceType, Number(peopleCount) || 1, gameTag || null, String(slotTime).trim(), nowFn());
    res.status(201).json({ id: info.lastInsertRowid });
  });

  app.post('/api/bookings/:id/status', (req, res) => {
    const id = Number(req.params.id);
    const { status, statusNote = null } = req.body;
    if (!['pending', 'confirmed', 'occupied'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    db.prepare('UPDATE bookings SET status = ?, status_note = ? WHERE id = ?').run(status, statusNote || null, id);
    res.json({ ok: true });
  });

  return app;
}

module.exports = { createApp, getLocalDateKey };
