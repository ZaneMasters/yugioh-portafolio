import { Component, lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider } from '../context/AuthContext'
import { ProtectedRoute } from '../components/layout/ProtectedRoute'

/**
 * Envuelve React.lazy() con reintentos automáticos ante microcortes de red
 * (ej. ERR_NETWORK_CHANGED -> "TypeError: Failed to fetch dynamically imported module")
 * y recarga controlada (máx. 1 vez por sesión) si el hash del chunk quedó obsoleto tras un deploy.
 */
function lazyWithRetry(importFn, retries = 2) {
  return lazy(async () => {
    const RELOAD_KEY = 'ygo_chunk_reload_attempted'
    let lastError

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const mod = await importFn()
        sessionStorage.removeItem(RELOAD_KEY)
        return mod
      } catch (err) {
        lastError = err
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)))
          continue
        }
      }
    }

    // Si agotó los reintentos y aún no se recargó por chunk obsoleto, recargar 1 sola vez
    const alreadyReloaded = sessionStorage.getItem(RELOAD_KEY)
    if (!alreadyReloaded) {
      sessionStorage.setItem(RELOAD_KEY, '1')
      window.location.reload()
      return new Promise(() => {}) // Evitar render intermedio mientras recarga
    }

    throw lastError
  })
}

/**
 * ErrorBoundary global para evitar pantallas en blanco ("solo el fondo")
 * si un chunk lazy o un componente falla por corte de red.
 */
class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { hasError: false, message: '' }
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: error?.message || 'Error inesperado al cargar esta sección.',
    }
  }

  componentDidCatch(error) {
    console.error('RouteErrorBoundary caught:', error)
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#080a11] flex items-center justify-center p-6">
          <div className="max-w-sm w-full rounded-2xl bg-[#111827] border border-white/10 p-6 text-center shadow-2xl">
            <h2 className="text-lg font-bold text-white mb-2">Error al cargar la página</h2>
            <p className="text-sm text-slate-400 mb-5">
              Se interrumpió la conexión de red al descargar los archivos de la aplicación.
            </p>
            <button
              type="button"
              onClick={() => {
                sessionStorage.removeItem('ygo_chunk_reload_attempted')
                window.location.reload()
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-sm transition-colors cursor-pointer"
            >
              Recargar página
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

// Carga perezosa (Lazy Loading) con reintento automático para optimizar el peso del bundle inicial
const GalleryPage = lazyWithRetry(() => import('../pages/public/GalleryPage'))
const HomePage = lazyWithRetry(() => import('../pages/public/HomePage'))
const FormatsPage = lazyWithRetry(() => import('../pages/public/FormatsPage'))
const PortfolioPage = lazyWithRetry(() => import('../pages/public/PortfolioPage'))
const LoginPage = lazyWithRetry(() => import('../pages/auth/LoginPage'))
const AdminLayout = lazyWithRetry(() => import('../pages/admin/AdminLayout'))
const SearchPage = lazyWithRetry(() => import('../pages/admin/SearchPage'))
const InventoryPage = lazyWithRetry(() => import('../pages/admin/InventoryPage'))
const RecoverPasswordPage = lazyWithRetry(() => import('../pages/auth/RecoverPasswordPage'))
const ProfilePage = lazyWithRetry(() => import('../pages/admin/ProfilePage'))
const StoreSettingsPage = lazyWithRetry(() => import('../pages/admin/StoreSettingsPage'))
const OrdersPage = lazyWithRetry(() => import('../pages/admin/OrdersPage'))


// Fallback visual mientras se descargan los chunks de las páginas
const PageLoader = () => (
  <div className="min-h-screen bg-[#0f172a] flex items-center justify-center">
    <div className="w-10 h-10 border-4 border-amber-500/20 border-t-amber-500 rounded-full animate-spin"></div>
  </div>
)

export default function AppRouter() {
  return (
    <RouteErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <Suspense fallback={<PageLoader />}>
            <Routes>
              {/* Raíz → landing page */}
              <Route path="/" element={<HomePage />} />

              {/* Formatos retro y competitivos (Goat, Edison, TCG) */}
              <Route path="/formats" element={<FormatsPage />} />
              <Route path="/formatos" element={<Navigate to="/formats" replace />} />

              {/* Portafolio público de cualquier usuario por slug */}
              <Route path="/portfolio/:slug" element={<PortfolioPage />} />

              {/* Galería global legacy (opcional, se puede eliminar) */}
              <Route path="/gallery" element={<GalleryPage />} />

              {/* Login y Recuperar */}
              <Route path="/login" element={<LoginPage />} />
              <Route path="/recover-password" element={<RecoverPasswordPage />} />

              {/* Panel admin — protegido */}
              <Route
                path="/admin"
                element={
                  <ProtectedRoute>
                    <AdminLayout />
                  </ProtectedRoute>
                }
              >
                <Route index element={<Navigate to="search" replace />} />
                <Route path="search" element={<SearchPage />} />
                <Route path="inventory" element={<InventoryPage />} />
                <Route path="orders" element={<OrdersPage />} />
                <Route path="store" element={<StoreSettingsPage />} />
                <Route path="profile" element={<ProfilePage />} />
              </Route>

              {/* Fallback */}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </BrowserRouter>
      </AuthProvider>
    </RouteErrorBoundary>
  )
}
