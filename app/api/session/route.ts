import { getApiAccount } from "@/app/account";
import { errorResponse, json } from "@/lib/finals/db";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const user = await getApiAccount();
    return json(user ? { signedIn: true, userId: user.userId, email: user.email } : { signedIn: false });
  } catch (error) {
    return errorResponse(error);
  }
}
