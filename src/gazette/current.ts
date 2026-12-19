/**
 * Which certificate is current. Certificates are told apart by their full certificate id, never by directory name:
 * a reissued certificate lives in `certificates/<item>-<head8>` next to the superseded original, and both name the
 * same item. The supersession links come from the Gatekeeper summary when there is one; without it (or for a
 * certificate the summary does not mention) the certificate files alone decide, by a stated rule.
 */
import type { CertificateIndex, CertificateStatus, StateCertificate } from "./certificates.js";
import type { GatekeeperResult } from "./gatekeeper.js";

interface SummaryChain {
  /** predecessor id → successor id, or null when the summary says "superseded" without naming a successor. */
  readonly successor: Map<string, string | null>;
  readonly listedCurrent: Set<string>;
}

function chainOf(gatekeeper: GatekeeperResult): SummaryChain {
  const successor = new Map<string, string | null>();
  const listedCurrent = new Set<string>();
  if (gatekeeper.state !== "present") return { successor, listedCurrent };
  const listed = gatekeeper.summary.classes.flatMap((c) => c.certificates);
  for (const x of listed) {
    for (const predecessor of (x.supersedes ?? "").split(", ")) if (predecessor !== "") successor.set(predecessor, x.id);
  }
  for (const x of listed) {
    if (x.current === false && !successor.has(x.id)) successor.set(x.id, null);
    if (x.current === true && !successor.has(x.id)) listedCurrent.add(x.id);
  }
  return { successor, listedCurrent };
}

function checkedAt(cert: StateCertificate): string {
  const e = cert.file.external;
  return e.state === "recorded" ? e.checkedAt : "";
}

/** Rule for two live certificates of one item: listed current by the summary, then final, then the latest SonarQube check, then the smaller id. */
function better(chain: SummaryChain): (a: StateCertificate, b: StateCertificate) => number {
  const rank = (c: StateCertificate): number => (chain.listedCurrent.has(c.file.certificate_id) ? 0 : 1);
  return (a, b) =>
    rank(a) - rank(b) ||
    Number(a.file.provisional) - Number(b.file.provisional) ||
    checkedAt(b).localeCompare(checkedAt(a)) ||
    (a.file.certificate_id < b.file.certificate_id ? -1 : a.file.certificate_id > b.file.certificate_id ? 1 : 0);
}

export function buildCertificateIndex(certificates: readonly StateCertificate[], gatekeeper: GatekeeperResult): CertificateIndex {
  const chain = chainOf(gatekeeper);
  const successor = new Map(chain.successor);
  const byItem = new Map<string, StateCertificate[]>();
  for (const c of certificates) byItem.set(c.itemId, [...(byItem.get(c.itemId) ?? []), c]);
  for (const group of byItem.values()) {
    const live = group.filter((c) => !successor.has(c.file.certificate_id)).sort(better(chain));
    const [best, ...rest] = live;
    if (best !== undefined) for (const c of rest) successor.set(c.file.certificate_id, best.file.certificate_id);
  }
  const entries: CertificateStatus[] = certificates.map((cert) => {
    const id = cert.file.certificate_id;
    const provisional = cert.file.provisional;
    if (!successor.has(id)) return { cert, state: provisional ? "provisional" : "final", provisional, supersededBy: null };
    return { cert, state: "superseded", provisional, supersededBy: successor.get(id) ?? null };
  });
  const byId = new Map(entries.map((e) => [e.cert.file.certificate_id, e]));
  const currentByItem = new Map<string, CertificateStatus>();
  for (const e of entries) if (e.state !== "superseded") currentByItem.set(e.cert.itemId, e);
  return { entries, byId, currentByItem };
}

export function emptyCertificateIndex(): CertificateIndex {
  return { entries: [], byId: new Map(), currentByItem: new Map() };
}

export interface KillFacts {
  /** Distinct mutations newly killed by accepted tests. */
  readonly distinct: number;
  /** Of those, covered by a final certificate (SonarQube OK at the exact published head). Null when counted from the ledger. */
  readonly certified: number | null;
  /** Of those, covered only by provisional certificates. Null when counted from the ledger. */
  readonly provisional: number | null;
  readonly source: "certificates" | "ledger";
}

function killKeys(cert: StateCertificate): string[] {
  const { claimed, additionalKills } = cert.file.body;
  return [...claimed, ...(additionalKills ?? [])].filter((m) => m.after === "KILLED").map((m) => m.key);
}

/**
 * Distinct kills from the current certificates (claimed plus additional kills, each mutation key once). A state
 * without any current certificate falls back to the ledger's count, which has no certified/provisional split.
 */
export function killFacts(index: CertificateIndex, ledgerDistinct: number): KillFacts {
  const current = [...index.currentByItem.values()];
  if (current.length === 0) return { distinct: ledgerDistinct, certified: null, provisional: null, source: "ledger" };
  const all = new Set<string>();
  const certified = new Set<string>();
  for (const e of current) {
    for (const key of killKeys(e.cert)) {
      all.add(key);
      if (e.state === "final") certified.add(key);
    }
  }
  return { distinct: all.size, certified: certified.size, provisional: all.size - certified.size, source: "certificates" };
}
