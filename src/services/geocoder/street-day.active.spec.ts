import { withDayAsOnTheMap } from './street-day'

// Row 385: "28 Οκτωβρίου 10" found nothing, because the address service took 28 for the house number.
describe('withDayAsOnTheMap (row 385)', () => {
  test.each([
    'Ιανουαρίου',
    'Φεβρουαρίου',
    'Μαρτίου',
    'Απριλίου',
    'Μαΐου',
    'Ιουνίου',
    'Ιουλίου',
    'Αυγούστου',
    'Σεπτεμβρίου',
    'Οκτωβρίου',
    'Νοεμβρίου',
    'Δεκεμβρίου',
  ])('a street named after a day of %s is written as the map does, the house number kept', (month) => {
    expect(withDayAsOnTheMap(`28 ${month} 10`)).toBe(`28ης ${month} 10`)
  })

  test.each([
    ['28 οκτωβριου 10', '28ης οκτωβριου 10'],
    ['25 ΜΑΡΤΙΟΥ 10', '25ης ΜΑΡΤΙΟΥ 10'],
    ['28 ΟΚΤΩΒΡΙΟΥ 10', '28ης ΟΚΤΩΒΡΙΟΥ 10'],
    ['1 ΜΑΪΟΥ 3', '1ης ΜΑΪΟΥ 3'],
    ['1 Μαίου 3', '1ης Μαίου 3'],
    ['2 αυγουστου', '2ης αυγουστου'],
    ['28  Οκτωβρίου 10', '28ης Οκτωβρίου 10'],
    ['Οδός 28 Οκτωβρίου 10', 'Οδός 28ης Οκτωβρίου 10'],
    ['Βόλος,28 Οκτωβρίου 10', 'Βόλος,28ης Οκτωβρίου 10'],
    ['25 Μαρτίου 10, 28 Οκτωβρίου 4', '25ης Μαρτίου 10, 28ης Οκτωβρίου 4'],
    ['3 Σεπτεμβρίου', '3ης Σεπτεμβρίου'],
  ])('%j becomes %j', (typed, asked) => {
    expect(withDayAsOnTheMap(typed)).toBe(asked)
  })

  test('an accent typed as its own character is understood', () => {
    expect(withDayAsOnTheMap('28 Οκτωβρίου 10'.normalize('NFD'))).toBe('28ης Οκτωβρίου 10')
  })

  test.each([
    'Ιάσονος 28',
    'Ιάσονος 28, Βόλος',
    '28ης Οκτωβρίου',
    '28ης Οκτωβρίου 10',
    'Μαρτίου 5',
    'Οκτωβρίου 28',
    '128 Οκτωβρίου',
    'Κ28 Οκτωβρίου',
    '28 Οκτωβρίουπόλεως',
    '10 Μαρίας',
    'Δημητριάδος 25',
    '',
  ])('%j is not changed', (typed) => {
    expect(withDayAsOnTheMap(typed)).toBe(typed)
  })
})
