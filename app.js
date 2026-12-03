// 綠光與流求 Web 共筆 - 前端邏輯（Cloudflare Workers + D1 輕量輪詢版）
const API_BASE = ""; // 同源 Worker API；本機開發時可依需要覆寫
const POLL_INTERVAL_MS = 60000; // 前景分頁每 60 秒輕量輪詢 /api/meta，保護共用 D1 額度

let currentFile = "6.md";
let localDirHandle = null;
let localFallbackFiles = new Map(); // 支援 Zen / Firefox 資料夾讀取比對
let latestCloudContent = "";
let previousCloudContent = "";
let latestCloudAuthor = "";
let latestCloudUpdatedAt = "";
let latestCloudSha256 = "";
let currentDiffMode = "smart"; // 'smart' | 'rounds' | 'tail'
let diffSideBySide = true; // 預設開啟左右並排對照
let roundEditMode = "append_current"; // 'append_current' (補充當前回合) | 'new_next' (開啟下一回合)
let autoWriteLocal = false;
let pollTimer = null;
let lastMetaCheckAt = 0;
const knownOtherHashes = new Map();

// 初始化 Markdown-it
const md = window.markdownit({
  html: true,
  breaks: true,
  linkify: true
});

// DOM 元素快取
const badge = document.getElementById("connection-badge");
const authorRoleSelect = document.getElementById("author-role-select");
const chapterList = document.getElementById("chapter-list");
const settingList = document.getElementById("setting-list");
const currentFileDisplay = document.getElementById("current-filename");
const cloudMetaStatus = document.getElementById("cloud-meta-status");
const draftStatusDisplay = document.getElementById("draft-status");
const viewPanel = document.getElementById("view-panel");
const adminPanel = document.getElementById("admin-panel");
const markdownRender = document.getElementById("markdown-render");
const btnNewRound = document.getElementById("btn-new-round");
const btnToggleAdmin = document.getElementById("btn-toggle-admin");
const adminAlertDot = document.getElementById("admin-alert-dot");
const btnCloseAdmin = document.getElementById("btn-close-admin");
const btnSelectDir = document.getElementById("btn-select-dir");
const fallbackDirInput = document.getElementById("fallback-dir-input");
const btnWriteVault = document.getElementById("btn-write-vault");
const btnCopyLatestRound = document.getElementById("btn-copy-latest-round");
const btnDownloadCloudMd = document.getElementById("btn-download-cloud-md");
const btnMarkLocalSynced = document.getElementById("btn-mark-local-synced");
const selectedDirName = document.getElementById("selected-dir-name");
const diffSummaryBar = document.getElementById("diff-summary-bar");
const diffDisplay = document.getElementById("diff-display");
const btnDiffModeSmart = document.getElementById("btn-diff-mode-smart");
const btnDiffModeRounds = document.getElementById("btn-diff-mode-rounds");
const btnDiffModeTail = document.getElementById("btn-diff-mode-tail");
const autoWriteToggle = document.getElementById("auto-write-toggle");
const btnSyncAllLocal = document.getElementById("btn-sync-all-local");
const syncAllStatus = document.getElementById("sync-all-status");

// 頂部雲端警示橫幅元素
const cloudAlertBanner = document.getElementById("cloud-alert-banner");
const cloudAlertTitle = document.getElementById("cloud-alert-title");
const cloudAlertDetail = document.getElementById("cloud-alert-detail");
const btnAlertViewDiff = document.getElementById("btn-alert-view-diff");
const btnAlertJumpBottom = document.getElementById("btn-alert-jump-bottom");
const btnAlertCopyLatest = document.getElementById("btn-alert-copy-latest");
const btnAlertDismiss = document.getElementById("btn-alert-dismiss");

// 新增回合與優化元素快取
const newRoundSide = document.getElementById("new-round-side");
const newRoundTextarea = document.getElementById("new-round-textarea");
const newRoundPreview = document.getElementById("new-round-preview");
const newRoundTitle = document.getElementById("new-round-title");
const btnSwitchRoundMode = document.getElementById("btn-switch-round-mode");
const btnCancelRound = document.getElementById("btn-cancel-round");
const btnSubmitRound = document.getElementById("btn-submit-round");

// 防抖計時器
let newRoundDraftTimer = null;

function getCurrentAuthor() {
  return (authorRoleSelect && authorRoleSelect.value) || localStorage.getItem("green_umin_author_role") || "義捷";
}

// 啟動函式
window.addEventListener("DOMContentLoaded", async () => {
  const savedRole = localStorage.getItem("green_umin_author_role");
  if (authorRoleSelect && savedRole) {
    authorRoleSelect.value = savedRole;
  }
  initCloudSync();
  setupEventListeners();
  await refreshChapterListFromCloud(true);
});

// 從 Cloudflare D1 動態載入所有主線章節清單（例如新增 6.md, 7.md 時自動抓取並將最新章節排第一）
async function refreshChapterListFromCloud(loadNewest = false) {
  try {
    const res = await apiFetch("/api/meta");
    const files = (res && res.files) || [];
    files.forEach((f) => {
      if (f && f.id && f.content_hash) {
        knownOtherHashes.set(f.id, f.content_hash);
      }
    });
    if (files.length > 0) {
      const chapters = files
        .map((r) => r.id)
        .filter((id) => /^\d+\.md$/.test(id))
        .sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
      if (chapters.length > 0 && chapterList) {
        if (loadNewest) {
          currentFile = chapters[0];
        }
        chapterList.innerHTML = chapters
          .map((ch) => {
            const num = parseInt(ch, 10);
            const activeCls = ch === currentFile ? ' class="active"' : "";
            return `<li data-file="${ch}"${activeCls}>第 ${num} 章 (${ch})</li>`;
          })
          .join("");
      }
    }
  } catch (e) {
    console.warn("動態讀取章節列表失敗：", e);
  }
  loadDocument(currentFile);
}

// 播放清脆雙音提示音 (Web Audio API，免外部音檔)
function playNotificationSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.15, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.36);
    });
  } catch (e) {
    // 瀏覽器若未互動阻擋音效則靜默略過
  }
}

function formatLocalTime(isoStr) {
  if (!isoStr) return "未知時間";
  try {
    const d = new Date(isoStr);
    return d.toLocaleString("zh-TW", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    });
  } catch (e) {
    return isoStr;
  }
}

// 內容雜湊計算（正規化換行與頭尾空白，避免僅時間戳不同而內容相同時誤彈通知）
function contentHash(text) {
  const norm = String(text || "").replace(/\r\n/g, "\n").trim();
  let h = 5381;
  for (let i = 0; i < norm.length; i++) {
    h = ((h << 5) + h + norm.charCodeAt(i)) | 0;
  }
  return norm.length + ":" + (h >>> 0).toString(36);
}

function getSeenHash(filename) {
  return localStorage.getItem("seen_hash_" + filename);
}

function markSeen(filename, content) {
  if (filename && typeof content === "string") {
    localStorage.setItem("seen_hash_" + filename, contentHash(content));
  }
}

// 紀錄當前頂部警示橫幅所指向的目標檔案與內容（解決跨檔通知點開 Diff 仍停在舊檔的問題）
let alertTargetFile = null;
let alertTargetContent = null;

