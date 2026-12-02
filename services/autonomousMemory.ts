// Autonomous Memory 2.5 — Structured, bounded, persistent memory for Infdev Mobile
// Designed for 4GB RAM Android tablets: strict ring-buffer limits & throttled persistence.

export type StructureConfidence = "confirmed" | "estimated";

export interface MemoryGoalRecord {
  id: string;
  title: string;
  mode: "local" | "gemini" | "hybrid";
  status: "pending" | "active" | "completed" | "failed" | "paused";
  priority: number;
  createdAt: number;
  completedAt?: number;
  durationMs?: number;
  summary?: string;
}

export interface MemoryFailedTaskRecord {
  id: string;
  taskTitle: string;
  reason: string;
  attempts: number;
  timestamp: number;
}

export interface MemoryWorkingSolution {
  pattern: string;
  action: string;
  successCount: number;
  lastUsedAt: number;
}

export interface MemoryExploredPlace {
  key: string;
  x: number;
  y: number;
  z: number;
  dimension: string;
  biome: string;
  label: string;
  visitedAt: number;
}

export interface MemoryFoundResource {
  name: string;
  id?: number;
  x: number;
  y: number;
  z: number;
  dimension: string;
  quantityHint: number;
  foundAt: number;
}

export interface MemoryDiscoveredStructure {
  kind: string;
  confidence: StructureConfidence;
  x: number;
  y: number;
  z: number;
  dimension: string;
  notes: string;
  discoveredAt: number;
}

export interface MemoryDangerZone {
  reason: string;
  severity: "low" | "medium" | "high";
  x: number;
  y: number;
  z: number;
  radius: number;
  dimension: string;
  recordedAt: number;
}

export interface MemoryExperience {
  source: "local" | "gemini" | "coordinator";
  action: string;
  outcome: "ok" | "fail" | "recover";
  detail: string;
  timestamp: number;
}

export interface MemoryErrorRecord {
  code: string;
  message: string;
  source: "local" | "gemini" | "coordinator" | "mcp";
  timestamp: number;
}

export interface BehaviorPreferences {
  preferredStyle: "balanced" | "miner" | "explorer" | "builder";
  avoidWater: boolean;
  avoidLava: boolean;
  autoClimbSteps: boolean;
  cautiousAtNight: boolean;
  speedScale: number;
}

export interface AutonomousMemory25Snapshot {
  version: "2.5";
  updatedAt: number;
  completedGoals: MemoryGoalRecord[];
  pendingGoals: MemoryGoalRecord[];
  failedTasks: MemoryFailedTaskRecord[];
  workingSolutions: MemoryWorkingSolution[];
  exploredPlaces: MemoryExploredPlace[];
  foundResources: MemoryFoundResource[];
  discoveredStructures: MemoryDiscoveredStructure[];
  dangerousZones: MemoryDangerZone[];
  behaviorPreferences: BehaviorPreferences;
  experiences: MemoryExperience[];
  recentErrors: MemoryErrorRecord[];
}

const STORAGE_KEY = "infdev_autonomous_memory_25_v1";

const CAPS = {
  completedGoals: 24,
  pendingGoals: 12,
  failedTasks: 20,
  workingSolutions: 20,
  exploredPlaces: 40,
  foundResources: 32,
  discoveredStructures: 16,
  dangerousZones: 24,
  experiences: 32,
  recentErrors: 16,
};

function createDefaultSnapshot(): AutonomousMemory25Snapshot {
  return {
    version: "2.5",
    updatedAt: Date.now(),
    completedGoals: [],
    pendingGoals: [],
    failedTasks: [],
    workingSolutions: [
      {
        pattern: "1_block_step_ahead",
        action: "jump_forward_step",
        successCount: 1,
        lastUsedAt: Date.now(),
      },
      {
        pattern: "wall_blocked_ahead",
        action: "probe_left_right_and_turn",
        successCount: 1,
        lastUsedAt: Date.now(),
      },
    ],
    exploredPlaces: [],
    foundResources: [],
    discoveredStructures: [],
    dangerousZones: [],
    behaviorPreferences: {
      preferredStyle: "balanced",
      avoidWater: true,
      avoidLava: true,
      autoClimbSteps: true,
      cautiousAtNight: true,
      speedScale: 0.9,
    },
    experiences: [],
    recentErrors: [],
  };
}

function hasLocalStorage(): boolean {
  try {
    return typeof globalThis !== "undefined" && typeof (globalThis as any).localStorage !== "undefined";
  } catch {
    return false;
  }
}

