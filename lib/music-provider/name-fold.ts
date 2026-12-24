/** Case and Unicode form folded: NFC both sides, since Last.fm can hand over a decomposed "Sigur Rós". */
export const fold = (s: string) => s.normalize("NFC").toLowerCase().trim()
/** Accents removed too ("Górecki" = "Gorecki"). Letters that don't decompose (ø, ł, ß) stay as they are, so "Bjørk" is not "Bjork". */
export const foldAccents = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase().trim()

/**
 * Punctuation catalogs disagree on (#164). Characters that stand for each other are always swapped: spaced
 * "&" / "+" and "and", curly and straight quotes, one hyphen and another, and "/" for "-" between two-letter runs.
 * Apostrophes, dots and a word-final "!" are deleted only from a name of two or more parts (space or hyphen):
 * one-word names that differ by them are usually different acts ("will.i.am" / "William", "Wham!" / "Wham").
 */
function foldPunctuation(s: string): string {
  const key = foldAccents(s)
    .replace(/\s+[&+]\s+/g, " and ")
    .replace(/[’‘ʼ]/g, "'")
    .replace(/\p{Pd}/gu, "-")
    .replace(/(?<=\p{L}{2})\/(?=\p{L}{2})/gu, "-")
  return /[\p{L}\p{N}].*[\s-].*[\p{L}\p{N}]/u.test(key) ? key.replace(/['.]|!+(?=\s|$)/g, "") : key
}

/**
 * The entries in a catalog's answer that are this artist: every exact spelling, else those differing only by
 * accents (#325), else by punctuation (#164). One variant artist only, the first, so "Górecki" and "Gōrecki" don't mix.
 */
export function sameArtist<T>(items: T[], nameOf: (item: T) => string, asked: string): { matches: T[]; exact: boolean } {
  for (const key of [fold, foldAccents, foldPunctuation]) {
    const target = key(asked)
    const found = items.filter((it) => key(nameOf(it)) === target)
    if (found.length === 0) continue
    if (key === fold) return { matches: found, exact: true }
    const first = fold(nameOf(found[0]))
    return { matches: found.filter((it) => fold(nameOf(it)) === first), exact: false }
  }
  return { matches: [], exact: false }
}
