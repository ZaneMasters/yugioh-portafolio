'use strict';

const cardRepository  = require('../repositories/cardRepository');
const userRepository  = require('../repositories/userRepository');
const ygoService      = require('./ygoService');
const imageService    = require('./imageService');
const tcgPlayerService = require('./tcgPlayerService');
const memCache        = require('../utils/cache');
const AppError        = require('../utils/AppError');
const logger          = require('../utils/logger');

// Conjunto de usuarios con sincronización de precios activa para evitar solapamientos
const syncingUsers = new Set();

/**
 * Servicio de inventario de cartas — Lógica de negocio.
 *
 * Multi-tenant: cada operación recibe `userId` para aislar datos por propietario.
 *
 * Caché del inventario:
 *  - Clave: `inventory:${userId}:${filtros}` → cache independiente por usuario
 *  - TTL: 2 minutos (INVENTORY_TTL)
 *  - Invalidación: POST/PUT/DELETE borran solo el cache del usuario afectado
 */

const INVENTORY_CACHE_PREFIX = 'inventory:';
const INVENTORY_TTL          = 15 * 60; // 15 minutos
const NO_PRICE_COOLDOWN_MS   = 12 * 60 * 60 * 1000; // 12h sin reconsultar cartas sin precio en TCGPlayer

// Evita reconsultar en bucle cartas cuyo código/rareza no tiene precio en TCGPlayer
const recentlyCheckedNoPrice = new Map();

function rawInventoryKey(userId) {
  return `${INVENTORY_CACHE_PREFIX}${userId || 'global'}:raw`;
}

/** Genera la clave de caché por usuario y filtros */
function inventoryKey(userId, filters = {}) {
  const sorted = Object.keys(filters).sort().map(k => `${k}=${filters[k]}`).join('&');
  return `${INVENTORY_CACHE_PREFIX}${userId || 'global'}:${sorted || 'all'}`;
}

/** Invalida todas las entradas de caché del usuario dado */
function invalidateInventoryCache(userId) {
  const prefix = `${INVENTORY_CACHE_PREFIX}${userId || 'global'}:`;
  for (const key of memCache.store.keys()) {
    if (key.startsWith(prefix)) {
      memCache.delete(key);
    }
  }
  memCache.delete('public_users_summary');
  logger.debug(`🗑️  Inventory cache invalidated → userId: ${userId || 'global'}`);
}

/**
 * Actualiza o inserta una carta directamente en el caché RAM (`:raw`) del usuario
 * sin obligar a releer todo el inventario desde Firestore (ahorra cientos de lecturas por mutación).
 */
function upsertInventoryCacheCard(userId, card, invalidatePublicSummary = false) {
  const rawKey = rawInventoryKey(userId);
  const rawCards = memCache.get(rawKey);
  if (Array.isArray(rawCards) && card?.id) {
    const idx = rawCards.findIndex(c => c.id === card.id);
    if (idx !== -1) {
      rawCards[idx] = { ...rawCards[idx], ...card };
    } else {
      rawCards.unshift(card);
    }
    memCache.set(rawKey, rawCards, INVENTORY_TTL);
  }
  if (invalidatePublicSummary) {
    memCache.delete('public_users_summary');
  }
}

/**
 * Elimina una carta directamente del caché RAM (`:raw`) del usuario sin releer Firestore.
 */
function removeInventoryCacheCard(userId, cardId) {
  const rawKey = rawInventoryKey(userId);
  const rawCards = memCache.get(rawKey);
  if (Array.isArray(rawCards) && cardId) {
    const filtered = rawCards.filter(c => c.id !== cardId);
    memCache.set(rawKey, filtered, INVENTORY_TTL);
  }
  memCache.delete('public_users_summary');
}

// ── Registrar carta ────────────────────────────────────────────────────────────

/**
 * Registra una carta en el inventario del usuario.
 * @param {Object} dto - { name?, cardId?, quantity? }
 * @param {string} userId - UID de Firebase del propietario
 */
