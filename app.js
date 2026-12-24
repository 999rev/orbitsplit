/* global StellarSdk */
(() => {
  'use strict';

  // =========================================================================
  // Constants & Configuration (Stellar Testnet Only)
  // =========================================================================
  const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
  const FRIENDBOT_URL = 'https://friendbot.stellar.org';
  const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
  const EXPLORER_ACCT_BASE = 'https://stellar.expert/explorer/testnet/account/';

  const STORAGE_KEY_GROUPS = 'orbitsplit_groups_v1';
  const STORAGE_KEY_ACTIVE = 'orbitsplit_active_group_v1';
  const STORAGE_KEY_SECRETS = 'orbitsplit_demo_secrets_v1'; // Testnet demo keypairs only

  const STROOPS_PER_XLM = 10_000_000n;
  const MAX_MEMO_BYTES = 28;
  const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;
  const XLM_AMOUNT_REGEX = /^\d+(\.\d{1,7})?$/;

  // =========================================================================
  // Application State
  // =========================================================================
  let horizonServer = null;
  let state = {
    groups: [],
    activeGroupId: null,
    demoSecrets: {}, // { [publicKey]: secretSeed } — testnet only!
    chainBalances: {}, // { [publicKey]: stroopsBigIntString | 'unfunded' | 'error' }
    historyTab: 'expenses',
    pendingSettlement: null,
    lastSuccessTxHash: null,
  };
  let balanceFetchToken = 0;

  // =========================================================================
  // Stroops & BigInt Exact Math Helpers
  // =========================================================================
  function parseXlmToStroops(input) {
    const cleaned = String(input ?? '').trim();
    if (!XLM_AMOUNT_REGEX.test(cleaned)) {
      throw new Error('Enter a valid positive XLM amount with up to 7 decimal places (e.g. 12.5 or 0.1234567).');
    }
    const [wholePart, fracPart = ''] = cleaned.split('.');
    const paddedFrac = fracPart.padEnd(7, '0');
    const stroops = BigInt(wholePart) * STROOPS_PER_XLM + BigInt(paddedFrac);
    if (stroops <= 0n) {
      throw new Error('Amount must be greater than 0 XLM.');
    }
    return stroops;
  }

  function formatStroops(stroopsInput, { trimTrailing = true, minDecimals = 2, showSign = false } = {}) {
    const val = typeof stroopsInput === 'bigint' ? stroopsInput : BigInt(stroopsInput || '0');
    const isNeg = val < 0n;
    const abs = isNeg ? -val : val;
    const whole = abs / STROOPS_PER_XLM;
    let frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0');

    if (trimTrailing) {
      let end = frac.length;
      while (end > minDecimals && frac[end - 1] === '0') end--;
      frac = frac.slice(0, end);
    }

    const prefix = isNeg ? '-' : showSign && val > 0n ? '+' : '';
    return `${prefix}${whole.toString()}.${frac}`;
  }

  function formatStroopsExactForSdk(stroopsInput) {
    return formatStroops(stroopsInput, { trimTrailing: false });
  }

  /**
   * Splits totalStroops deterministically across participantIds so that
   * the sum of shares equals totalStroops exactly to the single stroop.
   */
  function splitStroopsEvenly(totalStroops, participantIds) {
    const sorted = [...new Set(participantIds)].sort();
    const count = BigInt(sorted.length);
    if (count === 0n) throw new Error('Select at least one member to split the expense.');

    const baseShare = totalStroops / count;
    const remainder = totalStroops % count; // 0n .. count-1n

    return sorted.map((memberId, idx) => ({
      memberId,
      amountStroops: (baseShare + (BigInt(idx) < remainder ? 1n : 0n)).toString(),
    }));
  }

  /**
   * Computes net balances (BigInt stroops) for every member in the group.
   * Positive = creditor (is owed money). Negative = debtor (owes money).
   */
  function computeNetBalances(group) {
    const balances = new Map();
    for (const m of group.members) {
      balances.set(m.id, 0n);
    }

    for (const exp of group.expenses) {
      if (!balances.has(exp.payerId)) continue;
      balances.set(exp.payerId, balances.get(exp.payerId) + BigInt(exp.amountStroops));

      const shares = Array.isArray(exp.shares) && exp.shares.length
        ? exp.shares
        : splitStroopsEvenly(BigInt(exp.amountStroops), exp.participantIds || []);

      for (const share of shares) {
        if (!balances.has(share.memberId)) continue;
        balances.set(share.memberId, balances.get(share.memberId) - BigInt(share.amountStroops));
      }
    }

    for (const s of group.settlements) {
      const amt = BigInt(s.amountStroops);
      if (balances.has(s.fromId)) {
        balances.set(s.fromId, balances.get(s.fromId) + amt);
      }
      if (balances.has(s.toId)) {
        balances.set(s.toId, balances.get(s.toId) - amt);
      }
    }

    return balances;
  }

  /**
   * Greedy debt simplification: matches largest debtor with largest creditor.
   * Guarantees at most N-1 payments and exact stroop conservation.
   */
  function computeMinimalSettlements(balancesMap) {
    const debtors = [];
    const creditors = [];

    for (const [memberId, bal] of balancesMap.entries()) {
      if (bal < 0n) {
        debtors.push({ memberId, remaining: -bal });
      } else if (bal > 0n) {
        creditors.push({ memberId, remaining: bal });
      }
    }

    debtors.sort((a, b) => (b.remaining > a.remaining ? 1 : b.remaining < a.remaining ? -1 : a.memberId.localeCompare(b.memberId)));
    creditors.sort((a, b) => (b.remaining > a.remaining ? 1 : b.remaining < a.remaining ? -1 : a.memberId.localeCompare(b.memberId)));

    const plan = [];
    let i = 0;
    let j = 0;

    while (i < debtors.length && j < creditors.length) {
      const d = debtors[i];
      const c = creditors[j];
      const pay = d.remaining < c.remaining ? d.remaining : c.remaining;

      if (pay > 0n) {
        plan.push({
          fromId: d.memberId,
          toId: c.memberId,
          amountStroops: pay,
        });
      }

      d.remaining -= pay;
      c.remaining -= pay;

      if (d.remaining === 0n) i++;
      if (c.remaining === 0n) j++;
    }

    return plan;
  }

  /**
   * Counts naive unique pairwise debtor->creditor IOUs from raw expenses
   * so the UI can show how many transactions debt simplification saved.
   */
  function countNaivePairwiseTransfers(group) {
    const pairs = new Map();
    const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

    for (const exp of group.expenses) {
      const shares = Array.isArray(exp.shares) && exp.shares.length
        ? exp.shares
        : splitStroopsEvenly(BigInt(exp.amountStroops), exp.participantIds || []);

      for (const share of shares) {
        if (share.memberId === exp.payerId) continue;
        const k = key(share.memberId, exp.payerId);
        const dir = share.memberId < exp.payerId ? 1n : -1n;
        pairs.set(k, (pairs.get(k) || 0n) + dir * BigInt(share.amountStroops));
      }
    }

    let count = 0;
    for (const net of pairs.values()) {
      if (net !== 0n) count++;
    }
    return count;
  }

  // =========================================================================
  // General Utilities
  // =========================================================================
  const utf8Encoder = new TextEncoder();

  function getUtf8ByteLength(str) {
    return utf8Encoder.encode(str).length;
  }

  function truncateUtf8Bytes(str, maxBytes) {
    let out = '';
    let used = 0;
    for (const ch of str) {
      const b = getUtf8ByteLength(ch);
      if (used + b > maxBytes) break;
      out += ch;
      used += b;
    }
    return out;
  }

  function makeId(prefix = 'id') {
    if (crypto && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function shortKey(key) {
    if (!key || key.length < 12) return key || '';
    return `${key.slice(0, 6)}...${key.slice(-5)}`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function buildDefaultMemo(groupName, settlementIndex) {
    const cleanGroup = String(groupName || 'Grp')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 12) || 'Grp';
    return truncateUtf8Bytes(`OS:${cleanGroup}:S${settlementIndex}`, MAX_MEMO_BYTES);
  }

  function getActiveGroup() {
    return state.groups.find((g) => g.id === state.activeGroupId) || null;
  }

  function getMember(group, memberId) {
    return group?.members.find((m) => m.id === memberId) || null;
  }

  function showToast(message, type = 'info', durationMs = 4200) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, durationMs);
  }

  function setInlineError(elementId, message) {
    const el = document.getElementById(elementId);
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.add('hidden');
    } else {
      el.textContent = message;
      el.classList.remove('hidden');
    }
  }

  function showGlobalAlert(message) {
    const box = document.getElementById('global-alert');
    if (!box) return;
    box.innerHTML = `<div class="global-alert-box">${escapeHtml(message)}</div>`;
    box.classList.remove('hidden');
  }

  // =========================================================================
  // Persistence (localStorage)
  // =========================================================================
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY_GROUPS, JSON.stringify(state.groups));
      if (state.activeGroupId) {
        localStorage.setItem(STORAGE_KEY_ACTIVE, state.activeGroupId);
      } else {
        localStorage.removeItem(STORAGE_KEY_ACTIVE);
      }
      localStorage.setItem(STORAGE_KEY_SECRETS, JSON.stringify(state.demoSecrets));
    } catch (err) {
      showToast(`Could not save to localStorage: ${err.message}`, 'warn');
    }
  }

  function loadState() {
    try {
      const rawGroups = localStorage.getItem(STORAGE_KEY_GROUPS);
      const parsedGroups = rawGroups ? JSON.parse(rawGroups) : [];
      state.groups = Array.isArray(parsedGroups) ? parsedGroups : [];
    } catch {
      state.groups = [];
    }

    try {
      const rawSecrets = localStorage.getItem(STORAGE_KEY_SECRETS);
      const parsedSecrets = rawSecrets ? JSON.parse(rawSecrets) : {};
      state.demoSecrets = parsedSecrets && typeof parsedSecrets === 'object' ? parsedSecrets : {};
    } catch {
      state.demoSecrets = {};
    }

    const savedActive = localStorage.getItem(STORAGE_KEY_ACTIVE);
    if (savedActive && state.groups.some((g) => g.id === savedActive)) {
      state.activeGroupId = savedActive;
    } else {
      state.activeGroupId = state.groups[0]?.id || null;
    }
  }

  // =========================================================================
  // Stellar Testnet Helpers (Horizon + Friendbot)
  // =========================================================================
  function ensureSdkLoaded() {
    if (!window.StellarSdk || !window.StellarSdk.Horizon) {
      throw new Error(
        'Stellar SDK failed to load from CDN (https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@12.3.0/dist/stellar-sdk.min.js). Check your internet connection or ad-blocker and reload.'
      );
    }
    if (!horizonServer) {
      horizonServer = new StellarSdk.Horizon.Server(HORIZON_TESTNET_URL);
    }
    return horizonServer;
  }

  function extractHorizonError(err) {
    const data = err?.response?.data;
    if (data) {
      const resultCodes = data.extras?.result_codes;
      if (resultCodes) {
        const txCode = resultCodes.transaction || '';
        const opCodes = Array.isArray(resultCodes.operations) ? resultCodes.operations.join(', ') : '';
        const hints = {
          tx_insufficient_balance: 'Sender has insufficient XLM balance (remember 1 XLM minimum reserve + fees).',
          tx_bad_seq: 'Transaction sequence number mismatch. Try submitting again.',
          tx_failed: 'Transaction failed on-ledger.',
          op_underfunded: 'Sender has insufficient available XLM (above minimum reserve) to send this payment.',
          op_no_destination: 'Destination account does not exist on Testnet yet. Fund it with Friendbot first.',
        };
        const hint = hints[opCodes] || hints[txCode] || '';
        return `${data.title || 'Horizon Error'} (${[txCode, opCodes].filter(Boolean).join(' / ')})${hint ? ` — ${hint}` : ''}`;
      }
      if (data.detail) return data.detail;
      if (data.title) return data.title;
    }
    if (err?.response?.status === 404) {
      return 'Record not found on Horizon Testnet (HTTP 404). Make sure the account or transaction exists on Testnet.';
    }
    return err?.message || 'Unexpected error communicating with Stellar Testnet.';
  }

  async function fundWithFriendbot(publicKey) {
    const url = `${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`;
    const res = await fetch(url);
    if (res.ok) {
      return { status: 'funded', data: await res.json() };
    }
    let detail = `Friendbot returned HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body.detail && String(body.detail).toLowerCase().includes('already exists')) {
        return { status: 'already_exists' };
      }
      detail = body.detail || body.title || detail;
    } catch {
      // Keep default HTTP status message
    }
    throw new Error(detail);
  }

  async function fetchAccountXlmStroops(publicKey) {
    const server = ensureSdkLoaded();
    try {
      const acct = await server.loadAccount(publicKey);
      const nativeBal = acct.balances.find((b) => b.asset_type === 'native');
      return nativeBal ? parseXlmToStroopsAllowZero(nativeBal.balance) : 0n;
    } catch (err) {
      if (err?.response?.status === 404) {
        return 'unfunded';
      }
      throw err;
    }
  }

  function parseXlmToStroopsAllowZero(str) {
    const [whole, frac = ''] = String(str || '0').trim().split('.');
    return BigInt(whole || '0') * STROOPS_PER_XLM + BigInt(frac.padEnd(7, '0').slice(0, 7));
  }

  async function refreshActiveGroupBalances({ quiet = false } = {}) {
    const group = getActiveGroup();
    if (!group || group.members.length === 0) return;

    const myToken = ++balanceFetchToken;
    const btn = document.getElementById('btn-refresh-balances');
    if (btn && !quiet) {
      btn.disabled = true;
      btn.textContent = 'Refreshing...';
    }

    try {
      await Promise.all(
        group.members.map(async (m) => {
          try {
            const bal = await fetchAccountXlmStroops(m.publicKey);
            if (myToken !== balanceFetchToken) return;
            state.chainBalances[m.publicKey] = typeof bal === 'bigint' ? bal.toString() : bal;
          } catch {
            if (myToken !== balanceFetchToken) return;
            state.chainBalances[m.publicKey] = 'error';
          }
        })
      );
      if (myToken === balanceFetchToken) {
        renderMembers(group);
        if (!quiet) showToast('Updated live Testnet balances from Horizon.', 'success');
      }
    } catch (err) {
      if (!quiet) showToast(extractHorizonError(err), 'error');
    } finally {
      if (btn && !quiet) {
        btn.disabled = false;
        btn.textContent = 'Refresh On-Chain Balances';
      }
    }
  }

  async function generateAndFundDemoKeypair() {
    ensureSdkLoaded();
    const kp = StellarSdk.Keypair.random();
    const publicKey = kp.publicKey();
    const secretKey = kp.secret();
    await fundWithFriendbot(publicKey);
    return { publicKey, secretKey };
  }

  // =========================================================================
  // Modals & Tabs
  // =========================================================================
  function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.remove('hidden');
  }

  function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.add('hidden');
    if (modalId === 'modal-settle') {
      const secretInput = document.getElementById('settle-secret');
      if (secretInput) secretInput.value = '';
      state.pendingSettlement = null;
    }
  }

  function switchMainTab(tabName) {
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });
    if (tabName === 'verify') {
      renderRecentTxChips();
    }
  }

  // =========================================================================
  // Rendering Functions
  // =========================================================================
  function renderApp() {
    const onboarding = document.getElementById('onboarding-view');
    const workspace = document.getElementById('workspace-view');

    if (state.groups.length === 0) {
      onboarding.classList.remove('hidden');
      workspace.classList.add('hidden');
      renderRecentTxChips();
      return;
    }

    if (!getActiveGroup()) {
      state.activeGroupId = state.groups[0].id;
    }

    onboarding.classList.add('hidden');
    workspace.classList.remove('hidden');

    const group = getActiveGroup();
    renderGroupSelector();
    renderStats(group);
    renderMembers(group);
    renderExpenseFormMembers(group);
    renderBalancesAndPlan(group);
    renderHistory(group);
    renderRecentTxChips();
  }

  function renderGroupSelector() {
    const select = document.getElementById('group-select');
    select.innerHTML = state.groups
      .map(
        (g) => `<option value="${escapeHtml(g.id)}" ${g.id === state.activeGroupId ? 'selected' : ''}>${escapeHtml(g.name)} (${g.members.length})</option>`
      )
      .join('');
  }

  function renderStats(group) {
    const totalSpend = group.expenses.reduce((acc, e) => acc + BigInt(e.amountStroops), 0n);
    const totalSettled = group.settlements.reduce((acc, s) => acc + BigInt(s.amountStroops), 0n);
    const balances = computeNetBalances(group);
    const plan = computeMinimalSettlements(balances);

    document.getElementById('stat-members').textContent = String(group.members.length);
    document.getElementById('stat-total-spend').textContent = `${formatStroops(totalSpend)} XLM`;
    document.getElementById('stat-pending-count').textContent = String(plan.length);
    document.getElementById('stat-settled-total').textContent = `${formatStroops(totalSettled)} XLM`;
  }

  function renderMembers(group) {
    const container = document.getElementById('members-list');
    if (group.members.length === 0) {
      container.innerHTML = `<div class="empty-state">No members yet. Click <strong>+ Add Member</strong> to add Stellar testnet accounts.</div>`;
      return;
    }

    container.innerHTML = group.members
      .map((m) => {
        const hasDemoSecret = Boolean(state.demoSecrets[m.publicKey]);
        const chainVal = state.chainBalances[m.publicKey];
        let balLabel = 'On-chain: —';
        if (chainVal === 'unfunded') {
          balLabel = 'Unfunded on testnet';
        } else if (chainVal === 'error') {
          balLabel = 'Balance fetch failed';
        } else if (typeof chainVal === 'string') {
          balLabel = `On-chain: ${formatStroops(chainVal)} XLM`;
        }

        const keyShort = shortKey(m.publicKey);
        return `
          <div class="member-item" data-member-id="${escapeHtml(m.id)}">
            <div class="member-main">
              <div class="member-name-row">
                <span class="member-name">${escapeHtml(m.name)}</span>
                ${hasDemoSecret ? '<span class="badge badge-amber" title="Testnet demo secret stored locally">Demo Key</span>' : '<span class="badge badge-subtle">External Key</span>'}
              </div>
              <div class="member-key-row">
                <a class="member-key-link mono" href="${EXPLORER_ACCT_BASE}${encodeURIComponent(m.publicKey)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(m.publicKey)}">${escapeHtml(keyShort)} &nearr;</a>
                <button type="button" class="link-btn" data-copy-key="${escapeHtml(m.publicKey)}">Copy</button>
              </div>
            </div>
            <div class="member-right">
              <span class="member-chain-bal mono ${chainVal === 'unfunded' ? 'accent-red' : ''}">${escapeHtml(balLabel)}</span>
              <div class="member-actions">
                ${chainVal === 'unfunded' ? `<button type="button" class="btn btn-secondary btn-xs" data-fund-key="${escapeHtml(m.publicKey)}">Fund</button>` : ''}
                <button type="button" class="btn btn-ghost btn-xs btn-danger-text" data-remove-member="${escapeHtml(m.id)}" title="Remove member">Remove</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderExpenseFormMembers(group) {
    const payerSelect = document.getElementById('expense-payer');
    const participantsBox = document.getElementById('expense-participants');
    const prevPayer = payerSelect.value;

    const prevChecked = new Set(
      Array.from(participantsBox.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value)
    );

    if (group.members.length === 0) {
      payerSelect.innerHTML = `<option value="">Add members first</option>`;
      participantsBox.innerHTML = `<span class="muted-text small">Add at least two members to split expenses.</span>`;
      updateSplitPreview();
      return;
    }

    payerSelect.innerHTML = group.members
      .map(
        (m) => `<option value="${escapeHtml(m.id)}" ${m.id === prevPayer ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
      )
      .join('');

    const hasPrevSelection = prevChecked.size > 0 && group.members.some((m) => prevChecked.has(m.id));
    participantsBox.innerHTML = group.members
      .map((m) => {
        const checked = hasPrevSelection ? prevChecked.has(m.id) : true;
        return `
          <label class="check-chip">
            <input type="checkbox" name="expense-participant" value="${escapeHtml(m.id)}" ${checked ? 'checked' : ''} />
            <span>${escapeHtml(m.name)}</span>
          </label>
        `;
      })
      .join('');

    updateSplitPreview();
  }

  function updateSplitPreview() {
    const previewEl = document.getElementById('expense-split-preview');
    const amtInput = document.getElementById('expense-amount').value.trim();
    const checkedIds = Array.from(
      document.querySelectorAll('input[name="expense-participant"]:checked')
    ).map((el) => el.value);

    if (!amtInput || checkedIds.length === 0 || !XLM_AMOUNT_REGEX.test(amtInput)) {
      previewEl.classList.add('hidden');
      return;
    }

    try {
      const stroops = parseXlmToStroops(amtInput);
      const shares = splitStroopsEvenly(stroops, checkedIds);
      const first = BigInt(shares[0].amountStroops);
      const last = BigInt(shares[shares.length - 1].amountStroops);
      const exactText =
        first === last
          ? `${formatStroops(first)} XLM each`
          : `${formatStroops(last)}–${formatStroops(first)} XLM each (1-stroop remainder distributed deterministically)`;

      previewEl.innerHTML = `<strong>Split preview:</strong> ${checkedIds.length} member${checkedIds.length === 1 ? '' : 's'} &bull; <span class="mono">${escapeHtml(exactText)}</span> &bull; Exact total: <span class="mono">${escapeHtml(formatStroops(stroops))} XLM</span>`;
      previewEl.classList.remove('hidden');
    } catch {
      previewEl.classList.add('hidden');
    }
  }

  function renderBalancesAndPlan(group) {
    const balancesMap = computeNetBalances(group);
    const balancesContainer = document.getElementById('balances-list');
    const planContainer = document.getElementById('settlements-plan');
    const invariantEl = document.getElementById('balance-invariant');
    const simpBadge = document.getElementById('simplification-badge');

    let sumCheck = 0n;
    for (const v of balancesMap.values()) sumCheck += v;
    invariantEl.textContent = `Sum: ${formatStroops(sumCheck, { minDecimals: 0 })} XLM`;

    if (group.members.length === 0) {
      balancesContainer.innerHTML = `<div class="empty-state">Add members and expenses to calculate balances.</div>`;
      planContainer.innerHTML = `<div class="empty-state">No settlements needed yet.</div>`;
      simpBadge.classList.add('hidden');
      return;
    }

    balancesContainer.innerHTML = group.members
      .map((m) => {
        const bal = balancesMap.get(m.id) || 0n;
        const cls = bal > 0n ? 'accent-green' : bal < 0n ? 'accent-red' : 'muted-text';
        const dotCls = bal > 0n ? 'dot-pos' : bal < 0n ? 'dot-neg' : 'dot-zero';
        const role = bal > 0n ? 'gets back' : bal < 0n ? 'owes' : 'settled';
        return `
          <div class="balance-row">
            <div class="balance-row-name">
              <span class="balance-bar-dot ${dotCls}"></span>
              <span>${escapeHtml(m.name)}</span>
              <span class="muted-text small">(${role})</span>
            </div>
            <span class="balance-amount mono ${cls}" title="${bal.toString()} stroops">
              ${escapeHtml(formatStroops(bal, { showSign: true }))} XLM
            </span>
          </div>
        `;
      })
      .join('');

    const plan = computeMinimalSettlements(balancesMap);
    const naiveCount = countNaivePairwiseTransfers(group);

    if (plan.length > 0 && naiveCount > plan.length) {
      simpBadge.textContent = `Simplified: ${naiveCount} → ${plan.length} tx`;
      simpBadge.classList.remove('hidden');
    } else if (plan.length > 0) {
      simpBadge.textContent = `${plan.length} payment${plan.length === 1 ? '' : 's'}`;
      simpBadge.classList.remove('hidden');
    } else {
      simpBadge.classList.add('hidden');
    }

    if (plan.length === 0) {
      planContainer.innerHTML = `<div class="empty-state">All square! Every member's net balance is <strong>0.00 XLM</strong>.</div>`;
      return;
    }

    planContainer.innerHTML = plan
      .map((p, idx) => {
        const from = getMember(group, p.fromId);
        const to = getMember(group, p.toId);
        if (!from || !to) return '';
        return `
          <div class="settlement-row">
            <div class="settlement-flow">
              <div class="settlement-route">
                <span>${escapeHtml(from.name)}</span>
                <span class="arrow">&rarr;</span>
                <span>${escapeHtml(to.name)}</span>
              </div>
              <div class="settlement-amount mono" title="${p.amountStroops.toString()} stroops">
                ${escapeHtml(formatStroops(p.amountStroops))} XLM
              </div>
            </div>
            <button type="button" class="btn btn-success btn-sm" data-settle-idx="${idx}" data-from-id="${escapeHtml(p.fromId)}" data-to-id="${escapeHtml(p.toId)}" data-amount-stroops="${escapeHtml(p.amountStroops.toString())}">
              Settle on Stellar
            </button>
          </div>
        `;
      })
      .join('');
  }

  function renderHistory(group) {
    const expContainer = document.getElementById('history-expenses');
    const setContainer = document.getElementById('history-settlements');
    document.getElementById('count-expenses').textContent = String(group.expenses.length);
    document.getElementById('count-settlements').textContent = String(group.settlements.length);

    expContainer.classList.toggle('hidden', state.historyTab !== 'expenses');
    setContainer.classList.toggle('hidden', state.historyTab !== 'settlements');

    if (group.expenses.length === 0) {
      expContainer.innerHTML = `<div class="empty-state">No expenses added yet.</div>`;
    } else {
      expContainer.innerHTML = [...group.expenses]
        .reverse()
        .map((exp) => {
          const payer = getMember(group, exp.payerId);
          const names = (exp.shares || [])
            .map((s) => getMember(group, s.memberId)?.name || 'Unknown')
            .join(', ');
          const dateStr = new Date(exp.createdAt).toLocaleString();
          return `
            <div class="history-item">
              <div class="history-main">
                <div class="history-title">${escapeHtml(exp.note)}</div>
                <div class="history-meta">
                  <span>Paid by <strong>${escapeHtml(payer?.name || 'Unknown')}</strong></span>
                  <span>Split: ${escapeHtml(names)}</span>
                  <span>${escapeHtml(dateStr)}</span>
                </div>
              </div>
              <div class="history-right">
                <span class="history-amount mono" title="${escapeHtml(exp.amountStroops)} stroops">${escapeHtml(formatStroops(exp.amountStroops))} XLM</span>
                <button type="button" class="btn btn-ghost btn-xs btn-danger-text" data-delete-expense="${escapeHtml(exp.id)}">Remove</button>
              </div>
            </div>
          `;
        })
        .join('');
    }

    if (group.settlements.length === 0) {
      setContainer.innerHTML = `<div class="empty-state">No on-chain settlements executed yet.</div>`;
    } else {
      setContainer.innerHTML = [...group.settlements]
        .reverse()
        .map((s) => {
          const from = getMember(group, s.fromId);
          const to = getMember(group, s.toId);
          const dateStr = new Date(s.createdAt).toLocaleString();
          return `
            <div class="history-item">
              <div class="history-main">
                <div class="history-title">
                  ${escapeHtml(from?.name || 'Unknown')} &rarr; ${escapeHtml(to?.name || 'Unknown')}
                  <span class="badge badge-success">Confirmed</span>
                </div>
                <div class="history-meta">
                  <span>Memo: <code>${escapeHtml(s.memo)}</code></span>
                  <span>Ledger: <span class="mono">${escapeHtml(s.ledger || '—')}</span></span>
                  <span>${escapeHtml(dateStr)}</span>
                </div>
                <div class="history-meta" style="margin-top:4px;">
                  <a class="member-key-link mono" href="${EXPLORER_TX_BASE}${encodeURIComponent(s.txHash)}" target="_blank" rel="noopener noreferrer">
                    tx ${escapeHtml(shortKey(s.txHash))} &nearr;
                  </a>
                  <button type="button" class="link-btn" data-quick-verify="${escapeHtml(s.txHash)}">Verify in Horizon panel</button>
                </div>
              </div>
              <div class="history-right">
                <span class="history-amount mono accent-green" title="${escapeHtml(s.amountStroops)} stroops">${escapeHtml(formatStroops(s.amountStroops))} XLM</span>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  function renderRecentTxChips() {
    const wrapper = document.getElementById('recent-tx-chips');
    const list = document.getElementById('recent-tx-chip-list');
    const allSettlements = [];
    for (const g of state.groups) {
      for (const s of g.settlements) {
        if (s.txHash) allSettlements.push({ groupName: g.name, ...s });
      }
    }
    allSettlements.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    if (allSettlements.length === 0) {
      wrapper.classList.add('hidden');
      return;
    }

    wrapper.classList.remove('hidden');
    list.innerHTML = allSettlements
      .slice(0, 6)
      .map(
        (s) => `
          <button type="button" class="tx-chip" data-chip-hash="${escapeHtml(s.txHash)}" title="${escapeHtml(s.groupName)} — ${escapeHtml(formatStroops(s.amountStroops))} XLM">
            ${escapeHtml(s.txHash.slice(0, 10))}... (${escapeHtml(formatStroops(s.amountStroops))} XLM)
          </button>
        `
      )
      .join('');
  }

  // =========================================================================
  // Core Actions
  // =========================================================================
  async function handleQuickDemo() {
    const btn = document.getElementById('btn-quick-demo');
    const progress = document.getElementById('quick-demo-progress');
    btn.disabled = true;
    progress.classList.remove('hidden');
    progress.innerHTML = `<div class="loading-row"><span class="spinner"></span> Checking Stellar SDK &amp; generating 3 testnet keypairs...</div>`;

    try {
      ensureSdkLoaded();
      const names = ['Alice', 'Bob', 'Charlie'];
      const fundedMembers = [];

      progress.innerHTML = `<div class="loading-row"><span class="spinner"></span> Funding Alice, Bob, and Charlie via Friendbot (usually 3–8 seconds)...</div>`;

      await Promise.all(
        names.map(async (name) => {
          const { publicKey, secretKey } = await generateAndFundDemoKeypair();
          state.demoSecrets[publicKey] = secretKey;
          state.chainBalances[publicKey] = (10_000n * STROOPS_PER_XLM).toString();
          fundedMembers.push({
            id: makeId('mem'),
            name,
            publicKey,
            isDemo: true,
          });
        })
      );

      // Keep deterministic Alice, Bob, Charlie order
      fundedMembers.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
      const [alice, bob, charlie] = fundedMembers;
      const allIds = [alice.id, bob.id, charlie.id];

      const demoGroup = {
        id: makeId('grp'),
        name: 'Stellar Hacks Retreat',
        createdAt: new Date().toISOString(),
        members: fundedMembers,
        expenses: [
          {
            id: makeId('exp'),
            payerId: alice.id,
            amountStroops: parseXlmToStroops('90').toString(),
            note: 'Airbnb cabin (3 nights)',
            shares: splitStroopsEvenly(parseXlmToStroops('90'), allIds),
            createdAt: new Date(Date.now() - 3600_000 * 5).toISOString(),
          },
          {
            id: makeId('exp'),
            payerId: bob.id,
            amountStroops: parseXlmToStroops('30').toString(),
            note: 'Team sushi dinner',
            shares: splitStroopsEvenly(parseXlmToStroops('30'), allIds),
            createdAt: new Date(Date.now() - 3600_000 * 2).toISOString(),
          },
          {
            id: makeId('exp'),
            payerId: charlie.id,
            amountStroops: parseXlmToStroops('15').toString(),
            note: 'Airport shuttle',
            shares: splitStroopsEvenly(parseXlmToStroops('15'), [bob.id, charlie.id]),
            createdAt: new Date(Date.now() - 3600_000).toISOString(),
          },
        ],
        settlements: [],
      };

      state.groups.push(demoGroup);
      state.activeGroupId = demoGroup.id;
      saveState();
      renderApp();
      showToast('Demo group created & funded! Click "Settle on Stellar" to send a real testnet tx.', 'success', 6000);
      refreshActiveGroupBalances({ quiet: true });
    } catch (err) {
      progress.innerHTML = `<div class="form-error" style="margin:0;">${escapeHtml(extractHorizonError(err))}</div>`;
      showToast('Quick demo setup failed. Check error details.', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function openSettleModal(fromId, toId, amountStroopsStr, idx) {
    const group = getActiveGroup();
    const from = getMember(group, fromId);
    const to = getMember(group, toId);
    if (!group || !from || !to) return;

    const amountStroops = BigInt(amountStroopsStr);
    const memo = buildDefaultMemo(group.name, group.settlements.length + Number(idx) + 1);
    const hasDemoSecret = Boolean(state.demoSecrets[from.publicKey]);

    state.pendingSettlement = {
      groupId: group.id,
      fromId,
      toId,
      amountStroops: amountStroops.toString(),
      hasDemoSecret,
    };

    document.getElementById('settle-summary').innerHTML = `
      <div class="settle-summary-route">${escapeHtml(from.name)} &rarr; ${escapeHtml(to.name)}</div>
      <div class="settle-summary-amt mono">${escapeHtml(formatStroops(amountStroops))} XLM</div>
      <div class="settle-summary-keys mono">
        <div><strong>From:</strong> ${escapeHtml(from.publicKey)}</div>
        <div><strong>To:</strong> ${escapeHtml(to.publicKey)}</div>
      </div>
    `;

    const memoInput = document.getElementById('settle-memo');
    memoInput.value = memo;
    updateMemoByteCounter();

    const demoInfo = document.getElementById('settle-key-demo-info');
    const manualBox = document.getElementById('settle-key-manual');
    const secretInput = document.getElementById('settle-secret');
    secretInput.value = '';

    if (hasDemoSecret) {
      document.getElementById('settle-signer-name').textContent = from.name;
      demoInfo.classList.remove('hidden');
      manualBox.classList.add('hidden');
    } else {
      demoInfo.classList.add('hidden');
      manualBox.classList.remove('hidden');
    }

    setInlineError('settle-error', '');
    document.getElementById('settle-progress').classList.add('hidden');
    document.getElementById('btn-confirm-settle').disabled = false;
    openModal('modal-settle');
  }

  function updateMemoByteCounter() {
    const val = document.getElementById('settle-memo').value;
    const bytes = getUtf8ByteLength(val);
    const counter = document.getElementById('settle-memo-bytes');
    counter.textContent = `${bytes} / ${MAX_MEMO_BYTES} bytes`;
    counter.style.color = bytes > MAX_MEMO_BYTES ? 'var(--red)' : '';
  }

  async function handleExecuteSettlement(e) {
    e.preventDefault();
    const pending = state.pendingSettlement;
    if (!pending) return;

    const group = state.groups.find((g) => g.id === pending.groupId);
    const from = getMember(group, pending.fromId);
    const to = getMember(group, pending.toId);
    if (!group || !from || !to) return;

    const memoText = document.getElementById('settle-memo').value.trim();
    if (!memoText) {
      setInlineError('settle-error', 'Please enter a memo referencing this group or settlement.');
      return;
    }
    if (getUtf8ByteLength(memoText) > MAX_MEMO_BYTES) {
      setInlineError('settle-error', `Memo is ${getUtf8ByteLength(memoText)} bytes; Stellar text memos must be at most ${MAX_MEMO_BYTES} UTF-8 bytes.`);
      return;
    }

    setInlineError('settle-error', '');
    const progressEl = document.getElementById('settle-progress');
    const submitBtn = document.getElementById('btn-confirm-settle');

    let keypair = null;
    try {
      const server = ensureSdkLoaded();
      const secret = pending.hasDemoSecret
        ? state.demoSecrets[from.publicKey]
        : document.getElementById('settle-secret').value.trim();

      if (!secret || !StellarSdk.StrKey.isValidEd25519SecretSeed(secret)) {
        throw new Error('Provide a valid Stellar testnet secret key starting with "S" (56 characters).');
      }
      keypair = StellarSdk.Keypair.fromSecret(secret);
      if (keypair.publicKey() !== from.publicKey) {
        throw new Error(`Secret key does not match sender ${from.name}'s public key (${shortKey(from.publicKey)}).`);
      }

      submitBtn.disabled = true;
      progressEl.classList.remove('hidden');

      const [sourceAccount, baseFee] = await Promise.all([
        server.loadAccount(from.publicKey),
        server.fetchBaseFee(),
      ]);

      const amountExact = formatStroopsExactForSdk(pending.amountStroops);

      const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
        fee: String(baseFee),
        networkPassphrase: StellarSdk.Networks.TESTNET,
      })
        .addOperation(
          StellarSdk.Operation.payment({
            destination: to.publicKey,
            asset: StellarSdk.Asset.native(),
            amount: amountExact,
          })
        )
        .addMemo(StellarSdk.Memo.text(memoText))
        .setTimeout(60)
        .build();

      tx.sign(keypair);
      const response = await server.submitTransaction(tx);
      const txHash = response.hash;

      // Record confirmed settlement in group ledger
      const record = {
        id: makeId('set'),
        fromId: from.id,
        toId: to.id,
        amountStroops: pending.amountStroops,
        memo: memoText,
        txHash,
        ledger: response.ledger,
        createdAt: new Date().toISOString(),
      };
      group.settlements.push(record);
      state.historyTab = 'settlements';
      state.lastSuccessTxHash = txHash;
      saveState();

      // Clear manual secret immediately
      document.getElementById('settle-secret').value = '';
      closeModal('modal-settle');
      renderApp();

      // Show confirmation modal
      const explorerUrl = `${EXPLORER_TX_BASE}${encodeURIComponent(txHash)}`;
      document.getElementById('settle-success-body').innerHTML = `
        <div><strong>${escapeHtml(from.name)}</strong> paid <strong>${escapeHtml(to.name)}</strong> <span class="mono accent-green">${escapeHtml(formatStroops(pending.amountStroops))} XLM</span> on Stellar Testnet.</div>
        <div class="kv-item">
          <div class="kv-label">Transaction Hash</div>
          <div class="kv-value mono">${escapeHtml(txHash)}</div>
        </div>
        <div class="kv-grid" style="margin-bottom:0;">
          <div class="kv-item">
            <div class="kv-label">Memo</div>
            <div class="kv-value mono">${escapeHtml(memoText)}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">Ledger</div>
            <div class="kv-value mono">${escapeHtml(response.ledger || 'Confirmed')}</div>
          </div>
        </div>
      `;
      document.getElementById('link-explorer-success').href = explorerUrl;
      openModal('modal-settle-success');
      showToast('Settlement confirmed on Stellar Testnet!', 'success');

      refreshActiveGroupBalances({ quiet: true });
    } catch (err) {
      setInlineError('settle-error', extractHorizonError(err));
    } finally {
      progressEl.classList.add('hidden');
      submitBtn.disabled = false;
      keypair = null;
    }
  }

  // =========================================================================
  // Verify Transaction Panel
  // =========================================================================
  async function verifyTransactionByHash(rawHash) {
    const hash = String(rawHash || '').trim();
    const resultEl = document.getElementById('verify-result');
    const loadingEl = document.getElementById('verify-loading');
    const submitBtn = document.getElementById('btn-verify-submit');

    resultEl.classList.add('hidden');
    setInlineError('verify-error', '');

    if (!TX_HASH_REGEX.test(hash)) {
      setInlineError('verify-error', 'Enter a valid 64-character hexadecimal Stellar transaction hash.');
      return;
    }

    loadingEl.classList.remove('hidden');
    submitBtn.disabled = true;

    try {
      const server = ensureSdkLoaded();
      const [tx, opsResp] = await Promise.all([
        server.transactions().transaction(hash).call(),
        server.operations().forTransaction(hash).limit(50).call(),
      ]);

      const ops = opsResp.records || [];
      const memoDisplay = tx.memo_type === 'none' || !tx.memo_type
        ? 'None'
        : `${tx.memo ?? ''} (${tx.memo_type})`;
      const feeStroops = BigInt(tx.fee_charged || '0');
      const explorerUrl = `${EXPLORER_TX_BASE}${encodeURIComponent(tx.hash || hash)}`;
      const statusBadge = tx.successful
        ? '<span class="badge badge-success">SUCCESS</span>'
        : '<span class="badge badge-danger">FAILED</span>';

      const opsHtml = ops.length === 0
        ? `<div class="empty-state">No operations returned for this transaction.</div>`
        : ops.map((op, i) => {
            if (op.type === 'payment') {
              const asset = op.asset_type === 'native' ? 'XLM (native)' : `${op.asset_code}:${shortKey(op.asset_issuer)}`;
              return `
                <div class="op-card">
                  <div class="label-between" style="margin-bottom:8px;">
                    <strong>#${i + 1} Payment</strong>
                    <span class="mono accent-green" style="font-weight:700;">${escapeHtml(op.amount)} ${escapeHtml(asset)}</span>
                  </div>
                  <div class="kv-grid" style="margin-bottom:0;">
                    <div class="kv-item">
                      <div class="kv-label">From</div>
                      <div class="kv-value mono">${escapeHtml(op.from)}</div>
                    </div>
                    <div class="kv-item">
                      <div class="kv-label">To</div>
                      <div class="kv-value mono">${escapeHtml(op.to)}</div>
                    </div>
                  </div>
                </div>
              `;
            }
            if (op.type === 'create_account') {
              return `
                <div class="op-card">
                  <div class="label-between" style="margin-bottom:8px;">
                    <strong>#${i + 1} Create Account</strong>
                    <span class="mono accent-green" style="font-weight:700;">${escapeHtml(op.starting_balance)} XLM</span>
                  </div>
                  <div class="kv-grid" style="margin-bottom:0;">
                    <div class="kv-item">
                      <div class="kv-label">Funder (From)</div>
                      <div class="kv-value mono">${escapeHtml(op.funder)}</div>
                    </div>
                    <div class="kv-item">
                      <div class="kv-label">New Account (To)</div>
                      <div class="kv-value mono">${escapeHtml(op.account)}</div>
                    </div>
                  </div>
                </div>
              `;
            }
            return `
              <div class="op-card">
                <div class="label-between">
                  <strong>#${i + 1} ${escapeHtml(op.type)}</strong>
                  <span class="muted-text small mono">${escapeHtml(op.source_account || '')}</span>
                </div>
                ${op.amount ? `<div class="small mono" style="margin-top:4px;">Amount: ${escapeHtml(op.amount)} ${op.asset_code ? escapeHtml(op.asset_code) : 'XLM'}</div>` : ''}
                ${op.from && op.to ? `<div class="small mono" style="margin-top:4px;">${escapeHtml(shortKey(op.from))} &rarr; ${escapeHtml(shortKey(op.to))}</div>` : ''}
              </div>
            `;
          }).join('');

      resultEl.innerHTML = `
        <div class="verify-header">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            ${statusBadge}
            <span class="muted-text small mono">Ledger #${escapeHtml(tx.ledger_attr ?? tx.ledger ?? '—')}</span>
            <span class="muted-text small">${escapeHtml(new Date(tx.created_at).toLocaleString())}</span>
          </div>
          <a href="${explorerUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm">
            Stellar Expert &nearr;
          </a>
        </div>

        <div class="kv-grid">
          <div class="kv-item full">
            <div class="kv-label">Transaction Hash</div>
            <div class="kv-value mono">${escapeHtml(tx.hash || hash)}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">Memo</div>
            <div class="kv-value mono">${escapeHtml(memoDisplay)}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">Fee Charged</div>
            <div class="kv-value mono">${escapeHtml(formatStroops(feeStroops, { minDecimals: 5 }))} XLM (${escapeHtml(feeStroops.toString())} stroops)</div>
          </div>
          <div class="kv-item full">
            <div class="kv-label">Source Account</div>
            <div class="kv-value mono">${escapeHtml(tx.source_account)}</div>
          </div>
        </div>

        <div class="ops-heading">Operations (${ops.length})</div>
        ${opsHtml}

        <details class="raw-json">
          <summary>Inspect Raw Horizon JSON</summary>
          <pre>${escapeHtml(JSON.stringify({ transaction: tx, operations: ops }, null, 2))}</pre>
        </details>
      `;
      resultEl.classList.remove('hidden');
    } catch (err) {
      setInlineError('verify-error', extractHorizonError(err));
    } finally {
      loadingEl.classList.add('hidden');
      submitBtn.disabled = false;
    }
  }

  // =========================================================================
  // Export / Import (Never Exports Secret Keys)
  // =========================================================================
  function handleExportGroup() {
    const group = getActiveGroup();
    if (!group) return;
    const safeExport = {
      app: 'OrbitSplit',
      version: 1,
      network: 'testnet',
      exportedAt: new Date().toISOString(),
      group: {
        ...group,
        members: group.members.map(({ id, name, publicKey, isDemo }) => ({
          id,
          name,
          publicKey,
          isDemo: Boolean(isDemo),
        })),
      },
    };
    const blob = new Blob([JSON.stringify(safeExport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `orbitsplit-${group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'group'}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported group JSON (public keys only, no secrets included).', 'success');
  }

  async function handleImportGroup(file) {
    if (!file) return;
    try {
      ensureSdkLoaded();
      const text = await file.text();
      const parsed = JSON.parse(text);
      const grp = parsed.group || parsed;
      if (!grp || !grp.name || !Array.isArray(grp.members) || !Array.isArray(grp.expenses)) {
        throw new Error('Invalid OrbitSplit JSON format.');
      }
      for (const m of grp.members) {
        if (!StellarSdk.StrKey.isValidEd25519PublicKey(m.publicKey)) {
          throw new Error(`Invalid Stellar public key for member "${m.name}".`);
        }
      }
      const imported = {
        id: makeId('grp'),
        name: String(grp.name).slice(0, 50),
        createdAt: grp.createdAt || new Date().toISOString(),
        members: grp.members.map((m) => ({
          id: String(m.id || makeId('mem')),
          name: String(m.name || 'Member').slice(0, 40),
          publicKey: m.publicKey,
          isDemo: Boolean(m.isDemo),
        })),
        expenses: grp.expenses,
        settlements: Array.isArray(grp.settlements) ? grp.settlements : [],
      };
      state.groups.push(imported);
      state.activeGroupId = imported.id;
      saveState();
      renderApp();
      showToast(`Imported group "${imported.name}".`, 'success');
      refreshActiveGroupBalances({ quiet: true });
    } catch (err) {
      showToast(`Import failed: ${err.message}`, 'error', 5500);
    }
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================
  function bindEvents() {
    // Main navigation tabs
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchMainTab(btn.dataset.tab));
    });

    // History mini-tabs
    document.querySelectorAll('.mini-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.historyTab = btn.dataset.historyTab;
        document.querySelectorAll('.mini-tab').forEach((b) => b.classList.toggle('active', b === btn));
        const g = getActiveGroup();
        if (g) renderHistory(g);
      });
    });

    // Modal close buttons & backdrops
    document.querySelectorAll('[data-close-modal]').forEach((el) => {
      el.addEventListener('click', () => closeModal(el.dataset.closeModal));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal:not(.hidden)').forEach((m) => closeModal(m.id));
      }
    });

    // Onboarding
    document.getElementById('btn-quick-demo').addEventListener('click', handleQuickDemo);
    document.getElementById('btn-create-first-group').addEventListener('click', () => {
      setInlineError('new-group-error', '');
      document.getElementById('new-group-name').value = '';
      openModal('modal-new-group');
    });

    // Group bar
    document.getElementById('group-select').addEventListener('change', (e) => {
      state.activeGroupId = e.target.value;
      saveState();
      renderApp();
      refreshActiveGroupBalances({ quiet: true });
    });

    document.getElementById('btn-new-group').addEventListener('click', () => {
      setInlineError('new-group-error', '');
      document.getElementById('new-group-name').value = '';
      openModal('modal-new-group');
    });

    document.getElementById('btn-delete-group').addEventListener('click', () => {
      const group = getActiveGroup();
      if (!group) return;
      if (!window.confirm(`Delete group "${group.name}" and its local history? (On-chain transactions remain on Stellar.)`)) return;
      state.groups = state.groups.filter((g) => g.id !== group.id);
      state.activeGroupId = state.groups[0]?.id || null;
      saveState();
      renderApp();
      showToast(`Deleted group "${group.name}".`, 'info');
    });

    document.getElementById('btn-refresh-balances').addEventListener('click', () => refreshActiveGroupBalances());
    document.getElementById('btn-export-group').addEventListener('click', handleExportGroup);
    document.getElementById('input-import-group').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      handleImportGroup(file);
      e.target.value = '';
    });

    // New Group Form
    document.getElementById('form-new-group').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = document.getElementById('new-group-name').value.trim();
      if (!name) {
        setInlineError('new-group-error', 'Enter a name for your group.');
        return;
      }
      const group = {
        id: makeId('grp'),
        name,
        createdAt: new Date().toISOString(),
        members: [],
        expenses: [],
        settlements: [],
      };
      state.groups.push(group);
      state.activeGroupId = group.id;
      saveState();
      closeModal('modal-new-group');
      renderApp();
      document.getElementById('form-add-member').classList.remove('hidden');
      showToast(`Created group "${name}". Add members to get started!`, 'success');
    });

    // Add Member toggle & generate demo keypair
    let pendingGeneratedDemo = null; // { publicKey, secretKey }

    const toggleMemberForm = (show) => {
      const form = document.getElementById('form-add-member');
      form.classList.toggle('hidden', !show);
      setInlineError('member-form-error', '');
      document.getElementById('member-gen-status').textContent = '';
      if (!show) {
        form.reset();
        pendingGeneratedDemo = null;
      }
    };

    document.getElementById('btn-toggle-add-member').addEventListener('click', () => {
      const form = document.getElementById('form-add-member');
      toggleMemberForm(form.classList.contains('hidden'));
    });
    document.getElementById('btn-cancel-member').addEventListener('click', () => toggleMemberForm(false));

    document.getElementById('btn-gen-fund-member').addEventListener('click', async () => {
      const btn = document.getElementById('btn-gen-fund-member');
      const status = document.getElementById('member-gen-status');
      setInlineError('member-form-error', '');
      btn.disabled = true;
      status.textContent = 'Generating & funding via Friendbot...';

      try {
        const kp = await generateAndFundDemoKeypair();
        pendingGeneratedDemo = kp;
        document.getElementById('member-pubkey').value = kp.publicKey;
        state.chainBalances[kp.publicKey] = (10_000n * STROOPS_PER_XLM).toString();
        status.textContent = 'Funded with 10,000 test XLM!';
        status.style.color = 'var(--green)';
      } catch (err) {
        status.textContent = '';
        setInlineError('member-form-error', `Friendbot funding failed: ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('form-add-member').addEventListener('submit', (e) => {
      e.preventDefault();
      const group = getActiveGroup();
      if (!group) return;

      const name = document.getElementById('member-name').value.trim();
      const pubkey = document.getElementById('member-pubkey').value.trim();

      if (!name) {
        setInlineError('member-form-error', 'Enter a member name.');
        return;
      }
      try {
        ensureSdkLoaded();
      } catch (err) {
        setInlineError('member-form-error', err.message);
        return;
      }
      if (!StellarSdk.StrKey.isValidEd25519PublicKey(pubkey)) {
        setInlineError('member-form-error', 'Enter a valid Stellar public key (starts with "G", 56 chars) or generate a demo keypair.');
        return;
      }
      if (group.members.some((m) => m.publicKey === pubkey)) {
        setInlineError('member-form-error', 'That Stellar public key is already in this group.');
        return;
      }

      const isDemo = Boolean(pendingGeneratedDemo && pendingGeneratedDemo.publicKey === pubkey);
      if (isDemo) {
        state.demoSecrets[pubkey] = pendingGeneratedDemo.secretKey;
      }

      group.members.push({
        id: makeId('mem'),
        name,
        publicKey: pubkey,
        isDemo,
      });

      pendingGeneratedDemo = null;
      saveState();
      toggleMemberForm(false);
      renderApp();
      refreshActiveGroupBalances({ quiet: true });
      showToast(`Added ${name} to ${group.name}.`, 'success');
    });

    // Delegated member list actions (Copy, Fund, Remove)
    document.getElementById('members-list').addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('[data-copy-key]');
      if (copyBtn) {
        try {
          await navigator.clipboard.writeText(copyBtn.dataset.copyKey);
          showToast('Public key copied to clipboard.', 'success', 2000);
        } catch {
          showToast('Copy failed — select the key manually.', 'warn');
        }
        return;
      }

      const fundBtn = e.target.closest('[data-fund-key]');
      if (fundBtn) {
        const key = fundBtn.dataset.fundKey;
        fundBtn.disabled = true;
        fundBtn.textContent = 'Funding...';
        try {
          const res = await fundWithFriendbot(key);
          showToast(
            res.status === 'already_exists'
              ? 'Account already funded on testnet.'
              : 'Account funded with 10,000 test XLM via Friendbot!',
            'success'
          );
          await refreshActiveGroupBalances({ quiet: true });
        } catch (err) {
          showToast(`Friendbot error: ${err.message}`, 'error');
          fundBtn.disabled = false;
          fundBtn.textContent = 'Fund';
        }
        return;
      }

      const removeBtn = e.target.closest('[data-remove-member]');
      if (removeBtn) {
        const group = getActiveGroup();
        const memId = removeBtn.dataset.removeMember;
        if (!group) return;

        const usedInExpense = group.expenses.some(
          (exp) => exp.payerId === memId || (exp.shares || []).some((s) => s.memberId === memId)
        );
        const usedInSettlement = group.settlements.some((s) => s.fromId === memId || s.toId === memId);
        if (usedInExpense || usedInSettlement) {
          showToast('Cannot remove a member who is part of existing expenses or settlements.', 'warn', 4500);
          return;
        }
        group.members = group.members.filter((m) => m.id !== memId);
        saveState();
        renderApp();
        showToast('Member removed.', 'info');
      }
    });

    // Add Expense form & live preview
    document.getElementById('expense-amount').addEventListener('input', updateSplitPreview);
    document.getElementById('expense-participants').addEventListener('change', updateSplitPreview);
    document.getElementById('btn-select-all-split').addEventListener('click', () => {
      document.querySelectorAll('input[name="expense-participant"]').forEach((cb) => {
        cb.checked = true;
      });
      updateSplitPreview();
    });

    document.getElementById('form-add-expense').addEventListener('submit', (e) => {
      e.preventDefault();
      const group = getActiveGroup();
      if (!group) return;
      setInlineError('expense-form-error', '');

      if (group.members.length === 0) {
        setInlineError('expense-form-error', 'Add group members before adding an expense.');
        return;
      }

      const payerId = document.getElementById('expense-payer').value;
      const amountRaw = document.getElementById('expense-amount').value;
      const note = document.getElementById('expense-note').value.trim();
      const participantIds = Array.from(
        document.querySelectorAll('input[name="expense-participant"]:checked')
      ).map((el) => el.value);

      if (!payerId) {
        setInlineError('expense-form-error', 'Select who paid for this expense.');
        return;
      }
      if (!note) {
        setInlineError('expense-form-error', 'Enter a short description or note.');
        return;
      }
      if (participantIds.length === 0) {
        setInlineError('expense-form-error', 'Select at least one member to split the expense among.');
        return;
      }

      let amountStroops;
      try {
        amountStroops = parseXlmToStroops(amountRaw);
      } catch (err) {
        setInlineError('expense-form-error', err.message);
        return;
      }

      const shares = splitStroopsEvenly(amountStroops, participantIds);
      group.expenses.push({
        id: makeId('exp'),
        payerId,
        amountStroops: amountStroops.toString(),
        note,
        shares,
        createdAt: new Date().toISOString(),
      });

      document.getElementById('expense-amount').value = '';
      document.getElementById('expense-note').value = '';
      document.getElementById('expense-split-preview').classList.add('hidden');
      saveState();
      renderApp();
      showToast(`Added "${note}" (${formatStroops(amountStroops)} XLM).`, 'success');
    });

    // Delegated settlement plan button
    document.getElementById('settlements-plan').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-settle-idx]');
      if (!btn) return;
      openSettleModal(btn.dataset.fromId, btn.dataset.toId, btn.dataset.amountStroops, btn.dataset.settleIdx);
    });

    // Settle modal memo live counter & submit
    document.getElementById('settle-memo').addEventListener('input', updateMemoByteCounter);
    document.getElementById('form-settle').addEventListener('submit', handleExecuteSettlement);

    // Success modal quick verify
    document.getElementById('btn-verify-from-success').addEventListener('click', () => {
      const hash = state.lastSuccessTxHash;
      closeModal('modal-settle-success');
      if (hash) {
        switchMainTab('verify');
        document.getElementById('verify-tx-hash').value = hash;
        verifyTransactionByHash(hash);
      }
    });

    // History actions (delete expense, quick verify)
    document.getElementById('history-expenses').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-delete-expense]');
      if (!btn) return;
      const group = getActiveGroup();
      if (!group) return;
      group.expenses = group.expenses.filter((exp) => exp.id !== btn.dataset.deleteExpense);
      saveState();
      renderApp();
      showToast('Expense removed; balances recalculated.', 'info');
    });

    document.getElementById('history-settlements').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-quick-verify]');
      if (!btn) return;
      const hash = btn.dataset.quickVerify;
      switchMainTab('verify');
      document.getElementById('verify-tx-hash').value = hash;
      verifyTransactionByHash(hash);
    });

    // Verify form & recent chips
    document.getElementById('form-verify-tx').addEventListener('submit', (e) => {
      e.preventDefault();
      verifyTransactionByHash(document.getElementById('verify-tx-hash').value);
    });

    document.getElementById('recent-tx-chip-list').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-chip-hash]');
      if (!chip) return;
      const hash = chip.dataset.chipHash;
      document.getElementById('verify-tx-hash').value = hash;
      verifyTransactionByHash(hash);
    });
  }

  // =========================================================================
  // Initialization
  // =========================================================================
  function init() {
    loadState();
    bindEvents();
    renderApp();

    try {
      ensureSdkLoaded();
      if (getActiveGroup()?.members.length) {
        refreshActiveGroupBalances({ quiet: true });
      }
    } catch (err) {
      showGlobalAlert(err.message);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
