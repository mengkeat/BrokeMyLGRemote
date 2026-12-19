import { createSocket } from "node:dgram";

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
