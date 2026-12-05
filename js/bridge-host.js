/**
 * 3-Way AboveVTT & D&D Beyond Bridge Host (Mac & Windows Safe).
 *
 * Works whether or not corporate IT allows unpacked Chrome extensions:
 *  1. Unpacked Extension Mode: uses chrome.runtime messaging to content-script.js & background.js.
 *  2. Zero-Extension Bookmarklet Mode: generates a player-fair 1-click bookmarklet that links
 *     D&D Beyond / AboveVTT to this Dashboard via window.open + cross-origin postMessage (zero CORS/CSP blocks).
 *  3. Tab Screen-Share Mode: uses getDisplayMedia() so Gemini Flash-Lite can read an AboveVTT tab visually.
 */
(function (global) {
  class AboveVttBridgeHost {
    constructor(store, callbacks = {}) {
      this.store = store;
      this.onToast = callbacks.onToast || (() => {});
      this.onNewAboveVttRolls = callbacks.onNewAboveVttRolls || (() => {});
      this.getTabStatus = callbacks.getTabStatus || (() => ({ isRecording: false, isListening: false }));
      this.onPeerStatusChange = callbacks.onPeerStatusChange || (() => {});
      this.remoteWindow = window.opener || null;
      this.pendingCharRequests = new Map();
      this.peerPendingCharRequests = new Map();
      this.peerTabs = new Map();
      this.tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      this.tabStartedAt = Date.now();
      this.openedAsRelay = false;
      this.claimedPrimary = false;
      this.isRelayPeer = false;
      this.tabChannel = null;
      this.tabShareStream = null;
      this.tabShareTimer = null;
      this.syncedCharacterIds = new Set();
      this.lastRollSyncHash = "";
      this.lastPolledRollTs = Date.now() - 10000;

      try {
        const search = String(window.location?.search || "");
        this.openedAsRelay = /(?:^|[?&])bridge_relay=1(?:&|$)/.test(search);
        if (typeof window !== "undefined" && !window.name) {
          window.name = "dnd_copilot_dashboard";
        }
      } catch (_) {}

      this.#initExtensionListeners();
      this.#initPostMessageListeners();
      this.#initTabBroadcastChannel();
      this.#initLocalRollRelayPoller();

      // Periodic character sheet refresh every 30s in Extension, Bookmarklet, Relay, and Local Server modes
      setInterval(() => {
        const canRefresh =
          this.isExtensionContext() ||
          this.isLocalServerContext() ||
          Boolean(this.remoteWindow && !this.remoteWindow.closed) ||
          this.hasLivePeerBridge();
        if (
          canRefresh &&
          this.store.settings.autoSyncPartySheets &&
          this.store.state.party.length > 0
        ) {
          this.refreshAllPartySheets(true);
        }
      }, 30000);
    }

    isExtensionContext() {
      return Boolean(
        typeof chrome !== "undefined" &&
          chrome.runtime &&
          chrome.runtime.id &&
          window.location.protocol === "chrome-extension:"
      );
    }

    isLocalServerContext() {
      const host = String(window.location?.hostname || "");
      return Boolean(
        (host === "localhost" || host === "127.0.0.1") &&
          window.location?.protocol === "http:"
      );
    }

    #initExtensionListeners() {
      if (!this.isExtensionContext()) return;

      chrome.runtime.onMessage.addListener((msg) => {
        if (msg?.type === "BRIDGE_ABOVEVTT_SNAPSHOT" && msg.payload) {
          this.#handleIncomingSnapshot(msg.payload, "extension");
        } else if (msg?.type === "BRIDGE_GAMELOG_ROLLS" && Array.isArray(msg.rolls)) {
          const added = this.store.ingestGameLogRolls(msg.rolls, true);
          if (Array.isArray(added) && added.length > 0) {
            this.onNewAboveVttRolls(added);
          }
        }
      });

      // Request immediate snapshot on startup
      this.requestAboveVttSync();
    }

    #initPostMessageListeners() {
      window.addEventListener("message", (event) => {
        const data = event.data;
        if (!data || data.source !== "dnd-copilot-bookmarklet") return;

        if (event.source) {
          this.remoteWindow = event.source;
          this.notifyTabStatusChanged();
        }

        if (data.type === "BOOKMARKLET_HELLO" || data.type === "ABOVEVTT_SNAPSHOT") {
          const isHello = data.type === "BOOKMARKLET_HELLO";
          if (data.payload) {
            this.#handleIncomingSnapshot(data.payload, "bookmarklet");
          }
          if (this.tabChannel && (this.isRelayPeer || this.peerTabs.size > 0)) {
            this.#postTabMessage({
              type: "RELAY_SNAPSHOT",
              snapshot: data.payload,
              isHello
            });
          }
          if (isHello) {
            if (!this.isRelayPeer) {
              this.onToast("Connected to AboveVTT / D&D Beyond via Bookmarklet Bridge!");
            }
            if (this.store.settings?.autoSyncPartySheets !== false) {
              this.refreshAllPartySheets(true, false).catch(() => {});
            }
          }
        } else if (data.type === "CHARACTER_JSON_RESPONSE") {
          const pending = this.pendingCharRequests.get(String(data.requestId));
          if (pending) {
            this.pendingCharRequests.delete(String(data.requestId));
            if (data.ok && data.json) {
              pending.resolve(data.json);
            } else {
              pending.reject(new Error(data.error || "Bookmarklet failed to fetch character sheet"));
            }
          }
        }
      });

      // If opened by the bookmarklet (window.opener exists), announce readiness immediately
      if (window.opener) {
        try {
          window.opener.postMessage({ source: "dnd-copilot-dashboard", type: "DASHBOARD_READY" }, "*");
        } catch (_) {}
      }
    }

    #buildTabStatusPayload() {
      const status = this.getTabStatus?.() || {};
      return {
        tabId: this.tabId,
        startedAt: this.tabStartedAt,
        isRecording: Boolean(status.isRecording),
        isListening: Boolean(status.isListening),
        lineCount: Number(status.lineCount || 0),
        hasDirectVtt: Boolean(this.remoteWindow && !this.remoteWindow.closed),
        openedAsRelay: Boolean(this.openedAsRelay)
      };
    }

    #postTabMessage(payload) {
      if (!this.tabChannel) return;
      try {
        this.tabChannel.postMessage({
          source: "dnd-copilot-tab-bridge",
          from: this.tabId,
          ...payload
        });
      } catch (_) {}
    }

    hasLivePeerBridge() {
      for (const peer of this.peerTabs.values()) {
        if (peer?.hasDirectVtt) return true;
      }
      return false;
    }

    getActivePeerInfo() {
      let best = null;
      for (const peer of this.peerTabs.values()) {
        if (!peer) continue;
        if (peer.isRecording) return peer;
        if (!best || (peer.startedAt || Infinity) < (best.startedAt || Infinity)) {
          best = peer;
        }
      }
      return best;
    }

    claimPrimaryTab() {
      this.claimedPrimary = true;
      this.isRelayPeer = false;
      this.onPeerStatusChange({ isDuplicate: false, peer: this.getActivePeerInfo(), isRelayPeer: false });
      this.notifyTabStatusChanged();
    }

    notifyTabStatusChanged() {
      if (!this.tabChannel) return;
      this.#postTabMessage({ type: "TAB_STATE", ...this.#buildTabStatusPayload() });
    }

    #evaluatePeerStatus() {
      if (this.claimedPrimary || this.peerTabs.size === 0) {
        this.isRelayPeer = false;
        this.onPeerStatusChange({ isDuplicate: false, peer: null, isRelayPeer: false });
        return;
      }
      const peer = this.getActivePeerInfo();
      const own = this.#buildTabStatusPayload();
      const peerOlder = peer && Number(peer.startedAt || 0) < this.tabStartedAt;
      const shouldRelay =
        !own.isRecording &&
        Boolean(peer && (peer.isRecording || (this.openedAsRelay && !peer.openedAsRelay) || peerOlder));
      this.isRelayPeer = shouldRelay;
      this.onPeerStatusChange({
        isDuplicate: shouldRelay,
        peer: shouldRelay ? peer : null,
        isRelayPeer: shouldRelay
      });
    }

    #initTabBroadcastChannel() {
      const BC = typeof window !== "undefined" ? window.BroadcastChannel : undefined;
      if (typeof BC !== "function") return;
      try {
        this.tabChannel = new BC("dnd_copilot_tab_bridge");
      } catch (_) {
        this.tabChannel = null;
        return;
      }

      this.tabChannel.onmessage = async (event) => {
        const msg = event?.data;
        if (!msg || msg.source !== "dnd-copilot-tab-bridge" || msg.from === this.tabId) return;

        if (msg.type === "TAB_PING" || msg.type === "TAB_PONG" || msg.type === "TAB_STATE") {
          this.peerTabs.set(msg.from, {
            tabId: msg.from,
            startedAt: Number(msg.startedAt || Date.now()),
            isRecording: Boolean(msg.isRecording),
            isListening: Boolean(msg.isListening),
            lineCount: Number(msg.lineCount || 0),
            hasDirectVtt: Boolean(msg.hasDirectVtt),
            openedAsRelay: Boolean(msg.openedAsRelay)
          });
          if (msg.type === "TAB_PING") {
            this.#postTabMessage({ type: "TAB_PONG", ...this.#buildTabStatusPayload() });
          }
          this.#evaluatePeerStatus();
        } else if (msg.type === "TAB_CLOSING") {
          this.peerTabs.delete(msg.from);
          this.#evaluatePeerStatus();
        } else if (msg.type === "RELAY_SNAPSHOT" && msg.snapshot) {
          await this.#handleIncomingSnapshot(msg.snapshot, "bookmarklet");
          if (msg.isHello && !this.isRelayPeer) {
            this.onToast("Connected to AboveVTT via your helper tab! (Recording uninterrupted)");
            if (this.store.settings?.autoSyncPartySheets !== false) {
              this.refreshAllPartySheets(true, false).catch(() => {});
            }
          }
        } else if (msg.type === "RELAY_ROLL_BATCH" && Array.isArray(msg.commands)) {
          if (this.remoteWindow && !this.remoteWindow.closed) {
            try {
              this.remoteWindow.postMessage(
                {
                  source: "dnd-copilot-dashboard",
                  type: "EXECUTE_VTT_ROLL_BATCH",
                  commands: msg.commands,
                  characterId: msg.characterId || ""
                },
                "*"
              );
            } catch (_) {}
          }
        } else if (msg.type === "RELAY_REQUEST_SNAPSHOT") {
          if (this.remoteWindow && !this.remoteWindow.closed) {
            try {
              this.remoteWindow.postMessage(
                { source: "dnd-copilot-dashboard", type: "REQUEST_SNAPSHOT" },
                "*"
              );
            } catch (_) {}
          }
        } else if (msg.type === "RELAY_ROLL_COACH") {
          if (this.remoteWindow && !this.remoteWindow.closed) {
            try {
              this.remoteWindow.postMessage(
                {
                  source: "dnd-copilot-dashboard",
                  type: "SHOW_ROLL_COACH",
                  title: msg.title,
                  sayScript: msg.sayScript
                },
                "*"
              );
            } catch (_) {}
          }
        } else if (msg.type === "RELAY_ROLL_CONTEXT") {
          if (this.remoteWindow && !this.remoteWindow.closed) {
            try {
              this.remoteWindow.postMessage(
                {
                  source: "dnd-copilot-dashboard",
                  type: "SYNC_ROLL_CONTEXT",
                  myChar: msg.myChar,
                  party: msg.party
                },
                "*"
              );
            } catch (_) {}
          }
        } else if (msg.type === "RELAY_FETCH_CHARACTER" && msg.requestId && msg.characterId) {
          if (this.remoteWindow && !this.remoteWindow.closed) {
            try {
              const json = await this.#fetchViaBookmarkletBridge(msg.characterId);
              this.#postTabMessage({
                type: "RELAY_FETCH_CHARACTER_RESULT",
                target: msg.from,
                requestId: msg.requestId,
                ok: true,
                json
              });
            } catch (err) {
              this.#postTabMessage({
                type: "RELAY_FETCH_CHARACTER_RESULT",
                target: msg.from,
                requestId: msg.requestId,
                ok: false,
                error: err?.message || String(err)
              });
            }
          }
        } else if (
          msg.type === "RELAY_FETCH_CHARACTER_RESULT" &&
          msg.target === this.tabId &&
          msg.requestId
        ) {
          const pending = this.peerPendingCharRequests.get(String(msg.requestId));
          if (pending) {
            this.peerPendingCharRequests.delete(String(msg.requestId));
            if (msg.ok && msg.json) {
              pending.resolve(msg.json);
            } else {
              pending.reject(new Error(msg.error || "Peer relay failed to fetch character sheet"));
            }
          }
        }
      };

      this.#postTabMessage({ type: "TAB_PING", ...this.#buildTabStatusPayload() });

      if (typeof window?.addEventListener === "function") {
        window.addEventListener("beforeunload", () => {
          this.#postTabMessage({ type: "TAB_CLOSING" });
          try {
            this.tabChannel?.close?.();
          } catch (_) {}
        });
      }
    }

    #initLocalRollRelayPoller() {
      if (!this.isLocalServerContext()) return;
      const pollOnce = async () => {
        try {
          const resp = await fetch(`/api/abovevtt-rolls?since=${this.lastPolledRollTs}&_t=${Date.now()}`, {
            cache: "no-store"
          });
          if (!resp.ok) return;
          const data = await resp.json();
          const rolls = Array.isArray(data?.rolls) ? data.rolls : [];
          if (rolls.length > 0) {
            const maxTs = Math.max(
              this.lastPolledRollTs,
              ...rolls.map((r) => Number(r.receivedAt || 0))
            );
            this.lastPolledRollTs = maxTs;
            this.store.state.bridgeStatus = {
              mode: "extension",
              connectedPage: "AboveVTT Live (Extension)",
              isAboveVttActive: true,
              lastHeartbeat: Date.now()
            };
            const added = this.store.ingestGameLogRolls(rolls, true);
            if (Array.isArray(added) && added.length > 0) {
              this.onNewAboveVttRolls(added);
            } else {
              this.store.save();
            }
          }
        } catch (_) {
          // Ignore transient poll errors
        }
      };
      setInterval(pollOnce, 1200);
      setTimeout(pollOnce, 1000);
    }

    async sendRollCommandsToAboveVtt(commands, characterId = "") {
      if (!Array.isArray(commands) || commands.length === 0) {
        return { sent: false, via: "empty" };
      }
      if (this.isExtensionContext()) {
        try {
          const resp = await chrome.runtime.sendMessage({
            type: "DISPATCH_DASHBOARD_ROLL_TO_VTT",
            commands,
            characterId
          });
          return { sent: Boolean(resp?.triggered), via: resp?.via || "extension" };
        } catch (_) {
          return { sent: false, via: "extension-error" };
        }
      }
      if (this.isLocalServerContext()) {
        try {
          const resp = await fetch("/api/abovevtt-commands", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ commands, characterId })
          });
          if (resp.ok) {
            const data = await resp.json();
            if (data?.aboveVttConnected) {
              return { sent: true, queued: Boolean(data?.ok), via: "local-relay" };
            }
          }
        } catch (_) {}
      }
      if (this.remoteWindow && !this.remoteWindow.closed) {
        try {
          this.remoteWindow.postMessage(
            {
              source: "dnd-copilot-dashboard",
              type: "EXECUTE_VTT_ROLL_BATCH",
              commands,
              characterId
            },
            "*"
          );
          return { sent: true, via: "bookmarklet" };
        } catch (_) {}
      }
      if (this.tabChannel && this.hasLivePeerBridge()) {
        this.#postTabMessage({
          type: "RELAY_ROLL_BATCH",
          commands,
          characterId
        });
        return { sent: true, via: "bookmarklet-relay" };
      }
      return { sent: false, via: "none" };
    }

    async #handleIncomingSnapshot(snapshot, modeLabel) {
      const seenBefore = new Set((this.store.state.gameLog || []).map((r) => r.fingerprint));
      const discoveredParty = this.store.syncAboveVttSnapshot(snapshot, modeLabel);
      const addedRolls = (snapshot?.recentLog || []).filter(
        (r) => r?.fingerprint && !seenBefore.has(r.fingerprint)
      );
      if (addedRolls.length > 0) {
        this.onNewAboveVttRolls(addedRolls);
      }
      if (this.store.settings.autoSyncPartySheets && discoveredParty.length > 0) {
        for (const pc of discoveredParty) {
          if (this.store.isCharacterExcluded(pc.id, pc.name)) continue;
          if (pc.id && !this.syncedCharacterIds.has(String(pc.id))) {
            this.syncedCharacterIds.add(String(pc.id));
            this.syncCharacterById(pc.id, true, false).catch(() => {});
          }
        }
      }
    }

    syncRollContextToAboveVtt() {
      const st = this.store?.state;
      if (!st) return;
      const myChar =
        st.party.find((p) => String(p.id) === String(st.myCharacterId)) || st.party[0] || null;
      const hash = JSON.stringify({
        myId: myChar?.id || "",
        insp: myChar?.inspiration,
        conds: myChar?.conditions,
        partyIds: (st.party || []).map((p) => `${p.id}:${p.level}:${p.lastSyncedAt || 0}`)
      });
      if (hash === this.lastRollSyncHash) return;
      this.lastRollSyncHash = hash;

      if (this.isExtensionContext()) {
        chrome.runtime
          .sendMessage({ type: "SYNC_ROLL_CONTEXT", myChar, party: st.party })
          .catch(() => {});
      }
      if (this.remoteWindow && !this.remoteWindow.closed) {
        try {
          this.remoteWindow.postMessage(
            { source: "dnd-copilot-dashboard", type: "SYNC_ROLL_CONTEXT", myChar, party: st.party },
            "*"
          );
        } catch (_) {}
      } else if (this.tabChannel && this.hasLivePeerBridge()) {
        this.#postTabMessage({ type: "RELAY_ROLL_CONTEXT", myChar, party: st.party });
      }
    }

    broadcastRollCoachToast(title, sayScript) {
      if (this.isExtensionContext()) {
        chrome.runtime
          .sendMessage({ type: "SHOW_ROLL_COACH_ON_TABS", title, sayScript })
          .catch(() => {});
      }
      if (this.remoteWindow && !this.remoteWindow.closed) {
        try {
          this.remoteWindow.postMessage(
            { source: "dnd-copilot-dashboard", type: "SHOW_ROLL_COACH", title, sayScript },
            "*"
          );
        } catch (_) {}
      } else if (this.tabChannel && this.hasLivePeerBridge()) {
        this.#postTabMessage({ type: "RELAY_ROLL_COACH", title, sayScript });
      }
    }

    async requestAboveVttSync() {
      if (this.isExtensionContext()) {
        try {
          const resp = await chrome.runtime.sendMessage({ type: "REQUEST_ABOVEVTT_SYNC" });
          if (resp?.snapshot) {
            await this.#handleIncomingSnapshot(resp.snapshot, "extension");
            return true;
          }
        } catch (_) {}
      }

      if (this.remoteWindow) {
        try {
          this.remoteWindow.postMessage(
            { source: "dnd-copilot-dashboard", type: "REQUEST_SNAPSHOT" },
            "*"
          );
          return true;
        } catch (_) {}
      }
      if (this.tabChannel && this.hasLivePeerBridge()) {
        this.#postTabMessage({ type: "RELAY_REQUEST_SNAPSHOT" });
        return true;
      }
      return false;
    }

    extractCharacterId(inputStr) {
      const clean = String(inputStr || "").trim();
      const urlMatch = clean.match(/characters\/(\d{4,12})/i);
      if (urlMatch) return urlMatch[1];
      const digitsOnly = clean.match(/^(\d{4,12})$/);
      return digitsOnly ? digitsOnly[1] : null;
    }

    async syncCharacterById(idOrUrl, silent = false, manualAdd = false, forceRemote = false) {
      const charId = this.extractCharacterId(idOrUrl);
      if (!charId) {
        throw new Error("Enter a valid D&D Beyond character URL or numeric ID (e.g. 98765432).");
      }

      let rawJson = null;

      // 1. Extension authenticated/background fetch
      if (this.isExtensionContext()) {
        const resp = await chrome.runtime.sendMessage({
          type: "FETCH_DDB_CHARACTER",
          characterId: charId
        });
        if (resp?.ok && resp.json) {
          rawJson = resp.json;
        } else if (!this.remoteWindow) {
          throw new Error(resp?.error || `Could not fetch character ${charId}`);
        }
      }

      // 2. Bookmarklet cross-window authenticated fetch (works on locked-down work Macs!)
      if (!rawJson && this.remoteWindow) {
        try {
          rawJson = await this.#fetchViaBookmarkletBridge(charId);
        } catch (_) {
          rawJson = null;
        }
      }

      // 2a. Peer-tab BroadcastChannel relay (when another Dashboard tab holds the AboveVTT window handle)
      if (!rawJson && this.tabChannel && this.hasLivePeerBridge()) {
        try {
          rawJson = await this.#fetchViaPeerRelayBridge(charId);
        } catch (_) {
          rawJson = null;
        }
      }

      // 2b. Local proxy fallback when running via start-windows.bat / start-mac.command (avoids CORS on public DDB sheets)
      if (!rawJson && this.isLocalServerContext()) {
        try {
          const proxyResp = await fetch(`/api/ddb-character/${charId}?_t=${Date.now()}`, {
            cache: "no-store",
            headers: { Accept: "application/json" }
          });
          if (proxyResp.ok) {
            rawJson = await proxyResp.json();
          }
        } catch (_) {
          rawJson = null;
        }
      }

      // 3. Direct browser fetch (works if CORS permits or via local proxy)
      if (!rawJson) {
        const url = `https://character-service.dndbeyond.com/character/v5/character/${charId}?includeCustomItems=true&_t=${Date.now()}`;
        try {
          const directResp = await fetch(url, {
            cache: "no-store",
            headers: { Accept: "application/json" }
          });
          if (directResp.ok) {
            rawJson = await directResp.json();
          } else {
            throw new Error(`HTTP ${directResp.status}`);
          }
        } catch (err) {
          throw new Error(
            `Browser blocked direct D&D Beyond fetch (${err.message}). Click the 1-Click Bookmarklet on your D&D Beyond tab (or keep a logged-in D&D Beyond tab open)!`
          );
        }
      }

      const parsed = global.DnDCopilot.DDBParser.parseCharacterJson(rawJson);
      if (!manualAdd && this.store.isCharacterExcluded(parsed.id, parsed.name)) {
        return null;
      }
      this.store.upsertCharacter(parsed, { manualAdd, forceRemote });
      if (
        String(parsed.id) === "141442264" &&
        (!this.store.state.myCharacterId || String(this.store.state.myCharacterId).startsWith("demo-"))
      ) {
        this.store.setMyCharacter("141442264");
      }
      if (!silent) {
        this.onToast(`Synced ${parsed.name} (${parsed.classSummary})!`);
      }
      return parsed;
    }

    async refreshAllPartySheets(silent = true, forceRemote = false) {
      await this.requestAboveVttSync().catch(() => false);

      const seenIds = new Set();
      const ids = [];
      for (const p of this.store.state.party || []) {
        if (String(p?.id || "").startsWith("demo-")) continue;
        const cid = this.extractCharacterId(p.sheetUrl) || this.extractCharacterId(p.id);
        if (cid && !seenIds.has(cid)) {
          seenIds.add(cid);
          ids.push(cid);
        }
      }

      const activeGroup = this.store.getActivePartyGroupName?.() || this.store.partyGroups?.activeGroupName;
      if (ids.length === 0 && activeGroup === "B.U.G.S.") {
        for (const r of this.store.defaultBugsRoster || []) {
          if (this.store.isCharacterExcluded?.(r.id, r.name)) continue;
          if (r.id && !seenIds.has(r.id)) {
            seenIds.add(r.id);
            ids.push(r.id);
          }
        }
      }

      if (ids.length === 0) {
        if (!silent) {
          this.onToast(
            "No D&D Beyond character links found on your party cards — click + Hero or 🔗 Link on a character first."
          );
        }
        return { updated: 0, total: 0, error: "No character IDs" };
      }

      let updated = 0;
      let lastError = "";
      for (const id of ids) {
        try {
          const res = await this.syncCharacterById(id, true, false, forceRemote);
          if (res) updated += 1;
        } catch (err) {
          lastError = err?.message || String(err);
        }
      }

      if (!silent) {
        if (updated > 0 && updated === ids.length) {
          this.onToast(`Updated ${updated}/${ids.length} character sheet(s) from D&D Beyond!`);
        } else if (updated > 0 && updated < ids.length) {
          const privateCount = ids.length - updated;
          this.onToast(
            `Updated ${updated}/${ids.length} public sheet(s) from D&D Beyond! (${privateCount} private sheet(s) need the Extension or Bookmarklet)`
          );
        } else if (
          !this.isExtensionContext() &&
          (!this.remoteWindow || this.remoteWindow.closed) &&
          !this.hasLivePeerBridge()
        ) {
          this.onToast(
            "To update sheets in web mode, click your ⚔️ Sync AboveVTT bookmarklet on your D&D Beyond tab once!"
          );
        } else {
          this.onToast(
            `Could not refresh sheets: ${
              lastError || "Keep a logged-in D&D Beyond tab open and reload it once."
            }`
          );
        }
      }

      return { updated, total: ids.length, error: lastError };
    }

    #fetchViaBookmarkletBridge(charId) {
      return new Promise((resolve, reject) => {
        const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const timer = setTimeout(() => {
          this.pendingCharRequests.delete(requestId);
          reject(new Error("Timed out waiting for D&D Beyond tab response."));
        }, 7000);

        this.pendingCharRequests.set(requestId, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });

        this.remoteWindow.postMessage(
          {
            source: "dnd-copilot-dashboard",
            type: "FETCH_CHARACTER",
            requestId,
            characterId: charId
          },
          "*"
        );
      });
    }

    #fetchViaPeerRelayBridge(charId) {
      return new Promise((resolve, reject) => {
        if (!this.tabChannel) {
          reject(new Error("Tab relay channel unavailable."));
          return;
        }
        const requestId = `preq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const timer = setTimeout(() => {
          this.peerPendingCharRequests.delete(requestId);
          reject(new Error("Timed out waiting for peer tab D&D Beyond response."));
        }, 7000);

        this.peerPendingCharRequests.set(requestId, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });

        this.#postTabMessage({
          type: "RELAY_FETCH_CHARACTER",
          requestId,
          characterId: charId
        });
      });
    }

    /**
     * Mode 3 Fallback: Share AboveVTT Chrome Tab visually via getDisplayMedia (zero extension & zero bookmarklet).
     */
    async startTabScreenShare() {
      if (this.tabShareStream) {
        this.stopTabScreenShare();
        return false;
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 1 },
        audio: false
      });
      this.tabShareStream = stream;
      this.store.state.bridgeStatus = {
        mode: "tab-share",
        connectedPage: "Shared Chrome Tab (Visual Sync)",
        isAboveVttActive: true,
        lastHeartbeat: Date.now()
      };
      this.store.save();

      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        this.stopTabScreenShare();
      });

      await this.captureTabFrameNow();
      return true;
    }

    stopTabScreenShare() {
      if (this.tabShareTimer) {
        clearInterval(this.tabShareTimer);
        this.tabShareTimer = null;
      }
      if (this.tabShareStream) {
        this.tabShareStream.getTracks().forEach((t) => t.stop());
        this.tabShareStream = null;
      }
      if (this.store.state.bridgeStatus.mode === "tab-share") {
        this.store.state.bridgeStatus.mode = "disconnected";
        this.store.save();
      }
    }

    async captureTabFrameNow() {
      if (!this.tabShareStream) {
        throw new Error("Share your AboveVTT tab first.");
      }
      const video = document.createElement("video");
      video.srcObject = this.tabShareStream;
      video.muted = true;
      await video.play();

      const maxW = 1280;
      const scale = Math.min(1, maxW / Math.max(1, video.videoWidth));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      video.pause();
      video.srcObject = null;

      const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
      const base64 = dataUrl.split(",")[1];
      const parsed = await global.DnDCopilot.GeminiClient.analyzeTabScreenshot(base64, this.store);

      const snapshot = {
        pageTitle: "Shared AboveVTT Tab",
        isAboveVttActive: true,
        partyCharacters: [],
        combat: {
          inCombat: Boolean(parsed.inCombat),
          round: parsed.round || this.store.state.combat.round || 1,
          combatants: (parsed.visibleEnemies || []).map((e, i) => ({
            tokenId: `vis-enemy-${e.name.toLowerCase().replace(/\W+/g, "-") || i}`,
            name: e.name,
            isNameRevealed: true,
            isPlayer: false,
            isCurrentTurn: Boolean(e.isCurrentTurn),
            initiative: null,
            conditions: e.isBloodied ? ["Bloodied"] : [],
            isBloodied: Boolean(e.isBloodied),
            visibleHealthPercent: null
          }))
        },
        recentLog: (parsed.visibleRolls || []).map((r) => ({
          fingerprint: `vis-roll-${r.actor}-${r.action}-${r.total}`,
          timestamp: Date.now(),
          actor: r.actor,
          action: r.action,
          kind: (r.kind || "roll").toLowerCase(),
          total: r.total,
          formula: "",
          isCrit: false,
          isFumble: false,
          rawText: `${r.actor} rolled ${r.action}: ${r.total}`
        }))
      };

      await this.#handleIncomingSnapshot(snapshot, "tab-share");
      this.onToast("Synced visible rolls & enemies from shared AboveVTT tab!");
    }

    /**
     * Generates a self-contained, player-fair Bookmarklet URL that links any D&D Beyond / AboveVTT tab
     * to this Dashboard URL without requiring Chrome Extension permissions!
     */
    buildBookmarkletCode(dashboardUrl) {
      let targetUrl = String(dashboardUrl || window.location.href || "").split("#")[0];
      try {
        const parsedUrl = new URL(targetUrl);
        parsedUrl.searchParams.delete("bridge_relay");
        targetUrl = parsedUrl.toString();
      } catch (_) {
        targetUrl = targetUrl.replace(/[?&]bridge_relay=1\b/g, "").replace(/\?$/, "");
      }
      const script = `(function(){
        var DASH=${JSON.stringify(targetUrl)};
        var win=window.__dndCopilotWin;
        if(!win||win.closed){
          win=window.open('','dnd_copilot_dashboard');
          var needNav=false;
          try{needNav=!win||!win.location||win.location.href==='about:blank'||win.location.href==='';}catch(_){needNav=false;}
          var dest=DASH+(DASH.indexOf('?')>=0?'&':'?')+'bridge_relay=1';
          if(!win){win=window.open(dest,'dnd_copilot_dashboard');}
          else if(needNav){win.location.href=dest;}
          window.__dndCopilotWin=win;
        }
        try{if(win&&win.focus)win.focus();}catch(_){}
        function vis(el){if(!el)return false;var s=getComputedStyle(el);return s.display!=='none'&&s.visibility!=='hidden'&&parseFloat(s.opacity||'1')>0;}
        function cid(s){var m=String(s||'').match(/characters\\/(\\d{4,12})/i)||String(s||'').match(/(?:^|\\/)(\\d{6,12})(?:$|[/?#])/);return m?m[1]:null;}
        function snap(){
          var pcs=[];var seen={};
          document.querySelectorAll('.player-card[data-player-id],a[href*="/characters/"],#combat_area tr[data-target*="/characters/"]').forEach(function(el){
            var ref=el.getAttribute('data-player-id')||el.getAttribute('href')||el.getAttribute('data-target')||'';
            var id=cid(ref);if(!id||seen[id])return;seen[id]=1;
            var nm=(el.getAttribute('data-name')||(el.querySelector&&el.querySelector('.player-name')?.textContent)||el.textContent||'').trim().slice(0,40);
            pcs.push({id:id,name:nm||('Hero '+id)});
          });
          var rows=document.querySelectorAll('#combat_area tr.CTToken,#combat_area tr[data-target]');
          var combs=[];var u=0;
          rows.forEach(function(r){
            if(r.getAttribute('ishidden')==='true'||!vis(r))return;
            var img=r.querySelector('img,video');if(img&&getComputedStyle(img).opacity==='0.5')return;
            var tid=r.getAttribute('data-target')||'';if(!tid)return;
            var isP=tid.indexOf('/profile')>=0||tid.indexOf('/characters/')>=0||!!cid(tid);
            var nm=(r.getAttribute('data-name')||'').trim();var rev=!!nm;
            if(!nm){u++;nm=isP?('Ally #'+u):('Unidentified Foe #'+u);}
            var conds=[];r.querySelectorAll('.conditions [id]').forEach(function(c){conds.push(c.id);});
            var initEl=r.querySelector('input.init');
            combs.push({tokenId:tid,name:nm,isNameRevealed:rev,isPlayer:isP,isCurrentTurn:r.getAttribute('data-current')==='1',initiative:initEl&&vis(initEl)?parseFloat(initEl.value)||null:null,conditions:conds,isBloodied:conds.some(function(x){return /bloodied/i.test(x);}),visibleHealthPercent:null});
          });
          var logs=[];
          document.querySelectorAll('.ct-game-log-pane li,[class*="styles_gameLogPane"] li,[class*="GameLog"] li').forEach(function(li){
            if(!vis(li))return;
            var tx=(li.innerText||'').replace(/\\s+/g,' ').trim();if(!tx)return;
            var totEl=li.querySelector('[class*="total"],.dice_result__total-result,[class*="resultTotal"]');
            var tot=totEl?parseInt(totEl.textContent.replace(/[^\\d-]/g,''),10):null;
            var act=(li.querySelector('[class*="sender"],[class*="characterName"],strong,b')?.textContent||'Table').trim();
            var rn=(li.querySelector('[class*="action"],[class*="rollName"],.dice_result__info__title')?.textContent||'Roll').trim();
            var low=(rn+' '+tx).toLowerCase();
            var kind=tot===null?'chat':/heal/.test(low)?'heal':/damage/.test(low)?'damage':/to hit|attack/.test(low)?'attack':/save|saving/.test(low)?'save':'check';
            logs.push({fingerprint:act+'|'+rn+'|'+tot+'|'+tx.slice(0,90),timestamp:Date.now(),actor:act,action:rn,kind:kind,total:isFinite(tot)?tot:null,rawText:tx.slice(0,220)});
          });
          var rnEl=document.getElementById('round_number');
          return {pageTitle:document.title,pageUrl:location.href,isAboveVttActive:!!(document.getElementById('combat_tracker')||document.getElementById('tokens')),partyCharacters:pcs,combat:{inCombat:combs.length>0,round:rnEl?parseInt(rnEl.value,10)||1:1,combatants:combs},recentLog:logs.slice(-35)};
        }
        function send(t,p){if(win&&!win.closed)win.postMessage({source:'dnd-copilot-bookmarklet',type:t,payload:p},'*');}
        if(!window.__dndCopilotHooked){
          window.__dndCopilotHooked=true;
          window.addEventListener('message',async function(ev){
            var d=ev.data;if(!d||d.source!=='dnd-copilot-dashboard')return;
            if(ev.source)win=ev.source;
            if(d.type==='DASHBOARD_READY'||d.type==='REQUEST_SNAPSHOT'){send('ABOVEVTT_SNAPSHOT',snap());}
            if(d.type==='SHOW_ROLL_COACH'){
              var card=document.getElementById('dnd-copilot-bm-coach');
              if(!card){card=document.createElement('div');card.id='dnd-copilot-bm-coach';card.style.cssText='position:fixed;bottom:52px;right:14px;z-index:2147483647;max-width:380px;background:#171d2b;color:#f3f6fc;border:1.5px solid #f0c46c;border-radius:10px;padding:12px 14px;font:14px/1.45 system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.7);';document.body.appendChild(card);}
              card.textContent='';
              var hd=document.createElement('div');hd.style.cssText='font-weight:700;color:#f0c46c;margin-bottom:4px;display:flex;justify-content:space-between;gap:8px;';
              var sp=document.createElement('span');sp.textContent='🎲 '+(d.title||'Full Potential');
              var xb=document.createElement('button');xb.textContent='✕';xb.style.cssText='background:none;border:none;color:#cbd5e8;cursor:pointer;font-size:15px;';xb.onclick=function(){card.remove();};
              hd.appendChild(sp);hd.appendChild(xb);
              var bd=document.createElement('div');bd.textContent=d.sayScript||'';
              card.appendChild(hd);card.appendChild(bd);
            }
            if(d.type==='EXECUTE_VTT_ROLL_BATCH'&&Array.isArray(d.commands)){
              var chatIn=document.getElementById('chat-text');
              if(!chatIn){var lgBtn=document.getElementById('switch_gamelog');if(lgBtn){lgBtn.click();await new Promise(function(r){setTimeout(r,250);});chatIn=document.getElementById('chat-text');}}
              if(chatIn){
                var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
                for(var ci=0;ci<d.commands.length;ci++){
                  var cm=d.commands[ci];if(!cm||!cm.preview)continue;
                  if(setter&&setter.set){setter.set.call(chatIn,cm.preview);}else{chatIn.value=cm.preview;}
                  chatIn.dispatchEvent(new Event('input',{bubbles:true}));
                  chatIn.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));
                  if(ci<d.commands.length-1){await new Promise(function(r){setTimeout(r,350);});}
                }
                setTimeout(function(){send('ABOVEVTT_SNAPSHOT',snap());},900);
              }
            }
            if(d.type==='FETCH_CHARACTER'){
              try{
                var tokRes=await fetch('https://auth-service.dndbeyond.com/v1/cobalt-token',{method:'POST',credentials:'include'}).catch(function(){return null;});
                var tok=tokRes&&tokRes.ok?(await tokRes.json()).token:null;
                var hdrs={Accept:'application/json'};if(tok)hdrs.Authorization='Bearer '+tok;
                var r=await fetch('https://character-service.dndbeyond.com/character/v5/character/'+d.characterId+'?includeCustomItems=true&_t='+Date.now(),{headers:hdrs,cache:'no-store'});
                var j=await r.json();
                win.postMessage({source:'dnd-copilot-bookmarklet',type:'CHARACTER_JSON_RESPONSE',requestId:d.requestId,ok:r.ok,json:j},'*');
              }catch(e){
                win.postMessage({source:'dnd-copilot-bookmarklet',type:'CHARACTER_JSON_RESPONSE',requestId:d.requestId,ok:false,error:String(e)},'*');
              }
            }
          });
          setInterval(function(){send('ABOVEVTT_SNAPSHOT',snap());},2500);
          var badge=document.createElement('div');
          badge.textContent='⚔️ Copilot Linked';
          badge.style.cssText='position:fixed;bottom:10px;left:10px;z-index:999999;background:#131826;color:#f3c969;border:1px solid #d9a441;padding:4px 10px;border-radius:999px;font:600 12px system-ui;pointer-events:none;box-shadow:0 4px 12px rgba(0,0,0,.5);';
          document.body.appendChild(badge);
        }
        send('BOOKMARKLET_HELLO',snap());
        setTimeout(function(){send('BOOKMARKLET_HELLO',snap());},700);
      })();`;

      return "javascript:" + encodeURIComponent(script.replace(/\s+/g, " ").trim());
    }
  }

  global.DnDCopilot = global.DnDCopilot || {};
  global.DnDCopilot.AboveVttBridgeHost = AboveVttBridgeHost;
})(window);
