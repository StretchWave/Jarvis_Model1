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
    this.activeSource = null;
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

  async playAudioBuffer(arrayBuffer, onEnd) {
    this.ensureUnlocked();
    if (!this.ctx || !this.analyser) {
      if (onEnd) onEnd();
      return;
    }

    this.stopAudio();
    const epoch = this.playbackEpoch;
    try {
      const audioBuffer = await this.ctx.decodeAudioData(arrayBuffer);
      if (epoch !== this.playbackEpoch) { onEnd?.(); return; }
      const source = this.ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.analyser);
      source.connect(this.ctx.destination);

      source.onended = () => {
        source.disconnect();
        if (this.activeSource === source) this.activeSource = null;
        if (onEnd) onEnd();
      };

      this.activeSource = source;
      source.start(0);
    } catch (err) {
      if (onEnd) onEnd();
    }
  }

  stopAudio() {
    this.playbackEpoch++;
    if (this.activeSource) {
      try {
        this.activeSource.stop();
      } catch (e) {}
      this.activeSource = null;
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
    this.selectedVoice = localStorage.getItem("jarvis.neuralVoice") || "bm_george";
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
        this.systemVoices = this.synth.getVoices();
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

  async fetchAudioBuffer(sentence) {
    try {
      const res = await fetch("/api/voice/synthesize", {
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

    // Low-latency lookahead prefetching: fetch sentence[1] while sentence[0] is prepared
    let nextAudioPromise = null;


    for (let i = 0; i < sentences.length; i++) {
      if (generation !== this.generation) return;
      const sentence = sentences[i];

      if (this.neuralAvailable) {
        let arrayBuffer = null;
        if (i > 0 && nextAudioPromise) {
          arrayBuffer = await nextAudioPromise;
        } else {
          arrayBuffer = await this.fetchAudioBuffer(sentence);
        }

        // Immediately start prefetching the subsequent sentence while current plays
        if (i + 1 < sentences.length) {
          nextAudioPromise = this.fetchAudioBuffer(sentences[i + 1]);
        } else {
          nextAudioPromise = null;
        }

        if (generation !== this.generation) return;
        if (arrayBuffer && this.isSpeaking) {
          audioEngine.ensureUnlocked();
          await new Promise(resolve => audioEngine.playAudioBuffer(arrayBuffer, resolve));
          continue;
        }
      }

      // Fallback to browser SpeechSynthesis
      if (this.isSpeaking) {
        await this.speakSystemFallback(sentence);
      }
    }

    if (generation === this.generation) this.cleanup();
  }

  speakSystemFallback(sentence) {
    return new Promise((resolve) => {
      if (!this.synth || !sentence.trim()) { resolve(); return; }
      const utter = new SpeechSynthesisUtterance(sentence);
      utter.rate = this.speed;
      utter.voice = this.systemVoices.find(v => v.name === document.getElementById("voiceSelect").value) || null;
      utter.onend = () => resolve();
      utter.onerror = () => resolve();
      this.synth.speak(utter);
    });
  }

  stop() {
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
  loadSessions();
  togglePopover(sessionPopover);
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
  document.getElementById("modeLabel").textContent = isWebSearchActive ? "Web search" : "Automatic routing";
  document.getElementById("modeLabel").classList.toggle("active", isWebSearchActive);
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

// Workspace Popover Routing (Part 1 Req 6: Real lightweight views)
document.querySelectorAll("[data-workspace-target]").forEach(btn => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.workspaceTarget;
    toggleNavigation(false);
    closeAllPopovers();
    if (target === "models") {
      openSettings("modelsTab");
    } else if (target === "tasks") {
      openTasksModal();
    } else if (target === "projects") {
      openProjectsModal();
    } else if (target === "memories") {
      openMemoriesModal();
    }
  });
});

// Real Lightweight Workspace Views
async function openTasksModal() {
  const modal = document.getElementById("tasksModal");
  const body = document.getElementById("tasksModalBody");
  modal.classList.add("open");
  body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">Loading tasks...</div>`;
  try {
    const res = await fetch("/api/tasks");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const tasks = data.tasks || [];
    if (tasks.length === 0) {
      body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">No active tasks recorded.</div>`;
      return;
    }
    body.innerHTML = tasks.map(t => `
      <div class="workspace-item-card">
        <div>
          <div class="workspace-item-title">${escapeHtml(t.title)}</div>
          <div class="workspace-item-sub">${escapeHtml(t.status)}</div>
        </div>
        <button class="btn btn-secondary task-status" data-id="${escapeHtml(t.id)}" data-next="${t.status === "completed" ? "pending" : "completed"}">${t.status === "completed" ? "Reopen" : "Complete"}</button>
      </div>
    `).join("");
  } catch (e) {
    body.innerHTML = `<div style="color: #f43f5e; font-size: 13px;">Failed to load tasks: ${escapeHtml(e.message)}</div>`;
  }
}

async function openProjectsModal() {
  const modal = document.getElementById("projectsModal");
  const body = document.getElementById("projectsModalBody");
  modal.classList.add("open");
  body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">Loading projects...</div>`;
  try {
    const res = await fetch("/api/projects");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const projects = data.projects || [];
    if (projects.length === 0) {
      body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">No registered projects.</div>`;
      return;
    }
    body.innerHTML = projects.map(p => `
      <div class="workspace-item-card">
        <div>
          <div class="workspace-item-title">${escapeHtml(p.name)}</div>
          <div class="workspace-item-sub">${escapeHtml(p.path || p.description || '')}</div>
        </div>
      </div>
    `).join("");
  } catch (e) {
    body.innerHTML = `<div style="color: #f43f5e; font-size: 13px;">Failed to load projects: ${escapeHtml(e.message)}</div>`;
  }
}

async function openMemoriesModal() {
  const modal = document.getElementById("memoriesModal");
  const body = document.getElementById("memoriesModalBody");
  modal.classList.add("open");
  body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">Loading memories...</div>`;
  try {
    const res = await fetch("/api/memories");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const memories = data.memories || [];
    if (memories.length === 0) {
      body.innerHTML = `<div style="color: var(--text-secondary); font-size: 13px;">No memory records stored.</div>`;
      return;
    }
    body.innerHTML = memories.map(m => `
      <div class="workspace-item-card">
        <div>
          <div class="workspace-item-title">[${escapeHtml(m.category)}] ${escapeHtml(m.key)}</div>
          <div class="workspace-item-sub">${escapeHtml(m.content)}</div>
        </div>
        <span class="popover-badge">L${escapeHtml(m.importance || 1)}</span>
      </div>
    `).join("");
  } catch (e) {
    body.innerHTML = `<div style="color: #f43f5e; font-size: 13px;">Failed to load memories: ${escapeHtml(e.message)}</div>`;
  }
}

document.querySelectorAll("[data-draft]").forEach(button => {
  button.onclick = () => {
    button.closest(".modal-overlay").classList.remove("open");
    promptInput.value = button.dataset.draft;
    promptInput.focus();
  };
});
document.getElementById("tasksModalBody").addEventListener("click", async event => {
  const button = event.target.closest(".task-status");
  if (!button) return;
  button.disabled = true;
  try {
    const res = await fetch("/api/tasks/" + encodeURIComponent(button.dataset.id) + "/" + button.dataset.next, { method: "POST" });
    if (!res.ok) throw new Error("Could not update task");
    await openTasksModal();
  } catch (err) { button.disabled = false; setStatus(err.message, "error"); }
});

document.getElementById("closeTasksBtn")?.addEventListener("click", () => document.getElementById("tasksModal").classList.remove("open"));
document.getElementById("refreshTasksBtn")?.addEventListener("click", openTasksModal);
document.getElementById("closeProjectsBtn")?.addEventListener("click", () => document.getElementById("projectsModal").classList.remove("open"));
document.getElementById("refreshProjectsBtn")?.addEventListener("click", openProjectsModal);
document.getElementById("closeMemoriesBtn")?.addEventListener("click", () => document.getElementById("memoriesModal").classList.remove("open"));
document.getElementById("refreshMemoriesBtn")?.addEventListener("click", openMemoriesModal);

// Settings Modal
const settingsModal = document.getElementById("settingsModal");
const railSettingsBtn = document.getElementById("railSettingsBtn");
const closeSettingsBtn = document.getElementById("closeSettingsBtn");
const popoverOpenSettingsModels = document.getElementById("popoverOpenSettingsModels");

function openSettings(tabId = "modelsTab") {
  toggleNavigation(false);
  closeAllPopovers();
  if (tabId === "systemTab") refreshHealth();
  document.querySelectorAll(".tab-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.tab === tabId);
  });
  document.querySelectorAll(".tab-content").forEach(c => {
    c.style.display = c.id === tabId ? "block" : "none";
  });
  settingsModal.classList.add("open");
}

railSettingsBtn.addEventListener("click", () => openSettings("modelsTab"));
popoverOpenSettingsModels.addEventListener("click", () => openSettings("modelsTab"));
closeSettingsBtn.addEventListener("click", () => settingsModal.classList.remove("open"));

document.querySelectorAll(".tab-btn").forEach(b => {
  b.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(t => t.classList.remove("active"));
    b.classList.add("active");
    const tid = b.dataset.tab;
    document.querySelectorAll(".tab-content").forEach(c => {
      c.style.display = c.id === tid ? "block" : "none";
    });
  });
});

