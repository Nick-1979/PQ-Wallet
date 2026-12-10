import { generateMnemonic, wordlist } from './src/bip39.js';
import { seedFromRecoveryPhrase } from './src/keyring.js';

const STEP_NAMES = ['Welcome', 'Password', 'Truths', 'Phrase', 'Verify', 'Ready'];
const IMPORT_STEP_NAMES = ['Welcome', 'Import', 'Password', 'Restore', 'Ready'];
const CHECK_POSITIONS = [4, 9, 15, 22];
const RECOVERY_GAP_LIMIT = 20;
const RECOVERY_SCAN_MAX_INDEX = 1000;
const RESTORE_PROGRESS_STAGE_MIN_MS = 700;
const RESTORE_PROGRESS_COMPLETE_MS = 900;
const byId = (id) => document.getElementById(id);
const app = byId('onboarding-app');
const screens = ['welcome-screen', 'password-screen', 'truths-screen', 'phrase-screen', 'verify-screen', 'ready-screen'];
let mnemonic = '';
let walletCreated = false;
let phraseWasShown = false;
let phrasePinned = false;
let phraseHeld = false;
let selectedMethod = '';
let truths = [false, false, false];
let questions = [];
let answers = Array(CHECK_POSITIONS.length).fill(null);
let toastTimer;
let restoringWallet = false;
let restoringBackup = false;
let restoreLocks = [];
let importFlow = false;
let backupUnlocked = false;
let restoreIntoExistingWallet = false;
let restoreProgressMessages = [];
let recoveryScanState = { foundIndexes: [], gap: 0, index: 0 };
let restoreProgressStageShownAt = 0;

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });
}

function openWalletTab() {
  window.location.replace(chrome.runtime.getURL('popup.html?fullscreen=1'));
}

function renderStepNav(activeStep, names = STEP_NAMES) {
  const nav = byId('step-nav');
  nav.replaceChildren(...names.map((name, index) => {
    const item = document.createElement('span');
    item.className = `step-nav-item${index === activeStep ? ' is-current' : ''}${index < activeStep ? ' is-complete' : ''}`;
    if (index === activeStep) item.setAttribute('aria-current', 'step');
    const number = document.createElement('span');
    number.textContent = `0${index + 1}`;
    const label = document.createElement('span');
    label.textContent = name;
    item.append(number, label);
    return item;
  }));
}