// 顯示醒目雲端更新警示
function triggerCloudAlert({ filename, author, updatedAt, isRealtime = false, summaryText = "", content = null }) {
  alertTargetFile = filename;
  alertTargetContent = content;
  const timeStr = formatLocalTime(updatedAt);
  if (cloudAlertBanner) {
    cloudAlertBanner.style.display = "flex";
    cloudAlertTitle.textContent = isRealtime
      ? `🔔 【即時新稿推播】${author || "共筆者"} 剛送出了《${filename}》最新內容！`
      : `🔔 【雲端有最新進度】《${filename}》最後由「${author || "共筆者"}」更新`;
    cloudAlertDetail.textContent = `（時間：${timeStr}${summaryText ? " ｜ " + summaryText : ""}）`;
  }
  if (adminAlertDot) adminAlertDot.style.display = "inline-block";
  if (btnToggleAdmin) btnToggleAdmin.classList.add("btn-admin-has-alert");
  if (cloudMetaStatus) cloudMetaStatus.classList.add("meta-new");
  document.title = `🔴 [新稿!] 綠光與流求 Web 共筆 (${filename})`;
  if (isRealtime) {
    playNotificationSound();
  }
}

function dismissCloudAlert() {
  if (cloudAlertBanner) cloudAlertBanner.style.display = "none";
  if (adminAlertDot) adminAlertDot.style.display = "none";
  if (btnToggleAdmin) btnToggleAdmin.classList.remove("btn-admin-has-alert");
  if (cloudMetaStatus) cloudMetaStatus.classList.remove("meta-new");
  document.title = "綠光與流求 Web 共筆";
  if (alertTargetFile && typeof alertTargetContent === "string") {
    markSeen(alertTargetFile, alertTargetContent);
  }
  if (currentFile && latestCloudContent) {
    markSeen(currentFile, latestCloudContent);
  }
  if (currentFile && latestCloudUpdatedAt) {
    localStorage.setItem("ack_cloud_" + currentFile, latestCloudUpdatedAt);
  }
  alertTargetFile = null;
  alertTargetContent = null;
}

// 若橫幅警示的是別的檔案，點橫幅按鈕時自動切換至該檔案再開啟 Diff / 跳轉
async function ensureAlertFileLoaded() {
  if (alertTargetFile && alertTargetFile !== currentFile) {
    const targetLi = document.querySelector(`.file-list li[data-file="${alertTargetFile}"]`);
    if (targetLi) updateActiveFile(targetLi);
    await loadDocument(alertTargetFile, { skipAlertCheck: true });
  }
}

// 伺服器端一致的正規化 SHA-256 雜湊計算
async function computeSha256(text) {
  const norm = String(text || "").replace(/\r\n/g, "\n").trim();
  const data = new TextEncoder().encode(norm);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 統一 API 呼叫（含 ROOM_SECRET 驗證重試）
async function apiFetch(path, options = {}, retryCount = 0) {
  const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
  const secret = localStorage.getItem("green_umin_room_secret");
  if (secret) {
    headers["X-Room-Secret"] = secret;
  }
  const resp = await fetch(`${API_BASE}${path}`, Object.assign({}, options, { headers }));
  if (resp.status === 401 && retryCount === 0) {
    const input = window.prompt("此共筆空間已啟用存取密碼，請輸入 ROOM_SECRET：");
    if (input !== null) {
      localStorage.setItem("green_umin_room_secret", input.trim());
      return apiFetch(path, options, retryCount + 1);
    }
  }
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!resp.ok) {
    const errMsg = (json && json.error) || `HTTP ${resp.status}`;
    const err = new Error(errMsg);
    err.status = resp.status;
    err.data = json;
    throw err;
  }
  return json;
}

// 1. 初始化輕量前景輪詢同步（取代 Supabase Realtime WebSocket）
function initCloudSync() {
  badge.textContent = "D1 輕量同步 (60s)";
  badge.className = "badge badge-connected";

  const btnCheckCloud = document.getElementById("btn-check-cloud");
  if (btnCheckCloud) {
    btnCheckCloud.addEventListener("click", async () => {
      btnCheckCloud.disabled = true;
      btnCheckCloud.textContent = "檢查中...";
      try {
        await pollCloudMeta(true);
      } finally {
        btnCheckCloud.disabled = false;
        btnCheckCloud.textContent = "🔄 檢查更新";
      }
    });
  }

  pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      pollCloudMeta(false);
    }
  }, POLL_INTERVAL_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - lastMetaCheckAt > 15000) {
      pollCloudMeta(false);
    }
  });
}

// 輕量輪詢 /api/meta（僅 ~1.5 KB），只在 content_hash 變動時才抓單篇全文
async function pollCloudMeta(manual = false) {
  lastMetaCheckAt = Date.now();
  try {
    const res = await apiFetch("/api/meta");
    const files = (res && res.files) || [];
    badge.textContent = "D1 輕量同步 (60s)";
    badge.className = "badge badge-connected";

    // 若出現新主線章節（如 7.md），更新左側選單
    const newChapters = files
      .map((r) => r.id)
      .filter((id) => /^\d+\.md$/.test(id))
      .sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
    if (chapterList && newChapters.some((ch) => !chapterList.querySelector(`li[data-file="${ch}"]`))) {
      chapterList.innerHTML = newChapters
        .map((ch) => {
          const num = parseInt(ch, 10);
          const activeCls = ch === currentFile ? ' class="active"' : "";
          return `<li data-file="${ch}"${activeCls}>第 ${num} 章 (${ch})</li>`;
        })
        .join("");
    }

    for (const meta of files) {
      if (!meta || !meta.id) continue;
      if (meta.id === currentFile) {
        if (meta.content_hash && meta.content_hash !== latestCloudSha256) {
          await handleCurrentFileCloudUpdate(meta);
        } else if (manual && cloudMetaStatus && latestCloudContent) {
          cloudMetaStatus.textContent = `☁️ 雲端最新：${meta.author || latestCloudAuthor} (${formatLocalTime(meta.updated_at || latestCloudUpdatedAt)}) · 共 ${latestCloudContent.length.toLocaleString()} 字`;
        }
        knownOtherHashes.set(meta.id, meta.content_hash || "");
      } else {
        const prevHash = knownOtherHashes.get(meta.id);
        if (meta.content_hash && prevHash !== undefined && meta.content_hash !== prevHash) {
          if (meta.author && meta.author !== getCurrentAuthor() && meta.author !== "本機同步") {
            triggerCloudAlert({
              filename: meta.id,
              author: meta.author,
              updatedAt: meta.updated_at || new Date().toISOString(),
              isRealtime: true,
              summaryText: `點「檢視最新編輯」自動切換至 ${meta.id}`
            });
          }
        }
        knownOtherHashes.set(meta.id, meta.content_hash || "");
      }
    }
  } catch (err) {
    console.warn("輕量輪詢失敗：", err);
    badge.textContent = "連線異常";
    badge.className = "badge badge-disconnected";
  }
}

