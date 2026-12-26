export const CHAT_AUTH_HEADER = "X-Chat-Auth";
export const CHAT_AUTH_SIGNED_IN = "signed-in";

export function expectsSignedInChat(request: Request): boolean {
  return (
    request.headers.get(CHAT_AUTH_HEADER)?.trim().toLowerCase() ===
    CHAT_AUTH_SIGNED_IN
  );
}
