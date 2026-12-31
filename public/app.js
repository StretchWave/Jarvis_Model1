/**
 * Clean Model Variant ID Extractor (Part 1 Req 1)
 * Handles both string variants ("high") and variant objects ({ id: "high", settings: {} }).
 */
function extractVariantId(v) {
  if (!v) return "default";
  if (typeof v === "string") return v;
  if (typeof v === "object" && v.id) return String(v.id);
  if (typeof v === "object" && v.name) return String(v.name);
  return "default";
}

/**
 * Sentence boundary splitter for natural neural speech synthesis (Part 4 Req 20)
 */
function spokenBrief(text) {
 const cleaned=String(text)
  .replace(/```[\s\S]*?(?:```|$)/g," ")
  .replace(/`[^`\n]*`/g," ")
  .replace(/\[([^\]]+)\]\([^)]+\)/g,"$1")
  .split("\n").filter(line=>!/(^\s*(?:[|>{}]|(?:INFO|DEBUG|ERROR|WARN)\b|at \S+\s*\()|\|.*\||(?:[A-Za-z]:[\\\/]|https?:\/\/|(?:^|\s)(?:\.{0,2}\/|[\w.-]+\/)[^\s]+)|(?:api[ _-]?key|password|bearer|token)\s*[:= ])/i.test(line))
  .join(" ").replace(/[#*_~]+/g," ").replace(/\b(API|CPU|GPU|RAM|CLI|UI|TTS|SQL)\b/g,s=>s==="RAM"?"ram":s.split("").join(" "))
  .replace(/\s+/g," ").trim();
 if(!cleaned)return "I've left the details on screen.";
 if(cleaned.length<=440)return cleaned;
 const head=cleaned.slice(0,395);
 const end=Math.max(head.lastIndexOf(". "),head.lastIndexOf("! "),head.lastIndexOf("? "));
 return (end>60?head.slice(0,end+1):head.slice(0,head.lastIndexOf(" "))+"…")+" The rest is on screen.";
}

function splitTextIntoSentences(text, maxLen = 280) {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen && !clean.includes("\n\n")) return [clean];

  const paras = clean.split(/\n\s*\n+/);
  const res = [];
  const abbrevs = new Set(["mr", "mrs", "dr", "prof", "sr", "jr", "vs", "etc", "eg", "ie"]);

  for (const p of paras) {
    const tp = p.trim();
    if (!tp) continue;
    if (tp.length <= maxLen) {
      res.push(tp);
      continue;
    }

    const tokens = tp.split(/(\s+)/);
    let cur = "";

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      cur += t;
      const match = t.match(/([.?!;])([)"'\]}]*)$/);
      if (match) {
        const body = t.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
        const isDec = /^\d+\.\d+$/.test(t);
        const isAb = match[1] === "." && abbrevs.has(body);
        if (!isDec && !isAb) {
          const tr = cur.trim();
          if (tr.length > 0) {
            res.push(tr);
            cur = "";
          }
        }
      }
    }
    const rem = cur.trim();
    if (rem.length > 0) res.push(rem);
  }
  return res;
}

/**
 * State Machine: IDLE | LISTENING | THINKING | SPEAKING | SEARCHING | CODING
 */
class StateManager {
  constructor() {
    this.state = "IDLE";
    this.listeners = [];
  }
  setState(s) {
    if (this.state === s) return;
    const prev = this.state;
    this.state = s;
    for (const fn of this.listeners) fn(s, prev);
  }
  getState() { return this.state; }
  subscribe(fn) { this.listeners.push(fn); }
}
const stateMgr = new StateManager();

/**
 * Web Audio Engine with AnalyserNode for Real TTS Waveform Analysis (Part 4 Req 23)
 */
class AudioEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.dataArray = null;
    this.timeDomainArray = null;
    this.sources = new Map();
    this.playbackEpoch = 0;
    this.micStream = null;
    this.isMicActive = false;
  }

  ensureUnlocked() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          this.ctx = new AC();
          this.analyser = this.ctx.createAnalyser();
          this.analyser.fftSize = 128;
          this.analyser.smoothingTimeConstant = 0.85;
          this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
          this.timeDomainArray = new Uint8Array(this.analyser.frequencyBinCount);
        }
      }
      if (this.ctx && this.ctx.state === "suspended") {
        this.ctx.resume();
      }
    } catch (e) {}
  }

  schedule(buffer,when) {
    const ctx=this.ctx,source=ctx.createBufferSource();
    source.buffer=buffer;source.connect(this.analyser);source.connect(ctx.destination);
    const start=Math.max(ctx.currentTime+0.015,when);
    const end=start+buffer.duration;
    let done;
    const finished=new Promise(resolve=>{done=resolve});
    const release=()=>{source.disconnect();this.sources.delete(source);done()};
    source.onended=release;
    source.start(start);
    this.sources.set(source,release);
    return {start,end,finished};
  }

  stopAudio() {
    for(const [source,release] of this.sources){
      source.onended=null;
      try{source.stop()}catch{}
      release()
    }
  }

  async connectMicrophone() {
    this.ensureUnlocked();
    const epoch = this.micEpoch;
    try {
      if (!this.micStream) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (epoch !== this.micEpoch) { stream.getTracks().forEach(track => track.stop()); return; }
        this.micStream = stream;
      }
      if (this.ctx && this.analyser) {
        this.micSource?.disconnect();
        this.micSource = this.ctx.createMediaStreamSource(this.micStream);
        this.micSource.connect(this.analyser);
        this.isMicActive = true;
      }
    } catch (e) {}
  }

  disconnectMicrophone() {
    this.isMicActive = false;
    this.micSource?.disconnect();
    this.micSource = null;
    this.micStream?.getTracks().forEach(track => track.stop());
    this.micStream = null;
    this.micEpoch = (this.micEpoch || 0) + 1;
  }

  getAnalysis() {
    let amplitude = 0, bass = 0;
    if (this.analyser && this.dataArray) {
      this.analyser.getByteFrequencyData(this.dataArray);
      this.analyser.getByteTimeDomainData(this.timeDomainArray);
      const len = this.dataArray.length;
      let sum = 0, bSum = 0;
      const bassEnd = Math.max(1, Math.floor(len * 0.25));
      for (let i = 0; i < len; i++) {
        const v = this.dataArray[i];
        sum += v;
        if (i < bassEnd) bSum += v;
      }
      amplitude = sum / (len * 255);
      bass = bSum / (bassEnd * 255);
    }
    return { amplitude, bass, timeDomain: this.timeDomainArray };
  }
}
const audioEngine = new AudioEngine();
window.addEventListener("click", () => audioEngine.ensureUnlocked(), { once: true });
window.addEventListener("keydown", () => audioEngine.ensureUnlocked(), { once: true });

// The reactor is static at rest and responds to live audio when visible.
class SphereVisualizer {
  constructor(id) {
    this.canvas = document.getElementById(id);
    this.ctx = this.canvas.getContext("2d");
    this.glowIntensity = Number(localStorage.getItem("jarvis.brightness")) || 1;
    this.reducedMotion = localStorage.getItem("jarvis.motion") === "reduce" ||
      (localStorage.getItem("jarvis.motion") === null && matchMedia("(prefers-reduced-motion: reduce)").matches);
    this.visible = false;
    const refresh = () => this.refresh();
    new ResizeObserver(refresh).observe(this.canvas);
    new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      refresh();
    }).observe(this.canvas);
    document.addEventListener("visibilitychange", refresh);
  }

  refresh() {
    clearTimeout(this.timer);
    if (!this.visible || document.hidden) return;
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    const dpr = Math.min(devicePixelRatio, 2);
    if (this.canvas.width !== Math.round(width * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
    const ctx = this.ctx;
    const size = Math.min(width * .47, height * .47);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(width * .5, height * .5);
    ctx.scale(size / 130, size / 130);
    const circle = Math.PI * 2;
    const ring = (radius, color, weight, start = 0, end = circle) => {
      ctx.beginPath(); ctx.arc(0, 0, radius, start, end);
      ctx.strokeStyle = color; ctx.lineWidth = weight; ctx.stroke();
    };
    const disc = (radius, fill) => {
      ctx.beginPath(); ctx.arc(0, 0, radius, 0, circle); ctx.fillStyle = fill; ctx.fill();
    };
    const ticks = (count, radius, length, color, boldEvery) => {
      ctx.strokeStyle = color;
      for (let i = 0; i < count; i++) {
        ctx.save(); ctx.rotate(circle * i / count);
        ctx.lineWidth = i % boldEvery === 0 ? 1.5 : .7;
        ctx.beginPath(); ctx.moveTo(0, -radius); ctx.lineTo(0, -radius + (i % boldEvery === 0 ? length : length * .48)); ctx.stroke(); ctx.restore();
      }
    };
    const halo = ctx.createRadialGradient(0, 0, 22, 0, 0, 130);
    halo.addColorStop(0, "#31dbfa39"); halo.addColorStop(.68, "#16bbcc22"); halo.addColorStop(1, "#06141a00");
    disc(130, halo);
    ticks(120, 125, 5, "#66949e", 5);
    ring(116, "#22424c", .7); ring(106, "#32616b", 1);
    for (let i = 0; i < 6; i++) {
      const a = circle * i / 6;
      ring(113, i === 1 || i === 4 ? "#e3ad72" : "#55b6c6", 2, a + .07, a + .71);
      ring(100, "#77e3ec", .9, a + .24, a + .68);
    }
    const metal = ctx.createLinearGradient(-72, -75, 85, 80);
    metal.addColorStop(0, "#a0b5bd"); metal.addColorStop(.2, "#243943"); metal.addColorStop(.52, "#0b1a22"); metal.addColorStop(.77, "#516e7c"); metal.addColorStop(1, "#142732");
    disc(91, metal); disc(86, "#081722"); ring(87, "#99d4d9", .8);
    // Each illuminated segment sits between a pair of copper coil windings.
    ctx.globalAlpha = Math.min(1, Math.max(.26, this.glowIntensity));
    for (let i = 0; i < 12; i++) {
      const angle = i * circle / 12;
      ring(70, "#23414e", 26, angle + .035, angle + .51);
      ctx.shadowColor = "#39f0ff"; ctx.shadowBlur = 8 * this.glowIntensity;
      ring(69, "#69dce7", 18, angle + .08, angle + .38);
      ring(69, "#c5ffff", 11, angle + .1, angle + .36);
      ctx.shadowBlur = 0;
      for (let j = 0; j < 4; j++) ring(69, j % 2 ? "#e9b680" : "#967557", 25, angle + .405 + j * .023, angle + .418 + j * .023);
    }
    ctx.globalAlpha = 1;
    disc(54, metal); disc(49, "#0b202c"); ring(46, "#417987", 1.3);
    ticks(48, 44, 4, "#70b9c3", 4);
    const core = ctx.createRadialGradient(-5, -7, 1, 0, 0, 36);
    core.addColorStop(0, "#f4ffff"); core.addColorStop(.39, "#b3f8ff"); core.addColorStop(.7, "#58c9df"); core.addColorStop(1, "#1e5064");
    ctx.shadowBlur = 12 * this.glowIntensity; ctx.shadowColor = "#69eaf7"; disc(33, core); ctx.shadowBlur = 0;
    ring(34, "#abfaff", 1.5); ring(25, "#f2ffffa0", .6);
    // Draw again only when voice activity, visibility, size or settings change.
    if (!this.reducedMotion && (stateMgr.state === "LISTENING" || stateMgr.state === "SPEAKING")) {
      const level = audioEngine.getAnalysis().amplitude;
      ring(96, "#abfaff", 1 + level * 5, -.5, .5 + level * 3);
      this.timer = setTimeout(() => this.refresh(), 150);
    }
  }
}
const sphereVisualizer = new SphereVisualizer("jarvisCoreCanvas");
stateMgr.subscribe(state => {
  document.getElementById("heroStatus").textContent = state === "IDLE" ? "Assistant ready" : state.toLowerCase();
  sphereVisualizer.refresh();
});
document.getElementById("consoleDate").textContent = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "2-digit", month: "short" }).format(new Date());

/**
 * Provider-Based TTS Client (Kokoro Neural Primary + System Fallback)
 */
class TTSClient {
  constructor() {
    this.neuralAvailable = false;
    this.selectedVoice = localStorage.getItem("jarvis.neuralVoice") || "bm_lewis";
    this.speed = Number(localStorage.getItem("jarvis.speed")) || 1.0;
    this.generation = 0;
    this.isSpeaking = false;
    this.synth = window.speechSynthesis;
    this.systemVoices = [];
    this.audioQueue = [];
    this.isProcessingQueue = false;
  }

  async init() {
    try {
      const res = await fetch("/api/voice/status");
      if (res.ok) {
        const data = await res.json();
        this.neuralAvailable = data.neuralStatus === "READY";
        this.updateVoiceHealthUI(data);
      }
    } catch (e) {
      this.neuralAvailable = false;
      this.updateVoiceHealthUI({ neuralStatus: "NOT_INSTALLED", activeProvider: "System Voice" });
    }

    if (this.synth) {
      const populateSysVoices = () => {
        this.systemVoices = this.synth.getVoices().filter(voice => voice.localService);
        if (!this.neuralAvailable) this.populateSystemVoicesUI();
      };
      populateSysVoices();
      if (this.synth.onvoiceschanged !== undefined) {
        this.synth.onvoiceschanged = populateSysVoices;
      }
    }
  }

  updateVoiceHealthUI(data) {
    const badge = document.getElementById("voiceHealthBadge");
    const voiceSelect = document.getElementById("voiceSelect");
    const installBtn = document.getElementById("neuralVoiceSetup");

    if (data.neuralStatus === "READY") {
      if (badge) {
        badge.className = "voice-health-badge ready";
        badge.textContent = `Neural voice ready (${data.activeProvider})`;
      }
      if (installBtn) installBtn.hidden = true;
      if (voiceSelect && data.voices) {
        voiceSelect.innerHTML = "";
        for (const v of data.voices) {
          const opt = document.createElement("option");
          opt.value = v.id;
          opt.textContent = `${v.name}`;
          if (v.id === this.selectedVoice) opt.selected = true;
          voiceSelect.appendChild(opt);
        }
      }
    } else {
      if (badge) {
        badge.className = "voice-health-badge not-installed";
        badge.textContent = "Neural voice not installed — system voice active";
      }
      if (installBtn) installBtn.hidden = false;
      this.populateSystemVoicesUI();
    }
  }

  populateSystemVoicesUI() {
    const voiceSelect = document.getElementById("voiceSelect");
    if (!voiceSelect || !this.synth) return;
    voiceSelect.innerHTML = "";
    for (const v of this.systemVoices) {
      const opt = document.createElement("option");
      opt.value = v.name;
      opt.selected = v.name === localStorage.getItem("jarvis.systemVoice");
      opt.textContent = `${v.name} (${v.lang})`;
      voiceSelect.appendChild(opt);
    }
  }

  async fetchAudioBuffer(sentence,signal) {
    try {
      const res = await fetch("/api/voice/synthesize", {signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: sentence,
          voice: this.selectedVoice,
          speed: this.speed,
        }),
      });
      if (res.ok) {
        return await res.arrayBuffer();
      }
    } catch (e) {}
    return null;
  }

  async speakResponse(text) {
    this.stop();
    const generation = this.generation;
    const sentences = splitTextIntoSentences(text);
    if (sentences.length === 0) return;

    this.isSpeaking = true;
    stateMgr.setState("SPEAKING");
    document.getElementById("stopBtn")?.classList.add("visible");
    setStatus("Speaking", "speaking");
    if (window.voiceCallSession) {
      window.voiceCallSession.onJarvisStartSpeaking();
    }

    const controller=this.controller=new AbortController();
    let tail=null;
    const stale=()=>controller.signal.aborted||generation!==this.generation;
    audioEngine.ensureUnlocked();
    this.playback={provider:"System voice",delays:[],gaps:[]};
    for(const sentence of sentences){
      if(stale())return;
      let decoded=null;
      if(this.neuralAvailable&&audioEngine.ctx){
        const started=performance.now();
        const bytes=await this.fetchAudioBuffer(sentence,controller.signal);
        if(stale())return;
        try{if(bytes)decoded=await audioEngine.ctx.decodeAudioData(bytes)}catch{}
        if(stale())return;
        this.playback.delays.push(Math.round(performance.now()-started));
      }
      if(decoded&&audioEngine.ctx.state==="running"){
        const previous=tail;
        tail=audioEngine.schedule(decoded,previous?.end||0);
        if(previous)this.playback.gaps.push(Math.round((tail.start-previous.end)*1000));
        this.playback.provider=this.selectedVoice;
        continue;
      }
      if(tail)await tail.finished;
      tail=null;
      if(stale())return;
      this.playback.provider="System voice";
      const badge=document.getElementById("voiceHealthBadge");
      if(badge)badge.textContent="System voice fallback · neural audio unavailable";
      setStatus("Speaking · system voice","speaking");
      await this.speakSystemFallback(sentence)
    }
    if(tail)await tail.finished;
    if(stale())return;
    const stats=document.getElementById("playbackStats");
    if(stats)stats.textContent=this.playback.provider+" · preparation "+(this.playback.delays.join(", ")||"unknown")+" ms · scheduled gaps "+(this.playback.gaps.join(", ")||"no joins");
    if (generation === this.generation) this.cleanup();
  }

  speakSystemFallback(sentence) {
    return new Promise((resolve) => {
      if (!this.synth || !sentence.trim()) { resolve(); return; }
      const utter = new SpeechSynthesisUtterance(sentence);
      utter.rate = this.speed;
      const voice = this.systemVoices.find(v => v.name === localStorage.getItem("jarvis.systemVoice"))
        || this.systemVoices.find(v => v.lang === "en-GB")
        || this.systemVoices.find(v => v.lang.startsWith("en"));
      if (!voice) {
        document.getElementById("voiceHealthBadge").textContent = "Local speech unavailable · text only";
        resolve();
        return;
      }
      utter.voice = voice;
      utter.onend = () => resolve();
      utter.onerror = () => resolve();
      this.synth.speak(utter);
    });
  }

  stop() {
    this.controller?.abort();
    this.generation++;
    this.isSpeaking = false;
    audioEngine.stopAudio();
    if (this.synth) this.synth.cancel();
    this.cleanup();
  }

  cleanup() {
    this.isSpeaking = false;
    document.getElementById("stopBtn")?.classList.remove("visible");
    if (stateMgr.getState() === "SPEAKING") {
      stateMgr.setState("IDLE");
      setStatus("Ready", "ready");
    }
    if (window.voiceCallSession) {
      window.voiceCallSession.onJarvisDoneSpeaking();
    }
  }
}
const ttsClient = new TTSClient();

/**
 * UI State & Model Synchronization
 */
let currentSessionId = "default";
let isSessionStateStale = false;
let isWebSearchActive = false;
let activeRequest = null;
let sessionRevision = 0;
let loadingHistory = false;
let creatingSession = false;
let sessions = [];
const welcome = document.getElementById("welcome");
const speakReplies = document.getElementById("speakReplies");
speakReplies.checked = localStorage.getItem("jarvis.speak") === "true";
speakReplies.onchange = () => localStorage.setItem("jarvis.speak", speakReplies.checked);
let currentRequestId = null;
let cachedCatalog = [];
let deepaiGateway = false;
let deepaiModelName = "";
let chatModelName = "";
let codexRemaining;
let cachedAgents = [];
let configuredProfile = {};
let activeSessionModel = null;
let activeSessionAgent = null;

const contextualStatus = document.getElementById("contextualStatus");
const statusLabel = document.getElementById("statusLabel");
const conversationColumn = document.getElementById("conversationColumn");
const conversationViewport = document.getElementById("conversationViewport");
const promptInput = document.getElementById("promptInput");
const sendBtn = document.getElementById("sendBtn");
const micBtn = document.getElementById("micBtn");
const stopBtn = document.getElementById("stopBtn");
const topbarClock = document.getElementById("topbarClock");
const currentSessionLabel = document.getElementById("currentSessionLabel");
const topbarModelLabel = document.getElementById("topbarModelLabel");
const sessionStaleBadge = document.getElementById("sessionStaleBadge");

function setStatus(label, type) {
  if (!contextualStatus || !statusLabel) return;
  statusLabel.textContent = label;
  contextualStatus.className = `contextual-status ${type || 'ready'}`;
}

stateMgr.subscribe((newState) => {
  if (newState === "IDLE") setStatus("Ready", "ready");
  else if (newState === "THINKING") setStatus("Thinking", "thinking");
  else if (newState === "LISTENING") setStatus("Listening", "listening");
  else if (newState === "SPEAKING") setStatus("Speaking", "speaking");
  else if (newState === "SEARCHING") setStatus("Searching", "searching");
  else if (newState === "CODING") setStatus("Coding", "coding");
});

function updateClock() {
  const d = new Date();
  if (topbarClock) {
    topbarClock.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}
updateClock();
setInterval(updateClock, 1000);

// Desktop window controls
document.getElementById("minimizeBtn")?.addEventListener("click", () => {
  if (window.desktopAPI?.minimize) window.desktopAPI.minimize();
});
document.getElementById("maximizeBtn")?.addEventListener("click", () => {
  if (window.desktopAPI?.maximize) window.desktopAPI.maximize();
});
document.getElementById("closeBtn")?.addEventListener("click", () => {
  if (window.desktopAPI?.close) window.desktopAPI.close();
});
if (window.desktopAPI?.isDesktop) {
  document.body.classList.add("desktop");
  document.getElementById("diagDesktopBridge").textContent = "Native Electron Window";
}

// Escape Key Handler: Emergency Stop for Speech, Popovers, and Modals
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (currentRequestId) { sendPermissionDecision("reject"); return; }
    toggleNavigation(false);
    activeRequest?.abort();
    ttsClient.stop();
    fetch("/api/voice/stop", { method: "POST" }).catch(() => {});
    closeAllPopovers();
    document.querySelectorAll(".modal-overlay").forEach(m => m.classList.remove("open"));
    document.getElementById("cmdPaletteOverlay")?.classList.remove("open");
  }
});

function closeAllPopovers() {
  document.querySelectorAll(".popover").forEach(p => p.classList.remove("open"));
}

function togglePopover(el) {
  const isOpen = el.classList.contains("open");
  closeAllPopovers();
  if (!isOpen) {
    const anchor = { composerPopover: "composerPlusBtn", sessionPopover: "sessionSelectBtn", modelPopover: "modelSelectBtn" }[el.id];
    const rect = document.getElementById(anchor).getBoundingClientRect();
    el.classList.add("open");
    el.style.right = "auto";
    el.style.left = Math.max(8, Math.min(rect.left, innerWidth - el.offsetWidth - 8)) + "px";
    el.style.bottom = "auto";
    el.style.top = (el.id === "composerPopover" ? rect.top - el.offsetHeight - 6 : rect.bottom + 6) + "px";
  }
}

// Popover Toggles
const composerPopover = document.getElementById("composerPopover");
const sessionPopover = document.getElementById("sessionPopover");
const modelPopover = document.getElementById("modelPopover");


document.getElementById("composerPlusBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  togglePopover(composerPopover);
});

document.getElementById("sessionSelectBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  loadSessionProjectsDropdown();
  togglePopover(sessionPopover);
});

async function loadSessionProjectsDropdown() {
  const sel = document.getElementById("sessionProjectSelect");
  if (!sel) return;
  try {
    const res = await fetch("/api/projects");
    if (!res.ok) return;
    const projects = (await res.json()).projects || [];
    const active = sessions.find(s => s.id === currentSessionId)?.project_id || "";
    sel.replaceChildren();
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Default workspace";
    sel.appendChild(none);
    for (const p of projects) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === active) opt.selected = true;
      sel.appendChild(opt);
    }
  } catch {}
}

document.getElementById("sessionProjectSelect")?.addEventListener("change", async (e) => {
  if (!currentSessionId || currentSessionId === "default") return;
  const projectId = e.target.value || null;
  await fetch("/api/session/" + encodeURIComponent(currentSessionId) + "/project", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
  await loadSessions();
});

document.getElementById("modelSelectBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  togglePopover(modelPopover);
});

document.addEventListener("click", (e) => {
  if (!e.target.closest(".popover") && !e.target.closest(".popover-btn") && !e.target.closest(".composer-btn") && !e.target.closest(".rail-btn")) {
    closeAllPopovers();
  }
});

// Secondary Actions in Composer '+' Popover
const webSearchBadge = document.getElementById("webSearchBadge");
document.getElementById("popoverWebToggle")?.addEventListener("click", () => {
  isWebSearchActive = !isWebSearchActive;
  webSearchBadge.textContent = isWebSearchActive ? "ON" : "OFF";
  const modeChip = document.getElementById("modeLabel");
  if (modeChip) modeChip.hidden = !isWebSearchActive;
  webSearchBadge.style.color = isWebSearchActive ? "var(--accent)" : "var(--text-secondary)";
  closeAllPopovers();
});

document.getElementById("popoverPlanMode")?.addEventListener("click", () => {
  promptInput.value = "Plan: ";
  promptInput.focus();
  closeAllPopovers();
});

document.getElementById("popoverAttachFile")?.addEventListener("click", () => {
  promptInput.value = "Inspect file: ";
  promptInput.focus();
  closeAllPopovers();
});

// Workspace navigation routing
document.querySelectorAll("[data-workspace-target]").forEach(btn => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.workspaceTarget;
    toggleNavigation(false);
    closeAllPopovers();
    if (target === "activity" || target === "tasks") {
      openActivityModal("tasksPane");
    } else if (target === "projects") {
      openProjectsModal();
    } else if (target === "memories") {
      openMemoriesModal();
    }
  });
});

// Unified Activity Modal (Tasks | Orchestrations | Runs)
let activeActivityTab = "tasksPane";
async function openActivityModal(tabId = activeActivityTab) {
  activeActivityTab = tabId;
  const modal = document.getElementById("activityModal");
  modal.classList.add("open");
  modal.querySelectorAll("[data-act-tab]").forEach(b => b.classList.toggle("active", b.dataset.actTab === tabId));
  modal.querySelectorAll(".act-pane").forEach(p => { p.style.display = p.id === tabId ? "block" : "none"; });
  await refreshActivityData();
}

function workflowProgress(card,mission) {
  const box=document.createElement("section");
  box.className="workflow-progress";
  card.append(box);
  const paint=m=>{
    box.replaceChildren();
    const line=(tag,text,parent=box)=>{
      const el=document.createElement(tag);
      el.textContent=text;
      parent.append(el);
      return el;
    };
    const done=m.tasks.filter(t=>t.state==="done").length;
    const team=m.flow.team;
    if(team){
      line("p","Planner · "+team.planner.model+"   |   Reviewer · "+team.reviewer.model);
      if(team.alternate)line("p","Reassignment · "+team.alternate.model+(m.flow.requests?.includes("alternate")?" · requested":" · on standby"));
    }
    line("strong",(team?"AI plan":"Offline plan")+" · "+done+" of "+m.tasks.length+" tasks checked");
    if(["running","verifying"].includes(m.state))line("p",m.state+" · deadline "+new Date(m.flow.deadline).toLocaleTimeString());
    const bar=line("progress","");
    bar.max=m.tasks.length;
    bar.value=done;
    bar.setAttribute("aria-label","Verified tasks");
    for(const [i,t] of m.tasks.entries()){
      const spec=m.flow.ownership.find(o=>o.id===t.id);
      line("p",t.id+" · "+t.state+" · "+m.criteria[i]+" · "+spec.write.join(", ")+(t.attempts?" · attempt "+t.attempts:""));
    }
    const proof=m.flow.proof;
    const details=line("details","");
    line("summary",["passed","failed","skipped","unverified"].map(k=>proof.filter(p=>p.status===k).length+" "+k).join(" · "),details);
    for(const p of proof)line("p",p.task+" · "+p.role+" · "+p.status+(p.peakMiB?" · "+p.peakMiB+" MiB":"")+" · "+(p.role==="baseline regression"?p.baseRevision:p.revision),details);
    if(m.flow.interruptions)line("p","Recovered runs · "+m.flow.interruptions);
  };
  paint(mission);
  // Update only this card so an open draft in another card keeps its inputs.
  const poll=async()=>{
    if(!card.isConnected||!document.getElementById("activityModal")?.classList.contains("open"))return;
    try{
      const response=await fetch("/api/missions?id="+encodeURIComponent(mission.id));
      if(!response.ok)throw Error();
      const {mission:latest}=await response.json();
      if(!card.isConnected)return;
      if(!["running","verifying"].includes(latest.state)){
        const next=document.createElement("div");
        next.className="orch-card";
        next.setAttribute("role","status");
        next.textContent=latest.state+" · "+(latest.reason||latest.objective);
        const refresh=document.createElement("button");
        refresh.className="btn btn-secondary btn-sm";
        refresh.textContent=latest.state==="ready_for_review"?"Open review":"Refresh missions";
        refresh.onclick=()=>refreshActivityData();
        next.append(refresh);
        workflowProgress(next,latest);
        card.replaceWith(next);
        return;
      }
      if(latest.version!==mission.version){Object.assign(mission,latest);paint(latest);}
    }catch{if(!card.isConnected)return;}
    setTimeout(poll,1500);
  };
  if(["running","verifying"].includes(mission.state))setTimeout(poll,1200);
}

function formattingPlan(base){
  const tasks=base.write.map((path,i)=>{
    const file=JSON.stringify(path);
    return {id:"format"+(i+1),deps:[],write:[path],criterion:"Remove trailing spaces and tabs from "+path,
      edit:"const f="+file+";project.write(f,project.read(f).replace(/[ \\t]+$/gm,''));return 'edited';",
      check:"return /[ \\t]+$/m.test(project.read("+file+"))?'FAIL':'PASS';",
      review:"return project.read("+file+").split(/\\r?\\n/).every(s=>!s.endsWith(' ')&&!s.endsWith('\\t'))?'PASS':'FAIL';"};
  });
  return {kind:"logic",tasks,integration:"return "+JSON.stringify(base.write)+".every(f=>!/[ \\t]+$/m.test(project.read(f)))?'PASS':'FAIL';"};
}

function sandboxControls(card,mission,projects) {
  if (mission.folder) {
    const result=document.createElement("p");
    result.textContent="Approved copies saved in "+mission.folder+". Original files unchanged.";
    card.append(result);
    return;
  }
  if (!["draft","ready_for_review"].includes(mission.state)) return;
  const project=projects.find(p=>p.id===mission.policy.projectId);
  const panel=document.createElement("details");
  panel.className="sandbox-panel";
  card.append(panel);
  function add(tag,content,parent=panel) {
    const el=document.createElement(tag);
    el.textContent=content;
    parent.append(el);
    return el;
  }
  add("summary", "Advanced · Offline sandbox & self-tests · "+(project?.name || "Project required"));
  if (!project) {
    add("p","Create a draft with a registered project to enable isolated edits.");
    return;
  }
  add("p",project.path);
  const message=add("p","");
  message.setAttribute("role","status");
  async function request(op,data={}) {
    const res=await fetch("/api/sandbox",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({id:mission.id,version:mission.version,op,...data})});
    const result=await res.json();
    if(!res.ok)throw Error(result.error || "Request rejected");
    return result;
  }
  function action(label,fn) {
    const button=add("button",label);
    button.className="btn btn-secondary btn-sm";
    button.type="button";
    button.onclick=async()=>{
      button.disabled=true;
      message.textContent="Working…";
      try {await fn();message.textContent="";}
      catch(err){message.textContent=err.message;}
      finally {button.disabled=false;}
    };
    return button;
  }
  function show(base,patch) {
    const after=new Map(patch);
    return "Revision "+base.revision+"\n"+base.files.map(([path,text])=>
      "\n"+path+(base.write.includes(path)?" · writable":" · read only")+"\n"+text+
      (after.has(path)?"\n\nProposed "+path+"\n"+after.get(path):"")).join("\n");
  }
  if(mission.state==="ready_for_review"){
    if(!mission.sandbox)return;
    if(mission.sandbox.engine==="pi") add("p",mission.tasks[0].evidence);
    add("p",mission.evidence.join(" ")+" · Approval expires "+new Date(mission.sandbox.expires).toLocaleTimeString());
    if(mission.flow?.kind==="self")add("p","The isolated suite covers only the selected regression preset. It does not verify the whole application. Review the exact changes and run the remaining regressions before adoption.");
    if(mission.flow)add("p","Risk · The supplied scripts cover only the listed criteria. Review the full before and after text. Roll back by discarding the new review folder. Nothing is installed.");
    const view=add("pre","");
    action("Review changes",async()=>{
      const {base,patch,candidate}=await request("review");
      view.textContent=show(base,patch);
      if(mission.flow){
        // Quoted strings keep spaces, line endings and missing final newlines visible.
        const before=new Map(base.files);
        const diff=patch.map(([name,text])=>{
          const a=before.get(name).split(/(?<=\n)/),b=text.split(/(?<=\n)/);
          let start=0,end=0;
          while(start<a.length&&start<b.length&&a[start]===b[start])start++;
          while(end<a.length-start&&end<b.length-start&&a[a.length-1-end]===b[b.length-1-end])end++;
          return [name+" · from line "+(start+1),
            ...a.slice(start,a.length-end).map(x=>"- "+JSON.stringify(x)),
            ...b.slice(start,b.length-end).map(x=>"+ "+JSON.stringify(x))].join("\n");
        }).join("\n\n");
        view.textContent="Changed lines · "+candidate+"\n"+diff+"\n\n"+view.textContent;
      }
      approve.hidden=false;
      approve.onclick=async()=>{
        approve.disabled=true;
        try {await request("import",{revision:base.revision,candidate});await refreshActivityData();}
        catch(err){message.textContent=err.message;}
      };
    });
    add("p","Approval saves changed files in a new project subfolder. Existing files stay untouched.");
    const approve=add("button","Approve and save copies");
    approve.className="btn btn-primary btn-sm";
    approve.hidden=true;
    return;
  }
  add("p","Choose exact paths, one per line. Offline mode runs your script locally. Pi runs in Windows isolation with no shell or direct network access.");
  const engine=add("select","");
  engine.className="form-select";
  engine.setAttribute("aria-label","Sandbox engine");
  add("option","Offline JavaScript",engine).value="offline";
  add("option","Trim trailing spaces · offline",engine).value="trim";
  add("option","Normalize line endings to LF · offline",engine).value="lf";
  add("option","Pi CLI · Windows · Groq",engine).value="pi";
  add("option","Offline task plan · automatic checks",engine).value="workflow";
  add("option","AI plan · independent review",engine).value="ai";
  add("option","JARVIS · coordinator regression",engine).value="self";
  add("option","JARVIS · routing regression",engine).value="routing";
  add("option","JARVIS · phone broker regression",engine).value="desk";
  function field(title,hint) {
    const label=add("label",title);
    const el=add("textarea","",label);
    el.className="form-input";
    el.spellcheck=false;
    el.placeholder=hint;
    return el;
  }
  const read=field("Files to share","src/example.js");
  const write=field("Writable subset","src/example.js");
  const source=field("Edit script · JavaScript",'project.write("src/example.js", "return 42;"); return "done";');
  const check=field("Independent check · return PASS on success",'return Function(project.read("src/example.js"))() === 42 ? "PASS" : "FAIL";');
  const planField=field("Offline plan · JSON","Preview files to generate an editable formatting plan.");
  planField.rows=12;
  planField.parentElement.hidden=true;
  const isRegression=()=>["self","routing","desk"].includes(engine.value);
  const regressionGuide=add("p","A separate copy of the listed modules runs against the selected regression tests before and after the edit. Select the writable subset, preview the files and replace the formatting example with your change. Only review copies can be saved.");
  regressionGuide.hidden=true;
  const guide=add("p","The starter plan trims trailing spaces. Edit it before starting. Each task owns its files and may include repair and alternate scripts. Checks and separate review scripts must return PASS. The service keeps running after this window closes. No provider calls.");
  guide.hidden=true;
  const ask=add("button","Ask before each task");
  ask.type="button";ask.className="btn btn-secondary btn-sm";ask.hidden=true;
  ask.onclick=()=>{
    try{
      const plan=JSON.parse(planField.value);
      if(!Array.isArray(plan.tasks)||!plan.tasks.length)throw Error();
      const enable=!plan.tasks.every(t=>t.confirmBeforeRun);
      for(const task of plan.tasks){if(enable)task.confirmBeforeRun=true;else delete task.confirmBeforeRun}
      planField.value=JSON.stringify(plan,null,2);
      ask.textContent=enable?"Remove task confirmations":"Ask before each task";
      message.textContent=enable?"Each task will wait for your confirmation in Inbox or your paired phone. The original 15-minute limit still applies.":"Check the updated plan before starting.";
    }catch{message.textContent="Preview the files and enter a valid plan first."}
  };
  const aiGuide=add("p","Check the coordinator on this draft and confirm free access for at least two different router models in Settings → Keys. Preview the files, then request a plan. Read all proposed scripts before approving the run.");
  aiGuide.hidden=true;
  const alternateLabel=add("label","");
  const alternateInput=add("input","",alternateLabel);
  alternateInput.type="checkbox";
  const alternateInfo=add("span","",alternateLabel);
  alternateLabel.hidden=true;
  let proposal;
  const memberName=m=>m.model+" at "+m.origin;
  function resetProposal(){
    proposal=null;
    alternateLabel.hidden=true;
    alternateInput.checked=false;
    if(engine.value==="ai")planField.value="";
  }
  const consent=add("label","");
  const approved=add("input","",consent);
  approved.type="checkbox";
  consent.append(" I verified my Groq account is on a free plan. Send this objective and the previewed files to openai/gpt-oss-120b once. This uses quota.");
  consent.hidden=true;
  approved.disabled=true;
  const names=el=>el.value.split("\n").map(x=>x.trim()).filter(Boolean);
  let preview;
  action("Preview files",async()=>{
    resetProposal();
    const scope={read:names(read),write:names(write)};
    approved.checked=false;
    const base=await request("preview",{scope});
    if(JSON.stringify(scope)!==JSON.stringify({read:names(read),write:names(write)}))return;
    view.textContent=show(base);
    preview={scope,revision:base.revision};
    if((engine.value==="workflow"||isRegression())&&!planField.value.trim()){
      const starter=formattingPlan(base);
      if(isRegression())starter.kind="self";
      planField.value=JSON.stringify(starter,null,2);
    }
    approved.disabled=false;
    run.disabled=engine.value==="ai";
    generatePlan.disabled=false;
    if(engine.value==="ai"&&mission.proposal?.hash&&mission.proposal.revision===preview.revision){
      const selected=preview;
      const restored=await request("ai_restore",selected);
      if(preview===selected&&engine.value==="ai")showProposal(restored.team,restored.plan);
    }
  });
  const view=add("pre","");
  function showProposal(team,plan){
    proposal={team,plan:plan};
    planField.value=JSON.stringify(plan,null,2);
    alternateLabel.hidden=!team.alternate;
    if(team.alternate)alternateInfo.textContent=" Allow one reassignment to "+memberName(team.alternate)+" after two distinct failures. Up to two requests, including a synthetic check.";
    run.disabled=false;
    aiGuide.textContent="Plan ready for inspection. Planner · "+memberName(team.planner)+" · Independent review · "+memberName(team.reviewer)+".";
  }
  const generatePlan=action("Request AI plan",async()=>{
    const selected=preview;
    if(!selected||engine.value!=="ai")throw Error("Preview your selected files first.");
    const {team}=await request("ai_team",selected);
    if(selected!==preview||engine.value!=="ai")return;
    if(!confirm("Send the objective and previewed files to "+memberName(team.planner)+" for one planning request? This consumes quota. No scripts will run yet. The proposed reviewer is "+memberName(team.reviewer)+"."))return;
    resetProposal();
    run.disabled=true;
    let generated;
    try{generated=await request("ai_plan",{...selected,team,authorize:true});}
    catch(error){
      const state=await fetch("/api/missions?id="+encodeURIComponent(mission.id));
      if(state.ok)mission.version=(await state.json()).mission.version;
      throw error;
    }
    mission.version=generated.version;
    if(selected!==preview||engine.value!=="ai")return;
    mission.proposal={revision:selected.revision,hash:true,scope:selected.scope};
    showProposal(team,generated.plan);
  });
  generatePlan.hidden=true;
  generatePlan.disabled=true;
  const run=action("Run isolated edit",async()=>{
    stop.hidden=false;
    const controls=Array.from(card.children).filter(el=>el.tagName==="BUTTON");
    controls.forEach(el=>el.disabled=true);
    const pattern=engine.value==="trim"?"/[ \\t]+$/gm":"/\\r\\n?/g";
    const paths=JSON.stringify(preview.scope.write);
    const preset=engine.value==="trim" || engine.value==="lf";
    const local=preset?{
      source:"for(const file of "+paths+") project.write(file,project.read(file).replace("+pattern+","+JSON.stringify(engine.value==="trim"?"":"\n")+")); return 'done';",
      check:"return "+paths+".every(file=>!"+pattern+".test(project.read(file)))?'PASS':'FAIL';"
    }:{source:source.value};
    const edit=engine.value==="pi"?{engine:"pi",consent:"openai/gpt-oss-120b",freeAccountConfirmed:approved.checked}:local;
    try {
      const authorizeSelf=plan=>plan.kind==="self"&&confirm("Run the baseline and candidate in two disposable Windows containers with the trusted JARVIS regression suite for this file list? This runs the selected TypeScript modules with synthetic data. No installation or host access is granted.");
      if(engine.value==="ai"){
        if(!proposal)throw Error("Request a plan first.");
        const {team,plan}=proposal;
        const allow=!!team.alternate&&alternateInput.checked;
        if(!confirm("Run these scripts in the sandbox for up to 15 minutes? Send the objective, selected files, changes, criteria and evidence to "+memberName(team.reviewer)+" after local checks pass. Includes a synthetic check and one review."+(allow?" If needed, send the objective, task criterion and working snapshot to "+memberName(team.alternate)+" for a synthetic check and one replacement attempt.":"")+" Uses quota. No automatic import."))return;
        await request("workflow",{...preview,plan,authorize:true,authorizeReview:true,authorizeAlternate:allow,authorizeSelf:authorizeSelf(plan)});
      }else if((engine.value==="workflow"||isRegression())){
        const plan=JSON.parse(planField.value);
        if(isRegression()&&plan.kind!=="self")throw Error("Keep the plan kind set to self for regression runs.");
        if(!confirm("Run these offline scripts for up to 15 minutes? Only approved copies can be saved. The original files will stay unchanged."))return;
        await request("workflow",{...preview,plan,authorize:true,authorizeSelf:authorizeSelf(plan)});
      }else await request("run",{...preview,check:check.value,...edit});
    }
    catch(error){
      const state=await fetch("/api/missions?id="+encodeURIComponent(mission.id));
      if(state.ok && (await state.json()).mission.state!=="draft")await refreshActivityData();
      throw error;
    }
    finally {stop.hidden=true;controls.forEach(el=>el.disabled=false);approved.checked=false;}
    await refreshActivityData();
  });
  const stop=action("Stop run",async()=>{await request("stop");});
  stop.hidden=true;
  let savedInputs, presetVersion=0;
  engine.onchange=async()=>{
    const version=++presetVersion;
    const self=isRegression();
    const profile=engine.value==="self"?"coordinator":engine.value;
    const routing=profile==="routing";
    const desk=profile==="desk";
    regressionGuide.hidden=!self;
    if(self){
      savedInputs??=[read.value,write.value,planField.value];
      read.value=write.value=planField.value="";
    }else if(savedInputs){
      [read.value,write.value,planField.value]=savedInputs;
      savedInputs=null;
    }
    read.readOnly=self;
    const cli=engine.value==="pi";
    source.parentElement.hidden=engine.value!=="offline";
    check.parentElement.hidden=!cli && engine.value!=="offline";
    const ai=engine.value==="ai";
    if(planField.readOnly||ai)planField.value="";
    planField.readOnly=ai;
    planField.parentElement.firstChild.textContent=ai?"Proposed plan · read only":"Offline plan · JSON";
    aiGuide.hidden=generatePlan.hidden=!ai;
    consent.hidden=!cli;
    const workflow=self||engine.value==="workflow";
    planField.parentElement.hidden=!workflow&&!ai;
    guide.hidden=!workflow||self;
    ask.hidden=guide.hidden;
    run.textContent=self?(desk?"Run phone broker regression":routing?"Run routing regression":"Run coordinator regression"):ai?"Approve plan and review":workflow?"Start offline plan":cli?"Run Pi CLI":"Run isolated edit";
    read.oninput();
    if(self){
      try{
        const scope=await request("regression_scope",{profile});
        if(version!==presetVersion)return;
        read.value=scope.read.join("\n");
        write.value=scope.target;
        read.rows=scope.read.length;
        regressionGuide.textContent=(desk
          ?"Checks Telegram pairing, owner binding, offline redelivery, lock contention, voice confirmation and stop controls. Coordinator, sandbox and runtime helpers are read-only."
          :routing
          ?"Checks command routing, response length and CLI allowance selection. The sandbox policy is read-only."
          :"Checks coordinator handoffs, shared quotas, review reserves and rate limits.")+
          " Both versions run in separate Windows containers. Select writable files, preview and replace the sample edit. Approval saves a separate copy.";
        message.textContent="";
      }catch(error){if(version===presetVersion)message.textContent=error.message;}
    }
  };
  read.oninput=write.oninput=()=>{resetProposal();generatePlan.disabled=true;approved.disabled=true;approved.checked=false;run.disabled=true;view.textContent="";preview=null;};
  if(mission.proposal){
    engine.value="ai";
    engine.onchange();
    read.value=mission.proposal.scope.read.join("\n");
    write.value=mission.proposal.scope.write.join("\n");
    aiGuide.textContent=mission.proposal.hash?"Preview the same files to restore your saved plan without using quota.":"No verified plan was returned. Check usage before explicitly requesting another plan.";
  }
  read.oninput();
}

async function refreshActivityData() {
  const tasksPane = document.getElementById("tasksPane");
  const orchList = document.getElementById("orchListContainer");
  const runsPane = document.getElementById("runsPane");
  const projSel = document.getElementById("newOrchProjectSelect");
  try {
    const [tasksRes, orchRes, missionRes, runsRes, projRes] = await Promise.all([
      fetch("/api/tasks"),
      fetch("/api/orchestrations"),
      fetch("/api/missions"),
      fetch("/api/runs"),
      fetch("/api/projects"),
    ]);
    const tasks = tasksRes.ok ? ((await tasksRes.json()).tasks || []) : [];
    const history = orchRes.ok ? await orchRes.json() : {};
    const orchestrations = history.orchestrations || [];
    const runs = runsRes.ok ? ((await runsRes.json()).runs || []) : [];
    const projects = projRes.ok ? ((await projRes.json()).projects || []) : [];

    const missionList = document.getElementById("missionList");
    missionList.replaceChildren();
    if (!missionRes.ok) missionList.textContent = "Could not load saved missions.";
    else for (const mission of await missionRes.json()) {
      const card = document.createElement("div");
      card.className = "orch-card";
      card.dataset.mission = mission.id;
      const title = document.createElement("strong");
      title.textContent = mission.objective;
      const status = document.createElement("p");
      status.textContent = [mission.state, mission.reason].filter(Boolean).join(" · ");
      card.append(title,status);
      const lead=mission.leadership;
      const info=document.createElement("p");
      const leadState=lead?.pending?"Checking transfer":lead?.blocked?"Waiting for a qualified lead":lead?.qualifiedUntil>Date.now()?"Qualified":"Unverified";
      info.textContent=["Coordinator "+(lead?.current||"groq"),lead?.last?.model,"Term "+mission.term,leadState,
        lead?.pin?"Pinned":"",lead?.last&&lead.last.from!==lead.current?"From "+lead.last.from+" ("+lead.last.cause+")":"",
        lead?.next?.replaceAll("_"," ")].filter(Boolean).join(" · ");
      if(mission.flow)workflowProgress(card,mission);else card.append(info);
      if (!["complete","failed","cancelled"].includes(mission.state)) {
        const actions = [mission.state === "paused" ? "resume" : "pause", "cancel"];
        if (mission.returnToDraft && mission.state === "waiting_resources") {
          status.textContent = "Groq quota wait until " + new Date(mission.wakeAt).toLocaleString() + " · A retry needs a new preview and approval.";
          actions.unshift("leave_quota_wait");
        }
        if(mission.state==="draft"&&!lead?.pending){
          actions.unshift("lead_check","lead_pin");
          if(lead?.blocked)actions.unshift("lead_local");
        }
        for (const action of actions) {
          if (mission.sandbox && !mission.flow && ["running","verifying"].includes(mission.state) && action === "pause") continue;
          const button = document.createElement("button");
          button.className = "btn btn-secondary btn-sm";
          button.textContent = action === "leave_quota_wait" ? "Return to draft for offline edits" : action === "cancel" ? "Cancel mission" : action === "pause" ? "Pause" : "Resume";
          if(action==="lead_check")button.textContent="Check coordinator";
          if(action==="lead_pin")button.textContent=lead?.pin?"Unpin coordinator":"Pin current coordinator";
          if(action==="lead_local")button.textContent="Continue locally";
          button.onclick = async () => {
            if(action==="lead_check"&&!confirm("Use up to three confirmed free router pools to check the coordinator? Each request uses quota and sends a synthetic task, counts and an opaque checkpoint reference. No files or goal text are sent."))return;
            button.disabled = true;
            try {
              const response = await fetch("/api/missions", {
                method:"POST", headers:{"Content-Type":"application/json"},
                body:JSON.stringify({op:action, id:mission.id, request:crypto.randomUUID(), version:mission.version,
                  ...(action==="lead_check"?{consent:true}:{}),...(action==="lead_pin"?{pin:lead?.pin?null:lead?.current||"groq"}:{})}),
              });
              if (!response.ok) throw new Error("Refresh to see the latest mission state.");
              await refreshActivityData();
            } catch(error) {status.textContent = error.message; button.disabled = false;}
          };
          card.append(button);
        }
      }
      if(!lead?.pending&&!lead?.blocked)sandboxControls(card,mission,projects);
      missionList.append(card);
    }

    // Populate project selector in orchestration launcher
    if (projSel) {
      projSel.replaceChildren();
      const defOpt = document.createElement("option");
      defOpt.value = "";
      defOpt.textContent = "Default workspace";
      projSel.appendChild(defOpt);
      for (const p of projects) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.git == null ? p.name : `${p.name} (${p.git?.isGitRepo ? (p.git.currentBranch || "git") : "non-git"})`;
        projSel.appendChild(opt);
      }
    }

    // Tasks pane
    if (tasks.length === 0) {
      tasksPane.innerHTML = `<div style="color:var(--text-secondary);font-size:13px;">No tasks yet. Use “Add task” or say “Add task: …” in chat.</div>`;
    } else {
      tasksPane.innerHTML = tasks.map(t => `
        <div class="workspace-item-card">
          <div style="flex:1;min-width:0;">
            <div class="workspace-item-title">${escapeHtml(t.title)}</div>
            <div class="workspace-item-sub">${escapeHtml(t.status)}</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="btn btn-secondary btn-sm task-status" data-id="${escapeHtml(t.id)}" data-next="${t.status === "completed" ? "pending" : "completed"}">${t.status === "completed" ? "Reopen" : "Complete"}</button>
            <button class="icon-del-btn task-del" data-id="${escapeHtml(t.id)}" title="Delete task">×</button>
          </div>
        </div>
      `).join("");
    }

    // Orchestrations pane
    if (orchestrations.length === 0) {
      orchList.innerHTML = `<div style="color:var(--text-secondary);font-size:13px;">No orchestrations yet.</div>`;
    } else {
      orchList.innerHTML = orchestrations.map(snap => {
        const o = snap.orchestration;
        const tList = snap.tasks || [];
        const actions = [];
        if (o.integration_branch) {
          actions.push(`<button class="btn btn-secondary btn-sm orch-diff" data-id="${escapeHtml(o.id)}">View diff</button>`);
          actions.push(`<button class="btn btn-secondary btn-sm orch-review" data-id="${escapeHtml(o.id)}">Second-opinion review</button>`);
        }
        if (o.approval_status === "pending" && o.integration_branch) {
          actions.push(`<button class="btn btn-primary btn-sm orch-action" data-id="${escapeHtml(o.id)}" data-action="approve">Approve merge</button>`);
          actions.push(`<button class="btn btn-secondary btn-sm orch-action" data-id="${escapeHtml(o.id)}" data-action="reject">Reject</button>`);
        }
        if (["planning", "ready", "running"].includes(o.status)) {
          actions.push(`<button class="btn btn-secondary btn-sm orch-action" data-id="${escapeHtml(o.id)}" data-action="cancel">Cancel</button>`);
        }
        return `
          <div class="orch-card">
            ${history.historical ? "<small>Previous run · read only</small>" : ""}
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
              <strong style="font-size:13px;">${escapeHtml(o.goal.slice(0, 90))}</strong>
              <span class="popover-badge">${escapeHtml(o.status)}</span>
            </div>
            <div class="station-card-meta">${o.coordinator_station ? `${escapeHtml(o.coordinator_station)}/${escapeHtml(o.coordinator_model || "default")} · ` : ""}${o.integration_branch ? escapeHtml(o.integration_branch) : "no integration branch"}</div>
            ${o.dirty_warning ? `<div style="font-size:11.5px;color:#fbbf24;margin-top:4px;">${escapeHtml(o.dirty_warning)}</div>` : ""}
            ${o.error ? `<div style="font-size:11.5px;color:#f43f5e;margin-top:4px;">${escapeHtml(o.error)}</div>` : ""}
            <div style="margin-top:6px;">
              ${tList.map(t => `<div class="orch-task-row">[${escapeHtml(t.state)}] ${escapeHtml(t.title)}${t.assigned_station ? ` — ${escapeHtml(t.assigned_station)}/${escapeHtml(t.assigned_model || "default")}` : ""}${t.error ? `<div style="color:#f43f5e;">${escapeHtml(t.error)}</div>` : ""}</div>`).join("")}
            </div>
            ${actions.length && !history.historical ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">${actions.join("")}</div>` : ""}
          </div>
        `;
      }).join("");
    }

    // Runs pane
    if (runs.length === 0) {
      runsPane.innerHTML = `<div style="color:var(--text-secondary);font-size:13px;">No recorded runs.</div>`;
    } else {
      runsPane.innerHTML = runs.map(r => `
        <div class="orch-task-row" style="display:flex;justify-content:space-between;gap:8px;">
          <span>[${escapeHtml(r.status)}] ${escapeHtml(r.route)} · ${escapeHtml(r.modelProvider || "local")}</span>
          <span class="mono-val">${Math.round(r.elapsedMs || 0)}ms</span>
        </div>
      `).join("");
    }
  } catch (e) {
    tasksPane.innerHTML = `<div style="color:#f43f5e;font-size:13px;">Failed to load activity: ${escapeHtml(e.message)}</div>`;
  }
}

document.querySelectorAll("[data-act-tab]").forEach(b => {
  b.addEventListener("click", () => openActivityModal(b.dataset.actTab));
});
document.getElementById("closeActivityBtn")?.addEventListener("click", () => document.getElementById("activityModal").classList.remove("open"));
document.getElementById("refreshActivityBtn")?.addEventListener("click", refreshActivityData);
document.getElementById("btnCloseDiff")?.addEventListener("click", () => { document.getElementById("orchDiffViewer").hidden = true; });

document.getElementById("btnStartOrch")?.addEventListener("click", async () => {
  const goalInput = document.getElementById("newOrchGoalInput");
  const projId = document.getElementById("newOrchProjectSelect").value || undefined;
  const msg = document.getElementById("startOrchMsg");
  const goal = goalInput.value.trim();
  if (!goal) { msg.textContent = "Enter a goal."; return; }
  try {
    const teamRes = await fetch("/api/team");
    const team = teamRes.ok ? await teamRes.json() : null;
    if (team?.allowHostAgents) {
      msg.textContent = "Starting team…";
      const res = await fetch("/api/orchestrations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal, projectId: projId, sessionId: currentSessionId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to start team");
      goalInput.value = "";
      msg.textContent = "Team started.";
      await refreshActivityData();
      return;
    }
    msg.textContent = "Saving…";
    const res = await fetch("/api/missions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({op:"create", id:crypto.randomUUID(),request:crypto.randomUUID(),objective:goal,
        policy:{projectId:projId,sessionId:currentSessionId},revision:"unresolved",criteria:[],budget:0}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to start");
    goalInput.value = "";
    msg.textContent = "Draft saved. Enable Team Agents in Team for autonomous execution, or use Advanced below.";
    await refreshActivityData();
  } catch (err) {
    msg.textContent = err.message;
  }
});

document.getElementById("activityModal")?.addEventListener("click", async (event) => {
  const orchBtn = event.target.closest(".orch-action");
  if (orchBtn) {
    orchBtn.disabled = true;
    try {
      const res = await fetch("/api/orchestrations/" + encodeURIComponent(orchBtn.dataset.id) + "/" + orchBtn.dataset.action, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Action failed");
      await refreshActivityData();
    } catch (err) { orchBtn.disabled = false; setStatus(err.message, "error"); }
    return;
  }
  const diffBtn = event.target.closest(".orch-diff");
  if (diffBtn) {
    const viewer = document.getElementById("orchDiffViewer");
    const title = document.getElementById("orchDiffTitle");
    const pre = document.getElementById("orchDiffPre");
    viewer.hidden = false;
    title.textContent = "Integration diff";
    pre.textContent = "Loading diff…";
    try {
      const res = await fetch("/api/orchestrations/" + encodeURIComponent(diffBtn.dataset.id) + "/diff");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Diff unavailable");
      pre.textContent = [data.stat, "", data.patch].filter(Boolean).join("\n") || "No changes.";
    } catch (err) { pre.textContent = err.message; }
    return;
  }
  const revBtn = event.target.closest(".orch-review");
  if (revBtn) {
    revBtn.disabled = true;
    const viewer = document.getElementById("orchDiffViewer");
    const title = document.getElementById("orchDiffTitle");
    const pre = document.getElementById("orchDiffPre");
    viewer.hidden = false;
    title.textContent = "Cross-agent review";
    pre.textContent = "Requesting second-opinion review…";
    try {
      const res = await fetch("/api/orchestrations/" + encodeURIComponent(revBtn.dataset.id) + "/review", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Review failed");
      title.textContent = "Review · " + (data.reviewer || "agent");
      pre.textContent = data.review || "No review comments.";
    } catch (err) { pre.textContent = err.message; }
    finally { revBtn.disabled = false; }
    return;
  }
  const statusBtn = event.target.closest(".task-status");
  if (statusBtn) {
    statusBtn.disabled = true;
    try {
      const res = await fetch("/api/tasks/" + encodeURIComponent(statusBtn.dataset.id) + "/" + statusBtn.dataset.next, { method: "POST" });
      if (!res.ok) throw new Error("Could not update task");
      await refreshActivityData();
    } catch (err) { statusBtn.disabled = false; setStatus(err.message, "error"); }
    return;
  }
  const delBtn = event.target.closest(".task-del");
  if (delBtn) {
    delBtn.disabled = true;
    await fetch("/api/tasks/" + encodeURIComponent(delBtn.dataset.id), { method: "DELETE" });
    await refreshActivityData();
  }
});

async function openProjectsModal() {
  const modal = document.getElementById("projectsModal");
  const body = document.getElementById("projectsModalBody");
  modal.classList.add("open");
  body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">Loading projects...</div>`;
  try {
    const res = await fetch("/api/projects");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const projects = (await res.json()).projects || [];
    if (projects.length === 0) {
      body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">No registered projects. Add a folder below to select files for offline sandbox runs.</div>`;
      return;
    }
    body.innerHTML = projects.map(p => {
      const gitLabel = p.git == null ? "Scoped file selection · Git checks off" : p.git?.isGitRepo
        ? `Git · ${escapeHtml(p.git.currentBranch || "HEAD")}${p.git.isDirty ? ` · ${p.git.dirtyFiles?.length || 0} uncommitted` : " · clean"}`
        : "Not a Git repo (concurrent writes disabled)";
      return `
        <div class="workspace-item-card">
          <div style="flex:1;min-width:0;">
            <div class="workspace-item-title">${escapeHtml(p.name)}</div>
            <div class="workspace-item-sub">${escapeHtml(p.path || "")}</div>
            <div class="station-card-meta">${gitLabel}</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="btn btn-secondary btn-sm project-use" data-id="${escapeHtml(p.id)}" title="Bind to current chat">Use</button>
            <button class="icon-del-btn project-del" data-id="${escapeHtml(p.id)}" title="Remove project">×</button>
          </div>
        </div>
      `;
    }).join("");
  } catch (e) {
    body.innerHTML = `<div style="color: #f43f5e; font-size: 13px;">Failed to load projects: ${escapeHtml(e.message)}</div>`;
  }
}

