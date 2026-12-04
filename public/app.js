const state = {
  board: null,
  settingsData: null,
  customers: [],
  serverOffsetMs: 0,
  restartNoticeDismissed: false
};

function fmtPaise(p) {
  const neg = p < 0;
  const abs = Math.abs(Math.round(p || 0));
  return `${neg ? '-' : ''}₹${(abs / 100).toFixed(2)}`;
}

function fmtMins(m) {
  const mins = Math.max(0, Math.round(m || 0));
  const h = Math.floor(mins / 60);
  const r = mins % 60;
  if (h > 0 && r > 0) return `${h} hr ${r} min`;
  if (h > 0) return `${h} hr`;
  return `${r} min`;
}

function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function newRequestId() {
  return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function openModal(title, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
}

document.getElementById('modal-close').addEventListener('click', closeModal);

// Tab switching
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'board') loadBoard();
    if (btn.dataset.tab === 'pending') loadPending();
    if (btn.dataset.tab === 'bookings') loadBookings();
    if (btn.dataset.tab === 'daily') loadDaily();
    if (btn.dataset.tab === 'customers') loadCustomers();
    if (btn.dataset.tab === 'settings') loadSettings();
  });
});

async function loadBoard() {
  const data = await api('/api/board');
  state.board = data;
  state.serverOffsetMs = data.serverNowMs - Date.now();

  document.getElementById('stat-cash').textContent = fmtPaise(data.todayCashPaise);
  document.getElementById('stat-gpay').textContent = fmtPaise(data.todayGpayPaise);
  document.getElementById('stat-pending').textContent = fmtPaise(data.totalPendingPaise);

  const checklist = document.getElementById('setup-checklist');
  const items = [];
  if (data.snackMenuEmpty) items.push('Add your snack menu items in Settings.');
  if (data.unconfirmedPricingCount > 0) items.push(`${data.unconfirmedPricingCount} pricing item(s) marked (?) need confirmation in Settings.`);
  if (items.length) {
    checklist.innerHTML = `<strong>Setup Checklist:</strong> ${items.join(' • ')}`;
    checklist.classList.remove('hidden');
  } else {
    checklist.classList.add('hidden');
  }

  const notice = document.getElementById('restart-notice');
  if (!state.restartNoticeDismissed && data.running.length > 0 && !sessionStorage.getItem('seenRunningNotice')) {
    sessionStorage.setItem('seenRunningNotice', '1');
    notice.innerHTML = `
      <strong>Running sessions resumed:</strong> ${data.running.map((s) => `${s.customer_name} (${s.device_label})`).join(', ')}
      <button class="btn btn-sm" onclick="this.parentElement.classList.add('hidden')">Dismiss</button>
    `;
    notice.classList.remove('hidden');
  }

  renderBoardCards();
}

function renderBoardCards() {
  if (!state.board) return;
  const nowMs = Date.now() + state.serverOffsetMs;
  const grid = document.getElementById('board-grid');

  if (!state.board.running.length) {
    grid.innerHTML = '<div class="stat-card">No active sessions. Click <strong>+ New Entry</strong> to start one.</div>';
    return;
  }

  const alerts = [];
  grid.innerHTML = state.board.running.map((s) => {
    const elapsed = Math.max(0, Math.floor((nowMs - s.start_time_ms) / 60000));
    let rem = null;
    if (s.is_member) rem = Math.max(0, s.memberBalanceMinutes - elapsed);
    else if (s.bought_minutes > 0) rem = Math.max(0, s.bought_minutes - elapsed);

    if (rem !== null && rem <= 5 && rem > 0 && !s.alert_5m_fired) {
      alerts.push({ id: s.id, type: '5m', text: `${s.customer_name} (${s.device_label}): 5 minutes remaining!` });
    }
    if (rem !== null && rem <= 0 && !s.alert_0m_fired) {
      alerts.push({ id: s.id, type: '0m', text: `${s.customer_name} (${s.device_label}): ${s.is_member ? 'Membership hours finished!' : 'Prepaid time finished!'}` });
    }

    const warnClass = rem !== null ? (rem <= 0 ? 'warn-0m' : rem <= 5 ? 'warn-5m' : '') : '';
    return `
      <div class="session-card ${warnClass}">
        <div class="card-top">
          <div>
            <div class="card-title">${s.customer_name}</div>
            <div>${s.device_label} • ${s.people_count} ${s.people_count === 1 ? 'person' : 'people'}</div>
          </div>
          <span class="badge ${s.is_member ? 'member' : ''}">${s.is_member ? 'Member' : 'Non-member'}</span>
        </div>
        <div class="card-meta">
          <div>Start: <strong>${fmtTime(s.start_time_ms)}</strong></div>
          <div>Elapsed: <strong>${fmtMins(elapsed)}</strong></div>
          <div>Remaining: <strong>${rem !== null ? fmtMins(rem) : 'Open'}</strong></div>
          <div>Snacks: <strong>${fmtPaise(s.snacksTotalPaise)}</strong></div>
          <div>Running Total: <strong>${fmtPaise(s.runningTotalPaise)}</strong></div>
          <div>Paid: <strong>${fmtPaise(s.paidSoFarPaise)}</strong></div>
        </div>
        <div class="card-actions">
          <button class="btn btn-sm primary" onclick="openAddTimeModal(${s.id})">+ Time</button>
          <button class="btn btn-sm" onclick="openAddSnackModal(${s.id})">+ Snack</button>
          <button class="btn btn-sm success" onclick="openCheckoutModal(${s.id})">Checkout</button>
          <button class="btn btn-sm danger" onclick="cancelSession(${s.id})">Cancel</button>
        </div>
      </div>
    `;
  }).join('');

  const alertBanner = document.getElementById('alert-banner');
  if (alerts.length) {
    alertBanner.innerHTML = alerts.map((a) => `
      <div class="row-gap" style="justify-content:space-between;margin-bottom:4px;">
        <span>⚠️ ${a.text}</span>
        <button class="btn btn-sm" onclick="ackAlert(${a.id}, '${a.type}')">Dismiss</button>
      </div>
    `).join('');
    alertBanner.classList.remove('hidden');
  } else {
    alertBanner.classList.add('hidden');
  }
}

