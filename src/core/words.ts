/** Any of these, wherever it stands as a word or as words. A star is any ending: `refus*` is refused and refusal. */
export function anyWord(...lists: string[][]): RegExp {
  const either = lists.flat().join("|").replaceAll("*", String.raw`\w*`)
  return new RegExp(String.raw`\b(?:${either})\b`, "gi")
}
