import { test, expect } from "bun:test";
import { TVConnection } from "../src/tv-connection";
import { makeFakeFactory, makeMemoryStore, waitFor, registeredResponse } from "./helpers/fake-tv";

function setup(config: ReturnType<typeof makeMemoryStore> = makeMemoryStore()) {
  const fake = makeFakeFactory();
  const tv = new TVConnection({ socketFactory: fake.factory, savedTvsStore: config.store });
  return { tv, fake, config };
}

test("first-time pairing sends no client-key and persists the returned key", async () => {
  const { tv, fake, config } = setup();

  const connectPromise = tv.connect("192.0.2.10");
  const main = await waitFor(() => fake.sockets[0]);

  main.open(); // socket connected → client registers immediately
  const reg = (await waitFor(() => main.lastSent())) as {
    id: string;
    type: string;
    payload?: Record<string, unknown>;
  };
  expect(reg.type).toBe("register");
  expect(reg.payload?.["client-key"]).toBeUndefined(); // first time: no key sent

  main.receive(registeredResponse(reg.id, "client-key-A"));
  await connectPromise;

  expect(tv.getStatus().status).toBe("ready");
  expect(config.findByIp("192.0.2.10")).toEqual({ ip: "192.0.2.10", clientKey: "client-key-A" });

  tv.disconnect();
});

test("reconnecting with a matching saved key sends the key and reaches ready silently", async () => {
  const { tv, fake, config } = setup(
    makeMemoryStore([{ ip: "192.0.2.20", clientKey: "saved-key-B" }]),
  );

  const connectPromise = tv.connect("192.0.2.20");
  const main = await waitFor(() => fake.sockets[0]);

  main.open();
  const reg = (await waitFor(() => main.lastSent())) as {
    id: string;
    payload?: Record<string, unknown>;
  };
  expect(reg.payload?.["client-key"]).toBe("saved-key-B");

  main.receive(registeredResponse(reg.id, "saved-key-B")); // no new pairing prompt
  await connectPromise;

  expect(tv.getStatus().status).toBe("ready");
  // The saved key is preserved on disk across a silent reconnect.
  expect(config.findByIp("192.0.2.20")).toEqual({ ip: "192.0.2.20", clientKey: "saved-key-B" });

  tv.disconnect();
});

test("connecting to a different TV keeps the previous TV saved without leaking its key", async () => {
  const { tv, fake, config } = setup(
    makeMemoryStore([{ ip: "192.0.2.30", clientKey: "tv-A-key" }]),
  );

  // Stored config is for 192.0.2.30; connecting to a different IP must drop it.
  const connectPromise = tv.connect("192.0.2.99");
  const main = await waitFor(() => fake.forUrl("192.0.2.99"));

  main.open();
  const reg = (await waitFor(() => main.lastSent())) as {
    id: string;
    payload?: Record<string, unknown>;
  };
  expect(reg.payload?.["client-key"]).toBeUndefined(); // no stale key leaked

  main.receive(registeredResponse(reg.id, "tv-B-key"));
  await connectPromise;

  // Both TVs are now saved; TV A's key is untouched and was never sent to TV B.
  expect(config.findByIp("192.0.2.30")).toEqual({ ip: "192.0.2.30", clientKey: "tv-A-key" });
  expect(config.findByIp("192.0.2.99")).toEqual({ ip: "192.0.2.99", clientKey: "tv-B-key" });
  tv.disconnect();
});

test("a rejected saved key recovers with one fresh keyless pairing on the same socket", async () => {
  const { tv, fake, config } = setup(
    makeMemoryStore([{ ip: "192.0.2.40", clientKey: "stale-key" }]),
  );

  const connectPromise = tv.connect("192.0.2.40");
  const main = await waitFor(() => fake.forUrl("192.0.2.40"));

  main.open();
  const reg1 = (await waitFor(() =>
    main.sent.find((m) => m.type === "register"),
  )) as { id: string; payload?: Record<string, unknown> };
  expect(reg1.payload?.["client-key"]).toBe("stale-key");

  // TV rejects the saved key.
  main.receive({ id: reg1.id, type: "error", error: "AUTH_ERROR" });

  // ...which triggers exactly one keyless retry on the same socket.
  const reg2 = (await waitFor(() => {
    const regs = main.sent.filter((m) => m.type === "register");
    return regs.length >= 2 ? regs[1] : undefined;
  })) as { id: string; payload?: Record<string, unknown> };
  expect(reg2.payload?.["client-key"]).toBeUndefined();

  main.receive(registeredResponse(reg2.id, "fresh-key"));
  await connectPromise;

  expect(tv.getStatus().status).toBe("ready");
  expect(config.findByIp("192.0.2.40")).toEqual({ ip: "192.0.2.40", clientKey: "fresh-key" });
  // No second endpoint was tried; recovery stayed on the first socket.
  expect(fake.sockets.filter((s) => s.url.includes(":3001"))).toHaveLength(1);
  tv.disconnect();
});

