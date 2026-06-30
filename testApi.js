/**
 * testApi.js
 * Test script for Magnus Billing API integration
 */
'use strict';

require('dotenv').config();
const magnusApi = require('./magnusApi');

async function runTests() {
  console.log('🧪 Starting Magnus Billing API integration tests...');
  
  // 1. Test Connection
  console.log('\n--- 1. Testing Connection ---');
  const connResult = await magnusApi.testConnection();
  console.log('Connection result:', connResult);
  if (!connResult.success) {
    console.error('❌ Connection failed. Stopping tests.');
    return;
  }

  // 2. Create a Phonebook
  console.log('\n--- 2. Creating Phonebook ---');
  const pbName = `Test-PB-${Date.now()}`;
  const pbResult = await magnusApi.createPhonebook(pbName);
  console.log('Phonebook result:', pbResult);
  const phonebookId = pbResult?.rows?.[0]?.id || pbResult?.id || pbResult?.id_phonebook;
  if (!phonebookId) {
    console.error('❌ Failed to get phonebook ID. Response:', JSON.stringify(pbResult));
    return;
  }
  console.log(`✅ Phonebook created successfully with ID: ${phonebookId}`);

  // 3. Add Phonebook Entries
  console.log('\n--- 3. Adding Contacts to Phonebook ---');
  const testLeads = [
    { phone: '15550199001', name: 'John Doe', email: 'john@example.com' },
    { phone: '15550199002', name: 'Jane Smith', email: 'jane@example.com' }
  ];
  const uploadResult = await magnusApi.bulkAddToPhonebook(phonebookId, testLeads);
  console.log('Bulk add result:', uploadResult);

  // 4. Create a Campaign
  console.log('\n--- 4. Creating Campaign ---');
  const campResult = await magnusApi.createCampaign({
    name: `Test-Campaign-${Date.now()}`,
    cps: 3,
    cc: 15,
    callerId: '15551234567',
    id_phonebook: phonebookId
  });
  console.log('Campaign result:', campResult);
  const campaignId = campResult?.rows?.[0]?.id || campResult?.id;
  if (!campaignId) {
    console.error('❌ Failed to get campaign ID. Response:', JSON.stringify(campResult));
    return;
  }
  console.log(`✅ Campaign created successfully with ID: ${campaignId}`);

  // 5. List Campaigns
  console.log('\n--- 5. Listing Campaigns ---');
  const listResult = await magnusApi.listCampaigns({ limit: 10 });
  console.log(`Found ${listResult?.rows?.length || 0} campaigns.`);
  const found = listResult?.rows?.find(c => String(c.id) === String(campaignId));
  if (found) {
    console.log(`✅ Created campaign verified in list! Status: ${found.status}, Name: ${found.name}`);
  } else {
    console.log('⚠️ Campaign not found in list (might be on another page or filtered).');
  }

  // 6. Update/Pause Campaign
  console.log('\n--- 6. Pausing Campaign ---');
  const pauseResult = await magnusApi.pauseCampaign(campaignId);
  console.log('Pause result:', pauseResult);

  // 7. Update/Resume Campaign
  console.log('\n--- 7. Resuming Campaign ---');
  const resumeResult = await magnusApi.resumeCampaign(campaignId);
  console.log('Resume result:', resumeResult);

  // 8. Destroy Campaign
  console.log('\n--- 8. Destroying Campaign ---');
  const destroyResult = await magnusApi.destroyCampaign(campaignId);
  console.log('Destroy result:', destroyResult);

  console.log('\n✅ All API Integration tests completed!');
}

runTests().catch(err => {
  console.error('Test suite failed:', err);
});
