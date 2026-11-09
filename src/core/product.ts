/**
 * The product's name lives here (and in `web/index.html`'s PRODUCT_NAME) so a rename is a small change: strings in the server,
 * the demo connector and the docs refer to these constants instead of spelling the name out. The environment variable prefix
 * is kept separate because renaming it would break existing deployments, which is why the older AGENT_HUB_ prefix still works.
 */
export const PRODUCT_NAME = 'Remuda';
export const ENV_PREFIX = 'REMUDA';
export const LEGACY_ENV_PREFIX = 'AGENT_HUB';
