require('@nomicfoundation/hardhat-ethers');
require('@cofhe/hardhat-plugin');
const { subtask } = require('hardhat/config');
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require('hardhat/builtin-tasks/task-names');

// Use the same npm-pinned compiler in CI and offline local runs.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD).setAction(async ({ solcVersion }, _, fallback) => {
  if (solcVersion !== '0.8.28') return fallback();
  return { compilerPath: require.resolve('solc/soljson.js'), isSolcJs: true,
    version: solcVersion, longVersion: require('solc').version() };
});
module.exports = {
  solidity: { version: '0.8.28', settings: { evmVersion: 'cancun', optimizer: { enabled: true, runs: 200 } } },
  mocha: { timeout: 90000 },
};
