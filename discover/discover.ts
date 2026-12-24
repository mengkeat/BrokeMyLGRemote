import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { DiscoveredTV } from "../src/types";

const SSDP_ADDR = "239.255.255.250";
const SSDP_BROADCAST_ADDR = "255.255.255.255";
const SSDP_PORT = 1900;
const PROBE_INTERVAL_MS = 2000;

const SEARCH_TARGETS = [
  "urn:lge-com:service:webos-second-screen:1",
  "urn:dial-multiscreen-org:service:dial:1",
  "ssdp:all",
];

function buildMSearch(st: string): string {
  return [
    "M-SEARCH * HTTP/1.1",
    `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    "MX: 5",
    `ST: ${st}`,
    "",
    "",
  ].join("\r\n");
}

function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of raw.split("\r\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return headers;
}

function extractIpFromLocation(location: string): string | null {
  try {
    return new URL(location).hostname;
  } catch {
    return null;
  }
}

function isLGWebOS(raw: string): boolean {
  const lc = raw.toLowerCase();
  return lc.includes("webos") || lc.includes("lge") || lc.includes("lg ");
}

/** Decode the URL-encoded `DLNADeviceName.lge.com` SSDP header value. */
function decodeDlnaName(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

/**
 * Fetch the friendly name from the device-description XML at the SSDP LOCATION.
 * The location port varies by responder (e.g. 1873 DIAL, 1340 DLNA/DMR, 1400,
 * 1505), so probing fixed ports does not work — always use the advertised URL.
 * Returns null if unreachable so the caller keeps its default name.
 */
async function fetchDeviceName(locationUrl: string): Promise<string | null> {
  try {
    const resp = await fetch(locationUrl, { signal: AbortSignal.timeout(2000) });
    const text = await resp.text();
    const match = text.match(/<friendlyName>([^<]+)<\/friendlyName>/);
    if (match) return match[1];
  } catch {
    // device description unreachable; caller falls back to the default name
  }
  return null;
}

function ipToInt(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function intToIp(n: number): string {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");
}

/** Directed subnet broadcast addresses for every non-internal IPv4 interface. */
function getBroadcastAddresses(): string[] {
  const result = new Set<string>();
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family !== "IPv4" || iface.internal) continue;
      const addr = ipToInt(iface.address);
      const mask = ipToInt(iface.netmask);
      if (addr === null || mask === null || addr === 0) continue;
      if (mask === 0xffffffff) continue;
      const bcast = (addr | (~mask >>> 0)) >>> 0;
      if (bcast === 0) continue;
      result.add(intToIp(bcast));
    }
  }
  return [...result];
}

export async function discoverTVs(timeoutMs = 8000): Promise<DiscoveredTV[]> {
  const found = new Map<string, DiscoveredTV>();
  const pendingNames: Promise<void>[] = [];
  const destinations = [...new Set([SSDP_ADDR, ...getBroadcastAddresses(), SSDP_BROADCAST_ADDR])];

  return new Promise((resolve) => {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let closed = false;
    let probeTimer: ReturnType<typeof setInterval> | undefined;

    socket.on("message", (buf, rinfo) => {
      const raw = buf.toString();
      if (!isLGWebOS(raw)) return;

      const headers = parseHeaders(raw);
      const location = headers["location"];
      const usn = headers["usn"] || rinfo.address;
      const ip = location ? extractIpFromLocation(location) : rinfo.address;
      if (!ip || found.has(ip)) return;

      // Prefer the name embedded in the SSDP packet (no network round-trip),
      // then fall back to the device-description XML at the LOCATION URL.
      const packetName = headers["dlndevicename.lge.com"]
        ? decodeDlnaName(headers["dlndevicename.lge.com"]!)
        : null;
      const tv: DiscoveredTV = { name: packetName ?? "LG TV", ip, uuid: usn };
      found.set(ip, tv);

      if (!packetName && location) {
        const namePromise = fetchDeviceName(location).then((name) => {
          if (name) tv.name = name;
        });
        pendingNames.push(namePromise);
      }
    });

    socket.on("error", (err) => {
      console.error("SSDP socket error:", err.message);
      if (probeTimer) clearInterval(probeTimer);
      if (!closed) {
        closed = true;
        socket.close();
      }
      resolve([...found.values()]);
    });

    socket.on("close", () => {
      if (probeTimer) clearInterval(probeTimer);
      closed = true;
    });

    socket.bind(0, "0.0.0.0", () => {
      socket.setBroadcast(true);
      // Default multicast TTL can be too low for some networks/subnet
      // configurations; raise it so M-SEARCH reliably stays on the local link.
      socket.setMulticastTTL(4);

      const probe = () => {
        if (closed) return;
        for (const st of SEARCH_TARGETS) {
          const b = Buffer.from(buildMSearch(st));
          for (const dest of destinations) {
            socket.send(b, 0, b.length, SSDP_PORT, dest, () => {
              // Ignore send errors for individual destinations.
            });
          }
        }
      };

      probe();
      probeTimer = setInterval(probe, PROBE_INTERVAL_MS);
    });

    setTimeout(async () => {
      if (probeTimer) clearInterval(probeTimer);
      if (!closed) {
        closed = true;
        socket.close();
      }
      await Promise.allSettled(pendingNames);
      resolve([...found.values()]);
    }, timeoutMs);
  });
}