window.ackAlert = async (sessionId, type) => {
  await api(`/api/sessions/${sessionId}/alert-ack`, { method: 'POST', body: JSON.stringify({ type }) });
  await loadBoard();
};

// New Entry Modal
document.getElementById('btn-new-entry').addEventListener('click', async () => {
  const [custData, setData] = await Promise.all([api('/api/customers'), api('/api/settings')]);
  state.customers = custData.customers;
  state.settingsData = setData;

  const pcCount = Number(setData.settings.pc_count || 10);
  const pcCheckboxes = Array.from({ length: pcCount }, (_, i) =>
    `<label style="display:inline-flex;align-items:center;gap:4px;margin-right:8px;cursor:pointer;"><input type="checkbox" name="ne-pc-chk" value="PC ${i + 1}" ${i === 0 ? 'checked' : ''}> PC ${i + 1}</label>`
  ).join('');

  openModal('New Session Entry', `
    <form id="form-new-entry">
      <div class="form-group">
        <label>Customer / Group Name</label>
        <input id="ne-name" list="cust-datalist" required placeholder="Type name...">
        <datalist id="cust-datalist">
          ${custData.customers.map((c) => `<option value="${c.name}">`).join('')}
        </datalist>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Device Type</label>
          <select id="ne-device-type">
            <option value="PC">PC</option>
            <option value="PS5">PS5</option>
          </select>
        </div>
        <div class="form-group">
          <label>People</label>
          <input id="ne-people" type="number" min="1" value="1" required>
        </div>
      </div>
      <div class="form-group" id="ne-pc-group">
        <label>Select PC(s) — pick multiple for a group</label>
        <div style="display:flex;flex-wrap:wrap;gap:6px;padding:8px;background:#070709;border:1px solid var(--border-subtle);border-radius:8px;">
          ${pcCheckboxes}
        </div>
      </div>
      <div class="form-group hidden" id="ne-ps5-group">
        <label>Select PS5</label>
        <select id="ne-ps5-select">
          <option value="PS5 1">PS5 1</option>
          <option value="PS5 2">PS5 2</option>
        </select>
      </div>
      <div class="form-group hidden" id="ne-players-group">
        <label>Players & Games</label>
        <div id="ne-players-list" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Type</label>
          <select id="ne-member">
            <option value="0">Non-member</option>
            <option value="1">Member</option>
          </select>
        </div>
        <div class="form-group">
          <label>Game</label>
          <select id="ne-game"></select>
        </div>
      </div>
      <div id="ne-nonmember-time" class="form-group">
        <label>Initial Time (Non-member)</label>
        <select id="ne-init-slab">
          <option value="">None (open timer)</option>
        </select>
        <input id="ne-init-amount" type="number" min="0" step="1" placeholder="Or enter custom ₹ amount (e.g. 120)" style="margin-top:6px;">
      </div>
      <div id="ne-member-pkg" class="form-group hidden">
        <label>Add Recharge Package (optional)</label>
        <select id="ne-pkg-id">
          <option value="">Use existing balance</option>
        </select>
        <div style="margin-top:8px;">
          <label>Or Custom Recharge Amount (₹60 = 1 hr)</label>
          <div class="row-gap">
            <input id="ne-custom-recharge" type="number" min="0" step="10" placeholder="e.g. 120 or 180" style="flex:1;">
            <span id="ne-custom-preview" class="badge member"></span>
          </div>
        </div>
      </div>
      <button type="submit" class="btn primary">Start Session</button>
    </form>
  `);

  function updateNewEntryOptions() {
    const devType = document.getElementById('ne-device-type').value;
    document.getElementById('ne-pc-group').classList.toggle('hidden', devType === 'PS5');
    document.getElementById('ne-ps5-group').classList.toggle('hidden', devType !== 'PS5');

    const gameSelect = document.getElementById('ne-game');
    const prevGame = gameSelect.value;
    const games = devType === 'PS5'
      ? [
          { v: '', l: 'Standard' },
          { v: 'GTA_VI', l: 'GTA VI (?)' },
          { v: 'WWE', l: 'WWE' },
          { v: 'GOD_OF_WAR', l: 'God of War' },
          { v: 'MORTAL_KOMBAT', l: 'Mortal Kombat' }
        ]
      : [
          { v: '', l: 'Standard' },
          { v: 'VALORANT', l: 'Valorant' },
          { v: 'ROBLOX', l: 'Roblox' },
          { v: 'GTA_V', l: 'GTA V' }
        ];
    gameSelect.innerHTML = games.map((g) => `<option value="${g.v}">${g.l}</option>`).join('');
    if (games.some((g) => g.v === prevGame)) gameSelect.value = prevGame;

    const ppl = Math.max(1, Number(document.getElementById('ne-people').value || 1));
    const playersGroup = document.getElementById('ne-players-group');
    const playersList = document.getElementById('ne-players-list');
    if (ppl > 1) {
      playersGroup.classList.remove('hidden');
      playersList.innerHTML = Array.from({ length: ppl }, (_, idx) => `
        <div class="form-row" style="gap:6px;">
          <input class="ne-player-name" placeholder="Player ${idx + 1} name" value="Player ${idx + 1}">
          <select class="ne-player-game">${games.map((g) => `<option value="${g.l}">${g.l}</option>`).join('')}</select>
        </div>
      `).join('');
    } else {
      playersGroup.classList.add('hidden');
      playersList.innerHTML = '';
    }

    const gameTag = gameSelect.value || null;
    const groupType = devType === 'PS5' && ppl >= 2 ? 'duo_plus' : 'solo';
    const slabs = setData.slabs.filter((sl) =>
      sl.device_type === devType && (gameTag === 'GTA_VI' ? sl.game_tag === 'GTA_VI' : (sl.group_type === groupType && !sl.game_tag))
    );

    const slabSelect = document.getElementById('ne-init-slab');
    slabSelect.innerHTML = '<option value="">None (open timer)</option>' + slabs.map((sl) => {
      const price = sl.is_per_person ? sl.price_paise * ppl : sl.price_paise;
      return `<option value="${sl.id}">${sl.label} (${fmtPaise(price)})</option>`;
    }).join('');

    const pkgSelect = document.getElementById('ne-pkg-id');
    const matchingPkgs = setData.packages.filter((p) => p.device_type === devType);
    pkgSelect.innerHTML = '<option value="">Use existing balance</option>' +
      matchingPkgs.map((p) => `<option value="${p.id}">${p.name} — ${fmtPaise(p.price_paise)}</option>`).join('');

    enforcePcLimit();
  }

  function enforcePcLimit() {
    const ppl = Math.max(1, Number(document.getElementById('ne-people').value || 1));
    const boxes = Array.from(document.querySelectorAll('input[name="ne-pc-chk"]'));
    let checked = boxes.filter((b) => b.checked);
    if (checked.length > ppl) {
      checked.slice(ppl).forEach((b) => { b.checked = false; });
      checked = boxes.filter((b) => b.checked);
    }
    boxes.forEach((b) => {
      b.disabled = !b.checked && checked.length >= ppl;
    });
  }

  document.querySelectorAll('input[name="ne-pc-chk"]').forEach((b) => {
    b.addEventListener('change', enforcePcLimit);
  });

  document.getElementById('ne-custom-recharge').addEventListener('input', (e) => {
    const rs = Number(e.target.value || 0);
    document.getElementById('ne-custom-preview').textContent = rs > 0 ? `= ${fmtMins(Math.round(rs))}` : '';
  });

  updateNewEntryOptions();
  document.getElementById('ne-device-type').addEventListener('change', updateNewEntryOptions);
  document.getElementById('ne-people').addEventListener('input', updateNewEntryOptions);
  document.getElementById('ne-game').addEventListener('change', updateNewEntryOptions);

  document.getElementById('ne-member').addEventListener('change', (e) => {
    const isMem = e.target.value === '1';
    document.getElementById('ne-nonmember-time').classList.toggle('hidden', isMem);
    document.getElementById('ne-member-pkg').classList.toggle('hidden', !isMem);
  });

  document.getElementById('form-new-entry').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const devType = document.getElementById('ne-device-type').value;
      const ppl = Math.max(1, Number(document.getElementById('ne-people').value || 1));
      let deviceLabel = document.getElementById('ne-ps5-select').value || 'PS5 1';
      if (devType === 'PC') {
        const checked = Array.from(document.querySelectorAll('input[name="ne-pc-chk"]:checked')).map((c) => c.value);
        if (checked.length !== ppl) {
          alert(`Please select exactly ${ppl} PC(s) for ${ppl} people.`);
          btn.disabled = false;
          return;
        }
        deviceLabel = checked.join(', ');
      }
      const isMember = document.getElementById('ne-member').value === '1';
      const playerNames = Array.from(document.querySelectorAll('.ne-player-name')).map((el) => el.value.trim());
      const playerGames = Array.from(document.querySelectorAll('.ne-player-game')).map((el) => el.value);
      const players = playerNames.length
        ? playerNames.map((name, i) => ({ name: name || `Player ${i + 1}`, game: playerGames[i] || 'Standard' }))
        : null;

      const created = await api('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          customerName: document.getElementById('ne-name').value,
          deviceType: devType,
          deviceLabel,
          peopleCount: Number(document.getElementById('ne-people').value),
          isMember,
          gameTag: document.getElementById('ne-game').value || null,
          players
        })
      });
      if (!isMember) {
        const initSlabId = document.getElementById('ne-init-slab').value;
        const initAmtRs = Number(document.getElementById('ne-init-amount').value || 0);
        if (initSlabId) {
          await api(`/api/sessions/${created.session.id}/add-time`, {
            method: 'POST',
            body: JSON.stringify({ slabId: Number(initSlabId), requestId: newRequestId() })
          });
        } else if (initAmtRs > 0) {
          await api(`/api/sessions/${created.session.id}/add-time`, {
            method: 'POST',
            body: JSON.stringify({ amountPaise: Math.round(initAmtRs * 100), requestId: newRequestId() })
          });
        }
      } else {
        const pkgId = document.getElementById('ne-pkg-id').value;
        const customRs = Number(document.getElementById('ne-custom-recharge').value || 0);
        if (pkgId && created.session.customer_id) {
          await api(`/api/customers/${created.session.customer_id}/packages`, {
            method: 'POST',
            body: JSON.stringify({ packageId: Number(pkgId), requestId: newRequestId() })
          });
        } else if (customRs > 0 && created.session.customer_id) {
          await api(`/api/customers/${created.session.customer_id}/packages`, {
            method: 'POST',
            body: JSON.stringify({
              customAmountPaise: Math.round(customRs * 100),
              deviceType: devType,
              requestId: newRequestId()
            })
          });
        }
      }
      closeModal();
      loadBoard();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });
});

