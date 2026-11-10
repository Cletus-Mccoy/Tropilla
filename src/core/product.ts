// SPDX-License-Identifier: Apache-2.0
/**
 * The product's name lives here (and in `web/index.html`'s PRODUCT_NAME) so a rename is a small change: strings in the server,
 * the demo connector and the docs refer to these constants instead of spelling the name out.
 *
 * The environment variable prefix is separate because renaming it would break deployments: TROPILLA_* is the current prefix, the
 * previous name's REMUDA_* keeps working as a deprecated alias, and the oldest AGENT_HUB_* prefix still works and wins when set.
 */
export const PRODUCT_NAME = 'Tropilla';
export const TAGLINE = 'Lightweight agent management';
export const ENV_PREFIX = 'TROPILLA';
export const DEPRECATED_ENV_PREFIX = 'REMUDA';
export const LEGACY_ENV_PREFIX = 'AGENT_HUB';
