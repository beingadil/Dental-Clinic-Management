/**
 * The product-owned Google OAuth client.
 *
 * Register ONE OAuth client of type "TVs and Limited Input devices" in the
 * product's Google Cloud project (with the Cloud Storage API enabled) and put
 * its values here. They are public app configuration, not user secrets: the
 * client id is visible in every device-flow request, and the secret of a
 * public device client is not a real secret - the refresh token it yields is,
 * and that never leaves the Rust side (DPAPI-sealed).
 *
 * When both are empty, Settings shows the manual client id/secret fields so a
 * developer can still connect with their own client.
 */
export const CLOUD_OAUTH_CLIENT_ID = '';
export const CLOUD_OAUTH_CLIENT_SECRET = '';

/** True when the build carries its own client, so Settings hides the fields. */
export const CLOUD_CLIENT_CONFIGURED = CLOUD_OAUTH_CLIENT_ID.trim().length > 0;
