import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { makePublicProxy, publicProxy, PublicProxyNet } from "./publicProxy.ts";

const OWN_PUBLIC_IPV4 = "198.51.100.7";

const connectThrough = (proxyPort: number, target: Buffer) =>
  Effect.callback<{ readonly code: number; readonly socket: NodeNet.Socket }>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target]));
    });
    // The proxy may reset a refused connection.
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 12) resume(Effect.succeed({ code: received[3]!, socket }));
    });
    socket.on("close", () => resume(Effect.succeed({ code: received[3] ?? -1, socket })));
  });

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const ipv6Target = (address: string, port: number) => {
  const target = Buffer.alloc(19);
  target[0] = 4;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, index) => target.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2));
  target.writeUInt16BE(port, 17);
  return target;
};

const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

describe("publicProxy", () => {
  it.effect("refuses loopback and private targets, by address or by name", () =>
    Effect.gen(function* () {
      const { port } = yield* publicProxy;
      for (const target of [
        ipv4Target("127.0.0.1", 80),
        ipv4Target("10.1.2.3", 80),
        ipv4Target("169.254.169.254", 80),
        ipv4Target("198.18.0.1", 80),
        domainTarget("localhost", 80),
        ipv6Target("64:ff9b::7f00:1", 80),
        ipv6Target("64:ff9b::a00:1", 80),
        ipv6Target("2002:7f00:1::1", 80),
        ipv6Target("2001::1", 80),
        ipv6Target("::7f00:1", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 0));
      socket.destroy();
      expect(code).toBe(7);
    }),
  );

  it.effect("refuses every host without resolving it while remote content is off", () =>
    Effect.gen(function* () {
      const { port, refusedHosts } = yield* makePublicProxy({ allowRemote: false });
      for (const target of [
        domainTarget("cdn.example.test", 443),
        ipv4Target("93.184.215.14", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      expect([...refusedHosts]).toEqual(["cdn.example.test", "93.184.215.14"]);
    }),
  );

  it.effect("refuses every address this machine holds, even a public one", () =>
    Effect.gen(function* () {
      const interfaces: ReturnType<typeof NodeOS.networkInterfaces> = {
        ...NodeOS.networkInterfaces(),
        "t3-test": [
          {
            address: OWN_PUBLIC_IPV4,
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: false,
            cidr: `${OWN_PUBLIC_IPV4}/24`,
          },
        ],
      };
      const { port } = yield* publicProxy.pipe(
        Effect.provideService(HostProcess.NetworkInterfaces, () => interfaces),
      );
      const own = Object.values(interfaces)
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && !entry.address.startsWith("fe80"));
      const targets = own.flatMap((entry) =>
        entry.family === "IPv6"
          ? [ipv6Target(entry.address, 80)]
          : [
              ipv4Target(entry.address, 80),
              ipv6Target(`::ffff:${toHexPair(entry.address)}`, 80),
              ipv6Target(`64:ff9b::${toHexPair(entry.address)}`, 80),
            ],
      );
      for (const target of targets) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
    }),
  );

  /** A made-up internet: names and where they lead, and a server that every dial ends at. */
  const standIn = (names: Record<string, ReadonlyArray<string>>) =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer((socket) => socket.on("error", () => {}));
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      return {
        asked,
        net: {
          lookup: async (host: string) => {
            asked.push(host);
            return (names[host] ?? []).map((address) => ({
              address,
              family: NodeNet.isIP(address),
            }));
          },
          connect: () => NodeNet.connect(port, "127.0.0.1"),
        },
      };
    });
  const codeOf = (port: number, target: Buffer) =>
    connectThrough(port, target).pipe(
      Effect.map(({ code, socket }) => {
        socket.destroy();
        return code;
      }),
    );

  it.effect("with a judge, dials only https to the public addresses of names it allows", () =>
    Effect.gen(function* () {
      const offInternet = {
        "private.example.com": ["10.1.2.3"],
        "half.example.com": ["93.184.215.14", "192.168.1.9"],
        "tailnet.example.com": ["100.101.102.103"],
        "metadata.example.com": ["169.254.169.254"],
        "near.example.com": ["93.184.220.9"],
        "documentation.example.com": ["203.0.113.5"],
        "isatap.example.com": ["2600::5efe:a00:5"],
        "unassigned.example.com": ["4000::1"],
        "ula.example.com": ["fd00:ec2::254"],
      };
      const { asked, net } = yield* standIn({
        "shop.example.com": ["93.184.215.14"],
        "six.example.com": ["2606:4700::1111"],
        ...offInternet,
      });
      const { port } = yield* makePublicProxy({
        allowRemote: true,
        allows: async (host) => host.endsWith(".example.com") && host !== "no.example.com",
      }).pipe(
        Effect.provideService(PublicProxyNet, net),
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({
          lan: [
            {
              address: "93.184.220.1",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: "93.184.220.1/24",
            },
          ],
        })),
      );
      expect(yield* codeOf(port, domainTarget("shop.example.com", 443))).toBe(0);
      expect(yield* codeOf(port, domainTarget("six.example.com", 443))).toBe(0);
      for (const name of Object.keys(offInternet)) {
        expect(yield* codeOf(port, domainTarget(name, 443)), name).toBe(2);
      }
      const before = asked.length;
      for (const target of [
        domainTarget("shop.example.com", 80),
        domainTarget("shop.example.com", 22),
        domainTarget("no.example.com", 443),
        ipv4Target("93.184.215.14", 443),
      ]) {
        expect(yield* codeOf(port, target)).toBe(2);
      }
      // What it doesn't allow is never looked up, which would tell the name to others.
      expect(asked.length).toBe(before);
    }),
  );

  it.effect("with a judge, closes an open connection once its host is refused", () =>
    Effect.gen(function* () {
      const { net } = yield* standIn({
        "shop.example.com": ["93.184.215.14"],
        "docs.example.com": ["93.184.215.14"],
      });
      const refused = new Set<string>();
      const { port } = yield* makePublicProxy({
        allowRemote: true,
        allows: async (host) => !refused.has(host),
      }).pipe(Effect.provideService(PublicProxyNet, net));
      const shop = yield* connectThrough(port, domainTarget("shop.example.com", 443));
      const docs = yield* connectThrough(port, domainTarget("docs.example.com", 443));
      expect([shop.code, docs.code]).toEqual([0, 0]);
      const closed = Effect.callback<void>((resume) => {
        shop.socket.on("close", () => resume(Effect.void));
      });
      refused.add("shop.example.com");
      const waiting = yield* Effect.forkChild(closed, { startImmediately: true });
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(waiting);
      expect(docs.socket.destroyed).toBe(false);
      docs.socket.destroy();
    }),
  );
});
