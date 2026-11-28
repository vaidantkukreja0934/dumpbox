'use strict';

/**
 * Tunnel provider catalog.
 *
 * Universal Drop only needs an outbound HTTPS tunnel that points at the
 * isolated receiver port. Providers are described here so the owner UI and the
 * documentation stay in sync; nothing in this module starts or changes a
 * tunnel. Enabling a provider is an explicit administrator step.
 */

const PROVIDERS = {
  none: {
    id: 'none',
    label: 'No public tunnel',
    description: 'Receiving sessions work, but no public link can be generated until a tunnel provider and public base URL are configured.',
    setup: []
  },
  'tailscale-funnel': {
    id: 'tailscale-funnel',
    label: 'Tailscale Funnel',
    description: 'Exposes only the isolated Universal Drop receiver over HTTPS. Tailscale Serve stays private to the tailnet; Funnel is public.',
    publicHealthPath: '/u/health',
    setup: [
      'Install Tailscale 1.38.3 or newer and enable MagicDNS plus HTTPS certificates in the admin console.',
      'Add the funnel node attribute for this machine in the tailnet policy file.',
      'Start the receiver: DUMPBOX_UNIVERSAL_DROP_PORT=3073 node backend/universal-drop-receiver.js',
      'Publish only the receiver path: tailscale funnel --bg --set-path=/u http://127.0.0.1:3073/u',
      'Set the public base URL in Server Admin to https://<machine>.<tailnet>.ts.net (origin only, no path).',
      'Check it: curl https://<machine>.<tailnet>.ts.net/u/health'
    ]
  }
};

function tunnelProvider(id) {
  return PROVIDERS[id] || PROVIDERS.none;
}

function tunnelProviders() {
  return Object.values(PROVIDERS).map(({ id, label, description }) => ({ id, label, description }));
}

module.exports = { tunnelProvider, tunnelProviders, PROVIDERS };