// Add Time Modal
window.openAddTimeModal = async (sessionId) => {
  const s = state.board.running.find((x) => x.id === sessionId);
  if (!state.settingsData) state.settingsData = await api('/api/settings');
  const groupType = s.device_type === 'PS5' && s.people_count >= 2 ? 'duo_plus' : 'solo';
  const slabs = state.settingsData.slabs.filter((sl) =>
    sl.device_type === s.device_type && (s.game_tag ? sl.game_tag === s.game_tag : (sl.group_type === groupType && !sl.game_tag))
  );

  openModal(`Add Time — ${s.customer_name}`, `
    <div class="form-group">
      <label>Pick a Slab</label>
      <div class="row-gap">
        ${slabs.map((sl) => {
          const price = sl.is_per_person ? sl.price_paise * s.people_count : sl.price_paise;
          return `<button type="button" class="btn slab-btn" data-slab="${sl.id}">${sl.label} (${fmtPaise(price)})</button>`;
        }).join('')}
      </div>
    </div>
    <hr>
    <form id="form-add-time-amt">
      <div class="form-group">
        <label>Or Enter Exact Amount (₹)</label>
        <input id="at-amount" type="number" step="1" min="1" placeholder="e.g. 100 or 240">
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Upfront Cash (₹)</label>
          <input id="at-cash" type="number" step="0.01" min="0" value="0">
        </div>
        <div class="form-group">
          <label>Upfront GPay (₹)</label>
          <input id="at-gpay" type="number" step="0.01" min="0" value="0">
        </div>
      </div>
      <button type="submit" class="btn primary">Add by Amount</button>
    </form>
  `);

  document.querySelectorAll('.slab-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const cashPaise = Math.round(Number(document.getElementById('at-cash').value || 0) * 100);
        const gpayPaise = Math.round(Number(document.getElementById('at-gpay').value || 0) * 100);
        const res = await api(`/api/sessions/${sessionId}/add-time`, {
          method: 'POST',
          body: JSON.stringify({ slabId: Number(b.dataset.slab), cashPaise, gpayPaise, requestId: newRequestId() })
        });
        showToast(`${s.customer_name}: ${fmtMins(res.minutesAdded)} added.`);
        closeModal();
        loadBoard();
      } catch (err) {
        alert(err.message);
        b.disabled = false;
      }
    });
  });

  document.getElementById('form-add-time-amt').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const amountPaise = Math.round(Number(document.getElementById('at-amount').value || 0) * 100);
      const cashPaise = Math.round(Number(document.getElementById('at-cash').value || 0) * 100);
      const gpayPaise = Math.round(Number(document.getElementById('at-gpay').value || 0) * 100);
      const res = await api(`/api/sessions/${sessionId}/add-time`, {
        method: 'POST',
        body: JSON.stringify({ amountPaise, cashPaise, gpayPaise, requestId: newRequestId() })
      });
      showToast(`${s.customer_name}: ${fmtMins(res.minutesAdded)} added.`);
      closeModal();
      loadBoard();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });
};

