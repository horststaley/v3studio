// oxlint-disable effecttsgo/node-builtin-import -- reads fixture files the way the check does, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  compareWithInventory,
  formatReport,
  parseFlows,
  parseNetworkLog,
  plainAddress,
  type NetworkEvent,
} from "./android-connections.ts";
import { INVENTORY_PATH, type Inventory } from "./privacy-check.ts";

const APP = "io.github.horststaley.v3studio";
const inventory: Inventory = {
  hosts: {
    "api.github.com": { audit: ["U1"] },
    "a.dev": { notContacted: "a source comment" },
  },
};

const dns = (host: string, addresses: Array<string>, pkg = APP): NetworkEvent => ({
  type: "dns",
  package: pkg,
  time: 1,
  host,
  addresses,
});
const connect = (address: string, port: number, pkg = APP, protocol = "TCP"): NetworkEvent => ({
  type: "connect",
  package: pkg,
  time: 2,
  protocol,
  address,
  port,
});

describe("parseNetworkLog", () => {
  it("reads the helper's lines", () => {
    const log = parseNetworkLog(
      [
        '{"type":"started","logging":true}',
        `{"type":"dns","package":"${APP}","time":5,"host":"API.GitHub.com.","addresses":["140.82.112.6","FE80::1%wlan0"]}`,
        `{"type":"connect","package":"${APP}","time":6,"address":"140.82.112.6","port":443}`,
        '{"type":"other","package":"android","time":7}',
        '{"type":"batch","events":3}',
        "",
      ].join("\n"),
    );
    assert.strictEqual(log.loggingEnabled, true);
    assert.strictEqual(log.batches, 1);
    assert.deepStrictEqual(log.events, [
      { ...dns("api.github.com", ["140.82.112.6", "fe80::1"]), time: 5 },
      { ...connect("140.82.112.6", 443), time: 6 },
    ]);
  });

  it("fails on a line the helper doesn't write", () => {
    assert.throws(() => parseNetworkLog('{"type":"dns","package":"x"}'), /line 1/);
    assert.throws(() => parseNetworkLog("not json"), /line 1/);
    assert.throws(() => parseNetworkLog('{"type":"surprise"}'), /line 1/);
  });

  it("counts a batch Android no longer had as lost", () => {
    const log = parseNetworkLog(
      ['{"type":"batch","events":-1}', '{"type":"batch","events":0}'].join("\n"),
    );
    assert.strictEqual(log.batches, 2);
    assert.strictEqual(log.lostBatches, 1);
  });

  it("leaves logging unknown when the helper never started", () => {
    assert.strictEqual(parseNetworkLog("").loggingEnabled, undefined);
  });

  it("drops an IPv6 zone", () => {
    assert.strictEqual(plainAddress("FE80::1%eth0"), "fe80::1");
  });
});

