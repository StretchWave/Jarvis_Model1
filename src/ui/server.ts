/**
 * JARVIS Desktop Web UI Server
 * 
 * High-performance, zero-dependency HTTP server:
 * - Serves rich dashboard UI
 * - Server-Sent Events (SSE) streaming API for real-time tokens & progress
 * - Push-to-talk voice support
 * - Session and permission management
 */

import { randomBytes, createHmac } from "node:crypto";
import { transcribe } from "../voice/local_stt.ts";
import { usageAPI } from "./usage_api.ts";
import { ready as piReady } from "../sandbox/windows/native.ts";
import { SandboxBroker } from "../sandbox/broker.ts";
import { missionAPI } from "./mission_api.ts";
import * as http from "node:http";
import * as fs from "node:fs";
import { JarvisCore } from "../core.ts";
import { Logger } from "../logger.ts";
import { OpenCodeError, modelSupportsVariant, getModelCostTier } from "../opencode_client.ts";
import { cleanupObsoleteLocalChatFiles, inspectObsoleteLocalChatFiles } from "../models/local_cleanup.ts";
import { KNOWN_CREDENTIALS } from "../security/credentials.ts";
import { bootstrapGitProject } from "../orchestration/project_bootstrapper.ts";
import * as path from "node:path";
import * as fsSync from "node:fs";

