// What the built app's processes looked up and connected to, read from strace logs and the DNS
// recorder, and compared with the host inventory (docs/privacy/outbound-hosts.json).
import { isReservedHost, type Inventory } from "./privacy-check.ts";

// DNS messages (RFC 1035): the question and the address answers, enough to name each address.

export interface DnsRecord {
  readonly name: string;
  readonly type: number;
  /** An A or AAAA record's address, or a CNAME record's target. */
  readonly data?: string;
}

export interface DnsMessage {
  readonly id: number;
  readonly isResponse: boolean;
  readonly rcode: number;
  readonly questions: ReadonlyArray<DnsRecord>;
  readonly answers: ReadonlyArray<DnsRecord>;
}

export const DNS_TYPE = { A: 1, CNAME: 5, PTR: 12, AAAA: 28 } as const;

function readName(message: Uint8Array, start: number): { name: string; next: number } {
  const labels: Array<string> = [];
  let offset = start;
  let next: number | undefined;
  for (let jumps = 0; ;) {
    const length = message[offset];
    if (length === undefined) throw new Error("DNS name runs past the message");
    if (length === 0) {
      next ??= offset + 1;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      const low = message[offset + 1];
      if (low === undefined) throw new Error("DNS name pointer runs past the message");
      if (++jumps > 64) throw new Error("DNS name pointers loop");
      next ??= offset + 2;
      offset = ((length & 0x3f) << 8) | low;
      continue;
    }
    if (offset + 1 + length > message.length) throw new Error("DNS label runs past the message");
    labels.push(Buffer.from(message.subarray(offset + 1, offset + 1 + length)).toString("latin1"));
    offset += 1 + length;
  }
  return { name: labels.join(".").toLowerCase(), next };
}

function formatIpv6(bytes: Uint8Array): string {
  const groups = Array.from({ length: 8 }, (_, i) =>
    ((bytes[2 * i]! << 8) | bytes[2 * i + 1]!).toString(16),
  );
  return compressIpv6(groups);
}

function compressIpv6(groups: ReadonlyArray<string>): string {
  let best = { start: -1, length: 0 };
  for (let i = 0; i < groups.length;) {
    if (groups[i] !== "0") {
      i++;
      continue;
    }
    let j = i;
    while (j < groups.length && groups[j] === "0") j++;
    if (j - i > best.length && j - i > 1) best = { start: i, length: j - i };
    i = j;
  }
  if (best.start < 0) return groups.join(":");
  const head = groups.slice(0, best.start).join(":");
  const tail = groups.slice(best.start + best.length).join(":");
  return `${head}::${tail}`;
}

/** Decodes a DNS message's header, questions and answers; other sections are left out. */
export function parseDnsMessage(message: Uint8Array): DnsMessage {
  if (message.length < 12) throw new Error("DNS message shorter than its header");
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const flags = view.getUint16(2);
  const questionCount = view.getUint16(4);
  const answerCount = view.getUint16(6);
  let offset = 12;
  const questions: Array<DnsRecord> = [];
  for (let i = 0; i < questionCount; i++) {
    const { name, next } = readName(message, offset);
    if (next + 4 > message.length) throw new Error("DNS question runs past the message");
    questions.push({ name, type: view.getUint16(next) });
    offset = next + 4;
  }
  const answers: Array<DnsRecord> = [];
  for (let i = 0; i < answerCount; i++) {
    const { name, next } = readName(message, offset);
    if (next + 10 > message.length) throw new Error("DNS answer runs past the message");
    const type = view.getUint16(next);
    const length = view.getUint16(next + 8);
    const start = next + 10;
    if (start + length > message.length) throw new Error("DNS answer data runs past the message");
    const data = message.subarray(start, start + length);
    if (type === DNS_TYPE.A && length === 4) answers.push({ name, type, data: data.join(".") });
    else if (type === DNS_TYPE.AAAA && length === 16)
      answers.push({ name, type, data: formatIpv6(data) });
    else if (type === DNS_TYPE.CNAME)
      answers.push({ name, type, data: readName(message, start).name });
    else answers.push({ name, type });
    offset = start + length;
  }
  return {
    id: view.getUint16(0),
    isResponse: (flags & 0x8000) !== 0,
    rcode: flags & 0xf,
    questions,
    answers,
  };
}