document.querySelectorAll(".orch-tpl").forEach(btn => {
  btn.addEventListener("click", () => {
    const input = document.getElementById("newOrchGoalInput");
    input.value = btn.dataset.tpl;
    input.focus();
  });
});

document.getElementById("btnBootstrapProject")?.addEventListener("click", async () => {
  const dirInput = document.getElementById("bootProjectDirInput");
  const stackSel = document.getElementById("bootProjectStackSelect");
  const descInput = document.getElementById("bootProjectDescInput");
  const msg = document.getElementById("bootProjectMsg");
  const targetDir = dirInput.value.trim();
  if (!targetDir) { msg.textContent = "Enter a folder path."; return; }
  msg.textContent = "Initializing Git repo…";
  try {
    const res = await fetch("/api/projects/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetDir,
        stack: stackSel.value,
        description: descInput.value.trim() || undefined,
        sessionId: currentSessionId !== "default" ? currentSessionId : undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Bootstrap failed");
    dirInput.value = "";
    descInput.value = "";
    msg.textContent = `Created (${(data.initialCommit || "").slice(0, 7)}).`;
    await openProjectsModal();
    await loadSessions();
  } catch (err) {
    msg.textContent = err.message;
  }
});

document.getElementById("projectsModalBody")?.addEventListener("click", async (event) => {
  const useBtn = event.target.closest(".project-use");
  if (useBtn && currentSessionId && currentSessionId !== "default") {
    await fetch("/api/session/" + encodeURIComponent(currentSessionId) + "/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: useBtn.dataset.id }),
    });
    await loadSessions();
    setStatus("Active project updated", "ready");
    return;
  }
  const del = event.target.closest(".project-del");
  if (!del) return;
  del.disabled = true;
  await fetch("/api/projects/" + encodeURIComponent(del.dataset.id), { method: "DELETE" });
  await openProjectsModal();
});

