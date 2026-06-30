/**
 * magnusApi.js — Magnus Billing REST API Integration
 *
 * Connects to a live Magnus Billing instance using HMAC-SHA512 authentication.
 *
 * Auth mechanism (from official PHP wrapper):
 *   1. Build POST data string with a nonce
 *   2. Sign the POST data with HMAC-SHA512 using the API Secret
 *   3. Send API Key in "Key:" header, signature in "Sign:" header
 *
 * Required .env variables:
 *   MAGNUS_API_URL    — e.g. http://87.120.165.229/mbilling
 *   MAGNUS_API_KEY    — API key from Magnus panel
 *   MAGNUS_API_SECRET — API secret from Magnus panel
 */

'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');
const querystring = require('querystring');

const MAGNUS_URL = process.env.MAGNUS_API_URL || 'http://87.120.165.229/mbilling';
const API_KEY = process.env.MAGNUS_API_KEY || '';
const API_SECRET = process.env.MAGNUS_API_SECRET || '';

// Configured user ID (from .env) or auto-detected
const CONFIGURED_USER_ID = process.env.MAGNUS_USER_ID
  ? parseInt(process.env.MAGNUS_USER_ID)
  : null;

// Cached admin user ID and plan (fetched on first API call that needs it)
let cachedUserId = CONFIGURED_USER_ID;
let cachedUserPlan = null;

/**
 * Get the admin user ID from Magnus (cached after first call).
 * If MAGNUS_USER_ID is set in .env, uses that directly and fetches the plan.
 */
async function getAdminUserId() {
  if (cachedUserId && cachedUserPlan) return cachedUserId;
  try {
    if (CONFIGURED_USER_ID) {
      // Fetch the specific user to get their plan
      const result = await magnusRequest('user', 'read', {
        filter: JSON.stringify([{ type: 'numeric', field: 'id', comparison: 'eq', value: CONFIGURED_USER_ID }]),
        page: 1,
        limit: 1,
      });
      cachedUserId = result?.rows?.[0]?.id || CONFIGURED_USER_ID;
      cachedUserPlan = result?.rows?.[0]?.id_plan || null;
    } else {
      const result = await magnusRequest('user', 'read', { page: 1, limit: 1 });
      cachedUserId = result?.rows?.[0]?.id || 1;
      cachedUserPlan = result?.rows?.[0]?.id_plan || null;
    }
    console.log(`[MagnusAPI] Using user id=${cachedUserId}, plan=${cachedUserPlan}`);
  } catch (err) {
    cachedUserId = CONFIGURED_USER_ID || 1;
    console.error('[MagnusAPI] Error fetching user:', err.message);
  }
  return cachedUserId;
}

/**
 * Get the admin user's plan ID (cached after first call).
 */
async function getAdminUserPlan() {
  if (cachedUserPlan) return cachedUserPlan;
  await getAdminUserId();
  return cachedUserPlan;
}

// ─── Core HTTP helper with HMAC-SHA512 signing ──────────────────────────────

/**
 * Make a signed HTTP request to the Magnus Billing REST API.
 *
 * @param {string} module   — API module (e.g. 'campaign', 'phonebook', 'user')
 * @param {string} action   — API action ('read', 'save', 'destroy')
 * @param {Object} params   — Additional parameters
 * @returns {Promise<Object>} — Parsed JSON response
 */
