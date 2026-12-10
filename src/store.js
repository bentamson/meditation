const DB_NAME = "meditation-pwa";
const DB_VERSION = 2;
const STORES = ["files", "meta", "sessions", "settings", "playback", "events"];

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      for (const name of STORES) if (!request.result.objectStoreNames.contains(name))
        request.result.createObjectStore(name);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("پایگاه داده باز نشد"));
  });
}

export function defaultSessionSpecs(plan) {
  const steps = plan?.steps || [];
  const ids = steps.map(s => s.id);
  const groups = exercise => steps.filter(s => s.exercise === exercise).map(s => s.id);
  return [
    { kind: "all", name: "همه", stepIds: ids },
    { kind: "anxiety", name: "اضطراب شدید", stepIds: [...groups("prep"), ...groups("box")] },
    { kind: "daily", name: "روزانه (سفر کیهانی)", stepIds: groups("cosmic") }
  ];
}

async function operation(storeName, mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = action(tx.objectStore(storeName));
    tx.oncomplete = () => { db.close(); resolve(request?.result); };
    tx.onerror = tx.onabort = () => { const error = tx.error || request?.error; db.close(); reject(error); };
  });
}

export const store = {
  get: (name, key) => operation(name, "readonly", s => s.get(key)),
  put: (name, key, value) => operation(name, "readwrite", s => s.put(value, key)),
  delete: (name, key) => operation(name, "readwrite", s => s.delete(key)),
  all: name => operation(name, "readonly", s => s.getAll()),
  keys: name => operation(name, "readonly", s => s.getAllKeys()),
  clear: name => operation(name, "readwrite", s => s.clear()),
  async logEvent(entry) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("events", "readwrite"), store = tx.objectStore("events");
      store.put({ ...entry, at: new Date().toISOString() }, `${Date.now()}-${crypto.randomUUID()}`);
      const keys = store.getAllKeys(); keys.onsuccess = () => keys.result.sort().slice(0, Math.max(0, keys.result.length - 300)).forEach(key => store.delete(key));
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = tx.onabort = () => { const error = tx.error; db.close(); reject(error); };
    });
  },
  async readEvents() { return operation("events", "readonly", s => s.getAll()); },

  async installPack(plan, manifest, entries) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["files", "meta"], "readwrite");
      const files = tx.objectStore("files");
      files.clear();
      for (const [name, blob] of entries) files.put(blob, name);
      tx.objectStore("meta").put(plan, "plan");
      tx.objectStore("meta").put(manifest, "manifest");
      tx.oncomplete = async () => {
        db.close();
        try { resolve(await navigator.storage?.persist?.() ?? false); }
        catch { resolve(false); }
      };
      tx.onerror = tx.onabort = () => { const error = tx.error; db.close(); reject(error); };
    });
  },

  async bootstrapSessions(plan) {
    const defaults = defaultSessionSpecs(plan);
    let sessions = await this.all("sessions");
    const created = [];
    for (const spec of defaults) {
      const current = sessions.find(s => s.defaultKind === spec.kind || (!s.defaultKind && s.name === spec.name));
      if (current) {
        const legacyDefaultSteps = spec.stepIds.filter(id => id !== "prep-00");
        const untouchedLegacy = (spec.kind === "all" || spec.kind === "anxiety") &&
          JSON.stringify(current.stepIds || []) === JSON.stringify(legacyDefaultSteps);
        const updated = { ...current, defaultKind: spec.kind, isDefault: true,
          stepIds: !current.stepIds ? spec.stepIds : untouchedLegacy ? spec.stepIds : current.stepIds,
          mode: current.mode || "auto", multiplier: current.multiplier || 1, repeats: current.repeats || {},
          silenceOverrides: current.silenceOverrides || {}, afterEnd: current.afterEnd || "finish",
          endGraceSeconds: current.endGraceSeconds == null || Number(current.endGraceSeconds) === 20 ? 6 : current.endGraceSeconds, freeMinutes: current.freeMinutes ?? 5 };
        if ((spec.kind === "all" || spec.kind === "anxiety") && current.stepIds?.includes("prep-01") && !current.stepIds?.includes("prep-00"))
          updated.stepIds = ["prep-00", ...current.stepIds];
        await this.put("sessions", updated.id, updated);
      } else {
        const item = { id: crypto.randomUUID(), defaultKind: spec.kind, isDefault: true, name: spec.name,
          stepIds: spec.stepIds, mode: "auto", multiplier: 1, repeats: {}, silenceOverrides: {},
          musicGain: null, voiceGain: 1, afterEnd: "finish", endGraceSeconds: 6, freeMinutes: 5 };
        await this.put("sessions", item.id, item); created.push(item);
      }
    }
    sessions = await this.all("sessions");
    for (const item of sessions) if (item.endGraceSeconds == null || Number(item.endGraceSeconds) === 20) {
      const migrated = { ...item, endGraceSeconds: 6 }; await this.put("sessions", migrated.id, migrated);
    }
    sessions = await this.all("sessions");
    if (!(await this.get("meta", "defaultSessionId"))) await this.put("meta", "defaultSessionId", sessions.find(s => s.defaultKind === "all")?.id || created[0]?.id || null);
    await this.put("meta", "sessionsInitialized", true);
    return sessions;
  },

  async exportBackup() {
    return {
      sessions: await this.all("sessions"),
      settings: await this.get("settings", "user") || {},
      defaultSessionId: await this.get("meta", "defaultSessionId") || null
    };
  },
  async importBackup(data) {
    if (!Array.isArray(data?.sessions) || typeof data?.settings !== "object") throw new Error("فایل پشتیبان معتبر نیست");
    await this.clear("sessions");
    for (const session of data.sessions) await this.put("sessions", session.id, session);
    await this.put("settings", "user", data.settings);
    if (data.defaultSessionId) await this.put("meta", "defaultSessionId", data.defaultSessionId);
  }
};

export const DEFAULT_SETTINGS = Object.freeze({
  ignoreNextDuringSpeech: true, debounceMs: 700, vibration: true, wakeLock: true,
  countdownSeconds: 5, autoEndMinutes: 0, endHoldMs: 1500, showProgress: true,
  softBell: false, textSize: 20, doubleTouchBack: true, headphoneSingle: "next",
  musicGain: null, voiceGain: 1, headphoneDebounceMs: 400, autoHomeAfterEnd: true
});

export const DEBUG_SETTINGS = Object.freeze({ endGraceSeconds: 2, countdownSeconds: 0 });

export function canResume(saved) {
  return Boolean(saved && !["ended", "manual_ending", "ending", "closing", "endbell", "free"].includes(saved.state));
}