async function registerCard(dto, userId) {
  const { name, cardId, quantity, lang = 'en' } = dto;

  let externalCard;
  if (cardId) {
    externalCard = await ygoService.getByCardId(cardId, lang);
  } else {
    externalCard = await ygoService.getByExactName(name, lang);
  }

  logger.info(`🔍 Carta encontrada en API: ${externalCard.name} (ID: ${externalCard.cardId})`);

  // Buscar duplicado exacto (misma carta y mismos atributos físicos)
  const existing = await cardRepository.findExactDuplicate(externalCard.cardId, userId, dto);

  if (existing) {
    const updatedQuantity = existing.quantity + (quantity || 1);
    
    // Si la carta ya existe, y mandan folderIds, nos aseguramos de no perder los que ya tenía
    const existingFolderIds = Array.isArray(existing.folderIds) ? existing.folderIds : [];
    const newFolderIds = Array.isArray(dto.folderIds) ? dto.folderIds : [];
    const mergedFolderIds = [...new Set([...existingFolderIds, ...newFolderIds])];
    
    const updated = await cardRepository.update(
      existing.id, 
      { quantity: updatedQuantity, folderIds: mergedFolderIds }, 
      userId
    );
    logger.info(`♻️  Carta duplicada. Cantidad actualizada: ${existing.name} → ${updatedQuantity}`);
    upsertInventoryCacheCard(userId, updated, false);
    return { card: updated, created: false };
  }

  // Determinar qué imagen usar (arte alternativo o primera por defecto)
  const selectedImageId = dto.selectedImageId ?? externalCard.cardId;
  const selectedImageUrl = externalCard.cardImages?.find(i => i.id === selectedImageId)?.image
    ?? externalCard.image;

  // Consultar precio oficial en vivo de TCGPlayer solo si la carta se guarda con código de set
  // Con timeout de 6s para no bloquear el botón de Agregar si TCGPlayer / TCGCSV tarda en responder
  let livePrice = { marketPrice: null, lowPrice: null };
  if (dto.setCode && dto.setCode.trim()) {
    try {
      const pricePromise = tcgPlayerService.getPriceForCard(
        externalCard.name,
        dto.setCode,
        dto.rarity,
        dto.setName
      );
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Timeout consultando TCGPlayer')), 6000)
      );
      livePrice = await Promise.race([pricePromise, timeoutPromise]);
    } catch (err) {
      logger.warn(`⚠️ Error al consultar precio TCGPlayer para "${externalCard.name}" (${dto.setCode}): ${err.message}`);
    }
  }

  const tcgMarketPrice    = livePrice.marketPrice ?? null;
  const tcgLowPrice       = livePrice.lowPrice ?? null;
  const tcgPriceUpdatedAt = livePrice.marketPrice !== null ? new Date().toISOString() : null;

  // Guardar la carta inmediatamente con la URL de YGOProdeck (respuesta rápida al usuario)
  const newCard = await cardRepository.create({
    userId,
    cardId:    externalCard.cardId,
    name:      externalCard.name,
    type:      externalCard.type,
    race:      externalCard.race,
    attribute: externalCard.attribute,
    archetype: externalCard.archetype,
    level:     externalCard.level,
    atk:       externalCard.atk,
    def:       externalCard.def,
    desc:      externalCard.desc,
    image:     selectedImageUrl,        // URL temporal (arte seleccionado)
    frameType: externalCard.frameType,
    quantity:  quantity  || 1,
    folderIds: Array.isArray(dto.folderIds) ? dto.folderIds : [],
    // —— Campos de la versión física ——
    setCode:           dto.setCode         ?? null,
    setName:           dto.setName         ?? null,
    rarity:            dto.rarity          ?? null,
    selectedImageId:   selectedImageId,
    edition:           dto.edition         ?? null,
    language:          dto.language        ?? null,
    tcgMarketPrice:    tcgMarketPrice,
    tcgLowPrice:       tcgLowPrice,
    tcgPriceUpdatedAt: tcgPriceUpdatedAt,
    tcgPrice:          tcgMarketPrice !== null ? String(tcgMarketPrice) : null,
  });

  userRepository.adjustCounters(userId, { inventoryDelta: 1 }).catch(() => {});
  upsertInventoryCacheCard(userId, newCard, true);

  // ── Subida de imagen en segundo plano (fire-and-forget) ────────────────────────
  // Subimos el arte específico elegido por el usuario (no siempre el primero)
  setImmediate(() => {
    imageService.uploadCardImage(selectedImageId, selectedImageUrl)
      .then(async (storageUrl) => {
        if (storageUrl && storageUrl !== selectedImageUrl) {
          await cardRepository.update(newCard.id, { image: storageUrl }, null);
          upsertInventoryCacheCard(userId, { id: newCard.id, image: storageUrl }, false);
          logger.info(`🔄 Imagen actualizada a Storage para carta: ${externalCard.name} (arte: ${selectedImageId})`);
        }
      })
      .catch((err) => {
        // Error silencioso — la carta ya está guardada con la URL de YGOProdeck
        logger.warn(`⚠️  Background image upload falló para ${selectedImageId}: ${err.message}`);
      });
  });

  return { card: newCard, created: true };
}

// ── Listar cartas (galería pública / portafolio) ───────────────────────────────

