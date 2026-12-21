import {OwnerVault} from "./owner-vault.ts";

export type OwnerConfig = {origin: string; clientId: string; ownerIds: string[]; vault: OwnerVault; clientSecret: () => Promise<string>};

/** Values are provided by the trusted process environment at startup. */
export function ownerConfig(env: NodeJS.ProcessEnv): OwnerConfig | undefined {
  const names = ["PERRY_OWNER_ORIGIN", "PERRY_OWNER_CLIENT_ID", "PERRY_OWNER_CLIENT_SECRET", "PERRY_OWNER_KEY_ID", "PERRY_OWNER_KEY", "PERRY_OWNER_IDS"] as const;
  if (names.every(name => env[name] === undefined)) return;
  if (names.some(name => !env[name])) throw new Error("Owner setup configuration is incomplete.");
  try {
    const origin = env.PERRY_OWNER_ORIGIN!, parsed = new URL(origin);
    if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password) throw new Error();
    const clientId = env.PERRY_OWNER_CLIENT_ID!;
    if (!/^[\x21-\x7e]{1,256}$/.test(clientId)) throw new Error();
    const secret = env.PERRY_OWNER_CLIENT_SECRET!;
    if (!/^[\x21-\x7e]{1,4096}$/.test(secret) || secret.includes("{{resolve:")) throw new Error();
    const encoded = env.PERRY_OWNER_KEY!;
    if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw new Error();
    const key = Buffer.from(encoded, "base64url");
    if (key.length !== 32 || key.toString("base64url") !== encoded) throw new Error();
    const ownerIds = env.PERRY_OWNER_IDS!.split(",");
    if (!ownerIds.length || ownerIds.length > 100 || new Set(ownerIds).size !== ownerIds.length
      || ownerIds.some(id => !/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new Error();
    const vault = new OwnerVault({activeKeyId: env.PERRY_OWNER_KEY_ID!, keys: new Map([[env.PERRY_OWNER_KEY_ID!, key]])});
    key.fill(0);
    return {origin, clientId, ownerIds, vault, clientSecret: async () => secret};
  } catch {throw new Error("Owner setup configuration is invalid.");}
}
