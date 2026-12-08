const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { concat, getBytes, toBeHex, ZeroAddress } = require('ethers');
const { publishWinner } = require('./client.cjs');
const artifact = require('./artifacts/contracts/SealedBid.sol/SealedBid.json');
const signer = path.join(__dirname, 'auction-sign');
const base64 = hex => Buffer.from(getBytes(hex)).toString('base64');

function sourceKey(chain, address) {
  return concat([toBeHex(chain, 8), address]);
}

function canopy(config, source, keyFile) {
  const env = { ...process.env, CANOPY_KEY_FILE: keyFile };
  async function post(route, body) {
    const r = await fetch(new URL(route, config.canopyRpc), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error('Canopy RPC ' + r.status + ' ' + await r.text());
    return r.json();
  }
  async function height() { return BigInt((await post('/v1/query/height', '{}')).height); }
  async function state() {
    const r = await fetch(new URL('/auction/' + source.slice(2), config.pluginRpc), { signal: AbortSignal.timeout(15000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('Auction RPC ' + r.status);
    return r.json();
  }
  async function send(type, fields) {
    const input = JSON.stringify({ type, msg: { source: base64(source), ...fields }, height: String(await height()),
      network: String(config.canopyNetwork), chain: String(config.canopyChain), fee: String(config.fee) });
    // Forward the exact signed JSON. Parsing it in JavaScript would round large uint64 fields.
    const wire = execFileSync(signer, [], { input, env, encoding: 'utf8' });
    return post('/v1/tx', wire);
  }
  function address() { return execFileSync(signer, ['address'], { env, encoding: 'utf8' }).trim(); }
  return { height, state, send, address };
}

// Read code and state from one finalized block. The hash is included in the signed Canopy receipt.
async function finalizedRound(contract, provider) {
  const block = await provider.getBlock('finalized');
  if (!block?.hash) throw new Error('EVM RPC must support finalized blocks');
  const address = await contract.getAddress();
  const tag = { blockHash: block.hash, requireCanonical: true };
  const code = await provider.send('eth_getCode', [address, tag]);
  if (code === '0x') return null;
  if (code.toLowerCase() !== artifact.deployedBytecode.toLowerCase()) throw new Error('Unexpected auction bytecode');
  async function read(method, args = []) {
    const data = contract.interface.encodeFunctionData(method, args);
    const result = await provider.send('eth_call', [{ to: address, data }, tag]);
    return contract.interface.decodeFunctionResult(method, result)[0];
  }
  const [first, second, stake, expiry, network, chain, winner] = await Promise.all([
    read('recipients', [0]), read('recipients', [1]), read('stake'), read('expiry'),
    read('canopyNetwork'), read('canopyChain'), read('winner'),
  ]);
  return { first: base64(first), second: base64(second), stake: String(stake), expiry: String(expiry),
    network, chain, winner, blockHash: block.hash };
}

function verifyTerms(config, source, round, state) {
  if (round.network !== BigInt(config.canopyNetwork) || round.chain !== BigInt(config.canopyChain)) {
    throw new Error('Wrong Canopy destination');
  }
  if (!state) return;
  const terms = state.terms;
  if (terms.source !== base64(source) || ['first', 'second', 'stake', 'expiry'].some(k => terms[k] !== round[k])) {
    throw new Error('Canopy escrow differs from finalized contract terms');
  }
}

async function relayStep({ config, source, contract, provider, ledger, getClient }) {
  const state = await ledger.state();
  if (state && state.status !== 'OPEN') return state.status;
  const round = await finalizedRound(contract, provider);
  if (!round) return 'waiting for deployment finality';
  verifyTerms(config, source, round, state);
  if (await ledger.height() >= BigInt(round.expiry)) return state ? 'waiting for refund commit' : 'EXPIRED';
  if (!state) {
    const { first, second, stake, expiry } = round;
    await ledger.send('openAuction', { first, second, stake, expiry });
    return 'opening escrow';
  }
  if (state.deposits !== 3) return 'waiting for deposits';
  if (round.winner !== ZeroAddress) {
    await ledger.send('settleAuction', { winner: base64(round.winner), finalizedBlock: base64(round.blockHash) });
    return 'submitting winner';
  }
  if (!(await contract.active())) {
    await (await contract.activate()).wait();
    return 'bidding enabled';
  }
  if (await contract.winner() !== ZeroAddress) return 'waiting for result finality';
  if (await contract.submitted(0) && await contract.submitted(1)) {
    await publishWinner(contract, await getClient());
    return 'winner published';
  }
  return 'waiting for bids';
}

async function relay(ctx) {
  let previous;
  for (;;) {
    try {
      const status = await relayStep(ctx);
      if (status !== previous) console.log(status);
      previous = status;
      if (['SETTLED', 'REFUNDED', 'EXPIRED'].includes(status)) return;
      // Wait for a commit before rebroadcasting after an RPC or process interruption.
      if (status === 'opening escrow' || status === 'submitting winner') {
        for (let i = 0; i < 15; i++) {
          await sleep(2000);
          const state = await ctx.ledger.state();
          if (state && (status === 'opening escrow' || state.status !== 'OPEN')) break;
        }
      } else {
        await sleep(5000);
      }
    } catch (err) {
      console.error('Relay retry:', err.shortMessage || err.message);
      await sleep(10000);
    }
  }
}

module.exports = { canopy, finalizedRound, verifyTerms, relayStep, relay, sourceKey, base64 };