test("a rejected keyless registration fails fast without looping or re-prompting", async () => {
  const { tv, fake, config } = setup(
    makeMemoryStore([{ ip: "192.0.2.50", clientKey: "stale-key" }]),
  );

  const connectPromise = tv.connect("192.0.2.50");
  const main = await waitFor(() => fake.forUrl("192.0.2.50"));

  main.open();
  const reg1 = (await waitFor(() =>
    main.sent.find((m) => m.type === "register"),
  )) as { id: string };
  main.receive({ id: reg1.id, type: "error", error: "AUTH_ERROR" });

  const reg2 = (await waitFor(() => {
    const regs = main.sent.filter((m) => m.type === "register");
    return regs.length >= 2 ? regs[1] : undefined;
  })) as { id: string };
  main.receive({ id: reg2.id, type: "error", error: "AUTH_ERROR" });

  await expect(connectPromise).rejects.toThrow(/AUTH_ERROR|Registration rejected/i);
  expect(tv.getStatus().status).toBe("disconnected");
  // Only one endpoint socket was ever opened.
  expect(fake.sockets).toHaveLength(1);
  // The original saved key is left on disk (not erased on a failed re-pair).
  expect(config.findByIp("192.0.2.50")).toEqual({ ip: "192.0.2.50", clientKey: "stale-key" });
  tv.disconnect();
});

test("a PROMPT intermediate response keeps the registration open until registered", async () => {
  const { tv, fake, config } = setup();

  const connectPromise = tv.connect("192.0.2.70");
  const main = await waitFor(() => fake.sockets[0]);
  main.open();

  const reg = (await waitFor(() =>
    main.sent.find((m) => m.type === "register"),
  )) as { id: string };

  // The TV acknowledges prompt pairing (intermediate) but does not finish yet.
  main.receive({ id: reg.id, type: "response", payload: { pairingType: "PROMPT" } });
  expect(tv.getStatus().pairingType).toBe("PROMPT");
  expect(tv.getStatus().status).toBe("pairing");

  // Only after the user approves on the TV does registration complete.
  main.receive(registeredResponse(reg.id, "prompt-key"));
  await connectPromise;

  expect(tv.getStatus().status).toBe("ready");
  expect(config.findByIp("192.0.2.70")).toEqual({ ip: "192.0.2.70", clientKey: "prompt-key" });
  tv.disconnect();
});

test("pairing a second TV keeps both saved and reuses each TV's own key by IP", async () => {
  const { tv, fake, config } = setup(
    makeMemoryStore([{ ip: "192.0.2.10", clientKey: "key-A" }]),
  );

  // Pair a second TV from scratch.
  const connectB = tv.connect("192.0.2.11");
  const mainB = await waitFor(() => fake.forUrl("192.0.2.11"));
  mainB.open();
  const regB = (await waitFor(() => mainB.lastSent())) as { id: string; payload?: Record<string, unknown> };
  expect((regB.payload as Record<string, unknown> | undefined)?.["client-key"]).toBeUndefined();
  mainB.receive(registeredResponse(regB.id, "key-B"));
  await connectB;

  expect(config.all().map((t) => t.ip).sort()).toEqual(["192.0.2.10", "192.0.2.11"]);

  tv.disconnect();

  // Reconnecting to the first TV must reuse ITS key (not B's) without re-pairing.
  const connectA = tv.connect("192.0.2.10");
  const mainA = await waitFor(() => fake.forUrl("192.0.2.10"));
  mainA.open();
  const regA = (await waitFor(() => mainA.lastSent())) as { id: string; payload?: Record<string, unknown> };
  expect((regA.payload as Record<string, unknown> | undefined)?.["client-key"]).toBe("key-A");
  mainA.receive(registeredResponse(regA.id, "key-A"));
  await connectA;

  expect(tv.getStatus().status).toBe("ready");
  // Both keys are still intact on disk after the switch.
  expect(config.findByIp("192.0.2.10")?.clientKey).toBe("key-A");
  expect(config.findByIp("192.0.2.11")?.clientKey).toBe("key-B");
  tv.disconnect();
});