// Add Snack Modal
window.openAddSnackModal = async (sessionId) => {
  if (!state.settingsData) state.settingsData = await api('/api/settings');
  const snacks = state.settingsData.snacks;
  if (!snacks.length) {
    alert('Snack menu is empty. Add snacks in Settings first.');
    return;
  }
  const s = state.board && state.board.running.find((x) => x.id === sessionId);
  let playerOpts = '<option value="">Shared / Main</option>';
  if (s && s.players_json) {
    try {
      const players = JSON.parse(s.players_json);
      playerOpts += players.map((p) => `<option value="${p.name}">${p.name} (${p.game})</option>`).join('');
    } catch (_) {}
  } else if (s && s.people_count > 1) {
    playerOpts += Array.from({ length: s.people_count }, (_, i) => `<option value="Player ${i + 1}">Player ${i + 1}</option>`).join('');
  }
  openModal('Add Snack', `
    <form id="form-add-snack">
      <div class="form-group">
        <label>Snack</label>
        <select id="sn-item">${snacks.map((sn) => `<option value="${sn.id}">${sn.name} (${fmtPaise(sn.price_paise)})</option>`).join('')}</select>
      </div>
      <div class="form-group">
        <label>Quantity</label>
        <input id="sn-qty" type="number" min="1" value="1" required>
      </div>
      <div class="form-group">
        <label>Taken by</label>
        <select id="sn-taken-by">${playerOpts}</select>
      </div>
      <button type="submit" class="btn primary">Add Snack</button>
    </form>
  `);
  document.getElementById('form-add-snack').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api(`/api/sessions/${sessionId}/snacks`, {
      method: 'POST',
      body: JSON.stringify({
        snackItemId: Number(document.getElementById('sn-item').value),
        quantity: Number(document.getElementById('sn-qty').value),
        takenBy: document.getElementById('sn-taken-by').value || null
      })
    });
    closeModal();
    loadBoard();
  });
};

