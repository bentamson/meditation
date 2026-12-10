export const STATES = Object.freeze([
  "idle", "countdown", "audio", "silence_timed", "silence_wait",
  "paused", "closing", "free", "endbell", "manual_ending", "ending", "ended"
]);

export function validatePlan(plan, availableFiles = null) {
  const errors = [];
  if (!plan || !Array.isArray(plan.steps)) return ["پلن باید آرایه‌ی steps داشته باشد."];
  const seen = new Set();
  for (const step of plan.steps) {
    if (!Array.isArray(step.events) || !step.events.length) errors.push(step.id + ": رویدادی ندارد");
    if (step.events && step.events[0]?.type === "silence") errors.push(step.id + ": با سکوت شروع می‌شود");
    for (const event of step.events || []) {
      if (event.type === "silence") {
        if (typeof event.duration !== "number" || event.duration < 0) errors.push(step.id + ": مدت سکوت نامعتبر است");
        if (event.long !== (event.duration >= 4)) errors.push(step.id + ": مقدار long با duration سازگار نیست");
        if (event.file) errors.push(step.id + ": سکوت نباید فایل داشته باشد");
      } else if (event.type === "audio") {
        if (!event.file) errors.push(step.id + ": رویداد صوتی file ندارد");
        if (availableFiles && !availableFiles.has(event.file)) errors.push(step.id + ": فایل " + event.file + " در پک نیست");
        if (event.file && seen.has(event.file)) errors.push(step.id + ": فایل تکراری " + event.file);
        if (event.file) seen.add(event.file);
      } else errors.push(step.id + ": نوع رویداد ناشناخته");
    }
  }
  return errors;
}

export class MeditationEngine {
  constructor({ plan, clock, player, save = async () => {}, settings = {}, onChange = () => {} }) {
    this.plan = plan; this.clock = clock; this.player = player; this.save = save;
    this.settings = { ignoreNextDuringSpeech: true, debounceMs: 700, ...settings };
    this.onChange = onChange; this.state = "idle"; this.session = null; this.steps = [];
    this.stepIndex = -1; this.eventIndex = -1; this.silenceIndex = 0;
    this.deadline = null; this.remaining = null; this.stepStartedAt = 0;
    this.sessionStartedAt = 0; this.lastNavigationAt = -Infinity; this.repeatPass = 0;
    this.snapshot = {};
  }

  _emit() {
    this._scheduleClockTimer();
    const step = this.steps[this.stepIndex] || null;
    const event = step?.events?.[this.eventIndex] || null;
    this.snapshot = {
      state: this.state, stepIndex: this.stepIndex, eventIndex: this.eventIndex,
      stepId: step?.id || null, title: step?.title || "", event,
      remaining: this.state === "silence_timed" || this.state === "countdown"
        ? Math.max(0, (this.deadline ?? this.clock.now()) - this.clock.now()) : null
    };
    this.onChange(this.snapshot);
    const value = this.state === "ended" ? null : {
      sessionId: this.session?.id || null, stepIndex: this.stepIndex, eventIndex: this.eventIndex,
      silenceRemaining: this.state === "silence_timed" ? Math.max(0, (this.deadline ?? this.clock.now()) - this.clock.now()) : null,
      state: this.state, savedAt: Date.now()
    };
    Promise.resolve(this.save(value)).catch(() => {});
  }

  _scheduleClockTimer() {
    if (!this.player.schedule) return;
    this.player.cancelSchedule?.();
    if (this.state === "paused") return;
    const now = this.clock.now(), deadlines = [];
    if (["countdown", "silence_timed", "closing", "free", "endbell", "manual_ending", "ending"].includes(this.state) && this.deadline != null) deadlines.push(this.deadline);
    if (this.session?.autoEndMinutes > 0 && !["idle", "ending", "ended", "free", "closing", "endbell", "manual_ending"].includes(this.state))
      deadlines.push(this.sessionStartedAt + this.session.autoEndMinutes * 60000);
    if (deadlines.length) this.player.schedule(Math.max(0, Math.min(...deadlines) - now) / 1000, () => this.tick());
  }

