import { describe, it, expect } from "vitest"
import { artistNameKey, artistNameDbKey, leadArtistName } from "./name-key"

/** The pre-#175 normalizer, kept here as the compatibility oracle for ASCII. */
const legacy = (name: string) => name.toLowerCase().replace(/[^\w\s]/g, "").trim()

describe("artistNameKey", () => {
  it.each([
    ["AC/DC", "ACDC"],
    ["Guns N' Roses", "guns n roses"],
    ["  Radiohead ", "RADIOHEAD"],
    ["Sunn O)))", "sunn o"],
    ["Panic! at the Disco", "panic at the disco"],
    ["Mr. Bungle", "mr bungle"],
    ["MØ", "mø"],
  ])("ASCII-punctuation variants that matched before still match: %s ≡ %s", (a, b) => {
    expect(artistNameKey(a)).toBe(artistNameKey(b))
  })

  it.each([
    "AC/DC",
    "Guns N' Roses",
    "Simon and Garfunkel",
    "The  Double  Space",
    "  Leading/Trailing!  ",
    "under_score",
    "t.A.T.u.",
  ])("is identical to the legacy normalizer on ASCII names: %s", (name) => {
    expect(artistNameKey(name)).toBe(legacy(name))
  })

  it("a spaced & or + is \"and\" (#164); dropping the word, or an unspaced &, is another name", () => {
    expect(artistNameKey("Simon & Garfunkel")).toBe(artistNameKey("Simon and Garfunkel"))
    expect(artistNameKey("Florence + the Machine")).toBe(artistNameKey("Florence and the Machine"))
    expect(artistNameKey("Simon & Garfunkel")).not.toBe(artistNameKey("Simon Garfunkel"))
    expect(artistNameKey("R&B")).toBe("rb")
  })

  it("keeps non-ASCII letters: distinct, non-empty keys", () => {
    const names = ["Björk", "Sigur Rós", "宇多田ヒカル", "Кино", "Beyoncé", "Bjrk", "Beyonc", "हनी सिंह"]
    const keys = names.map(artistNameKey)
    for (const k of keys) expect(k).not.toBe("")
    expect(new Set(keys).size).toBe(names.length)
    expect(artistNameKey("Björk")).toBe("björk")
    expect(artistNameKey("Кино")).toBe("кино")
  })

  it("all-CJK names no longer collapse onto one shared key", () => {
    expect(artistNameKey("宇多田ヒカル")).not.toBe(artistNameKey("椎名林檎"))
  })

  it("is NFKC-stable: composed and decomposed forms share a key", () => {
    expect(artistNameKey("Beyoncé")).toBe(artistNameKey("Beyoncé"))
  })

  it("never returns '' for a non-blank name (all-punctuation falls back to the folded name)", () => {
    expect(artistNameKey("!!!")).toBe("!!!")
    expect(artistNameKey("   ")).toBe("")
  })
})

describe("artistNameDbKey", () => {
  it("is exactly toLowerCase (the stored name_lower) — no stripping, no NFKC", () => {
    for (const n of ["AC/DC", "Björk", "宇多田ヒカル", "  Spaced  ", "Beyoncé"]) {
      expect(artistNameDbKey(n)).toBe(n.toLowerCase())
    }
  })
})

describe("leadArtistName (#290)", () => {
  it.each([
    ["Jorge Rivera-Herrans & Cast of EPIC: The Musical", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans, TROY & Cast of EPIC: The Musical", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans feat. Someone", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans ft. Someone", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans featuring Someone", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans (feat. Someone)", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans with Someone", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans x Someone", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans vs. Someone", "Jorge Rivera-Herrans"],
    ["Nick Cave & The Bad Seeds", "Nick Cave"],
    ["Drake feat. Future", "Drake"], // a feat. marker is never part of a band name
    ["Lil Nas X & Jack Harlow", "Lil Nas X"],
    ["Lil Nas X feat. Cardi B", "Lil Nas X"],
    ["Malcolm X & Friends", "Malcolm X"],
    ["Tyler, The Creator feat. Kali Uchis", "Tyler, The Creator"],
    ["Simon & Garfunkel feat. Y", "Simon & Garfunkel"],
    ["Drake & Future feat. Rihanna", "Drake & Future"],
    ["Jorge Rivera-Herrans & Anna Lea feat. Z", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans \uff06 Cast of EPIC", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans\uff0c TROY", "Jorge Rivera-Herrans"],
    ["Jorge Rivera-Herrans \u00d7 Someone", "Jorge Rivera-Herrans"],
    ["Hank Williams, Jr.", null],
    ["Hank Williams, Jr & Friends", "Hank Williams, Jr"],
    ["Hank Williams, III", null],
  ])("%s -> %s", (name, lead) => expect(leadArtistName(name)).toBe(lead))


  it.each([
    "Jorge Rivera-Herrans",
    "Earth, Wind & Fire",
    "Tyler, The Creator",
    "Simon & Garfunkel",
    "Florence + the Machine",
    "Crosby, Stills, Nash & Young",
    "Emerson, Lake & Palmer",
    "Hall & Oates",
    "Mumford & Sons",
    "Iron & Wine",
    "Drake & Future", // known miss: a one-word lead is indistinguishable from "Hall & Oates"
    "Echo and the Bunnymen",
    "Xavier Rudd",
    "",
  ])("%j is not read as a joint credit", (name) => expect(leadArtistName(name)).toBeNull())
})
