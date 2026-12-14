const $ = (id) => document.getElementById(id);
const names = ['Alice', 'Bob'];
const explorer = 'https://sepolia.arbiscan.io';
let current,
  pending = false,
  viewKey = '',
  polling = false,
  previewing = false;
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, fn, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.onclick = fn;
  return node;
}
function link(label, href, className) {
  const node = element('a', label, className);
  node.href = href;
  node.target = '_blank';
  node.rel = 'noopener noreferrer';
  return node;
}
async function api(action, body) {
  const options = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {};
  const response = await fetch('/api/' + action, options);
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Request failed.');
  return result;
}
async function transaction(action, payload, progress) {
  if (pending) return;
  pending = true;
  $('message').textContent = progress;
  for (const b of $('controls').querySelectorAll('button,input')) b.disabled = true;
  try {
    await api(action, await payload());
    $('message').textContent =
      action === 'deploy'
        ? 'Deployment broadcast. Waiting for public testnet finality.'
        : 'Transaction confirmed.';
  } catch (err) {
    $('message').textContent = err.message;
  } finally {
    pending = false;
    viewKey = '';
    await refresh();
  }
}
function scoreForm(slot, s) {
  const form = element('form');
  const id = 'score' + slot;
  const label = element('label', names[slot] + '’s private score');
  label.htmlFor = id;
  const input = element('input');
  input.type = 'password';
  input.id = id;
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.required = true;
  input.maxLength = 20;
  input.placeholder = slot ? 'e.g. 27' : 'e.g. 19';
  const row = element('div', undefined, 'inputrow');
  row.append(input, element('button', 'Encrypt & submit'));
  form.append(label, row);
  form.onsubmit = (e) => {
    e.preventDefault();
    transaction(
      'bid',
      async () => {
        const { encryptBid } = await import('/crypto/encrypt.js');
        const encrypted = await encryptBid(input.value, s.players[slot], s.contract);
        input.value = '';
        $('message').textContent = 'Submitting ciphertext to Arbitrum Sepolia…';
        return { slot, contract: s.contract, ...encrypted };
      },
      'Encrypting in this browser and requesting a verifier signature…',
    );
  };
  return form;
}
function control(s) {
  const controls = $('controls');
  const done = ['SETTLED', 'REFUNDED', 'EXPIRED', 'FAILED'].includes(s.status);
  const key = [
    s.contract,
    s.funded,
    s.status,
    s.deposits,
    s.active,
    s.bids.join(),
    s.published,
    s.winner,
    !s.contract || done ? s.balance : '',
  ].join('/');
  if (key === viewKey || pending) return;
  viewKey = key;
  controls.replaceChildren();
  function describe(phase, title, text) {
    $('phase').textContent = phase;
    $('title').textContent = title;
    $('instruction').textContent = text;
  }
  if ((done || !s.contract) && (s.funded || done)) {
    if (s.status === 'SETTLED')
      describe(
        'Settled',
        s.winner + ' won 2 test CNPY',
        'Canopy committed the payout. Both bid values remain private.',
      );
    else if (s.status === 'FAILED')
      describe(
        'Reverted',
        'Deployment failed',
        'The EVM rejected the deployment. The receipt contains the transaction details.',
      );
    else if (done)
      describe(
        'Expired',
        s.status === 'REFUNDED' ? 'Canopy refunded the deposits' : 'The round expired',
        'The Canopy settlement deadline has passed.',
      );
    else
      describe(
        'Ready',
        'Open a live round',
        'Deploy a fresh auction on Arbitrum Sepolia. The relayer opens its matching Canopy escrow after EVM finality, which can take several minutes.',
      );
    if (s.funded)
      controls.append(
        button(done ? 'Start another round' : 'Deploy auction', () =>
          transaction('deploy', () => ({}), 'Signing the testnet deployment…'),
        ),
      );
    if (s.funded) return;
  }
  if ((!s.contract || done) && !s.funded) {
    if (!done)
      describe(
        'Awaiting gas',
        'Fund the demo wallet',
        'Send 0.003 test ETH on Arbitrum Sepolia to cover deployment and both players’ gas. This screen updates when it arrives.',
      );
    const panel = element('div', undefined, 'address');
    panel.append(
      element(
        'small',
        'Gas wallet · ' +
          Number(s.balance).toLocaleString(undefined, { maximumFractionDigits: 6 }) +
          ' test ETH',
      ),
      element('code', s.operator),
    );
    const buttons = element('div', undefined, 'buttons');
    buttons.append(
      link('Open faucet ↗', 'https://www.alchemy.com/faucets/arbitrum-sepolia', 'button'),
      button(
        'Copy address',
        async (e) => {
          try {
            await navigator.clipboard.writeText(s.operator);
            e.target.textContent = 'Copied';
          } catch {
            $('message').textContent = 'Select the address above to copy it.';
          }
        },
        'light',
      ),
    );
    controls.append(panel, buttons);
    return;
  }
  if (!s.status) {
    describe(
      'EVM finality',
      'Opening the escrow',
      'The relayer is waiting for the deployment to finalize on Arbitrum Sepolia. You can try browser encryption while you wait.',
    );
    return;
  }
  if (s.deposits !== 3) {
    const slot = s.deposits & 1 ? 1 : 0;
    describe(
      'Canopy escrow',
      'Lock ' + names[slot] + '’s stake',
      'Commit 1 test CNPY from ' +
        names[slot] +
        '’s local Canopy wallet. Bidding opens when both deposits are confirmed.',
    );
    controls.append(
      button('Lock 1 CNPY as ' + names[slot], () =>
        transaction(
          'join',
          () => ({ slot, contract: s.contract }),
          'Waiting for the Canopy deposit to commit…',
        ),
      ),
    );
    return;
  }
  if (!s.active) {
    describe(
      'Activating',
      'Both stakes are locked',
      'The operator is enabling encrypted bidding on the EVM contract.',
    );
    return;
  }
  if (!s.bids.every(Boolean)) {
    const slot = s.bids[0] ? 1 : 0;
    describe(
      'Private bids',
      'Bid as ' + names[slot],
      'Enter a whole-number score. A higher score wins the pot. The demo signer sends the encrypted bid from this player’s testnet wallet.',
    );
    controls.append(scoreForm(slot, s));
    return;
  }
  if (!s.published)
    describe(
      'CoFHE computation',
      'Comparing the sealed bids',
      'Fhenix computes the winner bit. The relayer requests its signed decryption and publishes it on Arbitrum Sepolia.',
    );
  else
    describe(
      'Settlement',
      'Waiting for the finalized winner',
      'Once the published result is final on Arbitrum Sepolia, the relayer submits it to Canopy for payout.',
    );
}
function render(s) {
  control(s);
  const open = s.status === 'OPEN';
  $('amount').textContent = open ? String((s.deposits & 1) + ((s.deposits >> 1) & 1)) : '0';
  $('height').textContent = Number(s.height).toLocaleString();
  $('expiry').textContent = s.expiry ? Number(s.expiry).toLocaleString() : '—';
  $('people').replaceChildren(
    ...names.map((name, i) => {
      const row = element('div', undefined, 'player');
      const locked = !!(s.deposits & (1 << i));
      const status =
        s.status === 'SETTLED'
          ? name === s.winner
            ? 'Received the pot'
            : 'Round complete'
          : s.status === 'REFUNDED' && locked
            ? 'Stake returned'
            : s.bids[i]
              ? 'Bid sealed'
              : locked
                ? 'Stake locked'
                : 'Awaiting stake';
      row.append(element('strong', name), element('span', status));
      return row;
    }),
  );
  const links = [];
  if (s.contract) links.push(link('View auction contract ↗', explorer + '/address/' + s.contract));
  for (const [k, hash] of Object.entries(s.receipts))
    links.push(
      link(
        { deployment: 'Deployment', bid0: 'Alice’s encrypted bid', bid1: 'Bob’s encrypted bid' }[k] +
          ' ↗',
        explorer + '/tx/' + hash,
      ),
    );
  if (s.finalizedBlock)
    links.push(link('Finalized result block ↗', explorer + '/block/' + s.finalizedBlock));
  $('links').replaceChildren(...links);
  $('previewButton').disabled = previewing;
  if (s.relayError && !pending) $('message').textContent = 'Relayer retrying · ' + s.relayError;
}
async function refresh() {
  if (polling) return;
  polling = true;
  try {
    current = await api('state');
    render(current);
  } catch (err) {
    current = null;
    viewKey = '';
    $('phase').textContent = 'Connection issue';
    $('title').textContent = 'Network connection interrupted';
    $('instruction').textContent = err.message + ' · Retrying automatically.';
    $('controls').replaceChildren();
    $('previewButton').disabled = true;
  } finally {
    polling = false;
  }
}
$('preview').onsubmit = async (e) => {
  e.preventDefault();
  if (!current || previewing) return;
  const { players, previewContract } = current;
  previewing = true;
  $('previewButton').disabled = true;
  $('proof').textContent = 'Encrypting locally and contacting the Fhenix verifier…';
  try {
    const { encryptBid } = await import('/crypto/encrypt.js');
    const result = await encryptBid($('sample').value, players[0], previewContract);
    $('sample').value = '';
    $('proof').replaceChildren(
      element('small', 'Verified ciphertext handle'),
      element('code', result.handle, 'hash'),
      element('span', 'Preview only · No EVM transaction sent.'),
    );
  } catch (err) {
    $('proof').textContent = 'Encryption failed · ' + err.message;
  } finally {
    previewing = false;
    $('previewButton').disabled = !current;
  }
};
refresh();
setInterval(refresh, 6000);
