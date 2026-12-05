/**
 * Clean, Large-Font UI Controller for D&D Copilot.
 * Features 1-click Chrome <-> Groq toggle, large What's Going On view,
 * minimized transcript drawer, tabbed center focus, and crash-safe session recording.
 */
(function (global) {
  const store = global.DnDCopilot.Store;
  const gemini = global.DnDCopilot.GeminiClient;

  let activeTab = "advisor"; // "advisor" | "puzzle" | "combat"
  let toastTimeout = null;
  let currentRecordingObjectUrl = null;
  let currentLoadedAudioFile = null;
  let isUpdatingIdeas = false;
  let lastCustomAdvisorQuestionAt = 0;
  let driveArchiveStatus = null;
  let driveMysteriesData = null;
  let mysteryFilter = "all";
  let fastPlayCancelled = false;
  let isFastPlaying = false;
  let liveIdeasDebounceTimer = null;
  let rollModalCategory = "spells";
  let rollModalSelectedId = "";
  let rollModalToggleState = new Map();
  let rollModalCastLevels = new Map();
  let lastRollResult = null;
  let pendingVttRoll = null;
  const recentAutoSpentSpells = new Map();
  let lastLiveRollCoach = null;
  let localProfileReady = false;
  let localProfileSyncTimer = null;
  let lastLocalProfileHash = "";
  let lastAutoCombatState = null;
  let userPinnedTab = false;
  let lastRecStatus = { isRecording: false, elapsedLabel: "" };
  const expandedTeammateIds = new Set();

  function updateLiveSessionButton() {
    const btn = el("btnLiveSession");
    const lbl = el("liveSessionLabel");
    if (!btn || !lbl) return;
    const isRec = Boolean(sessionRecorder?.isRecording);
    const isLis = Boolean(audioListener?.isListening);
    btn.classList.toggle("live-active", isRec || isLis);
    if (isRec) {
      lbl.textContent = `Stop · ${lastRecStatus.elapsedLabel || "REC"}`;
    } else if (isLis) {
      lbl.textContent = "Stop Listening";
    } else {
      lbl.textContent = "Live + Record";
    }
  }

  function el(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function showToast(msg, isError = false) {
    const banner = el("toastBanner");
    if (!banner) return;
    banner.textContent = msg;
    banner.style.borderColor = isError ? "#ef4444" : "#f0c46c";
    banner.classList.remove("hidden");
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => banner.classList.add("hidden"), 4000);
  }

  let sessionRecorder = null;
  let audioListener = null;

  function updateDuplicateTabBanner(info) {
    const banner = el("duplicateTabBanner");
    const txt = el("duplicateTabText");
    if (!banner || !txt) return;
    if (!info?.isDuplicate || !info.peer) {
      banner.classList.add("hidden");
      return;
    }
    txt.textContent = info.peer.isRecording
      ? "🔴 Your original D&D Copilot tab is already open & recording! Switch back to that tab — AboveVTT rolls & sheets are syncing to it automatically (keep this helper tab open in the background)."
      : "🔗 Connected to your already-open D&D Copilot tab! Switch back to your original tab — AboveVTT is syncing to it automatically (keep this helper tab open in the background).";
    banner.classList.remove("hidden");
  }

  const bridge = new global.DnDCopilot.AboveVttBridgeHost(store, {
    onToast: (m) => showToast(m, false),
    onNewAboveVttRolls: (newRolls) => handleIncomingAboveVttRolls(newRolls),
    getTabStatus: () => ({
      isRecording: Boolean(sessionRecorder?.isRecording),
      isListening: Boolean(audioListener?.isListening),
      lineCount: store.state.transcript?.length || 0
    }),
    onPeerStatusChange: (info) => updateDuplicateTabBanner(info)
  });

  function getActiveHeroForRolls() {
    const st = store.state;
    return (
      st.party.find((p) => String(p.id) === String(st.myCharacterId)) ||
      st.party[0] ||
      null
    );
  }

  function renderLiveRollCoachBanner() {
    const box = el("liveRollCoachBanner");
    if (!box) return;
    if (!lastLiveRollCoach) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const items = (lastLiveRollCoach.bullets || [])
      .slice(0, 4)
      .map((b) => `<li>${escapeHtml(b)}</li>`)
      .join("");
    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="simple-row" style="justify-content:space-between;margin-bottom:4px;">
        <strong>🎲 Full Potential Coach — ${escapeHtml(lastLiveRollCoach.title)}</strong>
        <button type="button" id="btnDismissLiveRollCoach" class="btn btn-quiet" style="padding:2px 8px;font-size:12px;">✕</button>
      </div>
      ${
        lastLiveRollCoach.sayScript
          ? `<div style="margin:4px 0 6px;color:#fef3c7;">🗣️ <strong>Say:</strong> “${escapeHtml(
              lastLiveRollCoach.sayScript
            )}”</div>`
          : ""
      }
      ${items ? `<ul style="margin:4px 0 0 18px;padding:0;">${items}</ul>` : ""}
    `;
    el("btnDismissLiveRollCoach")?.addEventListener("click", () => {
      lastLiveRollCoach = null;
      renderLiveRollCoachBanner();
    });
  }

  function buildVttSayScript(spec, hitTotal, dmgTotal, mods = []) {
    const rm = global.DnDCopilot?.RollMaximizer;
    const shortName = formatRollDisplayTitle(spec).replace(/\s+Saving Throw$/i, " Save").trim();
    const parts = [];
    if (hitTotal != null) {
      const verb = spec?.kind === "spell_attack" || spec?.kind === "weapon_attack" ? " to hit" : "";
      parts.push(`${hitTotal}${verb}`);
    } else if (spec?.saveDc) {
      parts.push(`DC ${spec.saveDc}${spec.saveAbility ? ` ${spec.saveAbility}` : ""}`);
    }
    if (dmgTotal != null) {
      const dmgType = (spec?.damageTypes || [])[0] || "";
      parts.push(`${dmgTotal}${dmgType ? ` ${dmgType}` : ""} dmg`);
    }
    const headline = parts.length ? `${shortName}: ${parts.join(", ")}` : `${shortName}: Sent to AboveVTT`;
    const tags = (mods || [])
      .map((m) => (rm?.formatShortSayTag ? rm.formatShortSayTag(m, { upcastNote: spec?.upcastNote || "" }) : ""))
      .filter(Boolean);
    return tags.length ? `${headline} — ${tags.join(", ")}` : headline;
  }

  function handleIncomingAboveVttRolls(newRolls) {
    const rm = global.DnDCopilot?.RollMaximizer;
    const myChar = getActiveHeroForRolls();
    if (!rm || !myChar || !Array.isArray(newRolls) || newRolls.length === 0) return;

    const myFirst = String(myChar.name || "").trim().split(/\s+/)[0].toLowerCase();
    const matching = newRolls.filter((r) => {
      if (!r || r.kind === "chat") return false;
      const actorLow = String(r.actor || "").toLowerCase();
      return (
        actorLow === String(myChar.name || "").toLowerCase() ||
        (myFirst.length >= 3 && actorLow.includes(myFirst))
      );
    });

    if (pendingVttRoll && Date.now() - pendingVttRoll.sentAt < 15000 && matching.length > 0) {
      let updatedPending = false;
      const specNameLow = String(pendingVttRoll.rollSpec?.name || "").toLowerCase();
      for (const r of matching) {
        const actLow = String(r.action || "").toLowerCase();
        const sameAction = specNameLow && (actLow.includes(specNameLow) || specNameLow.includes(actLow));
        const veryRecent = Date.now() - pendingVttRoll.sentAt < 8000;
        if (!sameAction && !veryRecent) continue;
        if (r.kind === "damage" && r.total != null) {
          pendingVttRoll.vttDmgTotal = r.total;
          updatedPending = true;
        } else if (r.total != null) {
          pendingVttRoll.vttHitTotal = r.total;
          updatedPending = true;
        }
      }
      if (updatedPending) {
        pendingVttRoll.sayAloudScript = buildVttSayScript(
          pendingVttRoll.rollSpec,
          pendingVttRoll.vttHitTotal,
          pendingVttRoll.vttDmgTotal,
          pendingVttRoll.activeMods
        );
        if (lastRollResult === pendingVttRoll && !el("rollMaximizerModal")?.classList.contains("hidden")) {
          renderRollModal();
        }
      }
    }

    const picked = matching[matching.length - 1];
    if (!picked) return;

    // Auto-update my hero's sheet if the roll came directly from AboveVTT/DDB (not already spent via Copilot modal)
    const handledViaPending =
      pendingVttRoll &&
      Date.now() - pendingVttRoll.sentAt < 15000 &&
      String(picked.action || "")
        .toLowerCase()
        .includes(String(pendingVttRoll.rollSpec?.name || "").toLowerCase().slice(0, 8));
    if (!handledViaPending) {
      const actLow = String(picked.action || "").toLowerCase();
      const matchedSpell = (myChar.spells || []).find((sp) => {
        const nm = String(sp?.name || "").toLowerCase();
        return nm.length >= 3 && actLow.includes(nm) && Number(sp.level || 0) >= 1;
      });
      if (matchedSpell) {
        const spendKey = `${myChar.id}:${matchedSpell.name.toLowerCase()}`;
        const prevAt = Number(recentAutoSpentSpells.get(spendKey) || 0);
        if (Date.now() - prevAt > 8000) {
          recentAutoSpentSpells.set(spendKey, Date.now());
          const lvlMatch = String(picked.action || "").match(/\(L(\d)\)/i);
          const castLevel = lvlMatch ? Number(lvlMatch[1]) : Number(matchedSpell.level || 1);
          store.recordPlayerRollResources(
            myChar.id,
            {
              name: matchedSpell.name,
              isSpell: true,
              level: Number(matchedSpell.level || 1),
              castLevel,
              concentration: Boolean(matchedSpell.concentration)
            },
            []
          );
        }
      }
    }

    const analyzed = rm.analyzeAboveVttRoll(picked, myChar, store.state.party);
    if (!analyzed) return;
    const activeReminders = analyzed.reminders.slice(0, 4);
    const sayLines = activeReminders.map((x) => x.sayThis).filter(Boolean).slice(0, 3);
    lastLiveRollCoach = {
      title: `${myChar.name} · ${picked.action}${picked.total != null ? ` (Rolled ${picked.total})` : ""}`,
      sayScript: sayLines.join(" "),
      bullets: activeReminders.map((r) => `${r.title}: ${r.extraNote || r.sayThis}`)
    };
    renderLiveRollCoachBanner();
    if (sayLines[0]) {
      showToast(`🎲 ${picked.action}: ${sayLines[0].slice(0, 120)}`);
    }
  }

  function playSoftAlertChime() {
    try {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const gain = ctx.createGain();
      gain.gain.value = 0.08;
      gain.connect(ctx.destination);

      const osc1 = ctx.createOscillator();
      osc1.frequency.value = 440;
      osc1.connect(gain);
      osc1.start();
      osc1.stop(ctx.currentTime + 0.16);

      const osc2 = ctx.createOscillator();
      osc2.frequency.value = 330;
      osc2.connect(gain);
      osc2.start(ctx.currentTime + 0.18);
      osc2.stop(ctx.currentTime + 0.38);
      setTimeout(() => ctx.close().catch(() => {}), 600);
    } catch (_) {}
  }

  let lastAlertSentAt = 0;

  function triggerHealthWarning(msg) {
    const bar = el("healthAlertBanner");
    const txt = el("healthAlertText");
    if (bar && txt) {
      txt.textContent = msg;
      bar.classList.remove("hidden");
    }

    // Throttle audible chime & OS notifications so repeated retries don't spam every 8s
    if (Date.now() - lastAlertSentAt < 25000) return;
    lastAlertSentAt = Date.now();

    playSoftAlertChime();

    if (bridge.isExtensionContext()) {
      chrome.runtime.sendMessage({ type: "HEALTH_ALERT", message: msg }).catch(() => {});
    } else if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        new Notification("D&D Copilot — Recording/Transcript Alert", { body: msg });
      } catch (_) {}
    }
  }

  function clearHealthWarning() {
    el("healthAlertBanner")?.classList.add("hidden");
    if (bridge.isExtensionContext()) {
      chrome.runtime.sendMessage({ type: "HEALTH_CLEAR" }).catch(() => {});
    }
  }

  sessionRecorder = new global.DnDCopilot.SessionRecorder(
    (recStatus) => {
      lastRecStatus = recStatus || { isRecording: false, elapsedLabel: "" };
      const recBtn = el("btnToggleRecord");
      const recLbl = el("recordBtnLabel");
      if (recBtn && recLbl) {
        recBtn.classList.toggle("recording", recStatus.isRecording);
        recLbl.textContent = recStatus.isRecording
          ? `⏹ ${recStatus.elapsedLabel}`
          : "⏺ Record Only";
      }
      updateLiveSessionButton();
      bridge.notifyTabStatusChanged();
      if (!el("savedModal")?.classList.contains("hidden")) {
        renderSavedModal();
      }
    },
    (alertMsg) => triggerHealthWarning(alertMsg)
  );

  audioListener = new global.DnDCopilot.TableAudioListener(store, {
    onInterimText: (text) => {
      const box = el("interimSpeechBanner");
      if (!box) return;
      if (text) {
        box.textContent = text;
        box.classList.remove("hidden");
      } else {
        box.classList.add("hidden");
      }
    },
    onStatusChange: ({ listening, source }) => {
      const micBtn = el("btnToggleMic");
      const micLbl = el("micBtnLabel");
      if (micBtn) micBtn.classList.toggle("listening", listening && source === "mic");
      if (micLbl) micLbl.textContent = listening && source === "mic" ? "⏹ Stop Mic" : "🎙️ Mic Only";

      const sysBtn = el("btnSystemAudio");
      const sysLbl = el("sysAudioBtnLabel");
      if (sysBtn) sysBtn.classList.toggle("listening", listening && source === "system");
      if (sysLbl)
        sysLbl.textContent = listening && source === "system" ? "⏹ Stop PC Audio" : "🔊 PC Audio";

      const fileBtn = el("btnLoadAudioFile");
      if (fileBtn) fileBtn.classList.toggle("listening", listening && source === "file");

      updateLiveSessionButton();
      bridge.notifyTabStatusChanged();
      renderTopBar(store.state, store.settings);
    },
    onVolumeLevel: (pct) => {
      const bar = el("vuBarFill");
      if (bar) bar.style.width = `${pct}%`;
    },
    onError: (errMsg) => showToast(errMsg, true),
    onHealthAlert: (alertMsg) => triggerHealthWarning(alertMsg),
    onHealthRecovered: () => clearHealthWarning(),
    onSpeechBatchReady: async () => {
      try {
        const res = await gemini.analyzeTableSituation(store);
        if (res?._appliedPartyUpdates?.length > 0) {
          showToast(`Auto-updated sheets: ${res._appliedPartyUpdates.slice(0, 2).join("; ")}`);
        }
        await refreshLiveIdeasSilently();
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    }
  });

  async function refreshLiveIdeasSilently(force = false) {
    if (isUpdatingIdeas || store.settings?.autoUpdateIdeas === false) return;
    if (!force && Date.now() - lastCustomAdvisorQuestionAt < 15000) return;
    isUpdatingIdeas = true;
    try {
      await gemini.adviseTacticsAndSpells(store, "");
      if (store.state.puzzle?.isActive || store.state.situation?.sceneMode === "Puzzle") {
        await gemini.solvePuzzle(store);
      }
    } catch (_) {
      // Keep quiet during background continuous updates
    } finally {
      isUpdatingIdeas = false;
    }
  }

  function scheduleLiveIdeasRefresh() {
    if (liveIdeasDebounceTimer) clearTimeout(liveIdeasDebounceTimer);
    liveIdeasDebounceTimer = setTimeout(() => {
      liveIdeasDebounceTimer = null;
      refreshLiveIdeasSilently(true);
    }, 350);
  }

  function getIdeaCategoryBadge(rec) {
    const rawCat = String(rec?.category || "").trim();
    const meta = String(rec?.slotInfo || "");
    const title = String(rec?.spellOrAction || "");
    const combined = `${rawCat} ${meta} ${title}`;
    if (/say|roleplay|ask\s+dm|dialogue|parley|speech/i.test(rawCat) || rec?.sayThis && !/spell|slot|cantrip/i.test(rawCat)) {
      return { cls: "cat-say", label: rawCat || "💬 Say / Ask" };
    }
    if (/puzzle|theory|hypothesis/i.test(rawCat || meta)) {
      return { cls: "cat-puzzle", label: rawCat || "🧩 Puzzle / Theory" };
    }
    if (/check|investigat|skill|perception|insight/i.test(rawCat || meta)) {
      return { cls: "cat-check", label: rawCat || "🔎 Check / Info" };
    }
    if (/item|gear|clever|move|help|tactic/i.test(rawCat) || /item|equipped|attuned|bead|potion/i.test(meta)) {
      return { cls: "cat-item", label: rawCat || "🎒 Item / Move" };
    }
    if (/spell|slot|cantrip|ritual/i.test(combined)) {
      return { cls: "cat-spell", label: rawCat || "✨ Spell" };
    }
    return { cls: "cat-say", label: rawCat || "💡 Idea" };
  }

  function reconcileSlotInfoWithSheet(slotInfo, myChar) {
    const str = String(slotInfo || "");
    if (!myChar?.spellSlots?.length) return str;
    return str.replace(/\b(Pact\s+)?L(\d+)\s+slot\s*\(\d+\/\d+\s+left\)/gi, (full, pactPfx, lvlStr) => {
      const lvl = Number(lvlStr);
      const wantsPact = Boolean(pactPfx);
      const slot =
        myChar.spellSlots.find((s) => Number(s.level) === lvl && Boolean(s.isPact) === wantsPact) ||
        myChar.spellSlots.find((s) => Number(s.level) === lvl);
      if (!slot) return full;
      return `${slot.isPact ? "Pact " : ""}L${slot.level} slot (${slot.remaining}/${slot.max} left)`;
    });
  }

  /* ---------------- RENDERING ---------------- */

  function renderTopBar(state, settings) {
    const bridgeBtn = el("btnOpenBridgeModal");
    const bridgeTxt = el("bridgeStatusText");
    const isConnected = state.bridgeStatus.mode !== "disconnected";
    bridgeBtn.classList.toggle("connected", isConnected);
    bridgeTxt.textContent = isConnected ? "AboveVTT Live" : "AboveVTT";

    const mode =
      settings.speechMode === "groq"
        ? "groq"
        : settings.speechMode === "deepgram"
        ? "deepgram"
        : "chrome";
    el("btnEngineChrome").classList.toggle("active", mode === "chrome");
    el("btnEngineGroq").classList.toggle("active", mode === "groq");
    el("btnEngineDeepgram")?.classList.toggle("active", mode === "deepgram");
    updateLiveSessionButton();
  }

  function renderWhatsGoingOn(state) {
    const sit = state.situation || {};
    el("sceneModeBadge").textContent = sit.sceneMode || "Exploration";

    const locEl = el("situationLocation");
    if (locEl) {
      if (sit.location) {
        locEl.textContent = sit.location;
        locEl.classList.remove("hidden");
      } else {
        locEl.classList.add("hidden");
      }
    }

    el("situationHeadline").textContent =
      sit.headline || "Ready to listen to your game.";

    const bullets = (sit.summaryBullets || []).slice(0, 3);
    el("situationBullets").innerHTML = bullets
      .map((b) => `<li>${escapeHtml(b)}</li>`)
      .join("");

    const objs = sit.activeObjectives || [];
    const objBox = el("situationObjectives");
    if (objs.length > 0) {
      objBox.classList.remove("hidden");
      objBox.innerHTML = `<strong>Current Goals</strong>${objs
        .slice(0, 3)
        .map((o) => `<div>• ${escapeHtml(o)}</div>`)
        .join("")}`;
    } else {
      objBox.classList.add("hidden");
    }

    const movesBox = el("situationNextMoves");
    if (movesBox) {
      movesBox.classList.add("hidden");
      movesBox.innerHTML = "";
    }

    const npcs = sit.notableNpcs || [];
    const npcBox = el("situationNpcs");
    if (npcBox) {
      if (npcs.length > 0) {
        npcBox.classList.remove("hidden");
        npcBox.innerHTML = `<span style="font-size:13px;color:var(--text-muted);font-weight:600;">NPCs / Names:</span>${npcs
          .map(
            (n) =>
              `<button type="button" class="npc-chip" data-search-npc="${escapeHtml(
                n
              )}" title="Search past Drive transcripts for ${escapeHtml(n)}">🔍 ${escapeHtml(n)}</button>`
          )
          .join("")}`;
      } else {
        npcBox.classList.add("hidden");
      }
    }

    const beats = state.sessionBeats || [];
    const tlDrawer = el("sessionTimelineDrawer");
    const tlList = el("sessionTimelineList");
    const beatCount = el("beatCount");
    if (tlDrawer && tlList && beatCount) {
      beatCount.textContent = String(beats.length);
      if (beats.length > 0) {
        tlDrawer.classList.remove("hidden");
        tlList.innerHTML = beats
          .map(
            (b, i) => `
            <div class="timeline-beat">
              <strong>Act ${i + 1} (${escapeHtml(b.sceneMode || "Scene")}${
              b.location ? ` · ${escapeHtml(b.location)}` : ""
            }):</strong> ${escapeHtml(b.headline)}
            </div>
          `
          )
          .join("");
      } else {
        tlDrawer.classList.add("hidden");
      }
    }

    // Minimized Transcript Drawer
    el("transcriptCount").textContent = String(state.transcript.length);
    const listEl = el("transcriptList");
    if (state.transcript.length === 0) {
      listEl.innerHTML = `<div class="muted-p">Nothing transcribed yet.</div>`;
    } else {
      listEl.innerHTML = state.transcript
        .slice(-40)
        .reverse()
        .map(
          (t) => `
          <div class="transcript-line">
            <div class="transcript-line-head">
              <span><strong>${escapeHtml(t.speaker)}</strong> · ${formatTime(t.timestamp)}</span>
              <button class="btn btn-quiet" style="padding:2px 8px;font-size:12.5px;" data-pin-clue="${escapeHtml(
                t.id
              )}">
                ${t.pinnedAsClue ? "✓ Clue" : "+ Clue"}
              </button>
            </div>
            <div>${escapeHtml(t.text)}</div>
          </div>
        `
        )
        .join("");
    }
  }

  function renderCenterFocus(state) {
    const isInCombatNow = Boolean(
      state.combat?.inCombat ||
        String(state.situation?.sceneMode || "").toLowerCase() === "combat"
    );
    el("combatLiveDot")?.classList.toggle("hidden", !isInCombatNow);

    if (lastAutoCombatState === null) {
      if (isInCombatNow && !userPinnedTab) {
        activeTab = "combat";
      }
    } else if (isInCombatNow !== lastAutoCombatState) {
      userPinnedTab = false;
      if (isInCombatNow && activeTab !== "combat") {
        activeTab = "combat";
        showToast("⚔️ Combat detected — switched to Combat HUD");
      } else if (!isInCombatNow && activeTab === "combat") {
        activeTab = "advisor";
        showToast("💡 Combat ended — back to Your Move");
      }
    }
    lastAutoCombatState = isInCombatNow;

    el("viewAdvisor").classList.toggle("hidden", activeTab !== "advisor");
    el("viewPuzzle").classList.toggle("hidden", activeTab !== "puzzle");
    el("viewCombat").classList.toggle("hidden", activeTab !== "combat");

    document.querySelectorAll(".focus-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-tab") === activeTab);
    });

    // 1. Live Ideas & Best Moves
    const enabledMem = (store.campaignMemory || []).filter((m) => m.enabled !== false);
    const seenMemTitles = new Set(enabledMem.map((m) => String(m.title || "").toLowerCase()));
    const extraArchivedCount = (store.savedTranscripts || []).filter(
      (s) => s && !seenMemTitles.has(String(s.title || "").toLowerCase())
    ).length;
    const driveArchiveCount = Math.max(
      Number(driveArchiveStatus?.cachedTranscriptCount || 0),
      Number(driveArchiveStatus?.cachedSummaryCount || 0)
    );
    const pastBadge = el("pastSessionCount");
    if (pastBadge) {
      pastBadge.textContent = String(enabledMem.length + extraArchivedCount + driveArchiveCount);
    }

    const myChar =
      state.party.find((p) => String(p.id) === String(state.myCharacterId)) || state.party[0] || null;
    if (myChar) {
      el("playingAsLabel").textContent = `★ ${myChar.name}`;
    } else {
      el("playingAsLabel").textContent = "Select ★ Me on your hero →";
    }

    const rm = global.DnDCopilot?.RollMaximizer;
    const rollCatalog = myChar && rm ? rm.getRollCatalog(myChar, state.party) : null;
    const allRollSpecs = rollCatalog
      ? [
          ...(rollCatalog.spellsAndAttacks || []),
          ...(rollCatalog.saves || []),
          ...(rollCatalog.skills || [])
        ]
      : [];

    const quickStrip = el("quickActionStrip");
    if (quickStrip) {
      quickStrip.classList.add("hidden");
      quickStrip.innerHTML = "";
    }

    const findMatchingRollSpec = (actionText) => {
      const low = String(actionText || "").trim().toLowerCase();
      if (!low || allRollSpecs.length === 0) return null;
      return (
        allRollSpecs.find((sp) => {
          const nm = String(sp.name || "").trim().toLowerCase();
          return nm.length >= 3 && (low === nm || low.includes(nm));
        }) || null
      );
    };

    const concAlert = el("concentrationAlert");
    const rawWarn = String(state.advisor?.concentrationWarning || "").trim();
    const cleanWarn = /concentration\s+is\s+free/i.test(rawWarn) ? "" : rawWarn;
    const concText = myChar?.concentratingOn
      ? cleanWarn || `⚠️ Concentrating on ${myChar.concentratingOn} — another Concentration spell will drop it.`
      : cleanWarn;
    if (concText) {
      concAlert.textContent = concText;
      concAlert.classList.remove("hidden");
    } else {
      concAlert.classList.add("hidden");
    }

    const tieInBox = el("pastSessionTieInBox");
    if (tieInBox) {
      if (state.advisor?.pastSessionConnection) {
        tieInBox.textContent = `Past Sessions: ${state.advisor.pastSessionConnection}`;
        tieInBox.classList.remove("hidden");
      } else {
        tieInBox.classList.add("hidden");
      }
    }

    const topRecs = (state.advisor.recommendations || []).slice(0, 3);
    const overviewEl = el("advisorOverview");
    if (overviewEl) {
      if (topRecs.length > 0) {
        overviewEl.classList.add("hidden");
      } else {
        overviewEl.classList.remove("hidden");
        if (state.advisor.tacticalOverview) {
          overviewEl.textContent = state.advisor.tacticalOverview;
        }
      }
    }

    const customBox = el("advisorCustomAnswer");
    if (state.advisor.customAnswer) {
      customBox.textContent = state.advisor.customAnswer;
      customBox.classList.remove("hidden");
    } else {
      customBox.classList.add("hidden");
    }

    el("advisorRecommendations").innerHTML = topRecs
      .map((r) => {
        const cat = getIdeaCategoryBadge(r);
        const matchedSpec = findMatchingRollSpec(r.spellOrAction);
        const rollBtnHtml = matchedSpec
          ? `<button type="button" class="btn btn-action idea-roll-btn" data-open-roll-id="${escapeHtml(
              matchedSpec.id
            )}" title="Prep & roll ${escapeHtml(matchedSpec.name)}">Roll</button>`
          : "";
        const slotText = reconcileSlotInfoWithSheet(r.slotInfo, myChar);
        const slotDisplay = slotText && !/^none$/i.test(slotText.trim()) ? escapeHtml(slotText) : "";
        const cleanSay = String(r.sayThis || "").replace(/^["“]|["”]$/g, "").trim();
        const sayQuoteHtml = cleanSay
          ? `<div class="idea-say-quote"><span>“${escapeHtml(cleanSay)}”</span><button type="button" class="btn btn-quiet idea-copy-btn" data-copy-say="${escapeHtml(
              cleanSay
            )}" title="Copy line">Copy</button></div>`
          : "";
        return `
        <div class="big-card">
          <div class="big-card-top">
            <span class="big-card-title">
              <span class="idea-cat-badge ${cat.cls}">${escapeHtml(cat.label)}</span>
              ${escapeHtml(r.rank)}. ${escapeHtml(r.spellOrAction)}
            </span>
            ${
              slotDisplay || rollBtnHtml
                ? `<span class="big-card-meta">${slotDisplay}${rollBtnHtml}</span>`
                : ""
            }
          </div>
          ${sayQuoteHtml}
          <p class="big-card-desc">${escapeHtml(r.whyBest)}</p>
        </div>
      `;
      })
      .join("");

    // 2. Puzzle
    const puz = state.puzzle;
    const insc = el("puzzleInscriptionInput");
    if (document.activeElement !== insc) {
      insc.value = puz.promptOrInscription || "";
    }

    el("puzzleCluesList").innerHTML = (puz.clues || [])
      .map(
        (c, i) => `
        <div class="clue-row">
          <span>• ${escapeHtml(c)}</span>
          <button class="btn btn-quiet" style="padding:3px 9px;" data-remove-clue="${i}">✕</button>
        </div>
      `
      )
      .join("");

    el("puzzleHypothesesList").innerHTML = (puz.hypotheses || [])
      .map(
        (h) => `
        <div class="big-card">
          <div class="big-card-top">
            <span class="big-card-title">${escapeHtml(h.solution)}</span>
            <span class="big-card-meta">${escapeHtml(h.confidence)}</span>
          </div>
          <p class="big-card-desc">${escapeHtml(h.reasoning)}</p>
        </div>
      `
      )
      .join("");

    el("puzzleNextChecks").innerHTML =
      puz.nextChecks && puz.nextChecks.length > 0
        ? `<strong>What to Try Next:</strong><ul>${puz.nextChecks
            .map((n) => `<li>${escapeHtml(n)}</li>`)
            .join("")}</ul>`
        : "";

    renderDriveMysteries();

    // 3. Combat & Rolls
    const cmb = state.combat;
    el("combatRoundLabel").textContent = cmb.inCombat
      ? `Round ${cmb.round || 1} (Player-Fair Combat View)`
      : "Out of Combat";

    const myStatsEl = el("myCombatStatsBar");
    if (myStatsEl) {
      if (myChar) {
        const slotBits = (myChar.spellSlots || [])
          .map((s) => `${s.isPact ? "P" : "L"}${s.level}:${s.remaining}/${s.max}`)
          .join(" ");
        myStatsEl.classList.remove("hidden");
        myStatsEl.textContent = `★ ${myChar.name} · AC ${myChar.ac}${
          myChar.spellSaveDc ? ` · DC ${myChar.spellSaveDc}` : ""
        }${myChar.spellAttackBonus != null ? ` · Atk +${myChar.spellAttackBonus}` : ""}${
          myChar.concentratingOn ? ` · 🔮 ${myChar.concentratingOn}` : ""
        }${slotBits ? ` · [${slotBits}]` : ""}`;
      } else {
        myStatsEl.classList.add("hidden");
      }
    }

    const spellDeckEl = el("combatSpellDeck");
    if (spellDeckEl) {
      const combatSpecs = rollCatalog?.spellsAndAttacks || [];
      if (combatSpecs.length > 0) {
        spellDeckEl.classList.remove("hidden");
        spellDeckEl.innerHTML = combatSpecs
          .slice(0, 14)
          .map((sp) => {
            const isHit = sp.kind === "spell_attack" || sp.kind === "weapon_attack";
            const isSaveDmg = (sp.kind === "spell_save" || sp.kind === "item_save") && Boolean(sp.damageFormula);
            const tagCls = isHit ? "combat-tag-hit" : isSaveDmg ? "combat-tag-dmg" : "combat-tag-util";
            const tagTxt = isHit ? "🎯 TO HIT" : isSaveDmg ? "💥 SAVE DMG" : "🛡️ UTILITY";
            const statBit = isHit
              ? `+${Number(sp.attackBonus || 0)}${sp.damageFormula ? ` · ${sp.damageFormula}` : ""}`
              : sp.saveDc
              ? `DC ${sp.saveDc}${sp.damageFormula ? ` · ${sp.damageFormula}` : ""}`
              : sp.damageFormula || (sp.level ? `L${sp.level}` : sp.castingTime || "");
            return `
              <button type="button" class="combat-spell-chip" data-open-roll-id="${escapeHtml(sp.id)}" title="${escapeHtml(sp.subLabel || sp.name)}">
                <span class="combat-tag ${tagCls}">${tagTxt}</span>
                <strong>${escapeHtml(sp.name)}</strong>
                ${statBit ? `<span style="color:var(--text-muted);">${escapeHtml(statBit)}</span>` : ""}
              </button>
            `;
          })
          .join("");
      } else {
        spellDeckEl.innerHTML = "";
        spellDeckEl.classList.add("hidden");
      }
    }

    const triageEl = el("combatPartyTriage");
    if (triageEl) {
      const triageItems = (state.party || [])
        .map((p) => {
          const tags = [];
          if (p.hp.current <= Math.floor(p.hp.max * 0.7)) tags.push(`${p.hp.current}/${p.hp.max} HP`);
          if (p.concentratingOn) tags.push(`Conc: ${p.concentratingOn}`);
          if (p.conditions?.length) tags.push(p.conditions.join(", "));
          if (p.inspiration) tags.push("✨ Inspired");
          return tags.length > 0 ? `${p.name} (${tags.join(" · ")})` : "";
        })
        .filter(Boolean);
      if (triageItems.length > 0) {
        triageEl.classList.remove("hidden");
        triageEl.innerHTML = `<strong>Party Status:</strong> ${escapeHtml(triageItems.join("  |  "))}`;
      } else {
        triageEl.classList.add("hidden");
      }
    }

    const initStrip = el("initiativeStrip");
    if (cmb.initiativeOrder && cmb.initiativeOrder.length > 0) {
      initStrip.classList.remove("hidden");
      initStrip.innerHTML = cmb.initiativeOrder
        .map(
          (i) => `
          <span class="init-chip ${i.isCurrentTurn ? "current" : ""}">
            ${i.isCurrentTurn ? "▶ " : ""}${escapeHtml(i.name)}
          </span>
        `
        )
        .join("");
    } else {
      initStrip.classList.add("hidden");
    }

    const enemyEl = el("enemyList");
    if (!cmb.enemies || cmb.enemies.length === 0) {
      enemyEl.innerHTML = `<p class="muted-p">No enemies tracked yet — spoken foes auto-appear here, or click <strong>+ Add</strong> above.</p>`;
    } else {
      enemyEl.innerHTML = cmb.enemies
        .map((e) => {
          const selected = cmb.activeTargetTokenId === e.tokenId;
          const notes = [];
          if (e.isBloodied) notes.push("🩸 Bloodied");
          if (e.highestMissRoll !== null || e.lowestHitRoll !== null) {
            if (e.highestMissRoll !== null && e.lowestHitRoll !== null) {
              notes.push(`AC ${e.highestMissRoll + 1}–${e.lowestHitRoll}`);
            } else if (e.lowestHitRoll !== null) {
              notes.push(`AC ≤ ${e.lowestHitRoll}`);
            } else {
              notes.push(`AC ≥ ${e.highestMissRoll + 1}`);
            }
          }
          if (e.observedTraits?.length) notes.push(...e.observedTraits);
          const effectsHtml =
            Array.isArray(e.usedEffects) && e.usedEffects.length > 0
              ? `<div class="enemy-effects-row">${e.usedEffects
                  .map(
                    (ef, idx) =>
                      `<span class="enemy-effect-chip ${ef.kind === "damage" ? "is-dmg" : ""}">${escapeHtml(
                        ef.label
                      )}${ef.amount != null ? ` (${ef.amount})` : ""} <button type="button" class="enemy-effect-x" data-remove-enemy-effect="${escapeHtml(
                        e.tokenId
                      )}:${idx}" title="Clear">✕</button></span>`
                  )
                  .join("")}</div>`
              : "";

          return `
            <div class="big-card ${selected ? "enemy-card-selected" : ""} ${
            e.isDefeated ? "enemy-card-defeated" : ""
          }">
              <div class="big-card-top">
                <span class="big-card-title" style="cursor:pointer;" data-select-enemy="${escapeHtml(
                  e.tokenId
                )}">
                  ${selected ? "🎯 " : ""}${escapeHtml(e.name)}
                </span>
                <span class="dmg-pill">${e.damageTaken || 0} dmg</span>
              </div>
              ${notes.length ? `<div class="enemy-sub">${escapeHtml(notes.join("  ·  "))}</div>` : ""}
              ${effectsHtml}
              <div class="simple-row" style="flex-wrap:wrap;">
                <button class="btn btn-quiet" data-enemy-dmg="${escapeHtml(e.tokenId)}" data-amt="5">+5</button>
                <button class="btn btn-quiet" data-enemy-dmg="${escapeHtml(e.tokenId)}" data-amt="10">+10</button>
                <button class="btn btn-quiet" data-enemy-custom-dmg="${escapeHtml(e.tokenId)}">+ Custom</button>
                <button class="btn btn-quiet" data-enemy-miss="${escapeHtml(e.tokenId)}" title="Log an attack roll that missed to narrow AC">Miss AC</button>
                <button class="btn btn-quiet" data-enemy-hit="${escapeHtml(e.tokenId)}" title="Log an attack roll that hit to narrow AC">Hit AC</button>
                <button class="btn btn-quiet" data-enemy-toggle="${escapeHtml(e.tokenId)}" data-field="isBloodied">Bloodied</button>
                <button class="btn btn-quiet" data-enemy-toggle="${escapeHtml(e.tokenId)}" data-field="isDefeated">${
            e.isDefeated ? "Revive" : "Down"
          }</button>
              </div>
              <div class="enemy-quick-tags">
                <button type="button" class="btn btn-quiet enemy-tag-btn" data-enemy-tag="${escapeHtml(e.tokenId)}" data-tag-label="-10 ft (Ray of Frost)">+ -10 ft</button>
                <button type="button" class="btn btn-quiet enemy-tag-btn" data-enemy-tag="${escapeHtml(e.tokenId)}" data-tag-label="0 Spd (Ice)">+ 0 Spd</button>
                <button type="button" class="btn btn-quiet enemy-tag-btn" data-enemy-tag="${escapeHtml(e.tokenId)}" data-tag-label="Restrained (Web)">+ Web</button>
                <button type="button" class="btn btn-quiet enemy-tag-btn" data-enemy-tag="${escapeHtml(e.tokenId)}" data-tag-label="Prone">+ Prone</button>
                <button type="button" class="btn btn-quiet enemy-tag-btn" data-enemy-tag="${escapeHtml(e.tokenId)}" data-tag-label="__custom__">+ Used Spell/Tag</button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    const getRollTypeBadge = (kind, action = "") => {
      const k = String(kind || "").toLowerCase();
      const aLow = String(action || "").toLowerCase();
      if (k === "attack" || /to hit/.test(aLow)) return { cls: "badge-hit", label: "🎯 TO HIT" };
      if (k === "damage" || /dmg|damage/.test(aLow)) return { cls: "badge-dmg", label: "💥 DMG" };
      if (k === "save" || /save|saving/.test(aLow)) return { cls: "badge-save", label: "🛡️ SAVE" };
      if (k === "heal" || /heal|cure/.test(aLow)) return { cls: "badge-heal", label: "💚 HEAL" };
      if (k === "initiative" || /init/.test(aLow)) return { cls: "badge-check", label: "⚡ INIT" };
      if (k === "check" || k === "skill") return { cls: "badge-check", label: "🎲 CHECK" };
      return { cls: "badge-util", label: "✨ SPELL" };
    };

    const cevEl = el("combatEventsList");
    const cEvents = cmb.combatEvents || [];
    if (cevEl) {
      if (cEvents.length === 0) {
        cevEl.innerHTML = `<p class="muted-p">No combat beats captured yet — updates automatically from live table speech or Fast Play.</p>`;
      } else {
        cevEl.innerHTML = cEvents
          .slice(-14)
          .reverse()
          .map(
            (ev) => {
              const tb = getRollTypeBadge(ev.kind, ev.action);
              return `
            <div class="combat-event-row ${ev.kind === "damage" ? "is-damage" : ""}">
              <span class="combat-event-badge">R${escapeHtml(ev.round || 1)}</span>
              <span class="roll-type-pill ${tb.cls}">${tb.label}</span>
              <strong>${escapeHtml(ev.actor || "Table")}</strong>${
              ev.action ? ` · ${escapeHtml(ev.action)}` : ""
            }${ev.target ? ` → ${escapeHtml(ev.target)}` : ""}
              <div style="color:var(--text-soft);margin-top:2px;">${escapeHtml(ev.detail || "")}</div>
            </div>
          `;
            }
          )
          .join("");
      }
    }

    const activeEnemy =
      cmb.enemies.find((e) => e.tokenId === cmb.activeTargetTokenId) || cmb.enemies[0] || null;

    const rollsEl = el("gameLogList");
    if (state.gameLog.length === 0) {
      rollsEl.innerHTML = `<p class="muted-p">No AboveVTT rolls yet (or click ↻ Sync VTT).</p>`;
    } else {
      rollsEl.innerHTML = state.gameLog
        .slice(-12)
        .reverse()
        .map((r) => {
          const tb = getRollTypeBadge(r.kind, r.action);
          const canApplyDmg =
            r.kind === "damage" && r.total != null && activeEnemy && !r.attributedTo;
          const canTagOther =
            r.kind !== "damage" && r.kind !== "chat" && activeEnemy && !r.attributedTo;
          return `
            <div class="roll-row">
              <div>
                <span class="roll-type-pill ${tb.cls}">${tb.label}</span>
                <strong>${escapeHtml(r.actor)}</strong> — ${escapeHtml(r.action)}
                ${r.formula ? `<span style="color:var(--text-muted);font-size:12.5px;"> (${escapeHtml(r.formula)})</span>` : ""}
                ${r.attributedTo ? `<span style="color:#f0c46c;"> · → ${escapeHtml(r.attributedTo)}</span>` : ""}
              </div>
              <div class="simple-row">
                ${
                  canApplyDmg
                    ? `<button class="btn btn-action" style="padding:4px 10px;font-size:13px;" data-apply-roll="${escapeHtml(
                        r.fingerprint
                      )}">Apply → ${escapeHtml(activeEnemy.name.slice(0, 12))}</button>`
                    : canTagOther
                    ? `<button class="btn btn-quiet" style="padding:3px 9px;font-size:12.5px;" data-tag-roll="${escapeHtml(
                        r.fingerprint
                      )}">Tag → ${escapeHtml(activeEnemy.name.slice(0, 12))}</button>`
                    : ""
                }
                ${r.total != null ? `<span class="roll-num">${r.total}</span>` : ""}
              </div>
            </div>
          `;
        })
        .join("");
    }
  }

  function resolveCharacterSheetUrl(pc) {
    const raw = String(pc?.sheetUrl || "").trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith("/")) return `https://www.dndbeyond.com${raw}`;
    const cleanId = String(pc?.id || "").trim();
    if (/^\d+$/.test(cleanId)) {
      return `https://www.dndbeyond.com/characters/${cleanId}`;
    }
    return "";
  }

  function renderParty(state) {
    const bannerEl = el("autoSheetBanner");
    const batch = state.lastAutoSheetBatch;
    if (bannerEl) {
      if (batch?.descriptions?.length > 0) {
        bannerEl.classList.remove("hidden");
        bannerEl.innerHTML = `
          <span class="auto-sheet-banner-text">🎙️ <strong>Auto-updated:</strong> ${escapeHtml(
            batch.descriptions.join(" · ")
          )}</span>
          <span class="auto-sheet-banner-actions">
            <button id="btnUndoAutoSheets" type="button" class="btn btn-quiet" style="padding:3px 9px;font-size:12.5px;">↩ Undo</button>
            <button id="btnDismissAutoSheets" type="button" class="btn btn-quiet" style="padding:3px 8px;font-size:12.5px;">✕</button>
          </span>
        `;
      } else {
        bannerEl.classList.add("hidden");
        bannerEl.innerHTML = "";
      }
    }

    const groupSelect = el("partyGroupSelect");
    if (groupSelect) {
      const names = store.getPartyGroupNames();
      const activeGroup = store.getActivePartyGroupName();
      const opts = names.map(
        (n) =>
          `<option value="${escapeHtml(n)}" ${
            n === activeGroup ? "selected" : ""
          }>Party: ${escapeHtml(n)}</option>`
      );
      if (activeGroup === "__demo__") {
        opts.push(`<option value="__demo__" selected>Party: Demo</option>`);
      }
      groupSelect.innerHTML = opts.join("");
    }

    const listEl = el("partyList");
    if (state.party.length === 0) {
      const gLabel =
        store.getActivePartyGroupName() === "__demo__"
          ? "Demo"
          : store.getActivePartyGroupName();
      listEl.innerHTML = `
        <div class="info-block">
          <strong>${escapeHtml(gLabel)} — No Sheets Yet</strong>
          <p class="muted-p">Click <strong>+ Hero</strong> above to sync your D&amp;D Beyond character sheets into <strong>${escapeHtml(
            gLabel
          )}</strong>.</p>
        </div>
      `;
      return;
    }

    const sortedParty = [...state.party].sort((a, b) => {
      const aMe = String(a.id) === String(state.myCharacterId) ? 1 : 0;
      const bMe = String(b.id) === String(state.myCharacterId) ? 1 : 0;
      return bMe - aMe;
    });

    listEl.innerHTML = sortedParty
      .map((pc) => {
        const isMe = String(pc.id) === String(state.myCharacterId);
        const isExpanded = isMe || expandedTeammateIds.has(String(pc.id));
        const pct = Math.max(
          0,
          Math.min(100, Math.round((pc.hp.current / Math.max(1, pc.hp.max)) * 100))
        );
        const barColor =
          pct <= 30
            ? "linear-gradient(90deg, #be123c, #e11d48)"
            : pct <= 60
            ? "linear-gradient(90deg, #b45309, #d97706)"
            : "linear-gradient(90deg, #15803d, #22c55e)";

        if (!isExpanded) {
          const isDown = pc.hp.current <= 0;
          const isBloodied = !isDown && pct <= 50;
          const condList = pc.conditions || [];
          const badges = [];
          if (pc.inspiration) badges.push(`<span class="hero-slim-badge" title="Heroic Inspiration">✨</span>`);
          if (pc.concentratingOn) {
            badges.push(
              `<span class="hero-slim-badge" title="Concentrating on ${escapeHtml(pc.concentratingOn)}">🔮</span>`
            );
          }
          if (isDown) {
            badges.push(`<span class="hero-slim-badge alert">Down</span>`);
          } else if (condList.length > 0) {
            const firstCond = String(condList[0]);
            const shortCond = firstCond.length > 7 ? `${firstCond.slice(0, 6)}…` : firstCond;
            badges.push(`<span class="hero-slim-badge alert" title="${escapeHtml(condList.join(", "))}">${escapeHtml(shortCond)}</span>`);
          }
          return `
            <div class="hero-slim-row ${isDown ? "is-down" : isBloodied ? "is-bloodied" : ""}" data-toggle-expand-hero="${escapeHtml(
            pc.id
          )}" title="${escapeHtml(pc.name)} — ${escapeHtml(pc.classSummary)} · AC ${pc.ac} (Click to expand)">
              <div class="hero-slim-left">
                <span class="hero-slim-name">${escapeHtml(pc.name)}</span>
                ${badges.join("")}
              </div>
              <div class="hero-slim-right">
                <div class="hero-slim-hpbar">
                  <div class="hp-fill" style="width:${pct}%;background:${barColor};"></div>
                  <div class="hp-text">${pc.hp.current}/${pc.hp.max}</div>
                </div>
                <span class="hero-slim-chevron">▾</span>
              </div>
            </div>
          `;
        }

        const slotsHtml =
          pc.spellSlots && pc.spellSlots.length > 0
            ? `<div class="slots-wrap">
                ${pc.spellSlots
                  .map((s, idx) => {
                    const full = "●".repeat(Math.max(0, s.remaining));
                    const used = "○".repeat(Math.max(0, s.used));
                    return `
                      <div class="slot-pill" data-slot-char="${escapeHtml(
                        pc.id
                      )}" data-slot-idx="${idx}" title="Click to spend · Shift+Click to restore">
                        <span>${s.isPact ? `Pact ${s.level}` : `L${s.level}`}</span>
                        <span class="slot-dots">${full}${used}</span>
                      </div>
                    `;
                  })
                  .join("")}
               </div>`
            : "";

        const spellsHtml =
          pc.spells && pc.spells.length > 0
            ? `<details class="hero-spells">
                <summary>Spells (${pc.spells.length})</summary>
                <div class="hero-spell-items">
                  ${pc.spells
                    .map(
                      (sp) => `
                      <div class="hero-spell-row" title="${escapeHtml(sp.summary)}">
                        <strong>${sp.level === 0 ? "Cantrip" : `L${sp.level}`} · ${escapeHtml(
                        sp.name
                      )}</strong>
                        <span style="color:#8b9bb8;"> · ${escapeHtml(sp.castingTime)}${
                        sp.concentration ? " · Conc" : ""
                      }</span>
                      </div>
                    `
                    )
                    .join("")}
                </div>
              </details>`
            : "";

        const sheetUrl = resolveCharacterSheetUrl(pc);
        const nameHtml = sheetUrl
          ? `<a class="hero-name-link" href="${escapeHtml(
              sheetUrl
            )}" target="_blank" rel="noopener noreferrer" title="Open D&amp;D Beyond character sheet">${escapeHtml(
              pc.name
            )}</a>`
          : escapeHtml(pc.name);
        const sheetBtnHtml = sheetUrl
          ? `<a class="btn btn-quiet hero-util-btn" href="${escapeHtml(
              sheetUrl
            )}" target="_blank" rel="noopener noreferrer" title="Open D&amp;D Beyond Character Sheet">Sheet ↗</a>`
          : !String(pc.id || "").startsWith("demo-")
          ? `<button type="button" class="btn btn-quiet hero-util-btn" data-link-pc="${escapeHtml(
              pc.id
            )}" title="Link D&amp;D Beyond sheet URL so stats auto-update">Link</button>`
          : "";
        const inspBtnHtml = `<button type="button" class="btn btn-quiet btn-insp ${
          pc.inspiration ? "active" : ""
        }" data-toggle-insp="${escapeHtml(pc.id)}" title="${
          pc.inspiration
            ? "Heroic Inspiration Active (click to spend)"
            : "Click to grant Heroic Inspiration"
        }">✨ Insp</button>`;
        const syncTooltip = pc.lastSyncedAt ? `Synced ${formatTime(pc.lastSyncedAt)}` : "";
        const autoTagHtml = pc.lastAutoUpdateNote
          ? ` <span class="auto-note-tag">🎙️ ${escapeHtml(pc.lastAutoUpdateNote)}</span>`
          : "";

        const statusChips = [];
        if (pc.concentratingOn) {
          statusChips.push(
            `<button type="button" class="status-chip conc" data-clear-conc="${escapeHtml(
              pc.id
            )}" title="Click to drop Concentration">🔮 Conc: ${escapeHtml(
              pc.concentratingOn
            )} ✕</button>`
          );
        }
        for (const cond of pc.conditions || []) {
          statusChips.push(
            `<button type="button" class="status-chip" data-cond-char="${escapeHtml(
              pc.id
            )}" data-remove-cond="${escapeHtml(
              cond
            )}" title="Click to clear condition">${escapeHtml(cond)} ✕</button>`
          );
        }
        const statusRowHtml =
          statusChips.length > 0 ? `<div class="hero-status-row">${statusChips.join("")}</div>` : "";

        return `
          <div class="hero-card ${isMe ? "is-me" : "is-teammate-expanded"}">
            <div class="hero-head-row">
              <div class="hero-name">${nameHtml}</div>
              <div class="hero-util-row">
                ${sheetBtnHtml}
                ${
                  !isMe
                    ? `<button type="button" class="btn btn-quiet hero-util-btn" data-toggle-expand-hero="${escapeHtml(
                        pc.id
                      )}" title="Collapse to slim bar">▴</button>`
                    : ""
                }
                <button class="btn btn-quiet hero-util-btn" data-remove-pc="${escapeHtml(
                  pc.id
                )}" title="Remove">✕</button>
              </div>
            </div>
            <div class="hero-class" title="${escapeHtml(syncTooltip)}">${escapeHtml(
          pc.classSummary
        )} · AC ${pc.ac}${autoTagHtml}</div>

            <div class="hero-action-row">
              ${inspBtnHtml}
              ${
                isMe
                  ? `<button type="button" class="btn btn-quiet" data-open-roll-for="${escapeHtml(
                      pc.id
                    )}" title="Open Roll &amp; Full Potential Coach">Roll</button>`
                  : ""
              }
              <button class="btn ${isMe ? "btn-action" : "btn-quiet"}" data-set-me="${escapeHtml(
          pc.id
        )}">
                ${isMe ? "★ Me" : "☆ Me"}
              </button>
            </div>

            <div class="hp-row">
              <button class="btn btn-quiet hp-step-btn" data-hp-char="${escapeHtml(
                pc.id
              )}" data-hp-delta="-1">−</button>
              <div class="hp-bar">
                <div class="hp-fill" style="width:${pct}%;background:${barColor};"></div>
                <div class="hp-text">
                  ${pc.hp.current} / ${pc.hp.max} HP${pc.hp.temp > 0 ? ` (+${pc.hp.temp})` : ""}
                </div>
              </div>
              <button class="btn btn-quiet hp-step-btn" data-hp-char="${escapeHtml(
                pc.id
              )}" data-hp-delta="1">+</button>
            </div>

            ${slotsHtml}
            ${statusRowHtml}
            ${spellsHtml}
          </div>
        `;
      })
      .join("");
  }

  function getCatalogForCategory(catalog, cat) {
    if (cat === "saves") return catalog.saves || [];
    if (cat === "skills") return catalog.skills || [];
    return catalog.spellsAndAttacks || [];
  }

  function getEffectiveRollSpec(selected, myChar) {
    const rm = global.DnDCopilot?.RollMaximizer;
    if (!rm || !selected) {
      return { effectiveSpec: selected, upcastOpts: [], castLevel: null };
    }
    const baseOpts = rm.getUpcastOptions ? rm.getUpcastOptions(selected, myChar) : [];
    if (baseOpts.length === 0) {
      return { effectiveSpec: selected, upcastOpts: [], castLevel: null };
    }

    const stored = rollModalCastLevels.get(selected.id);
    const minLvl = baseOpts[0].level;
    const castLevel = stored != null && stored >= minLvl ? stored : minLvl;
    const upcastOpts = [...baseOpts];

    if (selected.isSpell && Number(selected.level || 0) >= 1) {
      const highestBase = upcastOpts[upcastOpts.length - 1].level;
      for (let lvl = highestBase + 1; lvl <= Math.min(9, castLevel); lvl++) {
        const scaled = rm.applyUpcastToRollSpec(selected, lvl);
        const suffix = scaled.damageFormula
          ? ` · ${scaled.damageFormula}`
          : scaled.upcastNote
          ? ` · ${scaled.upcastNote}`
          : "";
        upcastOpts.push({
          level: lvl,
          remaining: null,
          max: null,
          damageFormula: scaled.damageFormula,
          upcastNote: scaled.upcastNote,
          label: `L${lvl}${suffix}`
        });
      }
    }

    const effectiveSpec = rm.applyUpcastToRollSpec
      ? rm.applyUpcastToRollSpec(selected, castLevel)
      : selected;
    return { effectiveSpec, upcastOpts, castLevel };
  }

  function formatRollDisplayTitle(spec) {
    if (!spec) return "";
    const baseLvl = Number(spec.baseLevel ?? spec.level ?? 0);
    const castLvl = Number(spec.castLevel ?? baseLvl);
    if (castLvl > baseLvl && baseLvl > 0) {
      return spec.kind === "item_save" && /necklace/i.test(spec.name || "")
        ? `${spec.name} (${castLvl} beads)`
        : `${spec.name} (L${castLvl})`;
    }
    return spec.name;
  }

  function renderRollModal() {
    const rm = global.DnDCopilot?.RollMaximizer;
    const myChar = getActiveHeroForRolls();
    const heroBadge = el("rollModalHeroLabel");
    const pickerEl = el("rollPickerList");
    const detailEl = el("rollDetailPane");
    if (!rm || !pickerEl || !detailEl) return;

    if (!myChar) {
      if (heroBadge) heroBadge.textContent = "No Hero Synced";
      pickerEl.innerHTML = `<div class="muted-p">Sync or select your character (★ Me) in the Party column first.</div>`;
      detailEl.classList.add("hidden");
      return;
    }

    if (heroBadge) {
      heroBadge.textContent = `★ ${myChar.name} (${myChar.classSummary})${myChar.inspiration ? " · ✨ Inspired" : ""}`;
    }

    document.querySelectorAll("[data-roll-cat]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-roll-cat") === rollModalCategory);
    });

    const catalog = rm.getRollCatalog(myChar, store.state.party);
    const items = getCatalogForCategory(catalog, rollModalCategory);
    const query = String(el("rollSearchInput")?.value || "").trim().toLowerCase();
    const filtered = query
      ? [
          ...(catalog.spellsAndAttacks || []),
          ...(catalog.saves || []),
          ...(catalog.skills || [])
        ].filter((r) => `${r.name} ${r.subLabel}`.toLowerCase().includes(query))
      : items;

    if (filtered.length === 0) {
      pickerEl.innerHTML = `<div class="muted-p">No matching rolls found on ${escapeHtml(myChar.name)}.</div>`;
      detailEl.classList.add("hidden");
      return;
    }

    if (!filtered.some((r) => r.id === rollModalSelectedId)) {
      rollModalSelectedId = filtered[0].id;
      lastRollResult = null;
    }

    pickerEl.innerHTML = filtered
      .map(
        (r) => `
        <button type="button" class="roll-pick-btn ${r.id === rollModalSelectedId ? "active" : ""}" data-pick-roll="${escapeHtml(r.id)}">
          <span class="roll-pick-name">${escapeHtml(r.name)}</span>
          <span class="roll-pick-sub">${escapeHtml(r.subLabel || "")}</span>
        </button>
      `
      )
      .join("");

    const selected = filtered.find((r) => r.id === rollModalSelectedId) || filtered[0];
    detailEl.classList.remove("hidden");

    const { effectiveSpec, upcastOpts, castLevel } = getEffectiveRollSpec(selected, myChar);
    const analysis = rm.analyzeRollPotential(effectiveSpec, myChar, store.state.party);
    el("rollSelectedTitle").textContent = formatRollDisplayTitle(effectiveSpec);
    el("rollBaseSummary").textContent = analysis.baseSummary;
    el("rollAlreadyIncluded").innerHTML = (analysis.alreadyIncluded || [])
      .map((chip) => `<span class="roll-included-chip">✓ ${escapeHtml(chip)}</span>`)
      .join("");

    const upcastBar = el("rollUpcastBar");
    if (upcastBar) {
      if (upcastOpts.length > 0) {
        const barLabel = effectiveSpec.kind === "item_save" ? "🔥 Beads:" : "✨ Cast Level:";
        const buttonsHtml = upcastOpts
          .map((opt) => {
            const isActive = opt.level === castLevel;
            const isEmpty = opt.max != null && opt.remaining === 0;
            const extraNote =
              opt.upcastNote && !String(opt.label || "").includes(opt.upcastNote)
                ? ` · ${opt.upcastNote}`
                : "";
            const slotTxt =
              opt.max != null ? `<span class="roll-slot-pill">(${opt.remaining}/${opt.max})</span>` : "";
            return `
              <button type="button" class="roll-upcast-btn${isActive ? " active" : ""}${isEmpty ? " is-empty" : ""}" data-cast-level="${opt.level}">
                <span>${escapeHtml(opt.label)}${escapeHtml(extraNote)}</span>${slotTxt}
              </button>
            `;
          })
          .join("");
        const maxOptLvl = upcastOpts[upcastOpts.length - 1].level;
        const moreBtn =
          selected.isSpell && Number(selected.level || 0) >= 1 && maxOptLvl < 9
            ? `<button type="button" class="roll-upcast-btn roll-upcast-more" data-cast-level="${maxOptLvl + 1}" title="Upcast to Level ${maxOptLvl + 1}">+ L${maxOptLvl + 1}</button>`
            : "";
        upcastBar.innerHTML = `<span class="roll-upcast-label">${barLabel}</span>${buttonsHtml}${moreBtn}`;
        upcastBar.classList.remove("hidden");
      } else {
        upcastBar.innerHTML = "";
        upcastBar.classList.add("hidden");
      }
    }

    if (!rollModalToggleState.has(selected.id)) {
      rollModalToggleState.set(
        selected.id,
        new Set(analysis.modifiers.filter((m) => m.defaultOn).map((m) => m.id))
      );
    }
    const activeSet = rollModalToggleState.get(selected.id);

    const modListEl = el("rollModifiersList");
    if (analysis.modifiers.length === 0) {
      modListEl.innerHTML = `<div class="muted-p">No extra situational features detected for this roll.</div>`;
    } else {
      modListEl.innerHTML = analysis.modifiers
        .map((m) => {
          const checked = activeSet.has(m.id);
          const compactNote = rm.formatCompactModifierNote
            ? rm.formatCompactModifierNote(m, { upcastNote: effectiveSpec.upcastNote })
            : m.sayThis;
          const titleLow = String(m.title || "").toLowerCase();
          const titleStem = titleLow.split("—")[0].trim();
          const badgeLow = String(m.badge || "").toLowerCase();
          const noteLow = String(compactNote || "").toLowerCase();
          const showSub =
            compactNote &&
            !titleLow.includes(noteLow) &&
            !noteLow.startsWith(badgeLow) &&
            (!titleStem || !noteLow.startsWith(titleStem));
          return `
            <label class="roll-mod-row">
              <input type="checkbox" data-roll-mod="${escapeHtml(m.id)}" ${checked ? "checked" : ""} />
              <div class="roll-mod-main">
                <div class="roll-mod-top">
                  <span class="roll-mod-title">${escapeHtml(m.title)}</span>
                  <span class="roll-mod-badge">${escapeHtml(m.badge || m.source)}</span>
                </div>
                ${showSub ? `<div class="roll-mod-say">${escapeHtml(compactNote)}</div>` : ""}
              </div>
            </label>
          `;
        })
        .join("");
    }

    const resBox = el("rollResultBox");
    const copyBtn = el("btnCopyRollScript");
    if (
      lastRollResult &&
      lastRollResult.rollSpec?.id === selected.id &&
      Number(lastRollResult.rollSpec?.castLevel ?? 0) === Number(effectiveSpec.castLevel ?? 0)
    ) {
      resBox.classList.remove("hidden");
      copyBtn?.classList.remove("hidden");

      const totalPills = [];
      let vttBannerHtml = "";
      let vttOfflineHtml = "";

      if (lastRollResult.vttDispatched) {
        const cmdPills = (lastRollResult.vttCommands || [])
          .map((c) => (c.preview ? `<span class="roll-vtt-cmd">${escapeHtml(c.preview)}</span>` : ""))
          .join(" ");
        vttBannerHtml = `
          <div class="roll-vtt-status">
            <span>✓ Sent to AboveVTT Game Log (visible to DM &amp; party)</span>
            <span>${cmdPills}</span>
          </div>
        `;
        const hitCmd = (lastRollResult.vttCommands || []).find((c) => c.part === "tohit");
        const dmgCmd = (lastRollResult.vttCommands || []).find((c) => c.part === "damage");
        if (hitCmd) {
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">${lastRollResult.vttHitTotal != null ? lastRollResult.vttHitTotal : "Sent →"}</span>
              <span class="roll-total-sub">${escapeHtml(lastRollResult.vttHitTotal != null ? "VTT Rolled" : "Rolling in AboveVTT")}</span>
            </div>
          `);
        } else if (effectiveSpec.saveDc) {
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">DC ${effectiveSpec.saveDc}</span>
              <span class="roll-total-sub">${escapeHtml(effectiveSpec.saveAbility || "Saving Throw")}</span>
            </div>
          `);
        }
        if (dmgCmd) {
          const typeLabel = (effectiveSpec.damageTypes || []).join("/") || "damage";
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">${
                lastRollResult.vttDmgTotal != null
                  ? `${lastRollResult.vttDmgTotal} ${escapeHtml(typeLabel)}`
                  : `VTT ${escapeHtml(effectiveSpec.damageFormula || "Dmg")}`
              }</span>
              <span class="roll-total-sub">${escapeHtml(effectiveSpec.damageFormula || "")}</span>
            </div>
          `);
        }
      } else {
        if (lastRollResult.d20Result) {
          const d20 = lastRollResult.d20Result;
          const d20Desc =
            d20.mode === "flat-10"
              ? `Clockwork 10${d20.baseMod >= 0 ? `+${d20.baseMod}` : d20.baseMod}`
              : `d20(${d20.rawD20s.join(",")}${d20.mode !== "normal" ? `→${d20.chosenD20}` : ""})${
                  d20.baseMod >= 0 ? `+${d20.baseMod}` : d20.baseMod
                }${d20.flatExtra ? `+${d20.flatExtra}` : ""}${
                  d20.bonusDiceRolls.length
                    ? `+${d20.bonusDiceRolls.map((b) => b.total).join("+")}`
                    : ""
                }`;
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">${d20.total}${d20.isCrit ? " 🎯" : ""}</span>
              <span class="roll-total-sub">${escapeHtml(d20Desc)}</span>
            </div>
          `);
        } else if (effectiveSpec.saveDc) {
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">DC ${effectiveSpec.saveDc}</span>
              <span class="roll-total-sub">${escapeHtml(effectiveSpec.saveAbility || "Saving Throw")}</span>
            </div>
          `);
        }

        if (lastRollResult.damageResult) {
          const dmg = lastRollResult.damageResult;
          const typeLabel = (dmg.damageTypes || []).join("/") || "damage";
          const diceHtml = (dmg.dice || [])
            .map((d) =>
              d.upgraded
                ? `<span class="die-chip die-upgraded" title="Elemental Adept upgraded 1 → 2">1→${d.final}</span>`
                : `<span class="die-chip ${dmg.isCrit ? "die-crit" : ""}">${d.final}</span>`
            )
            .join("");
          const extraDiceHtml = (dmg.extraDamageRolls || [])
            .flatMap((er) =>
              (er.dice || []).map(
                (d) => `<span class="die-chip">+${d.final} ${escapeHtml(er.type)}</span>`
              )
            )
            .join("");
          totalPills.push(`
            <div class="roll-total-pill">
              <span class="roll-total-num">${dmg.total} ${escapeHtml(typeLabel)}</span>
              <span class="roll-total-sub">${escapeHtml(dmg.formula)}${dmg.isCrit ? " (CRIT 2× Dice!)" : ""}</span>
            </div>
            <div class="roll-dice-row">${diceHtml}${extraDiceHtml}</div>
          `);
        }

        if (lastRollResult.vttOfflineNotice) {
          vttOfflineHtml = `<div class="roll-vtt-hint">ℹ️ Rolled locally — open an AboveVTT tab (with D&amp;D Copilot extension enabled) to send rolls straight into the VTT Game Log.</div>`;
        }
      }

      const resSpend = lastRollResult.resourceSpend;
      let resourceHtml = "";
      if (resSpend && (resSpend.spentSlot || resSpend.setConcentration || resSpend.spentInspiration)) {
        const resParts = [];
        if (resSpend.spentSlot) {
          resParts.push(
            `-1 ${resSpend.spentSlot.isPact ? "Pact " : "L"}${resSpend.spentSlot.level} slot (${resSpend.spentSlot.remaining}/${resSpend.spentSlot.max} left)`
          );
        }
        if (resSpend.setConcentration) resParts.push(`Conc: ${resSpend.setConcentration}`);
        if (resSpend.spentInspiration) resParts.push("Used Inspiration");
        resourceHtml = `
          <div class="roll-resource-bar">
            <span>✓ Sheet updated: ${escapeHtml(resParts.join(" · "))}</span>
            <button type="button" class="btn btn-quiet" style="padding:2px 8px;font-size:11.5px;" data-undo-roll-spend="1">↩ Undo</button>
          </div>
        `;
      }

      resBox.innerHTML = `
        ${vttBannerHtml}
        ${resourceHtml}
        <div class="roll-result-totals">${totalPills.join("")}</div>
        <div id="rollSayAloudBox" class="roll-say-box">
          🗣️ <strong>Say:</strong> “${escapeHtml(lastRollResult.sayAloudScript)}”
        </div>
        ${vttOfflineHtml}
      `;
    } else {
      resBox.classList.add("hidden");
      resBox.innerHTML = "";
      copyBtn?.classList.add("hidden");
    }
  }

  function openRollModal(forCharId = null) {
    if (forCharId) {
      store.setMyCharacter(forCharId);
    }
    el("rollMaximizerModal")?.classList.remove("hidden");
    renderRollModal();
  }

  function openRollModalToSpec(specId) {
    if (!specId) {
      openRollModal();
      return;
    }
    if (specId.startsWith("save:")) rollModalCategory = "saves";
    else if (specId.startsWith("skill:")) rollModalCategory = "skills";
    else rollModalCategory = "spells";
    rollModalSelectedId = specId;
    lastRollResult = null;
    if (el("rollSearchInput")) el("rollSearchInput").value = "";
    openRollModal();
  }

  async function executeSelectedRoll(forceAdvantage = false) {
    const rm = global.DnDCopilot?.RollMaximizer;
    const myChar = getActiveHeroForRolls();
    if (!rm || !myChar) return;
    const catalog = rm.getRollCatalog(myChar, store.state.party);
    const allSpecs = [
      ...(catalog.spellsAndAttacks || []),
      ...(catalog.saves || []),
      ...(catalog.skills || [])
    ];
    const selected = allSpecs.find((r) => r.id === rollModalSelectedId);
    if (!selected) return;

    const { effectiveSpec } = getEffectiveRollSpec(selected, myChar);
    const displayAction = formatRollDisplayTitle(effectiveSpec);
    const analysis = rm.analyzeRollPotential(effectiveSpec, myChar, store.state.party);
    const activeSet =
      rollModalToggleState.get(selected.id) ||
      new Set(analysis.modifiers.filter((m) => m.defaultOn).map((m) => m.id));
    const activeMods = analysis.modifiers.filter((m) => activeSet.has(m.id));

    const hasAdv = Boolean(forceAdvantage) || activeMods.some((m) => m.grantsAdvantage);
    const hasDis = activeMods.some((m) => m.grantsDisadvantage);
    const rollMode = hasAdv && !hasDis ? "adv" : hasDis && !hasAdv ? "dis" : "normal";
    const cmdOptions = rm.buildAboveVttCmdOptions
      ? rm.buildAboveVttCmdOptions(effectiveSpec, activeMods, rollMode)
      : { castLevel: effectiveSpec.castLevel ?? effectiveSpec.level ?? null };

    const isSaveSpell = effectiveSpec.kind === "spell_save" || effectiveSpec.kind === "item_save";
    const wantsHit = !isSaveSpell && effectiveSpec.kind !== "spell_auto";
    const wantsDamage = Boolean(effectiveSpec.damageFormula);
    const vttCommands = [];
    if (wantsHit) {
      const preview = rm.buildAboveVttSlashCommand?.(effectiveSpec, "tohit", rollMode, cmdOptions) || "";
      vttCommands.push({ rollSpec: effectiveSpec, part: "tohit", mode: rollMode, cmdOptions, preview });
    }
    if (wantsDamage) {
      const preview = rm.buildAboveVttSlashCommand?.(effectiveSpec, "damage", "normal", cmdOptions) || "";
      vttCommands.push({ rollSpec: effectiveSpec, part: "damage", mode: "normal", cmdOptions, preview });
    }

    const vttRes =
      vttCommands.length > 0 && bridge.sendRollCommandsToAboveVtt
        ? await bridge.sendRollCommandsToAboveVtt(vttCommands, myChar.id)
        : { sent: false };

    if (vttRes?.sent) {
      const spendRes = store.recordPlayerRollResources(myChar.id, effectiveSpec, activeMods);
      const vttResult = {
        rollSpec: effectiveSpec,
        vttDispatched: true,
        vttCommands,
        vttHitTotal: null,
        vttDmgTotal: null,
        d20Result: null,
        damageResult: null,
        activeMods,
        resourceSpend: spendRes,
        resourceSpendCharId: myChar.id,
        sentAt: Date.now(),
        sayAloudScript: buildVttSayScript(effectiveSpec, null, null, activeMods)
      };
      lastRollResult = vttResult;
      pendingVttRoll = vttResult;
      lastLiveRollCoach = {
        title: `${myChar.name} · ${displayAction} (Sent to AboveVTT)`,
        sayScript: vttResult.sayAloudScript,
        bullets: activeMods.map((m) => `${m.title}${m.badge ? ` — ${m.badge}` : ""}`)
      };
      renderLiveRollCoachBanner();
      showToast(`🎲 Sent ${displayAction} to AboveVTT Game Log!`);
      renderRollModal();
      return;
    }

    pendingVttRoll = null;
    const spendRes = store.recordPlayerRollResources(myChar.id, effectiveSpec, activeMods);
    const res = rm.executeRoll(effectiveSpec, myChar, store.state.party, {
      activeToggleIds: activeSet,
      forceAdvantage
    });
    res.vttOfflineNotice = vttCommands.length > 0;
    res.resourceSpend = spendRes;
    res.resourceSpendCharId = myChar.id;
    lastRollResult = res;

    const primaryTotal = res.d20Result ? res.d20Result.total : res.damageResult ? res.damageResult.total : null;
    store.ingestGameLogRolls([
      {
        fingerprint: `copilot-roll-${Date.now()}-${selected.id}`,
        timestamp: Date.now(),
        actor: myChar.name,
        action: displayAction,
        kind:
          effectiveSpec.kind === "spell_attack" || effectiveSpec.kind === "weapon_attack"
            ? "attack"
            : effectiveSpec.kind === "spell_save" || effectiveSpec.kind === "item_save"
            ? "damage"
            : effectiveSpec.kind === "initiative"
            ? "initiative"
            : effectiveSpec.kind === "save"
            ? "save"
            : "check",
        total: primaryTotal,
        formula: effectiveSpec.damageFormula || "",
        isCrit: Boolean(res.d20Result?.isCrit),
        isFumble: Boolean(res.d20Result?.isFumble),
        rawText: res.sayAloudScript
      }
    ]);

    lastLiveRollCoach = {
      title: `${myChar.name} · ${displayAction}${primaryTotal != null ? ` (${primaryTotal})` : ""}`,
      sayScript: res.sayAloudScript,
      bullets: res.activeMods.map((m) => `${m.title}${m.badge ? ` — ${m.badge}` : ""}`)
    };
    renderLiveRollCoachBanner();
    bridge.broadcastRollCoachToast?.(`${myChar.name} · ${displayAction}`, res.sayAloudScript);
    renderRollModal();
  }

  function renderAll(state, settings) {
    renderTopBar(state, settings);
    renderWhatsGoingOn(state);
    renderCenterFocus(state);
    renderLiveRollCoachBanner();
    renderParty(state);
    if (!el("savedModal")?.classList.contains("hidden")) {
      renderSavedModal();
    }
    if (!el("rollMaximizerModal")?.classList.contains("hidden")) {
      renderRollModal();
    }
    bridge.syncRollContextToAboveVtt?.();
    schedulePushLocalProfile();
  }

  function downloadTextFile(text, filename) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function formatMegabytes(bytes) {
    const mb = Number(bytes || 0) / (1024 * 1024);
    return mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(Number(bytes || 0) / 1024))} KB`;
  }

  async function refreshDriveArchiveStatus(silent = true) {
    if (!bridge.isLocalServerContext()) {
      driveArchiveStatus = null;
      renderCenterFocus(store.state);
      if (!el("savedModal")?.classList.contains("hidden")) renderDriveArchiveSection();
      return null;
    }
    try {
      const prevTranscriptCount = Number(driveArchiveStatus?.cachedTranscriptCount || 0);
      const prevSummaryCount = Number(driveArchiveStatus?.cachedSummaryCount || 0);
      const hadPrev = driveArchiveStatus !== null;

      const resp = await fetch(`/api/gdrive/status?_t=${Date.now()}`, { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      driveArchiveStatus = await resp.json();
      renderCenterFocus(store.state);
      if (!el("savedModal")?.classList.contains("hidden")) {
        renderDriveArchiveSection();
      }
      if (
        hadPrev &&
        (Number(driveArchiveStatus.cachedTranscriptCount || 0) > prevTranscriptCount ||
          Number(driveArchiveStatus.cachedSummaryCount || 0) > prevSummaryCount)
      ) {
        loadDriveMysteries();
        showToast("☁️ New episode(s) auto-synced from Google Drive!");
      }
      return driveArchiveStatus;
    } catch (err) {
      if (!silent) showToast(`Drive status check failed: ${err.message || err}`, true);
      return null;
    }
  }

  async function loadDriveMysteries() {
    if (!bridge.isLocalServerContext()) {
      driveMysteriesData = null;
      renderDriveMysteries();
      return null;
    }
    try {
      const resp = await fetch(`/api/campaign-memory/mysteries?_t=${Date.now()}`, {
        cache: "no-store"
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      driveMysteriesData = await resp.json();
      renderDriveMysteries();
      return driveMysteriesData;
    } catch (_) {
      return null;
    }
  }

  function renderDriveMysteries() {
    const listEl = el("driveMysteriesList");
    const countEl = el("mysteryCount");
    if (!listEl || !countEl) return;

    document.querySelectorAll("[data-mystery-filter]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-mystery-filter") === mysteryFilter);
    });

    if (!bridge.isLocalServerContext()) {
      countEl.textContent = "0";
      listEl.innerHTML = `<p class="muted-p">Launch via start-windows.bat / start-mac.command to load Open Mysteries &amp; Past Puzzles from Google Drive.</p>`;
      return;
    }

    const openList = Array.isArray(driveMysteriesData?.openMysteries)
      ? driveMysteriesData.openMysteries
      : [];
    const pastList = Array.isArray(driveMysteriesData?.pastPuzzles)
      ? driveMysteriesData.pastPuzzles
      : [];
    const combined =
      mysteryFilter === "mystery"
        ? openList
        : mysteryFilter === "puzzle"
        ? pastList
        : [...openList, ...pastList];

    countEl.textContent = String(openList.length + pastList.length);
    if (combined.length === 0) {
      listEl.innerHTML = `<p class="muted-p">No synced campaign mysteries found yet — sync Google Drive in 💾 Saved.</p>`;
      return;
    }

    listEl.innerHTML = combined
      .slice(0, 18)
      .map((item) => {
        const badge = item.category === "mystery" ? "🕵️ Open Mystery" : "🧩 Past Puzzle";
        const pinPayload = `[${item.title}] ${item.excerpt}`;
        return `
          <div class="mystery-card">
            <div class="big-card-top">
              <span class="big-card-title" style="font-size:15.5px;">${badge} · ${escapeHtml(
          item.title
        )}</span>
              <button type="button" class="btn btn-quiet" style="padding:3px 9px;font-size:12.5px;" data-pin-mystery="${escapeHtml(
                pinPayload
              )}">+ Pin to Solver</button>
            </div>
            <div>${escapeHtml(item.excerpt)}</div>
          </div>
        `;
      })
      .join("");
  }

  function initColumnResizers() {
    const COL_KEY = "dnd_copilot_col_widths_v1";
    const DEFAULTS = [34, 37, 29];
    const grid = el("mainGrid");
    const sp1 = el("colSplitter1");
    const sp2 = el("colSplitter2");
    if (!grid || !sp1 || !sp2) return;

    let widths = [...DEFAULTS];
    try {
      const saved = JSON.parse(localStorage.getItem(COL_KEY) || "null");
      if (
        Array.isArray(saved) &&
        saved.length === 3 &&
        saved.every((n) => Number.isFinite(Number(n)) && Number(n) >= 16)
      ) {
        widths = saved.map(Number);
      }
    } catch (_) {}

    const applyWidths = (arr, persist = false) => {
      widths = arr;
      grid.style.setProperty("--col1-fr", `${arr[0].toFixed(2)}fr`);
      grid.style.setProperty("--col2-fr", `${arr[1].toFixed(2)}fr`);
      grid.style.setProperty("--col3-fr", `${arr[2].toFixed(2)}fr`);
      if (persist) {
        try {
          localStorage.setItem(COL_KEY, JSON.stringify(arr.map((n) => Number(n.toFixed(2)))));
        } catch (_) {}
      }
    };

    applyWidths(widths, false);

    const attachSplitter = (splitter, leftIdx, rightIdx) => {
      splitter.addEventListener("pointerdown", (e) => {
        if (window.innerWidth <= 1100) return;
        e.preventDefault();
        const rect = grid.getBoundingClientRect();
        const totalAvail = Math.max(300, rect.width - 52);
        const startX = e.clientX;
        const startLeft = widths[leftIdx];
        const startRight = widths[rightIdx];
        const sumPair = startLeft + startRight;

        document.body.classList.add("is-resizing-cols");
        splitter.classList.add("dragging");
        splitter.setPointerCapture?.(e.pointerId);

        const onMove = (mv) => {
          const deltaPct = ((mv.clientX - startX) / totalAvail) * 100;
          const nextLeft = Math.max(18, Math.min(Math.min(64, sumPair - 18), startLeft + deltaPct));
          const nextRight = sumPair - nextLeft;
          const next = [...widths];
          next[leftIdx] = nextLeft;
          next[rightIdx] = nextRight;
          applyWidths(next, false);
        };

        const onUp = () => {
          document.body.classList.remove("is-resizing-cols");
          splitter.classList.remove("dragging");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          applyWidths(widths, true);
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      });

      splitter.addEventListener("dblclick", () => {
        applyWidths([...DEFAULTS], true);
        showToast("Reset column widths to default.");
      });
    };

    attachSplitter(sp1, 0, 1);
    attachSplitter(sp2, 1, 2);
  }

  function renderDriveArchiveSection() {
    const statusEl = el("gdriveStatusText");
    const btnConn = el("btnConnectGdrive");
    const btnSync = el("btnSyncGdrive");
    const btnDisc = el("btnDisconnectGdrive");
    const btnExp = el("btnExportDriveArchive");
    const btnSearch = el("btnSearchDriveArchive");
    if (!statusEl) return;

    const isLocal = bridge.isLocalServerContext();
    if (!isLocal) {
      statusEl.textContent =
        "Launch via start-windows.bat / start-mac.command to connect Google Drive directly, or import an exported .json Drive archive bundle below.";
      if (btnConn) btnConn.disabled = true;
      if (btnSync) btnSync.disabled = true;
      if (btnExp) btnExp.disabled = true;
      if (btnSearch) btnSearch.disabled = true;
      btnDisc?.classList.add("hidden");
      return;
    }

    if (btnConn) btnConn.disabled = false;
    if (btnSync) btnSync.disabled = false;
    if (btnExp) btnExp.disabled = false;
    if (btnSearch) btnSearch.disabled = false;

    const st = driveArchiveStatus || {};
    const countPart = `${st.cachedTranscriptCount || 0} transcript(s) · ${
      st.cachedSummaryCount || 0
    } session summaries${st.hasBackstories ? " · Backstories" : ""}`;
    const syncPart = st.lastSyncedAt ? ` · Last synced ${formatTime(st.lastSyncedAt)}` : "";

    const autoNote =
      st.autoSyncEnabled && (st.connected || st.cliAvailable) ? " · Auto-syncs every 10 min" : "";

    if (st.connected) {
      statusEl.textContent = `✅ Google Drive connected — ${countPart}${syncPart}${autoNote}`;
      btnConn?.classList.add("hidden");
      btnDisc?.classList.remove("hidden");
    } else if (st.cachedTranscriptCount > 0 || st.cachedSummaryCount > 0) {
      const cliNote = st.cliAvailable ? "Ready to sync" : "Connect Google Drive for auto-refresh";
      statusEl.textContent = `📁 Local Drive Cache active (${countPart}${syncPart}${autoNote}) — ${cliNote}.`;
      btnConn?.classList.remove("hidden");
      btnDisc?.classList.add("hidden");
    } else if (st.cliAvailable) {
      statusEl.textContent =
        "Ready to sync via local Drive plugin or click Connect Google Drive for 1-click OAuth.";
      btnConn?.classList.remove("hidden");
      btnDisc?.classList.add("hidden");
    } else {
      statusEl.textContent =
        "Click Connect Google Drive to grant read-only access and sync all past session transcripts.";
      btnConn?.classList.remove("hidden");
      btnDisc?.classList.add("hidden");
    }

    const fInp = el("gdriveFolderInput");
    const sInp = el("gdriveSummariesDocInput");
    const bInp = el("gdriveBackstoriesDocInput");
    if (fInp && document.activeElement !== fInp && !fInp.value && st.folderId) {
      fInp.value = st.folderId;
    }
    if (sInp && document.activeElement !== sInp && !sInp.value && st.summariesDocId) {
      sInp.value = st.summariesDocId;
    }
    if (bInp && document.activeElement !== bInp && !bInp.value && st.backstoriesDocId) {
      bInp.value = st.backstoriesDocId;
    }
  }

  function renderSavedModal() {
    el("savedCurrentLineCount").textContent = String(store.state.transcript.length);
    renderDriveArchiveSection();

    // 0. Past Sessions (Campaign Memory)
    const memBox = el("campaignMemoryList");
    if (memBox) {
      const memories = store.campaignMemory || [];
      if (memories.length === 0) {
        memBox.innerHTML = `<p class="muted-p">No past sessions imported yet—import a <code>.txt</code>/<code>.md</code> recap or promote an archived transcript below.</p>`;
      } else {
        memBox.innerHTML = memories
          .map((m) => {
            const npcs = m.keyNpcs?.length ? `NPCs: ${m.keyNpcs.slice(0, 5).join(", ")}` : "";
            const quests = m.openQuests?.length
              ? `Quests: ${m.openQuests.slice(0, 2).join("; ")}`
              : "";
            const metaLine = [npcs, quests].filter(Boolean).join(" · ");
            return `
              <div class="big-card">
                <div class="big-card-top">
                  <span class="big-card-title">${escapeHtml(m.title)}</span>
                  <span class="big-card-meta">${escapeHtml(m.dateLabel || "")}</span>
                </div>
                ${m.summary ? `<p class="big-card-desc" style="font-size:15px;">${escapeHtml(m.summary)}</p>` : ""}
                ${metaLine ? `<p class="muted-p" style="margin:6px 0 0 0;">${escapeHtml(metaLine)}</p>` : ""}
                <div class="simple-row" style="margin-top:8px;justify-content:space-between;">
                  <label class="memory-toggle-row">
                    <input type="checkbox" data-toggle-memory="${escapeHtml(m.id)}" ${
              m.enabled !== false ? "checked" : ""
            } />
                    Active in Live Ideas
                  </label>
                  <button type="button" class="btn btn-danger" style="padding:5px 10px;font-size:13.5px;" data-del-memory="${escapeHtml(
                    m.id
                  )}">Delete</button>
                </div>
              </div>
            `;
          })
          .join("");
      }
    }

    // 1. Saved Audio Recordings (IndexedDB)
    const audioBox = el("savedAudioList");
    const recs = sessionRecorder.getStatus().savedSessions || [];
    if (recs.length === 0) {
      audioBox.innerHTML = `<p class="muted-p">No saved audio recordings yet. Click <strong>⏺ Record</strong> in the top bar during a session.</p>`;
    } else {
      audioBox.innerHTML = recs
        .map((r) => {
          const mins = Math.floor((r.durationSec || 0) / 60);
          const secs = String((r.durationSec || 0) % 60).padStart(2, "0");
          return `
            <div class="big-card">
              <div class="big-card-top">
                <span class="big-card-title">${escapeHtml(r.title)}</span>
                <span class="big-card-meta">${mins}:${secs} · ${formatMegabytes(r.bytes)}</span>
              </div>
              <div class="simple-row" style="margin-top:8px;flex-wrap:wrap;">
                <button type="button" class="btn btn-primary" data-dl-audio="${escapeHtml(r.id)}">
                  ⬇ Download Audio (.webm)
                </button>
                <button type="button" class="btn btn-action" data-transcribe-audio="${escapeHtml(
                  r.id
                )}" title="Re-transcribe this saved audio with Deepgram diarization or chunked Groq Whisper v3">
                  ✨ Re-Transcribe
                </button>
                <button type="button" class="btn btn-danger" data-del-audio="${escapeHtml(r.id)}">
                  Delete
                </button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    // 2. Archived Session Transcripts
    const trBox = el("savedTranscriptArchiveList");
    const archives = store.savedTranscripts || [];
    if (archives.length === 0) {
      trBox.innerHTML = `<p class="muted-p">No archived transcripts yet. Click <strong>📌 Save Snapshot to Archive</strong> above to keep a permanent copy.</p>`;
    } else {
      trBox.innerHTML = archives
        .map(
          (a) => `
          <div class="big-card">
            <div class="big-card-top">
              <span class="big-card-title">${escapeHtml(a.title)}</span>
              <span class="big-card-meta">${(a.lines || []).length} lines</span>
            </div>
            <div class="simple-row" style="margin-top:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-primary" data-promote-transcript="${escapeHtml(a.id)}">
                📚 Use in Live Ideas
              </button>
              <button type="button" class="btn btn-action" data-dl-transcript="${escapeHtml(a.id)}">
                ⬇ Download (.txt)
              </button>
              <button type="button" class="btn btn-danger" data-del-transcript="${escapeHtml(a.id)}">
                Delete
              </button>
            </div>
          </div>
        `
        )
        .join("");
    }
  }

  /* ---------------- EVENTS ---------------- */

  function openBridgeModal() {
    const isExt = bridge.isExtensionContext();
    el("extDetectedText").textContent = isExt ? "Extension Active" : "Browser Mode";
    const activeGroup = store.getActivePartyGroupName();
    el("partyGroupNameInput").value = activeGroup === "__demo__" ? "B.U.G.S." : activeGroup;
    const urlsEl = el("characterUrlsInput");
    if (urlsEl) {
      const seenIds = new Set();
      const mergedUrls = [];
      const pushUrl = (u) => {
        const cid = bridge.extractCharacterId(u) || String(u || "").trim();
        if (!cid || seenIds.has(cid)) return;
        seenIds.add(cid);
        mergedUrls.push(String(u).trim());
      };
      for (const pc of store.state.party || []) {
        if (!pc || String(pc.id || "").startsWith("demo-")) continue;
        const u = resolveCharacterSheetUrl(pc) || (/^\d+$/.test(String(pc.id || "")) ? String(pc.id) : "");
        if (u) pushUrl(u);
      }
      if (activeGroup === "B.U.G.S." || activeGroup === "__demo__") {
        for (const r of store.defaultBugsRoster || []) {
          if (store.isCharacterExcluded(r.id, r.name)) continue;
          pushUrl(r.url);
        }
      }
      if (mergedUrls.length > 0) {
        urlsEl.value = mergedUrls.join("\n");
        urlsEl.rows = Math.min(7, Math.max(3, mergedUrls.length));
      } else {
        urlsEl.rows = 3;
      }
    }
    const bmlCode = bridge.buildBookmarkletCode(window.location.href.split("#")[0]);
    const dragLink = el("bookmarkletDragLink");
    if (!isExt) {
      dragLink.setAttribute("href", bmlCode);
    } else {
      dragLink.removeAttribute("href");
    }
    dragLink.dataset.bookmarkletCode = bmlCode;
    el("bridgeModal").classList.remove("hidden");
  }

  async function openSavedModal() {
    await Promise.all([sessionRecorder.refreshSavedList(), refreshDriveArchiveStatus(true)]);
    renderSavedModal();
    el("savedModal").classList.remove("hidden");
  }

  async function populateMicrophoneList() {
    const sel = el("settingMicDevice");
    if (!sel) return;
    const savedId = store.settings.micDeviceId || "";
    const options = [`<option value="">System Default Microphone</option>`];
    try {
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const mics = devices.filter((d) => d.kind === "audioinput");
        let unnamedIdx = 1;
        for (const mic of mics) {
          if (!mic.deviceId) continue;
          const label = mic.label || `Microphone ${unnamedIdx++} (allow mic to see name)`;
          options.push(
            `<option value="${escapeHtml(mic.deviceId)}" ${
              mic.deviceId === savedId ? "selected" : ""
            }>${escapeHtml(label)}</option>`
          );
        }
      }
    } catch (_) {}
    sel.innerHTML = options.join("");
    if (savedId && !Array.from(sel.options).some((o) => o.value === savedId)) {
      const missingOpt = document.createElement("option");
      missingOpt.value = savedId;
      missingOpt.textContent = "Previously Selected Mic (disconnected)";
      missingOpt.selected = true;
      sel.appendChild(missingOpt);
    }
  }

  function openSettingsModal() {
    el("settingGroqKey").value = store.settings.groqApiKey || "";
    if (el("settingGroqWhisperModel")) {
      el("settingGroqWhisperModel").value = store.settings.groqWhisperModel || "whisper-large-v3";
    }
    if (el("settingDeepgramKey")) {
      el("settingDeepgramKey").value = store.settings.deepgramApiKey || "";
    }
    if (el("settingRawRoomAudio")) {
      el("settingRawRoomAudio").checked = store.settings.rawRoomAudio !== false;
    }
    if (el("settingAutoUpdateSheets")) {
      el("settingAutoUpdateSheets").checked = store.settings.autoUpdatePartyFromTranscript !== false;
    }
    if (el("settingRecordingBitrate")) {
      el("settingRecordingBitrate").value = String(store.settings.recordingBitrate || 96000);
    }
    if (el("settingCampaignGlossary")) {
      el("settingCampaignGlossary").value = store.settings.campaignGlossary || "";
    }
    el("settingApiKey").value = store.settings.geminiApiKey || "";
    el("settingAiProvider").value = store.settings.aiProvider || "auto";
    populateMicrophoneList();
    el("settingsModal").classList.remove("hidden");
  }

  function maybeHandleStaleTranscriptBeforeLiveStart() {
    const gap = store.hasStaleTranscriptGap?.();
    if (!gap?.isStale) return;
    const hrs = Math.max(2, Math.round(gap.gapMinutes / 60));
    const shouldArchive = window.confirm(
      `Your current transcript has ${gap.lineCount} line(s) from ~${hrs} hour(s) ago. Archive and start a fresh session transcript first so older tests don't mix into tonight's game?`
    );
    if (shouldArchive) {
      try {
        store.archiveCurrentTranscript();
      } catch (_) {}
      store.resetSession();
      showToast("Previous transcript archived — starting fresh session!");
    }
  }

  function handleStartNewSession() {
    const promptMsg = sessionRecorder?.isRecording
      ? "⚠️ Audio recording is currently active. Starting a new session will archive the current transcript in 💾 Saved and clear the live workspace while keeping your recording running & B.U.G.S. character sheets loaded. Continue?"
      : "Start a fresh session? (Current transcript will be archived in 💾 Saved, and your B.U.G.S. character sheets & settings will stay loaded.)";
    if (!window.confirm(promptMsg)) return;
    if (store.state.transcript.length > 0) {
      try {
        store.archiveCurrentTranscript();
      } catch (_) {}
    }
    store.resetSession();
    el("settingsModal")?.classList.add("hidden");
    showToast("New session started — B.U.G.S. party kept & previous transcript archived!");
  }

  function wireEvents() {
    // ⋯ Tools Menu Popover
    const toolsBtn = el("btnToolsMenu");
    const toolsPop = el("toolsPopover");
    const closeToolsMenu = () => {
      if (!toolsPop || !toolsBtn) return;
      toolsPop.classList.add("hidden");
      toolsBtn.setAttribute("aria-expanded", "false");
    };

    toolsBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = toolsPop?.classList.contains("hidden");
      toolsPop?.classList.toggle("hidden", !willOpen);
      toolsBtn.setAttribute("aria-expanded", String(Boolean(willOpen)));
    });

    toolsPop?.addEventListener("click", (e) => {
      if (e.target.closest(".engine-opt")) return;
      if (e.target.closest("button")) closeToolsMenu();
    });

    document.addEventListener("click", (e) => {
      if (
        toolsPop &&
        !toolsPop.classList.contains("hidden") &&
        !e.target.closest(".tools-menu-wrap")
      ) {
        closeToolsMenu();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeToolsMenu();
    });

    // Combined 🎙️ Live + Record Primary Button
    el("btnLiveSession")?.addEventListener("click", async () => {
      const isActive = Boolean(sessionRecorder.isRecording || audioListener.isListening);
      if (isActive) {
        if (sessionRecorder.isRecording) sessionRecorder.stop();
        if (audioListener.isListening) audioListener.stop();
        showToast("Session paused & audio backup saved in 💾 Saved!");
        return;
      }

      if (
        bridge.getActivePeerInfo()?.isRecording &&
        !window.confirm(
          "Your other D&D Copilot tab is already actively recording! Start listening + recording here too?"
        )
      ) {
        return;
      }

      try {
        if (
          !bridge.isExtensionContext() &&
          typeof Notification !== "undefined" &&
          Notification.permission === "default"
        ) {
          Notification.requestPermission().catch(() => {});
        }
        maybeHandleStaleTranscriptBeforeLiveStart();
        await audioListener.start();
        const partyName =
          store.getActivePartyGroupName() === "__demo__"
            ? "B.U.G.S."
            : store.getActivePartyGroupName();
        const sharedStream =
          audioListener.activeSourceType === "system" || audioListener.activeSourceType === "file"
            ? audioListener.getRecordableStream()
            : audioListener.getRawMicStream();
        await sessionRecorder.start(sharedStream, partyName, {
          settings: store.settings,
          bitrate: store.settings.recordingBitrate
        });
        showToast("🎙️ Live listening + crash-safe audio backup started!");
      } catch (_) {
        if (audioListener.isListening) {
          showToast("Live listening started (audio backup skipped).", false);
        } else {
          showToast("Allow microphone access to start Live + Record.", true);
        }
      }
    });

    // Mic Listen button
    el("btnToggleMic").addEventListener("click", async () => {
      if (audioListener.isListening && audioListener.activeSourceType === "mic") {
        audioListener.stop();
      } else {
        if (
          bridge.getActivePeerInfo()?.isRecording &&
          !window.confirm(
            "Your other D&D Copilot tab is already actively recording! Start listening in this tab too?"
          )
        ) {
          return;
        }
        maybeHandleStaleTranscriptBeforeLiveStart();
        try {
          await audioListener.start();
        } catch (_) {}
      }
    });

    // PC / Tab Audio Capture button (works with headphones, VLC, YouTube, Drive, etc.)
    el("btnSystemAudio").addEventListener("click", async () => {
      if (audioListener.isListening && audioListener.activeSourceType === "system") {
        audioListener.stop();
      } else {
        await audioListener.startSystemOrTabAudio();
      }
    });

    // 1-Click Chrome <-> Groq <-> Deepgram Switch
    el("btnEngineChrome").addEventListener("click", () => {
      audioListener.switchSpeechEngine("chrome");
      showToast("Switched speech to Chrome (Built-in)");
    });

    el("btnEngineGroq").addEventListener("click", () => {
      if (!(store.settings.groqApiKey || "").trim()) {
        openSettingsModal();
        showToast("Paste your free Groq API Key once to enable Groq Whisper!");
        return;
      }
      audioListener.switchSpeechEngine("groq");
      showToast("Switched speech to Groq Whisper!");
    });

    el("btnEngineDeepgram")?.addEventListener("click", () => {
      if (!(store.settings.deepgramApiKey || "").trim()) {
        openSettingsModal();
        showToast("Paste your Deepgram API Key once to enable Nova-3 Diarization!");
        return;
      }
      audioListener.switchSpeechEngine("deepgram");
      showToast("Switched speech to Deepgram Nova-3 (Live Diarization)!");
    });

    el("btnRefreshMics")?.addEventListener("click", async () => {
      await populateMicrophoneList();
      showToast("Microphone list refreshed.");
    });

    el("btnDismissHealthAlert").addEventListener("click", clearHealthWarning);

    el("btnTakeOverTab")?.addEventListener("click", () => {
      bridge.claimPrimaryTab();
      el("duplicateTabBanner")?.classList.add("hidden");
      showToast("Switched primary control to this tab.");
    });

    el("btnDismissDuplicateTab")?.addEventListener("click", () => {
      el("duplicateTabBanner")?.classList.add("hidden");
    });

    el("btnNewSessionTop")?.addEventListener("click", handleStartNewSession);

    // Session Recorder (Crash-safe IndexedDB — clones the active mic track when live so switching speech engines never interrupts backup audio or opens duplicate mic handles!)
    el("btnToggleRecord").addEventListener("click", async () => {
      if (sessionRecorder.isRecording) {
        sessionRecorder.stop();
        showToast("Audio recording saved! Open '💾 Saved' anytime to download.");
      } else {
        if (
          bridge.getActivePeerInfo()?.isRecording &&
          !window.confirm(
            "Your other D&D Copilot tab is already actively recording! Start a second recording here anyway?"
          )
        ) {
          return;
        }
        try {
          if (
            !bridge.isExtensionContext() &&
            typeof Notification !== "undefined" &&
            Notification.permission === "default"
          ) {
            Notification.requestPermission().catch(() => {});
          }
          if (!audioListener.isListening) {
            maybeHandleStaleTranscriptBeforeLiveStart();
            await audioListener.start();
          }
          const partyName =
            store.getActivePartyGroupName() === "__demo__"
              ? "B.U.G.S."
              : store.getActivePartyGroupName();
          const sharedStream =
            audioListener.activeSourceType === "system" || audioListener.activeSourceType === "file"
              ? audioListener.getRecordableStream()
              : audioListener.getRawMicStream();
          await sessionRecorder.start(sharedStream, partyName, {
            settings: store.settings,
            bitrate: store.settings.recordingBitrate
          });
          showToast("Recording clean audio backup + live transcript!");
        } catch (_) {
          showToast("Allow microphone access to record.", true);
        }
      }
    });

    // Audio File Playback (for testing past session recordings)
    const audioPlayer = el("sessionAudioPlayer");
    const fileInput = el("audioFileInput");

    el("btnLoadAudioFile").addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      currentLoadedAudioFile = file;
      if (currentRecordingObjectUrl) URL.revokeObjectURL(currentRecordingObjectUrl);
      currentRecordingObjectUrl = URL.createObjectURL(file);
      audioPlayer.src = currentRecordingObjectUrl;
      el("recordingFileName").textContent = file.name;
      el("recordingPlayerBar").classList.remove("hidden");
      document.body.classList.add("has-audio-bar");
      try {
        await audioListener.startFromAudioElement(audioPlayer);
      } catch (err) {
        showToast(err.message || String(err), true);
      }
      fileInput.value = "";
    });

    // 1-Click Whole-File Transcription (any size — Deepgram diarized or chunked Groq Whisper)
    el("btnFastTranscribeFile").addEventListener("click", async () => {
      if (!currentLoadedAudioFile) {
        showToast("Load an audio file first.", true);
        return;
      }
      const hasDg = Boolean((store.settings.deepgramApiKey || "").trim());
      const hasGroq = Boolean((store.settings.groqApiKey || "").trim());
      if (!hasDg && !hasGroq) {
        openSettingsModal();
        showToast("Paste a Groq or Deepgram API Key once to use Fast Transcribe!");
        return;
      }

      const btn = el("btnFastTranscribeFile");
      btn.disabled = true;
      btn.textContent = "⚡ Transcribing...";
      try {
        const lines = await gemini.transcribeLongAudioBlob(currentLoadedAudioFile, store, {
          filename: currentLoadedAudioFile.name,
          preferDiarization: true,
          onProgress: (msg) => {
            btn.textContent = `⚡ ${msg.slice(0, 26)}`;
          }
        });
        if (lines.length > 0) {
          for (const l of lines) {
            store.addTranscriptLine(l.speaker, l.text, false);
          }
          await gemini.analyzeTableSituation(store);
          await refreshLiveIdeasSilently();
          await gemini.summarizeFullSession(store);
          showToast(`Transcribed ${lines.length} lines & summarized!`);
        } else {
          showToast("No speech detected in audio file.");
        }
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = "⚡ Fast Transcribe";
      }
    });

    audioPlayer.addEventListener("play", () => {
      if (
        !audioListener._startingFile &&
        (!audioListener.isListening || audioListener.activeSourceType !== "file")
      ) {
        audioListener.startFromAudioElement(audioPlayer).catch(() => {});
      }
    });

    audioPlayer.addEventListener("pause", () => {
      if (audioListener.isListening && audioListener.activeSourceType === "file") {
        audioListener.stop(false);
      }
    });

    el("btnCloseRecording").addEventListener("click", () => {
      audioListener.stop(true);
      currentLoadedAudioFile = null;
      audioPlayer.removeAttribute("src");
      audioPlayer.load();
      el("recordingPlayerBar").classList.add("hidden");
      document.body.classList.remove("has-audio-bar");
    });

    // Demo, Saved, & Modals
    el("btnLoadDemo").addEventListener("click", () => {
      store.loadDemo();
      el("settingsModal").classList.add("hidden");
      showToast("Demo loaded! (Switch Party back to B.U.G.S. anytime)");
    });

    el("btnOpenBridgeModal").addEventListener("click", openBridgeModal);
    el("btnOpenSheetsModal").addEventListener("click", openBridgeModal);
    el("btnOpenSavedModal").addEventListener("click", openSavedModal);
    el("btnOpenPastSessions").addEventListener("click", openSavedModal);
    el("btnOpenSettings").addEventListener("click", openSettingsModal);

    // Party Group (B.U.G.S.) controls
    el("partyGroupSelect").addEventListener("change", (e) => {
      const val = e.target.value;
      if (val === "__demo__") {
        store.loadDemo();
      } else {
        store.switchPartyGroup(val);
        showToast(`Loaded party group: ${val}`);
      }
    });

    el("btnSavePartyGroup").addEventListener("click", () => {
      const gName = store.saveCurrentPartyAsGroup(el("partyGroupNameInput").value);
      showToast(`Saved ${store.state.party.length} character sheet(s) into "${gName}"!`);
    });

    // Transcript & Audio Saving controls
    function downloadCurrentTranscriptTxt() {
      if (store.state.transcript.length === 0) {
        showToast("No transcript lines yet to download.", true);
        return;
      }
      const txt = store.formatTranscriptText();
      const stamp = new Date().toISOString().slice(0, 10);
      const grp = store
        .getActivePartyGroupName()
        .replace(/[^a-z0-9_-]+/gi, "")
        .toLowerCase() || "session";
      downloadTextFile(txt, `${grp}-transcript-${stamp}.txt`);
    }

    el("btnDownloadTranscriptQuick").addEventListener("click", downloadCurrentTranscriptTxt);
    el("btnDownloadCurrentTranscript").addEventListener("click", downloadCurrentTranscriptTxt);

    el("btnSummarizeFullSession")?.addEventListener("click", async () => {
      if (store.state.transcript.length === 0 && (store.state.sessionBeats || []).length === 0) {
        showToast("No transcript lines yet to summarize.", true);
        return;
      }
      const btn = el("btnSummarizeFullSession");
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "📝 Summarizing...";
      try {
        const sum = await gemini.summarizeFullSession(store);
        showToast(`Full-session summary updated: ${sum?.headline || "Ready"}`);
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });

    el("btnArchiveCurrentTranscript").addEventListener("click", () => {
      try {
        const saved = store.archiveCurrentTranscript();
        renderSavedModal();
        showToast(`Saved "${saved.title}"!`);
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });

    el("savedAudioList").addEventListener("click", async (e) => {
      const dl = e.target.closest("[data-dl-audio]");
      if (dl) {
        try {
          await sessionRecorder.downloadRecording(dl.getAttribute("data-dl-audio"));
        } catch (err) {
          showToast(err.message || String(err), true);
        }
        return;
      }
      const trBtn = e.target.closest("[data-transcribe-audio]");
      if (trBtn) {
        const hasDg = Boolean((store.settings.deepgramApiKey || "").trim());
        const hasGroq = Boolean((store.settings.groqApiKey || "").trim());
        if (!hasDg && !hasGroq) {
          openSettingsModal();
          showToast("Add a Deepgram or Groq API Key in Settings to re-transcribe recordings.");
          return;
        }
        const recId = trBtn.getAttribute("data-transcribe-audio");
        const origText = trBtn.textContent;
        trBtn.disabled = true;
        trBtn.textContent = "⏳ Loading audio...";
        try {
          const { blob, meta } = await sessionRecorder.getRecordingBlob(recId);
          if (store.state.transcript.length > 0) {
            try {
              store.archiveCurrentTranscript();
            } catch (_) {}
          }
          const lines = await gemini.transcribeLongAudioBlob(blob, store, {
            filename: `${meta?.title || "recording"}.webm`,
            preferDiarization: true,
            baseTimestamp: meta?.startedAt || Date.now(),
            onProgress: (msg) => {
              trBtn.textContent = `⏳ ${msg.slice(0, 26)}`;
            }
          });
          if (lines.length === 0) {
            showToast("No speech detected in recording.");
          } else {
            store.replaceTranscriptLines(lines);
            await gemini.summarizeFullSession(store);
            renderSavedModal();
            showToast(`Re-transcribed ${lines.length} lines & generated full-session summary!`);
          }
        } catch (err) {
          showToast(err.message || String(err), true);
        } finally {
          trBtn.disabled = false;
          trBtn.textContent = origText;
        }
        return;
      }
      const del = e.target.closest("[data-del-audio]");
      if (del && window.confirm("Delete this saved audio recording?")) {
        await sessionRecorder.deleteRecording(del.getAttribute("data-del-audio"));
        renderSavedModal();
      }
    });

    // Past Sessions (Campaign Memory) Controls
    const pastFileInput = el("pastSessionFileInput");
    el("btnImportPastSessionFiles").addEventListener("click", () => pastFileInput.click());
    pastFileInput.addEventListener("change", async () => {
      const files = Array.from(pastFileInput.files || []);
      if (files.length === 0) return;
      const btn = el("btnImportPastSessionFiles");
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "📂 Importing...";
      let imported = 0;
      try {
        for (const f of files) {
          const text = await f.text();
          if (!text.trim()) continue;
          if (/\.json$/i.test(f.name)) {
            let parsedJson = null;
            try {
              parsedJson = JSON.parse(text);
            } catch (_) {}
            if (
              parsedJson &&
              (parsedJson.kind === "dnd-copilot-drive-archive" ||
                Array.isArray(parsedJson.transcripts))
            ) {
              if (bridge.isLocalServerContext()) {
                const resp = await fetch("/api/campaign-memory/import-bundle", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(parsedJson)
                });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                await refreshDriveArchiveStatus(true);
                imported++;
                continue;
              }
              const mdSections = String(parsedJson.summariesMd || "")
                .split(/\n(?=##(?!#)\s+)/)
                .filter((s) => s.trim().startsWith("##"))
                .slice(-6)
                .reverse();
              for (const sec of mdSections) {
                const lines = sec.trim().split(/\r?\n/);
                const titleLine = (lines[0] || "Past Session").replace(/^##\s*/, "").replace(/\*/g, "").trim();
                store.addCampaignMemoryEntry({
                  title: titleLine,
                  summary: lines.slice(1).join(" ").replace(/\*/g, "").slice(0, 600),
                  rawText: sec
                });
                imported++;
              }
              continue;
            }
          }
          const cleanTitle = f.name.replace(/\.[^.]+$/, "");
          const sum = await gemini.summarizePastSession(store, cleanTitle, text);
          store.addCampaignMemoryEntry({ ...sum, rawText: text });
          imported++;
        }
        renderSavedModal();
        if (imported > 0) {
          refreshLiveIdeasSilently();
          showToast(`Added ${imported} past session(s) to Campaign Memory!`);
        }
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        pastFileInput.value = "";
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    el("btnAddPastSessionText").addEventListener("click", async () => {
      const textEl = el("pastSessionTextInput");
      const titleEl = el("pastSessionTitleInput");
      const rawText = (textEl.value || "").trim();
      if (!rawText) {
        showToast("Paste some past session notes or transcript first.", true);
        return;
      }
      const btn = el("btnAddPastSessionText");
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const title = (titleEl.value || "").trim() || `Past Recap (${new Date().toLocaleDateString()})`;
        const sum = await gemini.summarizePastSession(store, title, rawText);
        store.addCampaignMemoryEntry({ ...sum, rawText });
        titleEl.value = "";
        textEl.value = "";
        renderSavedModal();
        refreshLiveIdeasSilently();
        showToast(`Saved "${sum.title}" to Campaign Memory!`);
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    el("campaignMemoryList").addEventListener("change", (e) => {
      const tog = e.target.closest("[data-toggle-memory]");
      if (tog) {
        store.toggleCampaignMemoryEntry(tog.getAttribute("data-toggle-memory"));
        refreshLiveIdeasSilently();
      }
    });

    el("campaignMemoryList").addEventListener("click", (e) => {
      const del = e.target.closest("[data-del-memory]");
      if (del && window.confirm("Remove this past session from Campaign Memory?")) {
        store.deleteCampaignMemoryEntry(del.getAttribute("data-del-memory"));
        renderSavedModal();
      }
    });

    el("savedTranscriptArchiveList").addEventListener("click", async (e) => {
      const promote = e.target.closest("[data-promote-transcript]");
      if (promote) {
        const id = promote.getAttribute("data-promote-transcript");
        const found = (store.savedTranscripts || []).find((t) => t.id === id);
        if (found) {
          const orig = promote.textContent;
          promote.disabled = true;
          promote.textContent = "Adding...";
          try {
            const txt = store.formatTranscriptText(found);
            const sum = await gemini.summarizePastSession(store, found.title, txt);
            store.addCampaignMemoryEntry({ ...sum, rawText: txt });
            renderSavedModal();
            refreshLiveIdeasSilently();
            showToast(`Added "${found.title}" to Live Ideas memory!`);
          } catch (err) {
            showToast(err.message || String(err), true);
            promote.disabled = false;
            promote.textContent = orig;
          }
        }
        return;
      }
      const dl = e.target.closest("[data-dl-transcript]");
      if (dl) {
        const id = dl.getAttribute("data-dl-transcript");
        const found = (store.savedTranscripts || []).find((t) => t.id === id);
        if (found) {
          const safe = found.title.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase();
          downloadTextFile(store.formatTranscriptText(found), `${safe}.txt`);
        }
        return;
      }
      const del = e.target.closest("[data-del-transcript]");
      if (del && window.confirm("Delete this archived transcript?")) {
        store.deleteSavedTranscript(del.getAttribute("data-del-transcript"));
        renderSavedModal();
      }
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        el(btn.getAttribute("data-close-modal"))?.classList.add("hidden");
      });
    });

    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) backdrop.classList.add("hidden");
      });
    });

    // What's Going On + Transcript
    el("btnAnalyzeNow").addEventListener("click", async () => {
      const btn = el("btnAnalyzeNow");
      btn.disabled = true;
      btn.textContent = "Updating...";
      try {
        const res = await gemini.analyzeTableSituation(store);
        if (res?._appliedPartyUpdates?.length > 0) {
          showToast(`Updated sheets: ${res._appliedPartyUpdates.slice(0, 2).join("; ")}`);
        }
        await refreshLiveIdeasSilently();
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = "↻ Update";
      }
    });

    el("manualTranscriptForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = el("manualTranscriptInput");
      if (inp.value.trim()) {
        store.addTranscriptLine("Note", inp.value.trim(), false);
        inp.value = "";
      }
    });

    el("transcriptList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pin-clue]");
      if (btn) store.togglePinTranscriptClue(btn.getAttribute("data-pin-clue"));
    });

    // Center Focus Tabs
    document.querySelectorAll(".focus-tab").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        userPinnedTab = true;
        activeTab = tabBtn.getAttribute("data-tab");
        if (activeTab === "puzzle" && !driveMysteriesData && bridge.isLocalServerContext()) {
          loadDriveMysteries();
        }
        renderCenterFocus(store.state);
      });
    });

    // Clickable What's Going On Moves & NPCs
    el("situationNextMoves")?.addEventListener("click", (e) => {
      const moveBtn = e.target.closest("[data-try-move]");
      if (!moveBtn) return;
      const moveText = moveBtn.getAttribute("data-try-move") || "";
      if (!moveText) return;
      activeTab = "advisor";
      renderCenterFocus(store.state);
      el("advisorQuestionInput").value = moveText;
      runAdvisor(moveText);
    });

    el("situationNpcs")?.addEventListener("click", async (e) => {
      const chip = e.target.closest("[data-search-npc]");
      if (!chip) return;
      const term = chip.getAttribute("data-search-npc") || "";
      if (!term) return;
      await openSavedModal();
      const inp = el("driveArchiveSearchInput");
      if (inp) {
        inp.value = term;
        el("driveArchiveSearchForm")?.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });

    el("driveMysteriesSection")?.addEventListener("click", (e) => {
      const fBtn = e.target.closest("[data-mystery-filter]");
      if (fBtn) {
        mysteryFilter = fBtn.getAttribute("data-mystery-filter") || "all";
        renderDriveMysteries();
        return;
      }
      if (e.target.closest("#btnRefreshMysteries")) {
        loadDriveMysteries();
        showToast("Refreshed mysteries & puzzles from Drive cache!");
        return;
      }
      const pinBtn = e.target.closest("[data-pin-mystery]");
      if (pinBtn) {
        const clueText = pinBtn.getAttribute("data-pin-mystery") || "";
        if (clueText) {
          store.addPuzzleClue(clueText);
          el("viewPuzzle")?.scrollTo({ top: 0, behavior: "smooth" });
          showToast("Pinned to Puzzle clues!");
        }
      }
    });

    // Live Ideas Advisor
    async function runAdvisor(question = "") {
      const btn = el("btnRunAdvisor");
      btn.disabled = true;
      btn.textContent = "Thinking...";
      if (question) lastCustomAdvisorQuestionAt = Date.now();
      try {
        await gemini.adviseTacticsAndSpells(store, question);
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = "↻ Refresh";
      }
    }

    el("btnRunAdvisor").addEventListener("click", () =>
      runAdvisor(el("advisorQuestionInput").value.trim())
    );
    el("advisorQuestionForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runAdvisor(el("advisorQuestionInput").value.trim());
    });

    // Puzzle
    el("puzzleInscriptionInput").addEventListener("change", (e) => {
      store.state.puzzle.promptOrInscription = e.target.value.trim();
      store.save();
    });

    el("addClueForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = el("newClueInput");
      if (inp.value.trim()) {
        store.addPuzzleClue(inp.value.trim());
        inp.value = "";
      }
    });

    el("puzzleCluesList").addEventListener("click", (e) => {
      const rm = e.target.closest("[data-remove-clue]");
      if (rm) store.removePuzzleClue(Number(rm.getAttribute("data-remove-clue")));
    });

    el("btnSolvePuzzle").addEventListener("click", async () => {
      const btn = el("btnSolvePuzzle");
      btn.disabled = true;
      btn.textContent = "Solving...";
      store.state.puzzle.promptOrInscription = el("puzzleInscriptionInput").value.trim();
      try {
        await gemini.solvePuzzle(store);
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = "🧠 Solve Puzzle";
      }
    });

    // Combat
    el("btnSyncAboveVttNow").addEventListener("click", async () => {
      const ok = await bridge.requestAboveVttSync();
      showToast(ok ? "Synced with AboveVTT!" : "Open AboveVTT tab to sync.");
    });

    el("addEnemyForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = el("newEnemyNameInput");
      if (inp.value.trim()) {
        store.addManualEnemy(inp.value.trim());
        inp.value = "";
      }
    });

    el("enemyList").addEventListener("click", (e) => {
      const sel = e.target.closest("[data-select-enemy]");
      if (sel) {
        store.state.combat.activeTargetTokenId = sel.getAttribute("data-select-enemy");
        store.save();
        return;
      }
      const dmg = e.target.closest("[data-enemy-dmg]");
      if (dmg) {
        store.applyEnemyDamage(
          dmg.getAttribute("data-enemy-dmg"),
          Number(dmg.getAttribute("data-amt"))
        );
        return;
      }
      const custom = e.target.closest("[data-enemy-custom-dmg]");
      if (custom) {
        const v = window.prompt("Damage amount:", "12");
        if (v !== null && Number.isFinite(Number(v))) {
          store.applyEnemyDamage(custom.getAttribute("data-enemy-custom-dmg"), Number(v));
        }
        return;
      }
      const missBtn = e.target.closest("[data-enemy-miss]");
      if (missBtn) {
        const v = window.prompt("Attack roll total that MISSED this enemy:", "14");
        if (v !== null && Number.isFinite(Number(v))) {
          store.recordEnemyAttackOutcome(missBtn.getAttribute("data-enemy-miss"), Number(v), false);
        }
        return;
      }
      const hitBtn = e.target.closest("[data-enemy-hit]");
      if (hitBtn) {
        const v = window.prompt("Attack roll total that HIT this enemy:", "18");
        if (v !== null && Number.isFinite(Number(v))) {
          store.recordEnemyAttackOutcome(hitBtn.getAttribute("data-enemy-hit"), Number(v), true);
        }
        return;
      }
      const tog = e.target.closest("[data-enemy-toggle]");
      if (tog) {
        store.toggleEnemyFlag(
          tog.getAttribute("data-enemy-toggle"),
          tog.getAttribute("data-field")
        );
        return;
      }
      const tagBtn = e.target.closest("[data-enemy-tag]");
      if (tagBtn) {
        const tokenId = tagBtn.getAttribute("data-enemy-tag");
        let label = tagBtn.getAttribute("data-tag-label") || "";
        if (label === "__custom__") {
          label = window.prompt("Spell, condition, or rider used on this enemy:", "Ray of Frost (-10 ft)") || "";
        }
        if (label.trim()) {
          store.recordEffectOnEnemy(tokenId, label.trim(), "spell", null);
        }
        return;
      }
      const rmEff = e.target.closest("[data-remove-enemy-effect]");
      if (rmEff) {
        const parts = String(rmEff.getAttribute("data-remove-enemy-effect") || "").split(":");
        const idx = Number(parts.pop());
        const tokenId = parts.join(":");
        if (tokenId && Number.isFinite(idx)) {
          store.removeEnemyEffect(tokenId, idx);
        }
      }
    });

    el("gameLogList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-apply-roll]");
      if (btn) {
        const targetId =
          store.state.combat.activeTargetTokenId || store.state.combat.enemies[0]?.tokenId;
        if (targetId) {
          store.attributeRollDamageToEnemy(btn.getAttribute("data-apply-roll"), targetId, 1);
        }
        return;
      }
      const tagRollBtn = e.target.closest("[data-tag-roll]");
      if (tagRollBtn) {
        const targetId =
          store.state.combat.activeTargetTokenId || store.state.combat.enemies[0]?.tokenId;
        if (targetId) {
          store.attributeRollToEnemy(tagRollBtn.getAttribute("data-tag-roll"), targetId);
        }
      }
    });

    el("quickActionStrip")?.addEventListener("click", (e) => {
      const rollCatBtn = e.target.closest("[data-quick-roll-cat]");
      if (rollCatBtn) {
        rollModalCategory = rollCatBtn.getAttribute("data-quick-roll-cat") || "spells";
        lastRollResult = null;
        openRollModal();
        return;
      }
      const tabBtn = e.target.closest("[data-quick-tab]");
      if (tabBtn) {
        activeTab = tabBtn.getAttribute("data-quick-tab") || "combat";
        renderCenterFocus(store.state);
      }
    });

    el("advisorRecommendations")?.addEventListener("click", async (e) => {
      const rollBtn = e.target.closest("[data-open-roll-id]");
      if (rollBtn) {
        openRollModalToSpec(rollBtn.getAttribute("data-open-roll-id"));
        return;
      }
      const copyBtn = e.target.closest("[data-copy-say]");
      if (copyBtn) {
        const txt = copyBtn.getAttribute("data-copy-say") || "";
        if (!txt) return;
        try {
          await navigator.clipboard.writeText(txt);
          showToast("Copied line!");
        } catch (_) {
          showToast(txt);
        }
      }
    });

    el("combatSpellDeck")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-open-roll-id]");
      if (btn) {
        openRollModalToSpec(btn.getAttribute("data-open-roll-id"));
      }
    });

    // Party
    el("btnRefreshParty").addEventListener("click", async () => {
      const btn = el("btnRefreshParty");
      btn.disabled = true;
      btn.textContent = "...";
      try {
        await bridge.refreshAllPartySheets(false, true);
        scheduleLiveIdeasRefresh();
      } finally {
        btn.disabled = false;
        btn.textContent = "↻";
      }
    });

    el("autoSheetBanner")?.addEventListener("click", (e) => {
      if (e.target.closest("#btnUndoAutoSheets")) {
        if (store.undoLastAutoSheetBatch()) {
          showToast("Undid last automatic character sheet update.");
          scheduleLiveIdeasRefresh();
        }
        return;
      }
      if (e.target.closest("#btnDismissAutoSheets")) {
        store.dismissAutoSheetBanner();
      }
    });

    el("partyList").addEventListener("click", (e) => {
      const expandBtn = e.target.closest("[data-toggle-expand-hero]");
      if (expandBtn && !e.target.closest("a, button:not([data-toggle-expand-hero])")) {
        const pid = String(expandBtn.getAttribute("data-toggle-expand-hero") || "");
        if (pid) {
          if (expandedTeammateIds.has(pid)) {
            expandedTeammateIds.delete(pid);
          } else {
            expandedTeammateIds.add(pid);
          }
          renderParty(store.state);
        }
        return;
      }
      const inspBtn = e.target.closest("[data-toggle-insp]");
      if (inspBtn) {
        store.toggleInspiration(inspBtn.getAttribute("data-toggle-insp"));
        return;
      }
      const clearConcBtn = e.target.closest("[data-clear-conc]");
      if (clearConcBtn) {
        store.setCharacterConcentration(clearConcBtn.getAttribute("data-clear-conc"), "");
        scheduleLiveIdeasRefresh();
        return;
      }
      const rmCondBtn = e.target.closest("[data-remove-cond]");
      if (rmCondBtn) {
        store.removeCharacterCondition(
          rmCondBtn.getAttribute("data-cond-char"),
          rmCondBtn.getAttribute("data-remove-cond")
        );
        return;
      }
      const linkBtn = e.target.closest("[data-link-pc]");
      if (linkBtn) {
        const pcId = linkBtn.getAttribute("data-link-pc");
        const urlInput = window.prompt("Paste this hero's D&D Beyond character URL or ID:");
        if (urlInput && urlInput.trim()) {
          const updated = store.updateCharacterSheetUrl(pcId, urlInput.trim());
          if (updated) {
            bridge
              .syncCharacterById(updated.sheetUrl || updated.id, false, true)
              .catch((err) => showToast(err.message || String(err), true));
          } else {
            showToast("Enter a valid D&D Beyond character URL or numeric ID.", true);
          }
        }
        return;
      }
      const me = e.target.closest("[data-set-me]");
      if (me) {
        store.setMyCharacter(me.getAttribute("data-set-me"));
        if (store.state.transcript.length > 0 || store.state.combat.enemies.length > 0) {
          refreshLiveIdeasSilently();
        }
        return;
      }
      const rm = e.target.closest("[data-remove-pc]");
      if (rm) {
        store.removeCharacter(rm.getAttribute("data-remove-pc"));
        return;
      }
      const hp = e.target.closest("[data-hp-char]");
      if (hp) {
        store.adjustPartyHp(
          hp.getAttribute("data-hp-char"),
          Number(hp.getAttribute("data-hp-delta"))
        );
        return;
      }
      const slot = e.target.closest("[data-slot-char]");
      if (slot) {
        const slotCharId = slot.getAttribute("data-slot-char");
        store.toggleSpellSlot(
          slotCharId,
          Number(slot.getAttribute("data-slot-idx")),
          e.shiftKey ? -1 : 1
        );
        const curMyId = String(store.state.myCharacterId || store.state.party[0]?.id || "");
        if (String(slotCharId) === curMyId) {
          scheduleLiveIdeasRefresh();
        }
      }
    });

    // Bridge Modal
    el("bookmarkletDragLink").addEventListener("click", (e) => {
      e.preventDefault();
      showToast("Drag '⚔️ Sync AboveVTT' onto your Chrome Bookmarks Bar, then click it on your AboveVTT tab!");
    });

    el("btnCopyBookmarklet").addEventListener("click", async () => {
      const code = el("bookmarkletDragLink").dataset.bookmarkletCode || bridge.buildBookmarkletCode();
      try {
        await navigator.clipboard.writeText(code);
        showToast("Bookmark link copied!");
      } catch (_) {}
    });

    el("btnSyncCharacterUrls").addEventListener("click", async () => {
      const lines = el("characterUrlsInput")
        .value.split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!lines.length) return;
      const btn = el("btnSyncCharacterUrls");
      btn.disabled = true;
      btn.textContent = "Syncing...";
      let ok = 0;
      let errText = "";
      for (const line of lines) {
        try {
          await bridge.syncCharacterById(line, true, true);
          ok++;
        } catch (err) {
          errText = err.message || String(err);
        }
      }
      btn.disabled = false;
      btn.textContent = "Sync Character Sheets";
      if (ok === lines.length) {
        el("bridgeModal").classList.add("hidden");
        showToast(`Synced ${ok}/${lines.length} character sheet(s)!`);
      } else if (ok > 0) {
        showToast(`Synced ${ok}/${lines.length} sheet(s). ${errText || "Some private sheets need Bookmarklet/Extension."}`, true);
      } else {
        showToast(errText || "Could not sync character.", true);
      }
    });

    el("btnImportRawJson").addEventListener("click", () => {
      const raw = el("rawCharacterJsonInput").value.trim();
      if (!raw) return;
      try {
        const parsed = global.DnDCopilot.DDBParser.parseCharacterJson(JSON.parse(raw));
        store.upsertCharacter(parsed, { manualAdd: true });
        el("rawCharacterJsonInput").value = "";
        el("bridgeModal").classList.add("hidden");
        showToast(`Added ${parsed.name}!`);
      } catch (err) {
        showToast(`Invalid JSON: ${err.message}`, true);
      }
    });

    // Settings Modal
    el("btnSaveSettings").addEventListener("click", async () => {
      const hadGroqKey = Boolean((store.settings.groqApiKey || "").trim());
      const hadDgKey = Boolean((store.settings.deepgramApiKey || "").trim());
      const prevSpeechMode = store.settings.speechMode || "chrome";
      const prevMic = store.settings.micDeviceId || "";
      const prevRaw = store.settings.rawRoomAudio !== false;

      const groqKey = el("settingGroqKey").value.trim();
      const deepgramKey = el("settingDeepgramKey") ? el("settingDeepgramKey").value.trim() : "";
      const groqWhisperModel = el("settingGroqWhisperModel")?.value || "whisper-large-v3";
      const micDeviceId = el("settingMicDevice")?.value || "";
      const rawRoomAudio = el("settingRawRoomAudio") ? el("settingRawRoomAudio").checked : true;
      const autoUpdatePartyFromTranscript = el("settingAutoUpdateSheets")
        ? el("settingAutoUpdateSheets").checked
        : true;
      const recordingBitrate = Number(el("settingRecordingBitrate")?.value) || 96000;
      const campaignGlossary = el("settingCampaignGlossary")
        ? el("settingCampaignGlossary").value.trim()
        : "";

      let nextSpeech = prevSpeechMode;
      if (deepgramKey && !hadDgKey) {
        nextSpeech = "deepgram";
      } else if (groqKey && !hadGroqKey) {
        nextSpeech = "groq";
      } else if (prevSpeechMode === "deepgram" && !deepgramKey) {
        nextSpeech = groqKey ? "groq" : "chrome";
      } else if (prevSpeechMode === "groq" && !groqKey) {
        nextSpeech = deepgramKey ? "deepgram" : "chrome";
      }

      store.updateSettings({
        groqApiKey: groqKey,
        groqWhisperModel,
        deepgramApiKey: deepgramKey,
        micDeviceId,
        rawRoomAudio,
        autoUpdatePartyFromTranscript,
        recordingBitrate,
        campaignGlossary,
        geminiApiKey: el("settingApiKey").value.trim(),
        aiProvider: el("settingAiProvider").value,
        speechMode: nextSpeech
      });

      const micChanged = prevMic !== micDeviceId || prevRaw !== rawRoomAudio;
      if (audioListener.isListening) {
        if (micChanged && audioListener.activeSourceType === "mic") {
          try {
            await audioListener.start();
          } catch (_) {}
        } else if (nextSpeech !== prevSpeechMode) {
          audioListener.switchSpeechEngine(nextSpeech);
        }
      }
      el("settingsModal").classList.add("hidden");
      showToast(
        nextSpeech === "deepgram"
          ? "Settings saved — Deepgram Nova-3 active!"
          : nextSpeech === "groq"
          ? "Settings saved — Groq Whisper active!"
          : "Settings saved!"
      );
    });

    el("btnExportSession").addEventListener("click", () => {
      const backup = store.exportPortableBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bugs-copilot-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("Exported keys, B.U.G.S. party & session backup!");
    });

    const importBackupInput = el("importBackupFileInput");
    el("btnImportSession").addEventListener("click", () => importBackupInput.click());
    importBackupInput.addEventListener("change", async () => {
      const file = importBackupInput.files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        store.importPortableBackup(JSON.parse(raw));
        el("settingsModal").classList.add("hidden");
        showToast("Imported keys, B.U.G.S. party & session backup!");
      } catch (err) {
        showToast(`Import failed: ${err.message || err}`, true);
      }
      importBackupInput.value = "";
    });

    el("btnResetSession").addEventListener("click", handleStartNewSession);

    // Google Drive Campaign Archive controls
    window.addEventListener("message", (event) => {
      if (event.data?.source === "dnd-copilot-gdrive" && event.data?.type === "GDRIVE_CONNECTED") {
        refreshDriveArchiveStatus(true).then(() => {
          el("btnSyncGdrive")?.click();
        });
        showToast("Google Drive connected! Syncing campaign transcripts...");
      }
    });

    el("btnConnectGdrive")?.addEventListener("click", async () => {
      if (!bridge.isLocalServerContext()) return;
      try {
        const redirectUri = `${window.location.origin}/api/gdrive/oauth-callback`;
        const resp = await fetch(
          `/api/gdrive/auth-url?redirect_uri=${encodeURIComponent(redirectUri)}`,
          { cache: "no-store" }
        );
        const data = await resp.json();
        if (!resp.ok || !data?.authUrl) {
          throw new Error(data?.error || `HTTP ${resp.status}`);
        }
        window.open(data.authUrl, "dndCopilotGdriveAuth", "width=540,height=680");
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });

    el("btnSyncGdrive")?.addEventListener("click", async () => {
      if (!bridge.isLocalServerContext()) return;
      const btn = el("btnSyncGdrive");
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "⏳ Syncing...";
      try {
        const resp = await fetch("/api/gdrive/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            folderId: el("gdriveFolderInput")?.value?.trim() || "",
            summariesDocId: el("gdriveSummariesDocInput")?.value?.trim() || "",
            backstoriesDocId: el("gdriveBackstoriesDocInput")?.value?.trim() || ""
          })
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
        driveArchiveStatus = data.status || driveArchiveStatus;
        renderDriveArchiveSection();
        renderCenterFocus(store.state);
        loadDriveMysteries();
        refreshLiveIdeasSilently();
        showToast(
          `Synced ${driveArchiveStatus?.cachedTranscriptCount || 0} Drive transcript(s) & ${
            driveArchiveStatus?.cachedSummaryCount || 0
          } summaries!`
        );
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });

    el("btnDisconnectGdrive")?.addEventListener("click", async () => {
      if (!bridge.isLocalServerContext()) return;
      try {
        await fetch("/api/gdrive/disconnect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });
        await refreshDriveArchiveStatus(true);
        showToast("Disconnected Google Drive OAuth (local cache kept).");
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });

    el("btnSaveGdriveOauth")?.addEventListener("click", async () => {
      if (!bridge.isLocalServerContext()) return;
      const rawOauth = el("gdriveOauthJsonInput")?.value?.trim() || "";
      try {
        const resp = await fetch("/api/gdrive/oauth-client", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(rawOauth ? { rawJson: rawOauth } : {}),
            folderId: el("gdriveFolderInput")?.value?.trim() || "",
            summariesDocId: el("gdriveSummariesDocInput")?.value?.trim() || "",
            backstoriesDocId: el("gdriveBackstoriesDocInput")?.value?.trim() || ""
          })
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
        driveArchiveStatus = data.status;
        if (rawOauth) el("gdriveOauthJsonInput").value = "";
        renderDriveArchiveSection();
        showToast("Saved Google Drive configuration!");
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });

    el("btnExportDriveArchive")?.addEventListener("click", () => {
      if (!bridge.isLocalServerContext()) return;
      const a = document.createElement("a");
      a.href = "/api/campaign-memory/export-bundle";
      a.download = "bugs-drive-archive.json";
      a.click();
      showToast("Downloading portable Drive Archive (.json)...");
    });

    el("driveArchiveSearchForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!bridge.isLocalServerContext()) return;
      const q = (el("driveArchiveSearchInput")?.value || "").trim();
      const box = el("driveArchiveSearchResults");
      if (!q || !box) return;
      box.innerHTML = `<p class="muted-p">Searching Drive transcripts &amp; summaries...</p>`;
      try {
        const resp = await fetch("/api/campaign-memory/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: q, maxSummaries: 4, maxSnippets: 6 })
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
        const hits = [];
        for (const ms of data.matchedSummaries || []) {
          hits.push(`
            <div class="gdrive-search-hit">
              <div class="gdrive-search-hit-head">📘 Summary · ${escapeHtml(ms.title)}</div>
              <div>${escapeHtml(ms.summary)}</div>
            </div>
          `);
        }
        for (const sn of data.matchedSnippets || []) {
          hits.push(`
            <div class="gdrive-search-hit">
              <div class="gdrive-search-hit-head">🎙️ ${escapeHtml(sn.source)}</div>
              <div>"${escapeHtml(sn.text)}"</div>
            </div>
          `);
        }
        for (const bs of data.matchedBackstories || []) {
          hits.push(`
            <div class="gdrive-search-hit">
              <div class="gdrive-search-hit-head">📜 Character Backstory</div>
              <div>${escapeHtml(bs)}</div>
            </div>
          `);
        }
        box.innerHTML =
          hits.length > 0
            ? hits.join("")
            : `<p class="muted-p">No matches found for "${escapeHtml(q)}" across ${
                data.totalTranscripts || 0
              } transcript(s).</p>`;
      } catch (err) {
        box.innerHTML = `<p class="muted-p">Search failed: ${escapeHtml(err.message || err)}</p>`;
      }
    });

    // Fast Play Modal Controls
    function syncFastPlayFocusInputs() {
      const mode = el("fastPlayFocusSelect")?.value || "full";
      el("fastPlayKeywordRow")?.classList.toggle("hidden", mode !== "keyword");
      el("fastPlayRangeRow")?.classList.toggle("hidden", mode !== "range");
    }

    async function loadFastPlayHighlights(fileId) {
      const row = el("fastPlayHighlightsRow");
      if (!row) return;
      if (!bridge.isLocalServerContext() || !fileId) {
        row.classList.add("hidden");
        row.innerHTML = "";
        return;
      }
      row.innerHTML = `<span class="muted-label" style="font-size:12.5px;">Scanning episode highlights...</span>`;
      row.classList.remove("hidden");
      try {
        const resp = await fetch(
          `/api/campaign-memory/transcript/${encodeURIComponent(fileId)}/highlights?_t=${Date.now()}`,
          { cache: "no-store" }
        );
        if (!resp.ok) {
          row.classList.add("hidden");
          return;
        }
        const hi = await resp.json();
        const pills = [
          { mode: "puzzle", icon: "🧩 Puzzle", data: hi?.puzzle },
          { mode: "social", icon: "🗣️ Social", data: hi?.social },
          { mode: "combat", icon: "⚔️ Combat", data: hi?.combat }
        ].filter((p) => p.data && Number(p.data.score || 0) > 0);
        if (pills.length === 0) {
          row.classList.add("hidden");
          row.innerHTML = "";
          return;
        }
        row.innerHTML = pills
          .map(
            (p) =>
              `<button type="button" class="btn btn-quiet fp-highlight-chip" data-fp-jump="${p.mode}" title="${escapeHtml(
                p.data.snippet || ""
              )}">${p.icon} (~${p.data.startPct}%–${p.data.endPct}%)</button>`
          )
          .join("");
        row.classList.remove("hidden");
      } catch (_) {
        row.classList.add("hidden");
      }
    }

    async function openFastPlayModal() {
      el("fastPlayModal")?.classList.remove("hidden");
      syncFastPlayFocusInputs();
      const sel = el("fastPlayDriveSelect");
      const btnDrive = el("btnFastPlayDrive");
      if (!sel) return;
      if (!bridge.isLocalServerContext()) {
        sel.innerHTML = `<option value="">Launch start-windows / start-mac to replay Drive episodes</option>`;
        if (btnDrive) btnDrive.disabled = true;
        loadFastPlayHighlights("");
        return;
      }
      if (btnDrive) btnDrive.disabled = false;
      sel.innerHTML = `<option value="">Loading synced Drive transcripts...</option>`;
      try {
        const resp = await fetch(`/api/campaign-memory/transcripts?_t=${Date.now()}`, {
          cache: "no-store"
        });
        const data = await resp.json();
        const list = Array.isArray(data?.transcripts) ? data.transcripts : [];
        if (list.length === 0) {
          sel.innerHTML = `<option value="">No Drive transcripts synced yet (sync in 💾 Saved)</option>`;
          if (btnDrive) btnDrive.disabled = true;
        } else {
          sel.innerHTML = list
            .map((t) => {
              const kb = Math.max(1, Math.round((t.charCount || 0) / 1024));
              return `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (~${kb} KB)</option>`;
            })
            .join("");
          loadFastPlayHighlights(sel.value);
        }
      } catch (err) {
        sel.innerHTML = `<option value="">Could not load Drive transcripts (${escapeHtml(
          err.message || err
        )})</option>`;
      }
    }

    async function runFastPlay(title, rawText, fpOptions = {}) {
      if (isFastPlaying) return;
      isFastPlaying = true;
      fastPlayCancelled = false;

      const selectedMode = fpOptions.mode || el("fastPlayFocusSelect")?.value || "full";
      const keywordVal = fpOptions.keyword ?? (el("fastPlayKeywordInput")?.value || "").trim();
      const startPctVal = fpOptions.startPct ?? Number(el("fastPlayStartPct")?.value ?? 80);
      const endPctVal = fpOptions.endPct ?? Number(el("fastPlayEndPct")?.value ?? 94);
      if (selectedMode === "keyword" && !keywordVal) {
        isFastPlaying = false;
        showToast("Enter a keyword to jump to (e.g. riddle, hammer, Harbin).", true);
        return;
      }

      const progBox = el("fastPlayProgressBox");
      const progTxt = el("fastPlayProgressText");
      const progFill = el("fastPlayProgressFill");
      const btnDrive = el("btnFastPlayDrive");
      const btnPaste = el("btnFastPlayPaste");
      const btnUpload = el("btnUploadFastPlayFile");
      if (progBox) progBox.classList.remove("hidden");
      if (progFill) progFill.style.width = "6%";
      if (progTxt) progTxt.textContent = `Fast playing ${title}...`;
      if (btnDrive) btnDrive.disabled = true;
      if (btnPaste) btnPaste.disabled = true;
      if (btnUpload) btnUpload.disabled = true;

      try {
        const result = await gemini.fastPlayTranscript(store, rawText, {
          title,
          mode: selectedMode,
          keyword: keywordVal,
          startPct: startPctVal,
          endPct: endPctVal,
          acts: selectedMode === "full" ? 5 : 3,
          resetFirst: true,
          shouldCancel: () => fastPlayCancelled,
          onProgress: (p) => {
            const total = Math.max(1, Number(p.totalActs) || 5);
            let pct = Math.min(82, Math.round((Number(p.act || 0) / total) * 80));
            if (p.phase === "puzzle") pct = 86;
            if (p.phase === "advisor") pct = 92;
            if (p.phase === "summary") pct = 97;
            if (progFill) progFill.style.width = `${Math.max(8, pct)}%`;
            if (progTxt) {
              progTxt.textContent =
                p.phase === "act"
                  ? `Playing Act ${p.act}/${total}: ${String(p.headline || "").slice(0, 70)}`
                  : String(p.headline || "Finalizing dashboard...");
            }
          }
        });
        if (fastPlayCancelled) {
          showToast("Fast Play canceled.");
        } else {
          if (progFill) progFill.style.width = "100%";
          el("fastPlayModal")?.classList.add("hidden");
          loadDriveMysteries();
          const winLabel = result?.window?.mode && result.window.mode !== "full"
            ? ` [${result.window.label} · ${result.window.startPct}%–${result.window.endPct}%]`
            : "";
          showToast(
            `Fast played ${result.title}${winLabel} (${result.totalLines} lines across ${result.actsProcessed} acts)!`
          );
        }
      } catch (err) {
        showToast(`Fast Play failed: ${err.message || err}`, true);
      } finally {
        isFastPlaying = false;
        if (btnDrive) btnDrive.disabled = false;
        if (btnPaste) btnPaste.disabled = false;
        if (btnUpload) btnUpload.disabled = false;
      }
    }

    el("btnOpenFastPlay")?.addEventListener("click", openFastPlayModal);
    el("fastPlayFocusSelect")?.addEventListener("change", syncFastPlayFocusInputs);
    el("fastPlayDriveSelect")?.addEventListener("change", (e) => {
      loadFastPlayHighlights(e.target.value);
    });
    el("fastPlayHighlightsRow")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-fp-jump]");
      if (!btn) return;
      const mode = btn.getAttribute("data-fp-jump") || "puzzle";
      const selFocus = el("fastPlayFocusSelect");
      if (selFocus) {
        selFocus.value = mode;
        syncFastPlayFocusInputs();
      }
      const selId = el("fastPlayDriveSelect")?.value;
      if (!selId) return;
      try {
        const resp = await fetch(
          `/api/campaign-memory/transcript/${encodeURIComponent(selId)}?_t=${Date.now()}`,
          { cache: "no-store" }
        );
        const data = await resp.json();
        if (!resp.ok || !data?.text) throw new Error(data?.error || `HTTP ${resp.status}`);
        await runFastPlay(data.name || "Drive Episode", data.text, { mode });
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });
    el("btnCancelFastPlay")?.addEventListener("click", () => {
      fastPlayCancelled = true;
    });

    el("btnFastPlayDrive")?.addEventListener("click", async () => {
      const selId = el("fastPlayDriveSelect")?.value;
      if (!selId) {
        showToast("Choose a Drive transcript first.", true);
        return;
      }
      try {
        const resp = await fetch(
          `/api/campaign-memory/transcript/${encodeURIComponent(selId)}?_t=${Date.now()}`,
          { cache: "no-store" }
        );
        const data = await resp.json();
        if (!resp.ok || !data?.text) {
          throw new Error(data?.error || `HTTP ${resp.status}`);
        }
        await runFastPlay(data.name || "Drive Episode", data.text);
      } catch (err) {
        showToast(err.message || String(err), true);
      }
    });

    const fpInput = el("fastPlayFileInput");
    el("btnUploadFastPlayFile")?.addEventListener("click", () => fpInput?.click());
    fpInput?.addEventListener("change", async () => {
      const f = fpInput.files?.[0];
      fpInput.value = "";
      if (!f) return;
      const text = await f.text();
      await runFastPlay(f.name, text);
    });

    el("btnFastPlayPaste")?.addEventListener("click", async () => {
      const raw = (el("fastPlayPasteInput")?.value || "").trim();
      if (!raw) {
        showToast("Paste a transcript first.", true);
        return;
      }
      await runFastPlay("Pasted Transcript", raw);
    });

    // Roll Maximizer & Full Potential Coach Modal
    el("btnOpenRollModal")?.addEventListener("click", () => openRollModal());
    el("partyList")?.addEventListener("click", (e) => {
      const rollBtn = e.target.closest("[data-open-roll-for]");
      if (rollBtn) {
        openRollModal(rollBtn.getAttribute("data-open-roll-for"));
      }
    });
    document.querySelectorAll("[data-roll-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        rollModalCategory = btn.getAttribute("data-roll-cat") || "spells";
        renderRollModal();
      });
    });
    el("rollSearchInput")?.addEventListener("input", () => renderRollModal());
    el("rollPickerList")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pick-roll]");
      if (!btn) return;
      rollModalSelectedId = btn.getAttribute("data-pick-roll") || "";
      lastRollResult = null;
      renderRollModal();
    });
    el("rollUpcastBar")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cast-level]");
      if (!btn || !rollModalSelectedId) return;
      const lvl = Number(btn.getAttribute("data-cast-level"));
      if (!Number.isFinite(lvl) || lvl < 1) return;
      rollModalCastLevels.set(rollModalSelectedId, lvl);
      lastRollResult = null;
      renderRollModal();
    });
    el("rollModifiersList")?.addEventListener("change", (e) => {
      const cb = e.target.closest("[data-roll-mod]");
      if (!cb || !rollModalSelectedId) return;
      const modId = cb.getAttribute("data-roll-mod");
      const set = rollModalToggleState.get(rollModalSelectedId) || new Set();
      if (cb.checked) set.add(modId);
      else set.delete(modId);
      rollModalToggleState.set(rollModalSelectedId, set);
    });
    el("btnExecuteRoll")?.addEventListener("click", () => executeSelectedRoll(false));
    el("btnExecuteRollAdv")?.addEventListener("click", () => executeSelectedRoll(true));
    el("btnCopyRollScript")?.addEventListener("click", async () => {
      if (!lastRollResult?.sayAloudScript) return;
      try {
        await navigator.clipboard.writeText(lastRollResult.sayAloudScript);
        showToast("Copied Say-Aloud roll callout!");
      } catch (_) {
        showToast(lastRollResult.sayAloudScript);
      }
    });
    el("rollResultBox")?.addEventListener("click", (e) => {
      const undoBtn = e.target.closest("[data-undo-roll-spend]");
      if (!undoBtn || !lastRollResult?.resourceSpend) return;
      if (store.undoPlayerRollResources(lastRollResult.resourceSpendCharId, lastRollResult.resourceSpend)) {
        lastRollResult.resourceSpend = null;
        showToast("Restored spell slot / resources on your sheet.");
        renderRollModal();
      }
    });

    initColumnResizers();
    if (bridge.isLocalServerContext()) {
      setInterval(() => refreshDriveArchiveStatus(true), 5 * 60 * 1000);
    }
  }

  function getLocalProfileEndpoint() {
    if (bridge.isLocalServerContext()) return "/api/local-profile";
    if (bridge.isExtensionContext()) return "http://127.0.0.1:8765/api/local-profile";
    return "";
  }

  function hasRealPartyInPayload(payload) {
    if (!payload || typeof payload !== "object") return false;
    const sp = Array.isArray(payload.state?.party) ? payload.state.party : [];
    if (sp.some((p) => p?.id && !String(p.id).startsWith("demo-"))) return true;
    const groups = payload.partyGroups?.groups || {};
    for (const [gname, gval] of Object.entries(groups)) {
      if (gname === "__demo__") continue;
      if (Array.isArray(gval?.characters) && gval.characters.some((p) => p?.id && !String(p.id).startsWith("demo-"))) {
        return true;
      }
    }
    return false;
  }

  function computeLocalProfileHash(backup) {
    return JSON.stringify({
      myId: backup?.state?.myCharacterId || "",
      partyIds: (backup?.state?.party || []).map(
        (p) =>
          `${p.id}:${p.hp?.current}:${p.inspiration}:${p.concentratingOn || ""}:${(p.spellSlots || [])
            .map((s) => s.used)
            .join(",")}:${p.lastSyncedAt || 0}`
      ),
      groups: Object.keys(backup?.partyGroups?.groups || {}).map(
        (k) => `${k}:${(backup.partyGroups.groups[k]?.characters || []).length}`
      ),
      title: backup?.state?.sessionTitle || "",
      beats: (backup?.state?.sessionBeats || []).length,
      gemini: Boolean(backup?.settings?.geminiApiKey),
      groq: Boolean(backup?.settings?.groqApiKey),
      dg: Boolean(backup?.settings?.deepgramApiKey)
    });
  }

  async function pushLocalServerProfileNow(force = false) {
    const endpoint = getLocalProfileEndpoint();
    if (!endpoint) return;
    const backup = store.exportPortableBackup();
    if (!force && !hasRealPartyInPayload(backup)) return;
    const hash = computeLocalProfileHash(backup);
    if (!force && hash === lastLocalProfileHash) return;
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: backup, force })
      });
      if (resp.ok) {
        lastLocalProfileHash = hash;
      }
    } catch (_) {
      // Quietly ignore if local server is offline in extension mode
    }
  }

  function schedulePushLocalProfile() {
    if (!localProfileReady || !getLocalProfileEndpoint()) return;
    const backup = store.exportPortableBackup();
    if (!hasRealPartyInPayload(backup)) return;
    if (localProfileSyncTimer) clearTimeout(localProfileSyncTimer);
    localProfileSyncTimer = setTimeout(() => {
      localProfileSyncTimer = null;
      pushLocalServerProfileNow(false);
    }, 1500);
  }

  async function syncLocalServerProfileOnStartup() {
    const endpoint = getLocalProfileEndpoint();
    if (!endpoint) {
      localProfileReady = true;
      return;
    }
    try {
      const resp = await fetch(`${endpoint}?_t=${Date.now()}`, { cache: "no-store" });
      if (resp.ok) {
        const data = await resp.json();
        const serverProfile = data?.exists ? data.profile : null;
        const localBackup = store.exportPortableBackup();
        const localHasParty = hasRealPartyInPayload(localBackup);
        const serverHasParty = hasRealPartyInPayload(serverProfile);

        const localMissingKeys =
          (!localBackup.settings?.geminiApiKey && serverProfile?.settings?.geminiApiKey) ||
          (!localBackup.settings?.groqApiKey && serverProfile?.settings?.groqApiKey) ||
          (!localBackup.settings?.deepgramApiKey && serverProfile?.settings?.deepgramApiKey);

        if (serverHasParty && (!localHasParty || localMissingKeys)) {
          const preservedLocalKeys = {
            ...(localBackup.settings?.geminiApiKey ? { geminiApiKey: localBackup.settings.geminiApiKey } : {}),
            ...(localBackup.settings?.groqApiKey ? { groqApiKey: localBackup.settings.groqApiKey } : {}),
            ...(localBackup.settings?.deepgramApiKey ? { deepgramApiKey: localBackup.settings.deepgramApiKey } : {})
          };
          store.importPortableBackup(serverProfile);
          if (Object.keys(preservedLocalKeys).length > 0) {
            store.updateSettings(preservedLocalKeys);
          }
          lastLocalProfileHash = computeLocalProfileHash(store.exportPortableBackup());
          bridge.refreshAllPartySheets?.(true);
          showToast("Synced your B.U.G.S. party & settings across browsers!");
        } else if (localHasParty) {
          await pushLocalServerProfileNow(false);
        }
      }
    } catch (_) {
      // Quietly ignore when extension runs without local server
    } finally {
      localProfileReady = true;
    }
  }

  store.subscribe(renderAll);
  wireEvents();
  renderAll(store.state, store.settings);
  syncLocalServerProfileOnStartup();
  refreshDriveArchiveStatus(true);
  loadDriveMysteries();
})(window);