// Range slider updates
const agentWeightSlider = document.getElementById("agentWeightSlider");
const agentWeightVal = document.getElementById("agentWeightVal");
agentWeightSlider.addEventListener("input", (e) => {
  agentWeightVal.textContent = parseFloat(e.target.value).toFixed(2);
});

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
  if (deepaiGateway) {
    topbarModelLabel.textContent = chatModelName || deepaiModelName || "DeepAI Code";
    document.getElementById("popoverActiveModelName").textContent = chatModelName || deepaiModelName || "DeepAI Code";
    document.getElementById("popoverProvider").textContent = "DeepAI Code CLI";
    document.getElementById("popoverAgent").textContent = Number.isFinite(codexRemaining) ? "Codex eligible · " + codexRemaining + "% usage remaining" : "DeepAI Code";
    document.getElementById("deepaiModelDetail").textContent = "Conversation · " + (chatModelName || "DeepAI Code") + "  |  Coding · " + (deepaiModelName || "DeepAI Code");
    return;
  }
  if (isSessionStateStale) {
    if (topbarModelLabel) topbarModelLabel.textContent = "State unavailable";
    if (sessionStaleBadge) sessionStaleBadge.style.display = "inline-flex";
    document.getElementById("popoverActiveModelName").textContent = "Unavailable";
    document.getElementById("popoverProvider").textContent = "Provider: --";
    document.getElementById("popoverVariant").textContent = "Variant: --";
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
  document.getElementById("popoverProvider").textContent = `Provider: ${provider}`;
  document.getElementById("popoverVariant").textContent = `Variant: ${variant}`;
  document.getElementById("popoverAgent").textContent = `Agent: ${activeSessionAgent || configuredProfile.agent?.agentID || "build"}`;

  const matched = cachedCatalog.find(m => m.providerID === provider && (m.id === modelName || m.modelID === modelName));
  const cost = getModelCostBadge(matched);
  const costBadge = document.getElementById("popoverCostBadge");
  if (costBadge) {
    costBadge.textContent = cost.label.toUpperCase();
    costBadge.className = `popover-badge ${cost.tier.toLowerCase()}`;
    costBadge.title = cost.desc;
  }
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
  const agentWeight = parseFloat(document.getElementById("agentWeightSlider").value);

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

// Session Management & Stale State Tracking (Part 1 Req 4)
function renderSessions() {
  const list = document.getElementById("sessionPopoverList");
  const recent = document.getElementById("recentChats");
  for (const container of [list, recent]) {
    container.replaceChildren();
    for (const session of sessions) {
      const button = document.createElement("button");
      button.className = "popover-item";
      button.textContent = button.title = session.title || "Conversation";
      if (session.id === currentSessionId) button.setAttribute("aria-current", "true");
      button.onclick = () => switchSession(session.id, session.title);
      container.appendChild(button);
    }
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

function showPermissionRequest(req) {
  currentRequestId = req.requestId;
  btnApproveAlways.hidden = req.allowAlways === false;
  confirmDetails.textContent = `${req.details || req.description || "Action requires permission."} [${req.action}]`;
  confirmModal.classList.add("open");
  btnDeny.focus();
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
    const response = await fetch("/api/chat/stream", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ prompt, sessionId: currentSessionId, webSearch: isWebSearchActive })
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
            break;
          case "tool": progress.textContent = ev.name + " · " + ev.status; break;
          case "confirm_required": showPermissionRequest(ev); break;
          case "token":
            text += ev.text || "";
            message.textEl.innerHTML = formatMarkdown(text);
            progress.textContent = "";
            break;
          case "error": throw new Error(ev.error || "The request failed");
          case "done":
            completed = true;
            text = ev.fullText || text;
            const links = (ev.sources || []).map(source => source.url).filter(url => /^https?:\/\//i.test(url));
            message.textEl.innerHTML = formatMarkdown(links.length ? [text, "Sources", ...links].join("\n\n") : text);
            if (ev.lengthLimited) {
              progress.textContent = "Reply reached the model’s output limit. Ask me to continue for the rest.";
            } else {
              progress.remove();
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
      if (!failed && text && (isVoice || speakReplies.checked)) ttsClient.speakResponse(text);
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
    if (!this.recognition) return;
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

// Single-shot Push-to-Talk via Web Speech API in renderer
let singleShotRecognition = null;
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRec) {
  singleShotRecognition = new SpeechRec();
  singleShotRecognition.continuous = false;
  singleShotRecognition.interimResults = true;

  singleShotRecognition.onstart = () => {
    stateMgr.setState("LISTENING");
    micBtn.classList.add("active");
    audioEngine.connectMicrophone();
  };

  singleShotRecognition.onresult = (e) => {
    let transcript = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      transcript += e.results[i][0].transcript;
    }
    heardSpeech = Boolean(transcript.trim());
    promptInput.value = transcript;
  };

  let heardSpeech = false;
  singleShotRecognition.onerror = event => { heardSpeech = false; setStatus("Voice unavailable · " + event.error, "error"); };
  singleShotRecognition.onend = () => {
    micBtn.classList.remove("active");
    audioEngine.disconnectMicrophone();
    if (stateMgr.getState() === "LISTENING") {
      stateMgr.setState("IDLE");
    }
    if (heardSpeech && promptInput.value.trim()) {
      heardSpeech = false;
      submitPrompt({ voice: true });
    }
  };

  micBtn.addEventListener("click", () => {
    if (voiceCallSession.isActive) {
      voiceCallSession.stop();
      return;
    }
    if (micBtn.classList.contains("active")) {
      singleShotRecognition.stop();
    } else {
      audioEngine.ensureUnlocked();
      heardSpeech = false;
      singleShotRecognition.start();
    }
  });
}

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
  { id: "toggle-voice-call", title: "Toggle voice call mode", desc: "Start or stop continuous hands-free voice conversation", action: () => voiceCallSession.toggle() },
  { id: "emergency-stop", title: "Emergency stop (Esc)", desc: "Immediately silence voice playback and halt active speech", action: () => { ttsClient.stop(); fetch("/api/voice/stop", { method: "POST" }).catch(() => {}); } },
  { id: "model-settings", title: "Model settings", desc: "Configure models, variants, and agents", action: () => openSettings("modelsTab") },
  { id: "voice-settings", title: "Voice settings", desc: "Select speech voice and speed", action: () => openSettings("voiceTab") },
  { id: "new-session", title: "New session", desc: "Create a fresh conversation session", action: createNewSession },
  { id: "view-tasks", title: "View tasks", desc: "Inspect active background tasks", action: openTasksModal },
  { id: "view-projects", title: "View projects", desc: "Browse workspace projects", action: openProjectsModal },
  { id: "view-memories", title: "View memory", desc: "Inspect persistent facts and memories", action: openMemoriesModal },
  { id: "web-search-toggle", title: "Toggle web search", desc: "Enable live internet browsing", action: () => document.getElementById("popoverWebToggle").click() },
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
document.getElementById("commandsBtn").onclick = openCommandPalette;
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
if (!SpeechRec) {
  for (const id of ["voiceCallBtn", "micBtn"]) {
    const button = document.getElementById(id);
    button.disabled = true;
    button.title = "Speech recognition is unavailable in this browser";
  }
}
speechRateSlider.value = ttsClient.speed;
speechRateVal.textContent = ttsClient.speed.toFixed(2) + "x";
coreGlowSlider.value = sphereVisualizer.glowIntensity;
coreGlowVal.textContent = sphereVisualizer.glowIntensity.toFixed(1) + "x";
document.getElementById("reducedMotionCheck").checked = sphereVisualizer.reducedMotion;
window.desktopAPI?.onGlobalShortcut(() => promptInput.focus());
window.desktopAPI?.onTrayAction(action => {
  if (action === "new-session") createNewSession();
  if (action === "start-voice") voiceCallSession.start();
  if (action === "stop-voice") voiceCallSession.stop();
  if (action === "mute-speech") ttsClient.stop();
});
window.desktopAPI?.onBackendError(() => {
  setStatus("Backend stopped", "error");
  document.getElementById("connectionLabel").textContent = "Restart backend";
  document.getElementById("connectionBtn").onclick = () => window.desktopAPI.restartBackend();
});
const codingAppsBtn = document.getElementById("codingAppsBtn");
const codingAppsDialog = document.getElementById("codingAppsDialog");
if (window.desktopAPI?.listCodingApps) {
  codingAppsBtn.hidden = false;
  codingAppsBtn.onclick = async () => {
    const list = document.getElementById("codingAppsList");
    const notice = document.getElementById("codingAppsNotice");
    const draft = promptInput.value.trim();
    list.replaceChildren();
    notice.textContent = "Checking Windows apps…";
    codingAppsDialog.showModal();
    try {
      const names = await window.desktopAPI.listCodingApps();
      notice.textContent = names.length ? "" : "No supported coding apps were found.";
      for (const name of names) {
        const row = document.createElement("div");
        row.className = "station-row";
        const title = document.createElement("strong");
        title.textContent = name;
        const launch = document.createElement("button");
        launch.textContent = draft ? "Copy draft & open ↗" : "Open ↗";
        launch.setAttribute("aria-label", launch.textContent + " " + name);
        launch.onclick = async () => {
          try {
            if (draft) await navigator.clipboard.writeText(draft);
            await window.desktopAPI.openCodingApp(name);
            notice.textContent = draft ? "Draft copied. Paste it into " + name + "." : "Requested launch of " + name + ".";
          } catch { notice.textContent = "Could not complete the handoff to " + name + "."; }
        };
        row.append(title, launch); list.append(row);
      }
    } catch { notice.textContent = "Windows app discovery is unavailable."; }
  };
}
document.getElementById("closeCodingApps").onclick = () => codingAppsDialog.close();
ttsClient.init();
loadModelCatalog();
loadingHistory = sendBtn.disabled = true;
loadSessions(true).finally(() => { if (!activeRequest && !sessionRevision) loadingHistory = sendBtn.disabled = false; });
refreshHealth();

