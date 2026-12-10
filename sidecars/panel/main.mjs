/**
 * @fileoverview Antigravity Sidecar Aux Pane entrypoint for AGY-StepCode-Bridge.
 */

import { Response, SidecarApp } from 'sidecar_sdk';
import { HubClient } from '../../mcp/hub-client.mjs';
import { registerPanelRoutes } from './routes.mjs';

const app = new SidecarApp();
const hubClient = new HubClient({ role: 'sidecar' });

// Boot or attach to Control Hub immediately so the Floating Capsule mounts without delay.
void hubClient.ensureHub().catch((err) => {
  console.error('[agy-stepcode-bridge] Sidecar failed to ensure hub:', err?.message || err);
});

registerPanelRoutes(app, Response, hubClient);

function cleanup() {
  hubClient.unregisterClient();
  try { app.close(); } catch {}
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

await app.run();
