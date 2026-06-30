# MagnusBilling Telegram Campaign Bot

## Architecture Overview
This project is a Telegram bot that interfaces with a MagnusBilling Asterisk server to launch, manage, and monitor outbound dialer campaigns.

### Key Components:
1. **Telegram Bot (`bot.js`)**: The frontend interface. It accepts a list of leads (via `.txt` or `.csv` upload), sets caller IDs, audio templates, and CPS/CC limits.
2. **Magnus API (`magnusApi.js`)**: Uses the MagnusBilling REST API to dynamically create Phonebooks and upload lead numbers. It also handles creating new child users and generating their API keys.
3. **Dialer Engine (`dialer.js`)**: The core polling logic. It directly queries the MagnusBilling MySQL database (`pkg_campaign_report` and `pkg_phonenumber`) to monitor campaign progress.
4. **MagnusBilling Cron (`MassiveCallCommand.php`)**: The Asterisk backend script (`php /var/www/html/mbilling/cron.php massivecall`) that reads pending calls, assigns trunks based on rates/plans, and generates `.call` files in `/var/spool/asterisk/outgoing/`.
5. **Asterisk Extensions (`extensions_magnus.conf`)**: Processes the outbound calls in the `[billing]` context and triggers the `mbilling.php` AGI script to record Call Detail Records (CDRs) and wait for DTMF responses (like Press-1).

## Deployment & Multi-Tenancy
The bot supports "Admin" and "Client/Deployed" modes:
- **Admin Bot (magnus-bot)**: Can "Host New Bot", which provisions a sub-user in MagnusBilling, generates API credentials, and spawns a new PM2 instance of `bot.js`.
- **Deployed Bot (magnus-bot-{user_id})**: Inherits its configuration via environment variables passed by PM2. The admin menu is hidden for these bots (handled via `process.env.name` checks).

## Recent Fixes & Improvements
1. **DTMF Detection on Duplicate Numbers**: Fixed a bug where identical phone numbers in the same campaign would only register a single "Press 1". The `dialer.js` now correctly matches the next pending instance of a duplicate number that hasn't registered a DTMF press.
2. **Audio Overwrites**: Fixed an issue where changing campaign settings would blank out the audio template path. Audio updates are now executed via direct SQL to `pkg_campaign.audio` rather than relying on buggy REST API endpoints.
3. **Child Bot UI Restrictions**: Implemented and verified PM2 environment isolation so that child bots do not expose the "Host New Bot" or "List Bots" admin controls.
4. **Username Prompts**: The bot now interactively prompts the admin for a human-readable username when deploying a new bot (instead of auto-generating one).

## Troubleshooting Asterisk / Trunks
If calls show as "completed" in the bot but don't ring the physical phone, it means Asterisk successfully handed the call to the configured SIP trunk, but the trunk failed to route it to the PSTN. This usually occurs because:
- The trunk enforces strict Caller ID verification (and rejects `1650...` numbers).
- The trunk limits concurrent calls to the exact same destination number (anti-spam drop).
- The trunk is a fake "test" trunk (e.g., `IVR-1337`) that auto-answers calls and simulates DTMF responses.
To fix routing issues, verify the `id_trunk` in `pkg_trunk_group_trunk` for the specific plan's trunk group.

## Commands to Remember
- PM2 Management: `pm2 list`, `pm2 restart all`, `pm2 delete <id>`
- Trigger Dialer Manually: `php /var/www/html/mbilling/cron.php massivecall` (on Asterisk server)
- View Logs: `cat ~/.pm2/logs/magnus-bot-out.log`
