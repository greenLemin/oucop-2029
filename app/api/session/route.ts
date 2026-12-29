import { getAccountStatus } from "@/app/account";
import { json } from "@/lib/finals/db";
import { logWarn } from "@/lib/observability/logger";

export const dynamic = "force-dynamic";

export async function GET() {
  const { user, authUnavailable } = await getAccountStatus();
  if (authUnavailable) {
    logWarn("account_auth_outage", {
      source: "api_session",
      outage: true,
    });
  }
  return json(user ? { signedIn: true, userId: user.userId, email: user.email } : { signedIn: false });
}
