import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as dgram from "node:dgram";
import { EventEmitter } from "node:events";
import * as fsPromises from "node:fs/promises";
import { parseArpTable, resolveMacFromIp, wakeOnLan } from "../discover/wake-on-lan";

class FakeSocket extends EventEmitter {
  bindError?: Error;
  broadcastError?: Error;
  sendError?: Error;
  sendThrows = false;
  closeError?: Error;
  bind = mock((_port: number, callback: () => void) => {
    if (this.bindError) queueMicrotask(() => this.emit("error", this.bindError));
    else callback();
  });
  setBroadcast = mock((_enabled: boolean) => {
    if (this.broadcastError) throw this.broadcastError;
  });
  send = mock((_packet: Buffer, _port: number, _host: string, callback: (error: Error | null) => void) => {
    if (this.sendThrows) throw this.sendError;
    callback(this.sendError ?? null);
  });
  close = mock(() => {
    if (this.closeError) throw this.closeError;
  });
}

const createSocket = spyOn(dgram, "createSocket");
const readFile = spyOn(fsPromises, "readFile");

afterEach(() => {
  createSocket.mockReset();
  readFile.mockReset();
});
afterAll(() => {
  createSocket.mockRestore();
  readFile.mockRestore();
});

function fakeSocket() {
  const socket = new FakeSocket();
  createSocket.mockReturnValue(socket as unknown as dgram.Socket);
  return socket;
}

test.each(["01:23:45:67:89:aB", "01-23-45-67-89-AB", "0123456789ab"])(
  "sends the exact magic packet for %s and closes the socket",
  async (mac) => {
    const socket = fakeSocket();
    await wakeOnLan(mac);

    expect(createSocket).toHaveBeenCalledWith("udp4");
    expect(socket.bind).toHaveBeenCalledWith(0, expect.any(Function));
    expect(socket.setBroadcast).toHaveBeenCalledWith(true);
    expect(socket.send).toHaveBeenCalledTimes(1);
    const [packet, port, host] = socket.send.mock.calls[0];
    expect(packet).toEqual(Buffer.from([
      255, 255, 255, 255, 255, 255,
      ...Array.from({ length: 16 }, () => [1, 35, 69, 103, 137, 171]).flat(),
    ]));
    expect(packet.length).toBe(102);
    expect(port).toBe(9);
    expect(host).toBe("255.255.255.255");
    expect(socket.close).toHaveBeenCalledTimes(1);
  },
);

test.each([
  "", "0123456789a", "0123456789abcd", "0123456789ag",
  "01:23:45:67:89", "01:23:45:67:89:ab:cd", "1:23:45:67:89:ab",
  "01:23-45:67:89:ab", "01.23.45.67.89.ab", "0123.4567.89ab",
  " 0123456789ab", "0123456789ab ", "0123456789ab\n", "0123456789ab\r\n",
  "01:23:45:67:89:ab\n", "01:23:45:67:89:zz", "01::23:45:67:89:ab",
])("rejects malformed MAC %j before creating a socket", async (mac) => {
  await expect(wakeOnLan(mac)).rejects.toThrow("Invalid MAC address");
  expect(createSocket).not.toHaveBeenCalled();
});

test.each(["bind", "broadcast", "send", "send throw"])("reports %s failure and closes the socket", async (failure) => {
  const socket = fakeSocket();
  const error = new Error(`${failure} failed`);
  if (failure === "bind") socket.bindError = error;
  else if (failure === "broadcast") socket.broadcastError = error;
  else socket.sendError = error;
  socket.sendThrows = failure === "send throw";

  await expect(wakeOnLan("0123456789ab")).rejects.toBe(error);
  expect(socket.close).toHaveBeenCalledTimes(1);
});

