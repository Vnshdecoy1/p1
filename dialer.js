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
 *   4. Polls the MySQL database every 3s for real-time status & DTMF detection
 *
 * DTMF Detection:
 *   Uses pkg_campaign_report (status=7 means DTMF forwarded) as the primary
 *   source for detecting press-1 events. Falls back to pkg_phonenumber.info
 *   field which contains "Forward DTMF X" text.
 *
 * Completion Detection:
 *   Uses pkg_campaign_report to determine if all leads have been processed.
 *   A lead is "done" when its campaign_report status is NOT 2 (pending).
 *   Status values: 2=pending/ringing, 3=answered, 4=failed, 7=DTMF forwarded.
 */

'use strict';

const magnusApi = require('./magnusApi');
const { exec, execSync } = require('child_process');

// ─── Per-chat session store ───────────────────────────────────────────────────
const sessions = new Map();

// ─── Admin whitelist (set of Telegram user ID strings) ────────────────────────
let whitelist = new Set(['8703731319']); // Default owner
const WHITELIST_FILE = __dirname + `/whitelist_${process.env.MAGNUS_USER_ID || 'main'}.json`;

try {
  const data = require('fs').readFileSync(WHITELIST_FILE, 'utf8');
  whitelist = new Set(JSON.parse(data));
} catch(e) {}

function saveWhitelist() {
  require('fs').writeFileSync(WHITELIST_FILE, JSON.stringify(Array.from(whitelist)));
}

// ─── Available IVR audio templates ────────────────────────────────────────────
const AUDIO_TEMPLATES = ['Crypto.com', 'Coinbase', 'Google'];

const SETTINGS_FILE = __dirname + `/settings_${process.env.MAGNUS_USER_ID || 'main'}.json`;
let botSettings = { callerId: '16502155115', audioTemplate: 'Crypto.com' };

try {
  const data = require('fs').readFileSync(SETTINGS_FILE, 'utf8');
  botSettings = { ...botSettings, ...JSON.parse(data) };
} catch(e) {}

function saveSettings() {
  require('fs').writeFileSync(SETTINGS_FILE, JSON.stringify(botSettings, null, 2));
}

/**
 * Create a fresh campaign session for a given chatId.
 */
