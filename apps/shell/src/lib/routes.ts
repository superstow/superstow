/**
 * The app's fixed destinations, named so no surface hard-codes a bare `"/"`.
 *
 * `/` used to be the workspace; it is now the public site. A signed-in surface
 * that means "go home" wants {@link WORKSPACE_HOME}; only leaving the app (sign
 * out, account deleted) wants {@link SITE_HOME}.
 */

/** The workspace's landing surface, for a signed-in user with nothing open. */
export const WORKSPACE_HOME = "/welcome";

/** The public site's front page, for someone who has left the app. */
export const SITE_HOME = "/";
