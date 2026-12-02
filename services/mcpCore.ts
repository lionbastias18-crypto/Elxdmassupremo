import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { BLOCK_COLORS, BLOCK_NAMES, FOOD_STATS, SPAWN_EGG_LIST, isFoodItem, isNonPlaceableItem } from "../constants";
import { BlockType } from "../types";
import {
  dispatchGameCommand,
  getBridgeStatus,
  hasActiveBridgeClient,
  McpGameBridgeResult,
  McpGameCommandAction,
} from "./mcpBridge";
import { mcpSessionMemory, SessionMemorySnapshot } from "./mcpSessionMemory";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export const MCP_SERVER_INFO = {
  name: "remix-alpha-mobile-mcp",
  version: "1.2.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

export const MAX_MOVE_DURATION_MS = 5000;
export const MIN_MOVE_DURATION_MS = 50;
export const DEFAULT_MOVE_DURATION_MS = 500;
export const MAX_YAW_DELTA_DEG = 90;
export const MAX_PITCH_DELTA_DEG = 60;
export const DEFAULT_LOOK_DEG = 30;
export const MAX_SEQUENCE_STEPS = 50;

function readJsonSafe(relPath: string): Record<string, any> | null {
  try {
    const full = path.join(ROOT_DIR, relPath);
    if (!fs.existsSync(full)) return null;
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    return null;
  }
}

function getAllBlocksCatalog() {
  const entries: Array<{
    id: number;
    key: string;
    name: string;
    color: string;
    placeable: boolean;
    isFood: boolean;
  }> = [];

  for (const [key, val] of Object.entries(BlockType)) {
    if (typeof val !== "number") continue;
    const blockId = val as BlockType;
    entries.push({
      id: blockId,
      key,
      name: BLOCK_NAMES[blockId] || key,
      color: BLOCK_COLORS[blockId] || "#ffffff",
      placeable: !isNonPlaceableItem(blockId) && blockId !== BlockType.AIR && blockId !== BlockType.BED_HEAD,
      isFood: isFoodItem(blockId),
    });
  }
  return entries.sort((a, b) => a.id - b.id);
}

async function callRunningGame(
  action: McpGameCommandAction,
  params: Record<string, any> = {},
  timeoutMs = 6000
): Promise<McpGameBridgeResult> {
  // When running inside server.ts (HTTP transport), use the in-process SSE bridge directly
  if (hasActiveBridgeClient()) {
    return dispatchGameCommand(action, params, timeoutMs);
  }

  // When running in stdio mode (npm run mcp) or fallback, bridge through local server.ts (port 3000 by default)
  const candidateUrls: string[] = [];
  if (process.env.MCP_BRIDGE_URL) {
    candidateUrls.push(process.env.MCP_BRIDGE_URL);
  } else {
    candidateUrls.push("http://127.0.0.1:3000/api/mcp-bridge/command");
    const envPort = Number(process.env.PORT);
    if (Number.isFinite(envPort) && envPort > 0 && envPort !== 3000) {
      candidateUrls.push(`http://127.0.0.1:${envPort}/api/mcp-bridge/command`);
    }
  }

  let lastError = "No active game server found";
  for (const bridgeUrl of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1500, timeoutMs + 1500));

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const mcpToken = process.env.MCP_AUTH_TOKEN?.trim();
      if (mcpToken) {
        headers.Authorization = `Bearer ${mcpToken}`;
      }
      const res = await fetch(bridgeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ action, params, timeoutMs }),
        signal: controller.signal,
      });
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) {
        lastError = `Unexpected non-JSON response from ${bridgeUrl}`;
        continue;
      }
      const json = (await res.json().catch(() => null)) as McpGameBridgeResult | null;
      if (!json || typeof json.ok !== "boolean") {
        lastError = `Invalid JSON payload from ${bridgeUrl}`;
        continue;
      }
      if (!res.ok) {
        return {
          ok: false,
          error: json.error || `Game bridge returned HTTP ${res.status}`,
          data: json.data,
        };
      }
      return json;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    error: `Game bridge unavailable (${lastError}). Ensure the game server is running and a world is open.`,
  };
}

function getBridgeBaseCandidateOrigins(): string[] {
  if (process.env.MCP_BRIDGE_URL) {
    try {
      const u = new URL(process.env.MCP_BRIDGE_URL);
      return [u.origin];
    } catch {
      return [];
    }
  }
  const origins = ["http://127.0.0.1:3000"];
  const envPort = Number(process.env.PORT);
  if (Number.isFinite(envPort) && envPort > 0 && envPort !== 3000) {
    origins.push(`http://127.0.0.1:${envPort}`);
  }
  return origins;
}

