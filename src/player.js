export class AudioPlayer {
  constructor({ music, voices, clockAudio, bellAudio, getBlob, onSystemPause = () => {}, onError = () => {}, onBellError = () => {} }) {
    this.music = music; this.voices = voices; this.clockAudio = clockAudio; this.bellAudio = bellAudio; this.getBlob = getBlob;
    this.onSystemPause = onSystemPause; this.onError = onError; this.onBellError = onBellError;
    this.urls = new Map(); this.voiceIndex = 0; this.currentVoice = null; this.preloadedFile = null;
    this.musicGain = 0.146; this.voiceGain = 1; this.fadeTimers = new Map(); this.intentionalPause = false;
    this.music.addEventListener("pause", () => {
      if (!this.intentionalPause && !this.music.ended) this.onSystemPause();
    });
    this.clockAudio.addEventListener("ended", () => this.clockChunkEnded());
    this.bellAudio.addEventListener("error", () => this.onBellError("زنگ پخش نشد"));
    for (const audio of voices) audio.addEventListener("error", () => this.onError("پخش فایل گفتار ممکن نشد."));
  }

  async url(name) {
    if (this.urls.has(name)) return this.urls.get(name);
    const blob = await this.getBlob(name);
    if (!blob) throw new Error("فایل صوتی در حافظه نیست: " + name);
    const url = URL.createObjectURL(blob); this.urls.set(name, url); return url;
  }
  async playMusic() {
    const url = await this.url("bg-loop.mp3");
    this.music.src = url; this.music.loop = true; this.music.volume = 0;
    try { await this.music.play(); } catch { this.onError("برای پخش موسیقی یک بار صفحه را لمس کن."); return; }
    this.fadeVolume(this.music, this.musicGain, 4000);
  }
  async playVoice(name, { onEnded, preload } = {}) {
    const index = this.voiceIndex++ % this.voices.length;
    const audio = this.voices[index];
    this.currentVoice = audio; this.onVoiceEnded = onEnded;
    audio.onended = () => { this.revokeUnused(); this.onVoiceEnded?.(); };
    const url = await this.url("audio/" + name);
    if (this.preloadedFile !== name || audio.src !== url) audio.src = url;
    this.preloadedFile = null;
    audio.volume = this.voiceGain;
    try { await audio.play(); } catch { this.onError("پخش گفتار ممکن نشد؛ جلسه مکث شد."); this.onSystemPause(); }
    if (preload) {
      const next = this.voices[(index + 1) % this.voices.length];
      this.url("audio/" + preload).then(nextUrl => {
        next.src = nextUrl; next.preload = "auto"; next.load(); this.preloadedFile = preload;
      }).catch(() => {});
    }
  }
  fadeVolume(audio, target, duration) {
    clearInterval(this.fadeTimers.get(audio));
    const from = audio.volume, start = performance.now();
    const timer = setInterval(() => {
      const t = Math.min(1, (performance.now() - start) / duration);
      audio.volume = from + (target - from) * t;
      if (t >= 1) { clearInterval(timer); this.fadeTimers.delete(audio); }
    }, 50);
    this.fadeTimers.set(audio, timer);
  }
  _silentWav(seconds) {
    const rate = 8000, samples = Math.max(1, Math.round(rate * seconds));
    const bytes = new Uint8Array(44 + samples); bytes.set([82,73,70,70]);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, 36 + samples, true); bytes.set([87,65,86,69,102,109,116,32], 8);
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate, true);
    view.setUint16(32, 1, true); view.setUint16(34, 8, true); bytes.set([100,97,116,97], 36);
    view.setUint32(40, samples, true); bytes.fill(128, 44);
    return new Blob([bytes], {type:"audio/wav"});
  }
  schedule(seconds, callback) {
    this.cancelSchedule(); this.clockCallback = callback;
    this.clockDue = performance.now() + Math.max(0, seconds) * 1000;
    this.clockChunkEnded();
  }
  clockChunkEnded() {
    if (!this.clockCallback) return;
    const left = this.clockDue - performance.now();
    if (left <= 5) {
      const callback = this.clockCallback; this.clockCallback = null;
      this.clockAudio.removeAttribute("src"); this.clockAudio.load(); callback(); return;
    }
    const chunk = Math.min(30, left / 1000), blob = this._silentWav(chunk);
    const old = this.clockUrl; this.clockUrl = URL.createObjectURL(blob);
    this.clockAudio.src = this.clockUrl;
    if (old) URL.revokeObjectURL(old);
    this.clockAudio.play().catch(() => {});
  }
  cancelSchedule() {
    this.clockCallback = null; this.clockDue = 0;
    this.clockAudio.pause(); this.clockAudio.removeAttribute("src"); this.clockAudio.load();
    if (this.clockUrl) URL.revokeObjectURL(this.clockUrl); this.clockUrl = null;
  }
  setMusicGain(value) { this.musicGain = Math.max(0, Math.min(1, value)); if (!this.music.paused) this.music.volume = this.musicGain; }
  setVoiceGain(value) { this.voiceGain = Math.max(0, Math.min(1, value)); for (const a of this.voices) a.volume = this.voiceGain; this.bellAudio.volume = this.voiceGain; }
  async playBell(name = "end-bell.mp3") {
    try {
      const url = await this.url(name); this.bellAudio.src = url; this.bellAudio.currentTime = 0; this.bellAudio.volume = this.voiceGain;
      await this.bellAudio.play();
    } catch { this.onBellError("زنگ پخش نشد"); }
  }
  fadeVoice(ms) { if (this.currentVoice) this.fadeVolume(this.currentVoice, 0, ms); }
  pauseAll() {
    this.intentionalPause = true; this.cancelSchedule(); this.music.pause(); this.bellAudio.pause(); for (const a of this.voices) a.pause();
  }
  resumeVoice() { this.currentVoice?.play().catch(() => this.onError("ادامه‌ی گفتار ممکن نشد.")); }
  resumeBell() { this.bellAudio.play().catch(() => this.onBellError("زنگ پخش نشد")); }
  resumeMusic() {
    this.intentionalPause = false;
    if (this.music.src) this.music.play().catch(() => this.onError("ادامه‌ی موسیقی ممکن نشد."));
  }
  keepMusic() { this.resumeMusic(); }
  fadeMusicOut(ms) { if (this.music.src) this.fadeVolume(this.music, 0, ms); }
  stopAll() { this.pauseAll(); this.music.currentTime = 0; this.bellAudio.currentTime = 0; }
  revokeUnused() {
    const active = new Set([this.music.src, ...this.voices.map(a => a.src)]);
    for (const [name, url] of this.urls) if (!active.has(url)) { URL.revokeObjectURL(url); this.urls.delete(name); }
  }
  dispose() {
    for (const timer of this.fadeTimers.values()) clearInterval(timer); this.fadeTimers.clear(); this.cancelSchedule(); this.pauseAll();
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}
