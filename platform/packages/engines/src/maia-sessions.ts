import {
  MaiaClient,
  type MaiaClientOptions,
  type MaiaQueryInput,
  type MaiaQueryOptions,
  type MaiaQueryResult,
  type MaiaSession,
  type MaiaToolCall,
} from "./maia.js";

/**
 * MAIA session registry for the gateway.
 *
 * MAIA has no API keys and no OAuth: one logged-in browser session is one
 * upstream identity, and every `MAIA_AGENT_QUERY` carries its Supabase
 * `access_token`. Sessions are therefore supplied by the caller (the admin who
 * owns the account) and kept in memory for the lifetime of the process.
 *
 * What is deliberately *not* here:
 * - no persistence. A restart asks for the session again; a token on disk is a
 *   credential at rest with no refresh path.
 * - no refresh. Supabase refresh tokens are the browser's business; this
 *   process only forwards an access token the caller vouches for.
 * - no automatic re-login. There is no supported machine login (GoTrue offers
 *   email/password only, and no OAuth provider is enabled).
 */
export class MaiaSessionStore {
  private readonly sessions = new Map<string, { client: MaiaClient; label: string }>();

  /** Register (or replace) a session. `id` is the caller's handle for it. */
  set(id: string, session: MaiaSession, options: MaiaClientOptions & { label?: string } = {}): void {
    this.sessions.set(id, { client: new MaiaClient(session, options), label: options.label ?? id });
  }

  get(id: string): MaiaClient | undefined {
    return this.sessions.get(id)?.client;
  }

  list(): Array<{ id: string; label: string; workspaceId: string }> {
    return [...this.sessions.entries()].map(([id, entry]) => ({
      id,
      label: entry.label,
      workspaceId: entry.client.workspaceId,
    }));
  }

  delete(id: string): boolean {
    return this.sessions.delete(id);
  }

  /** First registered session, for callers that do not name one. */
  get default(): MaiaClient | undefined {
    const first = this.sessions.values().next();
    return first.done ? undefined : first.value.client;
  }
}

export type { MaiaClient, MaiaClientOptions, MaiaQueryInput, MaiaQueryOptions, MaiaQueryResult, MaiaSession, MaiaToolCall };