async function openMemoriesModal() {
  const modal = document.getElementById("memoriesModal");
  const body = document.getElementById("memoriesModalBody");
  modal.classList.add("open");
  body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">Loading memories...</div>`;
  try {
    const res = await fetch("/api/memories");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const memories = (await res.json()).memories || [];
    if (memories.length === 0) {
      body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">No memories stored.</div>`;
      return;
    }
    body.innerHTML = memories.map(m => `
      <div class="workspace-item-card">
        <div style="flex:1;min-width:0;">
          <div class="workspace-item-title">[${escapeHtml(m.category)}] ${escapeHtml(m.key)}</div>
          <div class="workspace-item-sub">${escapeHtml(m.content)}</div>
        </div>
        <button class="icon-del-btn memory-del" data-id="${escapeHtml(m.id)}" title="Delete memory">×</button>
      </div>
    `).join("");
  } catch (e) {
    body.innerHTML = `<div style="color: #f43f5e; font-size: 13px;">Failed to load memories: ${escapeHtml(e.message)}</div>`;
  }
}

document.getElementById("memoriesModalBody")?.addEventListener("click", async (event) => {
  const del = event.target.closest(".memory-del");
  if (!del) return;
  del.disabled = true;
  await fetch("/api/memories/" + encodeURIComponent(del.dataset.id), { method: "DELETE" });
  await openMemoriesModal();
});

