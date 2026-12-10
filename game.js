/**
 * 題庫隨機抽題系統 · 多領域問答與錯題深度解析
 * Core Game & Multi-Domain Question Bank Engine
 */

// --- 1. Stage & Quiz Definitions ---
// Stages are dynamically generated from active question bank

// --- 3. Multi-Domain Question Banks & Game State ---
const DEFAULT_BANKS = [
  {
    id: 'bank_default',
    name: '我的專屬題庫',
    domain: '綜合領域',
    icon: '📚',
    desc: '此題庫目前為初始空白狀態。請前往「🛠️ 題庫工坊」手動新增或匯入 PDF 試卷！',
    isDefault: true,
    createdAt: new Date().toISOString(),
    customQuestions: [],
    studyMaterials: [],
    editedQuestions: {},
    deletedQuestionIds: []
  }
];

const QUESTION_BANKS_STORAGE_FORMAT = 'ai_game_question_banks_compact';
const QUESTION_IMAGE_REFERENCE_KEY = '__ai_game_image_ref__';
let studyMaterialDatabasePromise = null;

function openStudyMaterialDatabase() {
  if (!window.indexedDB) {
    return Promise.reject(new Error('此瀏覽器不支援 IndexedDB，無法保存學習資料檔案。'));
  }
  if (studyMaterialDatabasePromise) return studyMaterialDatabasePromise;

  studyMaterialDatabasePromise = new Promise((resolve, reject) => {
    const request = window.indexedDB.open('ai_game_study_materials', 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('files')) {
        database.createObjectStore('files', { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => {
      studyMaterialDatabasePromise = null;
      reject(request.error || new Error('無法開啟學習資料儲存區。'));
    };
    request.onblocked = () => {
      studyMaterialDatabasePromise = null;
      reject(new Error('學習資料儲存區正被其他分頁使用，請關閉其他分頁後重試。'));
    };
  });
  return studyMaterialDatabasePromise;
}

function saveStudyMaterialFile(id, file) {
  return openStudyMaterialDatabase().then(database => new Promise((resolve, reject) => {
    const transaction = database.transaction('files', 'readwrite');
    transaction.objectStore('files').put({
      id,
      file,
      fileName: file.name,
      mimeType: file.type,
      size: file.size
    });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('學習資料檔案儲存失敗。'));
    transaction.onabort = () => reject(transaction.error || new Error('學習資料檔案儲存已取消。'));
  })).then(() => {
    uploadStudyMaterialToCloud(id, file);
  });
}

function getStudyMaterialFile(id) {
  return openStudyMaterialDatabase().then(database => new Promise((resolve, reject) => {
    const transaction = database.transaction('files', 'readonly');
    const request = transaction.objectStore('files').get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('無法讀取學習資料檔案。'));
  })).then(async localRecord => {
    if (localRecord) return localRecord;
    return await fetchStudyMaterialFromCloud(id);
  });
}

function deleteStudyMaterialFiles(ids) {
  if (!ids.length) return Promise.resolve();
  return openStudyMaterialDatabase().then(database => new Promise((resolve, reject) => {
    const transaction = database.transaction('files', 'readwrite');
    const store = transaction.objectStore('files');
    ids.forEach(id => store.delete(id));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('學習資料檔案刪除失敗。'));
    transaction.onabort = () => reject(transaction.error || new Error('學習資料檔案刪除已取消。'));
  })).then(() => {
    ids.forEach(id => deleteStudyMaterialFromCloud(id));
  });
}

function formatFileSize(size) {
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function transformQuestionBankImages(value, imageAssets, imageIndexes, decode = false, inImageField = false) {
  if (decode && inImageField && value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === QUESTION_IMAGE_REFERENCE_KEY) {
      const image = imageAssets[value[QUESTION_IMAGE_REFERENCE_KEY]];
      if (typeof image !== 'string' || !image.startsWith('data:image/')) {
        throw new Error('題庫圖片參照資料無效。');
      }
      return image;
    }
  }

  if (!decode && inImageField && typeof value === 'string' && value.startsWith('data:image/')) {
    let imageIndex = imageIndexes.get(value);
    if (imageIndex === undefined) {
      imageIndex = imageAssets.length;
      imageIndexes.set(value, imageIndex);
      imageAssets.push(value);
    }
    return { [QUESTION_IMAGE_REFERENCE_KEY]: imageIndex };
  }

  if (Array.isArray(value)) {
    return value.map(item =>
      transformQuestionBankImages(item, imageAssets, imageIndexes, decode, inImageField)
    );
  }

  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    transformQuestionBankImages(
      item,
      imageAssets,
      imageIndexes,
      decode,
      key === 'images' || key === 'group_shared_images' || key === 'dataUrl'
    )
  ]));
}

function serializeQuestionBanks(banks) {
  const imageAssets = [];
  const imageIndexes = new Map();
  const storedBanks = transformQuestionBankImages(banks, imageAssets, imageIndexes);
  return JSON.stringify({
    format: QUESTION_BANKS_STORAGE_FORMAT,
    imageAssets,
    banks: storedBanks
  });
}

function parseQuestionBanksStorage(serialized) {
  const parsed = JSON.parse(serialized || '[]');
  if (Array.isArray(parsed)) {
    return { banks: parsed, requiresMigration: true };
  }
  if (parsed && parsed.format === QUESTION_BANKS_STORAGE_FORMAT &&
      Array.isArray(parsed.banks) && Array.isArray(parsed.imageAssets)) {
    return {
      banks: transformQuestionBankImages(parsed.banks, parsed.imageAssets, null, true),
      requiresMigration: false
    };
  }
  return { banks: [], requiresMigration: true };
}

function initQuestionBanks() {
  // 自動偵測並重置至全新空白題庫環境（徹底清除舊版預載試題）
  if (localStorage.getItem('ai_game_db_clean_reset_v3') !== 'true') {
    localStorage.removeItem('ai_game_question_banks');
    localStorage.removeItem('ai_game_active_bank_id');
    localStorage.removeItem('ai_game_custom_questions');
    localStorage.removeItem('ai_game_edited_questions');
    localStorage.removeItem('ai_game_deleted_ids');
    localStorage.removeItem('ai_game_mistakes');
    localStorage.removeItem('ai_game_stage_stars');
    localStorage.setItem('ai_game_db_clean_reset_v3', 'true');
  }

  let banks = [];
  let requiresMigration = false;
  try {
    const parsedStorage = parseQuestionBanksStorage(localStorage.getItem('ai_game_question_banks'));
    banks = parsedStorage.banks;
    requiresMigration = parsedStorage.requiresMigration;
  } catch (e) {
    banks = [];
    requiresMigration = true;
  }

  // 排除舊版 bank_ipas_ai_mid 殘留
  banks = banks.filter(b => b.id !== 'bank_ipas_ai_mid');

  let updatedDefaultDescription = false;
  banks = banks.map(bank => {
    const needsDescriptionUpdate = bank.id === 'bank_default' && /RAG 智慧出題/.test(bank.desc || '');
    if (needsDescriptionUpdate) updatedDefaultDescription = true;
    return {
      ...bank,
      ...(needsDescriptionUpdate ? { desc: DEFAULT_BANKS[0].desc } : {}),
      studyMaterials: Array.isArray(bank.studyMaterials) ? bank.studyMaterials : []
    };
  });

  if (banks.length === 0) {
    const defaultBank = { ...DEFAULT_BANKS[0] };
    banks.push(defaultBank);
    requiresMigration = true;
  }

  if (requiresMigration || updatedDefaultDescription) {
    try {
      localStorage.setItem('ai_game_question_banks', serializeQuestionBanks(banks));
    } catch (error) {
      console.error('Failed to compact saved question banks:', error);
    }
  }

  return banks;
}

// Clear all databases / Factory Reset
async function clearAllDatabases() {
  const confirmed = confirm(
    "⚠️【危險操作警告】\n\n確定要清空所有資料庫嗎？\n\n此動作將會清除：\n• 所有領域題庫、考題與學習資料\n• 歷史錯題紀錄\n• 研讀筆記本所有筆記\n• 舊版關卡進度資料\n\n系統將全面重置為全新乾淨初始狀態！此動作無法復原！"
  );
  if (!confirmed) return;

  const studyMaterialFileIds = state.questionBanks.flatMap(bank =>
    (bank.studyMaterials || []).filter(material => material.fileName).map(material => material.id)
  );
  try {
    await deleteStudyMaterialFiles(studyMaterialFileIds);
  } catch (error) {
    console.error('Failed to clear study material files:', error);
    alert(`❌ 清除未完成：學習資料檔案無法清除（${error.message || '未知錯誤'}）。`);
    return;
  }

  const keys = [
    'ai_game_question_banks',
    'ai_game_active_bank_id',
    'ai_game_mistakes',
    'ai_game_user_notes',
    'ai_game_stage_stars',
    'ai_game_custom_questions',
    'ai_game_edited_questions',
    'ai_game_deleted_ids',
    'ai_game_muted'
  ];
  keys.forEach(k => localStorage.removeItem(k));
  localStorage.setItem('ai_game_db_clean_reset_v3', 'true');

  state.questionBanks = [
    {
      id: 'bank_default',
      name: '我的專屬題庫',
      domain: '綜合領域',
      icon: '📚',
      desc: '此題庫目前為初始空白狀態。請前往「🛠️ 題庫工坊」手動新增或匯入 PDF 試卷！',
      isDefault: true,
      createdAt: new Date().toISOString(),
      customQuestions: [],
      studyMaterials: [],
      editedQuestions: {},
      deletedQuestionIds: []
    }
  ];
  state.activeBankId = 'bank_default';
  saveBanksToStorage();
  syncStateWithActiveBank();

  state.mistakeHistory = [];
  state.userNotes = [];
  state.score = 0;
  state.combo = 0;
  state.maxCombo = 0;

  updateBankBadges();
  renderLobbyStats();
  renderLobbyHero();
  renderMistakesNotebook();
  renderStudioQuestions();
  renderBanksGrid();
  updateNotesBadge();
  renderNotesList();

  switchView('banks');
  alert("✅ 全域資料庫已徹底清空！所有題庫、自訂考題、錯題紀錄與筆記已重設為乾淨初始狀態。");
}

const state = {
  currentMode: 'random',
  currentTitle: '',
  allQuestions: [],
  activeQuestions: [],
  currentIndex: 0,
  currentSubQuestionIndex: 0,
  quizRunId: 0,
  score: 0,
  lives: 3,
  infiniteLives: false,
  combo: 0,
  maxCombo: 0,
  userAnswers: [], // { question, selectedOption, isCorrect, timeSpent }
  timer: null,
  timeRemaining: 0,
  totalTimeSpent: 0,
  startTime: null,
  isOptionLocked: false,
  // Persistent Multi-Bank Storage
  questionBanks: initQuestionBanks(),
  activeBankId: localStorage.getItem('ai_game_active_bank_id') || 'bank_default',
  customQuestions: [],
  editedQuestions: {},
  deletedQuestionIds: [],
  mistakeHistory: JSON.parse(localStorage.getItem('ai_game_mistakes') || '[]'),
  userNotes: JSON.parse(localStorage.getItem('ai_game_user_notes') || '[]'),
  pendingParsedQuestions: [],
  pendingStudyMaterialFile: null,
  pendingImportSourceName: '手動貼上',
  pendingPaperId: null,
  pendingPaperMetadata: true,
  pendingPdfPageImages: [],
  pendingPdfImageWarningCount: 0,
  pendingPdfImageTimeoutCount: 0,
  pendingPdfImageTimeoutPlacementCount: 0,
  pendingPdfImageSizeSkipCount: 0,
  pendingPdfImageLimitCount: 0,
  studioSelectedPaperKey: null,
  activeStudyMaterialViewerUrls: [],
  postQuizAiExplanations: new Map(),
  postQuizSavedExplanationIds: new Set(),
  postQuizAiController: null,
};

function getActiveBank() {
  let bank = state.questionBanks.find(b => b.id === state.activeBankId);
  if (!bank) {
    if (state.questionBanks.length > 0) {
      state.activeBankId = state.questionBanks[0].id;
      bank = state.questionBanks[0];
    } else {
      const defaultBank = { ...DEFAULT_BANKS[0] };
      state.questionBanks = [defaultBank];
      state.activeBankId = defaultBank.id;
      bank = defaultBank;
    }
  }
  return bank;
}

function saveBanksToStorage() {
  localStorage.setItem('ai_game_question_banks', serializeQuestionBanks(state.questionBanks));
  localStorage.setItem('ai_game_active_bank_id', state.activeBankId);
  scheduleCloudPush();
}

function syncStateWithActiveBank() {
  const bank = getActiveBank();
  if (!bank.customQuestions) bank.customQuestions = [];
  if (!Array.isArray(bank.studyMaterials)) bank.studyMaterials = [];
  if (!bank.editedQuestions) bank.editedQuestions = {};
  if (!bank.deletedQuestionIds) bank.deletedQuestionIds = [];
  state.customQuestions = bank.customQuestions;
  state.editedQuestions = bank.editedQuestions;
  state.deletedQuestionIds = bank.deletedQuestionIds;
  state.allQuestions = getFullQuestionPool();
}

function saveActiveBankQuestions() {
  const bank = getActiveBank();
  bank.customQuestions = state.customQuestions || [];
  bank.editedQuestions = state.editedQuestions || {};
  bank.deletedQuestionIds = state.deletedQuestionIds || [];
  saveBanksToStorage();
}

function switchQuestionBank(bankId) {
  const target = state.questionBanks.find(b => b.id === bankId);
  if (!target) return;

  state.activeBankId = bankId;
  state.studioSelectedPaperKey = null;
  localStorage.setItem('ai_game_active_bank_id', bankId);
  scheduleCloudPush();
  syncStateWithActiveBank();

  updateBankBadges();
  renderLobbyStats();
  renderLobbyHero();
  if (document.getElementById('studio-view')?.classList.contains('active')) {
    renderStudioQuestions();
  }
  if (document.getElementById('banks-view')?.classList.contains('active')) {
    renderBanksGrid();
  }

}

// --- Dynamic Question Pool Merger for Active Bank ---
function getFullQuestionPool() {
  return getQuestionsForBank(getActiveBank());
}

function refreshQuestionBankViews() {
  renderLobbyStats();
  renderLobbyHero();
  renderStudioQuestions();
  renderBanksGrid();
}

function getQuestionsForBank(bank) {
  const deletedSet = new Set(bank.deletedQuestionIds || []);

  const applyEdits = question => {
    const edit = bank.editedQuestions && bank.editedQuestions[question.id];
    const merged = edit
      ? {
          ...question,
          ...edit,
          analysis: { ...(question.analysis || {}), ...(edit.analysis || {}) },
          isEdited: true
        }
      : { ...question };
    if (Array.isArray(question.sub_questions)) {
      merged.sub_questions = question.sub_questions.map(applyEdits);
    }
    return merged;
  };

  const baseList = (window.QUIZ_DATA || []).filter(q => !deletedSet.has(q.id)).map(q => ({
    ...applyEdits(q),
    bankId: bank.id,
    bankName: bank.name
  }));

  const customList = (bank.customQuestions || []).filter(q => !deletedSet.has(q.id)).map(q => ({
    ...applyEdits(q),
    isCustom: true,
    bankId: bank.id,
    bankName: bank.name
  }));

  return [...baseList, ...customList];
}

// --- 4. Initialization ---
function initApp() {
  if (typeof window.QUIZ_DATA === 'undefined') {
    console.warn("QUIZ_DATA not yet ready, waiting...");
    setTimeout(initApp, 50);
    return;
  }

  // Sync state with active bank
  state.questionBanks = initQuestionBanks();
  syncStateWithActiveBank();

  console.log(`Initialized bank [${state.activeBankId}] with ${state.allQuestions.length} questions`);

  updateBankBadges();
  renderLobbyStats();
  renderLobbyHero();
  renderMistakesNotebook();
  renderStudioQuestions();
  renderBanksGrid();
  updateNotesBadge();
  renderNotesList();
  setupEventListeners();
  setupDropzone();
  initCloudSync();
}

function updateBankBadges() {
  const bank = getActiveBank();
  const headerBadge = document.getElementById('header-bank-name-badge');
  if (headerBadge) {
    headerBadge.textContent = `${bank.icon || '📘'} ${bank.name}`;
  }
  const studioBankTag = document.getElementById('studio-current-bank-tag');
  if (studioBankTag) {
    studioBankTag.textContent = `📁 當前題庫：${bank.icon || '📘'} ${bank.name}`;
  }
  const totalCountBadge = document.getElementById('banks-total-count');
  if (totalCountBadge) {
    totalCountBadge.textContent = state.questionBanks.length;
  }
  const mobileBanksCount = document.getElementById('mobile-banks-count');
  if (mobileBanksCount) {
    mobileBanksCount.textContent = state.questionBanks.length;
    mobileBanksCount.style.display = state.questionBanks.length > 0 ? 'inline-flex' : 'none';
  }
}

function renderLobbyHero() {
  const bank = getActiveBank();
  const badgeEl = document.getElementById('lobby-hero-badge');
  const titleEl = document.getElementById('lobby-hero-title');
  const descEl = document.getElementById('lobby-hero-desc');

  if (badgeEl) badgeEl.textContent = `${bank.domain || '自訂領域'} · 專屬題庫`;
  if (titleEl) titleEl.innerHTML = `${bank.icon || '📘'} ${escapeHtml(bank.name)}<br>隨機抽題練習`;
  if (descEl) descEl.innerHTML = '依考卷範圍與題數隨機抽題，搭配即時回饋與錯題深度解析。';
}

function renderLobbyStats() {
  const totalCountEl = document.getElementById('total-q-count');
  if (totalCountEl) totalCountEl.textContent = state.allQuestions.length;

  const papersCountEl = document.getElementById('total-papers-count');
  if (papersCountEl) {
    papersCountEl.textContent = getQuestionPaperOptions().length;
  }
  renderRandomPaperOptions();

  const mistakesCountEl = document.getElementById('mistakes-total-count');
  if (mistakesCountEl) {
    mistakesCountEl.textContent = state.mistakeHistory.length;
  }
  const mobileMistakesCount = document.getElementById('mobile-mistakes-count');
  if (mobileMistakesCount) {
    mobileMistakesCount.textContent = state.mistakeHistory.length;
    mobileMistakesCount.style.display = state.mistakeHistory.length > 0 ? 'inline-flex' : 'none';
  }
}

const DEFAULT_EXPLANATION_PLACEHOLDERS = new Set([
  '本題由 PDF/試卷文件智慧提取，建議複習相關知識點與各選項觀念。',
  '核心考點與原理說明。',
  '暫無解析說明'
]);

function hasQuestionExplanation(question) {
  const analysis = question && question.analysis ? question.analysis : {};
  const text = String(analysis.core_concept || '').trim();
  if (!text) return false;
  if (analysis.core_concept_ai_generated === true) return true;
  if (DEFAULT_EXPLANATION_PLACEHOLDERS.has(text)) return false;
  if (/^本題考核【.*】的核心觀念應用。$/.test(text)) return false;
  return true;
}

function getPaperExplanationStats(questions) {
  let totalCount = 0;
  let explainedCount = 0;
  (questions || []).forEach(question => {
    if (Array.isArray(question.sub_questions) && question.sub_questions.length > 0) {
      question.sub_questions.forEach(subQuestion => {
        totalCount += 1;
        if (hasQuestionExplanation(subQuestion)) explainedCount += 1;
      });
    } else {
      totalCount += 1;
      if (hasQuestionExplanation(question)) explainedCount += 1;
    }
  });
  return { totalCount, explainedCount };
}

function getQuestionPaperOptions() {
  const papers = new Map();
  state.allQuestions.forEach(question => {
    const paper = getStudioPaperInfo(question);
    if (!papers.has(paper.key)) {
      papers.set(paper.key, { key: paper.key, title: paper.title, questions: [] });
    }
    papers.get(paper.key).questions.push(question);
  });
  return Array.from(papers.values())
    .map(paper => {
      const stats = getPaperExplanationStats(paper.questions);
      return {
        key: paper.key,
        title: paper.title,
        totalCount: stats.totalCount,
        explainedCount: stats.explainedCount
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hant'));
}

function renderRandomPaperOptions() {
  const select = document.getElementById('random-paper-select');
  if (!select) return;

  const previousValue = select.value;
  const papers = getQuestionPaperOptions();
  select.innerHTML = '<option value="all">全部考卷</option>' +
    papers.map(paper => {
      const value = `paper:${encodeURIComponent(paper.key)}`;
      return `<option value="${value}">${escapeHtml(paper.title)}（已解析 ${paper.explainedCount}/${paper.totalCount} 題）</option>`;
    }).join('');

  const validValues = new Set(papers.map(paper => `paper:${encodeURIComponent(paper.key)}`));
  select.value = previousValue === 'all' || validValues.has(previousValue) ? previousValue : 'all';
  updateRandomDrawPreview();
}

function getRandomDrawPool() {
  const select = document.getElementById('random-paper-select');
  const selectedPaper = select ? select.value : 'all';
  if (selectedPaper === 'all') return [...state.allQuestions];

  const paperKey = decodeURIComponent(selectedPaper.slice('paper:'.length));
  return state.allQuestions.filter(question => getStudioPaperInfo(question).key === paperKey);
}

function updateRandomDrawPreview() {
  const countSelect = document.getElementById('random-question-count');
  const summary = document.getElementById('random-draw-summary');
  const startButton = document.getElementById('random-draw-start-btn');
  if (!countSelect || !summary || !startButton) return;

  const pool = getRandomDrawPool();
  const requestedCount = countSelect.value === 'all' ? pool.length : Number(countSelect.value);
  const drawCount = Math.min(requestedCount, pool.length);

  summary.textContent = pool.length === 0
    ? '目前範圍沒有可抽選的題目，請先匯入或新增試題。'
    : `符合條件 ${pool.length} 題；本次將隨機抽出 ${drawCount} 題。`;
  startButton.disabled = drawCount === 0;
  startButton.textContent = drawCount > 0 ? `開始隨機抽出 ${drawCount} 題` : '目前沒有可抽題目';
}

function focusRandomDrawControls() {
  const setup = document.getElementById('random-draw-setup');
  if (!setup) return;
  if (!document.getElementById('lobby-view').classList.contains('active')) {
    switchView('lobby');
  }
  setup.scrollIntoView({ behavior: 'smooth', block: 'center' });
  document.getElementById('random-paper-select').focus({ preventScroll: true });
}

function startRandomDraw() {
  const pool = getRandomDrawPool();
  if (pool.length === 0) {
    alert('目前選擇範圍沒有可抽選的題目，請先新增或匯入考題。');
    return;
  }

  const countValue = document.getElementById('random-question-count').value;
  if (countValue !== 'all' && !['5', '10', '20'].includes(countValue)) {
    alert('抽題數量設定無效，請重新選擇。');
    return;
  }

  const requestedCount = countValue === 'all' ? pool.length : Number(countValue);
  const drawCount = Math.min(requestedCount, pool.length);
  const selectedQuestions = shuffleArray(pool).slice(0, drawCount);
  const paperSelect = document.getElementById('random-paper-select');
  const selectedPaper = paperSelect.value === 'all'
    ? '全部考卷'
    : getStudioPaperInfo(pool[0]).title;

  state.currentMode = 'random';
  state.currentTitle = `🎯 隨機抽題 · ${selectedPaper} · ${drawCount} 題`;
  state.activeQuestions = selectedQuestions;
  state.lives = 999;
  state.infiniteLives = true;
  state.timeRemaining = 0;

  startQuiz();
}

// Retake Wrong Questions (錯題特訓模式)
function startMistakesRetake(mistakeIds = null) {
  const activeQuestionIds = new Set(state.allQuestions.map(q => q.id));
  const targetIds = mistakeIds || state.mistakeHistory
    .filter(m => (!m.bankId || m.bankId === state.activeBankId) && activeQuestionIds.has(m.id))
    .map(m => m.id);
  if (targetIds.length === 0) {
    alert("目前題庫沒有可重測的錯題！請先進行隨機抽題或切換至有錯題的題庫。");
    return;
  }
  const pool = state.allQuestions.filter(q => targetIds.includes(q.id));
  if (pool.length === 0) {
    alert("這些錯題已不在目前題庫中，請切換至原題庫後再進行特訓。");
    return;
  }
  state.currentMode = 'mistakes';
  state.currentTitle = `🔥 錯題消滅特訓 · 共 ${pool.length} 題`;
  state.activeQuestions = shuffleArray(pool);
  state.lives = 3;
  state.infiniteLives = false;
  state.timeRemaining = 60;

  startQuiz();
}

function startQuiz() {
  state.quizRunId++;
  state.currentIndex = 0;
  state.currentSubQuestionIndex = 0;
  state.score = 0;
  state.combo = 0;
  state.maxCombo = 0;
  state.userAnswers = [];
  state.startTime = Date.now();
  state.isOptionLocked = false;

  switchView('quiz');
  renderQuestion();
}

function getQuestionDisplayImages(questionUnit, question) {
  const inlineImageUrls = new Set([
    ...(question.inlineImages || []),
    ...(questionUnit.inlineImages || [])
  ].map(image => image.dataUrl).filter(Boolean));
  const images = new Set((question.images || []).filter(image => !inlineImageUrls.has(image)));
  if (!Array.isArray(questionUnit.sub_questions)) return [...images];

  const sharedImages = Array.isArray(questionUnit.group_shared_images)
    ? questionUnit.group_shared_images
    : questionUnit.sub_questions.every(subQuestion =>
        !Array.isArray(subQuestion.images) || subQuestion.images.length === 0
      )
      ? questionUnit.images || []
      : [];
  sharedImages.forEach(image => {
    if (!inlineImageUrls.has(image)) images.add(image);
  });
  return [...images];
}

function renderQuestionImageDisclosure(images, altText, maxHeight) {
  if (!Array.isArray(images) || images.length === 0) return '';
  return `
    <details class="question-image-disclosure">
      <summary>🖼️ 顯示題目圖片 (${images.length})</summary>
      <div class="question-image-list">
        ${images.map(image => `<img src="${escapeHtml(image)}" alt="${escapeHtml(altText)}" loading="lazy" decoding="async" onload="syncQuestionImageSize(this)" onclick="openImageModal(this.src)" />`).join('')}
      </div>
    </details>
  `;
}

// --- 6. In-Quiz Question Rendering & Interaction ---
function renderQuestion() {
  try {
    if (!state.activeQuestions || state.activeQuestions.length === 0) {
      console.error("No active questions in active pool!");
      alert("題目載入異常，將為您返回大廳！");
      switchView('lobby');
      return;
    }

    const questionUnit = state.activeQuestions[state.currentIndex];
    if (!questionUnit) {
      finishQuiz();
      return;
    }
    const subQuestions = Array.isArray(questionUnit.sub_questions) ? questionUnit.sub_questions : null;
    const q = subQuestions
      ? subQuestions[state.currentSubQuestionIndex]
      : questionUnit;
    if (!q) {
      console.error("Question group has no sub-question at the active index.");
      finishQuiz();
      return;
    }
    if (questionUnit.is_group) {
      q.group_scenario = questionUnit.group_scenario || q.group_scenario;
    }
    const questionImages = getQuestionDisplayImages(questionUnit, q);
    const questionContent = renderQuestionContent(q);

    state.isOptionLocked = false;
    const quickExp = document.getElementById('quick-explanation');
    if (quickExp) quickExp.classList.remove('show');

    // Update Top Bar
    const quizTitleEl = document.getElementById('quiz-title');
    if (quizTitleEl) quizTitleEl.textContent = state.currentTitle;

    const qCurIdx = document.getElementById('q-current-idx');
    if (qCurIdx) qCurIdx.textContent = state.currentIndex + 1;

    const qTotalCnt = document.getElementById('q-total-count');
    if (qTotalCnt) qTotalCnt.textContent = state.activeQuestions.length;
    
    // Progress bar
    const progressFill = document.getElementById('quiz-progress-fill');
    if (progressFill) {
      const progressPct = ((state.currentIndex) / state.activeQuestions.length) * 100;
      progressFill.style.width = `${progressPct}%`;
    }

    // Score & Combo
    const scoreEl = document.getElementById('quiz-score');
    if (scoreEl) scoreEl.textContent = state.score;

    const comboPill = document.getElementById('combo-pill');
    if (comboPill) {
      if (state.combo >= 2) {
        comboPill.classList.add('active');
        const comboCnt = document.getElementById('combo-count');
        if (comboCnt) comboCnt.textContent = state.combo;
      } else {
        comboPill.classList.remove('active');
      }
    }

    // Hearts / Lives
    renderHearts();

    // Question Meta & Badges
    const badgePaper = document.getElementById('badge-paper');
    if (badgePaper) badgePaper.textContent = `${q.year || ''}年 · ${q.subject || ''}`;

    const badgeCat = document.getElementById('badge-category');
    if (badgeCat) {
      let catText = (q.analysis && q.analysis.category) ? q.analysis.category : 'AI 應用規劃';
      if (q.is_group) {
        catText = `📑 題組 · ${catText}`;
      }
      badgeCat.textContent = catText;
    }

    const badgeDiff = document.getElementById('badge-difficulty');
    if (badgeDiff) badgeDiff.textContent = (q.analysis && q.analysis.difficulty) ? q.analysis.difficulty : '中等';

    const qNumText = document.getElementById('q-num-text');
    if (qNumText) {
      const childLabel = subQuestions
        ? ` · 題組子題 ${state.currentSubQuestionIndex + 1}/${subQuestions.length}`
        : '';
      qNumText.textContent = `#${q.number}${childLabel}`;
    }

    // Question Stem & Scenario (if question group)
    const stemEl = document.getElementById('question-stem');
    if (stemEl) {
      if (q.group_scenario) {
        const groupInlineImages = [
          ...(questionUnit.inlineImages || []),
          ...(q.inlineImages || [])
        ];
        stemEl.innerHTML = `
          <div class="group-scenario-container">
            <div class="group-scenario-title">
              <span>📑 題組情境背景資訊</span>
            </div>
            <div class="group-scenario-body">${renderQuestionTextHtml(q.group_scenario, groupInlineImages)}</div>
          </div>
          <div class="group-sub-stem">${questionContent.html}</div>
        `;
      } else {
        stemEl.innerHTML = questionContent.html;
      }
    }
    const questionTablesEl = document.getElementById('question-tables-container');
    if (questionTablesEl) questionTablesEl.innerHTML = questionContent.tablesHtml;

    // Media / Diagrams
    const mediaBox = document.getElementById('question-media-box');
    if (mediaBox) {
      mediaBox.innerHTML = '';
      if (questionImages.length > 0) {
        mediaBox.style.display = 'flex';
        const toggleButton = document.createElement('button');
        toggleButton.type = 'button';
        toggleButton.className = 'btn-secondary q-image-toggle';
        toggleButton.textContent = `🖼️ 顯示題目圖片 (${questionImages.length})`;
        toggleButton.setAttribute('aria-expanded', 'false');

        const imageList = document.createElement('div');
        imageList.className = 'q-image-list';
        imageList.style.display = 'none';
        questionImages.forEach(imgSrc => {
          const img = document.createElement('img');
          img.dataset.src = imgSrc;
          img.alt = '題目附圖';
          img.className = 'q-diagram-img';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.onload = () => syncQuestionImageSize(img);
          img.onclick = () => openImageModal(imgSrc);
          imageList.appendChild(img);
        });
        toggleButton.onclick = () => {
          const isExpanded = toggleButton.getAttribute('aria-expanded') === 'true';
          if (!isExpanded) {
            imageList.querySelectorAll('img:not([src])').forEach(image => {
              image.src = image.dataset.src;
              if (image.complete && image.naturalWidth) syncQuestionImageSize(image);
            });
          }
          toggleButton.setAttribute('aria-expanded', String(!isExpanded));
          imageList.style.display = isExpanded ? 'none' : 'flex';
          toggleButton.textContent = isExpanded
            ? `🖼️ 顯示題目圖片 (${questionImages.length})`
            : '收合題目圖片';
        };
        mediaBox.append(toggleButton, imageList);
      } else {
        mediaBox.style.display = 'none';
      }
    }

    // Options
    const optionsGrid = document.getElementById('options-grid');
    if (optionsGrid) {
      optionsGrid.innerHTML = '';

      ['A', 'B', 'C', 'D'].forEach(letter => {
        const optText = (q.options && q.options[letter]) ? q.options[letter] : '';
        const optImg = (q.option_images && q.option_images[letter]) ? q.option_images[letter] : null;

        const btn = document.createElement('button');
        btn.className = 'option-btn';
        btn.id = `opt-btn-${letter}`;
        btn.onclick = () => handleOptionSelect(letter);

        let imgHtml = '';
        if (optImg) {
          imgHtml = `<img src="${optImg}" class="option-img-preview" alt="選項 ${letter} 附圖" />`;
        }

        btn.innerHTML = `
          <div class="option-key">${letter}</div>
          <div class="option-content">
            <div>${renderQuestionTextHtml(optText, q.inlineImages)}</div>
            ${imgHtml}
          </div>
        `;
        optionsGrid.appendChild(btn);
      });
    }

    // Next Button State
    const nextBtn = document.getElementById('next-q-btn');
    if (nextBtn) nextBtn.style.display = 'none';

    // Reset & Start Question Timer
    startQuestionTimer();
  } catch (err) {
    console.error("Error in renderQuestion:", err);
    alert("渲染題目時發生問題：" + err.message);
  }
}

function renderHearts() {
  const container = document.getElementById('life-hearts-container');
  if (state.infiniteLives) {
    container.innerHTML = `<span style="font-size:0.9rem; color:var(--accent-cyan); font-weight:700;">♾️ 學習模式</span>`;
    return;
  }
  let heartsHtml = '';
  for (let i = 1; i <= 3; i++) {
    const isLost = i > state.lives;
    heartsHtml += `<span class="heart ${isLost ? 'lost' : ''}">❤️</span>`;
  }
  container.innerHTML = heartsHtml;
}

function formatQuestionLineBreaks(text) {
  return String(text || '')
    .replace(/日期(?=工程師設計)/g, '日期\n')
    .replace(/([^\n])(?=請問)/g, '$1\n')
    .replace(/([^\n])(?=(?:在上述限制|在此情境下|於此情境下))/g, '$1\n');
}

function stripLegacyOcrText(text) {
  return String(text || '')
    .replace(/\n*【附圖\s*OCR(?:\s*辨識)?\s*文字】[\s\S]*$/i, '')
    .trimEnd();
}

function getQuestionDisplayText(question) {
  const questionText = typeof question.question === 'string' ? question.question : '';
  const displayText = question.group_scenario && question.sub_question
    ? question.sub_question
    : questionText || question.sub_question || '';
  return formatQuestionLineBreaks(stripLegacyOcrText(displayText));
}

const TARGET_IMAGE_TEXT_HEIGHT_PX = 18;
const MIN_IMAGE_TEXT_SCALE = 0.35;
const MAX_IMAGE_TEXT_SCALE = 1.6;
const imageTextHeightCache = new Map();

function getPdfSyncedImageWidth(pdfWidth, pdfFontSize) {
  const widthPt = Number(pdfWidth);
  if (!Number.isFinite(widthPt) || widthPt <= 0) return null;
  const fontPt = Number(pdfFontSize);
  const safeFontPt = Number.isFinite(fontPt) && fontPt >= 6 && fontPt <= 36 ? fontPt : 12;
  return Math.max(48, Math.round(widthPt * (TARGET_IMAGE_TEXT_HEIGHT_PX / safeFontPt)));
}

function measureImageTextHeightFromRgba(rgba, width, height, sourceScale = 1) {
  if (!rgba || width < 10 || height < 10) return null;
  const scale = Number.isFinite(sourceScale) && sourceScale > 0 ? sourceScale : 1;

  // 1. Estimate background color via dominant quantized color on a ~40x40 grid
  const buckets = new Map();
  const stepX = Math.max(1, Math.floor(width / 40));
  const stepY = Math.max(1, Math.floor(height / 40));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * 4;
      const a = rgba[idx + 3];
      const r = a < 128 ? 255 : rgba[idx];
      const g = a < 128 ? 255 : rgba[idx + 1];
      const b = a < 128 ? 255 : rgba[idx + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const entry = buckets.get(key);
      if (entry) {
        entry[0]++;
        entry[1] += r;
        entry[2] += g;
        entry[3] += b;
      } else {
        buckets.set(key, [1, r, g, b]);
      }
    }
  }
  let dom = null;
  for (const entry of buckets.values()) {
    if (!dom || entry[0] > dom[0]) dom = entry;
  }
  if (!dom) return null;
  const bgR = dom[1] / dom[0];
  const bgG = dom[2] / dom[0];
  const bgB = dom[3] / dom[0];

  // 2. Detect ink pixels and exclude vertical border/frame columns (>65% ink)
  const colInk = new Uint16Array(width);
  const inkMask = new Uint8Array(width * height);
  let totalInk = 0;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOffset + x) * 4;
      const a = rgba[idx + 3];
      const r = a < 128 ? 255 : rgba[idx];
      const g = a < 128 ? 255 : rgba[idx + 1];
      const b = a < 128 ? 255 : rgba[idx + 2];
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 75) {
        inkMask[rowOffset + x] = 1;
        colInk[x]++;
        totalInk++;
      }
    }
  }

  const bgRatio = 1 - totalInk / (width * height);
  if (bgRatio < 0.45) return null;

  const validCol = new Uint8Array(width);
  const maxColInk = height * 0.65;
  let validWidth = 0;
  for (let x = 0; x < width; x++) {
    if (colInk[x] < maxColInk) {
      validCol[x] = 1;
      validWidth++;
    }
  }
  if (validWidth < 10) return null;

  // 3. Horizontal projection: collect contiguous text-line bands (exclude horizontal rule lines)
  const maxRowInk = validWidth * 0.72;
  const bands = [];
  let inBand = false;
  let bandStart = 0;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    let count = 0;
    for (let x = 0; x < width; x++) {
      if (validCol[x] && inkMask[rowOffset + x]) count++;
    }
    const isTextRow = count >= 2 && count <= maxRowInk;
    if (isTextRow && !inBand) {
      inBand = true;
      bandStart = y;
    } else if (!isTextRow && inBand) {
      inBand = false;
      bands.push(y - bandStart);
    }
  }
  if (inBand) bands.push(height - bandStart);

  const textBands = bands.filter(band => band >= 6 && band <= 46);
  if (textBands.length < 2) return null;
  const largeBands = bands.filter(band => band > 46);
  if (largeBands.length > 0 && largeBands.length >= textBands.length) return null;

  const sorted = textBands.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const initialMedian = sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;

  const consistent = sorted.filter(band => band >= initialMedian * 0.5 && band <= initialMedian * 1.65);
  if (consistent.length < 2 || consistent.length / sorted.length < 0.5) return null;

  const cMid = Math.floor(consistent.length / 2);
  const medianBand = consistent.length % 2 === 1
    ? consistent[cMid]
    : (consistent[cMid - 1] + consistent[cMid]) / 2;

  return medianBand / scale;
}