async function fetchBridgeJson<T>(endpointPath: string, timeoutMs = 2000): Promise<T | null> {
  for (const origin of getBridgeBaseCandidateOrigins()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      const mcpToken = process.env.MCP_AUTH_TOKEN?.trim();
      if (mcpToken) {
        headers.Authorization = `Bearer ${mcpToken}`;
      }
      const res = await fetch(`${origin}${endpointPath}`, { headers, signal: controller.signal });
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok || !contentType.includes("application/json")) continue;
      return (await res.json()) as T;
    } catch {
      // Try next origin
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fetchLiveBridgeStatus() {
  if (hasActiveBridgeClient()) {
    return {
      source: "in-process",
      ...getBridgeStatus(),
    };
  }
  const remote = await fetchBridgeJson<ReturnType<typeof getBridgeStatus>>("/api/mcp-bridge/status");
  if (remote) {
    return {
      source: "local-http-bridge",
      ...remote,
    };
  }
  return {
    source: "unavailable",
    connected: false,
    disconnected: true,
    sseStatus: "disconnected" as const,
    clientId: null,
    connectedAt: null,
    pendingCount: 0,
    lastCommandAt: null,
    lastSuccessfulCommandAt: null,
    worldLoaded: false,
    isPlaying: false,
    world: null,
  };
}

async function fetchSessionMemory(): Promise<SessionMemorySnapshot> {
  if (hasActiveBridgeClient()) {
    return mcpSessionMemory.getSnapshot();
  }
  const remote = await fetchBridgeJson<SessionMemorySnapshot>("/api/mcp-bridge/memory");
  return remote || mcpSessionMemory.getSnapshot();
}

type ValidationResult<T> = { ok: boolean; value?: T; error?: string };

function validateAndNormalizeMoveArgs(args: Record<string, any>): ValidationResult<{ direction: string; durationMs: number; distanceBlocks?: number; speed: number; jump: boolean }> {
  const allowedKeys = new Set(["direction", "durationMs", "distanceBlocks", "speed", "jump"]);
  for (const k of Object.keys(args)) {
    if (!allowedKeys.has(k)) return { ok: false, error: `Unexpected parameter: ${k}` };
  }
  const validDirs = new Set(["forward", "backward", "left", "right", "stop"]);
  if (typeof args.direction !== "string" || !validDirs.has(args.direction)) {
    return { ok: false, error: "direction must be one of: forward, backward, left, right, stop" };
  }
  let speed = 1.0;
  if (args.speed !== undefined) {
    if (typeof args.speed !== "number" || !Number.isFinite(args.speed) || args.speed < 0.1 || args.speed > 1.0) {
      return { ok: false, error: "speed must be a finite number between 0.1 and 1.0" };
    }
    speed = Number(args.speed.toFixed(2));
  }
  let distanceBlocks: number | undefined = undefined;
  if (args.distanceBlocks !== undefined) {
    if (typeof args.distanceBlocks !== "number" || !Number.isFinite(args.distanceBlocks) || args.distanceBlocks < 0.1 || args.distanceBlocks > 25.0) {
      return { ok: false, error: "distanceBlocks must be a finite number between 0.1 and 25.0" };
    }
    distanceBlocks = Number(args.distanceBlocks.toFixed(2));
  }
  let durationMs = distanceBlocks ? Math.round((distanceBlocks / (6.0 * speed)) * 1000) : DEFAULT_MOVE_DURATION_MS;
  if (args.durationMs !== undefined) {
    if (typeof args.durationMs !== "number" || !Number.isFinite(args.durationMs)) {
      return { ok: false, error: "durationMs must be a finite number" };
    }
    if (args.durationMs < MIN_MOVE_DURATION_MS || args.durationMs > MAX_MOVE_DURATION_MS) {
      return { ok: false, error: `durationMs must be between ${MIN_MOVE_DURATION_MS} and ${MAX_MOVE_DURATION_MS}` };
    }
    durationMs = Math.round(args.durationMs);
  }
  if (args.jump !== undefined && typeof args.jump !== "boolean") {
    return { ok: false, error: "jump must be a boolean" };
  }
  return {
    ok: true,
    value: { direction: args.direction, durationMs, distanceBlocks, speed, jump: Boolean(args.jump) },
  };
}

function validateAndNormalizeLookArgs(args: Record<string, any>): ValidationResult<{ yawDeltaDeg: number; pitchDeltaDeg: number }> {
  const allowedKeys = new Set(["direction", "degrees", "yawDeltaDeg", "pitchDeltaDeg"]);
  for (const k of Object.keys(args)) {
    if (!allowedKeys.has(k)) return { ok: false, error: `Unexpected parameter: ${k}` };
  }
  const hasDirection = args.direction !== undefined;
  const hasDeltas = args.yawDeltaDeg !== undefined || args.pitchDeltaDeg !== undefined;
  if (!hasDirection && !hasDeltas) {
    return { ok: false, error: "Provide either 'direction' or 'yawDeltaDeg'/'pitchDeltaDeg'" };
  }

  let yawDeltaDeg = 0;
  let pitchDeltaDeg = 0;
  if (hasDirection) {
    const validLookDirs = new Set(["left", "right", "up", "down"]);
    if (typeof args.direction !== "string" || !validLookDirs.has(args.direction)) {
      return { ok: false, error: "direction must be one of: left, right, up, down" };
    }
    let deg = DEFAULT_LOOK_DEG;
    if (args.degrees !== undefined) {
      if (typeof args.degrees !== "number" || !Number.isFinite(args.degrees) || args.degrees < 1 || args.degrees > 90) {
        return { ok: false, error: "degrees must be between 1 and 90" };
      }
      deg = args.degrees;
    }
    if (args.direction === "left") yawDeltaDeg = -deg;
    else if (args.direction === "right") yawDeltaDeg = deg;
    else if (args.direction === "up") pitchDeltaDeg = Math.min(MAX_PITCH_DELTA_DEG, deg);
    else if (args.direction === "down") pitchDeltaDeg = -Math.min(MAX_PITCH_DELTA_DEG, deg);
  }
  if (args.yawDeltaDeg !== undefined) {
    if (
      typeof args.yawDeltaDeg !== "number" ||
      !Number.isFinite(args.yawDeltaDeg) ||
      args.yawDeltaDeg < -MAX_YAW_DELTA_DEG ||
      args.yawDeltaDeg > MAX_YAW_DELTA_DEG
    ) {
      return { ok: false, error: `yawDeltaDeg must be between -${MAX_YAW_DELTA_DEG} and ${MAX_YAW_DELTA_DEG}` };
    }
    yawDeltaDeg = args.yawDeltaDeg;
  }
  if (args.pitchDeltaDeg !== undefined) {
    if (
      typeof args.pitchDeltaDeg !== "number" ||
      !Number.isFinite(args.pitchDeltaDeg) ||
      args.pitchDeltaDeg < -MAX_PITCH_DELTA_DEG ||
      args.pitchDeltaDeg > MAX_PITCH_DELTA_DEG
    ) {
      return { ok: false, error: `pitchDeltaDeg must be between -${MAX_PITCH_DELTA_DEG} and ${MAX_PITCH_DELTA_DEG}` };
    }
    pitchDeltaDeg = args.pitchDeltaDeg;
  }
  return { ok: true, value: { yawDeltaDeg, pitchDeltaDeg } };
}

function validateSelectItemArgs(args: Record<string, any>): ValidationResult<Record<string, any>> {
  const allowedKeys = new Set(["slot", "itemId", "itemName"]);
  for (const k of Object.keys(args)) {
    if (!allowedKeys.has(k)) return { ok: false, error: `Unexpected parameter: ${k}` };
  }
  const hasSlot = args.slot !== undefined;
  const hasId = args.itemId !== undefined;
  const hasName = args.itemName !== undefined;
  if (!hasSlot && !hasId && !hasName) {
    return { ok: false, error: "Provide at least one of: slot, itemId, or itemName" };
  }
  if (hasSlot && (typeof args.slot !== "number" || !Number.isInteger(args.slot) || args.slot < 0)) {
    return { ok: false, error: "slot must be a non-negative integer" };
  }
  if (hasId && (typeof args.itemId !== "number" || !Number.isInteger(args.itemId) || args.itemId < 0)) {
    return { ok: false, error: "itemId must be a non-negative integer" };
  }
  if (hasName && (typeof args.itemName !== "string" || args.itemName.trim().length === 0 || args.itemName.length > 80)) {
    return { ok: false, error: "itemName must be a non-empty string (max 80 chars)" };
  }
  return { ok: true, value: args };
}

function validateBreakBlockArgs(args: Record<string, any>): ValidationResult<Record<string, any>> {
  const allowedKeys = new Set(["x", "y", "z"]);
  for (const k of Object.keys(args)) {
    if (!allowedKeys.has(k)) return { ok: false, error: `Unexpected parameter: ${k}` };
  }
  const hasAny = args.x !== undefined || args.y !== undefined || args.z !== undefined;
  if (!hasAny) return { ok: true, value: {} };
  if (args.x === undefined || args.y === undefined || args.z === undefined) {
    return { ok: false, error: "When specifying coordinates for break_block, provide all of x, y, and z" };
  }
  if (
    typeof args.x !== "number" || !Number.isFinite(args.x) ||
    typeof args.y !== "number" || !Number.isFinite(args.y) ||
    typeof args.z !== "number" || !Number.isFinite(args.z)
  ) {
    return { ok: false, error: "x, y, and z must be finite numbers" };
  }
  return { ok: true, value: { x: Math.round(args.x), y: Math.round(args.y), z: Math.round(args.z) } };
}

function validateSequenceStep(step: any, index: number): { ok: boolean; tool?: string; arguments?: Record<string, any>; error?: string } {
  if (!step || typeof step !== "object" || Array.isArray(step)) {
    return { ok: false, error: `actions[${index}] must be an object` };
  }
  const allowedTools = new Set([
    "move_player",
    "look_around",
    "select_item",
    "place_block",
    "interact",
    "attack",
    "break_block",
    "control_autonomous_agent",
  ]);
  const tool = step.tool;
  if (typeof tool !== "string" || !allowedTools.has(tool)) {
    return {
      ok: false,
      error: `actions[${index}].tool must be one of: ${Array.from(allowedTools).join(", ")}`,
    };
  }
  const rawArgs = step.arguments ?? {};
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return { ok: false, error: `actions[${index}].arguments must be an object` };
  }
  if (tool === "move_player") {
    const check = validateAndNormalizeMoveArgs(rawArgs);
    if (!check.ok) return { ok: false, error: `actions[${index}]: ${check.error}` };
  } else if (tool === "look_around") {
    const check = validateAndNormalizeLookArgs(rawArgs);
    if (!check.ok) return { ok: false, error: `actions[${index}]: ${check.error}` };
  } else if (tool === "select_item") {
    const check = validateSelectItemArgs(rawArgs);
    if (!check.ok) return { ok: false, error: `actions[${index}]: ${check.error}` };
  } else if (tool === "break_block") {
    const check = validateBreakBlockArgs(rawArgs);
    if (!check.ok) return { ok: false, error: `actions[${index}]: ${check.error}` };
  } else if (tool === "control_autonomous_agent") {
    const act = rawArgs.action;
    if (act !== "start" && act !== "stop" && act !== "status") {
      return { ok: false, error: `actions[${index}]: action must be start, stop, or status` };
    }
  } else {
    if (Object.keys(rawArgs).length > 0) {
      return { ok: false, error: `actions[${index}]: ${tool} takes no arguments` };
    }
  }
  return { ok: true, tool, arguments: rawArgs };
}