test("listSavedTvs returns names/ips but never a client key", async () => {
  const { tv } = setup(
    makeMemoryStore([
      { ip: "192.0.2.10", clientKey: "super-secret-key-A", name: "Living Room" },
      { ip: "192.0.2.11", clientKey: "super-secret-key-B" },
    ]),
  );

  const list = await tv.listSavedTvs();
  const serialized = JSON.stringify(list);

  expect(list).toEqual([
    { ip: "192.0.2.10", name: "Living Room" },
    { ip: "192.0.2.11", name: "LG TV" },
  ]);
  expect(serialized).not.toContain("super-secret-key-A");
  expect(serialized).not.toContain("super-secret-key-B");
  expect(serialized).not.toContain("clientKey");
});

test("turnOff rejects when not connected", async () => {
  const { tv, fake } = setup();
  await expect(tv.turnOff()).rejects.toThrow("Not connected");
  expect(fake.sockets).toHaveLength(0);
});

async function setupReadyTv() {
  const { tv, fake } = setup();
  const connecting = tv.connect("192.0.2.80");
  const main = await waitFor(() => fake.sockets[0]);
  main.open();
  main.receive(registeredResponse(main.lastSent().id as string, "power-test-key"));
  await connecting;
  main.onSend = () => {};
  return { tv, fake, main };
}

test("turnOff uses the main socket and waits for the TV reply without a pointer socket", async () => {
  const { tv, fake, main } = await setupReadyTv();
  fake.forUrl("/pointer")!.closeRemote();
  try {
    let replied = false;
    const turningOff = tv.turnOff().then(() => { replied = true; });
    const request = main.lastSent();
    expect(request).toEqual({ id: expect.any(String), type: "request", uri: "ssap://system/turnOff" });
    await Promise.resolve();
    expect(replied).toBe(false);

    main.receive({ id: request.id, type: "response", payload: { returnValue: true } });
    await turningOff;
    expect(replied).toBe(true);
  } finally {
    tv.disconnect();
  }
});

test.each([
  [{ type: "error", error: "Power denied" }, "Power denied"],
  [{ type: "response", returnValue: false, errorText: "Power denied" }, "Power denied"],
  [{ type: "response", payload: { returnValue: false, errorText: "Power denied" } }, "Power denied"],
  [{ type: "response", payload: { returnValue: false, error: "Power denied" } }, "Power denied"],
  [{ type: "response", payload: { returnValue: false } }, "Power-off request rejected by TV"],
] as const)("turnOff rejects an explicit TV error: %j", async (response, message) => {
  const { tv, main } = await setupReadyTv();
  try {
    const turningOff = tv.turnOff();
    main.receive({ id: main.lastSent().id, ...response });
    await expect(turningOff).rejects.toThrow(message);
  } finally {
    tv.disconnect();
  }
});

test("turnOff does not treat socket close without a reply as success", async () => {
  const { tv, main } = await setupReadyTv();
  try {
    const turningOff = tv.turnOff();
    main.closeRemote();
    await expect(turningOff).rejects.toThrow(/timed out/);
  } finally {
    tv.disconnect();
  }
}, 15000);

test("switchInput rejects when not connected", async () => {
  const { tv, fake } = setup();
  await expect(tv.switchInput("HDMI_2")).rejects.toThrow("Not connected");
  expect(fake.sockets).toHaveLength(0);
});

test("switchInput sends the inputId on the main socket and resolves after a successful reply", async () => {
  const { tv, main } = await setupReadyTv();
  try {
    let replied = false;
    const switching = tv.switchInput("HDMI_2").then(() => { replied = true; });
    const request = main.lastSent();
    expect(request).toEqual({
      id: expect.any(String),
      type: "request",
      uri: "ssap://tv/switchInput",
      payload: { inputId: "HDMI_2" },
    });
    await Promise.resolve();
    expect(replied).toBe(false);

    main.receive({ id: request.id, type: "response", payload: { returnValue: true } });
    await switching;
    expect(replied).toBe(true);
  } finally {
    tv.disconnect();
  }
});

test.each([
  [{ type: "error", error: "Input denied" }, "Input denied"],
  [{ type: "response", returnValue: false, errorText: "Input denied" }, "Input denied"],
  [{ type: "response", payload: { returnValue: false, errorText: "Input denied" } }, "Input denied"],
  [{ type: "response", payload: { returnValue: false, error: "Input denied" } }, "Input denied"],
  [{ type: "response", payload: { returnValue: false } }, "Input switch rejected by TV"],
] as const)("switchInput rejects an explicit TV error: %j", async (response, message) => {
  const { tv, main } = await setupReadyTv();
  try {
    const switching = tv.switchInput("HDMI_2");
    main.receive({ id: main.lastSent().id, ...response });
    await expect(switching).rejects.toThrow(message);
  } finally {
    tv.disconnect();
  }
});
