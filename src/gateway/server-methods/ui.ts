import type { GatewayRequestHandlers } from "./types.js";

/**
 * ui.command — Broadcast a UI command event to all connected WS clients.
 * Used by demo scripts and external tooling to control app panels.
 *
 * Params: { id: string, command: { name, panel?, text?, url?, files?, message?, level? }, sessionKey?: string }
 */
export const uiHandlers: GatewayRequestHandlers = {
  "ui.command": async ({ params, respond, context }) => {
    const id =
      (params.id as string) || `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const command = params.command as Record<string, unknown> | undefined;
    const sessionKey = (params.sessionKey as string) || "agent:operator:command";

    if (!command || typeof command.name !== "string") {
      respond(false, undefined, { code: -32602, message: "missing command.name" });
      return;
    }

    const payload = { id, command, sessionKey };
    context.broadcast("ui_command", payload);
    respond(true, { ok: true, id });
  },
};
