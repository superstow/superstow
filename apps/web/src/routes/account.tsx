import { Navigate } from "@solidjs/router";

/**
 * Account settings merged into the single Settings page. This route stays as a
 * redirect so existing links/bookmarks to /account still land somewhere useful.
 */
export default function AccountRoute() {
  return <Navigate href="/settings" />;
}