/**
 * Retorna cartas con filtros opcionales, scope por usuario si se indica.
 * @param {Object} filters
 * @param {string|null} userId - null = sin filtro de usuario (legacy / global)
 * @param {{ limit?: number, cursor?: string, paginate?: boolean }} pagination
 */
async function listCards(filters = {}, userId = null, pagination = {}) {
  const { limit = 20, cursor = null, paginate = false } = pagination;

  // Clave para el inventario completo (sin filtrar)
  const rawKey = `${INVENTORY_CACHE_PREFIX}${userId || 'global'}:raw`;
  let rawCards = memCache.get(rawKey);

  if (!rawCards) {
    if (userId) {
      try {
        const orderService = require('./orderService');
        await orderService.expireOutdatedOrders(userId);
      } catch (err) {
        logger.warn(`⚠️ Error al verificar pedidos expirados en listCards: ${err.message}`);
      }
    }
    rawCards = await cardRepository.findAllRaw(userId);
    // 15 minutos en RAM (se invalida automáticamente en cualquier mutación CUD)
    memCache.set(rawKey, rawCards, 900);
    logger.debug(`💾 Raw Inventory cache SET → ${rawKey} (${rawCards.length} cartas, 15 min TTL)`);
  }

  // ── Lazy Sync semanal en segundo plano (fire-and-forget) ──────────────────────
  // Solo sincronizar cartas que tengan código de expansión (setCode) y no estén en cooldown
  if (userId && !syncingUsers.has(userId) && Array.isArray(rawCards) && rawCards.length > 0) {
    const now = Date.now();
    const hasOutdated = rawCards.some((c) => {
      if (!c.setCode || !tcgPlayerService.isPriceOutdated(c.tcgPriceUpdatedAt)) return false;
      const lastMiss = recentlyCheckedNoPrice.get(c.id);
      return !lastMiss || (now - lastMiss) >= NO_PRICE_COOLDOWN_MS;
    });
    if (hasOutdated) {
      setImmediate(() => {
        syncUserCardPrices(userId, false).catch(err => {
          logger.warn(`⚠️ Error en lazy sync de precios para ${userId}: ${err.message}`);
        });
      });
    }
  }

  // 1. Filtrado en memoria
  let cards = rawCards;

  // Filtrar cartas que pertenezcan a carpetas privadas en vistas públicas
  let privateFolderIds = filters.privateFolderIds;
  if (!privateFolderIds && (filters.excludePrivateFolders || filters.onlyPublic) && userId) {
    try {
      const folderService = require('./folderService');
      const folders = await folderService.listFolders(userId);
      privateFolderIds = folders.filter(f => !f.isPublic).map(f => f.id);
    } catch (err) {
      logger.warn(`⚠️ Error obteniendo carpetas privadas en listCards: ${err.message}`);
    }
  }

  if (privateFolderIds && privateFolderIds.length > 0) {
    const privateSet = new Set(privateFolderIds);
    cards = cards.filter((c) => {
      const cardFolders = Array.isArray(c.folderIds) ? c.folderIds : (c.folderId ? [c.folderId] : []);
      return !cardFolders.some(id => privateSet.has(id));
    });
  }

  if (filters.onlyPublic || filters.excludePrivateFolders) {
    cards = cards.filter((c) => !c.isHidden);
  }

  if (filters.folderId) {
    cards = cards.filter(c => {
      const cardFolders = Array.isArray(c.folderIds) ? c.folderIds : (c.folderId ? [c.folderId] : []);
      return cardFolders.includes(filters.folderId);
    });
  }
  if (filters.archetype) {
    const archLower = filters.archetype.toLowerCase();
    cards = cards.filter((c) => c.archetype && c.archetype.toLowerCase().includes(archLower));
  }
  if (filters.name) {
    const nameLower = filters.name.toLowerCase();
    cards = cards.filter((c) => c.name.toLowerCase().includes(nameLower));
  }
  if (filters.setCode) {
    const setCodeClean = filters.setCode.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
    const setQueryLower = filters.setCode.toLowerCase().trim();
    cards = cards.filter((c) => {
      const codeMatch = c.setCode && c.setCode.toLowerCase().replace(/[^a-z0-9]/g, '').includes(setCodeClean);
      const nameMatch = c.setName && c.setName.toLowerCase().includes(setQueryLower);
      return Boolean(codeMatch || nameMatch);
    });
  }
  if (filters.type) {
    const typeLower = filters.type.toLowerCase();
    cards = cards.filter((c) => {
      if (!c.type) return false;
      const cTypeLower = c.type.toLowerCase();
      if (cTypeLower.includes(typeLower)) return true;
      if (typeLower === 'effect monster') {
        const effectSubtypes = ['gemini', 'spirit', 'toon', 'flip monster', 'tuner monster'];
        return effectSubtypes.some(sub => cTypeLower.includes(sub));
      }
      return false;
    });
  }
  if (filters.language) {
    const langUpper = filters.language.toUpperCase().trim();
    cards = cards.filter((c) => (c.language ? c.language.toUpperCase() : '') === langUpper);
  }

  // 2. Ordenamiento (más reciente primero)
  cards.sort((a, b) => {
    const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return dateB - dateA;
  });

  const totalCount = cards.length;
  const totalQuantity = cards.reduce((acc, c) => acc + (Number(c.quantity) || 1), 0);

  if (!paginate) {
    return { cards, nextCursor: null, hasMore: false, totalCount, totalQuantity };
  }

  // 3. Paginación visual en memoria basada en cursor
  let startIndex = 0;
  if (cursor) {
    const cursorIdx = cards.findIndex(c => c.id === cursor);
    if (cursorIdx !== -1) {
      startIndex = cursorIdx + 1;
    }
  }

  const pageDocs = cards.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < cards.length;
  const nextCursor = hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1].id : null;

  return { cards: pageDocs, nextCursor, hasMore, totalCount, totalQuantity };
}

