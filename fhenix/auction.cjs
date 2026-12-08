const fs = require('node:fs');
const { JsonRpcProvider, Wallet, Contract, ContractFactory, getAddress } = require('ethers');
const { sepolia, baseSepolia, arbSepolia } = require('@cofhe/sdk/chains');
const { createCofheClient, createCofheConfig } = require('@cofhe/sdk/node');
const { Ethers6Adapter } = require('@cofhe/sdk/adapters');
const { submitBid } = require('./client.cjs');
const { canopy, relay, sourceKey, base64, finalizedRound, verifyTerms } = require('./bridge.cjs');
const artifact = require('./artifacts/contracts/SealedBid.sol/SealedBid.json');

async function main() {
  const [command, file] = process.argv.slice(2);
  if (!file || !['deploy', 'join', 'bid', 'relay', 'status'].includes(command)) {
    throw new Error('Usage: npm run auction -- deploy|join|bid|relay|status round.json');
  }
  const cfg = JSON.parse(fs.readFileSync(file));
  const provider = new JsonRpcProvider(cfg.evmRpc);
  const { chainId } = await provider.getNetwork();
  const chain = [sepolia, baseSepolia, arbSepolia].find(c => BigInt(c.id) === chainId);
  if (!chain || chainId !== BigInt(cfg.evmChain)) throw new Error('Expected configured CoFHE testnet');
  const needsWallet = ['deploy', 'bid', 'relay'].includes(command);
  const wallet = needsWallet ? new Wallet(fs.readFileSync(process.env.EVM_KEY_FILE, 'utf8').trim(), provider) : null;
  if (command === 'deploy') {
    const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
    const contract = await factory.deploy(cfg.bidders, cfg.recipients, cfg.canopyNetwork, cfg.canopyChain, cfg.stake, cfg.expiry);
    await contract.waitForDeployment();
    console.log(await contract.getAddress());
    return;
  }
  const address = getAddress(cfg.contract);
  const contract = new Contract(address, artifact.abi, wallet || provider);
  const source = sourceKey(chainId, address);
  const ledger = canopy(cfg, source, process.env.CANOPY_KEY_FILE);
  if (command === 'status') { console.log(JSON.stringify(await ledger.state(), null, 2)); return; }
  let client;
  async function getClient() {
    if (!client) {
      const connected = createCofheClient(createCofheConfig({ supportedChains: [chain] }));
      const { publicClient, walletClient } = await Ethers6Adapter(provider, wallet);
      await connected.connect(publicClient, walletClient);
      client = connected;
    }
    return client;
  }
  if (command === 'relay') {
    if (getAddress(await contract.operator()) !== wallet.address) throw new Error('Wrong EVM operator key');
    return relay({ config: cfg, source, contract, provider, ledger, getClient });
  }
  const round = await finalizedRound(contract, provider);
  const state = await ledger.state();
  if (!round || state?.status !== 'OPEN' || await ledger.height() >= BigInt(state.terms.expiry)) throw new Error('No open escrow');
  verifyTerms(cfg, source, round, state);
  if (command === 'join') {
    const player = base64(ledger.address());
    if (![round.first, round.second].includes(player) || round.stake !== String(cfg.stake) || round.expiry !== String(cfg.expiry)) {
      throw new Error('Check the configured stake, expiry and participant');
    }
    const slot = player === round.first ? 0 : 1;
    for (let i = 0; i < 2; i++) {
      if (getAddress(await contract.bidders(i)) !== getAddress(cfg.bidders[i]) ||
          base64(cfg.recipients[i]) !== [round.first, round.second][i]) throw new Error('Player mapping differs from round file');
    }
    if (state.deposits & (1 << slot)) throw new Error('Already joined');
    console.log(await ledger.send('joinAuction', { player, stake: round.stake }));
    return;
  }
  if (state.deposits !== 3 || !(await contract.active())) throw new Error('Awaiting funded escrow and activation');
  const input = fs.readFileSync(0, 'utf8').trim();
  if (!/^\d{1,20}$/.test(input)) throw new Error('Pass one unsigned decimal bid on stdin');
  const receipt = await submitBid(contract, await getClient(), BigInt(input));
  console.log(receipt.hash);
}

main().catch(err => { console.error(err.shortMessage || err.message); process.exitCode = 1; });
