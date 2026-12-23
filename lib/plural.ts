/** "1 artist", "2 artists": every count shown to a person goes through here. */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`
