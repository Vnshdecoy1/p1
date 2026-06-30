/**
 * bot.js — Magnus Billing Autodialer Campaign Bot (Telegram)
 *
 * Main entry point. Initializes the Telegram bot, sets up command handlers,
 * inline keyboard callback routing, and file upload processing.
 *
 * Usage:
 *   1. Set TELEGRAM_BOT_TOKEN in .env
 *   2. Run: node bot.js
 *   3. Open Telegram and send /start to your bot
 */

'use strict';

require('dotenv').config();

const TelegramBot = require('node-telegram-bot-api');
const https = require('https');
const http = require('http');
const { parseFileContent } = require('./parser');
const dialer = require('./dialer');

// ─── Bot Token ───────────────────────────────────────────────────────────────
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN || TOKEN === 'YOUR_BOT_TOKEN_HERE') {
  console.error('❌ TELEGRAM_BOT_TOKEN is not set in .env file.');
  console.error('   Get one from @BotFather on Telegram and add it to .env');
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });

console.log('🤖 Magnus Billing Campaign Bot is running...');

// ─── Inline Keyboard Layouts ─────────────────────────────────────────────────

function mainMenuKeyboard() {
  return {
    reply_markup: {
      keyboard: [
        [
          { text: '▶️ Resume' },
          { text: '⏸️ Pause' },
          { text: '🛑 Stop' },
        ],
        [
          { text: '📋 List Campaign' },
        ],
        [
          { text: '🛠️ Set Caller ID' },
          { text: '🎵 Change Audio' },
        ],
        [
          { text: '❓ Help' },
        ],
      ],
      resize_keyboard: true,
      persistent: true
    },
    parse_mode: 'MarkdownV2',
  };
}

function adminMenuKeyboard() {
  const isMainBot = !process.env.name || process.env.name === 'magnus-bot';
  const keyboard = [
    [
      { text: '✅ Permit User' },
      { text: '🚫 Revoke User' },
    ],
    [
      { text: '👥 Show Permitted' },
    ]
  ];
  
  if (isMainBot) {
    keyboard[1].push({ text: '🤖 Host New Bot' });
    keyboard.push([
      { text: '🤖 List Bots' },
      { text: '🗑️ Delete Bot' },
    ]);
  }
  
  keyboard.push([
    { text: '⬅️ Back to Main Menu' }
  ]);
  
  return {
    reply_markup: {
      keyboard: keyboard,
      resize_keyboard: true,
      one_time_keyboard: true,
    }
  };
}

function audioSelectionKeyboard() {
  const buttons = dialer.AUDIO_TEMPLATES.map(name => ({
    text: `🎵 ${name}`,
    callback_data: `audio_${name}`,
  }));
  // Arrange in rows of 2
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  rows.push([{ text: '⬅️ Back', callback_data: 'main_menu' }]);
  return {
    reply_markup: { inline_keyboard: rows },
    parse_mode: 'MarkdownV2',
  };
}

// ─── Help Text ───────────────────────────────────────────────────────────────

const HELP_TEXT =
  `❓ *Magnus Billing Campaign Bot Help*\n` +
  `\n` +
  `Welcome to the campaign management console\\.\n` +
  `\n` +
  `*Core Campaign Commands:*\n` +
  `• Upload a \\.txt file to start the onboarding flow\n` +
  `• *▶️ Resume* — Resume dialing from where it was paused\n` +
  `• *⏸️ Pause* — Pause the dialing queue temporarily\n` +
  `• *🛑 Stop* — Stop the campaign and clear leads\n` +
  `• *📋 List Campaign* — Get real\\-time campaign stats\n` +
  `\n` +
  `*Configuration Commands:*\n` +
  `• *🛠️ Set Caller ID* — Set outbound caller ID number\n` +
  `• *🎵 Change Audio* — Select IVR script template\n` +
  `\n` +
  `*Admin Commands:*\n` +
  `• /admin — Open admin panel\n` +
  `• *👥 Show Permitted* — List authorized Telegram IDs\n` +
  `• *✅ Permit User* — Whitelist a Telegram ID\n` +
  `• *🚫 Revoke User* — Remove a Telegram ID from whitelist`;

// ─── Authorization Check ─────────────────────────────────────────────────────

