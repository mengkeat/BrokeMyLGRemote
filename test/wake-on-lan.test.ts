import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { wakeOnLan } from "../discover/wake-on-lan";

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

afterEach(() => createSocket.mockReset());
afterAll(() => createSocket.mockRestore());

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
