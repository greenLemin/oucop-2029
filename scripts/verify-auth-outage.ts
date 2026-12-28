import assert from "node:assert/strict";
import {
  AUTH_OUTAGE_HEADER,
  isAuthOutageError,
  readAuthCookie,
  resolveAuthErrorStatus,
} from "../lib/auth-outage";

// 1. Header constant contract
assert.equal(AUTH_OUTAGE_HEADER, "x-oucop-auth-outage");

// 2. isAuthOutageError: non-object or nullish inputs are treated as outages
for (const value of [null, undefined, "", "network error", 0, 500, false, true]) {
  assert.equal(
    isAuthOutageError(value),
    true,
    `expected non-object value ${String(value)} to be classified as auth outage`,
  );
}

// 3. isAuthOutageError: AuthRetryableFetchError is always an outage regardless of status
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError" }),
  true,
  "AuthRetryableFetchError without status must be outage",
);
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError", status: 400 }),
  true,
  "AuthRetryableFetchError with client status must still be outage",
);
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError", status: 401 }),
  true,
  "AuthRetryableFetchError with 401 must still be outage",
);

// 4. isAuthOutageError: non-numeric or non-finite status is treated as outage
for (const error of [
  {},
  { status: undefined },
  { status: null },
  { status: Number.NaN },
  { status: Number.POSITIVE_INFINITY },
  { status: Number.NEGATIVE_INFINITY },
  { status: "500" },
  { status: "400" },
  { name: "AuthApiError" },
]) {
  assert.equal(
    isAuthOutageError(error),
    true,
    `expected non-numeric or non-finite status ${String((error as { status?: unknown }).status)} to be outage`,
  );
}

// 5. isAuthOutageError: transient numeric statuses (0, 408, 429, >= 500)
for (const status of [0, 408, 429, 500, 502, 503, 504, 599]) {
  assert.equal(
    isAuthOutageError({ name: "AuthApiError", status }),
    true,
    `expected status ${status} to be classified as auth outage`,
  );
}

// 6. isAuthOutageError: client / non-outage numeric statuses
for (const status of [200, 400, 401, 403, 404, 422, 499]) {
  assert.equal(
    isAuthOutageError({ name: "AuthApiError", status }),
    false,
    `expected status ${status} NOT to be classified as auth outage`,
  );
}

// 7. readAuthCookie: nullish, empty, and missing headers
assert.equal(readAuthCookie(null, "oucop_access"), undefined);
assert.equal(readAuthCookie(undefined, "oucop_access"), undefined);
assert.equal(readAuthCookie("", "oucop_access"), undefined);
assert.equal(readAuthCookie("oucop_access=tok", ""), undefined);
assert.equal(readAuthCookie("other=1; another=2", "oucop_access"), undefined);

// 8. readAuthCookie: standard single and multi-cookie headers
assert.equal(readAuthCookie("oucop_access=tok123", "oucop_access"), "tok123");
assert.equal(
  readAuthCookie("other=1; oucop_access=tok123; tail=2", "oucop_access"),
  "tok123",
);
assert.equal(
  readAuthCookie("other=1;oucop_access=tok123", "oucop_access"),
  "tok123",
);
assert.equal(
  readAuthCookie("other=1;   oucop_refresh=ref456", "oucop_refresh"),
  "ref456",
);

// 9. readAuthCookie: values with '=' (e.g. base64/JWT tokens)
assert.equal(
  readAuthCookie("oucop_access=abc.def.ghi==; other=1", "oucop_access"),
  "abc.def.ghi==",
);

// 10. readAuthCookie: prefix-extended cookie names must not match
assert.equal(
  readAuthCookie("foo_oucop_access=x", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("foo_oucop_access=wrong", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("a=1; foo_oucop_access=wrong", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie(
    "foo_oucop_access=wrong; oucop_access=right",
    "oucop_access",
  ),
  "right",
);

// 11. readAuthCookie: empty or whitespace-only cookie values return undefined
assert.equal(readAuthCookie("oucop_access=", "oucop_access"), undefined);
assert.equal(readAuthCookie("oucop_access=; other=1", "oucop_access"), undefined);
assert.equal(
  readAuthCookie("other=1; oucop_access=", "oucop_access"),
  undefined,
);
assert.equal(readAuthCookie("oucop_access=   ", "oucop_access"), undefined);
assert.equal(
  readAuthCookie("oucop_access=   ; other=1", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("other=1; oucop_access=   ", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("oucop_access=  tok123  ; other=1", "oucop_access"),
  "tok123",
);

// 12. resolveAuthErrorStatus: recovers upstream 5xx status from normalized 408 errors
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_500" }),
  500,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_503" }),
  503,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_522" }),
  522,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_timeout" }),
  408,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_network_error" }),
  408,
);
assert.equal(
  resolveAuthErrorStatus({ status: 429, code: "over_email_send_rate_limit" }),
  429,
);
assert.equal(
  resolveAuthErrorStatus({ status: 400, code: "invalid_credentials" }),
  400,
);
// Non-5xx synthetic code strings must not override actual HTTP status
assert.equal(
  resolveAuthErrorStatus({ status: 400, code: "upstream_http_200" }),
  400,
);
assert.equal(resolveAuthErrorStatus(null), null);
assert.equal(resolveAuthErrorStatus({}), null);
assert.equal(resolveAuthErrorStatus({ status: Number.NaN }), null);

console.log("Auth outage helper verification passed.");