  start(session, { countdownSeconds = 5, resume = null } = {}) {
    if (!this.plan?.steps) throw new Error("پلن بارگذاری نشده است");
    this.session = { mode: "auto", multiplier: 1, repeats: {}, silenceOverrides: {}, ...session };
    this.steps = this.plan.steps.filter(step => this.session.stepIds.includes(step.id));
    if (!this.steps.length) throw new Error("این سشن مرحله‌ای ندارد");
    this.sessionStartedAt = this.clock.now();
    this.player.playMusic?.();
    if (resume && Number.isInteger(resume.stepIndex) && resume.stepIndex >= 0) {
      this.stepIndex = Math.min(resume.stepIndex, this.steps.length - 1);
      this.eventIndex = Math.max(0, resume.eventIndex || 0);
      this.stepStartedAt = this.clock.now();
      this._enterEvent(this.eventIndex);
      if (this.state === "silence_timed" && Number.isFinite(resume.silenceRemaining)) {
        this.deadline = this.clock.now() + resume.silenceRemaining; this._emit();
      }
      return;
    }
    if (countdownSeconds > 0) {
      this.state = "countdown"; this.deadline = this.clock.now() + countdownSeconds * 1000; this._emit();
    } else this._beginStep(0);
  }

  _beginStep(index) {
    if (index >= this.steps.length) {
      return this._finishSession();
    }
    this.stepIndex = index; this.eventIndex = -1; this.silenceIndex = 0;
    this.repeatPass = 0; this.stepStartedAt = this.clock.now(); this._enterEvent(0);
  }

  _enterEvent(index) {
    const step = this.steps[this.stepIndex];
    if (!step || index >= step.events.length) return this._finishStep();
    this.eventIndex = index;
    const event = step.events[index];
    if (event.type === "audio") {
      this.state = "audio"; this.deadline = null;
      this.player.playVoice?.(event.file, { onEnded: () => this.audioEnded(), preload: this._nextAudioFile() });
    } else {
      const key = step.id + "#" + this.silenceIndex++;
      const override = this.session.silenceOverrides?.[key] || {};
      const mode = this.session.mode === "manual" && event.long ? "wait"
        : this.session.mode === "custom" && override.mode === "wait" ? "wait" : "timed";
      if (mode === "wait") { this.state = "silence_wait"; this.deadline = null; }
      else {
        const base = Number.isFinite(override.seconds) ? override.seconds : event.duration;
        const seconds = Math.max(0.5, base * (Number(this.session.multiplier) || 1) * (Number(override.multiplier) || 1));
        this.state = "silence_timed";
        this.deadline = this.clock.now() + (new URLSearchParams(globalThis.location?.search || "").has("fast") ? 1000 : seconds * 1000);
      }
    }
    this._emit();
  }

  _nextAudioFile() {
    for (let si = this.stepIndex, ei = this.eventIndex + 1; si < this.steps.length; si++, ei = 0)
      for (; ei < this.steps[si].events.length; ei++)
        if (this.steps[si].events[ei].type === "audio") return this.steps[si].events[ei].file;
    return null;
  }

  audioEnded() { if (this.state === "audio") this._enterEvent(this.eventIndex + 1); }

  _finishStep() {
    const step = this.steps[this.stepIndex];
    const total = Math.max(1, Math.min(6, Number(this.session.repeats?.[step.id]) || 1));
    if (step.repeatable && ++this.repeatPass < total) {
      this.stepStartedAt = this.clock.now(); this.silenceIndex = 0; return this._enterEvent(0);
    }
    this._beginStep(this.stepIndex + 1);
  }
  _advanceEvent() { this._enterEvent(this.eventIndex + 1); }
  _advanceStep() { this._beginStep(this.stepIndex + 1); }