function magnusRequest(module, action, params = {}) {
  return new Promise((resolve, reject) => {
    const endpoint = `${MAGNUS_URL}/index.php/${module}/${action}`;
    const parsedUrl = new URL(endpoint);

    // Generate nonce (matching PHP: mt[1] + substr(mt[0], 2, 6))
    const now = Date.now();
    const seconds = Math.floor(now / 1000).toString();
    const micros = ((now % 1000) * 1000).toString().padStart(6, '0');
    const nonce = seconds + micros;

    // Build request params with module, action, and nonce
    const reqParams = {
      module,
      action,
      nonce,
      ...params,
    };
    
    console.log('[MagnusAPI] Executing Request with API_KEY:', API_KEY.substring(0, 5) + '...', 'Payload:', JSON.stringify(reqParams));

    // Generate POST data string
    const postData = querystring.stringify(reqParams).replace(/%20/g, '+');

    // Sign with HMAC-SHA512
    const sign = crypto
      .createHmac('sha512', API_SECRET)
      .update(postData)
      .digest('hex');

    const client = parsedUrl.protocol === 'https:' ? https : http;

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
        'Key': API_KEY,
        'Sign': sign,
      },
      timeout: 15000,
    };

    const req = client.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json);
        } catch (e) {
          console.error(`[MagnusAPI] Non-JSON response from ${module}/${action} (HTTP ${res.statusCode}):`, data.substring(0, 500));
          resolve({ success: false, raw: data, error: 'Non-JSON response', statusCode: res.statusCode });
        }
      });
    });

    req.on('error', (err) => {
      console.error(`[MagnusAPI] Request error for ${module}/${action}:`, err.message);
      reject(err);
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to ${module}/${action} timed out`));
    });

    req.write(postData);
    req.end();
  });
}

// ─── Campaign Operations ─────────────────────────────────────────────────────

/**
 * Create a new campaign on Magnus Billing.
 *
 * Key fixes for real call execution:
 *   - id_phonebook_array: comma-separated phonebook IDs → CampaignController
 *     explodes this into an array and creates junction rows in pkg_campaign_phonebook
 *   - startingdate / expirationdate: MassiveCallCommand filters campaigns by
 *     "startingdate <= NOW AND expirationdate > NOW", so we set valid date range
 *   - id_plan: Required for trunk resolution (which SIP route to use for outbound)
 *   - daily_start_time / daily_stop_time: Set to 00:00–23:59 for 24h dialing
 *   - All 7 days enabled (monday–sunday = 1)
 */
async function createCampaign(config) {
  try {
    const userId = await getAdminUserId();
    const userPlan = await getAdminUserPlan();

    // Build valid date range: NOW → 1 year from now
    const now = new Date();
    const expiry = new Date(now);
    expiry.setFullYear(expiry.getFullYear() + 1);
    const formatDate = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

    // Phonebook ID(s) as comma-separated string for CampaignController
    const phonebookIds = Array.isArray(config.id_phonebook)
      ? config.id_phonebook.join(',')
      : String(config.id_phonebook || '');

    const result = await magnusRequest('campaign', 'save', {
      id: '',
      name: config.name || `TG-Campaign-${Date.now()}`,
      frequency: (config.cps || 2) * 60,
      max_frequency: config.cc || 20,
      callerid: config.callerId || '',
      id_phonebook_array: phonebookIds,
      status: 1,
      type: 1,
      forward_number: "9999",
      audio_2: "google2.wav",
      digit_authorize: 1,
      id_user: userId,
      id_plan: config.id_plan || userPlan || '',
      startingdate: formatDate(now),
      expirationdate: formatDate(expiry),
      daily_start_time: '00:00:00',
      daily_stop_time: '23:59:59',
      monday: 1,
      tuesday: 1,
      wednesday: 1,
      thursday: 1,
      friday: 1,
      saturday: 1,
      sunday: 1,
    });
    console.log('[MagnusAPI] createCampaign response:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[MagnusAPI] createCampaign error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Read / list campaigns.
 */
async function listCampaigns(filters = {}) {
  try {
    const result = await magnusRequest('campaign', 'read', filters);
    console.log('[MagnusAPI] listCampaigns:', JSON.stringify(result).substring(0, 500));
    return result;
  } catch (err) {
    console.error('[MagnusAPI] listCampaigns error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Update a campaign (e.g. pause/resume by changing status).
 */
async function updateCampaign(campaignId, updates) {
  try {
    const result = await magnusRequest('campaign', 'save', {
      id: campaignId,
      ...updates,
    });
    console.log('[MagnusAPI] updateCampaign response:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[MagnusAPI] updateCampaign error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Delete / destroy a campaign.
 */
async function destroyCampaign(campaignId) {
  try {
    const result = await magnusRequest('campaign', 'destroy', { id: campaignId });
    console.log('[MagnusAPI] destroyCampaign response:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[MagnusAPI] destroyCampaign error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Pause a campaign (set status to 0).
 */
async function pauseCampaign(campaignId) {
  return updateCampaign(campaignId, { status: 0 });
}

/**
 * Resume a campaign (set status to 1).
 */
async function resumeCampaign(campaignId) {
  return updateCampaign(campaignId, { status: 1 });
}

// ─── Phonebook Operations ────────────────────────────────────────────────────

/**
 * Create a phonebook (contact list) on Magnus Billing.
 */
async function createPhonebook(name) {
  try {
    const userId = await getAdminUserId();
    const result = await magnusRequest('phoneBook', 'save', {
      id: '',
      name: name || `TG-Phonebook-${Date.now()}`,
      status: 1,
      id_user: userId,
    });
    console.log('[MagnusAPI] createPhonebook response:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[MagnusAPI] createPhonebook error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Add a phone number to an existing phonebook.
 */
async function addPhonebookEntry(phonebookId, number, name = '') {
  try {
    const result = await magnusRequest('phoneNumber', 'save', {
      id: '',
      id_phonebook: phonebookId,
      number: number,
      name: name || '-',
      status: 1,
    });
    return result;
  } catch (err) {
    console.error('[MagnusAPI] addPhonebookEntry error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Bulk-add phone numbers to a phonebook.
 */
async function bulkAddToPhonebook(phonebookId, leads) {
  let added = 0;
  let failed = 0;

  for (const lead of leads) {
    try {
      const result = await addPhonebookEntry(phonebookId, lead.phone, lead.name);
      if (result && result.success !== false) {
        added++;
      } else {
        failed++;
      }
    } catch (err) {
      failed++;
    }
    // Small delay to avoid hammering the API
    await new Promise(r => setTimeout(r, 50));
  }

  console.log(`[MagnusAPI] bulkAdd complete: ${added} added, ${failed} failed`);
  return { success: true, added, failed, total: leads.length };
}

// ─── User / SIP Operations ──────────────────────────────────────────────────

/**
 * List SIP users.
 */
async function listUsers(filters = {}) {
  try {
    const result = await magnusRequest('user', 'read', filters);
    return result;
  } catch (err) {
    console.error('[MagnusAPI] listUsers error:', err.message);
    return { success: false, error: err.message };
  }
}

// ─── Connection Test ─────────────────────────────────────────────────────────

/**
 * Test the connection to Magnus Billing by reading the user list.
 */
async function testConnection() {
  try {
    const result = await magnusRequest('user', 'read', { page: 1, limit: 1 });
    if (result && (result.rows || result.success !== false)) {
      console.log('[MagnusAPI] ✅ Connection successful:', JSON.stringify(result).substring(0, 300));
      return { success: true, message: 'Connected to Magnus Billing', data: result };
    }
    console.log('[MagnusAPI] ⚠️ Unexpected response:', JSON.stringify(result).substring(0, 300));
    return { success: false, message: 'Unexpected response format', data: result };
  } catch (err) {
    console.error('[MagnusAPI] ❌ Connection failed:', err.message);
    return { success: false, message: err.message };
  }
}

module.exports = {
  magnusRequest,
  createCampaign,
  listCampaigns,
  updateCampaign,
  destroyCampaign,
  pauseCampaign,
  resumeCampaign,
  createPhonebook,
  addPhonebookEntry,
  bulkAddToPhonebook,
  listUsers,
  testConnection,
  getAdminUserPlan,
};

// ─── Automated User Management ───────────────────────────────────────────────

/**
 * Creates a new user on MagnusBilling
 */
async function createUser(telegramUserId, customUsername) {
  try {
    // Generate an API credential pair
    const pin = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digit pin
    const password = crypto.randomBytes(8).toString('hex');
    const randomSuffix = crypto.randomBytes(2).toString('hex');
    let fallbackUsername = `bot_${String(telegramUserId).substring(0,8)}_${randomSuffix}`;
    const finalUsername = customUsername ? customUsername.substring(0, 20) : fallbackUsername;
    const adminPlan = await getAdminUserPlan();
    
    const result = await magnusRequest('user', 'save', {
      id: '',
      username: finalUsername,
      password: password,
      id_group: 3,
      active: 1,
      callingcard_pin: pin,
      calllimit: 1000,
      id_plan: adminPlan || 3
    });
    
    if (result && result.success && result.rows && result.rows.length > 0) {
      console.log(`[MagnusAPI] Created new user: ${result.rows[0].id}`);
      return result.rows[0].id;
    }
    console.error('[MagnusAPI] Failed to create user:', JSON.stringify(result));
    return null;
  } catch (err) {
    console.error('[MagnusAPI] createUser error:', err.message);
    return null;
  }
}

/**
 * Creates a new API Key/Secret for a Magnus user.
 */
async function createApiKey(magnusUserId) {
  try {
    const apiKey = crypto.randomBytes(16).toString('hex');
    const apiSecret = crypto.randomBytes(16).toString('hex');
    
    const result = await magnusRequest('api', 'save', {
      id: '',
      id_user: magnusUserId,
      status: 1,
      api_key: apiKey,
      api_secret: apiSecret,
      action: 'crud'
    });
    
    if (result && result.success) {
      console.log(`[MagnusAPI] Created API credentials for user: ${magnusUserId}`);
      return { apiKey, apiSecret };
    }
    console.error('[MagnusAPI] Failed to create API key:', JSON.stringify(result));
    return null;
  } catch (err) {
    console.error('[MagnusAPI] createApiKey error:', err.message);
    return null;
  }
}

module.exports.createUser = createUser;
module.exports.createApiKey = createApiKey;