document.querySelectorAll("[data-draft]").forEach(button => {
  button.onclick = () => {
    button.closest(".modal-overlay").classList.remove("open");
    promptInput.value = button.dataset.draft;
    promptInput.focus();
  };
});

function bindFolderPicker(buttonId, inputId, msgId) {
  const btn = document.getElementById(buttonId);
  const input = document.getElementById(inputId);
  const msg = msgId ? document.getElementById(msgId) : null;
  if (!btn || !input) return;
  if (typeof window.desktopAPI?.pickFolder !== "function") {
    btn.hidden = true;
    return;
  }
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const selected = await window.desktopAPI.pickFolder();
      if (selected) {
        input.value = selected;
        input.focus();
        if (msg) msg.textContent = "";
      }
    } catch (err) {
      if (msg) msg.textContent = err?.message || "Could not open folder picker.";
      else setStatus(err?.message || "Could not open folder picker.", "error");
    } finally {
      btn.disabled = false;
    }
  });
}
bindFolderPicker("btnBrowseBootProject", "bootProjectDirInput", "bootProjectMsg");
bindFolderPicker("btnBrowseProject", "newProjectPathInput", "registerProjectMsg");

document.getElementById("btnRegisterProject")?.addEventListener("click", async () => {
  const input = document.getElementById("newProjectPathInput");
  const msg = document.getElementById("registerProjectMsg");
  const p = input.value.trim();
  if (!p) {
    if (msg) msg.textContent = "Enter or browse for a folder path.";
    return;
  }
  if (msg) msg.textContent = "Registering project…";
  try {
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: p }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to register project");
    input.value = "";
    if (msg) msg.textContent = "Project registered.";
    await openProjectsModal();
  } catch (err) {
    if (msg) msg.textContent = err.message;
    setStatus(err.message, "error");
  }
});

document.getElementById("closeProjectsBtn")?.addEventListener("click", () => document.getElementById("projectsModal").classList.remove("open"));
document.getElementById("refreshProjectsBtn")?.addEventListener("click", openProjectsModal);
document.getElementById("closeMemoriesBtn")?.addEventListener("click", () => document.getElementById("memoriesModal").classList.remove("open"));
document.getElementById("refreshMemoriesBtn")?.addEventListener("click", openMemoriesModal);

// Settings Modal (5 Clean Tabs: Routing | Stations | Keys | Voice & Look | System)
const settingsModal = document.getElementById("settingsModal");
const railSettingsBtn = document.getElementById("railSettingsBtn");
const closeSettingsBtn = document.getElementById("closeSettingsBtn");
const popoverOpenSettingsModels = document.getElementById("popoverOpenSettingsModels");

async function loadUsage(change) {
  const host=document.getElementById("usagePanel");
  host.replaceChildren();
  const add=(tag,text,parent=host)=>{
    const el=document.createElement(tag);
    el.textContent=text;
    parent.append(el);
    return el;
  };
  add("h3","Model access & usage");
  const refresh=add("button","Refresh");
  refresh.className="btn btn-sm btn-secondary";
  refresh.onclick=()=>loadUsage();
  const date=ms=>ms?new Date(ms).toLocaleString():"unknown";
  try {
    const res=await fetch("/api/usage",change?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(change)}:{});
    if(!res.ok)throw Error();
    const {accounts,routes,reserve}=await res.json();
    add("p","Only confirm models your account can use without charges. Confirmation permits chat and coordination for 24 hours. Pi still needs approval for each edit.");
    if(!accounts.length)add("p","No free-tier endpoints with a configured key.");
    for(const a of accounts){
      const row=add("div","");
      row.className="usage-row";
      add("strong",a.provider+" / "+a.model,row);
      add("div",a.origin+" · pool "+a.pool,row);
      const active=a.until>Date.now();
      add("div",active?"Confirmed until "+date(a.until):"Free access unconfirmed",row);
      const button=add("button",active?"Revoke":"Confirm free access for 24h",row);
      button.className="btn btn-secondary btn-sm";
      button.onclick=()=>loadUsage({id:a.id,enabled:!active});
      if(active && routes.some(r=>r.provider===a.provider && r.pool===a.pool && r.windows.some(w=>w.stale))){
        const renew=add("button","Reconfirm for 24h and refresh on next call",row);
        renew.className="btn btn-secondary btn-sm";
        renew.onclick=()=>loadUsage({id:a.id,enabled:true});
      }
    }
    add("h4","Shared allowances · "+reserve+"% reserve");
    if(!routes.length)add("p","No requests recorded yet. Remaining usage unknown.");
    for(const r of routes){
      const row=add("div","");row.className="usage-row";
      add("strong",r.cli+" · "+r.model,row);
      add("div",r.provider+" / "+r.pool+" · "+r.price+" · "+r.pending.requests+" pending",row);
      if(r.reviewTokens)add("div",r.reviewCount+" pending review(s) · "+r.reviewTokens+" tokens",row);
      if(!r.windows.length)add("div","Remaining usage unknown",row);
      for(const w of r.windows)add("div",w.name+" · "+(w.stale?"stale":w.left+" of "+w.limit+" remaining")+" · reset "+date(w.reset),row);
      if(r.cooldown)add("div","Cooling down until "+date(r.cooldown),row);
      if(r.last?.passed!=null)add("div",r.last.passed?"Edit passed validation":"Edit failed validation",row);
      if(r.last)add("div",r.last.role+" · "+r.last.status+" · "+(r.last.actual??"unknown")+" tokens",row);
    }
  }catch{add("p","Usage unavailable. Refresh to retry.");}
}

