import { isIP } from "node:net";
import { discoverTVs } from "./discover";
import { resolveMacFromIp, wakeOnLan } from "./wake-on-lan";
import { TVConnection } from "../src/tv-connection";

const args = process.argv.slice(2);
function usage() {
  console.log("Usage: bun run discover/cli.ts [--connect|-c] [--ip <tv-ip>]");
  console.log("       bun run discover/cli.ts power off --ip <tv-ip>");
  console.log("       bun run discover/cli.ts power on --ip <tv-ip>");
  console.log("       bun run discover/cli.ts input HDMI_1|HDMI_2 --ip <tv-ip>");
  console.log("  --connect, -c   Connect after discovery");
  console.log("  --ip <tv-ip>    Direct connect: IPv4 address or bare hostname (no IPv6)");
  console.log("                  power on/off, input: IPv4 address only");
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
let inputArg: string | undefined;
if (args[0] === "power") {
  args.shift();
  power = args.shift();
  if (power !== "on" && power !== "off") invalid("Expected power on or power off.");
} else if (args[0] === "input") {
  args.shift();
  inputArg = args.shift();
  if (inputArg !== "HDMI_1" && inputArg !== "HDMI_2") invalid("Expected input HDMI_1 or HDMI_2.");
}

let connectAfterScan = false;
let ipArg: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if ((arg === "--connect" || arg === "-c") && !power && !inputArg && !connectAfterScan) {
    connectAfterScan = true;
  } else if (arg === "--ip" && ipArg === undefined) {
    ipArg = args[++i];
    if (power || inputArg) {
      if (!ipArg || isIP(ipArg) !== 4) invalid("--ip requires one valid IPv4 address.");
    } else if (!ipArg || (isIP(ipArg) !== 4 && !(
      ipArg.length <= 253 && !/\s/.test(ipArg) && !/^[\d.]+$/.test(ipArg)
      && ipArg.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    ))) {
      invalid("--ip requires one valid IPv4 address or bare hostname (no IPv6).");
    }
  } else {
    invalid(`Unexpected or repeated argument: ${arg}`);
  }
}
if (power && !ipArg) invalid(`power ${power} requires --ip <tv-ip>.`);
if (inputArg && !ipArg) invalid(`input ${inputArg} requires --ip <tv-ip>.`);

if (power === "on" && ipArg) {
  try {
    await wakeOnLan(await resolveMacFromIp(ipArg));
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
    } else if (inputArg) {
      await connection.switchInput(inputArg);
      console.log(`Switched input to ${inputArg}.`);
    } else {
      console.log("Connected successfully.");
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const label = power === "off" ? "Power-off" : inputArg ? "Input switch" : "Connection";
    console.error(`${label} failed: ${message}`);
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