// Walk-in Snack
document.getElementById('btn-walkin-snack').addEventListener('click', async () => {
  if (!state.settingsData) state.settingsData = await api('/api/settings');
  const snacks = state.settingsData.snacks;
  if (!snacks.length) {
    alert('Snack menu is empty. Add snacks in Settings first.');
    return;
  }
  openModal('Walk-in Snack Sale', `
    <form id="form-walkin-snack">
      <div class="form-group">
        <label>Snack</label>
        <select id="ws-item">${snacks.map((sn) => `<option value="${sn.id}">${sn.name} (${fmtPaise(sn.price_paise)})</option>`).join('')}</select>
      </div>
      <div class="form-group">
        <label>Quantity</label>
        <input id="ws-qty" type="number" min="1" value="1" required>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Cash (₹)</label><input id="ws-cash" type="number" step="0.01" min="0" value="0"></div>
        <div class="form-group"><label>GPay (₹)</label><input id="ws-gpay" type="number" step="0.01" min="0" value="0"></div>
      </div>
      <button type="submit" class="btn primary">Record Sale</button>
    </form>
  `);
  document.getElementById('form-walkin-snack').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api('/api/snacks/walkin', {
        method: 'POST',
        body: JSON.stringify({
          snackItemId: Number(document.getElementById('ws-item').value),
          quantity: Number(document.getElementById('ws-qty').value),
          cashPaise: Math.round(Number(document.getElementById('ws-cash').value || 0) * 100),
          gpayPaise: Math.round(Number(document.getElementById('ws-gpay').value || 0) * 100),
          requestId: newRequestId()
        })
      });
      closeModal();
      loadBoard();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });
});

// Checkout Modal
window.openCheckoutModal = async (sessionId) => {
  const prev = await api(`/api/sessions/${sessionId}/checkout-preview`);
  const reqId = newRequestId();
  openModal('Checkout', `
    <div class="form-group">
      <div>Time Played: <strong>${fmtMins(prev.elapsedMinutes)}</strong></div>
      <div>Time Added / Bought: <strong>${fmtMins(prev.boughtMinutes)}</strong></div>
      ${prev.memberBalanceMinutes > 0 ? `<div>Member Balance: <strong>${fmtMins(prev.memberBalanceMinutes)}</strong></div>` : ''}
      <div>Gaming Charge: <strong>${fmtPaise(prev.gamingTotalPaise)}</strong></div>
      ${prev.extraMinutes > 0 ? `<div class="badge confirm">Extra ${fmtMins(prev.extraMinutes)}: ${prev.extraCalc.breakdown.map((b) => `${b.count}x ${b.label}`).join(' + ')}</div>` : ''}
      <div>Snacks: <strong>${fmtPaise(prev.snacksTotalPaise)}</strong>${prev.snacks.length ? ` (${prev.snacks.map((sn) => `${sn.item_name} x${sn.quantity}${sn.taken_by ? ` [${sn.taken_by}]` : ''}`).join(', ')})` : ''}</div>
      <div>Already Paid: <strong>${fmtPaise(prev.paidSoFarPaise)}</strong></div>
      <div>Amount Due: <strong style="font-size:1.2rem;">${fmtPaise(prev.amountDuePaise)}</strong></div>
    </div>
    <form id="form-checkout">
      <div class="form-row">
        <div class="form-group">
          <label>Cash (₹)</label>
          <input id="co-cash" type="number" step="0.01" min="0" value="${(prev.amountDuePaise / 100).toFixed(2)}">
        </div>
        <div class="form-group">
          <label>GPay (₹)</label>
          <input id="co-gpay" type="number" step="0.01" min="0" value="0">
        </div>
      </div>
      <div class="form-group">
        <label>Pending Note (if unpaid)</label>
        <input id="co-note" placeholder="e.g. ₹100 pending">
      </div>
      <button type="submit" class="btn success">Confirm Checkout</button>
    </form>
  `);

  document.getElementById('form-checkout').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!confirm('Confirm checkout and stop timer?')) return;
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api(`/api/sessions/${sessionId}/checkout`, {
        method: 'POST',
        body: JSON.stringify({
          cashPaise: Math.round(Number(document.getElementById('co-cash').value || 0) * 100),
          gpayPaise: Math.round(Number(document.getElementById('co-gpay').value || 0) * 100),
          pendingNote: document.getElementById('co-note').value || null,
          requestId: reqId
        })
      });
      closeModal();
      loadBoard();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });
};