function openSettings(tabId = "routingTab") {
  if(tabId==="keysTab")loadUsage();
  toggleNavigation(false);
  closeAllPopovers();
  if (tabId === "systemTab") { refreshHealth(); refreshLocalChatInfo(); }
  if (tabId === "routingTab" || tabId === "keysTab") loadOrchestrationConfig();
  if (tabId === "stationsTab") renderCodingStations(false);
  settingsModal.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === tabId));
  settingsModal.querySelectorAll(".tab-content").forEach(c => { c.style.display = c.id === tabId ? "block" : "none"; });
  settingsModal.classList.add("open");
}

settingsModal.querySelectorAll("[data-tab]").forEach(b => {
  b.addEventListener("click", () => openSettings(b.dataset.tab));
});

const weightMap = [
  ["wSuccess", "wSuccessVal", "successRate"],
  ["wSuit", "wSuitVal", "taskSuitability"],
  ["wQuota", "wQuotaVal", "remainingQuota"],
  ["wLat", "wLatVal", "latency"],
  ["wCost", "wCostVal", "cost"],
];
for (const [id, labelId] of weightMap) {
  document.getElementById(id)?.addEventListener("input", (e) => {
    document.getElementById(labelId).textContent = `${e.target.value}%`;
  });
}

async function loadOrchestrationConfig() {
  try {
    const [cfgRes, stRes] = await Promise.all([
      fetch("/api/orchestration/config"),
      fetch("/api/stations"),
    ]);
    if (!cfgRes.ok) return;
    const cfg = await cfgRes.json();
    const stations = stRes.ok ? ((await stRes.json()).stations || []) : [];

    const stats = cfg.stats || {};
    const latText = stats.medianMs != null ? `p50 ${stats.medianMs}ms · p95 ${stats.p95Ms ?? "-"}ms · timeouts ${stats.timeoutCount || 0}` : "no requests yet";
    const usageTokens = (cfg.usageToday || []).reduce((acc, u) => acc + (u.total_tokens || 0), 0);
    const sumEl = document.getElementById("routerSummaryLine");
    if (sumEl) sumEl.textContent = `Primary: ${cfg.router.primary.provider}/${cfg.router.primary.model} · ${latText} · ${usageTokens} tokens today`;

    const modeSel = document.getElementById("orchModeSelect");
    modeSel.value = cfg.orchestration.mode || "auto";
    document.getElementById("orchMaxWorkers").value = cfg.orchestration.maxConcurrentWorkers || 4;
    document.getElementById("orchFreeOnlyCheck").checked = cfg.router.freeOnly !== false;
    document.getElementById("orchAutoCheck").checked = cfg.orchestration.automatic !== false;
    const strictDeepEl = document.getElementById("orchStrictFreeDeepAICheck");
    if (strictDeepEl) strictDeepEl.checked = cfg.orchestration.strictFreeDeepAI !== false;
    const bgEl = document.getElementById("orchBackgroundCheck");
    if (bgEl) bgEl.checked = cfg.orchestration.backgroundCoding !== false;
    const maxContEl = document.getElementById("orchMaxCont");
    if (maxContEl) maxContEl.value = cfg.orchestration.maxContinuationTurnsPerTask ?? 5;
    const effEl = document.getElementById("orchSupEffort");
    if (effEl) effEl.value = cfg.orchestration.supervisorReasoningEffort || "medium";
    const allowedArr = Array.isArray(cfg.orchestration.allowedStations) ? cfg.orchestration.allowedStations : [];
    const allowedSet = new Set(allowedArr);
    document.querySelectorAll("#orchAllowedStations input[type='checkbox']").forEach((cb) => {
      cb.checked = allowedSet.size === 0 ? true : allowedSet.has(cb.value);
    });

    const w = cfg.router.weights || {};
    for (const [id, labelId, key] of weightMap) {
      const pct = Math.round((w[key] ?? 0) * 100);
      const el = document.getElementById(id);
      if (el) el.value = String(pct);
      const lbl = document.getElementById(labelId);
      if (lbl) lbl.textContent = `${pct}%`;
    }

    const manualGroup = document.getElementById("manualModelGroup");
    const manualSel = document.getElementById("manualModelSelect");
    manualSel.replaceChildren();
    for (const s of stations) {
      for (const m of s.models || []) {
        if (m.availabilityStatus !== "available") continue;
        const opt = document.createElement("option");
        opt.value = JSON.stringify({ stationId: s.id, modelId: m.modelId });
        opt.textContent = `${s.displayName} — ${m.displayName}`;
        if (cfg.orchestration.manualSelection?.stationId === s.id && cfg.orchestration.manualSelection?.modelId === m.modelId) {
          opt.selected = true;
        }
        manualSel.appendChild(opt);
      }
    }
    if (!manualSel.options.length) {
      const opt = document.createElement("option");
      opt.disabled = true;
      opt.textContent = "No automated models available";
      manualSel.appendChild(opt);
    }
    manualGroup.style.display = modeSel.value === "manual" ? "block" : "none";

    const credContainer = document.getElementById("credentialsList");
    credContainer.replaceChildren();
    for (const c of cfg.credentials || []) {
      const row = document.createElement("div");
      row.className = "cred-row";
      row.innerHTML = `
        <div class="cred-head">
          <strong>${escapeHtml(c.label)}</strong>
          <span class="popover-badge ${c.configured ? "free" : ""}">${c.configured ? escapeHtml("Configured · " + c.source) : "Not configured"}</span>
        </div>
        <div style="font-size:11px;color:var(--text-subtle);">${escapeHtml(c.freeTierNote)}</div>
        <div class="cred-input-row">
          <input type="password" class="form-input" data-cred-input="${escapeHtml(c.name)}" placeholder="Enter ${escapeHtml(c.name)} (write-only)" autocomplete="off">
          <button class="btn btn-secondary btn-sm" type="button" data-cred-save="${escapeHtml(c.name)}">Save</button>
          ${c.configured ? `<button class="btn btn-secondary btn-sm" type="button" data-cred-del="${escapeHtml(c.name)}">Clear</button>` : ""}
        </div>
      `;
      credContainer.appendChild(row);
    }
  } catch {}
}

document.getElementById("orchModeSelect")?.addEventListener("change", (e) => {
  document.getElementById("manualModelGroup").style.display = e.target.value === "manual" ? "block" : "none";
});

document.getElementById("btnSaveOrchConfig")?.addEventListener("click", async () => {
  const msg = document.getElementById("orchSaveMsg");
  msg.textContent = "Saving…";
  const mode = document.getElementById("orchModeSelect").value;
  let manualSelection;
  if (mode === "manual") {
    try { manualSelection = JSON.parse(document.getElementById("manualModelSelect").value); } catch {}
  }
  const freeOnly = document.getElementById("orchFreeOnlyCheck").checked;
  const automatic = document.getElementById("orchAutoCheck").checked;
  const strictFreeDeepAI = document.getElementById("orchStrictFreeDeepAICheck")?.checked !== false;
  const backgroundCoding = document.getElementById("orchBackgroundCheck")?.checked !== false;
  const maxConcurrentWorkers = Number(document.getElementById("orchMaxWorkers").value) || 3;
  const maxContinuationTurnsPerTask = Math.max(0, Math.min(12, Number(document.getElementById("orchMaxCont")?.value ?? 5)));
  const supervisorReasoningEffort = document.getElementById("orchSupEffort")?.value || "medium";
  const allStationBoxes = Array.from(document.querySelectorAll("#orchAllowedStations input[type='checkbox']"));
  const checkedStations = allStationBoxes.filter((cb) => cb.checked).map((cb) => cb.value);
  const allowedStations = checkedStations.length === allStationBoxes.length ? [] : checkedStations;
  const weights = {};
  for (const [id, , key] of weightMap) {
    weights[key] = (Number(document.getElementById(id)?.value) || 0) / 100;
  }
  try {
    const res = await fetch("/api/orchestration/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        router: { freeOnly, weights },
        cloudChat: { freeOnly },
        orchestration: {
          mode,
          automatic,
          maxConcurrentWorkers,
          strictFreeDeepAI,
          backgroundCoding,
          quietUntilComplete: backgroundCoding,
          maxContinuationTurnsPerTask,
          supervisorReasoningEffort,
          allowedStations,
          ...(manualSelection ? { manualSelection } : {}),
        },
      }),
    });
    if (!res.ok) throw new Error("Failed to save");
    msg.textContent = "Saved.";
    await refreshHealth();
  } catch (err) {
    msg.textContent = err.message;
  }
});

document.getElementById("credentialsList")?.addEventListener("click", async (event) => {
  const delBtn = event.target.closest("[data-cred-del]");
  if (delBtn) {
    const name = delBtn.dataset.credDel;
    if (!window.confirm(`Remove saved ${name}?`)) return;
    await fetch("/api/credentials/" + encodeURIComponent(name), { method: "DELETE" });
    await loadOrchestrationConfig();
    await refreshHealth();
    return;
  }
  const btn = event.target.closest("[data-cred-save]");
  if (!btn) return;
  const name = btn.dataset.credSave;
  const input = document.querySelector(`[data-cred-input="${name}"]`);
  const value = input?.value || "";
  btn.disabled = true;
  try {
    const res = await fetch("/api/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, value, persist: true }),
    });
    if (!res.ok) throw new Error("Failed to save credential");
    if (input) input.value = "";
    await loadOrchestrationConfig();
    await refreshHealth();
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    btn.disabled = false;
  }
});

async function refreshLocalChatInfo() {
  const infoEl = document.getElementById("localChatCleanupInfo");
  const btn = document.getElementById("btnCleanupLocalChat");
  if (!infoEl || !btn) return;
  try {
    const res = await fetch("/api/system/local-chat");
    if (!res.ok) return;
    const info = await res.json();
    if (!info.verified) {
      infoEl.textContent = "Local chat directory verification failed";
      btn.hidden = true;
    } else if (!info.exists || info.fileCount === 0) {
      infoEl.textContent = "No obsolete local chat cache found";
      btn.hidden = true;
    } else {
      const mb = (info.totalBytes / (1024 * 1024)).toFixed(1);
      infoEl.textContent = `Obsolete local chat cache: ${info.fileCount} files (${mb} MB)`;
      btn.hidden = false;
    }
  } catch {
    infoEl.textContent = "Local chat cache check unavailable";
    btn.hidden = true;
  }
}

document.getElementById("btnCleanupLocalChat")?.addEventListener("click", async () => {
  const ok = window.confirm("Delete obsolete JARVIS-managed local LLM files under %LOCALAPPDATA%\\Jarvis\\local-chat? Voice/TTS files will not be touched.");
  if (!ok) return;
  try {
    const res = await fetch("/api/system/cleanup-local-chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Cleanup failed");
    await refreshLocalChatInfo();
  } catch (err) {
    setStatus(err.message, "error");
  }
});

async function clearAllHistoryConfirmed() {
  if (!window.confirm("Clear all saved conversations and messages? Projects, memories, tasks, and keys will be preserved.")) return;
  try {
    const res = await fetch("/api/sessions/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ includeRuns: false }),
    });
    if (!res.ok) throw new Error("Failed to clear chat history");
    localStorage.removeItem("jarvis.session");
    sessions = [];
    createNewSession();
    renderSessions();
  } catch (err) {
    setStatus(err.message, "error");
  }
}

document.getElementById("clearChatsBtn")?.addEventListener("click", clearAllHistoryConfirmed);
document.getElementById("btnClearHistorySettings")?.addEventListener("click", clearAllHistoryConfirmed);
document.getElementById("popoverOpenKeys")?.addEventListener("click", () => openSettings("keysTab"));
document.getElementById("popoverRenameSession")?.addEventListener("click", async () => {
  closeAllPopovers();
  if (!currentSessionId || currentSessionId === "default") return;
  const next = window.prompt("Rename conversation:", currentSessionLabel.textContent || "");
  if (!next || !next.trim()) return;
  const res = await fetch("/api/session/" + encodeURIComponent(currentSessionId) + "/rename", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: next.trim() }),
  });
  if (res.ok) {
    currentSessionLabel.textContent = next.trim();
    await loadSessions();
  }
});
document.getElementById("popoverDeleteSession")?.addEventListener("click", async () => {
  closeAllPopovers();
  if (!currentSessionId || currentSessionId === "default") return;
  if (!window.confirm("Delete this conversation?")) return;
  await fetch("/api/session/" + encodeURIComponent(currentSessionId), { method: "DELETE" });
  createNewSession();
  await loadSessions();
});

railSettingsBtn.addEventListener("click", () => openSettings("routingTab"));
popoverOpenSettingsModels.addEventListener("click", () => openSettings("routingTab"));
closeSettingsBtn.addEventListener("click", () => settingsModal.classList.remove("open"));

const speechRateSlider = document.getElementById("speechRateSlider");
const speechRateVal = document.getElementById("speechRateVal");
speechRateSlider.addEventListener("input", (e) => {
  speechRateVal.textContent = `${parseFloat(e.target.value).toFixed(2)}x`;
  ttsClient.speed = parseFloat(e.target.value);
  localStorage.setItem("jarvis.speed", ttsClient.speed);
});

const coreGlowSlider = document.getElementById("coreGlowSlider");
const coreGlowVal = document.getElementById("coreGlowVal");
coreGlowSlider.addEventListener("input", (e) => {
  const v = parseFloat(e.target.value);
  coreGlowVal.textContent = `${v.toFixed(1)}x`;
  sphereVisualizer.glowIntensity = v;
  localStorage.setItem("jarvis.brightness", v);
  sphereVisualizer.refresh();
});

document.getElementById("reducedMotionCheck")?.addEventListener("change", (e) => {
  sphereVisualizer.reducedMotion = e.target.checked;
  localStorage.setItem("jarvis.motion", e.target.checked ? "reduce" : "full");
  sphereVisualizer.refresh();
});

document.getElementById("testVoiceAuditionBtn")?.addEventListener("click", () => {
  ttsClient.speakResponse("This is your JARVIS voice preview.");
});

// Model Catalog & Cost Tier Utilities
function getModelCostBadge(m) {
  if (!m) return { tier: "UNKNOWN", label: "Unknown", desc: "No catalog information" };
  if (m.costTier) {
    return {
      tier: m.costTier,
      label: m.costTier === "FREE" ? "Free" : (m.costTier === "PAID" ? "Paid" : "Unknown"),
      desc: m.costTier === "FREE" ? "Free tier" : "Paid API tier",
    };
  }
  if (m.free === true) return { tier: "FREE", label: "Free", desc: "Free tier" };
  return { tier: "UNKNOWN", label: "Unknown", desc: "Cost information unavailable" };
}

// Model Catalog Failure Handling (Part 1 Req 5)
async function loadModelCatalog() {
  const catalogErrorEl = document.getElementById("modelCatalogError");
  try {
    const res = await fetch("/api/models");
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data.gateway === "deepai-code") {
      deepaiGateway = true;
      document.body.classList.add("deepai-gateway");
      updateModelUIState();
      return;
    }
    cachedCatalog = data.catalog || [];
    cachedAgents = data.agents || [];
    configuredProfile = data.configured || {};
    if (catalogErrorEl) catalogErrorEl.style.display = "none";

    populateModelSelects();
    updateModelUIState();
  } catch (err) {
    cachedCatalog = [];
    cachedAgents = [];
    if (catalogErrorEl) {
      catalogErrorEl.style.display = "flex";
      catalogErrorEl.innerHTML = `<span>Model catalog unavailable (${escapeHtml(err.message || "connection failed")})</span> <button class="btn btn-sm btn-secondary" id="retryCatalogBtn">Retry</button>`;
      document.getElementById("retryCatalogBtn")?.addEventListener("click", () => loadModelCatalog());
    }
    populateModelSelects();
    updateModelUIState();
  }
}

