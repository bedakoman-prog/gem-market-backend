import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ListingStatus, ListingType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { findProhibited } from '../common/moderation/prohibited-items';
import { PromoPeriodService } from '../common/promo/promo-period.service';
import { getSellerRatings } from '../common/ratings/seller-ratings';
import { CreateListingDto } from './dto/create-listing.dto';
import { UpdateListingDto } from './dto/update-listing.dto';
import { SearchListingsDto } from './dto/search-listings.dto';

const LISTING_INCLUDE = {
  seller: { select: { id: true, name: true, shopName: true, country: true, city: true, verified: true, phone: true, createdAt: true } },
  category: true,
  media: { orderBy: { position: 'asc' } },
} satisfies Prisma.ListingInclude;

@Injectable()
export class ListingsService {
  constructor(
    private prisma: PrismaService,
    private promoPeriod: PromoPeriodService,
  ) {}

  async findAll(filters: SearchListingsDto) {
    const where: Prisma.ListingWhereInput = { status: ListingStatus.active };

    if (filters.category) where.categoryId = filters.category;
    if (filters.type) where.type = filters.type as ListingType;

    // `where.OR` est utilisé à la fois par la recherche texte (q) et par le
    // sous-filtre générique (sub) — on les combine via `where.AND` pour que
    // les deux OR restent indépendants au lieu de s'écraser l'un l'autre.
    const andConditions: Prisma.ListingWhereInput[] = [];
    if (filters.q) {
      andConditions.push({
        OR: [
          { title: { contains: filters.q, mode: 'insensitive' } },
          { description: { contains: filters.q, mode: 'insensitive' } },
        ],
      });
    }
    // Sous-filtre générique (section 5) — secteur de métier pour les annonces
    // "emploi" (job-sectors.ts) ou type de prestation pour les annonces
    // "services" (service-types.ts). Un seul des deux champs est renseigné
    // selon la catégorie de l'annonce, d'où le OR.
    if (filters.sub) {
      andConditions.push({ OR: [{ jobSector: filters.sub }, { serviceType: filters.sub }] });
    }
    if (andConditions.length) where.AND = andConditions;

    const listings = await this.prisma.listing.findMany({
      where,
      include: LISTING_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 60,
    });
    return this.attachSellerRatings(listings);
  }

  async findOne(id: string) {
    const listing = await this.prisma.listing.findUnique({ where: { id }, include: LISTING_INCLUDE });
    if (!listing) throw new NotFoundException('Annonce introuvable');
    const [withRatings] = await this.attachSellerRatings([listing]);
    return withRatings;
  }

