import type {
  AddUserRequest,
  RenameUserRequest,
  SetUserPasswordRequest,
  UsersResponse,
} from '../shared/users.js'
import { isRecord, messageOf } from './utils.js'
import type {
  AdminConfigResponse,
  AdminConfigUpdateInput,
  AdminProviderInput,
  AdminStatus,
  CatalogResponse,
  DiscoverResponse,
  SandboxPullResponse,
  SecretInput,
  SystemStatusResponse,
  TestConnectionResponse,
} from './types.js'

/** 带状态码的接口错误；网络失败时 status 为 0。 */
export class AdminApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'AdminApiError'
    this.status = status
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
}

const errorMessageOf = (payload: unknown, fallback: string): string => {
  if (isRecord(payload)) {
    const error = payload.error
    if (isRecord(error) && typeof error.message === 'string' && error.message !== '') {
      return error.message
    }
  }
  return fallback
}

const request = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const headers: Record<string, string> = {}
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  let response: Response
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
  } catch (error) {
    throw new AdminApiError(0, messageOf(error))
  }
  if (response.status === 204) {
    return undefined as T
  }
  const text = await response.text()
  let payload: unknown
  if (text !== '') {
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      payload = undefined
    }
  }
  if (!response.ok) {
    const fallback = response.statusText === '' ? `HTTP ${response.status}` : response.statusText
    throw new AdminApiError(response.status, errorMessageOf(payload, fallback))
  }
  return payload as T
}

const requestNoContent = async (path: string, options: RequestOptions = {}): Promise<void> => {
  await request<unknown>(path, options)
}

export const adminApi = {
  getStatus: (): Promise<AdminStatus> => request<AdminStatus>('/admin/api/status'),

  setup: (password: string): Promise<void> =>
    requestNoContent('/admin/api/auth/setup', { method: 'POST', body: { password } }),

  login: (password: string): Promise<void> =>
    requestNoContent('/admin/api/auth/login', { method: 'POST', body: { password } }),

  logout: (): Promise<void> => requestNoContent('/admin/api/auth/logout', { method: 'POST' }),

  changePassword: (currentPassword: string, newPassword: string): Promise<void> =>
    requestNoContent('/admin/api/auth/password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    }),

  getConfig: (): Promise<AdminConfigResponse> => request<AdminConfigResponse>('/admin/api/config'),

  updateConfig: (input: AdminConfigUpdateInput): Promise<AdminConfigResponse> =>
    request<AdminConfigResponse>('/admin/api/config', { method: 'PUT', body: input }),

  getCatalog: (): Promise<CatalogResponse> => request<CatalogResponse>('/admin/api/catalog'),

  getSystemStatus: (): Promise<SystemStatusResponse> =>
    request<SystemStatusResponse>('/admin/api/system/status'),

  discoverModels: (input: {
    api: string
    baseUrl: string
    providerId?: string
    apiKey?: SecretInput
  }): Promise<DiscoverResponse> =>
    request<DiscoverResponse>('/admin/api/providers/discover', { method: 'POST', body: input }),

  testProvider: (input: {
    provider: AdminProviderInput
    modelId?: string
    apiKey?: SecretInput
    previousId?: string
  }): Promise<TestConnectionResponse> =>
    request<TestConnectionResponse>('/admin/api/providers/test', { method: 'POST', body: input }),

  pullSandboxImage: (image?: string): Promise<SandboxPullResponse> =>
    request<SandboxPullResponse>('/admin/api/sandbox/pull', {
      method: 'POST',
      ...(image === undefined ? {} : { body: { image } }),
    }),

  getUsers: (): Promise<UsersResponse> => request<UsersResponse>('/admin/api/users'),

  addUser: (input: AddUserRequest): Promise<UsersResponse> =>
    request<UsersResponse>('/admin/api/users', { method: 'POST', body: input }),

  renameUser: (id: string, input: RenameUserRequest): Promise<UsersResponse> =>
    request<UsersResponse>(`/admin/api/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    }),

  setUserPassword: (id: string, input: SetUserPasswordRequest): Promise<UsersResponse> =>
    request<UsersResponse>(`/admin/api/users/${encodeURIComponent(id)}/password`, {
      method: 'PUT',
      body: input,
    }),

  deleteUser: (id: string): Promise<UsersResponse> =>
    request<UsersResponse>(`/admin/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}
