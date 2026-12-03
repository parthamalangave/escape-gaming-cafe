# Gaming Café Ledger

Offline-first localhost web app for running a gaming café front desk. Replaces a handwritten notebook ledger with timestamp-accurate timers, slab & membership billing, snack sales, pending tracking, and daily summaries.

## Install & Run

1. Make sure **Node.js (v18+)** is installed.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open [http://localhost:3000](http://localhost:3000) in your browser.

### Optional: Open from your phone on the same Wi-Fi
The server listens on `0.0.0.0:3000`. Find your laptop's local IP (e.g., `192.168.1.25` via `ipconfig getifaddr en0` on macOS) and open `http://<your-laptop-ip>:3000` on your phone's browser.

## Data Location, Backup & Restore

- **Database file**: `./data/ledger.db` (SQLite, WAL mode).
- **Automatic daily backups**: Stored in `./data/backups/ledger-YYYY-MM-DD.db`, keeping the last 14 days.
- **Manual backup**: Go to **Settings → Download Backup**.
- **Restore**: Go to **Settings → Restore Backup**, select a `.db` file, confirm, and restart the server.

## Limitations

- **In-app alerts only**: 5-minute warnings, time-up alerts, and toasts appear **only while the app is open in a browser tab**. There are no system/desktop notifications, SMS, WhatsApp, or phone push notifications.
- **Single-user, no login**: Designed for a single front-desk operator on a trusted local network.

## Prices Marked "Needs Confirmation" (?)

Review and confirm these in **Settings** (they show a `Confirm (?)` button until confirmed):

1. **PC Solo**: `Direct 30 min ₹50`
2. **PS5 Solo**: `10 min ₹80`
3. **PS5 Duo or more (per person)**: `10 min ₹50`
4. **PS5 GTA VI**: `30 min ₹150`, `1 hr ₹200` (confirm whether billed per console or per person in Settings)

## Running Tests

```bash
npm test
```
