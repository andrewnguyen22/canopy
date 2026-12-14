import { Encryptable } from '@cofhe/sdk';
import { createCofheClient, createCofheConfig } from '@cofhe/sdk/web';
import { arbSepolia } from '@cofhe/sdk/chains';
import { createPublicClient, createWalletClient, http } from 'viem';
import { arbitrumSepolia } from 'viem/chains';

export async function encryptBid(value, account, contract) {
  if (!/^\d{1,20}$/.test(value) || BigInt(value) >= 2n ** 64n) {
    throw Error('Enter a whole number from 0 to 18446744073709551615.');
  }
  const transport = http('https://sepolia-rollup.arbitrum.io/rpc');
  const publicClient = createPublicClient({ chain: arbitrumSepolia, transport });
  if ((await publicClient.getChainId()) !== arbSepolia.id) throw Error('Unexpected EVM network.');
  const walletClient = createWalletClient({ account, chain: arbitrumSepolia, transport });
  const client = createCofheClient(
    createCofheConfig({
      supportedChains: [arbSepolia],
      fheKeyStorage: null,
      tfheThreads: 2,
    }),
  );
  await client.connect(publicClient, walletClient);
  const [handle, proof] = await client
    .encryptInputs([Encryptable.uint64(BigInt(value))])
    .setConsumingContract(contract)
    .execute();
  return { handle, proof };
}
