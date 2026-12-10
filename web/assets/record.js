(() => {
  "use strict";

  const DATA_URL = "./data/results.csv";
  const PASSWORD_STORAGE_KEY = "poker_results_admin_password_v1";

  const state = {
    rows: [],
    allPlayers: [],
    lastGamePlayers: [],
    selectedPlayers: new Set(),
    chipValues: new Map(),
    latestTotalChips: 4500,
    isSubmitting: false,
    showAllHistory: false,
    pendingDeleteTarget: null,
  };

  // --- Utilities ---

  function getLocalTodayIso() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function normalizeDigits(str) {
    return String(str)
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[,\s]/g, "")
      .trim();
  }

  function parseCsv(text) {
    const lines = text
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length < 2) {
      return [];
    }

    const headers = lines[0].split(",").map((h) => h.trim());
    const idxDate = headers.indexOf("Date");
    const idxRound = headers.indexOf("Round");
    const idxTotal = headers.indexOf("TotalGameChips");
    const idxPlayer = headers.indexOf("Player");
    const idxChips = headers.indexOf("FinalChips");

    if ([idxDate, idxRound, idxTotal, idxPlayer, idxChips].some((i) => i < 0)) {
      throw new Error("CSVの列構成が想定と異なります。");
    }

    const rows = [];
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].split(",").map((c) => c.trim());
      if (cols.length < headers.length) continue;
      rows.push({
        date: cols[idxDate],
        round: Number(cols[idxRound]),
        totalGameChips: Number(cols[idxTotal]),
        player: cols[idxPlayer],
        finalChips: Number(cols[idxChips]),
      });
    }
    return rows;
  }

  // --- Accessible validation sync (matches :user-invalid) ---

  const announcer = document.createElement("div");
  announcer.setAttribute("aria-live", "polite");
  announcer.className = "visually-hidden";
  let announceTimer;
  let announcedField;
  const flagged = new WeakSet();
  const announced = new WeakSet();

  function linkError(el, shown) {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  }

  function spokenText(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute("aria-label")}: `);
    });
    return copy.textContent.replace(/\s+/g, " ").trim();
  }

  function announceError(el) {
    const errorEl = el.dataset.error ? document.getElementById(el.dataset.error) : null;
    if (!errorEl) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : "";
    clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(errorEl);
    }, 500);
  }

  function syncAria(el, shouldAnnounce = false) {
    if (!el || !el.matches?.("input, select, textarea")) return;
    let isInvalid = false;
    try {
      isInvalid = el.matches(":user-invalid") || el.classList.contains("user-invalid-fallback");
    } catch {
      isInvalid = el.classList.contains("user-invalid-fallback");
    }

    if (isInvalid) {
      if (shouldAnnounce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  }

  function initValidationSync() {
    document.body.append(announcer);
    document.querySelectorAll("input, select, textarea").forEach((el) => {
      if (!el.hasAttribute("aria-invalid")) {
        el.setAttribute("aria-invalid", "false");
      }
    });

    const supportsUserInvalid = CSS.supports?.("selector(:user-invalid)") ?? false;

    document.addEventListener(
      "blur",
      (e) => {
        const el = e.target;
        if (!el?.matches?.("input, select, textarea")) return;
        if (!supportsUserInvalid && el.value !== "") {
          el.classList.toggle("user-invalid-fallback", !el.validity.valid);
        }
        syncAria(el, true);
      },
      true
    );

    document.addEventListener("input", (e) => {
      const el = e.target;
      if (!el?.matches?.("input, select, textarea")) return;
      el.setCustomValidity("");
      if (!supportsUserInvalid) {
        el.classList.toggle("user-invalid-fallback", !el.validity.valid);
      }
      if (el.hasAttribute("aria-invalid")) {
        syncAria(el);
      }
    });

    document.addEventListener(
      "invalid",
      (e) => {
        const el = e.target;
        if (!supportsUserInvalid) {
          el.classList.add("user-invalid-fallback");
        }
        announced.add(el);
        syncAria(el);
      },
      true
    );
  }

  // --- Local Password Storage & Server API ---

  function getSavedPassword() {
    try {
      return (localStorage.getItem(PASSWORD_STORAGE_KEY) || "").trim();
    } catch {
      return "";
    }
  }

  function savePassword(pw) {
    localStorage.setItem(PASSWORD_STORAGE_KEY, pw.trim());
  }

  function removePassword() {
    localStorage.removeItem(PASSWORD_STORAGE_KEY);
  }

  async function extractErrorMessage(resp, fallbackMsg) {
    try {
      const json = await resp.json();
      if (json?.detail) return String(json.detail);
      if (json?.message) return String(json.message);
    } catch {
      // ignore JSON parse errors
    }
    return `${fallbackMsg} (HTTP ${resp.status})`;
  }

  async function fetchCsvFromServer() {
    const resp = await fetch(DATA_URL, { cache: "no-store" });
    if (!resp.ok) {
      throw new Error(`データの読み込みに失敗しました (HTTP ${resp.status})`);
    }
    return resp.text();
  }

  async function verifyPasswordWithServer(password) {
    const resp = await fetch("./api/auth/verify", {
      method: "POST",
      headers: {
        "X-Admin-Password": password,
      },
    });
    if (!resp.ok) {
      throw new Error(await extractErrorMessage(resp, "合言葉の確認に失敗しました"));
    }
    return resp.json();
  }

  async function createRoundOnServer(password, payload) {
    const resp = await fetch("./api/rounds", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": password,
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      throw new Error(await extractErrorMessage(resp, "記録の保存に失敗しました"));
    }
    return resp.json();
  }

  async function deleteRoundOnServer(password, dateStr, roundNum) {
    const url = `./api/rounds/${encodeURIComponent(dateStr)}/${encodeURIComponent(String(roundNum))}`;
    const resp = await fetch(url, {
      method: "DELETE",
      headers: {
        "X-Admin-Password": password,
      },
    });
    if (!resp.ok) {
      throw new Error(await extractErrorMessage(resp, "ラウンドの削除に失敗しました"));
    }
    return resp.json();
  }

  // --- UI Helpers ---

  function showBanner(type, message, withRankingLink = false) {
    const banner = document.getElementById("status-banner");
    banner.replaceChildren();
    banner.className = `status-banner status-banner-${type}`;

    const text = document.createElement("span");
    text.textContent = message;
    banner.appendChild(text);

    if (withRankingLink) {
      const link = document.createElement("a");
      link.href = "./index.html";
      link.className = "banner-link";
      link.textContent = "ランキングを開く →";
      banner.appendChild(link);
    }

    banner.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function hideBanner() {
    const banner = document.getElementById("status-banner");
    banner.className = "status-banner is-hidden";
    banner.replaceChildren();
  }

  function updateConnectionStatus(connected) {
    const badge = document.getElementById("connection-badge");
    const settingsBox = document.getElementById("settings-box");
    if (connected) {
      badge.className = "status-pill status-pill-ok";
      badge.textContent = "🟢 保存準備OK";
      settingsBox.open = false;
    } else {
      badge.className = "status-pill status-pill-warn";
      badge.textContent = "🔑 初回設定が必要です";
      settingsBox.open = true;
    }
  }

  function computeNextRoundForDate(dateStr) {
    const sameDateRounds = state.rows
      .filter((r) => r.date === dateStr && Number.isFinite(r.round))
      .map((r) => r.round);
    if (!sameDateRounds.length) return 1;
    return Math.max(...sameDateRounds) + 1;
  }

  function hasDuplicateRound(dateStr, roundNum) {
    return state.rows.some((r) => r.date === dateStr && r.round === roundNum);
  }

  function groupRoundsDescending() {
    const map = new Map();
    for (const r of state.rows) {
      const key = `${r.date}__${String(r.round).padStart(6, "0")}`;
      if (!map.has(key)) {
        map.set(key, {
          date: r.date,
          round: r.round,
          totalGameChips: r.totalGameChips,
          entries: [],
        });
      }
      map.get(key).entries.push({
        player: r.player,
        finalChips: r.finalChips,
      });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.date !== b.date) return a.date > b.date ? -1 : 1;
      return b.round - a.round;
    });
  }

  function renderRoundHistory() {
    const listEl = document.getElementById("history-manage-list");
    const toggleBtn = document.getElementById("toggle-all-history-btn");
    listEl.replaceChildren();

    const groups = groupRoundsDescending();
    if (!groups.length) {
      toggleBtn.classList.add("is-hidden");
      const empty = document.createElement("p");
      empty.className = "info-box";
      empty.textContent = "まだ記録されたラウンドはありません。";
      listEl.appendChild(empty);
      return;
    }

    if (groups.length > 10) {
      toggleBtn.classList.remove("is-hidden");
      toggleBtn.textContent = state.showAllHistory
        ? "最新10件だけ表示"
        : `全 ${groups.length} 件を表示`;
    } else {
      toggleBtn.classList.add("is-hidden");
    }

    const visibleGroups = state.showAllHistory ? groups : groups.slice(0, 10);

    for (const g of visibleGroups) {
      const item = document.createElement("div");
      item.className = "history-item";

      const info = document.createElement("div");
      info.className = "history-info";

      const meta = document.createElement("div");
      meta.className = "history-meta";
      meta.textContent = `${g.date} (Round ${g.round}) / 総チップ ${g.totalGameChips} 枚`;

      const summary = document.createElement("div");
      summary.className = "history-summary";
      const sortedEntries = [...g.entries].sort((a, b) => b.finalChips - a.finalChips);
      summary.textContent = sortedEntries
        .map((e) => `${e.player}: ${e.finalChips}枚`)
        .join("、");

      info.append(meta, summary);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "danger-ghost-btn history-delete-btn";
      delBtn.textContent = "削除";
      delBtn.setAttribute("aria-label", `${g.date} Round ${g.round} を削除`);
      delBtn.addEventListener("click", () => {
        openDeleteDialog(g);
      });

      item.append(info, delBtn);
      listEl.appendChild(item);
    }
  }

  function hydrateStateFromCsv(csvText) {
    state.rows = parseCsv(csvText);

    const playerSet = new Set(state.allPlayers);
    for (const r of state.rows) {
      if (r.player) playerSet.add(r.player);
    }
    state.allPlayers = Array.from(playerSet);

    const infoEl = document.getElementById("latest-record-info");
    if (state.rows.length > 0) {
      const sortedGames = [...state.rows].sort((a, b) => {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.round - b.round;
      });
      const last = sortedGames[sortedGames.length - 1];
      state.latestTotalChips = last.totalGameChips || 4500;
      state.lastGamePlayers = sortedGames
        .filter((r) => r.date === last.date && r.round === last.round)
        .map((r) => r.player);

      infoEl.textContent = `最新記録: ${last.date} (Round ${last.round})`;
    } else {
      state.lastGamePlayers = [];
      infoEl.textContent = "まだ記録がありません";
    }

    renderRoundHistory();
  }

  function renderMemberPicker() {
    const picker = document.getElementById("member-picker");
    picker.replaceChildren();

    if (!state.allPlayers.length) {
      const p = document.createElement("p");
      p.className = "field-hint";
      p.textContent = "下の入力欄からメンバーを追加してください。";
      picker.appendChild(p);
      return;
    }

    for (const player of state.allPlayers) {
      const selected = state.selectedPlayers.has(player);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "player-chip member-toggle-chip";
      btn.setAttribute("aria-pressed", selected ? "true" : "false");

      const check = document.createElement("span");
      check.className = "member-check-mark";
      check.setAttribute("aria-hidden", "true");
      check.textContent = selected ? "✓" : "+";

      const name = document.createElement("span");
      name.textContent = player;

      btn.append(check, name);
      btn.addEventListener("click", () => {
        if (state.selectedPlayers.has(player)) {
          state.selectedPlayers.delete(player);
        } else {
          state.selectedPlayers.add(player);
          if (!state.chipValues.has(player)) {
            state.chipValues.set(player, "0");
          }
        }
        renderMemberPicker();
        renderChipsList();
      });

      picker.appendChild(btn);
    }
  }

  function renderChipsList() {
    const listEl = document.getElementById("chips-list");
    listEl.replaceChildren();

    const activePlayers = state.allPlayers.filter((p) => state.selectedPlayers.has(p));
    if (!activePlayers.length) {
      const empty = document.createElement("p");
      empty.className = "info-box";
      empty.textContent = "上で参加メンバーを選んでください。";
      listEl.appendChild(empty);
      return;
    }

    activePlayers.forEach((player, idx) => {
      const row = document.createElement("div");
      row.className = "chip-input-row";

      const inputId = `chips-player-${idx}`;
      const errorId = `chips-error-${idx}`;

      const label = document.createElement("label");
      label.className = "chip-player-label";
      label.htmlFor = inputId;
      label.textContent = player;

      const controlWrap = document.createElement("div");
      controlWrap.className = "chip-input-wrap";

      const input = document.createElement("input");
      input.type = "text";
      input.id = inputId;
      input.name = `chips_${idx}`;
      input.dataset.player = player;
      input.dataset.error = errorId;
      input.className = "form-input chip-number-input";
      input.inputMode = "numeric";
      input.pattern = "[0-9]+";
      input.required = true;
      input.enterKeyhint = idx === activePlayers.length - 1 ? "done" : "next";
      input.value = state.chipValues.get(player) ?? "0";
      input.setAttribute("aria-invalid", "false");

      input.addEventListener("focus", () => {
        if (input.value === "0") {
          input.select();
        }
      });

      input.addEventListener("input", () => {
        state.chipValues.set(player, input.value);
      });

      input.addEventListener("blur", () => {
        const cleaned = normalizeDigits(input.value);
        input.value = cleaned === "" ? "0" : cleaned;
        state.chipValues.set(player, input.value);
      });

      const unit = document.createElement("span");
      unit.className = "chip-unit";
      unit.setAttribute("aria-hidden", "true");
      unit.textContent = "枚";

      const err = document.createElement("div");
      err.id = errorId;
      err.className = "field-error";
      const errIcon = document.createElement("span");
      errIcon.setAttribute("role", "img");
      errIcon.setAttribute("aria-label", "エラー");
      errIcon.textContent = "❌";
      err.append(errIcon, " 0以上の半角数字を入力してください。");

      controlWrap.append(input, unit);
      row.append(label, controlWrap, err);
      listEl.appendChild(row);
    });
  }

  function applyInitialFormDefaults() {
    const dateInput = document.getElementById("game-date");
    const roundInput = document.getElementById("game-round");
    const totalInput = document.getElementById("total-chips");

    if (!dateInput.value) {
      dateInput.value = getLocalTodayIso();
    }
    roundInput.value = String(computeNextRoundForDate(dateInput.value));
    if (!totalInput.value) {
      totalInput.value = String(state.latestTotalChips);
    }

    if (state.selectedPlayers.size === 0 && state.lastGamePlayers.length > 0) {
      state.lastGamePlayers.forEach((p) => {
        state.selectedPlayers.add(p);
        state.chipValues.set(p, "0");
      });
    }

    renderMemberPicker();
    renderChipsList();
  }

  function addNewPlayer() {
    const input = document.getElementById("new-player-name");
    const rawName = input.value.trim();
    if (!rawName) return;

    if (/[,\r\n]/.test(rawName)) {
      showBanner("error", "プレイヤー名にカンマ（,）は使えません。");
      input.focus();
      return;
    }

    if (!state.allPlayers.includes(rawName)) {
      state.allPlayers.push(rawName);
    }
    state.selectedPlayers.add(rawName);
    if (!state.chipValues.has(rawName)) {
      state.chipValues.set(rawName, "0");
    }

    input.value = "";
    hideBanner();
    renderMemberPicker();
    renderChipsList();
  }

  // --- Delete Confirmation Dialog ---

  function openDeleteDialog(roundGroup) {
    hideBanner();
    const password = getSavedPassword();
    if (!password) {
      updateConnectionStatus(false);
      showBanner("error", "削除するには先に「管理用の合言葉（初回設定）」を保存してください。");
      document.getElementById("admin-password").focus();
      return;
    }

    const dialog = document.getElementById("delete-round-dialog");
    const titleEl = document.getElementById("delete-dialog-title");
    const descEl = document.getElementById("delete-dialog-desc");

    state.pendingDeleteTarget = {
      date: roundGroup.date,
      round: roundGroup.round,
    };

    titleEl.textContent = `${roundGroup.date} (Round ${roundGroup.round}) を削除しますか？`;
    descEl.textContent = `参加 ${roundGroup.entries.length} 名・総チップ ${roundGroup.totalGameChips} 枚の記録を消去し、ランキングを再計算します。この操作は取り消せません。`;

    dialog.returnValue = "";
    dialog.showModal();
  }

  async function executePendingDelete(target) {
    const password = getSavedPassword();
    if (!password || !target) return;

    try {
      const result = await deleteRoundOnServer(password, target.date, target.round);
      hydrateStateFromCsv(result.csv);

      const dateInput = document.getElementById("game-date");
      const roundInput = document.getElementById("game-round");
      if (dateInput.value) {
        roundInput.value = String(computeNextRoundForDate(dateInput.value));
      }

      showBanner(
        "success",
        `${target.date} (Round ${target.round}) を削除しました。ランキングへ即時反映されています。`,
        true
      );
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "削除中にエラーが発生しました。");
    }
  }

  function setupDeleteDialog() {
    const dialog = document.getElementById("delete-round-dialog");
    dialog.addEventListener("close", () => {
      const choice = dialog.returnValue;
      dialog.returnValue = "";
      const target = state.pendingDeleteTarget;
      state.pendingDeleteTarget = null;
      if (choice === "delete" && target) {
        void executePendingDelete(target);
      }
    });

    // Fallback light-dismiss for browsers without closedby support (e.g. Safari)
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) {
          dialog.close("cancel");
        }
      });
    }
  }

  // --- Data Loading ---

  async function loadLatestData() {
    try {
      const csvText = await fetchCsvFromServer();
      hydrateStateFromCsv(csvText);
    } catch {
      document.getElementById("latest-record-info").textContent = "既存データを読み込めませんでした";
    }

    const password = getSavedPassword();
    const pwInput = document.getElementById("admin-password");
    if (password) {
      pwInput.value = password;
      try {
        await verifyPasswordWithServer(password);
        updateConnectionStatus(true);
        return true;
      } catch (err) {
        updateConnectionStatus(false);
        showBanner("error", err instanceof Error ? err.message : "接続確認に失敗しました。");
      }
    } else {
      updateConnectionStatus(false);
    }
    return false;
  }

  // --- Event Handlers ---

  async function handleSaveSettings(e) {
    e.preventDefault();
    hideBanner();

    const pwInput = document.getElementById("admin-password");
    const password = pwInput.value.trim();
    if (!password) {
      pwInput.setCustomValidity("管理用の合言葉を入力してください。");
      pwInput.reportValidity();
      pwInput.focus();
      return;
    }

    const saveBtn = document.getElementById("save-password-btn");
    saveBtn.disabled = true;
    saveBtn.textContent = "確認中…";

    try {
      await verifyPasswordWithServer(password);
      savePassword(password);
      updateConnectionStatus(true);
      showBanner("success", "合言葉を確認して保存しました！このまま記録の追加や削除ができます。");
    } catch (err) {
      updateConnectionStatus(false);
      showBanner("error", err instanceof Error ? err.message : "接続に失敗しました。");
      pwInput.focus();
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = "合言葉を保存して接続確認";
    }
  }

  function handleClearSettings() {
    removePassword();
    document.getElementById("admin-password").value = "";
    updateConnectionStatus(false);
    showBanner("info", "このブラウザに保存していた合言葉を削除しました。");
  }

  async function handleSubmitRecord(e) {
    e.preventDefault();
    if (state.isSubmitting) return;
    hideBanner();

    const password = getSavedPassword();
    if (!password) {
      updateConnectionStatus(false);
      showBanner("error", "先に「管理用の合言葉（初回設定）」を保存してください。");
      document.getElementById("admin-password").focus();
      return;
    }

    const dateInput = document.getElementById("game-date");
    const roundInput = document.getElementById("game-round");
    const totalInput = document.getElementById("total-chips");

    roundInput.value = normalizeDigits(roundInput.value);
    totalInput.value = normalizeDigits(totalInput.value);

    const chipInputs = Array.from(document.querySelectorAll("#chips-list .chip-number-input"));
    for (const input of chipInputs) {
      const cleaned = normalizeDigits(input.value);
      input.value = cleaned === "" ? "0" : cleaned;
      state.chipValues.set(input.dataset.player, input.value);
    }

    const form = document.getElementById("record-form");
    const roundNum = Number(roundInput.value);
    const totalChips = Number(totalInput.value);

    if (!Number.isInteger(roundNum) || roundNum < 1) {
      roundInput.setCustomValidity("1以上の半角数字を入力してください。");
    } else {
      roundInput.setCustomValidity("");
    }

    if (!Number.isInteger(totalChips) || totalChips < 1) {
      totalInput.setCustomValidity("1以上の半角数字を入力してください。");
    } else {
      totalInput.setCustomValidity("");
    }

    if (!form.checkValidity()) {
      const firstInvalid = form.querySelector(":invalid");
      if (firstInvalid) {
        firstInvalid.focus();
        firstInvalid.reportValidity();
      }
      return;
    }

    if (chipInputs.length === 0) {
      showBanner("error", "参加メンバーを1人以上選択してください。");
      document.getElementById("member-picker").scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    const entries = [];
    for (const input of chipInputs) {
      const player = input.dataset.player;
      const chips = Number(input.value);
      if (!Number.isInteger(chips) || chips < 0) {
        input.setCustomValidity("0以上の半角数字を入力してください。");
        input.focus();
        input.reportValidity();
        return;
      }
      entries.push({
        player,
        finalChips: chips,
      });
    }

    if (hasDuplicateRound(dateInput.value, roundNum)) {
      showBanner(
        "error",
        `${dateInput.value} の Round ${roundNum} はすでに記録されています。下の管理欄から削除するかラウンド番号を確認してください。`
      );
      roundInput.focus();
      return;
    }

    const submitBtn = document.getElementById("submit-record-btn");
    state.isSubmitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "記録を保存中…";

    try {
      const result = await createRoundOnServer(password, {
        date: dateInput.value,
        round: roundNum,
        totalGameChips: totalChips,
        entries,
      });

      hydrateStateFromCsv(result.csv);

      roundInput.value = String(computeNextRoundForDate(dateInput.value));
      for (const player of state.selectedPlayers) {
        state.chipValues.set(player, "0");
      }
      renderChipsList();

      showBanner(
        "success",
        `${dateInput.value} (Round ${roundNum}) を記録しました！ランキングに即時反映されました。`,
        true
      );
    } catch (err) {
      showBanner("error", err instanceof Error ? err.message : "保存中にエラーが発生しました。");
    } finally {
      state.isSubmitting = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "このラウンドを記録して即時反映する";
    }
  }

  function setupListeners() {
    document.getElementById("settings-form").addEventListener("submit", handleSaveSettings);
    document.getElementById("clear-password-btn").addEventListener("click", handleClearSettings);
    document.getElementById("record-form").addEventListener("submit", handleSubmitRecord);

    const togglePwBtn = document.getElementById("toggle-password-btn");
    const pwInput = document.getElementById("admin-password");
    togglePwBtn.addEventListener("click", () => {
      const isShowing = togglePwBtn.getAttribute("aria-pressed") === "true";
      const next = !isShowing;
      pwInput.type = next ? "text" : "password";
      togglePwBtn.setAttribute("aria-pressed", String(next));
      togglePwBtn.textContent = next ? "隠す" : "表示";
      togglePwBtn.setAttribute("aria-label", next ? "合言葉の文字を隠す" : "合言葉の文字を表示");
    });

    document.getElementById("game-date").addEventListener("change", (e) => {
      const val = e.target.value;
      if (val) {
        document.getElementById("game-round").value = String(computeNextRoundForDate(val));
      }
    });

    ["game-round", "total-chips"].forEach((id) => {
      const el = document.getElementById(id);
      el.addEventListener("blur", () => {
        el.value = normalizeDigits(el.value);
      });
    });

    document.getElementById("select-last-members-btn").addEventListener("click", () => {
      state.selectedPlayers.clear();
      state.lastGamePlayers.forEach((p) => {
        state.selectedPlayers.add(p);
        if (!state.chipValues.has(p)) state.chipValues.set(p, "0");
      });
      renderMemberPicker();
      renderChipsList();
    });

    document.getElementById("clear-members-btn").addEventListener("click", () => {
      state.selectedPlayers.clear();
      renderMemberPicker();
      renderChipsList();
    });

    document.getElementById("add-player-btn").addEventListener("click", addNewPlayer);
    document.getElementById("new-player-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        addNewPlayer();
      }
    });

    document.getElementById("toggle-all-history-btn").addEventListener("click", () => {
      state.showAllHistory = !state.showAllHistory;
      renderRoundHistory();
    });
  }

  async function init() {
    initValidationSync();
    setupDeleteDialog();
    setupListeners();
    await loadLatestData();
    applyInitialFormDefaults();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
