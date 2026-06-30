/**
 * dialer.js — Campaign State Machine & Magnus Billing Integration
 *
 * Manages per-chat campaign sessions with the following state machine:
 *   idle → asking_cps → asking_cc → running ⇄ paused → stopped → idle
 *
 * Each Telegram chatId gets its own isolated session so multiple users
 * can run campaigns independently.
 *
 * On campaign start:
 *   1. Creates a Phonebook on Magnus Billing
 *   2. Bulk-uploads all parsed leads to the phonebook
 *   3. Creates a Campaign linked to the phonebook
 *   4. Runs local dialer simulation for real-time Telegram alerts
 *
 * Pause/Resume/Stop also call the Magnus API to sync state.
 */

'use strict';

const magnusApi = require('./magnusApi');

// ─── Per-chat session store ───────────────────────────────────────────────────
const sessions = new Map();

// ─── Admin whitelist (set of Telegram user ID strings) ────────────────────────
let whitelist = new Set(['8703731319']);
try {
  const data = require('fs').readFileSync(__dirname + '/whitelist.json', 'utf8');
  whitelist = new Set(JSON.parse(data));
} catch(e) {}
function saveWhitelist() {
  require('fs').writeFileSync(__dirname + '/whitelist.json', JSON.stringify(Array.from(whitelist)));
}

// ─── Available IVR audio templates ────────────────────────────────────────────
const AUDIO_TEMPLATES = ['Crypto.com', 'Coinbase', 'Google'];

/**
 * Create a fresh campaign session for a given chatId.
 */
function createSession(chatId) {
  const session = {
    chatId,
    status: 'idle', // idle | asking_cps | asking_cc | running | paused | stopped
    cps: 2,
    cc: 20,
    callerId: '16502155115',
    audioTemplate: 'Crypto.com',
    leads: [],
    currentIndex: 0,
    stats: {
      attempted: 0,
      success: 0,
      failed: 0,
      press1: 0,
      startTime: null,
      durationSeconds: 0,
    },
    dialerInterval: null,
    magnusCampaignId: null,
    magnusPhonebookId: null,
    // Conversational state for inline keyboard flows
    awaitingInput: null, // null | 'caller_id' | 'permit_user' | 'revoke_user'
  };
  sessions.set(chatId, session);
  return session;
}

/**
 * Get or create a session for the given chatId.
 */
function getSession(chatId) {
  if (!sessions.has(chatId)) {
    return createSession(chatId);
  }
  return sessions.get(chatId);
}

/**
 * Check if a userId (string) is in the admin whitelist.
 */
function isPermitted(userId) {
  return whitelist.has(String(userId));
}

/**
 * Add a userId to the whitelist.
 */
function permitUser(userId) {
  whitelist.add(String(userId));
  saveWhitelist();
}

/**
 * Remove a userId from the whitelist.
 */
function revokeUser(userId) {
  whitelist.delete(String(userId));
  saveWhitelist();
}

/**
 * Get all permitted user IDs.
 */
