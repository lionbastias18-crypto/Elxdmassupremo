import crypto from "crypto";
import type { Response } from "express";
import { mcpSessionMemory } from "./mcpSessionMemory";
import { isSingleSessionLockEnabled, timingSafeEqualStrings } from "./serverSecurity";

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
  | "craft_item"
  | "control_autonomous_agent"
  | "get_autonomous_agent_status"
  | "pause_autonomous_agent"
  | "resume_autonomous_agent"
  | "stop_autonomous_agent"
  | "set_autonomous_agent_goal"
  | "get_autonomous_agent_tasks"
  | "get_autonomous_agent_memory"
  | "get_autonomous_agent_telemetry"
  | "get_autonomous_agent_decision"
  | "break_block_at"
  | "place_block_at"
  | "inspect_block"
  | "get_block_neighbors"
  | "break_blocks_area"
  | "place_blocks_sequence"
  | "mine_block_direction"
  | "get_reachable_positions"
  | "interact_with_block_at"
  | "verify_block_action"
  | "open_furnace"
  | "put_furnace_input"
  | "put_furnace_fuel"
  | "collect_furnace_output"
  | "get_furnace_status"
  | "cook_item"
  | "open_chest"
  | "close_chest"
  | "get_chest_contents"
  | "deposit_item"
  | "withdraw_item"
  | "transfer_items"
  | "find_nearby_chests"
  | "get_crafting_recipes"
  | "craft_from_inventory"
  | "organize_inventory"
  | "find_item_storage";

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
  bridgeToken: string;
  resumeToken: string;
  gameSessionId: string;
  res: Response;
  keepAliveTimer: ReturnType<typeof setInterval>;
  connectedAt: number;
  worldMeta: BridgeWorldMetadata;
}

interface PendingSseTicket {
  clientId: string;
  ticket: string;
  bridgeToken: string;
  resumeToken: string;
  gameSessionId: string;
  worldMeta: BridgeWorldMetadata;
  expiresAt: number;
}

