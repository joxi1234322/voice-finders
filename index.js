(function () {
  "use strict";

  const { metro, plugin, commands, logger } = vendetta;

  const MAX_USERS = 3000;      // max users kept in saved history
  const SAVE_DELAY = 15000;    // save to storage at most every 15s
  const MAX_LISTED = 25;       // max members printed in the reply

  let VoiceStateStore, UserStore, ChannelStore, GuildStore, GuildMemberStore;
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
... (255 lines left)
