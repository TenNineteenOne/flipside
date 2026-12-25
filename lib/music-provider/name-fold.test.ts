import { describe, it, expect } from "vitest"
import { sameArtist } from "./name-fold"

const pick = (asked: string, ...names: string[]) => sameArtist(names, (n) => n, asked)

describe("sameArtist (#164)", () => {
  it.each([
    ["Florence and the Machine", "Florence + the Machine"],
    ["Belle & Sebastian", "Belle and Sebastian"],
    ["Mumford and Sons", "Mumford & Sons"],
    ["Guns N’ Roses", "Guns N' Roses"],
    ["Jay‐Z", "JAŸ-Z"], // U+2010, as MusicBrainz writes hyphens
    ["Run-D.M.C.", "Run-DMC"],
    ["AC-DC", "AC/DC"],
    ["Panic at the Disco", "Panic! At the Disco"],
    ["Guns N‘ Roses", "Guns N' Roses"],
    ["Guns Nʼ Roses", "Guns N' Roses"],
    ["O’Connor", "O'Connor"],
    ["Destinys Child", "Destiny's Child"],
    ["Anderson Paak", "Anderson .Paak"],
  ])("%s is %s", (asked, found) => {
    expect(pick(asked, found)).toEqual({ matches: [found], exact: false })
    expect(pick(found, asked).matches).toEqual([asked])
  })

  it("an exact spelling wins over any variant, and an accent variant over a punctuation one", () => {
    expect(pick("Tegan & Sara", "Tegan and Sara", "Tegan & Sara")).toEqual({ matches: ["Tegan & Sara"], exact: true })
    expect(pick("Beyonce", "Bey.once", "Beyoncé").matches).toEqual(["Beyoncé"])
  })

  it.each([
    ["The National", "National"],
    ["Florence and the Machine", "Florence"],
    ["Mumford & Sons", "Mumford & Sons & Hozier"],
    ["Simon & Garfunkel", "Simon"],
    ["Iron", "Iron & Wine"],
    ["AC/DC", "ACxDC"],
    ["P!nk", "PNK"],
    ["+44", "44"],
    ["-M-", "M"],
    ["!!!", "!!"],
    ["!!!", "???"],
    ["+/-", "+"],
    ["+/-", "-"],
    // One-word names that differ by punctuation are different acts.
    ["William", "will.i.am"],
    ["Bob", "B.o.B"],
    ["Mia", "M.I.A."],
    ["Oar", "O.A.R."],
    ["Hers", "Her's"],
    ["Dad", "D.A.D."],
    ["Neu", "Neu!"],
    ["Wham", "Wham!"],
    ["fun", "Fun."],
    ["Air", "A.I.R."],
    ["Were", "We're"],
    ["No-Name", "Noname"],
    ["A/B", "AB"],
    ["1/2", "12"],
    ["A/B", "A-B"],
    ["1/2", "1-2"],
    ["A/DC", "A-DC"],
    ["AC/D", "AC-D"],
    ["D-A-D", "D.A.D."],
    // "!" goes only at the end of a word, "&" and "+" mean "and" only with a space on both sides.
    ["P!nk Floyd", "Pnk Floyd"],
    ["Simon&Garfunkel", "Simon and Garfunkel"],
    ["Simon& Garfunkel", "Simon and Garfunkel"],
    ["Simon &Garfunkel", "Simon and Garfunkel"],
    ["C+C Music Factory", "C and C Music Factory"],
  ])("%s is not %s", (asked, other) => {
    expect(pick(asked, other).matches).toEqual([])
    expect(pick(other, asked).matches).toEqual([])
  })

  it("names with no letter or digit still match themselves", () => {
    expect(pick("!!!", "!!!").exact).toBe(true)
    expect(pick("+/-", "+/-").exact).toBe(true)
  })
})