// ── Obtener carta por ID ───────────────────────────────────────────────────────

async function getCardById(id) {
  return cardRepository.findById(id);
}

// ── Actualizar carta ───────────────────────────────────────────────────────────

async function updateCard(id, dto, userId) {
  const updates = {};

  if (dto.quantity !== undefined) {
    if (dto.quantity < 0) throw new AppError('La cantidad no puede ser negativa.', 400);
    updates.quantity = dto.quantity;
  }
  if (dto.folderIds    !== undefined) updates.folderIds    = dto.folderIds;
  if (dto.isHidden     !== undefined) updates.isHidden     = dto.isHidden;
  if (dto.rarity       !== undefined) updates.rarity       = dto.rarity;

  // Campos de la versión física
  if (dto.setCode         !== undefined) updates.setCode         = dto.setCode;
  if (dto.setName         !== undefined) updates.setName         = dto.setName;
  if (dto.selectedImageId !== undefined) updates.selectedImageId = dto.selectedImageId;
  if (dto.edition         !== undefined) updates.edition         = dto.edition;
  if (dto.language        !== undefined) updates.language        = dto.language;

  const card = await cardRepository.update(id, updates, userId);
  upsertInventoryCacheCard(userId, card, false);
  return card;
}

// ── Eliminar carta ─────────────────────────────────────────────────────────────

async function deleteCard(id, userId) {
  const result = await cardRepository.delete(id, userId);
  userRepository.adjustCounters(userId, { inventoryDelta: -1 }).catch(() => {});
  removeInventoryCacheCard(userId, id);
  return result;
}

// ── Sincronización de precios TCGPlayer ───────────────────────────────────────

/**
 * Sincroniza los precios de TCGPlayer de las cartas del inventario de un usuario.
 * Solo procesa cartas que tengan asignado un código de expansión (setCode).
 *
 * @param {string} userId - UID del usuario
 * @param {boolean} forceAll - Si es true, actualiza todas las cartas con código sin importar la fecha
 * @returns {Promise<{ total: number, updated: number, errors: number, inProgress?: boolean }>}
 */