function measureImageTextHeight(img) {
  if (!img || !img.naturalWidth || !img.naturalHeight) return null;
  const cacheKey = img.currentSrc || img.src || '';
  if (cacheKey && imageTextHeightCache.has(cacheKey)) {
    return imageTextHeightCache.get(cacheKey);
  }
  let measuredHeight = null;
  try {
    const maxDim = 800;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const sampleWidth = Math.max(1, Math.round(img.naturalWidth * scale));
    const sampleHeight = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = sampleWidth;
    canvas.height = sampleHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, sampleWidth, sampleHeight);
      ctx.drawImage(img, 0, 0, sampleWidth, sampleHeight);
      const imageData = ctx.getImageData(0, 0, sampleWidth, sampleHeight);
      measuredHeight = measureImageTextHeightFromRgba(imageData.data, sampleWidth, sampleHeight, scale);
    }
    canvas.width = 0;
    canvas.height = 0;
  } catch (error) {
    measuredHeight = null;
  }
  if (cacheKey) {
    if (imageTextHeightCache.size >= 200) {
      const oldestKey = imageTextHeightCache.keys().next().value;
      imageTextHeightCache.delete(oldestKey);
    }
    imageTextHeightCache.set(cacheKey, measuredHeight);
  }
  return measuredHeight;
}

function computeSyncedImageWidth(naturalWidth, textHeightPx, pdfWidth, pdfFontSize) {
  const safeNaturalWidth = Number(naturalWidth);
  if (Number.isFinite(safeNaturalWidth) && safeNaturalWidth > 0 &&
      Number.isFinite(textHeightPx) && textHeightPx > 0) {
    const rawScale = TARGET_IMAGE_TEXT_HEIGHT_PX / textHeightPx;
    const clampedScale = Math.min(MAX_IMAGE_TEXT_SCALE, Math.max(MIN_IMAGE_TEXT_SCALE, rawScale));
    return Math.max(48, Math.round(safeNaturalWidth * clampedScale));
  }
  const pdfSyncedWidth = getPdfSyncedImageWidth(pdfWidth, pdfFontSize);
  if (pdfSyncedWidth !== null) return pdfSyncedWidth;
  if (Number.isFinite(safeNaturalWidth) && safeNaturalWidth > 0) {
    return Math.round(safeNaturalWidth);
  }
  return null;
}

function syncQuestionImageSize(img) {
  if (!img || !img.naturalWidth || !img.naturalHeight) return;
  const textHeightPx = measureImageTextHeight(img);
  const targetWidth = computeSyncedImageWidth(
    img.naturalWidth,
    textHeightPx,
    img.dataset ? img.dataset.pdfWidth : undefined,
    img.dataset ? img.dataset.pdfFontSize : undefined
  );
  if (Number.isFinite(targetWidth) && targetWidth > 0) {
    img.style.width = `${targetWidth}px`;
  }
}

function renderInlinePdfImage(image) {
  const pdfWidthAttr = Number.isFinite(Number(image.pdfWidth)) && Number(image.pdfWidth) > 0
    ? ` data-pdf-width="${Number(image.pdfWidth).toFixed(2)}"`
    : '';
  const pdfFontAttr = Number.isFinite(Number(image.pdfFontSize)) && Number(image.pdfFontSize) > 0
    ? ` data-pdf-font-size="${Number(image.pdfFontSize).toFixed(2)}"`
    : '';
  const initialPdfWidth = getPdfSyncedImageWidth(image.pdfWidth, image.pdfFontSize);
  const initialStyleAttr = initialPdfWidth !== null ? ` style="width:${initialPdfWidth}px;"` : '';
  return `<details class="question-inline-image"><summary>🖼️ 顯示 PDF 原始圖片</summary><img src="${escapeHtml(image.dataUrl)}" alt="PDF 原始位置圖片" loading="lazy" decoding="async"${pdfWidthAttr}${pdfFontAttr}${initialStyleAttr} onload="syncQuestionImageSize(this)" onclick="openImageModal(this.src)" /></details>`;
}

function isStructuredCodeOrTableLine(line) {
  if (!line) return false;
  if (/^\s{2,}\S/.test(line)) return true;
  if (/^[\-=─═|+_]{4,}$/.test(line.trim())) return true;
  if (/\t|\S {3,}\S/.test(line)) return true;
  if ((line.match(/\|/g) || []).length >= 2) return true;
  if (/^\s*(?:>>>|\.\.\.|import\s+|from\s+\S+\s+import\s+|def\s+|class\s+|return\b|for\s+|while\s+|if\s+|elif\s+|else\s*:|try\s*:|except\b|with\s+|#|\/\/|SELECT\s+|CREATE\s+|model\.|torch\.|tf\.|np\.|pd\.|print\s*\()/i.test(line)) {
    return true;
  }
  if (/[A-Za-z_]\w*\s*[=(]/.test(line) && /[{};]\s*$/.test(line)) return true;
  return false;
}

function polishProseLine(line) {
  let out = String(line || '').trim();
  if (!out) return '';
  if (/^\[\[PDF_IMAGE:[^\]]+\]\]$/.test(out)) return out;
  if (isStructuredCodeOrTableLine(line)) return line.replace(/[ \t]+$/, '');

  // Collapse multiple internal spaces
  out = out.replace(/[ \t]{2,}/g, ' ');
  // Normalize bullet prefix spacing
  out = out.replace(/^([●•○▪■◆◇▶▸►※])\s*/, '$1 ');
  // Remove spaces immediately inside parentheses/brackets
  out = out.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  out = out.replace(/\[\s+/g, '[').replace(/\s+\]/g, ']');
  // Remove stray spaces adjacent to Chinese full-width punctuation
  out = out.replace(/\s*([，。、：；！？「」『』《》〈〉])\s*/g, '$1');
  // Clean bilingual spacing (CJK <-> Latin/Digits & CJK <-> Parentheses)
  out = out.replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, '$1 $2');
  out = out.replace(/([A-Za-z0-9%])([\u4e00-\u9fa5])/g, '$1 $2');
  out = out.replace(/([\u4e00-\u9fa5])\(/g, '$1 (');
  out = out.replace(/\)([\u4e00-\u9fa5])/g, ') $1');
  return out.trim();
}

function joinReflowedLines(prev, next) {
  if (/[A-Za-z]-$/.test(prev) && /^[A-Za-z]/.test(next)) {
    return `${prev}${next}`;
  }
  const cjkOrPunctEnd = /[\u4e00-\u9fa5，。、：；！？「」『』《》〈〉（(]$/;
  const cjkOrPunctStart = /^[\u4e00-\u9fa5，。、：；！？「」『』《》〈〉）)]/;
  if (cjkOrPunctEnd.test(prev) && cjkOrPunctStart.test(next)) {
    return `${prev}${next}`;
  }
  if (/[\u4e00-\u9fa5]$/.test(prev) && /^[A-Za-z0-9(]/.test(next)) {
    return `${prev} ${next}`;
  }
  if (/[A-Za-z0-9)%]$/.test(prev) && /^[\u4e00-\u9fa5]/.test(next)) {
    return `${prev} ${next}`;
  }
  if (/[，。、：；！？「『《〈（]$/.test(prev) || /^[，。、：；！？」』》〉）]/.test(next)) {
    return `${prev}${next}`;
  }
  return `${prev} ${next}`;
}

function formatReadableQuestionText(text) {
  if (typeof text !== 'string' || !text) return '';
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  const rawLines = normalized.split('\n');
  const imageTokenLinePattern = /^\s*\[\[PDF_IMAGE:[^\]]+\]\]\s*$/;
  const sectionHeaderPattern = /^(?:【[^】]+】|\[(?:題組情境|題目|附圖[^\]]*)\])/;
  const listStartPattern = /^(?:[●•○▪■◆◇▶▸►※★☆]\s*|(?:[-*+]\s+)|\(\d+\)|\[\d+\]|\d+[\.、\)]|[一二三四五六七八九十]+、|[甲乙丙丁][、\.：:]|[①②③④⑤⑥⑦⑧⑨⑩]|(?:步驟|條件|情境|位置|圖|表)\s*\d+|事件\s*[A-Z]|註\s*[:：]|備註\s*[:：])/;
  const paragraphCuePattern = /^(?:請根據|請依|依據|根據|請回答|回答第|下圖|上圖|附圖|下表|上表|下列|請問|以下)/;

  const output = [];
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      if (output.length > 0 && output[output.length - 1] !== '') {
        output.push('');
      }
      continue;
    }

    if (imageTokenLinePattern.test(trimmed)) {
      output.push(trimmed);
      continue;
    }

    const isCode = isStructuredCodeOrTableLine(rawLine);
    const formattedLine = isCode ? rawLine.replace(/[ \t]+$/, '') : polishProseLine(rawLine);

    if (output.length === 0) {
      output.push(formattedLine);
      continue;
    }

    const prev = output[output.length - 1];
    const prevRaw = i > 0 ? rawLines[i - 1] : '';
    const canConsiderMerge =
      prev !== '' &&
      !isCode &&
      !isStructuredCodeOrTableLine(prevRaw) &&
      !imageTokenLinePattern.test(prev) &&
      !sectionHeaderPattern.test(prev) &&
      !sectionHeaderPattern.test(formattedLine) &&
      !listStartPattern.test(formattedLine) &&
      !/[：:？?！!]$/.test(prev);

    const shouldMerge = canConsiderMerge && (
      !/。$/.test(prev) ||
      (prev.length > 28 && !paragraphCuePattern.test(formattedLine))
    );

    if (shouldMerge) {
      output[output.length - 1] = polishProseLine(joinReflowedLines(prev, formattedLine));
    } else {
      output.push(formattedLine);
    }
  }

  return output.join('\n');
}

function renderQuestionTextHtml(text, inlineImages) {
  const formattedText = formatReadableQuestionText(stripLegacyOcrText(text));
  const imagesByToken = new Map((inlineImages || []).map(image => [image.token, image]));
  const tokenPattern = /\[\[PDF_IMAGE:[^\]]+\]\]/g;
  let html = '';
  let cursor = 0;
  let lastWasInlineImage = false;
  let match;
  while ((match = tokenPattern.exec(formattedText)) !== null) {
    const rawSegment = formattedText.slice(cursor, match.index);
    const image = imagesByToken.get(match[0]);
    if (image) {
      let segment = rawSegment;
      if (lastWasInlineImage && /^[\r\n\t ]*$/.test(segment)) {
        segment = '';
      } else {
        if (lastWasInlineImage) {
          segment = segment.replace(/^\r?\n/, '');
        }
        segment = segment.replace(/\r?\n$/, '');
      }
      html += escapeHtml(segment);
      html += renderInlinePdfImage(image);
      lastWasInlineImage = true;
    } else {
      const segment = lastWasInlineImage ? rawSegment.replace(/^\r?\n/, '') : rawSegment;
      html += escapeHtml(segment);
      html += escapeHtml(match[0]);
      lastWasInlineImage = false;
    }
    cursor = match.index + match[0].length;
  }
  const trailing = lastWasInlineImage
    ? formattedText.slice(cursor).replace(/^\r?\n/, '')
    : formattedText.slice(cursor);
  html += escapeHtml(trailing);
  return html;
}

function renderQuestionContent(question) {
  const text = getQuestionDisplayText(question);
  const inlineImages = Array.isArray(question.inlineImages) ? question.inlineImages : [];
  return {
    text,
    html: renderQuestionTextHtml(text, inlineImages),
    tablesHtml: '',
    inlineImages
  };
}

function startQuestionTimer() {
  clearInterval(state.timer);
  const timerElem = document.getElementById('timer-display');
  const timerBox = document.getElementById('timer-box');
  timerBox.classList.remove('warning');

  let timeLeft = state.currentMode === 'exam' ? state.timeRemaining : 60;
  timerElem.textContent = formatTime(timeLeft);

  state.timer = setInterval(() => {
    timeLeft--;
    if (state.currentMode === 'exam') state.timeRemaining = timeLeft;
    timerElem.textContent = formatTime(timeLeft);

    if (timeLeft <= 10) {
      timerBox.classList.add('warning');
    }

    if (timeLeft <= 0) {
      clearInterval(state.timer);
      handleTimeout();
    }
  }, 1000);
}

function handleTimeout() {
  if (state.isOptionLocked) return;
  handleOptionSelect(null); // Timed out, treat as no answer
}

// Handle Option Click
function handleOptionSelect(chosenLetter) {
  if (state.isOptionLocked) return;
  state.isOptionLocked = true;
  clearInterval(state.timer);

  const questionUnit = state.activeQuestions[state.currentIndex];
  const q = Array.isArray(questionUnit.sub_questions)
    ? questionUnit.sub_questions[state.currentSubQuestionIndex]
    : questionUnit;
  const questionImages = getQuestionDisplayImages(questionUnit, q);
  if (questionUnit.is_group) {
    q.group_scenario = questionUnit.group_scenario || q.group_scenario;
  }
  const isCorrect = chosenLetter === q.answer;

  // Record Answer
  state.userAnswers.push({
    question: {
      ...q,
      bankId: questionUnit.bankId || state.activeBankId,
      paper_title: q.paper_title || questionUnit.paper_title,
      images: questionImages,
      inlineImages: [
        ...(questionUnit.inlineImages || []),
        ...(q.inlineImages || [])
      ]
    },
    selected: chosenLetter,
    isCorrect: isCorrect
  });

  const correctBtn = document.getElementById(`opt-btn-${q.answer}`);
  const chosenBtn = chosenLetter ? document.getElementById(`opt-btn-${chosenLetter}`) : null;

  // Lock all buttons
  document.querySelectorAll('.option-btn').forEach(btn => btn.classList.add('locked'));

  if (isCorrect) {
    if (chosenBtn) chosenBtn.classList.add('selected-correct');

    state.combo++;
    if (state.combo > state.maxCombo) state.maxCombo = state.combo;

    // Score calculation
    const basePoints = 100;
    const comboBonus = Math.min((state.combo - 1) * 20, 100);
    state.score += (basePoints + comboBonus);
  } else {
    if (chosenBtn) chosenBtn.classList.add('selected-wrong');
    if (correctBtn) correctBtn.classList.add('reveal-correct');

    state.combo = 0;
    if (!state.infiniteLives) {
      state.lives--;
      renderHearts();
    }

    // Save to global mistakes history
    saveMistakeToHistory(q);
  }

  // Update Score & Combo display
  document.getElementById('quiz-score').textContent = state.score;
  const comboPill = document.getElementById('combo-pill');
  if (state.combo >= 2) {
    comboPill.classList.add('active');
    document.getElementById('combo-count').textContent = state.combo;
  } else {
    comboPill.classList.remove('active');
  }

  // Show inline explanation box
  const explanationBox = document.getElementById('quick-explanation');
  const explanationTitle = document.getElementById('quick-exp-title');
  const explanationBody = document.getElementById('quick-exp-body');

  explanationTitle.innerHTML = isCorrect ? '🎉 答對了！' : `❌ 遺憾答錯！標準正解為 (${q.answer})`;
  explanationBody.innerHTML = `
    <p style="margin-bottom:6px;"><strong>【核心考點】</strong>${escapeHtml(q.analysis.core_concept)}</p>
    ${q.ragSource ? `<p style="margin-bottom:6px; color:#38bdf8; background:rgba(6,182,212,0.1); padding:4px 8px; border-radius:4px;"><strong>【知識來源依據】</strong>${escapeHtml(q.ragSource)}</p>` : ''}
    <p><strong>【正解說明】</strong>${q.analysis.option_breakdown[q.answer]}</p>
  `;
  explanationBox.classList.add('show');

  // Show Next Button
  const nextBtn = document.getElementById('next-q-btn');
  nextBtn.style.display = 'inline-flex';

  // Check Game Over (Lives = 0)
  if (state.lives <= 0 && !state.infiniteLives) {
    setTimeout(() => {
      alert("本次錯題練習已結束，將顯示作答結果與解析。");
      finishQuiz();
    }, 1500);
  }
}

function nextQuestion() {
  const questionUnit = state.activeQuestions[state.currentIndex];
  if (Array.isArray(questionUnit.sub_questions) &&
      state.currentSubQuestionIndex + 1 < questionUnit.sub_questions.length) {
    state.currentSubQuestionIndex++;
    renderQuestion();
    return;
  }
  state.currentSubQuestionIndex = 0;
  state.currentIndex++;
  if (state.currentIndex >= state.activeQuestions.length) {
    finishQuiz();
  } else {
    renderQuestion();
  }
}

// --- 7. Quiz Completion & Post-Game Mistake Review ---
function finishQuiz() {
  clearInterval(state.timer);
  state.totalTimeSpent = Math.round((Date.now() - state.startTime) / 1000);

  const total = state.userAnswers.length;
  const correctCount = state.userAnswers.filter(a => a.isCorrect).length;
  const wrongCount = total - correctCount;
  const accuracy = total > 0 ? Math.round((correctCount / total) * 100) : 0;

  // Rank calculation
  let rank = 'D';
  let rankMsg = '再接再厲！建議詳閱下方錯題解析，徹底鞏固觀念！';
  if (accuracy >= 95) {
    rank = 'S';
    rankMsg = '登峰造極！你對 AI 應用規劃師的掌握已達大師境界！';
  } else if (accuracy >= 85) {
    rank = 'A';
    rankMsg = '表現優異！觀念非常紮實，只差幾題細節就能封頂！';
  } else if (accuracy >= 70) {
    rank = 'B';
    rankMsg = '表現良好！基本功不錯，針對錯題進行弱點補強吧！';
  } else if (accuracy >= 60) {
    rank = 'C';
    rankMsg = '壓線合格！尚有進步空間，請務必複習錯題解析！';
  }

  // Render Result Screen
  const rankBadge = document.getElementById('result-rank-badge');
  rankBadge.className = `result-rank-badge rank-${rank}`;
  rankBadge.textContent = rank;

  document.getElementById('result-score').textContent = state.score;
  document.getElementById('result-correct').textContent = correctCount;
  document.getElementById('result-wrong').textContent = wrongCount;
  document.getElementById('result-accuracy').textContent = `${accuracy}%`;
  document.getElementById('result-max-combo').textContent = `x${state.maxCombo}`;
  document.getElementById('result-time').textContent = formatTime(state.totalTimeSpent);
  document.getElementById('result-msg').textContent = rankMsg;

  state.postQuizAiExplanations = new Map();
  state.postQuizSavedExplanationIds = new Set();
  const apiKeyInput = document.getElementById('postquiz-ai-api-key');
  if (apiKeyInput) apiKeyInput.value = '';
  const aiStatus = document.getElementById('postquiz-ai-status');
  if (aiStatus) aiStatus.textContent = '';
  renderPostQuizAiQuestions();

  // Render Mistake Review Section (核心環節)
  renderMistakeReviewSection();

  switchView('results');
}

