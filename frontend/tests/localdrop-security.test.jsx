import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { BASE, rawFetch, uniq } from "./helpers/ownership.js";

async function request(method, route, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `LocalDrop ${token}`;
  const response = await rawFetch()(BASE + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

describe("durable authenticated LocalDrop signalling", () => {
  it("authorizes both peers, persists messages, and closes without trusting peer IDs", async () => {
    const created = await request("POST", "/api/local/create", { peerId: `host-${uniq}` });
    expect(created.status).toBe(200);
    expect(created.body.peerId).toBe(`host-${uniq}`);
    expect(created.body.peerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const joined = await request("POST", "/api/local/join", { code: created.body.code, peerId: `guest-${uniq}` });
    expect(joined.status).toBe(200);
    expect(joined.body.peerId).toBe(`guest-${uniq}`);
    expect(joined.body.hostPeerId).toBe(`host-${uniq}`);

    const unauthenticated = await request("POST", "/api/local/signal", {
      code: created.body.code, peerId: `host-${uniq}`, to: `guest-${uniq}`, type: "offer", data: { sdp: "spoof" },
    });
    expect(unauthenticated.status).toBe(403);

    const sent = await request("POST", "/api/local/signal", {
      code: created.body.code, peerId: "forged-peer", to: `host-${uniq}`, type: "offer", data: { sdp: "test-offer" },
    }, joined.body.peerToken);
    expect(sent.status).toBe(403);

    const accepted = await request("POST", "/api/local/signal", {
      code: created.body.code, peerId: `guest-${uniq}`, to: `host-${uniq}`, type: "offer", data: { type: "offer", sdp: "test-offer" },
    }, joined.body.peerToken);
    expect(accepted.status).toBe(200);

    const hostPoll = await rawFetch()(BASE + `/api/local/poll?code=${created.body.code}&peerId=${encodeURIComponent(`host-${uniq}`)}&since=0`, {
      headers: { Authorization: `LocalDrop ${created.body.peerToken}` },
    });
    expect(hostPoll.status).toBe(200);
    const hostMessages = await hostPoll.json();
    expect(hostMessages.messages).toContainEqual(expect.objectContaining({ type: "peer-joined", peerId: `guest-${uniq}` }));
    expect(hostMessages.messages).toContainEqual(expect.objectContaining({ type: "offer", peerId: `guest-${uniq}` }));

    const hostOffer = await request("POST", "/api/local/signal", {
      code: created.body.code, peerId: `host-${uniq}`, to: `guest-${uniq}`, type: "offer", data: { type: "offer", sdp: "host-offer" },
    }, created.body.peerToken);
    expect(hostOffer.status).toBe(200);

    const guestPoll = await rawFetch()(BASE + `/api/local/poll?code=${created.body.code}&peerId=${encodeURIComponent(`guest-${uniq}`)}&since=0`, {
      headers: { Authorization: `LocalDrop ${joined.body.peerToken}` },
    });
    const guestMessages = await guestPoll.json();
    expect(guestMessages.messages).toContainEqual(expect.objectContaining({ type: "offer", peerId: `host-${uniq}` }));

    const tooLarge = await request("POST", "/api/local/signal", {
      code: created.body.code, peerId: `guest-${uniq}`, to: `host-${uniq}`, type: "ice", data: { candidate: "x".repeat(70_000) },
    }, joined.body.peerToken);
    expect(tooLarge.status).toBe(400);

    const left = await request("POST", "/api/local/leave", { code: created.body.code, peerId: `guest-${uniq}` }, joined.body.peerToken);
    expect(left.status).toBe(200);
    const db = new Database(`${process.env.DUMPBOX_DATA_DIR}/dumpbox.db`, { readonly: true });
    try {
      const room = db.prepare("SELECT guest_peer_id FROM localdrop_rooms WHERE code=?").get(created.body.code);
      expect(room?.guest_peer_id).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM localdrop_messages WHERE room_code=? AND message_type='peer-left'").get(created.body.code).n).toBe(1);
    } finally { db.close(); }
    const finalPoll = await rawFetch()(BASE + `/api/local/poll?code=${created.body.code}&peerId=${encodeURIComponent(`host-${uniq}`)}&since=${hostMessages.next}`, {
      headers: { Authorization: `LocalDrop ${created.body.peerToken}` },
    });
    expect((await finalPoll.json()).messages).toContainEqual(expect.objectContaining({ type: "peer-left" }));

  });
});