/** A minimal response to `query` with the given rcode and no answers (3 is NXDOMAIN). */
export function dnsErrorResponse(query: Uint8Array, rcode: number): Uint8Array {
  const { next } = readName(query, 12);
  const response = Buffer.from(query.subarray(0, next + 4));
  // QR set, opcode and RD kept, RA set; one question, nothing else.
  response[2] = 0x80 | (query[2]! & 0x79);
  response[3] = 0x80 | (rcode & 0xf);
  response.writeUInt16BE(1, 4);
  response.writeUInt32BE(0, 6);
  response.writeUInt16BE(0, 10);
  return response;
}

/** The names looked up that answered with each address, following CNAME chains. */
export function namesByAddress(responses: Iterable<DnsMessage>): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const response of responses) {
    for (const question of response.questions) {
      const chain = new Set([question.name]);
      for (const answer of response.answers)
        if (answer.type === DNS_TYPE.CNAME && answer.data && chain.has(answer.name))
          chain.add(answer.data);
      for (const answer of response.answers) {
        if ((answer.type !== DNS_TYPE.A && answer.type !== DNS_TYPE.AAAA) || !answer.data) continue;
        if (!chain.has(answer.name)) continue;
        const set = names.get(answer.data) ?? new Set<string>();
        set.add(question.name);
        names.set(answer.data, set);
      }
    }
  }
  return names;
}

// strace logs, written with -f -ttt -yy and execve, connect, the sends that can carry an address, and
// the process-creating calls traced.

export interface TracedConnect {
  readonly pid: number;
  readonly time: number;
  readonly protocol: string;
  readonly address: string;
  readonly port: number;
  /** A send, rather than a connect. */
  readonly sent: boolean;
  /** A connect that returned an error; a UDP socket it leaves unconnected can't send. */
  readonly failed: boolean;
  /** The socket's own port, when the fd's note shows one: a socket not yet bound has none. */
  readonly localPort?: number;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface TraceLog {
  /** Every pid (thread or process) the log shows. */
  readonly pids: ReadonlySet<number>;
  readonly connects: ReadonlyArray<TracedConnect>;
  /** Names the process a pid ran at a given time, from its last execve or its parent's. */
  readonly describe: (pid: number, time: number) => string;
}

interface Image {
  readonly pid: number;
  readonly time: number;
  /** The program executed, then its arguments after argv[0]. */
  readonly argv: ReadonlyArray<string>;
}

const SELF_EXE = "/proc/self/exe";
const LINE = /^(\d+)\s+(\d+\.\d+)\s+(.*)$/;
const RESUMED = /^<\.\.\. (\w+) resumed>/;
const RESULT = /\)\s+=\s+(-?\d+)(?:<[^>]*>)?(?:\s.*)?$/;
// A connect, or a send: -yy writes the socket in the fd's note, with a connected socket's two ends
// joined by "->". A send names its destinations itself (sendto's address, or each message's
// msg_name in sendmsg and sendmmsg) when its UDP socket isn't connected, and otherwise goes to the
// note's far end.
const SOCKET_CALL = /^(connect|sendto|sendmsg|sendmmsg)\(\d+(?:<([A-Za-z0-9]+)((?:->|[^>])*)>)?, /;
const ADDRESS =
  /\{sa_family=AF_INET, sin_port=htons\((\d+)\), sin_addr=inet_addr\("([\d.]+)"\)|\{sa_family=AF_INET6, sin6_port=htons\((\d+)\), .*?inet_pton\(AF_INET6, "([0-9a-fA-F:.]+)"/g;
const PEER = /->(?:\[([0-9a-fA-F:.]+)\]|([\d.]+)):(\d+)\]$/;
const LOCAL = /^:\[(?:\[[0-9a-fA-F:.]+\]|[\d.]+):(\d+)(?:->|\]$)/;

/**
 * Whether parseTraceLog uses a line: it skips sends that reach no address, most of a log, but keeps
 * the first half of a send strace split that isn't on a UNIX or netlink socket, for its socket.
 */
export function keepTraceLine(line: string): boolean {
  return (
    !/^\d+\s+\S+\s+(?:<\.\.\. )?send(?:to|msg|mmsg)\b/.test(line) ||
    line.includes("{sa_family=AF_INET") ||
    /<UDP(?:v6)?:\[\S*?->/.test(line) ||
    (line.endsWith("<unfinished ...>") && !/send\w*\(\d+<(?:UNIX|NETLINK)/.test(line))
  );
}
const EXECVE = /^execve\("((?:[^"\\]|\\.)*)", \[(.*?)\](?:\.\.\.)?, /;
const STRING = /"((?:[^"\\]|\\.)*)"/g;