function showStep(index) {
  for (const [screenIndex, id] of screens.entries()) byId(id).hidden = screenIndex !== index;
  for (const id of ['restore-choice-screen','restore-phrase-screen','restore-json-screen','restore-json-password-screen','restore-progress-screen']) byId(id).hidden = true;
  byId('step-nav').hidden = false;
  app.hidden = false;
  const importIndex = index === 5 ? 4 : index === 1 ? 2 : 3;
  renderStepNav(importFlow ? importIndex : index, importFlow ? IMPORT_STEP_NAMES : STEP_NAMES);
  if (index === 5) {
    byId('ready-eyebrow').textContent = importFlow ? '05 — Ready' : '06 — Ready';
    byId('ready-title-leading').textContent = importFlow ? 'Welcome' : 'You’re';
    byId('ready-title-em').textContent = importFlow ? 'back.' : 'in.';
    byId('ready-subtitle').textContent = importFlow
      ? 'Your wallet is restored with your recovered keys and saved vaults. Pin Poqum Wallet to your toolbar so it’s always one click away.'
      : 'Your wallet is created and your phrase is backed up. Pin Poqum Wallet to your toolbar so it’s always one click away.';
  }
  byId(screens[index]).scrollIntoView({ block: 'nearest' });
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function showRestoreScreen(id) {
  for (const screen of screens) byId(screen).hidden = true;
  for (const screen of ['restore-choice-screen','restore-phrase-screen','restore-json-screen','restore-json-password-screen','restore-progress-screen']) byId(screen).hidden = screen !== id;
  byId('step-nav').hidden = false;
  const activeStep = id === 'restore-progress-screen' ? 3 : 1;
  renderStepNav(activeStep, IMPORT_STEP_NAMES);
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function renderRestoreProgress(completedCount, percent = null) {
  const lines = byId('restore-progress-lines');
  lines.replaceChildren(...restoreProgressMessages.map((message, index) => {
    const line = document.createElement('div');
    line.className = `restore-progress-line${index < completedCount ? ' is-done' : index === completedCount ? ' is-active' : ''}`;
    line.textContent = message;
    return line;
  }));
  const width = percent == null ? Math.round(completedCount / restoreProgressMessages.length * 100) : percent;
  byId('restore-progress-bar').style.width = `${width}%`;
  if (completedCount >= restoreProgressMessages.length) {
    lines.lastElementChild?.classList.replace('is-done', 'is-complete');
  }
  restoreProgressStageShownAt = performance.now();
}

async function advanceRestoreProgress(completedCount) {
  const elapsed = performance.now() - restoreProgressStageShownAt;
  const remaining = RESTORE_PROGRESS_STAGE_MIN_MS - elapsed;
  if (remaining > 0) await delay(remaining);
  renderRestoreProgress(completedCount);
}

function beginRestoreProgress() {
  byId('restore-progress-error').hidden = true;
  byId('restore-retry-scan').hidden = true;
  byId('restore-progress-title-leading').textContent = restoringBackup ? 'Restoring your' : 'Finding your';
  byId('restore-progress-title-em').textContent = restoringBackup ? 'vaults.' : 'accounts.';
  byId('restore-progress-subtitle').textContent = restoringBackup
    ? 'Importing your saved vaults into this wallet on this device.'
    : 'Checking derived addresses to find your funded vaults.';
  restoreProgressMessages = restoringBackup
    ? ['Backup file unlocked', 'Encrypting wallet keys', `Importing ${restoreLocks.length} saved vaults`, 'Finalizing your wallet profile', 'Recovery complete']
    : ['Deriving keys from your phrase', 'Checking account 1', 'Done · 0 accounts restored'];
  byId('restore-progress-count').textContent = String(restoringBackup ? restoreLocks.length : 0);
  byId('restore-progress-count-label').textContent = restoringBackup ? 'SAVED VAULTS' : 'ACCOUNTS FOUND';
  showRestoreScreen('restore-progress-screen');
  renderRestoreProgress(restoringBackup ? 1 : 1, restoringBackup ? null : 3);
}

function renderRecoveryScanProgress(progress) {
  if (!progress || byId('restore-progress-screen').hidden || restoringBackup) return;
  const foundIndexes = Array.isArray(progress.foundIndexes) ? progress.foundIndexes : [];
  const shownIndexes = foundIndexes.length <= 3
    ? foundIndexes
    : [foundIndexes[0], foundIndexes[1], foundIndexes[foundIndexes.length - 1]];
  const messages = ['Deriving keys from your phrase', ...shownIndexes.map((index) => `Checking account ${index + 1}`)];
  const currentLabel = `Checking account ${(Number(progress.index) || 0) + 1}`;
  if (progress.phase === 'complete') {
    if (!shownIndexes.includes(progress.index) && progress.index >= 0) messages.push(`${currentLabel} · nothing found`);
    messages.push(`Done · ${Number(progress.foundCount) || 0} accounts restored`);
  } else if (progress.phase === 'checked' && !progress.used) {
    messages.push(`${currentLabel} · nothing found`);
    messages.push(`Checking account ${(Number(progress.index) || 0) + 2}`);
  } else if (progress.phase === 'checking' || progress.phase === 'checked') {
    const nextIndex = progress.phase === 'checked' ? (Number(progress.index) || 0) + 2 : (Number(progress.index) || 0) + 1;
    if (!messages.some((line) => line === `Checking account ${nextIndex}`)) messages.push(`Checking account ${nextIndex}`);
  }
  restoreProgressMessages = messages;
  byId('restore-progress-count').textContent = String(Number(progress.foundCount) || 0);
  byId('restore-progress-count-label').textContent = 'ACCOUNTS FOUND';
  const complete = progress.phase === 'complete';
  const completed = complete ? messages.length : Math.max(1, messages.length - 1);
  const width = complete ? 100 : Math.min(88, 4 + Math.max(0, Number(progress.index) || 0) * 4);
  renderRestoreProgress(completed, width);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function searchRecoveredVaults() {
  const state = recoveryScanState;
  while (state.gap < RECOVERY_GAP_LIMIT && state.index < RECOVERY_SCAN_MAX_INDEX) {
    renderRecoveryScanProgress({ phase: 'checking', index: state.index, foundIndexes: state.foundIndexes, foundCount: state.foundIndexes.length });
    const result = await sendMessage({ type: 'pqsb:scan-recovery-index', index: state.index });
    if (!result?.ok) throw new Error(result?.error || 'Could not search for vaults derived from this phrase.');
    state.foundIndexes = Array.isArray(result.foundIndexes) ? result.foundIndexes : state.foundIndexes;
    state.gap = result.used ? 0 : state.gap + 1;
    renderRecoveryScanProgress({ phase: 'checked', index: state.index, used: result.used, foundIndexes: state.foundIndexes, foundCount: state.foundIndexes.length, gap: state.gap });
    state.index += 1;
  }
  if (state.gap < RECOVERY_GAP_LIMIT) throw new Error('Recovery search reached its safe index limit. Import a backup file to recover older vaults.');
  return { foundIndexes: state.foundIndexes, foundCount: state.foundIndexes.length, scannedThrough: state.index - 1 };
}

function shortenedAddress(address) {
  return address.length > 24 ? `${address.slice(0, 10)}…${address.slice(-8)}` : address;
}

function renderUnlockedBackup() {
  const section = byId('restore-unlocked-accounts');
  const list = byId('restore-unlocked-list');
  section.hidden = !backupUnlocked;
  byId('restore-file-password-field').hidden = backupUnlocked;
  byId('restore-unlocked-heading').textContent = `UNLOCKED · ${restoreLocks.length} ACCOUNT${restoreLocks.length === 1 ? '' : 'S'} FOUND`;
  const rows = restoreLocks.map((lock, index) => {
    const row = document.createElement('div');
    row.className = 'restore-unlocked-row';
    const check = document.createElement('span');
    check.className = 'restore-unlocked-check';
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"></path></svg>';
    const name = document.createElement('span');
    name.className = 'restore-unlocked-name';
    name.textContent = `Account ${index + 1}`;
    const address = document.createElement('span');
    address.className = 'restore-unlocked-address';
    address.textContent = typeof lock.address === 'string' ? shortenedAddress(lock.address) : 'Address unavailable';
    row.append(check, name, address);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'restore-unlocked-empty';
    empty.textContent = 'No saved vaults were included in this backup.';
    rows.push(empty);
  }
  list.replaceChildren(...rows);
  const button = byId('restore-json-password-continue');
  button.disabled = !restoreFileInput.files?.[0];
  button.firstChild.textContent = backupUnlocked ? 'Continue ' : 'Decrypt file ';
}

function showToast(message) {
  const toast = byId('onboarding-toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2_400);
}

function renderTruths() {
  document.querySelectorAll('.truth-card').forEach((card, index) => {
    card.setAttribute('aria-pressed', String(Boolean(truths[index])));
  });
  byId('show-phrase').disabled = !truths.every(Boolean);
}

function renderPhraseWords() {
  const words = mnemonic ? mnemonic.split(' ') : [];
  const visible = phraseHeld || phrasePinned;
  const list = byId('phrase-words');
  list.classList.toggle('is-hidden', !visible);
  list.setAttribute('aria-hidden', String(!visible));
  list.setAttribute('aria-label', visible ? 'Recovery phrase, visible' : 'Recovery phrase, concealed');
  list.querySelectorAll('.word-value').forEach((word, index) => {
    word.textContent = words[index] || '';
  });
  const button = byId('hold-reveal');
  button.classList.toggle('is-active', visible);
  button.querySelector('span').textContent = phrasePinned ? 'Phrase visible' : phraseHeld ? 'Release to hide' : 'Hold to reveal';
  button.setAttribute('aria-label', visible ? 'Release to hide recovery phrase' : 'Hold to reveal recovery phrase');
  byId('pin-phrase').textContent = phrasePinned ? 'Hide the phrase' : 'Or keep it visible';
  byId('pin-phrase').setAttribute('aria-pressed', String(phrasePinned));
  byId('phrase-saved').disabled = !(phraseWasShown || selectedMethod);
}

function buildPhraseCard() {
  byId('phrase-words').replaceChildren(...Array.from({ length: 24 }, (_, index) => {
    const item = document.createElement('li');
    const number = document.createElement('span');
    number.className = 'word-number';
    number.textContent = String(index + 1);
    const value = document.createElement('span');
    value.className = 'word-value';
    item.append(number, value);
    return item;
  }));
  renderPhraseWords();
}

function randomWordIndex() {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  // The BIP39 English list has 2,048 words, a power-of-two divisor of 2^32.
  return value[0] % wordlist.length;
}

function shuffled(items) {
  const output = [...items];
  for (let index = output.length - 1; index > 0; index -= 1) {
    const swap = randomWordIndex() % (index + 1);
    [output[index], output[swap]] = [output[swap], output[index]];
  }
  return output;
}

function makeQuestions() {
  const words = mnemonic.split(' ');
  questions = CHECK_POSITIONS.map((position) => {
    const answer = words[position - 1];
    const options = new Set([answer]);
    while (options.size < 3) options.add(wordlist[randomWordIndex()]);
    return { position, answer, choices: shuffled([...options]) };
  });
  answers = Array(CHECK_POSITIONS.length).fill(null);
  renderQuestions();
}

function renderQuestions() {
  const container = byId('verification-questions');
  container.replaceChildren(...questions.map((question, questionIndex) => {
    const selected = answers[questionIndex];
    const correct = selected === question.answer;
    const wrong = Boolean(selected && !correct);
    const card = document.createElement('section');
    card.className = `question-card${correct ? ' is-correct' : ''}${wrong ? ' has-wrong-answer' : ''}`;
    const label = document.createElement('div');
    label.className = 'question-label';
    label.textContent = `WORD #${question.position}${correct ? '  ✓' : wrong ? '  ✗  CHECK YOUR PAPER' : ''}`;
    const choices = document.createElement('div');
    choices.className = 'question-options';
    for (const word of question.choices) {
      const choice = document.createElement('button');
      choice.className = 'question-option';
      choice.type = 'button';
      choice.textContent = word;
      choice.setAttribute('aria-pressed', String(selected === word));
      if (selected === word) choice.classList.add(word === question.answer ? 'is-right' : 'is-wrong');
      choice.addEventListener('click', () => {
        answers[questionIndex] = word;
        renderQuestions();
      });
      choices.append(choice);
    }
    card.append(label, choices);
    return card;
  }));
  byId('verify-continue').disabled = !questions.every((question, index) => answers[index] === question.answer);
}

function beginPhraseStep() {
  selectedMethod = '';
  phraseWasShown = false;
  phraseHeld = false;
  phrasePinned = false;
  document.querySelectorAll('.backup-method').forEach((button) => button.setAttribute('aria-pressed', 'false'));
  buildPhraseCard();
  showStep(3);
}

function chooseBackupMethod(method) {
  selectedMethod = method;
  phraseWasShown = true;
  document.querySelectorAll('.backup-method').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.method === method));
  });
  renderPhraseWords();
  if (method === 'paper') {
    showToast('Good choice. Paper can’t be hacked.');
  } else if (method === 'print') {
    showToast('Opens the print dialog with a blank recovery card.');
    setTimeout(printBlankRecoveryCard, 250);
  } else if (method === 'clipboard') {
    navigator.clipboard.writeText(mnemonic).then(
      () => showToast('Copied. Paste it somewhere safe, then clear your clipboard.'),
      () => showToast('Clipboard unavailable. Hold to reveal the phrase and write it down on paper.'),
    );
  }
}

function printBlankRecoveryCard() {
  const blanks = byId('print-word-blanks');
  blanks.replaceChildren(...Array.from({ length: 24 }, (_, index) => {
    const row = document.createElement('li');
    row.textContent = String(index + 1).padStart(2, '0');
    return row;
  }));
  document.body.classList.add('printing');
  const clearPrintState = () => document.body.classList.remove('printing');
  window.addEventListener('afterprint', clearPrintState, { once: true });
  window.print();
  setTimeout(clearPrintState, 1_000);
}

function passwordChecks(password) {
  return [password.length >= 8, /[a-z]/.test(password) && /[A-Z]/.test(password), /[0-9]/.test(password) || /[^A-Za-z0-9]/.test(password)];
}

function setPasswordButtonText(text) {
  const button = byId('password-continue');
  if (button.firstChild?.nodeType === Node.TEXT_NODE) button.firstChild.textContent = text;
}

function updatePasswordForm() {
  byId('password-eyebrow').textContent = restoringWallet ? '03 — Protect it' : '02 — Protect it';
  byId('restore-network-notice').hidden = !restoringWallet || restoringBackup;
  const password = byId('secure-password').value;
  const confirmation = byId('secure-password-confirm').value;
  const checks = passwordChecks(password);
  const score = password ? (checks[0] ? 1 + Number(checks[1]) + Number(checks[2]) + Number(password.length >= 12) : 1) : 0;
  const colors = ['#2a2840', '#fb7185', '#f5b83d', '#7cc4ff', '#52d6a0'];
  const labels = ['', 'Weak', 'Fair', 'Good', 'Strong'];
  document.querySelectorAll('.strength-bars i').forEach((bar, index) => {
    bar.style.background = index < score ? colors[score] : '#2a2840';
  });
  byId('password-strength-label').textContent = password ? labels[score] : '';
  byId('password-strength-label').style.color = colors[score];
  const guidance = !password ? 'Use 8+ characters with upper and lower case letters and a number or symbol.'
    : !checks[0] ? 'Use at least 8 characters.'
      : !checks[1] ? 'Mix upper and lower case letters.'
        : !checks[2] ? 'Add a number or symbol.'
          : password.length < 12 ? 'Use 12+ characters for a stronger password.' : '';
  byId('password-guidance').textContent = guidance;
  const matches = confirmation.length > 0 && confirmation === password;
  byId('password-match').textContent = !confirmation ? '' : matches ? 'Passwords match' : 'Passwords don’t match';
  byId('password-match').className = `security-hint${confirmation ? matches ? ' success' : ' error' : ''}`;
  byId('password-continue').disabled = !checks.every(Boolean) || !matches || byId('password-understood').getAttribute('aria-pressed') !== 'true';
  setPasswordButtonText(walletCreated ? 'Unlock and continue ' : 'Continue ');
  byId('secure-password').placeholder = walletCreated ? 'Enter your password' : 'Create a password';
  byId('secure-password-confirm').placeholder = walletCreated ? 'Confirm your password' : 'Repeat your password';
}

function clearPhraseFromView() {
  mnemonic = '';
  byId('phrase-words').replaceChildren();
  byId('print-word-blanks').replaceChildren();
}

async function continueFromPassword() {
  const button = byId('password-continue');
  if (button.disabled || !mnemonic) return;
  const isRestoration = restoringWallet;
  const wasWalletCreated = walletCreated;
  const password = byId('secure-password').value;
  let scanStarted = false;
  button.disabled = true;
  setPasswordButtonText(walletCreated ? 'Unlocking…' : 'Saving password…');
  byId('password-error').hidden = true;
  if (isRestoration) beginRestoreProgress();
  try {
    const result = wasWalletCreated
      ? await sendMessage({ type: 'pqsb:unlock-wallet', passphrase: password })
      : await sendMessage({ type: 'pqsb:create-wallet-password', passphrase: password, mnemonic, onboardingPending: !restoringWallet });
    if (!result?.ok) throw new Error(result?.error || (wasWalletCreated ? 'Could not unlock this wallet.' : 'Could not encrypt this wallet.'));
    walletCreated = true;
    if (isRestoration && restoringBackup) await advanceRestoreProgress(2);
    if (isRestoration && !restoringBackup) {
      scanStarted = true;
      const scan = await searchRecoveredVaults();
      renderRecoveryScanProgress({
        phase: 'complete',
        index: scan.scannedThrough,
        foundIndexes: scan.foundIndexes,
        foundCount: scan.foundCount,
      });
      await delay(450);
    }
    if (restoreLocks.length) {
      const imported = await sendMessage({ type: 'pqsb:import-locks', locks: restoreLocks });
      if (!imported?.ok) throw new Error(imported?.error || 'Could not restore the backup vaults.');
      restoreLocks = [];
    }
    if (isRestoration) {
      if (restoringBackup) {
        await advanceRestoreProgress(3);
        await advanceRestoreProgress(4);
        await advanceRestoreProgress(5);
        await delay(RESTORE_PROGRESS_COMPLETE_MS);
      }
      finishWalletRestoration();
      return;
    }
    byId('secure-password').value = '';
    byId('secure-password-confirm').value = '';
    updatePasswordForm();
    truths = [false, false, false];
    renderTruths();
    showStep(2);
  } catch (error) {
    if (scanStarted) {
      const message = error instanceof Error ? error.message : 'Account search failed. Wait a moment and retry.';
      byId('restore-progress-error').textContent = message;
      byId('restore-progress-error').hidden = false;
      byId('restore-retry-scan').hidden = false;
      return;
    }
    if (isRestoration) showStep(1);
    byId('password-error').textContent = error instanceof Error ? error.message : 'Could not save this password.';
    byId('password-error').hidden = false;
    updatePasswordForm();
  }
}

function finishWalletRestoration() {
  clearPhraseFromView();
  restoreWordInputs.forEach((item) => { item.input.value = ''; });
  byId('restore-word-count').textContent = '0 / 24';
  byId('secure-password').value = '';
  byId('secure-password-confirm').value = '';
  restoringWallet = false;
  showStep(5);
}

byId('restore-retry-scan').addEventListener('click', async () => {
  const button = byId('restore-retry-scan');
  if (button.disabled || !mnemonic) return;
  button.disabled = true;
  button.classList.add('is-loading');
  button.firstChild.textContent = 'Searching again… ';
  byId('restore-progress-error').hidden = true;
  try {
    const scan = await searchRecoveredVaults();
    renderRecoveryScanProgress({ phase: 'complete', index: scan.scannedThrough, foundIndexes: scan.foundIndexes, foundCount: scan.foundCount });
    await delay(450);
    finishWalletRestoration();
  } catch (error) {
    byId('restore-progress-error').textContent = error instanceof Error ? error.message : 'Account search failed. Wait a moment and retry.';
    byId('restore-progress-error').hidden = false;
  } finally {
    button.disabled = false;
    button.classList.remove('is-loading');
    button.firstChild.textContent = 'Retry search ';
  }
});

async function finishOnboarding() {
  const button = byId('verify-continue');
  if (button.disabled) return;
  button.disabled = true;
  button.firstChild.textContent = 'Finishing setup… ';
  try {
    const result = await sendMessage({ type: 'pqsb:complete-onboarding' });
    if (!result?.ok) throw new Error(result?.error || 'Could not finish wallet setup.');
    phraseHeld = false;
    phrasePinned = false;
    clearPhraseFromView();
    showStep(5);
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not finish wallet setup.');
    button.firstChild.textContent = 'Continue';
    renderQuestions();
  }
}

document.querySelectorAll('.truth-card').forEach((card) => card.addEventListener('click', () => {
  const index = Number(card.dataset.truth);
  truths[index] = !truths[index];
  renderTruths();
}));
byId('create-new-wallet').addEventListener('click', () => {
  showStep(1);
  byId('secure-password').focus();
});
byId('import-wallet').addEventListener('click', () => { importFlow = true; showRestoreScreen('restore-choice-screen'); });
byId('restore-choice-back').addEventListener('click', () => { importFlow = false; showStep(0); });
document.querySelectorAll('.restore-back').forEach((button) => button.addEventListener('click', () => showRestoreScreen('restore-choice-screen')));
byId('restore-by-phrase').addEventListener('click', () => showRestoreScreen('restore-phrase-screen'));
byId('restore-by-file').addEventListener('click', () => showRestoreScreen('restore-json-screen'));
const restoreWordInputs = Array.from({ length: 24 }, (_, i) => {
  const cell = document.createElement('div');
  cell.className = 'restore-word-cell';

  const number = document.createElement('span');
  number.className = 'restore-word-number';
  number.textContent = String(i + 1);

  const input = document.createElement('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', `Recovery word ${i + 1}`);
  input.addEventListener('input', () => {
    input.value = input.value.toLowerCase().replace(/[^a-z]/g, '').slice(0, 8);
    const enteredCount = restoreWordInputs.filter((item) => item.input.value.trim()).length;
    byId('restore-word-count').textContent = `${enteredCount} / 24`;
  });
  input.addEventListener('paste', (event) => {
    const text = event.clipboardData?.getData('text') || '';
    const words = text.trim().toLowerCase().split(/\s+/);
    if (words.length === 24) {
      event.preventDefault();
      restoreWordInputs.forEach((item, index) => {
        item.input.value = words[index].replace(/[^a-z]/g, '').slice(0, 8);
      });
      byId('restore-word-count').textContent = '24 / 24';
    }
  });

  cell.append(number, input);
  cell.input = input;
  return cell;
});
byId('restore-word-grid').replaceChildren(...restoreWordInputs);
byId('restore-phrase-continue').addEventListener('click', async () => {
  const error = byId('restore-phrase-error');
  try {
    mnemonic = restoreWordInputs.map((item) => item.input.value.trim()).join(' ');
    const seed = await seedFromRecoveryPhrase(mnemonic);
    seed.fill(0);
    restoringBackup = false;
    restoringWallet = true;
    walletCreated = false;
    recoveryScanState = { foundIndexes: [], gap: 0, index: 0 };
    byId('restore-progress-error').hidden = true;
    byId('restore-retry-scan').hidden = true;
    showStep(1);
    updatePasswordForm();
  } catch (e) {
    error.textContent = e instanceof Error ? e.message : 'Check the 24 words and try again.';
    error.hidden = false;
  }
});
const restoreFileInput = byId('restore-file');
const restoreFileDrop = byId('restore-file-drop');
function updateRestoreFile() {
  const file = restoreFileInput.files?.[0];
  backupUnlocked = false;
  restoreLocks = [];
  restoringBackup = false;
  byId('restore-file-name').textContent = file ? file.name : '.JSON · PASSWORD PROTECTED';
  byId('restore-file-drop').hidden = Boolean(file);
  byId('restore-file-card').hidden = !file;
  byId('restore-file-password').value = '';
  renderUnlockedBackup();
  byId('restore-json-password-continue').disabled = !file;
  byId('restore-json-password-error').hidden = true;
  if (file) {
    const size = `${Math.max(0.1, file.size / 1024).toFixed(1)} KB`;
    byId('restore-selected-name').textContent = file.name;
    byId('restore-selected-size').textContent = size;
    byId('restore-password-file-name').textContent = file.name;
    byId('restore-password-file-size').textContent = size;
  }
  byId('restore-json-continue').disabled = !file;
}
restoreFileInput.addEventListener('change', updateRestoreFile);
restoreFileDrop.addEventListener('dragover', (event) => {
  event.preventDefault();
  restoreFileDrop.classList.add('is-dragover');
});
restoreFileDrop.addEventListener('dragleave', (event) => {
  if (!restoreFileDrop.contains(event.relatedTarget)) restoreFileDrop.classList.remove('is-dragover');
});
restoreFileDrop.addEventListener('drop', (event) => {
  event.preventDefault();
  restoreFileDrop.classList.remove('is-dragover');
  const file = event.dataTransfer?.files?.[0];
  if (!file || (!file.name.toLowerCase().endsWith('.json') && file.type !== 'application/json')) return;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  restoreFileInput.files = transfer.files;
  updateRestoreFile();
});
byId('restore-file-remove').addEventListener('click', () => {
  restoreFileInput.value = '';
  updateRestoreFile();
});
byId('restore-json-continue').addEventListener('click', () => {
  if (restoreFileInput.files?.[0]) showRestoreScreen('restore-json-password-screen');
});
byId('restore-json-password-back').addEventListener('click', () => showRestoreScreen('restore-json-screen'));
byId('restore-file-password').addEventListener('input', () => {
  byId('restore-json-password-continue').disabled = !restoreFileInput.files?.[0];
  byId('restore-json-password-error').hidden = true;
});
byId('restore-file-password').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !byId('restore-json-password-continue').disabled) byId('restore-json-password-continue').click();
});
byId('restore-file-password-toggle').addEventListener('click', () => {
  const input = byId('restore-file-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  byId('restore-file-password-toggle').setAttribute('aria-label', show ? 'Hide file password' : 'Show file password');
});
byId('restore-json-password-continue').addEventListener('click', async () => {
  const error = byId('restore-json-password-error');
  const file = restoreFileInput.files?.[0];
  const button = byId('restore-json-password-continue');
  if (button.classList.contains('is-loading')) return;
  if (!file) {
    error.textContent = 'Choose a backup file first.';
    error.hidden = false;
    return;
  }
  if (backupUnlocked) {
    restoringBackup = true;
    restoringWallet = true;
    walletCreated = restoreIntoExistingWallet;
    showStep(1);
    updatePasswordForm();
    return;
  }
  if (!byId('restore-file-password').value) {
    error.textContent = 'Enter the backup file’s password.';
    error.hidden = false;
    return;
  }
  button.disabled = true;
  button.classList.add('is-loading');
  button.firstChild.textContent = 'Decrypting file… ';
  error.hidden = true;
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error('Backup file is too large.');
    const backup = JSON.parse(await file.text());
    if (backup.format !== 'pq-wallet-encrypted-backup' || backup.version !== 1 || backup.kdf?.name !== 'PBKDF2' || backup.kdf?.hash !== 'SHA-256' || backup.cipher?.name !== 'AES-GCM') throw new Error('This is not a supported Poqum Wallet backup.');
    const iterations = Number(backup.kdf.iterations);
    if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000) throw new Error('Backup uses an unsupported key-derivation setting.');
    const salt = Uint8Array.from(atob(backup.kdf.salt), (c) => c.charCodeAt(0));
    const iv = Uint8Array.from(atob(backup.cipher.iv), (c) => c.charCodeAt(0));
    if (salt.length !== 16 || iv.length !== 12) throw new Error('Backup encryption data is invalid.');
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(byId('restore-file-password').value), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, Uint8Array.from(atob(backup.ciphertext), (c) => c.charCodeAt(0)));
    } catch {
      throw new Error('Could not decrypt this backup. Check the file password.');
    }
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (payload.format !== 'pq-wallet-backup-payload' || !payload.locks || typeof payload.locks !== 'object' || Array.isArray(payload.locks)) throw new Error('Backup contents are invalid.');
    restoreLocks = Object.values(payload.locks);
    backupUnlocked = true;
    mnemonic = generateMnemonic(wordlist, 256);
    byId('restore-file-password').value = '';
    renderUnlockedBackup();
  } catch (e) {
    error.textContent = e instanceof Error ? e.message : 'Could not decrypt this backup.';
    error.hidden = false;
  } finally {
    button.disabled = !restoreFileInput.files?.[0];
    button.firstChild.textContent = backupUnlocked ? 'Continue ' : 'Decrypt file ';
    button.classList.remove('is-loading');
  }
});
byId('password-back').addEventListener('click', () => {
  if (restoringBackup) return showRestoreScreen('restore-json-password-screen');
  if (restoringWallet) return showRestoreScreen('restore-phrase-screen');
  showStep(walletCreated ? 2 : 0);
});
byId('password-continue').addEventListener('click', continueFromPassword);
byId('truths-back').addEventListener('click', () => {
  showStep(1);
  updatePasswordForm();
});
byId('show-phrase').addEventListener('click', () => {
  if (!byId('show-phrase').disabled) beginPhraseStep();
});