  _finishSession() {
    this.eventIndex = -1; this.player.keepMusic?.();
    if (this.session.afterEnd === "free") {
      this.state = "free";
      const minutes = Math.max(0, Math.min(60, Number(this.session.freeMinutes ?? 5)));
      this.deadline = minutes === 0 ? null : this.clock.now() + minutes * 60000;
      this._emit(); return;
    }
    const queryGrace = Number(new URLSearchParams(globalThis.location?.search || "").get("endGraceSeconds"));
    const rawGrace = Number.isFinite(queryGrace) && new URLSearchParams(globalThis.location?.search || "").has("endGraceSeconds")
      ? queryGrace : this.session.endGraceSeconds ?? 6;
    const grace = Math.max(0, Math.min(300, rawGrace));
    if (grace === 0) return this._startEndBell();
    this.state = "closing"; this.deadline = this.clock.now() + grace * 1000; this._emit();
  }

  _startEndBell() {
    this.endKind = "natural"; this.state = "endbell"; this.deadline = this.clock.now() + 12000;
    this.player.fadeMusicOut?.(12000); this.player.playBell?.("end-bell.mp3"); this._emit();
  }
  _debounced() {
    const now = this.clock.now();
    if (now - this.lastNavigationAt < this.settings.debounceMs) return true;
    this.lastNavigationAt = now; return false;
  }

  next() {
    if (this._debounced()) return false;
    if (this.state === "countdown") { this._beginStep(0); return true; }
    if (this.state === "silence_timed" || this.state === "silence_wait") { this._advanceEvent(); return true; }
    if (this.state === "audio" && !this.settings.ignoreNextDuringSpeech) {
      this.player.fadeVoice?.(250); this._advanceStep(); return true;
    }
    return false;
  }
  back() {
    if (this._debounced() || !["audio", "silence_timed", "silence_wait"].includes(this.state)) return false;
    const target = this.clock.now() - this.stepStartedAt < 3000 && this.stepIndex > 0 ? this.stepIndex - 1 : this.stepIndex;
    this._beginStep(target); return true;
  }
  pause() {
    if (["idle", "paused", "ended", "free"].includes(this.state)) return false;
    this.remaining = this.deadline == null ? null : Math.max(0, this.deadline - this.clock.now());
    this.previousState = this.state; this.pausedAt = this.clock.now();
    this.state = "paused"; this.player.pauseAll?.(); this._emit(); return true;
  }
  resume() {
    if (this.state !== "paused") return false;
    const pausedFor = Math.max(0, this.clock.now() - (this.pausedAt ?? this.clock.now()));
    this.sessionStartedAt += pausedFor;
    this.state = this.previousState;
    if (this.remaining != null) this.deadline = this.clock.now() + this.remaining;
    this.remaining = null;
    if (this.state === "audio") this.player.resumeVoice?.();
    if (this.state === "endbell") this.player.resumeBell?.();
    this.player.resumeMusic?.(); this._emit(); return true;
  }
  end() {
    if (["idle", "ended", "ending"].includes(this.state)) return false;
    this.endKind = "stop"; this.state = "ending"; this.deadline = this.clock.now() + 6000;
    this.player.fadeMusicOut?.(6000); this._emit(); return true;
  }
  endManual() {
    if (["idle", "ended", "manual_ending"].includes(this.state)) return false;
    this.endKind = "manual"; this.state = "manual_ending"; this.deadline = this.clock.now() + 4000;
    this.player.fadeVoice?.(4000); this.player.fadeMusicOut?.(4000); this._emit(); return true;
  }
  tick() {
    const now = this.clock.now();
    if (this.state !== "paused" && this.session?.autoEndMinutes > 0 && now - this.sessionStartedAt >= this.session.autoEndMinutes * 60000 &&
        !["ending", "ended", "idle", "free", "closing", "endbell", "manual_ending"].includes(this.state)) return this.end();
    if (this.state === "countdown" && now >= this.deadline) return this._beginStep(0);
    if (this.state === "silence_timed" && now >= this.deadline) return this._advanceEvent();
    if ((this.state === "closing" || (this.state === "free" && this.deadline != null)) && now >= this.deadline) return this._startEndBell();
    if (["endbell", "manual_ending", "ending"].includes(this.state) && now >= this.deadline) {
      this.state = "ended"; this.deadline = null; this.player.stopAll?.(); this._emit();
    }
  }
}