window.cancelSession = async (sessionId) => {
  const reason = prompt('Reason for cancelling this entry:');
  if (!reason) return;
  await api(`/api/sessions/${sessionId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
  loadBoard();
};

// Pending
async function loadPending() {
  const data = await api('/api/pending');
  const el = document.getElementById('pending-list');
  if (!data.pending.length) {
    el.innerHTML = '<div style="padding:16px;">No pending balances.</div>';
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Name</th><th>Device</th><th>Pending</th><th>Age</th><th>Note</th><th>Action</th></tr></thead>
    <tbody>
      ${data.pending.map((p) => `
        <tr>
          <td>${p.customer_name}</td>
          <td>${p.device_label}</td>
          <td><strong>${fmtPaise(p.pending_paise)}</strong></td>
          <td>${p.ageHours}h</td>
          <td>${p.pending_note || ''}</td>
          <td><button class="btn btn-sm success" onclick="payPending(${p.id}, ${p.pending_paise})">Record Payment</button></td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;
}

window.payPending = async (sessionId, pendingPaise) => {
  const cash = prompt(`Cash amount in ₹ (Total pending ${fmtPaise(pendingPaise)}):`, (pendingPaise / 100).toFixed(2));
  if (cash === null) return;
  const gpay = prompt('GPay amount in ₹:', '0');
  if (gpay === null) return;
  await api(`/api/pending/${sessionId}/pay`, {
    method: 'POST',
    body: JSON.stringify({
      cashPaise: Math.round(Number(cash || 0) * 100),
      gpayPaise: Math.round(Number(gpay || 0) * 100),
      requestId: newRequestId()
    })
  });
  loadPending();
  loadBoard();
};

// Daily Ledger
async function loadDaily() {
  const dateInput = document.getElementById('daily-date');
  if (!dateInput.value) dateInput.value = new Date().toISOString().slice(0, 10);
  const data = await api(`/api/daily?date=${dateInput.value}`);
  const t = data.totals;
  document.getElementById('daily-totals').innerHTML = `
    <div class="stat-card"><div class="stat-label">Play Time</div><div class="stat-value">${fmtMins(t.playTimeMinutes)}</div></div>
    <div class="stat-card"><div class="stat-label">Gaming Revenue</div><div class="stat-value">${fmtPaise(t.gamingRevenuePaise)}</div></div>
    <div class="stat-card"><div class="stat-label">Snack Revenue</div><div class="stat-value">${fmtPaise(t.snackRevenuePaise)}</div></div>
    <div class="stat-card"><div class="stat-label">Cash</div><div class="stat-value">${fmtPaise(t.cashTotalPaise)}</div></div>
    <div class="stat-card"><div class="stat-label">GPay</div><div class="stat-value">${fmtPaise(t.gpayTotalPaise)}</div></div>
    <div class="stat-card"><div class="stat-label">Pending</div><div class="stat-value warn">${fmtPaise(t.pendingTotalPaise)}</div></div>
  `;
  document.getElementById('daily-table').innerHTML = `<table>
    <thead><tr><th>#</th><th>Name</th><th>Start</th><th>Device</th><th>People</th><th>Type</th><th>Cash</th><th>GPay</th><th>Tick</th><th>Edit</th></tr></thead>
    <tbody>
      ${data.rows.map((r) => `
        <tr class="${r.status === 'cancelled' ? 'cancelled' : ''}">
          <td>${r.serial_no}</td>
          <td>${r.customer_name}</td>
          <td>${fmtTime(r.start_time_ms)}</td>
          <td>${r.device_label}</td>
          <td>${r.people_count}</td>
          <td>${r.is_member ? 'Member' : 'Non-member'}</td>
          <td>${fmtPaise(r.cashPaise)}</td>
          <td>${fmtPaise(r.gpayPaise)}</td>
          <td><button class="btn btn-sm" onclick="toggleTick(${r.id})">${r.verified_tick ? '✓' : '○'}</button></td>
          <td><button class="btn btn-sm" onclick="editDailyPayment(${r.id}, ${r.cashPaise}, ${r.gpayPaise})">Edit</button></td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;
}

window.editDailyPayment = async (id, curCashPaise, curGpayPaise) => {
  const cashStr = prompt('Cash amount (₹):', (curCashPaise / 100).toFixed(2));
  if (cashStr === null) return;
  const gpayStr = prompt('GPay amount (₹):', (curGpayPaise / 100).toFixed(2));
  if (gpayStr === null) return;
  await api(`/api/sessions/${id}/edit-payment`, {
    method: 'POST',
    body: JSON.stringify({
      cashPaise: Math.round(Number(cashStr || 0) * 100),
      gpayPaise: Math.round(Number(gpayStr || 0) * 100)
    })
  });
  loadDaily();
  loadBoard();
};

window.toggleTick = async (id) => {
  await api(`/api/sessions/${id}/tick`, { method: 'POST' });
  loadDaily();
};

document.getElementById('daily-date').addEventListener('change', loadDaily);
document.getElementById('btn-daily-csv').addEventListener('click', () => {
  const d = document.getElementById('daily-date').value;
  window.location.href = `/api/daily/csv?date=${d}`;
});
document.getElementById('btn-daily-print').addEventListener('click', () => window.print());

// Customers
async function loadCustomers() {
  const q = document.getElementById('customer-search').value;
  const data = await api(`/api/customers?q=${encodeURIComponent(q)}`);
  const members = data.customers.filter((c) => c.totalMinutes > 0 || c.totalSpentPaise > 0);
  document.getElementById('customers-list').innerHTML = `<table>
    <thead><tr><th>Name</th><th>Phone</th><th>PC Bal (Time / ₹)</th><th>PS5 Bal</th><th>Spent</th><th>Pending</th><th>Actions</th></tr></thead>
    <tbody>
      ${(members.length ? members : data.customers).map((c) => `
        <tr>
          <td><strong>${c.name}</strong></td>
          <td>${c.phone || '-'}</td>
          <td>${fmtMins(c.pcMinutes)} <small style="color:var(--muted);">(${fmtPaise(c.pcMinutes * 100)})</small></td>
          <td>${fmtMins(c.ps5Minutes)}</td>
          <td>${fmtPaise(c.totalSpentPaise)}</td>
          <td>${fmtPaise(c.pendingPaise)}</td>
          <td><button class="btn btn-sm primary" onclick="openSellPackageModal(${c.id}, '${c.name.replace(/'/g, "\\'")}')">Add Balance / Pkg</button></td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;
}