  // GET /listings/:id — consultation publique d'une annonce (page "Annonce" du
  // frontend) : incrémente le compteur de vues à chaque appel. Volontairement
  // séparé de findOne(), qui reste un lecture pure réutilisée en interne par
  // update()/remove() (sinon éditer ou supprimer sa propre annonce compterait
  // comme une vue).
  async findOneAndCountView(id: string) {
    try {
      await this.prisma.listing.update({ where: { id }, data: { views: { increment: 1 } } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new NotFoundException('Annonce introuvable');
      }
      throw e;
    }
    return this.findOne(id);
  }

  // Voir ListingsController.preview : champs strictement publics, annonces
  // actives uniquement, sans incrémenter le compteur de vues.
  async findPublicPreview(id: string) {
    const listing = await this.prisma.listing.findFirst({
      where: { id, status: ListingStatus.active },
      select: {
        id: true,
        title: true,
        description: true,
        priceFcfa: true,
        type: true,
        categoryId: true,
        createdAt: true,
        seller: { select: { name: true, shopName: true, city: true, country: true } },
        media: { where: { type: 'photo' }, orderBy: { position: 'asc' }, take: 1, select: { url: true } },
      },
    });
    if (!listing) throw new NotFoundException('Annonce introuvable');
    return listing;
  }

  async findMine(sellerId: string) {
    const listings = await this.prisma.listing.findMany({ where: { sellerId }, include: LISTING_INCLUDE, orderBy: { createdAt: 'desc' } });
    return this.attachSellerRatings(listings);
  }

  // GET /sellers/:id/listings — boutique publique d'un vendeur (point 2 de la
  // feuille de route "nouvelles demandes") : uniquement les annonces actives,
  // comme pour la recherche.
  async findBySeller(sellerId: string) {
    const listings = await this.prisma.listing.findMany({
      where: { sellerId, status: ListingStatus.active },
      include: LISTING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return this.attachSellerRatings(listings);
  }

  // POST /listings — la détection de catégories interdites et la règle
  // "boutique" (section 4, 6.4, et point d'attention section 3 : les
  // annonces "espace" ne comptent pas dans la limite de 10) sont revalidées
  // ici, jamais côté client seul. Le quota boutique est suspendu pendant la
  // période promotionnelle de lancement (PromoPeriodService), mais la
  // pré-modération manuelle ci-dessous (statut "draft") s'applique dans
  // tous les cas, promo ou non : c'est le principal filtre anti-anomalies
  // tant que la période de lancement est gratuite.
  async create(sellerId: string, dto: CreateListingDto) {
    const flaggedReason = findProhibited(`${dto.title} ${dto.description}`);
    if (flaggedReason) {
      throw new BadRequestException(
        `Cette annonce ne peut pas être publiée : catégorie interdite détectée (${flaggedReason}).`,
      );
    }

    if (dto.type !== ListingType.espace) {
      await this.assertShopQuota(sellerId);
    }

    const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
    if (!category) throw new BadRequestException('Catégorie inconnue');

    return this.prisma.listing.create({
      data: {
        sellerId,
        categoryId: dto.categoryId,
        type: dto.type,
        jobKind: dto.jobKind,
        jobSector: dto.jobSector,
        serviceType: dto.serviceType,
        title: dto.title,
        description: dto.description,
        priceFcfa: dto.priceFcfa,
        specs: dto.specs as unknown as Prisma.InputJsonValue,
        // Pré-modération obligatoire avant mise en ligne (décision produit,
        // phase de lancement) : toute nouvelle annonce démarre en "draft" et
        // n'apparaît ni dans la recherche (findAll) ni sur la boutique
        // publique du vendeur (findBySeller), qui filtrent déjà sur "active".
        // Un modérateur doit l'approuver via POST /admin/listings/:id/approve
        // (file d'attente : GET /admin/listings/pending) avant qu'elle soit
        // visible publiquement — le vendeur la voit dans GET /listings/mine
        // avec ce statut en attendant.
        status: ListingStatus.draft,
      },
      include: LISTING_INCLUDE,
    });
  }

  async update(sellerId: string, id: string, dto: UpdateListingDto) {
    const listing = await this.findOne(id);
    if (listing.sellerId !== sellerId) throw new ForbiddenException("Cette annonce ne vous appartient pas");

    if (dto.title || dto.description) {
      const flaggedReason = findProhibited(`${dto.title ?? listing.title} ${dto.description ?? listing.description}`);
      if (flaggedReason) {
        throw new BadRequestException(
          `Modification refusée : catégorie interdite détectée (${flaggedReason}).`,
        );
      }
    }

    return this.prisma.listing.update({
      where: { id },
      data: {
        categoryId: dto.categoryId,
        type: dto.type,
        jobKind: dto.jobKind,
        jobSector: dto.jobSector,
        serviceType: dto.serviceType,
        title: dto.title,
        description: dto.description,
        priceFcfa: dto.priceFcfa,
        specs: dto.specs as unknown as Prisma.InputJsonValue,
      },
      include: LISTING_INCLUDE,
    });
  }

  async remove(sellerId: string, id: string) {
    const listing = await this.findOne(id);
    if (listing.sellerId !== sellerId) throw new ForbiddenException("Cette annonce ne vous appartient pas");
    await this.prisma.listing.update({ where: { id }, data: { status: ListingStatus.closed } });
    return { closed: true };
  }

  // Limite de 10 annonces actives (hors "espace") pour un vendeur sans
  // abonnement Boutique actif — section 4 et 6.4. Suspendue pendant la
  // période promotionnelle de lancement (voir PromoPeriodService) : les
  // vendeurs publient alors gratuitement et sans limite, le séquestre des
  // paiements restant lui actif dès le lancement.
  //
  // Au-delà des 10 annonces incluses, un vendeur peut avoir acheté de la
  // capacité supplémentaire (ShopExtraSlot, 0,5$/jour/annonce — voir
  // ShopSubscriptionsService.subscribeExtra) : la limite effective est alors
  // le quota de base + la somme des quantités de tous les ShopExtraSlot
  // actifs et non expirés.
  private async assertShopQuota(sellerId: string) {
    if (this.promoPeriod.isActive()) return;

    const activeSub = await this.prisma.shopSubscription.findFirst({
      where: { sellerId, status: 'active', endDate: { gt: new Date() } },
    });

    if (!activeSub) {
      throw new ForbiddenException(
        "Un abonnement Boutique actif est requis pour publier des annonces bien/service/emploi (voir POST /shop/subscribe).",
      );
    }

    const extraAgg = await this.prisma.shopExtraSlot.aggregate({
      where: { sellerId, status: 'active', endDate: { gt: new Date() } },
      _sum: { quantity: true },
    });
    const maxListings = activeSub.maxListings + (extraAgg?._sum?.quantity ?? 0);

    const activeCount = await this.prisma.listing.count({
      where: {
        sellerId,
        status: ListingStatus.active,
        type: { in: [ListingType.bien, ListingType.service, ListingType.emploi] },
      },
    });

    if (activeCount >= maxListings) {
      throw new ForbiddenException(
        `Limite de ${maxListings} annonces actives atteinte pour votre boutique (abonnement de base + capacité supplémentaire éventuelle). Achetez des annonces supplémentaires via POST /shop/subscribe-extra.`,
      );
    }
  }

  // Note moyenne + nombre d'avis du vendeur (section "avis clients sur le
  // vendeur" de la feuille de route), affichés sur chaque annonce — voir
  // common/ratings/seller-ratings.ts. Une seule requête groupée par lot
  // d'annonces plutôt qu'un aller-retour base par annonce.
  private async attachSellerRatings<T extends { seller?: { id: string } | null }>(items: T[]) {
    const sellerIds = items.map((i) => i.seller?.id).filter((id): id is string => !!id);
    const ratings = await getSellerRatings(this.prisma, sellerIds);
    return items.map((item) => ({
      ...item,
      seller: item.seller
        ? { ...item.seller, ...(ratings.get(item.seller.id) ?? { rating: null, ratingsCount: 0 }) }
        : item.seller,
    }));
  }
}
