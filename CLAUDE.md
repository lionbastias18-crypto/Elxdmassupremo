# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) and MCP clients working with this repository.

## Project Overview

**Remix Alpha Mobile — volvio** is a Minecraft-alpha-inspired 3D voxel game built with React, TypeScript, Three.js (`@react-three/fiber`, `@react-three/drei`), Tailwind CSS, Express, Capacitor (Android), and optional Gemini AI + Firebase integrations.

## Common Commands

- `npm run dev` — Starts Express + Vite dev server on port `3000` (`tsx server.ts`).
- `npm run build` — Builds the frontend bundle into `dist/` (`vite build`).
- `npm run start` — Runs the production Express server (`NODE_ENV=production tsx server.ts`).
- `npm run lint` — Runs TypeScript type-checking (`tsc --noEmit`).
- `npm run mcp` — Runs the stdio Model Context Protocol server (`tsx mcp-server.ts`).
- `npm run android:sync` — Builds web assets and syncs Capacitor Android (`vite build && npx cap sync`).

## Architecture & Key Files

- `App.tsx` — Main UI shell, menus, inventory/hotbar, modals, touch/PS4 controls, world & profile management.
- `components/VoxelWorld.tsx` — Core 3D engine: chunk generation, block meshes/raycasting/collision, fluid/fire simulation, villagers/mobs, beds, portals, and player physics.
- `components/CharacterModel.tsx` — Player and held-item 3D meshes.
- `components/GeminiAutonomousAgent.tsx` — Autonomous in-world AI player powered by `/api/gemini/agent-step`.
- `types.ts` & `constants.tsx` — `BlockType` enum, `EntityType`, colors, names, food stats, spawn eggs, and block drop tables.
- `textures.ts` — Procedural pixel-art block textures and material cache.
- `server.ts` — Express server providing Vite middleware / static serving, Gemini API proxy (`/api/gemini/*`), Glama verification (`/.well-known/glama.json`), and Streamable HTTP MCP endpoint (`/mcp`).
- `mcp-server.ts` & `services/mcpCore.ts` — MCP JSON-RPC 2.0 server (stdio and HTTP) exposing project metadata, block catalog search, game commands, and Gemini status tools.

## MCP & Glama Connector Setup

- **Remote HTTP MCP Endpoint**: `POST /mcp` (discovery/SSE on `GET /mcp`).
- **Local Stdio MCP Server**: `npx tsx mcp-server.ts` (configured in `.mcp.json`).
- **Glama Verification**: `/.well-known/glama.json` and root `glama.json`.
- Never commit secrets or API keys (`GEMINI_API_KEY` belongs in server environment variables).
