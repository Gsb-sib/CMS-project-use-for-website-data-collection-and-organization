import { defineStore } from 'pinia'
import { computed, shallowRef } from 'vue'
import { apiFetch } from '../api/http'

export interface CurrentUser {
  id: number
  username: string
  displayName: string
  role: 'superadmin' | 'site_admin' | 'editor'
  siteId: number | null
}

export const useAuthStore = defineStore('auth', () => {
  const user = shallowRef<CurrentUser | null>(null)
  const csrfToken = shallowRef('')
  const ready = shallowRef(false)
  const isAuthenticated = computed(() => Boolean(user.value))

  async function restore() {
    try {
      const payload = await apiFetch<{ user: CurrentUser; csrfToken: string }>('/api/auth/me')
      user.value = payload.user
      csrfToken.value = payload.csrfToken
    } catch {
      user.value = null
      csrfToken.value = ''
    } finally {
      ready.value = true
    }
  }

  function setSession(nextUser: CurrentUser, nextCsrf: string) {
    user.value = nextUser
    csrfToken.value = nextCsrf
  }

  function can(roles: CurrentUser['role'][]) {
    return Boolean(user.value && roles.includes(user.value.role))
  }

  async function logout() {
    await apiFetch('/api/auth/logout', { method: 'POST' })
    user.value = null
    csrfToken.value = ''
  }

  return {
    user,
    csrfToken,
    ready,
    isAuthenticated,
    restore,
    setSession,
    can,
    logout,
  }
})
