/* global StellarSdk */
/*
 * =========================================================================
 * OrbitSplit Bug Fixes & Improvements Log (Hackathon Final Polish)
 * =========================================================================
 * 1. [Math/UI Bug] formatStroops(0n, { minDecimals: 0 }) returned "0." with
 *    a stray trailing decimal point (visible in the Net Balances invariant
 *    badge). Fixed to omit the decimal point when fractional part is empty.
 * 2. [Math/Validation Bug] parseXlmToStroops did not enforce Stellar's max
 *    int64 stroop limit (9223372036854775807). Added MAX_INT64_STROOPS check.
 * 3. [State/Math Bug] computeNetBalances credited the full expense amount to
 *    a payer even if a share referenced a missing member ID, which could
 *    break the zero-sum invariant. Fixed to require valid payer, valid share
 *    members, and valid settlement endpoints.
 * 4. [Logic Bug] countNaivePairwiseTransfers ignored already-settled
 *    payments, causing the "Simplified: X -> Y tx" badge to compare
 *    pre-settlement naive IOUs against post-settlement plans. Fixed to net
 *    out recorded settlements before counting remaining naive pairs.
 * 5. [State/Race Bug] Switching or deleting a group while an on-chain
 *    balance fetch was in flight allowed the stale callback to overwrite the
 *    newly active group's members DOM. Fixed by bumping balanceFetchToken on
 *    group change/delete and asserting state.activeGroupId === group.id.
 * 6. [State Bug] pendingGeneratedDemo in the Add Member form was not reset
 *    when switching/deleting groups, risking a demo keypair generated for
 *    Group A being saved into Group B. Fixed via centralized reset helper.
 * 7. [Error Path Bug] extractHorizonError joined multiple operation result
 *    codes into a single string before looking up hints, so hint lookup
 *    failed whenever more than one operation code was present. Fixed to
 *    inspect each operation code individually.
 * 8. [Validation Bug] handleImportGroup did not validate expenses, shares
 *    sums, settlements, tx hashes, or duplicate member IDs/public keys,
 *    allowing malformed JSON to crash renderApp() via BigInt(). Added strict
 *    validateAndNormalizeGroup() shared by JSON import and URL share import.
 * 9. [Memo Bug] buildDefaultMemo could truncate the ":S<n>" suffix on long
 *    names and updateMemoByteCounter didn't reflect trimmed bytes submitted.
 *    Fixed suffix preservation and aligned byte counting with trimmed memo.
 * 10. [Partial Failure Bug] Quick Demo mutated state.demoSecrets and
 *     state.chainBalances inside Promise.all before all accounts succeeded.
 *     Now commits keypairs atomically per group with instant UI render and
 *     background Friendbot funding + retry logic.
 * 11. [Modal/Race Bug] Settlement modal could be dismissed while a Horizon
 *     transaction submission was in flight. Added isSettling guard.
 * 12. [UX/Browser Bug] handleExportGroup revoked the Blob URL synchronously
 *     right after a.click(), which can cancel downloads in Safari/Firefox.
 *     Delayed revokeObjectURL safely.
 * 13. [Date/Clipboard Bug] Added formatDateSafe() to prevent "Invalid Date"
 *     strings and copyToClipboard() with execCommand fallback for non-HTTPS.
 * =========================================================================
 */
