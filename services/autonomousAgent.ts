// Local Autonomous AI Agent 2.5 for Infdev Mobile
// Operates 100% locally without external API calls, under the authority of AutonomousCoordinator 2.5.

import { autonomousCoordinator, type AutonomousTargetCoord } from "./autonomousCoordinator";
import { autonomousMemory } from "./autonomousMemory";

export type AutonomousState =
  | "IDLE"
  | "EXPLORING"
  | "TURNING"
  | "NAVIGATING"
  | "CLIMBING"
  | "AVOIDING"
  | "STUCK"
  | "RECOVERING"
  | "PAUSED";

export interface AutonomousAgentStatus {
  active: boolean;
  paused: boolean;
  state: AutonomousState;
  stepsTaken: number;
  stuckCount: number;
  recoveryCount: number;
  lastAction: string;
  currentYaw: number;
  speedScale: number;
  obstacleDetected: string | null;
  targetCoord: AutonomousTargetCoord | null;
  startedAt: number | null;
}

export interface LocalBlockProbe {
  id: number;
  name?: string;
  solid: boolean;
  liquid: boolean;
  hazard: boolean;
}

export interface AutonomousGameBindings {
  getPlayerState: () => {
    position: { x: number; y: number; z: number };
    camera: { yawDeg: number; pitchDeg: number };
    isAlive: boolean;
    dimension: string;
    health?: number;
    movement?: {
      isGrounded?: boolean;
      isInWater?: boolean;
      isFlying?: boolean;
    };
  } | null;
  setMoveVector: (x: number, y: number) => void;
  setLookOffset: (dx: number, dy: number) => void;
  setJumping: (jumping: boolean) => void;
  isPlaying: () => boolean;
  // Optional 2.5 world sensors (used when running inside full engine)
  getBlockAt?: (x: number, y: number, z: number) => LocalBlockProbe | null;
}

type StatusListener = (status: AutonomousAgentStatus) => void;

type ProbeVerdict =
  | { kind: "clear" }
  | { kind: "step_up"; label: string }
  | { kind: "wall"; label: string }
  | { kind: "hazard"; label: string }
  | { kind: "dropoff"; label: string }
  | { kind: "water"; label: string };

const LOOK_SPEED = 0.004;

