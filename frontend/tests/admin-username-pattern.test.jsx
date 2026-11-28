import { describe, expect, it } from "vitest";
import { ADMIN_USERNAME_PATTERN } from "../src/admin.jsx";

describe("admin username validation", () => {
  it("uses a valid Unicode-set pattern and rejects unsupported characters", () => {
    expect(() => new RegExp(ADMIN_USERNAME_PATTERN, "v")).not.toThrow();

    const input = document.createElement("input");
    input.required = true;
    input.pattern = ADMIN_USERNAME_PATTERN;
    input.value = "valid-user_1.name";
    expect(input.checkValidity()).toBe(true);
    input.value = "invalid user";
    expect(input.checkValidity()).toBe(false);
  });
});
