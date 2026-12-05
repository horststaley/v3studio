// What the Android app looked up and connected to, compared with the host inventory: the names from
// Android's network log, which the helper in scripts/android-connection-check/netlog writes out, and
// the flows from the first packet of each the app's uid sent, which iptables copies to tcpdump.
// scripts/android-connection-check.ts records both.

import { isReservedHost, type Inventory } from "./privacy-check.ts";

export type NetworkEvent =
  | {
      readonly type: "dns";
      readonly package: string;
      readonly time: number;
      readonly host: string;
      readonly addresses: ReadonlyArray<string>;
    }
  | {
      readonly type: "connect";
      readonly package: string;
      readonly time: number;
      /** "TCP", "UDP", or the protocol tcpdump names, such as "ICMP". */
      readonly protocol: string;
      readonly address: string;
      /** 0 for a protocol with no ports. */
      readonly port: number;
    };

export interface NetworkLog {
  readonly events: ReadonlyArray<NetworkEvent>;
  /** Batches the helper wrote; each ends with a `batch` line. */
  readonly batches: number;
  /** Batches Android no longer had when the helper asked for them, whose events are lost. */
  readonly lostBatches: number;
  /** The helper's line once it turned logging on: whether Android said logging is on. */
  readonly loggingEnabled: boolean | undefined;
}

/** A Java address without its IPv6 zone (`fe80::1%wlan0`), lowercased. */
export function plainAddress(address: string): string {
  return address.replace(/%.*$/, "").toLowerCase();
}

/** The helper's files/network.jsonl. A line that isn't one of its objects fails, as a garbled log can't be trusted. */
export function parseNetworkLog(text: string): NetworkLog {
  const events: Array<NetworkEvent> = [];
  let batches = 0;
  let lostBatches = 0;
  let loggingEnabled: boolean | undefined;
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const fail = () => {
      throw new Error(`network log line ${index + 1} isn't one the helper writes: ${line}`);
    };
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return fail();
    }
    const pkg = typeof value.package === "string" ? value.package : "(no package)";
    const time = typeof value.time === "number" ? value.time : 0;
    switch (value.type) {
      case "dns":
        if (typeof value.host !== "string" || !Array.isArray(value.addresses)) return fail();
        events.push({
          type: "dns",
          package: pkg,
          time,
          host: value.host.toLowerCase().replace(/\.$/, ""),
          addresses: value.addresses.map((address) => plainAddress(String(address))),
        });
        break;
      case "connect":
        if (typeof value.address !== "string" || typeof value.port !== "number") return fail();
        events.push({
          type: "connect",
          package: pkg,
          time,
          protocol: "TCP",
          address: plainAddress(value.address),
          port: value.port,
        });
        break;
      case "batch":
        batches += 1;
        if (typeof value.events !== "number" || value.events < 0) lostBatches += 1;
        break;
      case "started":
        loggingEnabled = value.logging === true;
        break;
      case "other":
        break;
      default:
        return fail();
    }
  }
  return { events, batches, lostBatches, loggingEnabled };
}

// `tcpdump -q -n -tt` of the first packet of each flow: `<time> IP[6] <source>.<port> > <dest>.<port>: tcp 0`,
// `...: UDP, length 1250`, or with no ports, `<time> IP <source> > <dest>: ICMP echo request, ...`.
const FLOW = /^(\d+(?:\.\d+)?) IP6? (\S+) > (\S+): (.*)$/;

/** The flows in tcpdump's output, as `pkg`'s connects. A line that names a flow tcpdump didn't decode fails. */
export function parseFlows(text: string, pkg: string): Array<NetworkEvent> {
  const events: Array<NetworkEvent> = [];
  for (const line of text.split("\n")) {
    if (!line.includes(" > ")) continue;
    const match = FLOW.exec(line.trim());
    if (match === null) throw new Error(`tcpdump line isn't a flow this check reads: ${line}`);
    const [, time, , destination, rest] = match as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    const protocol = /^tcp\b/.test(rest) ? "TCP" : /^UDP\b/.test(rest) ? "UDP" : undefined;
    const ported =
      protocol !== undefined
        ? /^(\d+\.\d+\.\d+\.\d+|[0-9a-f:]*:[0-9a-f:.]*)\.(\d+)$/i.exec(destination)
        : null;
    if (protocol !== undefined && ported === null)
      throw new Error(`tcpdump line has no destination port: ${line}`);
    events.push({
      type: "connect",
      package: pkg,
      time: Math.round(Number(time) * 1000),
      protocol: protocol ?? (rest.split(/[\s,]/)[0] ?? "").toUpperCase(),
      address: plainAddress(ported?.[1] ?? destination),
      port: ported === null ? 0 : Number(ported[2]),
    });
  }
  return events;
}

