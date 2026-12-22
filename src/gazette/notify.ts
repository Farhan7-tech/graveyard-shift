/** Best effort, after both reports exist. Never log a URL, response or exception. */
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "../fs/atomic.js";

type Delivery = "disabled" | "sent" | "already sent" | "pending or uncertain" | "failed";

function endpoint(): string | undefined {
  const path = join(homedir(), ".config/graveyard-shift/discord.key");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  if (!file.isFile() || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) throw new Error("Unsafe permissions");
  const url = readFileSync(path, "utf8").trim();
  if (url.endsWith("/.") || url.endsWith("/..")) throw new Error("Invalid webhook");
  if (!/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(url)) throw new Error("Invalid webhook");
  return url + "?wait=true";
}

// The operator verifies access. Never probe a supplied URL or forward signed URLs, credentials or webhooks.
function reportLink(raw: string | undefined): string {
  if (!raw || raw.length > 700) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash ||
        /webhooks/i.test(u.pathname) || !u.hostname.includes(".") || /^(127\.|0\.)/.test(u.hostname)) return "";
    return `\nReport: <${u.href}>`;
  } catch {
    return "";
  }
}

async function post(url: string, content: string): Promise<boolean> {
  const send = () => fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  const response = await send();
  if (response.status >= 500 || response.status === 408) throw new Error("Delivery unconfirmed");
  if (response.status !== 429) return response.ok;
  const retry = Number(response.headers.get("retry-after") ?? "1");
  if (!Number.isFinite(retry) || retry < 0 || retry > 5) return false;
  await delay(Math.ceil(retry * 1000));
  const second = await send();
  if (second.status >= 500 || second.status === 408) throw new Error("Delivery unconfirmed");
  return second.ok;
}

export async function notifyMorning(stateDir: string, brief: string): Promise<Delivery> {
  try {
    const url = endpoint();
    if (!url) return "disabled";
    const marker = join(stateDir, ".gazette-delivery");
    // A crash or lost acknowledgement must not turn an ordinary restart into a duplicate post.
    try {
      writeFileSync(marker, "pending\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "failed";
      return readFileSync(marker, "utf8") === "sent\n" ? "already sent" : "pending or uncertain";
    }
    const content = `**Graveyard Shift**\n${brief}${reportLink(process.env["GAZETTE_REPORT_URL"])}`;
    try {
      if (await post(url, content)) {
        writeFileAtomic(marker, "sent\n");
        return "sent";
      }
      unlinkSync(marker);
      return "failed";
    } catch {
      return "pending or uncertain";
    }
  } catch {
    return "failed";
  }
}
