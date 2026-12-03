const { ensureDirs, createDb, runDailyBackupIfNeeded, DB_PATH, BACKUP_DIR } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;

ensureDirs();
const db = createDb(DB_PATH);
runDailyBackupIfNeeded(db, DB_PATH, BACKUP_DIR);

const app = createApp({ db, dbPath: DB_PATH });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Gaming Cafe Ledger running at http://localhost:${PORT}`);
  console.log(`Database location: ${DB_PATH}`);
});
