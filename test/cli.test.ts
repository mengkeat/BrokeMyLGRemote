import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const cli = join(import.meta.dir, "../discover/cli.ts");

function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, "run", cli, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 2000,
  });
  expect(result.signalCode).toBeFalsy();
  const output = result.stdout.toString() + result.stderr.toString();
  expect(output).not.toContain("Scanning for");
  expect(output).not.toContain("Connecting to");
  expect(output).not.toContain("packet sent");
  return { exitCode: result.exitCode, output };
}

const helpArgs: string[][] = [["--help"], ["-h"], ["power", "off", "--help"], ["power", "on", "-h"]];
test.each(helpArgs)(
  "CLI help: %j",
  (...args) => {
    const { exitCode, output } = run(...args);
    expect(exitCode).toBe(0);
    expect(output).toContain("--connect|-c");
    expect(output).toContain("power off --ip <tv-ip>");
    expect(output).toContain("power on --mac <tv-mac>");
    expect(output).toContain("IPv4 address or bare hostname");
    expect(output).toContain("power off: IPv4 address only");
  },
);

// Only invalid commands: no discovery, TV connection, valid wake packet, or pairing config access.
const invalidArgs = [
  ["power"],
  ["power", "toggle"],
  ["power", "off"],
  ["power", "off", "--ip"],
  ["power", "off", "--ip", "tv.local"],
  ["power", "off", "--ip", "999.1.1.1"],
  ["power", "off", "--ip", "::1"],
  ["power", "off", "--mac", "AA:BB:CC:DD:EE:FF"],
  ["power", "off", "--ip", "192.0.2.1", "--connect"],
  ["power", "off", "--ip", "192.0.2.1", "--mac", "AA:BB:CC:DD:EE:FF"],
  ["power", "off", "--ip", "192.0.2.1", "--ip", "192.0.2.2"],
  ["power", "off", "--ip", "192.0.2.1", "192.0.2.2"],
  ["power", "on"],
  ["power", "on", "--mac"],
  ["power", "on", "--mac", "--ip"],
  ["power", "on", "--mac", "not-a-mac"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:GG"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:FF\n"],
  ["power", "on", "--ip", "192.0.2.1"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:FF", "-c"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:FF", "--ip", "192.0.2.1"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:FF", "--mac", "001122334455"],
  ["--ip"],
  ["--ip", "--connect"],
  ...["999.1.1.1", "::1", "[::1]", "-tv.local", "tv..local", "tv-.local", "tv_local",
    "tv.local:3001", "wss://tv.local", "tv.local/path", "tv.local?x=1", "tv.local#x",
    "user@tv.local", "tv.local\\path", "tv.local\n", "tv local", "%74v.local",
  ].map(host => ["--ip", host]),
  ["--mac", "AA:BB:CC:DD:EE:FF"],
  ["--unknown"],
  ["on"],
  ["--connect", "-c"],
];

test.each(invalidArgs)("CLI rejects invalid arguments: %j", (...args) => {
  const { exitCode, output } = run(...args);
  expect(exitCode).not.toBe(0);
  expect(output).toContain("Error:");
  expect(output).toContain("Usage:");
});

test("CLI direct connect accepts bare hostnames without network or saved config access", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-cli-"));
  const preload = join(dir, "preload.ts");
  try {
    await writeFile(preload, `
      import { mock } from "bun:test";
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/tv-connection.ts"))}, () => ({
        TVConnection: class {
          async connect(host) { console.log("MOCK CONNECT " + host); }
          disconnect() { console.log("MOCK DISCONNECT"); }
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/discover.ts"))}, () => ({
        discoverTVs() { throw new Error("Unexpected discovery"); },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/wake-on-lan.ts"))}, () => ({
        wakeOnLan() { throw new Error("Unexpected wake packet"); },
      }));
    `);
    for (const args of [["--ip", "tv.local"], ["--connect", "--ip", "localhost"]]) {
      const result = Bun.spawnSync([process.execPath, "run", "--preload", preload, cli, ...args], {
        stdout: "pipe", stderr: "pipe", timeout: 2000,
      });
      expect(result.signalCode).toBeFalsy();
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString()).toBe(
        `Connecting to ${args.at(-1)}...\nMOCK CONNECT ${args.at(-1)}\nConnected successfully.\nMOCK DISCONNECT\n`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