export const MCP_TOOLS = [
  {
    name: "get_project_info",
    description:
      "Returns metadata, available npm scripts, Glama claim status, and architecture overview for Remix Alpha Mobile.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "search_blocks",
    description:
      "Searches voxel blocks, items, tools, food, and spawn eggs in the engine by name, enum key, or numeric BlockType ID.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search term (e.g. 'bed', 'cama', 'diamond', '26'). Leave empty to list the first 25 blocks.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of results to return (1-100, default 25).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_game_commands",
    description:
      "Lists all supported in-game slash commands, dimensions, mobs, and gameplay mechanics in Remix Alpha Mobile.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "check_gemini_status",
    description:
      "Checks whether the server-side Gemini API key is configured for the autonomous in-game AI agent and chat assistant.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_player_state",
    description:
      "Reads the live state of the actual player in the running game: X/Y/Z position, health, food, selected block/item, dimension, movement status, alive status, camera angles, and crosshair target.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "move_player",
    description:
      "Moves the actual player in the running game with high precision. Accepts direction (forward, backward, left, right, stop), optional distanceBlocks (exact target distance in blocks), durationMs (50-5000), speed (0.1-1.0), and jump.",
    inputSchema: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["forward", "backward", "left", "right", "stop"],
          description: "Movement direction relative to camera yaw, or 'stop' to halt immediately.",
        },
        durationMs: {
          type: "integer",
          minimum: MIN_MOVE_DURATION_MS,
          maximum: MAX_MOVE_DURATION_MS,
          description: "Bounded movement duration in milliseconds (50 to 5000, default auto-calibrated from distanceBlocks or 500).",
        },
        distanceBlocks: {
          type: "number",
          minimum: 0.1,
          maximum: 25.0,
          description: "Target distance in blocks to traverse. When specified, player halts precisely upon reaching this distance.",
        },
        speed: {
          type: "number",
          minimum: 0.1,
          maximum: 1.0,
          description: "Normalized movement throttle from 0.1 to 1.0 (default 1.0, where 1.0 is ~6.0 blocks/sec).",
        },
        jump: {
          type: "boolean",
          description: "Whether to trigger a jump while moving (default false). Ideal for clearing 1-block obstacles.",
        },
      },
      required: ["direction"],
      additionalProperties: false,
    },
  },
  {
    name: "look_around",
    description:
      "Rotates the live game camera safely within bounded angle limits without breaking touch or gamepad controls.",
    inputSchema: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["left", "right", "up", "down"],
          description: "Quick directional look step (uses 'degrees', default 30).",
        },
        degrees: {
          type: "number",
          minimum: 1,
          maximum: 90,
          description: "Angle in degrees when using 'direction' (1 to 90, default 30).",
        },
        yawDeltaDeg: {
          type: "number",
          minimum: -MAX_YAW_DELTA_DEG,
          maximum: MAX_YAW_DELTA_DEG,
          description: "Horizontal camera turn in degrees (-90 left to +90 right).",
        },
        pitchDeltaDeg: {
          type: "number",
          minimum: -MAX_PITCH_DELTA_DEG,
          maximum: MAX_PITCH_DELTA_DEG,
          description: "Vertical camera tilt in degrees (-60 down to +60 up).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "attack",
    description:
      "Triggers the player's real melee attack / block-break action in the running game, respecting cooldowns, reach, and game mode rules.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "place_block",
    description:
      "Places the currently selected block at the crosshair target using the engine's real placement rules, collision checks, and survival inventory.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "interact",
    description:
      "Interacts with a targeted or nearby interactive block (door, bed, chest, crafting table, furnace, cartography table, jukebox) or uses held food / Ender Eye.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "observe_environment",
    description:
      "Observes real surroundings within a bounded radius: terrain elevation/biome, crosshair target, nearby interactive objects, notable resources, obstacles, water/lava/void hazards, entities, and nearby villages/strongholds with distances and directions.",
    inputSchema: {
      type: "object",
      properties: {
        radius: {
          type: "integer",
          minimum: 2,
          maximum: 10,
          description: "Scan radius in blocks around the player (2 to 10, default 6).",
        },
        maxBlocks: {
          type: "integer",
          minimum: 5,
          maximum: 40,
          description: "Maximum items per block list (5 to 40, default 24).",
        },
        maxEntities: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum nearby entities returned (1 to 20, default 10).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_inventory",
    description:
      "Reads the player's real inventory without modifying it: slots, item names/IDs, stack quantities, selected slot, equipped held item, armor support status, building blocks, tools, food, and Crafting Table accessibility.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "select_item",
    description:
      "Selects an existing item from the player's actual inventory or hotbar by slot index, itemId, or itemName. Never creates or duplicates items.",
    inputSchema: {
      type: "object",
      properties: {
        slot: {
          type: "integer",
          minimum: 0,
          description: "Zero-based inventory slot index from get_inventory.",
        },
        itemId: {
          type: "integer",
          minimum: 0,
          description: "Numeric BlockType ID present in the player's inventory.",
        },
        itemName: {
          type: "string",
          description: "Item name or enum key present in the player's inventory (e.g. 'Madera', 'CRAFTING_TABLE', 'Espada').",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_nearby_entities",
    description:
      "Lists nearby live entities within a bounded radius with entity type, position, distance, direction, health, hostile/passive/neutral classification, current behavior, and interactability.",
    inputSchema: {
      type: "object",
      properties: {
        radius: {
          type: "number",
          minimum: 1,
          maximum: 32,
          description: "Search radius in blocks (1 to 32, default 16).",
        },
        maxCount: {
          type: "integer",
          minimum: 1,
          maximum: 40,
          description: "Maximum entities to return (1 to 40, default 24).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_block_at",
    description:
      "Inspects a specific world coordinate (x, y, z) without modifying the world, returning block type/ID, chunkLoaded state, solid, interactable, breakable, liquid, hazard, and block-specific properties.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "World X coordinate (rounded to nearest integer voxel)." },
        y: { type: "number", description: "World Y coordinate (0 to 219)." },
        z: { type: "number", description: "World Z coordinate (rounded to nearest integer voxel)." },
      },
      required: ["x", "y", "z"],
      additionalProperties: false,
    },
  },
  {
    name: "break_block",
    description:
      "Breaks the targeted crosshair block or explicit (x, y, z) voxel via the engine's real mining handler, respecting 7.5-block reach, game mode, unbreakable blocks, and survival drops.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Optional target block X coordinate (requires y and z)." },
        y: { type: "number", description: "Optional target block Y coordinate (requires x and z)." },
        z: { type: "number", description: "Optional target block Z coordinate (requires x and y)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_survival_status",
    description:
      "Reads real survival telemetry: health, food, oxygen/air, armor support status, underwater/falling/flying/sleeping flags, game mode, environmental dangers, and warnings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "craft_item",
    description:
      "Crafts an item using the game's real CRAFTING_RECIPES, validating material quantities and nearby/open Crafting Table requirements for 3x3 recipes, deducting inputs and adding crafted outputs.",
    inputSchema: {
      type: "object",
      properties: {
        recipeId: {
          type: "string",
          description: "Exact recipe ID (e.g. 'wood_planks', 'sticks', 'crafting_table', 'wood_pickaxe').",
        },
        itemId: {
          type: "integer",
          minimum: 0,
          description: "Target output BlockType ID to craft.",
        },
        itemName: {
          type: "string",
          description: "Target recipe or item name to craft.",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 16,
          description: "Number of times to execute the recipe (1 to 16, default 1).",
        },
        equip: {
          type: "boolean",
          description: "Whether to equip the crafted item after crafting (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gameplay_plan",
    description:
      "Generates a read-only strategic plan grounded in live survival status, environment observation, inventory, and in-session memory. Never executes actions.",
    inputSchema: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "Optional objective (e.g. 'survive the night', 'craft stone tools', 'explore nearby village').",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "execute_action_sequence",
    description:
      "Sequentially executes 1 to 50 real gameplay actions (move_player, look_around, select_item, place_block, interact, attack, break_block, control_autonomous_agent) with upfront validation and immediate stop on failure or disconnect.",
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_SEQUENCE_STEPS,
          items: {
            type: "object",
            properties: {
              tool: {
                type: "string",
                enum: [
                  "move_player",
                  "look_around",
                  "select_item",
                  "place_block",
                  "interact",
                  "attack",
                  "break_block",
                  "control_autonomous_agent",
                ],
              },
              arguments: {
                type: "object",
                description: "Arguments matching the specified tool schema.",
              },
            },
            required: ["tool"],
            additionalProperties: false,
          },
          description: "Ordered list of real gameplay actions (up to 50 steps).",
        },
      },
      required: ["actions"],
      additionalProperties: false,
    },
  },
  {
    name: "navigate_to",
    description:
      "Incrementally navigates the player over ground toward (x, z) using real bounded look_around and move_player steps, checking position progress and aborting cleanly on arrival, stuck obstacles, or maxDurationMs.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Target world X coordinate." },
        z: { type: "number", description: "Target world Z coordinate." },
        y: { type: "number", description: "Optional target world Y coordinate for arrival evaluation." },
        tolerance: {
          type: "number",
          minimum: 1.0,
          maximum: 5.0,
          description: "Horizontal arrival tolerance in blocks (1.0 to 5.0, default 2.0).",
        },
        maxDurationMs: {
          type: "integer",
          minimum: 500,
          maximum: 30000,
          description: "Maximum total navigation time budget in milliseconds (500 to 30000, default 8000).",
        },
      },
      required: ["x", "z"],
      additionalProperties: false,
    },
  },
  {
    name: "control_autonomous_agent",
    description:
      "Controls the local autonomous AI agent (Experimental v0.1) in Infdev Mobile: start, stop, or check status.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "stop", "status"],
          description: "Command to send to the local autonomous agent: start, stop, or status.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "get_autonomous_agent_status",
    description:
      "Returns the current operational state (IDLE, EXPLORING, NAVIGATING, CLIMBING, AVOIDING, TURNING, STUCK, RECOVERING, PAUSED), steps taken, and last action of the local autonomous AI agent.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "pause_autonomous_agent",
    description:
      "Pauses Autonomous 2.5 (coordinator, Local Agent 2.5, and Gemini Agent 2.5) without discarding active goals or queued subtasks.",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Optional pause reason note.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resume_autonomous_agent",
    description:
      "Resumes a paused Autonomous 2.5 session and continues executing pending or paused subtasks.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "stop_autonomous_agent",
    description:
      "Stops Autonomous 2.5 movement and releases control cleanly while keeping long-term memory intact.",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Optional stop reason note.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_autonomous_agent_goal",
    description:
      "Assigns a goal to the Autonomous 2.5 coordinator, decomposes it into prioritized subtasks, and coordinates Local Agent 2.5 and Gemini Agent 2.5 execution.",
    inputSchema: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "Natural-language or tactical objective (e.g. 'explorar zona segura', 'minar hierro', 'construir refugio', 'ir a base').",
        },
        mode: {
          type: "string",
          enum: ["local", "gemini", "hybrid"],
          description: "Optional coordination mode (default: hybrid if Gemini enabled, else local).",
        },
        priority: {
          type: "string",
          enum: [
            "survival_danger",
            "stuck_recovery",
            "manual_goal",
            "resource_gathering",
            "task_execution",
            "autonomous_exploration",
          ],
          description: "Optional explicit priority tier.",
        },
        target: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            z: { type: "number" },
            tolerance: { type: "number", minimum: 1.0, maximum: 10.0 },
          },
          required: ["x", "z"],
          additionalProperties: false,
        },
        autoStart: {
          type: "boolean",
          description: "Whether to start autonomous execution immediately if idle (default true).",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "get_autonomous_agent_tasks",
    description:
      "Returns the Autonomous 2.5 primary goal, ordered subtask queue, completion progress %, attempts, and failure reasons.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_autonomous_agent_memory",
    description:
      "Returns Autonomous 2.5 structured memory (explored places, found resources, confirmed/estimated structures, danger zones, working solutions, failed tasks, behavior preferences) plus bridge session memory.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 40,
          description: "Optional max items per memory category.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_autonomous_agent_telemetry",
    description:
      "Returns unified Autonomous 2.5 telemetry covering coordinator authority, mode, uptime, Local Agent 2.5 state, Gemini Agent 2.5 state/XP/model, recoveries, and errors.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_autonomous_agent_decision",
    description:
      "Returns the latest unified Autonomous 2.5 decision record (source, selected priority, action, reasoning, active task, and fallback/block status).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_game_connection_status",
    description:
      "Reports MCP server status, SSE bridge status, browser connection state, loaded world status, active command count, and last command timestamps without exposing any secrets.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: "voxel://project/metadata",
    name: "Project Metadata",
    description: "App metadata, capabilities, and available scripts.",
    mimeType: "application/json",
  },
  {
    uri: "voxel://blocks/catalog",
    name: "Block & Item Catalog",
    description: "Complete list of BlockType IDs, names, colors, and properties.",
    mimeType: "application/json",
  },
  {
    uri: "voxel://glama/claim",
    name: "Glama Connector Verification",
    description: "Glama.ai connector schema and claim verification payload.",
    mimeType: "application/json",
  },
];

