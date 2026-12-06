import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

// Usage d'un code : un code demandé pour se connecter ne doit jamais pouvoir
// servir à réinitialiser un mot de passe, et inversement.
export type OtpPurpose = 'login' | 'reset';

// Au-delà de 5 codes faux, le code est grillé et il faut en redemander un :
// empêche de tester les 900 000 combinaisons possibles d'un code à 6
// chiffres, même en changeant d'adresse IP pour contourner le @Throttle.
export const OTP_MAX_ATTEMPTS = 5;

// Erreur levée quand le fournisseur SMS refuse ou n'arrive pas à envoyer le
// code (numéro invalide, trop d'envois, panne…). L'appelant décide quoi en
// faire : la réinitialisation du mot de passe l'avale pour ne pas révéler
// qu'un compte existe, la connexion par OTP l'affiche à l'utilisateur.
export class OtpSendError extends Error {}

interface TwilioConfig {
  accountSid: string;
  authToken: string;
  serviceSid: string;
}

// Envoi réel des codes par SMS via Twilio Verify (couverture officielle de la
// Côte d'Ivoire : Orange CI, MTN CI, Moov Africa). Twilio génère lui-même le
// code, l'envoie et le vérifie : on n'a jamais le code en main dans ce mode.
// Appels REST directs (fetch natif de Node 20) plutôt que le SDK `twilio`,
// pour ne pas ajouter de dépendance pour deux requêtes.
// Doc : https://www.twilio.com/docs/verify/api
class TwilioVerifyClient {
  private readonly logger = new Logger('SMS(twilio)');

  constructor(private readonly cfg: TwilioConfig) {}