document.querySelectorAll('.backup-method').forEach((button) => button.addEventListener('click', () => chooseBackupMethod(button.dataset.method)));
const revealButton = byId('hold-reveal');
const startReveal = (event) => {
  if (event.type === 'pointerdown') event.preventDefault();
  phraseHeld = true;
  phraseWasShown = true;
  renderPhraseWords();
};
const stopReveal = () => {
  phraseHeld = false;
  if (!phrasePinned) renderPhraseWords();
};
revealButton.addEventListener('pointerdown', startReveal);
revealButton.addEventListener('pointerup', stopReveal);
revealButton.addEventListener('pointercancel', stopReveal);
revealButton.addEventListener('pointerleave', stopReveal);
revealButton.addEventListener('keydown', (event) => {
  if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) startReveal(event);
});
revealButton.addEventListener('keyup', (event) => {
  if (event.key === ' ' || event.key === 'Enter') stopReveal();
});
revealButton.addEventListener('blur', stopReveal);
byId('pin-phrase').addEventListener('click', () => {
  phrasePinned = !phrasePinned;
  if (phrasePinned) phraseWasShown = true;
  phraseHeld = false;
  renderPhraseWords();
});
byId('phrase-back').addEventListener('click', () => showStep(2));
byId('phrase-saved').addEventListener('click', () => {
  if (byId('phrase-saved').disabled) return;
  phrasePinned = false;
  phraseHeld = false;
  renderPhraseWords();
  makeQuestions();
  showStep(4);
});
byId('verify-continue').addEventListener('click', finishOnboarding);
byId('peek-phrase').addEventListener('click', beginPhraseStep);
for (const id of ['secure-password', 'secure-password-confirm']) byId(id).addEventListener('input', () => {
  byId('password-error').hidden = true;
  updatePasswordForm();
});
byId('password-understood').addEventListener('click', () => {
  const button = byId('password-understood');
  button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
  updatePasswordForm();
});
document.querySelectorAll('.password-eye').forEach((button) => button.addEventListener('click', () => {
  const input = byId(button.dataset.target);
  const isHidden = input.type === 'password';
  input.type = isHidden ? 'text' : 'password';
  button.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
  button.innerHTML = isHidden
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
}));
byId('secure-password-confirm').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !byId('password-continue').disabled) continueFromPassword();
});
byId('open-wallet-icon').addEventListener('click', (event) => {
  event.preventDefault();
  openWalletTab();
});

