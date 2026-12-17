export type OwnerAccess = {access: "read" | "manage" | "denied" | "unavailable" | "expired"};
export interface OwnerAccessRequest {
  appId: string; installationId: string; repoId: string; expectedUserId: string;
  designatedOwnerIds: readonly string[]; userToken: string; installationToken: string; fetch?: typeof fetch;
}

const id = /^[1-9][0-9]{0,15}$/;
const segment = /^[A-Za-z0-9_.-]{1,100}$/;
const loginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const maxPages = 10, perPage = 10, maxBody = 1024 * 1024, timeoutMs = 20_000;
class Unavailable extends Error {}
class Expired extends Error {}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Unavailable();
  return value as Record<string, unknown>;
}
function numericId(value: unknown): string {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Unavailable();
  return String(value);
}
function token(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
}

/** Installation token must be minted by trusted application configuration for installationId.
 * Callers must fence the session again after this fresh external access check. */
export async function checkOwnerAccess(input: OwnerAccessRequest): Promise<OwnerAccess> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (![input.appId, input.installationId, input.repoId, input.expectedUserId].every(value => typeof value === "string" && id.test(value) && Number.isSafeInteger(Number(value)))
      || !Array.isArray(input.designatedOwnerIds) || input.designatedOwnerIds.length > 100
      || !input.designatedOwnerIds.every(value => typeof value === "string" && id.test(value) && Number.isSafeInteger(Number(value)))
      || !token(input.userToken) || !token(input.installationToken)) throw new Unavailable();
    const perform = async (): Promise<OwnerAccess> => {
      const fetcher = input.fetch ?? fetch;
      async function request(path: string, credential: string, userCredential: boolean): Promise<Record<string, unknown>> {
        const url = "https://api.github.com" + path;
        const response = await fetcher(url, {method: "GET", redirect: "error", signal: controller.signal,
          headers: {accept: "application/vnd.github+json", authorization: `Bearer ${credential}`, "x-github-api-version": "2026-03-10"}});
        if (response.headers.has("x-github-sso")) throw new Unavailable();
        if (response.redirected || response.url && response.url !== url || response.status >= 300 && response.status < 400) throw new Unavailable();
        if (response.status === 401 && userCredential) throw new Expired();
        if (!response.ok || !response.body) throw new Unavailable();
        const chunks: Uint8Array[] = []; let size = 0;
        const reader = response.body.getReader();
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.byteLength;
            if (size > maxBody) throw new Unavailable();
            chunks.push(next.value);
          }
        } finally {reader.releaseLock();}
        return object(JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(Buffer.concat(chunks))));
      }
      async function find(path: string, key: string, credential: string, userCredential: boolean, target: string): Promise<Record<string, unknown> | null> {
        let seen = 0;
        for (let page = 1; page <= maxPages; page++) {
          const result = await request(`${path}?per_page=${perPage}&page=${page}`, credential, userCredential);
          if (!Number.isSafeInteger(result.total_count) || (result.total_count as number) < 0 || !Array.isArray(result[key]) || (result[key] as unknown[]).length > perPage) throw new Unavailable();
          const entries = result[key] as unknown[];
          if ((result.total_count as number) < seen + entries.length) throw new Unavailable();
          for (const entry of entries) {
            const row = object(entry);
            if (numericId(row.id) === target) return row;
          }
          seen += entries.length;
          if (seen >= (result.total_count as number)) return null;
          if (entries.length !== perPage) throw new Unavailable();
        }
        throw new Unavailable();
      }
      const user = await request("/user", input.userToken, true);
      if (numericId(user.id) !== input.expectedUserId) return {access: "denied"};
      if (typeof user.login !== "string" || !loginPattern.test(user.login)) throw new Unavailable();
      const installation = await find("/user/installations", "installations", input.userToken, true, input.installationId);
      if (!installation) return {access: "denied"};
      if (numericId(installation.app_id) !== input.appId || installation.suspended_at !== null) return {access: "denied"};
      const appRepo = await find("/installation/repositories", "repositories", input.installationToken, false, input.repoId);
      if (!appRepo) return {access: "denied"};
      if (typeof appRepo.full_name !== "string") throw new Unavailable();
      const parts = appRepo.full_name.split("/");
      if (parts.length !== 2 || parts.some(part => !segment.test(part) || part === "." || part === "..")) throw new Unavailable();
      const userRepo = await find(`/user/installations/${input.installationId}/repositories`, "repositories", input.userToken, true, input.repoId);
      if (!userRepo) return {access: "denied"};
      const permissions = object(userRepo.permissions);
      if (permissions.pull !== true) return {access: "denied"};
      if (!input.designatedOwnerIds.includes(input.expectedUserId)) return {access: "read"};
      const permission = await request(`/repos/${parts[0]}/${parts[1]}/collaborators/${user.login}/permission`, input.installationToken, false);
      if (numericId(object(permission.user).id) !== input.expectedUserId) throw new Unavailable();
      if (typeof permission.permission !== "string" || !["admin", "write", "read", "none"].includes(permission.permission)) throw new Unavailable();
      if (permission.permission === "none") return {access: "denied"};
      if (permission.permission === "admin") return {access: "manage"};
      if (["read", "triage", "write", "maintain"].includes(String(permission.permission))) return {access: "read"};
      throw new Unavailable();
    };
    return await Promise.race([perform(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {controller.abort(); reject(new Unavailable());}, timeoutMs);
    })]);
  } catch (error) {
    return {access: error instanceof Expired ? "expired" : "unavailable"};
  } finally {if (timer) clearTimeout(timer); controller.abort();}
}
