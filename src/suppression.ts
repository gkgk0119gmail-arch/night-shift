/** Comments that silence a checker instead of fixing the code. Matched anywhere, since a false alarm only costs a retry. */
const MARKER = /(?:nosonar|noqa|nosec|nosemgrep|type:\s*ignore|(?:pyright|mypy):\s*\w|pylint:\s*(?:disable|skip)|pragma:\s*no).*/gi;

/** Suppressions that a change adds or alters. Ones that were there before and stay the same are fine. */
export function addedSuppressions(before: string, after: string): string[] {
  const existing = markers(before);
  return markers(after).filter((marker) => {
    const index = existing.indexOf(marker);
    if (index === -1) return true;
    existing.splice(index, 1); // Each old one accounts for one new one.
    return false;
  });
}

function markers(source: string): string[] {
  return (source.match(MARKER) ?? []).map((marker) => marker.trim());
}
