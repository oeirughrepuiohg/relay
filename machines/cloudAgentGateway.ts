import { createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The only part of Relay that Tailscale Funnel exposes to the internet. Anything not in `ROUTES`
 * is a 404 here and never reaches the backend, which serves the whole app on the same port.
 */
type Route = { readonly methods: readonly string[]; readonly kind: "mcp" | "oauth" | "approve" };

const ROUTES: Readonly<Record<string, Route>> = {
  "/mcp": { methods: ["GET", "POST", "DELETE"], kind: "mcp" },
  "/.well-known/oauth-protected-resource": { methods: ["GET"], kind: "oauth" },
  "/.well-known/oauth-protected-resource/mcp": { methods: ["GET"], kind: "oauth" },
  "/.well-known/oauth-authorization-server": { methods: ["GET"], kind: "oauth" },
  "/oauth/mcp/register": { methods: ["POST"], kind: "oauth" },
  "/oauth/mcp/authorize": { methods: ["GET"], kind: "oauth" },
  "/oauth/mcp/token": { methods: ["POST"], kind: "oauth" },
  "/oauth/mcp/revoke": { methods: ["POST"], kind: "oauth" },
  // The backend redirects `authorize` here. The web app's own page would need every asset public.
  "/connect-agent": { methods: ["GET", "POST"], kind: "approve" },
};

const SMALL_BODY_BYTES = 64 * 1024;
const MCP_BODY_BYTES = 16 * 1024 * 1024;
/** All request bodies held at once; one app's tool calls come nowhere near this. */
const BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_CONNECTIONS = 200;
/** Requests nobody has signed in for. They can never use up the connections of signed-in apps. */
const MAX_GUESTS = 64;
const MAX_GUESTS_PER_CLIENT = 12;
const GUEST_BODY_TIMEOUT_MS = 10_000;
const BODY_TIMEOUT_MS = 60_000;
/** Per path, so exhausting one leaves the other sign-in steps working. */
const SIGN_IN_REQUESTS_PER_MINUTE_PER_CLIENT = 30;
/** Each registration is stored, so these also have a limit across all clients. */
const REGISTRATIONS_PER_MINUTE = 60;
const MAX_KNOWN_TOKENS = 100;
/**
 * Codes from "Use in another app" name their level, and the backend redeems one only at that level.
 * A plain pairing code admits a device, so it is not accepted here.
 */
const CODE_LEVELS: Readonly<Record<string, string>> = {
  READ: "read-only",
  SUPERVISED: "approval-required",
  EDITS: "auto-accept-edits",
  AUTO: "auto",
  FULL: "full-access",
};
const APPROVAL_CODE = /^(READ|SUPERVISED|EDITS|AUTO|FULL)-[2-9A-HJ-NP-Z]{12}$/;

const REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "last-event-id",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
  "user-agent",
] as const;
const RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "location",
  "mcp-session-id",
  "mcp-protocol-version",
  "pragma",
  "retry-after",
  "www-authenticate",
] as const;

const AUTHORIZATION_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
] as const;

export type GatewayOptions = {
  /** Read per request: the backend can restart on another port. */
  readonly backendPort: () => Promise<number | null>;
  /** The public authority, such as `mac.tail1234.ts.net`, with a port unless it is 443. */
  readonly publicHost: string;
};

export type Gateway = { readonly port: number; readonly close: () => Promise<void> };

const pick = (headers: IncomingHttpHeaders, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])),
  );

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
  );

