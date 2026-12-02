// Autonomous 2.5 — Central Coordinator uniting Local Agent 2.5 and Gemini Agent 2.5
// Enforces single movement/decision authority, dynamic priority scheduling,
// shared goal decomposition, failure recovery, and unified telemetry.

import type { GeminiAgentGoal } from "../types";
import { autonomousMemory } from "./autonomousMemory";

export type CoordinatorMode = "idle" | "local" | "gemini" | "hybrid";
export type ControlOwner = "none" | "manual" | "mcp" | "local_agent";
export type PriorityLevel =
  | "survival_danger"
  | "stuck_recovery"
  | "manual_goal"
  | "resource_gathering"
  | "task_execution"
  | "autonomous_exploration";

export const PRIORITY_RANK: Record<PriorityLevel, number> = {
  survival_danger: 100,
  stuck_recovery: 85,
  manual_goal: 70,
  resource_gathering: 55,
  task_execution: 40,
  autonomous_exploration: 20,
};

export interface AutonomousTargetCoord {
  x: number;
  y?: number;
  z: number;
  tolerance?: number;
  label?: string;
}

export interface AutonomousTask {
  id: string;
  goalId: string;
  title: string;
  type:
    | "observe"
    | "navigate"
    | "explore"
    | "gather_wood"
    | "mine_ores"
    | "build_shelter"
    | "combat_defense"
    | "escape_hazard"
    | "return_base"
    | "custom";
  status: "pending" | "active" | "completed" | "failed" | "paused";
  assignedTo: "local" | "gemini" | "hybrid";
  priority: PriorityLevel;
  target?: AutonomousTargetCoord;
  suggestedGeminiGoal?: GeminiAgentGoal;
  attempts: number;
  maxAttempts: number;
  maxDurationMs: number;
  startedAt: number | null;
  completedAt: number | null;
  error?: string;
}

export interface AutonomousGoal {
  id: string;
  title: string;
  mode: "local" | "gemini" | "hybrid";
  priority: PriorityLevel;
  status: "pending" | "active" | "completed" | "failed" | "paused";
  target?: AutonomousTargetCoord;
  suggestedGeminiGoal?: GeminiAgentGoal;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  error?: string;
}

export interface LocalAgentSnapshot {
  active: boolean;
  paused: boolean;
  state: string;
  stepsTaken: number;
  stuckCount: number;
  recoveryCount: number;
  lastAction: string;
  currentYaw: number;
  speedScale: number;
  startedAt: number | null;
  position: { x: number; y: number; z: number } | null;
  dimension: string;
  obstacleDetected: string | null;
}

export interface GeminiAgentSnapshot {
  enabled: boolean;
  alive: boolean;
  paused: boolean;
  hp: number;
  maxHp: number;
  goal: GeminiAgentGoal;
  targetY: number;
  statusLabel: string;
  biome: string;
  pos: { x: number; y: number; z: number } | null;
  distanceFromPlayer: number;
  geminiConnected: boolean;
  geminiError: string | null;
  modelName: string;
  xp: number;
  level: number;
  lastThought: string;
  subtasks?: string[];
  updatedAt: number;
}

export interface CoordinatorDecision {
  timestamp: number;
  source: "coordinator" | "local" | "gemini" | "fallback";
  priority: PriorityLevel;
  action: string;
  reason: string;
  goalId: string | null;
  taskId: string | null;
  blocked: boolean;
}

export interface UnifiedTelemetrySnapshot {
  version: "2.5";
  active: boolean;
  paused: boolean;
  mode: CoordinatorMode;
  controlOwner: ControlOwner;
  startedAt: number | null;
  uptimeMs: number;
  priority: PriorityLevel;
  primaryGoal: AutonomousGoal | null;
  activeTask: AutonomousTask | null;
  tasksSummary: {
    total: number;
    pending: number;
    active: number;
    completed: number;
    failed: number;
    paused: number;
    progressPct: number;
  };
  localAgent: LocalAgentSnapshot;
  geminiAgent: GeminiAgentSnapshot;
  recoveries: number;
  errorsCount: number;
  lastError: string | null;
  lastDecision: CoordinatorDecision;
  lastActionResult: {
    action: string;
    ok: boolean;
    detail: string;
    timestamp: number;
  } | null;
}

