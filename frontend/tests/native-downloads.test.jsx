import { describe, expect, it } from "vitest";
import { downloadsReducer, DOWNLOADS } from "../src/native-downloads.js";

const entry = (id, patch = {}) => ({ id, name: `file-${id}`, phase: "choosing", received: 0, total: null, ...patch });

describe("downloadsReducer", () => {
  it("adds a download to an empty list", () => {
    const next = downloadsReducer([], { type: DOWNLOADS.ADD, entry: entry("a") });
    expect(next).toHaveLength(1);
    expect(next[0].id).toBe("a");
  });

  it("updates only the matching download", () => {
    let state = downloadsReducer([], { type: DOWNLOADS.ADD, entry: entry("a") });
    state = downloadsReducer(state, { type: DOWNLOADS.ADD, entry: entry("b") });
    const next = downloadsReducer(state, { type: DOWNLOADS.UPDATE, id: "a", patch: { phase: "downloading", received: 512, total: 1024 } });
    expect(next).toHaveLength(2);
    expect(next.find((d) => d.id === "a").phase).toBe("downloading");
    expect(next.find((d) => d.id === "a").received).toBe(512);
    expect(next.find((d) => d.id === "a").total).toBe(1024);
    expect(next.find((d) => d.id === "b").phase).toBe("choosing");
  });

  it("removes only the requested download", () => {
    let state = downloadsReducer([], { type: DOWNLOADS.ADD, entry: entry("a") });
    state = downloadsReducer(state, { type: DOWNLOADS.ADD, entry: entry("b") });
    const next = downloadsReducer(state, { type: DOWNLOADS.REMOVE, id: "a" });
    expect(next).toHaveLength(1);
    expect(next[0].id).toBe("b");
  });

  it("parallel entries keep independent progress", () => {
    let state = downloadsReducer([], { type: DOWNLOADS.ADD, entry: entry("one") });
    state = downloadsReducer(state, { type: DOWNLOADS.ADD, entry: entry("two") });
    state = downloadsReducer(state, { type: DOWNLOADS.UPDATE, id: "one", patch: { phase: "complete", received: 4096, total: 4096 } });
    state = downloadsReducer(state, { type: DOWNLOADS.UPDATE, id: "two", patch: { received: 1024 } });
    const one = state.find((d) => d.id === "one");
    const two = state.find((d) => d.id === "two");
    expect(one.received).toBe(4096);
    expect(one.phase).toBe("complete");
    expect(two.received).toBe(1024);
    expect(two.phase).toBe("choosing");
  });

  it("ignores unknown action types", () => {
    const state = downloadsReducer([{ id: "a" }], { type: "nope" });
    expect(state).toHaveLength(1);
  });
});
