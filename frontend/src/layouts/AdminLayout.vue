<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  DataBoard,
  Document,
  Files,
  Fold,
  Monitor,
  Operation,
  Setting,
  SwitchButton,
  User,
  Expand,
} from '@element-plus/icons-vue'
import { useAuthStore } from '../stores/auth'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const collapsed = computed(() => false)

const items = computed(() => [
  { path: '/dashboard', label: '概览', icon: DataBoard, show: true },
  { path: '/sites', label: '站点', icon: Monitor, show: auth.can(['superadmin']) },
  { path: '/contents', label: '内容', icon: Document, show: auth.can(['superadmin', 'site_admin', 'editor']) },
  { path: '/users', label: '账号管理', icon: User, show: auth.can(['superadmin']) },
  { path: '/legacy/categories', label: '栏目管理', icon: Fold, show: auth.can(['superadmin', 'site_admin']) },
  { path: '/legacy/media', label: '媒体管理', icon: Files, show: auth.can(['superadmin', 'site_admin', 'editor']) },
  { path: '/legacy/import', label: 'AI 采集', icon: Operation, show: auth.can(['superadmin', 'site_admin', 'editor']) },
  { path: '/legacy/generate', label: '静态生成', icon: Setting, show: auth.can(['superadmin', 'site_admin']) },
].filter((item) => item.show))

async function logout() {
  try {
    await auth.logout()
  } finally {
    await router.replace('/login')
  }
}

function navigate(path: string) {
  if (path.startsWith('/legacy/')) {
    const map: Record<string, string> = {
      '/legacy/categories': '/categories',
      '/legacy/media': '/media',
      '/legacy/import': '/import',
      '/legacy/generate': '/generate',
    }
    window.location.href = map[path] || '/'
    return
  }
  router.push(path)
}
</script>

<template>
  <el-container class="admin-shell">
    <el-aside :width="collapsed ? '72px' : '232px'" class="admin-aside">
      <div class="brand">
        <div class="brand-mark">智</div>
        <div class="brand-copy">
          <strong>智建 CMS</strong>
          <span>内容运营管理台</span>
        </div>
      </div>
      <el-menu
        :default-active="route.path"
        class="admin-menu"
        router
        @select="navigate"
      >
        <el-menu-item v-for="item in items" :key="item.path" :index="item.path">
          <el-icon><component :is="item.icon" /></el-icon>
          <template #title>{{ item.label }}</template>
        </el-menu-item>
      </el-menu>
      <div class="aside-foot">
        <el-icon><Expand /></el-icon>
        <span>Vue 管理台</span>
      </div>
    </el-aside>
    <el-container>
      <el-header class="admin-header">
        <div>
          <span class="header-kicker">CONTENT OPERATIONS</span>
          <strong>{{ route.meta.title || '智建 CMS 管理台' }}</strong>
        </div>
        <div class="header-actions">
          <el-tag effect="plain">{{ auth.user?.displayName || auth.user?.username }}</el-tag>
          <el-tag type="success" effect="light">{{ auth.user?.role }}</el-tag>
          <el-button :icon="SwitchButton" text @click="logout">退出</el-button>
        </div>
      </el-header>
      <el-main class="admin-main">
        <RouterView />
      </el-main>
    </el-container>
  </el-container>
</template>
