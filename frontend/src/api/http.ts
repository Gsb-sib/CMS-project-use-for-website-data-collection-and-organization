export interface ApiErrorBody {
  error?: string
  message?: string
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  })
  const contentType = response.headers.get('content-type') || ''
  const payload = contentType.includes('application/json')
    ? await response.json()
    : await response.text()
  if (!response.ok) {
    const body = payload as ApiErrorBody
    throw new Error(body?.error || body?.message || `请求失败（${response.status}）`)
  }
  return payload as T
}

export async function getCsrfToken(): Promise<string> {
  const payload = await apiFetch<{ csrfToken: string }>('/api/auth/me')
  return payload.csrfToken
}

export async function apiMutation<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: Record<string, unknown> = {},
): Promise<T> {
  const csrf = await getCsrfToken()
  return apiFetch<T>(url, {
    method,
    headers: {
      'x-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  })
}