/** Every name each address was looked up as, by these events' lookups. */
export function namesByAddress(events: Iterable<NetworkEvent>): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.type !== "dns") continue;
    for (const address of event.addresses) {
      const set = names.get(address) ?? new Set<string>();
      set.add(event.host);
      names.set(address, set);
    }
  }
  return names;
}

/**
 * IPv6 addresses that carry traffic on to an IPv4 host: NAT64, 6to4 and Teredo. The static check counts them
 * reserved, but a connection to one reaches whatever host it translates to.
 */
const TRANSLATED = /^(?:64:ff9b:|2002:|2001:(?:0{0,4}:|:))/;

/** A host that isn't a third party's: a single label, or a reserved name or address. */
export function isLocalHost(host: string): boolean {
  if (!host.includes(".") && !host.includes(":")) return true;
  if (TRANSLATED.test(host)) return false;
  return isReservedHost(host);
}

export interface Observed {
  readonly host: string;
  /** "lookup", or the protocol and port reached, such as "TCP 443". */
  readonly kinds: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<string>;
  readonly audit?: ReadonlyArray<string>;
  /** Why the host fails the check; absent when the inventory lists it as contacted. */
  readonly problem?: string;
}

/**
 * The hosts `events` looked up or connected to outside the local network, each with the problem when the
 * inventory doesn't list it as contacted. A connection's host is a name its address was looked up as by the
 * same events, preferring a listed one, or the address itself when none was.
 */
export function compareWithInventory(
  inventory: Inventory,
  events: ReadonlyArray<NetworkEvent>,
): Array<Observed> {
  const seen = new Map<string, { kinds: Set<string>; packages: Set<string> }>();
  const add = (host: string, kind: string, pkg: string) => {
    const entry = seen.get(host) ?? { kinds: new Set(), packages: new Set() };
    entry.kinds.add(kind);
    entry.packages.add(pkg);
    seen.set(host, entry);
  };
  const names = namesByAddress(events);
  for (const event of events) {
    if (event.type === "dns") {
      if (!isLocalHost(event.host)) add(event.host, "lookup", event.package);
      continue;
    }
    if (isLocalHost(event.address)) continue;
    const kind = event.port === 0 ? event.protocol : `${event.protocol} ${event.port}`;
    const looked = [...(names.get(event.address) ?? [])].filter((name) => !isLocalHost(name));
    const listed = looked.find((name) => {
      const entry = inventory.hosts[name];
      return entry !== undefined && "audit" in entry;
    });
    if (listed !== undefined) add(listed, kind, event.package);
    else if (looked.length > 0) for (const name of looked) add(name, kind, event.package);
    else add(event.address, kind, event.package);
  }

  return [...seen.entries()]
    .map(([host, entry]): Observed => {
      const base = {
        host,
        kinds: [...entry.kinds].toSorted(),
        packages: [...entry.packages].toSorted(),
      };
      const listed = inventory.hosts[host];
      if (listed === undefined)
        return { ...base, problem: "not listed in docs/privacy/outbound-hosts.json" };
      if ("notContacted" in listed)
        return { ...base, problem: `listed as not contacted: ${listed.notContacted}` };
      return { ...base, audit: listed.audit };
    })
    .toSorted((a, b) => a.host.localeCompare(b.host));
}

/** The job summary's tables: the app's hosts, checked, then everyone else's, which the check only reports. */
export function formatReport(input: {
  readonly app: ReadonlyArray<Observed>;
  readonly others: ReadonlyArray<Observed>;
  readonly appPackage: string;
}): string {
  const row = (observed: Observed, checked: boolean) =>
    `| \`${observed.host}\` | ${observed.kinds.join(", ")} | ${observed.packages.map((p) => `\`${p}\``).join(", ")} | ${
      observed.problem !== undefined
        ? checked
          ? `**${observed.problem}**`
          : observed.problem
        : (observed.audit ?? []).join(", ")
    } |`;
  const table = (rows: ReadonlyArray<Observed>, checked: boolean) =>
    rows.length === 0
      ? "None."
      : [
          "| Host | What | Package | Inventory |",
          "| --- | --- | --- | --- |",
          ...rows.map((observed) => row(observed, checked)),
        ].join("\n");
  return [
    `### What \`${input.appPackage}\` looked up and connected to`,
    "",
    table(input.app, true),
    "",
    "### Everything else on the device, not checked",
    "",
    "Google Play services and Android's own services, among them what Play services does for the app.",
    "",
    table(input.others, false),
    "",
  ].join("\n");
}
