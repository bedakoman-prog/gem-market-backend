// Normalisation des numéros de téléphone.
//
// Problème corrigé : selon l'époque de l'inscription, un même numéro ivoirien
// a été enregistré sous plusieurs formes ("002250788005031",
// "+225788005031" — le 0 retiré à tort par l'ancien formulaire —,
// "+2250788005031"…), et la réinitialisation du mot de passe comparait le
// texte tapé tel quel : un espace ou un "00" au lieu du "+" suffisait à ne
// jamais retrouver le compte.
//
// Forme canonique : "+" suivi de l'indicatif et du numéro, sans espaces. Pour
// la Côte d'Ivoire (+225), les numéros font 10 chiffres depuis 2021 et le 0
// initial en FAIT PARTIE (+225 07 88 00 50 31) : on le remet s'il manque.

// Pays dont le 0 initial fait partie du numéro national (à ne jamais retirer).
// Côte d'Ivoire (10 chiffres depuis 2021) et Bénin (10 chiffres, "01…", 2024).
const KEEP_LEADING_ZERO: Record<string, number> = { '225': 10, '229': 10 };

// Indicatif supposé pour un numéro local saisi sans indicatif ("07 88 …").
const DEFAULT_DIAL = '225';

export function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = String(raw).trim().replace(/[\s.\-()/]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (!s.startsWith('+')) {
    const digits = s.replace(/\D/g, '');
    // Numéro local ivoirien (10 chiffres commençant par 0) ou déjà préfixé "225".
    if (digits.length === 10 && digits.startsWith('0')) s = `+${DEFAULT_DIAL}${digits}`;
    else if (digits.startsWith(DEFAULT_DIAL) && digits.length >= 11) s = '+' + digits;
    else return digits;
  }
  s = '+' + s.slice(1).replace(/\D/g, '');

  for (const [dial, len] of Object.entries(KEEP_LEADING_ZERO)) {
    if (s.startsWith('+' + dial)) {
      const national = s.slice(dial.length + 1);
      // Ancien enregistrement sans le 0 initial (9 chiffres) → on le remet.
      if (national.length === len - 1 && !national.startsWith('0')) return `+${dial}0${national}`;
    }
  }
  return s;
}

// Deux saisies désignent-elles le même numéro ?
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizePhone(a);
  return na !== '' && na === normalizePhone(b);
}

// Toutes les formes sous lesquelles ce numéro a pu être enregistré en base
// (pour retrouver un compte par téléphone, ex. connexion par SMS).
export function phoneVariants(raw: string): string[] {
  const canon = normalizePhone(raw);
  const out = new Set<string>([String(raw).trim(), canon]);
  if (canon.startsWith('+')) {
    out.add('00' + canon.slice(1));
    for (const dial of Object.keys(KEEP_LEADING_ZERO)) {
      if (canon.startsWith(`+${dial}0`)) {
        const withoutZero = `+${dial}${canon.slice(dial.length + 2)}`;
        out.add(withoutZero);
        out.add('00' + withoutZero.slice(1));
      }
    }
  }
  return [...out].filter(Boolean);
}

// E-mails comparés sans tenir compte des majuscules ni des espaces autour.
export function normalizeEmail(raw: string | null | undefined): string {
  return String(raw ?? '').trim().toLowerCase();
}
