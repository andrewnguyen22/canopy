const assert = require('node:assert/strict');
const hre = require('hardhat');
const { submitBid, publishWinner } = require('../client.cjs');
const { finalizedRound, sourceKey, relayStep, canopy, base64 } = require('../bridge.cjs');
const { setTimeout: sleep } = require('node:timers/promises');

async function deploy(recipients, expiry = 500n, freshOperator = false) {
  const [operator, first, second] = await hre.ethers.getSigners();
  // A fresh EVM deployment address also lets integration tests repeat on a persistent Canopy node.
  const deployer = freshOperator ? hre.ethers.Wallet.createRandom().connect(hre.ethers.provider) : operator;
  if (freshOperator) await (await operator.sendTransaction({ to: deployer.address, value: hre.ethers.parseEther('1') })).wait();
  const auction = await hre.ethers.deployContract('SealedBid', [
    [first.address, second.address], recipients || [first.address, second.address], 1, 1, 50000, expiry,
  ], deployer);
  await auction.waitForDeployment();
  return { auction, first, second };
}
const client = signer => hre.cofhe.createClientWithBatteries(signer);

describe('sealed comparison', function () {
  for (const [a, b, winner] of [[0n, 0n, 0], [4n, 9n, 1], [(1n << 64n) - 1n, 3n, 0]]) {
    it('reveals the correct recipient for ' + a + ' vs ' + b, async function () {
      const { auction, first, second } = await deploy();
      const firstClient = await client(first);
      const secondClient = await client(second);
      await assert.rejects(auction.connect(first).activate());
      await assert.rejects(auction.publish(false, '0x'));
      await (await auction.activate()).wait();
      const receipt = await submitBid(auction.connect(second), secondClient, b);
      const tx = await hre.ethers.provider.getTransaction(receipt.hash);
      const [input] = auction.interface.decodeFunctionData("bid", tx.data);
      const acl = await hre.cofhe.mocks.getMockACL();
      assert.equal(await acl.globalAllowed(input), false);
      await assert.rejects(submitBid(auction.connect(second), secondClient, b));
      assert.equal(await auction.secondWins(), hre.ethers.ZeroHash);
      await submitBid(auction.connect(first), firstClient, a);
      assert.equal(await acl.globalAllowed(await auction.secondWins()), true);
      assert.equal(await acl.globalAllowed(input), false);
      const proof = await firstClient.decryptForTx(await auction.secondWins()).withoutACP().execute();
      await assert.rejects(auction.publish(proof.decryptedValue === 0n, proof.signature));
      await publishWinner(auction, firstClient);
      assert.equal(await auction.winner(), [first.address, second.address][winner].toLowerCase());
      await assert.rejects(auction.publish(Boolean(winner), proof.signature));
      const round = await finalizedRound(auction, hre.ethers.provider);
      assert.equal(round.winner, await auction.winner());
    });
  }
});

// Opt-in integration against a disposable, separately running Canopy node.
// Use three dedicated funded BLS keys; see README for environment variables.
(process.env.CANOPY_E2E === '1' ? describe : describe.skip)('Canopy settlement', function () {
  this.timeout(240000);
  const cfg = { canopyNetwork: 1, canopyChain: 1, fee: '10000',
    canopyRpc: process.env.CANOPY_RPC, pluginRpc: process.env.PLUGIN_RPC };
  const keys = [process.env.RELAYER_KEY, process.env.FIRST_KEY, process.env.SECOND_KEY];
  const recipients = () => keys.slice(1).map(key => canopy(cfg, '0x', key).address());
  async function balance(address) {
    const r = await fetch(new URL('/v1/query/account', cfg.canopyRpc), { method: 'POST',
      body: JSON.stringify({ address: address.slice(2) }) });
    assert.ok(r.ok); return BigInt((await r.json()).amount);
  }
  async function until(fn) {
    for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(500); }
    throw new Error('Timed out waiting for committed Canopy state');
  }
  async function setup(blocks, expiry) {
    const players = recipients();
    const height = await canopy(cfg, '0x', keys[0]).height();
    const { auction, first, second } = await deploy(players, expiry ?? height + blocks, true);
    const provider = hre.ethers.provider;
    const source = sourceKey((await provider.getNetwork()).chainId, await auction.getAddress());
    const ledgers = keys.map(key => canopy(cfg, source, key));
    const [ledger] = ledgers;
    const ctx = { config: cfg, source, provider, contract: auction, ledger, getClient: () => client(first) };
    assert.equal(await relayStep(ctx), 'opening escrow');
    await until(() => ledger.state());
    async function join(slot) {
      await ledgers[slot + 1].send('joinAuction', { player: base64(players[slot]), stake: '50000' });
      await until(async () => (await ledger.state()).deposits & (1 << slot));
    }
    return { ctx, ledger, players, auction, first, second, join };
  }
  it('locks both deposits and pays the verified final winner once', async function () {
    const { ctx, ledger, players, auction, first, second, join } = await setup(150n);
    const before = await Promise.all(players.map(balance));
    await join(0); await join(1);
    assert.deepEqual(await Promise.all(players.map(balance)), before.map(n => n - 60000n));
    assert.equal(await relayStep(ctx), 'bidding enabled');
    await submitBid(auction.connect(first), await client(first), 19n);
    await submitBid(auction.connect(second), await client(second), 27n);
    assert.equal(await relayStep(ctx), 'winner published');
    assert.equal(await relayStep(ctx), 'submitting winner');
    await until(async () => (await ledger.state()).status === 'SETTLED');
    assert.equal(await relayStep(ctx), 'SETTLED');
    assert.deepEqual(await Promise.all(players.map(balance)), [before[0] - 60000n, before[1] + 40000n]);
  });
  it('refunds partial and fully funded auctions sharing an expiry with the relay stopped', async function () {
    const partial = await setup(18n);
    const expiry = await partial.auction.expiry();
    const full = await setup(0n, expiry);
    const before = await Promise.all(full.players.map(balance));
    await partial.join(0);
    await full.join(0);
    await full.join(1);
    assert.deepEqual(await Promise.all(full.players.map(balance)), [before[0] - 120000n, before[1] - 60000n]);
    for (const { ledger } of [partial, full]) {
      await until(async () => (await ledger.state()).status === 'REFUNDED');
    }
    assert.deepEqual(await Promise.all(full.players.map(balance)), [before[0] - 20000n, before[1] - 10000n]);
  });
});
