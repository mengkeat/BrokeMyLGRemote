import { isIP } from "node:net";
import { discoverTVs } from "./discover";
import { wakeOnLan } from "./wake-on-lan";
import { TVConnection } from "../src/tv-connection";

const args = process.argv.slice(2);
function usage() {
  console.log("Usage: bun run discover/cli.ts [--connect|-c] [--ip <tv-ip>]");
  console.log("       bun run discover/cli.ts power off --ip <tv-ip>");
  console.log("       bun run discover/cli.ts power on --mac <tv-mac>");
  console.log("  --connect, -c   Connect after discovery");
  console.log("  --ip <tv-ip>    Direct connect: IPv4 address or bare hostname (no IPv6)");
  console.log("                  power off: IPv4 address only");
  console.log("  --mac <tv-mac>  Active TV interface MAC (colon, hyphen, or 12 hex digits)");
  console.log("  --help, -h     Show help");
}

function invalid(message: string): never {
  console.error(`Error: ${message}`);
  usage();
  process.exit(1);
}

if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}

let power: string | undefined;
if (args[0] === "power") {
  args.shift();
  power = args.shift();
  if (power !== "on" && power !== "off") invalid("Expected power on or power off.");
}

let connectAfterScan = false;
let ipArg: string | undefined;
let macArg: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if ((arg === "--connect" || arg === "-c") && !power && !connectAfterScan) {
    connectAfterScan = true;
  } else if (arg === "--ip" && power !== "on" && ipArg === undefined) {
    ipArg = args[++i];
    if (power === "off") {
      if (!ipArg || isIP(ipArg) !== 4) invalid("--ip requires one valid IPv4 address.");
    } else if (!ipArg || (isIP(ipArg) !== 4 && !(
      ipArg.length <= 253 && !/\s/.test(ipArg) && !/^[\d.]+$/.test(ipArg)
      && ipArg.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    ))) {
      invalid("--ip requires one valid IPv4 address or bare hostname (no IPv6).");
    }
  } else if (arg === "--mac" && power === "on" && macArg === undefined) {
    macArg = args[++i];
    if (!macArg || macArg.startsWith("-")) invalid("--mac requires a TV MAC address.");
  } else {
    invalid(`Unexpected or repeated argument: ${arg}`);
  }
}
if (power === "off" && !ipArg) invalid("power off requires --ip <tv-ip>.");
if (power === "on" && !macArg) invalid("power on requires --mac <tv-mac>.");

if (power === "on" && macArg) {
  try {
    await wakeOnLan(macArg);
    console.log("Wake-on-LAN packet sent; TV power state is not confirmed.");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    invalid(`Wake-on-LAN failed: ${message}`);
  }
  process.exit(0);
}

if (ipArg) {
  console.log(`Connecting to ${ipArg}...`);
  const connection = new TVConnection();

  try {
    await connection.connect(ipArg);
    if (power === "off") {
      await connection.turnOff();
      console.log("Power-off request accepted; TV power state is not confirmed.");
    } else {
      console.log("Connected successfully.");
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`${power === "off" ? "Power-off" : "Connection"} failed: ${message}`);
    process.exitCode = 1;
  } finally {
    connection.disconnect();
    process.exit(process.exitCode);
  }
} else {
  console.log("Scanning for LG webOS TVs on the network...\n");

  const tvs = await discoverTVs(8000);

  if (tvs.length === 0) {
    console.log("No LG TVs found. Make sure your TV is powered on and on the same network.");
    process.exit(1);
  }

  console.log(`Found ${tvs.length} TV(s):\n`);
  for (const tv of tvs) {
    console.log(`  Name : ${tv.name}`);
    console.log(`  IP   : ${tv.ip}`);
    console.log(`  UUID : ${tv.uuid}`);
    console.log();
  }

  if (!connectAfterScan) {
    process.exit(0);
  }

  const selectedIp = tvs.length === 1 ? tvs[0].ip : null;
  if (!selectedIp) {
    console.log("Multiple TVs found. Re-run with --ip <tv-ip> to choose which one to connect.");
    process.exit(1);
  }

  console.log(`Connecting to ${selectedIp}...`);
  const connection = new TVConnection();

  try {
    await connection.connect(selectedIp);
    console.log("Connected successfully.");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`Connection failed: ${message}`);
    process.exitCode = 1;
  } finally {
    connection.disconnect();
  }
}
