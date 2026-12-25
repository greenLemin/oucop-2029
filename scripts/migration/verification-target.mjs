// Live checks create disposable data. Restrict them to this deployment, its
// version URLs, or a local Worker started explicitly by the operator.
export function verificationTarget(base) {
  if (
    base === "https://oucop-2029.app" ||
    /^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/.test(
      base,
    ) ||
    /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)
  )
    return base;
  throw Error("Expected an OUCOP Worker origin or a local Worker on 127.0.0.1");
}