// Render the Wrong Answer Review Section
function renderMistakeReviewSection() {
  const mistakes = state.userAnswers.filter(a => !a.isCorrect);
  const container = document.getElementById('mistakes-review-container');
  const banner = document.getElementById('review-radar-banner');
  const retakeBtn = document.getElementById('retake-mistakes-btn');
  const mistakesList = document.getElementById('mistakes-list');

  mistakesList.innerHTML = '';

  if (mistakes.length === 0) {
    banner.style.display = 'none';
    retakeBtn.style.display = 'none';
    mistakesList.innerHTML = `
      <div class="empty-box">
        <div class="empty-icon">🌟</div>
        <h3>完美無瑕！本次答題全對！</h3>
        <p style="margin-top:6px; color:var(--text-muted);">本輪測驗沒有任何錯題，觀念相當通透！</p>
      </div>
    `;
    return;
  }

  banner.style.display = 'flex';
  retakeBtn.style.display = 'inline-flex';

  // Weakness Analysis (Categories breakdown)
  const categoryCounts = {};
  mistakes.forEach(m => {
    const cat = m.question.analysis.category;
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  });

  const tagsList = document.getElementById('radar-tags-list');
  tagsList.innerHTML = '';
  for (const [cat, count] of Object.entries(categoryCounts)) {
    const span = document.createElement('span');
    span.className = 'weakness-tag';
    span.textContent = `${cat} (${count}題)`;
    tagsList.appendChild(span);
  }

  // Render each mistake card
  mistakes.forEach((m, idx) => {
    const q = m.question;
    const generatedExplanation = state.postQuizAiExplanations.get(q.id);
    const coreConceptText = generatedExplanation || q.analysis.core_concept || '';
    const isAiSaved = state.postQuizSavedExplanationIds.has(q.id);
    const selectedOpt = m.selected || '無 (超時)';
    const selectedText = m.selected ? (q.options[m.selected] || '') : '逾時未作答';
    const correctText = q.options[q.answer] || '';

    let imagesHtml = '';
    if (q.images && q.images.length > 0) {
      imagesHtml = renderQuestionImageDisclosure(q.images, '題目附圖', 220);
    }

    // Distractor analysis list
    let distractorHtml = '';
    ['A', 'B', 'C', 'D'].forEach(letter => {
      const breakdownText = q.analysis.option_breakdown[letter];
      if (breakdownText) {
        distractorHtml += `<div class="distractor-item">${breakdownText}</div>`;
      }
    });

    const card = document.createElement('div');
    card.className = 'mistake-card';
    card.innerHTML = `
      <div class="mistake-card-header">
        <div class="q-badges">
          <span class="badge badge-source">${q.year}年 · ${q.subject}</span>
          <span class="badge">${q.analysis.category}</span>
          <span class="badge badge-diff">${q.analysis.difficulty}</span>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <button class="btn-secondary" style="padding:4px 10px; font-size:0.78rem;" onclick="clipMistakeToNotes('${q.id}', '${selectedOpt}')" title="將此錯題與正解剖析擷取至筆記">📝 擷取至筆記</button>
          <span style="font-weight:800; font-size:0.85rem; color:var(--accent-red);">錯題 #${idx + 1}</span>
        </div>
      </div>

      <div class="mistake-q-text"><strong>Q${q.number}.</strong> ${renderQuestionTextHtml(q.question, q.inlineImages)}</div>

      ${imagesHtml}

      <div class="ans-comparison-box">
        <div class="ans-badge-card your-wrong">
          <span class="ans-badge-label">❌ 您的選擇 (${selectedOpt})</span>
          <span class="ans-badge-val">${renderQuestionTextHtml(selectedText, q.inlineImages)}</span>
        </div>
        <div class="ans-badge-card correct-ans">
          <span class="ans-badge-label">✔️ 官方正解 (${q.answer})</span>
          <span class="ans-badge-val">${renderQuestionTextHtml(correctText, q.inlineImages)}</span>
        </div>
      </div>

      <div class="mistake-analysis-box">
        <div class="analysis-headline-row">
          <div class="analysis-headline">💡 核心觀念深度解析</div>
          ${generatedExplanation ? `
            <button type="button" class="btn-primary postquiz-ai-save-button" data-question-id="${escapeHtml(q.id)}" ${isAiSaved ? 'disabled' : ''}>
              ${isAiSaved ? '✔ 已加入考卷' : '📥 加入原考卷'}
            </button>
          ` : ''}
        </div>
        <div class="analysis-concept-text">${escapeHtml(coreConceptText)}</div>

        ${q.ragSource ? `
          <div class="rag-citation-box">
            <div class="rag-citation-title">📚 知識庫教材出處依據：</div>
            <div>${escapeHtml(q.ragSource)}</div>
          </div>
        ` : ''}

        <div class="analysis-headline" style="color:var(--accent-amber); margin-top:14px;">🔍 各選項詳細剖析與干擾項拆解</div>
        <div class="distractor-breakdown-list">
          ${distractorHtml}
        </div>
      </div>
    `;
    mistakesList.appendChild(card);
  });

  mistakesList.querySelectorAll('.postquiz-ai-save-button:not(:disabled)').forEach(button => {
    button.addEventListener('click', () => savePostQuizExplanationToPaper(button.dataset.questionId));
  });
}

function updatePostQuizAiProviderModel() {
  const provider = document.getElementById('postquiz-ai-provider').value;
  const modelInput = document.getElementById('postquiz-ai-model');
  modelInput.value = provider === 'openai' ? 'gpt-4.1-mini' : 'gemini-2.5-flash';
}

function getExplanationCharacterCount(text) {
  return Array.from(String(text || '').trim()).length;
}

function validateAiExplanationResponse(result, questions) {
  const expectedIds = new Set(questions.map(question => question.id));
  const received = result && Array.isArray(result.explanations) ? result.explanations : [];
  const receivedIds = new Set(received.map(item => item && item.id));
  if (received.length !== expectedIds.size ||
      receivedIds.size !== expectedIds.size ||
      Array.from(expectedIds).some(id => !receivedIds.has(id)) ||
      received.some(item => !item || typeof item.analysis !== 'string' || !item.analysis.trim())) {
    throw new Error('AI 回應與要求解析的題目清單不符，請重試。');
  }
  return received.map(item => ({ id: item.id, analysis: item.analysis.trim() }));
}

// Retake Current Mistakes
function retakeCurrentMistakes() {
  const wrongIds = state.userAnswers.filter(a => !a.isCorrect).map(a => a.question.id);
  startMistakesRetake(wrongIds);
}

// Save mistake to persistent storage
function saveMistakeToHistory(q) {
  const bankId = q.bankId || state.activeBankId;
  const exists = state.mistakeHistory.find(m => m.id === q.id && (m.bankId || '') === bankId);
  if (!exists) {
    state.mistakeHistory.unshift({
      id: q.id,
      bankId,
      paper_id: q.paper_id,
      year: q.year,
      subject: q.subject,
      number: q.number,
      question: q.question,
      answer: q.answer,
      options: q.options,
      images: q.images,
      analysis: q.analysis,
      addedAt: new Date().toLocaleDateString()
    });
    // Keep max 200 mistakes
    if (state.mistakeHistory.length > 200) state.mistakeHistory.pop();
    localStorage.setItem('ai_game_mistakes', JSON.stringify(state.mistakeHistory));
    scheduleCloudPush();
    renderLobbyStats();
    renderMistakesNotebook();
  } else if (q.analysis && q.analysis.core_concept &&
      q.analysis.core_concept !== exists.analysis?.core_concept) {
    exists.analysis = { ...(exists.analysis || {}), ...q.analysis };
    localStorage.setItem('ai_game_mistakes', JSON.stringify(state.mistakeHistory));
    scheduleCloudPush();
    renderMistakesNotebook();
  }
}

function findQuestionInBankById(bank, questionId) {
  if (!bank || !questionId) return null;
  const questions = getQuestionsForBank(bank);
  for (const q of questions) {
    if (q.id === questionId) return q;
    if (Array.isArray(q.sub_questions)) {
      const sub = q.sub_questions.find(item => item.id === questionId);
      if (sub) return sub;
    }
  }
  return null;
}

function resolveLatestMistakeAnalysis(m) {
  const baseAnalysis = m && m.analysis ? m.analysis : {};
  if (!m || !m.id) return baseAnalysis;

  const sessionExplanation = state.postQuizAiExplanations && state.postQuizAiExplanations.get(m.id);
  if (sessionExplanation) {
    return {
      ...baseAnalysis,
      core_concept: sessionExplanation,
      core_concept_ai_generated: true
    };
  }

  const targetBank = (state.questionBanks || []).find(b => b.id === (m.bankId || state.activeBankId));
  const latestQ = findQuestionInBankById(targetBank, m.id);
  if (latestQ && latestQ.analysis && latestQ.analysis.core_concept) {
    if (hasQuestionExplanation(latestQ) || !baseAnalysis.core_concept) {
      return {
        ...baseAnalysis,
        ...latestQ.analysis
      };
    }
  }
  return baseAnalysis;
}

function syncMistakeHistoryExplanation(questionId, bankId, analysisPatch) {
  if (!questionId || !analysisPatch) return;
  let updated = false;
  state.mistakeHistory.forEach(m => {
    const matchesBank = !bankId || !m.bankId || m.bankId === bankId;
    if (m.id === questionId && matchesBank) {
      m.analysis = {
        ...(m.analysis || {}),
        ...analysisPatch
      };
      updated = true;
    }
  });
  if (updated) {
    localStorage.setItem('ai_game_mistakes', JSON.stringify(state.mistakeHistory));
    scheduleCloudPush();
    renderMistakesNotebook();
  }
}

// --- 8. Persistent Error Notebook (歷史錯題本) ---
function renderMistakesNotebook(filterSubject = 'all') {
  const container = document.getElementById('notebook-list');
  if (!container) return;
  container.innerHTML = '';

  let list = state.mistakeHistory;
  if (filterSubject !== 'all') {
    list = list.filter(m => m.paper_id.includes(filterSubject) || m.subject.includes(filterSubject));
  }

  document.getElementById('notebook-count-badge').textContent = `${list.length} 題`;

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-box">
        <div class="empty-icon">🎉</div>
        <h3>錯題本空空如也！</h3>
        <p style="margin-top:6px; color:var(--text-muted);">太棒了！目前沒有未掌握的錯題，或是已全部消滅！</p>
      </div>
    `;
    return;
  }

  list.forEach((m, idx) => {
    const resolvedAnalysis = resolveLatestMistakeAnalysis(m);
    let imagesHtml = '';
    if (m.images && m.images.length > 0) {
      imagesHtml = renderQuestionImageDisclosure(m.images, '錯題附圖', 180);
    }

    const card = document.createElement('div');
    card.className = 'mistake-card';
    card.innerHTML = `
      <div class="mistake-card-header">
        <div class="q-badges">
          <span class="badge badge-source">${m.year} · ${m.subject}</span>
          <span class="badge">${resolvedAnalysis.category || 'AI'}</span>
        </div>
        <div style="display:flex; gap:8px;">
          <button class="btn-secondary" style="padding:4px 10px; font-size:0.75rem;" data-action="clip-mistake" title="擷取至筆記本">📝 擷取至筆記</button>
          <button class="btn-secondary" style="padding:4px 10px; font-size:0.75rem;" data-action="remove-mistake">標記已掌握 ✔️</button>
        </div>
      </div>
      <div class="mistake-q-text"><strong>Q${m.number}.</strong> ${escapeHtml(m.question)}</div>
      ${imagesHtml}
      <div style="margin-bottom:12px; background:var(--success-bg); border:1px solid var(--success-border); padding:10px 14px; border-radius:8px;">
        <span style="font-weight:800; color:#34d399; font-size:0.8rem;">✔️ 官方正解 (${m.answer})：</span>
        <span style="font-weight:600; color:#fff;">${escapeHtml(m.options[m.answer] || '')}</span>
      </div>
      <div class="mistake-analysis-box">
        <div class="analysis-headline">💡 觀念精闢解析</div>
        <div class="analysis-concept-text">${escapeHtml(resolvedAnalysis.core_concept || '')}</div>
      </div>
    `;
    card.querySelector('[data-action="clip-mistake"]').addEventListener('click', () => {
      clipMistakeToNotes(m.id, '', m.bankId || '');
    });
    card.querySelector('[data-action="remove-mistake"]').addEventListener('click', () => {
      removeMistake(m.id, m.bankId || '');
    });
    container.appendChild(card);
  });
}

function removeMistake(id, bankId = null) {
  state.mistakeHistory = state.mistakeHistory.filter(m => {
    if (m.id !== id) return true;
    return bankId !== null && (m.bankId || '') !== bankId;
  });
  localStorage.setItem('ai_game_mistakes', JSON.stringify(state.mistakeHistory));
  scheduleCloudPush();
  renderLobbyStats();
  renderMistakesNotebook();
}

function clearAllMistakes() {
  if (confirm("確定要清空所有歷史錯題記錄嗎？")) {
    state.mistakeHistory = [];
    localStorage.removeItem('ai_game_mistakes');
    scheduleCloudPush();
    renderLobbyStats();
    renderMistakesNotebook();
  }
}

// Export Mistakes as Markdown
function exportMistakesMarkdown() {
  if (state.mistakeHistory.length === 0) {
    alert("目前沒有錯題可匯出！");
    return;
  }

  let md = `# 題庫隨機抽題系統 · 錯題精選筆記\n\n`;
  md += `匯出日期：${new Date().toLocaleDateString()}\n總題數：${state.mistakeHistory.length} 題\n\n---\n\n`;

  state.mistakeHistory.forEach((m, idx) => {
    const resolvedAnalysis = resolveLatestMistakeAnalysis(m);
    md += `### 第 ${idx + 1} 題：[${m.year} · ${m.subject}] Q${m.number}\n\n`;
    md += `**題目**：\n${m.question}\n\n`;
    md += `**選項**：\n`;
    ['A', 'B', 'C', 'D'].forEach(letter => {
      md += `- (${letter}) ${m.options[letter] || ''}\n`;
    });
    md += `\n**官方標準答案**：**(${m.answer})** ${m.options[m.answer] || ''}\n\n`;
    if (resolvedAnalysis && (resolvedAnalysis.core_concept || resolvedAnalysis.option_breakdown)) {
      md += `**核心觀念解析**：\n${resolvedAnalysis.core_concept || ''}\n\n`;
      if (resolvedAnalysis.option_breakdown) {
        md += `**選項詳細剖析**：\n`;
        ['A', 'B', 'C', 'D'].forEach(letter => {
          md += `- ${resolvedAnalysis.option_breakdown[letter] || ''}\n`;
        });
      }
    }
    md += `\n---\n\n`;
  });

  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `題庫隨機抽題系統_錯題筆記_${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

// --- 8.5 QUESTION STUDIO (題庫工坊：出題、改題、題庫管理) ---
function updateStudioCategoryFilter() {
  const filter = document.getElementById('studio-category-filter');
  if (!filter) return;
  const currentVal = filter.value;
  const categories = [...new Set(state.allQuestions.map(q => q.analysis?.category).filter(Boolean))];

  let html = `<option value="all">所有知識維度 (${state.allQuestions.length})</option>`;
  categories.forEach(cat => {
    html += `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`;
  });
  filter.innerHTML = html;
  if (currentVal && categories.includes(currentVal)) {
    filter.value = currentVal;
  }
}

function getStudioPaperInfo(question) {
  const title = String(question.paper_title || '').trim() || '未分類考卷';
  return {
    key: title,
    title
  };
}

function renderStudioPaperCards(container, questions) {
  const groups = new Map();
  questions.forEach(question => {
    const paper = getStudioPaperInfo(question);
    if (!groups.has(paper.key)) {
      groups.set(paper.key, { ...paper, questions: [] });
    }
    groups.get(paper.key).questions.push(question);
  });

  const grid = document.createElement('div');
  grid.className = 'studio-paper-grid';
  groups.forEach(paper => {
    const subQuestionCount = paper.questions.reduce((count, question) =>
      count + (Array.isArray(question.sub_questions) ? question.sub_questions.length : 0), 0
    );
    const stats = getPaperExplanationStats(paper.questions);
    const card = document.createElement('div');
    card.className = 'studio-paper-card';
    card.innerHTML = `
      <span class="studio-paper-icon">📄</span>
      <span class="studio-paper-title">${escapeHtml(paper.title)}</span>
      <span class="studio-paper-count">收錄 ${paper.questions.length} 個題目/題組${subQuestionCount ? `，含 ${subQuestionCount} 道子題` : ''}</span>
      <span class="studio-paper-explained">💡 已有解析 ${stats.explainedCount} / ${stats.totalCount} 題</span>
      <button class="studio-paper-open" type="button">查看題目 →</button>
      <button class="btn-secondary studio-paper-delete" type="button" aria-label="刪除考卷 ${escapeHtml(paper.title)}">🗑️ 刪除此考卷</button>
    `;
    const openPaper = () => {
      state.studioSelectedPaperKey = paper.key;
      renderStudioQuestions();
    };
    card.querySelector('.studio-paper-open').addEventListener('click', openPaper);
    card.querySelector('.studio-paper-delete').addEventListener('click', event => {
      event.stopPropagation();
      deleteStudioPaper(paper.key);
    });
    grid.appendChild(card);
  });
  container.appendChild(grid);
}

function collectQuestionIds(question, ids = []) {
  if (!question || typeof question !== 'object') return ids;
  if (question.id) ids.push(question.id);
  if (Array.isArray(question.sub_questions)) {
    question.sub_questions.forEach(subQuestion => collectQuestionIds(subQuestion, ids));
  }
  return ids;
}

function deleteStudioPaper(paperTitle) {
  const questions = (state.allQuestions || []).filter(question =>
    getStudioPaperInfo(question).key === paperTitle
  );
  if (questions.length === 0) return;
  if (!confirm(`確定要刪除考卷「${paperTitle}」及其中 ${questions.length} 個題目/題組嗎？此操作無法復原。`)) return;

  const removedIdArray = [];
  questions.forEach(question => collectQuestionIds(question, removedIdArray));
  const removedIdList = new Set(removedIdArray);
  const customRootIds = new Set(
    state.customQuestions
      .filter(question => getStudioPaperInfo(question).key === paperTitle)
      .map(question => question.id)
  );

  const previousCustomQuestions = state.customQuestions;
  const previousEditedQuestions = state.editedQuestions;
  const previousDeletedQuestionIds = state.deletedQuestionIds;
  state.customQuestions = state.customQuestions.filter(question =>
    getStudioPaperInfo(question).key !== paperTitle
  );
  state.editedQuestions = { ...state.editedQuestions };
  removedIdList.forEach(id => delete state.editedQuestions[id]);
  state.deletedQuestionIds = [...new Set([
    ...state.deletedQuestionIds,
    ...questions.filter(question => !customRootIds.has(question.id)).map(question => question.id)
  ])];
  try {
    saveActiveBankQuestions();
  } catch (error) {
    state.customQuestions = previousCustomQuestions;
    state.editedQuestions = previousEditedQuestions;
    state.deletedQuestionIds = previousDeletedQuestionIds;
    console.error('Failed to delete exam:', error);
    alert(`❌ 刪除考卷失敗：${error.message || '無法儲存變更'}。`);
    return;
  }

  state.studioSelectedPaperKey = null;
  state.allQuestions = getFullQuestionPool();
  refreshQuestionBankViews();
}

function renderStudioPaperHeader(container, title, questions) {
  const stats = getPaperExplanationStats(questions);
  const header = document.createElement('div');
  header.className = 'studio-paper-view-header';
  header.innerHTML = `
    <button class="btn-secondary" type="button" data-action="back-to-papers">← 考卷清單</button>
    <div>
      <h3>📄 ${escapeHtml(title)}</h3>
      <span>目前顯示 ${questions.length} 個題目/題組｜💡 已有解析 ${stats.explainedCount} / ${stats.totalCount} 題</span>
    </div>
  `;
  header.querySelector('[data-action="back-to-papers"]').addEventListener('click', () => {
    state.studioSelectedPaperKey = null;
    renderStudioQuestions();
  });
  container.appendChild(header);
}

function renderStudioQuestions() {
  const container = document.getElementById('studio-q-list');
  if (!container) return;
  renderStudyMaterials();

  const searchInput = document.getElementById('studio-search-input');
  const searchVal = (searchInput ? searchInput.value : '').toLowerCase().trim();
  const catFilter = document.getElementById('studio-category-filter')?.value || 'all';
  const srcFilter = document.getElementById('studio-source-filter')?.value || 'all';

  let list = state.allQuestions || [];

  // Filter by category
  if (catFilter !== 'all') {
    list = list.filter(q => (q.analysis?.category || '').includes(catFilter));
  }

  // Filter by source
  if (srcFilter === 'custom') {
    list = list.filter(q => q.isCustom);
  } else if (srcFilter === 'edited') {
    list = list.filter(q => q.isEdited);
  } else if (srcFilter === 'official') {
    list = list.filter(q => !q.isCustom && !q.isEdited);
  }

  // Filter by search query
  if (searchVal) {
    list = list.filter(q => {
      const stem = (q.question || '').toLowerCase();
      const opts = Object.values(q.options || {}).join(' ').toLowerCase();
      const num = String(q.number || '');
      const cat = (q.analysis?.category || '').toLowerCase();
      const concept = (q.analysis?.core_concept || '').toLowerCase();
      const paperTitle = (q.paper_title || '').toLowerCase();
      return stem.includes(searchVal) || opts.includes(searchVal) || num.includes(searchVal) ||
        cat.includes(searchVal) || concept.includes(searchVal) || paperTitle.includes(searchVal);
    });
  }

  let selectedPaper = null;
  if (state.studioSelectedPaperKey) {
    selectedPaper = (state.allQuestions || []).find(question =>
      getStudioPaperInfo(question).key === state.studioSelectedPaperKey
    ) || null;
    if (!selectedPaper) state.studioSelectedPaperKey = null;
    else {
      list = list.filter(question =>
        getStudioPaperInfo(question).key === state.studioSelectedPaperKey
      );
    }
  }

  // Update badge count
  const badge = document.getElementById('studio-count-badge');
  if (badge) badge.textContent = `共 ${list.length} 題`;

  container.innerHTML = '';
  if (selectedPaper) {
    renderStudioPaperHeader(container, getStudioPaperInfo(selectedPaper).title, list);
  }

  if (list.length === 0) {
    container.insertAdjacentHTML('beforeend', `
      <div class="empty-box">
        <div class="empty-icon">🔍</div>
        <h3>查無相符題目</h3>
        <p style="margin-top:6px; color:var(--text-muted);">請嘗試更換搜尋關鍵字，或點擊上方「手動出題 / 上傳檔案」新增題目！</p>
      </div>
    `);
    return;
  }

  if (!selectedPaper) {
    renderStudioPaperCards(container, list);
    return;
  }

  list.forEach((q, idx) => {
    let sourceBadge = `<span class="badge">官方原題</span>`;
    if (q.isCustom) {
      sourceBadge = `<span class="badge badge-custom">⭐ 自訂新增</span>`;
    } else if (q.isEdited) {
      sourceBadge = `<span class="badge badge-edited">✏️ 已修改</span>`;
    }

    const card = document.createElement('div');
    card.className = 'studio-q-card';
    const groupSubQuestionsHtml = Array.isArray(q.sub_questions) && q.sub_questions.length > 0
      ? `<div class="studio-sub-questions">${q.sub_questions.map((subQuestion, subIndex) => {
          const subQuestionContent = renderQuestionContent(subQuestion);
          return `
            <div class="studio-sub-question">
              <strong>子題 ${subIndex + 1} · Q${subQuestion.number}.</strong>
              <div class="studio-sub-question-text">${subQuestionContent.html}</div>
              <div class="studio-sub-question-options">${['A', 'B', 'C', 'D'].map(letter =>
                `<div><strong>(${letter})</strong> ${renderQuestionTextHtml(String(subQuestion.options?.[letter] || ''), subQuestion.inlineImages)}${subQuestion.answer === letter ? ' ✔️' : ''}</div>`
              ).join('')}</div>
              <button class="btn-secondary" style="margin:4px 0 0 10px; padding:4px 10px; font-size:0.78rem;" onclick="openEditQuestionModal(decodeURIComponent('${encodeURIComponent(subQuestion.id)}'))">✏️ 編輯此子題</button>
            </div>
          `;
        }).join('')}</div>`
      : '';
    const questionContent = renderQuestionContent(q);
    const displayImages = getQuestionDisplayImages(q, q);
    const questionImagesHtml = displayImages.length
      ? renderQuestionImageDisclosure(displayImages, q.is_group ? '題組附圖' : '題目附圖', 220)
      : '';
    card.innerHTML = `
      <div class="studio-q-header">
        <div class="q-badges">
          ${sourceBadge}
          ${q.is_group ? `<span class="badge" style="background:rgba(14,165,233,0.25); color:#38bdf8; border:1px solid rgba(14,165,233,0.4);">📑 題組 ${q.sub_questions?.length || 1} 子題</span>` : ''}
          <span class="badge badge-source">${escapeHtml(q.subject || '自訂科目')}</span>
          <span class="badge">${escapeHtml(q.analysis?.category || '綜合應用')}</span>
          <span class="badge badge-diff">${escapeHtml(q.analysis?.difficulty || '中等')}</span>
        </div>
        <span style="font-size:0.85rem; color:var(--text-dim); font-weight:700;">#${q.number || idx + 1} (${q.id})</span>
      </div>

      ${q.group_scenario ? `
        <div style="background:rgba(14,165,233,0.08); border-left:3px solid #0ea5e9; padding:8px 12px; border-radius:4px; font-size:0.85rem; margin-bottom:8px; line-height:1.5;">
          <strong style="color:#38bdf8;">📑 題組情境背景：</strong><br/>
          <span style="white-space:pre-wrap;">${renderQuestionTextHtml(q.group_scenario, q.inlineImages)}</span>
        </div>
      ` : ''}
      ${q.sub_questions?.length ? '' : `<div class="studio-q-stem">${questionContent.html}</div>`}
      ${groupSubQuestionsHtml}
      ${questionImagesHtml}

      ${q.sub_questions?.length ? '' : `<div class="studio-opts-preview">
        ${['A', 'B', 'C', 'D'].map(l => {
          const isCorrect = q.answer === l;
          const optText = q.options?.[l] || '';
          return `
            <div class="studio-opt-item ${isCorrect ? 'is-correct' : ''}">
              <strong>(${l})</strong> ${renderQuestionTextHtml(String(optText), q.inlineImages)} ${isCorrect ? '✔️' : ''}
            </div>
          `;
        }).join('')}
      </div>`}

      <div style="font-size:0.85rem; color:var(--text-muted); background:rgba(0,0,0,0.2); padding:8px 12px; border-radius:6px; line-height:1.5;">
        <strong style="color:var(--accent-cyan);">💡 核心解析：</strong>${escapeHtml(q.analysis?.core_concept || '暫無解析說明')}
      </div>

      ${q.ragSource ? `
        <div class="rag-citation-box" style="margin-top:6px;">
          <div class="rag-citation-title" style="font-size:0.8rem;">📌 知識來源依據：</div>
          <div style="font-size:0.8rem;">${escapeHtml(q.ragSource)}</div>
        </div>
      ` : ''}

      <div class="studio-q-footer">
        <span style="font-size:0.8rem; color:var(--text-dim);">標準解答：(${q.answer})</span>
        <div style="display:flex; gap:8px;">
          ${q.sub_questions?.length ? '' : `<button class="btn-secondary" style="padding:6px 14px; font-size:0.82rem;" onclick="openEditQuestionModal('${q.id}')">✏️ 編輯</button>`}
          <button class="btn-secondary" style="padding:6px 14px; font-size:0.82rem; color:var(--accent-red);" onclick="deleteQuestion('${q.id}')">🗑️ 刪除</button>
        </div>
      </div>
    `;
    container.appendChild(card);
  });
}

function renderStudyMaterials() {
  const container = document.getElementById('studio-learning-material-list');
  if (!container) return;

  const bankMaterials = getActiveBank().studyMaterials;
  const materials = Array.isArray(bankMaterials)
    ? bankMaterials
    : [];
  container.innerHTML = '';
  if (materials.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'studio-learning-empty';
    empty.textContent = '尚無學習資料。新增檔案後會原樣保存，並與試題分開呈現。';
    container.appendChild(empty);
    return;
  }

  materials.forEach(material => {
    const card = document.createElement('article');
    card.className = 'studio-learning-card';

    const body = document.createElement('div');
    body.className = 'studio-learning-card-body';
    const title = document.createElement('span');
    title.className = 'studio-learning-card-title';
    title.textContent = material.title || '未命名學習資料';
    const meta = document.createElement('span');
    meta.className = 'studio-learning-card-meta';
    const importedAt = material.createdAt ? new Date(material.createdAt).toLocaleDateString() : '';
    const fileName = material.fileName || material.sourceName || '';
    const fileInfo = material.fileName
      ? `${formatFileSize(material.size)}${material.mimeType ? ` · ${material.mimeType}` : ''}`
      : '';
    meta.textContent = [fileName, fileInfo, importedAt].filter(Boolean).join(' · ');
    body.append(title, meta);

    if (material.fileName) {
      const openButton = document.createElement('button');
      openButton.type = 'button';
      openButton.className = 'btn-secondary studio-learning-download';
      openButton.textContent = '網頁開啟';
      openButton.addEventListener('click', () => openStudyMaterial(material.id));

      const downloadButton = document.createElement('button');
      downloadButton.type = 'button';
      downloadButton.className = 'btn-secondary studio-learning-download';
      downloadButton.textContent = '下載檔案';
      downloadButton.addEventListener('click', () => downloadStudyMaterial(material.id));
      const actions = document.createElement('div');
      actions.className = 'studio-learning-actions';
      actions.append(openButton, downloadButton);
      body.appendChild(actions);
    } else if (typeof material.content === 'string') {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = '查看舊版學習資料文字';
      const content = document.createElement('div');
      content.className = 'studio-learning-content';
      content.textContent = material.content;
      details.append(summary, content);
      body.appendChild(details);
    }

    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'btn-secondary studio-learning-delete';
    deleteButton.textContent = '刪除';
    deleteButton.addEventListener('click', () => deleteStudyMaterial(material.id));

    card.append(body, deleteButton);
    container.appendChild(card);
  });
}

async function downloadStudyMaterial(materialId) {
  try {
    const storedFile = await getStudyMaterialFile(materialId);
    if (!storedFile || !storedFile.file) {
      throw new Error('找不到此學習資料的原始檔案，請確認是否在此瀏覽器匯入。');
    }
    const url = URL.createObjectURL(storedFile.file);
    const link = document.createElement('a');
    link.href = url;
    link.download = storedFile.fileName || '學習資料';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    console.error('Failed to download study material:', error);
    alert(`❌ 下載失敗：${error.message || '無法讀取學習資料檔案'}。`);
  }
}

function closeStudyMaterialViewer() {
  const modal = document.getElementById('study-material-viewer-modal');
  if (modal) modal.classList.remove('show');
  const content = document.getElementById('study-material-viewer-content');
  if (content) content.innerHTML = '';
  state.activeStudyMaterialViewerUrls.forEach(url => URL.revokeObjectURL(url));
  state.activeStudyMaterialViewerUrls = [];
}

async function openStudyMaterial(materialId) {
  closeStudyMaterialViewer();
  try {
    const storedFile = await getStudyMaterialFile(materialId);
    if (!storedFile || !storedFile.file) {
      throw new Error('找不到此學習資料的原始檔案，請確認是否在此瀏覽器匯入。');
    }

    const fileName = storedFile.fileName || '學習資料';
    const extension = fileName.split('.').pop().toLowerCase();
    const mimeType = storedFile.mimeType || storedFile.file.type || '';
    const imageTypes = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      bmp: 'image/bmp',
      avif: 'image/avif',
      svg: 'image/svg+xml'
    };
    const audioTypes = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4' };
    const videoTypes = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
    const isPdf = mimeType === 'application/pdf' || extension === 'pdf';
    const isImage = mimeType.startsWith('image/') || !!imageTypes[extension];
    const isText = mimeType.startsWith('text/') || ['txt', 'md', 'csv', 'json', 'log'].includes(extension);
    const audioType = mimeType.startsWith('audio/') ? mimeType : audioTypes[extension];
    const videoType = mimeType.startsWith('video/') ? mimeType : videoTypes[extension];
    const blobType = isPdf
      ? 'application/pdf'
      : isImage
        ? (mimeType.startsWith('image/') ? mimeType : imageTypes[extension])
        : audioType || videoType || mimeType;
    const viewerFile = storedFile.file.type === blobType
      ? storedFile.file
      : new Blob([storedFile.file], { type: blobType });
    const content = document.getElementById('study-material-viewer-content');
    const title = document.getElementById('study-material-viewer-title');
    const message = document.getElementById('study-material-viewer-message');
    const url = URL.createObjectURL(viewerFile);
    state.activeStudyMaterialViewerUrls.push(url);
    title.textContent = fileName;
    content.innerHTML = '';
    message.textContent = '';

    if (isPdf) {
      const frame = document.createElement('iframe');
      frame.className = 'study-material-viewer-frame';
      frame.src = `${url}#zoom=100&pagemode=none`;
      frame.title = fileName;
      content.appendChild(frame);
    } else if (isImage) {
      const image = document.createElement('img');
      image.className = 'study-material-viewer-image';
      image.src = url;
      image.alt = fileName;
      content.appendChild(image);
    } else if (isText) {
      const textUrl = URL.createObjectURL(new Blob([storedFile.file], { type: 'text/plain;charset=utf-8' }));
      state.activeStudyMaterialViewerUrls.push(textUrl);
      const frame = document.createElement('iframe');
      frame.className = 'study-material-viewer-frame';
      frame.sandbox = '';
      frame.src = textUrl;
      frame.title = fileName;
      content.appendChild(frame);
    } else if (audioType) {
      const audio = document.createElement('audio');
      audio.className = 'study-material-viewer-media';
      audio.controls = true;
      audio.src = url;
      content.appendChild(audio);
    } else if (videoType) {
      const video = document.createElement('video');
      video.className = 'study-material-viewer-media';
      video.controls = true;
      video.src = url;
      content.appendChild(video);
    } else {
      message.textContent = '此檔案格式無法由瀏覽器直接預覽，請下載後使用對應的應用程式開啟。';
    }

    const downloadButton = document.getElementById('study-material-viewer-download');
    downloadButton.onclick = () => downloadStudyMaterial(materialId);
    document.getElementById('study-material-viewer-modal').classList.add('show');
  } catch (error) {
    console.error('Failed to open study material:', error);
    alert(`❌ 無法開啟學習資料：${error.message || '瀏覽器無法預覽此檔案'}。`);
  }
}

