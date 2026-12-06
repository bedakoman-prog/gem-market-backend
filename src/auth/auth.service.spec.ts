import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { OtpSendError, OtpService } from './otp.service';
import { createPrismaMock } from '../../test/mocks/prisma.mock';
import { createConfigMock } from '../../test/mocks/config.mock';
import { PrismaService } from '../prisma/prisma.service';

describe('AuthService', () => {
  let prisma: PrismaService;
  let otp: { start: jest.Mock; verify: jest.Mock; ttl: number };
  let jwt: jest.Mocked<Pick<JwtService, 'sign' | 'verify'>>;
  let service: AuthService;

  beforeEach(() => {
    prisma = createPrismaMock();
    otp = {
      start: jest.fn().mockResolvedValue(undefined),
      verify: jest.fn().mockResolvedValue({ userId: null }),
      ttl: 300,
    };
    jwt = { sign: jest.fn().mockReturnValue('signed.jwt.token'), verify: jest.fn() };
    const config = createConfigMock({
      JWT_ACCESS_SECRET: 'access-secret',
      JWT_ACCESS_EXPIRES_IN: '1h',
      JWT_REFRESH_SECRET: 'refresh-secret',
      JWT_REFRESH_EXPIRES_IN: '30d',
    });
    service = new AuthService(prisma, otp as unknown as OtpService, jwt as unknown as JwtService, config);
  });

  describe('requestOtp', () => {
    it('demande l’envoi d’un code de connexion', async () => {
      const result = await service.requestOtp('+2250700000000');

      expect(otp.start).toHaveBeenCalledWith('+2250700000000', 'login');
      expect(result).toEqual({ sent: true, expiresInSeconds: 300 });
    });

    it('affiche l’erreur du fournisseur SMS si l’envoi échoue', async () => {
      otp.start.mockRejectedValue(new OtpSendError('Numéro invalide'));

      await expect(service.requestOtp('+225')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('verifyOtp', () => {
    it('refuse un code invalide ou expiré', async () => {
      otp.verify.mockRejectedValue(new BadRequestException('Code invalide ou expiré'));

      await expect(service.verifyOtp('+2250700000000', '000000')).rejects.toBeInstanceOf(BadRequestException);
      expect((prisma as any).user.create).not.toHaveBeenCalled();
    });

    it('n’accepte qu’un code demandé pour la connexion', async () => {
      (prisma as any).user.findFirst.mockResolvedValue({ id: 'u1', phone: '+2250700000000', suspended: false });
      (prisma as any).refreshToken.create.mockResolvedValue({});

      await service.verifyOtp('+2250700000000', '123456');

      expect(otp.verify).toHaveBeenCalledWith('+2250700000000', '123456', 'login');
    });

    it('crée un nouveau compte au premier passage et renvoie les jetons', async () => {
      (prisma as any).user.findFirst.mockResolvedValue(null);
      (prisma as any).user.create.mockResolvedValue({ id: 'user-1', phone: '+2250700000000', suspended: false });
      (prisma as any).refreshToken.create.mockResolvedValue({});

      const result = await service.verifyOtp('+2250700000000', '123456', 'Awa Koné');

      expect((prisma as any).user.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ name: 'Awa Koné' }) }),
      );
      expect(result.userId).toBe('user-1');
      expect(result.accessToken).toBe('signed.jwt.token');
    });

    it('ne recrée pas de compte si le téléphone existe déjà', async () => {
      (prisma as any).user.findFirst.mockResolvedValue({ id: 'user-existant', phone: '+2250700000000', suspended: false });
      (prisma as any).refreshToken.create.mockResolvedValue({});

      await service.verifyOtp('+2250700000000', '123456');

      expect((prisma as any).user.create).not.toHaveBeenCalled();
    });
  });

  describe('réinitialisation du mot de passe', () => {
    const dto = { phone: '+2250700000000', email: 'awa@example.com' };
    const user = { id: 'u1', phone: dto.phone, email: dto.email, suspended: false, suspendedReason: null };

    it('envoie un code de réinitialisation lié au compte', async () => {
      (prisma as any).user.findMany.mockResolvedValue([user]);

      const result = await service.requestPasswordReset(dto);

      expect(otp.start).toHaveBeenCalledWith(dto.phone, 'reset', 'u1');
      expect(result).toEqual({ sent: true, expiresInSeconds: 300 });
    });

    it('répond pareil sans rien envoyer si le compte n’existe pas', async () => {
      (prisma as any).user.findMany.mockResolvedValue([]);

      const result = await service.requestPasswordReset(dto);

      expect(otp.start).not.toHaveBeenCalled();
      expect(result).toEqual({ sent: true, expiresInSeconds: 300 });
    });

    it('ne révèle pas un échec d’envoi du SMS', async () => {
      (prisma as any).user.findMany.mockResolvedValue([user]);
      otp.start.mockRejectedValue(new OtpSendError('Twilio indisponible'));

      await expect(service.requestPasswordReset(dto)).resolves.toEqual({ sent: true, expiresInSeconds: 300 });
    });

    it('refuse de changer le mot de passe sans code valide', async () => {
      (prisma as any).user.findMany.mockResolvedValue([user]);
      otp.verify.mockRejectedValue(new BadRequestException('Code incorrect'));

      await expect(
        service.confirmPasswordReset({ ...dto, code: '000000', newPassword: 'nouveau-mdp' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect((prisma as any).user.update).not.toHaveBeenCalled();
    });

    it('refuse un code demandé pour un autre compte', async () => {
      (prisma as any).user.findMany.mockResolvedValue([user]);
      otp.verify.mockResolvedValue({ userId: 'autre-compte' });

      await expect(
        service.confirmPasswordReset({ ...dto, code: '123456', newPassword: 'nouveau-mdp' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect((prisma as any).user.update).not.toHaveBeenCalled();
    });

    it('ne confirme pas l’existence du compte à l’étape 2', async () => {
      (prisma as any).user.findMany.mockResolvedValue([]);

      await expect(
        service.confirmPasswordReset({ ...dto, code: '123456', newPassword: 'nouveau-mdp' }),
      ).rejects.toThrow('Code invalide ou expiré');
    });

    it('change le mot de passe et révoque les sessions avec un bon code', async () => {
      (prisma as any).user.findMany.mockResolvedValue([user]);
      otp.verify.mockResolvedValue({ userId: 'u1' });
      (prisma as any).user.update.mockResolvedValue({});
      (prisma as any).refreshToken.updateMany.mockResolvedValue({});
      (prisma as any).refreshToken.create.mockResolvedValue({});

      const result = await service.confirmPasswordReset({ ...dto, code: '123456', newPassword: 'nouveau-mdp' });

      expect(otp.verify).toHaveBeenCalledWith(dto.phone, '123456', 'reset');
      expect((prisma as any).user.update).toHaveBeenCalled();
      expect((prisma as any).refreshToken.updateMany).toHaveBeenCalled();
      expect(result.userId).toBe('u1');
    });
  });

  describe('formats de numéro et majuscules (comptes existants)', () => {
    const stored = { id: 'u1', phone: '002250788005031', email: 'Gemagbatia@gmail.com', suspended: false, suspendedReason: null };

    it('retrouve le compte malgré une majuscule et un autre format de numéro', async () => {
      (prisma as any).user.findMany.mockResolvedValue([stored]);

      await service.requestPasswordReset({ phone: '+225 07 88 00 50 31', email: 'gemagbatia@gmail.com ' });

      expect((prisma as any).user.findMany).toHaveBeenCalledWith({
        where: { email: { equals: 'gemagbatia@gmail.com', mode: 'insensitive' } },
      });
      // Code rattaché au numéro canonique du compte, pas au texte tapé.
      expect(otp.start).toHaveBeenCalledWith('+2250788005031', 'reset', 'u1');
    });

    it('n’envoie rien si le numéro ne correspond pas à l’e-mail', async () => {
      (prisma as any).user.findMany.mockResolvedValue([stored]);

      await service.requestPasswordReset({ phone: '+2250102001359', email: 'gemagbatia@gmail.com' });

      expect(otp.start).not.toHaveBeenCalled();
    });

    it('valide l’étape 2 quel que soit le format tapé', async () => {
      (prisma as any).user.findMany.mockResolvedValue([stored]);
      otp.verify.mockResolvedValue({ userId: 'u1' });
      (prisma as any).user.update.mockResolvedValue({});
      (prisma as any).refreshToken.updateMany.mockResolvedValue({});
      (prisma as any).refreshToken.create.mockResolvedValue({});

      await service.confirmPasswordReset({ phone: '0788005031', email: 'GEMAGBATIA@gmail.com', code: '123456', newPassword: 'nouveau-mdp' });

      expect(otp.verify).toHaveBeenCalledWith('+2250788005031', '123456', 'reset');
    });

    it('connexion : e-mail insensible aux majuscules', async () => {
      (prisma as any).user.findFirst.mockResolvedValue(null);

      await expect(service.login({ email: ' Gemagbatia@Gmail.com', password: 'x' })).rejects.toBeInstanceOf(UnauthorizedException);
      expect((prisma as any).user.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'gemagbatia@gmail.com', mode: 'insensitive' } },
      });
    });

    it('inscription : enregistre l’e-mail en minuscules et le numéro avec le 0 ivoirien', async () => {
      (prisma as any).user.findFirst.mockResolvedValue(null);
      (prisma as any).user.create.mockResolvedValue({ id: 'u2', phone: '+2250758123456' });
      (prisma as any).refreshToken.create.mockResolvedValue({});

      await service.register({
        phone: '+225758123456', email: 'Awa@Example.com', password: 'secret1',
        name: 'Awa', country: 'CI', city: 'Abidjan', address: 'Cocody',
      });

      expect((prisma as any).user.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({ phone: '+2250758123456', email: 'awa@example.com' }),
      );
    });
  });

  describe('refresh', () => {
    it('refuse un refresh token dont la signature JWT est invalide', async () => {
      jwt.verify.mockImplementation(() => {
        throw new Error('invalid signature');
      });

      await expect(service.refresh('token-invalide')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuse un refresh token révoqué même si sa signature JWT est valide', async () => {
      jwt.verify.mockReturnValue({ sub: 'user-1', phone: '+225 07 00 00 00 00' } as any);
      (prisma as any).refreshToken.findFirst.mockResolvedValue(null); // révoqué / expiré / inconnu en base

      await expect(service.refresh('token-revoque')).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });
});
