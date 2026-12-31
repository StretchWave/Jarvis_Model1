// Loaded only after local pairing. All project and model text stays in text nodes.
(() => {
  const $ = (id) => document.getElementById(id);
  function add(parent, tag, text = "", cls = "") {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    parent.append(el);
    return el;
  }
  function btn(parent, label, fn, cls = "") {
    const b = add(parent, "button", label, cls);
    b.type = "button";
    b.onclick = async () => {
      b.disabled = true;
      try {
        await fn();
      } catch (e) {
        notice.textContent = e.message;
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }
  async function api(path, body) {
    const r = await fetch(
      "/api/" + path,
      body
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : {},
    );
    if (!r.ok) {
      const errBody = await r.json().catch(() => null);
      throw Error(errBody?.error || "Request failed (HTTP " + r.status + "). Restart the backend if you just updated JARVIS.");
    }
    return r.json();
  }
  const main = $("mainWorkspace"),
    bar = add(main, "div", "", "dispatch-bar");
  main.querySelector(".topbar").after(bar);
  const notice = add(bar, "span", "Checking dispatch…");
  notice.setAttribute("role", "status");
  const view = add(main, "section", "", "desk");
  view.hidden = true;
  view.setAttribute("aria-label", "Mission control");
  bar.after(view);
  const pages = {
    team: "Team",
    missions: "Missions",
    inbox: "Inbox",
    agents: "Agents & usage",
    phone: "Phone & privacy",
    report: "Morning report",
  };
  let page = "",
    selected = "",
    data = [],
    projects = [],
    state = {},
    usage = {},
    health = {},
    teamInfo = null,
    teamDraftGoal = "",
    teamDraftProject = "",
    teamDiff = null,
    creds = [],
    voiceHealth = {},
    revision = 0,
    signature = "",
    busy = false,
    daily = {},
    cursor = -1;
  let tab = "Timeline";
  const controls = add(bar, "div");
  const hold = btn(controls, "Pause all", async () => {
    await api("desk", { op: state.held ? "release" : "hold" });
    await load();
  });
  btn(
    controls,
    "Stop all",
    async () => {
      if (
        !confirm(
          "Cancel running and paused work, resource waits and pending task confirmations? New dispatch will pause. Drafts and review copies are kept.",
        )
      )
        return;
      await api("desk", { op: "stop" });
      await load();
    },
    "danger",
  );
  const active = (m) => ["running", "verifying", "waiting_resources"].includes(m.state);
  const waiting = (m) =>
    ["waiting_owner", "ready_for_review"].includes(m.state) || m.tasks.some((t) => t.state === "blocked");
  const project = (m) => projects.find((p) => p.id === m.policy.projectId)?.name || "Unassigned";
  const lead = (m) => m.leadership?.current || "groq";
  const time = (t) => (t ? new Date(t).toLocaleString() : "Unknown");
  const tidy = (s) => String(s).replaceAll("_", " ");
  const nav = {};
  for (const [key, title] of Object.entries(pages)) {
    const b = btn($("railChatBtn").parentElement, title, () => open(key), "nav-item desk-nav");
    nav[key] = b;
  }
  function close() {
    page = "";
    revision++;
    view.hidden = true;
    view.replaceChildren();
    main.classList.remove("desk-visible");
    $("railChatBtn").setAttribute("aria-current", "page");
    Object.values(nav).forEach((b) => b.removeAttribute("aria-current"));
  }
  for (const id of ["newChatBtn", "railChatBtn"]) $(id).addEventListener("click", close);
  document.querySelector(".recent").addEventListener("click", close);
  function open(key) {
    toggleNavigation(false);
    page = key;
    view.hidden = false;
    main.classList.add("desk-visible");
    $("railChatBtn").removeAttribute("aria-current");
    for (const [id, b] of Object.entries(nav))
      if (id === key) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    view.textContent = "Loading…";
    return load();
  }
  function metadata(m) {
    return {
      project: project(m),
      objective: m.objective,
      state: m.state,
      coordinator: lead(m),
      term: m.term,
      updated: time(m.updated),
      revision: m.revision,
      candidate: m.candidate,
      tasks: m.tasks.map((t) => ({
        task: t.id,
        state: t.state,
        attempts: t.attempts,
        answered: !!t.decision,
      })),
      checks: m.flow?.proof.map((p) => ({
        task: p.task,
        role: p.role,
        status: p.status,
        revision: p.revision,
      })),
      next: m.reason || m.resumeWhen,
      files: m.changedFiles || [],
      scope: m.sandbox?.write,
      criteria: m.criteria,
      verification: m.evidence,
      decisions: daily.decisions
        ?.filter((e) => e.mission === m.id)
        .map(({ kind, created }) => ({ kind, created })),
      copy: m.folder,
      rollback: m.folder ? "Discard this review folder. Originals unchanged." : "No approved copy recorded.",
    };
  }
  function inspect(m) {
    selected = m.id;
    tab = "Timeline";
    return open("missions");
  }
  async function command(m, op, extra = {}) {
    await api("missions", { id: m.id, version: m.version, request: crypto.randomUUID(), op, ...extra });
    await load();
  }
  function actions(parent, m) {
    const row = add(parent, "div", "", "desk-actions");
    if (m.flow && ["running", "waiting_owner", "paused"].includes(m.state))
      btn(row, m.priority ? "Normal priority" : "Prioritize", () =>
        command(m, "priority", { enabled: !m.priority }),
      );
    if (m.state === "paused") btn(row, "Resume", () => command(m, "resume"));
    if (active(m) && (!m.sandbox || m.flow)) btn(row, "Pause", () => command(m, "pause"));
    if (m.state === "draft" || m.state === "ready_for_review") {
      btn(
        row,
        m.state === "draft" ? "Open sandbox" : "Review changes",
        async () => {
          await openActivityModal("orchPane");
          const card = [...$("missionList").children].find((c) => c.dataset.mission === m.id);
          if (card) {
            const panel = card.querySelector("details.sandbox-panel");
            if (panel) panel.open = true;
            card.scrollIntoView({ block: "start" });
          }
        },
        "primary",
      );
    }
    if (m.state === "draft" && m.leadership?.current)
      btn(row, m.leadership.pin ? "Release lead" : "Pin lead", () =>
        command(m, "lead_pin", { pin: m.leadership.pin ? null : lead(m) }),
      );
    if (!["failed", "complete", "cancelled"].includes(m.state))
      btn(
        row,
        m.state === "ready_for_review" ? "Decline copy" : "Cancel mission",
        async () => {
          if (confirm("End this mission? No candidate will be imported.")) await command(m, "cancel");
        },
        "danger",
      );
  }
  function detail(parent, m) {
    const pane = add(parent, "article", "", "desk-card");
    add(pane, "small", project(m) + "  /  " + tidy(m.state));
    add(pane, "h2", m.objective);
    add(
      pane,
      "p",
      m.reason ||
        m.resumeWhen ||
        (m.state === "draft"
          ? "Select a scope and inspect the plan before authorizing work."
          : "No outstanding decision recorded."),
    );
    const proof = m.flow?.proof || [],
      last = proof.filter((p) => p.status === "passed").at(-1);
    add(
      pane,
      "p",
      last ? "Last verified · " + last.task + " / " + last.role : "No passing workflow evidence yet.",
    );
    actions(pane, m);
    const tabs = add(pane, "div", "", "desk-actions");
    for (const name of ["Timeline", "Evidence", "Changes"]) {
      const b = btn(tabs, name, () => {
        tab = name;
        render();
      });
      b.setAttribute("aria-pressed", String(name === tab));
    }
    if (tab === "Timeline") {
      if (!m.tasks.length) add(pane, "p", "No tasks assigned.");
      for (const t of m.tasks) {
        const r = add(pane, "div", "", "desk-line");
        add(r, "strong", t.id);
        add(r, "span", t.state + " · " + t.attempts + " attempts");
        if (t.question) add(r, "p", t.question);
        if (
          t.needsConfirmation &&
          m.flow?.waitingConfirmation &&
          m.state === "waiting_owner" &&
          m.flow?.deadline > Date.now() &&
          t.deps.every((d) => m.tasks.some((x) => x.id === d && x.state === "done"))
        )
          btn(
            r,
            "Continue " + t.id,
            () =>
              command(m, "flow_continue", { task: t.id, revision: m.revision, planHash: m.sandbox.check }),
            "primary",
          );
        if (t.state === "blocked" && t.question && !m.flow) {
          const input = add(r, "input");
          input.placeholder = "Answer this task";
          input.setAttribute("aria-label", "Answer " + t.id);
          btn(r, "Send answer", () => command(m, "answer", { task: t.id, decision: input.value }));
        }
      }
      const events = add(pane, "details");
      add(events, "summary", "Decision history");
      events.ontoggle = async () => {
        if (!events.open || events.children.length > 1) return;
        try {
          const history = await api("missions?id=" + encodeURIComponent(m.id));
          for (const e of history.events.slice(-40).reverse())
            add(events, "p", time(e.created) + " · " + tidy(e.kind));
        } catch {
          add(events, "p", "History unavailable.");
        }
      };
    } else if (tab === "Evidence") {
      for (const p of proof)
        add(pane, "p", p.task + " · " + p.role + " · " + p.status + "\n" + p.revision, "desk-line");
      if (!proof.length) add(pane, "p", m.evidence?.join("\n") || "No evidence recorded.");
    } else {
      add(pane, "p", "Selected write scope");
      for (const file of m.sandbox?.write || []) add(pane, "code", file, "desk-line");
      add(
        pane,
        "p",
        m.folder
          ? "Review copy · " + m.folder + " · Discard this folder to roll back."
          : m.candidate
            ? "Candidate " + m.candidate
            : "No candidate yet.",
      );
    }
    const side = add(parent, "aside", "", "desk-card desk-inspector");
    add(side, "small", "Agent inspector");
    add(side, "h3", lead(m) + " · term " + m.term);
    add(
      side,
      "p",
      m.leadership?.last ? "Last transfer · " + tidy(m.leadership.last.cause) : "No recorded handoff.",
    );
    add(side, "p", m.leadership?.pin ? "Owner pinned" : "No owner pin");
    if (m.phoneRef) add(side, "p", "Phone reference · " + m.phoneRef);
    add(side, "small", "Limits");
    add(side, "p", "₹0 additional spend · one sandbox worker");
    add(
      side,
      "p",
      "Power · " +
        health.power +
        "\nPi sandbox · " +
        (health.piSandboxAvailable ? "available" : "unavailable"),
    );
    add(side, "p", "Approval expires · " + time(m.sandbox?.expires));
  }
  function render() {
    view.replaceChildren();
    const head = add(view, "div", "", "desk-heading");
    const title = add(head, "h1", pages[page]);
    title.tabIndex = -1;
    btn(head, "Refresh", () => load());
    const body = add(view, "div", "", "desk-body");
    if (page === "team") {
      if (!teamInfo) {
        const warn = add(body, "article", "", "desk-card");
        add(warn, "small", "Service restart needed");
        add(warn, "h2", "Background service is outdated");
        add(
          warn,
          "p",
          "The running background service was started before this update, so Team controls are not active yet. Use the system tray → Restart Backend (or Stop service and quit, then reopen JARVIS).",
        );
        btn(warn, "Retry", () => load(), "primary");
      }
      const t = teamInfo || { allowHostAgents: false, allowSubscriptionStations: false, stations: [], orchestrations: [] };
      const accounts = usage.accounts || [];
      const confirmedAccounts = accounts.filter((a) => a.until > Date.now());
      const unconfirmedAccounts = accounts.filter((a) => !(a.until > Date.now()));
      const coordReady = confirmedAccounts.length > 0;
      const coordStatus = coordReady
        ? confirmedAccounts.length + " free ready"
        : unconfirmedAccounts.length > 0
          ? "Needs confirm"
          : t.chatReady
            ? "Key set"
            : "Needs API key";
      const strip = add(body, "div", "", "desk-team-grid");

      const cCard = add(strip, "article", "", "desk-card");
      add(cCard, "small", "Coordinator");
      add(cCard, "div", "", "desk-check-head");
      add(cCard.lastChild, "strong", "Groq / NVIDIA");
      add(
        cCard.lastChild,
        "span",
        coordStatus,
        "desk-badge " + (coordReady ? "ok" : "warn"),
      );
      add(
        cCard,
        "p",
        coordReady
          ? "Free-tier coordinator confirmed for 24h and ready to plan & chat."
          : unconfirmedAccounts.length
            ? "API key detected. Confirm free access (₹0 billing) to enable chat & planning."
            : "Add GROQ_API_KEY (or optional NVIDIA_API_KEY) to enable the coordinator.",
      );
      const cAct = add(cCard, "div", "", "desk-actions");
      if (unconfirmedAccounts.length) {
        btn(
          cAct,
          "Confirm free access",
          async () => {
            if (
              !confirm(
                "Confirm these configured models are free-tier (₹0 billing) for the next 24 hours?\n" +
                  unconfirmedAccounts.map((a) => a.provider + "/" + a.model).join("\n"),
              )
            )
              return;
            for (const acc of unconfirmedAccounts) {
              await api("usage", { id: acc.id, enabled: true });
            }
            await load();
          },
          "primary",
        );
      }
      btn(cAct, "API Keys", () => openSettings("keysTab"));

      const availStations = (t.stations || []).filter((s) => s.availabilityStatus === "available");
      const aCard = add(strip, "article", "", "desk-card");
      add(aCard, "small", "Coding Team");
      const aHead = add(aCard, "div", "", "desk-check-head");
      add(aHead, "strong", "Installed agents");
      add(
        aHead,
        "span",
        t.allowHostAgents ? availStations.length + " ready" : "Disabled",
        "desk-badge " + (t.allowHostAgents ? (availStations.length ? "ok" : "warn") : "off"),
      );
      add(
        aCard,
        "p",
        t.allowHostAgents
          ? "Supervised Git worktrees · manual merge approval · fail-closed review. Runs CLIs with your Windows permissions."
          : "Turn on to discover and coordinate OpenCode, DeepAI Code, Antigravity, and Codex.",
      );
      const aAct = add(aCard, "div", "", "desk-actions");
      btn(
        aAct,
        t.allowHostAgents ? "Disable team agents" : "Enable team agents",
        async () => {
          const next = !t.allowHostAgents;
          if (
            next &&
            !confirm(
              "Enable supervised multi-agent orchestration?\n\nYour installed coding CLIs will run inside isolated Git worktrees with file-scope checks, fail-closed review, and manual merge approval — using your Windows user permissions until container isolation is set up.",
            )
          )
            return;
          await api("team/mode", { allowHostAgents: next });
          if (next) await api("stations/refresh", {}).catch(() => {});
          await load();
        },
        t.allowHostAgents ? "" : "primary",
      );
      if (t.allowHostAgents) {
        btn(aAct, "Scan agents", async () => {
          await api("stations/refresh", {});
          await load();
        });
      }
      if (t.allowHostAgents) {
        const subLbl = add(aCard, "label", "", "desk-toggle");
        const subCb = add(subLbl, "input");
        subCb.type = "checkbox";
        subCb.checked = Boolean(t.allowSubscriptionStations);
        subCb.onchange = async () => {
          subCb.disabled = true;
          try {
            await api("team/mode", { allowSubscriptionStations: subCb.checked });
            await load();
          } catch (e) {
            notice.textContent = e.message;
            subCb.checked = !subCb.checked;
          } finally {
            subCb.disabled = false;
          }
        };
        subLbl.append(" Include Codex & Antigravity (subscription, keeps 20% reserve)");
      }

      const pCard = add(strip, "article", "", "desk-card");
      add(pCard, "small", "Phone Control");
      const pHead = add(pCard, "div", "", "desk-check-head");
      add(pHead, "strong", "Telegram");
      add(
        pHead,
        "span",
        t.telegramPaired ? "Paired" : "Not paired",
        "desk-badge " + (t.telegramPaired ? "ok" : "off"),
      );
      add(
        pCard,
        "p",
        t.telegramPaired
          ? "Receives redacted alerts when team tasks block, finish, or await merge approval."
          : "Pair your private Telegram bot to get updates on your phone.",
      );
      btn(add(pCard, "div", "", "desk-actions"), "Phone & privacy", () => open("phone"));

      const launch = add(body, "article", "", "desk-card");
      add(launch, "small", "New Team Project");
      add(launch, "h2", "What should the team build?");
      const row = add(launch, "div", "", "desk-actions");
      const projPick = add(row, "select");
      projPick.setAttribute("aria-label", "Project folder");
      if (!projects.length) {
        add(projPick, "option", "No project folder selected").value = "";
      } else {
        for (const p of projects) {
          add(
            projPick,
            "option",
            p.name + (p.git?.isGitRepo ? " (" + (p.git.currentBranch || "git") + ")" : ""),
          ).value = p.id;
        }
        if (teamDraftProject && projects.some((p) => p.id === teamDraftProject)) projPick.value = teamDraftProject;
        else teamDraftProject = projPick.value;
      }
      projPick.onchange = () => {
        teamDraftProject = projPick.value;
      };
      if (typeof window.desktopAPI?.pickFolder === "function") {
        btn(row, "Browse…", async () => {
          const picked = await window.desktopAPI.pickFolder();
          if (!picked) return;
          const res = await api("projects", { path: picked });
          teamDraftProject = res.project.id;
          await load();
        });
      }
      btn(row, "Manage projects", () => openProjectsModal());
      const goalInput = add(launch, "textarea", "", "desk-goal");
      goalInput.rows = 3;
      goalInput.placeholder = "Example: Build a responsive task board app with tests and clean error handling.";
      goalInput.value = teamDraftGoal;
      goalInput.oninput = () => {
        teamDraftGoal = goalInput.value;
      };
      const launchMsg = add(launch, "p", "");
      launchMsg.setAttribute("role", "status");
      const launchBtns = add(launch, "div", "", "desk-actions");
      const startBtn = btn(
        launchBtns,
        "Start team",
        async () => {
          const goal = goalInput.value.trim();
          const projectId = projPick.value;
          if (!t.allowHostAgents) {
            launchMsg.textContent = "Click 'Enable team agents' above first.";
            return;
          }
          if (!projectId) {
            launchMsg.textContent = "Select or browse for a project folder first.";
            return;
          }
          if (!goal) {
            launchMsg.textContent = "Describe what the team should build or fix.";
            return;
          }
          launchMsg.textContent = "Starting coordinator and planning tasks…";
          await api("orchestrations", { goal, projectId });
          teamDraftGoal = "";
          goalInput.value = "";
          launchMsg.textContent = "Team started. Tracking progress below.";
          await load();
        },
        "primary",
      );
      if (!t.allowHostAgents) startBtn.disabled = true;
      btn(launchBtns, "Advanced · Sandbox & self-tests", () => openActivityModal("orchPane"));
      if (!t.allowHostAgents)
        launchMsg.textContent = "Enable team agents above to let JARVIS coordinate your coding tools.";
      else if (!coordReady)
        launchMsg.textContent = "Tip: confirm free access on the Coordinator card above for Groq planning & verification.";

      const stList = t.stations || [];
      if (stList.length) {
        const agentsCard = add(body, "article", "", "desk-card");
        add(agentsCard, "small", "Roster");
        add(agentsCard, "h2", "Available Coding Agents");
        const grid = add(agentsCard, "div", "", "desk-agent-grid");
        for (const s of stList) {
          const sc = add(grid, "div", "", "desk-agent");
          const h = add(sc, "div", "", "desk-check-head");
          add(h, "strong", s.displayName);
          const lvl =
            s.availabilityStatus === "available"
              ? "ok"
              : s.automationMode === "manual_only"
                ? "off"
                : s.installed
                  ? "warn"
                  : "off";
          add(h, "span", tidy(s.availabilityStatus), "desk-badge " + lvl);
          const quotaText =
            s.quota && s.quota.known && s.quota.remainingPct !== null
              ? "Quota " + Math.round(s.quota.remainingPct) + "%"
              : "Quota unknown";
          add(
            sc,
            "p",
            s.models.length + " model(s) · " + quotaText + (s.details ? "\n" + s.details.slice(0, 120) : ""),
          );
        }
      }

      const runsCard = add(body, "article", "", "desk-card");
      add(runsCard, "small", "Supervision");
      add(runsCard, "h2", "Active & Recent Team Runs");
      const runs = t.orchestrations || [];
      if (!runs.length) {
        add(runsCard, "p", "No team runs yet. Select a folder, enter a goal, and click Start team.");
      }
      for (const snap of runs) {
        const o = snap.orchestration;
        const tList = snap.tasks || [];
        const box = add(runsCard, "div", "", "desk-line-col");
        const rh = add(box, "div", "", "desk-check-head");
        add(rh, "strong", o.goal.slice(0, 120));
        const lvl =
          o.status === "completed"
            ? "ok"
            : o.status === "awaiting_approval"
              ? "warn"
              : ["failed", "cancelled"].includes(o.status)
                ? "bad"
                : "off";
        add(rh, "span", tidy(o.status), "desk-badge " + lvl);
        add(
          box,
          "p",
          (o.coordinator_station ? o.coordinator_station + "/" + (o.coordinator_model || "default") + " · " : "") +
            (o.integration_branch || "no integration branch") +
            (o.dirty_warning ? "\n" + o.dirty_warning : "") +
            (o.error ? "\n" + o.error : ""),
        );
        for (const task of tList) {
          add(
            box,
            "div",
            "[" +
              tidy(task.state) +
              "] " +
              task.title +
              (task.assigned_station ? " — " + task.assigned_station + "/" + (task.assigned_model || "default") : "") +
              (task.error ? " · " + task.error : ""),
            "desk-task-item",
          );
        }
        const acts = add(box, "div", "", "desk-actions");
        if (o.integration_branch) {
          btn(acts, "View diff", async () => {
            const diff = await api("orchestrations/" + encodeURIComponent(o.id) + "/diff");
            teamDiff = { id: o.id, stat: diff.stat || "", patch: diff.patch || diff.error || "No changes." };
            render();
          });
          btn(acts, "Second-opinion review", async () => {
            const out = await api("orchestrations/" + encodeURIComponent(o.id) + "/review", {});
            notice.textContent = out.ok ? "Review added by " + out.reviewer : out.error || "Review unavailable";
            await load();
          });
        }
        if (o.approval_status === "pending" && o.integration_branch) {
          btn(
            acts,
            "Approve & merge",
            async () => {
              if (!confirm("Merge verified integration branch into your primary branch?")) return;
              const out = await api("orchestrations/" + encodeURIComponent(o.id) + "/approve", {});
              notice.textContent = out.message || (out.ok ? "Merged." : "Merge blocked.");
              await load();
            },
            "primary",
          );
          btn(
            acts,
            "Reject",
            async () => {
              if (!confirm("Discard this integration branch?")) return;
              await api("orchestrations/" + encodeURIComponent(o.id) + "/reject", {});
              await load();
            },
            "danger",
          );
        }
        if (["planning", "ready", "running", "reviewing"].includes(o.status)) {
          btn(
            acts,
            "Cancel",
            async () => {
              if (!confirm("Stop active workers and cancel this team run?")) return;
              await api("orchestrations/" + encodeURIComponent(o.id) + "/cancel", {});
              await load();
            },
            "danger",
          );
        }
        if (teamDiff && teamDiff.id === o.id) {
          const pre = add(box, "pre", (teamDiff.stat ? teamDiff.stat + "\n\n" : "") + teamDiff.patch, "desk-diff");
          pre.tabIndex = 0;
          btn(acts, "Close diff", () => {
            teamDiff = null;
            render();
          });
        }
      }
    } else if (page === "missions") {
      const row = add(body, "div", "", "desk-actions");
      const pick = add(row, "select");
      pick.setAttribute("aria-label", "Selected mission");
      for (const m of data) add(pick, "option", project(m) + " · " + m.objective.slice(0, 60)).value = m.id;
      const m = data.find((m) => m.id === selected) || data.find(active) || data[0];
      if (m) {
        selected = pick.value = m.id;
        pick.onchange = () => {
          selected = pick.value;
          tab = "Timeline";
          render();
        };
      } else pick.hidden = true;
      btn(row, "New mission", () => openActivityModal("orchPane"), "primary");
      if (m) detail(add(body, "div", "", "desk-grid"), m);
      else add(body, "p", "Create a draft to select a project and review its allowed files.", "desk-card");
    } else if (page === "inbox") {
      const items = data.filter(waiting).sort((a, b) => project(a).localeCompare(project(b)));
      if (!items.length) add(body, "p", "No decisions waiting.", "desk-card");
      for (const m of items) {
        const card = add(body, "article", "", "desk-card");
        add(card, "small", project(m) + " · " + lead(m));
        add(card, "h2", m.objective);
        add(card, "p", m.reason || "Review the proposed copy. Declining ends the mission.");
        add(card, "p", (m.sandbox?.write || []).join("\n"));
        if (m.sandbox) add(card, "p", "Scope expires · " + time(m.sandbox.expires));
        btn(card, "Inspect mission", () => inspect(m));
        actions(card, m);
      }
    } else if (page === "agents") {
      const grid = add(body, "div", "", "desk-grid");
      const pools = add(grid, "div");
      add(pools, "h2", "Usage pools · " + usage.reserve + "% reserve");
      if (!usage.routes.length)
        add(pools, "p", "No measured allowance yet. Unknown capacity stays unavailable.", "desk-card");
      for (const r of usage.routes) {
        const card = add(pools, "article", "", "desk-card");
        add(card, "small", r.provider + " · " + r.pool);
        add(card, "h3", r.cli + " / " + r.model);
        add(
          card,
          "p",
          r.price + " · " + r.pending.requests + " pending · " + r.reviewTokens + " review tokens reserved",
        );
        if (!r.windows.length) add(card, "p", "Remaining allowance unknown");
        for (const w of r.windows)
          add(
            card,
            "p",
            w.name +
              " · " +
              (w.stale ? "Stale" : w.left + " of " + w.limit + " " + w.unit) +
              " · reset " +
              time(w.reset),
          );
        if (r.cooldown) add(card, "p", "Cooling down until " + time(r.cooldown));
      }
      const side = add(grid, "aside", "", "desk-card");
      add(side, "small", "Coordinators");
      for (const m of data.filter((m) => active(m) || m.state === "draft" || waiting(m)))
        btn(side, lead(m) + " · term " + m.term + " · " + project(m), () => inspect(m));
      btn(side, "Provider settings", () => openSettings("keysTab"));
    } else if (page === "phone") {
      const checklist = add(body, "article", "", "desk-card");
      add(checklist, "small", "Guided setup");
      add(checklist, "h2", "Phone & test checklist");
      add(
        checklist,
        "p",
        "Shows what is enabled, disabled, or still needs action before testing the supervised phone loop.",
      );
      const addCheck = (title, statusText, level, detail, actionLabel, onClick, cls = "") => {
        const row = add(checklist, "div", "", "desk-check");
        const info = add(row, "div", "", "desk-check-info");
        const head = add(info, "div", "", "desk-check-head");
        add(head, "strong", title);
        add(head, "span", statusText, "desk-badge " + level);
        add(info, "p", detail);
        if (actionLabel && onClick) btn(row, actionLabel, onClick, cls);
      };
      addCheck(
        "Telegram bot token",
        state.changed ? "Bot changed" : state.configured ? "Enabled" : "Needs setup",
        state.changed ? "bad" : state.configured ? "ok" : "warn",
        state.changed
          ? "Token changed since pairing. Unlink below before pairing the new bot."
          : state.configured
            ? "Dedicated bot token saved locally (never shown)."
            : "Paste a fresh BotFather token in the card below and save with Windows encryption.",
        !state.configured ? "Jump to token" : null,
        () => {
          const input = body.querySelector("input[type=password]");
          if (input) {
            input.scrollIntoView({ block: "center" });
            input.focus();
          }
        },
      );
      addCheck(
        "Phone pairing",
        state.contention ? "Conflict" : state.paired ? "Paired" : state.pairing ? "Waiting" : "Not paired",
        state.contention ? "bad" : state.paired ? "ok" : "warn",
        state.contention
          ? "Another local service is polling this bot. Stop or unlink the other profile."
          : state.paired
            ? "Private chat paired. Send /status from your phone to verify delivery."
            : state.pairing
              ? "Send the displayed /pair command in Telegram within 2 minutes."
              : "Click Pair phone below, then send the /pair code privately in Telegram.",
        null,
        null,
      );
      addCheck(
        "Dispatch hold",
        state.held ? "Paused" : "Ready",
        state.held ? "warn" : "ok",
        state.held
          ? "New task dispatch is currently paused. Release locally when ready to run tasks."
          : "Dispatch is enabled. /hold or /stop on your phone pauses it immediately.",
        state.held ? "Release dispatch hold" : "Pause dispatch",
        async () => {
          await api("desk", { op: state.held ? "release" : "hold" });
          await load();
        },
        state.held ? "primary" : "",
      );
      const voiceReady = Boolean(health.ffmpegAvailable && health.moonshineAvailable);
      addCheck(
        "Telegram voice notes",
        state.voice ? "Enabled" : voiceReady ? "Disabled (optional)" : "Missing runtime",
        state.voice ? "ok" : voiceReady ? "off" : "warn",
        !voiceReady
          ? "Needs pinned WinGet FFmpeg (" +
            (health.ffmpegAvailable ? "found" : "missing") +
            ") and Moonshine STT (" +
            (health.moonshineAvailable ? "found" : "missing") +
            ")."
          : state.voice
            ? "Short (< 30 s) Ogg voice notes and /brief spoken status are active."
            : "Disabled by default. Enable to test voice note command suggestions and /brief.",
        state.paired && (state.voice || voiceReady)
          ? state.voice
            ? "Disable voice notes"
            : "Enable voice notes"
          : null,
        async () => {
          if (
            !state.voice &&
            !confirm(
              "Allow short voice commands through Telegram and spoken /brief replies? Command recognition stays on this PC. Telegram receives the audio.",
            )
          )
            return;
          await api("desk", { op: state.voice ? "disable_voice" : "enable_voice" });
          await load();
        },
      );
      addCheck(
        "Disposable project",
        projects.length ? projects.length + " registered" : "Needs folder",
        projects.length ? "ok" : "warn",
        projects.length
          ? "Pick or add a disposable folder using Browse… in Projects before starting a test mission."
          : "No projects registered yet. Open Projects and click Browse… to select a disposable folder.",
        "Open Projects",
        () => openProjectsModal(),
        projects.length ? "" : "primary",
      );
      const testRow = add(checklist, "div", "", "desk-check");
      const testInfo = add(testRow, "div", "", "desk-check-info");
      const testHead = add(testInfo, "div", "", "desk-check-head");
      add(testHead, "strong", "Offline phone test draft");
      add(
        testHead,
        "span",
        projects.length ? "Ready" : "Add project first",
        "desk-badge " + (projects.length ? "off" : "warn"),
      );
      add(
        testInfo,
        "p",
        "Creates a zero-spend draft mission on the chosen project and opens the sandbox with Offline task plan preselected.",
      );
      if (projects.length) {
        const pick = add(testRow, "select");
        pick.setAttribute("aria-label", "Project for offline phone test");
        for (const proj of projects) add(pick, "option", proj.name).value = proj.id;
        btn(
          testRow,
          "Prepare offline test",
          async () => {
            const target = projects.find((p) => p.id === pick.value) || projects[0];
            if (
              !confirm(
                "Create a draft mission on '" +
                  target.name +
                  "' and open the sandbox set to Offline task plan · automatic checks? Nothing runs or writes files yet.",
              )
            )
              return;
            const created = await api("missions", {
              op: "create",
              id: crypto.randomUUID(),
              request: crypto.randomUUID(),
              objective: "Phone loop check (offline)",
              criteria: [],
              policy: { projectId: target.id },
              budget: 0,
              revision: "unresolved",
            });
            await load();
            await openActivityModal("orchPane");
            const card = [...$("missionList").children].find((c) => c.dataset.mission === created.id);
            if (card) {
              const panel = card.querySelector("details.sandbox-panel");
              if (panel) panel.open = true;
              const sel = card.querySelector('select[aria-label="Sandbox engine"]');
              if (sel) {
                sel.value = "workflow";
                sel.dispatchEvent(new Event("change"));
              }
              card.scrollIntoView({ block: "start" });
            }
          },
          "primary",
        );
      }
      const localVoiceReady = Boolean(voiceHealth.isNeural && health.moonshineAvailable);
      addCheck(
        "Local voice & mic",
        localVoiceReady ? "Ready" : "Partial / check",
        localVoiceReady ? "ok" : "off",
        "Kokoro TTS: " +
          (voiceHealth.isNeural ? "ready" : voiceHealth.neuralStatus || "unavailable") +
          " · Moonshine STT: " +
          (health.moonshineAvailable ? "ready" : "missing") +
          ".",
        "Voice settings",
        () => openSettings("preferencesTab"),
      );
      const confirmedModels = (usage.accounts || []).filter((a) => a.until > Date.now()).length;
      const groqConfigured = creds.some((c) => c.name === "GROQ_API_KEY" && c.configured);
      addCheck(
        "Cloud free-tier access",
        confirmedModels ? confirmedModels + " confirmed" : groqConfigured ? "Needs confirm" : "Optional / unset",
        confirmedModels ? "ok" : "off",
        "Optional for offline phone tests. GROQ_API_KEY: " +
          (groqConfigured ? "configured" : "not set") +
          " · Confirmed free models (24h): " +
          confirmedModels +
          ".",
        "Open Keys",
        () => openSettings("keysTab"),
      );
      const card = add(body, "article", "", "desk-card");
      add(card, "small", "Telegram · private chat");
      add(
        card,
        "h2",
        state.changed
          ? "Bot changed · unlink first"
          : state.paired
            ? "Phone paired"
            : state.pairing
              ? "Waiting for pairing"
              : "Phone disconnected",
      );
      if (state.contention)
        add(
          card,
          "p",
          "Another local service is polling this bot. Unlink the other profile before continuing.",
        );
      add(card, "p", state.queued + " queued" + (state.retrying ? " · delivery delayed" : ""));
      add(
        card,
        "p",
        "Use a dedicated Telegram bot. Telegram receives task references, status summaries and command replies. Voice notes use Telegram when enabled. Replies become task decisions. Review code and release holds locally.",
      );
      if (!state.configured) {
        add(
          card,
          "p",
          "1. On your phone, open Telegram’s verified @BotFather and send /newbot. Choose a name and username. Use a dedicated bot with no other clients.",
        );
        const label = add(card, "label", "2. Paste the token here on this PC. ");
        const field = add(label, "input");
        field.type = "password";
        field.autocomplete = "off";
        field.spellcheck = false;
        field.placeholder = "Private bot token";
        field.maxLength = 180;
        const feedback = add(card, "p", "Saving does not start polling. Pair in the next step.");
        btn(
          card,
          "Save with Windows encryption",
          async () => {
            const value = field.value.trim();
            if (!/^\d{5,16}:[a-zA-Z0-9_-]{20,150}$/.test(value)) {
              feedback.textContent = "Check the token format from BotFather.";
              return;
            }
            field.value = "";
            const result = await api("credentials", { name: "TELEGRAM_BOT_TOKEN", value, persist: true });
            if (!result.stored) {
              feedback.textContent =
                "Encryption unavailable. The token is in memory for this session only. Refresh to continue.";
              return;
            }
            await load();
          },
          "primary",
        );
      } else if (!state.paired)
        btn(
          card,
          "Pair phone",
          async () => {
            if (!confirm("Start Telegram polling and send mission alerts after pairing?")) return;
            const result = await api("desk", { op: "pair" });
            card.querySelector(".pair-code")?.remove();
            const code = add(
              card,
              "p",
              "3. Open your new bot on your phone. Send this in a private chat within two minutes. Keep the code private.\n/pair " +
                result.code,
              "pair-code",
            );
            btn(card, "Cancel pairing", async () => {
              await api("desk", { op: "unlink" });
              await load();
            });
            const check = setInterval(async () => {
              if (!code.isConnected) {
                clearInterval(check);
                return;
              }
              try {
                const current = await api("desk");
                if (current.paired || !current.pairing) {
                  clearInterval(check);
                  if (code.isConnected) await load();
                }
              } catch {
                code.textContent = "Service unavailable. Refresh before pairing again.";
                clearInterval(check);
              }
            }, 3000);
            setTimeout(() => code.remove(), 120000);
          },
          "primary",
        );
      if (state.voice)
        add(
          card,
          "p",
          "Send a voice note under 30 seconds. Confirm the suggested command in text. Use /brief for a spoken status.",
        );
      if (state.paired || state.pairing)
        btn(
          card,
          "Unlink and clear queue",
          async () => {
            if (confirm("Disconnect Telegram and clear pending messages?")) {
              await api("desk", { op: "unlink" });
              await load();
            }
          },
          "danger",
        );
      add(
        card,
        "p",
        "/status lists active missions. Reply /evidence, /priority, /normal, /pause or /resume. /continue releases only the named preapproved offline task. /hold pauses dispatch. /stop cancels active work.",
      );
      const quiet = add(card, "select");
      quiet.setAttribute("aria-label", "Start of quiet hours");
      for (const hour of [20, 21, 22, 23])
        add(quiet, "option", "Quiet from " + hour + ":00 until 08:00").value = hour;
      quiet.value = state.quiet;
      btn(card, "Save quiet hours", async () => {
        await api("desk", { op: "quiet", days: +quiet.value });
        await load();
      });
      add(card, "p", "Urgent blockers and direct replies still arrive. Routine updates wait until morning.");
      const log = add(body, "article", "", "desk-card");
      add(log, "h2", "Control history");
      const days = add(log, "select");
      days.setAttribute("aria-label", "Control history retention");
      for (const n of [7, 30, 90]) add(days, "option", "Keep " + n + " days").value = n;
      days.value = state.days;
      btn(log, "Apply retention", async () => {
        if (confirm("Remove older control history now?")) {
          await api("desk", { op: "retention", days: +days.value });
          await load();
        }
      });
      for (const a of state.audit) add(log, "p", time(a.at) + " · " + tidy(a.event) + " " + a.subject);
    } else {
      const report = {
        lastDay: daily,
        generated: new Date().toISOString(),
        dispatch: state.held ? "held" : "available",
        scope: "Latest 100 missions · local only",
        missions: data.map(metadata),
        usage: usage.routes.map(({ provider, model, pool, windows, cooldown, pending }) => ({
          provider,
          model,
          pool,
          windows,
          cooldown,
          pending,
        })),
      };
      btn(
        head,
        "Save local report",
        () => {
          const link = document.createElement("a");
          link.href = URL.createObjectURL(
            new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
          );
          link.download = "jarvis-report-" + report.generated.slice(0, 10) + ".json";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        },
        "primary",
      );
      add(body, "p", "Latest 100 missions · includes local goals and paths. Keep the download private.");
      const today = add(body, "section", "", "desk-card");
      add(today, "small", "Last 24 hours · since " + time(daily.since));
      add(
        today,
        "h2",
        daily.completed + " completed · " + daily.failed + " failed · " + daily.cancelled + " cancelled",
      );
      if (!daily.pools.length) add(today, "p", "No provider requests recorded in this period.");
      for (const p of daily.pools)
        add(
          today,
          "p",
          p.provider +
            " / " +
            p.name +
            " · " +
            p.reference +
            " · " +
            p.requests +
            " requests · " +
            p.measuredTokens +
            " measured tokens · " +
            p.unmeasured +
            " unmeasured · " +
            p.uncertain +
            " uncertain",
        );
      add(
        today,
        "p",
        daily.decisions.length + " recent decisions · select a mission to inspect its history.",
      );
      add(
        body,
        "h2",
        data.filter(waiting).length +
          " decisions · " +
          data.filter(active).length +
          " active · " +
          data.filter((m) => m.state === "complete").length +
          " complete",
      );
      for (const m of data) {
        const card = add(body, "article", "", "desk-card");
        add(card, "small", project(m) + " · " + tidy(m.state));
        add(card, "h3", m.objective);
        add(
          card,
          "p",
          m.tasks.filter((t) => t.state === "done").length +
            " of " +
            m.tasks.length +
            " tasks done · " +
            (m.reason || metadata(m).rollback),
        );
        btn(card, "View evidence", () => {
          tab = "Evidence";
          selected = m.id;
          return open("missions");
        });
      }
    }
  }
  async function load(first = false, watch = false) {
    const seq = watch ? revision : ++revision;
    try {
      const pulse = await api("desk?view=pulse");
      if (seq !== revision) return;
      hold.textContent = pulse.held ? "Release hold" : "Pause all";
      state.held = pulse.held;
      nav.inbox.textContent = "Inbox" + (pulse.pending ? " · " + pulse.pending : "");
      notice.textContent =
        (pulse.held
          ? "Dispatch held · resume each mission separately"
          : pulse.active + " active · " + pulse.pending + " decisions") +
        (watch && page && cursor !== pulse.cursor ? " · Refresh for updates" : "");
      if (watch) {
        if (
          page === "team" &&
          (teamInfo?.orchestrations || []).some((s) =>
            ["planning", "ready", "running", "reviewing"].includes(s.orchestration.status),
          ) &&
          document.activeElement?.tagName !== "TEXTAREA"
        ) {
          const fresh = await apiOptional("team");
          if (seq === revision && fresh) {
            teamInfo = fresh;
            render();
          }
        }
        return;
      }
      cursor = pulse.cursor;
      const apiOptional = (name) => api(name).catch(() => null);
      const [s, m, p, u, h, c, v, tm, report] = await Promise.all([
        ...["desk", "missions", "projects", "usage", "service"].map((name) => api(name)),
        apiOptional("credentials"),
        apiOptional("voice/status"),
        apiOptional("team"),
        ...(page === "report" ? [api("desk?view=report")] : [Promise.resolve(null)]),
      ]);
      if (seq !== revision) return;
      state = s;
      data = m;
      projects = p.projects;
      usage = u;
      health = h;
      creds = c?.credentials || [];
      voiceHealth = v || {};
      teamInfo = tm || null;
      if (report) daily = report;
      hold.textContent = s.held ? "Release hold" : "Pause all";
      const pending = m.filter(waiting).length;
      nav.inbox.textContent = "Inbox" + (pending ? " · " + pending : "");
      const next = m.map((x) => x.version + x.id).join();
      notice.textContent =
        (s.held
          ? "Dispatch held · resume each mission separately"
          : m.filter(active).length + " active · " + pending + " decisions") +
        (watch && page && signature !== next ? " · Refresh for updates" : "");
      if (first && m.some(active) && !page) {
        selected = m.find(active).id;
        return open("missions");
      }
      if (!watch) {
        signature = next;
        if (page) render();
      }
    } catch {
      notice.textContent = "Service unavailable · reconnect to control work";
      if (!watch && page) {
        view.textContent = "Workspace unavailable. ";
        btn(view, "Retry", () => load());
      }
    }
  }
  window.openMissionDesk = open;
  load(true);
  setInterval(async () => {
    if (document.hidden || busy) return;
    busy = true;
    try {
      await load(false, true);
    } finally {
      busy = false;
    }
  }, 6000);
})();