  private async post(path: string, body: Record<string, string>): Promise<{ status: number; json: any }> {
    const auth = Buffer.from(`${this.cfg.accountSid}:${this.cfg.authToken}`).toString('base64');
    const res = await fetch(`https://verify.twilio.com/v2/Services/${this.cfg.serviceSid}/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body).toString(),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  async start(phone: string): Promise<void> {
    let result: { status: number; json: any };
    try {
      result = await this.post('Verifications', { To: phone, Channel: 'sms', Locale: 'fr' });
    } catch (err) {
      this.logger.error(`Twilio injoignable : ${(err as Error).message}`);
      throw new OtpSendError("Le service d'envoi de SMS est momentanément indisponible.");
    }
    if (result.status >= 300) {
      // Codes fréquents : 60200 numéro invalide, 60203 trop d'envois vers ce
      // numéro, 60410 numéro bloqué par l'anti-fraude de Twilio.
      this.logger.warn(`Envoi refusé (${result.json?.code ?? result.status}) : ${result.json?.message ?? ''}`);
      throw new OtpSendError(
        result.json?.code === 60203
          ? 'Trop de codes demandés pour ce numéro. Réessayez dans quelques minutes.'
          : "Impossible d'envoyer le SMS à ce numéro. Vérifiez le numéro (avec l'indicatif, ex. +225…).",
      );
    }
  }

  async check(phone: string, code: string): Promise<boolean> {
    let result: { status: number; json: any };
    try {
      result = await this.post('VerificationCheck', { To: phone, Code: code });
    } catch (err) {
      this.logger.error(`Twilio injoignable : ${(err as Error).message}`);
      throw new BadRequestException('Vérification du code momentanément indisponible, réessayez.');
    }
    // 404 = plus aucune vérification en cours pour ce numéro (expirée, déjà
    // validée ou trop d'essais côté Twilio) : on le traite comme un code faux.
    if (result.status === 404) return false;
    if (result.status >= 300) {
      this.logger.warn(`Vérification refusée (${result.json?.code ?? result.status}) : ${result.json?.message ?? ''}`);
      return false;
    }
    return result.json?.status === 'approved';
  }
}

@Injectable()
export class OtpService implements OnModuleInit {
  private readonly logger = new Logger('OTP');
  private readonly twilio: TwilioVerifyClient | null;
  private readonly ttlSeconds: number;

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
  ) {
    this.ttlSeconds = Number(this.config.get('OTP_CODE_TTL_SECONDS') ?? 300);

    // Twilio est activé dès que ses 3 clés sont renseignées dans les
    // variables d'environnement du serveur (Render → Environment), sans
    // avoir à toucher OTP_PROVIDER (render.yaml le fixe à "console"). Sans
    // ces clés, on reste en mode développement : le code est seulement écrit
    // dans les logs du serveur, aucun SMS ne part.
    const accountSid = this.config.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.config.get<string>('TWILIO_AUTH_TOKEN');
    const serviceSid = this.config.get<string>('TWILIO_VERIFY_SERVICE_SID');
    this.twilio =
      accountSid && authToken && serviceSid ? new TwilioVerifyClient({ accountSid, authToken, serviceSid }) : null;
  }

  onModuleInit() {
    if (this.twilio) {
      this.logger.log('Envoi des codes par SMS via Twilio Verify.');
    } else if (this.config.get('NODE_ENV') === 'production') {
      this.logger.warn(
        'Aucun fournisseur SMS configuré (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_VERIFY_SERVICE_SID) : ' +
          'les codes ne sont PAS envoyés par SMS, seulement écrits dans ces logs.',
      );
    }
  }

  get ttl(): number {
    return this.ttlSeconds;
  }

  get provider(): 'twilio' | 'console' {
    return this.twilio ? 'twilio' : 'console';
  }

  // Envoie un nouveau code pour cet usage. Les codes encore valides du même
  // numéro pour le même usage sont annulés : seul le dernier reçu fonctionne.
  async start(phone: string, purpose: OtpPurpose, userId?: string): Promise<void> {
    await this.prisma.otpCode.updateMany({
      where: { phone, purpose, consumed: false },
      data: { consumed: true },
    });

    let storedCode = '';
    if (this.twilio) {
      // Twilio garde le code : on ne stocke qu'une trace de la demande
      // (usage, compte visé, expiration, nombre d'essais).
      await this.twilio.start(phone);
    } else {
      const code = String(crypto.randomInt(100000, 1000000));
      storedCode = hashCode(code);
      new Logger('SMS(dev)').log(
        `→ ${phone}: Votre code TROUVE TOUT : ${code} (valable ${Math.round(this.ttlSeconds / 60)} min)`,
      );
    }

    await this.prisma.otpCode.create({
      data: {
        phone,
        code: storedCode,
        purpose,
        userId: userId ?? null,
        expiresAt: new Date(Date.now() + this.ttlSeconds * 1000),
      },
    });
  }

  // Vérifie le code saisi et le grille (usage unique). Lève une erreur
  // explicite si le code est faux, expiré ou a épuisé ses essais. Renvoie la
  // demande validée, dont `userId` (compte visé lors de la demande).
  async verify(phone: string, code: string, purpose: OtpPurpose): Promise<{ userId: string | null }> {
    const record = await this.prisma.otpCode.findFirst({
      where: { phone, purpose, consumed: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) {
      throw new BadRequestException('Code invalide ou expiré. Demandez un nouveau code.');
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.prisma.otpCode.update({ where: { id: record.id }, data: { consumed: true } });
      throw new BadRequestException('Trop d’essais. Demandez un nouveau code.');
    }

    const ok = this.twilio ? await this.twilio.check(phone, code) : safeEqual(record.code, hashCode(code));

    if (!ok) {
      const attempts = record.attempts + 1;
      const exhausted = attempts >= OTP_MAX_ATTEMPTS;
      await this.prisma.otpCode.update({
        where: { id: record.id },
        data: { attempts, consumed: exhausted },
      });
      throw new BadRequestException(
        exhausted
          ? 'Trop d’essais. Demandez un nouveau code.'
          : `Code incorrect. Il vous reste ${OTP_MAX_ATTEMPTS - attempts} essai(s).`,
      );
    }

    await this.prisma.otpCode.update({ where: { id: record.id }, data: { consumed: true } });
    return { userId: record.userId };
  }
}

// Les codes ne sont jamais stockés en clair en base (mode console) : une
// fuite de la table otp_codes ne permet pas de se connecter à la place de
// quelqu'un pendant la durée de validité des codes.
function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code.trim()).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