async function deleteStudyMaterial(materialId) {
  const bank = getActiveBank();
  const material = (bank.studyMaterials || []).find(item => item.id === materialId);
  if (!material || !confirm(`確定要刪除學習資料「${material.title || '未命名學習資料'}」嗎？`)) return;

  const previousMaterials = bank.studyMaterials;
  let storedFile = null;
  try {
    storedFile = material.fileName ? await getStudyMaterialFile(materialId) : null;
    if (storedFile) await deleteStudyMaterialFiles([materialId]);
    bank.studyMaterials = previousMaterials.filter(item => item.id !== materialId);
    saveBanksToStorage();
  } catch (error) {
    bank.studyMaterials = previousMaterials;
    try {
      if (storedFile && !(await getStudyMaterialFile(materialId))) {
        await saveStudyMaterialFile(materialId, storedFile.file);
      }
    } catch (restoreError) {
      console.error('Failed to restore deleted study material file:', restoreError);
    }
    console.error('Failed to delete study material:', error);
    alert(`❌ 刪除失敗：${error.message || '瀏覽器儲存失敗'}。`);
    return;
  }
  renderStudyMaterials();
}

// Modal Handlers: Create & Edit
function openCreateQuestionModal() {
  state.studioSelectedPaperKey = null;
  renderStudioQuestions();
  document.getElementById('editor-modal-title').textContent = '➕ 手動新增題目';
  document.getElementById('editor-q-id').value = '';
  document.getElementById('editor-q-subject').value = 'AI 應用綜合試題';
  document.getElementById('editor-q-category').value = '自訂評鑑考點';
  document.getElementById('editor-q-stem').value = '';
  document.getElementById('editor-opt-a').value = '';
  document.getElementById('editor-opt-b').value = '';
  document.getElementById('editor-opt-c').value = '';
  document.getElementById('editor-opt-d').value = '';
  document.getElementById('editor-q-answer').value = 'A';
  document.getElementById('editor-q-difficulty').value = '中等';
  document.getElementById('editor-q-concept').value = '';

  document.getElementById('question-editor-modal').classList.add('show');
}

function openEditQuestionModal(qId) {
  const q = state.allQuestions.find(item => item.id === qId) ||
    state.allQuestions.flatMap(item => item.sub_questions || []).find(item => item.id === qId);
  if (!q) return;

  document.getElementById('editor-modal-title').textContent = `✏️ 編輯題目 #${q.number || ''} (${q.id})`;
  document.getElementById('editor-q-id').value = q.id;
  document.getElementById('editor-q-subject').value = q.subject || '人工智慧技術應用與規劃';
  document.getElementById('editor-q-category').value = q.analysis?.category || '核心技術';
  document.getElementById('editor-q-stem').value = q.sub_question || q.question || '';
  document.getElementById('editor-opt-a').value = q.options?.A || '';
  document.getElementById('editor-opt-b').value = q.options?.B || '';
  document.getElementById('editor-opt-c').value = q.options?.C || '';
  document.getElementById('editor-opt-d').value = q.options?.D || '';
  document.getElementById('editor-q-answer').value = q.answer || 'A';
  document.getElementById('editor-q-difficulty').value = q.analysis?.difficulty || '中等';
  document.getElementById('editor-q-concept').value = q.analysis?.core_concept || '';

  document.getElementById('question-editor-modal').classList.add('show');
}

function closeQuestionEditorModal() {
  document.getElementById('question-editor-modal').classList.remove('show');
}

function saveQuestionFromModal() {
  const qId = document.getElementById('editor-q-id').value.trim();
  const stem = document.getElementById('editor-q-stem').value.trim();
  const optA = document.getElementById('editor-opt-a').value.trim();
  const optB = document.getElementById('editor-opt-b').value.trim();
  const optC = document.getElementById('editor-opt-c').value.trim();
  const optD = document.getElementById('editor-opt-d').value.trim();
  const ans = document.getElementById('editor-q-answer').value;
  const subject = document.getElementById('editor-q-subject').value.trim() || '自訂題目';
  const category = document.getElementById('editor-q-category').value.trim() || '綜合技術';
  const difficulty = document.getElementById('editor-q-difficulty').value;
  const concept = document.getElementById('editor-q-concept').value.trim() || `本題考核【${category}】的核心觀念應用。`;

  if (!stem) {
    alert("請填寫題目敘述 (題幹)！");
    return;
  }
  if (!optA || !optB || !optC || !optD) {
    alert("請完整填寫選項 A、B、C、D 四個選項！");
    return;
  }

  const optionsObj = { A: optA, B: optB, C: optC, D: optD };
  const breakdownObj = {
    A: ans === 'A' ? `【正解】${optA}` : `【干擾項】${optA}`,
    B: ans === 'B' ? `【正解】${optB}` : `【干擾項】${optB}`,
    C: ans === 'C' ? `【正解】${optC}` : `【干擾項】${optC}`,
    D: ans === 'D' ? `【正解】${optD}` : `【干擾項】${optD}`
  };

  const analysisObj = {
    category: category,
    tags: [category, '自訂出題'],
    difficulty: difficulty,
    core_concept: concept,
    correct_answer: ans,
    correct_text: optionsObj[ans],
    option_breakdown: breakdownObj
  };

  if (qId && qId.startsWith('custom_')) {
    // Update existing custom question
    const targetIdx = state.customQuestions.findIndex(q => q.id === qId);
    if (targetIdx !== -1) {
      state.customQuestions[targetIdx] = {
        ...state.customQuestions[targetIdx],
        subject,
        question: stem,
        options: optionsObj,
        answer: ans,
        analysis: analysisObj
      };
    } else {
      const group = state.customQuestions.find(item =>
        Array.isArray(item.sub_questions) && item.sub_questions.some(subQuestion => subQuestion.id === qId)
      );
      if (group) {
        group.sub_questions = group.sub_questions.map(subQuestion => subQuestion.id === qId
          ? { ...subQuestion, subject, question: stem, sub_question: stem, options: optionsObj, answer: ans, analysis: analysisObj }
          : subQuestion
        );
        if (group.sub_questions[0].id === qId) {
          Object.assign(group, {
            subject,
            answer: ans,
            options: optionsObj,
            analysis: analysisObj
          });
        }
      }
    }
  } else if (qId) {
    // Edit existing official question
    state.editedQuestions[qId] = {
      subject,
      question: stem,
      options: optionsObj,
      answer: ans,
      analysis: analysisObj
    };
    localStorage.setItem('ai_game_edited_questions', JSON.stringify(state.editedQuestions));
  } else {
    // Create brand new custom question
    const newId = `custom_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const newQ = {
      id: newId,
      paper_id: 'custom',
      paper_title: '自訂出題題庫',
      year: '自訂',
      term: '題庫工坊',
      subject: subject,
      number: state.customQuestions.length + 1,
      answer: ans,
      question: stem,
      options: optionsObj,
      images: [],
      analysis: analysisObj
    };
    state.customQuestions.unshift(newQ);
  }

  saveActiveBankQuestions();
  state.allQuestions = getFullQuestionPool();
  if (qId) {
    syncMistakeHistoryExplanation(qId, state.activeBankId, analysisObj);
  }

  refreshQuestionBankViews();
  closeQuestionEditorModal();
  alert("💾 題目儲存成功！");
}

function deleteQuestion(qId) {
  if (!confirm(`確定要刪除題目 (${qId}) 嗎？`)) return;

  if (qId.startsWith('custom_') || qId.startsWith('py_') || qId.startsWith('copied_')) {
    state.customQuestions = state.customQuestions.filter(q => q.id !== qId);
  } else {
    if (!state.deletedQuestionIds) state.deletedQuestionIds = [];
    if (!state.deletedQuestionIds.includes(qId)) {
      state.deletedQuestionIds.push(qId);
    }
  }

  saveActiveBankQuestions();
  state.allQuestions = getFullQuestionPool();
  refreshQuestionBankViews();
}

function resetAllQuestions() {
  const bank = getActiveBank();
  if (!confirm(`⚠️ 確定要恢復題庫「${bank.name}」為初始狀態嗎？\n這將會清除您在此題庫新增的所有題目與修改記錄！`)) return;

  state.customQuestions = [];
  state.editedQuestions = {};
  state.deletedQuestionIds = [];
  saveActiveBankQuestions();

  state.allQuestions = getFullQuestionPool();
  refreshQuestionBankViews();
  alert(`題庫「${bank.name}」已重置完成！`);
}

function exportCustomQuestionsJson() {
  const bank = getActiveBank();
  exportBankJson(bank.id);
}

// --- 8.6 SMART FILE PARSER (PDF, TXT, MD, JSON) ---
function createImportPaperId() {
  return `import_paper_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function openUploadModal(importType = 'questions') {
  importType = importType === 'study_material' ? 'study_material' : 'questions';
  document.getElementById('paste-text-input').value = '';
  document.getElementById('file-upload-input').value = '';
  setImportParserStatus('');
  document.getElementById('parsed-preview-container').style.display = 'none';
  state.pendingParsedQuestions = [];
  state.pendingStudyMaterialFile = null;
  state.pendingImportSourceName = '手動貼上';
  state.pendingPaperId = createImportPaperId();
  state.pendingPaperMetadata = true;
  state.studioSelectedPaperKey = null;
  document.getElementById('import-content-type').value = importType;
  document.getElementById('import-paper-title-input').value =
    importType === 'study_material' ? '手動新增學習資料' : '手動匯入試卷';
  updateImportContentType();
  renderStudioQuestions();
  document.getElementById('upload-parser-modal').classList.add('show');
}

function updateImportContentType() {
  const importType = document.getElementById('import-content-type')?.value || 'questions';
  const isStudyMaterial = importType === 'study_material';
  const titleLabel = document.getElementById('import-content-title-label');
  const titleInput = document.getElementById('import-paper-title-input');
  const titleHelp = document.getElementById('import-content-title-help');
  const pasteLabel = document.getElementById('import-paste-label');
  const pasteGroup = document.getElementById('import-paste-group');
  const processButton = document.getElementById('import-process-button');
  const fileInput = document.getElementById('file-upload-input');
  const dropzoneText = document.getElementById('file-dropzone-text');
  const dropzoneSub = document.getElementById('file-dropzone-sub');
  if (titleInput && ['手動新增學習資料', '手動匯入試卷'].includes(titleInput.value)) {
    titleInput.value = isStudyMaterial ? '手動新增學習資料' : '手動匯入試卷';
  }
  if (titleLabel) titleLabel.textContent = isStudyMaterial ? '學習資料名稱' : '考卷名稱（匯入後用來分類題目）';
  if (titleInput) titleInput.placeholder = isStudyMaterial ? '例如：機器學習課程講義' : '例如：115 年第一次第三科';
  if (titleHelp) {
    titleHelp.textContent = isStudyMaterial
      ? '可直接保存原始檔案，系統不會讀取或擷取內容；也可自行修改資料名稱。'
      : 'PDF、TXT、Markdown 預設使用檔名；也可自行修改。JSON 題庫保留各題原有名稱。';
  }
  if (pasteLabel) pasteLabel.textContent = '或直接在此貼上試卷內容 / 題目文字：';
  if (pasteGroup) pasteGroup.style.display = isStudyMaterial ? 'none' : '';
  if (fileInput) fileInput.accept = isStudyMaterial ? '' : '.pdf,.txt,.json,.md';
  if (dropzoneText) dropzoneText.textContent = isStudyMaterial
    ? '選擇檔案或將檔案拖曳至此，原始檔案會直接保存'
    : '點擊選擇檔案，或將檔案拖曳至此';
  if (dropzoneSub) dropzoneSub.textContent = isStudyMaterial
    ? '學習資料支援任意檔案格式，不會讀取或擷取檔案內容'
    : '支援格式：PDF 試卷、TXT 純文字、Markdown、JSON 題庫';
  if (processButton) processButton.textContent = isStudyMaterial ? '檢查已選檔案' : '⚡ 開始智慧解析';

  state.pendingParsedQuestions = [];
  state.pendingStudyMaterialFile = null;
  const preview = document.getElementById('parsed-preview-container');
  if (preview) preview.style.display = 'none';
  const statusText = document.getElementById('parser-status-text');
  if (statusText) setImportParserStatus('');
}

function setImportParserStatus(message, isError = false) {
  const statusText = document.getElementById('parser-status-text');
  statusText.textContent = message;
  statusText.style.color = isError ? '#fca5a5' : 'var(--accent-cyan)';
}

function closeUploadModal() {
  document.getElementById('upload-parser-modal').classList.remove('show');
}

function setupDropzone() {
  const dropzone = document.getElementById('file-dropzone');
  if (!dropzone) return;

  ['dragenter', 'dragover'].forEach(eventName => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('dragover');
    }, false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('dragover');
    }, false);
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.remove('dragover');
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      handleFileSelected(files[0]);
    }
  });
}

async function handleFileSelected(file) {
  if (!file) return;

  state.pendingParsedQuestions = [];
  state.pendingStudyMaterialFile = null;
  state.pendingPdfPageImages = [];
  state.pendingPdfImageWarningCount = 0;
  state.pendingPdfImageTimeoutCount = 0;
  state.pendingPdfImageTimeoutPlacementCount = 0;
  state.pendingPdfImageSizeSkipCount = 0;
  state.pendingPdfImageLimitCount = 0;
  document.getElementById('parsed-preview-container').style.display = 'none';
  const fileName = file.name.toLowerCase();
  state.pendingImportSourceName = file.name;
  const paperTitleInput = document.getElementById('import-paper-title-input');
  const isStudyMaterial = document.getElementById('import-content-type')?.value === 'study_material';
  const statusText = document.getElementById('parser-status-text');
  statusText.style.color = 'var(--accent-cyan)';
  statusText.textContent = isStudyMaterial
    ? `檔案「${file.name}」已選取，未讀取檔案內容。`
    : `檔案「${file.name}」載入中...`;
  state.pendingPaperMetadata = isStudyMaterial || !fileName.endsWith('.json');
  state.pendingPaperId = state.pendingPaperMetadata ? createImportPaperId() : null;
  if (paperTitleInput) {
    paperTitleInput.value = state.pendingPaperMetadata
      ? file.name.replace(/\.[^.]+$/, '')
      : '';
  }

  if (isStudyMaterial) {
    state.pendingStudyMaterialFile = file;
    renderParsedPreview();
    statusText.textContent = `✔️ 已選取「${file.name}」，檔案內容未讀取。`;
    return;
  }

  try {
    // 1. JSON File
    if (fileName.endsWith('.json')) {
      if (document.getElementById('import-content-type')?.value === 'study_material') {
        statusText.textContent = '❌ JSON 題庫檔僅能以「試題」類型匯入。';
        return;
      }
      const text = await file.text();
      const parsedData = JSON.parse(text);
      let list = [];
      if (Array.isArray(parsedData)) {
        list = parsedData;
      } else if (parsedData && Array.isArray(parsedData.questions)) {
        list = parsedData.questions;
      }
      if (list.length > 0) {
        state.pendingParsedQuestions = normalizeParsedQuestions(list);
        renderParsedPreview();
        statusText.textContent = `✔️ 成功讀取 JSON 題庫，辨識出 ${state.pendingParsedQuestions.length} 道題目！`;
        return;
      }
    }

    // 2. High-Precision Layout-Aware PDF Parsing (Using Local PDF.js)
    if (fileName.endsWith('.pdf')) {
      if (!window.pdfjsLib) {
        statusText.textContent = "❌ 本地 PDF.js 引擎未就緒，請嘗試以純文字模式匯入。";
        return;
      }
      statusText.textContent = `正在初始化 PDF 解析引擎...`;

      const arrayBuffer = await file.arrayBuffer();
      state.pendingPdfPageImages = [];
      const fullText = await extractFullTextFromPdfBuffer(arrayBuffer, (page, total, phase) => {
        statusText.textContent = phase === 'images'
          ? `正在擷取 PDF 圖片 (${page}/${total} 頁)...`
          : `正在解析 PDF 文字 (${page}/${total} 頁)...`;
      }, { captureImages: document.getElementById('import-content-type')?.value !== 'study_material' });

      document.getElementById('paste-text-input').value = fullText;
      parseCurrentInput();
      const parseStatus = statusText.textContent;
      const warnings = [];
      if (state.pendingPdfImageWarningCount > 0) {
        const imageWarnings = [];
        if (state.pendingPdfImageTimeoutCount > 0) {
          const placements = state.pendingPdfImageTimeoutPlacementCount > state.pendingPdfImageTimeoutCount
            ? `（共 ${state.pendingPdfImageTimeoutPlacementCount} 次放置）`
            : '';
          imageWarnings.push(`${state.pendingPdfImageTimeoutCount} 個圖片物件逾時${placements}`);
        }
        if (state.pendingPdfImageSizeSkipCount > 0) {
          imageWarnings.push(`${state.pendingPdfImageSizeSkipCount} 張附圖超過尺寸上限`);
        }
        if (state.pendingPdfImageLimitCount > 0) {
          imageWarnings.push(`${state.pendingPdfImageLimitCount} 頁或批次達到圖片擷取上限`);
        }
        warnings.push(imageWarnings.join('；') || `${state.pendingPdfImageWarningCount} 項附圖略過`);
      }
      if (warnings.length > 0) {
        statusText.textContent = `${parseStatus} ⚠️ ${warnings.join('；')}。`;
      }
      return;
    }

    // 3. Plain Text / Markdown
    const text = await file.text();
    document.getElementById('paste-text-input').value = text;
    parseCurrentInput();

  } catch (err) {
    console.error("File parse error:", err);
    statusText.textContent = `❌ 讀取失敗：${err.message}`;
  }
}

// ==========================================
// --- High-Fidelity PDF & Smart Question Parser ---
// ==========================================

// Layout-Aware PDF Text Extractor using Y-Clustering & Dynamic Header/Footer Boundary Filtering
async function extractTextFromPdfPage(page) {
  const viewport = page.getViewport({ scale: 1.0 });
  const pageHeight = viewport ? viewport.height : 842;
  const topHeaderThreshold = pageHeight * 0.80; // Capture table headers at y=715~737
  const bottomFooterThreshold = pageHeight * 0.05;

  const textContent = await page.getTextContent({ disableNormalization: true });
  const items = textContent.items;
  if (!items || items.length === 0) {
    return { text: '', lines: [], questionLines: [], questionRangeLines: [] };
  }

  const validItems = items.filter(it => it.str && it.str.trim().length > 0);
  if (validItems.length === 0) {
    return { text: '', lines: [], questionLines: [], questionRangeLines: [] };
  }

  // Sort items roughly top-to-bottom
  validItems.sort((a, b) => {
    const yA = a.transform ? a.transform[5] : 0;
    const yB = b.transform ? b.transform[5] : 0;
    return yB - yA;
  });

  // Cluster items into lines using Y-clustering (threshold = 9.5px to bridge font baseline differences)
  const lineGroups = [];
  for (const item of validItems) {
    const y = item.transform ? item.transform[5] : 0;
    let matchedGroup = null;
    for (const group of lineGroups) {
      if (Math.abs(group.avgY - y) <= 9.5) {
        matchedGroup = group;
        break;
      }
    }
    if (matchedGroup) {
      matchedGroup.items.push(item);
      matchedGroup.avgY = (matchedGroup.avgY * (matchedGroup.items.length - 1) + y) / matchedGroup.items.length;
    } else {
      lineGroups.push({ avgY: y, items: [item] });
    }
  }

  // Sort lines top to bottom
  lineGroups.sort((a, b) => b.avgY - a.avgY);

  const lines = [];
  const positionedLines = [];
  const questionLines = [];
  const questionRangeLines = [];
  const fontSizes = [];
  for (const group of lineGroups) {
    // Sort items left to right
    group.items.sort((a, b) => {
      const xA = a.transform ? a.transform[4] : 0;
      const xB = b.transform ? b.transform[4] : 0;
      return xA - xB;
    });

    const sample = group.items.map(it => it.str).join('').replace(/\s+/g, '');

    // Always filter table header lines anywhere on page
    if (/^(?:答案題目|題目答案|答案題號|題號答案)$/i.test(sample)) {
      continue;
    }

    // Dynamic Filter for Running Headers (top ~20%) and Footers (bottom ~5%)
    if (group.avgY > topHeaderThreshold || group.avgY < bottomFooterThreshold) {
      if (/年.*(?:鑑定|試題|考試|試卷|科|學年度)|第一科|第二科|第三科|第四科|考試日期|試題公告|第\s*[\d\s]+\s*頁|共\s*[\d\s]+\s*頁|page\s*[\d\s]+|《以下空白》|准考證|試題代碼|注意事項/i.test(sample)) {
        continue;
      }
    }

    let lineStr = '';
    let lastRight = null;
    for (const it of group.items) {
      if (it.transform) {
        const fontHeight = Math.hypot(it.transform[2], it.transform[3]) || Math.hypot(it.transform[0], it.transform[1]);
        if (Number.isFinite(fontHeight) && fontHeight >= 6 && fontHeight <= 36) {
          fontSizes.push(fontHeight);
        }
      }
      const left = it.transform ? it.transform[4] : 0;
      const width = it.width || 0;
      if (lastRight !== null && left > lastRight + 2) {
        const lastChar = lineStr.slice(-1);
        const firstChar = it.str.charAt(0);
        const isChinese = /[\u4e00-\u9fa5]/.test(lastChar) && /[\u4e00-\u9fa5]/.test(firstChar);
        if (!isChinese && !lineStr.endsWith(' ')) {
          lineStr += ' ';
        }
      }
      lineStr += it.str;
      lastRight = left + width;
    }
    const trimmed = lineStr.trim();
    if (trimmed) {
      lines.push(trimmed);
      positionedLines.push({ text: trimmed, y: group.avgY });
      const questionNumber = getQuestionNumberFromLine(trimmed);
      if (questionNumber !== null) questionLines.push({ number: questionNumber, y: group.avgY });
      for (const range of detectQuestionRangesInLine(trimmed)) {
        questionRangeLines.push({ ...range, y: group.avgY });
      }
    }
  }

  let bodyFontSize = 12;
  if (fontSizes.length > 0) {
    fontSizes.sort((a, b) => a - b);
    bodyFontSize = fontSizes[Math.floor(fontSizes.length / 2)];
  }

  return { text: lines.join('\n'), lines: positionedLines, questionLines, questionRangeLines, bodyFontSize };
}

function getQuestionNumberFromLine(line) {
  const normalizedLine = line.normalize('NFKC');
  const officialMatch = normalizedLine.match(/^\s*[A-D]\s*(\d+)[\.、\s\-:：]+/i);
  const standardMatch = normalizedLine.match(
    /^\s*(?:Q\s*(\d+)(?=\s|$|[\.、\-:：])|第\s*(\d+)\s*題|(\d+)\s*題|[\(（\[【]\s*(\d+)\s*[\)）\]】](?=\s|$|[\.、\-:：])|(\d+)\s*[\.、\-:：])/i
  );
  const numberText = (officialMatch || [])[1] ||
    (standardMatch || []).slice(1).find(value => value !== undefined);
  const number = Number(numberText);
  return Number.isInteger(number) && number > 0 && number <= 200 ? number : null;
}

function detectQuestionNumbersInText(text) {
  const numbers = new Set();
  for (const line of text.split(/\r?\n/)) {
    const number = getQuestionNumberFromLine(line);
    if (number !== null) numbers.add(number);
  }
  return [...numbers];
}

function detectQuestionRangesInLine(line) {
  const ranges = [];
  const pattern = /(?:第|回答)?\s*(\d+)\s*[-~～至到]\s*(\d+)\s*題/gi;
  for (const match of line.matchAll(pattern)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start > 0 && end >= start && end <= 200) ranges.push({ start, end });
  }
  return ranges;
}

function detectQuestionRangesInText(text) {
  return text.split(/\r?\n/).flatMap(detectQuestionRangesInLine);
}

function multiplyPdfTransforms(left, right) {
  return [
    left[0] * right[0] + left[2] * right[1],
    left[1] * right[0] + left[3] * right[1],
    left[0] * right[2] + left[2] * right[3],
    left[1] * right[2] + left[3] * right[3],
    left[0] * right[4] + left[2] * right[5] + left[4],
    left[1] * right[4] + left[3] * right[5] + left[5]
  ];
}

function getPdfImagePosition(transform) {
  const corners = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1]
  ].map(([x, y]) => ({
    x: transform[0] * x + transform[2] * y + transform[4],
    y: transform[1] * x + transform[3] * y + transform[5]
  }));
  const xs = corners.map(point => point.x);
  const ys = corners.map(point => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    x: (minX + maxX) / 2,
    leftX: minX,
    rightX: maxX,
    y: (minY + maxY) / 2,
    topY: maxY,
    bottomY: minY,
    width: maxX - minX,
    height: maxY - minY
  };
}

function sortPdfImagePlacements(placements) {
  if (!Array.isArray(placements) || placements.length <= 1) {
    return Array.isArray(placements) ? placements.slice() : [];
  }
  const sortedByTop = placements
    .map((item, order) => {
      const topY = Number.isFinite(item.topY) ? item.topY : (Number.isFinite(item.y) ? item.y : 0);
      const bottomY = Number.isFinite(item.bottomY) ? item.bottomY : topY;
      const centerY = Number.isFinite(item.y) ? item.y : (topY + bottomY) / 2;
      const leftX = Number.isFinite(item.leftX) ? item.leftX : (Number.isFinite(item.x) ? item.x : 0);
      const centerX = Number.isFinite(item.x) ? item.x : leftX;
      return { item, order, topY, bottomY, centerY, leftX, centerX };
    })
    .sort((left, right) =>
      (right.topY - left.topY) ||
      (right.centerY - left.centerY) ||
      (left.leftX - right.leftX) ||
      (left.centerX - right.centerX) ||
      (left.order - right.order)
    );

  const rows = [];
  for (const entry of sortedByTop) {
    let matchedRow = null;
    for (const row of rows) {
      const overlapY = Math.min(row.topY, entry.topY) - Math.max(row.bottomY, entry.bottomY);
      const minHeight = Math.min(
        Math.max(1, row.topY - row.bottomY),
        Math.max(1, entry.topY - entry.bottomY)
      );
      const sameVisualRow = overlapY > minHeight * 0.25 || Math.abs(row.centerY - entry.centerY) <= 10;
      if (sameVisualRow) {
        matchedRow = row;
        break;
      }
    }
    if (matchedRow) {
      matchedRow.entries.push(entry);
      matchedRow.topY = Math.max(matchedRow.topY, entry.topY);
      matchedRow.bottomY = Math.min(matchedRow.bottomY, entry.bottomY);
      matchedRow.centerY = (matchedRow.topY + matchedRow.bottomY) / 2;
    } else {
      rows.push({
        topY: entry.topY,
        bottomY: entry.bottomY,
        centerY: entry.centerY,
        entries: [entry]
      });
    }
  }

  rows.sort((left, right) => (right.topY - left.topY) || (right.centerY - left.centerY));
  return rows.flatMap(row =>
    row.entries
      .sort((left, right) =>
        (left.leftX - right.leftX) ||
        (left.centerX - right.centerX) ||
        (right.topY - left.topY) ||
        (left.order - right.order)
      )
      .map(entry => entry.item)
  );
}

