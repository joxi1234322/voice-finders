(function () {
  "use strict";

  const { metro, plugin, commands, logger } = vendetta;

  const API_BASE = "https://lynel.space/api"; // your website API
  const SITE_TIMEOUT = 9000;   // ms to wait for the website before falling back to the app
  const MAX_USERS = 3000;      // max users kept in saved local history
  const SAVE_DELAY = 15000;    // save to storage at most every 15s
  const MAX_LISTED = 25;       // max members printed per room
  const MSG_LIMIT = 1900;      // split long replies into several local messages

  let VoiceStateStore, UserStore, ChannelStore, GuildStore, GuildMemberStore, UserProfileStore;
  let FluxDispatcher, messageUtil;
  let memory = {};             // { userId: { current, last, touched } }  (local fallback history)
  let unregisterCmd = null;
  let saveTimer = null;

  /* ---------- helpers ---------- */

  function findStore(name) {
    try { return metro.findByStoreName(name); } catch (e) { return null; }
  }

  function loadMemory() {
    try {
      const saved = plugin.storage.history;
      memory = saved ? JSON.parse(JSON.stringify(saved)) : {};
    } catch (e) {
      memory = {};
    }
  }

  function saveNow() {
    try {
      const ids = Object.keys(memory);
      if (ids.length > MAX_USERS) {
        ids.sort(function (a, b) {
          return (memory[a].touched || 0) - (memory[b].touched || 0);
        });
        ids.slice(0, ids.length - MAX_USERS).forEach(function (id) { delete memory[id]; });
      }
      plugin.storage.history = JSON.parse(JSON.stringify(memory));
    } catch (e) {
      logger.error("[VoiceFinder] save failed", e);
    }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      saveNow();
    }, SAVE_DELAY);
  }

  function allStates() {
    try { return VoiceStateStore.getAllVoiceStates() || {}; } catch (e) { return {}; }
  }

  function findState(userId) {
    try {
      const s = VoiceStateStore.getVoiceStateForUser(userId);
      if (s && s.channelId) return s;
    } catch (e) {}
    const all = allStates();
    for (const g in all) {
      const s = all[g] && all[g][userId];
      if (s && s.channelId) return s;
    }
    return null;
  }

  function channelStates(channelId) {
    const out = [];
    const all = allStates();
    for (const g in all) {
      const bucket = all[g] || {};
      for (const uid in bucket) {
        const s = bucket[uid];
        if (s && s.channelId === channelId) out.push(Object.assign({}, s, { userId: uid }));
      }
    }
    return out;
  }

  function userName(userId, guildId) {
    let nick = null;
    try {
      if (guildId && GuildMemberStore) nick = GuildMemberStore.getNick(guildId, userId);
    } catch (e) {}
    let u = null;
    try { u = UserStore.getUser(userId); } catch (e) {}
    return nick || (u && (u.globalName || u.username)) || userId;
  }

  function channelInfo(channelId, guildId) {
    let ch = null, g = null;
    try { ch = ChannelStore.getChannel(channelId); } catch (e) {}
    try { if (guildId) g = GuildStore.getGuild(guildId); } catch (e) {}
    return {
      channelId: channelId,
      guildId: guildId || null,
      channelName: ch && ch.name ? ch.name : "Direct call",
      guildName: g ? g.name : (guildId ? "Unknown server" : "Direct Messages")
    };
  }

  function joinLink(guildId, channelId) {
    return "https://discord.com/channels/" + (guildId || "@me") + "/" + channelId;
  }

  function fmtTime(ts) {
    try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts); }
  }

  function fmtDate(ts) {
    try { return new Date(ts).toLocaleDateString(); } catch (e) { return String(ts); }
  }

  function ago(ts) {
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return s + " sec ago";
    const m = Math.floor(s / 60);
    if (m < 60) return m + " min ago";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h " + (m % 60) + "m ago";
    const d = Math.floor(h / 24);
    return d + "d " + (h % 24) + "h ago";
  }

  function duration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + " min";
    return s + " sec";
  }

  function flagsText(s) {
    const f = [];
    if (s.selfMute) f.push("🔇 Muted");
    if (s.mute) f.push("🔇 Server muted");
    if (s.selfDeaf) f.push("🎧 Deafened");
    if (s.deaf) f.push("🎧 Server deafened");
    if (s.selfStream) f.push("📺 Streaming");
    if (s.selfVideo) f.push("📷 Camera on");
    return f.length ? f.join(" · ") : "🟢 Normal";
  }

  /* ---------- local history tracking (fallback when the website has nothing) ---------- */

  function recordJoin(rec, channelId, guildId, ts, approx) {
    rec.current = Object.assign(channelInfo(channelId, guildId), {
      joinedAt: ts,
      approx: !!approx
    });
  }

  function recordLeave(rec, ts, approx) {
    if (!rec.current) return;
    rec.last = Object.assign({}, rec.current, { leftAt: ts, approxLeave: !!approx });
    rec.current = null;
  }

  function onVoiceStateUpdates(payload) {
    const list = (payload && payload.voiceStates) || [];
    const now = Date.now();
    let changed = false;
    list.forEach(function (vs) {
      if (!vs || !vs.userId) return;
      const newCh = vs.channelId || null;
      const rec = memory[vs.userId] || (memory[vs.userId] = {});
      const curCh = rec.current ? rec.current.channelId : null;
      if (curCh === newCh) return; // only mute/deafen/etc. changed
      recordLeave(rec, now, false);
      if (newCh) recordJoin(rec, newCh, vs.guildId, now, false);
      rec.touched = now;
      changed = true;
    });
    if (changed) scheduleSave();
  }

  function seedFromStore() {
    const now = Date.now();
    const all = allStates();
    for (const g in all) {
      const bucket = all[g] || {};
      for (const uid in bucket) {
        const s = bucket[uid];
        if (!s || !s.channelId) continue;
        const rec = memory[uid] || (memory[uid] = {});
        if (rec.current && rec.current.channelId === s.channelId) continue;
        recordLeave(rec, now, true);
        recordJoin(rec, s.channelId, s.guildId, now, true);
        rec.touched = now;
      }
    }
    scheduleSave();
  }

  // Reconcile one user's record with what the app's store says right now
  function syncUser(userId, state) {
    const now = Date.now();
    const rec = memory[userId] || (memory[userId] = {});
    const curCh = rec.current ? rec.current.channelId : null;
    const newCh = state ? state.channelId : null;
    if (curCh === newCh) return rec;
    recordLeave(rec, now, true);
    if (newCh) recordJoin(rec, newCh, state.guildId, now, true);
    rec.touched = now;
    scheduleSave();
    return rec;
  }

  // Servers you share with the user according to the app (fallback only)
  function mutualServers(userId) {
    const found = {};
    try {
      const guilds = GuildStore.getGuilds() || {};
      for (const gid in guilds) {
        try {
          if (GuildMemberStore.isMember(gid, userId)) found[gid] = guilds[gid].name || gid;
        } catch (e) {}
      }
    } catch (e) {}
    try {
      const list = UserProfileStore && UserProfileStore.getMutualGuilds
        ? UserProfileStore.getMutualGuilds(userId) : null;
      (list || []).forEach(function (m) {
        const g = (m && m.guild) || m || {};
        const gid = g.id || (m && m.guildId);
        if (!gid || found[gid]) return;
        let name = g.name;
        if (!name) { try { name = GuildStore.getGuild(gid).name; } catch (e) {} }
        found[gid] = name || gid;
      });
    } catch (e) {}
    return Object.keys(found).map(function (id) { return { id: id, name: found[id] }; });
  }

  /* ---------- website (lynel.space) layer ---------- */

  // Never rejects: always resolves { ok, json } or { ok:false, error }
  function safeFetch(url) {
    return new Promise(function (resolve) {
      let done = false;
      function finish(r) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      }
      const timer = setTimeout(function () {
        finish({ ok: false, error: "timeout" });
      }, SITE_TIMEOUT);
      try {
        fetch(url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (json) { finish({ ok: true, json: json }); })
          .catch(function (e) { finish({ ok: false, error: e && e.message ? e.message : String(e) }); });
      } catch (e) {
        finish({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    });
  }

  // Website member -> same shape the app uses, so flagsText() works for both
  function siteMember(m) {
    return {
      userId: m.id,
      name: m.nickname || m.displayName || m.username || m.id,
      selfMute: !!m.selfMute,
      selfDeaf: !!m.selfDeaf,
      mute: !!m.serverMute,
      deaf: !!m.serverDeaf,
      selfStream: !!(m.stream || m.streaming),
      selfVideo: !!m.video
    };
  }

  // /api/get-info?userId=...
  function parseSite(json) {
    if (!json || !json.success || !json.data) return null;
    const d = json.data;
    const out = {
      user: d.userInfo || null,
      mutual: d.mutualServers || [],
      privileged: d.privilegedRoles || [],
      voice: null
    };
    for (let i = 0; i < out.mutual.length; i++) {
      const s = out.mutual[i];
      const vs = s && s.member && s.member.voiceState;
      if (vs && vs.channel) {
        out.voice = {
          source: "site",
          guildId: s.guildId,
          guildName: s.guildName || "Unknown server",
          channelId: vs.channel.id,
          channelName: vs.channel.name || "Unknown channel",
          members: (vs.members || []).map(siteMember)
        };
        break;
      }
    }
    return out;
  }

  // /api/voice-history/<id>  (data is null when the site has nothing for this user)
  function parseHistory(json) {
    if (!json || !json.success || !json.data) return null;
    const d = json.data;
    return {
      source: "site",
      guildId: d.guildId,
      guildName: d.guildName || "Unknown server",
      channelId: d.channel && d.channel.id,
      channelName: (d.channel && d.channel.name) || "Unknown channel",
      recordedAt: d.recordedAt,
      members: (d.members || []).map(siteMember)
    };
  }

  function localRoom(state, rec) {
    const info = channelInfo(state.channelId, state.guildId);
    return {
      source: "app",
      guildId: state.guildId,
      guildName: info.guildName,
      channelId: state.channelId,
      channelName: info.channelName,
      members: channelStates(state.channelId).map(function (m) {
        return {
          userId: m.userId,
          name: userName(m.userId, state.guildId),
          selfMute: m.selfMute,
          selfDeaf: m.selfDeaf,
          mute: m.mute,
          deaf: m.deaf,
          selfStream: m.selfStream,
          selfVideo: m.selfVideo
        };
      })
    };
  }

  /* ---------- report ---------- */

  function pushMembers(lines, label, members, userId) {
    if (!members || !members.length) return;
    const sorted = members.slice().sort(function (a, b) {
      return Number(b.userId === userId) - Number(a.userId === userId);
    });
    lines.push("👥 **" + label + " (" + sorted.length + "):**");
    sorted.slice(0, MAX_LISTED).forEach(function (m) {
      const mark = m.userId === userId ? "👉 " : "• ";
      lines.push(mark + m.name + " — " + flagsText(m));
    });
    if (sorted.length > MAX_LISTED) {
      lines.push("…and " + (sorted.length - MAX_LISTED) + " more");
    }
  }

  // Local (app) last-room block
  function localRoomBlock(room) {
    const lines = [];
    lines.push("🔊 **Channel:** " + room.channelName);
    lines.push("🏠 **Server:** " + room.guildName);
    if (room.joinedAt) {
      lines.push("➡️ **Joined:** " + fmtTime(room.joinedAt) + (room.approx ? " *(first seen by plugin)*" : ""));
    }
    if (room.leftAt) {
      lines.push("⬅️ **Left:** " + fmtTime(room.leftAt) + " (" + ago(room.leftAt) + ")" +
        (room.approxLeave ? " *(detected later)*" : ""));
      if (room.joinedAt) {
        lines.push("⏱️ **Stayed:** " + duration(room.leftAt - room.joinedAt) +
          ((room.approx || room.approxLeave) ? " *(approx.)*" : ""));
      }
    }
    lines.push("🔗 " + joinLink(room.guildId, room.channelId));
    return lines;
  }

  function buildReport(userId) {
    return Promise.all([
      safeFetch(API_BASE + "/get-info?userId=" + userId),
      safeFetch(API_BASE + "/voice-history/" + userId)
    ]).then(function (res) {
      const infoRes = res[0];
      const histRes = res[1];
      const site = infoRes.ok ? parseSite(infoRes.json) : null;
      const siteHist = histRes.ok ? parseHistory(histRes.json) : null;

      // local fallback data from the app itself
      const localState = findState(userId);
      const rec = syncUser(userId, localState);

      // current room: website first, then the app
      let current = site && site.voice ? site.voice : null;
      if (!current && localState) current = localRoom(localState, rec);
      if (current && rec.current && rec.current.channelId === current.channelId) {
        current.joinedAt = rec.current.joinedAt;
        current.approx = rec.current.approx;
      }

      const u = site && site.user;
      const nameGuild = current ? current.guildId : (rec.last && rec.last.guildId);
      const display = u ? (u.globalName || u.username || userId) : userName(userId, nameGuild);
      const handle = u && u.username ? " (@" + u.username + ")" : "";

      const lines = ["🔎 **Voice Finder** — " + display + handle + " (`" + userId + "`)"];
      if (u && u.createdAt) lines.push("📅 **Account created:** " + fmtDate(u.createdAt));

      if (!infoRes.ok) {
        lines.push("⚠️ lynel.space unreachable (" + infoRes.error + ") — using your app's data.");
      } else if (!site) {
        lines.push("ℹ️ lynel.space has no info for this ID — using your app's data.");
      }
      lines.push("");

      // ---- current voice ----
      if (current) {
        lines.push("🟢 **In voice now** *(" + (current.source === "site" ? "lynel.space" : "your app") + ")*");
        lines.push("🔊 **Channel:** " + current.channelName);
        lines.push("🏠 **Server:** " + current.guildName);
        if (current.joinedAt) {
          lines.push("➡️ **Joined:** " + fmtTime(current.joinedAt) +
            (current.approx ? " *(first seen by plugin)*" : ""));
        }
        lines.push("🔗 " + joinLink(current.guildId, current.channelId));
        lines.push("");
        pushMembers(lines, "In this channel", current.members, userId);
      } else {
        lines.push("⚪ **Not in a voice channel right now.**");
      }

      // ---- mutual servers + privileged roles ----
      lines.push("");
      let mutualNames = [];
      if (site && site.mutual.length) {
        mutualNames = site.mutual.map(function (s) { return s.guildName || s.guildId; });
      } else {
        mutualNames = mutualServers(userId).map(function (m) { return m.name; });
      }
      if (mutualNames.length) {
        lines.push("🤝 **Mutual servers (" + mutualNames.length + "):** " +
          mutualNames.slice(0, 15).join(", ") + (mutualNames.length > 15 ? " …" : ""));
      } else {
        lines.push("🤝 **Mutual servers:** none found.");
      }

      if (site && site.privileged.length) {
        let total = 0;
        site.privileged.forEach(function (g) { total += (g.roles || []).length; });
        lines.push("🛡️ **Privileged roles (" + total + "):**");
        site.privileged.forEach(function (g) {
          const names = (g.roles || []).map(function (r) {
            return "`" + r.name + "`" + (r.isAdmin ? " (Admin)" : "");
          }).join(", ");
          lines.push("• " + (g.guildName || g.guildId) + " — " + names);
        });
      }

      // ---- last voice room: website history, or the app's own record if it is newer ----
      lines.push("");
      lines.push("🕑 **Last voice room:**");
      let useSite = !!siteHist;
      if (siteHist && rec.last && rec.last.leftAt && rec.last.leftAt > (siteHist.recordedAt || 0)) {
        useSite = false;
      }
      if (useSite) {
        if (current && siteHist.channelId === current.channelId) {
          lines.push("Same room as above *(recorded " + ago(siteHist.recordedAt) + ")*.");
        } else {
          lines.push("🔊 **Channel:** " + siteHist.channelName);
          lines.push("🏠 **Server:** " + siteHist.guildName);
          if (siteHist.recordedAt) {
            lines.push("🕒 **Recorded:** " + fmtTime(siteHist.recordedAt) + " (" + ago(siteHist.recordedAt) + ")");
          }
          lines.push("🔗 " + joinLink(siteHist.guildId, siteHist.channelId));
          lines.push("");
          pushMembers(lines, "Who was there", siteHist.members, userId);
        }
      } else if (rec.last) {
        localRoomBlock(rec.last).forEach(function (l) { lines.push(l); });
      } else {
        lines.push("Nothing recorded yet (not on the website and not seen by this plugin).");
      }

      return lines.join("\n");
    });
  }

  /* ---------- sending replies (local only: only you can see them) ---------- */

  function splitMessage(text) {
    const parts = [];
    let cur = "";
    text.split("\n").forEach(function (rawLine) {
      let line = rawLine;
      while (line.length > MSG_LIMIT) {
        if (cur) { parts.push(cur); cur = ""; }
        parts.push(line.slice(0, MSG_LIMIT));
        line = line.slice(MSG_LIMIT);
      }
      if (cur && (cur.length + 1 + line.length) > MSG_LIMIT) {
        parts.push(cur);
        cur = line;
      } else {
        cur = cur ? cur + "\n" + line : line;
      }
    });
    if (cur) parts.push(cur);
    return parts;
  }

  function reply(ctx, text) {
    const channelId = ctx && ctx.channel && ctx.channel.id;
    if (messageUtil && channelId) {
      splitMessage(text).forEach(function (part) {
        messageUtil.sendBotMessage(channelId, part);
      });
      return;
    }
    // Never send publicly by accident; fall back to a toast
    try { vendetta.ui.toasts.showToast("Voice Finder: could not show reply"); } catch (e) {}
  }

  function getArg(args, name) {
    if (Array.isArray(args)) {
      const a = args.find(function (x) { return x && x.name === name; });
      return a ? a.value : undefined;
    }
    return args ? args[name] : undefined;
  }

  /* ---------- plugin lifecycle ---------- */

  function notify(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }

  // Run each setup step on its own so one failure never switches the plugin off
  function step(errors, label, fn) {
    try {
      fn();
    } catch (e) {
      errors.push(label + ": " + (e && e.message ? e.message : e));
      try { logger.error("[VoiceFinder] " + label + " failed", e); } catch (e2) {}
    }
  }

  function executeFind(args, ctx) {
    const raw = String(getArg(args, "user") || "").replace(/\D/g, "");
    if (!/^\d{15,21}$/.test(raw)) {
      reply(ctx, "❌ Please give a valid Discord User ID (numbers only).");
      return;
    }
    notify("Voice Finder: searching…");
    // Not async on purpose: the command returns right away, the reply arrives when ready
    buildReport(raw)
      .then(function (text) { reply(ctx, text); })
      .catch(function (e) {
        logger.error("[VoiceFinder] /find failed", e);
        reply(ctx, "❌ Voice Finder error: " + (e && e.message ? e.message : e));
      });
  }

  return {
    onLoad: function () {
      const errors = [];

      step(errors, "stores", function () {
        VoiceStateStore = findStore("VoiceStateStore");
        UserStore = findStore("UserStore");
        ChannelStore = findStore("ChannelStore");
        GuildStore = findStore("GuildStore");
        GuildMemberStore = findStore("GuildMemberStore");
        UserProfileStore = findStore("UserProfileStore");
        FluxDispatcher = (metro.common && metro.common.FluxDispatcher) ||
          metro.findByProps("subscribe", "dispatch");
        messageUtil = metro.findByProps("sendBotMessage");
        if (!VoiceStateStore) throw new Error("VoiceStateStore not found");
      });

      step(errors, "history", function () { loadMemory(); });
      step(errors, "seed", function () { seedFromStore(); });

      step(errors, "events", function () {
        FluxDispatcher.subscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);
      });

      step(errors, "command", function () {
        unregisterCmd = commands.registerCommand({
          name: "find",
          displayName: "find",
          description: "Find which voice channel a user is in",
          displayDescription: "Find which voice channel a user is in",
          options: [{
            name: "user",
            displayName: "user",
            description: "Discord User ID",
            displayDescription: "Discord User ID",
            required: true,
            type: 3
          }],
          applicationId: "-1",
          inputType: 1,
          type: 1,
          execute: executeFind
        });
      });

      notify(errors.length
        ? "Voice Finder ⚠️ " + errors.join(" | ")
        : "Voice Finder ✅ ready — use /find");
    },

    onUnload: function () {
      try { if (FluxDispatcher) FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates); } catch (e) {}
      try { if (unregisterCmd) unregisterCmd(); } catch (e) {}
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveNow();
    }
  };
})();