function populateModelSelects() {
  const fastSelect = document.getElementById("fastModelSelect");
  const agentSelect = document.getElementById("agentModelSelect");
  fastSelect.innerHTML = "";
  agentSelect.innerHTML = "";

  if (cachedCatalog.length === 0) {
    const opt = document.createElement("option");
    opt.disabled = true;
    opt.textContent = "Model catalog unavailable";
    fastSelect.appendChild(opt.cloneNode(true));
    agentSelect.appendChild(opt);
    return;
  }

  for (const m of cachedCatalog) {
    const cost = getModelCostBadge(m);
    const opt = document.createElement("option");
    opt.value = JSON.stringify({ providerID: m.providerID, modelID: m.id || m.modelID });
    opt.textContent = `${m.id || m.modelID} (${m.providerID}) — ${cost.label}`;
    fastSelect.appendChild(opt.cloneNode(true));
    agentSelect.appendChild(opt);
  }

  // Sync selection to configured profile
  if (configuredProfile.fast) {
    for (const opt of fastSelect.options) {
      try {
        const p = JSON.parse(opt.value);
        if (p.modelID === configuredProfile.fast.modelID) opt.selected = true;
      } catch {}
    }
  }
  if (configuredProfile.agent) {
    for (const opt of agentSelect.options) {
      try {
        const p = JSON.parse(opt.value);
        if (p.modelID === configuredProfile.agent.modelID) opt.selected = true;
      } catch {}
    }
  }

  updateVariants("fast");
  updateVariants("agent");
  populateAgents();
}

// Clean Variant Dropdown Rendering (Part 1 Req 1)
function updateVariants(type) {
  const select = document.getElementById(`${type}ModelSelect`);
  const varSelect = document.getElementById(`${type}VariantSelect`);
  varSelect.innerHTML = "";
  if (!select.value) return;

  try {
    const parsed = JSON.parse(select.value);
    const match = cachedCatalog.find(m => m.providerID === parsed.providerID && (m.id === parsed.modelID || m.modelID === parsed.modelID));
    const vars = (match && match.variants && match.variants.length > 0) ? match.variants : ["default"];
    for (const rawV of vars) {
      const vId = extractVariantId(rawV);
      const opt = document.createElement("option");
      opt.value = vId;
      opt.textContent = vId;
      varSelect.appendChild(opt);
    }
    const cost = getModelCostBadge(match);
    const costInfoEl = document.getElementById(`${type}ModelCostInfo`);
    if (costInfoEl) {
      costInfoEl.textContent = `Cost tier: ${cost.desc}`;
    }
  } catch {
    const opt = document.createElement("option");
    opt.value = "default";
    opt.textContent = "default";
    varSelect.appendChild(opt);
  }
}

document.getElementById("fastModelSelect")?.addEventListener("change", () => updateVariants("fast"));
document.getElementById("agentModelSelect")?.addEventListener("change", () => updateVariants("agent"));

function populateAgents() {
  const agentSel = document.getElementById("agentAgentSelect");
  agentSel.innerHTML = "";
  const list = cachedAgents.length > 0 ? cachedAgents : [{ id: "build", name: "build" }];
  for (const a of list) {
    const opt = document.createElement("option");
    opt.value = a.id;
    opt.textContent = `${a.id}${a.description ? ` (${a.description.substring(0, 30)}...)` : ''}`;
    if (configuredProfile.agent?.agentID === a.id) opt.selected = true;
    agentSel.appendChild(opt);
  }
}

// Refresh and update active model display (from actual active session when available)
function updateModelUIState() {
  const modeBadge = document.getElementById("popoverModeBadge");
  if (deepaiGateway) {
    const shortChat = (chatModelName || deepaiModelName || "Auto").replace(/^groq\//, "");
    topbarModelLabel.textContent = shortChat;
    document.getElementById("popoverActiveModelName").textContent = chatModelName || deepaiModelName || "Auto";
    document.getElementById("popoverProvider").textContent = "Gateway: DeepAI Code";
    document.getElementById("popoverAgent").textContent = Number.isFinite(codexRemaining) ? "Codex quota · " + codexRemaining + "% remaining" : "Routing across available stations";
    if (modeBadge) modeBadge.textContent = "AUTO";
    return;
  }
  if (isSessionStateStale) {
    if (topbarModelLabel) topbarModelLabel.textContent = "Unavailable";
    if (sessionStaleBadge) sessionStaleBadge.style.display = "inline-flex";
    document.getElementById("popoverActiveModelName").textContent = "Unavailable";
    document.getElementById("popoverProvider").textContent = "Provider: --";
    document.getElementById("popoverAgent").textContent = "Agent: --";
    return;
  }

  if (sessionStaleBadge) sessionStaleBadge.style.display = "none";
  const activeModel = activeSessionModel || configuredProfile.fast || {};
  const modelName = activeModel.id || activeModel.modelID || "Model";
  const provider = activeModel.providerID || "opencode";
  const variant = extractVariantId(activeModel.variant || "default");

  if (topbarModelLabel) topbarModelLabel.textContent = modelName;
  document.getElementById("popoverActiveModelName").textContent = modelName;
  document.getElementById("popoverProvider").textContent = `${provider} · ${variant}`;
  document.getElementById("popoverAgent").textContent = `Role: ${activeSessionAgent || configuredProfile.agent?.agentID || "build"}`;
  if (modeBadge) modeBadge.textContent = "OPENCODE";
}

// Session Switch vs Save & Switch (Part 1 Req 2 & 3)
async function executeModelSwitch(persist) {
  const errorDiv = document.getElementById("modelModalError");
  errorDiv.style.display = "none";
  let fastVal = {};
  let agentVal = {};
  try {
    fastVal = JSON.parse(document.getElementById("fastModelSelect").value);
    agentVal = JSON.parse(document.getElementById("agentModelSelect").value);
  } catch (e) {
    errorDiv.textContent = "Please select valid models from the catalog.";
    errorDiv.style.display = "block";
    return;
  }

  const fast = {
    providerID: fastVal.providerID,
    modelID: fastVal.modelID,
    variant: extractVariantId(document.getElementById("fastVariantSelect").value),
  };
  const agent = {
    providerID: agentVal.providerID,
    modelID: agentVal.modelID,
    variant: extractVariantId(document.getElementById("agentVariantSelect").value),
    agentID: document.getElementById("agentAgentSelect").value || "build",
  };
  const agentWeight = Number(configuredProfile.agentWeight ?? 0.5);

  try {
    if (!persist) {
      // Session Only: Must ONLY modify active session, never mutate config.models or disk
      if (!currentSessionId || currentSessionId === "default") {
        // Resolve/create active session first rather than silently falling back to Save & Switch
        const createRes = await fetch("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ category: "general", title: "General Session" })
        });
        if (!createRes.ok) throw new Error("Cannot switch session-only: failed to create an active session.");
        const createData = await createRes.json();
        if (!createData.session?.id) throw new Error("Cannot switch session-only: no valid session resolved.");
        currentSessionId = createData.session.id;
        localStorage.setItem("jarvis.session", currentSessionId);
        currentSessionLabel.textContent = createData.session.title;
        await loadSessions();
      }

      const modelRes = await fetch(`/api/session/${encodeURIComponent(currentSessionId)}/model`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerID: fast.providerID,
          modelID: fast.modelID,
          variant: fast.variant,
        })
      });
      const modelData = await modelRes.json().catch(() => ({}));
      if (!modelRes.ok) throw new Error(modelData.error || "Failed session model switch");

      // Check agent switch response status (Part 1 Req 3)
      if (agent.agentID) {
        const agentRes = await fetch(`/api/session/${encodeURIComponent(currentSessionId)}/agent`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentID: agent.agentID })
        });
        const agentData = await agentRes.json().catch(() => ({}));
        if (!agentRes.ok) {
          await refreshActiveSessionState(currentSessionId);
          throw new Error(`Model switched, but agent switch failed (${agentRes.status}): ${agentData.error || agentRes.statusText}`);
        }
      }

      // Query verified actual session state
      await refreshActiveSessionState(currentSessionId);
      settingsModal.classList.remove("open");
      return;
    }

    // Save & Switch: Persist profile & update session
    const res = await fetch("/api/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fast,
        agent,
        agentWeight,
        persist: true,
        sessionId: currentSessionId !== "default" ? currentSessionId : undefined,
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Save & Switch failed");

    configuredProfile.fast = fast;
    configuredProfile.agent = agent;
    await refreshActiveSessionState(currentSessionId);
    settingsModal.classList.remove("open");
  } catch (err) {
    errorDiv.textContent = err.message;
    errorDiv.style.display = "block";
  }
}

document.getElementById("btnModelSave").addEventListener("click", () => executeModelSwitch(true));
document.getElementById("btnModelSwitchSession").addEventListener("click", () => executeModelSwitch(false));

// Session Management & Stale State Tracking
function renderSessions() {
  const recent = document.getElementById("recentChats");
  recent.replaceChildren();
  for (const session of sessions) {
    const row = document.createElement("div");
    row.className = "recent-item";
    const button = document.createElement("button");
    button.className = "popover-item";
    button.textContent = button.title = session.title || "Conversation";
    if (session.id === currentSessionId) button.setAttribute("aria-current", "true");
    button.onclick = () => switchSession(session.id, session.title);
    const del = document.createElement("button");
    del.className = "recent-del";
    del.textContent = "×";
    del.title = "Delete chat";
    del.setAttribute("aria-label", "Delete " + (session.title || "conversation"));
    del.onclick = async (e) => {
      e.stopPropagation();
      await fetch("/api/session/" + encodeURIComponent(session.id), { method: "DELETE" });
      if (currentSessionId === session.id) createNewSession();
      await loadSessions();
    };
    row.append(button, del);
    recent.appendChild(row);
  }
  if (!sessions.length) {
    const empty = document.createElement("p");
    empty.textContent = "No conversations yet";
    recent.appendChild(empty);
  }
}

async function loadSessions(restore = false) {
  const revision = sessionRevision;
  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) throw new Error("Could not load conversations");
    sessions = (await res.json()).sessions || [];
    renderSessions();
    if (restore && revision === sessionRevision && sessions.length) {
      const saved = localStorage.getItem("jarvis.session");
      const target = sessions.find(s => s.id === saved) || (!saved && sessions[0]);
      if (target) await switchSession(target.id, target.title);
    }
  } catch (err) { setStatus(err.message, "error"); }
}

function clearConversation() {
  sessionRevision++;
  activeRequest?.abort();
  ttsClient.stop();
  loadingHistory = false;
  conversationColumn.replaceChildren();
  promptInput.value = "";
  promptInput.style.height = "";
  currentRequestId = null;
  confirmModal.classList.remove("open");
  welcome.hidden = false;
  closeAllPopovers();
  toggleNavigation(false);
}

async function switchSession(sessionId, title) {
  if (creatingSession) return;
  if (currentSessionId === sessionId && activeRequest) {
    closeAllPopovers();
    toggleNavigation(false);
    return;
  }
  clearConversation();
  currentSessionId = sessionId;
  localStorage.setItem("jarvis.session", sessionId);
  currentSessionLabel.textContent = title || "Conversation";
  activeSessionModel = activeSessionAgent = null;
  isSessionStateStale = false;
  updateModelUIState();
  renderSessions();
  const revision = sessionRevision;
  loadingHistory = true;
  sendBtn.disabled = true;
  try {
    const res = await fetch("/api/session/" + encodeURIComponent(sessionId) + "/history");
    if (!res.ok) throw new Error("Could not load this conversation");
    const { turns } = await res.json();
    if (revision !== sessionRevision) return;
    welcome.hidden = turns.length > 0;
    for (const turn of turns) {
      if (turn.role === "user") appendUserMessage(turn.content);
      else {
        const message = createJarvisMessageRow();
        message.textEl.innerHTML = formatMarkdown(turn.content);
        if (turn.route) showRoute(message, turn.route);
      }
    }
    conversationViewport.scrollTop = conversationViewport.scrollHeight;
  } catch (err) {
    if (revision === sessionRevision) setStatus(err.message, "error");
  } finally {
    if (revision === sessionRevision) {
      loadingHistory = false;
      sendBtn.disabled = false;
    }
  }
  if (revision === sessionRevision) refreshActiveSessionState(sessionId);
}