// 當目前檢視檔案在雲端的 content_hash 變動時，按需抓回單篇全文
async function handleCurrentFileCloudUpdate(meta) {
  const row = await apiFetch(`/api/draft?id=${encodeURIComponent(currentFile)}`);
  if (!row || typeof row.content !== "string") return;

  const incomingContent = row.content;
  const isSameAsSeen = getSeenHash(currentFile) === contentHash(incomingContent);
  const isSameAsCurrentMemory = latestCloudContent && contentHash(latestCloudContent) === contentHash(incomingContent);
  const oldLen = latestCloudContent ? latestCloudContent.length : 0;

  if (!isSameAsCurrentMemory) {
    previousCloudContent = latestCloudContent;
  }
  latestCloudContent = incomingContent;
  latestCloudAuthor = row.author || meta.author || "共筆者";
  latestCloudUpdatedAt = row.updated_at || meta.updated_at || new Date().toISOString();
  latestCloudSha256 = row.content_hash || meta.content_hash || (await computeSha256(incomingContent));

  const diffChars = latestCloudContent.length - oldLen;
  const diffSign = diffChars >= 0 ? `+${diffChars}` : `${diffChars}`;

  if (cloudMetaStatus) {
    cloudMetaStatus.textContent = `☁️ 雲端最新：${latestCloudAuthor} (${formatLocalTime(latestCloudUpdatedAt)}) · 共 ${latestCloudContent.length.toLocaleString()} 字`;
  }

  renderContent(latestCloudContent);
  await updateDiffView();
  btnWriteVault.disabled = !localDirHandle;

  if (
    latestCloudAuthor === getCurrentAuthor() ||
    latestCloudAuthor === "本機同步" ||
    isSameAsSeen ||
    isSameAsCurrentMemory
  ) {
    markSeen(currentFile, latestCloudContent);
  } else {
    const latestRound = extractLatestRounds(latestCloudContent, 1)[0];
    const roundHint = latestRound ? `最新回合：${latestRound.heading} (${diffSign} 字)` : `字數變化：${diffSign} 字`;
    triggerCloudAlert({
      filename: currentFile,
      author: latestCloudAuthor,
      updatedAt: latestCloudUpdatedAt,
      isRealtime: true,
      summaryText: roundHint,
      content: latestCloudContent
    });
  }

  if (autoWriteLocal && localDirHandle) {
    await writeToLocalVault(currentFile, incomingContent);
  }
}

// 2. 切換載入檔案
async function loadDocument(filename, options = {}) {
  currentFile = filename;
  currentFileDisplay.textContent = filename;

  // 判斷是否為主線章節或設定筆記（兩者皆支援編輯）
  const isStoryChapter = filename.endsWith(".md") && /^\d+\.md$/.test(filename);
  btnNewRound.style.display = "inline-block";
  btnNewRound.textContent = isStoryChapter ? "✍️ 新增回合" : "✏️ 編輯筆記";

  draftStatusDisplay.textContent = "";

  try {
    const data = await apiFetch(`/api/draft?id=${encodeURIComponent(filename)}`);
    if (data && typeof data.content === "string") {
      latestCloudContent = data.content;
      latestCloudAuthor = data.author || "未知";
      latestCloudUpdatedAt = data.updated_at || "";
      latestCloudSha256 = data.content_hash || (await computeSha256(data.content));
      knownOtherHashes.set(filename, latestCloudSha256);

      if (cloudMetaStatus) {
        cloudMetaStatus.textContent = `☁️ 雲端最新：${latestCloudAuthor} (${formatLocalTime(latestCloudUpdatedAt)}) · 共 ${latestCloudContent.length.toLocaleString()} 字`;
      }

      renderContent(data.content);
      await updateDiffView();

      const currentHash = contentHash(latestCloudContent);
      const seenHash = getSeenHash(filename);
      const lastAck = localStorage.getItem("ack_cloud_" + filename);
      const latestRound = extractLatestRounds(latestCloudContent, 1)[0];

      if (options.skipAlertCheck) {
        markSeen(filename, latestCloudContent);
      } else if (seenHash === currentHash) {
        // 內容與本機上次看過／送出的完全相同，靜默略過
      } else if (
        latestCloudAuthor === getCurrentAuthor() ||
        latestCloudAuthor === "本機同步" ||
        (lastAck && lastAck === latestCloudUpdatedAt)
      ) {
        markSeen(filename, latestCloudContent);
      } else if (latestCloudUpdatedAt) {
        triggerCloudAlert({
          filename,
          author: latestCloudAuthor,
          updatedAt: latestCloudUpdatedAt,
          isRealtime: false,
          summaryText: latestRound ? `最新段落：${latestRound.heading}` : "",
          content: latestCloudContent
        });
      }
      return;
    }
  } catch (e) {
    console.warn("尚未有該檔雲端草稿：", e);
  }

  latestCloudContent = "";
  latestCloudSha256 = "";
  renderContent(`# ${filename}\n\n（尚無文字或初次載入）`);
}