async function initialize() {
  byId('create-new-wallet').disabled = true;
  const state = await sendMessage({ type: 'pqsb:wallet-state' });
  if (!state?.ok) throw new Error(state?.error || 'Could not check the wallet profile.');
  if (new URLSearchParams(location.search).get('restore') === '1') {
    importFlow = true;
    restoreIntoExistingWallet = state.initialized === true;
    walletCreated = restoreIntoExistingWallet;
    showRestoreScreen('restore-choice-screen');
    return;
  }
  if (state.initialized && !state.unlocked) {
    openWalletTab();
    return;
  }
  if (state.initialized && state.onboardingComplete === false && state.unlocked) {
    const response = await sendMessage({ type: 'pqsb:get-onboarding-phrase' });
    if (!response?.ok || typeof response.mnemonic !== 'string') throw new Error(response?.error || 'Could not resume wallet setup.');
    mnemonic = response.mnemonic;
    walletCreated = true;
    buildPhraseCard();
    renderTruths();
    showStep(2);
    return;
  }
  if (state.initialized || state.hasLegacyVaults) {
    openWalletTab();
    return;
  }
  mnemonic = generateMnemonic(wordlist, 256);
  buildPhraseCard();
  renderTruths();
  renderStepNav(0);
  byId('create-new-wallet').disabled = false;
}

initialize().catch((error) => {
  byId('create-new-wallet').disabled = true;
  showToast(error instanceof Error ? error.message : 'Could not start wallet setup.');
});

window.addEventListener('beforeunload', () => {
  mnemonic = '';
  clearTimeout(toastTimer);
});