async function refreshActiveSessionState(sessionId) {
  if (!sessionId || sessionId === "default") {
    activeSessionModel = null;
    activeSessionAgent = null;
    isSessionStateStale = false;
    updateModelUIState();
    return;
  }
  try {
    const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}`);
    if (sessionId !== currentSessionId) return;
    if (!res.ok) {
      isSessionStateStale = true;
      activeSessionModel = null;
      activeSessionAgent = null;
      updateModelUIState();
      return;
    }
    const data = await res.json();
    if (sessionId !== currentSessionId) return;
    isSessionStateStale = false;
    activeSessionModel = data.activeModel;
    activeSessionAgent = data.activeAgent;
    if (data.configuredModels) {
      configuredProfile = data.configuredModels;
    }
    updateModelUIState();
  } catch (err) {
    if (sessionId !== currentSessionId) return;
    isSessionStateStale = true;
    activeSessionModel = null;
    activeSessionAgent = null;
    updateModelUIState();
  }
}

function createNewSession() {
  if (creatingSession) return;
  clearConversation();
  currentSessionId = "default";
  localStorage.setItem("jarvis.session", "default");
  currentSessionLabel.textContent = "Assistant";
  activeSessionModel = activeSessionAgent = null;
  isSessionStateStale = false;
  updateModelUIState();
  sendBtn.disabled = false;
  renderSessions();
  stateMgr.setState("IDLE");
  promptInput.focus();
}

async function startConversation(prompt) {
  creatingSession = true;
  try {
    const res = await fetch("/api/sessions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: prompt.replace(/\s+/g, " ").slice(0, 64), category: "general", localOnly: true })
    });
    if (!res.ok) throw new Error("Could not create a conversation");
    const { session } = await res.json();
    currentSessionId = session.id;
    currentSessionLabel.textContent = session.title;
    localStorage.setItem("jarvis.session", session.id);
    sessions = [session, ...sessions.filter(s => s.id !== session.id)];
    renderSessions();
  } finally { creatingSession = false; }
}

document.getElementById("popoverNewSession")?.addEventListener("click", createNewSession);

// Permission Dialog
const confirmModal = document.getElementById("confirmModal");
const confirmDetails = document.getElementById("confirmModalDetails");
const btnApproveOnce = document.getElementById("btnApproveOnce");
const btnApproveAlways = document.getElementById("btnApproveAlways");
const btnDeny = document.getElementById("btnDeny");

let permissionAudioCtx = null;

function playPermissionAlertSound() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!permissionAudioCtx) permissionAudioCtx = new AC();
    if (permissionAudioCtx.state === "suspended") {
      permissionAudioCtx.resume().catch(() => {});
    }
    const now = permissionAudioCtx.currentTime;
    // Short 2-tone chime (E5 -> A5) with smooth gain envelope
    const notes = [
      { freq: 659.25, start: 0, dur: 0.14 },
      { freq: 880, start: 0.15, dur: 0.22 },
    ];
    for (const n of notes) {
      const osc = permissionAudioCtx.createOscillator();
      const gain = permissionAudioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.22, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(permissionAudioCtx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
  } catch {}
}

function sendPermissionAlert(title, body) {
  playPermissionAlertSound();
  if (window.desktopAPI?.notify) {
    window.desktopAPI.notify({ title, body, urgency: "attention" });
    return;
  }
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification(title, { body, silent: false }); } catch {}
  } else if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission().then((perm) => {
      if (perm === "granted") {
        try { new Notification(title, { body, silent: false }); } catch {}
      }
    }).catch(() => {});
  }
}

function showPermissionRequest(req) {
  currentRequestId = req.requestId;
  btnApproveAlways.hidden = req.allowAlways === false;
  const details = req.details || req.description || "Action requires permission.";
  confirmDetails.textContent = `${details} [${req.action}]`;
  confirmModal.classList.add("open");
  btnDeny.focus();
  sendPermissionAlert("JARVIS — Permission Required", `${req.action}: ${String(details).slice(0, 140)}`);
}

async function sendPermissionDecision(decision) {
  if (!currentRequestId) return;
  const requestId = currentRequestId;
  try {
    const res = await fetch("/api/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, decision })
    });
    if (currentRequestId !== requestId) return;
    if (!res.ok && res.status !== 404) throw new Error("Decision could not be sent. Try again.");
    confirmModal.classList.remove("open");
    currentRequestId = null;
  } catch (err) { confirmDetails.textContent = err.message; }
}

btnApproveOnce.addEventListener("click", () => sendPermissionDecision("once"));
btnApproveAlways.addEventListener("click", () => sendPermissionDecision("always"));
btnDeny.addEventListener("click", () => sendPermissionDecision("reject"));

// Chat Streaming Execution
function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function appendUserMessage(text) {
  const row = document.createElement("div");
  row.className = "message-row user";
  row.innerHTML = `<div class="user-bubble">${escapeHtml(text)}</div>`;
  conversationColumn.appendChild(row);
  conversationViewport.scrollTop = conversationViewport.scrollHeight;
}

function createJarvisMessageRow() {
  const row = document.createElement("div");
  row.className = "message-row jarvis";
  row.innerHTML = `
    <div class="jarvis-label">
      <span>JARVIS</span>
      <span class="jarvis-route-tag" style="display: none;"></span>
    </div>
    <div class="jarvis-text"></div>
  `;
  conversationColumn.appendChild(row);
  conversationViewport.scrollTop = conversationViewport.scrollHeight;
  return {
    row,
    textEl: row.querySelector(".jarvis-text"),
    tagEl: row.querySelector(".jarvis-route-tag"),
  };
}

function showRoute(message, route) {
  const labels = { DIRECT: "Local command", FAST: "Chat", SEARCH: "Web search", AGENT: "Agent" };
  message.tagEl.textContent = labels[route] || route;
  message.tagEl.style.display = "inline-block";
}

async function submitPrompt(options = {}) {
  const prompt = promptInput.value.trim();
  if (!prompt || activeRequest || loadingHistory) return;
  const controller = new AbortController();
  activeRequest = controller;
  const revision = sessionRevision;
  const isVoice = options.voice || voiceCallSession.isActive;
  ttsClient.stop();
  sendBtn.disabled = true;
  stopBtn.classList.add("visible");
  stateMgr.setState("THINKING");
  let message;
  let text = "";
  let completed = false;
  let failed = false;
  try {
    if (currentSessionId === "default") await startConversation(prompt);
    controller.signal.throwIfAborted();
    promptInput.value = "";
    promptInput.style.height = "";
    welcome.hidden = true;
    appendUserMessage(prompt);
    message = createJarvisMessageRow();
    const progress = document.createElement("div");
    progress.className = "message-progress";
    progress.textContent = "Working…";
    message.row.appendChild(progress);

    let stepsPanel = null;
    let stepsBody = null;
    let stepsSummary = null;
    let stepCount = 0;
    const activeToolRows = new Map();
    const ensureStepsPanel = () => {
      if (stepsPanel) return;
      stepsPanel = document.createElement("details");
      stepsPanel.className = "agent-steps";
      stepsPanel.open = true;
      stepsSummary = document.createElement("summary");
      stepsSummary.textContent = "Agent steps · running";
      stepsBody = document.createElement("div");
      stepsBody.className = "agent-steps-body";
      stepsPanel.append(stepsSummary, stepsBody);
      message.row.insertBefore(stepsPanel, message.textEl);
    };
    const refreshStepsSummary = (stateLabel) => {
      if (!stepsSummary) return;
      stepsSummary.textContent = `Agent steps · ${stepCount} ${stepCount === 1 ? "item" : "items"} · ${stateLabel}`;
    };
    const addStepRow = (icon, htmlContent, cls = "") => {
      ensureStepsPanel();
      stepCount++;
      const r = document.createElement("div");
      r.className = "agent-step-row" + (cls ? " " + cls : "");
      const ic = document.createElement("span");
      ic.className = "agent-step-icon";
      ic.textContent = icon;
      const dt = document.createElement("span");
      dt.className = "agent-step-detail";
      dt.innerHTML = htmlContent;
      r.append(ic, dt);
      stepsBody.appendChild(r);
      stepsBody.scrollTop = stepsBody.scrollHeight;
      refreshStepsSummary("running");
      return { row: r, iconEl: ic, detailEl: dt, startedAt: Date.now() };
    };
    let lastProgressMsg = "";
    let sawToolSinceToken = false;
    const response = await fetch("/api/chat/stream", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ prompt, sessionId: currentSessionId, webSearch: isWebSearchActive, requestId: crypto.randomUUID() })
    });
    if (!response.ok) throw new Error("Request failed (HTTP " + response.status + ")");
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!frame.startsWith("data: ")) continue;
        const ev = JSON.parse(frame.slice(6));
        const nearBottom = conversationViewport.scrollHeight - conversationViewport.scrollTop - conversationViewport.clientHeight < 64;
        switch (ev.type) {
          case "route":
            showRoute(message, ev.route);
            if (ev.route === "SEARCH") stateMgr.setState("SEARCHING");
            if (ev.route === "AGENT") stateMgr.setState("CODING");
            break;
          case "progress":
            progress.textContent = ev.message;
            if (ev.provider) message.tagEl.textContent = "Agent · " + ev.provider;
            if (ev.message && ev.message !== lastProgressMsg && (message.tagEl.textContent.startsWith("Agent") || /orchestrat|assign|research|running/i.test(ev.message))) {
              lastProgressMsg = ev.message;
              addStepRow("▸", escapeHtml(ev.message), "step-status");
            }
            break;
          case "tool": {
            sawToolSinceToken = true;
            const detailText = String(ev.details || "").trim();
            const label = ev.name === "command_execution" ? "cmd" : ev.name === "dynamic_tool" ? "tool" : ev.name;
            const key = `${ev.name}|${detailText}`;
            const pretty = detailText
              ? `<strong>${escapeHtml(label)}</strong> <code>${escapeHtml(detailText.slice(0, 140))}${detailText.length > 140 ? "…" : ""}</code>`
              : `<strong>${escapeHtml(label)}</strong>`;
            if (ev.status === "started" || ev.status === "running") {
              progress.textContent = detailText ? `${label}: ${detailText.slice(0, 80)}` : `${label} · ${ev.status}`;
              if (!activeToolRows.has(key)) {
                activeToolRows.set(key, addStepRow("…", pretty));
              }
            } else {
              const existing = activeToolRows.get(key);
              const failedTool = ev.status === "error" || ev.status === "failed";
              const icon = failedTool ? "!" : "✓";
              if (existing) {
                const ms = Date.now() - existing.startedAt;
                const dur = ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
                existing.iconEl.textContent = icon;
                if (failedTool) existing.row.classList.add("step-error");
                const meta = document.createElement("span");
                meta.className = "agent-step-meta";
                meta.textContent = dur;
                existing.detailEl.appendChild(meta);
                activeToolRows.delete(key);
              } else {
                addStepRow(icon, pretty, failedTool ? "step-error" : "");
              }
              progress.textContent = "";
            }
            break;
          }
          case "confirm_required":
            addStepRow("?", `Permission requested: <strong>${escapeHtml(ev.action || "action")}</strong> — ${escapeHtml(String(ev.details || "").slice(0, 140))}`, "step-warn");
            showPermissionRequest(ev);
            break;
          case "token": {
            const incoming = ev.text || "";
            if (incoming && sawToolSinceToken && text && !text.endsWith("\n\n") && !incoming.startsWith("\n")) {
              text += text.endsWith("\n") ? "\n" : "\n\n";
            }
            sawToolSinceToken = false;
            text += incoming;
            message.textEl.innerHTML = formatMarkdown(text);
            progress.textContent = "";
            break;
          }
          case "error": throw new Error(ev.error || "The request failed");
          case "done":
            completed = true;
            text = ev.fullText || text;
            const links = (ev.sources || []).map(source => source.url).filter(url => /^https?:\/\//i.test(url));
            message.textEl.innerHTML = formatMarkdown(links.length ? [text, "Sources", ...links].join("\n\n") : text);
            if (stepsPanel) {
              stepsPanel.open = false;
              refreshStepsSummary("done");
            }
            if (ev.lengthLimited) {
              progress.textContent = "Reply reached the model’s output limit. Ask me to continue for the rest.";
            } else {
              progress.remove();
            }
            if (/Started (?:in the background|orchestration)/i.test(text)) {
              setTimeout(() => refreshHealth(), 500);
            }
            break;
        }
        if (nearBottom) conversationViewport.scrollTop = conversationViewport.scrollHeight;
      }
    }
    if (!completed) throw new Error("Connection closed before the response finished.");
  } catch (err) {
    failed = true;
    if (revision === sessionRevision) {
      const row = message || createJarvisMessageRow();
      welcome.hidden = true;
      row.row.querySelector(".message-progress")?.remove();
      if (stepsPanel) {
        stepsPanel.open = true;
        refreshStepsSummary(controller.signal.aborted ? "stopped" : "failed");
      }
      const note = document.createElement("p");
      note.className = "response-note";
      note.textContent = controller.signal.aborted ? "Response stopped." : err.message;
      row.row.appendChild(note);
      if (!controller.signal.aborted) {
        const retry = document.createElement("button");
        retry.className = "retry";
        retry.textContent = "Edit and retry";
        retry.onclick = () => { promptInput.value = prompt; promptInput.focus(); };
        row.row.appendChild(retry);
      }
    }
  } finally {
    activeRequest = null;
    sendBtn.disabled = loadingHistory;
    stopBtn.classList.remove("visible");
    stateMgr.setState("IDLE");
    if (revision === sessionRevision) {
      if (completed) loadSessions();
      currentRequestId = null;
      confirmModal.classList.remove("open");
      if (!failed && text && (isVoice || speakReplies.checked)) ttsClient.speakResponse(spokenBrief(text));
    }
  }
}

sendBtn.addEventListener("click", submitPrompt);
promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submitPrompt();
  }
});

stopBtn.addEventListener("click", () => {
  clearCapture();
  activeRequest?.abort();
  ttsClient.stop();
  fetch("/api/voice/stop", { method: "POST" }).catch(() => {});
});

// Voice Push-to-Talk via Web Speech API in renderer
// =========================================================================
// VOICE CALL & SPEECH RECOGNITION ARCHITECTURE (Priority 3)
// =========================================================================

/**
 * Continuous Hands-Free Voice Call Session
 * - Maintains an active, continuous recognition session
 * - Echo suppression: suppresses microphone transcription while JARVIS speaks ("Do Not Hear JARVIS")
 * - Barge-in: user speech immediately silences active speech synthesis
 * - Automatic restart upon silence or disconnect
 */
class ContinuousVoiceSession {
  constructor(tts, audioEng, states) {
    this.tts = tts;
    this.audio = audioEng;
    this.states = states;
    this.isActive = false;
    this.recognition = null;
    this.restartTimer = null;
    this.echoCooldownTimer = null;
    this.isEchoCooldown = false;
    this.init();
  }

  init() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      console.warn("SpeechRecognition API not available in this browser");
      return;
    }

    this.recognition = new SpeechRec();
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.lang = "en-US";

    this.recognition.onstart = () => {
      if (this.isActive && !this.tts.isSpeaking) {
        this.updateBadge("VOICE LISTENING", "listening");
        this.states.setState("LISTENING");
        this.audio.connectMicrophone();
      }
    };

    this.recognition.onresult = (e) => {
      if (!this.isActive) return;

      // Acoustic feedback loop suppression: ignore microphone input if JARVIS is speaking or in echo cooldown
      if (this.tts.isSpeaking || this.isEchoCooldown) {
        // Check for barge-in interrupt: if user speaks distinct keywords or multiple words
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const text = e.results[i][0].transcript.trim().toLowerCase();
          if (text.includes("stop") || text.includes("jarvis") || text.includes("pause") || text.split(" ").length >= 2) {
            // User barged in: abort JARVIS immediately
            this.tts.stop();
            fetch("/api/voice/stop", { method: "POST" }).catch(() => {});
            this.updateBadge("VOICE LISTENING", "listening");
            this.states.setState("LISTENING");
            promptInput.value = text;
            return;
          }
        }
        return; // Suppress echo from JARVIS speakers
      }

      let interim = "";
      let finalTranscript = "";

      for (let i = e.resultIndex; i < e.results.length; i++) {
        const transcript = e.results[i][0].transcript;
        if (e.results[i].isFinal) {
          finalTranscript += transcript;
        } else {
          interim += transcript;
        }
      }

      if (interim) {
        promptInput.value = interim;
      }

      if (finalTranscript.trim()) {
        promptInput.value = finalTranscript.trim();
        submitPrompt();
      }
    };

    this.recognition.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      this.stop();
      setStatus("Voice unavailable · " + e.error, "error");
    };

    this.recognition.onend = () => {
      this.audio.disconnectMicrophone();
      if (this.isActive && !this.tts.isSpeaking) {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          if (this.isActive && !this.tts.isSpeaking) {
            try { this.recognition.start(); } catch {}
          }
        }, 300);
      }
    };
  }

  start() {
    if (document.getElementById("voiceCallBtn").disabled || !this.recognition) return;
    this.isActive = true;
    this.audio.ensureUnlocked();
    document.getElementById("voiceCallBtn")?.classList.add("active");
    this.updateBadge("VOICE LISTENING", "listening");
    try { this.recognition.start(); } catch {}
  }

  stop() {
    this.isActive = false;
    clearTimeout(this.restartTimer);
    clearTimeout(this.echoCooldownTimer);
    document.getElementById("voiceCallBtn")?.classList.remove("active", "speaking");
    this.updateBadge("OFF", "off");
    this.audio.disconnectMicrophone();
    if (this.states.getState() === "LISTENING") {
      this.states.setState("IDLE");
    }
    if (this.recognition) {
      try { this.recognition.stop(); } catch {}
    }
  }

  toggle() {
    if (this.isActive) this.stop();
    else this.start();
  }

  onJarvisStartSpeaking() {
    if (!this.isActive) return;
    this.updateBadge("JARVIS SPEAKING", "speaking");
    document.getElementById("voiceCallBtn")?.classList.add("speaking");
  }

  onJarvisDoneSpeaking() {
    if (!this.isActive) return;
    document.getElementById("voiceCallBtn")?.classList.remove("speaking");
    this.updateBadge("VOICE LISTENING", "listening");

    // 350ms acoustic cooldown before listening to prevent capturing trailing speaker echo
    this.isEchoCooldown = true;
    clearTimeout(this.echoCooldownTimer);
    this.echoCooldownTimer = setTimeout(() => {
      this.isEchoCooldown = false;
      if (this.isActive && !this.tts.isSpeaking) {
        try { this.recognition.start(); } catch {}
      }
    }, 350);
  }

  updateBadge(text, mode) {
    const badge = document.getElementById("voiceCallStatusBadge");
    const label = document.getElementById("voiceCallText");
    if (!badge || !label) return;
    if (mode === "off") {
      badge.style.display = "none";
    } else {
      badge.style.display = "inline-flex";
      badge.className = `voice-call-pill ${mode}`;
      label.textContent = text;
    }
  }
}

const voiceCallSession = new ContinuousVoiceSession(ttsClient, audioEngine, stateMgr);
window.voiceCallSession = voiceCallSession;

document.getElementById("voiceCallBtn")?.addEventListener("click", () => {
  voiceCallSession.toggle();
});

// Local push-to-talk. No MediaRecorder upload, recording file or browser dictation.
let micMuted=localStorage.getItem("jarvis.micMuted")==="1";
let capture=null;
const muteMic=document.getElementById("muteMic");
function showMic(){
 muteMic.textContent=micMuted?"Enable mic":"Mute mic";
 muteMic.setAttribute("aria-pressed",String(micMuted));micBtn.disabled=micMuted;
 micBtn.title=capture?"Finish recording":"Local push-to-talk · press again to finish";
}
function clearCapture(){
 const c=capture;capture=null;
 if(c){
  clearTimeout(c.timer);c.controller.abort();c.node?.disconnect();c.input?.disconnect();
  c.stream?.getTracks().forEach(t=>t.stop());c.chunks.length=0;
 }
 micBtn.classList.remove("active");showMic();
 if(stateMgr.getState()==="LISTENING")stateMgr.setState("IDLE");
}
function hardMute(){
 micMuted=!micMuted;localStorage.setItem("jarvis.micMuted",micMuted?"1":"0");
 if(micMuted){voiceCallSession.stop();clearCapture();audioEngine.disconnectMicrophone()}
 showMic();setStatus(micMuted?"Microphone muted":"Ready","ready");
}
muteMic.onclick=hardMute;showMic();
async function handleTranscript(text,confidence,alternate){
 if(alternate&&!confirm("The command recognizer heard “"+text+"”. Use that instead of “"+alternate+"”?")){
  promptInput.value=alternate;promptInput.dispatchEvent(new Event("input"));
  setStatus("Review transcript · Enter to send","ready");promptInput.focus();return
 }
 if(alternate)confidence=1;
 const cmd=text.toLowerCase().trim().replace(/[.!?]+$/,"");
 promptInput.value=text;promptInput.dispatchEvent(new Event("input"));
 const pages={"open missions":"missions","open inbox":"inbox","show usage":"agents","morning report":"report"};
 const navigation=Object.hasOwn(pages,cmd)||["open projects","show settings","mute microphone"].includes(cmd);
 if(navigation&&confidence<0.50&&!confirm("I heard “"+cmd+"”. Is that right?"))return;
 if(Object.hasOwn(pages,cmd)){
  await window.openMissionDesk(pages[cmd]);setStatus("Heard · "+text,"ready");
  ttsClient.speakResponse("Opening "+pages[cmd]+".");return
 }
 if(cmd==="mute microphone"){if(!micMuted)hardMute();return}
 if(cmd==="open projects"){openProjectsModal();return}
 if(cmd==="show settings"){openSettings();return}
 if(/^new mission\b/i.test(cmd)){
  if(confidence<0.50&&!confirm("Open a mission draft for this transcript?"))return;
  await openActivityModal("orchPane");
  const field=document.getElementById("newOrchGoalInput");
  field.value=text.replace(/^new mission[,: ]*/i,"");field.focus();
  ttsClient.speakResponse("Check the objective and project before saving the draft.");return
 }
 if(cmd==="pause all"||cmd==="stop all"){
  if(confirm("Heard “"+cmd+"”. Apply this to current missions?")){
    const r=await fetch("/api/desk",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({op:cmd==="stop all"?"stop":"hold"})});
    if(!r.ok)throw Error();await window.openMissionDesk("missions")
  }
  return
 }
 setStatus("Check transcript · Enter to send","ready");
 promptInput.focus();
}
async function finishMic(c){
 if(c!==capture||c.done||!c.stream)return;
 c.done=true;clearTimeout(c.timer);c.node.disconnect();c.input.disconnect();c.stream.getTracks().forEach(t=>t.stop());
 micBtn.classList.remove("active");stateMgr.setState("IDLE");
 setStatus("Transcribing locally…","thinking");
 try{
  if(!c.heard||!c.chunks.length){setStatus("No speech detected","ready");return}
  const length=c.chunks.reduce((a,b)=>a+b.length,0);
  const out=new OfflineAudioContext(1,Math.ceil(length*16000/c.rate),16000);
  const source=out.createBufferSource();source.buffer=out.createBuffer(1,length,c.rate);
  let offset=0;for(const part of c.chunks){source.buffer.copyToChannel(part,0,offset);offset+=part.length}
  source.connect(out.destination);source.start();
  const data=(await out.startRendering()).getChannelData(0).subarray(0,480000);
  if(c!==capture)return;
  const pcm=Int16Array.from(data,x=>Math.round(Math.max(-1,Math.min(1,x))*32767));
  const res=await fetch("/api/voice/transcribe",{method:"POST",headers:{"Content-Type":"audio/pcm"},body:pcm,signal:c.controller.signal});
  if(!res.ok)throw Error();
  const result=await res.json();if(c!==capture)return;
  if(result.text)await handleTranscript(result.text,result.confidence,result.alternate);
  else setStatus("No clear speech · try again","ready")
 }catch{if(c===capture)setStatus("Local speech unavailable · use text","error")}
 finally{if(c===capture)clearCapture()}
}
micBtn.onclick=async()=>{
 if(micMuted)return;
 if(capture){if(capture.done||!capture.stream)clearCapture();else await finishMic(capture);return}
 voiceCallSession.stop();ttsClient.stop();audioEngine.ensureUnlocked();
 const c=capture={chunks:[],controller:new AbortController()};
 try{
   const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
   if(c!==capture||micMuted){stream.getTracks().forEach(t=>t.stop());return}
   c.stream=stream;const ctx=audioEngine.ctx;c.rate=ctx.sampleRate;
   c.input=ctx.createMediaStreamSource(stream);c.node=ctx.createScriptProcessor(4096,1,1);
   c.input.connect(c.node);c.input.connect(audioEngine.analyser);c.node.connect(ctx.destination);
   stateMgr.setState("LISTENING");micBtn.classList.add("active");showMic();setStatus("Listening locally · tap to finish","listening");
   c.node.onaudioprocess=e=>{
    if(c!==capture||c.done)return;
    const samples=e.inputBuffer.getChannelData(0);c.chunks.push(samples.slice());
    let sum=0;for(const x of samples)sum+=x*x;
    if(Math.sqrt(sum/samples.length)>0.012)c.heard=performance.now();
    if(c.heard&&performance.now()-c.heard>1300)void finishMic(c)
   };
   c.timer=setTimeout(()=>finishMic(c),29000)
 }catch{clearCapture();setStatus("Microphone unavailable","error")}
};
window.addEventListener("pagehide",clearCapture);
document.addEventListener("visibilitychange",()=>{if(document.hidden)clearCapture()});
document.addEventListener("keydown",e=>{if(e.key==="Escape"){clearCapture();ttsClient.stop()}});
// Continuous recognition stays gated until echo and interruption are verified.
document.getElementById("voiceCallBtn").disabled=true;
document.getElementById("voiceCallBtn").title="Use local push-to-talk. Continuous listening awaits echo tests.";

// Markdown Parser
function formatMarkdown(text) {
  return text.split(/(```[\s\S]*?(?:```|$))/g).map(block => {
    if (block.startsWith("```")) {
      const code = block.replace(/^```[^\n]*\n?/, "").replace(/```$/, "");
      return "<pre><code>" + escapeHtml(code) + "</code></pre>";
    }
    return block.trim().split(/\n\n+/).filter(Boolean).map(paragraph => {
      if (/^https?:\/\/\S+$/i.test(paragraph)) {
        const url = escapeHtml(paragraph);
        if (paragraph.startsWith("https://www.google.com/search?q=")) return '<p><a class="google-link" target="_blank" rel="noopener noreferrer" href="' + url + '">Open results in Google ↗</a></p>';
        return '<p><a target="_blank" rel="noopener noreferrer" href="' + url + '">' + url + '</a></p>';
      }
      const html = escapeHtml(paragraph).replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
      return "<p>" + html + "</p>";
    }).join("");
  }).join("");
}

