import { normalizeEmail, normalizePhone, phoneVariants, samePhone } from './phone';

describe('normalizePhone', () => {
  it.each([
    ['002250788005031', '+2250788005031'],
    ['+2250788005031', '+2250788005031'],
    ['+225 07 88 00 50 31', '+2250788005031'],
    ['+225788005031', '+2250788005031'], // ancien enregistrement sans le 0
    ['0788005031', '+2250788005031'], // numéro local ivoirien
    ['07 88 00 50 31', '+2250788005031'],
    ['2250788005031', '+2250788005031'],
    ['+33 6 12 34 56 78', '+33612345678'],
    ['', ''],
  ])('%s → %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });
});

describe('samePhone / phoneVariants', () => {
  it('reconnaît le même numéro sous des formes différentes', () => {
    expect(samePhone('002250788005031', '+225 07 88 00 50 31')).toBe(true);
    expect(samePhone('+225788005031', '0788005031')).toBe(true);
    expect(samePhone('+2250788005031', '+2250102001359')).toBe(false);
    expect(samePhone('', '')).toBe(false);
  });

  it('liste les formes anciennes possibles en base', () => {
    expect(phoneVariants('07 88 00 50 31')).toEqual(
      expect.arrayContaining(['+2250788005031', '002250788005031', '+225788005031', '00225788005031']),
    );
  });
});

describe('normalizeEmail', () => {
  it('ignore les majuscules et les espaces', () => {
    expect(normalizeEmail('  Gemagbatia@Gmail.com ')).toBe('gemagbatia@gmail.com');
  });
});
