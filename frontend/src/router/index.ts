import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import LoginView from '../views/LoginView.vue'
import AdminLayout from '../layouts/AdminLayout.vue'
import DashboardView from '../views/DashboardView.vue'
import UsersView from '../views/UsersView.vue'
import SitesView from '../views/SitesView.vue'
import ContentsView from '../views/ContentsView.vue'

const router = createRouter({
  history: createWebHistory('/console/'),
  routes: [
    { path: '/login', component: LoginView, meta: { public: true } },
    {
      path: '/',
      component: AdminLayout,
      children: [
        { path: '', redirect: '/dashboard' },
        { path: 'dashboard', component: DashboardView },
        { path: 'users', component: UsersView, meta: { roles: ['superadmin'] } },
        { path: 'sites', component: SitesView, meta: { roles: ['superadmin'] } },
        { path: 'contents', component: ContentsView, meta: { roles: ['superadmin', 'site_admin', 'editor'] } },
      ],
    },
  ],
})

router.beforeEach(async (to) => {
  const auth = useAuthStore()
  if (!auth.ready) await auth.restore()
  if (to.meta.public) {
    if (to.path === '/login' && auth.isAuthenticated) return '/dashboard'
    return true
  }
  if (!auth.isAuthenticated) return '/login'
  const roles = to.meta.roles as string[] | undefined
  if (roles && !roles.includes(auth.user?.role || '')) return '/dashboard'
  return true
})

export default router
