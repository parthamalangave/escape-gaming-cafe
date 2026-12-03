const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'ledger.db');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');

function ensureDirs() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

function createDb(customPath) {
  const targetPath = customPath || DB_PATH;
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initSchema(db);
  seedPricingIfEmpty(db);
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pricing_slabs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_type TEXT NOT NULL CHECK(device_type IN ('PC', 'PS5')),
      group_type TEXT NOT NULL CHECK(group_type IN ('solo', 'duo_plus')),
      game_tag TEXT,
      label TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      price_paise INTEGER NOT NULL,
      is_per_person INTEGER NOT NULL DEFAULT 0,
      needs_confirmation INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS membership_packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_type TEXT NOT NULL CHECK(device_type IN ('PC', 'PS5')),
      group_type TEXT NOT NULL CHECK(group_type IN ('solo', 'duo', 'squad')),
      name TEXT NOT NULL,
      hours INTEGER NOT NULL,
      minutes INTEGER NOT NULL,
      price_paise INTEGER NOT NULL,
      expected_people INTEGER NOT NULL DEFAULT 1,
      needs_confirmation INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS snack_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price_paise INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      notes TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      package_id INTEGER REFERENCES membership_packages(id),
      device_type TEXT NOT NULL CHECK(device_type IN ('PC', 'PS5')),
      group_type TEXT NOT NULL CHECK(group_type IN ('solo', 'duo', 'squad')),
      total_minutes INTEGER NOT NULL,
      remaining_minutes INTEGER NOT NULL,
      price_paise INTEGER NOT NULL,
      purchased_at_ms INTEGER NOT NULL,
      voided INTEGER NOT NULL DEFAULT 0,
      void_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS balance_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      customer_package_id INTEGER REFERENCES customer_packages(id),
      session_id INTEGER,
      type TEXT NOT NULL CHECK(type IN ('credit', 'debit', 'adjustment')),
      minutes INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_key TEXT NOT NULL,
      serial_no INTEGER NOT NULL,
      customer_id INTEGER REFERENCES customers(id),
      customer_name TEXT NOT NULL,
      device_type TEXT NOT NULL CHECK(device_type IN ('PC', 'PS5')),
      device_label TEXT NOT NULL,
      people_count INTEGER NOT NULL DEFAULT 1,
      is_member INTEGER NOT NULL DEFAULT 0,
      game_tag TEXT,
      start_time_ms INTEGER NOT NULL,
      end_time_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'closed', 'cancelled')),
      cancelled_reason TEXT,
      bought_minutes INTEGER NOT NULL DEFAULT 0,
      gaming_charge_paise INTEGER NOT NULL DEFAULT 0,
      extra_charge_paise INTEGER NOT NULL DEFAULT 0,
      override_charge_paise INTEGER,
      override_reason TEXT,
      verified_tick INTEGER NOT NULL DEFAULT 0,
      pending_paise INTEGER NOT NULL DEFAULT 0,
      pending_note TEXT,
      alert_5m_fired INTEGER NOT NULL DEFAULT 0,
      alert_0m_fired INTEGER NOT NULL DEFAULT 0,
      time_audit_note TEXT,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_time_additions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      slab_id INTEGER REFERENCES pricing_slabs(id),
      amount_paise INTEGER NOT NULL,
      minutes_added INTEGER NOT NULL,
      note TEXT,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snack_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER REFERENCES sessions(id),
      customer_name TEXT,
      snack_item_id INTEGER REFERENCES snack_items(id),
      item_name TEXT NOT NULL,
      unit_price_paise INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      total_paise INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      voided INTEGER NOT NULL DEFAULT 0,
      void_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER REFERENCES sessions(id),
      customer_id INTEGER REFERENCES customers(id),
      customer_package_id INTEGER REFERENCES customer_packages(id),
      walkin_snack_sale_id INTEGER REFERENCES snack_sales(id),
      cash_paise INTEGER NOT NULL DEFAULT 0,
      gpay_paise INTEGER NOT NULL DEFAULT 0,
      total_paise INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      voided INTEGER NOT NULL DEFAULT 0,
      void_reason TEXT,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      response_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT NOT NULL,
      phone TEXT,
      device_type TEXT NOT NULL CHECK(device_type IN ('PC', 'PS5')),
      people_count INTEGER NOT NULL DEFAULT 1,
      game_tag TEXT,
      slot_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'occupied')),
      status_note TEXT,
      created_at_ms INTEGER NOT NULL
    );
  `);

  try {
    db.exec('ALTER TABLE snack_sales ADD COLUMN taken_by TEXT');
  } catch (_) {}
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN players_json TEXT');
  } catch (_) {}
}

function seedPricingIfEmpty(db) {
  const count = db.prepare('SELECT COUNT(*) AS c FROM pricing_slabs').get().c;
  if (count > 0) return;

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  insertSetting.run('pc_count', '10');
  insertSetting.run('ps5_count', '1');
  insertSetting.run('gta_vi_billing_mode', 'per_console');

  const insertSlab = db.prepare(`
    INSERT INTO pricing_slabs (device_type, group_type, game_tag, label, minutes, price_paise, is_per_person, needs_confirmation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const slabs = [
    // PC, solo
    ['PC', 'solo', null, '15 min', 15, 3500, 0, 0],
    ['PC', 'solo', null, '30 min', 30, 4500, 0, 0],
    ['PC', 'solo', null, '1 hr', 60, 6000, 0, 0],
    ['PC', 'solo', null, '90 min', 90, 10000, 0, 0],
    ['PC', 'solo', null, 'Direct 30 min', 30, 5000, 0, 1],

    // PS5, solo
    ['PS5', 'solo', null, '15 min', 15, 9000, 0, 0],
    ['PS5', 'solo', null, '30 min', 30, 12000, 0, 0],
    ['PS5', 'solo', null, '1 hr', 60, 15000, 0, 0],
    ['PS5', 'solo', null, '90 min', 90, 25000, 0, 0],
    ['PS5', 'solo', null, '10 min', 10, 8000, 0, 1],

    // PS5, duo or more (per person)
    ['PS5', 'duo_plus', null, '15 min', 15, 7000, 1, 0],
    ['PS5', 'duo_plus', null, '30 min', 30, 10000, 1, 0],
    ['PS5', 'duo_plus', null, '1 hr', 60, 12000, 1, 0],
    ['PS5', 'duo_plus', null, '90 min', 90, 20000, 1, 0],
    ['PS5', 'duo_plus', null, '10 min', 10, 5000, 1, 1],

    // PS5 GTA VI (?)
    ['PS5', 'solo', 'GTA_VI', 'GTA VI 30 min', 30, 15000, 0, 1],
    ['PS5', 'solo', 'GTA_VI', 'GTA VI 1 hr', 60, 20000, 0, 1]
  ];

  const insertPkg = db.prepare(`
    INSERT INTO membership_packages (device_type, group_type, name, hours, minutes, price_paise, expected_people, needs_confirmation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const packages = [
    // PC membership
    ['PC', 'solo', 'PC 10 hrs', 10, 600, 55000, 1, 0],
    ['PC', 'solo', 'PC 15 hrs', 15, 900, 75000, 1, 0],
    ['PC', 'solo', 'PC 31 hrs', 31, 1860, 150000, 1, 0],

    // PS5 membership
    ['PS5', 'solo', 'PS5 Solo 10 hrs', 10, 600, 135000, 1, 0],
    ['PS5', 'duo', 'PS5 Duo 10 hrs', 10, 600, 216000, 2, 0],
    ['PS5', 'squad', 'PS5 Squad 10 hrs', 10, 600, 432000, 4, 0],

    ['PS5', 'solo', 'PS5 Solo 20 hrs', 20, 1200, 270000, 1, 0],
    ['PS5', 'duo', 'PS5 Duo 20 hrs', 20, 1200, 408000, 2, 0],
    ['PS5', 'squad', 'PS5 Squad 20 hrs', 20, 1200, 816000, 4, 0],

    ['PS5', 'solo', 'PS5 Solo 40 hrs', 40, 2400, 510000, 1, 0],
    ['PS5', 'duo', 'PS5 Duo 40 hrs', 40, 2400, 720000, 2, 0],
    ['PS5', 'squad', 'PS5 Squad 40 hrs', 40, 2400, 1440000, 4, 0],

    ['PS5', 'solo', 'PS5 Solo 60 hrs', 60, 3600, 660000, 1, 0],
    ['PS5', 'duo', 'PS5 Duo 60 hrs', 60, 3600, 1008000, 2, 0],
    ['PS5', 'squad', 'PS5 Squad 60 hrs', 60, 3600, 2016000, 4, 0]
  ];

  const tx = db.transaction(() => {
    for (const s of slabs) insertSlab.run(...s);
    for (const p of packages) insertPkg.run(...p);
  });
  tx();
}

function runDailyBackupIfNeeded(db, dbPath = DB_PATH, backupDir = BACKUP_DIR) {
  if (dbPath === ':memory:') return null;
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare("SELECT value FROM settings WHERE key = 'last_backup_date'").get();
  if (row && row.value === today) return null;

  fs.mkdirSync(backupDir, { recursive: true });
  const dest = path.join(backupDir, `ledger-${today}.db`);
  db.backup(dest).then(() => {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_backup_date', ?)").run(today);
    const files = fs.readdirSync(backupDir)
      .filter((f) => f.startsWith('ledger-') && f.endsWith('.db'))
      .sort();
    while (files.length > 14) {
      const oldest = files.shift();
      fs.unlinkSync(path.join(backupDir, oldest));
    }
  }).catch(() => {});
  return dest;
}

module.exports = {
  DATA_DIR,
  DB_PATH,
  BACKUP_DIR,
  ensureDirs,
  createDb,
  runDailyBackupIfNeeded
};