// 渲染 Markdown
function renderContent(rawText) {
  // 處理簡易 wikilink [[text]]，若指向主線章節（如 [[創作/fiction/Green & Umin/6#1249 User]]）則提供點擊直接跳轉！
  let processed = rawText.replace(/\[\[(.*?)\]\]/g, (match, p1) => {
    const parts = p1.split("|");
    const target = parts[0].trim();
    const label = (parts[1] || parts[0]).trim();
    const chMatch = target.match(/(?:^|\/)(\d+)(?:#.*)?$/);
    if (chMatch) {
      const targetFile = `${chMatch[1]}.md`;
      return `<a href="#" class="wikilink-jump" data-target-file="${targetFile}">🔗 ${label}</a>`;
    }
    return `<span class="wikilink" style="color: #2b7a78; font-weight: 500;">${label}</span>`;
  });

  // 處理 ==螢光==
  processed = processed.replace(/==(.*?)==/g, "<mark>$1</mark>");

  // 產生 H2 回合錨點與快速導覽列（相容：年份 User、年份 GM、User 序號、Turn 回合）
  const rounds = [];
  processed = processed.replace(/^##\s+([^\n#]+)$/gm, (match, title) => {
    const trimmed = title.trim();
    const slug = "round-" + encodeURIComponent(trimmed.replace(/\s+/g, "-").toLowerCase());
    rounds.push({ title: trimmed, slug });
    return `## <span id="${slug}">${trimmed}</span>`;
  });

  let tocHtml = "";
  if (rounds.length > 0) {
    // 列出最後 15 個回合快速跳轉按鈕
    const recentRounds = rounds.slice(-15);
    const buttons = recentRounds
      .map((r) => {
        let tagClass = "toc-tag";
        if (r.title.includes("User")) tagClass += " toc-tag-user";
        else if (r.title.includes("GM")) tagClass += " toc-tag-gm";
        else if (r.title.includes("Turn")) tagClass += " toc-tag-turn";
        return `<a href="#${r.slug}" class="${tagClass}">${r.title}</a>`;
      })
      .join(" ");
    tocHtml = `<div class="toc-bar"><strong>📍 快速跳轉回合：</strong>${buttons}</div>`;
  }

  // 渲染 HTML
  markdownRender.innerHTML = tocHtml + md.render(processed);
}

// 3. 事件監聽
function setupEventListeners() {
  // 頂部身分切換器（記憶於本機 localStorage）
  if (authorRoleSelect) {
    authorRoleSelect.addEventListener("change", (e) => {
      localStorage.setItem("green_umin_author_role", e.target.value);
    });
  }

  // 內文 wikilink 點擊跳轉章節（例如點 5.md 末尾的移駕 6#1249 User）
  if (markdownRender) {
    markdownRender.addEventListener("click", (e) => {
      const link = e.target.closest(".wikilink-jump");
      if (link && link.dataset.targetFile) {
        e.preventDefault();
        const targetFile = link.dataset.targetFile;
        const targetLi = document.querySelector(`.file-list li[data-file="${targetFile}"]`);
        if (targetLi) updateActiveFile(targetLi);
        loadDocument(targetFile);
      }
    });
  }

  // 邊欄選檔
  chapterList.addEventListener("click", (e) => {
    if (e.target.tagName === "LI") {
      updateActiveFile(e.target);
      loadDocument(e.target.dataset.file);
    }
  });

  settingList.addEventListener("click", (e) => {
    if (e.target.tagName === "LI") {
      updateActiveFile(e.target);
      loadDocument(e.target.dataset.file);
    }
  });

  // 輔助：根據 roundEditMode 初始化右上角輕量回合或設定筆記編輯區
  function setupRoundEditorByMode(forceMode = null) {
    const baseContent = latestCloudContent || "";
    const isStoryChapter = currentFile.endsWith(".md") && /^\d+\.md$/.test(currentFile);

    // 設定集 / 附錄筆記編輯模式
    if (!isStoryChapter) {
      roundEditMode = "note_edit";
      if (newRoundTitle) {
        newRoundTitle.textContent = `✏️ 編輯設定筆記（${currentFile}）`;
      }
      if (btnSwitchRoundMode) {
        btnSwitchRoundMode.style.display = "none";
      }
      if (btnSubmitRound) {
        btnSubmitRound.textContent = "送出修改至雲端";
      }
      if (newRoundTextarea) {
        newRoundTextarea.placeholder = `在此編輯 ${currentFile} 內容...`;
        newRoundTextarea.value = baseContent;
      }
      if (newRoundPreview && newRoundTextarea) {
        newRoundPreview.innerHTML = md.render(newRoundTextarea.value);
        newRoundTextarea.focus();
        newRoundTextarea.selectionStart = 0;
        newRoundTextarea.selectionEnd = 0;
      }
      return;
    }

    // 主線故事章節（回合模式）
    if (btnSwitchRoundMode) {
      btnSwitchRoundMode.style.display = "inline-block";
    }
    if (btnSubmitRound) {
      btnSubmitRound.textContent = "送出回合至雲端";
    }

    const latestRounds = extractLatestRounds(baseContent, 1);
    const lastRound = latestRounds[0];

    // 判斷最後一個 H2 是否已經是 User 回合（若是，代表 GM 還沒回覆，預設應該是「補充當前回合」而非跳下一年度！）
    const isLastRoundUser = lastRound && /User/i.test(lastRound.heading);

    if (forceMode) {
      roundEditMode = forceMode;
    } else {
      roundEditMode = isLastRoundUser ? "append_current" : "new_next";
    }

    // 計算若要開新回合時的標題
    const yearMatches = [...baseContent.matchAll(/##\s*(\d{4})\s*(User|GM)/gi)];
    let nextTargetHeading = "## User 1";
    if (yearMatches.length > 0) {
      const last = yearMatches[yearMatches.length - 1];
      const lastYear = parseInt(last[1], 10);
      const lastRole = last[2].toUpperCase();
      // 若上一節是 GM（如 1248 GM），則新 User 回合是 1249 User；若上一節是 1249 User 而強制開下一回合，則是 1250 User
      const nextYear = lastRole === "GM" ? lastYear + 1 : lastYear + 1;
      nextTargetHeading = `## ${nextYear} User`;
    } else {
      const matches = [...baseContent.matchAll(/##\s*User\s*(\d+)/gi)];
      if (matches.length > 0) {
        const nextNum = parseInt(matches[matches.length - 1][1], 10) + 1;
        nextTargetHeading = `## User ${nextNum}`;
      }
    }

    if (roundEditMode === "append_current" && lastRound) {
      if (newRoundTitle) {
        newRoundTitle.textContent = `✏️ 補充當前回合（${lastRound.heading}）`;
      }
      if (btnSwitchRoundMode) {
        btnSwitchRoundMode.textContent = `➕ 改開下一回合 (${nextTargetHeading})`;
      }
      if (newRoundTextarea) {
        newRoundTextarea.value = lastRound.fullText + "\n";
      }
    } else {
      if (newRoundTitle) {
        newRoundTitle.textContent = `➕ 開啟全新回合（${nextTargetHeading}）`;
      }
      if (btnSwitchRoundMode) {
        btnSwitchRoundMode.textContent = lastRound
          ? `✏️ 改為補充當前回合 (${lastRound.heading})`
          : "✏️ 補充當前回合";
      }
      const savedRoundDraft = localStorage.getItem("new_round_" + currentFile);
      if (newRoundTextarea) {
        newRoundTextarea.value = savedRoundDraft || `${nextTargetHeading}\n\n`;
      }
    }

    if (newRoundPreview && newRoundTextarea) {
      newRoundPreview.innerHTML = md.render(newRoundTextarea.value);
      newRoundTextarea.focus();
      newRoundTextarea.selectionStart = newRoundTextarea.value.length;
      newRoundTextarea.selectionEnd = newRoundTextarea.value.length;
    }
  }

  // 新增回合 / 編輯筆記：全篇縮成左半，右半出現編輯區；再按一次可收合
  btnNewRound.addEventListener("click", () => {
    if (newRoundSide.style.display === "flex") {
      closeNewRoundSide();
      return;
    }
    newRoundSide.style.display = "flex";
    btnNewRound.classList.add("btn-active");
    setupRoundEditorByMode(null);
    // 左半全篇自動捲到最新處，方便對照
    setTimeout(() => {
      viewPanel.scrollTop = viewPanel.scrollHeight;
    }, 60);
  });

  if (btnSwitchRoundMode) {
    btnSwitchRoundMode.addEventListener("click", () => {
      const nextMode = roundEditMode === "append_current" ? "new_next" : "append_current";
      setupRoundEditorByMode(nextMode);
    });
  }

  // 新回合編輯打字事件
  if (newRoundTextarea) {
    newRoundTextarea.addEventListener("input", () => {
      const text = newRoundTextarea.value;
      if (newRoundPreview) {
        newRoundPreview.innerHTML = md.render(text);
      }
      if (roundEditMode === "new_next") {
        clearTimeout(newRoundDraftTimer);
        newRoundDraftTimer = setTimeout(() => {
          localStorage.setItem("new_round_" + currentFile, text);
        }, 400);
      }
    });
  }

  if (btnCancelRound) {
    btnCancelRound.addEventListener("click", closeNewRoundSide);
  }

  if (btnSubmitRound) {
    btnSubmitRound.addEventListener("click", async () => {
      const newRoundText = newRoundTextarea.value.trim();
      if (!newRoundText) return alert("內容不可為空！");

      const authorName = getCurrentAuthor();
      let modeDesc = "附加全新回合";
      if (roundEditMode === "note_edit") {
        modeDesc = "更新整篇筆記";
      } else if (roundEditMode === "append_current") {
        modeDesc = "更新當前回合";
      }

      if (!confirm(`確定要以「${authorName}」身分送出（${modeDesc}）至雲端嗎？`)) return;

      btnSubmitRound.disabled = true;
      btnSubmitRound.textContent = "傳送中...";

      try {
        let baseContent = latestCloudContent;
        if (!baseContent) {
          try {
            const data = await apiFetch(`/api/draft?id=${encodeURIComponent(currentFile)}`);
            baseContent = data && data.content ? data.content : "";
          } catch {
            baseContent = "";
          }
        }

        let mergedContent = "";
        if (roundEditMode === "note_edit") {
          mergedContent = newRoundText;
        } else if (roundEditMode === "append_current") {
          const latestRounds = extractLatestRounds(baseContent, 1);
          const lastRound = latestRounds[0];
          if (lastRound && lastRound.startIndex >= 0) {
            const prefix = baseContent.slice(0, lastRound.startIndex).trimEnd();
            mergedContent = prefix ? prefix + "\n\n" + newRoundText + "\n" : newRoundText + "\n";
          } else {
            mergedContent = newRoundText + "\n";
          }
        } else {
          mergedContent = baseContent.trim() + "\n\n" + newRoundText + "\n";
        }

        const nowIso = new Date().toISOString();
        let saved;
        try {
          saved = await apiFetch("/api/draft", {
            method: "POST",
            body: JSON.stringify({
              id: currentFile,
              content: mergedContent,
              author: authorName,
              updated_at: nowIso,
              base_hash: latestCloudSha256 || ""
            })
          });
        } catch (err) {
          if (err && err.status === 409 && err.data) {
            const cAuthor = err.data.cloud_author || "共筆者";
            const cTime = formatLocalTime(err.data.cloud_updated_at);
            alert(
              `⚠️ 偵測到版本衝突！\n在您編輯期間，雲端《${currentFile}》已被「${cAuthor}」於 ${cTime} 更新。\n\n系統已保留您編輯區內的草稿，並先為您重新載入雲端最新版，請確認後再送出！`
            );
            await loadDocument(currentFile, { skipAlertCheck: true });
            return;
          }
          throw err;
        }

        const successDesc = roundEditMode === "note_edit" ? `成功更新《${currentFile}》至雲端！` : `成功送出至雲端！`;
        alert(`🎉 已以「${authorName}」身分${successDesc}`);
        localStorage.removeItem("new_round_" + currentFile);
        localStorage.setItem("ack_cloud_" + currentFile, nowIso);
        markSeen(currentFile, mergedContent);
        latestCloudContent = mergedContent;
        latestCloudAuthor = authorName;
        latestCloudUpdatedAt = nowIso;
        latestCloudSha256 = (saved && saved.content_hash) || (await computeSha256(mergedContent));
        knownOtherHashes.set(currentFile, latestCloudSha256);
        renderContent(mergedContent);

        closeNewRoundSide();

        setTimeout(() => {
          viewPanel.scrollTop = viewPanel.scrollHeight;
        }, 100);
      } catch (err) {
        alert("送出失敗：" + err.message);
      } finally {
        btnSubmitRound.disabled = false;
        btnSubmitRound.textContent = "送出回合至雲端";
      }
    });
  }

  // 頂部警示橫幅按鈕事件（若警示的是別的檔案，先自動切換載入該檔案！）
  if (btnAlertViewDiff) {
    btnAlertViewDiff.addEventListener("click", async () => {
      await ensureAlertFileLoaded();
      adminPanel.style.display = "block";
      currentDiffMode = "smart";
      updateDiffTabButtons();
      await updateDiffView();
      adminPanel.scrollIntoView({ behavior: "smooth" });
    });
  }

  if (btnAlertJumpBottom) {
    btnAlertJumpBottom.addEventListener("click", async () => {
      await ensureAlertFileLoaded();
      setTimeout(() => {
        viewPanel.scrollTo({ top: viewPanel.scrollHeight, behavior: "smooth" });
      }, 60);
    });
  }

  if (btnAlertCopyLatest) {
    btnAlertCopyLatest.addEventListener("click", async () => {
      await ensureAlertFileLoaded();
      copyLatestRoundToClipboard(btnAlertCopyLatest);
    });
  }

  if (btnAlertDismiss) {
    btnAlertDismiss.addEventListener("click", () => {
      dismissCloudAlert();
    });
  }

  // 管理端面板切換
  btnToggleAdmin.addEventListener("click", async () => {
    const isOpening = adminPanel.style.display === "none";
    adminPanel.style.display = isOpening ? "block" : "none";
    if (isOpening) {
      await updateDiffView();
    }
  });
  btnCloseAdmin.addEventListener("click", () => {
    adminPanel.style.display = "none";
  });

  // Diff 檢視模式切換
  if (btnDiffModeSmart) {
    btnDiffModeSmart.addEventListener("click", () => {
      currentDiffMode = "smart";
      updateDiffTabButtons();
      updateDiffView();
    });
  }
  if (btnDiffModeRounds) {
    btnDiffModeRounds.addEventListener("click", () => {
      currentDiffMode = "rounds";
      updateDiffTabButtons();
      updateDiffView();
    });
  }
  if (btnDiffModeTail) {
    btnDiffModeTail.addEventListener("click", () => {
      currentDiffMode = "tail";
      updateDiffTabButtons();
      updateDiffView();
    });
  }

  if (btnCopyLatestRound) {
    btnCopyLatestRound.addEventListener("click", () => {
      copyLatestRoundToClipboard(btnCopyLatestRound);
    });
  }

  if (btnDownloadCloudMd) {
    btnDownloadCloudMd.addEventListener("click", () => {
      if (!latestCloudContent) return alert("尚無雲端內容可下載！");
      const blob = new Blob([latestCloudContent], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = currentFile;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      markSeen(currentFile, latestCloudContent);
      localStorage.setItem("local_synced_hash_" + currentFile, contentHash(latestCloudContent));
      dismissCloudAlert();
      updateDiffView();
    });
  }

  if (btnMarkLocalSynced) {
    btnMarkLocalSynced.addEventListener("click", () => {
      if (!latestCloudContent) return;
      localStorage.setItem("local_synced_hash_" + currentFile, contentHash(latestCloudContent));
      markSeen(currentFile, latestCloudContent);
      dismissCloudAlert();
      updateDiffView();
    });
  }

  // 本機資料夾選擇：支援 Chrome File System Access API，並自動降級支援 Zen / Firefox webkitdirectory
  btnSelectDir.addEventListener("click", async () => {
    if (window.showDirectoryPicker) {
      try {
        localDirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
        selectedDirName.textContent = `✅ 已掛載本機目錄（可直寫）：${localDirHandle.name}`;
        selectedDirName.style.color = "#2b7a78";
        btnWriteVault.disabled = !latestCloudContent;
        if (btnSyncAllLocal) btnSyncAllLocal.disabled = false;
        await updateDiffView();
      } catch (err) {
        if (err.name !== "AbortError") {
          alert("授權失敗：" + err.message);
        }
      }
    } else if (fallbackDirInput) {
      // Zen / Firefox 瀏覽器：使用標準資料夾讀取器進行本機比對與全量上傳
      fallbackDirInput.click();
    } else {
      alert("您的瀏覽器不支援資料夾選取功能！");
    }
  });

  if (fallbackDirInput) {
    fallbackDirInput.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length === 0) return;
      localFallbackFiles.clear();
      let mdCount = 0;
      for (const file of files) {
        if (file.name.endsWith(".md")) {
          const text = await file.text();
          localFallbackFiles.set(file.name, text);
          mdCount++;
        }
      }
      const folderName = files[0].webkitRelativePath
        ? files[0].webkitRelativePath.split("/")[0]
        : "本機資料夾";
      selectedDirName.textContent = `✅ 已載入本機目錄（Zen/Firefox 比對模式）：${folderName} (${mdCount} 個 .md 檔)`;
      selectedDirName.style.color = "#2b7a78";
      if (btnSyncAllLocal) btnSyncAllLocal.disabled = mdCount === 0;
      await updateDiffView();
    });
  }

  // 一鍵推送本機所有 Markdown 至雲端（智慧差異上傳：只比對 /api/meta 的 SHA-256，免拉全文！）
  if (btnSyncAllLocal) {
    btnSyncAllLocal.addEventListener("click", async () => {
      if (!localDirHandle && localFallbackFiles.size === 0) return alert("請先選擇本機資料夾！");
      if (!confirm("確定要將本機有變更的 .md 檔案推送到 Cloudflare D1 雲端嗎？（內容完全未變的檔案將自動跳過）")) return;

      btnSyncAllLocal.disabled = true;
      syncAllStatus.textContent = "比對雲端差異並同步中...";

      try {
        // 先撈取雲端現有各檔的 metadata（僅 ~1.5 KB），只推送 SHA-256 有差異的檔案
        const metaRes = await apiFetch("/api/meta");
        const cloudRows = (metaRes && metaRes.files) || [];
        const cloudMetaMap = new Map();
        cloudRows.forEach((r) => {
          if (r && r.id) cloudMetaMap.set(r.id, r);
        });

        const localEntries = [];
        if (localDirHandle) {
          for await (const entry of localDirHandle.values()) {
            if (entry.kind === "file" && entry.name.endsWith(".md")) {
              const file = await entry.getFile();
              const text = await file.text();
              localEntries.push({ name: entry.name, text, mtimeMs: file.lastModified || 0 });
            }
          }
        } else {
          for (const [name, text] of localFallbackFiles.entries()) {
            localEntries.push({ name, text, mtimeMs: 0 });
          }
        }

        let updatedCount = 0;
        let skippedCount = 0;
        let conflictSkipped = 0;
        const authorName = getCurrentAuthor();
        for (const { name, text, mtimeMs } of localEntries) {
          const localHash = await computeSha256(text);
          const cloudMeta = cloudMetaMap.get(name);
          const cloudHash = cloudMeta ? cloudMeta.content_hash || "" : "";
          if (cloudHash === localHash) {
            skippedCount++;
            markSeen(name, text);
            continue;
          }

          let forceOverwrite = false;
          if (cloudMeta && cloudMeta.updated_at) {
            const cloudMs = Date.parse(cloudMeta.updated_at);
            const isCloudNewer = mtimeMs > 0 && !Number.isNaN(cloudMs) && cloudMs > mtimeMs + 2000;
            const isOtherAuthor = cloudMeta.author && cloudMeta.author !== authorName && cloudMeta.author !== "本機同步";
            if (isCloudNewer || isOtherAuthor) {
              const ok = confirm(
                `⚠️ 衝突提醒：《${name}》雲端版本由「${cloudMeta.author || "共筆者"}」於 ${formatLocalTime(cloudMeta.updated_at)} 更新${isCloudNewer ? "（時間較本機新）" : ""}。\n\n按「確定」將以本機檔案強制覆蓋雲端；按「取消」則跳過此檔。`
              );
              if (!ok) {
                conflictSkipped++;
                continue;
              }
              forceOverwrite = true;
            }
          }

          await apiFetch("/api/draft", {
            method: "POST",
            body: JSON.stringify({
              id: name,
              content: text,
              author: authorName,
              updated_at: new Date().toISOString(),
              base_hash: cloudHash,
              force: forceOverwrite
            })
          });
          knownOtherHashes.set(name, localHash);
          if (name === currentFile) {
            latestCloudSha256 = localHash;
          }
          markSeen(name, text);
          updatedCount++;
        }

        syncAllStatus.textContent = `同步完成：更新 ${updatedCount} 檔（略過相同 ${skippedCount} 檔${conflictSkipped ? `，衝突略過 ${conflictSkipped} 檔` : ""}）！`;
        alert(`同步完成！\n・實際更新上傳：${updatedCount} 個檔案\n・內容相同自動略過：${skippedCount} 個檔案${conflictSkipped ? `\n・衝突未覆蓋略過：${conflictSkipped} 個檔案` : ""}`);
        await refreshChapterListFromCloud(false);
      } catch (e) {
        console.error("全量同步失敗：", e);
        syncAllStatus.textContent = "同步失敗：" + e.message;
        alert("全量同步失敗：" + e.message);
      } finally {
        btnSyncAllLocal.disabled = false;
      }
    });
  }

  // 一鍵寫入本機 Vault
  btnWriteVault.addEventListener("click", async () => {
    if (!localDirHandle) return alert("請先在支援 File System Access API 的瀏覽器選擇本機資料夾，或使用右側「複製最新回合」／「下載最新 .md 檔」！");
    if (!latestCloudContent) return alert("尚無雲端內容可寫入！");
    await writeToLocalVault(currentFile, latestCloudContent);
  });

  autoWriteToggle.addEventListener("change", (e) => {
    autoWriteLocal = e.target.checked;
  });

  const btnDiffLayout = document.getElementById("btn-diff-layout");
  if (btnDiffLayout) {
    btnDiffLayout.addEventListener("click", () => {
      diffSideBySide = !diffSideBySide;
      btnDiffLayout.textContent = diffSideBySide ? "⚖️ 左右並排：開" : "📄 單欄合併";
      btnDiffLayout.classList.toggle("btn-active", diffSideBySide);
      updateDiffView();
    });
  }
}

function updateDiffTabButtons() {
  [
    [btnDiffModeSmart, "smart"],
    [btnDiffModeRounds, "rounds"],
    [btnDiffModeTail, "tail"]
  ].forEach(([btn, mode]) => {
    if (!btn) return;
    if (currentDiffMode === mode) btn.classList.add("btn-active");
    else btn.classList.remove("btn-active");
  });
}

// 萃取檔案末尾最後 N 個 H2 回合段落
function extractLatestRounds(text, count = 2) {
  if (!text) return [];
  const regex = /^##\s+([^\n#]+)$/gm;
  const matches = [...text.matchAll(regex)];
  if (matches.length === 0) {
    return [{ heading: "檔案末尾內容", fullText: text.slice(-1500), startIndex: Math.max(0, text.length - 1500) }];
  }
  const selected = matches.slice(-count);
  return selected.map((m, idx) => {
    const startIdx = m.index;
    const nextMatch = selected[idx + 1];
    const endIdx = nextMatch ? nextMatch.index : text.length;
    return {
      heading: "## " + m[1].trim(),
      fullText: text.slice(startIdx, endIdx).trim(),
      startIndex: startIdx
    };
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// 取得本機對應檔案內容（若已掛載）
async function getLocalFileText(filename) {
  if (localDirHandle) {
    try {
      const fh = await localDirHandle.getFileHandle(filename);
      const file = await fh.getFile();
      return await file.text();
    } catch (e) {
      return null;
    }
  }
  if (localFallbackFiles.has(filename)) {
    return localFallbackFiles.get(filename);
  }
  return null;
}

// Myers 演算法計算真實逐行 Diff（跳過前後相同區塊，僅針對中間差異計算最短編輯路徑）
function myersDiffLines(oldText, newText) {
  const oldLines = String(oldText || "").replace(/\r\n/g, "\n").split("\n");
  const newLines = String(newText || "").replace(/\r\n/g, "\n").split("\n");

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  const N = a.length;
  const M = b.length;

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "ctx", oldLineNo: i + 1, newLineNo: i + 1, text: oldLines[i] });
  }

  if (N > 0 || M > 0) {
    const maxD = Math.min(N + M, 1200);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
          x = v[k + 1 + offset];
        } else {
          x = v[k - 1 + offset] + 1;
        }
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) {
          x++;
          y++;
        }
        v[k + offset] = x;
        if (x >= N && y >= M) {
          foundD = d;
          break;
        }
      }
      if (foundD !== -1) break;
    }

    if (foundD === -1) {
      // 若單次改動超過 1200 行，退回整段比對以維持瀏覽器流暢
      for (let i = 0; i < N; i++) {
        ops.push({ type: "del", oldLineNo: prefix + i + 1, newLineNo: null, text: a[i] });
      }
      for (let j = 0; j < M; j++) {
        ops.push({ type: "add", oldLineNo: null, newLineNo: prefix + j + 1, text: b[j] });
      }
    } else {
      const midOps = [];
      let x = N;
      let y = M;
      for (let d = foundD; d > 0; d--) {
        const prevV = trace[d];
        const k = x - y;
        const prevK =
          k === -d || (k !== d && prevV[k - 1 + offset] < prevV[k + 1 + offset]) ? k + 1 : k - 1;
        const prevX = prevV[prevK + offset];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
          midOps.push({ type: "ctx", oldLineNo: prefix + x, newLineNo: prefix + y, text: a[x - 1] });
          x--;
          y--;
        }
        if (x > prevX) {
          midOps.push({ type: "del", oldLineNo: prefix + x, newLineNo: null, text: a[x - 1] });
          x--;
        } else if (y > prevY) {
          midOps.push({ type: "add", oldLineNo: null, newLineNo: prefix + y, text: b[y - 1] });
          y--;
        }
      }
      while (x > 0 && y > 0) {
        midOps.push({ type: "ctx", oldLineNo: prefix + x, newLineNo: prefix + y, text: a[x - 1] });
        x--;
        y--;
      }
      midOps.reverse();
      ops.push(...midOps);
    }
  }

  for (let i = 0; i < suffix; i++) {
    const oldIdx = oldLines.length - suffix + i;
    const newIdx = newLines.length - suffix + i;
    ops.push({ type: "ctx", oldLineNo: oldIdx + 1, newLineNo: newIdx + 1, text: oldLines[oldIdx] });
  }

  return ops;
}

