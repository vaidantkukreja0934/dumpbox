import { beforeEach, describe, expect, it } from "vitest";
import { savedServers, rememberServer, forgetServer } from "../src/NativeConnection.jsx";

describe("saved server profile helpers", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("starts empty", () => {
    expect(savedServers()).toEqual([]);
  });

  it("remembers most recent first, dedupes and caps at 10", () => {
    expect(rememberServer("https://one.example.com")).toEqual(["https://one.example.com"]);
    expect(rememberServer("https://two.example.com")).toEqual(["https://two.example.com", "https://one.example.com"]);
    expect(rememberServer("https://one.example.com")).toEqual(["https://one.example.com", "https://two.example.com"]);
    for (let i = 0; i < 12; i += 1) rememberServer(`https://s${i}.example`);
    const list = savedServers();
    expect(list).toHaveLength(10);
    expect(list[0]).toBe("https://s11.example");
    expect(list).not.toContain("https://two.example.com");
  });

  it("forgets a single server and keeps the rest", () => {
    rememberServer("https://one.example.com");
    rememberServer("https://two.example.com");
    expect(forgetServer("https://one.example.com")).toEqual(["https://two.example.com"]);
    expect(savedServers()).toEqual(["https://two.example.com"]);
  });

  it("forget of unknown server leaves list unchanged", () => {
    rememberServer("https://one.example.com");
    expect(forgetServer("https://nope.example")).toEqual(["https://one.example.com"]);
  });

  it("is resilient to corrupt storage", () => {
    localStorage.setItem("dumpbox.native.servers", "{not json");
    expect(savedServers()).toEqual([]);
  });
});