function checkAuth(chatId, userId) {
  if (!dialer.isPermitted(userId)) {
    const msg = `❌ *Unauthorized User\\. Access Denied\\.*\nYour Telegram ID \`${userId}\` is not permitted to interact with this campaign manager\\.`;
    bot.sendMessage(chatId, msg, { parse_mode: 'MarkdownV2' });
    return false;
  }
  return true;
}

// ─── /start Command ──────────────────────────────────────────────────────────

bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);

  // Auto-permit the first user who starts the bot if whitelist only has defaults
  if (!dialer.isPermitted(userId)) {
    // Show unauthorized message but also inform about the admin permission flow
    const welcomeMsg =
      `🤖 *Magnus Billing Autodialer Bot*\n` +
      `\n` +
      `Welcome\\! Your Telegram ID is: \`${userId}\`\n` +
      `\n` +
      `⚠️ You are not yet authorized\\. Ask an admin to permit your ID using the admin panel\\.`;
    bot.sendMessage(chatId, welcomeMsg, { parse_mode: 'MarkdownV2' });
    return;
  }

  const welcomeMsg =
    `🤖 *Magnus Billing Autodialer Bot*\n` +
    `\n` +
    `Welcome\\! Your Telegram ID is: \`${userId}\`\n` +
    `\n` +
    `📤 Upload a \\.txt file with your campaign contacts to begin\\.\n` +
    `Or use the buttons below to manage your campaign:`;
  bot.sendMessage(chatId, welcomeMsg, mainMenuKeyboard());
});

// ─── /help Command ───────────────────────────────────────────────────────────

bot.onText(/\/help/, (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(chatId, HELP_TEXT, { parse_mode: 'MarkdownV2' });
});

// ─── /admin Command ──────────────────────────────────────────────────────────

bot.onText(/\/admin/, (msg) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  if (!checkAuth(chatId, userId)) return;

  const adminMsg = `🔐 *Admin Control Panel*\nManage user permissions:`;
  bot.sendMessage(chatId, adminMsg, adminMenuKeyboard());
});

// ─── /menu Command — Show main menu ──────────────────────────────────────────

bot.onText(/\/menu/, (msg) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  if (!checkAuth(chatId, userId)) return;

  bot.sendMessage(chatId, '📋 *Main Menu*', mainMenuKeyboard());
});

// ─── Document Upload Handler (.txt files) ────────────────────────────────────

bot.on('document', async (msg) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  if (!checkAuth(chatId, userId)) return;

  const doc = msg.document;
  const fileName = doc.file_name || 'contacts.txt';

  // Only accept .txt files
  if (!fileName.toLowerCase().endsWith('.txt')) {
    bot.sendMessage(
      chatId,
      '⚠️ Please upload a *\\.txt* file containing your campaign contacts\\.',
      { parse_mode: 'MarkdownV2' }
    );
    return;
  }

  try {
    // Get file download link from Telegram
    const fileLink = await bot.getFileLink(doc.file_id);

    // Download file content
    const fileContent = await downloadFile(fileLink);

    // Parse the file
    const leads = parseFileContent(fileContent);

    if (leads.length === 0) {
      bot.sendMessage(
        chatId,
        '⚠️ No valid phone numbers could be extracted from the uploaded file\\.',
        { parse_mode: 'MarkdownV2' }
      );
      return;
    }

    // Begin setup flow
    dialer.beginSetupFlow(chatId, leads);

    const parseMsg =
      `✅ Parsed *${leads.length}* leads successfully\\.\n` +
      `\n` +
      `⚡ *Set CPS \\(Calls Per Second\\)*\n` +
      `\n` +
      `Enter how many calls should be initiated per second\\.\n` +
      `Example: 2`;
    bot.sendMessage(chatId, parseMsg, { parse_mode: 'MarkdownV2' });
  } catch (err) {
    console.error('[Bot] Error processing document:', err);
    bot.sendMessage(chatId, '❌ Error processing the uploaded file\\. Please try again\\.', {
      parse_mode: 'MarkdownV2',
    });
  }
});

// ─── Callback Query Handler (Inline Keyboard Buttons) ────────────────────────

// ─── Shared Menu Action Handler ──────────────────────────────────────────────

