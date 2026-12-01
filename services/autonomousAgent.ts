// Lightweight, local autonomous AI agent for Infdev Mobile (Experimental v0.1)
// Operates via local game engine state machine without external API dependencies.

export type AutonomousState = "IDLE" | "EXPLORING" | "TURNING" | "STUCK" | "RECOVERING";

export interface AutonomousAgentStatus {
  active: boolean;
  state: AutonomousState;
  stepsTaken: number;
  stuckCount: number;
  lastAction: string;
  currentYaw: number;
  startedAt: number | null;
}

export interface AutonomousGameBindings {
  getPlayerState: () => {
    position: { x: number; y: number; z: number };
    camera: { yawDeg: number; pitchDeg: number };
    isAlive: boolean;
    dimension: string;
  } | null;
  setMoveVector: (x: number, y: number) => void;
  setLookOffset: (dx: number, dy: number) => void;
  setJumping: (jumping: boolean) => void;
  isPlaying: () => boolean;
}

type StatusListener = (status: AutonomousAgentStatus) => void;

class AutonomousAgentController {
  private active = false;
  private state: AutonomousState = "IDLE";
  private stepsTaken = 0;
  private stuckCount = 0;
  private consecutiveExploreSteps = 0;
  private lastAction = "Inactivo";
  private lastYaw = 0;
  private startedAt: number | null = null;
  private bindings: AutonomousGameBindings | null = null;

  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private subStepTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<StatusListener>();