function getPermittedUsers() {
  return Array.from(whitelist);
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

function formatTimestamp(date) {
  return date.toLocaleString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

function escapeMarkdown(text) {
  // Escape MarkdownV2 special characters
  return text.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

// ─── Alert generators ────────────────────────────────────────────────────────

/**
 * Generate the Campaign Alert text (sent every 2*CC attempts).
 */
function buildCampaignAlert(session) {
  const startTime = session.stats.startTime
    ? escapeMarkdown(formatTimestamp(new Date(session.stats.startTime)))
    : '\\-';
  const duration = formatDuration(session.stats.durationSeconds);
  const totalLeads = session.leads.length;
  const attempted = session.stats.attempted;
  const press1 = session.stats.press1;
  const failed = session.stats.failed;
  const successRate =
    attempted > 0
      ? ((session.stats.success / attempted) * 100).toFixed(1)
      : '0.0';
  const escapedSuccessRate = escapeMarkdown(successRate);

  return (
    `🚨 🔥 *CAMPAIGN ALERT* 🔥\n` +
    `\n` +
    `⏰ *Started:* ${startTime}\n` +
    `⏱️ *Duration:* ${duration}\n` +
    `\n` +
    `📊 *Stats Overview*\n` +
    `• Total Leads     : ${totalLeads}\n` +
    `• Calls Attempted : ${attempted}\n` +
    `• Press\\-1 Count   : ${press1}\n` +
    `• Failed Calls    : ${failed}\n` +
    `• Success Rate    : ${escapedSuccessRate}%\n` +
    `\n` +
    `⚙️ *System Config*\n` +
    `• CPS          : ${session.cps}\n` +
    `• Concurrency  : ${session.cc}\n` +
    `• Caller ID    : ${escapeMarkdown(session.callerId)}\n` +
    `\n` +
    `💡 Keep pushing and monitor results\\!`
  );
}

/**
 * Generate the Press-1 Detected alert text.
 */
function buildPress1Alert(lead) {
  const time = formatTimestamp(new Date());
  return (
    `✅ *Press\\-1 Detected\\!*\n` +
    `\n` +
    `📌 *Number* : ${escapeMarkdown(lead.phone)}\n` +
    `👤 *Name*   : ${escapeMarkdown(lead.name)}\n` +
    `✉️ *Email*  : ${escapeMarkdown(lead.email)}\n` +
    `⏰ *Time*   : ${escapeMarkdown(time)}`
  );
}

/**
 * Generate the Autodialer Started card text.
 */
function buildStartedCard(session) {
  return (
    `✅ *Autodialer Started\\!*\n` +
    `\n` +
    `⚡ *CPS*          : ${session.cps}\n` +
    `📞 *CC*           : ${session.cc}\n` +
    `🧾 *Caller ID*    : ${escapeMarkdown(session.callerId)}\n` +
    `\n` +
    `🔷 Dialing in progress\\.\\.\\.`
  );
}

/**
 * Generate campaign status snapshot text.
 */
function buildStatusSnapshot(session) {
  const attempted = session.stats.attempted;
  const successRate =
    attempted > 0
      ? ((session.stats.success / attempted) * 100).toFixed(1)
      : '0.0';
  const escapedSuccessRate = escapeMarkdown(successRate);

  return (
    `📊 *Campaign Status Snapshot*\n` +
    `• Status: \`${session.status.toUpperCase()}\`\n` +
    `• Total Leads: ${session.leads.length}\n` +
    `• Attempted: ${attempted}\n` +
    `• Successful: ${session.stats.success}\n` +
    `• Failed: ${session.stats.failed}\n` +
    `• Press\\-1 Count: ${session.stats.press1}\n` +
    `• Success Rate: ${escapedSuccessRate}%\n` +
    `• Caller ID: \`${escapeMarkdown(session.callerId)}\`\n` +
    `• IVR Audio: \`${escapeMarkdown(session.audioTemplate)}\``
  );
}

// ─── Dialer loop ─────────────────────────────────────────────────────────────

/**
 * Trigger a Press-1 event for a lead.
 */
function triggerPress1(session, lead, bot) {
  if (lead.pressed1) return;
  lead.pressed1 = true;
  session.stats.press1++;

  const alertText = buildPress1Alert(lead);
  bot.sendMessage(session.chatId, alertText, { parse_mode: 'MarkdownV2' }).catch(err => {
    console.error('[Dialer] Error sending Press-1 alert:', err.message);
  });
}

/**
 * Send a campaign interval alert.
 */
function sendCampaignAlert(session, bot) {
  const alertText = buildCampaignAlert(session);
  bot.sendMessage(session.chatId, alertText, { parse_mode: 'MarkdownV2' }).catch(err => {
    console.error('[Dialer] Error sending campaign alert:', err.message);
  });
}

/**
 * Start the simulated dialing loop for a session.
 */
function startDialingLoop(chatId, bot) {
  const session = getSession(chatId);
  if (session.dialerInterval) clearInterval(session.dialerInterval);

  const { exec } = require('child_process');

  session.dialerInterval = setInterval(() => {
    if (session.status !== 'running') {
      clearInterval(session.dialerInterval);
      session.dialerInterval = null;
      return;
    }

    if (session.stats.startTime) {
      session.stats.durationSeconds = Math.floor(
        (Date.now() - new Date(session.stats.startTime).getTime()) / 1000
      );
    }

    if (!session.magnusCampaignId || !session.magnusPhonebookId) return;

    // Poll DB for real stats
    const query = "mysql -u mbillingUser -pT9TqNH9U1DHBAmhz mbilling -e \"SELECT number, name, status, info FROM pkg_phonenumber WHERE id_phonebook = " + session.magnusPhonebookId + ";\"";
    exec(query, (err, stdout) => {
      if (err) { console.error("[DB Error]", err.message); return; }
      
      const lines = stdout.split('\n');
      let successCount = 0;
      let failedCount = 0;
      let attemptedCount = 0;
      let press1Count = 0;
      let pendingCount = 0;

      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const parts = lines[i].split('\t');
        if (parts.length < 4) continue;
        const number = parts[0];
        const name = parts[1];
        const status = parseInt(parts[2]);
        const info = parts[3];

        if (status > 1) attemptedCount++;
        if (status === 1) pendingCount++;

        // Status: 3 (Answered/Success), 4 (Failed/No answer), 5 (AMD/Machine)
        if (status === 3) successCount++;
        if (status === 4 || status === 5) failedCount++;

        if (info && info.includes('Forward DTMF')) {
           console.log('[Dialer Debug] Found Forward DTMF for number:', number);
           press1Count++;
           // Find lead and alert
           const lead = session.leads.find(l => l.phone === number || number.endsWith(l.phone) || l.phone.endsWith(number));
           console.log('[Dialer Debug] Found lead:', lead ? lead.phone : 'undefined', 'already pressed1:', lead ? lead.pressed1 : 'N/A');
           if (lead && !lead.pressed1) {
              triggerPress1(session, lead, bot);
           }
        }
      }

      session.stats.attempted = attemptedCount;
      session.stats.success = successCount;
      session.stats.failed = failedCount;

      // Check if finished
      if (pendingCount === 0 && attemptedCount > 0) {
        if (session.status !== 'idle') {
          session.status = 'idle';
          const completionMsg = "🎉 *Campaign Completed\\!*\nAll " + session.leads.length + " leads have been processed\\.";
          bot.sendMessage(session.chatId, completionMsg, { parse_mode: 'MarkdownV2' }).catch(e=>{});
        }
        
        session.idleTicks = (session.idleTicks || 0) + 1;
        if (session.idleTicks > 90) {
          clearInterval(session.dialerInterval);
          session.dialerInterval = null;
        }
      } else {
        session.idleTicks = 0;
      }
    });

    // Check Campaign Alert Interval (every 2 * CC attempts)
    // We only send it when attemptedCount crosses a threshold
    const interval = 2 * session.cc;
    if (session.stats.attempted > 0 && session.stats.attempted % interval === 0) {
      if (session.lastAlertedAttempt !== session.stats.attempted) {
         session.lastAlertedAttempt = session.stats.attempted;
         sendCampaignAlert(session, bot);
      }
    }

  }, 3000); // Poll every 3s
}

/**
 * Pause the campaign — halts the dialer loop at the current index.
 * Also pauses the campaign on Magnus Billing.
 */
function pauseCampaign(chatId) {
  const session = getSession(chatId);
  if (session.status !== 'running') return false;
  session.status = 'paused';
  if (session.dialerInterval) {
    clearInterval(session.dialerInterval);
    session.dialerInterval = null;
  }
  // Sync with Magnus Billing
  if (session.magnusCampaignId) {
    magnusApi.pauseCampaign(session.magnusCampaignId).catch(err => {
      console.error('[Dialer] Magnus pause error:', err.message);
    });
  }
  return true;
}

/**
 * Resume the campaign — restarts the dialer from the current index.
 * Also resumes the campaign on Magnus Billing.
 */
function resumeCampaign(chatId, bot) {
  const session = getSession(chatId);
  if (session.leads.length === 0) return { success: false, reason: 'no_leads' };
  if (session.status === 'running') return { success: false, reason: 'already_running' };
  session.status = 'running';
  startDialingLoop(chatId, bot);
  // Sync with Magnus Billing
  if (session.magnusCampaignId) {
    magnusApi.resumeCampaign(session.magnusCampaignId).catch(err => {
      console.error('[Dialer] Magnus resume error:', err.message);
    });
  }
  return { success: true, index: session.currentIndex };
}

/**
 * Stop the campaign — clears leads and resets state.
 * Also destroys the campaign on Magnus Billing.
 */
function stopCampaign(chatId) {
  const session = getSession(chatId);
  session.status = 'stopped';
  session.leads = [];
  session.currentIndex = 0;
  if (session.dialerInterval) {
    clearInterval(session.dialerInterval);
    session.dialerInterval = null;
  }
  // Sync with Magnus Billing
  if (session.magnusCampaignId) {
    magnusApi.destroyCampaign(session.magnusCampaignId).catch(err => {
      console.error('[Dialer] Magnus stop error:', err.message);
    });
    session.magnusCampaignId = null;
    session.magnusPhonebookId = null;
  }
  return true;
}

/**
 * Begin the campaign setup flow after leads are loaded.
 * Loads leads into the session and starts asking for CPS.
 */
function beginSetupFlow(chatId, leads) {
  const session = getSession(chatId);
  session.leads = leads;
  session.currentIndex = 0;
  session.status = 'asking_cps';
  session.stats = {
    attempted: 0,
    success: 0,
    failed: 0,
    press1: 0,
    startTime: null,
    durationSeconds: 0,
  };
  if (session.dialerInterval) {
    clearInterval(session.dialerInterval);
    session.dialerInterval = null;
  }
  return session;
}

/**
 * Handle CPS input during setup flow. Returns next prompt or null.
 */
function handleCpsInput(chatId, value) {
  const session = getSession(chatId);
  const cpsVal = parseInt(value);
  if (isNaN(cpsVal) || cpsVal <= 0) {
    return { success: false, message: '⚠️ Please enter a valid positive number for CPS\\.\nExample: 2' };
  }
  session.cps = cpsVal;
  session.status = 'asking_cc';
  return { success: true };
}

/**
 * Handle CC input during setup flow. Returns the start card or error.
 * Creates a phonebook on Magnus, uploads leads, then creates a campaign.
 */
function handleCcInput(chatId, value, bot) {
  const session = getSession(chatId);
  const ccVal = parseInt(value);
  if (isNaN(ccVal) || ccVal <= 0) {
    return { success: false, message: '⚠️ Please enter a valid positive number for Concurrent Calls\\.\nExample: 20' };
  }
  session.cc = ccVal;
  session.status = 'running';
  session.stats.startTime = new Date().toISOString();

  // Reset lead statuses
  session.leads.forEach(l => {
    l.status = 'pending';
    l.dialedAt = null;
    l.pressed1 = false;
  });
  session.currentIndex = 0;

  // Initialize campaign on Magnus Billing:
  // 1. Create phonebook → 2. Upload leads → 3. Create campaign
  (async () => {
    try {
      // Step 1: Create a phonebook
      const pbName = `TG-PB-${chatId}-${Date.now()}`;
      const pbResult = await magnusApi.createPhonebook(pbName);
      const phonebookId = pbResult?.rows?.[0]?.id || pbResult?.id;

      if (phonebookId) {
        session.magnusPhonebookId = phonebookId;
        console.log(`[Dialer] Phonebook created: ${phonebookId}`);

        // Step 2: Bulk-upload leads to phonebook
        const uploadResult = await magnusApi.bulkAddToPhonebook(phonebookId, session.leads);
        console.log(`[Dialer] Leads uploaded: ${uploadResult.added}/${uploadResult.total}`);

        // Step 3: Create campaign linked to phonebook
        // NEW: Copy default audio file
        const { exec } = require("child_process");

        const campResult = await magnusApi.createCampaign({
          name: `TG-Campaign-${chatId}-${Date.now()}`,
          cps: session.cps,
          cc: session.cc,
          callerId: session.callerId,
          id_phonebook: [phonebookId],
        });
        const campaignId = campResult?.rows?.[0]?.id || campResult?.id;
        if (campaignId) {
          session.magnusCampaignId = campaignId;
          require("child_process").execSync(`cp /usr/local/src/magnus/sounds/idCampaign_16.gsm /usr/local/src/magnus/sounds/idCampaign_${campaignId}.gsm 2>/dev/null || true`);
          require("child_process").execSync(`cp /usr/local/src/magnus/sounds/idCampaign_16.wav /usr/local/src/magnus/sounds/idCampaign_${campaignId}.wav 2>/dev/null || true`);
          require("child_process").execSync(`cp /usr/local/src/magnus/sounds/google2.wav /usr/local/src/magnus/sounds/idCampaign_${campaignId}_2.wav 2>/dev/null || true`);
          // Trigger Magnus Billing cron instantly to remove delay
          require("child_process").exec(`php /var/www/html/mbilling/cron.php massivecall > /dev/null 2>&1 &`);
          console.log(`[Dialer] Campaign created on Magnus: ${campaignId}`);
        } else {
          console.log('[Dialer] Campaign created but no ID returned:', JSON.stringify(campResult));
        }
      } else {
        console.log('[Dialer] Phonebook created but no ID returned:', JSON.stringify(pbResult));
      }
    } catch (err) {
      console.error('[Dialer] Magnus API setup error:', err.message);
    }
  })();

  // Start the local dialer simulation for real-time Telegram alerts
  startDialingLoop(chatId, bot);

  return { success: true, card: buildStartedCard(session) };
}

module.exports = {
  getSession,
  createSession,
  isPermitted,
  permitUser,
  revokeUser,
  getPermittedUsers,
  beginSetupFlow,
  handleCpsInput,
  handleCcInput,
  startDialingLoop,
  pauseCampaign,
  resumeCampaign,
  stopCampaign,
  buildStatusSnapshot,
  buildCampaignAlert,
  buildPress1Alert,
  buildStartedCard,
  escapeMarkdown,
  AUDIO_TEMPLATES,
};
