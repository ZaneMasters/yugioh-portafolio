'use strict';

const axios  = require('axios');
const logger = require('../utils/logger');
const { getStorage } = require('../config/firebase');

const YGO_API_ALL_CARDS_URL = 'https://db.ygoprodeck.com/api/v7/cardinfo.php';
const BACKUP_FILENAME        = 'ygo_catalog_backup.json';
const REFRESH_INTERVAL_MS    = 7 * 24 * 60 * 60 * 1000; // 7 días en ms

/**
 * Versión del esquema de buildIndex.
 * Incrementar cuando se cambie la estructura de buildIndex para invalidar backups viejos.
 * v5 — filtrado de rarezas dummy/placeholders de YGOPRODeck (ej: 'New', 'Reprint')
 */
const CATALOG_SCHEMA_VERSION = 6;

// Rarezas placeholder de YGOPRODeck que no son rarezas reales de YGO
const DUMMY_RARITIES = new Set([
  'new',
  'new artwork',
  'reprint',
  'european & oceanian debut',
  'european debut',
  'oceanian debut',
  'force-smw',
  '2',
  '3',
]);

const isDummyRarity = (r) => {
  if (!r || typeof r !== 'string') return true;
  return DUMMY_RARITIES.has(r.trim().toLowerCase());
};