function insertPdfImagePlaceholders(pageText, lines, images, pageNumber) {
  if (!images.length) return pageText;
  const lineOffsets = [];
  let offset = 0;
  lines.forEach(line => {
    lineOffsets.push(offset);
    offset += line.text.length + 1;
  });
  const insertions = new Map();
  images.forEach((image, imageIndex) => {
    (image.placements || []).forEach((placement, placementIndex) => {
      const placementY = Number.isFinite(placement.y) ? placement.y : placement.topY;
      const lineIndex = lines.findIndex(line => (line.y + 5) < placementY);
      const insertionIndex = lineIndex < 0
        ? pageText.length
        : lineOffsets[lineIndex];
      const token = placement.token || `[[PDF_IMAGE:${pageNumber}:${imageIndex}:${placementIndex}]]`;
      if (!insertions.has(insertionIndex)) insertions.set(insertionIndex, []);
      insertions.get(insertionIndex).push({
        token,
        x: placement.x,
        leftX: placement.leftX,
        rightX: placement.rightX,
        y: placement.y,
        topY: placement.topY,
        bottomY: placement.bottomY
      });
    });
  });
  return [...insertions.entries()]
    .sort((left, right) => right[0] - left[0])
    .reduce((text, [index, markers]) => {
      const markerText = sortPdfImagePlacements(markers)
        .map(marker => marker.token)
        .join('\n');
      const prefix = index > 0 && text[index - 1] !== '\n' ? '\n' : '';
      const suffix = index < text.length && text[index] !== '\n' ? '\n' : '';
      return `${text.slice(0, index)}${prefix}${markerText}${suffix}${text.slice(index)}`;
    }, pageText);
}

function getImageQuestionAssociation(imageY, questionLines, questionRangeLines, previousQuestionNumber) {
  const precedingQuestions = questionLines.filter(line => line.y >= imageY);
  precedingQuestions.sort((a, b) => Math.abs(a.y - imageY) - Math.abs(b.y - imageY));
  if (precedingQuestions.length > 0) {
    return { questionNumbers: [precedingQuestions[0].number], questionRanges: [] };
  }

  const precedingRanges = questionRangeLines.filter(range => range.y >= imageY);
  precedingRanges.sort((a, b) => Math.abs(a.y - imageY) - Math.abs(b.y - imageY));
  if (precedingRanges.length > 0) {
    const { start, end } = precedingRanges[0];
    return { questionNumbers: [], questionRanges: [{ start, end }] };
  }

  if (Number.isInteger(previousQuestionNumber) && previousQuestionNumber > 0) {
    return { questionNumbers: [previousQuestionNumber], questionRanges: [] };
  }
  return { questionNumbers: [], questionRanges: [] };
}

const MAX_PDF_IMAGE_DIMENSION = 2048;
const MAX_PDF_IMAGE_PIXELS = 4194304;
const MAX_PDF_IMAGE_SOURCE_PIXELS = 16777216;
const MAX_PDF_IMAGES_PER_PAGE = 12;
const MAX_PDF_IMAGES_PER_FILE = 60;
const PDF_IMAGE_CONCURRENCY = 3;
const PDF_IMAGE_OBJECT_TIMEOUT_MS = 3000;

function canvasToPngDataUrl(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) {
        reject(new Error('PDF 圖片 PNG 編碼失敗。'));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error || new Error('無法讀取 PDF 圖片資料。'));
      reader.onload = () => {
        if (typeof reader.result !== 'string') {
          reject(new Error('PDF 圖片資料格式無效。'));
          return;
        }
        resolve(reader.result);
      };
      reader.readAsDataURL(blob);
    }, 'image/png');
  });
}

async function pdfImageToDataUrl(image) {
  const width = image.width;
  const height = image.height;
  if (!width || !height) return { dataUrl: null, skipped: false };

  const pixelCount = width * height;
  if (pixelCount > MAX_PDF_IMAGE_SOURCE_PIXELS) {
    return { dataUrl: null, skipped: true, skipReason: 'size-limit' };
  }
  const bitmap = image.bitmap || image;
  const canScaleBitmap = typeof bitmap.close === 'function' ||
    bitmap instanceof HTMLImageElement ||
    bitmap instanceof HTMLCanvasElement;
  if (!canScaleBitmap && pixelCount > MAX_PDF_IMAGE_PIXELS) {
    return { dataUrl: null, skipped: true, skipReason: 'size-limit' };
  }
  const scale = Math.min(
    1,
    MAX_PDF_IMAGE_DIMENSION / Math.max(width, height),
    Math.sqrt(MAX_PDF_IMAGE_PIXELS / pixelCount)
  );
  const outputWidth = Math.max(1, Math.floor(width * scale));
  const outputHeight = Math.max(1, Math.floor(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = outputWidth;
  canvas.height = outputHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('無法建立 PDF 圖片擷取畫布。');

  if (canScaleBitmap) {
    context.drawImage(bitmap, 0, 0, outputWidth, outputHeight);
    return { dataUrl: await canvasToPngDataUrl(canvas), skipped: false };
  }

  const data = image.data;
  if (!data || !ArrayBuffer.isView(data)) return { dataUrl: null, skipped: false };
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  if (data.length === pixelCount * 4) {
    rgba.set(data);
  } else if (data.length === pixelCount * 3) {
    for (let source = 0, target = 0; source < data.length; source += 3, target += 4) {
      rgba[target] = data[source];
      rgba[target + 1] = data[source + 1];
      rgba[target + 2] = data[source + 2];
      rgba[target + 3] = 255;
    }
  } else if (data.length === pixelCount) {
    for (let source = 0, target = 0; source < data.length; source++, target += 4) {
      rgba[target] = data[source];
      rgba[target + 1] = data[source];
      rgba[target + 2] = data[source];
      rgba[target + 3] = 255;
    }
  } else {
    return { dataUrl: null, skipped: false };
  }

  if (scale < 1) {
    const sourceCanvas = document.createElement('canvas');
    sourceCanvas.width = width;
    sourceCanvas.height = height;
    const sourceContext = sourceCanvas.getContext('2d');
    if (!sourceContext) throw new Error('無法建立 PDF 圖片來源畫布。');
    sourceContext.putImageData(new ImageData(rgba, width, height), 0, 0);
    context.drawImage(sourceCanvas, 0, 0, outputWidth, outputHeight);
  } else {
    context.putImageData(new ImageData(rgba, width, height), 0, 0);
  }
  return { dataUrl: await canvasToPngDataUrl(canvas), skipped: false };
}

function getPdfPageObject(page, objectId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutId = setTimeout(() => {
      settled = true;
      const error = new Error(`等待 PDF 圖片物件逾時：${objectId}`);
      error.name = 'PdfImageObjectTimeoutError';
      reject(error);
    }, PDF_IMAGE_OBJECT_TIMEOUT_MS);
    const resolveOnce = object => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve(object);
    };
    try {
      const object = page.objs.get(objectId, resolveOnce);
      if (object !== null && object !== undefined) resolveOnce(object);
    } catch (error) {
      if (!settled) {
        settled = true;
        clearTimeout(timeoutId);
        reject(error);
      }
    }
  });
}

async function extractPdfImagesFromPage(
  page,
  operatorList,
  imageLimit = MAX_PDF_IMAGES_PER_PAGE,
  questionLines = [],
  questionRangeLines = [],
  previousQuestionNumber = null,
  timedOutImageObjectIds = new Set(),
  pageNumber = page.pageNumber || 1,
  bodyFontSize = 12
) {
  const imageTasks = [];
  const imageTaskById = new Map();
  let cachedTimeoutSkipCount = 0;
  let limitReached = false;
  const ops = window.pdfjsLib.OPS;
  let transform = [1, 0, 0, 1, 0, 0];
  const transformStack = [];
  const imageXObjectOps = new Set([
    ops.paintImageXObject,
    ops.paintImageXObjectRepeat
  ]);
  const inlineImageOps = new Set([
    ops.paintInlineImageXObject,
    ops.paintInlineImageXObjectGroup
  ]);

  for (let index = 0; index < operatorList.fnArray.length; index++) {
    const operation = operatorList.fnArray[index];
    const args = operatorList.argsArray[index];
    if (operation === ops.save) {
      transformStack.push(transform);
      transform = transform.slice();
      continue;
    }
    if (operation === ops.restore) {
      transform = transformStack.pop() || transform;
      continue;
    }
    if (ops.paintFormXObjectBegin !== undefined && operation === ops.paintFormXObjectBegin) {
      transformStack.push(transform);
      transform = transform.slice();
      if (args && Array.isArray(args[0]) && args[0].length >= 6) {
        transform = multiplyPdfTransforms(transform, args[0]);
      }
      continue;
    }
    if (ops.paintFormXObjectEnd !== undefined && operation === ops.paintFormXObjectEnd) {
      transform = transformStack.pop() || transform;
      continue;
    }
    if (operation === ops.transform && args && args.length >= 6) {
      transform = multiplyPdfTransforms(transform, args);
      continue;
    }
    if (imageXObjectOps.has(operation)) {
      const objectId = args && args[0];
      if (typeof objectId !== 'string') continue;
      if (timedOutImageObjectIds.has(objectId)) {
        cachedTimeoutSkipCount++;
        continue;
      }
      const position = getPdfImagePosition(transform);
      const association = getImageQuestionAssociation(
        position.y,
        questionLines,
        questionRangeLines,
        previousQuestionNumber
      );
      if (imageTaskById.has(objectId)) {
        const existingTask = imageTaskById.get(objectId);
        association.questionNumbers.forEach(number => existingTask.questionNumbers.add(number));
        association.questionRanges.forEach(range =>
          existingTask.questionRanges.set(`${range.start}-${range.end}`, range)
        );
        existingTask.placements.push({ ...position, ...association });
        continue;
      }
      if (imageTasks.length >= imageLimit) {
        limitReached = true;
        break;
      }
      const task = {
        objectId,
        questionNumbers: new Set(association.questionNumbers),
        questionRanges: new Map(association.questionRanges.map(range => [
          `${range.start}-${range.end}`,
          range
        ])),
        placements: [{ ...position, ...association }]
      };
      imageTaskById.set(objectId, task);
      imageTasks.push(task);
    } else if (inlineImageOps.has(operation) && args && args[0]) {
      if (imageTasks.length >= imageLimit) {
        limitReached = true;
        break;
      }
      const position = getPdfImagePosition(transform);
      const association = getImageQuestionAssociation(
        position.y,
        questionLines,
        questionRangeLines,
        previousQuestionNumber
      );
      imageTasks.push({
        image: args[0],
        questionNumbers: new Set(association.questionNumbers),
        questionRanges: new Map(association.questionRanges.map(range => [
          `${range.start}-${range.end}`,
          range
        ])),
        placements: [{ ...position, ...association }]
      });
    }
  }
  imageTasks.forEach(task => {
    task.placements = sortPdfImagePlacements(task.placements);
  });
  const orderedImageTasks = sortPdfImagePlacements(
    imageTasks.map(task => ({
      ...(task.placements[0] || {}),
      task
    }))
  ).map(entry => entry.task);
  const images = [];
  let skippedCount = cachedTimeoutSkipCount;
  const skippedByReason = { timeout: cachedTimeoutSkipCount, size: 0 };
  for (let start = 0; start < orderedImageTasks.length; start += PDF_IMAGE_CONCURRENCY) {
    const batch = orderedImageTasks.slice(start, start + PDF_IMAGE_CONCURRENCY);
    const results = await Promise.all(batch.map(async task => {
      let image = task.image;
      if (task.objectId) {
        try {
          image = await getPdfPageObject(page, task.objectId);
        } catch (error) {
          if (error.name !== 'PdfImageObjectTimeoutError') throw error;
          timedOutImageObjectIds.add(task.objectId);
          return { dataUrl: null, skipped: true, skipReason: 'timeout' };
        }
      }
      return await pdfImageToDataUrl(image);
    }));
    results.forEach((result, index) => {
      if (result.dataUrl) {
        const task = batch[index];
        images.push({
          dataUrl: result.dataUrl,
          questionNumbers: [...task.questionNumbers],
          questionRanges: [...task.questionRanges.values()],
          placements: task.placements.map((placement, placementIndex) => ({
            ...placement,
            pdfWidth: placement.width,
            pdfHeight: placement.height,
            pdfFontSize: bodyFontSize,
            token: `[[PDF_IMAGE:${pageNumber}:${start + index}:${placementIndex}]]`
          }))
        });
      }
      if (result.skipped) {
        skippedCount++;
        if (result.skipReason === 'timeout') skippedByReason.timeout++;
        if (result.skipReason === 'size-limit') skippedByReason.size++;
      }
    });
    if (start + PDF_IMAGE_CONCURRENCY < orderedImageTasks.length) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  return {
    images,
    skippedCount,
    skippedByReason,
    processedCount: orderedImageTasks.length,
    limitReached
  };
}

async function extractFullTextFromPdfBuffer(arrayBuffer, onProgress, { captureImages = false } = {}) {
  if (!window.pdfjsLib) {
    throw new Error("本地 PDF.js 模組未就緒，請檢查 vendor/pdf.min.js");
  }

  // If pdf.worker.min.js is preloaded via script tag (globalThis.pdfjsWorker exists),
  // disable external workerSrc to prevent file:/// cross-origin security block!
  if (window.pdfjsWorker && window.pdfjsWorker.WorkerMessageHandler) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '';
  } else {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  }

  const loadingTask = window.pdfjsLib.getDocument({
    data: arrayBuffer,
    cMapPacked: true
  });
  const pdf = await loadingTask.promise;
  const numPages = pdf.numPages;
  let fullText = '';
  let previousQuestionNumber = null;
  const pageImages = [];
  let imageWarningCount = 0;
  let imageTimeoutCount = 0;
  let imageSizeSkipCount = 0;
  let imageLimitSkipCount = 0;
  let processedImageCount = 0;
  const timedOutImageObjectIds = new Set();

  try {
    for (let i = 1; i <= numPages; i++) {
      let page;
      try {
        if (onProgress) onProgress(i, numPages, 'text');
        page = await pdf.getPage(i);
        const pageContent = await extractTextFromPdfPage(page);
        const previousQuestionNumberForImages = previousQuestionNumber;
        if (pageContent.questionLines.length > 0) {
          previousQuestionNumber = pageContent.questionLines[pageContent.questionLines.length - 1].number;
        }
        let pageText = pageContent.text;
        const pageImagesFound = [];
        if (captureImages) {
          const questionNumbers = detectQuestionNumbersInText(pageText);
          const questionRanges = detectQuestionRangesInText(pageText);
          if (questionNumbers.length > 0 || questionRanges.length > 0) {
            if (processedImageCount >= MAX_PDF_IMAGES_PER_FILE) {
              imageWarningCount++;
              imageLimitSkipCount++;
            } else {
              if (onProgress) onProgress(i, numPages, 'images');
              await new Promise(resolve => setTimeout(resolve, 0));
              const pageOperatorList = await page.getOperatorList();
              const remainingLimit = MAX_PDF_IMAGES_PER_FILE - processedImageCount;
              const result = await extractPdfImagesFromPage(
                page,
                pageOperatorList,
                Math.min(MAX_PDF_IMAGES_PER_PAGE, remainingLimit),
                pageContent.questionLines,
                pageContent.questionRangeLines,
                previousQuestionNumberForImages,
                timedOutImageObjectIds,
                i,
                pageContent.bodyFontSize
              );
              processedImageCount += result.processedCount;
              imageWarningCount += result.skippedCount + (result.limitReached ? 1 : 0);
              imageTimeoutCount += result.skippedByReason.timeout;
              imageSizeSkipCount += result.skippedByReason.size;
              if (result.limitReached) imageLimitSkipCount++;
              if (result.images.length > 0) {
                pageImagesFound.push(...result.images);
                pageImages.push({
                  page: i,
                  questionNumbers,
                  questionRanges,
                  images: result.images
                });
              }
            }
          }
        }
        pageText = insertPdfImagePlaceholders(pageText, pageContent.lines, pageImagesFound, i);
        fullText += '\n\n' + pageText;
      } finally {
        if (page) page.cleanup();
      }
    }
  } finally {
    await pdf.destroy();
  }
  state.pendingPdfPageImages = pageImages;
  state.pendingPdfImageWarningCount = imageWarningCount;
  state.pendingPdfImageTimeoutCount = timedOutImageObjectIds.size;
  state.pendingPdfImageTimeoutPlacementCount = imageTimeoutCount;
  state.pendingPdfImageSizeSkipCount = imageSizeSkipCount;
  state.pendingPdfImageLimitCount = imageLimitSkipCount;

  // Multi-pass Text Normalization:
  // 1. Remove unwanted whitespace between Chinese characters
  fullText = fullText.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2');
  fullText = fullText.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2');

  // 2. Normalize full-width letters & numbers
  fullText = fullText.replace(/[Ａ-Ｚａ-ｚ０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0));

  // 3. Normalize brackets
  fullText = fullText.replace(/（/g, '(').replace(/）/g, ')');
  fullText = fullText.replace(/【/g, '[').replace(/】/g, ']');

  // Extra guard against leftover table headers
  fullText = fullText.replace(/\n\s*(?:答案\s*題目|題目\s*答案)\s*\n/gi, '\n');

  return fullText.trim();
}

// Extract scenario/context block for question groups (題組題)
function extractScenarioFromBlockTail(block, nextQNum) {
  let targetRange = null;
  let promptStart = -1;
  const rangePattern = /(?:第|回答)?\s*(\d+)\s*[-~～至到]\s*(\d+)\s*題/i;
  const rangeMatches = [...block.matchAll(new RegExp(rangePattern.source, 'gi'))];

  for (const match of rangeMatches) {
    const startQ = Number(match[1]);
    const endQ = Number(match[2]);
    if (startQ && endQ && startQ >= nextQNum) {
      targetRange = { startQ, endQ };
      promptStart = match.index;
      break;
    }
  }

  if (promptStart !== -1 && targetRange) {
    let scenarioStart = block.lastIndexOf('\n', promptStart) + 1;
    let cleanBlock = block.slice(0, scenarioStart).trim();
    const beforePrompt = block.slice(0, promptStart);
    const optionDMatches = [...beforePrompt.matchAll(/(?:^|[\s;；])([\(（\[【]D[\)）\]】]|D[\.、])/gi)];
    const optionDMatch = optionDMatches[optionDMatches.length - 1];

    if (optionDMatch) {
      const markerStart = optionDMatch.index + optionDMatch[0].indexOf(optionDMatch[1]);
      const markerEnd = markerStart + optionDMatch[1].length;
      const precedingOptions = beforePrompt.slice(0, markerStart);
      const hasPreviousChoices = ['A', 'B', 'C'].every(letter =>
        new RegExp(`(?:^|[\\s;；])(?:[\\(（\\[【]${letter}[\\)）\\]】]|${letter}[\\.、])`, 'i').test(precedingOptions)
      );
      const optionBody = beforePrompt.slice(markerEnd);
      const contextCue = /(?:下圖|如圖|下列|以下|請根據|根據|依據|閱讀下列|觀察下列|情境(?:如下|說明)|背景(?:資料|如下)|資料如下|程式(?:碼)?如下|某公司|某機構|某研究|有一(?:家|個)|(?:^|\n)\s*(?:某[^\n。]{0,24}(?:團隊|公司|機構|企業|研究人員|研究者)|使用[^\n。]{0,80}(?:資料集|模型|系統|程式|資料)|採用[^\n。]{0,80}(?:資料集|模型|系統|程式|資料)|研究人員(?:收集|發現|希望|欲|將|進行)|研究者(?:收集|發現|希望|欲|將|進行)|在[^\n。]{0,80}(?:研究|情境|過程|應用|任務|資料集)|於[^\n。]{0,80}(?:研究|情境|過程|應用|任務|資料集)|假設[^\n。]{0,40}(?:資料集|模型|系統|情境))|(?:^|\n)\s*[A-Z][A-Za-z0-9.+-]{1,}\s*(?:是|為|在|於|is\b|was\b|are\b|has\b))/i.exec(optionBody);
      const groupPromptCue = /(?:請|試)?\s*(?:回答|作答)\s*(?:下列|以下)?\s*(?:第\s*)?$/i.exec(optionBody);
      const paragraphCue = /\n[ \t]*\n+/.exec(optionBody);
      const boundaryCue = [contextCue, groupPromptCue, paragraphCue]
        .filter(Boolean)
        .sort((left, right) => left.index - right.index)[0];
      if (hasPreviousChoices && boundaryCue) {
        const answerText = optionBody.slice(0, boundaryCue.index).trim();
        const cueOffset = markerEnd + boundaryCue.index;
        scenarioStart = cueOffset;
        cleanBlock = `${beforePrompt.slice(0, markerStart).trim()}\n(D) ${answerText}`.trim();
      }
    } else {
      const lines = block.split('\n');
      let firstScenarioLine = lines.length - 1;
      for (let i = lines.length - 2; i >= 0; i--) {
        if (/^[\(（\[【]?[A-D甲乙丙丁][\)）\]】\.、]/i.test(lines[i].trim())) break;
        firstScenarioLine = i;
      }
      scenarioStart = lines.slice(0, firstScenarioLine).join('\n').length;
      if (scenarioStart < promptStart && block[scenarioStart] === '\n') scenarioStart++;
      cleanBlock = block.slice(0, scenarioStart).trim();
    }

    const scenarioText = block.slice(scenarioStart).trim();
    return {
      cleanBlock,
      scenarioText,
      range: targetRange
    };
  }

  return { cleanBlock: block, scenarioText: null, range: null };
}

// Detect if document has an answer key table at the end
function extractAnswerKeyMap(text) {
  const ansMap = {};
  const keySectionMatch = text.match(/(?:參考答案|標準答案|解答|答案表|Answer\s*Key)[\s\S]*$/i);
  const targetText = keySectionMatch ? keySectionMatch[0] : text;

  const pairRegex = /(?:^|[\s,;；\t|])\s*(?:題號\s*)?(\d+)\s*[\.、:：\s\-]+\s*([A-D])/gi;
  let matches = [...targetText.matchAll(pairRegex)];

  if (matches.length >= 3) {
    matches.forEach(m => {
      const num = parseInt(m[1]);
      const ans = m[2].toUpperCase();
      if (!ansMap[num]) ansMap[num] = ans;
    });
  }

  return ansMap;
}

function getOptionMarkerLetter(match) {
  const rawLetter = (match[1] || match[2] || match[3] || '').toUpperCase();
  return ({
    '1': 'A',
    '2': 'B',
    '3': 'C',
    '4': 'D',
    '甲': 'A',
    '乙': 'B',
    '丙': 'C',
    '丁': 'D',
    '①': 'A',
    '②': 'B',
    '③': 'C',
    '④': 'D'
  })[rawLetter] || rawLetter;
}

