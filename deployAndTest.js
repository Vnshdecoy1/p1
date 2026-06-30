const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const HOST = '87.120.165.229';
const PASS = 'yPDCqtln68l0';

function runCmd(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, (error, stdout, stderr) => {
      if (error) {
        reject({ error, stdout, stderr });
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

async function checkSsh() {
  try {
    await runCmd(`nc -z -w 3 ${HOST} 22`);
    return true;
  } catch (err) {
    return false;
  }
}

async function main() {
  console.log('🔄 Checking SSH availability...');
  let connected = false;
  let attempts = 0;
  
  while (!connected && attempts < 40) {
    attempts++;
    connected = await checkSsh();
    if (!connected) {
      console.log(`[Attempt ${attempts}] SSH is still blocked. Waiting 15 seconds...`);
      await new Promise(r => setTimeout(r, 15000));
    }
  }

  if (!connected) {
    console.error('❌ SSH port did not open. Please run the script again later.');
    process.exit(1);
  }

  console.log('✅ SSH is open! Starting deployment and testing...');

  try {
    // 1. Copy fixed files to remote server
    console.log('📤 Uploading code changes...');
    const filesToUpload = ['bot.js', 'dialer.js', 'magnusApi.js', 'testApi.js'];
    for (const file of filesToUpload) {
      const srcPath = path.join(__dirname, file);
      const destPath = `/opt/magnus-bot/${file}`;
      console.log(`   Uploading ${file}...`);
      await runCmd(`sshpass -p '${PASS}' scp -o StrictHostKeyChecking=no "${srcPath}" root@${HOST}:"${destPath}"`);
    }

    // 2. Restart the bot on the server
    console.log('🔄 Restarting bot on the remote server...');
    const killCmd = `sshpass -p '${PASS}' ssh -o StrictHostKeyChecking=no root@${HOST} "pkill -f '[b]ot.js' || true"`;
    await runCmd(killCmd);

    const startCmd = `sshpass -p '${PASS}' ssh -o StrictHostKeyChecking=no root@${HOST} "cd /opt/magnus-bot && (nohup node bot.js > bot.log 2>&1 &) >/dev/null 2>&1"`;
    await runCmd(startCmd);
    console.log('🤖 Bot process restarted.');

    // 3. Run the API tests on the remote server
    console.log('🧪 Running API Integration tests on the remote server...');
    const testCmd = `sshpass -p '${PASS}' ssh -o StrictHostKeyChecking=no root@${HOST} "cd /opt/magnus-bot && node testApi.js"`;
    const { stdout } = await runCmd(testCmd);
    console.log('\n=== Test Results ===');
    console.log(stdout);

    console.log('🎉 Deployment and testing completed successfully!');
  } catch (err) {
    console.error('❌ Error during deployment/test:', err);
  }
}

main();
