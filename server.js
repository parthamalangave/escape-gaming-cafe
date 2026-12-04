const express = require('express');
const { ensureDirs, createDb, runDailyBackupIfNeeded, DB_PATH, BACKUP_DIR } = require('./db');
const { createApp } = require('./app');
const { restoreFromNeonIfSet, syncToNeon } = require('./pgSync');

const PORT = Number(process.env.PORT) || 3000;

async function start() {
  ensureDirs();
  await restoreFromNeonIfSet(DB_PATH);

  const db = createDb(DB_PATH);
  runDailyBackupIfNeeded(db, DB_PATH, BACKUP_DIR);

  const wrapper = express();
  let syncTimer = null;
  wrapper.use((req, res, next) => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && process.env.DATABASE_URL) {
      res.on('finish', () => {
        clearTimeout(syncTimer);
        syncTimer = setTimeout(() => syncToNeon(db, DB_PATH), 500);
      });
    }
    next();
  });

  const app = createApp({ db, dbPath: DB_PATH });
  wrapper.use(app);

  wrapper.listen(PORT, '0.0.0.0', () => {
    console.log(`Gaming Cafe Ledger running at http://localhost:${PORT}`);
    console.log(`Database location: ${DB_PATH}`);
  });
}

start();