async function syncUserCardPrices(userId, forceAll = false) {
  if (!userId) return { total: 0, updated: 0, errors: 0 };
  if (syncingUsers.has(userId)) {
    logger.info(`⏳ Sincronización TCGPlayer ya en progreso para el usuario ${userId}`);
    return { total: 0, updated: 0, errors: 0, inProgress: true };
  }

  syncingUsers.add(userId);
  try {
    // Reutilizar caché RAM si existe para evitar releer todo el inventario en Firestore
    const rawKey = rawInventoryKey(userId);
    let rawCards = memCache.get(rawKey);
    if (!Array.isArray(rawCards)) {
      rawCards = await cardRepository.findAllRaw(userId);
      memCache.set(rawKey, rawCards, INVENTORY_TTL);
    }

    // Filtrar únicamente cartas que tengan código de expansión (setCode)
    const now = Date.now();
    const cardsWithCode = rawCards.filter(c => !!c.setCode && c.setCode.trim().length > 0);
    const outdatedCards = forceAll
      ? cardsWithCode
      : cardsWithCode.filter((c) => {
          if (!tcgPlayerService.isPriceOutdated(c.tcgPriceUpdatedAt)) return false;
          const lastMiss = recentlyCheckedNoPrice.get(c.id);
          return !lastMiss || (now - lastMiss) >= NO_PRICE_COOLDOWN_MS;
        });

    // En lazy sync automático (forceAll = false), procesar en lotes pequeños (máx. 20 cartas)
    // para evitar picos de RAM/CPU al volver tras >7 días de inactividad.
    const LAZY_SYNC_BATCH_SIZE = 20;
    const targetCards = forceAll ? outdatedCards : outdatedCards.slice(0, LAZY_SYNC_BATCH_SIZE);

    if (targetCards.length === 0) {
      logger.info(`✨ No hay cartas con código de set pendientes de actualizar para ${userId}.`);
      return { total: 0, updated: 0, errors: 0 };
    }

    logger.info(`🔄 Iniciando sincronización TCGPlayer para ${userId}: ${targetCards.length} de ${outdatedCards.length} pendientes (${rawCards.length} total).`);

    let updated = 0;
    let errors = 0;

    for (const card of targetCards) {
      try {
        const priceInfo = await tcgPlayerService.getPriceForCard(
          card.name,
          card.setCode,
          card.rarity,
          card.setName
        );

        if (priceInfo.marketPrice !== null) {
          const updates = {
            tcgMarketPrice: priceInfo.marketPrice,
            tcgLowPrice: priceInfo.lowPrice ?? null,
            tcgPrice: String(priceInfo.marketPrice),
            tcgPriceUpdatedAt: new Date().toISOString(),
          };

          await cardRepository.update(card.id, updates, userId);
          upsertInventoryCacheCard(userId, { id: card.id, ...updates }, false);
          recentlyCheckedNoPrice.delete(card.id);
          updated++;
        } else {
          // Recordar temporalmente en RAM que no hubo precio para no reintentar en cada recarga
          recentlyCheckedNoPrice.set(card.id, Date.now());
        }

        // Breve pausa para no saturar la API
        await tcgPlayerService.sleep(200);
      } catch (err) {
        logger.warn(`⚠️ Error al actualizar precio de carta ${card.id} (${card.name}): ${err.message}`);
        errors++;
      }
    }

    logger.info(`✅ Sincronización TCGPlayer completada para ${userId}: ${updated} cartas actualizadas, ${errors} errores.`);
    return { total: targetCards.length, updated, errors };
  } finally {
    syncingUsers.delete(userId);
  }
}

/**
 * Sincroniza el precio de TCGPlayer de una sola carta bajo demanda.
 * @param {string} id - ID de la carta en Firestore
 * @param {string} userId - UID del usuario
 * @returns {Promise<Object>}
 */
async function syncSingleCardPrice(id, userId) {
  const card = await cardRepository.findById(id);
  if (!card || card.userId !== userId) {
    throw new AppError('Carta no encontrada en tu inventario.', 404);
  }
  if (!card.setCode) {
    throw new AppError('La carta no tiene asignado un código de set (setCode) para consultar precios.', 400);
  }

  const priceInfo = await tcgPlayerService.getPriceForCard(
    card.name,
    card.setCode,
    card.rarity,
    card.setName
  );

  const chosenPrice = priceInfo.marketPrice ?? priceInfo.lowPrice;

  if (chosenPrice === null) {
    throw new AppError(`No se encontró precio en TCGPlayer para "${card.name}" (${card.setCode}).`, 404);
  }

  const updates = {
    tcgMarketPrice: chosenPrice,
    tcgLowPrice: priceInfo.lowPrice ?? null,
    tcgPrice: String(chosenPrice),
    tcgPriceUpdatedAt: new Date().toISOString(),
  };

  const updatedCard = await cardRepository.update(id, updates, userId);
  upsertInventoryCacheCard(userId, updatedCard, false);
  logger.info(`💲 Precio TCGPlayer actualizado para carta "${card.name}": $${chosenPrice} USD`);
  return updatedCard;
}

/**
 * Consulta y actualiza en segundo plano el precio de TCGPlayer de una carta (público / carrito).
 * Solo actualiza si tiene más de 24 horas sin refrescar o no tiene precio.
 *
 * @param {string} id - ID de la carta en Firestore
 * @returns {Promise<{ updated: boolean, card: Object }>}
 */
