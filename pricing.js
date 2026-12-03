function formatPaise(paise) {
  const neg = paise < 0;
  const abs = Math.abs(Math.round(paise || 0));
  const rupees = (abs / 100).toFixed(2);
  return `${neg ? '-' : ''}₹${rupees}`;
}

function formatMinutes(totalMinutes) {
  const mins = Math.max(0, Math.round(totalMinutes || 0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h} hr ${m} min`;
  if (h > 0) return `${h} hr`;
  return `${m} min`;
}

function getEffectiveSlabPrice(slab, peopleCount, gtaBillingMode = 'per_console') {
  if (slab.game_tag === 'GTA_VI') {
    return gtaBillingMode === 'per_person' ? slab.price_paise * peopleCount : slab.price_paise;
  }
  return slab.is_per_person ? slab.price_paise * peopleCount : slab.price_paise;
}

function getApplicableSlabs(db, deviceType, peopleCount, gameTag = null) {
  if (gameTag === 'GTA_VI') {
    return db.prepare(`
      SELECT * FROM pricing_slabs
      WHERE active = 1 AND device_type = ? AND game_tag = 'GTA_VI'
      ORDER BY minutes ASC
    `).all(deviceType);
  }
  const groupType = deviceType === 'PS5' && peopleCount >= 2 ? 'duo_plus' : 'solo';
  return db.prepare(`
    SELECT * FROM pricing_slabs
    WHERE active = 1 AND device_type = ? AND group_type = ? AND game_tag IS NULL
    ORDER BY minutes ASC
  `).all(deviceType, groupType);
}

/**
 * Unbounded knapsack DP to find the cheapest combination of slabs
 * whose total minutes >= targetMinutes.
 */
function computeCheapestSlabCombination(slabs, targetMinutes, peopleCount = 1, gtaBillingMode = 'per_console') {
  if (targetMinutes <= 0 || !slabs.length) {
    return { totalPaise: 0, totalMinutes: 0, breakdown: [] };
  }

  const maxSlabMins = Math.max(...slabs.map((s) => s.minutes));
  const limit = targetMinutes + maxSlabMins;
  const dp = new Array(limit + 1).fill(Infinity);
  const choice = new Array(limit + 1).fill(null);
  dp[0] = 0;

  for (let m = 0; m <= limit; m++) {
    if (dp[m] === Infinity) continue;
    for (const slab of slabs) {
      const nextM = Math.min(limit, m + slab.minutes);
      const cost = dp[m] + getEffectiveSlabPrice(slab, peopleCount, gtaBillingMode);
      if (cost < dp[nextM]) {
        dp[nextM] = cost;
        choice[nextM] = { prev: m, slab };
      }
    }
  }

  let bestM = targetMinutes;
  let bestCost = Infinity;
  for (let m = targetMinutes; m <= limit; m++) {
    if (dp[m] < bestCost) {
      bestCost = dp[m];
      bestM = m;
    }
  }

  if (bestCost === Infinity) {
    return { totalPaise: 0, totalMinutes: 0, breakdown: [] };
  }

  const counts = new Map();
  let cur = bestM;
  while (cur > 0 && choice[cur]) {
    const { prev, slab } = choice[cur];
    counts.set(slab.id, (counts.get(slab.id) || 0) + 1);
    cur = prev;
  }

  const breakdown = [];
  for (const [slabId, count] of counts.entries()) {
    const slab = slabs.find((s) => s.id === slabId);
    const unitPaise = getEffectiveSlabPrice(slab, peopleCount, gtaBillingMode);
    breakdown.push({
      slabId: slab.id,
      label: slab.label,
      count,
      unitPaise,
      subtotalPaise: unitPaise * count,
      minutes: slab.minutes * count
    });
  }

  return {
    totalPaise: bestCost,
    totalMinutes: bestM,
    breakdown
  };
}

/**
 * Given an exact rupee amount in paise, find the combination of slabs
 * that sums to exact amountPaise and maximizes minutes.
 */
function matchAmountToSlabs(slabs, amountPaise, peopleCount = 1, gtaBillingMode = 'per_console') {
  if (amountPaise <= 0 || !slabs.length) return null;

  const dp = new Array(amountPaise + 1).fill(-1);
  const choice = new Array(amountPaise + 1).fill(null);
  dp[0] = 0;

  for (let p = 0; p <= amountPaise; p++) {
    if (dp[p] < 0) continue;
    for (const slab of slabs) {
      const price = getEffectiveSlabPrice(slab, peopleCount, gtaBillingMode);
      if (price <= 0) continue;
      const nextP = p + price;
      if (nextP <= amountPaise) {
        const nextMins = dp[p] + slab.minutes;
        if (nextMins > dp[nextP]) {
          dp[nextP] = nextMins;
          choice[nextP] = { prev: p, slab };
        }
      }
    }
  }

  if (dp[amountPaise] < 0) return null;

  const counts = new Map();
  let cur = amountPaise;
  while (cur > 0 && choice[cur]) {
    const { prev, slab } = choice[cur];
    counts.set(slab.id, (counts.get(slab.id) || 0) + 1);
    cur = prev;
  }

  const breakdown = [];
  for (const [slabId, count] of counts.entries()) {
    const slab = slabs.find((s) => s.id === slabId);
    const unitPaise = getEffectiveSlabPrice(slab, peopleCount, gtaBillingMode);
    breakdown.push({
      slabId: slab.id,
      label: slab.label,
      count,
      unitPaise,
      subtotalPaise: unitPaise * count,
      minutes: slab.minutes * count
    });
  }

  return {
    totalPaise: amountPaise,
    totalMinutes: dp[amountPaise],
    breakdown
  };
}

module.exports = {
  formatPaise,
  formatMinutes,
  getEffectiveSlabPrice,
  getApplicableSlabs,
  computeCheapestSlabCombination,
  matchAmountToSlabs
};