export const MCP_PROMPTS = [
  {
    name: "explore_voxel_architecture",
    description: "Summarize the codebase structure and where world generation, textures, and entities live.",
    arguments: [],
  },
  {
    name: "create_custom_block_guide",
    description: "Step-by-step checklist for adding a new block or item to the voxel engine.",
    arguments: [
      {
        name: "block_name",
        description: "Name of the block you want to add",
        required: false,
      },
    ],
  },
];

function toolErrorResponse(id: string | number | null, message: string, details?: Record<string, any>): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, error: message, ...(details || {}) }, null, 2),
        },
      ],
    },
  };
}

function toolSuccessResponse(id: string | number | null, data: any): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    },
  };
}

function invalidParams(id: string | number | null, message: string): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32602, message },
  };
}

export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const hasId = req.id !== undefined && req.id !== null;
  const id = req.id ?? null;

  if (!req || typeof req.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    };
  }

  // Notifications have no id and should not return a JSON-RPC payload
  if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
    return hasId ? { jsonrpc: "2.0", id, result: {} } : null;
  }

  switch (req.method) {
    case "initialize": {
      const requestedVersion = String(req.params?.protocolVersion || "");
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
          instructions:
            "Use these tools to inspect blocks, commands, metadata, Gemini status, and observe/control the live Infdev Mobile player.",
        },
      };
    }

    case "ping": {
      return { jsonrpc: "2.0", id, result: {} };
    }

    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    case "tools/call": {
      const name = String(req.params?.name || "");
      const rawArgs = req.params?.arguments;
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return invalidParams(id, "Tool arguments must be an object");
      }
      const args = (rawArgs || {}) as Record<string, any>;

      if (name === "get_project_info") {
        const meta = readJsonSafe("metadata.json");
        const pkg = readJsonSafe("package.json");
        const glamaClaim = readJsonSafe("public/.well-known/glama.json");
        return toolSuccessResponse(id, {
          metadata: meta,
          scripts: pkg?.scripts || {},
          endpoints: {
            mcpHttp: "/mcp",
            mcpBridgePair: "/api/mcp-bridge/pair",
            mcpBridgeEvents: "/api/mcp-bridge/events",
            glamaWellKnown: "/.well-known/glama.json",
            geminiStatus: "/api/gemini/status",
            health: "/healthz",
          },
          glamaClaim,
        });
      }

      if (name === "search_blocks") {
        const query = String(args.query || "").trim().toLowerCase().slice(0, 80);
        const rawLimit = Number(args.limit ?? 25);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
        const catalog = getAllBlocksCatalog();
        const filtered = query
          ? catalog.filter(
              (b) =>
                String(b.id) === query ||
                b.key.toLowerCase().includes(query) ||
                b.name.toLowerCase().includes(query)
            )
          : catalog;

        return toolSuccessResponse(id, {
          totalMatched: filtered.length,
          returned: Math.min(filtered.length, limit),
          blocks: filtered.slice(0, limit),
          spawnEggsCount: SPAWN_EGG_LIST.length,
          foodItemsCount: Object.keys(FOOD_STATS).length,
        });
      }

      if (name === "get_game_commands") {
        return toolSuccessResponse(id, {
          slashCommands: [
            "/day",
            "/night",
            "/heal",
            "/gamemode creative|survival|spectator",
            "/tp edge_farlands",
            "/gemini on|minar|explorar|construir",
            "/mcppair <code>",
          ],
          dimensions: ["overworld", "nether", "end"],
          highlights: [
            "2-block directional beds with villager night sleeping and door opening",
            "Procedural chunks, biomes, villages, caves, water/lava fluids, and fire",
            "Touch joystick controls, PS4 gamepad support, and Android Capacitor build",
          ],
        });
      }

      if (name === "check_gemini_status") {
        const configured = Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);
        return toolSuccessResponse(id, { configured, model: "gemini-4-hydrogen" });
      }

      // --- LIVE GAMEPLAY TOOLS ---
      if (name === "get_player_state") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_player_state takes no arguments");
        }
        const res = await callRunningGame("get_player_state", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to read player state");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "move_player") {
        const check = validateAndNormalizeMoveArgs(args);
        if (!check.ok || !check.value) {
          return invalidParams(id, check.error || "Invalid move_player parameters");
        }
        const { direction, durationMs, distanceBlocks, speed, jump } = check.value;
        const timeoutBudget = direction === "stop" ? 4000 : durationMs + 3500;
        const res = await callRunningGame(
          "move_player",
          {
            direction,
            durationMs,
            ...(distanceBlocks !== undefined ? { distanceBlocks } : {}),
            speed,
            jump,
          },
          timeoutBudget
        );
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to move player");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "look_around") {
        const allowedKeys = new Set(["direction", "degrees", "yawDeltaDeg", "pitchDeltaDeg"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) {
            return invalidParams(id, `Unexpected parameter: ${k}`);
          }
        }
        const hasDirection = args.direction !== undefined;
        const hasDeltas = args.yawDeltaDeg !== undefined || args.pitchDeltaDeg !== undefined;
        if (!hasDirection && !hasDeltas) {
          return invalidParams(id, "Provide either 'direction' or 'yawDeltaDeg'/'pitchDeltaDeg'");
        }

        let yawDeltaDeg = 0;
        let pitchDeltaDeg = 0;

        if (hasDirection) {
          const validLookDirs = new Set(["left", "right", "up", "down"]);
          if (typeof args.direction !== "string" || !validLookDirs.has(args.direction)) {
            return invalidParams(id, "direction must be one of: left, right, up, down");
          }
          let deg = DEFAULT_LOOK_DEG;
          if (args.degrees !== undefined) {
            if (typeof args.degrees !== "number" || !Number.isFinite(args.degrees) || args.degrees < 1 || args.degrees > 90) {
              return invalidParams(id, "degrees must be between 1 and 90");
            }
            deg = args.degrees;
          }
          if (args.direction === "left") yawDeltaDeg = -deg;
          else if (args.direction === "right") yawDeltaDeg = deg;
          else if (args.direction === "up") pitchDeltaDeg = Math.min(MAX_PITCH_DELTA_DEG, deg);
          else if (args.direction === "down") pitchDeltaDeg = -Math.min(MAX_PITCH_DELTA_DEG, deg);
        }

        if (args.yawDeltaDeg !== undefined) {
          if (
            typeof args.yawDeltaDeg !== "number" ||
            !Number.isFinite(args.yawDeltaDeg) ||
            args.yawDeltaDeg < -MAX_YAW_DELTA_DEG ||
            args.yawDeltaDeg > MAX_YAW_DELTA_DEG
          ) {
            return invalidParams(id, `yawDeltaDeg must be between -${MAX_YAW_DELTA_DEG} and ${MAX_YAW_DELTA_DEG}`);
          }
          yawDeltaDeg = args.yawDeltaDeg;
        }

        if (args.pitchDeltaDeg !== undefined) {
          if (
            typeof args.pitchDeltaDeg !== "number" ||
            !Number.isFinite(args.pitchDeltaDeg) ||
            args.pitchDeltaDeg < -MAX_PITCH_DELTA_DEG ||
            args.pitchDeltaDeg > MAX_PITCH_DELTA_DEG
          ) {
            return invalidParams(id, `pitchDeltaDeg must be between -${MAX_PITCH_DELTA_DEG} and ${MAX_PITCH_DELTA_DEG}`);
          }
          pitchDeltaDeg = args.pitchDeltaDeg;
        }

        const res = await callRunningGame("look_around", { yawDeltaDeg, pitchDeltaDeg }, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to rotate camera");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "attack") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "attack takes no arguments");
        }
        const res = await callRunningGame("attack", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Attack could not be completed", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "place_block") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "place_block takes no arguments");
        }
        const res = await callRunningGame("place_block", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Block placement could not be completed", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "interact") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "interact takes no arguments");
        }
        const res = await callRunningGame("interact", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Interaction could not be completed", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "observe_environment") {
        const allowedKeys = new Set(["radius", "maxBlocks", "maxEntities"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        let radius = 6;
        if (args.radius !== undefined) {
          if (typeof args.radius !== "number" || !Number.isInteger(args.radius) || args.radius < 2 || args.radius > 10) {
            return invalidParams(id, "radius must be an integer between 2 and 10");
          }
          radius = args.radius;
        }
        let maxBlocks = 24;
        if (args.maxBlocks !== undefined) {
          if (typeof args.maxBlocks !== "number" || !Number.isInteger(args.maxBlocks) || args.maxBlocks < 5 || args.maxBlocks > 40) {
            return invalidParams(id, "maxBlocks must be an integer between 5 and 40");
          }
          maxBlocks = args.maxBlocks;
        }
        let maxEntities = 10;
        if (args.maxEntities !== undefined) {
          if (typeof args.maxEntities !== "number" || !Number.isInteger(args.maxEntities) || args.maxEntities < 1 || args.maxEntities > 20) {
            return invalidParams(id, "maxEntities must be an integer between 1 and 20");
          }
          maxEntities = args.maxEntities;
        }
        const res = await callRunningGame("observe_environment", { radius, maxBlocks, maxEntities }, 5000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to observe environment");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "get_inventory") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_inventory takes no arguments");
        }
        const res = await callRunningGame("get_inventory", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to inspect inventory");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "select_item") {
        const check = validateSelectItemArgs(args);
        if (!check.ok) return invalidParams(id, check.error || "Invalid parameters");
        const res = await callRunningGame("select_item", check.value || {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to select item", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "get_nearby_entities") {
        const allowedKeys = new Set(["radius", "maxCount"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        let radius = 16;
        if (args.radius !== undefined) {
          if (typeof args.radius !== "number" || !Number.isFinite(args.radius) || args.radius < 1 || args.radius > 32) {
            return invalidParams(id, "radius must be a finite number between 1 and 32");
          }
          radius = args.radius;
        }
        let maxCount = 24;
        if (args.maxCount !== undefined) {
          if (typeof args.maxCount !== "number" || !Number.isInteger(args.maxCount) || args.maxCount < 1 || args.maxCount > 40) {
            return invalidParams(id, "maxCount must be an integer between 1 and 40");
          }
          maxCount = args.maxCount;
        }
        const res = await callRunningGame("get_nearby_entities", { radius, maxCount }, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to read nearby entities");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "get_block_at") {
        const allowedKeys = new Set(["x", "y", "z"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (
          typeof args.x !== "number" || !Number.isFinite(args.x) ||
          typeof args.y !== "number" || !Number.isFinite(args.y) ||
          typeof args.z !== "number" || !Number.isFinite(args.z)
        ) {
          return invalidParams(id, "x, y, and z must be finite numbers");
        }
        const res = await callRunningGame(
          "get_block_at",
          { x: Math.round(args.x), y: Math.round(args.y), z: Math.round(args.z) },
          4000
        );
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to inspect block");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "break_block") {
        const check = validateBreakBlockArgs(args);
        if (!check.ok) return invalidParams(id, check.error || "Invalid parameters");
        const res = await callRunningGame("break_block", check.value || {}, 5000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to break block", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "get_survival_status") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_survival_status takes no arguments");
        }
        const res = await callRunningGame("get_survival_status", {}, 4000);
        if (!res.ok) return toolErrorResponse(id, res.error || "Failed to read survival status");
        return toolSuccessResponse(id, res.data);
      }

      if (name === "craft_item") {
        const allowedKeys = new Set(["recipeId", "itemId", "itemName", "count", "equip"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        const hasTarget = args.recipeId !== undefined || args.itemId !== undefined || args.itemName !== undefined;
        if (!hasTarget) {
          return invalidParams(id, "Provide at least one of: recipeId, itemId, or itemName");
        }
        if (args.recipeId !== undefined && (typeof args.recipeId !== "string" || !args.recipeId.trim() || args.recipeId.length > 80)) {
          return invalidParams(id, "recipeId must be a non-empty string (max 80 chars)");
        }
        if (args.itemId !== undefined && (typeof args.itemId !== "number" || !Number.isInteger(args.itemId) || args.itemId < 0)) {
          return invalidParams(id, "itemId must be a non-negative integer");
        }
        if (args.itemName !== undefined && (typeof args.itemName !== "string" || !args.itemName.trim() || args.itemName.length > 80)) {
          return invalidParams(id, "itemName must be a non-empty string (max 80 chars)");
        }
        let count = 1;
        if (args.count !== undefined) {
          if (typeof args.count !== "number" || !Number.isInteger(args.count) || args.count < 1 || args.count > 16) {
            return invalidParams(id, "count must be an integer between 1 and 16");
          }
          count = args.count;
        }
        if (args.equip !== undefined && typeof args.equip !== "boolean") {
          return invalidParams(id, "equip must be a boolean");
        }
        const res = await callRunningGame(
          "craft_item",
          {
            recipeId: args.recipeId,
            itemId: args.itemId,
            itemName: args.itemName,
            count,
            equip: args.equip ?? true,
          },
          5000
        );
        if (!res.ok) return toolErrorResponse(id, res.error || "Crafting failed", res.data);
        return toolSuccessResponse(id, res.data);
      }

      if (name === "gameplay_plan") {
        const allowedKeys = new Set(["goal"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (args.goal !== undefined && (typeof args.goal !== "string" || args.goal.length > 160)) {
          return invalidParams(id, "goal must be a string up to 160 characters");
        }
        const goal = typeof args.goal === "string" && args.goal.trim() ? args.goal.trim() : "general survival and exploration";

        const [survivalRes, envRes, invRes, memory] = await Promise.all([
          callRunningGame("get_survival_status", {}, 4000),
          callRunningGame("observe_environment", { radius: 6, maxBlocks: 20, maxEntities: 10 }, 5000),
          callRunningGame("get_inventory", {}, 4000),
          fetchSessionMemory(),
        ]);

        if (!survivalRes.ok || !envRes.ok || !invRes.ok) {
          return toolErrorResponse(
            id,
            survivalRes.error || envRes.error || invRes.error || "Cannot generate plan without an active game session"
          );
        }

        const survival = survivalRes.data;
        const env = envRes.data;
        const inv = invRes.data;

        const urgentRisks: string[] = [...(survival.warnings || [])];
        const recommendedSteps: Array<{ priority: number; suggestedTool: string; rationale: string }> = [];
        let priority = 1;

        if (survival.isUnderwater && survival.air <= 8 && !survival.aquaticPerk) {
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: "move_player",
            rationale: `Low underwater oxygen (${survival.air}/20). Surface immediately with jump=true.`,
          });
        }
        if (survival.food <= 8 && Array.isArray(inv.food) && inv.food.length > 0) {
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: "select_item + interact",
            rationale: `Food is ${survival.food}/20; eat ${inv.food[0].name} from inventory.`,
          });
        }
        const hostiles = (env.nearbyEntities || []).filter((e: any) => e.classification === "hostile");
        if (hostiles.length > 0) {
          const nearest = hostiles[0];
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: nearest.distance <= 4.5 ? "attack" : "move_player",
            rationale: `${nearest.type} detected ${nearest.distance} blocks away (${nearest.direction?.relative || "nearby"}); engage or evade.`,
          });
        }
        if (Array.isArray(env.waterAndHazards) && env.waterAndHazards.some((h: any) => h.kind === "lava" || h.kind === "void_edge")) {
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: "look_around / move_player",
            rationale: "Avoid nearby lava or world void border while navigating.",
          });
        }

        if (Array.isArray(env.resourcesAndNotableBlocks) && env.resourcesAndNotableBlocks.length > 0) {
          const firstRes = env.resourcesAndNotableBlocks[0];
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: firstRes.distance <= 6.5 ? "break_block" : "navigate_to",
            rationale: `Nearest resource ${firstRes.name} at (${firstRes.position.x}, ${firstRes.position.y}, ${firstRes.position.z}), ${firstRes.distance} blocks (${firstRes.direction}).`,
          });
        }

        if (!inv.crafting?.tableRecipesAccessible && (inv.slots || []).some((s: any) => s.id === BlockType.WOOD && (s.quantity === null || s.quantity >= 4))) {
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: "craft_item",
            rationale: "At least 4 wood planks are available to craft a Crafting Table (crafting_table).",
          });
        }

        if (Array.isArray(env.nearbyStructures) && env.nearbyStructures.length > 0) {
          const nearestStruct = env.nearbyStructures[0];
          recommendedSteps.push({
            priority: priority++,
            suggestedTool: "navigate_to",
            rationale: `${nearestStruct.name} located ~${nearestStruct.distance} blocks (${nearestStruct.direction}) at (${nearestStruct.position.x}, ${nearestStruct.position.y}, ${nearestStruct.position.z}).`,
          });
        }

        if (recommendedSteps.length === 0) {
          recommendedSteps.push({
            priority: 1,
            suggestedTool: "look_around / move_player",
            rationale: `Explore surroundings toward goal "${goal}" while maintaining awareness of terrain.`,
          });
        }

        return toolSuccessResponse(id, {
          readOnly: true,
          executed: false,
          goal,
          urgentRisks,
          situationalSummary: {
            position: env.playerPosition,
            dimension: env.dimension,
            gameMode: env.gameMode,
            health: survival.health,
            food: survival.food,
            air: survival.air,
            biome: env.terrain?.biome,
            heldItem: inv.equipped?.heldItem,
            inventorySlotCount: inv.slotCount,
            nearbyResourcesCount: (env.resourcesAndNotableBlocks || []).length,
            nearbyEntitiesCount: (env.nearbyEntities || []).length,
            nearbyStructuresCount: (env.nearbyStructures || []).length,
          },
          recommendedSteps,
          sessionContext: {
            locationsVisitedCount: memory.locationsVisited.length,
            rememberedResourcesCount: memory.observedResources.length,
            knownObstaclesCount: memory.knownObstacles.length,
            recentActions: memory.recentActions.slice(-5),
            lastFailedAction: memory.lastFailedAction,
          },
        });
      }

      if (name === "execute_action_sequence") {
        const allowedKeys = new Set(["actions"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (!Array.isArray(args.actions) || args.actions.length < 1 || args.actions.length > MAX_SEQUENCE_STEPS) {
          return invalidParams(id, `actions must be an array of 1 to ${MAX_SEQUENCE_STEPS} steps`);
        }

        const validatedSteps: Array<{ tool: string; arguments: Record<string, any> }> = [];
        for (let i = 0; i < args.actions.length; i++) {
          const check = validateSequenceStep(args.actions[i], i);
          if (!check.ok || !check.tool) {
            return invalidParams(id, check.error || `Invalid action at index ${i}`);
          }
          validatedSteps.push({ tool: check.tool, arguments: check.arguments || {} });
        }

        const completed: Array<{ step: number; tool: string; ok: boolean; result: any }> = [];
        for (let i = 0; i < validatedSteps.length; i++) {
          const step = validatedSteps[i];
          const stepResp = await handleMcpRequest({
            jsonrpc: "2.0",
            id: null,
            method: "tools/call",
            params: { name: step.tool, arguments: step.arguments },
          });

          if (!stepResp || stepResp.error || stepResp.result?.isError) {
            let parsedErr: any = stepResp?.error?.message || "Step failed";
            const textPayload = stepResp?.result?.content?.[0]?.text;
            if (typeof textPayload === "string") {
              try {
                const j = JSON.parse(textPayload);
                parsedErr = j.error || parsedErr;
              } catch {}
            }
            return toolErrorResponse(id, `Sequence aborted at step ${i + 1} (${step.tool}): ${parsedErr}`, {
              failedStep: i + 1,
              failedTool: step.tool,
              completedCount: completed.length,
              completed,
            });
          }

          let parsedData: any = null;
          const textPayload = stepResp.result?.content?.[0]?.text;
          if (typeof textPayload === "string") {
            try {
              parsedData = JSON.parse(textPayload);
            } catch {
              parsedData = textPayload;
            }
          }
          completed.push({ step: i + 1, tool: step.tool, ok: true, result: parsedData });
        }

        return toolSuccessResponse(id, {
          ok: true,
          stepsRequested: validatedSteps.length,
          completedCount: completed.length,
          completed,
        });
      }

      if (name === "navigate_to") {
        const allowedKeys = new Set(["x", "z", "y", "tolerance", "maxDurationMs"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (typeof args.x !== "number" || !Number.isFinite(args.x) || typeof args.z !== "number" || !Number.isFinite(args.z)) {
          return invalidParams(id, "x and z must be finite numbers");
        }
        if (args.y !== undefined && (typeof args.y !== "number" || !Number.isFinite(args.y))) {
          return invalidParams(id, "y must be a finite number");
        }
        let tolerance = 2.0;
        if (args.tolerance !== undefined) {
          if (typeof args.tolerance !== "number" || !Number.isFinite(args.tolerance) || args.tolerance < 1.0 || args.tolerance > 5.0) {
            return invalidParams(id, "tolerance must be between 1.0 and 5.0");
          }
          tolerance = args.tolerance;
        }
        let maxDurationMs = 6000;
        if (args.maxDurationMs !== undefined) {
          if (typeof args.maxDurationMs !== "number" || !Number.isInteger(args.maxDurationMs) || args.maxDurationMs < 500 || args.maxDurationMs > 10000) {
            return invalidParams(id, "maxDurationMs must be an integer between 500 and 10000");
          }
          maxDurationMs = args.maxDurationMs;
        }

        const targetX = args.x;
        const targetZ = args.z;
        const targetY = args.y;

        const initialRes = await callRunningGame("get_player_state", {}, 4000);
        if (!initialRes.ok || !initialRes.data) {
          return toolErrorResponse(id, initialRes.error || "Game not connected or player state unavailable");
        }
        if (!initialRes.data.isAlive) {
          return toolErrorResponse(id, "Player is dead and cannot navigate");
        }

        const normalizeDeg = (deg: number) => {
          let d = ((deg + 180) % 360 + 360) % 360 - 180;
          if (d < -180) d += 360;
          return d;
        };

        const startedAt = Date.now();
        let currentState = initialRes.data;
        const startPos = currentState.position;
        let stepsTaken = 0;
        let stuckStreak = 0;
        let status: "arrived" | "stuck_aborted" | "max_duration_reached" = "max_duration_reached";
        const trace: Array<{ step: number; distanceBefore: number; moved: number; jump: boolean }> = [];

        while (true) {
          const pos = currentState.position;
          const dx = targetX - pos.x;
          const dz = targetZ - pos.z;
          const horizDist = Math.hypot(dx, dz);

          if (horizDist <= tolerance) {
            status = "arrived";
            break;
          }

          const elapsed = Date.now() - startedAt;
          const remainingMs = maxDurationMs - elapsed;
          if (remainingMs < 200 || stepsTaken >= 8) {
            status = "max_duration_reached";
            break;
          }

          // Align camera toward (targetX, targetZ): forward is (-sin(yaw), -cos(yaw))
          const desiredYawDeg = (Math.atan2(-dx, -dz) * 180) / Math.PI;
          const currentYawDeg = currentState.camera?.yawDeg ?? 0;
          let yawTurn = normalizeDeg(currentYawDeg - desiredYawDeg);

          if (Math.abs(yawTurn) > 6) {
            const firstTurn = Math.max(-MAX_YAW_DELTA_DEG, Math.min(MAX_YAW_DELTA_DEG, yawTurn));
            const look1 = await callRunningGame("look_around", { yawDeltaDeg: firstTurn, pitchDeltaDeg: 0 }, 4000);
            if (!look1.ok) {
              return toolErrorResponse(id, look1.error || "Navigation failed during camera alignment");
            }
            const remTurn = yawTurn - firstTurn;
            if (Math.abs(remTurn) > 6) {
              const secondTurn = Math.max(-MAX_YAW_DELTA_DEG, Math.min(MAX_YAW_DELTA_DEG, remTurn));
              const look2 = await callRunningGame("look_around", { yawDeltaDeg: secondTurn, pitchDeltaDeg: 0 }, 4000);
              if (!look2.ok) {
                return toolErrorResponse(id, look2.error || "Navigation failed during second camera alignment");
              }
            }
          }

          const budgetLeft = maxDurationMs - (Date.now() - startedAt);
          if (budgetLeft < 150) {
            status = "max_duration_reached";
            break;
          }
          const idealMs = Math.round((horizDist / 6.0) * 1000);
          const stepDurationMs = Math.max(150, Math.min(1000, budgetLeft, Math.max(200, idealMs)));
          const shouldJump = stuckStreak > 0;

          const moveRes = await callRunningGame(
            "move_player",
            { direction: "forward", durationMs: stepDurationMs, speed: 1.0, jump: shouldJump },
            stepDurationMs + 3500
          );
          if (!moveRes.ok || !moveRes.data) {
            return toolErrorResponse(id, moveRes.error || "Navigation aborted during movement", {
              stepsTaken,
              lastPosition: pos,
            });
          }

          stepsTaken += 1;
          const horizMoved = Number(moveRes.data.horizontalMoved ?? 0);
          trace.push({
            step: stepsTaken,
            distanceBefore: Number(horizDist.toFixed(2)),
            moved: horizMoved,
            jump: shouldJump,
          });

          if (horizMoved < 0.12) {
            stuckStreak += 1;
          } else {
            stuckStreak = 0;
          }

          const stateAfterRes = await callRunningGame("get_player_state", {}, 4000);
          if (!stateAfterRes.ok || !stateAfterRes.data) {
            return toolErrorResponse(id, stateAfterRes.error || "Lost game connection during navigation", {
              stepsTaken,
            });
          }
          currentState = stateAfterRes.data;
          if (!currentState.isAlive) {
            return toolErrorResponse(id, "Player died during navigation", {
              stepsTaken,
              position: currentState.position,
            });
          }

          const newDist = Math.hypot(targetX - currentState.position.x, targetZ - currentState.position.z);
          if (newDist <= tolerance) {
            status = "arrived";
            break;
          }
          if (stuckStreak >= 2) {
            status = "stuck_aborted";
            break;
          }
        }

        const finalPos = currentState.position;
        const remainingHorizontalDistance = Number(Math.hypot(targetX - finalPos.x, targetZ - finalPos.z).toFixed(2));
        const verticalDelta = targetY !== undefined ? Number((targetY - finalPos.y).toFixed(2)) : null;

        return toolSuccessResponse(id, {
          ok: true,
          arrived: status === "arrived",
          status,
          target: { x: targetX, z: targetZ, ...(targetY !== undefined ? { y: targetY } : {}) },
          tolerance,
          stepsTaken,
          elapsedMs: Date.now() - startedAt,
          startPosition: startPos,
          finalPosition: finalPos,
          remainingHorizontalDistance,
          ...(verticalDelta !== null ? { verticalDelta } : {}),
          trace,
        });
      }

      if (name === "control_autonomous_agent") {
        const allowedKeys = new Set(["action"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        const act = args.action;
        if (act !== "start" && act !== "stop" && act !== "status") {
          return invalidParams(id, "action must be start, stop, or status");
        }
        const callRes = await callRunningGame("control_autonomous_agent", { action: act }, 4000);
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to control autonomous agent");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "get_autonomous_agent_status") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_autonomous_agent_status takes no arguments");
        }
        const callRes = await callRunningGame("get_autonomous_agent_status", {}, 4000);
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to get autonomous agent status");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "pause_autonomous_agent") {
        const allowedKeys = new Set(["reason"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (args.reason !== undefined && typeof args.reason !== "string") {
          return invalidParams(id, "reason must be a string");
        }
        const callRes = await callRunningGame(
          "pause_autonomous_agent",
          args.reason ? { reason: args.reason.slice(0, 140) } : {},
          4000
        );
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to pause Autonomous 2.5");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "resume_autonomous_agent") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "resume_autonomous_agent takes no arguments");
        }
        const callRes = await callRunningGame("resume_autonomous_agent", {}, 4000);
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to resume Autonomous 2.5");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "stop_autonomous_agent") {
        const allowedKeys = new Set(["reason"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (args.reason !== undefined && typeof args.reason !== "string") {
          return invalidParams(id, "reason must be a string");
        }
        const callRes = await callRunningGame(
          "stop_autonomous_agent",
          args.reason ? { reason: args.reason.slice(0, 140) } : {},
          4000
        );
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to stop Autonomous 2.5");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "set_autonomous_agent_goal") {
        const allowedKeys = new Set(["goal", "mode", "priority", "target", "autoStart"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        if (typeof args.goal !== "string" || !args.goal.trim()) {
          return invalidParams(id, "goal must be a non-empty string");
        }
        if (args.mode !== undefined && !["local", "gemini", "hybrid"].includes(args.mode)) {
          return invalidParams(id, "mode must be one of: local, gemini, hybrid");
        }
        const validPriorities = new Set([
          "survival_danger",
          "stuck_recovery",
          "manual_goal",
          "resource_gathering",
          "task_execution",
          "autonomous_exploration",
        ]);
        if (args.priority !== undefined && (typeof args.priority !== "string" || !validPriorities.has(args.priority))) {
          return invalidParams(id, "Invalid priority value");
        }
        if (args.target !== undefined) {
          if (
            typeof args.target !== "object" ||
            args.target === null ||
            typeof args.target.x !== "number" ||
            !Number.isFinite(args.target.x) ||
            typeof args.target.z !== "number" ||
            !Number.isFinite(args.target.z)
          ) {
            return invalidParams(id, "target must include finite numeric x and z");
          }
          if (args.target.y !== undefined && (typeof args.target.y !== "number" || !Number.isFinite(args.target.y))) {
            return invalidParams(id, "target.y must be a finite number");
          }
          if (
            args.target.tolerance !== undefined &&
            (typeof args.target.tolerance !== "number" || args.target.tolerance < 1 || args.target.tolerance > 10)
          ) {
            return invalidParams(id, "target.tolerance must be between 1.0 and 10.0");
          }
        }
        if (args.autoStart !== undefined && typeof args.autoStart !== "boolean") {
          return invalidParams(id, "autoStart must be a boolean");
        }

        const callRes = await callRunningGame(
          "set_autonomous_agent_goal",
          {
            goal: args.goal.trim().slice(0, 140),
            ...(args.mode ? { mode: args.mode } : {}),
            ...(args.priority ? { priority: args.priority } : {}),
            ...(args.target ? { target: args.target } : {}),
            ...(args.autoStart !== undefined ? { autoStart: args.autoStart } : {}),
          },
          4500
        );
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to set autonomous goal");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "get_autonomous_agent_tasks") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_autonomous_agent_tasks takes no arguments");
        }
        const callRes = await callRunningGame("get_autonomous_agent_tasks", {}, 4000);
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to get autonomous agent tasks");
        return toolSuccessResponse(id, callRes.data);
      }

      if (name === "get_autonomous_agent_memory") {
        const allowedKeys = new Set(["limit"]);
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) return invalidParams(id, `Unexpected parameter: ${k}`);
        }
        let limit: number | undefined;
        if (args.limit !== undefined) {
          if (typeof args.limit !== "number" || !Number.isFinite(args.limit) || args.limit < 1 || args.limit > 40) {
            return invalidParams(id, "limit must be an integer between 1 and 40");
          }
          limit = Math.floor(args.limit);
        }
        const [callRes, sessionMem] = await Promise.all([
          callRunningGame("get_autonomous_agent_memory", limit !== undefined ? { limit } : {}, 4000),
          fetchSessionMemory(),
        ]);
        if (!callRes.ok) {
          return toolErrorResponse(id, callRes.error || "Failed to get autonomous agent memory", {
            bridgeSessionMemory: sessionMem,
          });
        }
        return toolSuccessResponse(id, {
          autonomousMemory: callRes.data,
          bridgeSessionMemory: sessionMem,
        });
      }

      if (name === "get_autonomous_agent_telemetry") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_autonomous_agent_telemetry takes no arguments");
        }
        const [callRes, bridgeStatus] = await Promise.all([
          callRunningGame("get_autonomous_agent_telemetry", {}, 4000),
          fetchLiveBridgeStatus(),
        ]);
        if (!callRes.ok) {
          return toolErrorResponse(id, callRes.error || "Failed to get autonomous agent telemetry", {
            bridge: bridgeStatus,
          });
        }
        return toolSuccessResponse(id, {
          ...callRes.data,
          mcpConnection: {
            connected: bridgeStatus.connected,
            sseStatus: bridgeStatus.sseStatus,
            worldLoaded: bridgeStatus.worldLoaded,
            isPlaying: bridgeStatus.isPlaying,
            lastCommandAt: bridgeStatus.lastCommandAt,
            lastSuccessfulCommandAt: bridgeStatus.lastSuccessfulCommandAt,
          },
        });
      }

      if (name === "get_autonomous_agent_decision") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_autonomous_agent_decision takes no arguments");
        }
        const callRes = await callRunningGame("get_autonomous_agent_decision", {}, 4000);
        if (!callRes.ok) return toolErrorResponse(id, callRes.error || "Failed to get autonomous decision");
        return toolSuccessResponse(id, callRes.data);
      }
      if (name === "get_game_connection_status") {
        if (Object.keys(args).length > 0) {
          return invalidParams(id, "get_game_connection_status takes no arguments");
        }
        const [bridgeStatus, memory] = await Promise.all([fetchLiveBridgeStatus(), fetchSessionMemory()]);
        return toolSuccessResponse(id, {
          mcpServer: {
            name: MCP_SERVER_INFO.name,
            version: MCP_SERVER_INFO.version,
            status: "running",
            toolsCount: MCP_TOOLS.length,
          },
          sseStatus: bridgeStatus.sseStatus,
          browserConnected: bridgeStatus.connected,
          disconnected: bridgeStatus.disconnected,
          worldLoaded: bridgeStatus.worldLoaded,
          isPlaying: bridgeStatus.isPlaying,
          world: bridgeStatus.world,
          bridge: {
            source: bridgeStatus.source,
            clientId: bridgeStatus.clientId,
            connectedAt: bridgeStatus.connectedAt,
            pendingCount: bridgeStatus.pendingCount,
            lastCommandAt: bridgeStatus.lastCommandAt,
            lastSuccessfulCommandAt: bridgeStatus.lastSuccessfulCommandAt,
          },
          sessionMemory: {
            sessionKey: memory.sessionKey,
            worldId: memory.worldId,
            locationsVisitedCount: memory.locationsVisited.length,
            observedResourcesCount: memory.observedResources.length,
            knownObstaclesCount: memory.knownObstacles.length,
            recentActionsCount: memory.recentActions.length,
          },
        });
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      };
    }

    case "resources/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: { resources: MCP_RESOURCES },
      };
    }

    case "resources/read": {
      const uri = String(req.params?.uri || "");
      if (uri === "voxel://project/metadata") {
        const meta = readJsonSafe("metadata.json") || {};
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(meta, null, 2) }],
          },
        };
      }
      if (uri === "voxel://blocks/catalog") {
        const catalog = getAllBlocksCatalog();
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(catalog, null, 2) }],
          },
        };
      }
      if (uri === "voxel://glama/claim") {
        const claim = readJsonSafe("public/.well-known/glama.json") || {};
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(claim, null, 2) }],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Resource not found: ${uri}` },
      };
    }

    case "prompts/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: { prompts: MCP_PROMPTS },
      };
    }

    case "prompts/get": {
      const name = String(req.params?.name || "");
      const args = (req.params?.arguments || {}) as Record<string, any>;
      if (name === "explore_voxel_architecture") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Architecture guide for Remix Alpha Mobile",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Inspect CLAUDE.md, App.tsx, components/VoxelWorld.tsx, textures.ts, constants.tsx, types.ts, and server.ts to understand how chunks, blocks, entities, and MCP/Gemini routes interact.",
                },
              },
            ],
          },
        };
      }
      if (name === "create_custom_block_guide") {
        const blockName = String(args.block_name || "CUSTOM_BLOCK").slice(0, 64);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: `Checklist for adding ${blockName}`,
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `To add ${blockName}: 1) Add enum value in types.ts, 2) Add color/name/drops in constants.tsx, 3) Add procedural texture in textures.ts, 4) Handle rendering/collision/placement in components/VoxelWorld.tsx, and 5) Verify with npm run lint and npm run build.`,
                },
              },
            ],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Prompt not found: ${name}` },
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
  }
}