function getOptionMarkerStart(match) {
  const bracketIndex = match[0].search(/[\(（\[【]/);
  if (bracketIndex >= 0) return match.index + bracketIndex;
  const marker = match[1] || match[2] || match[3] || '';
  return match.index + match[0].lastIndexOf(marker);
}

function selectOptionMarkerSequence(matches) {
  let bestSequence = null;
  let bestStart = -1;
  for (let startIndex = 0; startIndex < matches.length; startIndex++) {
    if (getOptionMarkerLetter(matches[startIndex]) !== 'A') continue;
    let sequence = [matches[startIndex]];
    let expectedLetter = 'B';
    for (let index = startIndex + 1; index < matches.length; index++) {
      const letter = getOptionMarkerLetter(matches[index]);
      if (letter === 'A' && expectedLetter === 'B') {
        sequence = [matches[index]];
        continue;
      }
      if (letter !== expectedLetter) continue;
      sequence.push(matches[index]);
      expectedLetter = { B: 'C', C: 'D', D: null }[expectedLetter];
      if (expectedLetter === null) {
        const sequenceStart = getOptionMarkerStart(sequence[0]);
        if (sequenceStart > bestStart) {
          bestSequence = sequence;
          bestStart = sequenceStart;
        }
        break;
      }
    }
  }
  return bestSequence;
}

// Multi-pattern Regex Smart Parser
function parseCurrentInput() {
  const statusText = document.getElementById('parser-status-text');
  statusText.style.color = 'var(--accent-cyan)';

  if (document.getElementById('import-content-type')?.value === 'study_material') {
    if (!state.pendingStudyMaterialFile) {
      document.getElementById('parsed-preview-container').style.display = 'none';
      statusText.textContent = '❌ 請先選擇要保存的學習資料檔案。';
      return;
    }
    renderParsedPreview();
    statusText.textContent = '✔️ 原始檔案已準備好，確認後會直接保存。';
    return;
  }

  const text = document.getElementById('paste-text-input').value.trim();
  if (!text) {
    state.pendingParsedQuestions = [];
    document.getElementById('parsed-preview-container').style.display = 'none';
    alert("請先貼上試卷內容或上傳檔案！");
    return;
  }

  state.pendingPaperMetadata = true;
  if (!state.pendingPaperId) state.pendingPaperId = createImportPaperId();
  state.pendingParsedQuestions = [];
  statusText.textContent = "智慧切題分析中...";
  const parsedItems = smartParseQuestionsText(text, state.pendingPdfPageImages);
  state.pendingPdfPageImages = [];

  if (parsedItems.length === 0) {
    statusText.textContent = "⚠️ 未能成功辨識出標準題目結構，請參考範例格式檢查文字。";
    document.getElementById('parsed-preview-container').style.display = 'none';
    return;
  }

  state.pendingParsedQuestions = parsedItems;
  renderParsedPreview();
  statusText.textContent = `✔️ 智慧切題成功！共辨識 ${parsedItems.length} 道題目/題組（題組以一個大題計）。`;
}

function smartParseQuestionsText(rawText, pdfPageImages = []) {
  if (!rawText || !rawText.trim()) return [];

  let cleanText = rawText.trim();
  // Strip document header titles & instructions from the top of the file
  cleanText = cleanText.replace(/^(?:.*(?:試題|測驗|考試|鑑定|試卷|學年度|考試日期|試題公告|科目名稱).*\n)+/i, '');
  cleanText = cleanText.replace(/^(?:答案\s*題目|注意事項[:：]?.*\n)+/i, '');

  const answerKeyMap = extractAnswerKeyMap(cleanText);
  let questions = [];

  // Strategy A: Official iPAS pattern: [A-D] 1. stem (A)... (B)... (C)... (D)...
  const officialRegex = /(?:^|\n)\s*([A-D])\s*(?:\n\s*)?(\d+)[\.、\s\-:：]+/g;
  let matches = [...cleanText.matchAll(officialRegex)];

  if (matches.length >= 2) {
    const rawBlocks = [];
    for (let i = 0; i < matches.length; i++) {
      const ansLetter = matches[i][1].toUpperCase();
      const qNum = parseInt(matches[i][2]);
      const startIdx = matches[i].index + matches[i][0].length;
      const endIdx = (i + 1 < matches.length) ? matches[i + 1].index : cleanText.length;
      const block = cleanText.slice(startIdx, endIdx).trim();
      rawBlocks.push({ qNum, ansLetter, block });
    }

    // Check pre-first-question preamble for group scenario
    const groupScenarios = {};
    if (matches[0].index > 0) {
      const preamble = cleanText.slice(0, matches[0].index).trim();
      const mP = preamble.match(/(?:第|回答)?\s*(\d+)\s*[-~～至到]\s*(\d+)\s*題/i);
      if (mP) {
        const sQ = parseInt(mP[1]), eQ = parseInt(mP[2]);
        for (let q = sQ; q <= eQ; q++) groupScenarios[q] = preamble;
      }
    }

    // Extract scenarios between blocks
    for (let i = 0; i < rawBlocks.length; i++) {
      const curr = rawBlocks[i];
      const nextQNum = (i + 1 < rawBlocks.length) ? rawBlocks[i + 1].qNum : curr.qNum + 1;
      const { cleanBlock, scenarioText, range } = extractScenarioFromBlockTail(curr.block, nextQNum);
      if (scenarioText && range) {
        curr.block = cleanBlock;
        for (let q = range.startQ; q <= range.endQ; q++) {
          groupScenarios[q] = scenarioText;
        }
      }
    }

    for (const b of rawBlocks) {
      const item = parseSingleQuestionBlock(b.block, b.qNum, b.ansLetter, answerKeyMap, groupScenarios[b.qNum]);
      if (item) questions.push(item);
    }
    if (questions.length > 0) return groupParsedQuestions(questions, pdfPageImages);
  }

  // Strategy B: Flexible Question Numbering (supports 1., 1、, (1), Q1, 第1題, [1], 1. (A), etc.)
  // Guard: qNum <= 200 so years like 114, 2024 are NOT parsed as question numbers!
  const stemRegex = /(?:^|\n)\s*(?:Q|第)?\s*[\(（\[【]?\s*(\d+)\s*[\)）\]】]?\s*(?:[\.、\s\-:：]|題[\.、\s\-:：]?)\s*(?:[\(（\[【]?\s*([A-D])\s*[\)）\]】]?[\.、\s\-:：]*)?/gi;
  matches = [...cleanText.matchAll(stemRegex)].filter(m => parseInt(m[1]) <= 200);

  if (matches.length >= 1) {
    const rawBlocks = [];
    for (let i = 0; i < matches.length; i++) {
      const qNum = parseInt(matches[i][1]);
      const inlineAns = matches[i][2] ? matches[i][2].toUpperCase() : null;
      const startIdx = matches[i].index + matches[i][0].length;
      const endIdx = (i + 1 < matches.length) ? matches[i + 1].index : cleanText.length;
      const block = cleanText.slice(startIdx, endIdx).trim();
      rawBlocks.push({ qNum, inlineAns, block });
    }

    const groupScenarios = {};
    if (matches[0].index > 0) {
      const preamble = cleanText.slice(0, matches[0].index).trim();
      const mP = preamble.match(/(?:第|回答)?\s*(\d+)\s*[-~～至到]\s*(\d+)\s*題/i);
      if (mP) {
        const sQ = parseInt(mP[1]), eQ = parseInt(mP[2]);
        for (let q = sQ; q <= eQ; q++) groupScenarios[q] = preamble;
      }
    }

    for (let i = 0; i < rawBlocks.length; i++) {
      const curr = rawBlocks[i];
      const nextQNum = (i + 1 < rawBlocks.length) ? rawBlocks[i + 1].qNum : curr.qNum + 1;
      const { cleanBlock, scenarioText, range } = extractScenarioFromBlockTail(curr.block, nextQNum);
      if (scenarioText && range) {
        curr.block = cleanBlock;
        for (let q = range.startQ; q <= range.endQ; q++) {
          groupScenarios[q] = scenarioText;
        }
      }
    }

    for (const b of rawBlocks) {
      const item = parseSingleQuestionBlock(b.block, b.qNum, b.inlineAns, answerKeyMap, groupScenarios[b.qNum]);
      if (item) questions.push(item);
    }
    if (questions.length > 0) return groupParsedQuestions(questions, pdfPageImages);
  }

  // Strategy C: Fallback by paragraph splitting (double newlines) when questions lack standard numbers
  const blocks = cleanText.split(/\n\s*\n+/);
  if (blocks.length >= 1) {
    let qCounter = 1;
    for (const b of blocks) {
      const trimmed = b.trim();
      if (!trimmed) continue;
      const item = parseSingleQuestionBlock(trimmed, qCounter, null, answerKeyMap);
      if (item) {
        questions.push(item);
        qCounter++;
      }
    }
  }

  return groupParsedQuestions(questions, pdfPageImages);
}

function groupParsedQuestions(items, pdfPageImages = []) {
  const itemsWithImages = items.map(question => {
    const images = new Set(question.images || []);
    const inlineImages = new Map((question.inlineImages || []).map(image => [image.token, image]));
    const questionText = [
      question.question || '',
      ...Object.values(question.options || {})
    ].join('\n');
    for (const pageImage of pdfPageImages) {
      for (const image of pageImage.images || []) {
        const dataUrl = typeof image === 'string' ? image : image && image.dataUrl;
        const imageQuestionNumbers = image && typeof image === 'object' &&
          Array.isArray(image.questionNumbers)
          ? image.questionNumbers.map(Number).filter(Number.isFinite)
          : [];
        const imageQuestionRanges = image && typeof image === 'object' &&
          Array.isArray(image.questionRanges)
          ? image.questionRanges
          : [];
        const imageMatchesQuestionRange = imageQuestionRanges.some(range =>
          Number(range.start) <= Number(question.number) &&
          Number(range.end) >= Number(question.number)
        );
        const referencedPlacements = (image.placements || []).filter(placement =>
          placement.token && questionText.includes(placement.token)
        );
        const imageMatchesQuestion = imageQuestionNumbers.includes(Number(question.number)) ||
          imageMatchesQuestionRange || referencedPlacements.length > 0;
        if (typeof dataUrl === 'string' && imageMatchesQuestion) {
          images.add(dataUrl);
          for (const placement of referencedPlacements) {
            inlineImages.set(placement.token, {
              token: placement.token,
              dataUrl,
              pdfWidth: placement.pdfWidth || placement.width,
              pdfHeight: placement.pdfHeight || placement.height,
              pdfFontSize: placement.pdfFontSize
            });
          }
        }
      }
    }
    return {
      ...question,
      images: [...images],
      inlineImages: [...inlineImages.values()]
    };
  });
  const grouped = [];
  for (let index = 0; index < itemsWithImages.length;) {
    const first = itemsWithImages[index];
    if (!first.is_group || !first.group_scenario || Array.isArray(first.sub_questions)) {
      grouped.push(first);
      index++;
      continue;
    }

    const scenario = first.group_scenario.trim();
    const subQuestions = [first];
    let nextIndex = index + 1;
    while (nextIndex < itemsWithImages.length &&
           itemsWithImages[nextIndex].is_group &&
           itemsWithImages[nextIndex].group_scenario &&
           itemsWithImages[nextIndex].group_scenario.trim() === scenario &&
           !Array.isArray(itemsWithImages[nextIndex].sub_questions)) {
      subQuestions.push(itemsWithImages[nextIndex]);
      nextIndex++;
    }

    const questionNumbers = new Set(subQuestions.map(question => Number(question.number)));
    const images = new Set(subQuestions.flatMap(question => question.images || []));
    const inlineImages = new Map(subQuestions.flatMap(question => question.inlineImages || [])
      .map(image => [image.token, image]));
    const sharedImages = subQuestions.length > 1
      ? [...(subQuestions[0].images || [])].filter(image =>
          subQuestions.slice(1).every(question => (question.images || []).includes(image))
        )
      : [];
    for (const pageImage of pdfPageImages) {
      const pageQuestionNumbers = pageImage.questionNumbers || [];
      const pageHasOnlyGroupQuestions = pageQuestionNumbers.length > 0 &&
        pageQuestionNumbers.every(number => questionNumbers.has(number));
      if (pageHasOnlyGroupQuestions) {
        for (const image of pageImage.images || []) {
          if (image && typeof image === 'object' &&
              Array.isArray(image.questionNumbers) && image.questionNumbers.length > 0) continue;
          const dataUrl = typeof image === 'string' ? image : image && image.dataUrl;
          if (typeof dataUrl === 'string') images.add(dataUrl);
        }
      }
    }

    grouped.push({
      ...first,
      id: `custom_group_${first.id}`,
      question: scenario,
      sub_question: first.sub_question,
      group_scenario: scenario,
      is_group: true,
      sub_questions: subQuestions,
      images: [...images],
      inlineImages: [...inlineImages.values()],
      group_shared_images: sharedImages
    });
    index = nextIndex;
  }
  return grouped;
}

function parseSingleQuestionBlock(block, num, presetAns, answerKeyMap = {}, groupScenario = null) {
  let answer = presetAns || (answerKeyMap ? answerKeyMap[num] : null) || 'A';
  let explanation = '';

  // Extract trailing or inline Answer if present in block
  const ansMatch = block.match(/(?:\n|^)\s*(?:答案|解答|答|標準答案)\s*[:：]?\s*[\(（\[【]?\s*([A-D])\s*[\)）\]】]?/i);
  if (ansMatch) {
    answer = ansMatch[1].toUpperCase();
  }

  // Extract trailing explanation
  const expMatch = block.match(/(?:\n|^)\s*(?:解析|說明|詳解|考點|核心觀念)\s*[:：]\s*([\s\S]+)$/i);
  if (expMatch) {
    explanation = expMatch[1].trim();
  }

  const optRegex = /(?:^|[\n\s;；，,])\s*(?:[\(（\[【]([A-D1-4]|甲|乙|丙|丁)[\)）\]】]|([A-D]|甲|乙|丙|丁)[\.、\)]|([①②③④]))\s*/g;
  const optMatches = [...block.matchAll(optRegex)];
  const lineStartMatches = optMatches.filter(match => {
    const markerStart = getOptionMarkerStart(match);
    return /(?:^|\n|[;；])[\t ]*$/.test(block.slice(0, markerStart));
  });
  const optionSequence = selectOptionMarkerSequence(lineStartMatches) ||
    selectOptionMarkerSequence(optMatches);

  let stem = block;
  let options = { A: '', B: '', C: '', D: '' };

  if (optionSequence || optMatches.length >= 2) {
    const activeMatches = optionSequence || optMatches;
    const startIndex = getOptionMarkerStart(activeMatches[0]);
    stem = block.slice(0, startIndex).trim();
    stem = stem.replace(
      /(?:^|\n)[\t ]*[\(（\[【]A[\)）\]】][\t ]*描述[\t ]*$/i,
      ''
    ).trim();

    for (let i = 0; i < activeMatches.length; i++) {
      const targetLetter = getOptionMarkerLetter(activeMatches[i]);

      if (!['A', 'B', 'C', 'D'].includes(targetLetter)) continue;

      const start = activeMatches[i].index + activeMatches[i][0].length;
      let end = (i + 1 < activeMatches.length)
        ? getOptionMarkerStart(activeMatches[i + 1])
        : block.length;

      let optText = block.slice(start, end).trim();

      // Safe clean: NEVER match "Ans" without word boundary \b! (Prevents cutting words like Transformer/Transfer)
      optText = optText.replace(/(?:(?:\n|^)\s*(?:答案|解答|解析|說明|詳解|考點|核心觀念)\s*[:：]|(?:\n|^)\s*\b(?:Ans|Answer|Explanation)\b\s*[:：]?\s*[A-D]?)/gi, '').trim();
      optText = optText.replace(/(?:\n|^)\s*(?:答案|解答|答|標準答案)\s*[:：]?\s*[A-D]\s*$/gi, '').trim();
      optText = optText.replace(/[;；]$/, '').trim();

      if (!optText) {
        optText = `【選項 ${targetLetter} 程式碼/圖表內容】請參照試卷附圖`;
      }
      options[targetLetter] = optText;
    }
  }

  // Fallback option padding
  ['A', 'B', 'C', 'D'].forEach(l => {
    if (!options[l]) {
      options[l] = `【選項 ${l}】請參照試卷附圖或說明`;
    }
  });

  // Strip residual header / title / instructions from stem
  stem = stem.replace(/^(?:.*(?:試題|測驗|考試|鑑定|試卷|學年度|考試日期|試題公告|科目名稱).*\n)+/i, '').trim();
  stem = stem.replace(/^(?:答案\s*題目|注意事項[:：]?.*\n)+/i, '').trim();
  stem = stem.replace(/(?:\n|^)\s*(?:答案|解答|答|標準答案)\s*[:：]?\s*[A-D]\s*$/gi, '').trim();

  let finalQuestion = stem;
  if (groupScenario) {
    finalQuestion = `【題組情境】\n${groupScenario}\n\n【題目】\n${stem}`;
  }

  return {
    id: `custom_parsed_${Date.now()}_${num}_${Math.floor(Math.random() * 1000)}`,
    paper_id: 'custom_import',
    paper_title: 'PDF/試卷匯入',
    year: '自訂',
    term: '智慧切題',
    subject: '自訂專業考題',
    number: num,
    answer: answer,
    question: finalQuestion,
    sub_question: stem,
    group_scenario: groupScenario || null,
    is_group: !!groupScenario,
    options: options,
    images: [],
    analysis: {
      category: '綜合測驗',
      tags: ['試卷匯入', 'PDF智慧切題'],
      difficulty: '中等',
      core_concept: explanation || '本題由 PDF/試卷文件智慧提取，建議複習相關知識點與各選項觀念。',
      correct_answer: answer,
      correct_text: options[answer] || '',
      option_breakdown: {
        A: answer === 'A' ? `【正解】${options.A}` : `【干擾項】${options.A}`,
        B: answer === 'B' ? `【正解】${options.B}` : `【干擾項】${options.B}`,
        C: answer === 'C' ? `【正解】${options.C}` : `【干擾項】${options.C}`,
        D: answer === 'D' ? `【正解】${options.D}` : `【干擾項】${options.D}`
      }
    }
  };
}

function normalizeParsedQuestions(list) {
  if (!Array.isArray(list)) {
    throw new Error('題庫資料必須是題目陣列。');
  }

  const normalized = list.map((item, idx) => {
    const itemNumber = idx + 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${itemNumber} 題格式無效。`);
    }

    const question = typeof item.question === 'string' ? item.question.trim() : '';
    if (!question) {
      throw new Error(`第 ${itemNumber} 題缺少題幹。`);
    }

    const answer = String(item.answer || '').trim().toUpperCase();
    if (!['A', 'B', 'C', 'D'].includes(answer)) {
      throw new Error(`第 ${itemNumber} 題的正確答案必須是 A、B、C 或 D。`);
    }

    const inputOptions = item.options && typeof item.options === 'object' && !Array.isArray(item.options)
      ? item.options
      : {};
    const options = {};
    for (const letter of ['A', 'B', 'C', 'D']) {
      options[letter] = inputOptions[letter] == null ? '' : String(inputOptions[letter]).trim();
      if (!options[letter]) {
        throw new Error(`第 ${itemNumber} 題缺少選項 ${letter}。`);
      }
    }

    const inputAnalysis = item.analysis && typeof item.analysis === 'object' && !Array.isArray(item.analysis)
      ? item.analysis
      : {};
    const inputBreakdown = inputAnalysis.option_breakdown &&
      typeof inputAnalysis.option_breakdown === 'object' &&
      !Array.isArray(inputAnalysis.option_breakdown)
      ? inputAnalysis.option_breakdown
      : {};
    const optionBreakdown = {};
    for (const letter of ['A', 'B', 'C', 'D']) {
      optionBreakdown[letter] = inputBreakdown[letter]
        ? String(inputBreakdown[letter])
        : `${letter === answer ? '【正解】' : '【干擾項】'}${options[letter]}`;
    }

    const groupScenario = typeof item.group_scenario === 'string' && item.group_scenario.trim()
      ? item.group_scenario
      : null;
    const tags = Array.isArray(inputAnalysis.tags) ? inputAnalysis.tags.map(String) : ['自訂'];
    const numericNumber = Number(item.number);

    const subQuestions = Array.isArray(item.sub_questions)
      ? normalizeParsedQuestions(item.sub_questions.map(child => ({
          ...child,
          is_group: false,
          group_scenario: null
        }))).map(child => ({
          ...child,
          group_scenario: groupScenario,
          is_group: !!groupScenario
        }))
      : undefined;

    return {
      id: item.id ? String(item.id) : `custom_json_${Date.now()}_${idx}`,
      paper_id: item.paper_id || 'custom',
      paper_title: item.paper_title || '自訂題庫',
      year: item.year || '自訂',
      term: item.term || '匯入',
      subject: item.subject || '人工智慧應用',
      number: Number.isFinite(numericNumber) && numericNumber > 0 ? numericNumber : itemNumber,
      answer,
      question,
      sub_question: typeof item.sub_question === 'string' && item.sub_question
        ? item.sub_question
        : question,
      group_scenario: groupScenario,
      is_group: !!item.is_group || !!groupScenario,
      options,
      images: Array.isArray(item.images) ? item.images.filter(image => typeof image === 'string') : [],
      group_shared_images: Array.isArray(item.group_shared_images)
        ? item.group_shared_images.filter(image => typeof image === 'string')
        : undefined,
      inlineImages: Array.isArray(item.inlineImages)
        ? item.inlineImages.filter(image =>
            image && typeof image.token === 'string' &&
            typeof image.dataUrl === 'string' && image.dataUrl.startsWith('data:image/')
          ).map(image => ({
            token: image.token,
            dataUrl: image.dataUrl,
            ...(Number.isFinite(Number(image.pdfWidth)) && Number(image.pdfWidth) > 0 ? { pdfWidth: Number(image.pdfWidth) } : {}),
            ...(Number.isFinite(Number(image.pdfHeight)) && Number(image.pdfHeight) > 0 ? { pdfHeight: Number(image.pdfHeight) } : {}),
            ...(Number.isFinite(Number(image.pdfFontSize)) && Number(image.pdfFontSize) > 0 ? { pdfFontSize: Number(image.pdfFontSize) } : {})
          }))
        : [],
      ...(subQuestions ? { sub_questions: subQuestions } : {}),
      analysis: {
        ...inputAnalysis,
        category: inputAnalysis.category || '綜合技術',
        tags,
        difficulty: inputAnalysis.difficulty || '中等',
        core_concept: inputAnalysis.core_concept || '核心考點與原理說明。',
        correct_answer: answer,
        correct_text: inputAnalysis.correct_text || options[answer],
        option_breakdown: optionBreakdown
      }
    };
  });
  return groupParsedQuestions(normalized);
}

function renderParsedPreview() {
  const container = document.getElementById('parsed-preview-container');
  const listElem = document.getElementById('parsed-preview-list');
  const previewTitle = document.getElementById('parsed-preview-title');
  const confirmButton = document.getElementById('confirm-import-button');

  if (!container || !listElem || !previewTitle || !confirmButton) return;

  const isStudyMaterial = document.getElementById('import-content-type')?.value === 'study_material';
  const count = isStudyMaterial ? 1 : state.pendingParsedQuestions.length;
  container.style.display = 'block';

  listElem.innerHTML = '';
  if (isStudyMaterial) {
    const file = state.pendingStudyMaterialFile;
    if (!file) {
      container.style.display = 'none';
      return;
    }
    previewTitle.textContent = '📖 原始檔案確認';
    confirmButton.textContent = '📥 直接保存檔案';
    const preview = document.createElement('div');
    preview.className = 'parsed-study-material-preview';
    preview.textContent = [
      `檔案名稱：${file.name}`,
      `檔案大小：${formatFileSize(file.size)}`,
      `檔案類型：${file.type || '未標示'}`,
      '將直接保存原始檔案，不會讀取、解析或擷取文字內容。'
    ].join('\n');
    listElem.appendChild(preview);
    return;
  }

  previewTitle.innerHTML = `🎉 成功解析出 <span id="parsed-count-num">${count}</span> 道題目！預覽如下：`;
  confirmButton.innerHTML = `📥 確認匯入題庫 (<span id="btn-import-count">${count}</span> 題)`;
  state.pendingParsedQuestions.slice(0, 15).forEach((q, idx) => {
    const div = document.createElement('div');
    div.style.cssText = 'background:rgba(255,255,255,0.04); border:1px solid var(--border-color); padding:10px 14px; border-radius:6px; font-size:0.86rem;';
    const subQuestions = Array.isArray(q.sub_questions) ? q.sub_questions : [];
    const previewQuestion = subQuestions[0] || q;
    const previewContent = renderQuestionContent(previewQuestion);
    const previewScenarioHtml = q.group_scenario
      ? `<div class="parsed-preview-scenario" style="white-space:pre-wrap; margin:6px 0;">${renderQuestionTextHtml(
          q.group_scenario,
          [...(q.inlineImages || []), ...(previewQuestion.inlineImages || [])]
        )}</div>`
      : '';
    const previewImages = getQuestionDisplayImages(q, previewQuestion);
    const groupBadge = q.is_group ? `<span class="badge" style="background:rgba(14,165,233,0.25); color:#38bdf8; border:1px solid rgba(14,165,233,0.4); padding:1px 6px; border-radius:4px; font-size:0.75rem; margin-right:6px;">📑 題組 ${subQuestions.length || 1} 子題</span>` : '';
    div.innerHTML = `
      <div class="parsed-preview-question">${groupBadge}<strong>Q${idx + 1}.</strong> ${previewScenarioHtml}${previewContent.html}</div>
      <div class="parsed-preview-answer">正解: (${previewQuestion.answer}) ${renderQuestionTextHtml(String(previewQuestion.options[previewQuestion.answer] || ''), previewQuestion.inlineImages)}</div>
      ${subQuestions.length > 1 ? `<div style="color:var(--text-dim); margin-top:4px;">此題組包含 ${subQuestions.length} 個子題，將以一個大題匯入。</div>` : ''}
      ${previewImages.length ? `<div style="margin-top:8px;">${renderQuestionImageDisclosure(previewImages.slice(0, 2), '題組 PDF 預覽圖', 120)}</div>` : ''}
    `;
    listElem.appendChild(div);
  });

  if (count > 15) {
    const more = document.createElement('div');
    more.style.cssText = 'text-align:center; font-size:0.8rem; color:var(--text-dim); padding:6px;';
    more.textContent = `... 以及其餘 ${count - 15} 道題目`;
    listElem.appendChild(more);
  }
}

function showImportSuccessNotice(message) {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  notice.textContent = message;
  notice.style.cssText = [
    'position:fixed',
    'top:24px',
    'right:24px',
    'z-index:3000',
    'max-width:420px',
    'padding:14px 18px',
    'border:1px solid rgba(52,211,153,0.55)',
    'border-radius:10px',
    'background:rgba(6,78,59,0.96)',
    'color:#ecfdf5',
    'box-shadow:0 12px 32px rgba(0,0,0,0.3)',
    'font-weight:700'
  ].join(';');
  document.body.appendChild(notice);
  window.setTimeout(() => notice.remove(), 4500);
}

function assignPaperMetadataToQuestion(question, paperId, paperTitle) {
  const updatedQuestion = {
    ...question,
    paper_id: paperId,
    paper_title: paperTitle
  };
  if (Array.isArray(question.sub_questions)) {
    updatedQuestion.sub_questions = question.sub_questions.map(subQuestion =>
      assignPaperMetadataToQuestion(subQuestion, paperId, paperTitle)
    );
  }
  return updatedQuestion;
}

function getPostQuizQuestionEntries() {
  const entries = new Map();
  state.userAnswers.forEach(answer => {
    const question = answer.question;
    if (question && question.id && !entries.has(question.id)) {
      entries.set(question.id, { question, isCorrect: answer.isCorrect });
    }
  });
  return Array.from(entries.values());
}

function hasReusableQuestionExplanation(question) {
  const analysis = question.analysis || {};
  const explanation = String(analysis.core_concept || '').trim();
  const count = getExplanationCharacterCount(explanation);
  return Boolean(explanation) && (
    analysis.core_concept_ai_generated === true ||
    (count >= 100 && count <= 150)
  );
}

const MAX_POSTQUIZ_AI_BATCH_BYTES = 18 * 1024 * 1024;

function getPostQuizAiQuestionImages(question) {
  const imageUrls = new Set([
    ...(Array.isArray(question.images) ? question.images : []),
    ...(Array.isArray(question.inlineImages)
      ? question.inlineImages.map(image => image && image.dataUrl)
      : [])
  ].filter(Boolean));

  return Array.from(imageUrls, imageUrl => {
    if (typeof imageUrl !== 'string' ||
        !/^data:image\/(?:png|jpeg|webp);base64,/i.test(imageUrl)) {
      throw new Error('題目圖片目前僅支援 PNG、JPEG 或 WebP 格式，請移除或轉換不支援的圖片後重試。');
    }
    return imageUrl;
  });
}

function buildPostQuizAiRequestBatches(entries, provider, model, apiKey) {
  const questions = entries.map(({ question }) => ({
    id: question.id,
    number: question.number,
    subject: question.subject,
    scenario: question.group_scenario || '',
    question: getQuestionDisplayText(question),
    options: question.options || {},
    answer: question.answer,
    images: getPostQuizAiQuestionImages(question)
  }));
  const envelope = JSON.stringify({ provider, model, apiKey, questions: [] });
  const marker = '"questions":[]';
  const markerIndex = envelope.indexOf(marker);
  const bodyPrefix = `${envelope.slice(0, markerIndex)}"questions":[`;
  const bodySuffix = `]${envelope.slice(markerIndex + marker.length)}`;
  const envelopeBytes = new Blob([bodyPrefix, bodySuffix]).size;
  const serializedQuestions = questions.map(question => JSON.stringify(question));
  const questionByteSizes = serializedQuestions.map(question => new Blob([question]).size);
  const batches = [];
  let pendingIndexes = [];
  let pendingQuestionBytes = 0;

  const addBatch = () => {
    batches.push({
      body: `${bodyPrefix}${pendingIndexes.map(index => serializedQuestions[index]).join(',')}${bodySuffix}`,
      entries: pendingIndexes.map(index => entries[index])
    });
  };

  questions.forEach((question, index) => {
    const commaBytes = pendingIndexes.length > 0 ? 1 : 0;
    const candidateSize = envelopeBytes + pendingQuestionBytes + commaBytes +
      questionByteSizes[index];
    if (pendingIndexes.length > 0 &&
        (pendingIndexes.length >= 20 || candidateSize > MAX_POSTQUIZ_AI_BATCH_BYTES)) {
      addBatch();
      pendingIndexes = [];
      pendingQuestionBytes = 0;
    }

    if (envelopeBytes + questionByteSizes[index] > MAX_POSTQUIZ_AI_BATCH_BYTES) {
      throw new Error(`第 ${question.number || '?'} 題的圖片資料過大，無法放入單次 AI 請求。請縮小圖片後重試。`);
    }
    pendingIndexes.push(index);
    pendingQuestionBytes += questionByteSizes[index];
  });

  if (pendingIndexes.length > 0) {
    addBatch();
  }
  return batches;
}

function renderPostQuizAiQuestions() {
  const container = document.getElementById('postquiz-ai-question-list');
  if (!container) return;
  const entries = getPostQuizQuestionEntries();
  if (entries.length === 0) {
    container.innerHTML = '<div class="empty-box">本次沒有可供解析的作答題目。</div>';
    return;
  }

  container.innerHTML = entries.map(({ question, isCorrect }) => {
    const saved = state.postQuizSavedExplanationIds.has(question.id) ||
      hasReusableQuestionExplanation(question);
    const generated = state.postQuizAiExplanations.has(question.id);
    const status = saved ? '已在考卷中保存詳解' : generated ? '詳解已生成，尚未加入考卷' : '';
    return `
      <label class="postquiz-ai-question ${saved || generated ? 'is-complete' : ''}">
        <input class="postquiz-ai-select" type="checkbox" value="${escapeHtml(question.id)}"
          ${saved || generated ? 'disabled' : ''} onchange="updatePostQuizAiGenerateButton()">
        <span class="postquiz-ai-question-copy">
          <strong>Q${escapeHtml(String(question.number || '?'))} · ${isCorrect ? '答對' : '答錯'}</strong>
          <span>${renderQuestionTextHtml(question.question || '', question.inlineImages)}</span>
          ${status ? `<small>${escapeHtml(status)}</small>` : ''}
        </span>
      </label>
    `;
  }).join('');
  updatePostQuizAiGenerateButton();
}

function updatePostQuizAiGenerateButton() {
  const button = document.getElementById('postquiz-ai-generate-button');
  if (!button) return;
  const hasSelection = document.querySelectorAll('.postquiz-ai-select:checked').length > 0;
  button.disabled = !hasSelection || Boolean(state.postQuizAiController);
}

function savePostQuizExplanationToPaper(questionId) {
  const entry = getPostQuizQuestionEntries().find(item => item.question.id === questionId);
  const explanation = state.postQuizAiExplanations.get(questionId);
  if (!entry || !explanation) {
    throw new Error('找不到待保存的題目或詳解，請重新生成。');
  }
  const bankId = entry.question.bankId || state.activeBankId;
  const bank = state.questionBanks.find(item => item.id === bankId);
  if (!bank) {
    alert('❌ 找不到題目所屬題庫，詳解尚未保存。');
    return;
  }

  const previousCustomQuestions = bank.customQuestions || [];
  const previousEditedQuestions = bank.editedQuestions || {};
  let foundCustomQuestion = false;
  const updateQuestionTree = question => {
    let updated = question;
    if (question.id === questionId) {
      foundCustomQuestion = true;
      updated = {
        ...question,
        analysis: {
          ...(question.analysis || {}),
          core_concept: explanation,
          core_concept_ai_generated: true
        }
      };
    }
    if (Array.isArray(question.sub_questions)) {
      const subQuestions = question.sub_questions.map(updateQuestionTree);
      if (subQuestions.some((subQuestion, index) => subQuestion !== question.sub_questions[index])) {
        updated = { ...updated, sub_questions: subQuestions };
      }
    }
    return updated;
  };

  bank.customQuestions = previousCustomQuestions.map(updateQuestionTree);
  if (!foundCustomQuestion) {
    const existingEdit = previousEditedQuestions[questionId] || {};
    bank.editedQuestions = {
      ...previousEditedQuestions,
      [questionId]: {
        ...existingEdit,
        analysis: {
          ...(entry.question.analysis || {}),
          ...(existingEdit.analysis || {}),
          core_concept: explanation,
          core_concept_ai_generated: true
        }
      }
    };
  }

  try {
    saveBanksToStorage();
  } catch (error) {
    bank.customQuestions = previousCustomQuestions;
    bank.editedQuestions = previousEditedQuestions;
    console.error('Failed to save AI explanation to exam:', error);
    alert(`❌ 詳解保存失敗：${error.message || '無法寫入題庫'}。請確認瀏覽器儲存空間後重試。`);
    return;
  }

  state.postQuizSavedExplanationIds.add(questionId);
  syncMistakeHistoryExplanation(questionId, bank.id, {
    core_concept: explanation,
    core_concept_ai_generated: true
  });
  if (bank.id === state.activeBankId) {
    syncStateWithActiveBank();
    refreshQuestionBankViews();
  }
  renderPostQuizAiQuestions();
  renderMistakeReviewSection();
}

async function generateSelectedQuestionExplanations() {
  const selectedIds = new Set(Array.from(
    document.querySelectorAll('.postquiz-ai-select:checked'),
    checkbox => checkbox.value
  ));
  const selectedEntries = getPostQuizQuestionEntries().filter(({ question }) =>
    selectedIds.has(question.id) && !state.postQuizAiExplanations.has(question.id) &&
    !hasReusableQuestionExplanation(question)
  );
  if (selectedEntries.length === 0) return;

  const provider = document.getElementById('postquiz-ai-provider').value;
  const model = document.getElementById('postquiz-ai-model').value.trim();
  const apiKeyInput = document.getElementById('postquiz-ai-api-key');
  const apiKey = apiKeyInput.value.trim();
  const status = document.getElementById('postquiz-ai-status');
  const button = document.getElementById('postquiz-ai-generate-button');
  if (location.protocol === 'file:') {
    status.textContent = '❌ 目前直接開啟 HTML 無法連到解析 API。請執行 python run.py，並從伺服器網址開啟網站。';
    return;
  }
  if (!model || !apiKey) {
    status.textContent = '❌ 請填寫模型 ID 與 API 金鑰。';
    return;
  }

  const controller = new AbortController();
  state.postQuizAiController = controller;
  button.disabled = true;
  status.textContent = `正在生成 ${selectedEntries.length} 題詳解（約 100–150 字）...`;
  try {
    const requestBatches = buildPostQuizAiRequestBatches(
      selectedEntries,
      provider,
      model,
      apiKey
    );
    for (let batchIndex = 0; batchIndex < requestBatches.length; batchIndex++) {
      const { entries: batch, body } = requestBatches[batchIndex];
      let response;
      try {
        response = await fetch('/api/generate-explanations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal
        });
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('已取消詳解生成。');
        if (error instanceof TypeError) {
          throw new Error('無法連線到解析伺服器。請確認已執行 python run.py；使用區域網路時需要 HTTPS。');
        }
        throw error;
      }

      let result;
      try {
        result = await response.json();
      } catch {
        throw new Error(`解析伺服器回應格式無效（HTTP ${response.status}）。請確認伺服器版本並重新啟動。`);
      }
      if (!response.ok) {
        throw new Error((result && result.error) || `API 請求失敗（HTTP ${response.status}）。`);
      }
      const normalized = validateAiExplanationResponse(result, batch.map(entry => entry.question));
      normalized.forEach(item => {
        state.postQuizAiExplanations.set(item.id, item.analysis);
        const matchedEntry = batch.find(entry => entry.question.id === item.id);
        syncMistakeHistoryExplanation(
          item.id,
          matchedEntry && matchedEntry.question ? (matchedEntry.question.bankId || state.activeBankId) : state.activeBankId,
          {
            core_concept: item.analysis,
            core_concept_ai_generated: true
          }
        );
      });
    }
    status.textContent = `✔️ 已生成 ${selectedEntries.length} 題詳解，並已直接取代下方「核心觀念深度解析」內容；按「加入原考卷」即可保存。`;
  } catch (error) {
    console.error('Failed to generate post-quiz explanations:', error);
    status.textContent = `❌ 詳解生成失敗：${error.message || '未知錯誤'}；已成功生成的項目仍可保存或重試。`;
  } finally {
    apiKeyInput.value = '';
    if (state.postQuizAiController === controller) state.postQuizAiController = null;
    renderPostQuizAiQuestions();
    renderMistakeReviewSection();
  }
}

async function confirmImportParsedQuestions() {
  if (document.getElementById('import-content-type')?.value === 'study_material') {
    confirmImportStudyMaterial();
    return;
  }
  if (!state.pendingParsedQuestions || state.pendingParsedQuestions.length === 0) {
    alert("沒有可匯入的題目！");
    return;
  }

  const bank = getActiveBank();
  const previousCustomQuestions = state.customQuestions;
  const previousBankQuestions = bank.customQuestions;
  const paperTitle = document.getElementById('import-paper-title-input')?.value.trim() || '未命名考卷';
  const paperId = state.pendingPaperId || createImportPaperId();
  const newItems = state.pendingParsedQuestions.map(q => ({
    ...(state.pendingPaperMetadata
      ? assignPaperMetadataToQuestion(q, paperId, paperTitle)
      : q),
    isCustom: true
  }));

  state.customQuestions = [...newItems, ...state.customQuestions];
  try {
    saveActiveBankQuestions();
  } catch (error) {
    state.customQuestions = previousCustomQuestions;
    bank.customQuestions = previousBankQuestions;
    const isQuotaError = error && (
      error.name === 'QuotaExceededError' ||
      error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      error.code === 22 ||
      error.code === 1014
    );
    const statusText = document.getElementById('parser-status-text');
    const message = isQuotaError
      ? '❌ 匯入未完成：瀏覽器儲存空間不足。請清理不需要的題庫或改用較小圖片後重試；目前預覽仍保留。'
      : `❌ 匯入儲存失敗：${error.message || '未知錯誤'}。目前預覽仍保留。`;
    if (statusText) statusText.textContent = message;
    console.error('Failed to save imported questions:', error);
    return;
  }
  state.allQuestions = getFullQuestionPool();
  state.studioSelectedPaperKey = null;

  refreshQuestionBankViews();
  closeUploadModal();
  showImportSuccessNotice(`🎉 已匯入 ${newItems.length} 道新題目/題組，並同步至題庫工坊與隨機抽題。`);
}

async function confirmImportStudyMaterial() {
  const file = state.pendingStudyMaterialFile;
  if (!file) {
    alert('請先選擇要保存的學習資料檔案。');
    return;
  }

  const bank = getActiveBank();
  const previousMaterials = bank.studyMaterials || [];
  const title = document.getElementById('import-paper-title-input')?.value.trim() || '未命名學習資料';
  const materialId = `study_material_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    await saveStudyMaterialFile(materialId, file);
    bank.studyMaterials = [{
      id: materialId,
      title,
      fileName: file.name,
      mimeType: file.type,
      size: file.size,
      createdAt: new Date().toISOString()
    }, ...previousMaterials];
    saveBanksToStorage();
  } catch (error) {
    bank.studyMaterials = previousMaterials;
    try {
      await deleteStudyMaterialFiles([materialId]);
    } catch (cleanupError) {
      console.error('Failed to clean up an unsaved study material file:', cleanupError);
    }
    const isQuotaError = error && (
      error.name === 'QuotaExceededError' ||
      error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      error.code === 22 ||
      error.code === 1014
    );
    const statusText = document.getElementById('parser-status-text');
    if (statusText) {
      statusText.textContent = isQuotaError
        ? '❌ 儲存失敗：瀏覽器儲存空間不足，請移除不需要的學習資料後重試。'
        : `❌ 儲存失敗：${error.message || '未知錯誤'}。`;
    }
    console.error('Failed to save study material:', error);
    return;
  }

  renderStudyMaterials();
  closeUploadModal();
  state.pendingStudyMaterialFile = null;
  showImportSuccessNotice(`📚 已將原始檔案「${file.name}」存入學習資料區，未讀取或擷取其內容。`);
}

function leaveQuiz() {
  clearInterval(state.timer);
  state.timer = null;
  switchView('lobby');
}

function switchView(viewName) {
  document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.quiz-screen, .results-screen, .notebook-screen, .studio-screen, .banks-screen').forEach(el => el.classList.remove('active'));
  if (document.body) {
    document.body.classList.toggle('in-quiz-mode', viewName === 'quiz');
  }

  if (viewName === 'lobby') {
    document.getElementById('lobby-view').classList.add('active');
    setTabActive('tab-lobby');
    renderLobbyStats();
    renderLobbyHero();
  } else if (viewName === 'banks') {
    document.getElementById('banks-view').classList.add('active');
    setTabActive('tab-banks');
    renderBanksGrid();
  } else if (viewName === 'quiz') {
    document.getElementById('quiz-view').classList.add('active');
  } else if (viewName === 'results') {
    document.getElementById('results-view').classList.add('active');
  } else if (viewName === 'notebook') {
    document.getElementById('notebook-view').classList.add('active');
    setTabActive('tab-notebook');
  } else if (viewName === 'studio') {
    document.getElementById('studio-view').classList.add('active');
    setTabActive('tab-studio');
    renderStudioQuestions();
  }

  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

function setTabActive(tabId) {
  document.querySelectorAll('.nav-tab').forEach(tab => tab.classList.remove('active'));
  const target = document.getElementById(tabId);
  if (target) target.classList.add('active');

  document.querySelectorAll('.mobile-nav-item').forEach(tab => tab.classList.remove('active'));
  const mobileTarget = document.getElementById(`mobile-${tabId}`);
  if (mobileTarget) mobileTarget.classList.add('active');
}

function openImageModal(src) {
  const modal = document.getElementById('image-modal');
  const img = document.getElementById('modal-img');
  img.decoding = 'async';
  img.src = src;
  modal.classList.add('show');
}

function closeImageModal() {
  document.getElementById('image-modal').classList.remove('show');
}

// --- 10. Event Listeners ---
function setupEventListeners() {
  // Brand click -> home
  document.getElementById('brand-btn').onclick = () => {
    if (state.currentMode && document.getElementById('quiz-view').classList.contains('active')) {
      if (confirm("確定要中斷本次測驗並返回抽題頁面嗎？")) {
        leaveQuiz();
      }
    } else {
      switchView('lobby');
    }
  };

  // Nav tabs
  document.getElementById('tab-lobby').onclick = () => switchView('lobby');
  const banksTab = document.getElementById('tab-banks');
  if (banksTab) {
    banksTab.onclick = () => switchView('banks');
  }
  document.getElementById('tab-notebook').onclick = () => {
    renderMistakesNotebook();
    switchView('notebook');
  };
  const studioTab = document.getElementById('tab-studio');
  if (studioTab) {
    studioTab.onclick = () => switchView('studio');
  }

  // Mobile bottom navigation tabs
  const mobileLobby = document.getElementById('mobile-tab-lobby');
  if (mobileLobby) mobileLobby.onclick = () => switchView('lobby');
  const mobileBanks = document.getElementById('mobile-tab-banks');
  if (mobileBanks) mobileBanks.onclick = () => switchView('banks');
  const mobileStudio = document.getElementById('mobile-tab-studio');
  if (mobileStudio) mobileStudio.onclick = () => switchView('studio');
  const mobileNotebook = document.getElementById('mobile-tab-notebook');
  if (mobileNotebook) {
    mobileNotebook.onclick = () => {
      renderMistakesNotebook();
      switchView('notebook');
    };
  }

  // Keyboard Shortcuts (N for Notes, Esc to close, 1-4/A-D for quiz, Space for Next)
  window.addEventListener('keydown', (e) => {
    // Check if user is typing in form controls
    const activeEl = document.activeElement;
    const isTyping = activeEl && (
      activeEl.tagName === 'INPUT' ||
      activeEl.tagName === 'TEXTAREA' ||
      activeEl.isContentEditable
    );
    if (isTyping) return;

    // 'N' or 'n' opens/toggles notes drawer anywhere
    if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      toggleNotesDrawer();
      return;
    }

    // Escape closes notes drawer
    if (e.key === 'Escape') {
      const drawer = document.getElementById('notes-drawer');
      if (drawer && drawer.classList.contains('open')) {
        closeNotesDrawer();
        return;
      }
    }

    const isQuizActive = document.getElementById('quiz-view').classList.contains('active');
    if (!isQuizActive) return;

    const key = e.key.toUpperCase();
    if (['A', '1'].includes(key)) handleOptionSelect('A');
    else if (['B', '2'].includes(key)) handleOptionSelect('B');
    else if (['C', '3'].includes(key)) handleOptionSelect('C');
    else if (['D', '4'].includes(key)) handleOptionSelect('D');
    else if (e.code === 'Space' || e.key === 'Enter') {
      const nextBtn = document.getElementById('next-q-btn');
      if (nextBtn && nextBtn.style.display !== 'none') {
        nextQuestion();
      }
    }
  });
}

// ==========================================
// --- 11. All-Time Note-Taking System (隨手筆記系統) ---
// ==========================================

function toggleNotesDrawer() {
  const drawer = document.getElementById('notes-drawer');
  const overlay = document.getElementById('notes-drawer-overlay');
  if (!drawer) return;

  if (drawer.classList.contains('open')) {
    closeNotesDrawer();
  } else {
    openNotesDrawer();
  }
}

function openNotesDrawer() {
  const drawer = document.getElementById('notes-drawer');
  const overlay = document.getElementById('notes-drawer-overlay');
  if (drawer) drawer.classList.add('open');
  if (overlay) overlay.classList.add('show');
  updateNotesBadge();
  renderNotesList();
}

function closeNotesDrawer() {
  const drawer = document.getElementById('notes-drawer');
  const overlay = document.getElementById('notes-drawer-overlay');
  if (drawer) drawer.classList.remove('open');
  if (overlay) overlay.classList.remove('show');
}

function updateNotesBadge() {
  const count = state.userNotes ? state.userNotes.length : 0;
  const badgeFloat = document.getElementById('notes-badge-count');
  if (badgeFloat) badgeFloat.textContent = count;
  const badgeHeader = document.getElementById('header-notes-count');
  if (badgeHeader) badgeHeader.textContent = count;
  const countTag = document.getElementById('notes-count-tag');
  if (countTag) countTag.textContent = `${count} 則`;
  const mobileNotesCount = document.getElementById('mobile-notes-count');
  if (mobileNotesCount) {
    mobileNotesCount.textContent = count;
    mobileNotesCount.style.display = count > 0 ? 'inline-flex' : 'none';
  }
}

let activeNoteTagFilter = 'all';

function parseNoteTags(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 8);
  }
  return [...new Set(
    String(raw || '')
      .split(/[,，、\s#]+/)
      .map(t => t.trim())
      .filter(Boolean)
  )].slice(0, 8);
}

function appendQuickNoteTag(tag) {
  const input = document.getElementById('note-edit-tags');
  if (!input) return;
  const current = parseNoteTags(input.value);
  if (!current.includes(tag)) current.push(tag);
  input.value = current.join(', ');
  input.focus();
}

function updateNoteEditorCharCount() {
  const el = document.getElementById('note-content-char-count');
  const textarea = document.getElementById('note-edit-content');
  if (!el || !textarea) return;
  el.textContent = `${Array.from(textarea.value.trim()).length} 字`;
}

function setNoteTagFilter(tag) {
  activeNoteTagFilter = tag || 'all';
  filterNotesList();
}

function togglePinNote(noteId) {
  const note = state.userNotes.find(n => n.id === noteId);
  if (!note) return;
  note.pinned = !note.pinned;
  note.updatedAt = new Date().toISOString();
  localStorage.setItem('ai_game_user_notes', JSON.stringify(state.userNotes));
  scheduleCloudPush();
  filterNotesList();
}

function renderNotesTagFilters() {
  const bar = document.getElementById('notes-tag-filter-bar');
  if (!bar) return;
  const notes = state.userNotes || [];
  const tagCounts = new Map();
  let pinnedCount = 0;
  notes.forEach(n => {
    if (n.pinned) pinnedCount += 1;
    parseNoteTags(n.tags).forEach(tag => {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    });
  });

  if (activeNoteTagFilter !== 'all' && activeNoteTagFilter !== '__pinned__' && !tagCounts.has(activeNoteTagFilter)) {
    activeNoteTagFilter = 'all';
  }

  const chips = [
    `<button type="button" class="notes-filter-chip ${activeNoteTagFilter === 'all' ? 'active' : ''}" data-note-tag="all">全部 (${notes.length})</button>`
  ];
  if (pinnedCount > 0) {
    chips.push(
      `<button type="button" class="notes-filter-chip ${activeNoteTagFilter === '__pinned__' ? 'active' : ''}" data-note-tag="__pinned__">📌 已置頂 (${pinnedCount})</button>`
    );
  }
  Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hant'))
    .forEach(([tag, count]) => {
      chips.push(
        `<button type="button" class="notes-filter-chip ${activeNoteTagFilter === tag ? 'active' : ''}" data-note-tag="${escapeHtml(tag)}">#${escapeHtml(tag)} (${count})</button>`
      );
    });

  bar.innerHTML = chips.join('');
  bar.querySelectorAll('.notes-filter-chip').forEach(btn => {
    btn.addEventListener('click', () => setNoteTagFilter(btn.dataset.noteTag));
  });
}

function openNewNoteEditor(prefill = {}) {
  const card = document.getElementById('note-editor-card');
  if (!card) return;

  document.getElementById('note-edit-id').value = prefill.id || '';
  document.getElementById('note-edit-title').value = prefill.title || '';
  document.getElementById('note-edit-clip').value = prefill.clipText || '';
  document.getElementById('note-edit-content').value = prefill.content || '';
  const tagsInput = document.getElementById('note-edit-tags');
  if (tagsInput) tagsInput.value = parseNoteTags(prefill.tags).join(', ');
  const pinInput = document.getElementById('note-edit-pinned');
  if (pinInput) pinInput.checked = Boolean(prefill.pinned);
  document.getElementById('note-editor-mode-title').textContent = prefill.id ? '✏️ 編輯研讀筆記' : '➕ 新增研讀筆記';
  updateNoteEditorCharCount();

  card.style.display = 'flex';

  // Scroll to editor and focus
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  setTimeout(() => {
    if (!prefill.title) {
      document.getElementById('note-edit-title').focus();
    } else {
      document.getElementById('note-edit-content').focus();
    }
  }, 100);
}

function cancelNoteEditor() {
  const card = document.getElementById('note-editor-card');
  if (card) card.style.display = 'none';
  document.getElementById('note-edit-id').value = '';
  document.getElementById('note-edit-title').value = '';
  document.getElementById('note-edit-clip').value = '';
  document.getElementById('note-edit-content').value = '';
  const tagsInput = document.getElementById('note-edit-tags');
  if (tagsInput) tagsInput.value = '';
  const pinInput = document.getElementById('note-edit-pinned');
  if (pinInput) pinInput.checked = false;
  updateNoteEditorCharCount();
}

function saveCurrentNote() {
  const editId = document.getElementById('note-edit-id').value.trim();
  let title = document.getElementById('note-edit-title').value.trim();
  const clipText = document.getElementById('note-edit-clip').value.trim();
  const content = document.getElementById('note-edit-content').value.trim();
  const tags = parseNoteTags(document.getElementById('note-edit-tags')?.value || '');
  const pinned = Boolean(document.getElementById('note-edit-pinned')?.checked);

  if (!title && !clipText && !content) {
    alert("筆記標題、引用內容或個人心得請至少填寫一項！");
    return;
  }

  if (!title) {
    if (clipText) {
      title = clipText.slice(0, 24).replace(/[\r\n]+/g, ' ') + '...';
    } else {
      title = `研讀筆記 (${new Date().toLocaleDateString()})`;
    }
  }

  if (editId) {
    // Update existing note
    const idx = state.userNotes.findIndex(n => n.id === editId);
    if (idx !== -1) {
      state.userNotes[idx].title = title;
      state.userNotes[idx].clipText = clipText;
      state.userNotes[idx].content = content;
      state.userNotes[idx].tags = tags;
      state.userNotes[idx].pinned = pinned;
      state.userNotes[idx].updatedAt = new Date().toISOString();
    }
  } else {
    // Create new note
    const newNote = {
      id: 'note_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      title: title,
      clipText: clipText,
      content: content,
      tags: tags,
      pinned: pinned,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    state.userNotes.unshift(newNote);
  }

  localStorage.setItem('ai_game_user_notes', JSON.stringify(state.userNotes));
  scheduleCloudPush();
  cancelNoteEditor();
  updateNotesBadge();
  filterNotesList();
}

function editNote(noteId) {
  const note = state.userNotes.find(n => n.id === noteId);
  if (!note) return;
  openNewNoteEditor(note);
}

function deleteNote(noteId) {
  if (!confirm("確定要刪除這則筆記嗎？此動作無法復原。")) return;
  state.userNotes = state.userNotes.filter(n => n.id !== noteId);
  localStorage.setItem('ai_game_user_notes', JSON.stringify(state.userNotes));
  scheduleCloudPush();
  updateNotesBadge();
  filterNotesList();
}

function copyNoteContent(noteId, btnEl = null) {
  const note = state.userNotes.find(n => n.id === noteId);
  if (!note) return;

  const tags = parseNoteTags(note.tags);
  let text = `【筆記標題】${note.title}\n`;
  if (tags.length > 0) {
    text += `【標籤】${tags.map(t => '#' + t).join(' ')}\n`;
  }
  if (note.content) {
    text += `\n【個人心得】\n${note.content}\n`;
  }
  if (note.clipText) {
    text += `\n【引用片段】\n${note.clipText}\n`;
  }

  const showCopied = () => {
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = '✔ 已複製';
      btnEl.classList.add('copied');
      setTimeout(() => {
        btnEl.textContent = orig;
        btnEl.classList.remove('copied');
      }, 1500);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(showCopied).catch(() => {
      alert("複製失敗，請手動選取文字複製。");
    });
  } else {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showCopied();
    } catch {
      alert("複製失敗，請手動選取文字複製。");
    }
  }
}

function filterNotesList() {
  const input = document.getElementById('notes-search-input');
  const q = input ? input.value : '';
  renderNotesList(q);
}

function renderNotesList(filterText = '') {
  const container = document.getElementById('notes-list-container');
  if (!container) return;
  renderNotesTagFilters();
  container.innerHTML = '';

  const q = (filterText || '').toLowerCase().trim();
  const list = (state.userNotes || [])
    .filter(n => {
      const tags = parseNoteTags(n.tags);
      if (activeNoteTagFilter === '__pinned__' && !n.pinned) return false;
      if (activeNoteTagFilter !== 'all' && activeNoteTagFilter !== '__pinned__' && !tags.includes(activeNoteTagFilter)) {
        return false;
      }
      if (!q) return true;
      return (n.title && n.title.toLowerCase().includes(q)) ||
             (n.clipText && n.clipText.toLowerCase().includes(q)) ||
             (n.content && n.content.toLowerCase().includes(q)) ||
             tags.some(t => t.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0);
    });

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-box" style="padding: 30px 10px;">
        <div class="empty-icon" style="font-size: 2.2rem;">📝</div>
        <h4 style="font-size: 1rem; color: var(--text-main);">${q || activeNoteTagFilter !== 'all' ? '找不到符合條件的筆記' : '目前尚無研讀筆記'}</h4>
        <p style="margin-top: 6px; font-size: 0.82rem; color: var(--text-muted); line-height: 1.6;">
          ${q || activeNoteTagFilter !== 'all' ? '請嘗試清除篩選標籤或更換搜尋關鍵字。' : '在答題時點擊「<strong>📝 擷取本題至筆記</strong>」，或在錯題解析點擊「<strong>📝 擷取至筆記</strong>」，也可反白網頁任意文字並點擊「<strong>✂️ 摘錄選取文字</strong>」！'}
        </p>
      </div>
    `;
    return;
  }

  list.forEach((n, idx) => {
    const card = document.createElement('div');
    card.className = `notes-card${n.pinned ? ' is-pinned' : ''}`;
    const displayDate = n.updatedAt || n.createdAt;
    const dateObj = new Date(displayDate);
    const dateFormatted = dateObj.toLocaleDateString() + ' ' + dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const tags = parseNoteTags(n.tags);

    const tagsHtml = tags.length > 0
      ? `<div class="notes-card-tags">${tags.map(t => `<button type="button" class="note-tag-pill" data-filter-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join('')}</div>`
      : '';

    let contentHtml = '';
    if (n.content) {
      contentHtml = `
        <div class="notes-user-thoughts">
          ${escapeHtml(n.content)}
        </div>
      `;
    }

    let clipHtml = '';
    if (n.clipText) {
      const clipLen = Array.from(n.clipText).length;
      const shouldCollapse = clipLen > 120 || n.clipText.split('\n').length > 4;
      if (shouldCollapse) {
        clipHtml = `
          <details class="notes-clipped-quote notes-clipped-collapsible">
            <summary>📌 展開引用題目與解析片段（共 ${clipLen} 字）</summary>
            <div class="notes-clipped-body">${escapeHtml(n.clipText)}</div>
          </details>
        `;
      } else {
        clipHtml = `
          <div class="notes-clipped-quote">
            <div class="notes-clipped-label">📌 引用片段</div>
            <div class="notes-clipped-body">${escapeHtml(n.clipText)}</div>
          </div>
        `;
      }
    }

    card.innerHTML = `
      <div class="notes-card-head">
        <div class="notes-card-title-wrap">
          ${n.pinned ? '<span class="note-pinned-badge" title="已置頂">📌 置頂</span>' : ''}
          <h4 class="notes-card-title">${escapeHtml(n.title || '無標題筆記')}</h4>
        </div>
        <span class="notes-card-index">#${list.length - idx}</span>
      </div>
      ${tagsHtml}
      ${contentHtml}
      ${clipHtml}
      <div class="notes-footer-row">
        <span>🕒 ${dateFormatted}</span>
        <div class="notes-card-actions">
          <button type="button" class="btn-secondary notes-mini-btn ${n.pinned ? 'is-active' : ''}" data-action="pin" title="${n.pinned ? '取消置頂' : '置頂筆記'}">📌</button>
          <button type="button" class="btn-secondary notes-mini-btn" data-action="copy" title="複製筆記文字">📋 複製</button>
          <button type="button" class="btn-secondary notes-mini-btn" data-action="edit">✏️ 編輯</button>
          <button type="button" class="btn-secondary notes-mini-btn is-danger" data-action="delete">🗑️</button>
        </div>
      </div>
    `;
    card.querySelectorAll('[data-filter-tag]').forEach(tagBtn => {
      tagBtn.addEventListener('click', () => setNoteTagFilter(tagBtn.dataset.filterTag));
    });
    card.querySelector('[data-action="pin"]').addEventListener('click', () => togglePinNote(n.id));
    const copyBtn = card.querySelector('[data-action="copy"]');
    copyBtn.addEventListener('click', () => copyNoteContent(n.id, copyBtn));
    card.querySelector('[data-action="edit"]').addEventListener('click', () => editNote(n.id));
    card.querySelector('[data-action="delete"]').addEventListener('click', () => deleteNote(n.id));
    container.appendChild(card);
  });
}

// Keyboard shortcuts for Note Editor (Ctrl/Cmd + Enter to save, Esc to cancel/close)
document.addEventListener('keydown', (e) => {
  const editor = document.getElementById('note-editor-card');
  const drawer = document.getElementById('notes-drawer');
  const isEditorOpen = editor && editor.style.display !== 'none';
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && isEditorOpen) {
    e.preventDefault();
    saveCurrentNote();
  } else if (e.key === 'Escape' && drawer && drawer.classList.contains('open')) {
    if (isEditorOpen) {
      cancelNoteEditor();
    } else {
      closeNotesDrawer();
    }
  }
});

function clipQuestionToNotes(q, extraInfo = '') {
  if (!q) return;

  let clip = `【試題來源】${q.year}年 · ${q.subject} · Q${q.number}\n`;
  if (q.analysis && q.analysis.category) {
    clip += `【考點分類】${q.analysis.category} (${q.analysis.difficulty || '一般'})\n`;
  }
  clip += `\n【題目】\n${q.question}\n\n`;

  if (q.options) {
    clip += `【選項】\n`;
    ['A', 'B', 'C', 'D'].forEach(letter => {
      if (q.options[letter]) {
        const isAns = (letter === q.answer) ? ' ✔️ (正解)' : '';
        clip += `(${letter}) ${q.options[letter]}${isAns}\n`;
      }
    });
    clip += `\n`;
  }

  clip += `【官方正解】(${q.answer}) ${q.options && q.options[q.answer] ? q.options[q.answer] : ''}\n`;

  if (extraInfo) {
    clip += `\n${extraInfo}\n`;
  }

  const coreConcept = (state.postQuizAiExplanations && state.postQuizAiExplanations.get(q.id)) ||
    (q.analysis && q.analysis.core_concept) || '';

  if (coreConcept) {
    clip += `\n【核心觀念剖析】\n${coreConcept}\n`;
  }

  if (q.analysis && q.analysis.option_breakdown) {
    clip += `\n【各選項與干擾項剖析】\n`;
    ['A', 'B', 'C', 'D'].forEach(letter => {
      if (q.analysis.option_breakdown[letter]) {
        clip += `• ${q.analysis.option_breakdown[letter]}\n`;
      }
    });
  }

  if (q.ragSource) {
    clip += `\n【知識庫教材出處依據】\n${q.ragSource}\n`;
  }

  const defaultTitle = `[考點] ${coreConcept ? coreConcept.slice(0, 30) : ('Q' + q.number + ' ' + (q.subject || ''))}`;

  const defaultTags = [];
  if (q.analysis && q.analysis.category) defaultTags.push(q.analysis.category);
  else if (q.subject) defaultTags.push(q.subject);

  openNotesDrawer();
  openNewNoteEditor({
    title: defaultTitle,
    tags: defaultTags,
    clipText: clip.trim(),
    content: ''
  });
}

function clipCurrentQuestionToNotes() {
  const isQuizActive = document.getElementById('quiz-view').classList.contains('active');
  if (isQuizActive && state.activeQuestions && state.activeQuestions[state.currentIndex]) {
    const questionUnit = state.activeQuestions[state.currentIndex];
    const q = Array.isArray(questionUnit.sub_questions)
      ? questionUnit.sub_questions[state.currentSubQuestionIndex]
      : questionUnit;
    clipQuestionToNotes(q);
  } else {
    // If not in active quiz, check if we have any recently answered questions
    if (state.userAnswers && state.userAnswers.length > 0) {
      const lastAnswer = state.userAnswers[state.userAnswers.length - 1];
      clipQuestionToNotes(lastAnswer.question);
    } else {
      openNotesDrawer();
      openNewNoteEditor({
        title: '新增研讀筆記',
        clipText: '',
        content: ''
      });
    }
  }
}

function clipMistakeToNotes(questionId, selectedOpt = '', bankId = null) {
  let q = null;
  // Look in user answers first
  const ansObj = state.userAnswers.find(a => a.question && a.question.id === questionId &&
    (bankId === null || (a.question.bankId || '') === bankId));
  if (ansObj) {
    q = ansObj.question;
    if (!selectedOpt) selectedOpt = ansObj.selected;
  }
  // Look in mistake history
  if (!q) {
    q = state.mistakeHistory.find(m => m.id === questionId &&
      (bankId === null || (m.bankId || '') === bankId));
  }
  // Look in all questions
  if (!q) {
    q = state.allQuestions.find(item => item.id === questionId &&
      (bankId === null || (item.bankId || '') === bankId));
  }

  if (!q) {
    alert("找不到該題目的詳細資料！");
    return;
  }

  let extra = '';
  if (selectedOpt) {
    extra = `【作答記錄】❌ 您的選擇: (${selectedOpt}) | ✔️ 官方正解: (${q.answer})`;
  }

  clipQuestionToNotes(q, extra);
}

function clipSelectedText() {
  const sel = window.getSelection().toString().trim();
  if (!sel) {
    alert("請先用滑鼠反白選取網頁上的任何題目、答案、觀念解析或文字，再點擊此按鈕！");
    return;
  }

  openNotesDrawer();
  openNewNoteEditor({
    title: `[重點摘錄] ${sel.slice(0, 22).replace(/[\r\n]+/g, ' ')}...`,
    clipText: sel,
    content: ''
  });
}

function exportNotesMarkdown() {
  if (!state.userNotes || state.userNotes.length === 0) {
    alert("目前筆記本尚無任何筆記可供匯出！可以在答題中點擊「📝 擷取本題」或隨時按「➕ 新增筆記」來建立筆記。");
    return;
  }

  let md = `# 📚 題庫隨機抽題系統 · 個人研讀與考點筆記總整理\n\n`;
  md += `> 匯出時間：${new Date().toLocaleString()}  \n`;
  md += `> 筆記篇數：共 ${state.userNotes.length} 則筆記  \n\n`;
  md += `---\n\n`;
  md += `## 📑 筆記目錄 (Table of Contents)\n\n`;
  state.userNotes.forEach((n, idx) => {
    md += `${idx + 1}. [${n.title || '無標題筆記'}](#note-${idx + 1})\n`;
  });
  md += `\n---\n\n`;

  state.userNotes.forEach((n, idx) => {
    const tags = parseNoteTags(n.tags);
    const pinPrefix = n.pinned ? '📌 [置頂] ' : '';
    md += `### <a id="note-${idx + 1}"></a>${pinPrefix}筆記 ${idx + 1}：${n.title || '無標題筆記'}\n\n`;
    if (tags.length > 0) {
      md += `- **標籤**：${tags.map(t => `\`#${t}\``).join(' ')}\n`;
    }
    md += `- **建立時間**：${new Date(n.createdAt).toLocaleString()}\n`;
    if (n.updatedAt && n.updatedAt !== n.createdAt) {
      md += `- **最後編輯**：${new Date(n.updatedAt).toLocaleString()}\n`;
    }
    md += `\n`;
    if (n.clipText) {
      md += `#### 📖 引用試題 / 正解 / 解析片段：\n\n`;
      md += `\`\`\`text\n${n.clipText}\n\`\`\`\n\n`;
    }
    if (n.content) {
      md += `#### 💡 個人研讀心得 / 記憶要點：\n\n${n.content}\n\n`;
    }
    md += `---\n\n`;
  });

  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const dateStr = new Date().toISOString().slice(0, 10);
  a.download = `題庫隨機抽題系統_個人研讀筆記_${dateStr}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ==========================================
// --- 12. Multi-Domain Question Banks Management (多領域題庫管理) ---
// ==========================================

function renderBanksGrid() {
  const container = document.getElementById('banks-grid');
  const banner = document.getElementById('active-bank-banner');
  const totalCountBadge = document.getElementById('banks-total-count');
  if (totalCountBadge) totalCountBadge.textContent = state.questionBanks.length;
  const mobileBanksCount = document.getElementById('mobile-banks-count');
  if (mobileBanksCount) {
    mobileBanksCount.textContent = state.questionBanks.length;
    mobileBanksCount.style.display = state.questionBanks.length > 0 ? 'inline-flex' : 'none';
  }

  const activeBank = getActiveBank();

  // Active Bank Top Status Banner
  if (banner) {
    banner.innerHTML = `
      <div style="display: flex; align-items: center; gap: 16px;">
        <span style="font-size: 2.4rem;">${activeBank.icon || '📘'}</span>
        <div>
          <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
            <h3 style="margin: 0; font-size: 1.25rem; font-weight: 800; color: #fff;">${escapeHtml(activeBank.name)}</h3>
            <span class="bank-active-tag">✔️ 當前使用中</span>
            <span class="badge" style="background:rgba(56, 189, 248, 0.15); color:#38bdf8;">🏷️ ${escapeHtml(activeBank.domain || '一般領域')}</span>
          </div>
          <p style="margin: 6px 0 0 0; font-size: 0.86rem; color: var(--text-muted); line-height: 1.5;">${escapeHtml(activeBank.desc || '暫無簡介說明')}</p>
        </div>
      </div>
      <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <div style="background: rgba(0,0,0,0.3); padding: 8px 16px; border-radius: 8px; border: 1px solid var(--border-color); text-align: center;">
          <div style="color: var(--accent-cyan); font-weight: 800; font-size: 1.2rem;">${state.allQuestions.length}</div>
          <div style="font-size: 0.75rem; color: var(--text-muted);">收錄考題</div>
        </div>
        <button class="btn-primary" style="padding: 10px 18px;" onclick="switchView('lobby')">🎯 進入隨機抽題</button>
        <button class="btn-secondary" style="padding: 10px 18px;" onclick="switchView('studio')">🛠️ 題庫工坊出題</button>
      </div>
    `;
  }

  if (!container) return;
  container.innerHTML = '';

  state.questionBanks.forEach(bank => {
    const isActive = bank.id === state.activeBankId;
    
    // Count questions for this bank
    const deletedSet = new Set(bank.deletedQuestionIds || []);
    const baseCount = (window.QUIZ_DATA || []).filter(q => !deletedSet.has(q.id)).length;
    const customCount = (bank.customQuestions || []).filter(q => !deletedSet.has(q.id)).length;
    const count = baseCount + customCount;

    const card = document.createElement('div');
    card.className = `bank-card ${isActive ? 'is-active' : ''}`;
    card.innerHTML = `
      <div class="bank-card-header">
        <span class="bank-card-icon">${bank.icon || '📘'}</span>
        ${isActive ? `<span class="bank-active-tag">✔️ 使用中</span>` : `
          <button class="btn-secondary" style="padding: 5px 12px; font-size: 0.82rem;" onclick="switchQuestionBank('${bank.id}')">
            🔄 切換至此題庫
          </button>
        `}
      </div>

      <div>
        <span class="bank-card-domain">🏷️ ${escapeHtml(bank.domain || '自訂領域')}</span>
        <h4 class="bank-card-title">${escapeHtml(bank.name)}</h4>
      </div>

      <p class="bank-card-desc">${escapeHtml(bank.desc || '無簡介說明')}</p>

      <div class="bank-card-meta">
        <span>收錄：<strong style="color:var(--text-main);">${count}</strong> 題</span>
        <span>${bank.isDefault ? '🌟 官方全真核心' : '📂 自訂專屬題庫'}</span>
      </div>

      <div class="bank-card-actions">
        ${!isActive ? `
          <button class="btn-primary" style="flex:1; padding:7px 12px; font-size:0.82rem;" onclick="switchQuestionBank('${bank.id}')">🚀 切換並抽題</button>
        ` : `
          <button class="btn-primary" style="flex:1; padding:7px 12px; font-size:0.82rem; background:var(--accent-gradient); color:#000;" onclick="switchView('lobby')">🎯 進入隨機抽題</button>
        `}
        <button class="btn-secondary" style="padding:7px 12px; font-size:0.82rem;" onclick="openEditBankModal('${bank.id}')" title="編輯題庫名稱與說明">✏️ 編輯</button>
        <button class="btn-secondary" style="padding:7px 12px; font-size:0.82rem;" onclick="exportBankJson('${bank.id}')" title="匯出此題庫為 JSON">📤 匯出</button>
        ${!bank.isDefault ? `
          <button class="btn-secondary" style="padding:7px 10px; font-size:0.82rem; color:var(--accent-red);" onclick="deleteBank('${bank.id}')" title="刪除此題庫">🗑️</button>
        ` : ''}
      </div>
    `;
    container.appendChild(card);
  });
}

function openCreateBankModal() {
  document.getElementById('bank-modal-title').textContent = '➕ 建立新領域題庫';
  document.getElementById('bank-edit-id').value = '';
  document.getElementById('bank-form-name').value = '';
  document.getElementById('bank-form-domain').value = '';
  document.getElementById('bank-form-icon').value = '📘';
  document.getElementById('bank-form-desc').value = '';
  document.getElementById('bank-initial-options-group').style.display = 'block';
  document.getElementById('bank-form-init-choice').value = 'empty';

  document.getElementById('bank-editor-modal').classList.add('show');
}

function openEditBankModal(bankId) {
  const bank = state.questionBanks.find(b => b.id === bankId);
  if (!bank) return;

  document.getElementById('bank-modal-title').textContent = `✏️ 編輯題庫資訊 · ${bank.name}`;
  document.getElementById('bank-edit-id').value = bank.id;
  document.getElementById('bank-form-name').value = bank.name || '';
  document.getElementById('bank-form-domain').value = bank.domain || '';
  document.getElementById('bank-form-icon').value = bank.icon || '📘';
  document.getElementById('bank-form-desc').value = bank.desc || '';
  document.getElementById('bank-initial-options-group').style.display = 'none';

  document.getElementById('bank-editor-modal').classList.add('show');
}

function closeBankEditorModal() {
  const modal = document.getElementById('bank-editor-modal');
  if (modal) modal.classList.remove('show');
}

function setBankDomain(domain) {
  const input = document.getElementById('bank-form-domain');
  if (input) input.value = domain;
}

function setBankIcon(icon) {
  const input = document.getElementById('bank-form-icon');
  if (input) input.value = icon;
}

function saveBankForm() {
  const editId = document.getElementById('bank-edit-id').value.trim();
  const name = document.getElementById('bank-form-name').value.trim();
  const domain = document.getElementById('bank-form-domain').value.trim();
  const icon = document.getElementById('bank-form-icon').value.trim() || '📘';
  const desc = document.getElementById('bank-form-desc').value.trim();
  const initChoice = document.getElementById('bank-form-init-choice').value;

  if (!name) {
    alert("請輸入題庫名稱！");
    return;
  }
  if (!domain) {
    alert("請輸入所屬領域或學科分類！");
    return;
  }

  if (editId) {
    // Edit existing bank
    const bank = state.questionBanks.find(b => b.id === editId);
    if (bank) {
      bank.name = name;
      bank.domain = domain;
      bank.icon = icon;
      bank.desc = desc;
      saveBanksToStorage();
      updateBankBadges();
      refreshQuestionBankViews();
      closeBankEditorModal();
      alert("💾 題庫資訊已成功更新！");
    }
  } else {
    // Create brand new bank
    let initialQs = [];
    if (initChoice === 'copy_current') {
      initialQs = state.allQuestions.map((q, idx) => ({
        ...q,
        id: `copied_${Date.now()}_${idx}`,
        number: idx + 1,
        isCustom: true
      }));
    }

    const newId = `bank_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
    const newBank = {
      id: newId,
      name: name,
      domain: domain,
      icon: icon,
      desc: desc,
      isDefault: false,
      createdAt: new Date().toISOString(),
      customQuestions: initialQs,
      studyMaterials: [],
      editedQuestions: {},
      deletedQuestionIds: []
    };

    state.questionBanks.push(newBank);
    saveBanksToStorage();
    closeBankEditorModal();
    switchQuestionBank(newId);
    alert(`🎉 成功建立新領域題庫「${name}」！已自動為您切換至此題庫。`);
  }
}