function normalizeDeg(deg: number): number {
  let d = ((deg % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return d;
}

class AutonomousAgentController {
  private active = false;
  private paused = false;
  private state: AutonomousState = "IDLE";
  private stepsTaken = 0;
  private stuckCount = 0;
  private recoveryCount = 0;
  private consecutiveExploreSteps = 0;
  private lastAction = "Inactivo";
  private lastYaw = 0;
  private speedScale = 0.92;
  private obstacleDetected: string | null = null;
  private targetCoord: AutonomousTargetCoord | null = null;
  private startedAt: number | null = null;
  private bindings: AutonomousGameBindings | null = null;

  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private subStepTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<StatusListener>();

  // Anti-repetition memory (keeps last 6 quantized headings & last visited sectors)
  private lastTurnSign = 1;
  private recentHeadings: number[] = [];
  private blockedHeadingCooldownUntil = new Map<number, number>();
  private lastPosSnapshot: { x: number; y: number; z: number } | null = null;
  private lastDimension = "overworld";

  constructor() {
    autonomousCoordinator.registerLocalHooks({
      onPause: (reason) => this.pause(reason),
      onResume: () => this.resume(),
      onStop: (reason) => this.stop(reason),
      onStart: () => {
        if (this.bindings && !this.active) {
          return this.start(this.bindings);
        }
        return this.active;
      },
      onNavigationTarget: (target) => {
        this.targetCoord = target;
        if (this.active && !this.paused && target) {
          this.state = "NAVIGATING";
          this.lastAction = `Navegando a (${Math.round(target.x)}, ${Math.round(target.z)})`;
          this.notify();
        }
      },
    });
  }

  public subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getStatus(): AutonomousAgentStatus {
    return {
      active: this.active,
      paused: this.paused,
      state: this.state,
      stepsTaken: this.stepsTaken,
      stuckCount: this.stuckCount,
      recoveryCount: this.recoveryCount,
      lastAction: this.lastAction,
      currentYaw: this.lastYaw,
      speedScale: this.speedScale,
      obstacleDetected: this.obstacleDetected,
      targetCoord: this.targetCoord ? { ...this.targetCoord } : null,
      startedAt: this.startedAt,
    };
  }

  private syncCoordinator(snap?: { position: { x: number; y: number; z: number }; dimension: string } | null) {
    autonomousCoordinator.updateLocalSnapshot({
      active: this.active,
      paused: this.paused,
      state: this.state,
      stepsTaken: this.stepsTaken,
      stuckCount: this.stuckCount,
      recoveryCount: this.recoveryCount,
      lastAction: this.lastAction,
      currentYaw: this.lastYaw,
      speedScale: this.speedScale,
      startedAt: this.startedAt,
      position: snap?.position || this.lastPosSnapshot,
      dimension: snap?.dimension || this.lastDimension,
      obstacleDetected: this.obstacleDetected,
    });
  }

  private notify(snap?: { position: { x: number; y: number; z: number }; dimension: string } | null) {
    this.syncCoordinator(snap);
    const status = this.getStatus();
    for (const l of this.listeners) {
      try {
        l(status);
      } catch {}
    }
  }

  public start(bindings: AutonomousGameBindings): boolean {
    if (!bindings.isPlaying()) return false;
    const initial = bindings.getPlayerState();
    if (!initial || !initial.isAlive) return false;

    this.bindings = bindings;
    if (this.active && this.paused) {
      return this.resume();
    }
    if (this.active) return false;

    this.active = true;
    this.paused = false;
    this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
    this.stepsTaken = 0;
    this.stuckCount = 0;
    this.recoveryCount = 0;
    this.consecutiveExploreSteps = 0;
    this.startedAt = Date.now();
    this.lastYaw = initial.camera.yawDeg;
    this.lastPosSnapshot = { ...initial.position };
    this.lastDimension = initial.dimension || "overworld";
    this.obstacleDetected = null;
    this.speedScale = autonomousMemory.getSnapshot().behaviorPreferences.speedScale || 0.92;
    this.lastAction = "Autonomía Local 2.5 iniciada";

    autonomousCoordinator.startSession("local");
    this.notify(initial);
    this.scheduleNext(260);
    return true;
  }

  public pause(reason = "Pausado por el usuario"): void {
    if (!this.active && this.state === "IDLE") return;
    if (this.paused) return;

    this.paused = true;
    this.clearAllTimers();
    this.releaseMotors();
    this.state = "PAUSED";
    this.lastAction = reason;
    this.notify();
  }

  public resume(): boolean {
    if (!this.active || !this.bindings) return false;
    if (!this.bindings.isPlaying()) return false;
    const snap = this.bindings.getPlayerState();
    if (!snap || !snap.isAlive) return false;

    this.paused = false;
    this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
    this.lastYaw = snap.camera.yawDeg;
    this.lastAction = "Reanudando Autonomía Local 2.5";
    this.notify(snap);
    this.scheduleNext(240);
    return true;
  }

  public stop(reason = "Detenido por el usuario"): void {
    if (!this.active && this.state === "IDLE" && !this.paused) return;

    this.active = false;
    this.paused = false;
    this.clearAllTimers();
    this.releaseMotors();

    this.state = "IDLE";
    this.obstacleDetected = null;
    this.lastAction = reason;
    this.notify();
  }

  public notifyManualInput(): void {
    if (this.active && !this.paused) {
      autonomousCoordinator.notifyManualInput();
      this.pause("Pausado: control manual activo");
    }
  }

  public setNavigationTarget(target: AutonomousTargetCoord | null): void {
    this.targetCoord = target;
    if (this.active && !this.paused && target) {
      this.state = "NAVIGATING";
      this.lastAction = `Rumbo a (${Math.round(target.x)}, ${Math.round(target.z)})`;
      this.notify();
    }
  }

  private releaseMotors() {
    if (this.bindings) {
      try {
        this.bindings.setMoveVector(0, 0);
        this.bindings.setJumping(false);
      } catch {}
    }
    autonomousCoordinator.releaseMovementLease("local_agent");
  }

  private clearAllTimers() {
    if (this.stepTimer) {
      clearTimeout(this.stepTimer);
      this.stepTimer = null;
    }
    if (this.subStepTimer) {
      clearTimeout(this.subStepTimer);
      this.subStepTimer = null;
    }
  }

  private scheduleNext(delayMs: number) {
    if (!this.active || this.paused) return;
    this.clearAllTimers();
    this.stepTimer = setTimeout(() => {
      this.stepTimer = null;
      this.tick();
    }, Math.max(50, delayMs));
  }

  private applyYawTurn(yawDeltaDeg: number) {
    if (!this.bindings) return;
    const bounded = Math.max(-135, Math.min(135, yawDeltaDeg));
    const yawDeltaRad = (bounded * Math.PI) / 180;
    this.bindings.setLookOffset(yawDeltaRad / LOOK_SPEED, 0);
  }

  private probeDirection(
    pos: { x: number; y: number; z: number },
    yawDeg: number,
    distAhead = 1.25
  ): ProbeVerdict {
    if (!this.bindings?.getBlockAt) {
      return { kind: "clear" };
    }
    const yawRad = (yawDeg * Math.PI) / 180;
    // Engine forward vector is (-sin(yaw), -cos(yaw))
    const fwdX = -Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);
    const tx = Math.round(pos.x + fwdX * distAhead);
    const tz = Math.round(pos.z + fwdZ * distAhead);
    // Player pos.y is eye height (~feet + 1.5), so feet are near Math.round(pos.y - 1.45)
    const feetY = Math.round(pos.y - 1.45);

    const floorBelow = this.bindings.getBlockAt(tx, feetY - 1, tz);
    const deepFloor = this.bindings.getBlockAt(tx, feetY - 2, tz);
    const deepFloor3 = this.bindings.getBlockAt(tx, feetY - 3, tz);
    const atFeet = this.bindings.getBlockAt(tx, feetY, tz);
    const atBody = this.bindings.getBlockAt(tx, feetY + 1, tz);
    const atHead = this.bindings.getBlockAt(tx, feetY + 2, tz);

    if (atFeet?.hazard || floorBelow?.hazard || deepFloor?.hazard || atBody?.hazard) {
      return { kind: "hazard", label: atFeet?.name || floorBelow?.name || "Peligro térmico/bloque" };
    }
    const prefs = autonomousMemory.getSnapshot().behaviorPreferences;
    if (prefs.avoidWater && (atFeet?.liquid || floorBelow?.liquid)) {
      return { kind: "water", label: floorBelow?.name || "Agua" };
    }

    if (atFeet?.solid) {
      // Check if 1-block climbable ledge
      if (!atBody?.solid && !atHead?.solid) {
        return { kind: "step_up", label: `Escalón (${atFeet.name || "bloque"})` };
      }
      return { kind: "wall", label: `Muro (${atBody?.name || atFeet.name || "sólido"})` };
    }

    if (atBody?.solid) {
      return { kind: "wall", label: `Obstáculo alto (${atBody.name || "sólido"})` };
    }

    // Check drop-off >= 3 blocks deep
    if (floorBelow && !floorBelow.solid && deepFloor && !deepFloor.solid && deepFloor3 && !deepFloor3.solid) {
      return { kind: "dropoff", label: "Desnivel profundo (>=3b)" };
    }

    return { kind: "clear" };
  }

  private pickBestClearAngle(pos: { x: number; y: number; z: number }, currentYawDeg: number, dimension: string): number {
    const candidateOffsets = [45, -45, 90, -90, 125, -125, 160];
    const now = Date.now();
    let bestOffset = this.lastTurnSign * 65;
    let bestScore = -999;

    for (const off of candidateOffsets) {
      const candidateYaw = ((currentYawDeg + off) % 360 + 360) % 360;
      const bucket = Math.round(candidateYaw / 45) % 8;
      const cooldownUntil = this.blockedHeadingCooldownUntil.get(bucket) || 0;

      const probe = this.probeDirection(pos, candidateYaw, 1.35);
      let score = 0;
      if (probe.kind === "clear") score += 40;
      else if (probe.kind === "step_up") score += 22;
      else if (probe.kind === "water") score -= 25;
      else if (probe.kind === "dropoff") score -= 35;
      else if (probe.kind === "wall") score -= 45;
      else if (probe.kind === "hazard") score -= 90;

      if (cooldownUntil > now) score -= 30;
      if (this.recentHeadings.includes(bucket)) score -= 8;

      const yawRad = (candidateYaw * Math.PI) / 180;
      const checkPt = { x: pos.x - Math.sin(yawRad) * 5, z: pos.z - Math.cos(yawRad) * 5 };
      if (autonomousMemory.isPositionNearDanger(checkPt, dimension)) score -= 60;
      if (autonomousMemory.hasVisitedAreaRecently(checkPt, dimension, 6, 20000)) score -= 10;

      // Slight jitter to keep natural variation when scores tie
      score += Math.random() * 4;
      if (score > bestScore) {
        bestScore = score;
        bestOffset = off;
      }
    }

    this.lastTurnSign = bestOffset >= 0 ? 1 : -1;
    return bestOffset;
  }

  private markHeadingBlocked(yawDeg: number) {
    const bucket = Math.round((((yawDeg % 360) + 360) % 360) / 45) % 8;
    this.blockedHeadingCooldownUntil.set(bucket, Date.now() + 9000);
  }

  private recordHeading(yawDeg: number) {
    const bucket = Math.round((((yawDeg % 360) + 360) % 360) / 45) % 8;
    this.recentHeadings.push(bucket);
    if (this.recentHeadings.length > 6) this.recentHeadings.shift();
  }

  private tick() {
    if (!this.active || this.paused || !this.bindings) return;

    if (!this.bindings.isPlaying()) {
      this.stop("Sesión de juego pausada o terminada");
      return;
    }

    const snap = this.bindings.getPlayerState();
    if (!snap || !snap.isAlive) {
      this.stop("Jugador no disponible o caído");
      return;
    }

    this.lastYaw = snap.camera.yawDeg;
    this.lastPosSnapshot = { ...snap.position };
    this.lastDimension = snap.dimension || "overworld";

    if (!autonomousCoordinator.canLocalAgentAct()) {
      this.releaseMotors();
      this.lastAction = "Esperando autorización del coordinador";
      this.notify(snap);
      this.scheduleNext(320);
      return;
    }

    // Check low HP survival priority
    if (typeof snap.health === "number" && snap.health <= 6) {
      this.speedScale = 0.65;
      autonomousCoordinator.recordDecision("local", "survival_danger", "cautious_move", "Salud baja: reduciendo velocidad");
    }

    // Check active target navigation from Coordinator
    const activeTask = autonomousCoordinator.getActiveTask();
    if (activeTask && activeTask.type === "navigate" && activeTask.target) {
      this.targetCoord = activeTask.target;
    }

    switch (this.state) {
      case "PAUSED":
        return;

      case "NAVIGATING":
        this.handleNavigatingState(snap);
        break;

      case "IDLE":
        this.handleIdleState(snap);
        break;

      case "EXPLORING":
        this.executeDirectionalStep(snap, "forward");
        break;

      case "CLIMBING":
        this.handleClimbingState(snap);
        break;

      case "AVOIDING":
        this.handleAvoidingState(snap);
        break;

      case "TURNING":
        this.handleTurningState(snap);
        break;

      case "STUCK":
        this.state = "RECOVERING";
        this.lastAction = "Ejecutando maniobra de desatasco 2.5";
        this.notify(snap);
        this.scheduleNext(160);
        break;

      case "RECOVERING":
        this.handleRecoveringState(snap);
        break;

      default:
        this.state = "IDLE";
        this.scheduleNext(350);
        break;
    }
  }

  private handleIdleState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (this.targetCoord) {
      this.state = "NAVIGATING";
      this.scheduleNext(120);
      return;
    }

    // Probe ahead before moving
    const probe = this.probeDirection(snap.position, snap.camera.yawDeg, 1.3);
    if (probe.kind === "hazard" || probe.kind === "dropoff" || probe.kind === "water") {
      this.obstacleDetected = probe.label;
      this.state = "AVOIDING";
      this.lastAction = `Evitando ${probe.label}`;
      if (probe.kind === "hazard" || probe.kind === "dropoff") {
        autonomousMemory.recordDangerZone(
          probe.label,
          snap.position,
          probe.kind === "hazard" ? "high" : "medium",
          snap.dimension
        );
      }
      this.notify(snap);
      this.scheduleNext(150);
      return;
    }

    if (probe.kind === "step_up") {
      this.obstacleDetected = probe.label;
      this.state = "CLIMBING";
      this.lastAction = `Subiendo ${probe.label}`;
      this.notify(snap);
      this.scheduleNext(120);
      return;
    }

    if (probe.kind === "wall") {
      this.obstacleDetected = probe.label;
      this.markHeadingBlocked(snap.camera.yawDeg);
      this.state = "TURNING";
      this.lastAction = `Camino bloqueado (${probe.label}), buscando salida`;
      this.notify(snap);
      this.scheduleNext(160);
      return;
    }

    this.obstacleDetected = null;
    if (this.consecutiveExploreSteps >= 4 || Math.random() < 0.22) {
      this.state = "TURNING";
      this.lastAction = "Ajustando rumbo de exploración";
      this.notify(snap);
      this.scheduleNext(180);
    } else {
      this.state = "EXPLORING";
      this.executeDirectionalStep(snap, "forward");
    }
  }

  private handleNavigatingState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (!this.targetCoord) {
      this.state = "IDLE";
      this.scheduleNext(200);
      return;
    }
    const dx = this.targetCoord.x - snap.position.x;
    const dz = this.targetCoord.z - snap.position.z;
    const dist = Math.hypot(dx, dz);
    const tol = Math.max(1.2, this.targetCoord.tolerance ?? 2.2);

    if (dist <= tol) {
      const doneLabel = `Llegó a destino (${Math.round(this.targetCoord.x)}, ${Math.round(this.targetCoord.z)})`;
      this.targetCoord = null;
      this.state = "IDLE";
      this.lastAction = doneLabel;
      autonomousCoordinator.completeActiveTask(doneLabel);
      this.notify(snap);
      this.scheduleNext(300);
      return;
    }

    // Align camera toward target
    const desiredYawDeg = (Math.atan2(-dx, -dz) * 180) / Math.PI;
    const yawTurn = normalizeDeg(snap.camera.yawDeg - desiredYawDeg);
    if (Math.abs(yawTurn) > 12) {
      const stepTurn = Math.max(-75, Math.min(75, yawTurn));
      this.applyYawTurn(stepTurn);
      this.lastAction = `Alineando hacia objetivo (${dist.toFixed(1)}b)`;
      this.notify(snap);
      this.scheduleNext(180);
      return;
    }

    // Probe obstacle along navigation heading
    const probe = this.probeDirection(snap.position, snap.camera.yawDeg, 1.3);
    if (probe.kind === "step_up") {
      this.obstacleDetected = probe.label;
      this.handleClimbingState(snap);
      return;
    }
    if (probe.kind === "hazard" || probe.kind === "dropoff" || probe.kind === "wall") {
      this.obstacleDetected = probe.label;
      // Strafe or turn slightly to flank obstacle without losing target
      const bestOff = this.pickBestClearAngle(snap.position, snap.camera.yawDeg, snap.dimension);
      this.applyYawTurn(Math.max(-65, Math.min(65, bestOff)));
      this.lastAction = `Rodeando ${probe.label} hacia objetivo`;
      this.notify(snap);
      this.executeDirectionalStep(snap, bestOff >= 0 ? "right" : "left", 420);
      return;
    }

    const stepMs = Math.max(280, Math.min(820, Math.round((dist / 5.5) * 1000)));
    this.speedScale = dist < 3.5 ? 0.65 : 0.95;
    this.executeDirectionalStep(snap, "forward", stepMs);
  }

  private executeDirectionalStep(
    snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>,
    direction: "forward" | "backward" | "left" | "right",
    requestedDurationMs = 720
  ) {
    if (!this.bindings || !this.active || this.paused) return;
    if (!autonomousCoordinator.acquireMovementLease("local_agent", requestedDurationMs + 500)) {
      this.state = "PAUSED";
      this.scheduleNext(300);
      return;
    }

    const startX = snap.position.x;
    const startY = snap.position.y;
    const startZ = snap.position.z;
    const durationMs = Math.max(220, Math.min(950, requestedDurationMs));

    const speed = Math.max(0.4, Math.min(1.0, this.speedScale));
    let vx = 0;
    let vy = 0;
    if (direction === "forward") vy = speed;
    else if (direction === "backward") vy = -speed;
    else if (direction === "left") vx = -speed;
    else if (direction === "right") vx = speed;

    this.bindings.setMoveVector(vx, vy);
    this.recordHeading(snap.camera.yawDeg);
    this.lastAction =
      direction === "forward"
        ? `Avanzando (${Math.round(speed * 100)}%)`
        : `Moviendo (${direction})`;
    this.notify(snap);

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || this.paused || !this.bindings) {
        this.releaseMotors();
        return;
      }

      this.bindings.setMoveVector(0, 0);
      autonomousCoordinator.releaseMovementLease("local_agent");

      const endSnap = this.bindings.getPlayerState();
      const endX = endSnap?.position.x ?? startX;
      const endY = endSnap?.position.y ?? startY;
      const endZ = endSnap?.position.z ?? startZ;
      const dist = Math.hypot(endX - startX, endZ - startZ);
      const dy = endY - startY;

      // Real position delta verification
      if (dist < 0.14 && Math.abs(dy) < 0.25) {
        this.stuckCount += 1;
        this.consecutiveExploreSteps = 0;
        this.markHeadingBlocked(endSnap?.camera.yawDeg ?? snap.camera.yawDeg);
        if (this.stuckCount >= 2) {
          this.state = "STUCK";
          this.lastAction = `Atasco real detectado (${dist.toFixed(2)}b)`;
          autonomousCoordinator.recordDecision(
            "local",
            "stuck_recovery",
            "stuck_detected",
            `Sin desplazamiento real (${dist.toFixed(2)}b)`
          );
        } else {
          this.state = "CLIMBING";
          this.lastAction = "Obstáculo detectado, probando salto";
        }
      } else {
        this.stuckCount = 0;
        this.stepsTaken += 1;
        this.consecutiveExploreSteps += 1;
        this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
        this.lastAction = `Avance real +${dist.toFixed(2)}b${Math.abs(dy) > 0.35 ? ` ΔY:${dy.toFixed(1)}` : ""} (#${this.stepsTaken})`;
        autonomousCoordinator.recordDecision(
          "local",
          this.targetCoord ? "task_execution" : "autonomous_exploration",
          "step_ok",
          this.lastAction
        );
      }

      this.notify(endSnap);
      this.scheduleNext(260);
    }, durationMs);
  }

  private handleClimbingState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (!this.bindings || !this.active || this.paused) return;
    if (!autonomousCoordinator.acquireMovementLease("local_agent", 1000)) return;

    const startX = snap.position.x;
    const startY = snap.position.y;
    const startZ = snap.position.z;

    this.bindings.setMoveVector(0, Math.max(0.75, this.speedScale));
    this.bindings.setJumping(true);
    this.lastAction = "Salto inteligente sobre desnivel";
    this.notify(snap);

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || this.paused || !this.bindings) {
        this.releaseMotors();
        return;
      }
      this.bindings.setJumping(false);
      this.bindings.setMoveVector(0, 0);
      autonomousCoordinator.releaseMovementLease("local_agent");

      const endSnap = this.bindings.getPlayerState();
      const moved = endSnap
        ? Math.hypot(endSnap.position.x - startX, endSnap.position.z - startZ)
        : 0;
      const climbed = endSnap ? endSnap.position.y - startY : 0;

      if (moved > 0.25 || climbed > 0.4) {
        this.stuckCount = 0;
        this.stepsTaken += 1;
        this.obstacleDetected = null;
        autonomousMemory.recordWorkingSolution("1_block_step_ahead", "jump_forward_step");
        this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
        this.lastAction = `Escalón superado (+${moved.toFixed(2)}b)`;
      } else {
        this.stuckCount += 1;
        this.state = this.stuckCount >= 2 ? "RECOVERING" : "TURNING";
        this.lastAction = "Salto insuficiente, girando hacia ruta libre";
      }

      this.notify(endSnap);
      this.scheduleNext(280);
    }, 520);
  }

  private handleAvoidingState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (!this.bindings || !this.active || this.paused) return;
    if (!autonomousCoordinator.acquireMovementLease("local_agent", 900)) return;

    // Back off briefly from danger/dropoff then pivot to clearest direction
    this.speedScale = 0.65;
    this.bindings.setMoveVector(0, -0.7);
    this.lastAction = `Retrocediendo de ${this.obstacleDetected || "riesgo"}`;
    this.notify(snap);

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || this.paused || !this.bindings) {
        this.releaseMotors();
        return;
      }
      this.bindings.setMoveVector(0, 0);
      autonomousCoordinator.releaseMovementLease("local_agent");

      const endSnap = this.bindings.getPlayerState() || snap;
      const bestAngle = this.pickBestClearAngle(endSnap.position, endSnap.camera.yawDeg, endSnap.dimension);
      this.applyYawTurn(bestAngle);
      this.recoveryCount += 1;
      autonomousCoordinator.recordRecovery(`Evasión de ${this.obstacleDetected || "riesgo"} (${bestAngle}°)`);
      this.obstacleDetected = null;
      this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
      this.speedScale = 0.88;
      this.lastAction = `Ruta segura elegida (${bestAngle > 0 ? "+" : ""}${bestAngle}°)`;
      this.notify(endSnap);
      this.scheduleNext(300);
    }, 360);
  }

  private handleTurningState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (!this.bindings || !this.active || this.paused) return;

    const angleDeg = this.pickBestClearAngle(snap.position, snap.camera.yawDeg, snap.dimension);
    this.applyYawTurn(angleDeg);
    this.consecutiveExploreSteps = 0;
    this.obstacleDetected = null;
    this.state = "IDLE";
    this.lastAction = `Giro inteligente ${angleDeg > 0 ? "+" : ""}${angleDeg}°`;
    this.notify(snap);
    this.scheduleNext(300);
  }

  private handleRecoveringState(snap: NonNullable<ReturnType<AutonomousGameBindings["getPlayerState"]>>) {
    if (!this.bindings || !this.active || this.paused) return;
    if (!autonomousCoordinator.acquireMovementLease("local_agent", 1200)) return;

    this.recoveryCount += 1;
    // Phase 1: Strafe + jump attempt; Phase 2+: Back up and wide escape turn
    if (this.stuckCount <= 1) {
      const strafeDir = this.lastTurnSign > 0 ? 0.75 : -0.75;
      this.bindings.setMoveVector(strafeDir, 0.7);
      this.bindings.setJumping(true);
      this.lastAction = "Desatasco: salto lateral";
      this.notify(snap);

      this.subStepTimer = setTimeout(() => {
        this.subStepTimer = null;
        if (!this.active || this.paused || !this.bindings) {
          this.releaseMotors();
          return;
        }
        this.bindings.setJumping(false);
        this.bindings.setMoveVector(0, 0);
        autonomousCoordinator.releaseMovementLease("local_agent");
        this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
        this.notify();
        this.scheduleNext(320);
      }, 480);
      return;
    }

    // Wide escape recovery
    this.bindings.setMoveVector(0, -0.8);
    this.lastAction = "Desatasco 2.5: retroceso y escape";
    this.notify(snap);

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || this.paused || !this.bindings) {
        this.releaseMotors();
        return;
      }
      this.bindings.setMoveVector(0, 0);
      autonomousCoordinator.releaseMovementLease("local_agent");

      const afterSnap = this.bindings.getPlayerState() || snap;
      const escapeAngle = this.pickBestClearAngle(afterSnap.position, afterSnap.camera.yawDeg, afterSnap.dimension);
      const wideAngle = Math.abs(escapeAngle) < 85 ? (escapeAngle >= 0 ? 105 : -105) : escapeAngle;
      this.applyYawTurn(wideAngle);

      this.stuckCount = 0;
      this.consecutiveExploreSteps = 0;
      this.obstacleDetected = null;
      autonomousCoordinator.recordRecovery(`Desatasco amplio ${wideAngle}°`);
      autonomousMemory.recordWorkingSolution("wall_blocked_ahead", `escape_turn_${wideAngle}`);

      if (this.targetCoord && this.recoveryCount % 3 === 0) {
        autonomousCoordinator.failActiveTask("Ruta bloqueada repetidamente hacia el objetivo");
      }

      this.state = this.targetCoord ? "NAVIGATING" : "IDLE";
      this.lastAction = `Escape completado (${wideAngle > 0 ? "+" : ""}${wideAngle}°)`;
      this.notify(afterSnap);
      this.scheduleNext(360);
    }, 440);
  }
}

export const autonomousAgent = new AutonomousAgentController();