function send(
  response: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    // An answered request whose body never finishes arriving would keep its connection.
    ...(response.req.complete ? {} : { connection: "close" }),
    ...headers,
  });
  response.end(body);
}

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(
  request: IncomingMessage,
  limit: number,
  take: (bytes: number) => void = () => undefined,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Refused(413, "Too large");
    take((chunk as Buffer).length);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Tailscale sets this header itself, replacing any the caller sent. */
const clientOf = (request: IncomingMessage) => {
  const address = String(request.headers["x-forwarded-for"] ?? "").trim();
  // One IPv6 subscriber usually holds a whole /64.
  return address.includes(":") ? address.split(":").slice(0, 4).join(":") : address;
};

function page(title: string, content: string, redirectOrigin?: string) {
  return {
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{box-sizing:border-box;width:100%;max-width:26rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0 0 1rem}label{display:block;font-weight:600;margin-bottom:.375rem}
input{box-sizing:border-box;width:100%;font:1rem ui-monospace,monospace;padding:.625rem .75rem;border:1px solid GrayText;border-radius:.5rem;background:Field;color:FieldText}
.actions{display:flex;gap:.5rem;margin-top:1rem}button{font:inherit;padding:.5rem 1rem;border:1px solid GrayText;border-radius:.5rem;background:none;color:inherit;cursor:pointer}
button.primary{background:CanvasText;color:Canvas;border-color:CanvasText}.error{color:#c62828}@media(prefers-color-scheme:dark){.error{color:#ff8a80}}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Browsers apply form-action to the redirect that follows a submit, so name its origin.
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'${redirectOrigin ? ` ${redirectOrigin}` : ""}`,
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    },
  };
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  let windowStart = 0;
  const signIns = new Map<string, number>();
  const signInAllowed = (client: string, path: string) => {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      signIns.clear();
    }
    const count = (key: string) => {
      const next = (signIns.get(key) ?? 0) + 1;
      signIns.set(key, next);
      return next;
    };
    if (count(`${client} ${path}`) > SIGN_IN_REQUESTS_PER_MINUTE_PER_CLIENT) return false;
    return path !== "/oauth/mcp/register" || count(path) <= REGISTRATIONS_PER_MINUTE;
  };

  let guests = 0;
  const guestsOf = new Map<string, number>();
  const asGuest = async <A>(client: string, work: () => Promise<A>): Promise<A> => {
    const mine = guestsOf.get(client) ?? 0;
    if (guests >= MAX_GUESTS || mine >= MAX_GUESTS_PER_CLIENT) {
      throw new Refused(429, "Too many requests");
    }
    guests += 1;
    guestsOf.set(client, mine + 1);
    try {
      return await work();
    } finally {
      guests -= 1;
      const left = guestsOf.get(client)! - 1;
      if (left === 0) guestsOf.delete(client);
      else guestsOf.set(client, left);
    }
  };

  let buffered = 0;
  /** Holds the body for as long as `use` runs, within a time limit and the shared memory limit. */
  const withBody = async <A>(
    request: IncomingMessage,
    limits: { readonly bytes: number; readonly ms: number },
    use: (body: Buffer) => Promise<A>,
  ): Promise<A> => {
    let held = 0;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const body = await Promise.race([
        readBody(request, limits.bytes, (bytes) => {
          // A body that was given up on can still have a chunk on the way.
          if (done || buffered + bytes > BUFFERED_BYTES) throw new Refused(503, "Relay is busy");
          buffered += bytes;
          held += bytes;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Refused(408, "Too slow")), limits.ms);
        }),
      ]);
      return await use(body);
    } finally {
      clearTimeout(timer);
      done = true;
      buffered -= held;
    }
  };
  const GUEST_BODY = { bytes: SMALL_BODY_BYTES, ms: GUEST_BODY_TIMEOUT_MS };
  const APP_BODY = { bytes: MCP_BODY_BYTES, ms: BODY_TIMEOUT_MS };

  const forwardedHeaders = {
    host: options.publicHost,
    "x-forwarded-host": options.publicHost,
    "x-forwarded-proto": "https",
  };

  const postJson = async (port: number, path: string, payload: unknown) => {
    const body = Buffer.from(JSON.stringify(payload));
    return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            ...forwardedHeaders,
            "content-type": "application/json",
            "content-length": body.length,
          },
          timeout: 15_000,
        },
        (incoming) => {
          readBody(incoming, SMALL_BODY_BYTES)
            .then((bytes) => {
              const json: unknown = JSON.parse(bytes.toString("utf8"));
              resolve({
                status: incoming.statusCode ?? 502,
                json: typeof json === "object" && json !== null ? { ...json } : {},
              });
            })
            .catch(reject);
        },
      );
      upstream.on("timeout", () => upstream.destroy(new Error("Backend timed out")));
      upstream.on("error", reject);
      upstream.end(body);
    });
  };

  /** Hashes of tokens the backend accepted. It still checks every request; this only sets limits. */
  const known = new Set<string>();
  const tokenKey = (authorization: string) =>
    createHash("sha256").update(authorization).digest("hex");
  const remember = (key: string) => {
    known.delete(key);
    known.add(key);
    if (known.size > MAX_KNOWN_TOKENS) known.delete(known.values().next().value!);
  };
  /** Asks the backend with an empty message, which it refuses with 401 only for a bad token. */
  const accepts = (port: number, authorization: string) =>
    new Promise<boolean>((resolve, reject) => {
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            ...forwardedHeaders,
            authorization,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "content-length": 0,
          },
          timeout: 15_000,
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502;
          incoming.destroy();
          resolve(status !== 401 && status !== 403 && status < 500);
        },
      );
      upstream.on("timeout", () => upstream.destroy(new Error("Backend timed out")));
      upstream.on("error", reject);
      upstream.end();
    });

  const approve = async (
    request: IncomingMessage,
    response: ServerResponse,
    port: number,
    search: string,
  ) => {
    const form =
      request.method === "POST"
        ? new URLSearchParams(
            await withBody(request, GUEST_BODY, async (body) => body.toString("utf8")),
          )
        : null;
    const source = form ?? new URLSearchParams(search);
    const authorization = Object.fromEntries(
      AUTHORIZATION_PARAMS.flatMap((name) => {
        const value = source.get(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    const fail = (message: string) => {
      const { body, headers } = page("Can't connect this app", `<p>${escapeHtml(message)}</p>`);
      send(response, 400, body, headers);
    };
    const redirect = (location: string) =>
      send(response, 303, "", { location, "referrer-policy": "no-referrer" });

    // The backend checks the client and redirect address again here and on the decision.
    const details = await postJson(port, "/oauth/mcp/approval", authorization);
    if (typeof details.json.redirectTo === "string") return redirect(details.json.redirectTo);
    if (details.status !== 200 || authorization.redirect_uri === undefined) {
      return fail(
        typeof details.json.message === "string"
          ? details.json.message
          : "Start the sign-in again from the app.",
      );
    }

    let error = "";
    if (form !== null) {
      const code = (form.get("code") ?? "").trim().toUpperCase();
      const denied = form.get("action") === "deny";
      const level = CODE_LEVELS[APPROVAL_CODE.exec(code)?.[1] ?? ""];
      if (denied || level !== undefined) {
        const decision = await postJson(port, "/oauth/mcp/decision", {
          authorization,
          decision: denied ? { _tag: "deny" } : { _tag: "pairing-code", access: level, code },
        });
        if (typeof decision.json.redirectTo === "string") return redirect(decision.json.redirectTo);
        error =
          typeof decision.json.message === "string"
            ? decision.json.message
            : "That code did not work.";
      } else {
        error = "Paste the full code from Relay, such as READ-XXXXXXXXXXXX.";
      }
    }

    const hidden = Object.entries(authorization)
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
      .join("");
    const clientName = String(details.json.clientName ?? "An app");
    const { body, headers } = page(
      `Connect ${clientName} to Relay?`,
      `<p>It will be able to see your sessions on <b>${escapeHtml(options.publicHost)}</b>, and do what the code allows.</p>
<p>Access goes to <b>${escapeHtml(String(details.json.redirectHost ?? ""))}</b>. Anyone can pick the name “${escapeHtml(clientName)}”, so only continue if you started this there.</p>
<form method="post" action="/connect-agent">${hidden}<label for="code">Code from Relay</label><input id="code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" autofocus${error ? ' aria-invalid="true" aria-describedby="error"' : ""}>
${error ? `<p id="error" class="error" role="alert">${escapeHtml(error)}</p>` : ""}<div class="actions"><button class="primary" name="action" value="approve">Connect</button><button name="action" value="deny">Cancel</button></div></form>`,
      new URL(authorization.redirect_uri).origin,
    );
    send(response, error ? 400 : 200, body, headers);
  };

  const proxy = async (
    request: IncomingMessage,
    response: ServerResponse,
    port: number,
    path: string,
    body: Buffer,
  ) =>
    new Promise<void>((resolve) => {
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: request.method,
          headers: {
            ...pick(request.headers, REQUEST_HEADERS),
            ...forwardedHeaders,
            ...(body.length > 0 ? { "content-length": body.length } : {}),
          },
        },
        (incoming) => {
          if (incoming.statusCode === 401)
            known.delete(tokenKey(request.headers.authorization ?? ""));
          response.writeHead(incoming.statusCode ?? 502, {
            ...pick(incoming.headers, RESPONSE_HEADERS),
            "x-content-type-options": "nosniff",
          });
          // Send headers now: an event stream can stay silent for a long time.
          response.flushHeaders();
          incoming.pipe(response);
          incoming.on("error", () => response.destroy());
        },
      );
      upstream.on("error", () => send(response, 502, "Relay is not running.\n"));
      response.on("close", () => {
        upstream.destroy();
        resolve();
      });
      upstream.end(body);
    });

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const target = request.url ?? "";
    const queryAt = target.indexOf("?");
    const path = queryAt === -1 ? target : target.slice(0, queryAt);
    // Exact match on the raw path: encoded or dotted variants are not in the table.
    const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
    if (route === undefined) return send(response, 404, "Not found\n");
    if (request.headers.host?.toLowerCase() !== options.publicHost.toLowerCase()) {
      return send(response, 421, "Wrong host\n");
    }
    if (!route.methods.includes(request.method ?? "")) {
      return send(response, 405, "Method not allowed\n", { allow: route.methods.join(", ") });
    }
    const client = clientOf(request);
    if (route.kind !== "mcp" && !signInAllowed(client, path)) {
      return send(response, 429, "Too many requests\n", { "retry-after": "60" });
    }
    const port = await options.backendPort();
    if (port === null) return send(response, 503, "Relay is starting.\n", { "retry-after": "10" });
    if (route.kind === "approve") {
      return asGuest(client, () =>
        approve(request, response, port, queryAt === -1 ? "" : target.slice(queryAt)),
      );
    }
    const forward = (body: Buffer) => proxy(request, response, port, target, body);
    const authorization = request.headers.authorization ?? "";
    if (route.kind === "mcp" && /^Bearer \S+$/i.test(authorization)) {
      const key = tokenKey(authorization);
      if (known.has(key) || (await asGuest(client, () => accepts(port, authorization)))) {
        remember(key);
        return withBody(request, APP_BODY, forward);
      }
    }
    return asGuest(client, () => withBody(request, GUEST_BODY, forward));
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof Refused) {
        send(response, error.status, `${error.message}\n`, {
          connection: "close",
          ...(error.status === 413 ? {} : { "retry-after": "10" }),
        });
        return;
      }
      send(response, 502, "Relay could not answer.\n");
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