// 將逐行 ops 依前後文裁切成獨立 Hunk（相鄰或重疊自動合併）
function buildDiffHunks(ops, contextLines = 4) {
  const changeIndices = [];
  ops.forEach((op, idx) => {
    if (op.type !== "ctx") changeIndices.push(idx);
  });
  if (changeIndices.length === 0) return [];

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map((r) => {
    const slice = ops.slice(r.start, r.end + 1);
    let added = 0;
    let deleted = 0;
    slice.forEach((op) => {
      if (op.type === "add") added++;
      if (op.type === "del") deleted++;
    });
    const firstOld = slice.find((op) => op.oldLineNo !== null)?.oldLineNo || 1;
    const firstNew = slice.find((op) => op.newLineNo !== null)?.newLineNo || 1;
    return { firstOld, firstNew, added, deleted, ops: slice };
  });
}

// 計算高速行級別 Diff HTML（支援左右並排 Side-by-Side 與單欄合併 Unified）
function computeLineDiffHtml(oldText, newText, contextLines = 4, sideBySide = diffSideBySide) {
  const ops = myersDiffLines(oldText, newText);
  const hunks = buildDiffHunks(ops, contextLines);

  if (hunks.length === 0) {
    return { hasDiff: false, addedCount: 0, deletedCount: 0, html: "" };
  }

  let addedCount = 0;
  let deletedCount = 0;
  hunks.forEach((h) => {
    addedCount += h.added;
    deletedCount += h.deleted;
  });

  if (!sideBySide) {
    const htmlParts = [];
    for (const h of hunks) {
      htmlParts.push(
        `<span class="diff-hunk-header">@@ 舊第 ${h.firstOld} 行 ／ 新第 ${h.firstNew} 行起（刪減 ${h.deleted} 行 ／ 新增 ${h.added} 行）@@</span>`
      );
      for (const op of h.ops) {
        if (op.type === "ctx") {
          htmlParts.push(`<span class="diff-line-ctx">  ${escapeHtml(op.text)}</span>`);
        } else if (op.type === "del") {
          htmlParts.push(`<span class="diff-line-del">- ${escapeHtml(op.text)}</span>`);
        } else {
          htmlParts.push(`<span class="diff-line-add">+ ${escapeHtml(op.text)}</span>`);
        }
      }
    }
    return { hasDiff: true, addedCount, deletedCount, html: htmlParts.join("") };
  }

  // 左右並排 Side-by-Side HTML
  const rowsHtml = [];
  for (const h of hunks) {
    rowsHtml.push(
      `<tr class="diff-sbs-hunk"><td colspan="4">@@ 舊第 ${h.firstOld} 行 ／ 新第 ${h.firstNew} 行起（刪減 ${h.deleted} 行 ／ 新增 ${h.added} 行）@@</td></tr>`
    );
    let i = 0;
    while (i < h.ops.length) {
      const op = h.ops[i];
      if (op.type === "ctx") {
        const textHtml = escapeHtml(op.text) || "&nbsp;";
        rowsHtml.push(
          `<tr>` +
            `<td class="diff-sbs-ln">${op.oldLineNo}</td>` +
            `<td class="diff-sbs-cell diff-sbs-cell-left diff-sbs-ctx">${textHtml}</td>` +
            `<td class="diff-sbs-ln">${op.newLineNo}</td>` +
            `<td class="diff-sbs-cell diff-sbs-ctx">${textHtml}</td>` +
            `</tr>`
        );
        i++;
      } else {
        const dels = [];
        const adds = [];
        while (i < h.ops.length && h.ops[i].type !== "ctx") {
          if (h.ops[i].type === "del") dels.push(h.ops[i]);
          else adds.push(h.ops[i]);
          i++;
        }
        const pairCount = Math.max(dels.length, adds.length);
        for (let p = 0; p < pairCount; p++) {
          const dOp = dels[p];
          const aOp = adds[p];
          const leftLn = dOp ? dOp.oldLineNo : "";
          const leftCls = dOp ? "diff-sbs-del" : "diff-sbs-empty";
          const leftTxt = dOp ? escapeHtml(dOp.text) || "&nbsp;" : "";
          const rightLn = aOp ? aOp.newLineNo : "";
          const rightCls = aOp ? "diff-sbs-add" : "diff-sbs-empty";
          const rightTxt = aOp ? escapeHtml(aOp.text) || "&nbsp;" : "";
          rowsHtml.push(
            `<tr>` +
              `<td class="diff-sbs-ln">${leftLn}</td>` +
              `<td class="diff-sbs-cell diff-sbs-cell-left ${leftCls}">${leftTxt}</td>` +
              `<td class="diff-sbs-ln">${rightLn}</td>` +
              `<td class="diff-sbs-cell ${rightCls}">${rightTxt}</td>` +
              `</tr>`
          );
        }
      }
    }
  }

  const tableHtml =
    `<table class="diff-sbs-table">` +
    `<thead><tr><th>#</th><th>本機／舊版</th><th>#</th><th>雲端／新版</th></tr></thead>` +
    `<tbody>${rowsHtml.join("")}</tbody>` +
    `</table>`;

  return { hasDiff: true, addedCount, deletedCount, html: tableHtml };
}