(() => {
  'use strict';

  // =========================================================================
  // Constants & Configuration (Stellar Testnet Only)
  // =========================================================================
  const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
  const FRIENDBOT_URL = 'https://friendbot.stellar.org';
  const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
  const EXPLORER_ACCT_BASE = 'https://stellar.expert/explorer/testnet/account/';
  const SAMPLE_VERIFIED_TX = '0469e47903d2f2848fb530f53a67ea1d796d1646edef856a52a640f897483be5';

  const STORAGE_KEY_GROUPS = 'orbitsplit_groups_v1';
  const STORAGE_KEY_ACTIVE = 'orbitsplit_active_group_v1';
  const STORAGE_KEY_SECRETS = 'orbitsplit_demo_secrets_v1'; // Testnet demo keypairs only

  const STROOPS_PER_XLM = 10_000_000n;
  const MAX_INT64_STROOPS = 9_223_372_036_854_775_807n;
  const MAX_MEMO_BYTES = 28;
  const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;
  const TX_HASH_EXTRACT_REGEX = /[0-9a-fA-F]{64}/;
  const XLM_AMOUNT_REGEX = /^\d+(\.\d{1,7})?$/;
  const INTEGER_STRING_REGEX = /^\d+$/;
  const SHARE_HASH_PREFIX = '#group=';
  const DEFAULT_TX_TIMEOUT_SEC = 120;

  // =========================================================================
  // Application State
  // =========================================================================
  let horizonServer = null;
  let state = {
    groups: [],
    activeGroupId: null,
    demoSecrets: {}, // { [publicKey]: secretSeed } — testnet only!
    chainBalances: {}, // { [publicKey]: stroopsBigIntString | 'funding' | 'unfunded' | 'error' }
    historyTab: 'expenses',
    pendingSettlement: null,
    lastSuccessTxHash: null,
    isSettling: false,
    isLoadingDemo: false,
  };
  let balanceFetchToken = 0;
  let pendingGeneratedDemo = null; // { publicKey, secretKey }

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
    if (stroops > MAX_INT64_STROOPS) {
      throw new Error('Amount exceeds the maximum representable Stellar int64 stroop limit.');
    }
    return stroops;
  }

  function parseXlmToStroopsAllowZero(str) {
    const cleaned = String(str ?? '0').trim();
    if (!XLM_AMOUNT_REGEX.test(cleaned)) {
      return 0n;
    }
    const [whole, frac = ''] = cleaned.split('.');
    const stroops = BigInt(whole || '0') * STROOPS_PER_XLM + BigInt(frac.padEnd(7, '0').slice(0, 7));
    return stroops > MAX_INT64_STROOPS ? MAX_INT64_STROOPS : stroops;
  }

  function parseStroopsStrict(value, { allowZero = false, label = 'Amount' } = {}) {
    const s = String(value ?? '').trim();
    if (!INTEGER_STRING_REGEX.test(s)) {
      throw new Error(`${label} must be an integer stroop string.`);
    }
    const big = BigInt(s);
    if (allowZero ? big < 0n : big <= 0n) {
      throw new Error(`${label} must be ${allowZero ? 'non-negative' : 'greater than 0'} stroops.`);
    }
    if (big > MAX_INT64_STROOPS) {
      throw new Error(`${label} exceeds the maximum Stellar stroop limit.`);
    }
    return big;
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
    return frac.length > 0 ? `${prefix}${whole.toString()}.${frac}` : `${prefix}${whole.toString()}`;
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
   * Safely resolves an expense's share array, falling back to even split only
   * if shares are missing. Returns null if the expense cannot be applied cleanly.
   */
  function resolveExpenseShares(exp, validMemberIds) {
    if (!validMemberIds.has(exp.payerId)) return null;
    let total;
    try {
      total = BigInt(exp.amountStroops);
      if (total <= 0n) return null;
    } catch {
      return null;
    }

    let shares;
    if (Array.isArray(exp.shares) && exp.shares.length > 0) {
      let shareSum = 0n;
      for (const s of exp.shares) {
        if (!s || !validMemberIds.has(s.memberId)) return null;
        try {
          const amt = BigInt(s.amountStroops);
          if (amt < 0n) return null;
          shareSum += amt;
        } catch {
          return null;
        }
      }
      if (shareSum !== total) return null;
      shares = exp.shares;
    } else if (Array.isArray(exp.participantIds) && exp.participantIds.length > 0) {
      const ids = exp.participantIds.filter((id) => validMemberIds.has(id));
      if (ids.length === 0) return null;
      shares = splitStroopsEvenly(total, ids);
    } else {
      return null;
    }

    return { total, shares };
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
      const resolved = resolveExpenseShares(exp, balances);
      if (!resolved) continue;
      balances.set(exp.payerId, balances.get(exp.payerId) + resolved.total);
      for (const share of resolved.shares) {
        balances.set(share.memberId, balances.get(share.memberId) - BigInt(share.amountStroops));
      }
    }

    for (const s of group.settlements) {
      if (!balances.has(s.fromId) || !balances.has(s.toId) || s.fromId === s.toId) continue;
      try {
        const amt = BigInt(s.amountStroops);
        if (amt <= 0n) continue;
        balances.set(s.fromId, balances.get(s.fromId) + amt);
        balances.set(s.toId, balances.get(s.toId) - amt);
      } catch {
        continue;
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
   * Counts naive unique pairwise debtor->creditor IOUs after netting out
   * recorded settlements so the UI accurately shows transfers saved.
   */
  function countNaivePairwiseTransfers(group) {
    const validIds = new Set(group.members.map((m) => m.id));
    const pairs = new Map();
    const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

    for (const exp of group.expenses) {
      const resolved = resolveExpenseShares(exp, validIds);
      if (!resolved) continue;
      for (const share of resolved.shares) {
        if (share.memberId === exp.payerId) continue;
        const k = key(share.memberId, exp.payerId);
        const dir = share.memberId < exp.payerId ? 1n : -1n;
        pairs.set(k, (pairs.get(k) || 0n) + dir * BigInt(share.amountStroops));
      }
    }

    for (const s of group.settlements) {
      if (!validIds.has(s.fromId) || !validIds.has(s.toId) || s.fromId === s.toId) continue;
      try {
        const amt = BigInt(s.amountStroops);
        if (amt <= 0n) continue;
        const k = key(s.fromId, s.toId);
        const dir = s.fromId < s.toId ? -1n : 1n;
        pairs.set(k, (pairs.get(k) || 0n) + dir * amt);
      } catch {
        continue;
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
  const utf8Decoder = new TextDecoder();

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
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    }
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

  function formatDateSafe(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
  }

  function buildDefaultMemo(groupName, settlementIndex) {
    const suffix = `:S${settlementIndex}`;
    const prefix = 'OS:';
    const maxGroupBytes = Math.max(1, MAX_MEMO_BYTES - getUtf8ByteLength(prefix) - getUtf8ByteLength(suffix));
    const cleanGroup = String(groupName || 'Grp').replace(/[^A-Za-z0-9]/g, '') || 'Grp';
    return truncateUtf8Bytes(`${prefix}${truncateUtf8Bytes(cleanGroup, maxGroupBytes)}${suffix}`, MAX_MEMO_BYTES);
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
      el.classList.add('toast-out');
      setTimeout(() => el.remove(), 220);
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

  function setButtonLoading(btn, isLoading, loadingLabel, idleHtml) {
    if (!btn) return;
    if (isLoading) {
      if (!btn.dataset.idleHtml) {
        btn.dataset.idleHtml = idleHtml || btn.innerHTML;
      }
      btn.disabled = true;
      btn.innerHTML = `<span class="spinner spinner-sm" aria-hidden="true"></span> ${escapeHtml(loadingLabel)}`;
    } else {
      btn.disabled = false;
      btn.innerHTML = idleHtml || btn.dataset.idleHtml || btn.innerHTML;
      delete btn.dataset.idleHtml;
    }
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to execCommand fallback
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function resetAddMemberForm() {
    const form = document.getElementById('form-add-member');
    if (form) {
      form.reset();
      form.classList.add('hidden');
    }
    setInlineError('member-form-error', '');
    const status = document.getElementById('member-gen-status');
    if (status) {
      status.textContent = '';
      status.style.color = '';
    }
    pendingGeneratedDemo = null;
  }

  // =========================================================================
  // URL-Safe Base64 Encoding / Decoding (UTF-8 safe, for Share Links)
  // =========================================================================
  function encodeUtf8Base64Url(str) {
    const bytes = utf8Encoder.encode(str);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeUtf8Base64Url(base64url) {
    if (!/^[A-Za-z0-9\-_]+$/.test(base64url)) {
      throw new Error('Share link contains invalid characters.');
    }
    const padded = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return utf8Decoder.decode(bytes);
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
  // Group Validation & Normalization (Shared by JSON Import & Share Links)
  // =========================================================================
  function validateAndNormalizeGroup(raw) {
    ensureSdkLoaded();
    if (!raw || typeof raw !== 'object') {
      throw new Error('Invalid group data.');
    }
    const name = String(raw.name || '').trim().slice(0, 50);
    if (!name) {
      throw new Error('Group name is missing.');
    }
    if (!Array.isArray(raw.members) || !Array.isArray(raw.expenses)) {
      throw new Error('Group must include members and expenses arrays.');
    }

    const seenIds = new Set();
    const seenKeys = new Set();
    const members = raw.members.map((m, idx) => {
      if (!m || typeof m !== 'object') {
        throw new Error(`Member #${idx + 1} is invalid.`);
      }
      const mName = String(m.name || '').trim().slice(0, 40);
      const pubkey = String(m.publicKey || '').trim();
      const id = String(m.id || makeId('mem')).trim();

      if (!mName) throw new Error(`Member #${idx + 1} is missing a name.`);
      if (!StellarSdk.StrKey.isValidEd25519PublicKey(pubkey)) {
        throw new Error(`Invalid Stellar public key for member "${mName}".`);
      }
      if (seenKeys.has(pubkey)) {
        throw new Error(`Duplicate Stellar public key for member "${mName}".`);
      }
      if (seenIds.has(id)) {
        throw new Error(`Duplicate member ID "${id}".`);
      }
      seenKeys.add(pubkey);
      seenIds.add(id);

      return {
        id,
        name: mName,
        publicKey: pubkey,
        isDemo: Boolean(m.isDemo),
      };
    });

    const expenses = raw.expenses.map((exp, idx) => {
      if (!exp || typeof exp !== 'object') {
        throw new Error(`Expense #${idx + 1} is invalid.`);
      }
      const payerId = String(exp.payerId || '').trim();
      if (!seenIds.has(payerId)) {
        throw new Error(`Expense #${idx + 1} references an unknown payer.`);
      }
      const note = String(exp.note || 'Expense').trim().slice(0, 80) || 'Expense';
      const amountStroops = parseStroopsStrict(exp.amountStroops, { label: `Expense #${idx + 1} amount` });

      let shares;
      if (Array.isArray(exp.shares) && exp.shares.length > 0) {
        let sum = 0n;
        const shareMemberSet = new Set();
        shares = exp.shares.map((sh) => {
          const memberId = String(sh?.memberId || '').trim();
          if (!seenIds.has(memberId)) {
            throw new Error(`Expense "${note}" includes an unknown participant.`);
          }
          if (shareMemberSet.has(memberId)) {
            throw new Error(`Expense "${note}" has a duplicate participant.`);
          }
          shareMemberSet.add(memberId);
          const amt = parseStroopsStrict(sh.amountStroops, { allowZero: true, label: `Share in "${note}"` });
          sum += amt;
          return { memberId, amountStroops: amt.toString() };
        });
        if (sum !== amountStroops) {
          throw new Error(`Expense "${note}" shares do not sum exactly to total amount.`);
        }
      } else if (Array.isArray(exp.participantIds) && exp.participantIds.length > 0) {
        const validP = exp.participantIds.map((p) => String(p || '').trim()).filter((p) => seenIds.has(p));
        if (validP.length === 0) {
          throw new Error(`Expense "${note}" has no valid participants.`);
        }
        shares = splitStroopsEvenly(amountStroops, validP);
      } else {
        throw new Error(`Expense "${note}" is missing share details.`);
      }

      const rawDate = new Date(exp.createdAt);
      const createdAt = Number.isNaN(rawDate.getTime()) ? new Date().toISOString() : rawDate.toISOString();

      return {
        id: String(exp.id || makeId('exp')),
        payerId,
        amountStroops: amountStroops.toString(),
        note,
        shares,
        createdAt,
      };
    });

    const rawSettlements = Array.isArray(raw.settlements) ? raw.settlements : [];
    const settlements = rawSettlements.map((s, idx) => {
      if (!s || typeof s !== 'object') {
        throw new Error(`Settlement #${idx + 1} is invalid.`);
      }
      const fromId = String(s.fromId || '').trim();
      const toId = String(s.toId || '').trim();
      if (!seenIds.has(fromId) || !seenIds.has(toId) || fromId === toId) {
        throw new Error(`Settlement #${idx + 1} has invalid sender/recipient.`);
      }
      const amountStroops = parseStroopsStrict(s.amountStroops, { label: `Settlement #${idx + 1} amount` });
      const txHash = String(s.txHash || '').trim();
      if (!TX_HASH_REGEX.test(txHash)) {
        throw new Error(`Settlement #${idx + 1} has an invalid 64-char transaction hash.`);
      }
      const rawDate = new Date(s.createdAt);
      const createdAt = Number.isNaN(rawDate.getTime()) ? new Date().toISOString() : rawDate.toISOString();
      const ledger = s.ledger !== null && s.ledger !== undefined && String(s.ledger).trim() !== ''
        ? String(s.ledger).slice(0, 20)
        : null;

      return {
        id: String(s.id || makeId('set')),
        fromId,
        toId,
        amountStroops: amountStroops.toString(),
        memo: truncateUtf8Bytes(String(s.memo || ''), MAX_MEMO_BYTES),
        txHash: txHash.toLowerCase(),
        ledger,
        createdAt,
      };
    });

    const rawGroupDate = new Date(raw.createdAt);
    return {
      id: makeId('grp'),
      name,
      createdAt: Number.isNaN(rawGroupDate.getTime()) ? new Date().toISOString() : rawGroupDate.toISOString(),
      members,
      expenses,
      settlements,
    };
  }

  function groupFingerprint(group) {
    const keys = group.members.map((m) => m.publicKey).sort().join(',');
    const expSig = group.expenses.map((e) => `${e.id}:${e.amountStroops}`).sort().join(',');
    const setSig = group.settlements.map((s) => s.txHash.toLowerCase()).sort().join(',');
    return `${group.name}|${keys}|${expSig}|${setSig}`;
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
        const opCodeArr = Array.isArray(resultCodes.operations) ? resultCodes.operations : [];
        const opCodes = opCodeArr.join(', ');
        const hints = {
          tx_insufficient_balance: 'Sender has insufficient XLM balance (remember 1 XLM minimum reserve + fees).',
          tx_bad_seq: 'Transaction sequence number mismatch. Try submitting again.',
          tx_too_late: 'Transaction timed out before reaching ledger. Please try again.',
          tx_failed: 'Transaction failed on-ledger.',
          op_underfunded: 'Sender has insufficient available XLM (above minimum reserve) to send this payment.',
          op_no_destination: 'Destination account does not exist on Testnet yet. Fund it with Friendbot first.',
        };
        const failingOpHint = opCodeArr.map((c) => hints[c]).find(Boolean) || '';
        const hint = failingOpHint || hints[txCode] || '';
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

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fundWithFriendbot(publicKey, { retries = 1 } = {}) {
    const url = `${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`;
    let lastError = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          return { status: 'funded', data: await res.json() };
        }
        let detail = `Friendbot returned HTTP ${res.status}`;
        let alreadyExists = false;
        try {
          const body = await res.json();
          if (body.detail && String(body.detail).toLowerCase().includes('already exists')) {
            alreadyExists = true;
          }
          detail = body.detail || body.title || detail;
        } catch {
          // Keep default HTTP status message
        }
        if (alreadyExists) return { status: 'already_exists' };

        lastError = new Error(detail);
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          await sleep(1100 * (attempt + 1));
          continue;
        }
        throw lastError;
      } catch (err) {
        lastError = err;
        if (attempt < retries) {
          await sleep(1100 * (attempt + 1));
          continue;
        }
      }
    }
    throw lastError || new Error('Friendbot funding failed.');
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

  async function refreshActiveGroupBalances({ quiet = false } = {}) {
    const group = getActiveGroup();
    if (!group || group.members.length === 0) return;

    const targetGroupId = group.id;
    const myToken = ++balanceFetchToken;
    const btn = document.getElementById('btn-refresh-balances');
    if (btn && !quiet) {
      setButtonLoading(btn, true, 'Refreshing...');
    }

    try {
      await Promise.all(
        group.members.map(async (m) => {
          try {
            const bal = await fetchAccountXlmStroops(m.publicKey);
            if (myToken !== balanceFetchToken || state.activeGroupId !== targetGroupId) return;
            state.chainBalances[m.publicKey] = typeof bal === 'bigint' ? bal.toString() : bal;
          } catch {
            if (myToken !== balanceFetchToken || state.activeGroupId !== targetGroupId) return;
            state.chainBalances[m.publicKey] = 'error';
          }
        })
      );
      if (myToken === balanceFetchToken && state.activeGroupId === targetGroupId) {
        const currentGroup = getActiveGroup();
        if (currentGroup) renderMembers(currentGroup);
        if (!quiet) showToast('Updated live Testnet balances from Horizon.', 'success');
      }
    } catch (err) {
      if (!quiet) showToast(extractHorizonError(err), 'error');
    } finally {
      if (btn && !quiet) {
        setButtonLoading(btn, false, '', 'Refresh On-Chain Balances');
      }
    }
  }

  async function generateAndFundDemoKeypair() {
    ensureSdkLoaded();
    const kp = StellarSdk.Keypair.random();
    const publicKey = kp.publicKey();
    const secretKey = kp.secret();
    await fundWithFriendbot(publicKey, { retries: 1 });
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
    if (modalId === 'modal-settle' && state.isSettling) {
      showToast('Transaction is being submitted — please wait a moment.', 'warn', 2600);
      return;
    }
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
    renderFundingBanner(group);
    renderStats(group);
    renderMembers(group);
    renderExpenseFormMembers(group);
    renderBalancesAndPlan(group);
    renderHistory(group);
    renderRecentTxChips();
  }

  function renderFundingBanner(group) {
    const banner = document.getElementById('funding-banner');
    if (!banner) return;
    const fundingCount = group.members.filter((m) => state.chainBalances[m.publicKey] === 'funding').length;
    if (fundingCount > 0) {
      banner.innerHTML = `<span class="spinner spinner-sm" aria-hidden="true"></span> Funding ${fundingCount} demo account${fundingCount === 1 ? '' : 's'} via Stellar Friendbot (10,000 test XLM each)... You can inspect expenses and plans right away!`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
      banner.textContent = '';
    }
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
    const totalSpend = group.expenses.reduce((acc, e) => {
      try {
        return acc + BigInt(e.amountStroops);
      } catch {
        return acc;
      }
    }, 0n);
    const totalSettled = group.settlements.reduce((acc, s) => {
      try {
        return acc + BigInt(s.amountStroops);
      } catch {
        return acc;
      }
    }, 0n);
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
      container.innerHTML = `<div class="empty-state"><strong>No members yet.</strong><br />Click <strong>+ Add Member</strong> to paste a Stellar Testnet public key or generate a Friendbot-funded demo account.</div>`;
      return;
    }

    container.innerHTML = group.members
      .map((m) => {
        const hasDemoSecret = Boolean(state.demoSecrets[m.publicKey]);
        const chainVal = state.chainBalances[m.publicKey];
        let balHtml = 'On-chain: —';
        let balCls = '';
        if (chainVal === 'funding') {
          balHtml = '<span class="spinner spinner-sm" aria-hidden="true"></span> Funding via Friendbot...';
          balCls = 'badge-funding-text';
        } else if (chainVal === 'unfunded') {
          balHtml = 'Unfunded on testnet';
          balCls = 'accent-red';
        } else if (chainVal === 'error') {
          balHtml = 'Balance fetch failed';
          balCls = 'muted-text';
        } else if (typeof chainVal === 'string') {
          balHtml = `On-chain: ${escapeHtml(formatStroops(chainVal))} XLM`;
        }

        const keyShort = shortKey(m.publicKey);
        return `
          <div class="member-item" data-member-id="${escapeHtml(m.id)}">
            <div class="member-main">
              <div class="member-name-row">
                <span class="member-name">${escapeHtml(m.name)}</span>
                ${hasDemoSecret ? '<span class="badge badge-amber" title="Testnet demo secret stored locally for one-click signing">Demo Key</span>' : '<span class="badge badge-subtle" title="No secret key stored — read/settle with sender secret key in memory">External Key</span>'}
              </div>
              <div class="member-key-row">
                <a class="member-key-link mono" href="${EXPLORER_ACCT_BASE}${encodeURIComponent(m.publicKey)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(m.publicKey)}">${escapeHtml(keyShort)} &nearr;</a>
                <button type="button" class="link-btn" data-copy-key="${escapeHtml(m.publicKey)}">Copy</button>
              </div>
            </div>
            <div class="member-right">
              <span class="member-chain-bal mono ${balCls}">${balHtml}</span>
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
      participantsBox.innerHTML = `<span class="muted-text small">Add at least two members above to split shared expenses.</span>`;
      updateSplitPreview();
      return;
    }

    const validPrevPayer = group.members.some((m) => m.id === prevPayer) ? prevPayer : group.members[0].id;
    payerSelect.innerHTML = group.members
      .map(
        (m) => `<option value="${escapeHtml(m.id)}" ${m.id === validPrevPayer ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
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
    const summaryBtn = document.getElementById('btn-copy-summary');

    let sumCheck = 0n;
    for (const v of balancesMap.values()) sumCheck += v;
    invariantEl.textContent = `Sum: ${formatStroops(sumCheck, { minDecimals: 0 })} XLM`;

    if (summaryBtn) {
      summaryBtn.disabled = group.members.length === 0;
    }

    if (group.members.length === 0) {
      balancesContainer.innerHTML = `<div class="empty-state"><strong>Ready to split.</strong><br />Add members and log your first expense to calculate exact stroop net balances.</div>`;
      planContainer.innerHTML = `<div class="empty-state">No settlements needed yet. Once expenses are added, the fewest required Stellar transfers appear here.</div>`;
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
      planContainer.innerHTML = group.expenses.length === 0
        ? `<div class="empty-state">No expenses logged yet. Add a shared expense on the left to compute settlements.</div>`
        : `<div class="empty-state">All square! Every member's net balance is <strong>0.00 XLM</strong>.</div>`;
      return;
    }

    planContainer.innerHTML = plan
      .map((p, idx) => {
        const from = getMember(group, p.fromId);
        const to = getMember(group, p.toId);
        if (!from || !to) return '';
        const senderFunding = state.chainBalances[from.publicKey] === 'funding';
        const recipientFunding = state.chainBalances[to.publicKey] === 'funding';
        const isFunding = senderFunding || recipientFunding;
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
            <button type="button" class="btn btn-success btn-sm" data-settle-idx="${idx}" data-from-id="${escapeHtml(p.fromId)}" data-to-id="${escapeHtml(p.toId)}" data-amount-stroops="${escapeHtml(p.amountStroops.toString())}" ${isFunding ? 'disabled title="Waiting for Friendbot funding to finish"' : ''}>
              ${isFunding ? '<span class="spinner spinner-sm" aria-hidden="true"></span> Funding...' : 'Settle on Stellar'}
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
      expContainer.innerHTML = `<div class="empty-state">No expenses added yet. Use <strong>Add Shared Expense</strong> to record dinner, lodging, or travel costs.</div>`;
    } else {
      expContainer.innerHTML = [...group.expenses]
        .reverse()
        .map((exp) => {
          const payer = getMember(group, exp.payerId);
          const names = (exp.shares || [])
            .map((s) => getMember(group, s.memberId)?.name || 'Unknown')
            .join(', ');
          const dateStr = formatDateSafe(exp.createdAt);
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
      setContainer.innerHTML = `<div class="empty-state">No on-chain settlements executed yet. Click <strong>Settle on Stellar</strong> above to submit a real Testnet payment.</div>`;
    } else {
      setContainer.innerHTML = [...group.settlements]
        .reverse()
        .map((s) => {
          const from = getMember(group, s.fromId);
          const to = getMember(group, s.toId);
          const dateStr = formatDateSafe(s.createdAt);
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
                  <button type="button" class="link-btn" data-copy-tx="${escapeHtml(s.txHash)}">Copy hash</button>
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

    const chips = allSettlements.slice(0, 6).map(
      (s) => `
        <button type="button" class="tx-chip" data-chip-hash="${escapeHtml(s.txHash)}" title="${escapeHtml(s.groupName)} — ${escapeHtml(formatStroops(s.amountStroops))} XLM">
          ${escapeHtml(s.txHash.slice(0, 10))}... (${escapeHtml(formatStroops(s.amountStroops))} XLM)
        </button>
      `
    );

    if (!allSettlements.some((s) => s.txHash.toLowerCase() === SAMPLE_VERIFIED_TX)) {
      chips.push(`
        <button type="button" class="tx-chip tx-chip-sample" data-chip-hash="${SAMPLE_VERIFIED_TX}" title="Sample verified OrbitSplit CLI demo transaction on Stellar Testnet">
          Sample: ${SAMPLE_VERIFIED_TX.slice(0, 10)}... (Demo Tx)
        </button>
      `);
    }

    wrapper.classList.remove('hidden');
    list.innerHTML = chips.join('');
  }

  // =========================================================================
  // Core Actions: Demo Group, Shareable Link, Settlement Summary Export
  // =========================================================================
  async function handleLoadDemoGroup() {
    if (state.isLoadingDemo) return;
    state.isLoadingDemo = true;

    const onboardingBtn = document.getElementById('btn-quick-demo');
    const workspaceBtn = document.getElementById('btn-load-demo-workspace');
    const progress = document.getElementById('quick-demo-progress');

    setButtonLoading(onboardingBtn, true, 'Generating 4 Testnet Accounts...');
    setButtonLoading(workspaceBtn, true, 'Loading Demo...');
    if (progress) {
      progress.classList.remove('hidden');
      progress.innerHTML = `<div class="loading-row"><span class="spinner"></span> Creating 4 Stellar Testnet keypairs and 5 realistic expenses...</div>`;
    }

    try {
      ensureSdkLoaded();

      // Generate 4 fresh Stellar Testnet keypairs immediately (zero wait time)
      const names = ['Alice', 'Bob', 'Charlie', 'Diana'];
      const demoMembers = names.map((name) => {
        const kp = StellarSdk.Keypair.random();
        return {
          id: makeId('mem'),
          name,
          publicKey: kp.publicKey(),
          secretKey: kp.secret(),
          isDemo: true,
        };
      });

      const [alice, bob, charlie, diana] = demoMembers;
      const allIds = [alice.id, bob.id, charlie.id, diana.id];
      const now = Date.now();

      const expenses = [
        {
          id: makeId('exp'),
          payerId: alice.id,
          amountStroops: parseXlmToStroops('120').toString(),
          note: 'Downtown loft (3 nights)',
          shares: splitStroopsEvenly(parseXlmToStroops('120'), allIds),
          createdAt: new Date(now - 3600_000 * 18).toISOString(),
        },
        {
          id: makeId('exp'),
          payerId: bob.id,
          amountStroops: parseXlmToStroops('50').toString(),
          note: 'Team ramen & gyoza dinner',
          shares: splitStroopsEvenly(parseXlmToStroops('50'), allIds),
          createdAt: new Date(now - 3600_000 * 12).toISOString(),
        },
        {
          id: makeId('exp'),
          payerId: charlie.id,
          amountStroops: parseXlmToStroops('25').toString(),
          note: 'Rideshare from airport',
          shares: splitStroopsEvenly(parseXlmToStroops('25'), [bob.id, charlie.id, diana.id]),
          createdAt: new Date(now - 3600_000 * 8).toISOString(),
        },
        {
          id: makeId('exp'),
          payerId: diana.id,
          amountStroops: parseXlmToStroops('40').toString(),
          note: 'Cold brew & hackathon snacks',
          shares: splitStroopsEvenly(parseXlmToStroops('40'), allIds),
          createdAt: new Date(now - 3600_000 * 4).toISOString(),
        },
        {
          id: makeId('exp'),
          payerId: alice.id,
          amountStroops: parseXlmToStroops('18.50').toString(),
          note: 'USB-C adapters & demo cables',
          shares: splitStroopsEvenly(parseXlmToStroops('18.50'), [alice.id, charlie.id]),
          createdAt: new Date(now - 3600_000 * 1).toISOString(),
        },
      ];

      // Store testnet-only demo secrets and mark accounts as funding
      const storedMembers = demoMembers.map(({ id, name, publicKey, secretKey, isDemo }) => {
        state.demoSecrets[publicKey] = secretKey;
        state.chainBalances[publicKey] = 'funding';
        return { id, name, publicKey, isDemo };
      });

      const demoGroup = {
        id: makeId('grp'),
        name: 'Full Orbit Hackathon',
        createdAt: new Date(now).toISOString(),
        members: storedMembers,
        expenses,
        settlements: [],
      };

      state.groups.push(demoGroup);
      state.activeGroupId = demoGroup.id;
      state.historyTab = 'expenses';
      balanceFetchToken++;
      resetAddMemberForm();
      saveState();
      renderApp();

      showToast('Demo group loaded (4 members, 5 expenses)! Funding accounts via Friendbot...', 'info', 5200);

      // Fund all 4 accounts concurrently in the background with retry
      let fundedCount = 0;
      let failedCount = 0;
      await Promise.all(
        storedMembers.map(async (m) => {
          try {
            await fundWithFriendbot(m.publicKey, { retries: 1 });
            state.chainBalances[m.publicKey] = (10_000n * STROOPS_PER_XLM).toString();
            fundedCount++;
          } catch {
            state.chainBalances[m.publicKey] = 'unfunded';
            failedCount++;
          }
          const currentGroup = getActiveGroup();
          if (currentGroup && currentGroup.id === demoGroup.id) {
            renderFundingBanner(currentGroup);
            renderMembers(currentGroup);
            renderBalancesAndPlan(currentGroup);
          }
        })
      );

      if (failedCount === 0) {
        showToast(`All ${fundedCount} demo accounts funded with 10,000 test XLM! Ready to settle.`, 'success', 5500);
      } else {
        showToast(`Funded ${fundedCount}/${storedMembers.length} demo accounts. Click "Fund" on unfunded member(s) to retry Friendbot.`, 'warn', 6500);
      }
      if (progress) {
        progress.classList.add('hidden');
        progress.textContent = '';
      }
    } catch (err) {
      if (progress) {
        progress.innerHTML = `<div class="form-error" style="margin:0;">${escapeHtml(extractHorizonError(err))}</div>`;
      }
      showToast(`Demo group setup failed: ${extractHorizonError(err)}`, 'error', 6000);
    } finally {
      state.isLoadingDemo = false;
      setButtonLoading(onboardingBtn, false, '', 'Load Demo Group (4 Members, 5 Expenses)');
      setButtonLoading(workspaceBtn, false, '', 'Load Demo Group');
    }
  }

  function buildShareableGroupUrl(group) {
    // Strictly public data ONLY — never reads state.demoSecrets
    const compactPayload = {
      v: 1,
      n: group.name,
      c: group.createdAt,
      m: group.members.map((m) => [m.id, m.name, m.publicKey]),
      e: group.expenses.map((e) => [
        e.id,
        e.payerId,
        e.amountStroops,
        e.note,
        (e.shares || []).map((s) => [s.memberId, s.amountStroops]),
        e.createdAt,
      ]),
      s: group.settlements.map((s) => [
        s.id,
        s.fromId,
        s.toId,
        s.amountStroops,
        s.memo,
        s.txHash,
        s.ledger || null,
        s.createdAt,
      ]),
    };
    const encoded = encodeUtf8Base64Url(JSON.stringify(compactPayload));
    const base = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    return `${base}${SHARE_HASH_PREFIX}${encoded}`;
  }

  async function handleCopyShareLink() {
    const group = getActiveGroup();
    if (!group) return;
    const btn = document.getElementById('btn-copy-share-link');
    try {
      const shareUrl = buildShareableGroupUrl(group);
      const copied = await copyToClipboard(shareUrl);
      if (copied) {
        if (shareUrl.length > 8000) {
          showToast('Share link copied (large group — link is long; consider JSON Export for backup).', 'warn', 5500);
        } else {
          showToast('Shareable group link copied! Includes public keys & expenses only (no secrets).', 'success', 4800);
        }
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = 'Link Copied!';
          setTimeout(() => {
            btn.textContent = orig;
          }, 1800);
        }
      } else {
        showToast('Could not copy automatically. Please check clipboard permissions.', 'warn');
      }
    } catch (err) {
      showToast(`Could not generate share link: ${err.message}`, 'error');
    }
  }

  function tryImportFromUrlHash() {
    const hash = window.location.hash || '';
    if (!hash.startsWith(SHARE_HASH_PREFIX)) return false;

    const encoded = hash.slice(SHARE_HASH_PREFIX.length);
    if (!encoded) return false;

    try {
      const jsonStr = decodeUtf8Base64Url(encoded);
      const parsed = JSON.parse(jsonStr);

      let rawGroup;
      if (parsed && parsed.v === 1 && Array.isArray(parsed.m) && Array.isArray(parsed.e)) {
        rawGroup = {
          name: parsed.n,
          createdAt: parsed.c,
          members: parsed.m.map((m) => ({ id: m[0], name: m[1], publicKey: m[2], isDemo: false })),
          expenses: parsed.e.map((e) => ({
            id: e[0],
            payerId: e[1],
            amountStroops: e[2],
            note: e[3],
            shares: Array.isArray(e[4]) ? e[4].map((sh) => ({ memberId: sh[0], amountStroops: sh[1] })) : [],
            createdAt: e[5],
          })),
          settlements: Array.isArray(parsed.s)
            ? parsed.s.map((s) => ({
                id: s[0],
                fromId: s[1],
                toId: s[2],
                amountStroops: s[3],
                memo: s[4],
                txHash: s[5],
                ledger: s[6],
                createdAt: s[7],
              }))
            : [],
        };
      } else {
        rawGroup = parsed.group || parsed;
      }

      const normalized = validateAndNormalizeGroup(rawGroup);
      const fp = groupFingerprint(normalized);
      const existing = state.groups.find((g) => groupFingerprint(g) === fp);

      if (existing) {
        state.activeGroupId = existing.id;
        showToast(`Opened shared group "${existing.name}" (already in your workspace).`, 'info', 4500);
      } else {
        state.groups.push(normalized);
        state.activeGroupId = normalized.id;
        showToast(`Imported shared group "${normalized.name}" (read/settle-ready — no secrets included).`, 'success', 5500);
      }

      saveState();
      // Remove hash cleanly so future reloads don't re-import
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
      return true;
    } catch (err) {
      showToast(`Could not import group from share link: ${err.message}`, 'error', 6500);
      return false;
    }
  }

  function buildSettlementSummaryText(group) {
    const balances = computeNetBalances(group);
    const plan = computeMinimalSettlements(balances);
    const totalSpend = group.expenses.reduce((acc, e) => acc + BigInt(e.amountStroops), 0n);
    const totalSettled = group.settlements.reduce((acc, s) => acc + BigInt(s.amountStroops), 0n);

    const lines = [
      `OrbitSplit Settlement Summary — ${group.name}`,
      'Network: Stellar Testnet',
      `Generated: ${new Date().toLocaleString()}`,
      `Members: ${group.members.length} | Expenses: ${group.expenses.length} | Total Spend: ${formatStroops(totalSpend)} XLM | Settled: ${formatStroops(totalSettled)} XLM`,
      '',
      'NET BALANCES',
    ];

    if (group.members.length === 0) {
      lines.push('- No members yet.');
    } else {
      for (const m of group.members) {
        const bal = balances.get(m.id) || 0n;
        const role = bal > 0n ? 'gets back' : bal < 0n ? 'owes' : 'settled';
        lines.push(`- ${m.name}: ${formatStroops(bal, { showSign: true })} XLM (${role})`);
      }
    }

    lines.push('', 'PENDING SETTLEMENTS (Who Pays Whom)');
    if (plan.length === 0) {
      lines.push(
        group.expenses.length === 0
          ? '- No expenses logged yet.'
          : "- All square! Every member's net balance is 0.00 XLM."
      );
    } else {
      plan.forEach((p, idx) => {
        const from = getMember(group, p.fromId)?.name || 'Unknown';
        const to = getMember(group, p.toId)?.name || 'Unknown';
        lines.push(`${idx + 1}. ${from} -> ${to}: ${formatStroops(p.amountStroops)} XLM`);
      });
    }

    lines.push('', 'CONFIRMED ON-CHAIN SETTLEMENTS');
    if (group.settlements.length === 0) {
      lines.push('- None yet.');
    } else {
      group.settlements.forEach((s, idx) => {
        const from = getMember(group, s.fromId)?.name || 'Unknown';
        const to = getMember(group, s.toId)?.name || 'Unknown';
        lines.push(`${idx + 1}. [Confirmed] ${formatStroops(s.amountStroops)} XLM — ${from} -> ${to}`);
        lines.push(`   Memo: ${s.memo || '—'} | Ledger: ${s.ledger || '—'}`);
        lines.push(`   Tx: ${s.txHash}`);
        lines.push(`   Explorer: ${EXPLORER_TX_BASE}${s.txHash}`);
      });
    }

    return lines.join('\n');
  }

  async function handleCopySettlementSummary() {
    const group = getActiveGroup();
    if (!group) return;
    const text = buildSettlementSummaryText(group);
    const ok = await copyToClipboard(text);
    if (ok) {
      showToast('Settlement summary copied to clipboard!', 'success', 3800);
    } else {
      showToast('Could not copy summary — please allow clipboard access.', 'warn');
    }
  }

  // =========================================================================
  // Settlement Execution
  // =========================================================================
  function openSettleModal(fromId, toId, amountStroopsStr, idx) {
    const group = getActiveGroup();
    const from = getMember(group, fromId);
    const to = getMember(group, toId);
    if (!group || !from || !to) return;

    let amountStroops;
    try {
      amountStroops = parseStroopsStrict(amountStroopsStr, { label: 'Settlement amount' });
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }

    if (state.chainBalances[from.publicKey] === 'funding' || state.chainBalances[to.publicKey] === 'funding') {
      showToast('Please wait for Friendbot funding to finish before settling.', 'warn');
      return;
    }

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
    const confirmBtn = document.getElementById('btn-confirm-settle');
    setButtonLoading(confirmBtn, false, '', 'Sign & Send on Testnet');
    openModal('modal-settle');
  }

  function updateMemoByteCounter() {
    const val = document.getElementById('settle-memo').value.trim();
    const bytes = getUtf8ByteLength(val);
    const counter = document.getElementById('settle-memo-bytes');
    counter.textContent = `${bytes} / ${MAX_MEMO_BYTES} bytes`;
    counter.style.color = bytes > MAX_MEMO_BYTES ? 'var(--red)' : '';
  }

  async function handleExecuteSettlement(e) {
    e.preventDefault();
    if (state.isSettling) return;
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
    const memoBytes = getUtf8ByteLength(memoText);
    if (memoBytes > MAX_MEMO_BYTES) {
      setInlineError('settle-error', `Memo is ${memoBytes} bytes; Stellar text memos must be at most ${MAX_MEMO_BYTES} UTF-8 bytes.`);
      return;
    }

    setInlineError('settle-error', '');
    const progressEl = document.getElementById('settle-progress');
    const submitBtn = document.getElementById('btn-confirm-settle');
    const cancelBtn = document.getElementById('btn-cancel-settle');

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

      state.isSettling = true;
      setButtonLoading(submitBtn, true, 'Submitting to Testnet...');
      if (cancelBtn) cancelBtn.disabled = true;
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
        .setTimeout(DEFAULT_TX_TIMEOUT_SEC)
        .build();

      tx.sign(keypair);
      const response = await server.submitTransaction(tx);
      const txHash = String(response.hash || '').toLowerCase();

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

      // Clear manual secret immediately & release lock before closing modal
      document.getElementById('settle-secret').value = '';
      state.isSettling = false;
      closeModal('modal-settle');
      renderApp();

      // Show confirmation modal
      const explorerUrl = `${EXPLORER_TX_BASE}${encodeURIComponent(txHash)}`;
      document.getElementById('settle-success-body').innerHTML = `
        <div><strong>${escapeHtml(from.name)}</strong> paid <strong>${escapeHtml(to.name)}</strong> <span class="mono accent-green">${escapeHtml(formatStroops(pending.amountStroops))} XLM</span> on Stellar Testnet.</div>
        <div class="kv-item">
          <div class="label-between" style="margin-bottom:4px;">
            <span class="kv-label" style="margin-bottom:0;">Transaction Hash</span>
            <button type="button" class="link-btn" data-copy-tx="${escapeHtml(txHash)}">Copy hash</button>
          </div>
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
      state.isSettling = false;
      progressEl.classList.add('hidden');
      setButtonLoading(submitBtn, false, '', 'Sign & Send on Testnet');
      if (cancelBtn) cancelBtn.disabled = false;
      keypair = null;
    }
  }

  // =========================================================================
  // Verify Transaction Panel
  // =========================================================================
  async function verifyTransactionByHash(rawHash) {
    const trimmed = String(rawHash || '').trim();
    const extractedMatch = trimmed.includes('stellar.expert') ? trimmed.match(TX_HASH_EXTRACT_REGEX) : null;
    const hash = (extractedMatch ? extractedMatch[0] : trimmed).toLowerCase();

    const resultEl = document.getElementById('verify-result');
    const loadingEl = document.getElementById('verify-loading');
    const submitBtn = document.getElementById('btn-verify-submit');

    resultEl.classList.add('hidden');
    setInlineError('verify-error', '');

    if (!TX_HASH_REGEX.test(hash)) {
      setInlineError('verify-error', 'Enter a valid 64-character hexadecimal Stellar transaction hash (or Stellar Expert tx URL).');
      return;
    }

    document.getElementById('verify-tx-hash').value = hash;
    loadingEl.classList.remove('hidden');
    setButtonLoading(submitBtn, true, 'Verifying...');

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
            <span class="muted-text small">${escapeHtml(formatDateSafe(tx.created_at))}</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-ghost btn-sm" data-copy-tx="${escapeHtml(tx.hash || hash)}">Copy Hash</button>
            <a href="${explorerUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm">
              Stellar Expert &nearr;
            </a>
          </div>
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
      showToast('Transaction verified live from Horizon Testnet.', 'success', 2800);
    } catch (err) {
      setInlineError('verify-error', extractHorizonError(err));
    } finally {
      loadingEl.classList.add('hidden');
      setButtonLoading(submitBtn, false, '', 'Verify on Horizon');
    }
  }

  // =========================================================================
  // Export / Import JSON (Never Exports Secret Keys)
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
        id: group.id,
        name: group.name,
        createdAt: group.createdAt,
        members: group.members.map(({ id, name, publicKey, isDemo }) => ({
          id,
          name,
          publicKey,
          isDemo: Boolean(isDemo),
        })),
        expenses: group.expenses.map(({ id, payerId, amountStroops, note, shares, createdAt }) => ({
          id,
          payerId,
          amountStroops,
          note,
          shares,
          createdAt,
        })),
        settlements: group.settlements.map(({ id, fromId, toId, amountStroops, memo, txHash, ledger, createdAt }) => ({
          id,
          fromId,
          toId,
          amountStroops,
          memo,
          txHash,
          ledger,
          createdAt,
        })),
      },
    };
    const blob = new Blob([JSON.stringify(safeExport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `orbitsplit-${group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group'}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Exported group JSON (public keys only, no secrets included).', 'success');
  }

  async function handleImportGroup(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const imported = validateAndNormalizeGroup(parsed.group || parsed);
      state.groups.push(imported);
      state.activeGroupId = imported.id;
      balanceFetchToken++;
      resetAddMemberForm();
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

    // Global delegated copy-tx button (works in history, success modal, verify panel)
    document.addEventListener('click', async (e) => {
      const copyTxBtn = e.target.closest('[data-copy-tx]');
      if (!copyTxBtn) return;
      const ok = await copyToClipboard(copyTxBtn.dataset.copyTx);
      showToast(ok ? 'Transaction hash copied to clipboard.' : 'Copy failed — select hash manually.', ok ? 'success' : 'warn', 2400);
    });

    // Onboarding & Workspace Demo Group buttons
    document.getElementById('btn-quick-demo').addEventListener('click', handleLoadDemoGroup);
    document.getElementById('btn-load-demo-workspace').addEventListener('click', handleLoadDemoGroup);
    document.getElementById('btn-create-first-group').addEventListener('click', () => {
      setInlineError('new-group-error', '');
      document.getElementById('new-group-name').value = '';
      openModal('modal-new-group');
    });

    // Group bar
    document.getElementById('group-select').addEventListener('change', (e) => {
      state.activeGroupId = e.target.value;
      balanceFetchToken++;
      resetAddMemberForm();
      setInlineError('expense-form-error', '');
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
      balanceFetchToken++;
      resetAddMemberForm();
      saveState();
      renderApp();
      showToast(`Deleted group "${group.name}".`, 'info');
    });

    document.getElementById('btn-refresh-balances').addEventListener('click', () => refreshActiveGroupBalances());
    document.getElementById('btn-copy-share-link').addEventListener('click', handleCopyShareLink);
    document.getElementById('btn-copy-summary').addEventListener('click', handleCopySettlementSummary);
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
        name: name.slice(0, 50),
        createdAt: new Date().toISOString(),
        members: [],
        expenses: [],
        settlements: [],
      };
      state.groups.push(group);
      state.activeGroupId = group.id;
      balanceFetchToken++;
      resetAddMemberForm();
      saveState();
      closeModal('modal-new-group');
      renderApp();
      document.getElementById('form-add-member').classList.remove('hidden');
      showToast(`Created group "${group.name}". Add members to get started!`, 'success');
    });

    // Add Member toggle & generate demo keypair
    document.getElementById('btn-toggle-add-member').addEventListener('click', () => {
      const form = document.getElementById('form-add-member');
      if (form.classList.contains('hidden')) {
        form.classList.remove('hidden');
        setInlineError('member-form-error', '');
      } else {
        resetAddMemberForm();
      }
    });
    document.getElementById('btn-cancel-member').addEventListener('click', resetAddMemberForm);

    document.getElementById('btn-gen-fund-member').addEventListener('click', async () => {
      const btn = document.getElementById('btn-gen-fund-member');
      const status = document.getElementById('member-gen-status');
      setInlineError('member-form-error', '');
      setButtonLoading(btn, true, 'Funding via Friendbot...');
      status.textContent = 'Creating testnet keypair & requesting 10,000 test XLM...';
      status.style.color = '';

      try {
        const kp = await generateAndFundDemoKeypair();
        pendingGeneratedDemo = kp;
        document.getElementById('member-pubkey').value = kp.publicKey;
        state.chainBalances[kp.publicKey] = (10_000n * STROOPS_PER_XLM).toString();
        status.textContent = 'Funded with 10,000 test XLM!';
        status.style.color = 'var(--green)';
        showToast('Generated & funded new Stellar Testnet demo keypair!', 'success', 3200);
      } catch (err) {
        status.textContent = '';
        setInlineError('member-form-error', `Friendbot funding failed: ${err.message}`);
      } finally {
        setButtonLoading(btn, false, '', 'Generate + Fund Demo Keypair');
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
        name: name.slice(0, 40),
        publicKey: pubkey,
        isDemo,
      });

      resetAddMemberForm();
      saveState();
      renderApp();
      refreshActiveGroupBalances({ quiet: true });
      showToast(`Added ${name} to ${group.name}.`, 'success');
    });

    // Delegated member list actions (Copy, Fund, Remove)
    document.getElementById('members-list').addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('[data-copy-key]');
      if (copyBtn) {
        const ok = await copyToClipboard(copyBtn.dataset.copyKey);
        showToast(ok ? 'Public key copied to clipboard.' : 'Copy failed — select the key manually.', ok ? 'success' : 'warn', 2000);
        return;
      }

      const fundBtn = e.target.closest('[data-fund-key]');
      if (fundBtn) {
        const key = fundBtn.dataset.fundKey;
        setButtonLoading(fundBtn, true, 'Funding...');
        try {
          const res = await fundWithFriendbot(key, { retries: 1 });
          state.chainBalances[key] = (10_000n * STROOPS_PER_XLM).toString();
          showToast(
            res.status === 'already_exists'
              ? 'Account already funded on testnet.'
              : 'Account funded with 10,000 test XLM via Friendbot!',
            'success'
          );
          await refreshActiveGroupBalances({ quiet: true });
        } catch (err) {
          showToast(`Friendbot error: ${err.message}`, 'error');
          setButtonLoading(fundBtn, false, '', 'Fund');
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
        note: note.slice(0, 80),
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
      if (!btn || btn.disabled) return;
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

    // Support opening a new share link while already on the page
    window.addEventListener('hashchange', () => {
      if (tryImportFromUrlHash()) {
        renderApp();
        refreshActiveGroupBalances({ quiet: true });
      }
    });
  }

  // =========================================================================
  // Initialization
  // =========================================================================
  function init() {
    loadState();
    bindEvents();

    try {
      ensureSdkLoaded();
      tryImportFromUrlHash();
      renderApp();
      if (getActiveGroup()?.members.length) {
        refreshActiveGroupBalances({ quiet: true });
      }
    } catch (err) {
      renderApp();
      showGlobalAlert(err.message);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();