async function refreshCardPricePublic(id) {
  if (!id) throw new AppError('ID de carta requerido.', 400);

  const card = await cardRepository.findById(id);
  if (!card) throw new AppError('Carta no encontrada.', 404);

  // Si no tiene setCode, no se puede consultar precio en TCGPlayer
  if (!card.setCode) {
    return {
      updated: false,
      card: {
        id: card.id,
        tcgMarketPrice: card.tcgMarketPrice ?? null,
        tcgLowPrice: card.tcgLowPrice ?? null,
        tcgPrice: card.tcgPrice ?? null,
        tcgPriceUpdatedAt: card.tcgPriceUpdatedAt ?? null,
      },
    };
  }

  const DAY_IN_MS = 24 * 60 * 60 * 1000;
  const isOutdated = tcgPlayerService.isPriceOutdated(card.tcgPriceUpdatedAt, DAY_IN_MS) || !card.tcgMarketPrice;

  if (!isOutdated) {
    return {
      updated: false,
      card: {
        id: card.id,
        tcgMarketPrice: card.tcgMarketPrice,
        tcgLowPrice: card.tcgLowPrice ?? null,
        tcgPrice: card.tcgPrice ?? String(card.tcgMarketPrice),
        tcgPriceUpdatedAt: card.tcgPriceUpdatedAt,
      },
    };
  }

  // Consultar TCGPlayer
  let priceInfo = { marketPrice: null, lowPrice: null };
  try {
    priceInfo = await tcgPlayerService.getPriceForCard(
      card.name,
      card.setCode,
      card.rarity,
      card.setName
    );
  } catch (err) {
    logger.debug(`Error al consultar TCGPlayer en refreshCardPricePublic para "${card.name}": ${err.message}`);
  }

  if (priceInfo.marketPrice === null && priceInfo.lowPrice === null) {
    return {
      updated: false,
      card: {
        id: card.id,
        tcgMarketPrice: card.tcgMarketPrice ?? null,
        tcgLowPrice: card.tcgLowPrice ?? null,
        tcgPrice: card.tcgPrice ?? null,
        tcgPriceUpdatedAt: card.tcgPriceUpdatedAt ?? null,
      },
    };
  }

  const chosenPrice = priceInfo.marketPrice ?? priceInfo.lowPrice;
  const updates = {
    tcgMarketPrice: chosenPrice,
    tcgLowPrice: priceInfo.lowPrice ?? null,
    tcgPrice: String(chosenPrice),
    tcgPriceUpdatedAt: new Date().toISOString(),
  };

  await cardRepository.update(card.id, updates, card.userId);
  upsertInventoryCacheCard(card.userId, { id: card.id, ...updates }, false);
  logger.info(`💲 [Cart Refresh] Precio TCGPlayer actualizado para "${card.name}" (${card.setCode}): $${chosenPrice} USD`);

  return {
    updated: true,
    card: {
      id: card.id,
      tcgMarketPrice: chosenPrice,
      tcgLowPrice: priceInfo.lowPrice ?? null,
      tcgPrice: String(chosenPrice),
      tcgPriceUpdatedAt: updates.tcgPriceUpdatedAt,
    },
  };
}

/**
 * Compara dos rarezas de Yu-Gi-Oh! de forma exacta y segura contra falsos positivos.
 * Evita que 'Rare' coincida por substring con 'Collector\'s Rare', 'Super Rare', etc.
 */
function isSameRarity(r1, r2) {
  if (!r1 || !r2) return false;
  const n1 = r1.toLowerCase().replace(/[^a-z0-9]/g, '');
  const n2 = r2.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (n1 === n2) return true;

  // Casos comunes de alias reconocidos
  if ((n1 === 'quartercentury' && n2 === 'quartercenturysecretrare') ||
      (n2 === 'quartercentury' && n1 === 'quartercenturysecretrare')) {
    return true;
  }
  if ((n1 === 'collector' && n2 === 'collectorsrare') ||
      (n2 === 'collector' && n1 === 'collectorsrare')) {
    return true;
  }
  if ((n1 === 'starlight' && n2 === 'starlightrare') ||
      (n2 === 'starlight' && n1 === 'starlightrare')) {
    return true;
  }
  return false;
}

/**
 * Busca cartas exclusivamente por código de set / expansión.
 * Consulta el catálogo general y cruza con las cartas de la comunidad
 * para mostrar qué coleccionistas la tienen disponible.
 *
 * @param {string} setCode
 * @returns {Promise<Array>}
 */
