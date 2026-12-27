// TEMPORARY, remove after testing: fixed login codes for the test accounts A-F in the dev database.
// Works in every environment, so don't release it to production.
const TEST_OTPS = {
  "7000000001": 111111,
  "7000000002": 111111,
  "7000000003": 111111,
  "7000000004": 111111,
  "7000000005": 111111,
  "7000000006": 111111,
};

const testOtp = (phone) => TEST_OTPS[phone];

module.exports = { testOtp };
