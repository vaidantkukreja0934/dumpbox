"use strict";
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require("node:assert/strict");

const base = "http://127.0.0.1:3072";
const expectedUnit = "dumpbox-isolated-test.service";

async function main() {
  assert.equal(process.env.DUMPBOX_SYSTEMD_UNIT, expectedUnit);
  assert.equal(process.env.DUMPBOX_SYSTEMD_SCOPE, "user");

  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ username: "tester", password: "pw-tester-123" }),
  });
  assert.equal(login.status, 200, "isolated admin fixture must authenticate");
  const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");

  const response = await fetch(`${base}/api/admin/runtime`, { headers: { cookie } });
  assert.equal(response.status, 200, "isolated admin runtime must be readable");
  const runtime = await response.json();
  assert.equal(runtime.unit, expectedUnit, "isolated Admin must point at the inert test unit");
  assert.notEqual(runtime.unit, "dumpbox.service", "isolated Admin must not target the host DumpBox service");
  console.log("Isolated Admin host boundary passed: maintenance targets only the inert test unit.");
}

main().catch(error => {
  console.error(`Isolated Admin host boundary failed: ${error.message}`);
  process.exitCode = 1;
});