async function handleMenuAction(query, isCallback = true) {
  const chatId = query.message.chat.id;
  const userId = String(query.from.id);
  const data = query.data;

  // Acknowledge the callback immediately if it's an inline button
  if (isCallback && query.id) {
    bot.answerCallbackQuery(query.id);
  }

  // Auth check (except for main_menu which is benign)
  if (data !== 'main_menu' && !dialer.isPermitted(userId)) {
    const msg = `❌ *Unauthorized User\\. Access Denied\\.*\nYour Telegram ID \`${userId}\` is not permitted\\.`;
    bot.sendMessage(chatId, msg, { parse_mode: 'MarkdownV2' });
    return;
  }

  const session = dialer.getSession(chatId);

  switch (data) {
    // ─── Campaign Controls ─────────────────────────────────────────────
    case 'resume': {
      const result = dialer.resumeCampaign(chatId, bot);
      if (result.success) {
        bot.sendMessage(
          chatId,
          `▶️ *Campaign Resumed* from line index ${result.index}\\.`,
          { parse_mode: 'MarkdownV2' }
        );
      } else if (result.reason === 'no_leads') {
        bot.sendMessage(
          chatId,
          '⚠️ *No Active Campaign*: Upload a contact list first\\.',
          { parse_mode: 'MarkdownV2' }
        );
      } else {
        bot.sendMessage(chatId, 'ℹ️ Campaign is already running\\.', {
          parse_mode: 'MarkdownV2',
        });
      }
      break;
    }

    case 'pause': {
      const paused = dialer.pauseCampaign(chatId);
      if (paused) {
        bot.sendMessage(
          chatId,
          `⏸️ *Campaign Paused*\\.\nDialer queue halted at index ${session.currentIndex}\\. Click *▶️ Resume* to continue\\.`,
          { parse_mode: 'MarkdownV2' }
        );
      } else {
        bot.sendMessage(
          chatId,
          `⚠️ Campaign is not currently running \\(status: ${session.status}\\)\\.`,
          { parse_mode: 'MarkdownV2' }
        );
      }
      break;
    }

    case 'stop': {
      dialer.stopCampaign(chatId);
      bot.sendMessage(
        chatId,
        '🛑 *Campaign Stopped*\\.\nActive calling queue purged from memory\\.',
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'list': {
      const snapshot = dialer.buildStatusSnapshot(session);
      bot.sendMessage(chatId, snapshot, { parse_mode: 'MarkdownV2' });
      break;
    }

    // ─── Configuration ─────────────────────────────────────────────────
    case 'set_callerid': {
      session.awaitingInput = 'caller_id';
      bot.sendMessage(
        chatId,
        `🛠️ *Set Caller ID*\nPlease type your custom outbound phone number\\.\nExample: \`16502155115\``,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'change_audio': {
      const audioMsg = `🎵 *Change Audio IVR Template*\n\nSelect a template:`;
      bot.sendMessage(chatId, audioMsg, audioSelectionKeyboard());
      break;
    }

    // ─── Help ──────────────────────────────────────────────────────────
    case 'help': {
      bot.sendMessage(chatId, HELP_TEXT, { parse_mode: 'MarkdownV2' });
      break;
    }

    // ─── Main Menu ─────────────────────────────────────────────────────
    case 'main_menu': {
      bot.sendMessage(chatId, '📋 *Main Menu*', mainMenuKeyboard());
      break;
    }

    // ─── Admin Controls ────────────────────────────────────────────────
    case 'admin_permit': {
      session.awaitingInput = 'permit_user';
      bot.sendMessage(
        chatId,
        `✅ *Permit User*\nPlease type the Telegram User ID to whitelist:`,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'admin_revoke': {
      session.awaitingInput = 'revoke_user';
      bot.sendMessage(
        chatId,
        `🚫 *Revoke User*\nPlease type the Telegram User ID to remove:`,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'admin_show': {
      const users = dialer.getPermittedUsers();
      const list = users.map(id => `• \`${id}\``).join('\n');
      bot.sendMessage(
        chatId,
        `👥 *Permitted Users Whitelist:*\n${list || 'No whitelisted users\\.'}`,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'host_new_bot': {
      session.awaitingInput = 'host_new_bot_token';
      session.newBotConfig = {};
      bot.sendMessage(
        chatId,
        `🤖 *Host New Bot*\n\nPlease enter the *Telegram Bot Token* for the new bot:\n\\(You can get this from @BotFather\\)`,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    case 'list_bots': {
      const { exec } = require('child_process');
      exec('pm2 jlist', (err, stdout) => {
        if (err) {
          bot.sendMessage(chatId, `❌ Failed to fetch bots: ${err.message}`);
          return;
        }
        try {
          const procs = JSON.parse(stdout);
          const hosted = procs.filter(p => p.name.startsWith('magnus-bot-'));
          if (hosted.length === 0) {
            bot.sendMessage(chatId, `🤖 No child bots are currently hosted\\.`);
            return;
          }
          let msgText = `🤖 *Hosted Bots*\n\n`;
          hosted.forEach(p => {
            const statusIcon = p.pm2_env.status === 'online' ? '🟢' : '🔴';
            msgText += `${statusIcon} *${dialer.escapeMarkdown(p.name)}*\n`;
            msgText += `   ID: \`${p.pm2_env.pm_id}\` \\| Status: \`${p.pm2_env.status}\`\n`;
          });
          bot.sendMessage(chatId, msgText, { parse_mode: 'MarkdownV2' });
        } catch(e) {
          bot.sendMessage(chatId, `❌ Error parsing PM2 output\\.`);
        }
      });
      break;
    }

    case 'delete_bot': {
      session.awaitingInput = 'delete_bot_id';
      bot.sendMessage(
        chatId,
        `🗑️ *Delete Bot*\n\nPlease enter the *Magnus User ID* of the bot you want to delete \\(e\\.g\\. 54\\):`,
        { parse_mode: 'MarkdownV2' }
      );
      break;
    }

    default: {
      // Handle audio selection callbacks
      if (data.startsWith('audio_')) {
        const audioName = data.substring(6);
        const matched = dialer.AUDIO_TEMPLATES.find(
          a => a.toLowerCase() === audioName.toLowerCase()
        );
        if (matched) {
          dialer.updateAudioTemplate(chatId, matched);
          bot.sendMessage(
            chatId,
            `🎵 *Audio Template Updated*\nOutbound IVR template is now set to: \`${dialer.escapeMarkdown(matched)}\``,
            { parse_mode: 'MarkdownV2' }
          );
        }
      }
      break;
    }
  }
}

// ─── Callback Query Handler (Inline Keyboard Buttons) ────────────────────────
bot.on('callback_query', (query) => handleMenuAction(query, true));

// ─── Text Message Handler (Conversational Input) ─────────────────────────────

bot.on('message', (msg) => {
  // Skip commands (handled by onText), documents (handled separately), and non-text
  if (!msg.text || msg.text.startsWith('/')) return;
  if (msg.document) return;

  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const text = msg.text.trim();

  const commandMap = {
    '▶️ Resume': 'resume',
    '⏸️ Pause': 'pause',
    '🛑 Stop': 'stop',
    '📋 List Campaign': 'list',
    '🛠️ Set Caller ID': 'set_callerid',
    '🎵 Change Audio': 'change_audio',
    '❓ Help': 'help',
    '✅ Permit User': 'admin_permit',
    '🚫 Revoke User': 'admin_revoke',
    '👥 Show Permitted': 'admin_show',
    '🤖 Host New Bot': 'host_new_bot',
    '🤖 List Bots': 'list_bots',
    '🗑️ Delete Bot': 'delete_bot',
    '⬅️ Back to Main Menu': 'main_menu',
  };

  if (commandMap[text]) {
    handleMenuAction({
      message: msg,
      from: msg.from,
      data: commandMap[text]
    }, false);
    return;
  }

  // Auth check
  if (!dialer.isPermitted(userId)) {
    const authMsg = `❌ *Unauthorized User\\. Access Denied\\.*\nYour Telegram ID \`${userId}\` is not permitted\\.`;
    bot.sendMessage(chatId, authMsg, { parse_mode: 'MarkdownV2' });
    return;
  }

  const session = dialer.getSession(chatId);
  session.telegramUsername = msg.from.username || msg.from.first_name || userId;

  // ─── Onboarding Flow: CPS input ─────────────────────────────────────
  if (session.status === 'asking_cps') {
    const result = dialer.handleCpsInput(chatId, text);
    if (result.success) {
      const ccPrompt =
        `⚙️ *Set CC \\(Concurrent Calls\\)*\n` +
        `\n` +
        `Enter the number of simultaneous calls for this campaign\\.\n` +
        `Example: 20`;
      bot.sendMessage(chatId, ccPrompt, { parse_mode: 'MarkdownV2' });
    } else {
      bot.sendMessage(chatId, result.message, { parse_mode: 'MarkdownV2' });
    }
    return;
  }

  // ─── Onboarding Flow: CC input ──────────────────────────────────────
  if (session.status === 'asking_cc') {
    const result = dialer.handleCcInput(chatId, text, bot);
    if (result.success) {
      bot.sendMessage(chatId, result.card, { parse_mode: 'MarkdownV2' });
    } else {
      bot.sendMessage(chatId, '⚠️ Invalid ID\\. Please enter numbers only\\.', { parse_mode: 'MarkdownV2' });
    }
    return;
  }

  // ─── Host New Bot Flow ──────────────────────────────────────────────
  if (session.awaitingInput === 'host_new_bot_token') {
    session.newBotConfig.token = text;
    session.awaitingInput = 'host_new_bot_tg_userid';
    bot.sendMessage(chatId, `👤 Please enter the *Telegram User ID* that should be linked to this new bot:`, { parse_mode: 'MarkdownV2' });
    return;
  }

  if (session.awaitingInput === 'host_new_bot_tg_userid') {
    session.newBotConfig.tgUserId = text.trim();
    session.awaitingInput = 'host_new_bot_username';
    bot.sendMessage(chatId, `📛 Please enter a *Username* for this new user in MagnusBilling \\(e\\.g\\., \`JohnDoe\`\\):`, { parse_mode: 'MarkdownV2' });
    return;
  }

  if (session.awaitingInput === 'host_new_bot_username') {
    session.awaitingInput = null;
    const targetUsername = text.trim();
    const targetTgId = session.newBotConfig.tgUserId;
    
    bot.sendMessage(chatId, `⏳ *Generating User and Spawning new bot\\.\\.\\.*`, { parse_mode: 'MarkdownV2' });
    
    // Auto-generate Magnus User and API keys
    (async () => {
      try {
        const magnusApi = require('./magnusApi');
        const newUserId = await magnusApi.createUser(targetTgId, targetUsername);
        if (!newUserId) {
           bot.sendMessage(chatId, `❌ Failed to create Magnus User\\. Check logs\\.`, { parse_mode: 'MarkdownV2' });
           return;
        }
        
        const apiCreds = await magnusApi.createApiKey(newUserId);
        if (!apiCreds) {
           bot.sendMessage(chatId, `❌ Failed to create API keys\\. Check logs\\.`, { parse_mode: 'MarkdownV2' });
           return;
        }
        
        // Whitelist the target Telegram user automatically
        dialer.permitUser(targetTgId);
        
        const { exec } = require('child_process');
        const pm2Name = `magnus-bot-${newUserId}`;
        
        const cmd = `TELEGRAM_BOT_TOKEN="${session.newBotConfig.token}" ` +
                    `MAGNUS_API_KEY="${apiCreds.apiKey}" ` +
                    `MAGNUS_API_SECRET="${apiCreds.apiSecret}" ` +
                    `MAGNUS_USER_ID="${newUserId}" ` +
                    `pm2 start /opt/magnus-bot/bot.js --name "${pm2Name}"`;
                    
        exec(cmd, (error, stdout, stderr) => {
          if (error) {
            console.error('[PM2 Spawn Error]', error);
            bot.sendMessage(chatId, `❌ Failed to spawn the bot\\.\n\`\`\`\n${error.message}\n\`\`\``, { parse_mode: 'MarkdownV2' });
            return;
          }
          const successMsg = `✅ *Success\\!*\nThe new bot has been spawned as \`${pm2Name}\` in PM2\\.\n\n` +
                             `*Auto\\-Generated Credentials:*\n` +
                             `• Magnus User ID: \`${newUserId}\`\n` +
                             `• API Key: \`${apiCreds.apiKey}\`\n` +
                             `• API Secret: \`${apiCreds.apiSecret}\`\n\n` +
                             `Telegram user \`${targetTgId}\` has been whitelisted\\!`;
          bot.sendMessage(chatId, successMsg, { parse_mode: 'MarkdownV2' });
        });
      } catch (err) {
        bot.sendMessage(chatId, `❌ Error: ${err.message}`);
      }
    })();
    return;
  }

  if (session.awaitingInput === 'delete_bot_id') {
    session.awaitingInput = null;
    const botUserId = parseInt(text);
    if (isNaN(botUserId) || botUserId <= 0) {
      bot.sendMessage(chatId, '⚠️ Invalid User ID\\. Please enter a valid number\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const pm2Name = `magnus-bot-${botUserId}`;
    bot.sendMessage(chatId, `⏳ *Deleting bot \`${pm2Name}\`\\.\\.\\.*`, { parse_mode: 'MarkdownV2' });
    
    const { exec } = require('child_process');
    exec(`pm2 delete ${pm2Name}`, (error, stdout, stderr) => {
      if (error) {
        if (error.message.includes('not found')) {
           bot.sendMessage(chatId, `❌ Bot \`${pm2Name}\` not found in PM2\\.`, { parse_mode: 'MarkdownV2' });
        } else {
           bot.sendMessage(chatId, `❌ Failed to delete bot\\.\n\`\`\`\n${dialer.escapeMarkdown(error.message)}\n\`\`\``, { parse_mode: 'MarkdownV2' });
        }
        return;
      }
      bot.sendMessage(chatId, `✅ *Bot Deleted*\n\`${pm2Name}\` has been removed from the server\\.`, { parse_mode: 'MarkdownV2' });
    });
    return;
  }

  // ─── Awaiting specific input from inline keyboard prompts ───────────
  if (session.awaitingInput === 'caller_id') {
    session.awaitingInput = null;
    const digits = text.replace(/[^\d]/g, '');
    if (digits.length >= 7) {
      dialer.updateCallerId(chatId, text);
      bot.sendMessage(
        chatId,
        `✅ *Caller ID Updated*\nAll future outbound calls will use: \`${dialer.escapeMarkdown(text)}\``,
        { parse_mode: 'MarkdownV2' }
      );
    } else {
      bot.sendMessage(
        chatId,
        '⚠️ Invalid Caller ID\\. Must contain at least 7 digits\\.',
        { parse_mode: 'MarkdownV2' }
      );
    }
    return;
  }

  if (session.awaitingInput === 'permit_user') {
    session.awaitingInput = null;
    const targetId = text.trim();
    if (targetId && /^\d+$/.test(targetId)) {
      dialer.permitUser(targetId);
      bot.sendMessage(
        chatId,
        `✅ Telegram User ID \`${targetId}\` added to the whitelist\\.`,
        { parse_mode: 'MarkdownV2' }
      );
    } else {
      bot.sendMessage(
        chatId,
        '⚠️ Please provide a valid numeric Telegram User ID\\.',
        { parse_mode: 'MarkdownV2' }
      );
    }
    return;
  }

  if (session.awaitingInput === 'revoke_user') {
    session.awaitingInput = null;
    const targetId = text.trim();
    if (targetId) {
      dialer.revokeUser(targetId);
      bot.sendMessage(
        chatId,
        `🚫 Telegram User ID \`${targetId}\` removed from the whitelist\\.`,
        { parse_mode: 'MarkdownV2' }
      );
    } else {
      bot.sendMessage(
        chatId,
        '⚠️ Please provide a valid Telegram User ID\\.',
        { parse_mode: 'MarkdownV2' }
      );
    }
    return;
  }

  // ─── Fallback: unknown input ────────────────────────────────────────
  bot.sendMessage(
    chatId,
    '❓ Unknown input\\. Use the buttons or type /help for available commands\\.',
    { parse_mode: 'MarkdownV2' }
  );
});

// ─── Utility: Download file from URL ─────────────────────────────────────────

function downloadFile(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
      // Handle redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadFile(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve(data));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────

process.on('SIGINT', () => {
  console.log('\n🛑 Shutting down bot...');
  bot.stopPolling();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n🛑 Shutting down bot...');
  bot.stopPolling();
  process.exit(0);
});
