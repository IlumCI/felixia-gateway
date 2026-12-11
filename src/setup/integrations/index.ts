import { claudeCodeIntegration } from './claudeCode.js';
import { openCodeIntegration } from './opencode.js';
import { piIntegration } from './pi.js';
import type { Integration } from './types.js';

export const integrations: Integration[] = [
  openCodeIntegration,
  claudeCodeIntegration,
  piIntegration,
];

export type { Integration, IntegrationContext } from './types.js';
