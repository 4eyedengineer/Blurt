import { describe, expect, it } from 'vitest'
import { readDictation } from './dictationReader'

describe('readDictation', () => {
  it('reads words lowercased, without filler sounds or apostrophes', () => {
    expect(readDictation("Um, it's DONE, uh, hmm.")).toEqual(['its', 'done'])
  })

  it.each([
    ['twenty eight', '28', ['#28']],
    ['one two three', '1, 2, 3', ['#123']],
    ['twenty twenty six', '2026', ['#2026']],
    ['two thousand and twenty six', '2,026', ['#2026']],
    ['one hundred and fifty', '150', ['#150']],
    ['nineteen ninety nine', '1999', ['#1999']],
    ['five five five one two one two', '555-1212', ['#5551212']],
    ['two point five', '2.5', ['#2.5']],
    ['one dot four dot nine', '1.4.9.', ['#1.4.9']],
    ['four dash thirty five', '4-35', ['#435']],
    ['four oh four', '404', ['#404']],
    ['three thirty', '3:30', ['#330']],
    ['three million', '3 million', ['#3000000']],
    ['one point five million', '1.5 million', ['#1500000']],
    ['three hundred', '3 hundred', ['#300']],
    ['a hundred dollars', '$100', ['#100', 'dollars']],
    ['five dollars', '$5', ['#5', 'dollars']],
    ['twenty five percent', '25%', ['#25', 'percent']],
    ['the twenty first', 'the 21st', ['the', '#21']],
    ['the third', 'the 3rd', ['the', '#3']]
  ])('reads "%s" and "%s" alike', (spoken, written, reading) => {
    expect(readDictation(spoken)).toEqual(reading)
    expect(readDictation(written)).toEqual(reading)
  })

  it('reads the words that join numbers as words elsewhere', () => {
    expect(readDictation('I see your point and a dot, oh well')).toEqual([
      'i',
      'see',
      'your',
      'point',
      'and',
      'a',
      'oh',
      'well'
    ])
  })

  it('keeps numbers apart when a word comes between them', () => {
    expect(readDictation('two cats and five dogs')).toEqual(['#2', 'cats', 'and', '#5', 'dogs'])
  })

  it('reads letters stuck to digits as a word of their own', () => {
    expect(readDictation('Qwen 3.6-27b')).toEqual(['qwen', '#3.627', 'b'])
  })
})
