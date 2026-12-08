const { Encryptable } = require('@cofhe/sdk');

async function submitBid(contract, client, amount) {
  if (amount < 0n || amount >= 1n << 64n) throw new Error('Bid must fit a uint64');
  const [handle, proof] = await client.encryptInputs([Encryptable.uint64(amount)])
    .setConsumingContract(await contract.getAddress()).execute();
  return (await contract.bid(handle, proof)).wait();
}

async function publishWinner(contract, client) {
  const result = await client.decryptForTx(await contract.secondWins()).withoutACP().execute();
  if (result.decryptedValue !== 0n && result.decryptedValue !== 1n) throw new Error('Invalid winner bit');
  return (await contract.publish(result.decryptedValue === 1n, result.signature)).wait();
}

module.exports = { submitBid, publishWinner };