describe("parseFlows", () => {
  it("reads tcpdump's quick output of TCP, UDP and portless flows", () => {
    const flows = parseFlows(
      [
        "1764920000.250000 IP 10.0.2.16.43210 > 10.0.2.2.3773: tcp 0",
        "1764920001.000000 IP6 fec0::5054:ff:fe12:3456.40000 > 2607:f8b0:4005:80b::200a.443: UDP, length 1250",
        "1764920002.000000 IP 10.0.2.16 > 8.8.8.8: ICMP echo request, id 1, seq 1, length 64",
        "",
      ].join("\n"),
      APP,
    );
    assert.deepStrictEqual(flows, [
      { ...connect("10.0.2.2", 3773), time: 1764920000250 },
      { ...connect("2607:f8b0:4005:80b::200a", 443, APP, "UDP"), time: 1764920001000 },
      { ...connect("8.8.8.8", 0, APP, "ICMP"), time: 1764920002000 },
    ]);
  });

  it("fails on a flow it can't read", () => {
    assert.throws(() => parseFlows("garbled 1.2.3.4 > 5.6.7.8", APP), /isn't a flow/);
    assert.throws(
      () => parseFlows("1764920000.1 IP 10.0.2.16.1 > 5.6.7.8: tcp 0", APP),
      /no destination port/,
    );
  });

  it("counts a UDP flow, such as QUIC, by its protocol and port", () => {
    const [observed] = compareWithInventory(
      inventory,
      parseFlows("1764920001.0 IP 10.0.2.16.40000 > 142.250.80.46.443: UDP, length 1250", APP),
    );
    assert.deepStrictEqual(observed?.kinds, ["UDP 443"]);
    assert.match(observed?.problem ?? "", /not listed/);
  });
});

describe("compareWithInventory", () => {
  it("passes listed hosts, named by the lookup that returned the address", () => {
    const observed = compareWithInventory(inventory, [
      dns("api.github.com", ["140.82.112.6"]),
      connect("140.82.112.6", 443),
    ]);
    assert.deepStrictEqual(observed, [
      {
        host: "api.github.com",
        kinds: ["TCP 443", "lookup"],
        packages: [APP],
        audit: ["U1"],
      },
    ]);
  });

  it("fails an unlisted lookup", () => {
    const [observed] = compareWithInventory(inventory, [
      dns("firebaseinstallations.googleapis.com", []),
    ]);
    assert.strictEqual(observed?.host, "firebaseinstallations.googleapis.com");
    assert.match(observed?.problem ?? "", /not listed/);
  });

  it("fails a connection to an address no lookup returned, by its address", () => {
    const [observed] = compareWithInventory(inventory, [connect("142.250.80.46", 443)]);
    assert.strictEqual(observed?.host, "142.250.80.46");
    assert.deepStrictEqual(observed?.kinds, ["TCP 443"]);
    assert.match(observed?.problem ?? "", /not listed/);
  });

  it("fails a host listed as not contacted", () => {
    const [observed] = compareWithInventory(inventory, [dns("a.dev", ["93.184.216.34"])]);
    assert.match(observed?.problem ?? "", /listed as not contacted: a source comment/);
  });

  it("names a shared address by its listed name, and otherwise by every name", () => {
    assert.deepStrictEqual(
      compareWithInventory(inventory, [
        dns("cdn.example.net", ["140.82.112.6"]),
        dns("api.github.com", ["140.82.112.6"]),
        connect("140.82.112.6", 443),
      ]).map((observed) => [observed.host, observed.kinds]),
      [["api.github.com", ["TCP 443", "lookup"]]],
    );
    assert.deepStrictEqual(
      compareWithInventory(inventory, [
        dns("one.googleapis.com", ["142.250.80.46"]),
        dns("two.googleapis.com", ["142.250.80.46"]),
        connect("142.250.80.46", 443),
      ]).map((observed) => [observed.host, observed.kinds]),
      [
        ["one.googleapis.com", ["TCP 443", "lookup"]],
        ["two.googleapis.com", ["TCP 443", "lookup"]],
      ],
    );
  });

  it("leaves out the local network, the paired server among it, and reserved names", () => {
    assert.deepStrictEqual(
      compareWithInventory(inventory, [
        connect("10.0.2.2", 3773),
        connect("::1", 3773),
        dns("connection-check.invalid", []),
        dns("localhost", ["127.0.0.1"]),
        dns("printer", ["192.168.1.9"]),
      ]),
      [],
    );
  });

  it("counts a NAT64 address as the host it reaches", () => {
    const [observed] = compareWithInventory(inventory, [connect("64:ff9b::8efa:502e", 443)]);
    assert.match(observed?.problem ?? "", /not listed/);
  });

  it("checks against the committed inventory", () => {
    const committed = JSON.parse(
      NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../..", INVENTORY_PATH), "utf8"),
    ) as Inventory;
    const [listed, unlisted] = compareWithInventory(committed, [
      dns("api.github.com", []),
      dns("unlisted.connection-check.dev", []),
    ]);
    assert.strictEqual(listed?.problem, undefined);
    assert.match(unlisted?.problem ?? "", /not listed/);
  });
});

describe("formatReport", () => {
  it("marks the app's problems and lists everyone else's hosts", () => {
    const report = formatReport({
      appPackage: APP,
      app: compareWithInventory(inventory, [dns("unlisted.googleapis.com", [])]),
      others: compareWithInventory(inventory, [
        dns("play.googleapis.com", [], "com.google.android.gms"),
      ]),
    });
    assert.include(report, "| `unlisted.googleapis.com` | lookup |");
    assert.include(report, "**not listed in docs/privacy/outbound-hosts.json**");
    assert.include(report, "`com.google.android.gms`");
  });
});