test("preserves a bind error when the socket is not running", async () => {
  const socket = fakeSocket();
  socket.bindError = new Error("bind failed");
  socket.closeError = Object.assign(new Error("not running"), { code: "ERR_SOCKET_DGRAM_NOT_RUNNING" });
  await expect(wakeOnLan("0123456789ab")).rejects.toBe(socket.bindError);
  expect(socket.close).toHaveBeenCalledTimes(1);
});

const ARP_HEADER = "IP address       HW type     Flags       HW address            Mask     Device\n";
const ARP_COMPLETE = `${ARP_HEADER}192.168.1.50     0x1         0x2         aa:bb:cc:dd:ee:FF     *        eth0\n`;

test("parseArpTable returns a lowercase MAC for the matching complete entry", () => {
  expect(parseArpTable(ARP_COMPLETE, "192.168.1.50")).toBe("aa:bb:cc:dd:ee:ff");
});

test.each([
  ["incomplete flag 0x0", `${ARP_HEADER}192.168.1.50 0x1 0x0 aa:bb:cc:dd:ee:ff * eth0\n`],
  ["a different IP", `${ARP_HEADER}192.168.1.51 0x1 0x2 aa:bb:cc:dd:ee:ff * eth0\n`],
  ["a short line", "192.168.1.50 0x1 0x2 aa:bb:cc:dd:ee:ff\n"],
  ["an invalid MAC", `${ARP_HEADER}192.168.1.50 0x1 0x2 zz:bb:cc:dd:ee:ff * eth0\n`],
  ["empty text", ""],
])("parseArpTable returns null for %s", (_name, text) => {
  expect(parseArpTable(text, "192.168.1.50")).toBeNull();
});

test.each(["tv.local", "::1", "999.1.1.1", ""])(
  "resolveMacFromIp rejects invalid IPv4 %j before file or socket I/O",
  async (ip) => {
    await expect(resolveMacFromIp(ip)).rejects.toThrow("Invalid IPv4 address");
    expect(readFile).not.toHaveBeenCalled();
    expect(createSocket).not.toHaveBeenCalled();
  },
);

test("resolveMacFromIp returns an existing complete ARP entry without probing", async () => {
  readFile.mockResolvedValue(ARP_COMPLETE);
  await expect(resolveMacFromIp("192.168.1.50")).resolves.toBe("aa:bb:cc:dd:ee:ff");
  expect(readFile).toHaveBeenCalledWith("/proc/net/arp", "utf8");
  expect(createSocket).not.toHaveBeenCalled();
});

test("resolveMacFromIp sends a UDP probe and polls until the ARP entry appears", async () => {
  const socket = fakeSocket();
  readFile.mockResolvedValueOnce(ARP_HEADER).mockResolvedValueOnce(ARP_COMPLETE);

  await expect(resolveMacFromIp("192.168.1.50")).resolves.toBe("aa:bb:cc:dd:ee:ff");
  expect(createSocket).toHaveBeenCalledWith("udp4");
  expect(socket.send).toHaveBeenCalledTimes(1);
  const [payload, port, host] = socket.send.mock.calls[0];
  expect(payload.length).toBe(1);
  expect(port).toBe(9);
  expect(host).toBe("192.168.1.50");
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(readFile).toHaveBeenCalledTimes(2);
});

test("resolveMacFromIp throws a helpful error when no complete ARP entry appears", async () => {
  fakeSocket();
  readFile.mockResolvedValue(ARP_HEADER);

  await expect(resolveMacFromIp("192.168.1.50")).rejects.toThrow(
    "No MAC address found for 192.168.1.50 in the ARP table. Keep the TV in network standby or wake it once so it answers ARP.",
  );
  expect(readFile.mock.calls.length).toBeGreaterThan(1);
});

test("resolveMacFromIp surfaces ARP table read errors without probing", async () => {
  const error = Object.assign(new Error("no /proc/net/arp"), { code: "ENOENT" });
  readFile.mockRejectedValue(error);

  await expect(resolveMacFromIp("192.168.1.50")).rejects.toBe(error);
  expect(createSocket).not.toHaveBeenCalled();
});
