/** Case and Unicode form folded: NFC both sides, since Last.fm can hand over a decomposed "Sigur Rós". */
export const fold = (s: string) => s.normalize("NFC").toLowerCase().trim()
/** Accents removed too ("Górecki" = "Gorecki"). Letters that don't decompose (ø, ł, ß) stay as they are, so "Bjørk" is not "Bjork". */
export const foldAccents = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase().trim()
