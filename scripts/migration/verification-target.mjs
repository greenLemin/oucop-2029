export const PRODUCTION_ORIGIN = "https://oucop-2029.app";
export const PREVIEW_ORIGIN_RE =
  /^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/;
export const LOCAL_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

// Live checks create disposable data. Restrict them to this deployment, its
// version URLs, or a local Worker started explicitly by the operator.
export function verificationTarget(base) {
  if (typeof base === "string" &&
      (base === PRODUCTION_ORIGIN ||
       PREVIEW_ORIGIN_RE.test(base) ||
       LOCAL_ORIGIN_RE.test(base))) return base;
  throw Error("Expected an OUCOP Worker origin or a local Worker on 127.0.0.1");
}