export interface LocalExecutionHooks {
  onPause?: (reason: string) => void;
  onResume?: () => void;
  onStop?: (reason: string) => void;
  onStart?: () => boolean;
  onNavigationTarget?: (target: AutonomousTargetCoord | null) => void;
}

type TelemetryListener = (telemetry: UnifiedTelemetrySnapshot) => void;

const MAX_TASK_QUEUE = 12;

function createInitialLocalSnapshot(): LocalAgentSnapshot {
  return {
    active: false,
    paused: false,
    state: "IDLE",
    stepsTaken: 0,
    stuckCount: 0,
    recoveryCount: 0,
    lastAction: "Inactivo",
    currentYaw: 0,
    speedScale: 0.9,
    startedAt: null,
    position: null,
    dimension: "overworld",
    obstacleDetected: null,
  };
}

function createInitialGeminiSnapshot(): GeminiAgentSnapshot {
  return {
    enabled: false,
    alive: false,
    paused: false,
    hp: 20,
    maxHp: 20,
    goal: "explore_far",
    targetY: 60,
    statusLabel: "Inactivo",
    biome: "overworld",
    pos: null,
    distanceFromPlayer: 0,
    geminiConnected: false,
    geminiError: null,
    modelName: "gemini-4-hydrogen",
    xp: 0,
    level: 1,
    lastThought: "En espera",
    updatedAt: 0,
  };
}

class AutonomousCoordinator25 {
  private active = false;
  private paused = false;
  private mode: CoordinatorMode = "idle";
  private controlOwner: ControlOwner = "none";
  private leaseExpiresAt = 0;
  private startedAt: number | null = null;
  private currentPriority: PriorityLevel = "autonomous_exploration";

  private primaryGoal: AutonomousGoal | null = null;
  private tasks: AutonomousTask[] = [];
  private activeTaskId: string | null = null;

  private localSnapshot: LocalAgentSnapshot = createInitialLocalSnapshot();
  private geminiSnapshot: GeminiAgentSnapshot = createInitialGeminiSnapshot();
  private localHooks: LocalExecutionHooks = {};

  private recoveries = 0;
  private errorsCount = 0;
  private lastError: string | null = null;
  private lastActionResult: UnifiedTelemetrySnapshot["lastActionResult"] = null;
  private lastDecision: CoordinatorDecision = {
    timestamp: Date.now(),
    source: "coordinator",
    priority: "autonomous_exploration",
    action: "standby",
    reason: "Esperando inicio autónomo",
    goalId: null,
    taskId: null,
    blocked: false,
  };

  // Duplicate order guard
  private lastOrderKey = "";
  private lastOrderAt = 0;

  // Circuit breaker against rapid error loops
  private consecutiveFailures = 0;
  private loopBreakerUntil = 0;

  private listeners = new Set<TelemetryListener>();
  private lastNotifyMs = 0;

  public registerLocalHooks(hooks: LocalExecutionHooks): void {
    this.localHooks = { ...this.localHooks, ...hooks };
  }