// 更新管理端 Diff 視圖（不再只看開頭，直擊最新回合與變更！）
async function updateDiffView() {
  if (!diffDisplay) return;
  if (!latestCloudContent) {
    diffDisplay.textContent = "尚無雲端內容可檢視";
    return;
  }

  const timeStr = formatLocalTime(latestCloudUpdatedAt);
  const localText = await getLocalFileText(currentFile);
  const latestRounds = extractLatestRounds(latestCloudContent, 2);
  const lastRound = latestRounds[latestRounds.length - 1];

  if (currentDiffMode === "rounds") {
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `📌 顯示《${currentFile}》最末尾 ${latestRounds.length} 個回合全文（最後更新：${latestCloudAuthor} @ ${timeStr}）`;
    }
    const html = latestRounds
      .map(
        (r, i) =>
          `<span class="diff-hunk-header">【倒數第 ${latestRounds.length - i} 回合】${escapeHtml(r.heading)}（共 ${r.fullText.length} 字）</span>` +
          r.fullText
            .split("\n")
            .map((line) =>
              i === latestRounds.length - 1
                ? `<span class="diff-line-add">+ ${escapeHtml(line)}</span>`
                : `<span class="diff-line-ctx">  ${escapeHtml(line)}</span>`
            )
            .join("")
      )
      .join("\n");
    diffDisplay.innerHTML = html;
    return;
  }

  if (currentDiffMode === "tail") {
    const tailLen = 2000;
    const sliceText = latestCloudContent.slice(-tailLen);
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `📜 顯示《${currentFile}》檔案末尾最後 ${sliceText.length.toLocaleString()} 字（總長 ${latestCloudContent.length.toLocaleString()} 字）`;
    }
    diffDisplay.textContent = (latestCloudContent.length > tailLen ? "... (前略) ...\n\n" : "") + sliceText;
    diffDisplay.scrollTop = diffDisplay.scrollHeight;
    return;
  }

  // 預設：currentDiffMode === "smart"（智慧變更比對）
  if (localText !== null) {
    // 有掛載本機檔案：進行 100% 精準「本機 Vault vs 雲端」比對
    const diffRes = computeLineDiffHtml(localText, latestCloudContent, 6);
    if (!diffRes.hasDiff) {
      if (diffSummaryBar) {
        diffSummaryBar.textContent = `✅ 本機《${currentFile}》與雲端版本完全一致！（以下顯示最新一回合 ${lastRound ? lastRound.heading : ""} 供確認）`;
      }
      diffDisplay.innerHTML =
        `<span class="diff-hunk-header">✅ 本機與雲端 0 差異｜最新回合預覽：${escapeHtml(lastRound ? lastRound.heading : "")}</span>` +
        (lastRound ? lastRound.fullText.split("\n").map((l) => `<span class="diff-line-ctx">  ${escapeHtml(l)}</span>`).join("") : "");
    } else {
      const charDiff = latestCloudContent.length - localText.length;
      const charSign = charDiff >= 0 ? `+${charDiff}` : `${charDiff}`;
      if (diffSummaryBar) {
        diffSummaryBar.textContent = `🔥 偵測到雲端與本機差異！新增 ${diffRes.addedCount} 行、刪減 ${diffRes.deletedCount} 行（字數差：${charSign} 字｜作者：${latestCloudAuthor} @ ${timeStr}）`;
      }
      diffDisplay.innerHTML = diffRes.html;
    }
    return;
  }

  // 若使用者已在本機下載或標記同步（或當前雲端內容雜湊與標記一致）
  const syncedHash = localStorage.getItem("local_synced_hash_" + currentFile);
  const currentCloudHash = contentHash(latestCloudContent);
  if (syncedHash && syncedHash === currentCloudHash) {
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `✅ 此版本已下載／同步至本機 Vault（雲端與本機 0 差異）！`;
    }
    diffDisplay.innerHTML =
      `<span class="diff-hunk-header">✅ 已確認本機與雲端同步（0 差異）｜最新回合：${escapeHtml(lastRound ? lastRound.heading : "")}</span>` +
      (lastRound ? lastRound.fullText.split("\n").map((l) => `<span class="diff-line-ctx">  ${escapeHtml(l)}</span>`).join("") : "");
    return;
  }

  // 若尚未掛載本機資料夾，但有 previousCloudContent（Realtime 推播前後比對）
  if (previousCloudContent && previousCloudContent !== latestCloudContent) {
    const diffRes = computeLineDiffHtml(previousCloudContent, latestCloudContent, 6);
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `🔔 即時推播變更比對：新增 ${diffRes.addedCount} 行、刪減 ${diffRes.deletedCount} 行（作者：${latestCloudAuthor} @ ${timeStr}）`;
    }
    diffDisplay.innerHTML = diffRes.html;
    return;
  }

  // 若尚未掛載本機資料夾且為初次打開網頁：自動將「最新一回合」作為新增高亮區塊展示，並附上上一回合末尾作為上下文！
  if (lastRound) {
    const beforeLastRound = latestCloudContent.slice(0, lastRound.startIndex).trimEnd();
    const diffRes = computeLineDiffHtml(beforeLastRound, latestCloudContent, 8);
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `✨ 雲端最新一回合直擊：${lastRound.heading}（作者：${latestCloudAuthor} @ ${timeStr}，本回合共 ${lastRound.fullText.length} 字）｜提示：點上方「1. 選擇本機資料夾」可與本機檔案逐行比對`;
    }
    diffDisplay.innerHTML = diffRes.html;
  }
}