document.getElementById('customer-search').addEventListener('input', loadCustomers);
document.getElementById('btn-new-customer').addEventListener('click', async () => {
  const name = prompt('Customer Name:');
  if (!name) return;
  const phone = prompt('Phone (optional):') || null;
  try {
    await api('/api/customers', { method: 'POST', body: JSON.stringify({ name, phone }) });
  } catch (err) {
    if (confirm(`${err.message} Create anyway?`)) {
      await api('/api/customers', { method: 'POST', body: JSON.stringify({ name, phone, force: true }) });
    }
  }
  loadCustomers();
});

window.openSellPackageModal = async (customerId, name) => {
  if (!state.settingsData) state.settingsData = await api('/api/settings');
  const pkgs = state.settingsData.packages;
  openModal(`Add Balance / Package — ${name}`, `
    <form id="form-sell-pkg">
      <div class="form-group">
        <label>Select Package (optional)</label>
        <select id="sp-pkg">
          <option value="">-- Or enter custom ₹ below --</option>
          ${pkgs.map((p) => {
            const perHr = p.device_type === 'PC' ? ` (₹${Math.round(p.price_paise / 100 / p.hours)}/hr)` : '';
            return `<option value="${p.id}">${p.name} — ${fmtPaise(p.price_paise)}${perHr}</option>`;
          }).join('')}
        </select>
      </div>
      <div class="form-group">
        <label>Or Custom PC Recharge Amount (₹60 = 1 hr)</label>
        <input id="sp-custom" type="number" min="0" step="10" placeholder="e.g. 120 for 2 hr">
      </div>
      <div class="form-row">
        <div class="form-group"><label>Cash (₹)</label><input id="sp-cash" type="number" step="0.01" min="0" value="0"></div>
        <div class="form-group"><label>GPay (₹)</label><input id="sp-gpay" type="number" step="0.01" min="0" value="0"></div>
      </div>
      <button type="submit" class="btn primary">Add to Balance</button>
    </form>
  `);
  document.getElementById('form-sell-pkg').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pkgId = document.getElementById('sp-pkg').value;
    const customRs = Number(document.getElementById('sp-custom').value || 0);
    await api(`/api/customers/${customerId}/packages`, {
      method: 'POST',
      body: JSON.stringify({
        packageId: pkgId ? Number(pkgId) : null,
        customAmountPaise: !pkgId && customRs > 0 ? Math.round(customRs * 100) : 0,
        cashPaise: Math.round(Number(document.getElementById('sp-cash').value || 0) * 100),
        gpayPaise: Math.round(Number(document.getElementById('sp-gpay').value || 0) * 100),
        requestId: newRequestId()
      })
    });
    closeModal();
    loadCustomers();
  });
};

// Settings
async function loadSettings() {
  const data = await api('/api/settings');
  state.settingsData = data;
  document.getElementById('settings-content').innerHTML = `
    <h3>Snack Menu</h3>
    <div class="row-gap" style="margin-bottom:12px;">
      <input id="new-snack-name" placeholder="Snack name">
      <input id="new-snack-price" type="number" step="0.01" placeholder="Price (₹)">
      <button class="btn primary" onclick="addSnack()">Add Snack</button>
    </div>
    <div class="table-wrap" style="margin-bottom:20px;">
      <table>
        <thead><tr><th>Name</th><th>Price</th><th>Actions</th></tr></thead>
        <tbody>${data.snacks.length ? data.snacks.map((s) => `
          <tr>
            <td>${s.name}</td>
            <td>${fmtPaise(s.price_paise)}</td>
            <td class="row-gap">
              <button class="btn btn-sm" onclick="editSnack(${s.id}, '${s.name.replace(/'/g, "\\'")}', ${s.price_paise})">Edit</button>
              <button class="btn btn-sm danger" onclick="deleteSnack(${s.id})">Delete</button>
            </td>
          </tr>
        `).join('') : '<tr><td colspan="3">No snacks added yet.</td></tr>'}</tbody>
      </table>
    </div>
    <h3>Pricing Slabs</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Device</th><th>Group</th><th>Label</th><th>Minutes</th><th>Price</th><th>Status / Actions</th></tr></thead>
        <tbody>
          ${data.slabs.map((s) => `
            <tr>
              <td>${s.device_type}${s.game_tag ? ` (${s.game_tag})` : ''}</td>
              <td>${s.group_type}${s.is_per_person ? ' (per person)' : ''}</td>
              <td>${s.label}</td>
              <td>${s.minutes}</td>
              <td>${fmtPaise(s.price_paise)}</td>
              <td class="row-gap">
                ${s.needs_confirmation ? `<button class="btn btn-sm" onclick="confirmSlab(${s.id})">Confirm (?)</button>` : '<span class="badge">Confirmed</span>'}
                <button class="btn btn-sm" onclick="editSlab(${s.id}, '${s.label.replace(/'/g, "\\'")}', ${s.minutes}, ${s.price_paise})">Edit</button>
                <button class="btn btn-sm danger" onclick="deleteSlab(${s.id})">Delete</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

window.addSnack = async () => {
  const name = document.getElementById('new-snack-name').value;
  const pricePaise = Math.round(Number(document.getElementById('new-snack-price').value || 0) * 100);
  await api('/api/settings/snacks', { method: 'POST', body: JSON.stringify({ name, pricePaise }) });
  loadSettings();
};