async function deleteBank(bankId) {
  const bank = state.questionBanks.find(b => b.id === bankId);
  if (!bank) return;

  if (state.questionBanks.length <= 1) {
    alert("至少需保留一個領域題庫！");
    return;
  }

  if (!confirm(`確定要刪除題庫「${bank.name}」嗎？\n此動作將會永久刪除此題庫的所有題目、學習資料與改動，無法復原！`)) {
    return;
  }

  const previousBanks = state.questionBanks;
  const previousActiveBankId = state.activeBankId;
  const studyMaterialFileIds = (bank.studyMaterials || [])
    .filter(material => material.fileName)
    .map(material => material.id);
  state.questionBanks = state.questionBanks.filter(b => b.id !== bankId);
  if (state.activeBankId === bankId) {
    state.activeBankId = state.questionBanks[0].id;
  }
  try {
    saveBanksToStorage();
  } catch (error) {
    state.questionBanks = previousBanks;
    state.activeBankId = previousActiveBankId;
    console.error('Failed to delete question bank:', error);
    alert(`❌ 刪除失敗：${error.message || '瀏覽器儲存失敗'}。`);
    return;
  }
  try {
    await deleteStudyMaterialFiles(studyMaterialFileIds);
  } catch (error) {
    console.error('Failed to clear deleted bank study material files:', error);
    alert(`⚠️ 題庫已刪除，但部分學習資料檔案未能從瀏覽器儲存區清理：${error.message || '未知錯誤'}。`);
  }
  syncStateWithActiveBank();

  updateBankBadges();
  renderLobbyStats();
  renderLobbyHero();
  renderStudioQuestions();
  renderBanksGrid();
  alert(`題庫「${bank.name}」已成功刪除。`);
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('無法將學習資料檔案加入 JSON 匯出。'));
        return;
      }
      resolve(reader.result);
    };
    reader.onerror = () => reject(reader.error || new Error('讀取學習資料匯出檔案失敗。'));
    reader.readAsDataURL(file);
  });
}

