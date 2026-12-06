import { BadRequestException } from '@nestjs/common';
import { OTP_MAX_ATTEMPTS, OtpSendError, OtpService } from './otp.service';
import { createPrismaMock } from '../../test/mocks/prisma.mock';
import { createConfigMock } from '../../test/mocks/config.mock';
import { PrismaService } from '../prisma/prisma.service';

const PHONE = '+2250700000000';

function futureRecord(over: Record<string, unknown> = {}) {
  return { id: 'otp-1', phone: PHONE, code: '', userId: null, attempts: 0, consumed: false, ...over };
}

describe('OtpService (mode console, sans Twilio)', () => {
  let prisma: PrismaService;
  let service: OtpService;
  let logged: string[];

  beforeEach(() => {
    prisma = createPrismaMock();
    service = new OtpService(createConfigMock({ OTP_CODE_TTL_SECONDS: '300' }), prisma);
    logged = [];
    jest.spyOn(require('@nestjs/common').Logger.prototype, 'log').mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });
  });

  afterEach(() => jest.restoreAllMocks());

  // Récupère le code écrit dans les logs par start() (seul endroit où il
  // apparaît en clair en mode console).
  async function startAndGetCode(purpose: 'login' | 'reset', userId?: string): Promise<string> {
    await service.start(PHONE, purpose, userId);
    const line = logged.find((l) => l.includes('Votre code TROUVE TOUT'));
    return /: (\d{6}) /.exec(line!)![1];
  }

  it('utilise le mode console quand les clés Twilio sont absentes', () => {
    expect(service.provider).toBe('console');
  });

  it('ne stocke jamais le code en clair et annule les anciens codes du même usage', async () => {
    const code = await startAndGetCode('reset', 'u1');

    expect((prisma as any).otpCode.updateMany).toHaveBeenCalledWith({
      where: { phone: PHONE, purpose: 'reset', consumed: false },
      data: { consumed: true },
    });
    const data = (prisma as any).otpCode.create.mock.calls[0][0].data;
    expect(data).toEqual(expect.objectContaining({ phone: PHONE, purpose: 'reset', userId: 'u1' }));
    expect(data.code).not.toBe(code);
    expect(data.code).toHaveLength(64); // empreinte SHA-256
  });

  it('accepte le bon code une seule fois et renvoie le compte visé', async () => {
    const code = await startAndGetCode('reset', 'u1');
    const stored = (prisma as any).otpCode.create.mock.calls[0][0].data;
    (prisma as any).otpCode.findFirst.mockResolvedValue(futureRecord({ code: stored.code, userId: 'u1' }));

    await expect(service.verify(PHONE, code, 'reset')).resolves.toEqual({ userId: 'u1' });
    expect((prisma as any).otpCode.update).toHaveBeenCalledWith({ where: { id: 'otp-1' }, data: { consumed: true } });
  });

  it('cherche uniquement un code du bon usage', async () => {
    (prisma as any).otpCode.findFirst.mockResolvedValue(null);

    await expect(service.verify(PHONE, '123456', 'reset')).rejects.toBeInstanceOf(BadRequestException);
    expect((prisma as any).otpCode.findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ phone: PHONE, purpose: 'reset', consumed: false }),
    );
  });

  it('compte les essais ratés et indique combien il en reste', async () => {
    const code = await startAndGetCode('login');
    const stored = (prisma as any).otpCode.create.mock.calls[0][0].data;
    (prisma as any).otpCode.findFirst.mockResolvedValue(futureRecord({ code: stored.code, attempts: 1 }));
    const wrong = code === '111111' ? '222222' : '111111';

    await expect(service.verify(PHONE, wrong, 'login')).rejects.toThrow(`Il vous reste ${OTP_MAX_ATTEMPTS - 2}`);
    expect((prisma as any).otpCode.update).toHaveBeenCalledWith({
      where: { id: 'otp-1' },
      data: { attempts: 2, consumed: false },
    });
  });

  it('grille le code au 5e essai raté, même si le bon code arrive ensuite', async () => {
    const code = await startAndGetCode('login');
    const stored = (prisma as any).otpCode.create.mock.calls[0][0].data;
    (prisma as any).otpCode.findFirst.mockResolvedValue(
      futureRecord({ code: stored.code, attempts: OTP_MAX_ATTEMPTS - 1 }),
    );
    const wrong = code === '111111' ? '222222' : '111111';

    await expect(service.verify(PHONE, wrong, 'login')).rejects.toThrow('Trop d’essais');
    expect((prisma as any).otpCode.update).toHaveBeenCalledWith({
      where: { id: 'otp-1' },
      data: { attempts: OTP_MAX_ATTEMPTS, consumed: true },
    });

    (prisma as any).otpCode.findFirst.mockResolvedValue(
      futureRecord({ code: stored.code, attempts: OTP_MAX_ATTEMPTS }),
    );
    await expect(service.verify(PHONE, code, 'login')).rejects.toThrow('Trop d’essais');
  });
});

