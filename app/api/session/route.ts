import { getAccount } from "@/app/account";
import { json } from "@/lib/finals/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getAccount();
  return json(
    user
      ? { signedIn: true, userId: user.userId, email: user.email }
      : { signedIn: false },
  );
}
