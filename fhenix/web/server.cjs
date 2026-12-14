const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  Wallet,
  Contract,
  ContractFactory,
  JsonRpcProvider,
  parseEther,
  formatEther,
  getCreateAddress,
  ZeroAddress,
  keccak256,
  isHexString,
} = require('ethers');
const { arbSepolia } = require('@cofhe/sdk/chains');
const { createCofheClient, createCofheConfig } = require('@cofhe/sdk/node');
const { Ethers6Adapter } = require('@cofhe/sdk/adapters');
const { relayStep, canopy, sourceKey, base64 } = require('../bridge.cjs');
const artifact = require('../artifacts/contracts/SealedBid.sol/SealedBid.json');

const root = path.resolve(__dirname, '..');
const previousDemo = path.join(root, '.cache/recording');
const defaultChain = fs.existsSync(path.join(previousDemo, 'network.json'))
  ? previousDemo
  : path.join(root, '.cache/web-canopy');
const canopyDir = path.resolve(process.env.CANOPY_DEMO_DIR || defaultChain);
const cfg = JSON.parse(fs.readFileSync(path.join(canopyDir, 'network.json')));
const dir = path.resolve(process.env.WEB_DEMO_DIR || path.join(root, '.cache/testnet'));
fs.mkdirSync(dir, { mode: 0o700, recursive: true });
const walletFile = path.join(dir, 'wallets.json');
if (!fs.existsSync(walletFile)) {
  fs.writeFileSync(
    walletFile,
    JSON.stringify(Array.from({ length: 3 }, () => Wallet.createRandom().privateKey)),
    { mode: 0o600, flag: 'wx' },
  );
}
const provider = new JsonRpcProvider('https://sepolia-rollup.arbitrum.io/rpc');
const [operator, ...players] = JSON.parse(fs.readFileSync(walletFile)).map(
  (key) => new Wallet(key, provider),
);
const roles = ['Alice', 'Bob'];
const recipients = roles.map((role) => cfg.players[role]);
const stake = '1000000';
const budget = parseEther('0.003');
const key = (role) => path.join(canopyDir, role + '.key');
const file = path.join(dir, 'round.json');
let round = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null;
function save() {
  fs.writeFileSync(file + '.next', JSON.stringify(round), { mode: 0o600 });
  fs.renameSync(file + '.next', file);
}
let client;
async function getClient() {
  if (!client) {
    const next = createCofheClient(createCofheConfig({ supportedChains: [arbSepolia] }));
    const { publicClient, walletClient } = await Ethers6Adapter(provider, operator);
    await next.connect(publicClient, walletClient);
    client = next;
  }
  return client;
}
function context() {
  if (round.canopyRelay !== cfg.players.relay || round.recipients?.join() !== recipients.join()) {
    throw Error('Select the Canopy data directory used when this round was deployed.');
  }
  const source = sourceKey(arbSepolia.id, round.address);
  return {
    config: cfg,
    source,
    provider,
    contract: new Contract(round.address, artifact.abi, operator),
    ledger: canopy(cfg, source, key('relay')),
    getClient,
  };
}

let relayMessage = '',
  relayError = '',
  chainChecked = 0;
let pendingOperations = 0,
  operations = Promise.resolve();
