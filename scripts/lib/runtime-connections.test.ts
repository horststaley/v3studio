// oxlint-disable effecttsgo/node-builtin-import -- reads fixture files the way the check does, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import { INVENTORY_PATH, type Inventory } from "./privacy-check.ts";
import {
  DNS_TYPE,
  compareWithInventory,
  describeCommand,
  dnsErrorResponse,
  keepTraceLine,
  lookupHost,
  namesByAddress,
  parseDnsMessage,
  parseTraceLog,
} from "./runtime-connections.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");

const name = (host: string) =>
  Buffer.concat([
    ...host
      .split(".")
      .map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);
const u16 = (value: number) => Buffer.from([value >> 8, value & 255]);
const record = (owner: Buffer, type: number, data: Buffer) =>
  Buffer.concat([owner, u16(type), u16(1), Buffer.from([0, 0, 0, 60]), u16(data.length), data]);
// A pointer to the question's name, which starts right after the 12-byte header.
const toQuestion = Buffer.from([0xc0, 12]);

const query = (host: string, type: number = DNS_TYPE.A) =>
  Buffer.concat([
    u16(0x1234),
    u16(0x0100),
    u16(1),
    u16(0),
    u16(0),
    u16(0),
    name(host),
    u16(type),
    u16(1),
  ]);

describe("parseDnsMessage", () => {
  it("reads a query's question", () => {
    const message = parseDnsMessage(query("Api.GitHub.com", DNS_TYPE.AAAA));
    assert.strictEqual(message.id, 0x1234);
    assert.strictEqual(message.isResponse, false);
    assert.deepStrictEqual(message.questions, [{ name: "api.github.com", type: DNS_TYPE.AAAA }]);
  });

  it("reads CNAME, A and AAAA answers through compression pointers", () => {
    const cname = name("cdn.example.net");
    const header = Buffer.concat([u16(0x1234), u16(0x8180), u16(1), u16(3), u16(0), u16(0)]);
    const question = Buffer.concat([
      name("objects.githubusercontent.com"),
      u16(DNS_TYPE.A),
      u16(1),
    ]);
    const cnameAt = header.length + question.length + 2 + 10;
    const toCname = Buffer.from([0xc0, cnameAt]);
    const response = Buffer.concat([
      header,
      question,
      record(toQuestion, DNS_TYPE.CNAME, cname),
      record(toCname, DNS_TYPE.A, Buffer.from([185, 199, 108, 133])),
      record(
        toCname,
        DNS_TYPE.AAAA,
        Buffer.from([0x26, 0x06, 0x50, 0xc0, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x01, 0x54]),
      ),
    ]);
    const message = parseDnsMessage(response);
    assert.strictEqual(message.isResponse, true);
    assert.deepStrictEqual(message.answers, [
      { name: "objects.githubusercontent.com", type: DNS_TYPE.CNAME, data: "cdn.example.net" },
      { name: "cdn.example.net", type: DNS_TYPE.A, data: "185.199.108.133" },
      { name: "cdn.example.net", type: DNS_TYPE.AAAA, data: "2606:50c0:8000::154" },
    ]);
    assert.deepStrictEqual(
      [...namesByAddress([message]).entries()].map(([address, names]) => [address, [...names]]),
      [
        ["185.199.108.133", ["objects.githubusercontent.com"]],
        ["2606:50c0:8000::154", ["objects.githubusercontent.com"]],
      ],
    );
  });

  it("refuses truncated messages and pointer loops", () => {
    assert.throws(() => parseDnsMessage(query("github.com").subarray(0, 20)));
    const loop = Buffer.concat([u16(1), u16(0x0100), u16(1), u16(0), u16(0), u16(0), toQuestion]);
    assert.throws(() => parseDnsMessage(loop), /loop/);
  });
});

describe("dnsErrorResponse", () => {
  it("answers NXDOMAIN to the same question and id", () => {
    const response = parseDnsMessage(dnsErrorResponse(query("connection-check.invalid"), 3));
    assert.strictEqual(response.id, 0x1234);
    assert.strictEqual(response.isResponse, true);
    assert.strictEqual(response.rcode, 3);
    assert.deepStrictEqual(response.questions, [
      { name: "connection-check.invalid", type: DNS_TYPE.A },
    ]);
    assert.deepStrictEqual(response.answers, []);
  });
});

// As strace 6.8 writes it with -f -ttt -yy; pids 11 and 12 are a process and one of its threads.
const TRACE = String.raw`10    1796402938.945310 execve("/usr/bin/sh", ["sh", "-c", "node server.mjs"], 0x7ffe082c9cf0 /* 12 vars */) = 0
10    1796402938.946341 vfork( <unfinished ...>
11    1796402938.946458 execve("/usr/local/bin/node", ["node", "/home/runner/work/apps/server/dist/bin.mjs", "--port", "3773"], 0x5c867e83aff8 /* 12 vars */ <unfinished ...>
10    1796402938.946555 <... vfork resumed>) = 11
11    1796402938.946603 <... execve resumed>) = 0
12    1796402938.949000 connect(19<TCP:[54891641]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("140.82.112.6")}, 16) = -1 EINPROGRESS (Operation now in progress)
11    1796402938.949442 clone(child_stack=0x70e46d7fecf0, flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD|CLONE_SYSVSEM, parent_tid=[12], tls=0x70e46d7ff6c0, child_tidptr=0x70e46d7ff990) = 12
11    1796402938.965519 connect(18<TCP:[54891639]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("140.82.112.6")}, 16) = -1 ENETUNREACH (Network is unreachable)
11    1796402938.975200 connect(18<TCPv6:[54891640]>, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::ffff:140.82.112.6", &sin6_addr), sin6_scope_id=0}, 28) = 0
11    1796402938.980000 connect(20<UNIX:[54891650]>, {sa_family=AF_UNIX, sun_path="/run/dbus/system_bus_socket"}, 110) = 0
11    1796402939.000000 clone3({flags=CLONE_VM|CLONE_VFORK|CLONE_CLEAR_SIGHAND, exit_signal=SIGCHLD, stack=0x7f0000000000, stack_size=0x9000} <unfinished ...>
13    1796402939.000100 execve("/usr/bin/git", ["git", "fetch", "--quiet", "origin"], 0x7ffc /* 12 vars */) = 0
11    1796402939.000200 <... clone3 resumed> => {parent_tid=[0]}, 88) = 13
13    1796402939.100000 connect(3<UDP:[54891642]>, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.153")}, 16) = 0
13    1796402939.200000 execve("/usr/bin/missing", ["missing"], 0x7ffc /* 12 vars */) = -1 ENOENT (No such file or directory)
13    1796402939.300000 connect(4<UDP:[54891643]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("142.250.80.46")}, 16) = 0
`;

describe("parseTraceLog", () => {
  const trace = parseTraceLog(TRACE);

  it("records each connection with its protocol, address and port", () => {
    assert.deepStrictEqual(
      trace.connects.map(({ pid, protocol, address, port }) => [pid, protocol, address, port]),
      [
        [12, "TCP", "140.82.112.6", 443],
        [11, "TCP", "140.82.112.6", 443],
        [11, "TCP", "140.82.112.6", 443],
        [13, "UDP", "127.0.0.153", 53],
        [13, "UDP", "142.250.80.46", 443],
      ],
    );
  });

  it("records each destination UDP is sent to, once per process, and skips other sends", () => {
    // As strace 6.8 writes Node's dgram sends, a two-message sendmmsg, connected sockets' sends
    // (their far end in the fd's note), and a Unix socket's.
    const sends = String.raw`20    1.000000 sendmsg(17<UDP:[0.0.0.0:56945]>, {msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.7")}, msg_namelen=16, msg_iov=[{iov_base="hi", iov_len=2}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = -1 ENETUNREACH (Network is unreachable)
20    1.100000 sendmsg(17<UDP:[0.0.0.0:56945]>, {msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.7")}, msg_namelen=16, msg_iov=[{iov_base="hi", iov_len=2}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 2
20    1.200000 sendmsg(18<UDPv6:[[::]:45664]>, {msg_name={sa_family=AF_INET6, sin6_port=htons(9), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:db8::7", &sin6_addr), sin6_scope_id=0}, msg_namelen=28, msg_iov=[{iov_base="hi", iov_len=2}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 2
20    1.300000 sendto(19<UDP:[10.1.0.4:40000->192.0.2.8:443]>, "\x01\x02", 2, 0, {sa_family=AF_INET, sin_port=htons(8125), sin_addr=inet_addr("192.0.2.9")}, 16 <unfinished ...>
20    1.300100 <... sendto resumed>) = 2
20    1.400000 sendto(19<UDP:[10.1.0.4:40000->192.0.2.8:443]>, "\x01\x02", 2, MSG_NOSIGNAL, NULL, 0) = 2
20    1.500000 sendmmsg(21<UDP:[10.1.0.4:40001->127.0.0.153:53]>, [{msg_hdr={msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="\xa1", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 1, MSG_NOSIGNAL) = 1
20    1.550000 sendmmsg(3<UDP:[55819694]>, [{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.1")}, msg_namelen=16, msg_iov=[{iov_base="a", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}}, {msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.2")}, msg_namelen=16, msg_iov=[{iov_base="b", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}}], 2, 0) = 2
20    1.560000 sendto(24<UDPv6:[[2001:db8::1]:40002->[2001:4860:4860::8888]:443]>, "\x01", 1, 0, NULL, 0) = 1
20    1.600000 sendmsg(5<UNIX-STREAM:[1234->1235]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="\x00", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, MSG_NOSIGNAL) = 1
`;
    const kept = sends.split("\n").filter(keepTraceLine);
    // All but the Unix socket's send and the resumed line, with the empty last line.
    assert.strictEqual(kept.length, 9);
    assert.deepStrictEqual(
      parseTraceLog(kept.join("\n")).connects.map(({ protocol, address, port, sent }) => [
        protocol,
        address,
        port,
        sent,
      ]),
      [
        ["UDP", "192.0.2.7", 9, true],
        ["UDP", "2001:db8::7", 9, true],
        ["UDP", "192.0.2.9", 8125, true],
        ["UDP", "192.0.2.8", 443, true],
        ["UDP", "127.0.0.153", 53, true],
        ["UDP", "192.0.2.1", 9, true],
        ["UDP", "192.0.2.2", 9, true],
        ["UDP", "2001:4860:4860::8888", 443, true],
      ],
    );
    assert.isTrue(keepTraceLine(TRACE.split("\n")[0]!));
  });

  it("records the port each send leaves from, and every DNS query, so a lookup's port and time name its sender", () => {
    const sends =
      parseTraceLog(String.raw`50    1.000000 sendmmsg(3<UDP:[10.1.0.4:40001->127.0.0.153:53]>, [{msg_hdr={msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="¡", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 1, MSG_NOSIGNAL) = 1
50    1.100000 sendmmsg(3<UDP:[10.1.0.4:40001->127.0.0.153:53]>, [{msg_hdr={msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="¡", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 1, MSG_NOSIGNAL) = 1
50    1.200000 sendto(4<UDP:[0.0.0.0:40002]>, "", 1, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.153")}, 16) = 1
50    1.300000 sendmsg(5<UDPv6:[[::]:40003]>, {msg_name={sa_family=AF_INET6, sin6_port=htons(9), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:db8::7", &sin6_addr), sin6_scope_id=0}, msg_namelen=28, msg_iov=[{iov_base="hi", iov_len=2}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 2
50    1.400000 connect(6<UDP:[55819694]>, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.153")}, 16) = 0
`);
    assert.deepStrictEqual(
      sends.connects.map(({ address, port, localPort }) => [address, port, localPort]),
      [
        ["127.0.0.153", 53, 40001],
        ["127.0.0.153", 53, 40001],
        ["127.0.0.153", 53, 40002],
        ["2001:db8::7", 9, 40003],
        // Not bound yet: no port of its own.
        ["127.0.0.153", 53, undefined],
      ],
    );
  });

  it("records a send strace split, from either half", () => {
    const lines = String.raw`40    1.000000 sendmmsg(3<UDP:[0.0.0.0:45678]>,  <unfinished ...>
41    1.010000 sendto(4<UDP:[0.0.0.0:45679]>, "\x01", 1, MSG_NOSIGNAL,  <unfinished ...>
42    1.020000 sendmsg(5<UNIX-STREAM:[90->91]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, MSG_NOSIGNAL <unfinished ...>
40    1.100000 <... sendmmsg resumed>[{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("192.0.2.40")}, msg_namelen=16, msg_iov=[{iov_base="\x01", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 1, 0) = 1
41    1.110000 <... sendto resumed>{sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.41")}, 16) = 1
42    1.120000 <... sendmsg resumed>) = 1`.split("\n");
    const kept = lines.filter(keepTraceLine);
    assert.deepStrictEqual(
      kept.map((line) => line.slice(0, 2)),
      ["40", "41", "40", "41"],
    );
    assert.deepStrictEqual(
      parseTraceLog(kept.join("\n")).connects.map(({ pid, protocol, address, port }) => [
        pid,
        protocol,
        address,
        port,
      ]),
      [
        [40, "UDP", "192.0.2.40", 443],
        [41, "UDP", "192.0.2.41", 9],
      ],
    );
  });

  it("records whether each connect failed, from its result or its resumed line", () => {
    const probes =
      parseTraceLog(String.raw`30    1.000000 connect(18<UDPv6:[25955]>, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr), sin6_scope_id=0}, 28) = -1 ENETUNREACH (Network is unreachable)
31    1.100000 connect(25<UDPv6:[24175]>, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr), sin6_scope_id=0}, 28 <unfinished ...>
32    1.150000 connect(26<UDPv6:[24176]>, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr), sin6_scope_id=0}, 28 <unfinished ...>
31    1.200000 <... connect resumed>) = -1 ENETUNREACH (Network is unreachable)
32    1.250000 <... connect resumed>) = 0
`);
    assert.deepStrictEqual(
      probes.connects.map(({ pid, failed }) => [pid, failed]),
      [
        [30, true],
        [31, true],
        [32, false],
      ],
    );
  });

  it("names a connection's process from its exec, its parent's, or a thread's process", () => {
    const names = trace.connects.map((connect) => trace.describe(connect.pid, connect.time));
    assert.deepStrictEqual(names, [
      "node bin.mjs --port 3773",
      "node bin.mjs --port 3773",
      "node bin.mjs --port 3773",
      "git fetch --quiet origin",
      // A failed execve leaves the process running what it ran.
      "git fetch --quiet origin",
    ]);
    assert.deepStrictEqual([...trace.pids].toSorted(), [10, 11, 12, 13]);
    assert.strictEqual(trace.describe(99, 0), "pid 99");
  });

  it("names Chromium's children, which it starts through /proc/self/exe, by the program", () => {
    const electron =
      parseTraceLog(String.raw`20    1.000000 execve("/opt/electron/electron", ["/opt/electron/electron", "/app"], 0x7ffc /* 3 vars */) = 0
20    1.100000 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f00) = 21
21    1.200000 execve("/proc/self/exe", ["/proc/self/exe", "--type=zygote", "--no-sandbox"], 0x7ffc /* 3 vars */) = 0
21    1.300000 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f00) = 22
22    1.400000 execve("/proc/self/exe", ["/proc/self/exe", "--type=utility", "--utility-sub-type=network.mojom.NetworkService"], 0x7ffc /* 3 vars */) = 0
22    1.500000 connect(7<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("142.250.80.46")}, 16) = -1 EINPROGRESS (Operation now in progress)
`);
    const [connect] = electron.connects;
    assert.strictEqual(
      electron.describe(connect!.pid, connect!.time),
      "electron --type=utility --utility-sub-type=network.mojom.NetworkService",
    );
    assert.strictEqual(electron.describe(21, 1.25), "electron --type=zygote");
  });
});

describe("describeCommand", () => {
  it("names Chromium's and Electron's processes by their type", () => {
    assert.strictEqual(
      describeCommand([
        "/opt/electron/electron",
        "--type=utility",
        "--utility-sub-type=network.mojom.NetworkService",
        "--lang=en-US",
      ]),
      "electron --type=utility --utility-sub-type=network.mojom.NetworkService",
    );
    assert.strictEqual(describeCommand(["/usr/bin/gh", "auth", "status"]), "gh auth status");
  });
});

describe("lookupHost", () => {
  it("turns reverse lookups back into addresses", () => {
    assert.strictEqual(lookupHost("6.112.82.140.in-addr.arpa"), "140.82.112.6");
    assert.strictEqual(
      lookupHost("4.5.1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.0.c.0.5.6.0.6.2.ip6.arpa"),
      "2606:50c0:8000::154",
    );
    assert.strictEqual(lookupHost("github.com"), "github.com");
  });
});

describe("compareWithInventory", () => {
  const inventory: Inventory = {
    hosts: {
      "api.github.com": { audit: ["U1", "C7"] },
      "github.com": { audit: ["U1"] },
      "1.1.1.1": { audit: ["C1"] },
      "json-schema.org": {
        notContacted: "a JSON Schema id written into project files, never fetched",
      },
    },
  };
  const names = new Map([
    ["140.82.112.6", new Set(["api.github.com"])],
    ["104.16.0.1", new Set(["tracker.example.net", "cdn.unlisted.dev"])],
  ]);
  const problems = (observed: ReturnType<typeof compareWithInventory>) =>
    observed
      .filter((entry) => entry.problem)
      .map((entry) => [entry.host, entry.processes, entry.problem]);

  it("passes hosts the inventory lists as contacted, by name or by address", () => {
    const observed = compareWithInventory({
      inventory,
      names,
      lookups: [{ name: "api.github.com.", process: "node bin.mjs" }],
      connections: [
        { address: "::ffff:140.82.112.6", port: 443, protocol: "TCP", process: "node bin.mjs" },
        { address: "1.1.1.1", port: 443, protocol: "TCP", process: "cloudflared" },
      ],
    });
    assert.deepStrictEqual(problems(observed), []);
    assert.deepStrictEqual(
      observed.map(({ host, kinds, audit }) => [host, kinds, audit]),
      [
        ["1.1.1.1", ["TCP 443"], ["C1"]],
        ["api.github.com", ["TCP 443", "lookup"], ["U1", "C7"]],
      ],
    );
  });

  // tracker.example.net is a reserved name, so the address's other name is the one that fails.
  it("fails an unlisted host, and one listed as not contacted, naming the process", () => {
    const observed = compareWithInventory({
      inventory,
      names,
      lookups: [
        { name: "release-assets.githubusercontent.com", process: "electron --type=browser" },
        { name: "json-schema.org", process: "node bin.mjs" },
      ],
      connections: [
        { address: "104.16.0.1", port: 443, protocol: "UDP", process: "chrome-headless-shell" },
        { address: "8.8.8.8", port: 53, protocol: "UDP", process: "gh auth status" },
      ],
    });
    assert.deepStrictEqual(problems(observed), [
      ["8.8.8.8", ["gh auth status"], "not listed in docs/privacy/outbound-hosts.json"],
      [
        "cdn.unlisted.dev",
        ["chrome-headless-shell"],
        "not listed in docs/privacy/outbound-hosts.json",
      ],
      [
        "json-schema.org",
        ["node bin.mjs"],
        "listed as not contacted: a JSON Schema id written into project files, never fetched",
      ],
      [
        "release-assets.githubusercontent.com",
        ["electron --type=browser"],
        "not listed in docs/privacy/outbound-hosts.json",
      ],
    ]);
  });

  it("leaves out the local network, reserved names and the machine's own name", () => {
    const observed = compareWithInventory({
      inventory,
      names: new Map([["140.82.112.6", new Set(["api.github.com"])]]),
      machineNames: new Set(["fv-az123-456.internal.cloudapp.net"]),
      lookups: [
        { name: "localhost", process: "node" },
        { name: "fv-az123-456", process: "node" },
        { name: "fv-az123-456.internal.cloudapp.net", process: "node" },
        { name: "connection-check.invalid", process: "getent" },
        { name: "1.0.0.127.in-addr.arpa", process: "git" },
      ],
      connections: [
        { address: "127.0.0.1", port: 3773, protocol: "TCP", process: "chrome-headless-shell" },
        { address: "169.254.169.254", port: 80, protocol: "TCP", process: "node" },
        { address: "::1", port: 3773, protocol: "TCP", process: "electron" },
        { address: "10.1.0.4", port: 22, protocol: "TCP", process: "ssh" },
        // Probes that send nothing: glibc's address sort of an answer an app lookup got, and
        // Chromium's IPv6 reachability check, which fails on a runner with no IPv6 route.
        { address: "140.82.112.6", port: 0, protocol: "UDP", process: "node" },
        {
          address: "2001:4860:4860::8888",
          port: 443,
          protocol: "UDP",
          process: "electron",
          failed: true,
        },
      ],
    });
    assert.deepStrictEqual(observed, []);
  });

  it("fails data sent to a probe's address, a probe no lookup explains, and addresses that translate to IPv4 hosts", () => {
    const observed = compareWithInventory({
      inventory,
      // example.com is reserved, so its lookup isn't checked and explains no probe.
      names: new Map([["23.192.228.80", new Set(["example.com"])]]),
      lookups: [{ name: "example.com", process: "z" }],
      connections: [
        { address: "23.192.228.80", port: 0, protocol: "UDP", process: "z" },
        { address: "2001:4860:4860::8888", port: 443, protocol: "UDP", process: "x", sent: true },
        // A probe connect that succeeds leaves a socket a write() could send on, untraced.
        {
          address: "2001:4860:4860::8888",
          port: 443,
          protocol: "UDP",
          process: "y",
          failed: false,
        },
        // A port-0 connect to an address no app lookup returned: a write() could follow.
        { address: "8.8.4.4", port: 0, protocol: "UDP", process: "z" },
        // NAT64 for 8.8.8.8, 6to4 for 192.0.2.1, and a Teredo address.
        { address: "64:ff9b::808:808", port: 443, protocol: "TCP", process: "x" },
        { address: "2002:c000:201::1", port: 443, protocol: "TCP", process: "x" },
        { address: "2001:0:4136:e378::1", port: 443, protocol: "TCP", process: "x" },
      ],
    });
    assert.deepStrictEqual(
      observed.map((entry) => [entry.host, entry.kinds]),
      [
        ["2001:0:4136:e378::1", ["TCP 443"]],
        ["2001:4860:4860::8888", ["UDP 443"]],
        ["2002:c000:201::1", ["TCP 443"]],
        ["23.192.228.80", ["UDP 0"]],
        ["64:ff9b::808:808", ["TCP 443"]],
        ["8.8.4.4", ["UDP 0"]],
      ],
    );
    assert.isTrue(observed.every((entry) => entry.problem !== undefined));
  });

  it("uses the committed inventory as it is", () => {
    const committed = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, INVENTORY_PATH), "utf8"),
    ) as Inventory;
    const observed = compareWithInventory({
      inventory: committed,
      names: new Map(),
      lookups: [
        { name: "github.com", process: "electron" },
        { name: "release-assets.githubusercontent.com", process: "electron" },
      ],
      connections: [],
    });
    assert.deepStrictEqual(
      observed.map(({ host, problem }) => [host, problem]),
      [
        ["github.com", undefined],
        ["release-assets.githubusercontent.com", "not listed in docs/privacy/outbound-hosts.json"],
      ],
    );
  });
});