window.editSnack = async (id, curName, curPaise) => {
  const name = prompt('Snack name:', curName);
  if (name === null) return;
  const priceStr = prompt('Price (₹):', (curPaise / 100).toFixed(2));
  if (priceStr === null) return;
  await api(`/api/settings/snacks/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name, pricePaise: Math.round(Number(priceStr || 0) * 100) })
  });
  loadSettings();
};

window.deleteSnack = async (id) => {
  if (!confirm('Delete this snack item?')) return;
  await api(`/api/settings/snacks/${id}`, { method: 'PUT', body: JSON.stringify({ active: false }) });
  loadSettings();
};

window.editSlab = async (id, curLabel, curMins, curPaise) => {
  const label = prompt('Slab label:', curLabel);
  if (label === null) return;
  const minsStr = prompt('Minutes:', String(curMins));
  if (minsStr === null) return;
  const priceStr = prompt('Price (₹):', (curPaise / 100).toFixed(2));
  if (priceStr === null) return;
  await api(`/api/settings/slabs/${id}`, {
    method: 'PUT',
    body: JSON.stringify({
      label,
      minutes: Number(minsStr),
      pricePaise: Math.round(Number(priceStr || 0) * 100),
      needsConfirmation: false
    })
  });
  loadSettings();
};

window.deleteSlab = async (id) => {
  if (!confirm('Delete this pricing slab?')) return;
  await api(`/api/settings/slabs/${id}`, { method: 'PUT', body: JSON.stringify({ active: false }) });
  loadSettings();
};

window.confirmSlab = async (id) => {
  await api(`/api/settings/slabs/${id}`, { method: 'PUT', body: JSON.stringify({ needsConfirmation: false }) });
  loadSettings();
};

document.getElementById('restore-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file || !confirm('Restore database from this file? Current data will be replaced.')) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const base64Db = reader.result.split(',')[1];
    const res = await api('/api/restore', { method: 'POST', body: JSON.stringify({ base64Db }) });
    alert(res.message);
  };
  reader.readAsDataURL(file);
});

// Bookings & QR
async function loadBookings() {
  const data = await api('/api/bookings');
  updateBookingsBadge(data.pendingCount);
  const stored = localStorage.getItem('publicBookingUrl');
  const savedPublicUrl = (stored && !stored.includes('localhost')) ? stored : (data.lanUrl || `${window.location.origin}/book`);
  const qrUrl = `/api/qr?url=${encodeURIComponent(savedPublicUrl)}`;
  document.getElementById('bookings-qr-box').innerHTML = `
    <div class="row-gap" style="align-items:center;gap:18px;flex-wrap:wrap;">
      <img id="qr-img" src="${qrUrl}" alt="QR Code" width="140" height="140" style="border-radius:8px;background:#fff;padding:6px;">
      <div style="flex:1;min-width:240px;">
        <div class="stat-label">Booking Link (Scan QR on Phone)</div>
        <div class="row-gap" style="margin:6px 0;">
          <input id="public-book-url" value="${savedPublicUrl}" style="flex:1;min-width:220px;">
          <button class="btn btn-sm primary" onclick="savePublicBookingUrl()">Update QR</button>
        </div>
        <div style="font-size:0.82rem;color:var(--muted);">
          <strong>Same Wi-Fi:</strong> Ready to scan now!<br>
          <strong>Any Internet / Mobile Data:</strong> Paste your deployed/public URL above and click Update QR.
        </div>
      </div>
    </div>
  `;

  const el = document.getElementById('bookings-list');
  if (!data.bookings.length) {
    el.innerHTML = '<div style="padding:16px;">No bookings yet.</div>';
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Name</th><th>Phone</th><th>Device</th><th>People</th><th>Game</th><th>Slot</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>
      ${data.bookings.map((b) => `
        <tr>
          <td><strong>${b.customer_name}</strong></td>
          <td>${b.phone || '-'}</td>
          <td>${b.device_type}</td>
          <td>${b.people_count}</td>
          <td>${b.game_tag || 'Standard'}</td>
          <td>${b.slot_time}</td>
          <td><span class="badge ${b.status === 'confirmed' ? 'member' : b.status === 'occupied' ? 'confirm' : ''}">${b.status.toUpperCase()}</span>${b.status_note ? ` <small>(${b.status_note})</small>` : ''}</td>
          <td class="row-gap">
            <button class="btn btn-sm success" onclick="updateBookingStatus(${b.id}, 'confirmed')">Confirm</button>
            <button class="btn btn-sm danger" onclick="updateBookingStatus(${b.id}, 'occupied')">Occupied / Booked</button>
          </td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;
}

window.savePublicBookingUrl = () => {
  const val = document.getElementById('public-book-url').value.trim();
  if (!val) return;
  localStorage.setItem('publicBookingUrl', val);
  document.getElementById('qr-img').src = `/api/qr?url=${encodeURIComponent(val)}`;
  showToast('QR Code updated!');
};

window.updateBookingStatus = async (id, status) => {
  const statusNote = status === 'occupied' ? (prompt('Note (optional):', 'PC/PS5 already occupied or booked') || 'Already occupied/booked') : null;
  await api(`/api/bookings/${id}/status`, { method: 'POST', body: JSON.stringify({ status, statusNote }) });
  loadBookings();
};

function updateBookingsBadge(count) {
  const badge = document.getElementById('bookings-badge');
  if (!badge) return;
  if (count > 0) {
    badge.textContent = String(count);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

async function pollBookings() {
  try {
    const data = await api('/api/bookings');
    updateBookingsBadge(data.pendingCount);
  } catch (_) {}
}

loadBoard();
pollBookings();
setInterval(() => { renderBoardCards(); pollBookings(); }, 15000);
