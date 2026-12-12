import type { PendingCosign } from "agentic-defi-off-chain";

// The app's co-sign queue lives on its server. The MCP process posts there
// only when the owner pasted this agent's token into the client config.
// The operator CLI's file queue is unchanged when those variables are unset.

export async function postApproval(url: string, token: string, pending: PendingCosign, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(pending),
  });
  if (!res.ok) throw new Error(`The app did not take the co-sign request (${res.status})`);
}

/** The vault record the app stored for this agent's token, still as JSON. */
export async function loadConnectedDeployment(approvalsUrl: string, token: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const origin = new URL(approvalsUrl).origin;
  const res = await fetchImpl(`${origin}/api/agent/deployment`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`The app did not return the vault (${res.status})`);
  const body = (await res.json()) as { record: unknown };
  return body.record;
}

export function approvalPosterFromEnv(env: NodeJS.ProcessEnv = process.env): ((p: PendingCosign) => Promise<void>) | undefined {
  const url = env.APP_APPROVALS_URL?.trim();
  const token = env.APP_AGENT_TOKEN?.trim();
  if (!url || !token) return undefined;
  return (p) => postApproval(url, token, p);
}