function createSession(chatId) {
  const session = {
    chatId,
    status: 'idle', // idle | asking_cps | asking_cc | running | paused | stopped
    cps: 2,
    cc: 20,
    callerId: botSettings.callerId,
    audioTemplate: botSettings.audioTemplate,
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
    completionSent: false,
    callStartedNotified: false,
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
  return text.replace(/([_*\[\]()~`>#+=|{}.!\\-])/g, '\\$1');
}

// ─── Alert generators ────────────────────────────────────────────────────────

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

function triggerPress1(session, lead, bot) {
  if (lead.pressed1) return;
  lead.pressed1 = true;
  session.stats.press1++;

  console.log('[Dialer] PRESS-1 DETECTED for', lead.phone, '- sending Telegram alert');

  const alertText = buildPress1Alert(lead);
  bot.sendMessage(session.chatId, alertText, { parse_mode: 'MarkdownV2' }).catch(err => {
    console.error('[Dialer] Error sending Press-1 alert:', err.message);
  });
}

function sendCampaignAlert(session, bot) {
  const alertText = buildCampaignAlert(session);
  bot.sendMessage(session.chatId, alertText, { parse_mode: 'MarkdownV2' }).catch(err => {
    console.error('[Dialer] Error sending campaign alert:', err.message);
  });
}

/**
 * Match a phone number from DB against a lead's phone number.
 * Handles country code prefix differences (e.g. DB has 17084146104, lead has 7084146104).
 */
function phoneMatch(dbNumber, leadPhone) {
  if (dbNumber === leadPhone) return true;
  if (dbNumber.endsWith(leadPhone)) return true;
  if (leadPhone.endsWith(dbNumber)) return true;
  const dbStripped = dbNumber.replace(/^1/, '');
  const leadStripped = leadPhone.replace(/^1/, '');
  if (dbStripped === leadStripped) return true;
  return false;
}

/**
 * Start the database polling loop for a session.
 *
 * Polls TWO tables:
 *   1. pkg_campaign_report — to know which calls are done vs still ringing/in-progress
 *      status 2 = pending/ringing, 3 = answered, 4 = failed, 7 = DTMF forwarded
 *   2. pkg_phonenumber — for the phone number and DTMF info text
 *
 * Only declares "Campaign Completed" when ALL campaign_report entries have
 * a terminal status (3, 4, 5, 7) — meaning calls are fully finished, not just connected.
 *
 * Continues polling for 5 minutes after completion to catch late DTMF events.
 */
function startDialingLoop(chatId, bot) {
  const session = getSession(chatId);
  if (session.dialerInterval) clearInterval(session.dialerInterval);

  let postCompletionTicks = 0;
  const POST_COMPLETION_MAX = 100; // 100 ticks * 3s = 5 minutes
  let cronRetriggerCount = 0;

  session.dialerInterval = setInterval(() => {
    // Only stop polling if explicitly paused or stopped by user
    if (session.status === 'paused' || session.status === 'stopped') {
      console.log('[Dialer] Polling stopped - campaign', session.status);
      clearInterval(session.dialerInterval);
      session.dialerInterval = null;
      return;
    }

    // Update duration timer
    if (session.stats.startTime) {
      session.stats.durationSeconds = Math.floor(
        (Date.now() - new Date(session.stats.startTime).getTime()) / 1000
      );
    }

    // Wait for Magnus API to finish creating the campaign
    if (!session.magnusCampaignId || !session.magnusPhonebookId) {
      console.log('[Dialer] Waiting for campaign/phonebook setup...');
      return;
    }

    // Re-trigger cron a few times in the first 30 seconds to ensure campaign starts
    if (cronRetriggerCount < 5 && session.stats.durationSeconds < 30) {
      cronRetriggerCount++;
      exec('php /var/www/html/mbilling/cron.php massivecall > /dev/null 2>&1');
    }

    // Query 1: Get campaign report statuses (are calls actually done?)
    const reportQuery = `mysql -u mbillingUser -pT9TqNH9U1DHBAmhz mbilling -N -e "SELECT cr.id_phonenumber, cr.status, pn.number, IFNULL(pn.info, 'NULL') FROM pkg_campaign_report cr JOIN pkg_phonenumber pn ON cr.id_phonenumber = pn.id WHERE cr.id_campaign = ${session.magnusCampaignId};"`;

    exec(reportQuery, (err, stdout, stderr) => {
      if (err) {
        console.error('[Dialer] DB query error:', err.message);
        return;
      }

      const output = stdout.trim();

      // If no rows returned, campaign hasn't started dialing yet
      if (!output) {
        console.log('[Dialer] No campaign_report rows yet - waiting for cron to start dialing...');
        return;
      }

      const lines = output.split('\n');
      let totalReports = 0;
      let pendingCount = 0;   // status 2 = still ringing/in-progress
      let answeredCount = 0;  // status 3 = answered (call may still be active with IVR)
      let failedCount = 0;    // status 4 = failed/no answer
      let dtmfCount = 0;      // status 7 = DTMF forwarded (press 1 detected)
      let otherDoneCount = 0; // status 5,6 etc

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        const parts = line.split('\t');
        if (parts.length < 4) continue;

        totalReports++;
        const phonenumberId = parts[0];
        const reportStatus = parseInt(parts[1]);
        const number = parts[2];
        const info = parts[3];

        switch (reportStatus) {
          case 2:
            pendingCount++;
            break;
          case 3:
            answeredCount++;
            break;
          case 4:
            failedCount++;
            break;
          case 7:
            dtmfCount++;
            break;
          default:
            if (reportStatus > 2) otherDoneCount++;
            else pendingCount++;
            break;
        }

        // Detect DTMF press from either source:
        // 1. campaign_report status=7 means DTMF was forwarded
        // 2. phonenumber info contains "Forward DTMF"
        const hasDTMF = (reportStatus === 7) || (info && info.includes('Forward DTMF'));

        if (hasDTMF) {
          const lead = session.leads.find(l => phoneMatch(number, l.phone) && !l.pressed1);
          if (lead) {
            console.log('[Dialer] DTMF detected! Report status:', reportStatus, 'Info:', info, 'Number:', number);
            triggerPress1(session, lead, bot);
          }
        }
      }

      // Update session stats
      const completedCalls = answeredCount + dtmfCount + otherDoneCount;
      session.stats.attempted = totalReports - pendingCount;
      session.stats.success = completedCalls;
      session.stats.failed = failedCount;

      // Notify when calls actually start ringing
      if (totalReports > 0 && !session.callStartedNotified) {
        session.callStartedNotified = true;
        console.log('[Dialer] Calls started. Total reports:', totalReports, 'Pending:', pendingCount);
      }

      // A call is truly "done" when its report status is NOT 2 (pending/ringing)
      // AND it has been through the full IVR flow
      const allCallsDone = totalReports > 0 && totalReports === session.leads.length && pendingCount === 0;

      // Also check: are there active Asterisk channels for this campaign?
      // We use answeredCount (status 3) — if calls are answered but haven't gotten
      // to DTMF yet, they're still in progress
      const activeIVRCalls = answeredCount; // status 3 means answered but no DTMF yet

      if (allCallsDone && activeIVRCalls === 0) {
        // All calls truly finished (either failed, got DTMF, or completed without DTMF)
        if (!session.completionSent) {
          session.completionSent = true;
          session.status = 'idle';
          const completionMsg = `🎉 *Campaign Completed\\!*\nAll ${session.leads.length} leads have been processed\\.\n\n📊 Results: ${dtmfCount} pressed 1, ${failedCount} failed, ${otherDoneCount + answeredCount} other\\.`;
          bot.sendMessage(session.chatId, completionMsg, { parse_mode: 'MarkdownV2' }).catch(e => {
            console.error('[Dialer] Error sending completion msg:', e.message);
          });
          console.log('[Dialer] Campaign completed. DTMF:', dtmfCount, 'Failed:', failedCount);
        }

        postCompletionTicks++;
        if (postCompletionTicks >= POST_COMPLETION_MAX) {
          console.log('[Dialer] Post-completion polling finished. Stopping.');
          clearInterval(session.dialerInterval);
          session.dialerInterval = null;
        }
      } else if (allCallsDone && activeIVRCalls > 0) {
        // Calls answered but IVR still playing — keep waiting
        console.log('[Dialer] Waiting for', activeIVRCalls, 'calls to finish IVR...');
      }

      // Campaign alert every 2*CC attempts
      const interval = 2 * session.cc;
      if (session.stats.attempted > 0 && session.stats.attempted % interval === 0) {
        if (session.lastAlertedAttempt !== session.stats.attempted) {
          session.lastAlertedAttempt = session.stats.attempted;
          sendCampaignAlert(session, bot);
        }
      }
    });
  }, 3000); // Poll every 3s
}

/**
 * Pause the campaign.
 */
function pauseCampaign(chatId) {
  const session = getSession(chatId);
  if (session.status !== 'running') return false;
  session.status = 'paused';
  if (session.dialerInterval) {
    clearInterval(session.dialerInterval);
    session.dialerInterval = null;
  }
  if (session.magnusCampaignId) {
    magnusApi.pauseCampaign(session.magnusCampaignId).catch(err => {
      console.error('[Dialer] Magnus pause error:', err.message);
    });
  }
  return true;
}

function updateCallerId(chatId, callerId) {
  const session = getSession(chatId);
  session.callerId = callerId;
  botSettings.callerId = callerId;
  saveSettings();
  
  if (session.magnusCampaignId) {
    magnusApi.updateCampaign(session.magnusCampaignId, { callerid: callerId }).catch(e => {
      console.error('[Dialer] Error updating caller ID on active campaign:', e.message);
    });
  }
}

function updateAudioTemplate(chatId, audioTemplate) {
  const session = getSession(chatId);
  session.audioTemplate = audioTemplate;
  botSettings.audioTemplate = audioTemplate;
  saveSettings();
}

/**
 * Resume the campaign.
 */
function resumeCampaign(chatId, bot) {
  const session = getSession(chatId);
  if (session.leads.length === 0) return { success: false, reason: 'no_leads' };
  if (session.status === 'running') return { success: false, reason: 'already_running' };
  session.status = 'running';
  session.completionSent = false;
  session.callStartedNotified = false;
  startDialingLoop(chatId, bot);
  if (session.magnusCampaignId) {
    magnusApi.resumeCampaign(session.magnusCampaignId).catch(err => {
      console.error('[Dialer] Magnus resume error:', err.message);
    });
  }
  return { success: true, index: session.currentIndex };
}

/**
 * Stop the campaign.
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
 */
function beginSetupFlow(chatId, leads) {
  const session = getSession(chatId);
  session.leads = leads;
  session.currentIndex = 0;
  session.status = 'asking_cps';
  session.completionSent = false;
  session.callStartedNotified = false;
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
 * Handle CPS input during setup flow.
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
 * Handle CC input during setup flow. Creates phonebook + campaign on Magnus.
 */
function handleCcInput(chatId, value, bot) {
  const session = getSession(chatId);
  const ccVal = parseInt(value);
  if (isNaN(ccVal) || ccVal <= 0) {
    return { success: false, message: '⚠️ Please enter a valid positive number for Concurrent Calls\\.\nExample: 20' };
  }
  session.cc = ccVal;
  session.status = 'running';
  session.completionSent = false;
  session.callStartedNotified = false;
  session.stats.startTime = new Date().toISOString();

  // Reset lead statuses
  session.leads.forEach(l => {
    l.status = 'pending';
    l.dialedAt = null;
    l.pressed1 = false;
  });
  session.currentIndex = 0;

  // Initialize campaign on Magnus Billing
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
        const safeName = String(session.telegramUsername || chatId).substring(0, 15);
        const campResult = await magnusApi.createCampaign({
          name: `TG-${safeName}-${Date.now()}`,
          cps: session.cps,
          cc: session.cc,
          callerId: session.callerId,
          id_phonebook: [phonebookId],
        });
        const campaignId = campResult?.rows?.[0]?.id || campResult?.id;
        if (campaignId) {
          session.magnusCampaignId = campaignId;
          
          // Set the audio fields in the database directly to avoid wiping other fields via API
          try {
            const query = `mysql -u mbillingUser -pT9TqNH9U1DHBAmhz mbilling -e "UPDATE pkg_campaign SET audio='/usr/local/src/magnus/sounds/idCampaign_${campaignId}.wav', audio_2='/usr/local/src/magnus/sounds/idCampaign_${campaignId}_2.wav' WHERE id=${campaignId};"`;
            execSync(query);
          } catch(err) {
            console.error('[Dialer] Failed to update campaign audio fields:', err.message);
          }

          // Copy audio files for campaign
          try {
            execSync(`cp /usr/local/src/magnus/sounds/idCampaign_16.gsm /usr/local/src/magnus/sounds/idCampaign_${campaignId}.gsm 2>/dev/null || true`);
            execSync(`cp /usr/local/src/magnus/sounds/idCampaign_16.wav /usr/local/src/magnus/sounds/idCampaign_${campaignId}.wav 2>/dev/null || true`);
            execSync(`cp /usr/local/src/magnus/sounds/google2.wav /usr/local/src/magnus/sounds/idCampaign_${campaignId}_2.wav 2>/dev/null || true`);
            execSync(`chown asterisk:asterisk /usr/local/src/magnus/sounds/idCampaign_${campaignId}* 2>/dev/null || true`);
          } catch(e) {}
          // Trigger Magnus cron immediately so it starts dialing ASAP
          exec('php /var/www/html/mbilling/cron.php massivecall > /dev/null 2>&1');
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

  // Start the database polling loop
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
  updateCallerId,
  updateAudioTemplate,
  buildStatusSnapshot,
  buildCampaignAlert,
  buildPress1Alert,
  buildStartedCard,
  escapeMarkdown,
  AUDIO_TEMPLATES,
};