  // Turn memory to avoid oscillating back and forth infinitely
  private lastTurnSign = 1;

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
      state: this.state,
      stepsTaken: this.stepsTaken,
      stuckCount: this.stuckCount,
      lastAction: this.lastAction,
      currentYaw: this.lastYaw,
      startedAt: this.startedAt,
    };
  }

  private notify() {
    const status = this.getStatus();
    for (const l of this.listeners) {
      try {
        l(status);
      } catch {}
    }
  }

  public start(bindings: AutonomousGameBindings): boolean {
    if (this.active) return false;
    if (!bindings.isPlaying()) return false;

    const initial = bindings.getPlayerState();
    if (!initial || !initial.isAlive) return false;

    this.active = true;
    this.bindings = bindings;
    this.state = "IDLE";
    this.stepsTaken = 0;
    this.stuckCount = 0;
    this.consecutiveExploreSteps = 0;
    this.startedAt = Date.now();
    this.lastYaw = initial.camera.yawDeg;
    this.lastAction = "Iniciado en espera";
    this.notify();

    // Schedule initial decision
    this.scheduleNext(400);
    return true;
  }

  public stop(reason = "Detenido por el usuario"): void {
    if (!this.active && this.state === "IDLE") return;

    this.active = false;
    this.clearAllTimers();

    if (this.bindings) {
      try {
        this.bindings.setMoveVector(0, 0);
        this.bindings.setJumping(false);
      } catch {}
    }
    this.bindings = null;

    this.state = "IDLE";
    this.lastAction = reason;
    this.notify();
  }

  public notifyManualInput(): void {
    // If the player touches controls, pause/cancel the autonomous agent immediately
    if (this.active) {
      this.stop("Interrumpido por control manual");
    }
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
    if (!this.active) return;
    this.clearAllTimers();
    this.stepTimer = setTimeout(() => {
      this.stepTimer = null;
      this.tick();
    }, Math.max(50, delayMs));
  }

  private tick() {
    if (!this.active || !this.bindings) return;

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

    switch (this.state) {
      case "IDLE":
        this.handleIdleState();
        break;

      case "EXPLORING":
        this.handleExploringState(snap);
        break;

      case "TURNING":
        this.handleTurningState();
        break;

      case "STUCK":
        this.handleStuckState();
        break;

      case "RECOVERING":
        this.handleRecoveringState();
        break;

      default:
        this.state = "IDLE";
        this.scheduleNext(500);
        break;
    }
  }

  private handleIdleState() {
    // Decide whether to turn or explore
    if (this.consecutiveExploreSteps >= 3 || Math.random() < 0.28) {
      this.state = "TURNING";
      this.lastAction = "Decidiendo giro de orientación";
      this.notify();
      this.scheduleNext(250);
    } else {
      this.state = "EXPLORING";
      this.lastAction = "Iniciando avance de exploración";
      this.notify();
      this.executeForwardStep();
    }
  }

  private executeForwardStep() {
    if (!this.bindings || !this.active) return;

    const startSnap = this.bindings.getPlayerState();
    if (!startSnap) {
      this.scheduleNext(500);
      return;
    }

    const startX = startSnap.position.x;
    const startZ = startSnap.position.z;
    const durationMs = 850;

    // Apply forward throttle
    this.bindings.setMoveVector(0, 1.0);
    this.lastAction = "Avanzando hacia adelante";
    this.notify();

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || !this.bindings) return;

      // Stop forward vector
      this.bindings.setMoveVector(0, 0);

      // Measure actual distance moved
      const endSnap = this.bindings.getPlayerState();
      const endX = endSnap?.position.x ?? startX;
      const endZ = endSnap?.position.z ?? startZ;
      const dist = Math.hypot(endX - startX, endZ - startZ);

      if (dist < 0.16) {
        // Did not advance significantly -> obstacle or stuck!
        this.stuckCount += 1;
        this.consecutiveExploreSteps = 0;
        if (this.stuckCount >= 2) {
          this.state = "STUCK";
          this.lastAction = `Bloqueado (${dist.toFixed(2)}b en ${durationMs}ms)`;
        } else {
          // First obstacle tap: try jumping over 1-block step
          this.state = "RECOVERING";
          this.lastAction = "Obstáculo menor, intentando salto";
        }
      } else {
        // Successful advance
        this.stuckCount = 0;
        this.stepsTaken += 1;
        this.consecutiveExploreSteps += 1;
        this.state = "IDLE";
        this.lastAction = `Avanzó +${dist.toFixed(2)}b (#${this.stepsTaken})`;
      }

      this.notify();
      this.scheduleNext(350);
    }, durationMs);
  }

  private handleExploringState(snap: { position: { x: number; y: number; z: number } }) {
    // If entered in EXPLORING state directly, trigger forward step
    this.executeForwardStep();
  }

  private handleTurningState() {
    if (!this.bindings || !this.active) return;

    // Choose turn angle: 35° to 75°
    // Alternate primary sign to avoid 360° spin in circles
    const sign = Math.random() < 0.7 ? this.lastTurnSign : -this.lastTurnSign;
    this.lastTurnSign = sign;
    const angleDeg = sign * (35 + Math.floor(Math.random() * 45));

    const lookSpeed = 0.004;
    const yawDeltaRad = (angleDeg * Math.PI) / 180;
    this.bindings.setLookOffset(yawDeltaRad / lookSpeed, 0);

    this.consecutiveExploreSteps = 0;
    this.state = "IDLE";
    this.lastAction = `Giro de ${angleDeg > 0 ? "+" : ""}${angleDeg}°`;
    this.notify();
    this.scheduleNext(400);
  }

  private handleStuckState() {
    this.state = "RECOVERING";
    this.lastAction = "Ejecutando maniobra de desatasco";
    this.notify();
    this.scheduleNext(200);
  }

  private handleRecoveringState() {
    if (!this.bindings || !this.active) return;

    // Phase 1: Try forward jump to climb 1-block ledge
    if (this.stuckCount === 1) {
      this.bindings.setMoveVector(0, 1.0);
      this.bindings.setJumping(true);
      this.lastAction = "Desatasco: Salto hacia adelante";
      this.notify();

      this.subStepTimer = setTimeout(() => {
        this.subStepTimer = null;
        if (!this.active || !this.bindings) return;
        this.bindings.setJumping(false);
        this.bindings.setMoveVector(0, 0);
        this.state = "IDLE";
        this.notify();
        this.scheduleNext(400);
      }, 550);
      return;
    }

    // Phase 2: If stuck count >= 2, back up slightly and turn wide (90° - 135°)
    this.bindings.setMoveVector(0, -0.85);
    this.lastAction = "Desatasco: Retroceso y giro de escape";
    this.notify();

    this.subStepTimer = setTimeout(() => {
      this.subStepTimer = null;
      if (!this.active || !this.bindings) return;

      this.bindings.setMoveVector(0, 0);

      // Wide turn away from obstacle (90° to 135°)
      const escapeSign = Math.random() < 0.5 ? 1 : -1;
      const escapeAngleDeg = escapeSign * (90 + Math.floor(Math.random() * 45));
      const lookSpeed = 0.004;
      const yawDeltaRad = (escapeAngleDeg * Math.PI) / 180;
      this.bindings.setLookOffset(yawDeltaRad / lookSpeed, 0);

      this.stuckCount = 0;
      this.consecutiveExploreSteps = 0;
      this.state = "IDLE";
      this.lastAction = `Escape a ${escapeAngleDeg > 0 ? "+" : ""}${escapeAngleDeg}°`;
      this.notify();
      this.scheduleNext(450);
    }, 450);
  }
}

export const autonomousAgent = new AutonomousAgentController();