function serialize(operation) {
  pendingOperations++;
  const result = operations.then(operation).finally(() => {
    pendingOperations--;
  });
  operations = result.catch(() => {});
  return result;
}
async function checkChain() {
  const network = await provider.getNetwork();
  if (network.chainId !== BigInt(arbSepolia.id)) throw Error('Expected Arbitrum Sepolia.');
  if (Date.now() - chainChecked < 60000) return;
  const book = new Contract(
    '0xC0F4e00E531a2B086492Ae3DCC1515038307196b',
    ['function getTm(uint256) view returns(address)'],
    provider,
  );
  const manager = await book.getTm(1);
  if (manager === ZeroAddress || (await provider.getCode(manager)) === '0x')
    throw Error('CoFHE Task Manager unavailable.');
  chainChecked = Date.now();
}
async function state() {
  const ctx = round && context();
  const [balance, nonce, height, escrow, block, code] = await Promise.all([
    provider.getBalance(operator.address),
    provider.getTransactionCount(operator.address, 'pending'),
    canopy(cfg, '0x', key('relay')).height(),
    ctx?.ledger.state(),
    provider.getBlockNumber(),
    ctx ? provider.getCode(round.address) : Promise.resolve('0x'),
    checkChain(),
  ]);
  const live = code !== '0x';
  if (live && code.toLowerCase() !== artifact.deployedBytecode.toLowerCase())
    throw Error('Unexpected auction contract code.');
  const [active, a, b, winner] = live
    ? await Promise.all([
        ctx.contract.active(),
        ctx.contract.submitted(0),
        ctx.contract.submitted(1),
        ctx.contract.winner(),
      ])
    : [false, false, false, ZeroAddress];
  const status = round?.failed
    ? 'FAILED'
    : escrow?.status || (round && BigInt(height) >= BigInt(round.expiry) ? 'EXPIRED' : null);
  return {
    operator: operator.address,
    players: players.map((p) => p.address),
    balance: formatEther(balance),
    funded: balance >= budget,
    height: String(height),
    block,
    contract: round?.address || null,
    previewContract: round?.address || getCreateAddress({ from: operator.address, nonce }),
    expiry: round?.expiry || null,
    status,
    deposits: escrow?.deposits || 0,
    bids: [a, b],
    active,
    winner: escrow?.winner ? roles[recipients.map(base64).indexOf(escrow.winner)] : null,
    published: winner !== ZeroAddress,
    receipts: round?.receipts || {},
    relayMessage,
    relayError,
    finalizedBlock: escrow?.finalizedBlock
      ? '0x' + Buffer.from(escrow.finalizedBlock, 'base64').toString('hex')
      : null,
  };
}
async function deploy(s) {
  if (round && !['SETTLED', 'REFUNDED', 'EXPIRED', 'FAILED'].includes(s.status))
    throw Error('A round is already in progress.');
  if (!s.funded) throw Error('Fund the demo gas wallet with 0.003 Arbitrum Sepolia ETH.');
  const expiry = String(BigInt(s.height) + 16000n);
  const tx = await new ContractFactory(artifact.abi, artifact.bytecode, operator).getDeployTransaction(
    players.map((p) => p.address),
    recipients,
    cfg.canopyNetwork,
    cfg.canopyChain,
    stake,
    expiry,
  );
  const populated = await operator.populateTransaction(tx);
  const raw = await operator.signTransaction(populated);
  round = {
    canopyRelay: cfg.players.relay,
    recipients,
    address: getCreateAddress({ from: operator.address, nonce: populated.nonce }),
    expiry,
    raw,
    receipts: { deployment: keccak256(raw) },
  };
  relayMessage = '';
  relayError = '';
  save(); // Persist the signed deployment before broadcast so an interrupted request can resume.
  await provider.broadcastTransaction(raw);
}
async function act(action, data) {
  const s = await state();
  if (action === 'deploy') return deploy(s);
  const slot = data.slot;
  if (!round || data.contract !== round.address || ![0, 1].includes(slot))
    throw Error('Refresh to select a current participant.');
  if (s.status !== 'OPEN' || BigInt(s.height) >= BigInt(round.expiry))
    throw Error('Wait for an open Canopy escrow.');
  const { source, contract } = context();
  if (action === 'join') {
    if (s.deposits & (1 << slot)) throw Error('This stake is already locked.');
    const ledger = canopy(cfg, source, key(roles[slot]));
    if (ledger.address().toLowerCase() !== recipients[slot].toLowerCase())
      throw Error('Unexpected Canopy signer.');
    await ledger.send('joinAuction', { player: base64(recipients[slot]), stake });
    for (let i = 0; i < 20; i++) {
      if ((await ledger.state())?.deposits & (1 << slot)) return;
      await sleep(500);
    }
    throw Error('Deposit broadcast. Waiting for Canopy confirmation.');
  }
  if (action !== 'bid' || !s.active || s.deposits !== 3 || s.bids[slot])
    throw Error('Bidding is unavailable for this participant.');
  if (!isHexString(data.handle, 32) || !isHexString(data.proof, 65))
    throw Error('Expected a ciphertext handle and verifier signature.');
  const wallet = players[slot],
    allowance = parseEther('0.0006');
  const balance = await provider.getBalance(wallet.address);
  if (balance < allowance)
    await (await operator.sendTransaction({ to: wallet.address, value: allowance - balance })).wait();
  const tx = await contract.connect(wallet).bid(data.handle, data.proof);
  round.receipts['bid' + slot] = tx.hash;
  save();
  await tx.wait();
}
async function tick() {
  if (!round || round.finished) return;
  try {
    await checkChain();
    if (round.raw) {
      const receipt = await provider.getTransactionReceipt(round.receipts.deployment);
      if (!receipt) {
        if (!(await provider.getTransaction(round.receipts.deployment)))
          await provider.broadcastTransaction(round.raw);
        return;
      }
      if (!receipt.status) {
        round.finished = true;
        round.failed = true;
      }
      delete round.raw;
      save();
      if (round.failed) throw Error('Deployment reverted.');
    }
    relayMessage = await relayStep(context());
    relayError = '';
    if (['SETTLED', 'REFUNDED', 'EXPIRED'].includes(relayMessage)) {
      round.finished = true;
      save();
    }
  } catch (err) {
    relayError = err.shortMessage || err.message;
  }
}

const port = Number(process.env.PORT || 4173);
const origin = 'http://127.0.0.1:' + port;
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
};
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
http
  .createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers.host !== new URL(origin).host)
      return json(res, 403, { error: 'Use the local demo URL.' });
    const url = req.url;
    try {
      if (req.method === 'GET' && url === '/api/state') return json(res, 200, await state());
      if (req.method === 'POST' && ['/api/deploy', '/api/join', '/api/bid'].includes(url)) {
        if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json')
          return json(res, 403, { error: 'Use the demo interface.' });
        let body = '';
        for await (const part of req) {
          body += part;
          if (body.length > 2048) throw Error('Request too large.');
        }
        if (pendingOperations > 2)
          return json(res, 409, { error: 'A transaction is already queued. Wait for confirmation.' });
        await serialize(() => act(url.slice(5), JSON.parse(body)));
        return json(res, 200, { ok: true });
      }
      if (req.method !== 'GET') return json(res, 404, {});
      let target;
      if (['/', '/app.js', '/style.css'].includes(url))
        target = path.join(__dirname, url === '/' ? 'index.html' : url.slice(1));
      if (/^\/crypto\/(?:[\w-]+\/)*[\w.-]+\.(js|wasm)$/.test(url))
        target = path.join(root, '.cache/web-assets', url.slice(8));
      if (!target || !fs.existsSync(target)) return json(res, 404, {});
      res.setHeader('Content-Type', mime[path.extname(target)]);
      fs.createReadStream(target).pipe(res);
    } catch (err) {
      json(res, 400, { error: err.shortMessage || err.message });
    }
  })
  .listen(port, '127.0.0.1', () => console.log('Sealed-bid auction at ' + origin));
setInterval(() => {
  if (round && !round.finished && !pendingOperations) serialize(tick);
}, 7000);
