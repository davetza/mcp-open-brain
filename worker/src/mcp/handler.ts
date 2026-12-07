import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import type { Env } from "../env.js";
import { consoleLogger, safeLogValue } from "../log.js";
import { BrainClient, agentMemory } from "../brain/client.js";
import type { BrainProps } from "../oauth/grantProps.js";
import { READ_SCOPE, WRITE_SCOPE } from "../oauth/scopes.js";
import { scopeGate } from "./scopeGate.js";
import { TOOLS, callTool, toolAccess } from "./tools.js";

/**
 * `BrainProps` (imported from oauth/grantProps.ts) is what the OAuth provider
 * encrypts into the access token and hands us on `ctx.props`: `scope` is the
 * granted scope list persisted at consent time (completeAuthorization in
 * index.ts), `client_id` is backfilled by tokenExchangeCallback and is absent
 * on grants that have not refreshed yet.
 *
 * It is declared THERE, not here, because that module is what writes it —
 * a second local copy of the same wire shape would drift the first time a
 * field is added on only one side.
 */

/**
 * POST /mcp — the OAuth-protected MCP endpoint.
 *
 * The library validates the issued bearer BEFORE we are called. If we're here,
 * the token is valid; `ctx.props` carries whatever completeAuthorization() set
 * (`{ tenant: "david", scope: [...] }`). The granted scope drives write-tool
 * enforcement below.
 *
 * Stateless mode (sessionIdGenerator: undefined) + JSON response mode means one
 * POST = one JSON response. No SSE, no per-session state — matches hmrc-mcp.
 *
 * Unlike actual-mcp this worker does NOT pass through to a backend MCP server:
 * it IS the MCP server, running the Open Brain tools against Supabase.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // The OAuth provider validated the bearer before we were reached and set the
    // token's props on ctx.props. Extract the granted scope so tools can be
    // gated: read tools on READ_SCOPE, write tools on WRITE_SCOPE.
    const props = ((ctx as unknown as { props?: BrainProps }).props ?? {}) as BrainProps;
    const grantedScopes = Array.isArray(props.scope) ? props.scope : undefined;
    // Legacy tokens (issued before scope was persisted into props) carry no
    // scope array. SCOPE_FAIL_CLOSED="true" denies them EVERY classified tool
    // (reads included — see env.ts; this is deliberate, it makes the 401 fire on
    // a client's first call rather than only once it attempts a write); the
    // default "false" allows them (logged) until clients re-consent.
    const failClosed = (env.SCOPE_FAIL_CLOSED ?? "false").toLowerCase() === "true";

    // ── Pre-transport scope gate ────────────────────────────────────────────
    // MUST run before transport.handleRequest below: past that line the MCP SDK
    // owns the response and can only emit JSON-RPC (HTTP 200 + isError), which
    // no client treats as an auth failure. A denial has to be a real 401/403
    // with a WWW-Authenticate challenge to trigger re-auth. See scopeGate.ts.
    //
    // The body can only be read once, so buffer it here and rebuild the Request
    // for the transport.
    let gatedRequest = request;
    if (request.method === "POST") {
      const bodyText = await request.text();
      const denial = scopeGate({
        bodyText,
        grantedScopes,
        failClosed,
        publicHost: env.WORKER_PUBLIC_HOST,
        accessOf: toolAccess,
      });
      if (denial) {
        consoleLogger.info(
          `tool=${safeLogValue(denial.log.tool)} denied=missing-scope required=${denial.log.required} ` +
            `legacy=${denial.log.legacy} http=${denial.status}`,
        );
        return new Response(denial.body, {
          status: denial.status,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": denial.wwwAuthenticate,
            "Cache-Control": "no-store",
          },
        });
      }
      gatedRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyText,
      });
    }

    // Built only after the gate: a denied request must not pay for a Supabase
    // client it will never issue a query through.
    const brain = new BrainClient(env);
    const mem = agentMemory(env);

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const server = new Server(
      { name: "open-brain", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: rawArgs } = req.params;
      const started = Date.now();

      // Scope enforcement, symmetric: read tools require READ_SCOPE, write
      // tools require WRITE_SCOPE. Tokens WITH a scope array are enforced
      // strictly; legacy tokens WITHOUT one follow SCOPE_FAIL_CLOSED (see
      // above). Tools toolAccess() doesn't classify fall through unchanged
      // (callTool answers "Unknown tool").
      //
      // DEFENSE IN DEPTH: the pre-transport gate above should already have
      // rejected anything this branch would catch, with a visible 401/403.
      // This is the backstop for a request shape the gate fails to recognise —
      // the response is invisible to the client as auth failure, but the tool
      // still does not run. Do not delete it as "unreachable".
      const access = toolAccess(name);
      if (access !== undefined) {
        const required = access === "write" ? WRITE_SCOPE : READ_SCOPE;
        const legacyToken = grantedScopes === undefined;
        const denied = legacyToken ? failClosed : !grantedScopes.includes(required);
        if (denied) {
          consoleLogger.info(
            `tool=${safeLogValue(name)} denied=missing-scope required=${required} legacy=${legacyToken}`,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: `Permission denied: '${name}' requires the '${required}' scope, which this token does not carry. Re-authorize requesting ${access} access.`,
              },
            ],
            isError: true,
          };
        }
        if (legacyToken) {
          consoleLogger.warn(`tool=${safeLogValue(name)} legacy-token no-scope-in-props — allowing (SCOPE_FAIL_CLOSED=false; re-consent to enforce)`);
        }
      }

      const result = await callTool(brain, mem, name, (rawArgs ?? {}) as Record<string, unknown>);
      // Structured metadata only — NEVER log thought content.
      consoleLogger.info(
        `tool=${safeLogValue(name)} ok=${!result.isError} ms=${Date.now() - started}`,
      );
      return result;
    });

    await server.connect(transport);
    return transport.handleRequest(gatedRequest);
  },
};
