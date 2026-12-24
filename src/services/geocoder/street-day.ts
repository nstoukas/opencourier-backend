// Row 385: Greek streets named after a day are "28ης Οκτωβρίου" on the map. The address service also finds "28 Οκτωβρίου", but not
// "28 Οκτωβρίου 10": with two bare numbers it takes the wrong one for the house. This writes the day as the map does.
//
// The flags: g every match, i any case, u whole Greek letters. `(?=...)` looks ahead without taking, `(?!...)` asks that
// something does not follow, and `\p{L}` is any letter.
const DAY_OF_MONTH =
  /(^|[\s,])(\d{1,2})\s+(?=(?:Ιανουαρ[ίι]|Φεβρουαρ[ίι]|Μαρτ[ίι]|Απριλ[ίι]|Μα[ΐϊίι]|Ιουν[ίι]|Ιουλ[ίι]|Αυγο[υύ]στ|Σεπτεμβρ[ίι]|Οκτωβρ[ίι]|Νοεμβρ[ίι]|Δεκεμβρ[ίι])ο[υύ](?!\p{L}))/giu

export function withDayAsOnTheMap(typed: string): string {
  // NFC: an accent typed as its own character becomes one with its letter, as in the pattern above.
  return typed.normalize('NFC').replace(DAY_OF_MONTH, '$1$2ης ')
}
