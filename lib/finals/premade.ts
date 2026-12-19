const mockVersions = ["V6", "V7", "V8", "V9", "V10"];

export function isMockVersion(version: string) {
  return mockVersions.includes(version);
}

export function featuredVersions(versions: string[]) {
  const available = mockVersions.filter((version) =>
    versions.includes(version),
  );
  return available.length ? available : versions;
}

export function bookletVersion(version: string) {
  const index = mockVersions.indexOf(version);
  return index >= 0 ? "V" + (index + 1) : version;
}

export function versionTitle(version: string) {
  return (
    (isMockVersion(version) ? "Mock exam " : "Practice exam ") +
    bookletVersion(version)
  );
}

export function examDocumentId(version: string, key = false) {
  const prefix = isMockVersion(version) ? "mock-" : "practice-";
  return prefix + bookletVersion(version).toLowerCase() + (key ? "-key" : "");
}

export function practiceVersionIn(text: string) {
  const mock = /\bmock\s+exam\s+v?([1-5])\b/i.exec(text)?.[1];
  if (mock) return mockVersions[Number(mock) - 1];
  const version =
    /\b(?:v(?:ersion)?\s*[-#]?\s*|practice exam\s*)([1-5])\b/i.exec(text)?.[1];
  return version ? "V" + version : undefined;
}
