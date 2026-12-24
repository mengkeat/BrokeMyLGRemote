import { createSocket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

const ARP_TABLE_PATH = "/proc/net/arp";
const MAC_COLON_PATTERN = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

/** Send a magic packet; this does not confirm that the TV powered on. */
export async function wakeOnLan(mac: string): Promise<void> {
  if (!/^(?:[0-9a-f]{12}|[0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{2}(?:-[0-9a-f]{2}){5})(?![\s\S])/i.test(mac)) {
    throw new Error("Invalid MAC address");
  }

  const address = Buffer.from(mac.replace(/[:-]/g, ""), "hex");
  const packet = Buffer.alloc(102, 0xff);
  for (let offset = 6; offset < packet.length; offset += address.length) {
    address.copy(packet, offset);
  }

  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
          socket.send(packet, 9, "255.255.255.255", (error) => {
            if (error) reject(error);
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    try {
      socket.close();
    } catch (error) {
      // A failed bind can leave no running socket to close.
      if ((error as NodeJS.ErrnoException).code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") throw error;
    }
  }
}

/** Extract the complete ARP entry MAC for an IPv4 address from /proc/net/arp text. */
export function parseArpTable(text: string, ip: string): string | null {
  for (const line of text.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length !== 6) continue;
    const [address, , flags, mac] = columns;
    if (address !== ip) continue;
    if ((Number.parseInt(flags, 16) & 0x2) === 0) continue; // 0x2 = complete entry
    if (!MAC_COLON_PATTERN.test(mac)) continue;
    return mac.toLowerCase();
  }
  return null;
}

/** Look up a TV MAC by IPv4 address, nudging ARP with a tiny UDP datagram if needed. */
export async function resolveMacFromIp(ip: string): Promise<string> {
  if (isIP(ip) !== 4) throw new Error("Invalid IPv4 address");

  const readMac = async () => parseArpTable(await readFile(ARP_TABLE_PATH, "utf8"), ip);

  const known = await readMac();
  if (known) return known;

  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve) => {
      socket.once("error", () => resolve());
      socket.send(Buffer.alloc(1), 9, ip, () => resolve());
    });
  } catch {
    // ARP resolution can still succeed without a completed send.
  } finally {
    try {
      socket.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") throw error;
    }
  }

  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    await Bun.sleep(100);
    const mac = await readMac();
    if (mac) return mac;
  }

  throw new Error(
    `No MAC address found for ${ip} in the ARP table. Keep the TV in network standby or wake it once so it answers ARP.`,
  );
}