async function dataUrlToFile(dataUrl, fileName, mimeType) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    throw new Error(`學習資料「${fileName}」的匯出內容格式無效。`);
  }
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  return new File([blob], fileName, { type: mimeType || blob.type });
}

async function exportBankJson(bankId) {
  const bank = state.questionBanks.find(b => b.id === bankId);
  if (!bank) return;

  try {
    const studyMaterials = [];
    for (const material of bank.studyMaterials || []) {
      if (!material.fileName) {
        studyMaterials.push(material);
        continue;
      }
      const storedFile = await getStudyMaterialFile(material.id);
      if (!storedFile || !storedFile.file) {
        throw new Error(`找不到學習資料「${material.fileName}」的原始檔案，無法完整匯出。`);
      }
      studyMaterials.push({
        ...material,
        fileData: await fileToDataUrl(storedFile.file)
      });
    }

    const exportData = {
      version: '2.0',
      type: 'ai_game_question_bank',
      exportedAt: new Date().toISOString(),
      bank: {
        id: bank.id,
        name: bank.name,
        domain: bank.domain,
        icon: bank.icon,
        desc: bank.desc,
        isDefault: bank.isDefault
      },
      questions: getQuestionsForBank(bank),
      studyMaterials
    };

    const jsonStr = JSON.stringify(exportData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const dateStr = new Date().toISOString().slice(0, 10);
    a.download = `${bank.name.replace(/[\\/:*?"<>|]/g, '_')}_題庫匯出_${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    console.error('Failed to export question bank:', error);
    alert(`❌ 匯出失敗：${error.message || '無法匯出題庫'}。`);
  }
}

function triggerImportBankJson() {
  const input = document.getElementById('bank-json-file-input');
  if (input) {
    input.value = '';
    input.click();
  }
}

function handleBankJsonFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async function(e) {
    const storedMaterialIds = [];
    let importedBank = null;
    try {
      const data = JSON.parse(e.target.result);
      let bankInfo = null;
      let questions = [];

      if (data.type === 'ai_game_question_bank' && data.bank) {
        bankInfo = data.bank;
        questions = data.questions || [];
      } else if (Array.isArray(data)) {
        questions = data;
        const bankName = file.name.replace(/\.json$/i, '');
        bankInfo = {
          name: bankName,
          domain: '匯入領域',
          icon: '📥',
          desc: `由檔案 ${file.name} 匯入，共收錄 ${questions.length} 題。`
        };
      } else if (data.questions && Array.isArray(data.questions)) {
        questions = data.questions;
        const bankName = file.name.replace(/\.json$/i, '');
        bankInfo = {
          name: data.name || bankName,
          domain: data.domain || '自訂領域',
          icon: data.icon || '📥',
          desc: data.desc || `由檔案匯入，共收錄 ${questions.length} 題。`
        };
      } else {
        alert("無法辨識此 JSON 題庫檔案格式！請確認檔案格式是否正確。");
        return;
      }

      const newId = `bank_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
      const sourceMaterials = Array.isArray(data.studyMaterials) ? data.studyMaterials : [];
      const studyMaterials = [];
      for (let index = 0; index < sourceMaterials.length; index++) {
        const item = sourceMaterials[index];
        if (!item || typeof item !== 'object') continue;
        const materialId = `study_material_${newId}_${index}`;
        if (typeof item.fileData === 'string') {
          const fileName = String(item.fileName || item.title || '學習資料');
          const importedFile = await dataUrlToFile(item.fileData, fileName, item.mimeType);
          await saveStudyMaterialFile(materialId, importedFile);
          storedMaterialIds.push(materialId);
          studyMaterials.push({
            id: materialId,
            title: String(item.title || fileName),
            fileName,
            mimeType: item.mimeType || importedFile.type,
            size: importedFile.size,
            createdAt: item.createdAt || new Date().toISOString()
          });
        } else if (typeof item.content === 'string') {
          studyMaterials.push({
            id: materialId,
            title: String(item.title || '未命名學習資料'),
            content: item.content,
            sourceName: String(item.sourceName || 'JSON 匯入'),
            createdAt: item.createdAt || new Date().toISOString()
          });
        }
      }

      importedBank = {
        id: newId,
        name: bankInfo.name || '匯入題庫',
        domain: bankInfo.domain || '自訂學科',
        icon: bankInfo.icon || '📘',
        desc: bankInfo.desc || '',
        isDefault: false,
        createdAt: new Date().toISOString(),
        customQuestions: normalizeParsedQuestions(questions),
        studyMaterials,
        editedQuestions: {},
        deletedQuestionIds: []
      };

      state.questionBanks.push(importedBank);
      saveBanksToStorage();
      switchQuestionBank(newId);
      alert(`🎉 成功匯入題庫「${importedBank.name}」，共 ${importedBank.customQuestions.length} 道考題及 ${importedBank.studyMaterials.length} 份學習資料！已自動為您切換至此題庫。`);
    } catch (err) {
      if (importedBank) {
        state.questionBanks = state.questionBanks.filter(bank => bank.id !== importedBank.id);
      }
      if (storedMaterialIds.length) {
        try {
          await deleteStudyMaterialFiles(storedMaterialIds);
        } catch (cleanupError) {
          console.error('Failed to clean up imported study material files:', cleanupError);
        }
      }
      console.error("Import error:", err);
      alert(`❌ 匯入失敗：${err.message}`);
    }
  };
  reader.readAsText(file);
}

// Helper Utilities
function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function escapeHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ==========================================
// --- 13. Cloud Sync Engine (手機 ↔ 電腦即時資料同步) ---
// ==========================================

const CLOUD_SYNC_ROOM_KEY = 'ai_game_sync_room';
const CLOUD_SYNC_UPDATED_KEY = 'ai_game_sync_updated_at';
const CLOUD_SYNC_POLL_MS = 10000;

const cloudSyncState = {
  enabled: false,
  roomId: 'default',
  lastSyncedAt: Number(localStorage.getItem(CLOUD_SYNC_UPDATED_KEY) || '0') || 0,
  pushTimer: null,
  pollTimer: null,
  inFlightPush: false,
  inFlightPull: false,
  applyingRemote: false,
  clientId: `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
};

function sanitizeSyncRoomId(raw) {
  const cleaned = String(raw || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.slice(0, 80) || 'default';
}

function isCloudSyncSupported() {
  return typeof window !== 'undefined' &&
    typeof fetch === 'function' &&
    window.location &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:');
}

function setSyncStatusUi(label, title = '') {
  const labelEl = document.getElementById('sync-status-label');
  const btnEl = document.getElementById('sync-status-btn');
  if (labelEl) labelEl.textContent = label;
  if (btnEl && title) btnEl.title = title;
}

function buildCloudSyncPayload() {
  const questionBanksSerialized = localStorage.getItem('ai_game_question_banks') ||
    serializeQuestionBanks(state.questionBanks);
  return {
    clientId: cloudSyncState.clientId,
    questionBanksSerialized,
    activeBankId: state.activeBankId,
    mistakeHistory: state.mistakeHistory || [],
    stageStars: state.stageStars || {},
    userNotes: state.userNotes || []
  };
}

function hasMeaningfulLocalData() {
  const hasQuestions = (state.questionBanks || []).some(bank =>
    (Array.isArray(bank.customQuestions) && bank.customQuestions.length > 0) ||
    (Array.isArray(bank.studyMaterials) && bank.studyMaterials.length > 0)
  );
  return hasQuestions ||
    (state.questionBanks || []).length > 1 ||
    (state.mistakeHistory || []).length > 0 ||
    (state.userNotes || []).length > 0 ||
    Object.keys(state.stageStars || {}).length > 0;
}

function applyCloudPayload(payload, updatedAt) {
  if (!payload || typeof payload !== 'object') return;
  cloudSyncState.applyingRemote = true;
  try {
    if (typeof payload.questionBanksSerialized === 'string') {
      const parsed = parseQuestionBanksStorage(payload.questionBanksSerialized);
      if (Array.isArray(parsed.banks) && parsed.banks.length > 0) {
        state.questionBanks = parsed.banks;
        localStorage.setItem('ai_game_question_banks', payload.questionBanksSerialized);
      }
    }
    if (typeof payload.activeBankId === 'string' && payload.activeBankId) {
      state.activeBankId = payload.activeBankId;
      localStorage.setItem('ai_game_active_bank_id', state.activeBankId);
    }
    if (Array.isArray(payload.mistakeHistory)) {
      state.mistakeHistory = payload.mistakeHistory;
      localStorage.setItem('ai_game_mistakes', JSON.stringify(state.mistakeHistory));
    }
    if (payload.stageStars && typeof payload.stageStars === 'object') {
      state.stageStars = payload.stageStars;
      localStorage.setItem('ai_game_stage_stars', JSON.stringify(state.stageStars));
    }
    if (Array.isArray(payload.userNotes)) {
      state.userNotes = payload.userNotes;
      localStorage.setItem('ai_game_user_notes', JSON.stringify(state.userNotes));
    }
    cloudSyncState.lastSyncedAt = Number(updatedAt) || Date.now();
    localStorage.setItem(CLOUD_SYNC_UPDATED_KEY, String(cloudSyncState.lastSyncedAt));

    syncStateWithActiveBank();
    updateBankBadges();
    renderLobbyStats();
    renderLobbyHero();
    renderStagesGrid();
    renderPapersGrid();
    renderMistakesNotebook();
    renderStudioQuestions();
    renderBanksGrid();
    updateNotesBadge();
    renderNotesList();
  } finally {
    cloudSyncState.applyingRemote = false;
  }
}

function scheduleCloudPush() {
  if (cloudSyncState.applyingRemote) return;
  const now = Date.now();
  cloudSyncState.lastSyncedAt = now;
  localStorage.setItem(CLOUD_SYNC_UPDATED_KEY, String(now));
  if (!cloudSyncState.enabled) return;

  if (cloudSyncState.pushTimer) clearTimeout(cloudSyncState.pushTimer);
  setSyncStatusUi('同步中...', `同步代碼：${cloudSyncState.roomId}`);
  cloudSyncState.pushTimer = setTimeout(() => {
    cloudSyncState.pushTimer = null;
    pushCloudState();
  }, 600);
}

async function pushCloudState() {
  if (!cloudSyncState.enabled || cloudSyncState.inFlightPush) return false;
  cloudSyncState.inFlightPush = true;
  try {
    const updatedAt = cloudSyncState.lastSyncedAt || Date.now();
    const res = await fetch(`/api/sync/${encodeURIComponent(cloudSyncState.roomId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updatedAt,
        payload: buildCloudSyncPayload()
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cloudSyncState.lastSyncedAt = Number(data.updatedAt) || updatedAt;
    localStorage.setItem(CLOUD_SYNC_UPDATED_KEY, String(cloudSyncState.lastSyncedAt));
    setSyncStatusUi('已同步', `雲端同步中（代碼：${cloudSyncState.roomId}）`);
    return true;
  } catch (error) {
    console.warn('Cloud sync push failed:', error);
    setSyncStatusUi('待同步', '雲端連線異常，稍後重試');
    return false;
  } finally {
    cloudSyncState.inFlightPush = false;
  }
}

async function pullCloudState({ initial = false, force = false } = {}) {
  if (!cloudSyncState.enabled || cloudSyncState.inFlightPull || cloudSyncState.inFlightPush) return false;
  // Avoid disrupting active typing during background polling
  if (!initial && !force) {
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) {
      return false;
    }
  }
  cloudSyncState.inFlightPull = true;
  try {
    const sinceQuery = !initial && !force && cloudSyncState.lastSyncedAt
      ? `?since=${cloudSyncState.lastSyncedAt}`
      : '';
    const res = await fetch(`/api/sync/${encodeURIComponent(cloudSyncState.roomId)}${sinceQuery}`, {
      cache: 'no-store'
    });
    if (res.status === 304) {
      setSyncStatusUi('已同步', `雲端同步中（代碼：${cloudSyncState.roomId}）`);
      return true;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.exists) {
      if (hasMeaningfulLocalData()) {
        await pushCloudState();
      } else {
        setSyncStatusUi('已同步', `雲端同步已連線（代碼：${cloudSyncState.roomId}）`);
      }
      return true;
    }
    const remoteUpdatedAt = Number(data.updatedAt) || 0;
    const isSelfUpdate = data.payload && data.payload.clientId === cloudSyncState.clientId;
    if (force || (remoteUpdatedAt > cloudSyncState.lastSyncedAt && !isSelfUpdate) || (!hasMeaningfulLocalData() && remoteUpdatedAt > 0)) {
      applyCloudPayload(data.payload, remoteUpdatedAt);
    } else if (initial && cloudSyncState.lastSyncedAt > remoteUpdatedAt && hasMeaningfulLocalData()) {
      await pushCloudState();
    }
    setSyncStatusUi('已同步', `雲端同步中（代碼：${cloudSyncState.roomId}）`);
    return true;
  } catch (error) {
    if (initial) {
      cloudSyncState.enabled = false;
      setSyncStatusUi('本機', '目前為本機離線模式（未偵測到同步伺服器）');
    }
    return false;
  } finally {
    cloudSyncState.inFlightPull = false;
  }
}

async function uploadStudyMaterialToCloud(materialId, file) {
  if (!cloudSyncState.enabled || !file) return;
  try {
    await fetch(
      `/api/sync/${encodeURIComponent(cloudSyncState.roomId)}/materials/${encodeURIComponent(materialId)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name || materialId)
        },
        body: file
      }
    );
  } catch (error) {
    console.warn('Failed to upload study material to cloud:', error);
  }
}

async function fetchStudyMaterialFromCloud(materialId) {
  if (!cloudSyncState.enabled) return null;
  try {
    const res = await fetch(
      `/api/sync/${encodeURIComponent(cloudSyncState.roomId)}/materials/${encodeURIComponent(materialId)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    const headerName = res.headers.get('X-File-Name');
    const fileName = headerName ? decodeURIComponent(headerName) : materialId;
    const mimeType = blob.type || res.headers.get('Content-Type') || 'application/octet-stream';
    const file = new File([blob], fileName, { type: mimeType });
    // Cache locally in IndexedDB for instant subsequent opens
    openStudyMaterialDatabase().then(database => {
      const tx = database.transaction('files', 'readwrite');
      tx.objectStore('files').put({ id: materialId, file, fileName, mimeType, size: file.size });
    }).catch(() => {});
    return { id: materialId, file, fileName, mimeType, size: file.size };
  } catch (error) {
    console.warn('Failed to fetch study material from cloud:', error);
    return null;
  }
}

async function deleteStudyMaterialFromCloud(materialId) {
  if (!cloudSyncState.enabled) return;
  try {
    await fetch(
      `/api/sync/${encodeURIComponent(cloudSyncState.roomId)}/materials/${encodeURIComponent(materialId)}`,
      { method: 'DELETE' }
    );
  } catch (error) {
    console.warn('Failed to delete study material from cloud:', error);
  }
}

async function initCloudSync() {
  if (!isCloudSyncSupported()) {
    cloudSyncState.enabled = false;
    setSyncStatusUi('本機', '目前以本機檔案開啟，資料僅儲存在此瀏覽器');
    return;
  }

  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get('sync');
  const savedRoom = localStorage.getItem(CLOUD_SYNC_ROOM_KEY);
  cloudSyncState.roomId = sanitizeSyncRoomId(urlRoom || savedRoom || 'default');
  localStorage.setItem(CLOUD_SYNC_ROOM_KEY, cloudSyncState.roomId);

  try {
    const health = await fetch('/api/health', { cache: 'no-store' });
    if (!health.ok) throw new Error('No sync backend');
    cloudSyncState.enabled = true;
    setSyncStatusUi('同步中...', `正在連線至同步代碼：${cloudSyncState.roomId}`);
    await pullCloudState({ initial: true });

    if (cloudSyncState.pollTimer) clearInterval(cloudSyncState.pollTimer);
    cloudSyncState.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        pullCloudState();
      }
    }, CLOUD_SYNC_POLL_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pullCloudState();
    });
    window.addEventListener('focus', () => pullCloudState());
  } catch (error) {
    cloudSyncState.enabled = false;
    setSyncStatusUi('本機', '目前為靜態離線模式（未連線至同步伺服器）');
  }
}

async function openCloudSyncDialog() {
  if (!cloudSyncState.enabled) {
    alert('目前為本機離線模式。\n請透過 python run.py 或已部署的線上網址開啟，即可啟用手機與電腦即時雲端同步！');
    return;
  }
  const nextRoom = prompt(
    `☁️ 跨裝置雲端同步（手機 ↔ 電腦）\n` +
    `目前同步代碼：${cloudSyncState.roomId}\n\n` +
    `• 直接按「確定」：立即手動同步最新資料\n` +
    `• 輸入新代碼（英數字、-、_）：切換同步空間\n` +
    `• 手機掃碼連線頁：${window.location.origin}/qr?sync=${encodeURIComponent(cloudSyncState.roomId)}`,
    cloudSyncState.roomId
  );
  if (nextRoom === null) return;
  const sanitized = sanitizeSyncRoomId(nextRoom);
  if (sanitized !== cloudSyncState.roomId) {
    cloudSyncState.roomId = sanitized;
    cloudSyncState.lastSyncedAt = 0;
    localStorage.setItem(CLOUD_SYNC_ROOM_KEY, sanitized);
    localStorage.setItem(CLOUD_SYNC_UPDATED_KEY, '0');
    setSyncStatusUi('同步中...', `切換至同步代碼：${sanitized}`);
    await pullCloudState({ initial: true, force: true });
    alert(`✅ 已切換至同步代碼「${sanitized}」並完成同步！`);
  } else {
    setSyncStatusUi('同步中...', `手動同步中（代碼：${cloudSyncState.roomId}）`);
    await pullCloudState({ force: true });
    await pushCloudState();
  }
}

// Auto start on load
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
