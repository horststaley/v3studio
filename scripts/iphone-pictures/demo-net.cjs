// Loaded before the demo server of a walk that shows a dispatcher's browser. The one site that the
// stand-in agent opens leads to the demo's own page, so no picture hangs on the internet. The
// server's own checks stay: they see a public address, and only the last step goes elsewhere.
const NodeChildProcess = require("node:child_process");
const NodeDnsPromises = require("node:dns/promises");
const NodeModule = require("node:module");
const NodeNet = require("node:net");

const { site, port, key } = JSON.parse(process.env.DEMO_SITE);
const { lookup } = NodeDnsPromises;
const { connect } = NodeNet;
const { spawn } = NodeChildProcess;

NodeDnsPromises.lookup = (host, options) =>
  host === site
    ? Promise.resolve([{ address: "93.184.215.14", family: 4 }])
    : lookup(host, options);
NodeNet.connect = (options, ...rest) =>
  options?.host === site
    ? connect({ host: "127.0.0.1", port }, ...rest)
    : connect(options, ...rest);
// Chrome, which a script of the server's may start, takes this one certificate, which nobody signed.
NodeChildProcess.spawn = (command, args, ...rest) =>
  Array.isArray(args) && args.some((arg) => String(arg).startsWith("--user-data-dir="))
    ? spawn(command, [`--ignore-certificate-errors-spki-list=${key}`, ...args], ...rest)
    : spawn(command, args, ...rest);
NodeModule.syncBuiltinESMExports();