const unescape = (text: string) =>
  text.replace(/\\(x[0-9a-fA-F]{2}|[0-7]{1,3}|.)/g, (_, code: string) =>
    code.startsWith("x")
      ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
      : /^[0-7]+$/.test(code)
        ? String.fromCharCode(Number.parseInt(code, 8))
        : (({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[code] ?? code),
  );

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** A short name for a command: its program, and what tells its processes apart. */
export function describeCommand(argv: ReadonlyArray<string>): string {
  const [program = "?", ...args] = argv;
  const base = basename(program);
  const type = args.find((arg) => arg.startsWith("--type="));
  if (type !== undefined) {
    const sub = args.find((arg) => arg.startsWith("--utility-sub-type="));
    return [base, type, sub].filter(Boolean).join(" ");
  }
  const words = args
    .slice(0, 3)
    .map((arg) => (arg.startsWith("/") ? basename(arg) : arg))
    .map((arg) => (arg.length > 40 ? `${arg.slice(0, 40)}...` : arg));
  return [base, ...words].join(" ");
}

/** Normalizes IPv4-mapped IPv6 addresses to IPv4. */
export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return (mapped?.[1] ?? address).toLowerCase();
}

export function parseTraceLog(text: string): TraceLog {
  const pids = new Set<number>();
  const connects: Array<Mutable<TracedConnect>> = [];
  const pendingConnect = new Map<number, Mutable<TracedConnect>>();
  const pendingSend = new Map<number, string>();
  const sentTo = new Set<string>();
  const execs = new Map<number, Array<Image>>();
  const parents = new Map<number, { parent: number; time: number }>();
  const pendingExec = new Map<number, Image>();
  const pendingClone = new Map<number, number>();

  const addChild = (parent: number, child: number, time: number) => {
    pids.add(child);
    if (!parents.has(child)) parents.set(child, { parent, time });
  };
  const addExec = (pid: number, exec: Image) => {
    const list = execs.get(pid) ?? [];
    list.push(exec);
    execs.set(pid, list);
  };

  for (const line of text.split("\n")) {
    const match = LINE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const time = Number(match[2]);
    let call = match[3]!;
    pids.add(pid);
    let resumed = RESUMED.exec(call)?.[1];
    const result = RESULT.exec(call)?.[1];
    // A send strace split rejoins its halves, as the destinations can be in either.
    if (resumed !== undefined && /^send(?:to|msg|mmsg)$/.test(resumed)) {
      call = (pendingSend.get(pid) ?? `${resumed}(0, `) + call.replace(RESUMED, "").trimStart();
      pendingSend.delete(pid);
      resumed = undefined;
    }

    if (resumed !== undefined) {
      if (resumed === "execve") {
        const pending = pendingExec.get(pid);
        pendingExec.delete(pid);
        if (pending && result === "0") addExec(pid, pending);
      } else if (/^(clone3?|v?fork)$/.test(resumed) && result !== undefined && Number(result) > 0) {
        addChild(pid, Number(result), pendingClone.get(pid) ?? time);
        pendingClone.delete(pid);
      } else if (resumed === "connect") {
        const pending = pendingConnect.get(pid);
        pendingConnect.delete(pid);
        if (pending) pending.failed = result !== "0";
      }
      continue;
    }

    const exec = EXECVE.exec(call);
    if (exec) {
      const program = unescape(exec[1]!);
      const args = Array.from(exec[2]!.matchAll(STRING), (item) => unescape(item[1]!)).slice(1);
      const image = { pid, time, argv: [program, ...args] };
      if (call.endsWith("<unfinished ...>")) pendingExec.set(pid, image);
      else if (result === "0") addExec(pid, image);
      continue;
    }
    if (/^(clone3?|v?fork)\(/.test(call)) {
      if (call.endsWith("<unfinished ...>")) pendingClone.set(pid, time);
      else if (result !== undefined && Number(result) > 0) addChild(pid, Number(result), time);
      continue;
    }
    const socketCall = SOCKET_CALL.exec(call);
    if (socketCall) {
      const [head, name, kind, note] = socketCall;
      const protocol = kind?.replace(/v6$/, "") ?? "?";
      const sent = name !== "connect";
      if (sent && call.endsWith("<unfinished ...>"))
        pendingSend.set(pid, call.replace(/\s*<unfinished \.\.\.>$/, " "));
      const destinations: Array<{ address: string; port: number }> = [];
      for (const match of call.slice(head.length).matchAll(ADDRESS)) {
        destinations.push({ address: match[2] ?? match[4]!, port: Number(match[1] ?? match[3]) });
        if (!sent) break;
      }
      const peer = sent && protocol === "UDP" ? PEER.exec(note ?? "") : null;
      const local = LOCAL.exec(note ?? "")?.[1];
      if (destinations.length === 0 && peer)
        destinations.push({ address: peer[1] ?? peer[2]!, port: Number(peer[3]) });
      for (const { address, port } of destinations) {
        const traced = {
          pid,
          time,
          protocol,
          port,
          address: plainAddress(address),
          sent,
          failed: !sent && result !== "0",
          ...(local === undefined ? {} : { localPort: Number(local) }),
        };
        if (!sent && call.endsWith("<unfinished ...>")) pendingConnect.set(pid, traced);
        // A send repeats for every datagram: keep each process's first to each destination from
        // each port, but every DNS query, as each lookup is tied to its sender by port and time.
        const key = `${pid} ${protocol} ${local} ${traced.address} ${port}`;
        if (!sent || port === 53) connects.push(traced);
        else if (!sentTo.has(key)) {
          sentTo.add(key);
          connects.push(traced);
        }
      }
    }
  }

  // The image a pid ran at a time: its own last execve, or its parent's when it forked.
  const imageAt = (pid: number, time: number): Image | undefined => {
    for (let current = pid, at = time, depth = 0; depth < 256; depth++) {
      const exec = execs
        .get(current)
        ?.filter((entry) => entry.time <= at)
        .at(-1);
      if (exec) return exec;
      const parent = parents.get(current);
      if (!parent) return undefined;
      current = parent.parent;
      at = Math.min(at, parent.time);
    }
    return undefined;
  };
  // Chromium and Electron start their children through /proc/self/exe: name the program it was.
  const programAt = (pid: number, time: number, depth = 0): string | undefined => {
    const image = imageAt(pid, time);
    if (image?.argv[0] !== SELF_EXE || depth > 16) return image?.argv[0];
    return programAt(image.pid, image.time - 1e-6, depth + 1) ?? SELF_EXE;
  };
  const describe = (pid: number, time: number): string => {
    const image = imageAt(pid, time);
    if (!image) return `pid ${pid}`;
    return describeCommand([programAt(pid, time) ?? image.argv[0]!, ...image.argv.slice(1)]);
  };

  return { pids, connects, describe };
}

// The comparison with the inventory.

export interface Lookup {
  readonly name: string;
  readonly process: string;
}

export interface Connection {
  readonly address: string;
  readonly port: number;
  readonly protocol: string;
  readonly process: string;
  /** A send, which a probe never is. */
  readonly sent?: boolean;
  /** A connect that returned an error. */
  readonly failed?: boolean;
}

export interface Observed {
  readonly host: string;
  /** "lookup", or the protocol and port connected to, such as "TCP 443". */
  readonly kinds: ReadonlyArray<string>;
  readonly processes: ReadonlyArray<string>;
  readonly audit?: ReadonlyArray<string>;
  /** Why the host fails the check; absent when the inventory lists it as contacted. */
  readonly problem?: string;
}

/** Reverse lookups name an address; give it back, so local addresses count as local. */
export function lookupHost(name: string): string {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\.in-addr\.arpa$/.exec(name);
  if (v4) return `${v4[4]}.${v4[3]}.${v4[2]}.${v4[1]}`;
  const v6 = /^((?:[0-9a-f]\.){32})ip6\.arpa$/.exec(name);
  if (v6) {
    const nibbles = v6[1]!.split(".").filter(Boolean).reverse().join("");
    const groups = Array.from({ length: 8 }, (_, i) =>
      Number.parseInt(nibbles.slice(4 * i, 4 * i + 4), 16).toString(16),
    );
    return compressIpv6(groups);
  }
  return name;
}

/**
 * UDP connects that send nothing: glibc's port-0 address sort (RFC 6724) of an answer an app lookup
 * returned, whose name is checked, and Chromium's IPv6 reachability check to Google's DNS on 443
 * (`kIPv6ProbeAddress`) when it failed. A connected socket could otherwise write, untraced.
 */
export function isProbe(
  connection: Pick<Connection, "protocol" | "address" | "port" | "sent" | "failed">,
  lookedUp: boolean,
): boolean {
  return (
    connection.protocol === "UDP" &&
    connection.sent !== true &&
    ((connection.port === 0 && lookedUp) ||
      (connection.port === 443 &&
        connection.failed === true &&
        plainAddress(connection.address) === "2001:4860:4860::8888"))
  );
}

/**
 * IPv6 addresses that carry traffic on to an IPv4 host: NAT64 (64:ff9b::/96, 64:ff9b:1::/48),
 * 6to4 (2002::/16) and Teredo (2001::/32). The static check counts them reserved, as source naming
 * one names no third party, but a connection to one reaches whatever host they translate to.
 */
const TRANSLATED = /^(?:64:ff9b:|2002:|2001:(?:0{0,4}:|:))/;

/** A host that isn't a third party's: reserved names and addresses, and the machine's own names. */
export function isLocalHost(host: string, machineNames: ReadonlySet<string>): boolean {
  if (!host.includes(".") && !host.includes(":")) return true;
  if (TRANSLATED.test(host)) return false;
  return isReservedHost(host) || machineNames.has(host);
}

/**
 * Every host the app's processes looked up or connected to, outside the local network, with the
 * problem for each the inventory doesn't list as contacted. A connection's host is the name its
 * address was looked up as, or the address itself when no lookup returned it.
 */
export function compareWithInventory(input: {
  readonly inventory: Inventory;
  readonly lookups: Iterable<Lookup>;
  readonly connections: Iterable<Connection>;
  readonly names: ReadonlyMap<string, ReadonlySet<string>>;
  readonly machineNames?: ReadonlySet<string>;
}): Array<Observed> {
  const machineNames = input.machineNames ?? new Set<string>();
  const seen = new Map<string, { kinds: Set<string>; processes: Set<string> }>();
  const add = (host: string, kind: string, process: string) => {
    const entry = seen.get(host) ?? { kinds: new Set(), processes: new Set() };
    entry.kinds.add(kind);
    entry.processes.add(process);
    seen.set(host, entry);
  };

  for (const lookup of input.lookups) {
    const host = lookupHost(lookup.name.toLowerCase().replace(/\.$/, ""));
    if (!isLocalHost(host, machineNames)) add(host, "lookup", lookup.process);
  }
  for (const connection of input.connections) {
    const address = plainAddress(connection.address);
    // Only a name this check holds to the inventory explains a probe, not a reserved one.
    const names = [...(input.names.get(address) ?? [])].filter(
      (name) => !isLocalHost(name, machineNames),
    );
    if (isLocalHost(address, machineNames) || isProbe(connection, names.length > 0)) continue;
    const kind = `${connection.protocol} ${connection.port}`;
    // One address can answer for several names; the connection is fine when any is listed.
    const listed = names.find((name) => {
      const entry = input.inventory.hosts[name];
      return entry !== undefined && "audit" in entry;
    });
    if (listed !== undefined) add(listed, kind, connection.process);
    else if (names.length > 0) for (const name of names) add(name, kind, connection.process);
    else add(address, kind, connection.process);
  }

  return [...seen.entries()]
    .map(([host, entry]): Observed => {
      const listed = input.inventory.hosts[host];
      const base = {
        host,
        kinds: [...entry.kinds].toSorted(),
        processes: [...entry.processes].toSorted(),
      };
      if (listed === undefined)
        return { ...base, problem: "not listed in docs/privacy/outbound-hosts.json" };
      if ("notContacted" in listed)
        return { ...base, problem: `listed as not contacted: ${listed.notContacted}` };
      return { ...base, audit: listed.audit };
    })
    .toSorted((a, b) => a.host.localeCompare(b.host));
}