const publicRoot = new URL("../../public/", import.meta.url);
const html = { file: "index.html", type: "text/html; charset=utf-8" };
const assets = new Map([
  ["/", html], ["/index.html", html],
  ["/favicon.ico", { file: "favicon.ico", type: "image/x-icon" }],
  ["/workspace.css", { file: "workspace.css", type: "text/css; charset=utf-8" }],
  ["/access.js", { file:"access.js", type:"text/javascript; charset=utf-8" }],
  ["/desk.js", { file: "desk.js", type: "text/javascript; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
]);

export class JarvisServer {
  private sandbox: SandboxBroker;
  private core: JarvisCore;
  private logger: Logger;
  private server: http.Server | null = null;
  private port: number;
  private host: string;

  readonly accessKey=randomBytes(32).toString("hex");
  private pairing?:{code:string, until:number};
  private browserKeys=new Map<string,number>();
  private power="unknown";
  async runWorkflowStep(){
    const desk=this.core.db.desk;
    void desk.pump(this.core.creds.telegramToken()||"").catch(()=>this.logger.error("Phone bridge unavailable"));
    if(!desk.held)await this.sandbox.tick();
  }
  get powerEvent() {return this.power;}
  set powerEvent(event:string) {
    this.power=event;
    this.sandbox.setPower(event);
  }
  queueDepth=0;
  requestShutdown?:()=>void;
  get boundPort() {return this.port;}

  constructor(core: JarvisCore, port = 31415, host = "127.0.0.1") {
    this.core = core;
    this.sandbox = new SandboxBroker(core);
    core.db.desk?.attach(id=>this.sandbox.stop(id));
    if(process.env.LOCALAPPDATA)core.db.desk?.useLock(path.join(process.env.LOCALAPPDATA,"Jarvis","runtime"));
    core.db.desk?.setSpeaker(async text=>(await core.voice.synthesize(text,{voice:"bm_lewis",speed:1})).audioBuffer);
    this.port = port;
    if(!["127.0.0.1","localhost"].includes(host)) throw new Error("Loopback only");
    this.host = "127.0.0.1";
    this.logger = core.logger.forComponent("JarvisServer");
  }

  public start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        let url: URL;
        try { url = new URL(req.url || "/", "http://localhost"); }
        catch { res.writeHead(400).end("Invalid URL"); return; }
        const host = req.headers.host || "";
        if (["127.0.0.1", "localhost", "::1"].includes(this.host) &&
            !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) {
          res.writeHead(403).end("Invalid host");
          return;
        }
        res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");

        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) {
          res.writeHead(403);
          res.end("Cross-origin requests are disabled.");
          return;
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }

        const asset = assets.get(url.pathname);
        if (asset && req.method === "GET") {
          try {
            const content = await fs.promises.readFile(new URL(asset.file, publicRoot));
            res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
            res.end(content);
          } catch {
            res.writeHead(404);
            res.end("Asset unavailable");
          }
          return;
        }

        if (url.pathname === "/api/health" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ready" }));
          return;
        }

        res.setHeader("Cache-Control","no-store");
        const bearer=req.headers.authorization;
        if(url.pathname==="/api/identity" && req.method==="GET") {
          const nonce=url.searchParams.get("nonce")||"";
          if(!/^[a-f0-9]{64}$/.test(nonce)) return void res.writeHead(400).end();
          return void res.end(createHmac("sha256",this.accessKey).update(nonce).digest("hex"));
        }
        if(url.pathname==="/api/pair" && req.method==="POST" && this.pairing &&
          this.pairing.until>Date.now() && bearer==="Bearer "+this.pairing.code) {
          this.pairing=undefined;
          const key=randomBytes(32).toString("hex");
          this.browserKeys.set("Bearer "+key,Date.now()+12*3600000);
          return void res.end(key);
        }
        const owner=bearer==="Bearer "+this.accessKey;
        if(!owner && (this.browserKeys.get(bearer||"")??0)<=Date.now()) return void res.writeHead(401).end();
        if(url.pathname==="/api/desk"){
          res.setHeader("Content-Type","application/json");
          const token=this.core.creds.telegramToken()||"";
          const desk=this.core.db.desk;
          if(req.method==="GET"){
            const view=url.searchParams.get("view");
            return void res.end(JSON.stringify(view==="pulse"?desk.heartbeat():view==="report"?desk.report():desk.status(token)));
          }
          if(req.method!=="POST")return void res.writeHead(405).end();
          try{
            let raw="";
            for await(const chunk of req){raw+=chunk;if(raw.length>512)throw Error()}
            const {op,days}=JSON.parse(raw);
            return void res.end(JSON.stringify(desk.action(op,token,days)));
          }catch{return void res.writeHead(409).end(JSON.stringify({error:"Refresh the workspace and check the bot configuration."}))}
        }
        if(url.pathname==="/api/usage"){
          await usageAPI(this.core,req,res);
          return;
        }
        if(url.pathname==="/api/service" && req.method==="GET") {
          const ffmpegAvailable = process.platform === "win32" && !!process.env.LOCALAPPDATA &&
            fsSync.existsSync(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
          const moonshineAvailable = fsSync.existsSync(new URL("../../node_modules/jarvis-moonshine/models/encoder_model.ort", import.meta.url));
          return void res.end(JSON.stringify({queueDepth:this.queueDepth,power:this.powerEvent,workersEnabled:false,piSandboxAvailable:piReady(),offlineSandbox:"quickjs-wasm-v1",ffmpegAvailable,moonshineAvailable}));
        }
        if(url.pathname==="/api/sandbox" || url.pathname==="/api/missions" || url.pathname==="/api/notifications") {
          await missionAPI(this.core.db.missions,url,req,res,this.sandbox,this.core);
          return;
        }
        if(owner && req.method==="POST") {
          if(url.pathname==="/api/pair-code") {
            for(const [k,until] of this.browserKeys) if(until<=Date.now()) this.browserKeys.delete(k);
            this.pairing={code:randomBytes(12).toString("hex"),until:Date.now()+60000};
            return void res.end(this.pairing.code);
          }
          if(url.pathname==="/api/shutdown" && this.requestShutdown) {
            res.once("finish",()=>setImmediate(()=>this.requestShutdown?.()));
            return void res.end("Stopping");
          }
          if(url.pathname==="/api/power") {
            const event=url.searchParams.get("event")||"";
            if(!["ac","battery","suspend","resume"].includes(event)) return void res.writeHead(400).end();
            this.powerEvent=event;
            return void res.end();
          }
        }
        if(url.pathname==="/api/team" && req.method==="GET") {
          const team = {
            allowHostAgents: this.core.config.orchestration.allowHostAgents === true,
            allowSubscriptionStations: this.core.config.orchestration.allowSubscriptionStations === true,
            maxConcurrentWorkers: this.core.config.orchestration.maxConcurrentWorkers,
            freeOnly: this.core.config.router.freeOnly,
            requireApprovalForMainMerge: true,
            groqConfigured: this.core.creds.hasProviderKey("GROQ_API_KEY"),
            nvidiaConfigured: this.core.creds.hasProviderKey("NVIDIA_API_KEY"),
            chatReady: this.core.cloudChat.hasAnyConfiguredCredential(),
            telegramPaired: this.core.db.desk.status(this.core.creds.telegramToken() || "").paired,
            held: this.core.db.desk.held,
            stations: this.core.registry.getStations(),
            orchestrations: this.core.orchestrator.listSnapshots(20),
          };
          res.setHeader("Content-Type", "application/json");
          return void res.end(JSON.stringify(team));
        }
        if(url.pathname==="/api/team/mode" && req.method==="POST") {
          let raw="";
          for await(const chunk of req){raw+=chunk;if(raw.length>1024)return void res.writeHead(413).end();}
          try {
            const parsed = JSON.parse(raw || "{}");
            this.core.setTeamMode({
              allowHostAgents: typeof parsed.allowHostAgents === "boolean" ? parsed.allowHostAgents : undefined,
              allowSubscriptionStations: typeof parsed.allowSubscriptionStations === "boolean" ? parsed.allowSubscriptionStations : undefined,
              maxConcurrentWorkers: typeof parsed.maxConcurrentWorkers === "number" ? parsed.maxConcurrentWorkers : undefined,
            });
            res.setHeader("Content-Type", "application/json");
            return void res.end(JSON.stringify({
              allowHostAgents: this.core.config.orchestration.allowHostAgents === true,
              allowSubscriptionStations: this.core.config.orchestration.allowSubscriptionStations === true,
              maxConcurrentWorkers: this.core.config.orchestration.maxConcurrentWorkers,
            }));
          } catch (err: any) {
            return void res.writeHead(400, {"Content-Type":"application/json"}).end(JSON.stringify({ error: err?.message || "Invalid team settings" }));
          }
        }
        if(req.method==="POST" && !this.core.config.orchestration.allowHostAgents &&
           (/^\/api\/orchestrations(?:\/|$)/.test(url.pathname) || url.pathname==="/api/stations/refresh" ||
           (this.core.serviceMode && (url.pathname==="/api/models" || /^\/api\/session\/[^/]+\/(model|agent)$/.test(url.pathname))))) {
          return void res.writeHead(409,{"Content-Type":"application/json"}).end(JSON.stringify({
            error:"Enable Team Agents first (in Team), or use a scoped sandbox mission."
          }));
        }
        if(this.core.serviceMode && !this.core.config.orchestration.allowHostAgents && req.method==="GET" && ["/api/models","/api/agents"].includes(url.pathname)) {
          return void res.end(JSON.stringify({configured:this.core.config.models,catalog:[],agents:[],
            gateway:this.core.config.modelGateway,discovery:"paused"}));
        }
        const deepai = this.core.deepai;
        if (deepai && (/^\/api\/(models|agents)$/.test(url.pathname) || /^\/api\/session\/[^/]+\/(model|agent)$/.test(url.pathname))) {
          if (req.method === "GET" && url.pathname === "/api/models") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ gateway: "deepai-code", selection: deepai.selection }));
          } else {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "DeepAI Code is active. Set deepai.selection in jarvis.config.json to change models." }));
          }
          return;
        }

        // GET /api/status
        if (url.pathname === "/api/status" && req.method === "GET") {
          const provider = !this.core.serviceMode && deepai ? await deepai.inspect().catch((err: Error) => ({ ok: false, name: deepai.name, error: err.message })) : undefined;
          const ocHealth = this.core.serviceMode || deepai ? undefined : await this.core.opencode.health();
          const routerStats = this.core.cloudRouter.getLatencyStats();
          const stations = this.core.registry.getStations();
          const snapshots = this.core.serviceMode && !this.core.config.orchestration.allowHostAgents ? [] : this.core.orchestrator.listSnapshots(10);
          const missions = this.core.db.missions.list();
          const activeOrchestrations = missions.filter(m=>["running","verifying"].includes(m.state)).length + snapshots
            .filter((s) => ["planning", "ready", "running", "awaiting_approval", "reviewing"].includes(s.orchestration.status)).length;
          const pendingApprovals = missions.filter(m=>["waiting_owner","ready_for_review"].includes(m.state)).length +
            snapshots.filter((s) => s.orchestration.status === "awaiting_approval").length +
            this.core.getPendingPermissions().length;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            status: "online",
            version: this.core.config.version,
            opencode: ocHealth,
            gateway: this.core.config.modelGateway || "opencode",
            provider,
            chatModel: this.core.fastModel.name,
            router: {
              enabled: this.core.config.router.enabled,
              primary: `${this.core.config.router.primary.provider}/${this.core.config.router.primary.model}`,
              freeOnly: this.core.config.router.freeOnly,
              configured: this.core.cloudRouter.hasEligibleProvider(),
              stats: routerStats,
            },
            stationsCount: stations.length,
            availableStations: stations.filter((s) => s.availabilityStatus === "available").length,
            activeOrchestrations,
            pendingApprovals,
            uptimeSec: process.uptime(),
          }));
          return;
        }

        // GET /api/stations
        if (url.pathname === "/api/stations" && req.method === "GET") {
          const stations = this.core.registry.getStations();
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ stations }));
          return;
        }

        // POST /api/stations/refresh
        if (url.pathname === "/api/stations/refresh" && req.method === "POST") {
          try {
            const stations = await this.core.registry.refreshAll();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ stations }));
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }

        // GET /api/orchestration/config
        if (url.pathname === "/api/orchestration/config" && req.method === "GET") {
          const today = new Date().toISOString().slice(0, 10);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({
            router: this.core.config.router,
            cloudChat: this.core.config.cloudChat,
            orchestration: this.core.config.orchestration,
            stats: this.core.cloudRouter.getLatencyStats(),
            usageToday: this.core.db.listProviderUsage(today),
            credentials: this.core.creds.listStatuses(),
          }));
          return;
        }

        // POST /api/orchestration/config
        if (url.pathname === "/api/orchestration/config" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const parsed = JSON.parse(body || "{}");
              this.core.updateOrchestrationSettings({
                router: parsed.router,
                cloudChat: parsed.cloudChat,
                orchestration: parsed.orchestration,
              });
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                success: true,
                router: this.core.config.router,
                cloudChat: this.core.config.cloudChat,
                orchestration: this.core.config.orchestration,
              }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // GET /api/credentials (status only; NEVER returns raw secrets)
        if (url.pathname === "/api/credentials" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ credentials: this.core.creds.listStatuses() }));
          return;
        }

        // POST /api/credentials (write-only; stores in OS DPAPI or backend memory)
        if (url.pathname === "/api/credentials" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const { name, value, persist } = JSON.parse(body || "{}");
              if (!KNOWN_CREDENTIALS.some((k) => k.name === name)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Unsupported credential key name." }));
                return;
              }
              if (typeof value !== "string") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Credential value must be a string." }));
                return;
              }
              if(name==="TELEGRAM_BOT_TOKEN"){
                if(!/^\d{5,16}:[\w-]{20,150}$/.test(value.trim()))return void res.writeHead(400).end();
                if(this.core.creds.telegramToken()!==value.trim())this.core.db.desk.unlink();
              }
              const result = this.core.creds.set(name, value, persist !== false);
              this.core.cloudRouter.clearCache();
              this.core.refreshFastModel();
              res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
              res.end(JSON.stringify({
                success: true,
                stored: result.stored,
                source: result.source,
                warning: result.warning,
                credentials: this.core.creds.listStatuses(),
              }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // DELETE /api/credentials/:name
        const credDeleteMatch = url.pathname.match(/^\/api\/credentials\/([^/]+)$/);
        if (credDeleteMatch && req.method === "DELETE") {
          const name = decodeURIComponent(credDeleteMatch[1]);
          if (!KNOWN_CREDENTIALS.some((k) => k.name === name)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Unsupported credential key name." }));
            return;
          }
          if(name==="TELEGRAM_BOT_TOKEN")this.core.db.desk.unlink();
          this.core.creds.delete(name);
          this.core.cloudRouter.clearCache();
          this.core.refreshFastModel();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, credentials: this.core.creds.listStatuses() }));
          return;
        }

        // GET /api/orchestrations
        if (url.pathname === "/api/orchestrations" && req.method === "GET") {
          const orchestrations = this.core.orchestrator.listSnapshots(20);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ orchestrations, historical: this.core.serviceMode && !this.core.config.orchestration.allowHostAgents }));
          return;
        }

        // POST /api/orchestrations (launch orchestration directly for a project + goal)
        if (url.pathname === "/api/orchestrations" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", async () => {
            try {
              const { goal, projectId, sessionId } = JSON.parse(body || "{}");
              if (typeof goal !== "string" || !goal.trim()) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "An orchestration goal is required." }));
                return;
              }
              const project = projectId ? this.core.memoryMgr.getProject(projectId) : null;
              const projectDir = project?.path || (this.core.config.deepai?.workspaceRoot ? path.resolve(path.dirname(this.core.configPath), this.core.config.deepai.workspaceRoot) : path.dirname(this.core.configPath));
              const session = sessionId && this.core.db.getSession(sessionId) ? sessionId : (await this.core.sessionMgr.getOrCreateActiveSession("coding", projectId)).id;

              // Kick off asynchronously so the UI immediately sees the orchestration card
              void this.core.orchestrator.runOrchestration({
                sessionId: session,
                projectId: project?.id,
                projectDir,
                goal: goal.trim(),
              }).catch((err) => this.logger.error("Direct orchestration failed:", err));

              res.writeHead(202, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ started: true }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // GET /api/orchestrations/:id/diff
        const orchDiffMatch = url.pathname.match(/^\/api\/orchestrations\/([^/]+)\/diff$/);
        if (orchDiffMatch && req.method === "GET") {
          if (this.core.serviceMode && !this.core.config.orchestration.allowHostAgents) return void res.writeHead(409).end();
          const orchId = decodeURIComponent(orchDiffMatch[1]);
          const diff = await this.core.orchestrator.getDiff(orchId);
          res.writeHead(diff.ok ? 200 : 404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(diff));
          return;
        }

        // POST /api/orchestrations/:id/review (cross-agent second-opinion review)
        const orchReviewMatch = url.pathname.match(/^\/api\/orchestrations\/([^/]+)\/review$/);
        if (orchReviewMatch && req.method === "POST") {
          const orchId = decodeURIComponent(orchReviewMatch[1]);
          const out = await this.core.orchestrator.runCrossAgentReview(orchId);
          res.writeHead(out.ok ? 200 : 409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(out));
          return;
        }

        // POST /api/session/:id/project (bind or clear active project for conversation)
        const sessionProjectMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/project$/);
        if (sessionProjectMatch && req.method === "POST") {
          const sessionId = decodeURIComponent(sessionProjectMatch[1]);
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const { projectId } = JSON.parse(body || "{}");
              if (projectId && !this.core.memoryMgr.getProject(projectId)) {
                res.writeHead(404, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Project not found." }));
                return;
              }
              const ok = this.core.db.updateSessionProject(sessionId, projectId || null);
              res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok, projectId: projectId || null }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/projects/bootstrap (create new Git repo + initial commit + register)
        if (url.pathname === "/api/projects/bootstrap" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", async () => {
            try {
              const { targetDir, name, description, stack, sessionId } = JSON.parse(body || "{}");
              if (typeof targetDir !== "string" || !targetDir.trim()) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "A target folder path is required." }));
                return;
              }
              const boot = await bootstrapGitProject({ targetDir: targetDir.trim(), name, description, stack });
              if (!boot.ok || !boot.projectDir) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: boot.error || "Bootstrap failed." }));
                return;
              }
              const id = `proj_${(boot.name || "project").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 32)}_${Date.now().toString(36)}`;
              const rec = this.core.memoryMgr.setProject({ id, name: boot.name || path.basename(boot.projectDir), path: boot.projectDir, description });
              if (sessionId && this.core.db.getSession(sessionId)) {
                this.core.db.updateSessionProject(sessionId, rec.id);
              }
              const git = await this.core.orchestrator.getWorktreeManager().inspectRepository(boot.projectDir);
              res.writeHead(201, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ project: { ...rec, git }, initialCommit: boot.initialCommit, technologies: boot.technologies }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/orchestrations/:id/(approve|reject|cancel)
        const orchAction = url.pathname.match(/^\/api\/orchestrations\/([^/]+)\/(approve|reject|cancel)$/);
        if (orchAction && req.method === "POST") {
          const orchId = decodeURIComponent(orchAction[1]);
          const action = orchAction[2];
          if (action === "approve") {
            const out = await this.core.orchestrator.approveMainMerge(orchId);
            res.writeHead(out.ok ? 200 : 409, { "Content-Type": "application/json" });
            res.end(JSON.stringify(out));
            return;
          }
          if (action === "reject") {
            const ok = this.core.orchestrator.rejectMainMerge(orchId);
            res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok }));
            return;
          }
          if (action === "cancel") {
            const ok = await this.core.orchestrator.cancelOrchestration(orchId);
            res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok }));
            return;
          }
        }

        // GET /api/runs (Run Inspector history)
        if (url.pathname === "/api/runs" && req.method === "GET") {
          const sessionId = url.searchParams.get("sessionId") || undefined;
          const runs = this.core.inspector.listRuns(sessionId, 25);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ runs }));
          return;
        }

        // GET /api/system/local-chat (inspect obsolete local LLM files without deleting)
        if (url.pathname === "/api/system/local-chat" && req.method === "GET") {
          const info = inspectObsoleteLocalChatFiles();
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(info));
          return;
        }

        // POST /api/system/cleanup-local-chat (requires explicit confirm: true)
        if (url.pathname === "/api/system/cleanup-local-chat" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const parsed = JSON.parse(body || "{}");
              if (parsed.confirm !== true) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Confirmation required before deleting obsolete local chat files." }));
                return;
              }
              const result = cleanupObsoleteLocalChatFiles({ confirm: true });
              res.writeHead(result.error ? 400 : 200, { "Content-Type": "application/json" });
              res.end(JSON.stringify(result));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // GET /api/config
        if (url.pathname === "/api/config" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            gateway: this.core.config.modelGateway || "opencode",
            name: this.core.config.personality.name,
            userTitle: this.core.config.personality.userTitle,
            models: this.core.config.models,
            version: this.core.config.version,
          }));
          return;
        }

        // GET /api/agents
        if (url.pathname === "/api/agents" && req.method === "GET") {
          try {
            const agents = await this.core.opencode.listAgents({ primaryOnly: true });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ agents }));
          } catch (err: any) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Failed to retrieve OpenCode agents catalog: ${err.message}`, status: 502 }));
          }
          return;
        }

        // GET /api/sessions
        if (url.pathname === "/api/sessions" && req.method === "GET") {
          try {
            const sessions = this.core.db.listSessions("active");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ sessions }));
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }

        // GET /api/tasks
        if (url.pathname === "/api/tasks" && req.method === "GET") {
          const status = url.searchParams.get("status") as any;
          const projectId = url.searchParams.get("projectId") || undefined;
          const tasks = this.core.memoryMgr.listTasks(status, projectId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ tasks }));
          return;
        }

        const taskStatus = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(completed|pending)$/);
        if (taskStatus && req.method === "POST") {
          const updated = this.core.memoryMgr.updateTaskStatus(taskStatus[1], taskStatus[2] as "completed" | "pending");
          res.writeHead(updated ? 204 : 404);
          res.end();
          return;
        }

        // DELETE /api/tasks/:id
        const taskDelete = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
        if (taskDelete && req.method === "DELETE") {
          const ok = this.core.db.deleteTask(decodeURIComponent(taskDelete[1]));
          res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ deleted: ok }));
          return;
        }

        // DELETE /api/memories/:id
        const memoryDelete = url.pathname.match(/^\/api\/memories\/([^/]+)$/);
        if (memoryDelete && req.method === "DELETE") {
          const ok = this.core.db.deleteMemory(decodeURIComponent(memoryDelete[1]));
          res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ deleted: ok }));
          return;
        }

        // DELETE /api/projects/:id
        const projectDelete = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
        if (projectDelete && req.method === "DELETE") {
          const ok = this.core.db.deleteProject(decodeURIComponent(projectDelete[1]));
          res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ deleted: ok }));
          return;
        }

        // POST /api/sessions/clear
        if (url.pathname === "/api/sessions/clear" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const parsed = body ? JSON.parse(body) : {};
              const result = this.core.db.clearAllChatHistory(parsed.includeRuns === true);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ success: true, ...result }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/sessions/:id/rename
        const sessionRename = url.pathname.match(/^\/api\/session\/([^/]+)\/rename$/);
        if (sessionRename && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            try {
              const { title } = JSON.parse(body || "{}");
              if (typeof title !== "string" || !title.trim()) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "A non-empty title is required." }));
                return;
              }
              const ok = this.core.db.renameSession(decodeURIComponent(sessionRename[1]), title);
              res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // DELETE /api/session/:id
        const sessionDelete = url.pathname.match(/^\/api\/session\/([^/]+)$/);
        if (sessionDelete && req.method === "DELETE") {
          const ok = this.core.db.deleteSession(decodeURIComponent(sessionDelete[1]));
          res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ deleted: ok }));
          return;
        }

        // GET /api/projects
        if (url.pathname === "/api/projects" && req.method === "GET") {
          const projects = this.core.db.listProjects();
          const enriched = await Promise.all(
            projects.map(async (p) => {
              const gitInfo = this.core.serviceMode && !this.core.config.orchestration.allowHostAgents ? null : await this.core.orchestrator.getWorktreeManager().inspectRepository(p.path);
              return { ...p, git: gitInfo };
            })
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ projects: enriched }));
          return;
        }

        // POST /api/projects
        if (url.pathname === "/api/projects" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", async () => {
            try {
              const { name, path: projectPath, description } = JSON.parse(body || "{}");
              if (!projectPath || typeof projectPath !== "string" || !fsSync.existsSync(projectPath)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "A valid existing folder path is required." }));
                return;
              }
              const resolved = path.resolve(projectPath);
              const projName = (typeof name === "string" && name.trim()) || path.basename(resolved);
              const id = `proj_${projName.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 32)}_${Date.now().toString(36)}`;
              const rec = this.core.memoryMgr.setProject({ id, name: projName, path: resolved, description });
              const git = this.core.serviceMode && !this.core.config.orchestration.allowHostAgents ? null : await this.core.orchestrator.getWorktreeManager().inspectRepository(resolved);
              res.writeHead(201, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ project: { ...rec, git } }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // GET /api/memories
        if (url.pathname === "/api/memories" && req.method === "GET") {
          const query = url.searchParams.get("q") || "";
          const projectId = url.searchParams.get("projectId") || undefined;
          const memories = this.core.db.getRelevantMemories(query, projectId, 50);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ memories }));
          return;
        }

        // POST /api/sessions
        if (url.pathname === "/api/sessions" && req.method === "POST") {
          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              let parsed: any = {};
              try { parsed = JSON.parse(body); } catch {}
              const title = parsed.title || `Session ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
              const category = parsed.category || "general";
              const session = await this.core.sessionMgr.createSession({
                title,
                category,
                createOpenCodeSession: !this.core.serviceMode && !deepai && parsed.localOnly !== true,
              });
              res.writeHead(201, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ session }));
            } catch (err: any) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        const historyMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/history$/);
        if (historyMatch && req.method === "GET") {
          const id = historyMatch[1];
          if (!this.core.db.getSession(id)) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Conversation not found" }));
            return;
          }
          const turns = this.core.db.getRecentConversationTurns(id, 200);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ turns }));
          return;
        }

        // GET /api/session/:id - Query verified active session state
        const sessionDetailMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
        if (sessionDetailMatch && req.method === "GET") {
          const sessionId = decodeURIComponent(sessionDetailMatch[1]);
          const session = this.core.db.getSession(sessionId);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Session "${sessionId}" not found` }));
            return;
          }
          if(this.core.serviceMode) {
            return void res.end(JSON.stringify({session,configuredModels:this.core.config.models}));
          }
          if (deepai) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ session, gateway: "deepai-code", selection: deepai.selection }));
            return;
          }
          let ocSession: any = null;
          try {
            const ocSessionId = await this.core.sessionMgr.ensureOpenCodeSession(sessionId);
            ocSession = await this.core.opencode.getSession(ocSessionId);
          } catch (err: any) {
            this.logger.warn(`Could not fetch OpenCode session for ${sessionId}: ${err.message}`);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            session,
            opencodeSession: ocSession,
            activeModel: ocSession?.model || ocSession?.data?.model || null,
            activeAgent: ocSession?.agent || ocSession?.data?.agent || null,
            configuredModels: this.core.config.models,
          }));
          return;
        }

        // GET /api/models
        if (url.pathname === "/api/models" && req.method === "GET") {
          try {
            const catalog = await this.core.opencode.listModels();
            const agents = await this.core.opencode.listAgents({ primaryOnly: true });
            const enrichedCatalog = catalog.map((m: any) => ({
              ...m,
              costTier: getModelCostTier(m),
            }));
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              configured: this.core.config.models,
              catalog: enrichedCatalog,
              agents,
            }));
          } catch (err: any) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              error: `Failed to retrieve OpenCode model or agent catalog: ${err.message}`,
              status: 502,
            }));
          }
          return;
        }

        // POST /api/models
        if (url.pathname === "/api/models" && req.method === "POST") {
          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              let parsed: any;
              try {
                parsed = JSON.parse(body);
              } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Malformed JSON payload" }));
                return;
              }

              const fast = parsed.fast || (parsed.providerID && parsed.modelID ? { providerID: parsed.providerID, modelID: parsed.modelID, variant: parsed.variant } : undefined);
              const agent = parsed.agent;
              const agentWeight = parsed.agentWeight;
              const persist = parsed.persist;
              const sessionId = parsed.sessionId || parsed.sessionID;

              // Validate against catalog without hiding failures (Requirement 12 & 13)
              let catalog: any[];
              try {
                catalog = await this.core.opencode.listModels();
              } catch (err: any) {
                res.writeHead(502, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `Cannot validate models: OpenCode model catalog unavailable: ${err.message}` }));
                return;
              }

              if (fast) {
                const fastMatch = catalog.find(m => m.providerID === fast.providerID && (m.id === fast.modelID || m.modelID === fast.modelID));
                if (!fastMatch) {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Fast model "${fast.providerID}/${fast.modelID}" not found in OpenCode catalog` }));
                  return;
                }
                if (!modelSupportsVariant(fastMatch, fast.variant)) {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Variant "${fast.variant}" is not supported for fast model "${fast.providerID}/${fast.modelID}"` }));
                  return;
                }
              }

              if (agent) {
                const agentMatch = catalog.find(m => m.providerID === agent.providerID && (m.id === agent.modelID || m.modelID === agent.modelID));
                if (!agentMatch) {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Agent model "${agent.providerID}/${agent.modelID}" not found in OpenCode catalog` }));
                  return;
                }
                if (!modelSupportsVariant(agentMatch, agent.variant)) {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Variant "${agent.variant}" is not supported for agent model "${agent.providerID}/${agent.modelID}"` }));
                  return;
                }
              }

              if (agent && agent.agentID) {
                let agents: any[];
                try {
                  agents = await this.core.opencode.listAgents({ primaryOnly: true });
                } catch (err: any) {
                  res.writeHead(502, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Cannot validate agent: OpenCode agents catalog unavailable: ${err.message}` }));
                  return;
                }
                if (!agents.some(a => a.id === agent.agentID)) {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: `Agent "${agent.agentID}" is not an available primary agent` }));
                  return;
                }
              }

              // Switch active session immediately if sessionId is provided (Part 1 Req 1)
              let sessionData: any = null;
              if (sessionId) {
                const session = this.core.db.getSession(sessionId);
                if (session) {
                  if (fast) {
                    await this.core.switchSessionModel(sessionId, {
                      providerID: fast.providerID,
                      id: fast.modelID,
                      variant: fast.variant || "default",
                    });
                  }
                  if (agent?.agentID) {
                    await this.core.switchSessionAgent(sessionId, agent.agentID);
                  }
                  const ocSesId = await this.core.sessionMgr.ensureOpenCodeSession(sessionId);
                  sessionData = await this.core.opencode.getSession(ocSesId);
                }
              }

              const shouldPersist = persist !== false;
              if (shouldPersist) {
                this.core.updateModels({ fast, agent, agentWeight }, true);
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                success: true,
                models: this.core.config.models,
                persisted: shouldPersist,
                session: sessionData,
              }));
            } catch (err: any) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/session/:id/model
        const sessionModelMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/model$/);
        if (sessionModelMatch && req.method === "POST") {
          const sessionId = decodeURIComponent(sessionModelMatch[1]);
          const session = this.core.db.getSession(sessionId);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Session "${sessionId}" not found` }));
            return;
          }

          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              let parsed: any;
              try {
                parsed = JSON.parse(body);
              } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Malformed JSON payload" }));
                return;
              }

              const { providerID, modelID, variant } = parsed;
              if (!providerID || !modelID || typeof providerID !== "string" || typeof modelID !== "string") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Missing or invalid 'providerID' or 'modelID'" }));
                return;
              }

              let catalog: any[];
              try {
                catalog = await this.core.opencode.listModels();
              } catch (err: any) {
                res.writeHead(502, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `OpenCode model catalog unavailable: ${err.message}` }));
                return;
              }

              const match = catalog.find(m => m.providerID === providerID && (m.id === modelID || m.modelID === modelID));
              if (!match) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `Model "${providerID}/${modelID}" not found in OpenCode catalog` }));
                return;
              }
              if (!modelSupportsVariant(match, variant)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `Variant "${variant}" not supported for model "${providerID}/${modelID}"` }));
                return;
              }

              try {
                await this.core.switchSessionModel(sessionId, { providerID, id: modelID, variant });
                const ocSessionId = await this.core.sessionMgr.ensureOpenCodeSession(sessionId);
                const sessionData = await this.core.opencode.getSession(ocSessionId);
                const resultingModel = sessionData?.model || sessionData?.data?.model || { providerID, modelID, variant };
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: true, sessionId, model: resultingModel, session: sessionData }));
              } catch (ocErr: any) {
                const status = (ocErr instanceof OpenCodeError && ocErr.status) ? ocErr.status : 502;
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: ocErr.message, details: ocErr.details, status }));
              }
            } catch (err: any) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/session/:id/agent
        const sessionAgentMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/agent$/);
        if (sessionAgentMatch && req.method === "POST") {
          const sessionId = decodeURIComponent(sessionAgentMatch[1]);
          const session = this.core.db.getSession(sessionId);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Session "${sessionId}" not found` }));
            return;
          }

          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              let parsed: any;
              try {
                parsed = JSON.parse(body);
              } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Malformed JSON payload" }));
                return;
              }

              const agentID = parsed.agentID || parsed.agent;
              if (!agentID || typeof agentID !== "string") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Missing or invalid 'agentID'" }));
                return;
              }

              let agents: any[];
              try {
                agents = await this.core.opencode.listAgents({ primaryOnly: true });
              } catch (err: any) {
                res.writeHead(502, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `OpenCode agents catalog unavailable: ${err.message}` }));
                return;
              }

              if (!agents.some(a => a.id === agentID)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `Agent "${agentID}" is not an available primary agent` }));
                return;
              }

              try {
                await this.core.switchSessionAgent(sessionId, agentID);
                const ocSessionId = await this.core.sessionMgr.ensureOpenCodeSession(sessionId);
                const sessionData = await this.core.opencode.getSession(ocSessionId);
                const resultingAgent = sessionData?.agent || sessionData?.data?.agent || agentID;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: true, sessionId, agentID: resultingAgent, session: sessionData }));
              } catch (ocErr: any) {
                const status = (ocErr instanceof OpenCodeError && ocErr.status) ? ocErr.status : 502;
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: ocErr.message, details: ocErr.details, status }));
              }
            } catch (err: any) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        if(url.pathname==="/api/voice/transcribe"&&req.method==="POST"){
          const abort=new AbortController();
          res.once("close",()=>abort.abort());
          try{
            if(req.headers["content-type"]!=="audio/pcm")return void res.writeHead(415).end();
            const parts:Buffer[]=[];let total=0;
            for await(const chunk of req){if((total+=chunk.length)>960000)return void res.writeHead(413).end();parts.push(chunk)}
            const result=await transcribe(Buffer.concat(parts),abort.signal);
            return void res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(result))
          }catch{return void res.writeHead(503).end()}
        }
        // POST /api/voice/stop
        if (url.pathname === "/api/voice/stop" && req.method === "POST") {
          this.core.voice.interrupt();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
          return;
        }

        // GET /api/voice/status
        if (url.pathname === "/api/voice/status" && req.method === "GET") {
          const health = await this.core.voice.getProviderHealth();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            neuralStatus: health.neuralStatus,
            activeProvider: health.activeProvider,
            isNeural: health.isNeural,
            modelDir: health.modelDir,
            voices: [
              { id: "bm_george", name: "George (British Male, Calm)", lang: "en-gb", gender: "male" },
              { id: "bm_lewis", name: "Lewis (British Male, Natural)", lang: "en-gb", gender: "male" },
              { id: "bf_emma", name: "Emma (British Female, Clear)", lang: "en-gb", gender: "female" },
              { id: "am_michael", name: "Michael (American Male)", lang: "en-us", gender: "male" },
            ],
          }));
          return;
        }

        // POST /api/voice/synthesize
        if (url.pathname === "/api/voice/synthesize" && req.method === "POST") {
          try {
            const parts: Buffer[] = [];
            let size = 0;
            for await (const chunk of req) {
              if ((size += chunk.length) > 8192) return void res.writeHead(413).end();
              parts.push(chunk);
            }
            const parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
            const { text, voice = "bm_lewis", speed = 1 } = parsed || {};
            if (typeof text !== "string" || !text.trim() || text.length > 1500 ||
                !["bm_lewis", "bm_george", "bf_emma", "am_michael"].includes(voice) ||
                !Number.isFinite(speed) || speed < 0.75 || speed > 1.35)
              return void res.writeHead(400).end();
            const audio = await this.core.voice.synthesize(text, { voice, speed });
            res.writeHead(200, {
              "Content-Type": "audio/wav",
              "Cache-Control": "no-store",
              "Content-Length": audio.audioBuffer.length,
              "X-Audio-Sample-Rate": audio.sampleRate,
              "X-Audio-Duration": audio.durationSec || 0,
            });
            res.end(audio.audioBuffer);
          } catch (error) {
            res.writeHead(error instanceof SyntaxError ? 400 : 503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Speech unavailable", fallback: "system" }));
          }
          return;
        }

        // POST /api/confirm
        if (url.pathname === "/api/confirm" && req.method === "POST") {
          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              let parsed: any;
              try {
                parsed = JSON.parse(body);
              } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Malformed JSON payload" }));
                return;
              }

              const { requestId, decision, approved } = parsed;
              if (!requestId) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Missing 'requestId'" }));
                return;
              }

              let resolvedDecision: "once" | "always" | "reject";
              if (decision === "once" || decision === "always" || decision === "reject") {
                resolvedDecision = decision;
              } else if (typeof approved === "boolean") {
                resolvedDecision = approved ? "once" : "reject";
              } else {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Invalid decision: must be 'once', 'always', or 'reject'" }));
                return;
              }

              const ok = await this.core.confirmAction(requestId, resolvedDecision);
              if (!ok) {
                res.writeHead(404, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Permission request not found or expired" }));
                return;
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ success: true, requestId, decision: resolvedDecision }));
            } catch (err: any) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // POST /api/chat/stream
        if (url.pathname === "/api/chat/stream" && req.method === "POST") {
          let body = "";
          req.on("data", chunk => body += chunk);
          req.on("end", async () => {
            try {
              const { prompt, sessionId, projectId, webSearch, requestId } = JSON.parse(body);
              if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId))) {
                res.writeHead(400).end("Invalid request ID");
                return;
              }
              if (sessionId && !this.core.db.getSession(sessionId)) {
                res.writeHead(404, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Conversation not found" }));
                return;
              }
              if (typeof prompt !== "string" || !prompt.trim()) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Missing prompt" }));
                return;
              }

              res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
              });

              res.flushHeaders();
              const controller = new AbortController();
              res.once("close", () => { if (!res.writableEnded) controller.abort(); });
              for await (const event of this.core.processInput(prompt, sessionId, projectId, controller.signal, webSearch === true, 0, requestId)) {
                if (res.destroyed) break;
                res.write(`data: ${JSON.stringify(event)}\n\n`);
              }
              res.end();
            } catch (err: any) {
              if (res.destroyed) return;
              if (!res.headersSent) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Invalid chat request" }));
                return;
              }
              res.write(`data: ${JSON.stringify({ type: "error", error: err.message })}\n\n`);
              res.end();
            }
          });
          return;
        }

        // 404 Not Found
        res.writeHead(404);
        res.end("Not Found");
      };

      this.server = http.createServer((req, res) => {
        handleRequest(req, res).catch(err => {
          this.logger.error("Request failed", { error: err.message });
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Request could not be completed" }));
        });
      });

      this.server.listen(this.port, this.host, () => {
        const address=this.server?.address();
        if(address && typeof address==="object") this.port=address.port;
        this.logger.info(`JARVIS Desktop Web UI live at http://${this.host}:${this.port}`);
        resolve();
      });

      this.server.on("error", (err) => {
        this.logger.error("Server error:", { error: err.message });
        reject(err);
      });
    });
  }

  public stop(): Promise<void> {
    this.core.db.desk?.close();
    this.sandbox.stop();
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      } else {
        resolve();
      }
    });
  }
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  import("../service.ts").then(({runService})=>runService()).catch(error=>{
    console.error(error.message);process.exitCode=1;
  });
}
