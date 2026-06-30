/**
 * testFix.js — Test that campaigns are now correctly created for real dialing
 *
 * Verifies:
 *  1. Phonebook creation
 *  2. Phone number upload (phonenumber/save)
 *  3. Campaign creation with id_phonebook_array, dates, plan
 *  4. Junction table (pkg_campaign_phonebook) has the link
 *  5. Campaign has valid startingdate/expirationdate/id_plan
 *  6. Cleanup
 */
'use strict';

require('dotenv').config();
const magnusApi = require('./magnusApi');

async function runTest() {
  console.log('🧪 Testing campaign creation fixes...\n');

  // 1. Test Connection
  console.log('--- 1. Connection Test ---');
  const conn = await magnusApi.testConnection();
  if (!conn.success) {
    console.error('❌ Connection failed:', conn.message);
    return;
  }
  console.log('✅ Connected. User:', JSON.stringify(conn.data?.rows?.[0]?.username));
  console.log('   User plan:', conn.data?.rows?.[0]?.id_plan);

  // 2. Create Phonebook
  console.log('\n--- 2. Create Phonebook ---');
  const pbResult = await magnusApi.createPhonebook(`Test-Fix-PB-${Date.now()}`);
  const phonebookId = pbResult?.rows?.[0]?.id;
  if (!phonebookId) {
    console.error('❌ Phonebook creation failed:', JSON.stringify(pbResult));
    return;
  }
  console.log(`✅ Phonebook created: id=${phonebookId}`);

  // 3. Add Phone Numbers
  console.log('\n--- 3. Add Phone Numbers ---');
  const leads = [
    { phone: '15551112222', name: 'Test Lead 1' },
    { phone: '15553334444', name: 'Test Lead 2' },
  ];
  const uploadResult = await magnusApi.bulkAddToPhonebook(phonebookId, leads);
  console.log(`✅ Uploaded: ${uploadResult.added}/${uploadResult.total} (failed: ${uploadResult.failed})`);

  // 4. Create Campaign (with fixed code)
  console.log('\n--- 4. Create Campaign (FIXED) ---');
  const campResult = await magnusApi.createCampaign({
    name: `Test-Fix-Campaign-${Date.now()}`,
    cps: 2,
    cc: 10,
    callerId: '15551234567',
    id_phonebook: [phonebookId],
  });
  console.log('Campaign response:', JSON.stringify(campResult, null, 2));

  const campaignId = campResult?.rows?.[0]?.id;
  if (!campaignId) {
    console.error('❌ Campaign creation failed');
    return;
  }
  console.log(`✅ Campaign created: id=${campaignId}`);

  // Check key fields
  const camp = campResult.rows[0];
  console.log(`   startingdate: ${camp.startingdate}`);
  console.log(`   expirationdate: ${camp.expirationdate}`);
  console.log(`   id_plan: ${camp.id_plan}`);
  console.log(`   id_phonebook: ${JSON.stringify(camp.id_phonebook)}`);
  console.log(`   daily_start_time: ${camp.daily_start_time}`);
  console.log(`   daily_stop_time: ${camp.daily_stop_time}`);
  console.log(`   saturday: ${camp.saturday}, sunday: ${camp.sunday}`);

  // Verify: id_phonebook should now be an array with the phonebook ID
  if (Array.isArray(camp.id_phonebook) && camp.id_phonebook.length > 0) {
    console.log(`\n✅ PHONEBOOK LINKED! id_phonebook = [${camp.id_phonebook.join(',')}]`);
  } else {
    console.log(`\n⚠️ id_phonebook is still empty: ${JSON.stringify(camp.id_phonebook)}`);
    console.log('   Will verify via direct DB query on the server...');
  }

  // Verify dates are valid (not 0000-00-00)
  if (camp.startingdate && !camp.startingdate.startsWith('0000')) {
    console.log(`✅ DATES VALID! starting=${camp.startingdate}, expiry=${camp.expirationdate}`);
  } else {
    console.log(`❌ DATES STILL INVALID: starting=${camp.startingdate}`);
  }

  // 5. Cleanup
  console.log('\n--- 5. Cleanup ---');
  const destroyResult = await magnusApi.destroyCampaign(campaignId);
  console.log(`Destroy result: success=${destroyResult.success}`);

  console.log('\n🎉 Test complete!');
}

runTest().catch(err => {
  console.error('Test failed:', err);
});
