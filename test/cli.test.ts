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
    expect(output).toContain("power on --ip <tv-ip>");
    expect(output).toContain("input HDMI_1|HDMI_2 --ip <tv-ip>");
    expect(output).toContain("IPv4 address or bare hostname");
    expect(output).toContain("power on/off, input: IPv4 address only");
    expect(output).not.toContain("--mac");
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
  ["power", "on", "--ip"],
  ["power", "on", "--ip", "tv.local"],
  ["power", "on", "--ip", "::1"],
  ["power", "on", "--ip", "999.1.1.1"],
  ["power", "on", "--ip", "192.0.2.1", "--ip", "192.0.2.2"],
  ["power", "on", "--ip", "192.0.2.1", "--connect"],
  ["power", "on", "--mac", "AA:BB:CC:DD:EE:FF"],
  ["input"],
  ["input", "HDMI_3"],
  ["input", "hdmi1"],
  ["input", "HDMI_1"],
  ["input", "HDMI_1", "--ip"],
  ["input", "HDMI_1", "--ip", "tv.local"],
  ["input", "HDMI_1", "--ip", "::1"],
  ["input", "HDMI_1", "--ip", "999.1.1.1"],
  ["input", "HDMI_1", "--ip", "192.0.2.1", "--connect"],
  ["input", "HDMI_1", "--ip", "192.0.2.1", "--ip", "192.0.2.2"],
  ["input", "HDMI_1", "extra", "--ip", "192.0.2.1"],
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
        resolveMacFromIp() { throw new Error("Unexpected wake packet"); },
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

test("CLI power on resolves MAC from IP and sends Wake-on-LAN", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-cli-"));
  const preload = join(dir, "preload.ts");
  try {
    await writeFile(preload, `
      import { mock } from "bun:test";
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/tv-connection.ts"))}, () => ({
        TVConnection: class {
          connect() { throw new Error("Unexpected connection"); }
          disconnect() { throw new Error("Unexpected disconnect"); }
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/discover.ts"))}, () => ({
        discoverTVs() { throw new Error("Unexpected discovery"); },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/wake-on-lan.ts"))}, () => ({
        resolveMacFromIp(ip) {
          console.log("MOCK RESOLVE " + ip);
          return "aa:bb:cc:dd:ee:ff";
        },
        wakeOnLan(mac) { console.log("MOCK WAKE " + mac); },
      }));
    `);
    const result = Bun.spawnSync(
      [process.execPath, "run", "--preload", preload, cli, "power", "on", "--ip", "192.0.2.1"],
      { stdout: "pipe", stderr: "pipe", timeout: 2000 },
    );
    expect(result.signalCode).toBeFalsy();
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toBe(
      "MOCK RESOLVE 192.0.2.1\nMOCK WAKE aa:bb:cc:dd:ee:ff\n" +
      "Wake-on-LAN packet sent; TV power state is not confirmed.\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const inputPreload = `
  import { mock } from "bun:test";
  mock.module(${JSON.stringify(join(import.meta.dir, "../src/tv-connection.ts"))}, () => ({
    TVConnection: class {
      async connect(host) { console.log("MOCK CONNECT " + host); }
      async switchInput(id) { console.log("MOCK SWITCH " + id); }
      disconnect() { console.log("MOCK DISCONNECT"); }
    },
  }));
  mock.module(${JSON.stringify(join(import.meta.dir, "../discover/discover.ts"))}, () => ({
    discoverTVs() { throw new Error("Unexpected discovery"); },
  }));
  mock.module(${JSON.stringify(join(import.meta.dir, "../discover/wake-on-lan.ts"))}, () => ({
    resolveMacFromIp() { throw new Error("Unexpected wake packet"); },
    wakeOnLan() { throw new Error("Unexpected wake packet"); },
  }));
`;

test("CLI input switches HDMI input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-cli-"));
  const preload = join(dir, "preload.ts");
  try {
    await writeFile(preload, inputPreload);
    const result = Bun.spawnSync(
      [process.execPath, "run", "--preload", preload, cli, "input", "HDMI_2", "--ip", "192.0.2.1"],
      { stdout: "pipe", stderr: "pipe", timeout: 2000 },
    );
    expect(result.signalCode).toBeFalsy();
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toBe(
      "Connecting to 192.0.2.1...\nMOCK CONNECT 192.0.2.1\nMOCK SWITCH HDMI_2\n" +
      "Switched input to HDMI_2.\nMOCK DISCONNECT\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI input reports switch errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-cli-"));
  const preload = join(dir, "preload.ts");
  try {
    await writeFile(preload, `
      import { mock } from "bun:test";
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/tv-connection.ts"))}, () => ({
        TVConnection: class {
          async connect(host) { console.log("MOCK CONNECT " + host); }
          async switchInput() { throw new Error("Input denied"); }
          disconnect() { console.log("MOCK DISCONNECT"); }
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/discover.ts"))}, () => ({
        discoverTVs() { throw new Error("Unexpected discovery"); },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../discover/wake-on-lan.ts"))}, () => ({
        resolveMacFromIp() { throw new Error("Unexpected wake packet"); },
        wakeOnLan() { throw new Error("Unexpected wake packet"); },
      }));
    `);
    const result = Bun.spawnSync(
      [process.execPath, "run", "--preload", preload, cli, "input", "HDMI_1", "--ip", "192.0.2.1"],
      { stdout: "pipe", stderr: "pipe", timeout: 2000 },
    );
    expect(result.signalCode).toBeFalsy();
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe(
      "Connecting to 192.0.2.1...\nMOCK CONNECT 192.0.2.1\nMOCK DISCONNECT\n",
    );
    expect(result.stderr.toString()).toContain("Input switch failed: Input denied");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