  public subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    listener(this.getUnifiedTelemetry());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(force = false) {
    const now = Date.now();
    if (!force && now - this.lastNotifyMs < 120) return;
    this.lastNotifyMs = now;
    const snap = this.getUnifiedTelemetry();
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {}
    }
  }

  // --- Single Authority & Movement Lease ---

  public getControlOwner(): ControlOwner {
    if (this.controlOwner !== "none" && this.leaseExpiresAt > 0 && Date.now() > this.leaseExpiresAt) {
      this.controlOwner = "none";
      this.leaseExpiresAt = 0;
    }
    return this.controlOwner;
  }

  public acquireMovementLease(owner: Exclude<ControlOwner, "none">, ttlMs = 3000): boolean {
    const current = this.getControlOwner();
    if (owner === "manual") {
      this.controlOwner = "manual";
      this.leaseExpiresAt = Date.now() + Math.max(400, ttlMs);
      if (this.active && !this.paused) {
        this.pause("Interrumpido por control manual del jugador");
      }
      return true;
    }
    if (owner === "mcp") {
      this.controlOwner = "mcp";
      this.leaseExpiresAt = Date.now() + Math.max(500, ttlMs);
      if (this.localSnapshot.active && !this.localSnapshot.paused) {
        this.localHooks.onPause?.("Control cedido temporalmente a comando MCP");
      }
      return true;
    }
    // local_agent cannot override manual or mcp leases, or paused/circuit-broken state
    if (!this.active || this.paused || Date.now() < this.loopBreakerUntil) {
      return false;
    }
    if (current !== "none" && current !== "local_agent") {
      return false;
    }
    this.controlOwner = "local_agent";
    this.leaseExpiresAt = Date.now() + Math.max(500, ttlMs);
    return true;
  }

  public releaseMovementLease(owner: Exclude<ControlOwner, "none">): void {
    if (this.controlOwner === owner) {
      this.controlOwner = "none";
      this.leaseExpiresAt = 0;
    }
  }

  public canLocalAgentAct(): boolean {
    if (!this.active || this.paused) return false;
    if (Date.now() < this.loopBreakerUntil) return false;
    const owner = this.getControlOwner();
    return owner === "none" || owner === "local_agent";
  }

  public notifyManualInput(): void {
    this.acquireMovementLease("manual", 1200);
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public isActive(): boolean {
    return this.active;
  }

  // --- Lifecycle Controls (Start / Pause / Resume / Stop) ---

  public startSession(mode: CoordinatorMode = "local"): void {
    const now = Date.now();
    this.active = true;
    this.paused = false;
    this.mode = this.geminiSnapshot.enabled ? (mode === "local" ? "hybrid" : mode) : mode;
    if (!this.startedAt) this.startedAt = now;
    this.consecutiveFailures = 0;
    this.loopBreakerUntil = 0;

    if (!this.primaryGoal) {
      this.setGoal({
        goal: "Explorar entorno de forma segura",
        mode: this.geminiSnapshot.enabled ? "hybrid" : "local",
        priority: "autonomous_exploration",
        autoStart: false,
      });
    } else if (this.primaryGoal.status === "paused") {
      this.primaryGoal.status = "active";
      this.primaryGoal.updatedAt = now;
      this.resumeTasks();
    }

    this.recordDecision("coordinator", this.currentPriority, "session_started", `Autonomía 2.5 iniciada (${this.mode})`);
    this.emit(true);
  }

  public pause(reason = "Pausado por el usuario"): void {
    if (!this.active && !this.geminiSnapshot.enabled) {
      this.paused = true;
      this.emit(true);
      return;
    }
    this.paused = true;
    if (this.primaryGoal && this.primaryGoal.status === "active") {
      this.primaryGoal.status = "paused";
      this.primaryGoal.updatedAt = Date.now();
    }
    const activeTask = this.getActiveTask();
    if (activeTask && activeTask.status === "active") {
      activeTask.status = "paused";
    }
    this.localHooks.onPause?.(reason);
    if (this.controlOwner === "local_agent") {
      this.releaseMovementLease("local_agent");
    }
    this.recordDecision("coordinator", this.currentPriority, "paused", reason);
    autonomousMemory.recordExperience("coordinator", "pause", "ok", reason);
    this.emit(true);
  }

  public resume(): { ok: boolean; message: string } {
    if (!this.active && !this.geminiSnapshot.enabled && !this.localSnapshot.active) {
      return { ok: false, message: "No hay una sesión autónoma iniciada para reanudar." };
    }
    this.paused = false;
    this.active = true;
    this.consecutiveFailures = 0;
    this.loopBreakerUntil = 0;
    if (this.controlOwner === "manual") {
      this.releaseMovementLease("manual");
    }
    if (this.primaryGoal && this.primaryGoal.status === "paused") {
      this.primaryGoal.status = "active";
      this.primaryGoal.updatedAt = Date.now();
    }
    this.resumeTasks();
    this.localHooks.onResume?.();
    this.recordDecision("coordinator", this.currentPriority, "resumed", "Autonomía 2.5 reanudada");
    autonomousMemory.recordExperience("coordinator", "resume", "ok", "Autonomía reanudada");
    this.emit(true);
    return { ok: true, message: "Autonomía 2.5 reanudada." };
  }

  public stop(reason = "Detenido por el usuario"): void {
    this.active = false;
    this.paused = false;
    this.startedAt = null;
    this.mode = this.geminiSnapshot.enabled ? "gemini" : "idle";
    if (this.controlOwner === "local_agent") {
      this.releaseMovementLease("local_agent");
    }
    this.localHooks.onNavigationTarget?.(null);
    this.localHooks.onStop?.(reason);
    if (this.primaryGoal && (this.primaryGoal.status === "active" || this.primaryGoal.status === "paused")) {
      this.primaryGoal.status = "paused";
      this.primaryGoal.updatedAt = Date.now();
    }
    this.recordDecision("coordinator", this.currentPriority, "stopped", reason);
    autonomousMemory.recordExperience("coordinator", "stop", "ok", reason);
    this.emit(true);
  }

  private resumeTasks() {
    let found = false;
    for (const t of this.tasks) {
      if (t.status === "paused") {
        t.status = found ? "pending" : "active";
        if (!found) {
          this.activeTaskId = t.id;
          t.startedAt = t.startedAt || Date.now();
          if (t.type === "navigate" && t.target) {
            this.localHooks.onNavigationTarget?.(t.target);
          }
          found = true;
        }
      }
    }
    if (!found) {
      this.promoteNextPendingTask();
    }
  }

  // --- Shared Goal & Task Decomposition ---

  public setGoal(input: {
    goal: string;
    mode?: "local" | "gemini" | "hybrid";
    priority?: PriorityLevel;
    target?: AutonomousTargetCoord;
    autoStart?: boolean;
  }): { ok: boolean; goal: AutonomousGoal; tasks: AutonomousTask[]; deduplicated?: boolean } {
    const cleanTitle = String(input.goal || "Explorar mundo").trim().slice(0, 140) || "Explorar mundo";
    const now = Date.now();
    const orderKey = `${cleanTitle.toLowerCase()}|${input.target?.x ?? ""}|${input.target?.z ?? ""}`;
    if (
      this.lastOrderKey === orderKey &&
      now - this.lastOrderAt < 1800 &&
      this.primaryGoal &&
      this.primaryGoal.status === "active"
    ) {
      return {
        ok: true,
        goal: this.primaryGoal,
        tasks: [...this.tasks],
        deduplicated: true,
      };
    }
    this.lastOrderKey = orderKey;
    this.lastOrderAt = now;

    const resolvedMode: "local" | "gemini" | "hybrid" =
      input.mode || (this.geminiSnapshot.enabled ? "hybrid" : "local");
    const suggestedGeminiGoal = this.inferGeminiGoal(cleanTitle);
    const priority = input.priority || this.inferPriority(cleanTitle, suggestedGeminiGoal);

    const goalId = `goal_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const newGoal: AutonomousGoal = {
      id: goalId,
      title: cleanTitle,
      mode: resolvedMode,
      priority,
      status: this.paused ? "paused" : "active",
      target: input.target,
      suggestedGeminiGoal,
      createdAt: now,
      updatedAt: now,
    };

    this.primaryGoal = newGoal;
    this.currentPriority = priority;
    this.tasks = this.decomposeGoalToTasks(newGoal);
    this.activeTaskId = null;

    if (!this.paused) {
      this.promoteNextPendingTask();
    }

    autonomousMemory.recordGoalPending({
      id: newGoal.id,
      title: newGoal.title,
      mode: newGoal.mode,
      status: newGoal.status,
      priority: PRIORITY_RANK[priority],
      createdAt: now,
    });

    if (input.autoStart !== false && !this.active && (resolvedMode === "local" || resolvedMode === "hybrid")) {
      this.active = true;
      this.paused = false;
      this.mode = resolvedMode;
      if (!this.startedAt) this.startedAt = now;
      this.localHooks.onStart?.();
    }

    const activeTask = this.getActiveTask();
    if (activeTask && activeTask.type === "navigate" && activeTask.target) {
      this.localHooks.onNavigationTarget?.(activeTask.target);
    }

    this.recordDecision(
      "coordinator",
      priority,
      `goal:${suggestedGeminiGoal}`,
      `Objetivo asignado: ${cleanTitle} (${this.tasks.length} subtareas)`
    );
    autonomousMemory.recordExperience("coordinator", "set_goal", "ok", cleanTitle);
    this.emit(true);

    return { ok: true, goal: newGoal, tasks: [...this.tasks] };
  }

  private inferGeminiGoal(title: string): GeminiAgentGoal {
    const t = title.toLowerCase();
    if (/(huir|escap|peligro|lava|vida|curar|flee|escape|hazard|retreat)/.test(t)) return "escape_hazard";
    if (/(ataca|lucha|pelea|combat|defend|monstruo|zombie|mob|hunt|proteg)/.test(t)) return "hunt_mobs";
    if (/(refugio|casa|base|camp|constru|build|shelter|wall)/.test(t)) return "build_camp";
    if (/(cava|mina profunda|diamante|hierro|oro|carb|ore|strip|dig|mine)/.test(t)) return "dig_mine";
    if (/(tala|madera|arbol|árbol|tronco|wood|chop|tree|log)/.test(t)) return "chop_trees";
    if (/(piedra|superficie|surface|quarry)/.test(t)) return "mine_surface";
    return "explore_far";
  }

  private inferPriority(title: string, gGoal: GeminiAgentGoal): PriorityLevel {
    if (gGoal === "escape_hazard" || /peligro|emergencia|supervivencia|danger/.test(title.toLowerCase())) {
      return "survival_danger";
    }
    if (gGoal === "hunt_mobs") return "survival_danger";
    if (gGoal === "chop_trees" || gGoal === "dig_mine" || gGoal === "mine_surface") {
      return "resource_gathering";
    }
    if (gGoal === "build_camp") return "manual_goal";
    return "manual_goal";
  }

  private decomposeGoalToTasks(goal: AutonomousGoal): AutonomousTask[] {
    const gGoal = goal.suggestedGeminiGoal || "explore_far";
    const assignPrimary: "local" | "gemini" | "hybrid" =
      goal.mode === "gemini" ? "gemini" : goal.mode === "local" ? "local" : "hybrid";
    const mk = (
      idx: number,
      title: string,
      type: AutonomousTask["type"],
      assignedTo: AutonomousTask["assignedTo"],
      maxDurationMs: number,
      target?: AutonomousTargetCoord
    ): AutonomousTask => ({
      id: `${goal.id}_t${idx}`,
      goalId: goal.id,
      title,
      type,
      status: "pending",
      assignedTo,
      priority: goal.priority,
      target,
      suggestedGeminiGoal: gGoal,
      attempts: 0,
      maxAttempts: 3,
      maxDurationMs,
      startedAt: null,
      completedAt: null,
    });

    if (goal.target) {
      return [
        mk(1, `Navegar hacia (${Math.round(goal.target.x)}, ${Math.round(goal.target.z)})`, "navigate", "local", 30_000, goal.target),
        mk(2, `Ejecutar objetivo en destino: ${goal.title}`, gGoal === "build_camp" ? "build_shelter" : "observe", assignPrimary, 25_000, goal.target),
      ].slice(0, MAX_TASK_QUEUE);
    }

    if (gGoal === "build_camp") {
      return [
        mk(1, "Verificar entorno y terreno seguro", "observe", "local", 12_000),
        mk(2, "Recolectar madera/piedra base", "gather_wood", assignPrimary, 35_000),
        mk(3, "Construir refugio autónomo", "build_shelter", goal.mode === "local" ? "local" : "gemini", 45_000),
      ];
    }

    if (gGoal === "dig_mine" || gGoal === "mine_surface") {
      return [
        mk(1, "Escanear zona y detectar riesgos", "observe", "local", 10_000),
        mk(2, "Minar menas y minerales", "mine_ores", assignPrimary, 50_000),
        mk(3, "Registrar recursos y retornar a zona segura", "return_base", "local", 25_000),
      ];
    }

    if (gGoal === "chop_trees") {
      return [
        mk(1, "Localizar zona arbolada segura", "explore", "local", 20_000),
        mk(2, "Talar troncos disponibles", "gather_wood", assignPrimary, 40_000),
      ];
    }

    if (gGoal === "hunt_mobs") {
      return [
        mk(1, "Evaluar amenazas y salud", "observe", assignPrimary, 10_000),
        mk(2, "Combate táctico o evasión segura", "combat_defense", assignPrimary, 30_000),
      ];
    }

    if (gGoal === "escape_hazard") {
      return [
        mk(1, "Alejarse de peligro inmediato", "escape_hazard", assignPrimary, 20_000),
        mk(2, "Estabilizar posición en superficie segura", "observe", "local", 12_000),
      ];
    }

    return [
      mk(1, "Explorar nuevo sector sin repetir ruta", "explore", assignPrimary, 45_000),
      mk(2, "Consolidar mapa de lugares y recursos", "observe", "local", 12_000),
    ];
  }

  public getActiveTask(): AutonomousTask | null {
    if (!this.activeTaskId) return null;
    return this.tasks.find((t) => t.id === this.activeTaskId) || null;
  }

  private promoteNextPendingTask(): AutonomousTask | null {
    const next = this.tasks.find((t) => t.status === "pending");
    if (!next) {
      this.activeTaskId = null;
      if (this.primaryGoal && this.primaryGoal.status === "active") {
        this.primaryGoal.status = "completed";
        this.primaryGoal.completedAt = Date.now();
        this.primaryGoal.updatedAt = Date.now();
        autonomousMemory.recordGoalCompletion({
          id: this.primaryGoal.id,
          title: this.primaryGoal.title,
          mode: this.primaryGoal.mode,
          status: "completed",
          priority: PRIORITY_RANK[this.primaryGoal.priority],
          createdAt: this.primaryGoal.createdAt,
          completedAt: this.primaryGoal.completedAt,
          durationMs: this.primaryGoal.completedAt - this.primaryGoal.createdAt,
        });
      }
      return null;
    }
    next.status = "active";
    next.attempts += 1;
    next.startedAt = Date.now();
    this.activeTaskId = next.id;
    this.currentPriority = next.priority;
    if (next.type === "navigate" && next.target) {
      this.localHooks.onNavigationTarget?.(next.target);
    }
    return next;
  }

  public completeActiveTask(detail = "Subtarea completada", taskId?: string): void {
    const target = taskId ? this.tasks.find((t) => t.id === taskId) : this.getActiveTask();
    if (!target) return;
    target.status = "completed";
    target.completedAt = Date.now();
    this.consecutiveFailures = 0;
    this.lastActionResult = {
      action: target.title,
      ok: true,
      detail,
      timestamp: Date.now(),
    };
    autonomousMemory.recordWorkingSolution(target.type, target.title);
    autonomousMemory.recordExperience("coordinator", target.type, "ok", detail);
    if (target.id === this.activeTaskId) {
      this.promoteNextPendingTask();
    }
    this.emit(true);
  }

  public failActiveTask(reason: string, taskId?: string): void {
    const target = taskId ? this.tasks.find((t) => t.id === taskId) : this.getActiveTask();
    if (!target) return;
    this.errorsCount += 1;
    this.lastError = reason;
    this.consecutiveFailures += 1;
    autonomousMemory.recordFailure(target.title, reason, target.attempts, target.id);
    autonomousMemory.recordError("TASK_FAILED", reason, "coordinator");
    this.lastActionResult = {
      action: target.title,
      ok: false,
      detail: reason,
      timestamp: Date.now(),
    };

    if (target.attempts < target.maxAttempts && this.consecutiveFailures < 4) {
      // Automatic retry + recovery priority escalation
      target.status = "pending";
      target.error = reason;
      this.recoveries += 1;
      this.currentPriority = "stuck_recovery";
      this.recordDecision(
        "coordinator",
        "stuck_recovery",
        `retry:${target.type}`,
        `Reintentando subtarea (${target.attempts}/${target.maxAttempts}) tras fallo: ${reason}`
      );
      this.promoteNextPendingTask();
    } else {
      target.status = "failed";
      target.error = reason;
      target.completedAt = Date.now();

      if (this.consecutiveFailures >= 4) {
        // Infinite-loop breaker: pause local movement briefly for 2.5s and replan to safe exploration
        this.loopBreakerUntil = Date.now() + 2500;
        this.recoveries += 1;
      }

      // Dynamic replanning fallback task so autonomous loop recovers instead of hanging
      if (this.tasks.length < MAX_TASK_QUEUE && target.type !== "explore") {
        this.tasks.push({
          id: `${target.goalId}_replan_${Date.now().toString(36)}`,
          goalId: target.goalId,
          title: "Replanificación segura: explorar ruta alternativa",
          type: "explore",
          status: "pending",
          assignedTo: "local",
          priority: "stuck_recovery",
          suggestedGeminiGoal: "explore_far",
          attempts: 0,
          maxAttempts: 2,
          maxDurationMs: 25_000,
          startedAt: null,
          completedAt: null,
        });
      }
      this.promoteNextPendingTask();
    }
    this.emit(true);
  }

  public checkTaskTimeouts(): void {
    if (this.paused) return;
    const t = this.getActiveTask();
    if (!t || t.status !== "active" || !t.startedAt) return;
    if (Date.now() - t.startedAt > t.maxDurationMs) {
      this.failActiveTask(`Timeout de subtarea (${Math.round(t.maxDurationMs / 1000)}s)`, t.id);
    }
  }

  // --- Agent State Sync ---

  public updateLocalSnapshot(patch: Partial<LocalAgentSnapshot>): void {
    this.localSnapshot = { ...this.localSnapshot, ...patch };
    if (patch.position && this.localSnapshot.active) {
      autonomousMemory.recordExploredPlace(patch.position, this.localSnapshot.dimension || "overworld");
    }
    this.checkTaskTimeouts();
    this.emit(false);
  }

  public updateGeminiSnapshot(patch: Partial<GeminiAgentSnapshot>): void {
    this.geminiSnapshot = {
      ...this.geminiSnapshot,
      ...patch,
      updatedAt: Date.now(),
    };
    if (patch.geminiError) {
      this.lastError = patch.geminiError;
      autonomousMemory.recordError("GEMINI_API_ERROR", patch.geminiError, "gemini");
    }
    if (patch.hp !== undefined && patch.hp <= 6 && patch.alive) {
      this.currentPriority = "survival_danger";
    }
    this.emit(false);
  }

  public getGeminiDirective(): {
    paused: boolean;
    activeGoalTitle: string | null;
    suggestedGoal: GeminiAgentGoal | null;
    targetCoord: AutonomousTargetCoord | null;
    priority: PriorityLevel;
  } {
    const activeTask = this.getActiveTask();
    const wantsGemini =
      activeTask && (activeTask.assignedTo === "gemini" || activeTask.assignedTo === "hybrid");
    return {
      paused: this.paused,
      activeGoalTitle: this.primaryGoal?.status === "active" ? this.primaryGoal.title : null,
      suggestedGoal: wantsGemini
        ? activeTask?.suggestedGeminiGoal || this.primaryGoal?.suggestedGeminiGoal || null
        : this.primaryGoal?.status === "active"
          ? this.primaryGoal.suggestedGeminiGoal || null
          : null,
      targetCoord: wantsGemini ? activeTask?.target || this.primaryGoal?.target || null : null,
      priority: this.currentPriority,
    };
  }

  public recordDecision(
    source: CoordinatorDecision["source"],
    priority: PriorityLevel,
    action: string,
    reason: string,
    blocked = false
  ): void {
    this.currentPriority = priority;
    this.lastDecision = {
      timestamp: Date.now(),
      source,
      priority,
      action: action.slice(0, 80),
      reason: reason.slice(0, 180),
      goalId: this.primaryGoal?.id || null,
      taskId: this.activeTaskId,
      blocked,
    };
    this.emit(false);
  }

  public recordRecovery(detail: string): void {
    this.recoveries += 1;
    autonomousMemory.recordExperience("local", "recovery", "recover", detail);
    this.lastActionResult = {
      action: "recovery",
      ok: true,
      detail,
      timestamp: Date.now(),
    };
    this.emit(false);
  }

  public getTasksSnapshot() {
    const counts = {
      total: this.tasks.length,
      pending: 0,
      active: 0,
      completed: 0,
      failed: 0,
      paused: 0,
    };
    for (const t of this.tasks) {
      counts[t.status] += 1;
    }
    const progressPct = counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0;
    return {
      primaryGoal: this.primaryGoal ? { ...this.primaryGoal } : null,
      activeTask: this.getActiveTask(),
      summary: { ...counts, progressPct },
      tasks: this.tasks.map((t) => ({ ...t })),
    };
  }

  public getDecisionSnapshot(): CoordinatorDecision {
    return { ...this.lastDecision };
  }

  public getUnifiedTelemetry(): UnifiedTelemetrySnapshot {
    const taskSnap = this.getTasksSnapshot();
    const uptimeMs = this.active && this.startedAt ? Math.max(0, Date.now() - this.startedAt) : 0;
    return {
      version: "2.5",
      active: this.active || this.geminiSnapshot.enabled,
      paused: this.paused,
      mode: this.mode,
      controlOwner: this.getControlOwner(),
      startedAt: this.startedAt,
      uptimeMs,
      priority: this.currentPriority,
      primaryGoal: taskSnap.primaryGoal,
      activeTask: taskSnap.activeTask,
      tasksSummary: taskSnap.summary,
      localAgent: { ...this.localSnapshot },
      geminiAgent: { ...this.geminiSnapshot },
      recoveries: this.recoveries,
      errorsCount: this.errorsCount,
      lastError: this.lastError,
      lastDecision: { ...this.lastDecision },
      lastActionResult: this.lastActionResult ? { ...this.lastActionResult } : null,
    };
  }
}

export const autonomousCoordinator = new AutonomousCoordinator25();
