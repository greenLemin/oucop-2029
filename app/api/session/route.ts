import { getAccountStatus } from "@/app/account";
import {
  AUTH_OUTAGE_ERROR_MESSAGE,
  AUTH_OUTAGE_RETRY_AFTER_SECONDS,
} from "@/lib/auth-outage";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
import { logWarn } from "@/lib/observability/logger";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { user, authUnavailable } = await getAccountStatus();
    if (authUnavailable) {
      logWarn("account_auth_outage", {
        source: "api_session",
        outage: true,
      });
      throw new FinalsError(AUTH_OUTAGE_ERROR_MESSAGE, 503, {
        "Retry-After": AUTH_OUTAGE_RETRY_AFTER_SECONDS,
      });
    }
    return json(user ? { signedIn: true, userId: user.userId, email: user.email } : { signedIn: false });
  } catch (error) {
    return errorResponse(error);
  }
}