describe('OtpService (Twilio Verify)', () => {
  let prisma: PrismaService;
  let service: OtpService;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    prisma = createPrismaMock();
    service = new OtpService(
      createConfigMock({
        OTP_CODE_TTL_SECONDS: '300',
        TWILIO_ACCOUNT_SID: 'ACtest',
        TWILIO_AUTH_TOKEN: 'secret',
        TWILIO_VERIFY_SERVICE_SID: 'VAtest',
      }),
      prisma,
    );
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(require('@nestjs/common').Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function reply(status: number, json: unknown) {
    fetchMock.mockResolvedValueOnce({ status, json: async () => json });
  }

  it('active Twilio dès que les 3 clés sont présentes', () => {
    expect(service.provider).toBe('twilio');
  });

  it('demande à Twilio d’envoyer le SMS en français, sans stocker de code', async () => {
    reply(201, { status: 'pending' });

    await service.start(PHONE, 'reset', 'u1');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://verify.twilio.com/v2/Services/VAtest/Verifications');
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('ACtest:secret').toString('base64')}`);
    expect(new URLSearchParams(init.body).get('To')).toBe(PHONE);
    expect(new URLSearchParams(init.body).get('Channel')).toBe('sms');
    expect(new URLSearchParams(init.body).get('Locale')).toBe('fr');
    expect((prisma as any).otpCode.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ code: '', purpose: 'reset', userId: 'u1' }),
    );
  });

  it('lève OtpSendError si Twilio refuse l’envoi, sans créer de demande', async () => {
    reply(400, { code: 60200, message: 'Invalid parameter: To' });

    await expect(service.start('+225', 'login')).rejects.toBeInstanceOf(OtpSendError);
    expect((prisma as any).otpCode.create).not.toHaveBeenCalled();
  });

  it('valide le code quand Twilio répond "approved"', async () => {
    (prisma as any).otpCode.findFirst.mockResolvedValue(futureRecord({ userId: 'u1' }));
    reply(200, { status: 'approved' });

    await expect(service.verify(PHONE, '123456', 'reset')).resolves.toEqual({ userId: 'u1' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://verify.twilio.com/v2/Services/VAtest/VerificationCheck');
  });

  it('compte un essai raté quand Twilio répond "pending" (code faux)', async () => {
    (prisma as any).otpCode.findFirst.mockResolvedValue(futureRecord());
    reply(200, { status: 'pending' });

    await expect(service.verify(PHONE, '000000', 'login')).rejects.toThrow('Code incorrect');
    expect((prisma as any).otpCode.update).toHaveBeenCalledWith({
      where: { id: 'otp-1' },
      data: { attempts: 1, consumed: false },
    });
  });

  it('n’interroge pas Twilio sans demande en cours pour cet usage', async () => {
    (prisma as any).otpCode.findFirst.mockResolvedValue(null);

    await expect(service.verify(PHONE, '123456', 'reset')).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
