const fs = require('fs');
const { Pool } = require('pg');

let pool = null;

function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    });
  }
  return pool;
}

async function restoreFromNeonIfSet(dbPath) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS cafe_state (
        id INTEGER PRIMARY KEY,
        db_bytes BYTEA NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const res = await p.query('SELECT db_bytes FROM cafe_state WHERE id = 1');
    if (res.rows.length > 0 && res.rows[0].db_bytes) {
      fs.writeFileSync(dbPath, res.rows[0].db_bytes);
      console.log('Restored database from Neon PostgreSQL.');
    }
  } catch (err) {
    console.error('Neon restore error:', err.message);
  }
}

async function syncToNeon(db, dbPath) {
  const p = getPool();
  if (!p) return;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    const bytes = fs.readFileSync(dbPath);
    await p.query(`
      INSERT INTO cafe_state (id, db_bytes, updated_at)
      VALUES (1, $1, NOW())
      ON CONFLICT (id) DO UPDATE SET db_bytes = EXCLUDED.db_bytes, updated_at = NOW()
    `, [bytes]);
  } catch (err) {
    console.error('Neon sync error:', err.message);
  }
}

module.exports = { restoreFromNeonIfSet, syncToNeon };
