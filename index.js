(function () {
  "use strict";

  const { metro, plugin, commands, logger } = vendetta;

  const MAX_USERS = 3000;      // max users kept in saved history
  const SAVE_DELAY = 15000;    // save to storage at most every 15s
  const MAX_LISTED = 25;       // max members printed in the reply

  let VoiceStateStore, UserStore, ChannelStore, GuildStore, GuildMemberStore, UserProfileStore;
  let FluxDispatcher, messageUtil;
  let memory = {};             // { userId: { current, last, touched } }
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

  /* ---------- history tracking ---------- */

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

  // Reconcile one user's record with what the store says right now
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

  /* ---------- report ---------- */

  // Servers you share with the user (only what the app has loaded)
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

  function roomBlock(room) {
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
    const state = findState(userId);
    const rec = syncUser(userId, state);
    const nameGuild = state ? state.guildId : (rec.last && rec.last.guildId);
    const lines = [
      "🔎 **Voice Finder** — " + userName(userId, nameGuild) + " (`" + userId + "`)",
      ""
    ];

    if (!state) {
      lines.push("User is not in any voice channel you can see.");
      if (rec.last && rec.last.leftAt) {
        lines.push("⬅️ **Left voice:** " + fmtTime(rec.last.leftAt) + " (" + ago(rec.last.leftAt) + ")" +
          " — " + rec.last.channelName + " (" + rec.last.guildName + ")");
      } else {
        lines.push("No leave time recorded: the plugin has not seen this user in voice yet.");
      }
    } else {
      const info = channelInfo(state.channelId, state.guildId);
      const cur = Object.assign({}, info, {
        joinedAt: rec.current && rec.current.joinedAt,
        approx: rec.current && rec.current.approx
      });
      roomBlock(cur).forEach(function (l) { lines.push(l); });
      lines.push("");

      const members = channelStates(state.channelId);
      members.sort(function (a, b) {
        return (a.userId === userId ? -1 : 0) - (b.userId === userId ? -1 : 0);
      });
      lines.push("👥 **In this channel (" + members.length + "):**");
      members.slice(0, MAX_LISTED).forEach(function (m) {
        const mark = m.userId === userId ? "👉 " : "• ";
        lines.push(mark + userName(m.userId, state.guildId) + " — " + flagsText(m));
      });
      if (members.length > MAX_LISTED) {
        lines.push("…and " + (members.length - MAX_LISTED) + " more");
      }
    }

    const mutual = mutualServers(userId);
    lines.push("");
    if (mutual.length) {
      const names = mutual.slice(0, 15).map(function (m) { return m.name; }).join("، ");
      lines.push("🤝 **Mutual servers (" + mutual.length + "):** " + names +
        (mutual.length > 15 ? " …" : ""));
    } else {
      lines.push("🤝 **Mutual servers:** none found (open his profile once, then run /find again).");
    }

    lines.push("");
    lines.push("🕑 **Last voice room:**");
    if (rec.last) {
      roomBlock(rec.last).forEach(function (l) { lines.push(l); });
    } else {
      lines.push("Nothing recorded yet (the plugin only knows what it has seen since install).");
    }
    return lines.join("\n");
  }

  function reply(ctx, text) {
    const channelId = ctx && ctx.channel && ctx.channel.id;
    if (messageUtil && channelId) {
      // Local-only bot message: only you can see it
      messageUtil.sendBotMessage(channelId, text);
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
    try {
      reply(ctx, buildReport(raw));
    } catch (e) {
      logger.error("[VoiceFinder] /find failed", e);
      reply(ctx, "❌ Voice Finder error: " + (e && e.message ? e.message : e));
    }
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