// ── Estado en memoria ────────────────────────────────────────────────────────
let catalog         = [];
let isLoaded        = false;
let catalogMetadata = {
  lastUpdated: null,
  source:      null,
  totalCards:  0,
  status:      'Inicializando...',
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normaliza un string para búsquedas extremas.
 * Convierte a minúscula y elimina TODOS los caracteres que no sean letras o números.
 * Ej: "Live☆Twin Ki-sikil" -> "livetwinkisikil"
 */
const normalizeString = (str) => {
  if (!str) return '';
  return str.toLowerCase().replace(/[^a-z0-9]/g, '');
};

/**
 * Normaliza los nombres de la base de datos para búsqueda rápida y minifica el objeto
 * para reducir drásticamente el uso de memoria RAM (de ~100% a ~15% del original).
 */
const buildIndex = (cards) => {
  return cards.map(card => {
    // Normalizar sets y limpiar rarezas dummy
    const rawSets = card.card_sets ?? [];
    const validCodes = new Set();
    const provisionalCodes = new Set();
    for (const s of rawSets) {
      const codeUpper = (s.set_code || '').trim().toUpperCase();
      if (codeUpper) {
        if (!isDummyRarity(s.set_rarity)) {
          validCodes.add(codeUpper);
        } else {
          provisionalCodes.add(codeUpper);
        }
      }
    }

    const cleanSets = rawSets
      .filter(s => {
        if (!s.set_code) return false;
        const codeUpper = s.set_code.trim().toUpperCase();
        // Si ya hay una rareza válida para este setCode, omitir la dummy
        if (isDummyRarity(s.set_rarity) && validCodes.has(codeUpper)) {
          return false;
        }
        return true;
      })
      .map(s => {
        const codeUpper = (s.set_code || '').trim().toUpperCase();
        return {
          n: s.set_name,
          c: s.set_code,
          r: isDummyRarity(s.set_rarity) ? null : s.set_rarity,
          p: provisionalCodes.has(codeUpper) ? 1 : 0,
        };
      });

    return {
      id:        card.id,
      name:      card.name,
      type:      card.type,
      frameType: card.frameType,
      desc:      card.desc,
      race:      card.race      ?? null,
      atk:       card.atk,
      def:       card.def,
      level:     card.level,
      attribute: card.attribute,
      archetype: card.archetype,
      card_images: (card.card_images ?? []).map(i => ({
        id: i.id,
        s:  i.image_url_small,
      })),
      card_sets: cleanSets,
      // Índices de búsqueda
      _searchName:      normalizeString(card.name),
      _searchArchetype: normalizeString(card.archetype),
      _searchSets: cleanSets.map(s => {
        const codeNorm   = normalizeString(s.c);
        const prefixNorm = normalizeString((s.c || '').split('-')[0]);
        const nameNorm   = normalizeString(s.n);
        return `${codeNorm} ${prefixNorm} ${nameNorm}`;
      }).join(' '),
    };
  });
};

// ── Operaciones con Storage ──────────────────────────────────────────────────

/**
 * Retorna la fecha de última actualización del backup en Storage,
 * o null si el archivo no existe.
 * Lee solo los metadatos del archivo — NO descarga el contenido.
 */
const getBackupUpdatedAt = async () => {
  const storage = getStorage();
  if (!storage) return null;

  try {
    const file         = storage.file(BACKUP_FILENAME);
    const [exists]     = await file.exists();
    if (!exists) return null;

    const [metadata]   = await file.getMetadata();
    const updatedRaw   = metadata.updated ?? metadata.timeCreated;
    return updatedRaw ? new Date(updatedRaw) : null;
  } catch (err) {
    logger.warn(`⚠️  No se pudo leer metadatos del backup en Storage: ${err.message}`);
    return null;
  }
};

/**
 * Descarga el contenido del backup desde Firebase Storage y lo carga en memoria.
 * @returns {boolean} true si tuvo éxito
 */
const loadFromStorage = async () => {
  const storage = getStorage();
  if (!storage) return false;

  try {
    const file        = storage.file(BACKUP_FILENAME);
    const [contents]  = await file.download();
    const parsed      = JSON.parse(contents.toString());

    // Detectar si el backup usa el formato nuevo (envuelto en {version, cards})
    // o el formato viejo (array directo sin versión → incompatible, regenerar)
    const backupVersion = parsed.version ?? 0;
    if (backupVersion !== CATALOG_SCHEMA_VERSION) {
      logger.warn(`⚠️  Backup de catálogo con esquema v${backupVersion} (esperado v${CATALOG_SCHEMA_VERSION}). Se regenerará desde YGOProdeck.`);
      return false; // Fuerza descarga fresca
    }

    catalog   = parsed.cards;
    isLoaded  = true;
    catalogMetadata = {
      lastUpdated: new Date().toISOString(),
      source:      'Firebase Storage (Backup)',
      totalCards:  catalog.length,
      status:      'OK',
    };
    logger.info(`✅ Catálogo cargado desde Storage (schema v${CATALOG_SCHEMA_VERSION}): ${catalog.length} cartas.`);
    return true;
  } catch (err) {
    logger.error(`❌ Error al cargar backup desde Storage: ${err.message}`);
    return false;
  }
};

/**
 * Descarga el catálogo fresco de YGOProdeck, lo indexa,
 * lo carga en memoria y guarda el backup en Storage.
 * @returns {boolean} true si tuvo éxito
 */
const loadFromYGOProdeck = async () => {
  try {
    logger.info('📦 Descargando catálogo fresco de YGOProdeck...');
    let response = await axios.get(YGO_API_ALL_CARDS_URL, { timeout: 25000 });
    let cards    = response.data.data;
    response     = null; // Liberar referencia HTTP cuanto antes para GC

    catalog  = buildIndex(cards);
    cards    = null; // Liberar array crudo antes de serializar backup
    isLoaded = true;
    catalogMetadata = {
      lastUpdated: new Date().toISOString(),
      source:      'YGOProdeck API (Fresco)',
      totalCards:  catalog.length,
      status:      'OK',
    };
    logger.info(`✅ Catálogo descargado en RAM: ${catalog.length} cartas.`);

    // Guardar backup comprimido (gzip) en Storage con await:
    // En Cloud Functions v2 la CPU se congela al responder el HTTP request,
    // así que esperar el upload (~300-600ms con gzip) garantiza que el backup
    // quede actualizado y los siguientes cold starts no vuelvan a descargar todo.
    const storage = getStorage();
    if (storage) {
      try {
        const backupPayload = JSON.stringify({ version: CATALOG_SCHEMA_VERSION, cards: catalog });
        await storage.file(BACKUP_FILENAME).save(backupPayload, {
          gzip: true,
          resumable: false,
          contentType: 'application/json',
          metadata: { cacheControl: 'public, max-age=604800' }, // 7 días
        });
        logger.info(`☁️  Backup v${CATALOG_SCHEMA_VERSION} actualizado en Firebase Storage (${BACKUP_FILENAME}).`);
      } catch (err) {
        logger.warn(`⚠️  No se pudo guardar backup en Storage: ${err.message}`);
      }
    }

    return true;
  } catch (err) {
    logger.error(`❌ Error al descargar catálogo de YGOProdeck: ${err.message}`);
    return false;
  }
};

// ── Lógica principal: Lazy Refresh ───────────────────────────────────────────

/**
 * Inicializa el catálogo en memoria siguiendo la estrategia "lazy refresh":
 *
 *  1. Verificar si existe backup en Storage y leer su fecha (solo metadatos, sin descargar).
 *  2a. Si el backup tiene menos de 7 días → cargar desde Storage (barato y rápido).
 *  2b. Si el backup tiene más de 7 días o no existe → descargar de YGOProdeck → guardar en Storage.
 *  3.  Si YGOProdeck falla y hay backup (aunque viejo) → cargarlo como fallback de emergencia.
 *
 * Con esta estrategia, YGOProdeck se llama como máximo 1 vez por semana,
 * en el primer cold start tras 7 días de inactividad del catálogo.
 * No se necesita node-cron ni Cloud Scheduler.
 */
// Promesa singleton para evitar múltiples descargas simultáneas
let initPromise = null;

const initCatalog = () => {
  if (!initPromise) {
    initPromise = _initCatalogInternal().finally(() => {
      if (!isLoaded) {
        // Si falló la inicialización, limpiar la promesa para que el siguiente request pueda reintentar
        initPromise = null;
      }
    });
  }
  return initPromise;
};

const _initCatalogInternal = async () => {
  logger.info('🔍 Verificando estado del catálogo en Storage...');

  const backupUpdatedAt = await getBackupUpdatedAt();

  if (backupUpdatedAt) {
    const ageMs     = Date.now() - backupUpdatedAt.getTime();
    const ageDays   = (ageMs / (1000 * 60 * 60 * 24)).toFixed(1);

    if (ageMs < REFRESH_INTERVAL_MS) {
      // ── Caso 1: Backup reciente → cargar desde Storage ──────────────────
      logger.info(`📅 Backup tiene ${ageDays} días (< 7). Cargando desde Storage...`);
      const ok = await loadFromStorage();
      if (ok) return;

      logger.warn('⚠️  Fallo al leer Storage. Intentando YGOProdeck como fallback...');
    } else {
      // ── Caso 2: Backup viejo (>= 7 días) → refrescar desde YGOProdeck ──
      logger.info(`📅 Backup tiene ${ageDays} días (>= 7). Refrescando desde YGOProdeck...`);
    }
  } else {
    // ── Caso 3: No hay backup → primera vez ─────────────────────────────
    logger.info('📦 No se encontró backup en Storage. Descarga inicial desde YGOProdeck...');
  }

  // Intentar YGOProdeck
  const ok = await loadFromYGOProdeck();

  if (!ok && backupUpdatedAt) {
    // ── Fallback de emergencia: YGOProdeck caído pero hay backup (aunque viejo) ──
    logger.warn('🔄 YGOProdeck no disponible. Usando backup viejo de Storage como emergencia...');
    await loadFromStorage();
  }

  if (!isLoaded) {
    catalogMetadata.status = 'Error Crítico: Sin catálogo disponible.';
    logger.error('❌ No se pudo cargar el catálogo por ninguna vía.');
  }
};

// ── API pública ──────────────────────────────────────────────────────────────

/**
 * Busca cartas difusamente en memoria.
 * @param {string} query - Ej: "live twin", "dark mag"
 */
const searchCardsFuzzy = async (query) => {
  if (!isLoaded) await initCatalog();
  if (!isLoaded) throw new Error('El catálogo local no pudo cargarse.');

  const normalizedQuery = normalizeString(query);
  const results = catalog.filter(card => card._searchName.includes(normalizedQuery));
  return results.slice(0, 50);
};

/**
 * Busca por arquetipo en memoria (búsqueda parcial/difusa).
 */
const searchArchetype = async (archetypeQuery) => {
  if (!isLoaded) await initCatalog();
  if (!isLoaded) throw new Error('El catálogo local no pudo cargarse.');

  const normalizedQuery = normalizeString(archetypeQuery);
  if (!normalizedQuery) return [];

  return catalog.filter(card =>
    card._searchArchetype && card._searchArchetype.includes(normalizedQuery)
  );
};

/**
 * Busca cartas pertenecientes a un set específico.
 * Acepta nombre parcial del set (ej: "Maximum Gold") o prefijo del code (ej: "MAGO").
 * Búsqueda en RAM sobre _searchSets — sin llamadas externas.
 *
 * @param {string} query - Nombre o código del set
 * @returns {Promise<Array>}
 */
const searchBySet = async (query) => {
  if (!isLoaded) await initCatalog();
  if (!isLoaded) throw new Error('El catálogo local no pudo cargarse.');

  const normalizedQuery = normalizeString(query);
  if (!normalizedQuery) return [];

  return catalog.filter(card =>
    card._searchSets && card._searchSets.includes(normalizedQuery)
  );
};

/**
 * Obtiene carta exacta por ID.
 */
const getCardById = async (id) => {
  if (!isLoaded) await initCatalog();
  if (!isLoaded) return null;
  return catalog.find(c => c.id.toString() === id.toString());
};

/**
 * Obtiene el estado actual del catálogo (trazabilidad).
 */
const getStatus = async () => {
  if (!isLoaded) await initCatalog();
  return { isLoaded, ...catalogMetadata };
};

module.exports = {
  initCatalog,
  searchCardsFuzzy,
  searchArchetype,
  searchBySet,
  getCardById,
  getStatus,
};
