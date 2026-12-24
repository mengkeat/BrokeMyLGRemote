import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";

class FakeSocket extends EventEmitter {
  bind = mock((_port: number, _addr: string, callback: () => void) => callback());
  setBroadcast = mock((_enabled: boolean) => {});
  setMulticastTTL = mock((_ttl: number) => {});
  send = mock(
    (
      _buf: Buffer,
      _offset: number,
      _length: number,
      _port: number,
      _addr: string,
      callback: (error: Error | null) => void,
    ) => callback(null),
  );
  close = mock(() => {});
}

let currentSocket: FakeSocket | undefined;

mock.module("node:dgram", () => ({
  createSocket: () => {
    if (!currentSocket) throw new Error("no fake socket configured");
    return currentSocket as unknown as import("node:dgram").Socket;
  },
}));

const { discoverTVs } = await import("../discover/discover");

const errorSpy = spyOn(console, "error").mockImplementation(() => {});

afterEach(() => {
  currentSocket = undefined;
});

afterAll(() => {
  errorSpy.mockRestore();
});

function setup(): FakeSocket {
  currentSocket = new FakeSocket();
  return currentSocket;
}

function searchPackets(socket: FakeSocket): string[] {
  return socket.send.mock.calls.map((call) => call[0].toString());
}

function destinations(socket: FakeSocket): string[] {
  return socket.send.mock.calls.map((call) => call[4]);
}

test("sends the exact lowercase LG webOS search target", async () => {
  const socket = setup();
  await discoverTVs(30);

  const packets = searchPackets(socket);
  expect(packets.length).toBeGreaterThan(0);
  expect(packets.some((p) => p.includes("ST: urn:lge-com:service:webos-second-screen:1\r\n"))).toBe(true);
  expect(packets.some((p) => p.includes("webOSSecondScreen"))).toBe(false);
});

test("probes multicast, broadcast and port 1900, repeating every 2s", async () => {
  const socket = setup();
  await discoverTVs(2300);

  const dests = new Set(destinations(socket));
  expect(dests.has("239.255.255.250")).toBe(true);
  expect(dests.has("255.255.255.255")).toBe(true);
  expect(socket.send.mock.calls.every((call) => call[3] === 1900)).toBe(true);

  // Three targets per destination per probe; at least two probe rounds in 2.3s.
  const lgPackets = searchPackets(socket).filter((p) =>
    p.includes("ST: urn:lge-com:service:webos-second-screen:1\r\n"),
  );
  expect(lgPackets.length).toBeGreaterThanOrEqual(dests.size * 2);
});

test("parses LG reply, decodes DLNA name, deduplicates and ignores non-LG replies", async () => {
  const socket = setup();
  const scanning = discoverTVs(100);

  const lgReply = [
    "HTTP/1.1 200 OK",
    "LOCATION: http://192.168.1.50:1400/dd.xml",
    "USN: uuid:abc-123",
    "DLNADeviceName.lge.com: Living%20Room%20TV",
    "",
  ].join("\r\n");

  socket.emit("message", Buffer.from(lgReply), { address: "192.168.1.50" });

  const duplicate = lgReply.replace("uuid:abc-123", "uuid:other");
  socket.emit("message", Buffer.from(duplicate), { address: "192.168.1.50" });

  const otherDevice = [
    "HTTP/1.1 200 OK",
    "LOCATION: http://192.168.1.60:1400/dd.xml",
    "USN: uuid:non-lg",
    "SERVER: Some/1.0 UPnP/1.0 Other/1.0",
    "",
  ].join("\r\n");
  socket.emit("message", Buffer.from(otherDevice), { address: "192.168.1.60" });

  const tvs = await scanning;
  expect(tvs).toHaveLength(1);
  expect(tvs[0]).toEqual({
    name: "Living Room TV",
    ip: "192.168.1.50",
    uuid: "uuid:abc-123",
  });
});

test("socket error resolves with TVs found so far", async () => {
  const socket = setup();
  const scanning = discoverTVs(5000);

  const lgReply = [
    "HTTP/1.1 200 OK",
    "LOCATION: http://192.168.1.70:1400/dd.xml",
    "USN: uuid:err-tv",
    "DLNADeviceName.lge.com: Bedroom",
    "",
  ].join("\r\n");
  socket.emit("message", Buffer.from(lgReply), { address: "192.168.1.70" });
  socket.emit("error", new Error("boom"));

  const tvs = await scanning;
  expect(tvs).toHaveLength(1);
  expect(tvs[0].ip).toBe("192.168.1.70");
  expect(tvs[0].uuid).toBe("uuid:err-tv");
  expect(socket.close).toHaveBeenCalled();
});
