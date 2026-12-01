import crypto from "crypto";
import type { Response } from "express";
import { mcpSessionMemory } from "./mcpSessionMemory";

export type McpGameCommandAction =
  | "get_player_state"
  | "move_player"
  | "look_around"
  | "attack"
  | "place_block"
  | "interact"
  | "observe_environment"
  | "get_inventory"
  | "select_item"
  | "get_nearby_entities"
  | "get_block_at"
  | "break_block"
  | "get_survival_status"
  | "craft_item";

export interface McpGameBridgeResult {
  ok: boolean;
  data?: any;
  error?: string;
}

export interface BridgeWorldMetadata {
  worldId: string | null;
  worldName: string | null;
  dimension: string | null;
  gameMode: string | null;
  isPlaying: boolean;
}

interface ActiveGameClient {
  clientId: string;
  res: Response;
  keepAliveTimer: ReturnType<typeof setInterval>;
  connectedAt: number;
  worldMeta: BridgeWorldMetadata;
}

interface PendingCommand {
  requestId: string;
  clientId: string;
  action: McpGameCommandAction;
  resolve: (result: McpGameBridgeResult) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

let activeClient: ActiveGameClient | null = null;
const pendingCommands = new Map<string, PendingCommand>();
let lastCommandAt: number | null = null;
let lastSuccessfulCommandAt: number | null = null;

export function hasActiveBridgeClient(): boolean {
  return activeClient !== null && !activeClient.res.writableEnded;
}

export function getBridgeStatus(): {
  connected: boolean;
  disconnected: boolean;
  sseStatus: "open" | "disconnected";
  clientId: string | null;
  connectedAt: number | null;
  pendingCount: number;
  lastCommandAt: number | null;
  lastSuccessfulCommandAt: number | null;
  worldLoaded: boolean;
  isPlaying: boolean;
  world: BridgeWorldMetadata | null;
} {
  const connected = hasActiveBridgeClient();
  const world = connected && activeClient ? activeClient.worldMeta : null;
  return {
    connected,
    disconnected: !connected,
    sseStatus: connected ? "open" : "disconnected",
    clientId: connected && activeClient ? activeClient.clientId : null,
    connectedAt: connected && activeClient ? activeClient.connectedAt : null,
    pendingCount: pendingCommands.size,
    lastCommandAt,
    lastSuccessfulCommandAt,
    worldLoaded: Boolean(connected && world?.worldId),
    isPlaying: Boolean(connected && world?.isPlaying),
    world,
  };
}

function rejectPendingForClient(clientId: string, reason: string) {
  for (const [reqId, pending] of pendingCommands.entries()) {
    if (pending.clientId === clientId) {
      clearTimeout(pending.timeoutId);
      pendingCommands.delete(reqId);
      pending.resolve({ ok: false, error: reason });
    }
  }
}

export function registerGameBridgeClient(
  clientId: string,
  res: Response,
  worldMeta?: Partial<BridgeWorldMetadata>
): () => void {
  const cleanId = String(clientId || "").trim().slice(0, 80) || crypto.randomUUID();
  const cleanWorld: BridgeWorldMetadata = {
    worldId: worldMeta?.worldId ? String(worldMeta.worldId).slice(0, 80) : null,
    worldName: worldMeta?.worldName ? String(worldMeta.worldName).slice(0, 80) : null,
    dimension: worldMeta?.dimension ? String(worldMeta.dimension).slice(0, 32) : null,
    gameMode: worldMeta?.gameMode ? String(worldMeta.gameMode).slice(0, 32) : null,
    isPlaying: Boolean(worldMeta?.isPlaying ?? worldMeta?.worldId),
  };

  // Enforce single active game client at a time to prevent split/duplicate game commands
  if (activeClient) {
    const prev = activeClient;
    activeClient = null;
    clearInterval(prev.keepAliveTimer);
    rejectPendingForClient(prev.clientId, "Replaced by a newer active game session");
    try {
      if (!prev.res.writableEnded) {
        prev.res.end();
      }
    } catch {}
  }

  // Reset session memory when a new client or world connects
  mcpSessionMemory.ensureSession(cleanId, cleanWorld.worldId);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const keepAliveTimer = setInterval(() => {
    if (res.writableEnded) return;
    try {
      res.write(`: keep-alive\n\n`);
    } catch {}
  }, 20000);

  activeClient = {
    clientId: cleanId,
    res,
    keepAliveTimer,
    connectedAt: Date.now(),
    worldMeta: cleanWorld,
  };

  try {
    res.write(`event: connected\ndata: ${JSON.stringify({ clientId: cleanId })}\n\n`);
  } catch {}

  return () => {
    clearInterval(keepAliveTimer);
    if (activeClient && activeClient.res === res) {
      activeClient = null;
      rejectPendingForClient(cleanId, "Game session disconnected");
      mcpSessionMemory.reset();
    }
  };
}

function recordMemoryFromBridgeResult(action: McpGameCommandAction, result: McpGameBridgeResult) {
  const data = result.data;
  if (result.ok && data && typeof data === "object") {
    if (data.position && typeof data.position.x === "number") {
      mcpSessionMemory.recordPosition(data.position, data.dimension || "overworld");
    } else if (data.endPos && typeof data.endPos.x === "number") {
      mcpSessionMemory.recordPosition(data.endPos, data.dimension || "overworld");
    } else if (data.playerPosition && typeof data.playerPosition.x === "number") {
      mcpSessionMemory.recordPosition(data.playerPosition, data.dimension || "overworld");
    }

    if (action === "observe_environment") {
      if (Array.isArray(data.resourcesAndNotableBlocks)) {
        mcpSessionMemory.recordObservedResources(data.resourcesAndNotableBlocks);
      }
      if (Array.isArray(data.obstacles)) {
        for (const obs of data.obstacles.slice(0, 4)) {
          if (obs?.position) {
            mcpSessionMemory.recordObstacle(String(obs.name || "Obstacle"), obs.position);
          }
        }
      }
    }
  }

  // Record action summary for gameplay actions and failures
  const trackedActions = new Set<McpGameCommandAction>([
    "move_player",
    "look_around",
    "attack",
    "place_block",
    "interact",
    "select_item",
    "break_block",
    "craft_item",
    "observe_environment",
  ]);
  if (!result.ok || trackedActions.has(action)) {
    const summary = result.ok
      ? String(data?.message || data?.direction || data?.recipeId || data?.selectedItem?.name || "ok")
      : String(result.error || "failed");
    mcpSessionMemory.recordAction(action, result.ok, summary);
  }
}

export function submitGameBridgeResult(
  requestId: string,
  clientId: string,
  result: McpGameBridgeResult
): boolean {
  const pending = pendingCommands.get(requestId);
  if (!pending) return false;
  if (pending.clientId !== clientId) return false;

  clearTimeout(pending.timeoutId);
  pendingCommands.delete(requestId);
  if (result.ok) {
    lastSuccessfulCommandAt = Date.now();
  }
  recordMemoryFromBridgeResult(pending.action, result);
  pending.resolve(result);
  return true;
}

export function dispatchGameCommand(
  action: McpGameCommandAction,
  params: Record<string, any> = {},
  timeoutMs = 6000
): Promise<McpGameBridgeResult> {
  if (!activeClient || activeClient.res.writableEnded) {
    return Promise.resolve({
      ok: false,
      error: "No active game session connected. Open the game and enter a world first.",
    });
  }

  const client = activeClient;
  const requestId = crypto.randomUUID();
  const safeTimeout = Math.max(1000, Math.min(10000, timeoutMs));
  lastCommandAt = Date.now();

  return new Promise((resolve) => {
    const timeoutId = setTimeout(() => {
      pendingCommands.delete(requestId);
      const timeoutRes = {
        ok: false,
        error: `Timed out waiting for game engine response for "${action}"`,
      };
      mcpSessionMemory.recordAction(action, false, timeoutRes.error);
      resolve(timeoutRes);
    }, safeTimeout);

    pendingCommands.set(requestId, {
      requestId,
      clientId: client.clientId,
      action,
      resolve,
      timeoutId,
    });

    try {
      const payload = JSON.stringify({ requestId, action, params });
      client.res.write(`event: command\ndata: ${payload}\n\n`);
    } catch (err) {
      clearTimeout(timeoutId);
      pendingCommands.delete(requestId);
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : "Failed to send command to game client",
      });
    }
  });
}