// 一鍵複製最新一回合文字到剪貼簿
async function copyLatestRoundToClipboard(btnEl) {
  if (!latestCloudContent) return alert("尚無雲端內容！");
  const rounds = extractLatestRounds(latestCloudContent, 1);
  if (rounds.length === 0) return;
  const latestRound = rounds[0];
  try {
    await navigator.clipboard.writeText("\n" + latestRound.fullText + "\n");
    const origText = btnEl ? btnEl.textContent : "";
    if (btnEl) {
      btnEl.textContent = `✅ 已複製 ${latestRound.heading}！`;
      setTimeout(() => {
        btnEl.textContent = origText;
      }, 2500);
    }
    dismissCloudAlert();
  } catch (e) {
    alert("複製失敗，請手動選取複製：" + e.message);
  }
}

// 輔助：寫入本機檔案
async function writeToLocalVault(filename, content) {
  try {
    const fileHandle = await localDirHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(content);
    await writable.close();
    dismissCloudAlert();
    await updateDiffView();
    if (diffSummaryBar) {
      diffSummaryBar.textContent = `✅ [${new Date().toLocaleTimeString()}] 已成功寫入本機 Vault: ${filename}！Obsidian 已同步變更。`;
    }
  } catch (err) {
    console.error("本機寫入失敗：", err);
    alert("本機寫入失敗：" + err.message);
  }
}

function closeNewRoundSide() {
  if (newRoundSide) newRoundSide.style.display = "none";
  btnNewRound.classList.remove("btn-active");
}

function updateActiveFile(targetLi) {
  document.querySelectorAll(".file-list li").forEach((li) => li.classList.remove("active"));
  targetLi.classList.add("active");
}