class AutonomousMemoryStore {
  private data: AutonomousMemory25Snapshot = createDefaultSnapshot();
  private loaded = false;
  private lastSaveMs = 0;

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!hasLocalStorage()) return;
    try {
      const raw = (globalThis as any).localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<AutonomousMemory25Snapshot>;
      const def = createDefaultSnapshot();
      this.data = {
        version: "2.5",
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
        completedGoals: Array.isArray(parsed.completedGoals) ? parsed.completedGoals.slice(-CAPS.completedGoals) : [],
        pendingGoals: Array.isArray(parsed.pendingGoals) ? parsed.pendingGoals.slice(-CAPS.pendingGoals) : [],
        failedTasks: Array.isArray(parsed.failedTasks) ? parsed.failedTasks.slice(-CAPS.failedTasks) : [],
        workingSolutions:
          Array.isArray(parsed.workingSolutions) && parsed.workingSolutions.length > 0
            ? parsed.workingSolutions.slice(-CAPS.workingSolutions)
            : def.workingSolutions,
        exploredPlaces: Array.isArray(parsed.exploredPlaces) ? parsed.exploredPlaces.slice(-CAPS.exploredPlaces) : [],
        foundResources: Array.isArray(parsed.foundResources) ? parsed.foundResources.slice(-CAPS.foundResources) : [],
        discoveredStructures: Array.isArray(parsed.discoveredStructures)
          ? parsed.discoveredStructures.slice(-CAPS.discoveredStructures)
          : [],
        dangerousZones: Array.isArray(parsed.dangerousZones) ? parsed.dangerousZones.slice(-CAPS.dangerousZones) : [],
        behaviorPreferences: {
          ...def.behaviorPreferences,
          ...(parsed.behaviorPreferences || {}),
        },
        experiences: Array.isArray(parsed.experiences) ? parsed.experiences.slice(-CAPS.experiences) : [],
        recentErrors: Array.isArray(parsed.recentErrors) ? parsed.recentErrors.slice(-CAPS.recentErrors) : [],
      };
    } catch {
      this.data = createDefaultSnapshot();
    }
  }

  public save(force = false): void {
    this.ensureLoaded();
    this.data.updatedAt = Date.now();
    if (!hasLocalStorage()) return;
    const now = Date.now();
    // Throttle disk writes to at most every 1500ms unless forced (low overhead on tablets)
    if (!force && now - this.lastSaveMs < 1500) return;
    this.lastSaveMs = now;
    try {
      (globalThis as any).localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
    } catch {}
  }

  public reset(): AutonomousMemory25Snapshot {
    this.data = createDefaultSnapshot();
    this.loaded = true;
    this.save(true);
    return this.getSnapshot();
  }

  public getSnapshot(limit?: number): AutonomousMemory25Snapshot {
    this.ensureLoaded();
    const cap = typeof limit === "number" && limit > 0 ? Math.min(40, Math.floor(limit)) : undefined;
    const sliceTail = <T>(arr: T[]) => (cap ? arr.slice(-cap) : [...arr]);
    return {
      version: "2.5",
      updatedAt: this.data.updatedAt,
      completedGoals: sliceTail(this.data.completedGoals),
      pendingGoals: sliceTail(this.data.pendingGoals),
      failedTasks: sliceTail(this.data.failedTasks),
      workingSolutions: sliceTail(this.data.workingSolutions),
      exploredPlaces: sliceTail(this.data.exploredPlaces),
      foundResources: sliceTail(this.data.foundResources),
      discoveredStructures: sliceTail(this.data.discoveredStructures),
      dangerousZones: sliceTail(this.data.dangerousZones),
      behaviorPreferences: { ...this.data.behaviorPreferences },
      experiences: sliceTail(this.data.experiences),
      recentErrors: sliceTail(this.data.recentErrors),
    };
  }

  public updatePreferences(patch: Partial<BehaviorPreferences>): BehaviorPreferences {
    this.ensureLoaded();
    this.data.behaviorPreferences = {
      ...this.data.behaviorPreferences,
      ...patch,
      speedScale:
        typeof patch.speedScale === "number"
          ? Math.max(0.3, Math.min(1.0, Number(patch.speedScale.toFixed(2))))
          : this.data.behaviorPreferences.speedScale,
    };
    this.save();
    return { ...this.data.behaviorPreferences };
  }

  public recordGoalPending(goal: MemoryGoalRecord): void {
    this.ensureLoaded();
    this.data.pendingGoals = [...this.data.pendingGoals.filter((g) => g.id !== goal.id), goal].slice(
      -CAPS.pendingGoals
    );
    this.save();
  }

  public recordGoalCompletion(goal: MemoryGoalRecord): void {
    this.ensureLoaded();
    this.data.pendingGoals = this.data.pendingGoals.filter((g) => g.id !== goal.id);
    this.data.completedGoals = [
      ...this.data.completedGoals.filter((g) => g.id !== goal.id),
      { ...goal, status: "completed" as const, completedAt: goal.completedAt || Date.now() },
    ].slice(-CAPS.completedGoals);
    this.save(true);
  }

  public recordFailure(taskTitle: string, reason: string, attempts = 1, id = `fail_${Date.now()}`): void {
    this.ensureLoaded();
    this.data.failedTasks.push({
      id,
      taskTitle: taskTitle.slice(0, 100),
      reason: reason.slice(0, 180),
      attempts,
      timestamp: Date.now(),
    });
    if (this.data.failedTasks.length > CAPS.failedTasks) {
      this.data.failedTasks.shift();
    }
    this.save();
  }

  public recordWorkingSolution(pattern: string, action: string): void {
    this.ensureLoaded();
    const cleanPattern = pattern.slice(0, 64);
    const cleanAction = action.slice(0, 80);
    const existing = this.data.workingSolutions.find(
      (s) => s.pattern === cleanPattern && s.action === cleanAction
    );
    if (existing) {
      existing.successCount += 1;
      existing.lastUsedAt = Date.now();
    } else {
      this.data.workingSolutions.push({
        pattern: cleanPattern,
        action: cleanAction,
        successCount: 1,
        lastUsedAt: Date.now(),
      });
      if (this.data.workingSolutions.length > CAPS.workingSolutions) {
        this.data.workingSolutions.shift();
      }
    }
    this.save();
  }

  public recordExploredPlace(pos: { x: number; y: number; z: number }, dimension = "overworld", biome = "overworld", label = "explored"): void {
    this.ensureLoaded();
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;
    const rx = Math.round(pos.x);
    const ry = Math.round(pos.y);
    const rz = Math.round(pos.z);

    // Deduplicate places within 12 blocks horizontally in the same dimension
    const nearby = this.data.exploredPlaces.find(
      (p) => p.dimension === dimension && Math.hypot(p.x - rx, p.z - rz) < 12
    );
    if (nearby) {
      nearby.visitedAt = Date.now();
      if (label && label !== "explored") nearby.label = label.slice(0, 48);
      if (biome && biome !== "overworld") nearby.biome = biome.slice(0, 32);
      this.save();
      return;
    }

    const key = `${dimension}:${Math.floor(rx / 16)},${Math.floor(rz / 16)}`;
    this.data.exploredPlaces.push({
      key,
      x: rx,
      y: ry,
      z: rz,
      dimension,
      biome: biome.slice(0, 32),
      label: label.slice(0, 48),
      visitedAt: Date.now(),
    });
    if (this.data.exploredPlaces.length > CAPS.exploredPlaces) {
      this.data.exploredPlaces.shift();
    }
    this.save();
  }

  public hasVisitedAreaRecently(pos: { x: number; z: number }, dimension = "overworld", radius = 8, withinMs = 25000): boolean {
    this.ensureLoaded();
    const cutoff = Date.now() - withinMs;
    return this.data.exploredPlaces.some(
      (p) => p.dimension === dimension && p.visitedAt >= cutoff && Math.hypot(p.x - pos.x, p.z - pos.z) <= radius
    );
  }

  public findNearestKnownPlace(
    pos: { x: number; z: number },
    dimension = "overworld",
    labelContains?: string
  ): MemoryExploredPlace | null {
    this.ensureLoaded();
    let best: MemoryExploredPlace | null = null;
    let bestDist = Infinity;
    const q = labelContains?.toLowerCase();
    for (const p of this.data.exploredPlaces) {
      if (p.dimension !== dimension) continue;
      if (q && !p.label.toLowerCase().includes(q) && !p.biome.toLowerCase().includes(q)) continue;
      const d = Math.hypot(p.x - pos.x, p.z - pos.z);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best ? { ...best } : null;
  }

  public recordResource(
    name: string,
    pos: { x: number; y: number; z: number },
    dimension = "overworld",
    quantityHint = 1,
    id?: number
  ): void {
    this.ensureLoaded();
    const rx = Math.round(pos.x);
    const ry = Math.round(pos.y);
    const rz = Math.round(pos.z);
    const existing = this.data.foundResources.find(
      (r) => r.dimension === dimension && r.name === name && Math.hypot(r.x - rx, r.z - rz) < 6
    );
    if (existing) {
      existing.quantityHint = Math.max(existing.quantityHint, quantityHint);
      existing.foundAt = Date.now();
    } else {
      this.data.foundResources.push({
        name: name.slice(0, 40),
        id,
        x: rx,
        y: ry,
        z: rz,
        dimension,
        quantityHint: Math.max(1, Math.round(quantityHint)),
        foundAt: Date.now(),
      });
      if (this.data.foundResources.length > CAPS.foundResources) {
        this.data.foundResources.shift();
      }
    }
    this.save();
  }

  public recordStructure(
    kind: string,
    confidence: StructureConfidence,
    pos: { x: number; y: number; z: number },
    dimension = "overworld",
    notes = ""
  ): void {
    this.ensureLoaded();
    const rx = Math.round(pos.x);
    const ry = Math.round(pos.y);
    const rz = Math.round(pos.z);
    const existing = this.data.discoveredStructures.find(
      (s) => s.dimension === dimension && s.kind === kind && Math.hypot(s.x - rx, s.z - rz) < 16
    );
    if (existing) {
      if (confidence === "confirmed") existing.confidence = "confirmed";
      if (notes) existing.notes = notes.slice(0, 120);
      existing.discoveredAt = Date.now();
    } else {
      this.data.discoveredStructures.push({
        kind: kind.slice(0, 48),
        confidence,
        x: rx,
        y: ry,
        z: rz,
        dimension,
        notes: notes.slice(0, 120),
        discoveredAt: Date.now(),
      });
      if (this.data.discoveredStructures.length > CAPS.discoveredStructures) {
        this.data.discoveredStructures.shift();
      }
    }
    this.save();
  }

  public recordDangerZone(
    reason: string,
    pos: { x: number; y: number; z: number },
    severity: "low" | "medium" | "high" = "medium",
    dimension = "overworld",
    radius = 5
  ): void {
    this.ensureLoaded();
    const rx = Math.round(pos.x);
    const ry = Math.round(pos.y);
    const rz = Math.round(pos.z);
    const existing = this.data.dangerousZones.find(
      (d) => d.dimension === dimension && Math.hypot(d.x - rx, d.z - rz) <= Math.max(4, d.radius)
    );
    if (existing) {
      existing.reason = reason.slice(0, 80);
      existing.severity = severity;
      existing.recordedAt = Date.now();
    } else {
      this.data.dangerousZones.push({
        reason: reason.slice(0, 80),
        severity,
        x: rx,
        y: ry,
        z: rz,
        radius: Math.max(2, Math.min(16, Math.round(radius))),
        dimension,
        recordedAt: Date.now(),
      });
      if (this.data.dangerousZones.length > CAPS.dangerousZones) {
        this.data.dangerousZones.shift();
      }
    }
    this.save();
  }

  public isPositionNearDanger(pos: { x: number; z: number }, dimension = "overworld", extraMargin = 1): MemoryDangerZone | null {
    this.ensureLoaded();
    // Ignore stale hazard zones older than 10 minutes
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const d of this.data.dangerousZones) {
      if (d.dimension !== dimension || d.recordedAt < cutoff) continue;
      if (Math.hypot(d.x - pos.x, d.z - pos.z) <= d.radius + extraMargin) {
        return { ...d };
      }
    }
    return null;
  }

  public recordExperience(
    source: MemoryExperience["source"],
    action: string,
    outcome: MemoryExperience["outcome"],
    detail: string
  ): void {
    this.ensureLoaded();
    this.data.experiences.push({
      source,
      action: action.slice(0, 64),
      outcome,
      detail: detail.slice(0, 140),
      timestamp: Date.now(),
    });
    if (this.data.experiences.length > CAPS.experiences) {
      this.data.experiences.shift();
    }
    this.save();
  }

  public recordError(code: string, message: string, source: MemoryErrorRecord["source"]): void {
    this.ensureLoaded();
    this.data.recentErrors.push({
      code: code.slice(0, 48),
      message: message.slice(0, 180),
      source,
      timestamp: Date.now(),
    });
    if (this.data.recentErrors.length > CAPS.recentErrors) {
      this.data.recentErrors.shift();
    }
    this.save();
  }

  public getCompactPromptContext() {
    this.ensureLoaded();
    return {
      exploredCount: this.data.exploredPlaces.length,
      recentResources: this.data.foundResources.slice(-5).map((r) => `${r.name}@(${r.x},${r.y},${r.z})`),
      dangerZones: this.data.dangerousZones.slice(-4).map((d) => `${d.reason}@(${d.x},${d.z})`),
      confirmedStructures: this.data.discoveredStructures
        .filter((s) => s.confidence === "confirmed")
        .slice(-3)
        .map((s) => `${s.kind}@(${s.x},${s.y},${s.z})`),
      recentFailures: this.data.failedTasks.slice(-3).map((f) => `${f.taskTitle}:${f.reason}`),
      preferences: this.data.behaviorPreferences,
    };
  }
}

export const autonomousMemory = new AutonomousMemoryStore();