// Command Palette
const cmdPaletteOverlay = document.getElementById("cmdPaletteOverlay");
const cmdPaletteInput = document.getElementById("cmdPaletteInput");
const cmdPaletteList = document.getElementById("cmdPaletteList");

const COMMANDS = [
  { id: "new-session", title: "New chat", desc: "Start a fresh conversation", action: createNewSession },
  { id: "view-tasks", title: "Activity → Tasks", desc: "View and manage tasks", action: () => openActivityModal("tasksPane") },
  { id: "view-orch", title: "Activity → Orchestrations", desc: "Start, review diffs, or approve orchestrations", action: () => openActivityModal("orchPane") },
  { id: "view-runs", title: "Activity → Runs", desc: "Inspect recent run history", action: () => openActivityModal("runsPane") },
  { id: "view-projects", title: "Projects", desc: "Manage registered Git folders", action: openProjectsModal },
  { id: "view-memories", title: "Memory", desc: "View or remove saved facts", action: openMemoriesModal },
  { id: "routing-settings", title: "Settings → Routing", desc: "Auto/manual mode, free-only, tuning", action: () => openSettings("routingTab") },
  { id: "stations-settings", title: "Settings → Stations", desc: "Installed coding agents and models", action: () => openSettings("stationsTab") },
  { id: "keys-settings", title: "Settings → Keys", desc: "Manage cloud API keys & metrics", action: () => openSettings("keysTab") },
  { id: "voice-settings", title: "Settings → Voice & Look", desc: "Speech voice, speed, and appearance", action: () => openSettings("preferencesTab") },
  { id: "clear-history", title: "Clear chat history", desc: "Delete all saved conversations", action: clearAllHistoryConfirmed },
  { id: "web-search-toggle", title: "Toggle web search", desc: "Force live web search mode", action: () => document.getElementById("popoverWebToggle").click() },
  { id: "toggle-voice-call", title: "Local push-to-talk", desc: "Start or finish a local voice command", action: () => micBtn.click() },
  { id: "emergency-stop", title: "Emergency stop (Esc)", desc: "Silence speech and cancel active output", action: () => { ttsClient.stop(); fetch("/api/voice/stop", { method: "POST" }).catch(() => {}); } },
];

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openCommandPalette();
  }
});

function openCommandPalette() {
  toggleNavigation(false);
  if (currentRequestId) return;
  cmdPaletteInput.value = "";
  renderCommands(COMMANDS);
  cmdPaletteOverlay.classList.add("open");
  cmdPaletteInput.focus();
}

function renderCommands(list) {
  cmdPaletteList.innerHTML = list.map((c, i) => `
    <div class="cmd-item ${i === 0 ? 'selected' : ''}" data-cmd-id="${c.id}">
      <div>
        <div style="font-weight: 500;">${escapeHtml(c.title)}</div>
        <div style="font-size: 11px; color: var(--text-subtle);">${escapeHtml(c.desc)}</div>
      </div>
      
    </div>
  `).join("");

  if (!list.length) cmdPaletteList.textContent = "No matching commands";
  cmdPaletteList.querySelectorAll(".cmd-item").forEach(item => {
    item.addEventListener("click", () => {
      const cmd = COMMANDS.find(c => c.id === item.dataset.cmdId);
      cmdPaletteOverlay.classList.remove("open");
      if (cmd) cmd.action();
    });
  });
}

cmdPaletteInput.addEventListener("input", (e) => {
  const q = e.target.value.toLowerCase().trim();
  const filtered = COMMANDS.filter(c => c.title.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q));
  renderCommands(filtered);
});

cmdPaletteOverlay.addEventListener("click", (e) => {
  if (e.target === cmdPaletteOverlay) cmdPaletteOverlay.classList.remove("open");
});

function toggleNavigation(open) {
  document.body.classList.toggle("nav-open", open);
  document.getElementById("sidebarShade").hidden = !open;
  document.getElementById("menuBtn").setAttribute("aria-expanded", String(open));
}

let lastActiveOrchCount = 0;
let lastPendingApprovalCount = 0;
let healthInitialized = false;

async function refreshHealth() {
  const indicator = document.getElementById("connectionBtn");
  const label = document.getElementById("connectionLabel");
  const detail = document.getElementById("diagOpenCodeStatus");
  try {
    const res = await fetch("/api/status");
    if (!res.ok) throw new Error("Backend unavailable");
    const data = await res.json();
    deepaiGateway = data.gateway === "deepai-code";
    const name = deepaiGateway ? "DeepAI Code" : "OpenCode";
    const online = deepaiGateway ? data.provider?.ok : Boolean(data.opencode?.ok);
    if (deepaiGateway) {
      deepaiModelName = data.provider?.model || "";
      chatModelName = data.chatModel || "";
      codexRemaining = data.provider?.codexRemaining;
      document.body.classList.add("deepai-gateway");
      updateModelUIState();
    }
    document.getElementById("diagGatewayLabel").textContent = name;
    indicator.dataset.online = String(online);
    label.textContent = online ? name + " connected" : "Local tools available";
    detail.textContent = online ? "Connected" : data.provider?.error || "Offline · start " + name + " for model replies";
    detail.style.color = online ? "#a1cfc3" : "var(--accent)";
    document.getElementById("diagVersion").textContent = "v" + data.version;
    const routerDiag = document.getElementById("diagRouterStatus");
    if (routerDiag && data.router) {
      routerDiag.textContent = data.router.configured
        ? `${data.router.primary} (${data.router.freeOnly ? "free-only" : "custom"})`
        : "Not configured (deterministic fallback)";
    }
    const badge = document.getElementById("activityBadge");
    if (badge) {
      const count = Number(data.activeOrchestrations || 0);
      const pendingApprovals = Number(data.pendingApprovals || 0);
      if (healthInitialized && pendingApprovals > lastPendingApprovalCount) {
        sendPermissionAlert(
          "JARVIS — Approval Needed",
          "An AI task needs your permission or review. Open Activity → Orchestrations."
        );
      } else if (healthInitialized && lastActiveOrchCount > 0 && count < lastActiveOrchCount && window.desktopAPI?.notify) {
        window.desktopAPI.notify({ title: "JARVIS", body: "Background coding finished or needs review. Open Activity → Orchestrations." });
      }
      healthInitialized = true;
      lastActiveOrchCount = count;
      lastPendingApprovalCount = pendingApprovals;
      badge.hidden = count === 0;
      badge.textContent = String(count);
    }
  } catch {
    label.textContent = "Backend unavailable";
    indicator.dataset.online = "false";
    detail.textContent = "Backend unavailable";
  }
}

document.getElementById("menuBtn").onclick = () => toggleNavigation(true);
document.getElementById("sidebarShade").onclick = () => toggleNavigation(false);
document.querySelectorAll(".modal-overlay").forEach(modal => {
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", modal.querySelector(".modal-head")?.textContent.replace("✕", "").trim() || "Dialog");
  modal.addEventListener("click", event => {
    if (event.target === modal && modal !== confirmModal) modal.classList.remove("open");
  });
});
document.getElementById("newChatBtn").onclick = createNewSession;
document.getElementById("railChatBtn").onclick = () => { toggleNavigation(false); promptInput.focus(); };
document.getElementById("hintCommands").onclick = openCommandPalette;
document.getElementById("connectionBtn").onclick = () => openSettings("systemTab");
document.querySelectorAll("[data-prompt]").forEach(button => {
  button.onclick = () => {
    promptInput.value = button.dataset.prompt;
    promptInput.focus();
    promptInput.setSelectionRange(promptInput.value.length, promptInput.value.length);
  };
});
cmdPaletteInput.addEventListener("keydown", event => {
  const items = [...cmdPaletteList.querySelectorAll(".cmd-item")];
  if (!items.length) return;
  const index = items.findIndex(item => item.classList.contains("selected"));
  if (event.key === "Enter") { event.preventDefault(); items[index]?.click(); }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const next = (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items.forEach((item, i) => item.classList.toggle("selected", i === next));
    items[next].scrollIntoView({ block: "nearest" });
  }
});
promptInput.addEventListener("input", () => {
  promptInput.style.height = "auto";
  promptInput.style.height = Math.min(125, promptInput.scrollHeight) + "px";
});
document.getElementById("voiceSelect").onchange = event => {
  const value = event.target.value;
  if (ttsClient.neuralAvailable) ttsClient.selectedVoice = value;
  localStorage.setItem(ttsClient.neuralAvailable ? "jarvis.neuralVoice" : "jarvis.systemVoice", value);
};
speechRateSlider.value = ttsClient.speed;
speechRateVal.textContent = ttsClient.speed.toFixed(2) + "x";
coreGlowSlider.value = sphereVisualizer.glowIntensity;
coreGlowVal.textContent = sphereVisualizer.glowIntensity.toFixed(1) + "x";
document.getElementById("reducedMotionCheck").checked = sphereVisualizer.reducedMotion;
window.desktopAPI?.onGlobalShortcut(() => promptInput.focus());
window.desktopAPI?.onTrayAction(action => {
  if (action === "new-session") createNewSession();
  if (action === "start-voice" && !document.hidden) micBtn.click();
  if (action === "stop-voice") {clearCapture(); voiceCallSession.stop();}
  if (action === "mute-speech") ttsClient.stop();
});
window.desktopAPI?.onBackendError(() => {
  setStatus("Backend stopped", "error");
  document.getElementById("connectionLabel").textContent = "Restart backend";
  document.getElementById("connectionBtn").onclick = () => window.desktopAPI.restartBackend();
});
async function renderCodingStations(forceRefresh = false) {
  const list = document.getElementById("codingAppsList");
  const notice = document.getElementById("stationsNotice");
  const draft = promptInput.value.trim();
  if (!list) return;
  list.replaceChildren();
  if (notice) notice.textContent = forceRefresh ? "Refreshing…" : "Loading stations…";
  try {
    const res = await fetch(forceRefresh ? "/api/stations/refresh" : "/api/stations", {
      method: forceRefresh ? "POST" : "GET",
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const { stations = [] } = await res.json();
    let launchable = [];
    if (window.desktopAPI?.listCodingApps) {
      launchable = await window.desktopAPI.listCodingApps().catch(() => []);
    }
    if (notice) notice.textContent = `${stations.filter(s => s.availabilityStatus === "available").length} automated · ${stations.filter(s => s.availabilityStatus === "manual_only").length} manual-only`;
    for (const s of stations) {
      const card = document.createElement("div");
      card.className = "station-card";
      const header = document.createElement("div");
      header.className = "stations-head";
      const title = document.createElement("strong");
      title.textContent = s.displayName;
      const right = document.createElement("div");
      right.style.cssText = "display:flex;gap:6px;align-items:center;";
      const badge = document.createElement("span");
      badge.className = "popover-badge" + (s.availabilityStatus === "available" ? " free" : "");
      badge.textContent = s.availabilityStatus === "manual_only" ? "manual-only" : s.availabilityStatus;
      right.append(badge);
      if (launchable.includes(s.displayName)) {
        const launch = document.createElement("button");
        launch.className = "btn btn-secondary btn-sm";
        launch.textContent = draft ? "Copy & open ↗" : "Open ↗";
        launch.onclick = async () => {
          try {
            if (draft) await navigator.clipboard.writeText(draft);
            await window.desktopAPI.openCodingApp(s.displayName);
          } catch { setStatus("Could not open " + s.displayName, "error"); }
        };
        right.append(launch);
      }
      header.append(title, right);
      const meta = document.createElement("div");
      meta.className = "station-card-meta";
      const quotaText = s.quota && s.quota.known && s.quota.remainingPct !== null
        ? `${s.quota.remainingPct}% quota`
        : "Quota: unknown";
      meta.textContent = `Auth: ${s.authStatus} · ${quotaText}`;
      card.append(header, meta);
      if (s.models && s.models.length > 0) {
        const details = document.createElement("details");
        details.className = "station-models-details";
        const sum = document.createElement("summary");
        sum.textContent = `${s.models.length} model(s)`;
        const modelsDiv = document.createElement("div");
        modelsDiv.className = "station-models-list";
        modelsDiv.textContent = s.models.map(m => {
          const stats = m.totalRuns > 0 ? ` [${m.successRuns}/${m.totalRuns}, ${Math.round(m.avgLatencyMs || 0)}ms]` : "";
          return `${m.modelId} (${m.costTier})${stats}`;
        }).join(" · ");
        details.append(sum, modelsDiv);
        card.append(details);
      } else if (s.details) {
        const note = document.createElement("div");
        note.className = "station-models-list";
        note.textContent = s.details;
        card.append(note);
      }
      list.append(card);
    }
  } catch (err) {
    if (notice) notice.textContent = "Could not load stations: " + err.message;
  }
}

document.getElementById("refreshStationsBtn")?.addEventListener("click", () => renderCodingStations(true));
ttsClient.init();
loadModelCatalog();
loadingHistory = sendBtn.disabled = true;
loadSessions(true).finally(() => { if (!activeRequest && !sessionRevision) loadingHistory = sendBtn.disabled = false; });
refreshHealth();
setInterval(() => { if (!document.hidden && lastActiveOrchCount > 0) refreshHealth(); }, 15000);

