import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { handleMcpRequest, MCP_PROMPTS, MCP_RESOURCES, MCP_SERVER_INFO, MCP_TOOLS } from "./services/mcpCore";
import {
  dispatchGameCommand,
  getBridgeStatus,
  McpGameCommandAction,
  registerGameBridgeClient,
  submitGameBridgeResult,
} from "./services/mcpBridge";
import { mcpSessionMemory } from "./services/mcpSessionMemory";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const ACTIVE_GEMINI_FLASH_MODEL = "gemini-4-hydrogen";

function createGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function classifyGeminiError(error: unknown): { status: number; message: string; raw: string } {
  const err = error as any;
  const rawMsg = err instanceof Error ? err.message : String(error || "Gemini API error");
  const statusCode = Number(err?.status || err?.code || 500);
  const lower = rawMsg.toLowerCase();
  if (lower.includes("leaked")) {
    return {
      status: 403,
      message: "La API key de Gemini fue reportada como filtrada o bloqueada. Genera una nueva clave en Settings > Secrets.",
      raw: rawMsg,
    };
  }
  if (
    rawMsg.includes("PERMISSION_DENIED") ||
    rawMsg.includes("API_KEY_INVALID") ||
    lower.includes("api key not valid") ||
    lower.includes("api_key_invalid") ||
    statusCode === 403
  ) {
    return {
      status: 403,
      message: "API key de Gemini inválida o sin permisos. Verifica tu clave en Settings > Secrets.",
      raw: rawMsg,
    };
  }
  if (rawMsg.includes("RESOURCE_EXHAUSTED") || statusCode === 429) {
    return {
      status: 429,
      message: "Cuota de Gemini alcanzada temporalmente (429). Reintentando aprendizaje autónomo.",
      raw: rawMsg,
    };
  }
  if (rawMsg.includes("NOT_FOUND") || statusCode === 404) {
    return {
      status: 404,
      message: `Modelo ${ACTIVE_GEMINI_FLASH_MODEL} no disponible en esta cuenta.`,
      raw: rawMsg,
    };
  }
  return {
    status: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    message: rawMsg.slice(0, 240),
    raw: rawMsg,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/.well-known/glama.json", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.type("application/json").json({
      "$schema": "https://glama.ai/mcp/schemas/connector.json",
      claim: "glama_claim_FBrvf61EXYWCv0elw4i9_12OHF4rd4PB",
    });
  });

  app.options("/mcp", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    return res.status(204).end();
  });

  app.get("/mcp", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const accept = String(req.headers.accept || "");
    if (accept.includes("text/event-stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: endpoint\ndata: /mcp\n\n`);
      const keepAlive = setInterval(() => {
        res.write(`: keep-alive\n\n`);
      }, 25000);
      req.on("close", () => clearInterval(keepAlive));
      return;
    }
    return res.json({
      protocol: "mcp",
      transport: "streamable-http",
      serverInfo: MCP_SERVER_INFO,
      tools: MCP_TOOLS.map((t) => t.name),
      resources: MCP_RESOURCES.map((r) => r.uri),
      prompts: MCP_PROMPTS.map((p) => p.name),
    });
  });

  app.post("/mcp", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    const payload = req.body;
    try {
      if (Array.isArray(payload)) {
        const responses = (await Promise.all(payload.map((item) => handleMcpRequest(item)))).filter(
          (item): item is NonNullable<typeof item> => item !== null
        );
        if (responses.length === 0) return res.status(202).end();
        return res.json(responses);
      }
      const response = await handleMcpRequest(payload);
      if (!response) return res.status(202).end();
      return res.json(response);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Internal MCP error";
      return res.status(500).json({
        jsonrpc: "2.0",
        id: payload?.id ?? null,
        error: { code: -32603, message: msg },
      });
    }
  });

  // --- MCP Browser Game Bridge (SSE push + immediate result POST) ---
  app.get("/api/mcp-bridge/status", (_req, res) => {
    res.json(getBridgeStatus());
  });

  app.get("/api/mcp-bridge/events", (req, res) => {
    const clientId = typeof req.query.clientId === "string" ? req.query.clientId : "";
    const worldId = typeof req.query.worldId === "string" ? req.query.worldId : null;
    const worldName = typeof req.query.worldName === "string" ? req.query.worldName : null;
    const dimension = typeof req.query.dimension === "string" ? req.query.dimension : null;
    const gameMode = typeof req.query.gameMode === "string" ? req.query.gameMode : null;
    const isPlaying = req.query.isPlaying === "true" || Boolean(worldId);

    const cleanup = registerGameBridgeClient(clientId, res, {
      worldId,
      worldName,
      dimension,
      gameMode,
      isPlaying,
    });
    req.on("close", cleanup);
  });

  app.post("/api/mcp-bridge/result", (req, res) => {
    const { requestId, clientId, ok, data, error } = req.body || {};
    if (typeof requestId !== "string" || typeof clientId !== "string") {
      return res.status(400).json({ ok: false, error: "Missing requestId or clientId" });
    }
    const accepted = submitGameBridgeResult(requestId, clientId, {
      ok: Boolean(ok),
      data,
      error: typeof error === "string" ? error : undefined,
    });
    return res.status(accepted ? 200 : 404).json({ accepted });
  });

  app.get("/api/mcp-bridge/memory", (req, res) => {
    const remote = req.socket?.remoteAddress || req.ip || "";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!isLoopback) {
      return res.status(403).json({ ok: false, error: "Forbidden: loopback only" });
    }
    return res.json(mcpSessionMemory.getSnapshot());
  });

  app.post("/api/mcp-bridge/command", async (req, res) => {
    const remote = req.socket?.remoteAddress || req.ip || "";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!isLoopback) {
      return res.status(403).json({ ok: false, error: "Forbidden: loopback only" });
    }

    const { action, params, timeoutMs } = req.body || {};
    const validActions = new Set<McpGameCommandAction>([
      "get_player_state",
      "move_player",
      "look_around",
      "attack",
      "place_block",
      "interact",
      "observe_environment",
      "get_inventory",
      "select_item",
      "get_nearby_entities",
      "get_block_at",
      "break_block",
      "get_survival_status",
      "craft_item",
    ]);
    if (typeof action !== "string" || !validActions.has(action as McpGameCommandAction)) {
      return res.status(400).json({ ok: false, error: "Invalid bridge action" });
    }

    const result = await dispatchGameCommand(
      action as McpGameCommandAction,
      params && typeof params === "object" ? params : {},
      typeof timeoutMs === "number" ? timeoutMs : 6000
    );
    return res.status(result.ok ? 200 : 503).json(result);
  });

  app.get("/api/gemini/status", (_req, res) => {
    const hasKey = Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);
    res.json({
      configured: hasKey,
      model: ACTIVE_GEMINI_FLASH_MODEL,
      requestedFamily: "gemini-flash",
    });
  });

  app.post("/api/gemini/agent-step", async (req, res) => {
    const ai = createGeminiClient();
    if (!ai) {
      return res.status(503).json({
        error: "GEMINI_API_KEY no configurada en el servidor (Settings > Secrets).",
      });
    }

    try {
      const {
        agentName = "Gemini IA",
        lang = "es",
        position = { x: 0, y: 64, z: 0 },
        biome = "plains",
        distanceFromPlayer = 0,
        hp = 20,
        isNight = false,
        inWater = false,
        inLava = false,
        nearbyHostiles = 0,
        nearbyOres = [],
        nearbyLogs = 0,
        inventorySummary = {},
        memory = {},
        userPrompt = "",
      } = req.body || {};

      const responseLanguage = lang === "en" ? "English" : "Spanish";
      const systemInstruction =
        `You are ${agentName}, an independent autonomous reinforcement-learning AI player living inside a 3D infinite voxel world (Minecraft-style). ` +
        `You are NOT a follower pet — you roam freely as far as you want, explore distant lands, chop wood, dig proper 2-block-tall staircase mines down to rich layers (Y=12..18 for diamonds/redstone, Y=24..42 for iron/coal), fight hostile monsters, and build survival camps when needed. ` +
        `Analyze your sensory state, inventory, strategyScores (learned Q-values), and recentOutcomes rewards to decide your next optimal goal and a new concrete learnedLesson. ` +
        `Keep "thought" and "learnedLesson" concise (1 short sentence each) in ${responseLanguage}.`;

      const statePrompt = JSON.stringify({
        position,
        biome,
        distanceFromPlayer: Math.round(Number(distanceFromPlayer) || 0),
        hp,
        isNight,
        inWater,
        inLava,
        nearbyHostiles,
        nearbyOres,
        nearbyLogs,
        inventorySummary,
        xp: memory?.xp ?? 0,
        level: memory?.level ?? 1,
        deaths: memory?.deaths ?? 0,
        strategyScores: memory?.strategyScores ?? {},
        recentOutcomes: Array.isArray(memory?.recentOutcomes) ? memory.recentOutcomes.slice(-6) : [],
        learnedLessons: Array.isArray(memory?.learnedLessons) ? memory.learnedLessons.slice(-5) : [],
        playerChatInput: userPrompt || undefined,
      });

      const response = await ai.models.generateContent({
        model: ACTIVE_GEMINI_FLASH_MODEL,
        contents: `Current autonomous agent state and learning memory:\n${statePrompt}`,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              goal: {
                type: Type.STRING,
                enum: [
                  "explore_far",
                  "chop_trees",
                  "mine_surface",
                  "dig_mine",
                  "build_camp",
                  "hunt_mobs",
                  "escape_hazard",
                ],
              },
              targetY: { type: Type.INTEGER },
              headingDeg: { type: Type.INTEGER },
              caution: {
                type: Type.STRING,
                enum: ["low", "balanced", "high"],
              },
              thought: { type: Type.STRING },
              learnedLesson: { type: Type.STRING },
              chatReply: { type: Type.STRING },
              rewardAdjust: {
                type: Type.OBJECT,
                properties: {
                  explore_far: { type: Type.NUMBER },
                  chop_trees: { type: Type.NUMBER },
                  mine_surface: { type: Type.NUMBER },
                  dig_mine: { type: Type.NUMBER },
                  build_camp: { type: Type.NUMBER },
                  hunt_mobs: { type: Type.NUMBER },
                },
              },
            },
            required: ["goal", "targetY", "headingDeg", "caution", "thought", "learnedLesson"],
          },
        },
      });

      const text = response.text;
      if (!text) {
        return res.status(502).json({ error: "Empty response from Gemini." });
      }
      const parsed = JSON.parse(text);
      return res.json({
        model: ACTIVE_GEMINI_FLASH_MODEL,
        decision: parsed,
      });
    } catch (error) {
      const mapped = classifyGeminiError(error);
      if (mapped.status >= 500 && mapped.status !== 503) {
        console.error("[/api/gemini/agent-step]", mapped.status, mapped.message);
      }
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.post("/api/gemini/test", async (_req, res) => {
    const ai = createGeminiClient();
    if (!ai) {
      return res.status(503).json({
        ok: false,
        configured: false,
        model: ACTIVE_GEMINI_FLASH_MODEL,
        error: "GEMINI_API_KEY no configurada en el servidor (Settings > Secrets).",
      });
    }
    const started = Date.now();
    try {
      const response = await ai.models.generateContent({
        model: ACTIVE_GEMINI_FLASH_MODEL,
        contents: "Responde únicamente con: OK",
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          maxOutputTokens: 16,
        },
      });
      const text = (response.text || "").trim();
      return res.json({
        ok: true,
        configured: true,
        model: ACTIVE_GEMINI_FLASH_MODEL,
        latencyMs: Date.now() - started,
        sample: text || "OK",
      });
    } catch (error) {
      const mapped = classifyGeminiError(error);
      return res.status(mapped.status).json({
        ok: false,
        configured: true,
        model: ACTIVE_GEMINI_FLASH_MODEL,
        latencyMs: Date.now() - started,
        error: mapped.message,
      });
    }
  });

  app.post("/api/gemini/chat", async (req, res) => {
    const ai = createGeminiClient();
    if (!ai) {
      return res.status(503).json({
        error: "GEMINI_API_KEY no configurada en el servidor (Settings > Secrets).",
      });
    }

    try {
      const {
        message = "",
        history = [],
        playerName = "Jugador",
        worldName = "",
        gameMode = "",
        lang = "es",
        googleLinked = false,
        agentEnabled = false,
        agentStatus = "",
      } = req.body || {};

      const cleanMessage = String(message || "").trim().slice(0, 1200);
      if (!cleanMessage) {
        return res.status(400).json({ error: "Mensaje vacío." });
      }

      const responseLanguage = lang === "en" ? "English" : "Spanish";
      const systemInstruction =
        `Eres Gemini IA integrado dentro de Alpha Mobile Voxel Engine (un juego voxel 3D estilo Minecraft). ` +
        `Responde de forma clara, amigable y concisa (máximo 3-4 frases salvo que te pidan detalles) en ${responseLanguage}. ` +
        `Contexto actual del jugador: Nombre=${String(playerName).slice(0, 48)}, CuentaGoogle=${googleLinked ? "Conectada" : "Invitado/Local"}, ` +
        `MundoActual=${worldName ? String(worldName).slice(0, 48) : "En el Menú Principal"}, Modo=${gameMode || "menú"}, ` +
        `AgenteIA3D=${agentEnabled ? `Activo (${agentStatus || "en mundo"})` : "Desactivado"}. ` +
        `Conoces comandos útiles del juego (/day, /night, /heal, /gamemode creative|survival|spectator, /tp edge_farlands, /gemini on|minar|explorar|construir) y trucos de crafteo, minería y construcción.`;

      const contents: { role: "user" | "model"; parts: { text: string }[] }[] = [];
      if (Array.isArray(history)) {
        for (const item of history.slice(-10)) {
          const text = String(item?.text || "").trim().slice(0, 800);
          if (!text) continue;
          const role = item?.role === "assistant" ? "model" : "user";
          contents.push({ role, parts: [{ text }] });
        }
      }
      contents.push({ role: "user", parts: [{ text: cleanMessage }] });

      const response = await ai.models.generateContent({
        model: ACTIVE_GEMINI_FLASH_MODEL,
        contents,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          maxOutputTokens: 420,
        },
      });

      const reply = (response.text || "").trim();
      if (!reply) {
        return res.status(502).json({ error: "Respuesta vacía de Gemini." });
      }

      return res.json({
        model: ACTIVE_GEMINI_FLASH_MODEL,
        reply,
      });
    } catch (error) {
      const mapped = classifyGeminiError(error);
      if (mapped.status >= 500 && mapped.status !== 503) {
        console.error("[/api/gemini/chat]", mapped.status, mapped.message);
      }
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("/{*splat}", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ error: "Not found" });
      }
      return res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
