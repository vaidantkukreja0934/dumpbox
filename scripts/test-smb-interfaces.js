#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert');
const path = require('node:path');
const smbConfig = require(path.join(__dirname, '..', 'backend/core/smb-config'));

let passed = 0;
const pass = () => { passed += 1; };

const HOST_INTERFACES = [
  { name: 'lo', addresses: [
    { family: 'IPv4', address: '127.0.0.1', internal: true },
    { family: 'IPv6', address: '::1', internal: true },
  ] },
  { name: 'enp1s0', addresses: [
    { family: 'IPv4', address: '192.168.50.10', internal: false },
    { family: 'IPv6', address: 'fe80::efd6:b767:1104:d1e8', internal: false },
  ] },
  { name: 'wlp2s0', addresses: [
    { family: 'IPv4', address: '192.168.50.11', internal: false },
  ] },
  { name: 'eth0', addresses: [
    { family: 'IPv4', address: '10.0.0.5', internal: false },
  ] },
  { name: 'docker0', addresses: [
    { family: 'IPv4', address: '172.17.0.1', internal: false },
  ] },
  { name: 'br-06041560fbbb', addresses: [
    { family: 'IPv4', address: '172.19.0.1', internal: false },
  ] },
  { name: 'veth65140fb', addresses: [
    { family: 'IPv6', address: 'fe80::6452:3eff:fea9:e1ea', internal: false },
  ] },
  { name: 'virbr0', addresses: [
    { family: 'IPv4', address: '192.168.122.1', internal: false },
  ] },
  { name: 'tailscale0', addresses: [
    { family: 'IPv4', address: '100.64.50.10', internal: false },
    { family: 'IPv6', address: 'fd00::10', internal: false },
  ] },
  { name: 'ethPublic', addresses: [
    { family: 'IPv4', address: '8.8.8.8', internal: false },
  ] },
  { name: 'foo0', addresses: [
    { family: 'IPv4', address: '10.9.9.9', internal: false },
  ] },
];

// 1. Docker bridges are excluded.
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(!r.binding.includes('172.17.0.1'), 'docker0 must be excluded');
  assert.ok(!r.binding.includes('172.19.0.1'), 'br-* must be excluded');
  pass();
}

// 2. Physical LAN interfaces are included.
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(r.binding.includes('192.168.50.10'));
  assert.ok(r.binding.includes('192.168.50.11'));
  assert.ok(r.binding.includes('10.0.0.5'));
  pass();
}

// 3. Tailscale is included as addresses (IPv4 + IPv6) so the IP coverage is
//    preserved in the generated config. NOTE: Samba 4.19's add_interface()
//    hard-drops point-to-point interfaces (no IFF_BROADCAST), so these entries
//    alone do not make smbd listen on Tailscale; host-level redirection is the
//    supported path (see prod-smb-apply.js --with-tailscale-redirect).
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(r.binding.includes('100.64.50.10'), 'tailscale IPv4 address must be listed');
  assert.ok(r.binding.includes('fd00::10'), 'tailscale IPv6 address must be listed');
  assert.ok(!r.binding.includes('100.64.0.0/10'), 'broad CGNAT range must not be auto-trusted');
  pass();
}

// 3b. Production-shaped point-to-point Tailscale addresses (100.64.0.11/32
//     + fd7a:115c:a1e0::1/128) are preserved in the binding list.
{
  const p2p = [
    { name: 'lo', addresses: [{ family: 'IPv4', address: '127.0.0.1', internal: true }, { family: 'IPv6', address: '::1', internal: true }] },
    { name: 'enp1s0', addresses: [{ family: 'IPv4', address: '10.77.0.10', internal: false }] },
    { name: 'tailscale0', addresses: [
      { family: 'IPv4', address: '100.64.0.11', internal: false },
      { family: 'IPv6', address: 'fd7a:115c:a1e0::1', internal: false },
    ] },
  ];
  const r = smbConfig.defaultTrustedBinding(p2p);
  assert.ok(r.binding.includes('100.64.0.11'), 'production tailscale IPv4 address preserved');
  assert.ok(r.binding.includes('fd7a:115c:a1e0::1'), 'production tailscale IPv6 address preserved');
  assert.ok(r.binding.includes('10.77.0.10'), 'LAN address still included');
  assert.ok(!r.binding.includes('100.64.0.0/10'), 'broad CGNAT range still excluded');
  pass();
}

// 4. Loopback is always retained.
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(r.binding.includes('127.0.0.1'));
  assert.ok(r.binding.includes('::1'));
  pass();
}

// 5. Missing Tailscale does not break LAN operation.
{
  const lan = HOST_INTERFACES.filter(n => n.name !== 'tailscale0');
  const r = smbConfig.defaultTrustedBinding(lan);
  assert.ok(r.binding.includes('192.168.50.10'));
  assert.ok(r.binding.includes('10.0.0.5'));
  assert.ok(!r.binding.includes('100.64.50.10'));
  pass();
}

// 6. No public interface/address is automatically trusted.
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(!r.binding.includes('8.8.8.8'));
  pass();
}

// 7. Container/virtual interface regex catches docker/veth/br/virbr names.
{
  assert.ok(smbConfig.isVirtualContainerInterface('docker0'));
  assert.ok(smbConfig.isVirtualContainerInterface('br-06041560fbbb'));
  assert.ok(smbConfig.isVirtualContainerInterface('veth65140fb'));
  assert.ok(smbConfig.isVirtualContainerInterface('virbr0'));
  assert.ok(!smbConfig.isVirtualContainerInterface('enp1s0'));
  assert.ok(!smbConfig.isVirtualContainerInterface('tailscale0'));
  pass();
}

// 8. Non-physical, unknown interfaces are not auto-trusted.
{
  const r = smbConfig.defaultTrustedBinding(HOST_INTERFACES);
  assert.ok(!r.binding.includes('10.9.9.9'), 'unnamed/nonphysical private interface must not be auto-trusted');
  pass();
}

// 9. Loopback-only host warns.
{
  const r = smbConfig.defaultTrustedBinding([
    { name: 'lo', addresses: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] },
  ]);
  assert.deepEqual(r.binding, ['127.0.0.1']);
  assert.equal(r.warnings.length, 1);
  pass();
}

console.log(`SMB trusted-interface tests passed: ${passed}/9`);