async function searchBySetCode(setCode) {
  if (!setCode || !setCode.trim()) return [];
  const query = setCode.trim();
  const normalizedQuery = query.toLowerCase().replace(/[^a-z0-9]/g, '');

  const cacheKey = `search_by_set:${normalizedQuery}`;
  const cached = memCache.get(cacheKey);
  if (cached) return cached;

  // 1. Buscar en catálogo general en memoria por set
  const catalogCards = await ygoService.searchCards(query, 'set');

  // 2. Buscar en Firestore si algún usuario de la comunidad tiene copias registradas (no bloqueante)
  let ownersByCardId = {};
  try {
    const { getFirestore } = require('../config/firebase');
    const db = getFirestore();
    const cleanUpper = query.toUpperCase();
    const cardsSnap = await db.collection('cards')
      .where('setCode', '>=', cleanUpper)
      .where('setCode', '<=', cleanUpper + '\uf8ff')
      .get();

    if (!cardsSnap.empty) {
      // Obtener perfiles y carpetas privadas únicamente para los dueños que coinciden
      const uniqueUserIds = [...new Set(cardsSnap.docs.map(d => d.data().userId).filter(Boolean))];
      const [userDocs, privateFolderSnaps] = await Promise.all([
        Promise.all(uniqueUserIds.map(uid => db.collection('users').doc(uid).get())),
        Promise.all(uniqueUserIds.map(uid => db.collection('folders').where('userId', '==', uid).where('isPublic', '==', false).get())),
      ]);

      const privateFolderIdsSet = new Set();
      privateFolderSnaps.forEach((snap) => {
        snap.docs.forEach((d) => privateFolderIdsSet.add(d.id));
      });

      const userMap = {};
      userDocs.forEach((uDoc) => {
        if (uDoc.exists) {
          const uData = uDoc.data();
          userMap[uDoc.id] = {
            slug: uData.slug,
            displayName: uData.slug ? uData.slug.charAt(0).toUpperCase() + uData.slug.slice(1) : 'Coleccionista',
            whatsapp: uData.whatsapp || null,
          };
        }
      });

      cardsSnap.forEach((doc) => {
        const cardData = doc.data();
        if (cardData.isHidden) return;

        const cardFolders = Array.isArray(cardData.folderIds) ? cardData.folderIds : (cardData.folderId ? [cardData.folderId] : []);
        // Si la carta está en alguna carpeta privada, no exponerla a la comunidad
        if (cardFolders.some(fId => privateFolderIdsSet.has(fId))) return;

        const cCode = (cardData.setCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cCode && (cCode.includes(normalizedQuery) || normalizedQuery.includes(cCode))) {
          const owner = userMap[cardData.userId];
          if (owner) {
            const cId = String(cardData.cardId);
            if (!ownersByCardId[cId]) ownersByCardId[cId] = [];
            ownersByCardId[cId].push({
              id: doc.id,
              slug: owner.slug,
              displayName: owner.displayName,
              whatsapp: owner.whatsapp,
              quantity: cardData.quantity || 1,
              rarity: cardData.rarity || null,
              edition: cardData.edition || null,
              setCode: cardData.setCode,
              price: cardData.tcgMarketPrice || cardData.tcgPrice || null,
            });
          }
        }
      });
    }
  } catch (err) {
    logger.warn(`⚠️ Error consultando disponibilidad en comunidad para set "${setCode}": ${err.message}`);
    ownersByCardId = {};
  }

  // 3. Enriquecer los resultados del catálogo con precios en vivo y fallbacks garantizados
  try {
    const enrichedCardsNested = await Promise.all(
      catalogCards.map(async (c) => {
        // Encontrar todos los sets que coinciden con la búsqueda por setCode
        let matchingSets = (c.cardSets || []).filter((s) => {
          const sCode = (s.setCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          return sCode && (sCode === normalizedQuery || sCode.includes(normalizedQuery) || normalizedQuery.includes(sCode));
        });

        // Si no coincidió por setCode, intentar por nombre de set
        if (matchingSets.length === 0) {
          matchingSets = (c.cardSets || []).filter((s) => {
            const sName = (s.setName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            return sName && (sName.includes(normalizedQuery) || normalizedQuery.includes(sName));
          });
        }

        // Si aún así no hay match, tomar el primer set disponible
        if (matchingSets.length === 0 && c.cardSets?.[0]) {
          matchingSets = [c.cardSets[0]];
        }

        // Deduplicar sets por combinación de setCode + rareza exacta
        const uniqueSets = [];
        const seenSetRarity = new Set();
        for (const s of matchingSets) {
          const key = `${(s.setCode || '').trim().toUpperCase()}|${(s.rarity || '').trim().toLowerCase()}`;
          if (!seenSetRarity.has(key)) {
            seenSetRarity.add(key);
            uniqueSets.push(s);
          }
        }

        const owners = ownersByCardId[String(c.cardId)] || [];

        // Para cada variante de set y rareza, consultar precios y filtrar dueños
        return await Promise.all(
          uniqueSets.map(async (mSet) => {
            let tcgPrices = { marketPrice: null, lowPrice: null };
            if (mSet?.setCode) {
              try {
                tcgPrices = await tcgPlayerService.getPriceForCard(
                  c.name,
                  mSet.setCode,
                  mSet.rarity,
                  mSet.setName
                );
              } catch (err) {
                logger.debug(`No se pudo obtener precio TCGPlayer para "${c.name}" (${mSet.setCode} - ${mSet.rarity}): ${err.message}`);
              }
            }

            const marketPrice = tcgPrices.marketPrice ?? null;
            const lowPrice = tcgPrices.lowPrice ?? null;

            // Filtrar los dueños de la comunidad que tengan EXACTAMENTE este set y esta rareza
            const normSetCode = (mSet?.setCode || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

            const matchingOwners = owners.filter((o) => {
              const oSetCode = (o.setCode || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
              if (oSetCode && normSetCode && oSetCode !== normSetCode) return false;

              if (o.rarity && mSet?.rarity) {
                return isSameRarity(o.rarity, mSet.rarity);
              }
              return uniqueSets.length === 1;
            });

            const communityPrices = matchingOwners
              .map((o) => (typeof o.price === 'number' ? o.price : parseFloat(o.price)))
              .filter((p) => !isNaN(p) && p > 0);
            const minCommunityPrice = communityPrices.length > 0 ? Math.min(...communityPrices) : null;

            const raritySlug = (mSet?.rarity || '').replace(/[^a-zA-Z0-9]/g, '_');
            const uniqueId = `${c.cardId}_${mSet?.setCode || ''}_${raritySlug}`;

            return {
              ...c,
              id: uniqueId,
              setCode: mSet?.setCode || null,
              setName: mSet?.setName || null,
              rarity: mSet?.rarity || null,
              tcgMarketPrice: marketPrice,
              tcgLowPrice: lowPrice,
              marketPrice,
              lowPrice,
              minCommunityPrice,
              matchedSet: {
                ...mSet,
                marketPrice,
                lowPrice,
              },
              communityOwners: matchingOwners,
              availableInCommunity: matchingOwners.length > 0,
            };
          })
        );
      })
    );

    const enrichedCards = enrichedCardsNested.flat();

    // Guardar en caché en memoria por 2 minutos para evitar consultas masivas repetidas a Firestore
    memCache.set(cacheKey, enrichedCards, 120);

    return enrichedCards;
  } catch (err) {
    logger.warn(`Error enriqueciendo precios para set "${setCode}": ${err.message}`);
    const fallbackCards = catalogCards.flatMap((c) => {
      let matchingSets = (c.cardSets || []).filter((s) => {
        const sCode = (s.setCode || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        return sCode && (sCode === normalizedQuery || sCode.includes(normalizedQuery) || normalizedQuery.includes(sCode));
      });

      if (matchingSets.length === 0) {
        matchingSets = (c.cardSets || []).filter((s) => {
          const sName = (s.setName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          return sName && (sName.includes(normalizedQuery) || normalizedQuery.includes(sName));
        });
      }

      if (matchingSets.length === 0 && c.cardSets?.[0]) {
        matchingSets = [c.cardSets[0]];
      }

      const uniqueSets = [];
      const seenSetRarity = new Set();
      for (const s of matchingSets) {
        const key = `${(s.setCode || '').trim().toUpperCase()}|${(s.rarity || '').trim().toLowerCase()}`;
        if (!seenSetRarity.has(key)) {
          seenSetRarity.add(key);
          uniqueSets.push(s);
        }
      }

      return uniqueSets.map((mSet) => {
        const raritySlug = (mSet?.rarity || '').replace(/[^a-zA-Z0-9]/g, '_');
        const uniqueId = `${c.cardId}_${mSet?.setCode || ''}_${raritySlug}`;

        return {
          ...c,
          id: uniqueId,
          setCode: mSet?.setCode || null,
          setName: mSet?.setName || null,
          rarity: mSet?.rarity || null,
          tcgMarketPrice: null,
          tcgLowPrice: null,
          marketPrice: null,
          lowPrice: null,
          minCommunityPrice: null,
          matchedSet: {
            ...mSet,
            marketPrice: null,
            lowPrice: null,
          },
          communityOwners: [],
          availableInCommunity: false,
        };
      });
    });

    return fallbackCards;
  }
}

module.exports = {
  registerCard,
  listCards,
  getCardById,
  updateCard,
  deleteCard,
  syncUserCardPrices,
  syncSingleCardPrice,
  refreshCardPricePublic,
  invalidateInventoryCache,
  searchBySetCode,
};