interface PendingCommand {
  requestId: string;
  clientId: string;
  action: McpGameCommandAction;
  resolve: (result: McpGameBridgeResult) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

const SSE_TICKET_TTL_MS = 30_000;
const MAX_PENDING_TICKETS = 32;

let activeClient: ActiveGameClient | null = null;
const pendingCommands = new Map<string, PendingCommand>();
const pendingSseTickets = new Map<string, PendingSseTicket>();
let lastCommandAt: number | null = null;
let lastSuccessfulCommandAt: number | null = null;

export function hasActiveBridgeClient(): boolean {
  return activeClient !== null && !activeClient.res.writableEnded && !activeClient.res.destroyed;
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

function pruneExpiredTickets(now = Date.now()) {
  for (const [key, item] of pendingSseTickets.entries()) {
    if (item.expiresAt <= now) {
      pendingSseTickets.delete(key);
    }
  }
  while (pendingSseTickets.size >= MAX_PENDING_TICKETS) {
    const oldest = pendingSseTickets.keys().next().value;
    if (!oldest) break;
    pendingSseTickets.delete(oldest);
  }
}

export interface BridgePairingResult {
  ok: boolean;
  status?: number;
  error?: string;
  clientId?: string;
  sseTicket?: string;
  bridgeToken?: string;
  resumeToken?: string;
  expiresInMs?: number;
}

export function createBridgePairingSession(options: {
  gameSessionId: string;
  resumeToken?: string;
  overrideLock?: boolean;
  worldMeta?: Partial<BridgeWorldMetadata>;
}): BridgePairingResult {
  const now = Date.now();
  pruneExpiredTickets(now);

  const incomingResume = typeof options.resumeToken === "string" ? options.resumeToken.trim() : "";

  if (hasActiveBridgeClient() && activeClient) {
    const sameGameSession = activeClient.gameSessionId === options.gameSessionId;
    const sameResumeToken =
      Boolean(incomingResume) && timingSafeEqualStrings(incomingResume, activeClient.resumeToken);

    if (isSingleSessionLockEnabled() && !options.overrideLock && !sameGameSession && !sameResumeToken) {
      return {
        ok: false,
        status: 409,
        error: "Another active game session is already paired with the MCP bridge.",
      };
    }
  }

  const clientId = `bridge_${crypto.randomUUID()}`;
  const sseTicket = crypto.randomBytes(32).toString("hex");
  const bridgeToken = crypto.randomBytes(32).toString("hex");
  const resumeToken =
    incomingResume && incomingResume.length >= 24 && incomingResume.length <= 128
      ? incomingResume
      : crypto.randomBytes(24).toString("hex");

  const cleanWorld: BridgeWorldMetadata = {
    worldId: options.worldMeta?.worldId ? String(options.worldMeta.worldId).slice(0, 80) : null,
    worldName: options.worldMeta?.worldName ? String(options.worldMeta.worldName).slice(0, 80) : null,
    dimension: options.worldMeta?.dimension ? String(options.worldMeta.dimension).slice(0, 32) : null,
    gameMode: options.worldMeta?.gameMode ? String(options.worldMeta.gameMode).slice(0, 32) : null,
    isPlaying: Boolean(options.worldMeta?.isPlaying ?? options.worldMeta?.worldId),
  };

  pendingSseTickets.set(clientId, {
    clientId,
    ticket: sseTicket,
    bridgeToken,
    resumeToken,
    gameSessionId: options.gameSessionId,
    worldMeta: cleanWorld,
    expiresAt: now + SSE_TICKET_TTL_MS,
  });

  return {
    ok: true,
    clientId,
    sseTicket,
    bridgeToken,
    resumeToken,
    expiresInMs: SSE_TICKET_TTL_MS,
  };
}

export function consumeBridgeSseTicket(
  clientId: string,
  ticket: string
): Omit<PendingSseTicket, "ticket" | "expiresAt"> | null {
  pruneExpiredTickets();
  if (!clientId || !ticket) return null;
  const entry = pendingSseTickets.get(clientId);
  if (!entry) return null;
  // Single-use ticket: always delete upon lookup attempt
  pendingSseTickets.delete(clientId);
  if (Date.now() > entry.expiresAt) return null;
  if (!timingSafeEqualStrings(ticket, entry.ticket)) return null;

  return {
    clientId: entry.clientId,
    bridgeToken: entry.bridgeToken,
    resumeToken: entry.resumeToken,
    gameSessionId: entry.gameSessionId,
    worldMeta: entry.worldMeta,
  };
}

export function registerGameBridgeClient(
  clientId: string,
  res: Response,
  authContext: {
    bridgeToken: string;
    resumeToken: string;
    gameSessionId: string;
    worldMeta?: Partial<BridgeWorldMetadata>;
  }
): () => void {
  const cleanId = String(clientId || "").trim().slice(0, 80) || crypto.randomUUID();
  const cleanWorld: BridgeWorldMetadata = {
    worldId: authContext.worldMeta?.worldId ? String(authContext.worldMeta.worldId).slice(0, 80) : null,
    worldName: authContext.worldMeta?.worldName ? String(authContext.worldMeta.worldName).slice(0, 80) : null,
    dimension: authContext.worldMeta?.dimension ? String(authContext.worldMeta.dimension).slice(0, 32) : null,
    gameMode: authContext.worldMeta?.gameMode ? String(authContext.worldMeta.gameMode).slice(0, 32) : null,
    isPlaying: Boolean(authContext.worldMeta?.isPlaying ?? authContext.worldMeta?.worldId),
  };

  // Enforce single active game client at a time to prevent split/duplicate game commands
  if (activeClient) {
    const prev = activeClient;
    activeClient = null;
    clearInterval(prev.keepAliveTimer);
    rejectPendingForClient(prev.clientId, "Replaced by a newer paired game session");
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
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`: keep-alive\n\n`);
    } catch {}
  }, 15000);

  activeClient = {
    clientId: cleanId,
    bridgeToken: authContext.bridgeToken,
    resumeToken: authContext.resumeToken,
    gameSessionId: authContext.gameSessionId,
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

export function unpairGameBridgeClient(clientId: string, bridgeToken: string): boolean {
  if (!activeClient || activeClient.clientId !== clientId) return false;
  if (!timingSafeEqualStrings(bridgeToken, activeClient.bridgeToken)) return false;

  const target = activeClient;
  activeClient = null;
  clearInterval(target.keepAliveTimer);
  rejectPendingForClient(clientId, "Game session unpaired");
  mcpSessionMemory.reset();
  try {
    if (!target.res.writableEnded) {
      target.res.end();
    }
  } catch {}
  return true;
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
    "control_autonomous_agent",
    "pause_autonomous_agent",
    "resume_autonomous_agent",
    "stop_autonomous_agent",
    "set_autonomous_agent_goal",
    "break_block_at",
    "place_block_at",
    "break_blocks_area",
    "place_blocks_sequence",
    "mine_block_direction",
    "interact_with_block_at",
    "open_furnace",
    "put_furnace_input",
    "put_furnace_fuel",
    "collect_furnace_output",
    "cook_item",
    "open_chest",
    "close_chest",
    "deposit_item",
    "withdraw_item",
    "transfer_items",
    "craft_from_inventory",
    "organize_inventory",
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
  bridgeToken: string,
  result: McpGameBridgeResult
): { accepted: boolean; reason?: "unauthorized" | "not_found" } {
  if (!activeClient || activeClient.clientId !== clientId) {
    return { accepted: false, reason: "unauthorized" };
  }
  if (!bridgeToken || !timingSafeEqualStrings(bridgeToken, activeClient.bridgeToken)) {
    return { accepted: false, reason: "unauthorized" };
  }

  const pending = pendingCommands.get(requestId);
  if (!pending) return { accepted: false, reason: "not_found" };
  if (pending.clientId !== clientId) return { accepted: false, reason: "unauthorized" };

  clearTimeout(pending.timeoutId);
  pendingCommands.delete(requestId);
  if (result.ok) {
    lastSuccessfulCommandAt = Date.now();
  }
  recordMemoryFromBridgeResult(pending.action, result);
  pending.resolve(result);
  return { accepted: true };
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
  const safeTimeout = Math.max(1000, Math.min(20000, timeoutMs));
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
